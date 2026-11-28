import {
  Box3,
  ConeGeometry,
  CylinderGeometry,
  Group,
  type Material,
  Mesh,
  MeshBasicMaterial,
  type MeshStandardMaterial,
  Raycaster,
  Vector2,
  Vector3,
} from 'three';
import type { GameContext } from '../GameContext';
import { HAND_POSES, type HandPose } from '../characters/hands';
import { tr } from '../core/i18n';
import type { WorldScene } from '../scenes/WorldScene';
import {
  cloneHand,
  clonePart,
  cloneStore,
  getReloadPoseStore,
  type HandOffset,
  loadReloadPoses,
  type PartOffset,
  type ReloadPoseKey,
  type ReloadPoseStore,
  saveReloadPosesLocal,
  setReloadPoseStore,
} from '../player/reloadPoseOverrides';
import { GUN_IDS, GUNS, type GunId } from '../weapons/guns';
import type { GunAction } from '../weapons/gunState';

type TargetKind = 'gun' | 'left' | 'right' | 'mag';
type ActionName =
  | 'idle'
  | 'aim'
  | 'reload'
  | 'reloadEmpty'
  | 'checkMag'
  | 'checkChamber'
  | 'unjam'
  | 'loadStart'
  | 'loadOne'
  | 'loadEnd'
  | 'cycle'
  | 'inspect';

const ACTIONS: readonly ActionName[] = [
  'idle',
  'aim',
  'reload',
  'reloadEmpty',
  'checkMag',
  'checkChamber',
  'unjam',
  'loadStart',
  'loadOne',
  'loadEnd',
  'cycle',
  'inspect',
];

const SPEEDS = [0.1, 0.25, 0.5, 1] as const;
const RAD2DEG = 180 / Math.PI;
const DEG2RAD = Math.PI / 180;

