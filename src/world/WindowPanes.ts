import {
  BoxGeometry,
  CanvasTexture,
  DoubleSide,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Quaternion,
  type Scene,
  Vector3,
} from 'three';
import type { CollisionWorld } from './CollisionWorld';

export const WINDOW_OWNER_BASE = 5e15;
const MAX_PANES = 12288;
const ATLAS_COLS = 4;
const ATLAS_ROWS = 2;
const ATLAS_VARIANTS = ATLAS_COLS * ATLAS_ROWS;

export interface WindowPaneSpot {
  cx: number;
  cy: number;
  cz: number;
  sx: number;
  sy: number;
  sz: number;
}

/** Stable 1-cm world key for persistent broken/cracked glass across chunk & interior rebuilds and saves. */
export function windowSpotKey(s: WindowPaneSpot): string {
  return `${Math.round(s.cx * 100)},${Math.round(s.cy * 100)},${Math.round(s.cz * 100)}`;
}

interface PaneEntry {
  owner: number;
  chunkKey: number;
  spot: WindowPaneSpot;
  key: string;
  /** 0 = intact, 1 = cracked (penetrable & body-breakable), 2 = shattered (gone) */
  stage: 0 | 1 | 2;
  hits: number;
  variant: number;
  uv: [number, number, number, number];
}

const _p = new Vector3();
const _q = new Quaternion();
const _s = new Vector3();
const _m = new Matrix4();

function computeCrackPattern(
  s: WindowPaneSpot,
  hitAt?: { x: number; y: number; z: number },
): { variant: number; uv: [number, number, number, number] } {
  const ix = Math.round(s.cx * 100);
  const iy = Math.round(s.cy * 100);
  const iz = Math.round(s.cz * 100);
  let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(iz, 2147483647);
  if (hitAt) {
    h ^=
      Math.imul(Math.round(hitAt.x * 50), 1274126177) ^
      Math.imul(Math.round(hitAt.y * 50), 1911520717) ^
      Math.imul(Math.round(hitAt.z * 50), 982451653);
  }
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = (h ^ (h >>> 16)) >>> 0;
  const variant = h % ATLAS_VARIANTS;
  const col = variant % ATLAS_COLS;
  const row = Math.floor(variant / ATLAS_COLS);
  const padU = 0.004;
  const padV = 0.008;
  const zoom = 0.86 + ((h >>> 5) & 7) * 0.018;
  const tileW = (1 / ATLAS_COLS - padU * 2) * zoom;
  const tileH = (1 / ATLAS_ROWS - padV * 2) * zoom;
  const baseU = col / ATLAS_COLS + padU + (1 / ATLAS_COLS - padU * 2 - tileW) * 0.5;
  const baseV = (ATLAS_ROWS - 1 - row) / ATLAS_ROWS + padV + (1 / ATLAS_ROWS - padV * 2 - tileH) * 0.5;
  const flipX = ((h >>> 3) & 1) === 1;
  const flipY = ((h >>> 4) & 1) === 1;
  return {
    variant,
    uv: [flipX ? baseU + tileW : baseU, flipY ? baseV + tileH : baseV, flipX ? -tileW : tileW, flipY ? -tileH : tileH],
  };
}

