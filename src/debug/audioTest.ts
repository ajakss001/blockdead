import './domStub';
import { PerspectiveCamera, Scene, Vector3 } from 'three';
import { type Gait, MISSING_WAV_EVENTS, Sound, type StepSurface, sfx } from '../audio/Sound';
import { type SampleGroup, Samples } from '../audio/samples';
import { InputManager } from '../input/InputManager';
import { PlayerController } from '../player/PlayerController';
import { Viewmodel } from '../player/Viewmodel';
import { Particles } from '../render/Particles';
import { Firearms, type FirearmsWorld } from '../systems/Firearms';
import { Inventory } from '../systems/Inventory';
import { type ZombieWorld, ZombieSim } from '../systems/zombies';
import { giveLoadout } from '../weapons/give';
import type { GunId } from '../weapons/guns';
import { type BuildingDesc, FLOOR_H, highriseSurfaceY, local as highriseLocal } from '../world/gen/highrise';
import { CollisionWorld } from '../world/CollisionWorld';
import { Doors } from '../world/Doors';
import { BAND, CHUNK, ROAD_HALF, WorldLayout } from '../world/gen/layout';
import type { AnxietyAudio } from '../audio/AnxietyAudio';
import { WorldLife } from '../world/WorldLife';

type FsMod = {
  existsSync(p: string): boolean;
  readFileSync(p: string, enc?: string): unknown;
};
type PathMod = { resolve(...p: string[]): string; join(...p: string[]): string };
const proc = (globalThis as unknown as { process: { getBuiltinModule(m: string): unknown } }).process;
const fs = proc.getBuiltinModule('node:fs') as FsMod;
const path = proc.getBuiltinModule('node:path') as PathMod;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

interface PlayedSample {
  group: SampleGroup;
  rate: number;
  startTime: number;
  gain: number;
}

interface CreatedPanner {
  panningModel: string;
  distanceModel: string;
  refDistance: number;
  maxDistance: number;
  rolloffFactor: number;
  x: number;
  y: number;
  z: number;
}

function makeParam(initial = 0) {
  return {
    value: initial,
    setValueAtTime(v: number) { this.value = v; return this; },
    linearRampToValueAtTime(v: number) { this.value = v; return this; },
    exponentialRampToValueAtTime(v: number) { this.value = v; return this; },
    setTargetAtTime(v: number) { this.value = v; return this; },
    setValueCurveAtTime(vs: Float32Array) { if (vs.length) this.value = vs[vs.length - 1]; return this; },
  };
}

function createMockWebAudio() {
  const played: PlayedSample[] = [];
  const panners: CreatedPanner[] = [];
  const bufToGroup = new Map<object, SampleGroup>();
  let time = 1.0;
  let oscillatorCount = 0;
  let stopCount = 0;

  const baseNode = (ac: unknown) => ({
    context: ac,
    connect(dest: unknown) { return dest; },
    disconnect() {},
  });

  const ac = {
    get currentTime() { return time; },
    set currentTime(v: number) { time = v; },
    sampleRate: 32000,
    state: 'running' as AudioContextState,
    destination: { context: null as unknown },
    listener: {
      positionX: makeParam(0),
      positionY: makeParam(0),
      positionZ: makeParam(0),
      forwardX: makeParam(0),
      forwardY: makeParam(0),
      forwardZ: makeParam(-1),
      upX: makeParam(0),
      upY: makeParam(1),
      upZ: makeParam(0),
    },
    resume: () => Promise.resolve(),
    suspend: () => Promise.resolve(),
    createGain() {
      return { ...baseNode(this), gain: makeParam(1) };
    },
    createBiquadFilter() {
      return { ...baseNode(this), type: 'lowpass', frequency: makeParam(350), Q: makeParam(1) };
    },
    createDynamicsCompressor() {
      return {
        ...baseNode(this),
        threshold: makeParam(-24),
        knee: makeParam(30),
        ratio: makeParam(12),
        attack: makeParam(0.003),
        release: makeParam(0.25),
      };
    },
    createWaveShaper() {
      return { ...baseNode(this), curve: null as Float32Array | null, oversample: 'none' };
    },
    createConvolver() {
      return { ...baseNode(this), buffer: null as AudioBuffer | null };
    },
    createPanner() {
      const rec: CreatedPanner = {
        panningModel: 'equalpower',
        distanceModel: 'inverse',
        refDistance: 1,
        maxDistance: 10000,
        rolloffFactor: 1,
        x: 0,
        y: 0,
        z: 0,
      };
      panners.push(rec);
      const px = { get value() { return rec.x; }, set value(v: number) { rec.x = v; }, setValueAtTime(v: number) { rec.x = v; } };
      const py = { get value() { return rec.y; }, set value(v: number) { rec.y = v; }, setValueAtTime(v: number) { rec.y = v; } };
      const pz = { get value() { return rec.z; }, set value(v: number) { rec.z = v; }, setValueAtTime(v: number) { rec.z = v; } };
      return {
        ...baseNode(this),
        get panningModel() { return rec.panningModel; },
        set panningModel(v: string) { rec.panningModel = v; },
        get distanceModel() { return rec.distanceModel; },
        set distanceModel(v: string) { rec.distanceModel = v; },
        get refDistance() { return rec.refDistance; },
        set refDistance(v: number) { rec.refDistance = v; },
        get maxDistance() { return rec.maxDistance; },
        set maxDistance(v: number) { rec.maxDistance = v; },
        get rolloffFactor() { return rec.rolloffFactor; },
        set rolloffFactor(v: number) { rec.rolloffFactor = v; },
        positionX: px,
        positionY: py,
        positionZ: pz,
        setPosition(x: number, y: number, z: number) { rec.x = x; rec.y = y; rec.z = z; },
      };
    },
    createBuffer(channels: number, length: number, sampleRate: number) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: (c: number) => data[c],
      };
    },
    createBufferSource() {
      let gainNode: { gain?: { value: number } } | null = null;
      const node = {
        ...baseNode(this),
        connect(dest: unknown) {
          gainNode = dest as { gain?: { value: number } };
          return dest;
        },
        buffer: null as AudioBuffer | null,
        loop: false,
        playbackRate: makeParam(1),
        start(when = 0) {
          if (node.buffer) {
            const grp = bufToGroup.get(node.buffer);
            if (grp) played.push({ group: grp, rate: node.playbackRate.value, startTime: when, gain: gainNode?.gain?.value ?? 1 });
          }
        },
        stop() { stopCount++; },
      };
      return node;
    },
    createOscillator() {
      oscillatorCount++;
      return {
        ...baseNode(this),
        type: 'sine',
        frequency: makeParam(440),
        start() {},
        stop() {},
      };
    },
  };
  ac.destination.context = ac;

  return {
    ac: ac as unknown as AudioContext,
    played,
    panners,
    bufToGroup,
    get oscillatorCount() { return oscillatorCount; },
    get stopCount() { return stopCount; },
    advance(dt: number) { time += dt; },
  };
}

