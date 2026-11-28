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

export interface PinnedPart extends PartOffset {
  basePos: [number, number, number];
  baseQ: [number, number, number, number];
}

export interface PinnedHand extends HandOffset {
  basePos: [number, number, number];
  baseQ: [number, number, number, number];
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
  pinned?: {
    gun?: PinnedPart;
    left?: PinnedHand;
    right?: PinnedHand;
    mag?: PinnedPart;
  };
}

export type ReloadPoseStore = Partial<Record<GunId, Partial<Record<string, ActionPoseTrack>>>>;

const STORAGE_KEY = 'bd:reloadPoses';
let activeStore: ReloadPoseStore = {};

const _e = new Euler();
const _dq = new Quaternion();
const _qTmp = new Quaternion();
const _qIdentity = new Quaternion();
const _axisZ = new Vector3(0, 0, 1);

interface SampledPart extends PartOffset {
  qDelta?: Quaternion;
}

interface SampledHand extends HandOffset {
  qDelta?: Quaternion;
}

interface SampledPoseKey extends ReloadPoseKey {
  gun?: SampledPart;
  left?: SampledHand;
  right?: SampledHand;
  mag?: SampledPart;
}

function hasVec(v?: [number, number, number]): boolean {
  return !!v && (v[0] !== 0 || v[1] !== 0 || v[2] !== 0);
}

function hasDelta(q?: Quaternion): boolean {
  return !!q && q.angleTo(_qIdentity) > 1e-6;
}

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

function rotToQuat(rot?: [number, number, number], tilt = 0, out = new Quaternion()): Quaternion {
  const rx = rot?.[0] ?? 0;
  const ry = rot?.[1] ?? 0;
  const rz = (rot?.[2] ?? 0) + tilt;
  if (rx === 0 && ry === 0 && rz === 0) return out.identity();
  return out.setFromEuler(_e.set(rx, ry, rz, 'XYZ'));
}

function slerpDelta(
  rotA: [number, number, number] | undefined,
  tiltA: number,
  rotB: [number, number, number] | undefined,
  tiltB: number,
  t: number,
): Quaternion | undefined {
  if (!rotA && !rotB && tiltA === 0 && tiltB === 0) return undefined;
  const qA = rotToQuat(rotA, tiltA, new Quaternion());
  const qB = rotToQuat(rotB, tiltB, new Quaternion());
  return qA.slerp(qB, t);
}

function quatToRot(q: Quaternion, tilt = 0): [number, number, number] {
  if (tilt !== 0) _qTmp.copy(q).multiply(_dq.setFromAxisAngle(_axisZ, -tilt));
  else _qTmp.copy(q);
  _e.setFromQuaternion(_qTmp, 'XYZ');
  return [_e.x, _e.y, _e.z];
}

function passthroughPart(v: PartOffset): SampledPart {
  return { ...(v.pos ? { pos: cloneV3(v.pos) } : {}), ...(v.rot ? { rot: cloneV3(v.rot) } : {}) };
}

function passthroughHand(v: HandOffset): SampledHand {
  return {
    ...(v.pos ? { pos: cloneV3(v.pos) } : {}),
    ...(v.rot ? { rot: cloneV3(v.rot) } : {}),
    ...(v.wristTilt !== undefined ? { wristTilt: v.wristTilt } : {}),
    ...(v.elbowPole ? { elbowPole: cloneV3(v.elbowPole) } : {}),
    ...(v.fingerPose ? { fingerPose: v.fingerPose } : {}),
  };
}

function interpPart(a: PartOffset, b: PartOffset, t: number): SampledPart {
  const qDelta = slerpDelta(a.rot, 0, b.rot, 0, t);
  return {
    pos: lerpV3(a.pos, b.pos, t),
    rot: qDelta ? quatToRot(qDelta, 0) : undefined,
    qDelta,
  };
}

function interpHand(a: HandOffset, b: HandOffset, t: number): SampledHand {
  const wristTilt = a.wristTilt !== undefined || b.wristTilt !== undefined ? lerpNum(a.wristTilt ?? 0, b.wristTilt ?? 0, t) : undefined;
  const qDelta = slerpDelta(a.rot, a.wristTilt ?? 0, b.rot, b.wristTilt ?? 0, t);
  return {
    pos: lerpV3(a.pos, b.pos, t),
    rot: qDelta ? quatToRot(qDelta, wristTilt ?? 0) : undefined,
    wristTilt,
    elbowPole: lerpV3(a.elbowPole, b.elbowPole, t),
    fingerPose: (t < 0.5 ? a.fingerPose : b.fingerPose) || a.fingerPose || b.fingerPose || '',
    qDelta,
  };
}

function sampleChannel<T, R>(
  sorted: ReloadPoseKey[],
  k: number,
  interp: 'linear' | 'ease',
  pick: (ke: ReloadPoseKey) => T | undefined,
  blend: (a: T, b: T, w: number) => R,
  passthrough: (v: T) => R,
): R | undefined {
  const ch: { t: number; v: T }[] = [];
  for (const ke of sorted) {
    const v = pick(ke);
    if (v !== undefined) ch.push({ t: ke.t, v });
  }
  if (ch.length === 0) return undefined;
  if (ch.length === 1 || k <= ch[0].t) return passthrough(ch[0].v);
  const last = ch[ch.length - 1];
  if (k >= last.t) return passthrough(last.v);
  for (let i = 0; i < ch.length - 1; i++) {
    const a = ch[i];
    const b = ch[i + 1];
    if (k <= b.t) {
      const span = Math.max(1e-5, b.t - a.t);
      const raw = clamp((k - a.t) / span, 0, 1);
      const w = interp === 'ease' ? easeInOutSine(raw) : raw;
      return blend(a.v, b.v, w);
    }
  }
  return passthrough(last.v);
}

