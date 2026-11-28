import './domStub';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import { Frustum, Matrix4, PerspectiveCamera, Scene, Sphere } from 'three';
import { QUALITY_PRESETS } from '../render/QualityPresets';
import { Bandits, type BanditWorld } from '../systems/Bandits';
import { Containers } from '../systems/Containers';
import { ZombieSim, type ZombieWorld } from '../systems/zombies';
import { GunFx } from '../weapons/GunFx';
import { CollisionWorld } from '../world/CollisionWorld';
import { Doors } from '../world/Doors';
import { buildChunk, buildInterior } from '../world/gen/buildChunk';
import { CHUNK, WorldLayout } from '../world/gen/layout';
import { nearestPoi } from '../world/gen/poi';
import { FLOOR_H } from '../world/gen/highrise';
import { WindowPanes } from '../world/WindowPanes';
import { GLB_WORLD_SPECS, type GlbPlacement, LOD1_WORLD_MODELS, lodSwitchDistOf } from '../world/worldModels';
import { loadCharactersNode } from './nodeCharacters';

const proc = (globalThis as unknown as { process: { getBuiltinModule(m: string): unknown } }).process;
const fs = proc.getBuiltinModule('node:fs') as {
  existsSync(p: string): boolean;
  readdirSync(p: string): string[];
  statSync(p: string): { size: number };
};
const path = proc.getBuiltinModule('node:path') as { join(...a: string[]): string };

interface GlbStats {
  tris: number;
  vramMB: number;
  fileKB: number;
  dims: [number, number, number];
}

async function auditGlbFolder(io: NodeIO, dir: string): Promise<Map<string, GlbStats>> {
  const out = new Map<string, GlbStats>();
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.glb')) continue;
    const full = path.join(dir, f);
    const id = f.replace(/\.glb$/, '');
    const doc = await io.read(full);
    let tris = 0;
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity;
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (const m of doc.getRoot().listMeshes()) {
      for (const p of m.listPrimitives()) {
        const idx = p.getIndices();
        const pos = p.getAttribute('POSITION');
        if (!pos) continue;
        tris += Math.round((idx ? idx.getCount() : pos.getCount()) / 3);
        const arr = pos.getArray();
        for (let k = 0; k < arr.length; k += 3) {
          const x = arr[k],
            y = arr[k + 1],
            z = arr[k + 2];
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
        }
      }
    }
    let vramBytes = 0;
    for (const tex of doc.getRoot().listTextures()) {
      const sz = tex.getSize();
      const w = sz?.[0] ?? 512;
      const h = sz?.[1] ?? 512;
      // Full mip-chain uncompressed RGBA8 VRAM (~1.33x w*h*4)
      vramBytes += w * h * 4 * 1.333;
    }
    out.set(id, {
      tris,
      vramMB: vramBytes / (1024 * 1024),
      fileKB: fs.statSync(full).size / 1024,
      dims: [maxX - minX, maxY - minY, maxZ - minZ],
    });
  }
  return out;
}

