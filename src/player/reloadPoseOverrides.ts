import { Euler, Quaternion, Vector3 } from 'three';
import type { HandPose } from '../characters/hands';
import { clamp, easeInOutSine } from '../core/math';
import type { GunId } from '../weapons/guns';
import type { GunPoseOut } from './gunPose';

export interface PartOffset {
  pos?: [number, number, number];
  rot?: [number, number, number];
}

export interface HandOffset extends PartOffset {
  wristTilt?: number;
  elbowPole?: [number, number, number];
  fingerPose?: HandPose | '';
}

export interface ReloadPoseKey {
  t: number;
  gun?: PartOffset;
  left?: HandOffset;
  right?: HandOffset;
  mag?: PartOffset;
}

export interface ActionPoseTrack {
  interp: 'linear' | 'ease';
  keys: ReloadPoseKey[];
}

export type ReloadPoseStore = Partial<Record<GunId, Partial<Record<string, ActionPoseTrack>>>>;

const STORAGE_KEY = 'bd:reloadPoses';
let activeStore: ReloadPoseStore = {};

const _e = new Euler();
const _dq = new Quaternion();
const _v = new Vector3();

function cloneV3(a?: [number, number, number]): [number, number, number] | undefined {
  return a ? [a[0], a[1], a[2]] : undefined;
}

export function cloneStore(src: ReloadPoseStore): ReloadPoseStore {
  return JSON.parse(JSON.stringify(src)) as ReloadPoseStore;
}

export function getReloadPoseStore(): ReloadPoseStore {
  return activeStore;
}

export function setReloadPoseStore(store: ReloadPoseStore): void {
  activeStore = store ?? {};
}

export function saveReloadPosesLocal(store: ReloadPoseStore): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    /* ignore storage limits in headless mode */
  }
}

export async function loadReloadPoses(bustCache = false): Promise<ReloadPoseStore> {
  if (typeof fetch !== 'undefined') {
    try {
      const q = bustCache ? `?t=${Date.now()}` : '';
      const url = `${import.meta.env?.BASE_URL ?? '/'}data/reloadPoses.json${q}`;
      const res = await fetch(url);
      if (res.ok) {
        const ct = res.headers?.get?.('content-type') ?? '';
        if (!ct || ct.includes('json')) {
          const parsed = (await res.json()) as ReloadPoseStore;
          if (parsed && typeof parsed === 'object') {
            activeStore = parsed;
            return activeStore;
          }
        }
      }
    } catch {
      /* file absent: fallback to localStorage or empty */
    }
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        activeStore = JSON.parse(raw) as ReloadPoseStore;
        return activeStore;
      }
    }
  } catch {
    /* ignore malformed cache */
  }
  return activeStore;
}

export function getTrack(gunId: GunId, action: string): ActionPoseTrack | null {
  return activeStore[gunId]?.[action] ?? null;
}

function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpV3(
  a: [number, number, number] | undefined,
  b: [number, number, number] | undefined,
  t: number,
): [number, number, number] | undefined {
  if (!a && !b) return undefined;
  const va = a ?? [0, 0, 0];
  const vb = b ?? [0, 0, 0];
  return [lerpNum(va[0], vb[0], t), lerpNum(va[1], vb[1], t), lerpNum(va[2], vb[2], t)];
}

function interpPart(a: PartOffset | undefined, b: PartOffset | undefined, t: number): PartOffset | undefined {
  if (!a && !b) return undefined;
  return {
    pos: lerpV3(a?.pos, b?.pos, t),
    rot: lerpV3(a?.rot, b?.rot, t),
  };
}

function interpHand(a: HandOffset | undefined, b: HandOffset | undefined, t: number): HandOffset | undefined {
  if (!a && !b) return undefined;
  return {
    pos: lerpV3(a?.pos, b?.pos, t),
    rot: lerpV3(a?.rot, b?.rot, t),
    wristTilt: a?.wristTilt !== undefined || b?.wristTilt !== undefined ? lerpNum(a?.wristTilt ?? 0, b?.wristTilt ?? 0, t) : undefined,
    elbowPole: lerpV3(a?.elbowPole, b?.elbowPole, t),
    fingerPose: (t < 0.5 ? a?.fingerPose : b?.fingerPose) || a?.fingerPose || b?.fingerPose || '',
  };
}

export function sampleTrack(track: ActionPoseTrack, k: number): ReloadPoseKey | null {
  const keys = track.keys;
  if (!keys || keys.length === 0) return null;
  if (keys.length === 1) return keys[0];
  const sorted = [...keys].sort((a, b) => a.t - b.t);
  const tClamped = clamp(k, 0, 1);
  if (tClamped <= sorted[0].t) return sorted[0];
  const last = sorted[sorted.length - 1];
  if (tClamped >= last.t) return last;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (tClamped <= b.t) {
      const span = Math.max(1e-5, b.t - a.t);
      const raw = clamp((tClamped - a.t) / span, 0, 1);
      const w = track.interp === 'ease' ? easeInOutSine(raw) : raw;
      return {
        t: tClamped,
        gun: interpPart(a.gun, b.gun, w),
        left: interpHand(a.left, b.left, w),
        right: interpHand(a.right, b.right, w),
        mag: interpPart(a.mag, b.mag, w),
      };
    }
  }
  return last;
}

