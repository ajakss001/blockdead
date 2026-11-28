import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const OUT_DIR = join(ROOT, 'public', 'audio', 'weapons');
const MANIFEST_PATH = join(ROOT, 'public', 'audio', 'manifest.json');

const SOURCES = {
  akReload: 'C:/Users/pmoro/Downloads/Перезарядка_автомата_#2-1795367094633.wav',
  bolt: 'C:/Users/pmoro/Downloads/Затвор_болтовой_винт_#4-1795367066718.wav',
  magCheck: 'C:/Users/pmoro/Downloads/Проверка_магазина_(н_#4-1795367000503.wav',
};

function readMonoWav(filePath) {
  const buf = readFileSync(filePath);
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const bitsPerSample = buf.readUInt16LE(34);
  let pos = 12;
  let dataOffset = 0;
  let dataSize = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const sz = buf.readUInt32LE(pos + 4);
    if (id === 'data') {
      dataOffset = pos + 8;
      dataSize = sz;
      break;
    }
    pos += 8 + sz;
  }
  const frameBytes = channels * (bitsPerSample / 8);
  const frameCount = Math.floor(dataSize / frameBytes);
  const out = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const idx = dataOffset + i * frameBytes + c * (bitsPerSample / 8);
      const v =
        bitsPerSample === 16
          ? buf.readInt16LE(idx) / 32768
          : bitsPerSample === 24
            ? ((buf.readInt8(idx + 2) << 16) | buf.readUInt16LE(idx)) / 8388608
            : buf.readFloatLE(idx);
      sum += v;
    }
    out[i] = sum / channels;
  }
  return { samples: out, sampleRate };
}

function writeMonoWav16(filePath, samples, sampleRate) {
  const n = samples.length;
  const dataBytes = n * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < n; i++) {
    const cl = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(cl * 32767), 44 + i * 2);
  }
  writeFileSync(filePath, buf);
}

function resampleLinear(samples, srcRate, dstRate) {
  if (srcRate === dstRate) return samples;
  const outLen = Math.max(1, Math.round((samples.length * dstRate) / srcRate));
  const out = new Float32Array(outLen);
  const ratio = srcRate / dstRate;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const t = pos - i0;
    out[i] = samples[i0] * (1 - t) + samples[i1] * t;
  }
  return out;
}

function sliceAndNormalize(src, startSec, endSec, fadeInMs = 2, fadeOutMs = 18) {
  const TARGET_RATE = 32000;
  const { samples, sampleRate } = src;
  const s0 = Math.max(0, Math.floor(startSec * sampleRate));
  const s1 = Math.min(samples.length, Math.floor(endSec * sampleRate));
  let srcPeak = 1e-6;
  for (let i = s0; i < s1; i++) srcPeak = Math.max(srcPeak, Math.abs(samples[i]));
  const leadThresh = srcPeak * 0.05;
  let beg = s0;
  let end = s1;
  while (beg < end && Math.abs(samples[beg]) < leadThresh) beg++;
  while (end > beg && Math.abs(samples[end - 1]) < srcPeak * 0.015) end--;
  beg = Math.max(s0, beg - Math.floor(0.002 * sampleRate));
  end = Math.min(samples.length, end + Math.floor(0.012 * sampleRate));
  const lenSrc = Math.max(Math.floor(0.09 * sampleRate), end - beg);
  const raw = new Float32Array(lenSrc);
  for (let i = 0; i < lenSrc && beg + i < samples.length; i++) raw[i] = samples[beg + i];
  const clip = resampleLinear(raw, sampleRate, TARGET_RATE);
  const len = clip.length;
  let peak = 1e-6;
  for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(clip[i]));
  const targetPeak = 10 ** (-1 / 20); // -1 dBFS
  const scale = targetPeak / peak;
  const fi = Math.max(1, Math.floor((fadeInMs / 1000) * TARGET_RATE));
  const fo = Math.max(1, Math.floor((fadeOutMs / 1000) * TARGET_RATE));
  for (let i = 0; i < len; i++) {
    let w = 1;
    if (i < fi) w *= i / fi;
    if (len - 1 - i < fo) w *= (len - 1 - i) / fo;
    clip[i] *= scale * w;
  }
  return { clip, sampleRate: TARGET_RATE };
}

for (const [k, p] of Object.entries(SOURCES)) {
  if (!existsSync(p)) {
    throw new Error(`Missing source WAV (${k}): ${p}`);
  }
}

mkdirSync(OUT_DIR, { recursive: true });
const ak = readMonoWav(SOURCES.akReload);
const bolt = readMonoWav(SOURCES.bolt);
const magCheck = readMonoWav(SOURCES.magCheck);

// AK empty-reload bolt carrier pull back (~2.52..2.86s) & snap forward (~3.30..3.68s)
const akPull = sliceAndNormalize(ak, 2.52, 2.86);
const akRel = sliceAndNormalize(ak, 3.30, 3.68);
// M4 bolt-catch / charging-handle metallic snap from bolt recording tail
const m4Catch = sliceAndNormalize(bolt, 1.24, 1.54);
// Pistol slide release click-clack from crisp steel magCheck transient
const pistolSlide = sliceAndNormalize(magCheck, 1.44, 1.68);

const outputs = [
  ['rack_ak_pull.wav', akPull, 'gunRackAkPull'],
  ['rack_ak_release.wav', akRel, 'gunRackAkRelease'],
  ['rack_m4_catch.wav', m4Catch, 'gunRackM4Catch'],
  ['rack_pistol_slide.wav', pistolSlide, 'gunRackPistolSlide'],
];

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
for (const [file, res, group] of outputs) {
  const dst = join(OUT_DIR, file);
  writeMonoWav16(dst, res.clip, res.sampleRate);
  manifest[group] = [`weapons/${file}`];
  console.log(`${file}: ${(res.clip.length / res.sampleRate).toFixed(3)}s, ${(statSync(dst).size / 1024).toFixed(1)} KB -> ${group}`);
}
writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
console.log('Updated public/audio/manifest.json cleanly.');