function readWavMetrics(filePath: string) {
  const buf = fs.readFileSync(filePath) as Uint8Array;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const riff = String.fromCharCode(buf[0], buf[1], buf[2], buf[3]);
  const wave = String.fromCharCode(buf[8], buf[9], buf[10], buf[11]);
  assert(riff === 'RIFF' && wave === 'WAVE', `Invalid WAV header: ${filePath}`);
  const audioFmt = view.getUint16(20, true);
  const ch = view.getUint16(22, true);
  const sr = view.getUint32(24, true);
  const bits = view.getUint16(34, true);
  const dataLen = view.getUint32(40, true);
  assert(audioFmt === 1 && ch === 1 && sr === 32000 && bits === 16, `Unexpected PCM params in ${filePath}: fmt=${audioFmt} ch=${ch} sr=${sr} bits=${bits}`);

  const n = Math.floor(dataLen / 2);
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = view.getInt16(44 + i * 2, true) / 32768;
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / Math.max(1, n));
  const leadThresh = Math.max(0.012, peak * 0.04);
  let leadSamples = n;
  for (let i = 0; i < n; i++) {
    if (Math.abs(view.getInt16(44 + i * 2, true) / 32768) >= leadThresh) {
      leadSamples = i;
      break;
    }
  }
  let secondaryImpact = false;
  if (filePath.includes('footsteps')) {
    const win = Math.round(sr * 0.012);
    const hop = Math.round(sr * 0.004);
    const env: { t: number; r: number }[] = [];
    for (let pos = 0; pos + win <= n; pos += hop) {
      let s = 0;
      for (let k = 0; k < win; k++) {
        const v = view.getInt16(44 + (pos + k) * 2, true) / 32768;
        s += v * v;
      }
      env.push({ t: pos / sr, r: Math.sqrt(s / win) });
    }
    let mi = 0;
    for (let i = 1; i < env.length; i++) if (env[i].r > env[mi].r) mi = i;
    const mr = env[mi]?.r ?? 0;
    const mt = env[mi]?.t ?? 0;
    let vr = mr;
    for (let i = mi + 1; i < env.length; i++) {
      vr = Math.min(vr, env[i].r);
      if (env[i].t - mt >= 0.105 && env[i].r >= mr * 0.55 && env[i].r >= vr * 1.8) secondaryImpact = true;
    }
  }
  return {
    dur: n / sr,
    peak,
    rms,
    leadMs: (leadSamples / sr) * 1000,
    secondaryImpact,
    tailPeakAfter156: (() => {
      const i0 = Math.floor(1.56 * sr);
      let tp = 0;
      for (let i = i0; i < n; i++) {
        const a = Math.abs(view.getInt16(44 + i * 2, true) / 32768);
        if (a > tp) tp = a;
      }
      return tp;
    })(),
  };
}