/** Samples each track channel (gun, left, right, mag) independently over keys that define that channel. */
export function sampleTrack(track: ActionPoseTrack, k: number): SampledPoseKey | null {
  const keys = track.keys;
  if (!keys || keys.length === 0) return null;
  const sorted = [...keys].sort((a, b) => a.t - b.t);
  const tClamped = clamp(k, 0, 1);
  return {
    t: tClamped,
    gun: sampleChannel(sorted, tClamped, track.interp, (ke) => ke.gun, interpPart, passthroughPart),
    left: sampleChannel(sorted, tClamped, track.interp, (ke) => ke.left, interpHand, passthroughHand),
    right: sampleChannel(sorted, tClamped, track.interp, (ke) => ke.right, interpHand, passthroughHand),
    mag: sampleChannel(sorted, tClamped, track.interp, (ke) => ke.mag, interpPart, passthroughPart),
  };
}

function applyRot(q: Quaternion, rot?: [number, number, number], tilt = 0): void {
  const rx = rot?.[0] ?? 0;
  const ry = rot?.[1] ?? 0;
  const rz = (rot?.[2] ?? 0) + tilt;
  if (rx === 0 && ry === 0 && rz === 0) return;
  _dq.setFromEuler(_e.set(rx, ry, rz, 'XYZ'));
  q.multiply(_dq);
}

function applyPartPose(pos: Vector3, q: Quaternion, off: SampledPart | undefined, pin: PinnedPart | undefined): boolean {
  const src: SampledPart | undefined = pin ?? off;
  if (!src) return false;
  if (pin) {
    pos.set(
      pin.basePos[0] + (pin.pos?.[0] ?? 0),
      pin.basePos[1] + (pin.pos?.[1] ?? 0),
      pin.basePos[2] + (pin.pos?.[2] ?? 0),
    );
    q.set(pin.baseQ[0], pin.baseQ[1], pin.baseQ[2], pin.baseQ[3]);
    applyRot(q, pin.rot, 0);
    return true;
  }
  if (src.pos) {
    pos.x += src.pos[0];
    pos.y += src.pos[1];
    pos.z += src.pos[2];
  }
  if (src.qDelta) q.multiply(src.qDelta);
  else applyRot(q, src.rot, 0);
  return hasVec(src.pos) || (src.qDelta ? hasDelta(src.qDelta) : hasVec(src.rot));
}

function applyHandPose(
  grip: Vector3,
  q: Quaternion,
  off: SampledHand | undefined,
  pin: PinnedHand | undefined,
  setPole: (v: Vector3) => void,
  setPose: (fp: HandPose) => void,
): boolean {
  const src: SampledHand | undefined = pin ?? off;
  if (!src) return false;
  if (pin) {
    grip.set(
      pin.basePos[0] + (pin.pos?.[0] ?? 0),
      pin.basePos[1] + (pin.pos?.[1] ?? 0),
      pin.basePos[2] + (pin.pos?.[2] ?? 0),
    );
    q.set(pin.baseQ[0], pin.baseQ[1], pin.baseQ[2], pin.baseQ[3]);
    applyRot(q, pin.rot, pin.wristTilt ?? 0);
  } else {
    if (src.pos) {
      grip.x += src.pos[0];
      grip.y += src.pos[1];
      grip.z += src.pos[2];
    }
    if (src.qDelta) q.multiply(src.qDelta);
    else applyRot(q, src.rot, src.wristTilt ?? 0);
  }
  if (src.elbowPole && hasVec(src.elbowPole)) setPole(new Vector3(...src.elbowPole));
  if (src.fingerPose) setPose(src.fingerPose);
  return !!pin || hasVec(src.pos) || (src.qDelta ? hasDelta(src.qDelta) : hasVec(src.rot) || (src.wristTilt ?? 0) !== 0);
}

/** Applies optional additive offsets and whole-animation pins from `public/data/reloadPoses.json` over procedural `poseGun()` output. */
export function applyReloadPoseOverlay(id: GunId, action: string, k: number, out: GunPoseOut): void {
  const track = activeStore[id]?.[action];
  if (!track || (track.keys.length === 0 && !track.pinned)) return;
  const sample = track.keys.length > 0 ? sampleTrack(track, k) : null;
  const pin = track.pinned;

  const gunMoved = applyPartPose(out.pos, out.q, sample?.gun, pin?.gun);
  const rightMoved = applyHandPose(
    out.rightGrip,
    out.rightQ,
    sample?.right,
    pin?.right,
    (v) => {
      out.elbowPoleR = v;
    },
    (fp) => {
      out.rightPose = fp;
    },
  );
  applyHandPose(
    out.leftGrip,
    out.leftQ,
    sample?.left,
    pin?.left,
    (v) => {
      out.elbowPoleL = v;
    },
    (fp) => {
      out.leftPose = fp;
    },
  );
  const magMoved = applyPartPose(out.magPos, out.magQ, sample?.mag, pin?.mag);
  if (pin?.mag) out.magShown = true;

  if (gunMoved || rightMoved) out.gunIndependent = true;
  if (magMoved || gunMoved) out.magOnGun = false;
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