function measureGlbSceneView(
  placements: GlbPlacement[],
  cx: number,
  cy: number,
  cz: number,
  yaw: number,
  fogFar: number,
  lod0Stats: Map<string, GlbStats>,
  lod1Stats: Map<string, GlbStats>,
) {
  const cam = new PerspectiveCamera(75, 16 / 9, 0.08, 120);
  cam.position.set(cx, cy, cz);
  cam.rotation.order = 'YXZ';
  cam.rotation.y = yaw;
  cam.updateMatrixWorld();
  const proj = new Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  const frustum = new Frustum().setFromProjectionMatrix(proj);
  const sphere = new Sphere();

  let lod0Count = 0;
  let lod1Count = 0;
  let visibleTris = 0;
  const activeBatches = new Set<string>();

  for (const p of placements) {
    const spec = GLB_WORLD_SPECS[p.id];
    if (!spec) continue;
    const maxD = Math.min(spec.lodDist, fogFar + 12);
    const dx = p.x - cx;
    const dy = p.y - cy;
    const dz = p.z - cz;
    const d2 = dx * dx + dz * dz;
    if (d2 > maxD * maxD) continue;
    const s = p.scale ?? Math.max(p.sx ?? 1, p.sy ?? 1, p.sz ?? 1);
    const cullLimit = spec.castShadow ? 22 : 8;
    if (d2 > cullLimit * cullLimit) {
      sphere.center.set(p.x, p.y + spec.size[1] * 0.5 * s, p.z);
      sphere.radius = Math.max(spec.size[0], spec.size[1], spec.size[2]) * 0.75 * s + 7;
      if (!frustum.intersectsSphere(sphere)) continue;
    }
    const switchD = lodSwitchDistOf(p.id);
    const d2Lod = p.id === 'fire_escape_smart_top' ? dx * dx + dy * dy + dz * dz : d2;
    const hasLod1 = LOD1_WORLD_MODELS.has(p.id) && lod1Stats.has(p.id);
    const useLod1 = hasLod1 && d2Lod > switchD * switchD;
    const tris = useLod1 ? (lod1Stats.get(p.id)?.tris ?? 0) : (lod0Stats.get(p.id)?.tris ?? 0);
    visibleTris += tris;
    if (useLod1) {
      lod1Count++;
      activeBatches.add(`${p.id}:lod1`);
    } else {
      lod0Count++;
      activeBatches.add(`${p.id}:lod0`);
    }
  }
  return { lod0Count, lod1Count, instances: lod0Count + lod1Count, visibleTris, batches: activeBatches.size };
}