export function installReloadPoseEditor(ctx: GameContext, scene: WorldScene, openOnBoot = false): void {
  const vm = scene.viewmodel;
  let open = false;
  let gunId: GunId = (vm.gun ?? 'rifle_ak') as GunId;
  let action: ActionName = 'reloadEmpty';
  let target: TargetKind = 'left';
  let gizmoMode: 'move' | 'rotate' = 'move';
  let k = 0.5;
  let playing = false;
  let speed = 0.5;
  let freeCam = false;
  let orbitYaw = 0.65;
  let orbitPitch = 0.15;
  let orbitDist = 0.62;
  let clipboard: { gun?: PartOffset; left?: HandOffset; right?: HandOffset; mag?: PartOffset } | null = null;
  let rafId = 0;
  let lastNow = 0;

  const savedCamPos = new Vector3();
  const savedCamQuat = vm.camera.quaternion.clone();
  let savedFov = vm.camera.fov;
  let prevArmsEmissive = 0;
  let emissiveSaved = false;

  // 3D XYZ gizmo in viewmodel scene
  const gizmo = new Group();
  gizmo.name = 'reloadPoseEditor:gizmo';
  gizmo.visible = false;
  const shaftGeo = new CylinderGeometry(0.0025, 0.0025, 0.09, 8);
  const coneGeo = new ConeGeometry(0.007, 0.022, 10);
  const makeAxis = (axis: 'x' | 'y' | 'z', color: number) => {
    const grp = new Group();
    grp.userData.axis = axis;
    const mat = new MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.92 });
    const shaft = new Mesh(shaftGeo, mat);
    shaft.position.y = 0.045;
    shaft.renderOrder = 999;
    shaft.userData.axis = axis;
    const tip = new Mesh(coneGeo, mat);
    tip.position.y = 0.096;
    tip.renderOrder = 999;
    tip.userData.axis = axis;
    grp.add(shaft, tip);
    if (axis === 'x') grp.rotation.z = -Math.PI / 2;
    else if (axis === 'z') grp.rotation.x = Math.PI / 2;
    gizmo.add(grp);
    return mat;
  };
  const axisMats = [makeAxis('x', 0xe04848), makeAxis('y', 0x48d068), makeAxis('z', 0x4890f0)];
  vm.scene.add(gizmo);

  const root = document.createElement('div');
  root.style.cssText =
    'position:fixed;top:10px;right:10px;bottom:10px;width:360px;z-index:85;display:none;flex-direction:column;gap:8px;padding:10px 12px;background:rgba(16,18,22,0.93);color:#e6e2d8;border:1px solid #48463e;border-radius:6px;font:12px/1.35 system-ui,sans-serif;overflow-y:auto;user-select:none';
  document.body.append(root);

  const qRow = (label: string, body: HTMLElement) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px';
    const lbl = document.createElement('span');
    lbl.textContent = label;
    lbl.style.color = '#a8a498';
    row.append(lbl, body);
    return row;
  };

  const makeBtn = (text: string, onClick: () => void, accent = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.style.cssText = `padding:4px 8px;border:1px solid ${accent ? '#8c6834' : '#4a4a42'};border-radius:4px;background:${accent ? '#47361c' : '#26282e'};color:#f0ece0;font:inherit;cursor:pointer`;
    b.addEventListener('click', onClick);
    return b;
  };

  // Header + Clipping badge
  const head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;border-bottom:1px solid #32343a;padding-bottom:6px';
  const titleEl = document.createElement('strong');
  titleEl.textContent = tr('Reload Pose Editor (F8)', 'Reload Pose Editor (F8)');
  const clipBadge = document.createElement('span');
  clipBadge.style.cssText = 'padding:2px 6px;border-radius:3px;font-size:11px;font-weight:600;background:#1e3a28;color:#7ee29a';
  clipBadge.textContent = 'CLEAR';
  head.append(titleEl, clipBadge, makeBtn('×', () => setOpen(false)));

  const statusLine = document.createElement('div');
  statusLine.style.cssText = 'font-size:11px;color:#b8b4a6;min-height:14px';

  // Weapon + Action selectors
  const gunSel = document.createElement('select');
  gunSel.style.cssText = 'flex:1;background:#1c1e24;color:#eee;border:1px solid #444;padding:3px 6px;border-radius:4px';
  for (const id of GUN_IDS) {
    const o = document.createElement('option');
    o.value = id;
    o.textContent = `${GUNS[id].name} (${id})`;
    gunSel.append(o);
  }
  const actSel = document.createElement('select');
  actSel.style.cssText = 'flex:1;background:#1c1e24;color:#eee;border:1px solid #444;padding:3px 6px;border-radius:4px';
  for (const a of ACTIONS) {
    const o = document.createElement('option');
    o.value = a;
    o.textContent = a;
    actSel.append(o);
  }

  // Timeline
  const scrub = document.createElement('input');
  scrub.type = 'range';
  scrub.min = '0';
  scrub.max = '1';
  scrub.step = '0.005';
  scrub.value = String(k);
  scrub.style.cssText = 'width:100%';
  const tVal = document.createElement('span');
  tVal.style.cssText = 'font-variant-numeric:tabular-nums;width:36px;text-align:right';
  const playBtn = makeBtn('Play', () => {
    playing = !playing;
    playBtn.textContent = playing ? 'Pause' : 'Play';
  });
  const spdSel = document.createElement('select');
  spdSel.style.cssText = 'background:#1c1e24;color:#eee;border:1px solid #444;padding:3px 5px;border-radius:4px';
  for (const sp of SPEEDS) {
    const o = document.createElement('option');
    o.value = String(sp);
    o.textContent = `${sp}×`;
    if (sp === speed) o.selected = true;
    spdSel.append(o);
  }
  const camBtn = makeBtn('1st Person', () => {
    freeCam = !freeCam;
    camBtn.textContent = freeCam ? 'Free Orbit' : '1st Person';
    if (!freeCam) restoreCamera();
  });
  const keyDots = document.createElement('div');
  keyDots.style.cssText = 'position:relative;height:14px;background:#16181d;border:1px solid #30323a;border-radius:3px';

  // Target + Gizmo mode tabs
  const tabsWrap = document.createElement('div');
  tabsWrap.style.cssText = 'display:grid;grid-template-columns:repeat(4,1fr);gap:4px';
  const tabBtns: Record<TargetKind, HTMLButtonElement> = {
    gun: makeBtn('Weapon', () => setTarget('gun')),
    left: makeBtn('Left Hand', () => setTarget('left')),
    right: makeBtn('Right Hand', () => setTarget('right')),
    mag: makeBtn('Magazine', () => setTarget('mag')),
  };
  tabsWrap.append(tabBtns.gun, tabBtns.left, tabBtns.right, tabBtns.mag);
  const gModeBtn = makeBtn('Gizmo: Move', () => {
    gizmoMode = gizmoMode === 'move' ? 'rotate' : 'move';
    gModeBtn.textContent = gizmoMode === 'move' ? 'Gizmo: Move' : 'Gizmo: Rotate';
  });

  // Keyframe controls
  const interpSel = document.createElement('select');
  interpSel.style.cssText = 'background:#1c1e24;color:#eee;border:1px solid #444;padding:3px 6px;border-radius:4px';
  for (const m of ['ease', 'linear'] as const) {
    const o = document.createElement('option');
    o.value = m;
    o.textContent = m;
    interpSel.append(o);
  }
  const keyRow = document.createElement('div');
  keyRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px';

  const slidersWrap = document.createElement('div');
  slidersWrap.style.cssText = 'display:flex;flex-direction:column;gap:4px;padding:6px;background:#1b1d23;border:1px solid #31333b;border-radius:4px';

  // Save/Import/Export/Reset buttons
  const ioRow = document.createElement('div');
  ioRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;border-top:1px solid #32343a;padding-top:6px';
  const importInput = document.createElement('input');
  importInput.type = 'file';
  importInput.accept = 'application/json,.json';
  importInput.style.display = 'none';

  const ensureTrack = () => {
    const store = cloneStore(getReloadPoseStore());
    const byGun = (store[gunId] ??= {});
    const trk = (byGun[action] ??= { interp: interpSel.value as 'ease' | 'linear', keys: [] });
    return { store, trk };
  };

  const commitStore = (store: ReloadPoseStore) => {
    setReloadPoseStore(store);
    saveReloadPosesLocal(store);
    rebuildKeyDots();
  };

  const getNearestKey = (create = false): { store: ReloadPoseStore; key: ReloadPoseKey | null } => {
    const { store, trk } = ensureTrack();
    let best: ReloadPoseKey | null = null;
    let bestD = 0.025;
    for (const ke of trk.keys) {
      const d = Math.abs(ke.t - k);
      if (d < bestD) {
        bestD = d;
        best = ke;
      }
    }
    if (!best && create) {
      best = { t: Math.round(k * 1000) / 1000 };
      trk.keys.push(best);
      trk.keys.sort((a, b) => a.t - b.t);
    }
    return { store, key: best };
  };

  const readActiveOffset = (): HandOffset => {
    const trk = getReloadPoseStore()[gunId]?.[action];
    if (!trk || trk.keys.length === 0) return {};
    const sorted = [...trk.keys].sort((a, b) => a.t - b.t);
    let near = sorted[0];
    let best = Math.abs(near.t - k);
    for (const ke of sorted) {
      const d = Math.abs(ke.t - k);
      if (d < best) {
        best = d;
        near = ke;
      }
    }
    return (near[target] as HandOffset | undefined) ?? {};
  };

  const writeActiveOffset = (mut: (o: HandOffset) => void) => {
    const { store, key } = getNearestKey(true);
    if (!key) return;
    const obj = ((key[target] as HandOffset | undefined) ??= {});
    mut(obj);
    commitStore(store);
    rebuildSliders();
  };

  const makeAxisSlider = (
    lbl: string,
    min: number,
    max: number,
    step: number,
    val: number,
    scaleShown: number,
    onChange: (v: number) => void,
  ) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:grid;grid-template-columns:72px 1fr 56px;align-items:center;gap:6px';
    const sp = document.createElement('span');
    sp.textContent = lbl;
    const rng = document.createElement('input');
    rng.type = 'range';
    rng.min = String(min);
    rng.max = String(max);
    rng.step = String(step);
    rng.value = String(val);
    const num = document.createElement('input');
    num.type = 'number';
    num.step = String(step * scaleShown);
    num.value = (val * scaleShown).toFixed(scaleShown === 1 ? 3 : 1);
    num.style.cssText = 'width:100%;background:#13151a;color:#eee;border:1px solid #3c3e46;border-radius:3px;padding:2px 4px;font-variant-numeric:tabular-nums';
    rng.addEventListener('input', () => {
      const nv = Number(rng.value);
      num.value = (nv * scaleShown).toFixed(scaleShown === 1 ? 3 : 1);
      onChange(nv);
    });
    num.addEventListener('change', () => {
      const nv = Math.max(min, Math.min(max, Number(num.value) / scaleShown));
      rng.value = String(nv);
      onChange(nv);
    });
    row.append(sp, rng, num);
    slidersWrap.append(row);
  };

  const rebuildSliders = () => {
    slidersWrap.innerHTML = '';
    const off = readActiveOffset();
    const pos = off.pos ?? [0, 0, 0];
    const rot = off.rot ?? [0, 0, 0];
    for (let a = 0; a < 3; a++) {
      const axis = ['X', 'Y', 'Z'][a];
      makeAxisSlider(`Pos ${axis} (m)`, -0.25, 0.25, 0.002, pos[a], 1, (v) =>
        writeActiveOffset((o) => {
          const p = (o.pos ??= [0, 0, 0]);
          p[a] = v;
        }),
      );
    }
    for (let a = 0; a < 3; a++) {
      const axis = ['X', 'Y', 'Z'][a];
      makeAxisSlider(`Rot ${axis} (°)`, -Math.PI, Math.PI, DEG2RAD, rot[a], RAD2DEG, (v) =>
        writeActiveOffset((o) => {
          const r = (o.rot ??= [0, 0, 0]);
          r[a] = v;
        }),
      );
    }
    if (target === 'left' || target === 'right') {
      makeAxisSlider('Wrist (°)', -Math.PI * 0.5, Math.PI * 0.5, DEG2RAD, off.wristTilt ?? 0, RAD2DEG, (v) =>
        writeActiveOffset((o) => {
          o.wristTilt = v;
        }),
      );
      const pole = off.elbowPole ?? [0, 0, 0];
      for (let a = 0; a < 3; a++) {
        const axis = ['X', 'Y', 'Z'][a];
        makeAxisSlider(`Pole ${axis}`, -1, 1, 0.02, pole[a], 1, (v) =>
          writeActiveOffset((o) => {
            const ep = (o.elbowPole ??= [0, 0, 0]);
            ep[a] = v;
          }),
        );
      }
      const fpSel = document.createElement('select');
      fpSel.style.cssText = 'background:#13151a;color:#eee;border:1px solid #3c3e46;padding:3px 6px;border-radius:3px';
      for (const fp of ['', ...HAND_POSES] as const) {
        const o = document.createElement('option');
        o.value = fp;
        o.textContent = fp || '(Auto finger pose)';
        if ((off.fingerPose ?? '') === fp) o.selected = true;
        fpSel.append(o);
      }
      fpSel.addEventListener('change', () =>
        writeActiveOffset((o) => {
          o.fingerPose = fpSel.value as HandPose | '';
        }),
      );
      slidersWrap.append(qRow('Fingers', fpSel));
    }
  };

  const rebuildKeyDots = () => {
    keyDots.innerHTML = '';
    const trk = getReloadPoseStore()[gunId]?.[action];
    if (!trk) return;
    interpSel.value = trk.interp;
    for (const ke of trk.keys) {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.title = `Key @ t=${ke.t.toFixed(3)}`;
      dot.style.cssText = `position:absolute;top:2px;width:8px;height:8px;transform:translateX(-4px) rotate(45deg);border:1px solid #fff;background:${Math.abs(ke.t - k) < 0.025 ? '#f5b041' : '#58a6ff'};cursor:pointer;padding:0`;
      dot.style.left = `${ke.t * 100}%`;
      dot.addEventListener('click', () => {
        k = ke.t;
        scrub.value = String(k);
        rebuildSliders();
        rebuildKeyDots();
      });
      keyDots.append(dot);
    }
  };

  const setTarget = (t: TargetKind) => {
    target = t;
    for (const [kBtn, el] of Object.entries(tabBtns) as [TargetKind, HTMLButtonElement][]) {
      el.style.background = kBtn === t ? '#3c4b64' : '#26282e';
      el.style.borderColor = kBtn === t ? '#7098d8' : '#4a4a42';
    }
    rebuildSliders();
  };

  keyRow.append(
    makeBtn('+ Key', () => {
      const { store } = getNearestKey(true);
      commitStore(store);
      rebuildSliders();
      statusLine.textContent = `Key set at t=${k.toFixed(3)}`;
    }, true),
    makeBtn('Del Key', () => {
      const { store, trk } = ensureTrack();
      const idx = trk.keys.findIndex((ke) => Math.abs(ke.t - k) < 0.025);
      if (idx >= 0) {
        trk.keys.splice(idx, 1);
        commitStore(store);
        rebuildSliders();
        statusLine.textContent = 'Deleted nearest key.';
      }
    }),
    makeBtn('Copy', () => {
      const { key } = getNearestKey(false);
      if (!key) return;
      clipboard = {
        gun: clonePart(key.gun),
        left: cloneHand(key.left),
        right: cloneHand(key.right),
        mag: clonePart(key.mag),
      };
      statusLine.textContent = `Copied key @ t=${key.t.toFixed(3)}`;
    }),
    makeBtn('Paste', () => {
      if (!clipboard) return;
      const { store, key } = getNearestKey(true);
      if (!key) return;
      key.gun = clonePart(clipboard.gun);
      key.left = cloneHand(clipboard.left);
      key.right = cloneHand(clipboard.right);
      key.mag = clonePart(clipboard.mag);
      commitStore(store);
      rebuildSliders();
      statusLine.textContent = `Pasted key @ t=${k.toFixed(3)}`;
    }),
    interpSel,
    gModeBtn,
  );

  interpSel.addEventListener('change', () => {
    const { store, trk } = ensureTrack();
    trk.interp = interpSel.value as 'ease' | 'linear';
    commitStore(store);
  });

  ioRow.append(
    makeBtn('Save JSON', async () => {
      const store = getReloadPoseStore();
      saveReloadPosesLocal(store);
      try {
        const res = await fetch('/__reloadposes', { method: 'POST', body: JSON.stringify(store, null, 2) });
        statusLine.textContent = res.ok ? 'Saved public/data/reloadPoses.json' : `Saved locally (HTTP ${res.status})`;
      } catch {
        statusLine.textContent = 'Saved in localStorage (dev endpoint unavailable).';
      }
    }, true),
    makeBtn('Reload', async () => {
      await loadReloadPoses(true);
      rebuildKeyDots();
      rebuildSliders();
      statusLine.textContent = 'Reloaded poses.';
    }),
    makeBtn('Reset Key', () => {
      const { store, trk } = ensureTrack();
      const idx = trk.keys.findIndex((ke) => Math.abs(ke.t - k) < 0.025);
      if (idx >= 0) trk.keys.splice(idx, 1);
      commitStore(store);
      rebuildSliders();
    }),
    makeBtn('Reset Action', () => {
      const store = cloneStore(getReloadPoseStore());
      if (store[gunId]) delete store[gunId]![action];
      commitStore(store);
      rebuildSliders();
    }),
    makeBtn('Reset Gun', () => {
      const store = cloneStore(getReloadPoseStore());
      delete store[gunId];
      commitStore(store);
      rebuildSliders();
    }),
    makeBtn('Export', () => {
      const blob = new Blob([JSON.stringify(getReloadPoseStore(), null, 2) + '\n'], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'reloadPoses.json';
      a.click();
      URL.revokeObjectURL(a.href);
    }),
    makeBtn('Import', () => importInput.click()),
  );

  importInput.addEventListener('change', async () => {
    const f = importInput.files?.[0];
    if (!f) return;
    try {
      const parsed = JSON.parse(await f.text()) as ReloadPoseStore;
      commitStore(parsed);
      rebuildSliders();
      statusLine.textContent = `Imported ${f.name}`;
    } catch (e) {
      statusLine.textContent = `Invalid JSON: ${String(e)}`;
    }
    importInput.value = '';
  });

  const tlRow = document.createElement('div');
  tlRow.style.cssText = 'display:flex;align-items:center;gap:6px';
  tlRow.append(playBtn, spdSel, camBtn, tVal);

  root.append(
    head,
    qRow('Weapon', gunSel),
    qRow('Action', actSel),
    tabsWrap,
    tlRow,
    scrub,
    keyDots,
    keyRow,
    slidersWrap,
    ioRow,
    importInput,
    statusLine,
  );

  gunSel.addEventListener('change', () => {
    gunId = gunSel.value as GunId;
    vm.forceGunImmediate(gunId);
    rebuildKeyDots();
    rebuildSliders();
  });
  actSel.addEventListener('change', () => {
    action = actSel.value as ActionName;
    rebuildKeyDots();
    rebuildSliders();
  });
  scrub.addEventListener('input', () => {
    k = Number(scrub.value);
    playing = false;
    playBtn.textContent = 'Play';
    rebuildSliders();
    rebuildKeyDots();
  });
  spdSel.addEventListener('change', () => {
    speed = Number(spdSel.value) || 0.5;
  });

  // 3D viewport orbit & gizmo interaction
  const canvas = ctx.renderer.gl.domElement;
  const raycaster = new Raycaster();
  const ndc = new Vector2();
  let dragKind: 'orbit' | 'gizmo' | null = null;
  let dragAxis: 'x' | 'y' | 'z' | null = null;
  let lastClientX = 0;
  let lastClientY = 0;

  const restoreCamera = () => {
    vm.camera.position.copy(savedCamPos);
    vm.camera.quaternion.copy(savedCamQuat);
    vm.camera.fov = savedFov;
    vm.camera.updateProjectionMatrix();
  };

  const applyClipHighlight = (clippingReasons: string[]) => {
    const mesh = vm.arms.mesh;
    if (!mesh) return;
    const mat = mesh.material as Material as MeshStandardMaterial;
    if (!mat?.emissive) return;
    if (!emissiveSaved) {
      prevArmsEmissive = mat.emissive.getHex();
      emissiveSaved = true;
    }
    if (clippingReasons.length > 0) {
      mat.emissive.setHex(0x991515);
      mat.emissiveIntensity = 0.85;
      clipBadge.style.background = '#5a1616';
      clipBadge.style.color = '#ff8888';
      clipBadge.textContent = `CLIP: ${clippingReasons.join(', ')}`;
    } else {
      mat.emissive.setHex(prevArmsEmissive);
      mat.emissiveIntensity = 1;
      clipBadge.style.background = '#1e3a28';
      clipBadge.style.color = '#7ee29a';
      clipBadge.textContent = 'CLEAR';
    }
  };

  const gunBox = new Box3();
  const tmpMid = new Vector3();
  const checkClipping = (): string[] => {
    const reasons: string[] = [];
    const gm = vm.gunModel;
    if (!gm) return reasons;
    gm.parts.body.updateWorldMatrix(true, false);
    gunBox.setFromObject(gm.parts.body).expandByScalar(-0.015);
    const L = vm.rig.left.pose;
    const R = vm.rig.right.pose;
    tmpMid.lerpVectors(L.elbow, vm.gunPose.leftGrip, 0.5);
    if (!gunBox.isEmpty() && (gunBox.containsPoint(tmpMid) || gunBox.containsPoint(L.elbow))) reasons.push('L-arm/gun');
    tmpMid.lerpVectors(R.elbow, vm.gunPose.rightGrip, 0.5);
    if (!gunBox.isEmpty() && (gunBox.containsPoint(tmpMid) || gunBox.containsPoint(R.elbow))) reasons.push('R-arm/gun');
    const inTorso = (pt: Vector3) => Math.abs(pt.x) < 0.13 && pt.y < -0.14 && pt.z > -0.06;
    if (inTorso(vm.gunPose.leftGrip) || inTorso(L.elbow)) reasons.push('L-body');
    if (inTorso(vm.gunPose.rightGrip) || inTorso(R.elbow)) reasons.push('R-body');
    return reasons;
  };

  const tick = (now: number) => {
    if (!open) return;
    const dt = lastNow ? Math.min(0.05, (now - lastNow) / 1000) : 0;
    lastNow = now;
    if (playing && dt > 0) {
      k = (k + dt * speed) % 1;
      scrub.value = k.toFixed(3);
    }
    tVal.textContent = k.toFixed(2);
    const vmAction: GunAction = action === 'aim' ? 'idle' : action;
    vm.editorPreview = { gunId, action: vmAction, k, ads: action === 'aim' };
    vm.syncEditorPreview(dt > 0 ? dt : 0.016);
    if (freeCam) {
      const targetPt = new Vector3(0, -0.1, -0.32);
      const cp = Math.cos(orbitPitch);
      vm.camera.position.set(
        targetPt.x + Math.sin(orbitYaw) * cp * orbitDist,
        targetPt.y + Math.sin(orbitPitch) * orbitDist,
        targetPt.z + Math.cos(orbitYaw) * cp * orbitDist,
      );
      vm.camera.lookAt(targetPt);
    }
    const anchor =
      target === 'gun'
        ? vm.gunPose.pos
        : target === 'left'
          ? vm.gunPose.leftGrip
          : target === 'right'
            ? vm.gunPose.rightGrip
            : vm.gunPose.magPos;
    gizmo.position.copy(anchor);
    gizmo.visible = true;
    applyClipHighlight(checkClipping());
    ctx.renderer.gl.render(vm.scene, vm.camera);
    rafId = requestAnimationFrame(tick);
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (!open) return;
    const rect = canvas.getBoundingClientRect();
    ndc.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -(((e.clientY - rect.top) / rect.height) * 2 - 1));
    raycaster.setFromCamera(ndc, vm.camera);
    const hits = raycaster.intersectObject(gizmo, true);
    if (hits.length > 0 && hits[0].object.userData.axis) {
      dragKind = 'gizmo';
      dragAxis = hits[0].object.userData.axis as 'x' | 'y' | 'z';
      e.stopImmediatePropagation();
      e.preventDefault();
    } else if (freeCam && e.button === 0) {
      dragKind = 'orbit';
      e.stopImmediatePropagation();
    }
    lastClientX = e.clientX;
    lastClientY = e.clientY;
  });

  window.addEventListener('pointermove', (e) => {
    if (!open || !dragKind) return;
    const dx = e.clientX - lastClientX;
    const dy = e.clientY - lastClientY;
    lastClientX = e.clientX;
    lastClientY = e.clientY;
    if (dragKind === 'orbit') {
      orbitYaw -= dx * 0.008;
      orbitPitch = Math.max(-1.2, Math.min(1.2, orbitPitch + dy * 0.008));
    } else if (dragKind === 'gizmo' && dragAxis) {
      const idx = dragAxis === 'x' ? 0 : dragAxis === 'y' ? 1 : 2;
      const delta = (dx - dy) * (gizmoMode === 'move' ? 0.0008 : 0.008);
      writeActiveOffset((o) => {
        if (gizmoMode === 'move') {
          const p = (o.pos ??= [0, 0, 0]);
          p[idx] = Math.max(-0.25, Math.min(0.25, p[idx] + delta));
        } else {
          const r = (o.rot ??= [0, 0, 0]);
          r[idx] = Math.max(-Math.PI, Math.min(Math.PI, r[idx] + delta));
        }
      });
    }
  });

  window.addEventListener('pointerup', () => {
    dragKind = null;
    dragAxis = null;
  });

  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!open || !freeCam) return;
      orbitDist = Math.max(0.22, Math.min(1.6, orbitDist + Math.sign(e.deltaY) * 0.05));
      e.preventDefault();
    },
    { passive: false },
  );

  const setOpen = (next: boolean) => {
    if (open === next) return;
    open = next;
    root.style.display = open ? 'flex' : 'none';
    if (open) {
      savedCamPos.copy(vm.camera.position);
      savedCamQuat.copy(vm.camera.quaternion);
      savedFov = vm.camera.fov;
      ctx.loop.pause('menu');
      ctx.events.emit('ui:modal', { open: true });
      if (document.pointerLockElement) document.exitPointerLock();
      gunId = (vm.gun ?? 'rifle_ak') as GunId;
      gunSel.value = gunId;
      actSel.value = action;
      setTarget(target);
      rebuildKeyDots();
      lastNow = 0;
      rafId = requestAnimationFrame(tick);
    } else {
      cancelAnimationFrame(rafId);
      gizmo.visible = false;
      vm.editorPreview = null;
      applyClipHighlight([]);
      restoreCamera();
      for (const m of axisMats) m.needsUpdate = false;
      ctx.events.emit('ui:modal', { open: false });
      ctx.loop.resume('menu');
    }
  };

  window.addEventListener('keydown', (e) => {
    if (e.code === 'F8' && !e.repeat) {
      e.preventDefault();
      setOpen(!open);
    }
  });

  if (openOnBoot) setOpen(true);
}
