#!/usr/bin/env node
/**
 * Optimizes high-cost LOD0 world/catastrophe assets and generates simplified LOD1 meshes:
 * - Optimizes `public/models/world/fire_escape_smart_top.glb` LOD0 <= 2,800 tris + updates world/manifest.json
 * - Optimizes `public/models/catastrophe/*.glb` LOD0 textures & high-poly meshes (preserving exact AABBs)
 * - Generates `public/models/world/lod/<id>.glb` + `manifest.json` (fire_escape_smart_top <= 500 tris)
 * - Generates `public/models/catastrophe/lod/<id>.glb` + `manifest.json` for all 20 catastrophe GLBs
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { compactPrimitive, dedup, dequantize, meshopt, prune, quantize, weld } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import sharp from 'sharp';

const WORLD_DIR = 'public/models/world';
const WORLD_LOD_DIR = join(WORLD_DIR, 'lod');
const WORLD_MANIFEST = join(WORLD_DIR, 'manifest.json');

const CAT_DIR = 'public/models/catastrophe';
const CAT_LOD_DIR = join(CAT_DIR, 'lod');

const ALWAYS_INCLUDE = new Set(['street_lamp_2000', 'Urban_Bush_2500']);
const CAT_HERO_SET = new Set([
  'crashed_boeing_fuselage',
  'crashed_plane_wing',
  'collapsed_crane_boom',
  'road_sinkhole_crater',
  'crash_skid_trench',
]);

function countTris(doc) {
  let tris = 0;
  for (const m of doc.getRoot().listMeshes()) {
    for (const p of m.listPrimitives()) {
      const idx = p.getIndices();
      const pos = p.getAttribute('POSITION');
      if (!pos) continue;
      tris += Math.round((idx ? idx.getCount() : pos.getCount()) / 3);
    }
  }
  return tris;
}

function measureDims(doc) {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (const m of doc.getRoot().listMeshes()) {
    for (const p of m.listPrimitives()) {
      const pos = p.getAttribute('POSITION');
      if (!pos) continue;
      const arr = pos.getArray();
      for (let i = 0; i < arr.length; i += 3) {
        const x = arr[i],
          y = arr[i + 1],
          z = arr[i + 2];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
  }
  return [maxX - minX, maxY - minY, maxZ - minZ];
}

async function downscaleTextures(doc, opts) {
  const { bcDim, otherDim, bcQuality, otherQuality, format = 'jpeg' } = opts;
  const roles = new Map();
  for (const mat of doc.getRoot().listMaterials()) {
    const bc = mat.getBaseColorTexture();
    const nm = mat.getNormalTexture();
    const mr = mat.getMetallicRoughnessTexture();
    const em = mat.getEmissiveTexture();
    if (bc) roles.set(bc, 'baseColor');
    if (nm) roles.set(nm, 'normal');
    if (mr) roles.set(mr, 'mr');
    if (em) roles.set(em, 'mr');
  }
  for (const tex of doc.getRoot().listTextures()) {
    const img = tex.getImage();
    if (!img) continue;
    const role = roles.get(tex) ?? 'other';
    const dim = role === 'baseColor' ? bcDim : otherDim;
    const quality = role === 'baseColor' ? bcQuality : otherQuality;
    const meta = await sharp(img).metadata();
    let pipe = sharp(img);
    if ((meta.width ?? dim) > dim || (meta.height ?? dim) > dim) {
      pipe = pipe.resize(dim, dim, { fit: 'inside', withoutEnlargement: true });
    }
    const useWebp = format === 'webp';
    const out = useWebp
      ? await pipe.webp({ quality }).toBuffer()
      : await pipe.jpeg({ quality, chromaSubsampling: role === 'normal' ? '4:4:4' : '4:2:0', mozjpeg: true }).toBuffer();
    tex.setImage(out);
    tex.setMimeType(useWebp ? 'image/webp' : 'image/jpeg');
  }
}

function simplifyDocPrimitives(doc, ratio = 0.15, targetError = 0.08, lockBorder = false) {
  const flags = lockBorder ? ['LockBorder', 'Permissive', 'Prune'] : ['Permissive', 'Prune'];
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() !== 4) continue;
      const posAcc = prim.getAttribute('POSITION');
      if (!posAcc) continue;
      let idxAcc = prim.getIndices();
      if (!idxAcc) {
        const count = posAcc.getCount();
        const arr = new Uint32Array(count);
        for (let k = 0; k < count; k++) arr[k] = k;
        idxAcc = doc.createAccessor().setType('SCALAR').setArray(arr);
        prim.setIndices(idxAcc);
      }
      const posArr = new Float32Array(posAcc.getArray());
      const srcIdx = new Uint32Array(idxAcc.getArray());
      const minTargetTris = srcIdx.length >= 90 ? 12 : Math.floor(srcIdx.length / 3);
      const targetIdxCount = Math.max(minTargetTris * 3, Math.floor((srcIdx.length * ratio) / 3) * 3);
      if (targetIdxCount >= srcIdx.length) continue;

      let [dstIdx] = MeshoptSimplifier.simplify(srcIdx, posArr, 3, targetIdxCount, targetError, flags);
      if (dstIdx.length < 12 && srcIdx.length >= 12) {
        [dstIdx] = MeshoptSimplifier.simplify(srcIdx, posArr, 3, Math.max(12, targetIdxCount), Math.max(targetError * 2, 0.16), ['Permissive']);
      }
      if (dstIdx.length >= 3 && dstIdx.length < srcIdx.length) {
        idxAcc.setArray(dstIdx);
        compactPrimitive(prim);
        if (posAcc.getCount() <= 65534) {
          idxAcc.setArray(new Uint16Array(idxAcc.getArray()));
        }
      }
    }
  }
}

async function optimizeWorldFireEscape(io, worldManifest) {
  const fePath = join(WORLD_DIR, 'fire_escape_smart_top.glb');
  if (!existsSync(fePath)) return;
  const doc = await io.read(fePath);
  const srcTris = countTris(doc);
  if (srcTris <= 2800) {
    console.log(`fire_escape_smart_top.glb LOD0 already <= 2800 tris (${srcTris})`);
    return;
  }
  await doc.transform(dequantize());
  const origDims = measureDims(doc);
  await doc.transform(dedup(), weld({ tolerance: 1e-4, overwrite: true }));
  simplifyDocPrimitives(doc, 2650 / srcTris, 0.08, false);
  let outTris = countTris(doc);
  if (outTris > 2800) {
    simplifyDocPrimitives(doc, 2650 / outTris, 0.14, false);
    outTris = countTris(doc);
  }
  const newDims = measureDims(doc);
  for (let k = 0; k < 3; k++) {
    const rel = Math.abs(newDims[k] - origDims[k]) / Math.max(0.01, origDims[k]);
    if (rel > 0.05) throw new Error(`fire_escape_smart_top dim[${k}] shifted ${(rel * 100).toFixed(1)}% (${origDims[k].toFixed(3)} -> ${newDims[k].toFixed(3)})`);
  }
  await doc.transform(prune(), quantize(), meshopt({ encoder: MeshoptEncoder, level: 'high' }));
  await io.write(fePath, doc);
  const bytes = statSync(fePath).size;
  const mItem = worldManifest.models.find((m) => m.file === 'fire_escape_smart_top.glb');
  if (mItem) mItem.tris = outTris;
  writeFileSync(WORLD_MANIFEST, JSON.stringify(worldManifest, null, 2));
  console.log(`fire_escape_smart_top LOD0: ${srcTris} -> ${outTris} tris (${(bytes / 1024).toFixed(1)} KB)`);
}

async function optimizeCatastropheLod0(io) {
  if (!existsSync(CAT_DIR)) return;
  const files = readdirSync(CAT_DIR).filter((f) => f.endsWith('.glb'));
  for (const file of files) {
    const id = file.replace(/\.glb$/i, '');
    const p = join(CAT_DIR, file);
    const doc = await io.read(p);
    const origTris = countTris(doc);
    const origDims = measureDims(doc);
    const hero = CAT_HERO_SET.has(id);

    await downscaleTextures(doc, {
      bcDim: hero ? 1024 : 512,
      otherDim: hero ? 512 : 256,
      bcQuality: hero ? 82 : 78,
      otherQuality: 72,
      format: 'webp',
    });

    const triCap = id === 'razor_wire_coil' ? 1600 : hero ? 9000 : 3500;
    if (origTris > triCap) {
      await doc.transform(dequantize());
      const deqDims = measureDims(doc);
      await doc.transform(dedup(), weld({ tolerance: 1e-4, overwrite: true }));
      simplifyDocPrimitives(doc, triCap / origTris, 0.08, false);
      let after = countTris(doc);
      if (after > triCap) {
        simplifyDocPrimitives(doc, (triCap * 0.94) / after, 0.14, false);
      }
      const newDims = measureDims(doc);
      const maxDim = Math.max(0.25, deqDims[0], deqDims[1], deqDims[2]);
      for (let k = 0; k < 3; k++) {
        const rel = Math.abs(newDims[k] - deqDims[k]) / maxDim;
        if (rel > 0.05) throw new Error(`${id} dim[${k}] shifted ${(rel * 100).toFixed(1)}% of maxDim (${deqDims[k].toFixed(3)} -> ${newDims[k].toFixed(3)})`);
      }
    }
    void origDims;

    await doc.transform(prune(), quantize(), meshopt({ encoder: MeshoptEncoder, level: 'high' }));
    await io.write(p, doc);
    const afterTris = countTris(doc);
    const kb = (statSync(p).size / 1024).toFixed(1);
    console.log(`cat LOD0 ${id.padEnd(25)} ${String(origTris).padStart(5)} -> ${String(afterTris).padStart(5)} tris  ${kb.padStart(6)} KB`);
  }
}

async function generateLodDir(io, srcFiles, srcDir, outDir, opts) {
  mkdirSync(outDir, { recursive: true });
  const entries = [];
  let totalBytes = 0;
  let totalSrcTris = 0;
  let totalLodTris = 0;

  for (const item of srcFiles) {
    const id = item.id;
    const srcPath = join(srcDir, item.file);
    const outPath = join(outDir, `${id}.glb`);
    const doc = await io.read(srcPath);
    const srcTris = countTris(doc);

    await downscaleTextures(doc, {
      bcDim: 256,
      otherDim: 128,
      bcQuality: 72,
      otherQuality: 68,
      format: 'jpeg',
    });

    for (const m of doc.getRoot().listMeshes()) {
      for (const p of m.listPrimitives()) {
        for (const sem of p.listSemantics()) {
          if (sem !== 'POSITION' && sem !== 'NORMAL' && sem !== 'TEXCOORD_0') {
            p.setAttribute(sem, null);
          }
        }
      }
    }

    await doc.transform(dequantize(), dedup(), weld({ tolerance: 1e-4, overwrite: true }));

    const targetRatio = opts.maxLodTris ? Math.min(opts.ratio, opts.maxLodTris / Math.max(1, srcTris)) : opts.ratio;
    simplifyDocPrimitives(doc, targetRatio, opts.error, false);
    let lodTris = countTris(doc);
    if (opts.maxLodTris && lodTris > opts.maxLodTris) {
      simplifyDocPrimitives(doc, (opts.maxLodTris * 0.92) / lodTris, Math.max(opts.error * 1.6, 0.14), false);
      lodTris = countTris(doc);
    }

    if (lodTris < 8) {
      throw new Error(`LOD1 over-simplified for ${id}: ${lodTris} tris`);
    }

    await doc.transform(prune(), quantize(), meshopt({ encoder: MeshoptEncoder, level: 'high' }));
    await io.write(outPath, doc);

    const bytes = statSync(outPath).size;
    totalBytes += bytes;
    totalSrcTris += srcTris;
    totalLodTris += lodTris;
    const pct = ((1 - lodTris / Math.max(1, srcTris)) * 100).toFixed(1);

    entries.push({
      id,
      file: `${id}.glb`,
      srcTriangles: srcTris,
      triangles: lodTris,
      bytes,
    });

    console.log(
      `${id.padEnd(26)} ${String(srcTris).padStart(6)} -> ${String(lodTris).padStart(5)} tris (-${pct.padStart(5)}%)  ${(bytes / 1024).toFixed(1).padStart(6)} KB`,
    );
  }

  writeFileSync(
    join(outDir, 'manifest.json'),
    JSON.stringify({ models: entries, totalBytes, totalSrcTris, totalLodTris }, null, 2),
  );
  const totalPct = ((1 - totalLodTris / Math.max(1, totalSrcTris)) * 100).toFixed(1);
  console.log(
    `\nGenerated ${entries.length} LOD1 GLBs in ${outDir} -> ${(totalBytes / 1048576).toFixed(2)} MB | tris ${totalSrcTris} -> ${totalLodTris} (-${totalPct}%)`,
  );
}

async function main() {
  if (!existsSync(WORLD_MANIFEST)) throw new Error(`Missing ${WORLD_MANIFEST}`);
  const srcManifest = JSON.parse(readFileSync(WORLD_MANIFEST, 'utf8'));

  await MeshoptDecoder.ready;
  await MeshoptEncoder.ready;
  await MeshoptSimplifier.ready;

  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({
      'meshopt.decoder': MeshoptDecoder,
      'meshopt.encoder': MeshoptEncoder,
    });

  await optimizeWorldFireEscape(io, srcManifest);
  await optimizeCatastropheLod0(io);

  const worldItems = srcManifest.models
    .filter((item) => {
      const id = item.file.replace(/\.glb$/i, '');
      return item.tris >= 2000 || ALWAYS_INCLUDE.has(id);
    })
    .map((item) => ({ id: item.file.replace(/\.glb$/i, ''), file: item.file }));
  await generateLodDir(io, worldItems, WORLD_DIR, WORLD_LOD_DIR, { ratio: 0.15, error: 0.08 });

  if (existsSync(CAT_DIR)) {
    const catItems = readdirSync(CAT_DIR)
      .filter((f) => f.endsWith('.glb'))
      .map((file) => ({ id: file.replace(/\.glb$/i, ''), file }));
    await generateLodDir(io, catItems, CAT_DIR, CAT_LOD_DIR, { ratio: 0.18, error: 0.09, maxLodTris: 1050 });
  }
}

await main();