export async function main(): Promise<number> {
  await MeshoptDecoder.ready;
  await loadCharactersNode();

  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.decoder': MeshoptDecoder });

  const worldLod0 = await auditGlbFolder(io, 'public/models/world');
  const worldLod1 = await auditGlbFolder(io, 'public/models/world/lod');
  const catLod0 = await auditGlbFolder(io, 'public/models/catastrophe');
  const catLod1 = await auditGlbFolder(io, 'public/models/catastrophe/lod');

  const allLod0 = new Map<string, GlbStats>([...worldLod0, ...catLod0]);
  const allLod1 = new Map<string, GlbStats>([...worldLod1, ...catLod1]);

  let catVramTotal = 0;
  let catTrisTotal = 0;
  let catMaxTris = 0;
  for (const s of catLod0.values()) {
    catVramTotal += s.vramMB;
    catTrisTotal += s.tris;
    if (s.tris > catMaxTris) catMaxTris = s.tris;
  }

  const fe0 = worldLod0.get('fire_escape_smart_top');
  const fe1 = worldLod1.get('fire_escape_smart_top');
  const rw0 = catLod0.get('razor_wire_coil');
  const rw1 = catLod1.get('razor_wire_coil');

  console.log('=== PERF BENCH: GLB ASSETS ===');
  console.log(
    JSON.stringify({
      worldCount: worldLod0.size,
      worldLod1Count: worldLod1.size,
      catCount: catLod0.size,
      catLod1Count: catLod1.size,
      catTotalTris: catTrisTotal,
      catMaxTris,
      catVramMB: Number(catVramTotal.toFixed(1)),
      fireEscape: { lod0Tris: fe0?.tris ?? 0, lod1Tris: fe1?.tris ?? 0 },
      razorWire: { lod0Tris: rw0?.tris ?? 0, lod1Tris: rw1?.tris ?? 0 },
    }),
  );

  const layout = new WorldLayout(1993);
  const qpHigh = QUALITY_PRESETS.high;

  // Scenario 1: Downtown (0,0) high 5x5 chunks + 4/6 interiors + WindowPanes
  const dtGlbs: GlbPlacement[] = [];
  const dtWinSpots = [];
  const tChunk0 = performance.now();
  let chunkMaxMs = 0;
  let highrises = [];
  for (let i = -2; i <= 2; i++) {
    for (let j = -2; j <= 2; j++) {
      const t0 = performance.now();
      const c = buildChunk(layout, i, j);
      const dt = performance.now() - t0;
      if (dt > chunkMaxMs) chunkMaxMs = dt;
      dtGlbs.push(...c.glbs);
      dtWinSpots.push(...c.windows);
      if (Math.abs(i) <= 1 && Math.abs(j) <= 1) highrises.push(...c.buildings);
    }
  }
  const chunkTotalMs = performance.now() - tChunk0;

  let intTimeTotal = 0;
  const intCount = Math.min(qpHigh.interiors, highrises.length);
  for (let k = 0; k < intCount; k++) {
    const t0 = performance.now();
    const idata = buildInterior(highrises[k], 1);
    intTimeTotal += performance.now() - t0;
    dtGlbs.push(...idata.glbs);
    dtWinSpots.push(...idata.windows);
  }

  const dtView = measureGlbSceneView(dtGlbs, 20, 1.7, 4.6, -Math.PI / 2, qpHigh.fogFar, allLod0, allLod1);

  // Measure WindowPanes addChunk + shatterCrackedNear(1000x) + removeChunk
  const wpScene = new Scene();
  const wpWorld = new CollisionWorld();
  const wp = new WindowPanes(wpScene, wpWorld);
  const tWpAdd0 = performance.now();
  wp.addChunk(1, dtWinSpots.slice(0, 2000));
  const wpAddMs = performance.now() - tWpAdd0;
  const tWpScan0 = performance.now();
  for (let i = 0; i < 1000; i++) wp.shatterCrackedNear(20, 1.0, 4.6, 0.35);
  const wpScan1kMs = performance.now() - tWpScan0;
  const tWpRem0 = performance.now();
  wp.removeChunk(1);
  const wpRemMs = performance.now() - tWpRem0;
  wp.dispose();

  // Scenario 2: Airliner Crash (1, -1)
  const crashGlbs: GlbPlacement[] = [];
  for (let i = 0; i <= 2; i++) {
    for (let j = -2; j <= 0; j++) {
      crashGlbs.push(...buildChunk(layout, i, j).glbs);
    }
  }
  const crashView = measureGlbSceneView(crashGlbs, 1.5 * CHUNK, 1.7, -0.5 * CHUNK, Math.PI / 4, qpHigh.fogFar, allLod0, allLod1);

  // Scenario 3: Military Base ('base')
  const baseSite = nearestPoi(layout, 'base', 0, 0, 120);
  const baseGlbs: GlbPlacement[] = [];
  if (baseSite) {
    const bw = baseSite.bw ?? 2;
    const bd = baseSite.bd ?? 2;
    for (let i = baseSite.i - 1; i <= baseSite.i + bw; i++) {
      for (let j = baseSite.j - 1; j <= baseSite.j + bd; j++) {
        baseGlbs.push(...buildChunk(layout, i, j).glbs);
      }
    }
  }
  const baseCx = baseSite ? (baseSite.i + (baseSite.bw ?? 2) * 0.5) * CHUNK : 0;
  const baseCz = baseSite ? (baseSite.j + (baseSite.bd ?? 2) * 0.5) * CHUNK : 0;
  const baseView = measureGlbSceneView(baseGlbs, baseCx, 1.7, baseCz + 24, 0, qpHigh.fogFar, allLod0, allLod1);

  // Scenario 4: Airport ('airport')
  const airSite = nearestPoi(layout, 'airport', 0, 0, 120);
  const airGlbs: GlbPlacement[] = [];
  if (airSite) {
    const bw = airSite.bw ?? 3;
    const bd = airSite.bd ?? 2;
    for (let i = airSite.i - 1; i <= airSite.i + bw; i++) {
      for (let j = airSite.j - 1; j <= airSite.j + bd; j++) {
        airGlbs.push(...buildChunk(layout, i, j).glbs);
      }
    }
  }
  const airCx = airSite ? (airSite.i + (airSite.bw ?? 3) * 0.5) * CHUNK : 0;
  const airCz = airSite ? (airSite.j + (airSite.bd ?? 2) * 0.5) * CHUNK : 0;
  const airView = measureGlbSceneView(airGlbs, airCx, 1.7, airCz + 20, -Math.PI / 3, qpHigh.fogFar, allLod0, allLod1);

  // Scenario 5: Firefight 8 bots + GunFx idle matrix checks
  const ffScene = new Scene();
  const ffWorld = new CollisionWorld();
  const ffDoors = new Doors(ffScene, ffWorld);
  const ffZWorld: ZombieWorld = {
    groundY: () => 0,
    resolveCircle: (p, r) => ffWorld.resolveCircle(p, r),
    rayHit: (ox, oy, oz, dx, dy, dz, max) => ffWorld.rayHit(ox, oy, oz, dx, dy, dz, max),
  };
  const zombies = new ZombieSim(ffZWorld, 0);
  const containers = new Containers(1993);
  const bWorld: BanditWorld = {
    scene: ffScene,
    groundY: (_x, _z, y = 0) => Math.max(0, Math.floor((y + 0.1) / FLOOR_H) * FLOOR_H),
    resolveCircle: (pos, r) => ffWorld.resolveCircle(pos, r),
    rayHit: (ox, oy, oz, dx, dy, dz, max, ignoreGlass = false) => ffWorld.rayHit(ox, oy, oz, dx, dy, dz, max, ignoreGlass),
    rayHitDetail: (ox, oy, oz, dx, dy, dz, max, ignoreGlass = false) => ffWorld.rayHitDetail(ox, oy, oz, dx, dy, dz, max, ignoreGlass),
    boxesNear: (x, z, r, out) => ffWorld.boxesNear(x, z, r, (b) => out.push(b)),
    buildingsNear: () => [],
    doorsNear: (x, y, z, r) => ffDoors.doorsNear(x, y, z, r),
    onBreakGlass: () => {},
    addRagdoll: () => {},
    removeRagdoll: () => {},
    zombies,
    noise: () => {},
    hurtPlayer: () => {},
    placeAt: () => 'street',
  };
  const bandits = new Bandits(bWorld);
  const spawnAccess = bandits as unknown as {
    spawnBot(x: number, y: number, z: number, faction: string, kind: string, w: string, isGun: boolean, mods?: string[], opts?: { role?: string }): unknown;
  };
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2;
    spawnAccess.spawnBot(Math.cos(a) * 14, 0, Math.sin(a) * 14, k < 3 ? 'black' : 'pmc', 'street', k % 2 === 0 ? 'rifle_ak' : 'rifle_m4a1', true, ['mod_suppressor']);
  }
  const gunFx = new GunFx(ffScene);
  const idleVer0 = (gunFx as unknown as { caseMesh: { instanceMatrix: { version: number } } }).caseMesh.instanceMatrix.version;
  let ffTotalMs = 0;
  let ffMaxMs = 0;
  for (let tick = 0; tick < 120; tick++) {
    const t0 = performance.now();
    bandits.update(1 / 60, 0, 0, 0, false, true, false, 0, 0, 0, true);
    gunFx.update(1 / 60);
    const dt = performance.now() - t0;
    ffTotalMs += dt;
    if (dt > ffMaxMs) ffMaxMs = dt;
  }
  const idleVer1 = (gunFx as unknown as { caseMesh: { instanceMatrix: { version: number } } }).caseMesh.instanceMatrix.version;
  bandits.dispose();
  gunFx.dispose();

  console.log('=== PERF BENCH: SCENARIOS ===');
  console.log(
    JSON.stringify({
      presetHigh: { msaa: qpHigh.msaa, shadowMapSize: qpHigh.shadowMapSize, interiors: qpHigh.interiors, foliageCap: qpHigh.foliage.cap },
      downtown: {
        chunkTotalMs: Number(chunkTotalMs.toFixed(1)),
        chunkMaxMs: Number(chunkMaxMs.toFixed(1)),
        interiorsLoaded: intCount,
        interiorsMs: Number(intTimeTotal.toFixed(1)),
        totalPlacements: dtGlbs.length,
        ...dtView,
        wpAddMs: Number(wpAddMs.toFixed(2)),
        wpScan1kMs: Number(wpScan1kMs.toFixed(2)),
        wpRemMs: Number(wpRemMs.toFixed(2)),
      },
      airlinerCrash: crashView,
      militaryBase: baseView,
      airport: airView,
      firefight8Bots: {
        avgTickMs: Number((ffTotalMs / 120).toFixed(3)),
        maxTickMs: Number(ffMaxMs.toFixed(2)),
        gunFxIdleUploads: idleVer1 - idleVer0,
      },
    }),
  );

  void (containers.loadedCount);
  return 0;
}