function applyRot(q: Quaternion, rot?: [number, number, number], tilt = 0): void {
  const rx = rot?.[0] ?? 0;
  const ry = rot?.[1] ?? 0;
  const rz = (rot?.[2] ?? 0) + tilt;
  if (rx === 0 && ry === 0 && rz === 0) return;
  _dq.setFromEuler(_e.set(rx, ry, rz, 'XYZ'));
  q.multiply(_dq);
}

/** Applies optional additive offsets from `public/data/reloadPoses.json` cleanly over procedural `poseGun()` output. */
export function applyReloadPoseOverlay(id: GunId, action: string, k: number, out: GunPoseOut): void {
  const track = activeStore[id]?.[action];
  if (!track || track.keys.length === 0) return;
  const sample = sampleTrack(track, k);
  if (!sample) return;

  if (sample.gun) {
    if (sample.gun.rot && (sample.gun.rot[0] || sample.gun.rot[1] || sample.gun.rot[2])) {
      _dq.setFromEuler(_e.set(sample.gun.rot[0], sample.gun.rot[1], sample.gun.rot[2], 'XYZ'));
      out.q.multiply(_dq);
      out.rightQ.multiply(_dq);
      out.leftQ.multiply(_dq);
      out.magQ.multiply(_dq);
      for (const pt of [out.rightGrip, out.leftGrip, out.magPos]) {
        pt.sub(out.pos).applyQuaternion(_dq).add(out.pos);
      }
    }
    if (sample.gun.pos) {
      _v.set(sample.gun.pos[0], sample.gun.pos[1], sample.gun.pos[2]);
      out.pos.add(_v);
      out.rightGrip.add(_v);
      out.leftGrip.add(_v);
      out.magPos.add(_v);
    }
  }

  if (sample.right) {
    if (sample.right.pos) {
      out.rightGrip.x += sample.right.pos[0];
      out.rightGrip.y += sample.right.pos[1];
      out.rightGrip.z += sample.right.pos[2];
    }
    applyRot(out.rightQ, sample.right.rot, sample.right.wristTilt ?? 0);
    if (sample.right.elbowPole && (sample.right.elbowPole[0] || sample.right.elbowPole[1] || sample.right.elbowPole[2])) {
      out.elbowPoleR = new Vector3(...sample.right.elbowPole);
    }
    if (sample.right.fingerPose) out.rightPose = sample.right.fingerPose;
  }

  if (sample.left) {
    if (sample.left.pos) {
      out.leftGrip.x += sample.left.pos[0];
      out.leftGrip.y += sample.left.pos[1];
      out.leftGrip.z += sample.left.pos[2];
      if (out.left === 'mag' && !out.magOnGun) {
        out.magPos.x += sample.left.pos[0];
        out.magPos.y += sample.left.pos[1];
        out.magPos.z += sample.left.pos[2];
      }
    }
    applyRot(out.leftQ, sample.left.rot, sample.left.wristTilt ?? 0);
    if (sample.left.elbowPole && (sample.left.elbowPole[0] || sample.left.elbowPole[1] || sample.left.elbowPole[2])) {
      out.elbowPoleL = new Vector3(...sample.left.elbowPole);
    }
    if (sample.left.fingerPose) out.leftPose = sample.left.fingerPose;
  }

  if (sample.mag) {
    if (sample.mag.pos) {
      out.magPos.x += sample.mag.pos[0];
      out.magPos.y += sample.mag.pos[1];
      out.magPos.z += sample.mag.pos[2];
    }
    applyRot(out.magQ, sample.mag.rot, 0);
  }
}

export function clonePart(p?: PartOffset): PartOffset | undefined {
  if (!p) return undefined;
  return { ...(p.pos ? { pos: cloneV3(p.pos) } : {}), ...(p.rot ? { rot: cloneV3(p.rot) } : {}) };
}

export function cloneHand(h?: HandOffset): HandOffset | undefined {
  if (!h) return undefined;
  return {
    ...(h.pos ? { pos: cloneV3(h.pos) } : {}),
    ...(h.rot ? { rot: cloneV3(h.rot) } : {}),
    ...(h.wristTilt !== undefined ? { wristTilt: h.wristTilt } : {}),
    ...(h.elbowPole ? { elbowPole: cloneV3(h.elbowPole) } : {}),
    ...(h.fingerPose ? { fingerPose: h.fingerPose } : {}),
  };
}
