import {
  AmbientLight,
  Box3,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DirectionalLight,
  Group,
  HemisphereLight,
  type Material,
  Mesh,
  MeshBasicMaterial,
  type MeshStandardMaterial,
  type Quaternion,
  Raycaster,
  Vector2,
  Vector3,
} from 'three';
import type { GameContext } from '../GameContext';
import { HAND_POSES, type HandPose } from '../characters/hands';
import type { WorldScene } from '../scenes/WorldScene';
import {
  cloneHand,
  clonePart,
  cloneStore,
  getReloadPoseStore,
  type HandOffset,
  loadReloadPoses,
  type PartOffset,
  type PinnedHand,
  type PinnedPart,
  type ReloadPoseKey,
  type ReloadPoseStore,
  sampleTrack,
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

const ACTION_LABELS: Record<ActionName, string> = {
  idle: 'Спокойно (idle)',
  aim: 'Прицел (aim)',
  reload: 'Такт. перезарядка (reload)',
  reloadEmpty: 'Полная перезарядка (reloadEmpty)',
  checkMag: 'Проверка магазина (checkMag)',
  checkChamber: 'Проверка патронника (checkChamber)',
  unjam: 'Устранение клина (unjam)',
  loadStart: 'Начало заряжания (loadStart)',
  loadOne: 'Заряжание патрона (loadOne)',
  loadEnd: 'Конец заряжания (loadEnd)',
  cycle: 'Затвор (cycle)',
  inspect: 'Осмотр (inspect)',
};

const TAB_LABELS: Record<TargetKind, string> = {
  gun: 'Оружие',
  left: 'Левая рука',
  right: 'Правая рука',
  mag: 'Магазин',
};

const TARGET_KINDS: readonly TargetKind[] = ['gun', 'left', 'right', 'mag'];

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

  // Studio lights & backdrop while editing so fingers, mags and dark weapon parts are clearly visible.
  const studioLights = new Group();
  studioLights.name = 'reloadPoseEditor:studioLights';
  studioLights.visible = false;
  const keyLight = new DirectionalLight(0xfff6e8, 1.8);
  keyLight.position.set(0.8, 1.4, 1.2);
  const fillLight = new DirectionalLight(0xc8dcff, 1.1);
  fillLight.position.set(-1.0, -0.4, 0.9);
  studioLights.add(new AmbientLight(0xffffff, 1.5), new HemisphereLight(0xf6f8ff, 0x707888, 1.1), keyLight, fillLight);
  vm.scene.add(studioLights);

  const studioBg = new Color(0x3a404c);
  let savedSceneBg = vm.scene.background;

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
  titleEl.textContent = 'Редактор поз и перезарядки (F8)';
  const clipBadge = document.createElement('span');
  clipBadge.style.cssText = 'padding:2px 6px;border-radius:3px;font-size:11px;font-weight:600;background:#1e3a28;color:#7ee29a';
  clipBadge.textContent = 'ЧИСТО';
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
    o.textContent = ACTION_LABELS[a];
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
  const playBtn = makeBtn('Старт', () => {
    playing = !playing;
    playBtn.textContent = playing ? 'Пауза' : 'Старт';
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
  const camBtn = makeBtn('От 1-го лица', () => {
    freeCam = !freeCam;
    camBtn.textContent = freeCam ? 'Свободная камера' : 'От 1-го лица';
    if (!freeCam) restoreCamera();
  });
  const keyDots = document.createElement('div');
  keyDots.style.cssText = 'position:relative;height:14px;background:#16181d;border:1px solid #30323a;border-radius:3px';

  // Target + Pin + Gizmo mode tabs
  const tabsWrap = document.createElement('div');
  tabsWrap.style.cssText = 'display:grid;grid-template-columns:repeat(4,1fr);gap:4px';
  const tabBtns: Record<TargetKind, HTMLButtonElement> = {
    gun: makeBtn(TAB_LABELS.gun, () => setTarget('gun')),
    left: makeBtn(TAB_LABELS.left, () => setTarget('left')),
    right: makeBtn(TAB_LABELS.right, () => setTarget('right')),
    mag: makeBtn(TAB_LABELS.mag, () => setTarget('mag')),
  };
  tabsWrap.append(tabBtns.gun, tabBtns.left, tabBtns.right, tabBtns.mag);
  const pinRow = document.createElement('div');
  pinRow.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:4px';
  const pinPartBtn = makeBtn('Закрепить деталь', () => togglePinPart());
  const pinAllBtn = makeBtn('Закрепить всё', () => togglePinAll());
  pinRow.append(pinPartBtn, pinAllBtn);
  const gModeBtn = makeBtn('Гизмо: Сдвиг', () => {
    gizmoMode = gizmoMode === 'move' ? 'rotate' : 'move';
    gModeBtn.textContent = gizmoMode === 'move' ? 'Гизмо: Сдвиг' : 'Гизмо: Поворот';
  });

  // Keyframe controls
  const interpSel = document.createElement('select');
  interpSel.style.cssText = 'background:#1c1e24;color:#eee;border:1px solid #444;padding:3px 6px;border-radius:4px';
  for (const [m, lbl] of [
    ['ease', 'Плавно'],
    ['linear', 'Линейно'],
  ] as const) {
    const o = document.createElement('option');
    o.value = m;
    o.textContent = lbl;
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

  const roundV3 = (v: Vector3): [number, number, number] => [
    Math.round(v.x * 1e5) / 1e5,
    Math.round(v.y * 1e5) / 1e5,
    Math.round(v.z * 1e5) / 1e5,
  ];
  const roundQ = (q: Quaternion): [number, number, number, number] => [
    Math.round(q.x * 1e6) / 1e6,
    Math.round(q.y * 1e6) / 1e6,
    Math.round(q.z * 1e6) / 1e6,
    Math.round(q.w * 1e6) / 1e6,
  ];

  const refreshPinUI = () => {
    const pinned = getReloadPoseStore()[gunId]?.[action]?.pinned;
    let allPinned = true;
    for (const tk of TARGET_KINDS) {
      const isPinned = !!pinned?.[tk];
      if (!isPinned) allPinned = false;
      tabBtns[tk].textContent = `${isPinned ? '🔒 ' : ''}${TAB_LABELS[tk]}`;
    }
    const curPinned = !!pinned?.[target];
    pinPartBtn.textContent = curPinned ? 'Открепить деталь' : 'Закрепить деталь';
    pinPartBtn.style.background = curPinned ? '#47361c' : '#26282e';
    pinPartBtn.style.borderColor = curPinned ? '#8c6834' : '#4a4a42';
    pinAllBtn.textContent = allPinned ? 'Открепить всё' : 'Закрепить всё';
    pinAllBtn.style.background = allPinned ? '#47361c' : '#26282e';
    pinAllBtn.style.borderColor = allPinned ? '#8c6834' : '#4a4a42';
  };

  const commitStore = (store: ReloadPoseStore) => {
    setReloadPoseStore(store);
    saveReloadPosesLocal(store);
    rebuildKeyDots();
    refreshPinUI();
  };

  const capturePin = (tk: TargetKind): PinnedPart | PinnedHand => {
    const gp = vm.gunPose;
    if (tk === 'gun') return { basePos: roundV3(gp.pos), baseQ: roundQ(gp.q) };
    if (tk === 'mag') return { basePos: roundV3(gp.magPos), baseQ: roundQ(gp.magQ) };
    const isL = tk === 'left';
    const pos = isL ? gp.leftGrip : gp.rightGrip;
    const q = isL ? gp.leftQ : gp.rightQ;
    const pole = isL ? gp.elbowPoleL : gp.elbowPoleR;
    const fp = isL ? gp.leftPose : gp.rightPose;
    const hand: PinnedHand = { basePos: roundV3(pos), baseQ: roundQ(q) };
    if (pole && (pole.x || pole.y || pole.z)) hand.elbowPole = roundV3(pole);
    if (fp) hand.fingerPose = fp;
    return hand;
  };

  const syncLivePreview = () => {
    const vmAction: GunAction = action === 'aim' ? 'idle' : action;
    vm.editorPreview = { gunId, action: vmAction, k, ads: action === 'aim' };
    vm.syncEditorPreview(0);
  };

  function togglePinPart(): void {
    syncLivePreview();
    const { store, trk } = ensureTrack();
    const pinned = (trk.pinned ??= {});
    if (pinned[target]) {
      delete pinned[target];
      if (Object.keys(pinned).length === 0) delete trk.pinned;
      commitStore(store);
      rebuildSliders();
      statusLine.textContent = `Деталь «${TAB_LABELS[target]}» откреплена.`;
    } else {
      (pinned as Record<TargetKind, PinnedPart | PinnedHand>)[target] = capturePin(target);
      commitStore(store);
      rebuildSliders();
      statusLine.textContent = `Деталь «${TAB_LABELS[target]}» закреплена на всю анимацию.`;
    }
  }

  function togglePinAll(): void {
    syncLivePreview();
    const { store, trk } = ensureTrack();
    const pinned = trk.pinned;
    const allPinned = TARGET_KINDS.every((tk) => !!pinned?.[tk]);
    if (allPinned) {
      delete trk.pinned;
      commitStore(store);
      rebuildSliders();
      statusLine.textContent = 'Закрепление снято со всех деталей.';
    } else {
      const next = (trk.pinned ??= {});
      for (const tk of TARGET_KINDS) {
        if (!next[tk]) (next as Record<TargetKind, PinnedPart | PinnedHand>)[tk] = capturePin(tk);
      }
      commitStore(store);
      rebuildSliders();
      statusLine.textContent = 'Все детали закреплены на всю анимацию (0..1).';
    }
  }

  const getNearestKey = (create = false): { store: ReloadPoseStore; key: ReloadPoseKey | null; created: boolean } => {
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
    let created = false;
    if (!best && create) {
      best = { t: Math.round(k * 1000) / 1000 };
      trk.keys.push(best);
      trk.keys.sort((a, b) => a.t - b.t);
      created = true;
    }
    return { store, key: best, created };
  };

  const readActiveOffset = (): HandOffset => {
    const trk = getReloadPoseStore()[gunId]?.[action];
    if (!trk) return {};
    const pinOff = trk.pinned?.[target] as HandOffset | undefined;
    if (pinOff) return pinOff;
    return (sampleTrack(trk, k)?.[target] as HandOffset | undefined) ?? {};
  };

  const sliderBindings: { read: (o: HandOffset) => number; scale: number; rng: HTMLInputElement; num: HTMLInputElement }[] = [];

  const syncSliderValues = () => {
    const off = readActiveOffset();
    for (const b of sliderBindings) {
      const v = b.read(off);
      b.rng.value = String(v);
      b.num.value = (v * b.scale).toFixed(b.scale === 1 ? 3 : 1);
    }
  };

  const seedTargetOffset = (trkBefore: ReturnType<typeof ensureTrack>['trk'] | undefined, key: ReloadPoseKey, tk: TargetKind): HandOffset => {
    const existing = key[tk] as HandOffset | undefined;
    if (existing) return existing;
    const sampled = trkBefore ? (sampleTrack(trkBefore, k)?.[tk] as HandOffset | undefined) : undefined;
    const seeded =
      tk === 'left' || tk === 'right'
        ? (cloneHand(sampled) ?? {})
        : ((clonePart(sampled) as HandOffset | undefined) ?? {});
    (key as Record<TargetKind, HandOffset | undefined>)[tk] = seeded;
    return seeded;
  };

  const writeActiveOffset = (mut: (o: HandOffset) => void, liveOnly = false) => {
    const curTrk = getReloadPoseStore()[gunId]?.[action];
    const curPin = curTrk?.pinned?.[target];
    if (curPin) {
      const { store, trk } = ensureTrack();
      const pinObj = trk.pinned?.[target] as HandOffset | undefined;
      if (pinObj) {
        mut(pinObj);
        if (liveOnly) {
          setReloadPoseStore(store);
          syncSliderValues();
        } else {
          commitStore(store);
          rebuildSliders();
        }
        return;
      }
    }
    const { store, key, created } = getNearestKey(true);
    if (!key) return;
    const obj = seedTargetOffset(curTrk, key, target);
    mut(obj);
    if (liveOnly) {
      setReloadPoseStore(store);
      if (created) rebuildKeyDots();
      syncSliderValues();
    } else {
      commitStore(store);
      rebuildSliders();
    }
  };

  const makeAxisSlider = (
    lbl: string,
    min: number,
    max: number,
    step: number,
    read: (o: HandOffset) => number,
    scaleShown: number,
    onChange: (v: number, liveOnly: boolean) => void,
  ) => {
    const val = read(readActiveOffset());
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
      onChange(nv, true);
    });
    rng.addEventListener('change', () => {
      saveReloadPosesLocal(getReloadPoseStore());
      rebuildKeyDots();
      refreshPinUI();
    });
    num.addEventListener('change', () => {
      const nv = Math.max(min, Math.min(max, Number(num.value) / scaleShown));
      rng.value = String(nv);
      onChange(nv, false);
    });
    sliderBindings.push({ read, scale: scaleShown, rng, num });
    row.append(sp, rng, num);
    slidersWrap.append(row);
  };

  const rebuildSliders = () => {
    slidersWrap.innerHTML = '';
    sliderBindings.length = 0;
    const off = readActiveOffset();
    for (let a = 0; a < 3; a++) {
      const axis = ['X', 'Y', 'Z'][a];
      makeAxisSlider(
        `Поз. ${axis} (м)`,
        -0.5,
        0.5,
        0.002,
        (o) => o.pos?.[a] ?? 0,
        1,
        (v, liveOnly) =>
          writeActiveOffset((o) => {
            const p = (o.pos ??= [0, 0, 0]);
            p[a] = v;
          }, liveOnly),
      );
    }
    for (let a = 0; a < 3; a++) {
      const axis = ['X', 'Y', 'Z'][a];
      makeAxisSlider(
        `Пов. ${axis} (°)`,
        -Math.PI,
        Math.PI,
        DEG2RAD,
        (o) => o.rot?.[a] ?? 0,
        RAD2DEG,
        (v, liveOnly) =>
          writeActiveOffset((o) => {
            const r = (o.rot ??= [0, 0, 0]);
            r[a] = v;
          }, liveOnly),
      );
    }
    if (target === 'left' || target === 'right') {
      makeAxisSlider(
        'Кисть (°)',
        -Math.PI * 0.5,
        Math.PI * 0.5,
        DEG2RAD,
        (o) => o.wristTilt ?? 0,
        RAD2DEG,
        (v, liveOnly) =>
          writeActiveOffset((o) => {
            o.wristTilt = v;
          }, liveOnly),
      );
      for (let a = 0; a < 3; a++) {
        const axis = ['X', 'Y', 'Z'][a];
        makeAxisSlider(
          `Локоть ${axis}`,
          -1,
          1,
          0.02,
          (o) => o.elbowPole?.[a] ?? 0,
          1,
          (v, liveOnly) =>
            writeActiveOffset((o) => {
              const ep = (o.elbowPole ??= [0, 0, 0]);
              ep[a] = v;
            }, liveOnly),
        );
      }
      const fpSel = document.createElement('select');
      fpSel.style.cssText = 'background:#13151a;color:#eee;border:1px solid #3c3e46;padding:3px 6px;border-radius:3px';
      for (const fp of ['', ...HAND_POSES] as const) {
        const o = document.createElement('option');
        o.value = fp;
        o.textContent = fp || '(Авто поза пальцев)';
        if ((off.fingerPose ?? '') === fp) o.selected = true;
        fpSel.append(o);
      }
      fpSel.addEventListener('change', () =>
        writeActiveOffset((o) => {
          o.fingerPose = fpSel.value as HandPose | '';
        }),
      );
      slidersWrap.append(qRow('Пальцы', fpSel));
    }
  };

  const rebuildKeyDots = () => {
    keyDots.innerHTML = '';
    const trk = getReloadPoseStore()[gunId]?.[action];
    if (!trk) return;
    interpSel.value = trk.interp;
    for (const ke of trk.keys) {
      const hasTarget = ke[target] !== undefined;
      const nearNow = Math.abs(ke.t - k) < 0.025;
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.title = hasTarget ? `Ключ (${TAB_LABELS[target]}) @ t=${ke.t.toFixed(3)}` : `Ключ (другая деталь) @ t=${ke.t.toFixed(3)}`;
      const bg = hasTarget ? (nearNow ? '#f5b041' : '#58a6ff') : '#4b5263';
      const sz = hasTarget ? 8 : 6;
      const top = hasTarget ? 2 : 3;
      dot.style.cssText = `position:absolute;top:${top}px;width:${sz}px;height:${sz}px;transform:translateX(-${sz / 2}px) rotate(45deg);border:1px solid ${hasTarget ? '#fff' : '#8b93a6'};background:${bg};opacity:${hasTarget ? 1 : 0.55};z-index:${hasTarget ? 2 : 1};cursor:pointer;padding:0`;
      dot.style.left = `${ke.t * 100}%`;
      dot.addEventListener('click', () => {
        k = ke.t;
        scrub.value = String(k);
        vm.rig.reset();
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
    rebuildKeyDots();
    refreshPinUI();
  };

  keyRow.append(
    makeBtn('+ Ключ', () => {
      const curTrk = getReloadPoseStore()[gunId]?.[action];
      const { store, key } = getNearestKey(true);
      if (key) seedTargetOffset(curTrk, key, target);
      commitStore(store);
      rebuildSliders();
      statusLine.textContent = `Ключ сохранён @ t=${k.toFixed(3)}`;
    }, true),
    makeBtn('Обнулить деталь', () => {
      writeActiveOffset((o) => {
        o.pos = [0, 0, 0];
        o.rot = [0, 0, 0];
        if (target === 'left' || target === 'right') o.wristTilt = 0;
      });
      statusLine.textContent = `Деталь «${TAB_LABELS[target]}» обнулена @ t=${k.toFixed(3)}`;
    }),
    makeBtn('Удалить ключ', () => {
      const { store, trk } = ensureTrack();
      const idx = trk.keys.findIndex((ke) => Math.abs(ke.t - k) < 0.025);
      if (idx >= 0) {
        trk.keys.splice(idx, 1);
        commitStore(store);
        rebuildSliders();
        statusLine.textContent = 'Ближайший ключ удалён.';
      }
    }),
    makeBtn('Копировать', () => {
      const { key } = getNearestKey(false);
      if (!key) return;
      clipboard = {
        gun: clonePart(key.gun),
        left: cloneHand(key.left),
        right: cloneHand(key.right),
        mag: clonePart(key.mag),
      };
      statusLine.textContent = `Ключ скопирован @ t=${key.t.toFixed(3)}`;
    }),
    makeBtn('Вставить', () => {
      if (!clipboard) return;
      const { store, key } = getNearestKey(true);
      if (!key) return;
      key.gun = clonePart(clipboard.gun);
      key.left = cloneHand(clipboard.left);
      key.right = cloneHand(clipboard.right);
      key.mag = clonePart(clipboard.mag);
      commitStore(store);
      rebuildSliders();
      statusLine.textContent = `Ключ вставлен @ t=${k.toFixed(3)}`;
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
    makeBtn('Сохранить JSON', async () => {
      const store = getReloadPoseStore();
      saveReloadPosesLocal(store);
      try {
        const res = await fetch('/__reloadposes', { method: 'POST', body: JSON.stringify(store, null, 2) });
        statusLine.textContent = res.ok ? 'Сохранено в public/data/reloadPoses.json' : `Сохранено локально (HTTP ${res.status})`;
      } catch {
        statusLine.textContent = 'Сохранено в localStorage (dev-сервер недоступен).';
      }
    }, true),
    makeBtn('Перезагрузить', async () => {
      await loadReloadPoses(true);
      rebuildKeyDots();
      rebuildSliders();
      refreshPinUI();
      statusLine.textContent = 'Позы перезагружены.';
    }),
    makeBtn('Сброс ключа', () => {
      const { store, trk } = ensureTrack();
      const idx = trk.keys.findIndex((ke) => Math.abs(ke.t - k) < 0.025);
      if (idx >= 0) trk.keys.splice(idx, 1);
      commitStore(store);
      rebuildSliders();
    }),
    makeBtn('Сброс действия', () => {
      const store = cloneStore(getReloadPoseStore());
      if (store[gunId]) delete store[gunId]![action];
      commitStore(store);
      rebuildSliders();
    }),
    makeBtn('Сброс оружия', () => {
      const store = cloneStore(getReloadPoseStore());
      delete store[gunId];
      commitStore(store);
      rebuildSliders();
    }),
    makeBtn('Экспорт', () => {
      const blob = new Blob([JSON.stringify(getReloadPoseStore(), null, 2) + '\n'], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'reloadPoses.json';
      a.click();
      URL.revokeObjectURL(a.href);
    }),
    makeBtn('Импорт', () => importInput.click()),
  );

  importInput.addEventListener('change', async () => {
    const f = importInput.files?.[0];
    if (!f) return;
    try {
      const parsed = JSON.parse(await f.text()) as ReloadPoseStore;
      commitStore(parsed);
      rebuildSliders();
      statusLine.textContent = `Импортировано: ${f.name}`;
    } catch (e) {
      statusLine.textContent = `Ошибка JSON: ${String(e)}`;
    }
    importInput.value = '';
  });

  const tlRow = document.createElement('div');
  tlRow.style.cssText = 'display:flex;align-items:center;gap:6px';
  tlRow.append(playBtn, spdSel, camBtn, tVal);

  root.append(
    head,
    qRow('Оружие', gunSel),
    qRow('Действие', actSel),
    tabsWrap,
    pinRow,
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
    vm.rig.reset();
    rebuildKeyDots();
    rebuildSliders();
    refreshPinUI();
  });
  actSel.addEventListener('change', () => {
    action = actSel.value as ActionName;
    vm.rig.reset();
    rebuildKeyDots();
    rebuildSliders();
    refreshPinUI();
  });
  scrub.addEventListener('input', () => {
    k = Number(scrub.value);
    playing = false;
    playBtn.textContent = 'Старт';
    vm.rig.reset();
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
      clipBadge.textContent = `ПЕРЕСЕЧ.: ${clippingReasons.join(', ')}`;
    } else {
      mat.emissive.setHex(prevArmsEmissive);
      mat.emissiveIntensity = 1;
      clipBadge.style.background = '#1e3a28';
      clipBadge.style.color = '#7ee29a';
      clipBadge.textContent = 'ЧИСТО';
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
    if (!gunBox.isEmpty() && (gunBox.containsPoint(tmpMid) || gunBox.containsPoint(L.elbow))) reasons.push('Л-рука/оружие');
    tmpMid.lerpVectors(R.elbow, vm.gunPose.rightGrip, 0.5);
    if (!gunBox.isEmpty() && (gunBox.containsPoint(tmpMid) || gunBox.containsPoint(R.elbow))) reasons.push('П-рука/оружие');
    const inTorso = (pt: Vector3) => Math.abs(pt.x) < 0.13 && pt.y < -0.14 && pt.z > -0.06;
    if (inTorso(vm.gunPose.leftGrip) || inTorso(L.elbow)) reasons.push('Л-тело');
    if (inTorso(vm.gunPose.rightGrip) || inTorso(R.elbow)) reasons.push('П-тело');
    return reasons;
  };

  const tick = (now: number) => {
    if (!open) return;
    const dt = lastNow ? Math.min(0.05, (now - lastNow) / 1000) : 0;
    lastNow = now;
    if (playing && dt > 0) {
      const nextK = k + dt * speed;
      if (nextK >= 1) vm.rig.reset();
      k = nextK % 1;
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
    const gl = ctx.renderer.gl;
    gl.setRenderTarget(null);
    const prevClear = gl.autoClear;
    gl.autoClear = true;
    gl.render(vm.scene, vm.camera);
    gl.autoClear = prevClear;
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
          p[idx] = Math.max(-0.5, Math.min(0.5, p[idx] + delta));
        } else {
          const r = (o.rot ??= [0, 0, 0]);
          r[idx] = Math.max(-Math.PI, Math.min(Math.PI, r[idx] + delta));
        }
      }, true);
    }
  });

  window.addEventListener('pointerup', () => {
    if (dragKind === 'gizmo') {
      saveReloadPosesLocal(getReloadPoseStore());
      rebuildKeyDots();
      rebuildSliders();
    }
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
      savedSceneBg = vm.scene.background;
      vm.scene.background = studioBg;
      studioLights.visible = true;
      ctx.loop.pause('menu');
      ctx.events.emit('ui:modal', { open: true });
      if (document.pointerLockElement) document.exitPointerLock();
      gunId = (vm.gun ?? 'rifle_ak') as GunId;
      gunSel.value = gunId;
      actSel.value = action;
      vm.rig.reset();
      setTarget(target);
      rebuildKeyDots();
      lastNow = 0;
      rafId = requestAnimationFrame(tick);
    } else {
      cancelAnimationFrame(rafId);
      gizmo.visible = false;
      studioLights.visible = false;
      vm.scene.background = savedSceneBg;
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