/** Build 8-variant 4x2 fracture atlas (radial starburst, off-center cobwebs, shard plates, dense safety crackle). */
function buildCrackAtlasCanvas(): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const tile = 256;
  const cv = document.createElement('canvas');
  cv.width = tile * ATLAS_COLS;
  cv.height = tile * ATLAS_ROWS;
  const g = cv.getContext('2d');
  if (!g) return null;
  g.clearRect(0, 0, cv.width, cv.height);

  for (let variant = 0; variant < ATLAS_VARIANTS; variant++) {
    const col = variant % ATLAS_COLS;
    const row = Math.floor(variant / ATLAS_COLS);
    const ox = col * tile;
    const oy = row * tile;

    const hash = (k: number) => {
      const v = Math.sin((k + variant * 97.31) * 127.1 + 311.7) * 43758.5453;
      return v - Math.floor(v);
    };

    const style = variant % 4; // 0: radial star, 1: spiderweb arcs, 2: large jagged plates, 3: dense fine safety grid
    const cx = ox + tile * (0.34 + hash(1.7) * 0.32);
    const cy = oy + tile * (0.32 + hash(2.9) * 0.36);

    g.save();
    g.beginPath();
    g.rect(ox, oy, tile, tile);
    g.clip();

    const rays = style === 2 ? 12 : style === 3 ? 28 : 20;
    const angles: number[] = [];
    const holeR: number[] = [];
    const reaches: number[] = [];
    for (let i = 0; i < rays; i++) {
      const step = (Math.PI * 2) / rays;
      angles.push(i * step + (hash(i * 3.1 + 1) - 0.5) * step * (style === 2 ? 0.85 : 0.58));
      const baseHole = style === 3 ? 6 : style === 2 ? 11 : 8;
      holeR.push(baseHole + hash(i * 7.7 + 2) * (style === 2 ? 12 : 9));
      reaches.push(tile * (0.38 + hash(i * 11.3 + 3) * 0.24));
    }

    // Translucent shard facets near impact.
    for (let i = 0; i < rays; i++) {
      const j = (i + 1) % rays;
      const rOutA = holeR[i] + 18 + hash(i * 13.7 + 4) * (tile * (style === 2 ? 0.28 : 0.18));
      const rOutB = holeR[j] + 18 + hash(j * 13.7 + 4) * (tile * (style === 2 ? 0.28 : 0.18));
      const alpha = (style === 2 ? 0.18 : 0.12) + hash(i * 17.9 + 5) * 0.12;
      g.fillStyle = `rgba(198, 226, 240, ${alpha.toFixed(3)})`;
      g.beginPath();
      g.moveTo(cx + Math.cos(angles[i]) * holeR[i], cy + Math.sin(angles[i]) * holeR[i]);
      g.lineTo(cx + Math.cos(angles[i]) * rOutA, cy + Math.sin(angles[i]) * rOutA);
      g.lineTo(cx + Math.cos(angles[j]) * rOutB, cy + Math.sin(angles[j]) * rOutB);
      g.lineTo(cx + Math.cos(angles[j]) * holeR[j], cy + Math.sin(angles[j]) * holeR[j]);
      g.closePath();
      g.fill();
    }

    g.lineCap = 'butt';
    g.lineJoin = 'miter';

    const drawJaggedRay = (pts: [number, number][], baseWidth: number) => {
      for (let s = 0; s < pts.length - 1; s++) {
        const w = Math.max(0.55, baseWidth * (1 - (s / pts.length) * 0.55));
        g.strokeStyle = 'rgba(28, 42, 52, 0.36)';
        g.lineWidth = w + 0.35;
        g.beginPath();
        g.moveTo(pts[s][0] + 0.8, pts[s][1] + 0.8);
        g.lineTo(pts[s + 1][0] + 0.8, pts[s + 1][1] + 0.8);
        g.stroke();

        g.strokeStyle = 'rgba(238, 248, 255, 0.92)';
        g.lineWidth = w;
        g.beginPath();
        g.moveTo(pts[s][0], pts[s][1]);
        g.lineTo(pts[s + 1][0], pts[s + 1][1]);
        g.stroke();
      }
    };

    // Style-specific cross fractures / spiderweb arcs / safety mesh rings.
    const crossBands = style === 1 ? [0.18, 0.3, 0.44] : style === 3 ? [0.14, 0.24, 0.35, 0.46] : [0.22];
    for (const band of crossBands) {
      for (let i = 0; i < rays; i++) {
        const j = (i + 1) % rays;
        const prob = style === 1 ? 0.72 : style === 3 ? 0.82 : 0.42;
        if (hash(i * 19.3 + band * 47) >= prob) continue;
        const rA = holeR[i] + tile * band * (0.75 + hash(i * 23.1 + band) * 0.5);
        const rB = holeR[j] + tile * band * (0.72 + hash(i * 29.7 + band) * 0.52);
        const midA = (angles[i] + angles[j]) * 0.5 + (j === 0 ? Math.PI : 0);
        const rM = (rA + rB) * (style === 1 ? 0.46 : 0.5) + (hash(i * 31.3 + band) - 0.5) * 9;
        drawJaggedRay(
          [
            [cx + Math.cos(angles[i]) * rA, cy + Math.sin(angles[i]) * rA],
            [cx + Math.cos(midA) * rM, cy + Math.sin(midA) * rM],
            [cx + Math.cos(angles[j]) * rB, cy + Math.sin(angles[j]) * rB],
          ],
          style === 3 ? 0.75 : 1.0,
        );
      }
    }

    for (let i = 0; i < rays; i++) {
      const a0 = angles[i];
      const rStart = holeR[i];
      const rEnd = reaches[i];
      const segs = style === 3 ? 6 : 5;
      const pts: [number, number][] = [[cx + Math.cos(a0) * rStart, cy + Math.sin(a0) * rStart]];
      let curA = a0;
      for (let seg = 1; seg <= segs; seg++) {
        const t = seg / segs;
        curA += (hash(i * 41.3 + seg * 7.1) - 0.5) * (style === 2 ? 0.14 : 0.24);
        const rad = rStart + (rEnd - rStart) * t;
        pts.push([cx + Math.cos(curA) * rad, cy + Math.sin(curA) * rad]);
      }
      drawJaggedRay(pts, style === 2 ? 1.75 : i % 3 === 0 ? 1.45 : 1.05);

      if (hash(i * 53.7 + 9) < (style === 3 ? 0.85 : 0.62)) {
        const anchor = pts[2];
        const fAng = curA + (hash(i * 61.1) < 0.5 ? 1 : -1) * (0.28 + hash(i * 67.3) * 0.34);
        const fLen = tile * (0.1 + hash(i * 71.9) * 0.14);
        const midPt: [number, number] = [anchor[0] + Math.cos(fAng) * fLen * 0.52, anchor[1] + Math.sin(fAng) * fLen * 0.52];
        const endPt: [number, number] = [
          midPt[0] + Math.cos(fAng + (hash(i * 73.1) - 0.5) * 0.24) * fLen * 0.48,
          midPt[1] + Math.sin(fAng + (hash(i * 73.1) - 0.5) * 0.24) * fLen * 0.48,
        ];
        drawJaggedRay([anchor, midPt, endPt], 0.85);
      }

      if (style === 3 && hash(i * 79.3) < 0.75) {
        const sAng = angles[i] + (hash(i * 83.9) - 0.5) * 0.28;
        const sLen = holeR[i] + 14 + hash(i * 89.7) * 26;
        drawJaggedRay(
          [
            [cx + Math.cos(sAng) * holeR[i], cy + Math.sin(sAng) * holeR[i]],
            [cx + Math.cos(sAng + 0.08) * sLen, cy + Math.sin(sAng + 0.08) * sLen],
          ],
          0.7,
        );
      }
    }

    // Punch clean irregular transparent central impact hole and stroke crisp broken glass rim.
    g.save();
    g.globalCompositeOperation = 'destination-out';
    g.fillStyle = '#000';
    g.beginPath();
    for (let i = 0; i < rays; i++) {
      const x = cx + Math.cos(angles[i]) * holeR[i];
      const y = cy + Math.sin(angles[i]) * holeR[i];
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.closePath();
    g.fill();
    g.restore();

    g.beginPath();
    for (let i = 0; i < rays; i++) {
      const x = cx + Math.cos(angles[i]) * holeR[i];
      const y = cy + Math.sin(angles[i]) * holeR[i];
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.closePath();
    g.strokeStyle = 'rgba(28, 42, 52, 0.55)';
    g.lineWidth = 2.0;
    g.stroke();
    g.strokeStyle = 'rgba(242, 250, 255, 0.96)';
    g.lineWidth = 1.1;
    g.stroke();

    g.restore();
  }

  return cv;
}

/**
 * Pooled instanced manager for destructible building window glass:
 * - Stage 0: intact translucent pane (bullets pass through with 8% attenuation and advance to Stage 1)
 * - Stage 1: full-pane spiderweb cracked glass (bullets pass through; body passage/jump or melee advances to Stage 2)
 * - Stage 2: completely removed (clean open window frame + collider removed)
 */
export class WindowPanes {
  private readonly byOwner = new Map<number, PaneEntry>();
  private readonly byChunk = new Map<number, number[]>();
  private readonly crackedSet = new Set<PaneEntry>();
  private readonly brokenKeys = new Set<string>();
  private readonly crackedKeys = new Map<string, { hits: number; variant: number; uv: [number, number, number, number] }>();
  private nextId = 1;
  private dirty = false;

  /** Optional hook: returns true if an actor (player/bot) currently overlaps the spot so streaming panes never push them. */
  overlapsActor?: (spot: WindowPaneSpot) => boolean;
  /** Optional hook invoked whenever a window pane finishes shattering (Stage 2). */
  onShatter?: (spot: WindowPaneSpot) => void;

  private readonly geo = new BoxGeometry(1, 1, 1);
  private readonly crackedGeo = new BoxGeometry(1, 1, 1);
  private readonly crackUvAttr = new InstancedBufferAttribute(new Float32Array(MAX_PANES * 4), 4);
  private readonly intactMesh: InstancedMesh;
  private readonly crackedMesh: InstancedMesh;
  private readonly crackTex: CanvasTexture | null = null;
  private readonly intactMat: MeshStandardMaterial;
  private readonly crackedMat: MeshBasicMaterial;

  constructor(
    private readonly scene: Scene,
    private readonly world: CollisionWorld,
  ) {
    this.crackedGeo.setAttribute('aCrackUv', this.crackUvAttr);
    this.intactMat = new MeshStandardMaterial({
      color: 0x6a7a84,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
      roughness: 0.12,
      metalness: 0.15,
      side: DoubleSide,
    });
    const cv = buildCrackAtlasCanvas();
    if (cv) {
      this.crackTex = new CanvasTexture(cv);
    }
    this.crackedMat = new MeshBasicMaterial({
      map: this.crackTex,
      color: 0xeaf4fc,
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
      alphaTest: 0.02,
      side: DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.crackedMat.customProgramCacheKey = () => 'windowCrackedAtlasV1';
    this.crackedMat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec4 aCrackUv;')
        .replace(
          '#include <uv_vertex>',
          '#include <uv_vertex>\n#ifdef USE_MAP\n  vMapUv = aCrackUv.xy + vMapUv * aCrackUv.zw;\n#endif',
        );
    };

    this.intactMesh = new InstancedMesh(this.geo, this.intactMat, MAX_PANES);
    this.intactMesh.name = 'world:windowIntact';
    this.intactMesh.castShadow = false;
    this.intactMesh.receiveShadow = false;
    this.intactMesh.frustumCulled = false;
    this.intactMesh.count = 0;
    this.intactMesh.visible = false;

    this.crackedMesh = new InstancedMesh(this.crackedGeo, this.crackedMat, MAX_PANES);
    this.crackedMesh.name = 'world:windowCracked';
    this.crackedMesh.castShadow = false;
    this.crackedMesh.receiveShadow = false;
    this.crackedMesh.frustumCulled = false;
    this.crackedMesh.count = 0;
    this.crackedMesh.visible = false;

    this.scene.add(this.intactMesh, this.crackedMesh);
  }

  serialize(): string[] {
    return [...this.brokenKeys];
  }

  restore(brokenKeys?: string[]): void {
    this.brokenKeys.clear();
    if (brokenKeys) {
      for (const k of brokenKeys) this.brokenKeys.add(k);
    }
    for (const [owner, entry] of this.byOwner) {
      if (this.brokenKeys.has(entry.key) && entry.stage < 2) {
        entry.stage = 2;
        this.crackedSet.delete(entry);
        this.crackedKeys.delete(entry.key);
        this.world.removeOwner(owner);
        this.dirty = true;
      }
    }
    this.sync();
  }

  isBrokenKey(spot: WindowPaneSpot): boolean {
    return this.brokenKeys.has(windowSpotKey(spot));
  }

  variantOf(owner: number): number {
    return this.byOwner.get(owner)?.variant ?? -1;
  }

  isWindowOwner(owner: number): boolean {
    return owner >= WINDOW_OWNER_BASE && this.byOwner.has(owner);
  }

  isCracked(owner: number): boolean {
    return this.byOwner.get(owner)?.stage === 1;
  }

  addChunk(chunkKey: number, spots: WindowPaneSpot[]): void {
    if (this.byChunk.has(chunkKey)) this.removeChunk(chunkKey);
    if (!spots || spots.length === 0) return;
    const owners: number[] = [];
    const prevOwner = this.world.owner;
    for (let i = 0; i < spots.length; i++) {
      const s = spots[i];
      const key = windowSpotKey(s);
      if (this.brokenKeys.has(key)) continue;
      const cracked = this.crackedKeys.get(key);
      const pattern = cracked ?? { hits: 0, ...computeCrackPattern(s) };
      const owner = WINDOW_OWNER_BASE + this.nextId++;
      owners.push(owner);
      const entry: PaneEntry = {
        owner,
        chunkKey,
        spot: s,
        key,
        stage: cracked ? 1 : 0,
        hits: pattern.hits,
        variant: pattern.variant,
        uv: pattern.uv,
      };
      this.byOwner.set(owner, entry);
      if (cracked) this.crackedSet.add(entry);
      const rayOnly = Boolean(this.overlapsActor?.(s));
      this.world.owner = owner;
      this.world.addBox(s.cx - s.sx * 0.5, s.cz - s.sz * 0.5, s.cx + s.sx * 0.5, s.cz + s.sz * 0.5, s.cy - s.sy * 0.5, s.cy + s.sy * 0.5, true, false, false, rayOnly);
    }
    this.world.owner = prevOwner;
    if (owners.length > 0) this.byChunk.set(chunkKey, owners);
    this.dirty = true;
    this.sync();
  }

  removeChunk(chunkKey: number): void {
    const owners = this.byChunk.get(chunkKey);
    if (!owners) return;
    for (let i = 0; i < owners.length; i++) {
      const owner = owners[i];
      const entry = this.byOwner.get(owner);
      if (entry && entry.stage < 2) {
        this.world.removeOwner(owner);
      }
      if (entry) this.crackedSet.delete(entry);
      this.byOwner.delete(owner);
    }
    this.byChunk.delete(chunkKey);
    this.dirty = true;
    this.sync();
  }

  /** Stage 0 -> Stage 1 on first 2 bullet impacts; >2 bullet impacts (>2 shots) shatters pane completely to Stage 2. */
  bulletHit(
    owner: number,
    hitAt?: { x: number; y: number; z: number },
  ): { spot: WindowPaneSpot; newlyCracked: boolean; shattered: boolean; stage: 1 | 2 } | null {
    const entry = this.byOwner.get(owner);
    if (!entry || entry.stage >= 2) return null;
    entry.hits++;
    if (entry.hits > 2) {
      entry.stage = 2;
      this.crackedSet.delete(entry);
      this.brokenKeys.add(entry.key);
      this.crackedKeys.delete(entry.key);
      this.world.removeOwner(owner);
      this.dirty = true;
      this.sync();
      this.onShatter?.(entry.spot);
      return { spot: entry.spot, newlyCracked: false, shattered: true, stage: 2 };
    }
    const newlyCracked = entry.stage === 0;
    if (newlyCracked) {
      const pat = computeCrackPattern(entry.spot, hitAt);
      entry.variant = pat.variant;
      entry.uv = pat.uv;
      entry.stage = 1;
      this.crackedSet.add(entry);
    }
    this.crackedKeys.set(entry.key, { hits: entry.hits, variant: entry.variant, uv: entry.uv });
    if (newlyCracked) {
      this.dirty = true;
      this.sync();
    }
    return { spot: entry.spot, newlyCracked, shattered: false, stage: 1 };
  }

  /** Stage 0/1 -> Stage 2: completely removes pane visual & collider. */
  shatter(owner: number): WindowPaneSpot | null {
    const entry = this.byOwner.get(owner);
    if (!entry || entry.stage >= 2) return null;
    entry.stage = 2;
    this.crackedSet.delete(entry);
    this.brokenKeys.add(entry.key);
    this.crackedKeys.delete(entry.key);
    this.world.removeOwner(owner);
    this.dirty = true;
    this.sync();
    this.onShatter?.(entry.spot);
    return entry.spot;
  }

  /** Shatters any Stage 1 spiderweb-cracked panes touched by a moving body cylinder (player/bot). */
  shatterCrackedNear(x: number, y: number, z: number, radius: number, height = 1.75): WindowPaneSpot[] {
    const broken: WindowPaneSpot[] = [];
    if (this.crackedSet.size === 0) return broken;
    for (const entry of this.crackedSet) {
      const s = entry.spot;
      if (y + height < s.cy - s.sy * 0.5 || y > s.cy + s.sy * 0.5) continue;
      const hx = Math.max(0.16, s.sx * 0.5) + radius + 0.14;
      const hz = Math.max(0.16, s.sz * 0.5) + radius + 0.14;
      if (Math.abs(x - s.cx) <= hx && Math.abs(z - s.cz) <= hz) {
        entry.stage = 2;
        this.crackedSet.delete(entry);
        this.brokenKeys.add(entry.key);
        this.crackedKeys.delete(entry.key);
        this.world.removeOwner(entry.owner);
        broken.push(s);
        this.dirty = true;
      }
    }
    if (broken.length > 0) {
      this.sync();
      for (const s of broken) this.onShatter?.(s);
    }
    return broken;
  }

  private sync(): void {
    if (!this.dirty) return;
    this.dirty = false;
    let i0 = 0;
    let i1 = 0;
    for (const entry of this.byOwner.values()) {
      if (entry.stage >= 2) continue;
      const s = entry.spot;
      // Cracked Stage 1 gets tiny 2mm depth thickness on thin panes so both sides render crisp web lines
      const sx = s.sx < 0.06 && entry.stage === 1 ? 0.025 : s.sx;
      const sz = s.sz < 0.06 && entry.stage === 1 ? 0.025 : s.sz;
      _m.compose(_p.set(s.cx, s.cy, s.cz), _q.identity(), _s.set(sx, s.sy, sz));
      if (entry.stage === 0) {
        if (i0 < MAX_PANES) this.intactMesh.setMatrixAt(i0++, _m);
      } else {
        if (i1 < MAX_PANES) {
          this.crackedMesh.setMatrixAt(i1, _m);
          const [u0, v0, du, dv] = entry.uv;
          this.crackUvAttr.setXYZW(i1, u0, v0, du, dv);
          i1++;
        }
      }
    }
    this.intactMesh.count = i0;
    this.intactMesh.visible = i0 > 0;
    if (i0 > 0) {
      this.intactMesh.instanceMatrix.clearUpdateRanges();
      this.intactMesh.instanceMatrix.addUpdateRange(0, i0 * 16);
      this.intactMesh.instanceMatrix.needsUpdate = true;
    }

    this.crackedMesh.count = i1;
    this.crackedMesh.visible = i1 > 0;
    if (i1 > 0) {
      this.crackedMesh.instanceMatrix.clearUpdateRanges();
      this.crackedMesh.instanceMatrix.addUpdateRange(0, i1 * 16);
      this.crackedMesh.instanceMatrix.needsUpdate = true;
      this.crackUvAttr.clearUpdateRanges();
      this.crackUvAttr.addUpdateRange(0, i1 * 4);
      this.crackUvAttr.needsUpdate = true;
    }
  }

  prewarm(): () => void {
    const prev0 = this.intactMesh.count;
    const prev1 = this.crackedMesh.count;
    const prevV0 = this.intactMesh.visible;
    const prevV1 = this.crackedMesh.visible;
    _m.compose(_p.set(0, -500, 0), _q.identity(), _s.set(0.01, 0.01, 0.01));
    if (prev0 === 0) {
      this.intactMesh.setMatrixAt(0, _m);
      this.intactMesh.count = 1;
      this.intactMesh.instanceMatrix.needsUpdate = true;
    }
    if (prev1 === 0) {
      this.crackedMesh.setMatrixAt(0, _m);
      this.crackUvAttr.setXYZW(0, 0, 0.5, 0.25, 0.5);
      this.crackUvAttr.needsUpdate = true;
      this.crackedMesh.count = 1;
      this.crackedMesh.instanceMatrix.needsUpdate = true;
    }
    this.intactMesh.visible = true;
    this.crackedMesh.visible = true;
    return () => {
      this.intactMesh.count = prev0;
      this.crackedMesh.count = prev1;
      this.intactMesh.visible = prevV0;
      this.crackedMesh.visible = prevV1;
    };
  }

  dispose(): void {
    this.geo.dispose();
    this.crackedGeo.dispose();
    this.intactMat.dispose();
    this.crackedMat.dispose();
    this.crackTex?.dispose();
    this.intactMesh.removeFromParent();
    this.crackedMesh.removeFromParent();
  }
}