function auditAllAudioAssets(): Record<SampleGroup, string[]> {
  const manifestPath = path.resolve('public/audio/manifest.json');
  assert(fs.existsSync(manifestPath), `Missing manifest: ${manifestPath}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8') as string) as Record<SampleGroup, string[]>;
  const groups = Object.keys(manifest) as SampleGroup[];
  assert(groups.length >= 70, `Expected >= 70 groups in manifest.json, got ${groups.length}`);
  const requiredPatchGroups: SampleGroup[] = [
    'stepConcreteWalk',
    'stepConcreteRun',
    'tvStatic',
    'lootCrateWood',
    'lootDrawer',
    'lootBoxCardboard',
    'lootBagZip',
    'uiItemMove',
    'uiEquipWeapon',
    'uiEquipVest',
    'uiEquipCloth',
    'uiEquipHelmet',
  ];
  for (const g of requiredPatchGroups) assert(groups.includes(g), `Missing required patch audio group: ${g}`);

  let clipCount = 0;
  for (const grp of groups) {
    const files = manifest[grp];
    assert(files.length > 0, `Empty file list for group ${grp}`);
    for (const rel of files) {
      const full = path.resolve('public/audio', rel);
      assert(fs.existsSync(full), `Missing audio WAV for ${grp}: ${full}`);
      const m = readWavMetrics(full);
      assert(m.dur >= 0.08, `Clip too short (${m.dur.toFixed(3)}s): ${rel}`);
      assert(m.peak >= 0.2 && m.peak <= 0.995, `Peak out of range (${m.peak.toFixed(3)}): ${rel}`);
      assert(m.rms >= 0.01, `RMS too quiet (${m.rms.toFixed(4)}): ${rel}`);
      assert(m.leadMs <= 25, `Leading silence too long (${m.leadMs.toFixed(1)}ms): ${rel}`);
      if (rel.startsWith('footsteps/')) {
        const maxDur = rel.includes('_run_') ? 0.23 : 0.30;
        assert(m.dur <= maxDur, `Footstep slice too long (${m.dur.toFixed(3)}s > ${maxDur}s): ${rel}`);
        assert(m.leadMs <= 18, `Footstep attack delayed (${m.leadMs.toFixed(1)}ms): ${rel}`);
        assert(!m.secondaryImpact, `Footstep slice contains double hit: ${rel}`);
      }
      if (grp === 'gunReloadRifle') {
        assert(m.dur <= 1.65, `reload_rifle.wav still too long (${m.dur.toFixed(3)}s) — bolt rack tail must be trimmed`);
        assert(m.tailPeakAfter156 === 0, `reload_rifle.wav has signal past 1.56s`);
      }
      if (grp === 'gunMagOut' || grp === 'gunMagIn') {
        assert(m.peak >= 0.6, `${grp} clip weak: peak=${m.peak.toFixed(3)}`);
      }
      if (grp === 'lootBagZip') {
        assert(m.dur <= 0.72, `loot_bag_zip.wav tail too long (${m.dur.toFixed(3)}s > 0.72s)`);
      }
      if (grp === 'uiItemMove' || grp === 'uiEquipWeapon' || grp === 'uiEquipVest' || grp === 'uiEquipCloth' || grp === 'uiEquipHelmet') {
        assert(m.dur <= 0.90, `UI audio clip tail too long (${m.dur.toFixed(3)}s > 0.90s): ${rel}`);
      }
      clipCount++;
    }
  }
  console.log(`[audioTest] Part 1 PASS: ${clipCount} WAV clips across ${groups.length} groups audited cleanly (0 silent/delayed/double-hit clips).`);
  return manifest;
}

function testSoundEngineAndAllEvents(manifest: Record<SampleGroup, string[]>): void {
  const mock = createMockWebAudio();
  const bank = new Samples(mock.ac);
  for (const grp of Object.keys(manifest) as SampleGroup[]) {
    const buf = mock.ac.createBuffer(1, 32000, 32000);
    mock.bufToGroup.set(buf, grp);
    bank.seedForTest(grp, [buf]);
  }
  // Seed remaining active legacy sounds referenced by Sound.ts
  for (const leg of ['magDrop', 'swing', 'hitMetal', 'heavyHit', 'bulletMetal', 'zAttack', 'zScream', 'zBreath', 'zDeath'] as SampleGroup[]) {
    const buf = mock.ac.createBuffer(1, 16000, 32000);
    mock.bufToGroup.set(buf, leg);
    bank.seedForTest(leg, [buf]);
  }

  const s = new Sound();
  s.initWithContext(mock.ac, bank);
  s.setListener(0, 1.6, 0, 0, 0, -1);

  const diag = s.getDiagnostics();
  assert(diag.ready, 'Sound not initialized');
  assert(diag.buses.weapons && diag.buses.footsteps && diag.buses.foley && diag.buses.env && diag.buses.music && diag.buses.ui, 'Missing mixer buses');
  assert(diag.panningModel === 'HRTF', 'Panner must default to HRTF');
  assert((diag.mastering.limiterRatio ?? 0) >= 18, `Brickwall limiter ratio too low: ${diag.mastering.limiterRatio}`);
  assert(diag.mastering.shaperMaxAbs <= 0.892, `Ceiling shaper exceeds -1.0 dBFS: ${diag.mastering.shaperMaxAbs}`);

  // Saturate MAX_VOICES (22) with spatial container open sounds on an isolated Sound instance,
  // then prove player footsteps NEVER get dropped even when voice cap is full.
  const sSat = new Sound();
  sSat.initWithContext(mock.ac, bank);
  sSat.setListener(0, 1.6, 0, 0, 0, -1);
  for (let i = 0; i < 28; i++) sSat.containerOpen('crate', { x: 8, y: 0, z: -3 });
  assert(sSat.getDiagnostics().activeVoices >= 22, 'Expected MAX_VOICES saturation');

  const surfaces: StepSurface[] = ['asphalt', 'concrete', 'tile', 'wood', 'metal', 'glass', 'grass', 'water'];
  const gaits: Gait[] = ['walk', 'run', 'crouch'];
  const stepsBefore = sSat.getDiagnostics().playerStepsPlayed;
  for (const surf of surfaces) {
    for (const gait of gaits) {
      sSat.step(surf, gait, { x: 0, y: 0.05, z: 0 }, 1, true);
    }
  }
  const stepsAfter = sSat.getDiagnostics().playerStepsPlayed;
  assert(stepsAfter - stepsBefore === surfaces.length * gaits.length, `Player footsteps dropped under MAX_VOICES saturation (${stepsAfter - stepsBefore}/${surfaces.length * gaits.length})`);

  // Verify HRTF panningModel on all 3D voices
  assert(mock.panners.length > 0 && mock.panners.every((p) => p.panningModel === 'HRTF'), 'All 3D PannerNodes must use HRTF');

  // Ensure each event group triggers cleanly with realistic spacing between non-simultaneous triggers.
  const expectPlayed = (fn: () => void, expectedGroup: SampleGroup, label: string) => {
    const startIdx = mock.played.length;
    fn();
    mock.advance(2.5);
    const slice = mock.played.slice(startIdx).map((p) => p.group);
    assert(slice.includes(expectedGroup), `${label}: expected ${expectedGroup}, got [${slice.join(', ')}]`);
  };

  expectPlayed(() => s.gunShot('ak', null, false, 'street'), 'shotAk', 'AK shot');
  expectPlayed(() => s.gunShot('rifle', null, false, 'indoor'), 'shotM4', 'M4 shot');
  expectPlayed(() => s.gunShot('shotgun', null, false, 'alley'), 'shotShotgun', 'Shotgun shot');
  expectPlayed(() => s.gunShot('pistol', null, false, 'street'), 'shotPistol', 'Pistol shot');
  expectPlayed(() => s.gunShot('pistol45', null, false, 'street'), 'shotPistol', 'Pistol .45 shot');
  expectPlayed(() => s.gunShot('hunting', null, false, 'street'), 'shotHunting', 'Hunting rifle shot');
  expectPlayed(() => s.gunShot('rpg', null, false, 'street'), 'shotRpg', 'RPG shot');
  expectPlayed(() => s.gunShot('ak', { x: 10, y: 0, z: -5 }, true, 'indoor'), 'shotRifleSup', 'Suppressed rifle shot');
  expectPlayed(() => s.gunShot('pistol', { x: -6, y: 0, z: 2 }, true, 'alley'), 'shotPistolSup', 'Suppressed pistol shot');
  expectPlayed(() => s.explosion({ x: 12, y: 0, z: -4 }), 'rpgExplosion', 'RPG explosion');
  expectPlayed(() => s.armorHit(), 'armorHit', 'Armor vest hit');

  // Weapons mechanics, ADS, casings, doors, glass, stamina, loot
  expectPlayed(() => s.gunMech('dry'), 'gunDry', 'Dry click');
  expectPlayed(() => s.gunMech('pump'), 'gunPump', 'Shotgun pump');
  expectPlayed(() => s.gunMech('bolt'), 'gunBolt', 'Hunting bolt');
  expectPlayed(() => s.gunMech('magCheck'), 'gunMagCheck', 'Mag check');
  expectPlayed(() => s.gunMech('reloadRifle'), 'gunReloadRifle', 'Rifle reload');
  expectPlayed(() => s.gunMech('magOut', 1.15), 'gunMagOut', 'Pistol magOut');
  expectPlayed(() => s.gunMech('magIn', 1.15), 'gunMagIn', 'Pistol magIn');
  expectPlayed(() => s.ads(false), 'adsRifle', 'ADS rifle');
  expectPlayed(() => s.ads(true), 'adsPistol', 'ADS pistol');
  expectPlayed(() => s.casing({ x: 0, y: 0, z: 0 }, false, 'asphalt'), 'casingAsphalt', 'Casing asphalt');
  expectPlayed(() => s.casing({ x: 0, y: 0, z: 0 }, false, 'wood'), 'casingWood', 'Casing wood');
  expectPlayed(() => s.casing({ x: 0, y: 0, z: 0 }, false, 'grass'), 'casingDirt', 'Casing dirt');
  expectPlayed(() => s.casing({ x: 0, y: 0, z: 0 }, false, 'metal'), 'casingMetal', 'Casing metal');
  expectPlayed(() => s.casing({ x: 0, y: 0, z: 0 }, true, 'concrete'), 'casingShotgun', 'Casing shotgun');

  s.setOcclusionCheck(() => true);
  expectPlayed(() => s.door('wood', true, { x: 4, y: 0, z: 0 }), 'doorWood', 'Door wood');
  expectPlayed(() => s.door('metal', false, { x: -4, y: 0, z: 0 }), 'doorMetal', 'Door metal');
  s.setOcclusionCheck(null);

  expectPlayed(() => s.hit('glass', { x: 3, y: 1, z: -2 }), 'glassBreak', 'Glass break');
  expectPlayed(() => s.hit('glass', { x: 3, y: 1, z: -2 }), 'glassSettle', 'Glass settle');
  expectPlayed(() => s.crouch(true, { x: 0, y: 0, z: 0 }), 'crouchDown', 'Crouch down');
  expectPlayed(() => s.crouch(false, { x: 0, y: 0, z: 0 }), 'standUp', 'Stand up');
  expectPlayed(() => s.pivot('wood', { x: 0, y: 0, z: 0 }, true), 'pivotWood', 'Pivot wood');
  expectPlayed(() => s.pivot('concrete', { x: 0, y: 0, z: 0 }, false), 'pivotConcrete', 'Pivot concrete');
  expectPlayed(() => s.pivot('grass', { x: 0, y: 0, z: 0 }, false), 'pivotDirt', 'Pivot dirt');
  expectPlayed(() => s.jump({ x: 0, y: 0, z: 0 }), 'jumpPush', 'Jump push');
  expectPlayed(() => s.land('metal', { x: 0, y: 0, z: 0 }, 5), 'landMetal', 'Land metal');
  expectPlayed(() => s.land('concrete', { x: 0, y: 0, z: 0 }, 5), 'landHard', 'Land hard');
  expectPlayed(() => s.house('creak', { x: 2, y: 1, z: 2 }), 'buildingCreak', 'House creak');
  expectPlayed(() => s.updateStamina(0.016, 0.17, 0.8, false, false), 'breathClear', 'Breath clear');
  expectPlayed(() => s.updateStamina(0.016, 0.1, 0.2, false, false), 'heartbeat', 'Heartbeat');
  expectPlayed(() => s.updateStamina(0.016, 0.17, 0.8, true, false), 'breathMask', 'Breath mask');
  expectPlayed(() => s.setLootLoop(true), 'lootSearch', 'Loot search loop');
  s.setLootLoop(false);

  // Patch update: TV 3D loop, 4 container categories, 5 UI/equip sounds (0.95..1.05 pitch), wood creak cooldown
  expectPlayed(() => s.loops([{ key: 1, kind: 'tv', x: 2, y: 1, z: 0 }]), 'tvStatic', 'CRT TV loop');
  s.loops([]);
  expectPlayed(() => s.containerOpen('crate', { x: 1, y: 0.8, z: 1 }), 'lootCrateWood', 'Loot wooden crate');
  expectPlayed(() => s.containerOpen('drawer', { x: 1, y: 0.8, z: 1 }), 'lootDrawer', 'Loot drawer');
  expectPlayed(() => s.containerOpen('box', { x: 1, y: 0.8, z: 1 }), 'lootBoxCardboard', 'Loot cardboard box');
  expectPlayed(() => s.containerOpen('bag', { x: 1, y: 0.8, z: 1 }), 'lootBagZip', 'Loot bag zip');

  // Fire-mode selector switch must be clearly audible (gain >= 0.95)
  const modeStart = mock.played.length;
  s.gunMech('mode');
  mock.advance(2.5);
  const modeHit = mock.played.slice(modeStart).find((p) => p.group === 'uiItemMove');
  assert(modeHit && modeHit.gain >= 0.95, `Fire mode switch gain too low (${modeHit?.gain})`);

  // Inventory/equip UI sounds must still fire reliably even while world audio is muted (inventory/corpse UI open)
  (s as unknown as { worldMute: boolean }).worldMute = true;
  for (const [uiKind, grp] of [
    ['move', 'uiItemMove'],
    ['weapon', 'uiEquipWeapon'],
    ['vest', 'uiEquipVest'],
    ['cloth', 'uiEquipCloth'],
    ['helmet', 'uiEquipHelmet'],
  ] as const) {
    const startIdx = mock.played.length;
    s.item(uiKind);
    mock.advance(2.5);
    const hit = mock.played.slice(startIdx).find((p) => p.group === grp);
    assert(hit, `Inventory UI '${uiKind}' expected ${grp} even with worldMute=true`);
    assert(hit.rate >= 0.949 && hit.rate <= 1.051, `Inventory UI '${uiKind}' pitch ${hit.rate} outside [0.95, 1.05]`);
  }
  (s as unknown as { worldMute: boolean }).worldMute = false;

  // Lowered UI bus gain + monophonic interruption of rapid UI clicks
  const uiGain = (s as unknown as { ui: { gain: { value: number } } }).ui.gain.value;
  assert(uiGain > 0 && uiGain <= 0.6, `Expected lowered UI bus gain <= 0.6, got ${uiGain}`);
  const stopsBefore = mock.stopCount;
  s.item('move');
  s.item('weapon');
  assert(mock.stopCount > stopsBefore, 'UI channel failed to interrupt previous active UI voice');
  mock.advance(1.5);

  // Blade swing pitch must stay <= 1.05 (no high-frequency knife screech)
  const swStart = mock.played.length;
  s.swing('blade', 0.16, { x: 1, y: 1, z: -1 });
  const swHit = mock.played.slice(swStart).find((p) => p.group === 'swing');
  assert(swHit && swHit.rate <= 1.05, `Knife swing rate too high (${swHit?.rate}) — screech regression`);

  // Window glass shatter schedules immediate shatter + delayed +0.3s floor settle
  const gbStart = mock.played.length;
  s.glassBreak({ x: 3, y: 1.5, z: -2 }, { x: 3, y: 0, z: -2 });
  const gbSlice = mock.played.slice(gbStart);
  const gbHit = gbSlice.find((p) => p.group === 'glassBreak');
  const gsHit = gbSlice.find((p) => p.group === 'glassSettle');
  assert(gbHit && gsHit, 'glassBreak must schedule both glassBreak and glassSettle');
  assert(Math.abs((gsHit.startTime - gbHit.startTime) - 0.3) < 0.05, `Expected +0.3s glassSettle delay, got ${gsHit.startTime - gbHit.startTime}`);

  // Verify wood creak happens very rarely (~0.5%) and respects 10-15s cooldown.
  const creakStart = mock.played.length;
  for (let i = 0; i < 2000; i++) {
    s.step('wood', 'walk', { x: 0, y: 0, z: 0 }, 1, true, (i % 2) as 0 | 1);
    mock.advance(0.2);
  }
  const creaks = mock.played.slice(creakStart).filter((p) => p.group === 'woodCreak');
  assert(creaks.length <= 24, `Wood creak triggered too often (${creaks.length}/2000 > 0.5% budget)`);
  for (let i = 1; i < creaks.length; i++) {
    assert(creaks[i].startTime - creaks[i - 1].startTime >= 9.95, `Wood creak cooldown violated (${(creaks[i].startTime - creaks[i - 1].startTime).toFixed(2)}s)`);
  }
  assert(MISSING_WAV_EVENTS.length >= 10, 'Expected documented MISSING_WAV_EVENTS list');

  // Test Firearms reload & shotgun throttling with the real global sfx bound to mock context
  sfx.initWithContext(mock.ac, bank);
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  scene.add(camera);
  let surfaceLookups = 0;
  let heldKeys = new Set<string>();
  let pressedKeys = new Set<string>();
  const mockInput = {
    moveX: 0,
    moveY: 0,
    isHeld: (k: string) => heldKeys.has(k),
    consumePressed: (k: string) => pressedKeys.delete(k),
  } as unknown as InputManager;
  const zWorld: ZombieWorld = { groundY: () => 0, resolveCircle() {}, rayHit: () => -1 };
  const sim = new ZombieSim(zWorld, 0);

  const runGunTest = (id: GunId, mag: number, chamber: boolean, doReload: boolean, doShoot: boolean) => {
    const i2 = new Inventory();
    giveLoadout(i2, id);
    const vm2 = new Viewmodel();
    const ctrl2 = new PlayerController(new Vector3(), 0);
    const p2 = { controller: ctrl2, viewmodel: vm2, busy: false, shake() {} } as unknown as FirearmsWorld['player'];
    heldKeys = new Set<string>();
    pressedKeys = new Set<string>();
    const w2: FirearmsWorld = {
      input: mockInput,
      player: p2,
      inventory: i2,
      zombies: sim,
      particles: new Particles(),
      scene,
      toast() {},
      camera,
      rayHit: () => 5,
      surface: () => { surfaceLookups++; return 'concrete'; },
      noise() {},
      groundY: () => 0,
      hurtSelf() {},
      igniteCars() {},
      carHit() {},
      handling: () => 1,
      place: () => 'street',
      surfaceAt: () => 'asphalt',
    };
    const fa = new Firearms(w2);
    const step = () => {
      mock.advance(1 / 60);
      vm2.fixedUpdate(1 / 60, false);
      fa.fixedUpdate(1 / 60);
      vm2.update(1 / 60, { lookX: 0, lookY: 0, stepPhase: 0, speed: 0, sprinting: false, flashlightOn: false });
      fa.render(1 / 60);
    };
    vm2.equip(id);
    for (let i = 0; i < 120; i++) step();
    assert(fa.state, `Failed to equip ${id}`);
    fa.state.inst.mag = mag;
    fa.state.inst.chamber = chamber;

    const pStart = mock.played.length;
    surfaceLookups = 0;
    if (doReload) {
      pressedKeys.add('reload');
      step();
    }
    if (doShoot) {
      pressedKeys.add('attack');
      heldKeys.add('attack');
      step();
      heldKeys.delete('attack');
    }
    for (let i = 0; i < 240; i++) step();
    return { played: mock.played.slice(pStart).map((p) => p.group), surfaceLookups };
  };

  // 1) Pistol empty reload must play adsPistol, gunMagOut, gunMagIn, gunRackPistolSlide
  const pRes = runGunTest('pistol_g17', 0, false, true, false);
  assert(
    pRes.played.includes('adsPistol') &&
      pRes.played.includes('gunMagOut') &&
      pRes.played.includes('gunMagIn') &&
      pRes.played.includes('gunRackPistolSlide'),
    `Pistol reload missing sounds: [${pRes.played.join(', ')}]`,
  );

  // 2) Rifle empty reload must play gunReloadRifle + synced bolt rack (pull & release on AK); tactical must NOT rack
  const rRes = runGunTest('rifle_ak', 0, false, true, false);
  assert(rRes.played.includes('gunReloadRifle'), `Rifle reload missing gunReloadRifle: [${rRes.played.join(', ')}]`);
  assert(
    rRes.played.includes('gunRackAkPull') && rRes.played.includes('gunRackAkRelease'),
    `AK empty reload missing synced bolt rack sounds: [${rRes.played.join(', ')}]`,
  );
  const rtRes = runGunTest('rifle_ak', 10, true, true, false);
  assert(
    !rtRes.played.includes('gunRackAkPull') && !rtRes.played.includes('gunRackAkRelease'),
    `AK tactical reload unexpectedly racked bolt: [${rtRes.played.join(', ')}]`,
  );

  // 3) Shotgun 8-pellet blast against a wall must NOT run 8 surface raycasts
  const sRes = runGunTest('shotgun_pump', 6, true, false, true);
  assert(sRes.played.includes('shotShotgun'), `Shotgun shot sound did not play: [${sRes.played.join(', ')}]`);
  assert(sRes.surfaceLookups <= 2, `Shotgun performed ${sRes.surfaceLookups} surface raycasts (expected <= 2)`);

  // 4) Zero Web Audio oscillators allocated by Sound engine
  assert(mock.oscillatorCount === 0, `Sound engine created ${mock.oscillatorCount} legacy oscillators (expected 0)`);

  console.log('[audioTest] Part 2 PASS: All buses, HRTF spatialization, -1.0 dBFS limiter, priority footsteps, 0 oscillators, patch WAV events & reloads verified.');
}

function simulateGait(gait: 'sprint' | 'walk' | 'crouch', secs = 5.0) {
  const c = new PlayerController(new Vector3(0, 0, 0), 0);
  if (gait === 'crouch') c.crouched = true;
  const world = {
    resolveCircle() {},
    ceilingAt: () => 20,
    supportAt: () => -1e4,
    ledgeAhead: () => -1,
  } as unknown as CollisionWorld;
  let moveY = 1;
  const input = {
    moveX: 0,
    get moveY() { return moveY; },
    isHeld: (k: string) => gait === 'sprint' && k === 'sprint',
    consumePressed: () => false,
  } as unknown as InputManager;

  const stepTimes: number[] = [];
  const stepFeet: (0 | 1)[] = [];
  const dt = 1 / 60;
  const ticks = Math.round(secs / dt);
  for (let i = 0; i < ticks; i++) {
    if (gait === 'sprint' && (i === 90 || i === 91 || i === 192 || i === 193)) {
      c.airborne = true;
      c.vy = -0.5;
    }
    c.fixedUpdate(dt, input, world, () => 0);
    if (c.stepped) {
      stepTimes.push(i * dt);
      stepFeet.push(c.stepFoot);
      // Verify step triggers right at bob nadir (n + 0.5) * PI.
      const phaseMod = ((c.stepPhase % Math.PI) + Math.PI) % Math.PI;
      assert(Math.abs(phaseMod - Math.PI * 0.5) < 0.25, `${gait}: step missed bob nadir (phaseMod=${phaseMod.toFixed(3)} rad)`);
    }
  }
  // Ensure stopping never emits phantom steps while bob relaxes to zero.
  moveY = 0;
  for (let i = 0; i < 60; i++) {
    c.fixedUpdate(dt, input, world, () => 0);
    if (c.stepped && c.speed < 0.2) throw new Error(`${gait}: phantom step while stopped (speed=${c.speed.toFixed(3)})`);
  }
  let maxGap = 0;
  for (let i = 1; i < stepTimes.length; i++) maxGap = Math.max(maxGap, stepTimes[i] - stepTimes[i - 1]);
  return { count: stepTimes.length, maxGap, feet: stepFeet };
}

function testFootstepRhythmAndSurfaces(): void {
  const sp = simulateGait('sprint', 5.0);
  assert(sp.count >= 16 && sp.count <= 20, `Sprint step count should match ~0.265s/step, got ${sp.count}`);
  assert(sp.maxGap < 0.36, `Sprint gap too wide (${sp.maxGap.toFixed(3)}s)`);
  for (let i = 1; i < sp.feet.length; i++) assert(sp.feet[i] !== sp.feet[i - 1], 'Left/right boot alternation broke');

  const wk = simulateGait('walk', 5.0);
  assert(wk.count >= 11 && wk.count <= 15, `Walk step count should match ~0.364s/step, got ${wk.count}`);
  assert(wk.maxGap < 0.45, `Walk gap too wide (${wk.maxGap.toFixed(3)}s)`);

  const cr = simulateGait('crouch', 5.0);
  assert(cr.count >= 7 && cr.count <= 11, `Crouch step count should match ~0.545s/step, got ${cr.count}`);

  // Verify road/sidewalk/yard terrain boundary constants align with chunk builder.
  const layout = new WorldLayout(1993);
  assert(BAND > ROAD_HALF && CHUNK > BAND * 2, 'Invalid road layout bands');
  assert(layout.zone(0, 0) === 'downtown', 'Expected origin downtown zone');
  console.log(`[audioTest] Part 3 PASS: Sprint ${sp.count} steps (maxGap=${sp.maxGap.toFixed(3)}s), Walk ${wk.count} steps (maxGap=${wk.maxGap.toFixed(3)}s), Crouch ${cr.count} steps — 1:1 phase-locked with bob.`);
}

function testCollisionsAndHighriseBounds(): void {
  // 1. Thin partition (0.12 m) expands to >= 0.25 m, blocks bullets & high-speed sprinting without tunneling.
  const cw = new CollisionWorld();
  cw.addBox(-5, -0.06, 5, 0.06, 0, 2.8);
  const hitWall = cw.rayHit(0, 1.4, -2, 0, 0, 1, 10);
  assert(hitWall >= 0 && hitWall < 2.0, `Expected rayHit on expanded partition wall, got ${hitWall}`);
  let boxMaxZ = -Infinity;
  cw.boxesNear(0, 0, 1, (b) => {
    boxMaxZ = Math.max(boxMaxZ, b.maxZ - b.minZ);
  });
  assert(boxMaxZ >= 0.249, `Partition wall thickness must be >= 0.25m, got ${boxMaxZ}`);

  const mover = new PlayerController(new Vector3(0, 0, -0.6), Math.PI);
  const runForward = {
    moveX: 0,
    moveY: 1,
    consumePressed: () => false,
    isHeld: (a: string) => a === 'sprint',
  } as unknown as InputManager;
  for (let i = 0; i < 90; i++) mover.fixedUpdate(1 / 60, runForward, cw, () => 0);
  assert(mover.position.z < -0.1, `Player tunneled through thin wall (z=${mover.position.z})`);

  // 2. Closed door blocks both player movement and bullets (>= 0.25 m), while opening lets them pass.
  const doorScene = new Scene();
  const doors = new Doors(doorScene, cw);
  doors.add(1, [{ hx: -0.5, hz: 3.0, y: 0, yaw: 0, swing: 1, barricaded: false, open: false }]);
  const doorHit = cw.rayHit(0, 1.2, 2.0, 0, 0, 1, 5);
  assert(doorHit >= 0 && doorHit < 1.0, `Expected rayHit on closed door, got ${doorHit}`);
  assert(doors.toggle({ building: 1, index: 0 }), 'Expected closed door toggle');
  const openHit = cw.rayHit(0, 1.2, 2.0, 0, 0, 1, 5);
  assert(openHit < 0, `Expected open door to allow bullets through, got ${openHit}`);

  // 3. Upper floors never create phantom mid-air ground outside building facade (only interior + fire escape).
  const desc: BuildingDesc = { id: 42, cx: 0, cz: 0, w: 16, d: 14, floors: 4, facade: 'facadeConcrete', flip: false, kind: 'apartments', seed: 7 };
  const L = highriseLocal(desc);
  const upperY = 2 * FLOOR_H;
  assert(highriseSurfaceY(desc, L.x1 + 0.8, 0, upperY) === null, 'Phantom air surface outside east facade');
  assert(highriseSurfaceY(desc, L.x0 - 0.8, 0, upperY) === null, 'Phantom air surface outside west facade');
  assert(highriseSurfaceY(desc, 0, L.z0 - 0.8, upperY) === null, 'Phantom air surface outside front facade');
  assert(highriseSurfaceY(desc, 0, L.iz0 + 1.0, upperY) === upperY, 'Valid interior floor missing');
  const feMidX = (L.x0 + L.x1) / 2;
  assert(highriseSurfaceY(desc, feMidX - 2.4, L.z1 + 0.5, upperY) !== null, 'Fire escape walkable landing missing');

  // 4. Dynamic broken-window shards trigger cleanly per floor within 2.2m radius.
  const life = new WorldLife(new Scene(), {} as unknown as AnxietyAudio, () => 0);
  life.addDynamicShards(10, 3.2, -4, 2.2);
  assert(life.onShards(11.2, -3.5, 3.2) === true, 'Dynamic broken-window shards missed on upper floor');
  assert(life.onShards(11.2, -3.5, 0) === false, 'Dynamic shards bled onto wrong ground storey');
  assert(life.onShards(16, -4, 3.2) === false, 'Dynamic shards triggered outside 2.2m radius');
  life.dispose();

  doors.remove(1);
  console.log('[audioTest] Part 4 PASS: Wall/door >=0.25m colliders, swept anti-tunneling, and zero phantom mid-air surfaces.');
}

export async function main(): Promise<number> {
  const manifest = auditAllAudioAssets();
  testSoundEngineAndAllEvents(manifest);
  testFootstepRhythmAndSurfaces();
  testCollisionsAndHighriseBounds();
  console.log('[audioTest] ALL AUDIO AUDITS & EVENT TESTS PASSED.');
  return 0;
}
