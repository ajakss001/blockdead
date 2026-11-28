import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Document, NodeIO } from '@gltf-transform/core';
import { EXTMeshoptCompression } from '@gltf-transform/extensions';
import { reorder } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

const DIR = 'public/models/weapons';
const MANIFEST_PATH = join(DIR, 'weapons.json');
const PISTOL_MAGS = new Set(['mag_pistol_g17', 'mag_pistol_m1911']);
const TARGETS = [
  'mag_ak',
  'mag_m4',
  'mag_pistol_g17',
  'mag_pistol_m1911',
  'mod_ext_mag_ak',
  'mod_ext_mag_m4',
  'mod_ext_mag_g17',
];

function computeNormals(pos, idx) {
  const nor = new Float32Array(pos.length);
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const ux = pos[b * 3] - ax, uy = pos[b * 3 + 1] - ay, uz = pos[b * 3 + 2] - az;
    const vx = pos[c * 3] - ax, vy = pos[c * 3 + 1] - ay, vz = pos[c * 3 + 2] - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    for (const v of [a, b, c]) {
      nor[v * 3] += nx;
      nor[v * 3 + 1] += ny;
      nor[v * 3 + 2] += nz;
    }
  }
  for (let i = 0; i < nor.length; i += 3) {
    const len = Math.hypot(nor[i], nor[i + 1], nor[i + 2]) || 1;
    nor[i] /= len;
    nor[i + 1] /= len;
    nor[i + 2] /= len;
  }
  return nor;
}

function compactSubMesh(pos, nor, uv, triList) {
  const map = new Map();
  const newPos = [];
  const newNor = [];
  const newUv = [];
  const newIdx = [];
  for (let i = 0; i < triList.length; i++) {
    const oldV = triList[i];
    let mapped = map.get(oldV);
    if (mapped === undefined) {
      mapped = newPos.length / 3;
      map.set(oldV, mapped);
      newPos.push(pos[oldV * 3], pos[oldV * 3 + 1], pos[oldV * 3 + 2]);
      newNor.push(nor[oldV * 3], nor[oldV * 3 + 1], nor[oldV * 3 + 2]);
      newUv.push(uv[oldV * 2], uv[oldV * 2 + 1]);
    }
    newIdx.push(mapped);
  }
  return {
    pos: Float32Array.from(newPos),
    nor: Float32Array.from(newNor),
    uv: Float32Array.from(newUv),
    idx: newPos.length / 3 > 65535 ? Uint32Array.from(newIdx) : Uint16Array.from(newIdx),
  };
}

await MeshoptDecoder.ready;
await MeshoptEncoder.ready;
const io = new NodeIO()
  .registerExtensions([EXTMeshoptCompression])
  .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));

for (const id of TARGETS) {
  const filePath = join(DIR, `${id}.glb`);
  const inDoc = await io.read(filePath);
  const meshes = inDoc.getRoot().listMeshes();
  const bodyMesh = meshes.find((m) => m.getName() === 'body') ?? meshes[0];
  const existingTop = meshes.find((m) => m.getName() === 'topRound');
  const prim = bodyMesh.listPrimitives()[0];
  const pos = Float32Array.from(prim.getAttribute('POSITION').getArray());
  const nor = Float32Array.from(prim.getAttribute('NORMAL').getArray());
  const uv = Float32Array.from(prim.getAttribute('TEXCOORD_0').getArray());
  const idx = Array.from(prim.getIndices().getArray());

  let minX = Infinity;
  let maxX = -Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    if (pos[i] < minX) minX = pos[i];
    if (pos[i] > maxX) maxX = pos[i];
  }
  const halfX = (maxX - minX) * 0.5;
  const cyThresh = PISTOL_MAGS.has(id) ? -0.007 : -0.009;

  let topSub;
  if (existingTop) {
    const tp = existingTop.listPrimitives()[0];
    topSub = {
      pos: Float32Array.from(tp.getAttribute('POSITION').getArray()),
      nor: Float32Array.from(tp.getAttribute('NORMAL').getArray()),
      uv: Float32Array.from(tp.getAttribute('TEXCOORD_0').getArray()),
      idx: tp.getIndices().getArray(),
    };
  } else {
    const topIndices = [];
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      const cy = (pos[a * 3 + 1] + pos[b * 3 + 1] + pos[c * 3 + 1]) / 3;
      const cx = (pos[a * 3] + pos[b * 3] + pos[c * 3]) / 3;
      if (cy > cyThresh && Math.abs(cx) < halfX * 0.68) {
        topIndices.push(a, b, c);
      }
    }
    if (topIndices.length === 0) throw new Error(`${id}: empty topRound extraction`);
    topSub = compactSubMesh(pos, nor, uv, topIndices);
  }

  // Option A: Keep 'body' 100% watertight while depressing central top cartridge vertices below feed lips.
  const bodyPos = Float32Array.from(pos);
  let depressedVerts = 0;
  for (let i = 0; i < bodyPos.length; i += 3) {
    const x = bodyPos[i];
    const y = bodyPos[i + 1];
    if (Math.abs(x) < halfX * 0.64 && y > -0.012) {
      bodyPos[i + 1] = -0.014;
      depressedVerts++;
    }
  }
  const bodyNor = computeNormals(bodyPos, idx);
  const bodyIdx = bodyPos.length / 3 > 65535 ? Uint32Array.from(idx) : Uint16Array.from(idx);

  const outDoc = new Document();
  const buf = outDoc.createBuffer();
  const scene = outDoc.createScene(id);
  const mkPrim = (g) => {
    const acc = (type, arr) => outDoc.createAccessor().setType(type).setArray(arr).setBuffer(buf);
    const p = outDoc
      .createPrimitive()
      .setAttribute('POSITION', acc('VEC3', g.pos))
      .setAttribute('NORMAL', acc('VEC3', g.nor))
      .setAttribute('TEXCOORD_0', acc('VEC2', g.uv));
    p.setIndices(acc('SCALAR', g.idx));
    return p;
  };
  scene.addChild(outDoc.createNode('body').setMesh(outDoc.createMesh('body').addPrimitive(mkPrim({ pos: bodyPos, nor: bodyNor, uv, idx: bodyIdx }))));
  scene.addChild(outDoc.createNode('topRound').setMesh(outDoc.createMesh('topRound').addPrimitive(mkPrim(topSub))));

  await outDoc.transform(reorder({ encoder: MeshoptEncoder }));
  outDoc
    .createExtension(EXTMeshoptCompression)
    .setRequired(true)
    .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.FILTER });

  await io.write(filePath, outDoc);
  const totalTris = idx.length / 3;
  const topTris = topSub.idx.length / 3;
  manifest[id] = { parts: ['body', 'topRound'], tris: totalTris };
  console.log(
    `[split] ${id.padEnd(18)} body=${totalTris}t (100% casing preserved, ${depressedVerts} center verts depressed) topRound=${topTris}t`,
  );
}

writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 1) + '\n');
console.log('Updated', MANIFEST_PATH);
