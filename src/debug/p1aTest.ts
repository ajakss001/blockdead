import './domStub';
import { Quaternion, Scene, Vector3 } from 'three';
import { PARTS, Ragdolls, type Ragdoll, type StaticBox } from '../physics/ragdoll';
import { ArmRig, POLE_L, SHOULDER_L } from '../player/armRig';
import { type GunPoseInput, newGunPoseOut, poseGun } from '../player/gunPose';
import { cloneStore, getReloadPoseStore, loadReloadPoses, setReloadPoseStore, type ReloadPoseStore } from '../player/reloadPoseOverrides';
import { ZombieModels } from '../render/ZombieModels';
import { zombieRagdoll } from '../render/zombieBody';
import {
  BANDIT_BODY_ID,
  BOT_DIFFICULTY,
  Bandits,
  botDifficultyOf,
  computeTargetThreat,
  type Bandit,
  type BanditWorld,
  type FactionId,
  type SpawnBotOptions,
  type SpawnKind,
} from '../systems/Bandits';
import { Containers } from '../systems/Containers';
import { ZombieSim, type ZombieWorld } from '../systems/zombies';
import { type AmmoSource, type GunEvent, type GunInput, GunState, newInst } from '../weapons/gunState';
import { CollisionWorld } from '../world/CollisionWorld';
import { FLOOR_H } from '../world/gen/highrise';
import { loadCharactersNode } from './nodeCharacters';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

const IDLE_GUN_INPUT: GunInput = {
  trigger: false,
  pulled: false,
  reload: false,
  mode: false,
  checkMag: false,
  checkChamber: false,
  inspect: false,
  bash: false,
  canFire: true,
};

function makeInfiniteAmmo(): AmmoSource {
  return {
    count: () => 999,
    take: (_id, n) => n,
    give: () => {},
    spareMags: () => 9,
    takeMag: () => true,
  };
}

function collectReloadEvents(id: 'rifle_ak' | 'rifle_m4a1' | 'pistol_g17', empty: boolean): { actions: string[]; events: GunEvent['kind'][] } {
  const inst = newInst(id, empty ? 0 : 10);
  if (empty) {
    inst.mag = 0;
    inst.chamber = false;
  }
  const gs = new GunState(id, inst, makeInfiniteAmmo());
  const actions: string[] = [];
  const events: GunEvent['kind'][] = [];
  for (let i = 0; i < 60; i++) gs.update(1 / 60, IDLE_GUN_INPUT);
  const ev0 = gs.update(1 / 60, { ...IDLE_GUN_INPUT, reload: true });
  actions.push(gs.action);
  for (const e of ev0) events.push(e.kind);
  for (let i = 0; i < 240; i++) {
    const ev = gs.update(1 / 60, IDLE_GUN_INPUT);
    if (gs.action !== 'idle') actions.push(gs.action);
    for (const e of ev) events.push(e.kind);
  }
  return { actions, events };
}

interface SpawnFn {
  spawnBot(
    rx: number,
    sy: number,
    rz: number,
    faction: FactionId,
    spawnKind: SpawnKind,
    weapon: string,
    isGun: boolean,
    mods?: string[],
    opts?: SpawnBotOptions,
  ): Bandit;
}

export async function main(): Promise<number> {
  await loadCharactersNode();

  const fsMod = 'node:fs';
  const pathMod = 'node:path';
  const fs = (await import(/* @vite-ignore */ fsMod)) as {
    existsSync(p: string): boolean;
    statSync(p: string): { size: number };
    readFileSync(p: string, enc: string): string;
  };
  const path = (await import(/* @vite-ignore */ pathMod)) as {
    resolve(...segs: string[]): string;
  };

  // ---------------------------------------------------------------------------
  // 1) Block 5: Bolt-rack events on empty reload only + 4 WAVs + manifest
  // ---------------------------------------------------------------------------
  for (const id of ['rifle_ak', 'rifle_m4a1', 'pistol_g17'] as const) {
    const emptyRes = collectReloadEvents(id, true);
    assert(emptyRes.actions.includes('reloadEmpty'), `${id} empty reload did not enter reloadEmpty`);
    assert(emptyRes.events.includes('rackPull'), `${id} empty reload missing rackPull event`);
    assert(emptyRes.events.includes('rack'), `${id} empty reload missing rack event`);

    const tactRes = collectReloadEvents(id, false);
    assert(tactRes.actions.includes('reload'), `${id} tactical reload did not enter reload`);
    assert(!tactRes.actions.includes('reloadEmpty'), `${id} tactical reload unexpectedly entered reloadEmpty`);
    assert(!tactRes.events.includes('rackPull'), `${id} tactical reload must NOT emit rackPull`);
    assert(!tactRes.events.includes('rack'), `${id} tactical reload must NOT emit rack`);
  }

  const rackFiles = ['rack_ak_pull.wav', 'rack_ak_release.wav', 'rack_m4_catch.wav', 'rack_pistol_slide.wav'];
  for (const f of rackFiles) {
    const p = path.resolve('public/audio/weapons', f);
    assert(fs.existsSync(p) && fs.statSync(p).size > 44, `Missing or empty bolt-rack WAV: ${p}`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.resolve('public/audio/manifest.json'), 'utf8')) as Record<string, string[]>;
  for (const grp of ['gunRackAkPull', 'gunRackAkRelease', 'gunRackM4Catch', 'gunRackPistolSlide']) {
    assert(Array.isArray(manifest[grp]) && manifest[grp].length >= 1, `Manifest missing group ${grp}`);
  }
  console.log('ok   Block 5: empty vs tactical rackPull/rack events & 4 WAVs/manifest verified');

  // ---------------------------------------------------------------------------
  // 2) Block 6: Reload pose overrides bit-identical when empty, additive when keyed, JSON round-trip
  // ---------------------------------------------------------------------------
  const prevStore = cloneStore(getReloadPoseStore());
  try {
    await loadReloadPoses(false);
    setReloadPoseStore({});
    const baseA = newGunPoseOut();
    const baseB = newGunPoseOut();
    const poseIn: GunPoseInput = {
      ads: 0,
      sprint: 0,
      crouch: 0,
      wall: 0,
      lower: 0,
      pump: 0,
      action: 'reloadEmpty',
      t: 1.1,
      duration: 2.2,
      sinceShot: 9,
      open: false,
      chamber: false,
      kickBack: 0,
      kickUp: 0,
      kickSide: 0,
      kickRoll: 0,
    };
    poseGun('rifle_ak', poseIn, baseA);
    poseGun('rifle_ak', poseIn, baseB);
    assert(
      baseA.pos.distanceTo(baseB.pos) === 0 &&
        baseA.q.angleTo(baseB.q) === 0 &&
        baseA.leftGrip.distanceTo(baseB.leftGrip) === 0 &&
        baseA.rightGrip.distanceTo(baseB.rightGrip) === 0 &&
        baseA.magPos.distanceTo(baseB.magPos) === 0,
      'poseGun with empty ReloadPoseStore must be deterministic/bit-identical',
    );

    const testStore: ReloadPoseStore = {
      rifle_ak: {
        reloadEmpty: {
          interp: 'ease',
          keys: [
            { t: 0, gun: { pos: [0, 0, 0] } },
            { t: 0.5, gun: { pos: [0.025, -0.015, 0.01] }, left: { pos: [-0.01, 0.02, 0], wristTilt: 0.25, elbowPole: [-0.4, -0.6, 0.1], fingerPose: 'grip_support' } },
          ],
        },
      },
    };
    const roundTripped = JSON.parse(JSON.stringify(testStore)) as ReloadPoseStore;
    assert(roundTripped.rifle_ak?.reloadEmpty?.keys.length === 2, 'ReloadPoseStore JSON round-trip failed');
    assert(roundTripped.rifle_ak?.reloadEmpty?.keys[1].left?.fingerPose === 'grip_support', 'ReloadPoseStore lost fingerPose in JSON round-trip');

    setReloadPoseStore(roundTripped);
    const mod = newGunPoseOut();
    poseGun('rifle_ak', poseIn, mod);
    assert(Math.abs(mod.pos.x - baseA.pos.x - 0.025) < 1e-4, `Expected +0.025 gun.pos.x overlay, got ${mod.pos.x - baseA.pos.x}`);
    assert(Math.abs(mod.pos.y - baseA.pos.y + 0.015) < 1e-4, `Expected -0.015 gun.pos.y overlay, got ${mod.pos.y - baseA.pos.y}`);
    assert(mod.leftPose === 'grip_support', `Expected leftPose='grip_support', got ${mod.leftPose}`);
    assert(mod.elbowPoleL !== null && Math.abs(mod.elbowPoleL.x + 0.4) < 1e-4, 'Expected elbowPoleL override');

    // Part independence: moving/rotating one part must never move/rotate any other part.
    const checkIndependent = (keyData: NonNullable<ReloadPoseStore['rifle_ak']>['reloadEmpty'], fn: (o: ReturnType<typeof newGunPoseOut>) => void) => {
      setReloadPoseStore({ rifle_ak: { reloadEmpty: keyData } });
      const out = newGunPoseOut();
      poseGun('rifle_ak', poseIn, out);
      fn(out);
    };

    checkIndependent({ interp: 'linear', keys: [{ t: 0.5, gun: { pos: [0.05, -0.04, 0.03], rot: [0.2, -0.3, 0.15] } }] }, (o) => {
      assert(o.gunIndependent && !o.magOnGun, 'gun override must set gunIndependent=true and magOnGun=false');
      assert(o.pos.distanceTo(baseA.pos) > 0.05 && o.q.angleTo(baseA.q) > 0.1, 'gun override must transform gun');
      assert(o.leftGrip.distanceTo(baseA.leftGrip) < 1e-6 && o.leftQ.angleTo(baseA.leftQ) < 1e-6, 'gun override must not move/rotate left hand');
      assert(o.rightGrip.distanceTo(baseA.rightGrip) < 1e-6 && o.rightQ.angleTo(baseA.rightQ) < 1e-6, 'gun override must not move/rotate right hand');
      assert(o.magPos.distanceTo(baseA.magPos) < 1e-6 && o.magQ.angleTo(baseA.magQ) < 1e-6, 'gun override must not move/rotate magazine');
    });

    assert(baseA.left === 'mag' && !baseA.magOnGun, `Expected left=mag and !magOnGun at k=0.5, got left=${baseA.left}, magOnGun=${baseA.magOnGun}`);
    checkIndependent({ interp: 'linear', keys: [{ t: 0.5, left: { pos: [0.04, 0.03, -0.02], rot: [0.1, 0.2, -0.15] } }] }, (o) => {
      assert(o.leftGrip.distanceTo(baseA.leftGrip) > 0.03 && o.leftQ.angleTo(baseA.leftQ) > 0.1, 'left override must move/rotate left hand');
      assert(o.magPos.distanceTo(baseA.magPos) < 1e-6 && o.magQ.angleTo(baseA.magQ) < 1e-6, 'left override must not move/rotate magazine');
      assert(o.pos.distanceTo(baseA.pos) < 1e-6 && o.q.angleTo(baseA.q) < 1e-6, 'left override must not move/rotate gun');
      assert(o.rightGrip.distanceTo(baseA.rightGrip) < 1e-6 && o.rightQ.angleTo(baseA.rightQ) < 1e-6, 'left override must not move/rotate right hand');
    });

    checkIndependent({ interp: 'linear', keys: [{ t: 0.5, right: { pos: [-0.03, 0.05, 0.02], rot: [-0.2, 0.15, 0.1] } }] }, (o) => {
      assert(o.gunIndependent, 'right override must set gunIndependent=true');
      assert(o.rightGrip.distanceTo(baseA.rightGrip) > 0.03 && o.rightQ.angleTo(baseA.rightQ) > 0.1, 'right override must move/rotate right hand');
      assert(o.pos.distanceTo(baseA.pos) < 1e-6 && o.q.angleTo(baseA.q) < 1e-6, 'right override must not move/rotate gun');
      assert(o.leftGrip.distanceTo(baseA.leftGrip) < 1e-6 && o.leftQ.angleTo(baseA.leftQ) < 1e-6, 'right override must not move/rotate left hand');
      assert(o.magPos.distanceTo(baseA.magPos) < 1e-6 && o.magQ.angleTo(baseA.magQ) < 1e-6, 'right override must not move/rotate magazine');
    });

    checkIndependent({ interp: 'linear', keys: [{ t: 0.5, mag: { pos: [0.02, -0.06, 0.04], rot: [0.25, -0.1, 0.3] } }] }, (o) => {
      assert(!o.magOnGun, 'mag override must set magOnGun=false');
      assert(o.magPos.distanceTo(baseA.magPos) > 0.05 && o.magQ.angleTo(baseA.magQ) > 0.1, 'mag override must move/rotate magazine');
      assert(o.pos.distanceTo(baseA.pos) < 1e-6 && o.q.angleTo(baseA.q) < 1e-6, 'mag override must not move/rotate gun');
      assert(o.leftGrip.distanceTo(baseA.leftGrip) < 1e-6 && o.leftQ.angleTo(baseA.leftQ) < 1e-6, 'mag override must not move/rotate left hand');
      assert(o.rightGrip.distanceTo(baseA.rightGrip) < 1e-6 && o.rightQ.angleTo(baseA.rightQ) < 1e-6, 'mag override must not move/rotate right hand');
    });

    // Whole-animation pinning: pinned parts stay completely fixed across t=0..1 even with keys=[].
    const pinnedStore: ReloadPoseStore = {
      rifle_ak: {
        reloadEmpty: {
          interp: 'ease',
          keys: [],
          pinned: {
            gun: { basePos: [0.12, -0.18, -0.35], baseQ: [0, 0, 0, 1], pos: [0.01, 0.02, -0.01], rot: [0.1, -0.2, 0.05] },
            left: { basePos: [-0.08, -0.22, -0.4], baseQ: [0, 0, 0, 1], pos: [0.02, 0, 0.01], fingerPose: 'mag_pinch' },
            right: { basePos: [0.1, -0.2, -0.3], baseQ: [0, 0, 0, 1], rot: [0, 0.15, 0], fingerPose: 'grip_trigger' },
            mag: { basePos: [-0.05, -0.25, -0.42], baseQ: [0, 0, 0, 1], pos: [0.015, 0.01, 0], rot: [0.2, 0, 0] },
          },
        },
      },
    };
    const pinnedRoundTrip = JSON.parse(JSON.stringify(pinnedStore)) as ReloadPoseStore;
    assert(!!pinnedRoundTrip.rifle_ak?.reloadEmpty?.pinned?.gun, 'JSON round-trip must preserve pinned track data');
    setReloadPoseStore(pinnedRoundTrip);

    const sampleTimes = [0, 0.77, 1.1, 2.09];
    const refPin = newGunPoseOut();
    poseGun('rifle_ak', { ...poseIn, t: sampleTimes[0] }, refPin);
    assert(refPin.gunIndependent && !refPin.magOnGun && refPin.magShown, 'Pinned track must detach gun/mag and keep pinned mag visible');
    for (const st of sampleTimes.slice(1)) {
      const cur = newGunPoseOut();
      poseGun('rifle_ak', { ...poseIn, t: st }, cur);
      assert(cur.pos.distanceTo(refPin.pos) < 1e-6 && cur.q.angleTo(refPin.q) < 1e-6, `Pinned gun moved at t=${st}`);
      assert(cur.leftGrip.distanceTo(refPin.leftGrip) < 1e-6 && cur.leftQ.angleTo(refPin.leftQ) < 1e-6, `Pinned left hand moved at t=${st}`);
      assert(cur.rightGrip.distanceTo(refPin.rightGrip) < 1e-6 && cur.rightQ.angleTo(refPin.rightQ) < 1e-6, `Pinned right hand moved at t=${st}`);
      assert(cur.magPos.distanceTo(refPin.magPos) < 1e-6 && cur.magQ.angleTo(refPin.magQ) < 1e-6, `Pinned mag moved at t=${st}`);
      assert(cur.magShown && cur.gunIndependent && !cur.magOnGun, `Pinned flags changed at t=${st}`);
    }

    // Shortest-arc keyframe slerp: 170° -> -170° must interpolate the 20° short way across ±180°, never 340°.
    const deg170 = (170 * Math.PI) / 180;
    setReloadPoseStore({
      rifle_ak: {
        idle: {
          interp: 'linear',
          keys: [
            { t: 0, left: { rot: [0, deg170, 0] } },
            { t: 1, left: { rot: [0, -deg170, 0] } },
          ],
        },
      },
    });
    const slerpIn: GunPoseInput = { ...poseIn, action: 'idle', duration: 1, t: 0 };
    const slerp0 = newGunPoseOut();
    const slerpMid = newGunPoseOut();
    const slerp1 = newGunPoseOut();
    poseGun('rifle_ak', { ...slerpIn, t: 0 }, slerp0);
    poseGun('rifle_ak', { ...slerpIn, t: 0.5 }, slerpMid);
    poseGun('rifle_ak', { ...slerpIn, t: 1 }, slerp1);
    assert(
      slerpMid.leftQ.angleTo(slerp0.leftQ) < 0.25 && slerpMid.leftQ.angleTo(slerp1.leftQ) < 0.25,
      `Expected shortest-arc slerp midpoint (<0.25 rad), got d0=${slerpMid.leftQ.angleTo(slerp0.leftQ).toFixed(3)}, d1=${slerpMid.leftQ.angleTo(slerp1.leftQ).toFixed(3)}`,
    );

    // No ArmRig twist windup across a full 360° hand rotation.
    const testRig = new ArmRig(-1, SHOULDER_L, POLE_L);
    const baseGrip = baseA.leftGrip.clone();
    const spinAxis = new Vector3(0, 0, 1);
    const spinQ = new Quaternion();
    const stepQ = new Quaternion();
    const startPose = testRig.solve(slerp0.leftQ, baseGrip);
    const startTwist = startPose.roll + startPose.twist;
    for (let i = 1; i <= 12; i++) {
      const ang = (i * 2 * Math.PI) / 12;
      stepQ.setFromAxisAngle(spinAxis, ang);
      spinQ.copy(slerp0.leftQ).multiply(stepQ);
      const p = testRig.solve(spinQ, baseGrip);
      const totalTwist = p.roll + p.twist;
      assert(Math.abs(totalTwist) <= Math.PI + 1e-4, `ArmRig twist exceeded ±π at step ${i}: ${totalTwist.toFixed(3)}`);
      if (i === 12) {
        assert(Math.abs(totalTwist - startTwist) < 0.1, `ArmRig wound up after 360° turn: start=${startTwist.toFixed(3)}, end=${totalTwist.toFixed(3)}`);
      }
    }

    // Vault/wall-shove elbow flip recovery: returning from extreme behind-shoulder grip restores nominal swivel.
    setReloadPoseStore({});
    const idleAk = newGunPoseOut();
    poseGun('rifle_ak', slerpIn, idleAk);
    const freshRig = new ArmRig(-1, SHOULDER_L, POLE_L);
    const freshPose = freshRig.solve(idleAk.leftQ, idleAk.leftGrip);

    const shovedRig = new ArmRig(-1, SHOULDER_L, POLE_L);
    shovedRig.solve(idleAk.leftQ, idleAk.leftGrip);
    const extremeGrip = new Vector3(-0.08, -0.15, -0.02);
    const extremeQ = idleAk.leftQ.clone().multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI * 0.85));
    for (let i = 0; i < 10; i++) shovedRig.solve(extremeQ, extremeGrip);
    let recPose = freshPose;
    for (let i = 0; i < 20; i++) recPose = shovedRig.solve(idleAk.leftQ, idleAk.leftGrip);
    assert(recPose.elbow.y < -0.2, `Expected recovered elbow below -0.20, got ${recPose.elbow.y.toFixed(3)}`);
    assert(Math.abs(recPose.swivel - freshPose.swivel) < 0.15, `Expected swivel recovery near ${freshPose.swivel.toFixed(3)}, got ${recPose.swivel.toFixed(3)}`);

    // Per-channel keyframe isolation: a key on one part (`right` at t=0.5) must never zero or pull another part (`left`).
    setReloadPoseStore({
      rifle_ak: {
        idle: {
          interp: 'ease',
          keys: [
            { t: 0, left: { pos: [0.04, 0, 0] } },
            { t: 0.5, right: { pos: [0, 0.05, 0] } },
            { t: 1, left: { pos: [0.04, 0, 0] } },
          ],
        },
      },
    });
    const chanMid = newGunPoseOut();
    poseGun('rifle_ak', { ...slerpIn, t: 0.5 }, chanMid);
    assert(
      Math.abs(chanMid.leftGrip.x - idleAk.leftGrip.x - 0.04) < 1e-5 && Math.abs(chanMid.rightGrip.y - idleAk.rightGrip.y - 0.05) < 1e-5,
      `Per-channel isolation failed: left dX=${(chanMid.leftGrip.x - idleAk.leftGrip.x).toFixed(4)}, right dY=${(chanMid.rightGrip.y - idleAk.rightGrip.y).toFixed(4)}`,
    );

    console.log('ok   Block 6: ReloadPoseStore identity, slerp, independence, pinning, channel isolation, twist bounds & vault recovery verified');
  } finally {
    setReloadPoseStore(prevStore);
  }

  // ---------------------------------------------------------------------------
  // 3) Block 7: Threat priority (shooting player vs 4m zombie, <2.2m emergency override), non-sliding ragdoll, BOT_DIFFICULTY
  // ---------------------------------------------------------------------------
  {
    const world = new CollisionWorld();
    const scene = new Scene();
    const zWorld: ZombieWorld = {
      groundY: () => 0,
      resolveCircle: (p, r) => world.resolveCircle(p, r),
      rayHit: (ox, oy, oz, dx, dy, dz, max) => world.rayHit(ox, oy, oz, dx, dy, dz, max),
    };
    const zombies = new ZombieSim(zWorld, 0);
    const containers = new Containers(777);
    const ragdolls: Ragdoll[] = [];
    const bWorld: BanditWorld = {
      scene,
      groundY: (_x, _z, y = 0) => Math.max(0, Math.floor((y + 0.1) / FLOOR_H) * FLOOR_H),
      resolveCircle: (pos, r) => world.resolveCircle(pos, r),
      rayHit: (ox, oy, oz, dx, dy, dz, max, ignoreGlass = false) => world.rayHit(ox, oy, oz, dx, dy, dz, max, ignoreGlass),
      rayHitDetail: (ox, oy, oz, dx, dy, dz, max, ignoreGlass = false) => world.rayHitDetail(ox, oy, oz, dx, dy, dz, max, ignoreGlass),
      boxesNear: (x, z, r, out) => world.boxesNear(x, z, r, (b) => out.push(b)),
      buildingsNear: () => [],
      addRagdoll: (rd) => ragdolls.push(rd),
      removeRagdoll: () => {},
      zombies,
      noise() {},
      hurtPlayer() {},
      placeAt: () => 'street',
      onDropLoot: (bot) => containers.addLoose({ id: BANDIT_BODY_ID + bot.id, type: 'bodyBandit', x: bot.pos.x, z: bot.pos.z, y: bot.pos.y, zone: 'downtown' }, bot.loot, bot.corpse),
      onRemoveCorpse: (bot) => containers.removeLoose(BANDIT_BODY_ID + bot.id),
    };
    const bandits = new Bandits(bWorld);
    const spawn = bandits as unknown as SpawnFn;
    const b1 = spawn.spawnBot(0, 0, 0, 'black', 'street', 'rifle_ak', true, [], { squadId: 91 });
    const b2 = spawn.spawnBot(2.5, 0, 0, 'black', 'street', 'rifle_ak', true, [], { squadId: 91 });
    b1.yaw = 0;
    b1.patrolYaw = 0;
    b2.yaw = 0;
    b2.patrolYaw = 0;
    const zmb = zombies.spawnAt(0.3, 4.0, 'idle');

    // Armed player at 15m shoots b1 -> both squadmates focus 'player' despite 4m zombie
    b1.hit(25, 0, 15.0, false, 'torso');
    for (let i = 0; i < 15; i++) bandits.update(1 / 60, 0, 0, 15.0, false, false, false, 0, 0, 0, true, false);
    const lock1: string = (b1 as Bandit).lockedKind;
    const lock2: string = (b2 as Bandit).lockedKind;
    assert(lock1 === 'player', `b1 should focus shooting player over 4m zombie (got ${lock1})`);
    assert(lock2 === 'player', `Squadmate b2 should focus shooting player over 4m zombie (got ${lock2})`);

    // Move zombie to point-blank 1.5m in front of b1 -> emergency self-defense override to 'zombie'
    zmb.pos.set(b1.pos.x + Math.sin(b1.yaw) * 1.5, 0, b1.pos.z + Math.cos(b1.yaw) * 1.5);
    zmb.state = 'chase';
    bandits.update(1 / 60, 0, 0, 15.0, false, false, false, 0, 0, 0, true, false);
    const lock1After: string = (b1 as Bandit).lockedKind;
    assert(lock1After === 'zombie', `Expected 1.5m emergency override onto zombie, got ${lock1After}`);

    const scoreShootPlayer = computeTargetThreat({ kind: 'player', dist: 18, visible: true, armed: true, recentBotDmg: 35, recentSquadDmg: 35 });
    const scoreZombie4m = computeTargetThreat({ kind: 'zombie', dist: 4, visible: true, armed: false, recentBotDmg: 0, recentSquadDmg: 0 });
    assert(scoreShootPlayer > scoreZombie4m * 3, `Threat score mismatch: player=${scoreShootPlayer} vs 4m zombie=${scoreZombie4m}`);
    bandits.dispose();
  }

  // Non-sliding Ragdoll: < 0.3 m post-sleep drift across 180 ticks
  {
    const flat: ZombieWorld = { groundY: () => 0, resolveCircle: () => {}, rayHit: () => -1 };
    const sim = new ZombieSim(flat, 0);
    const models = new ZombieModels('low');
    const ragdolls = new Ragdolls();
    const zb = sim.spawnAt(0, 0, 'chase');
    zb.hp = 1;
    sim.hit(zb, 80, 0, -2, false, new Vector3(0, 1.2, 0));
    const start = models.deathStart(zb)!;
    const boxes: StaticBox[] = [];
    const rd = zombieRagdoll(zb, start, boxes);
    ragdolls.add(rd);

    let stepsToSleep = 0;
    while (!rd.asleep && stepsToSleep < 240) {
      ragdolls.update(1 / 60);
      stepsToSleep++;
    }
    assert(rd.asleep === true && stepsToSleep <= 180, `Ragdoll failed to sleep quickly (asleep=${rd.asleep}, steps=${stepsToSleep})`);

    const sleepPos = Array.from({ length: PARTS }, (_, i) => rd.poses[i].p.clone());
    for (let f = 0; f < 180; f++) ragdolls.update(1 / 60);
    let maxDrift = 0;
    for (let i = 0; i < PARTS; i++) maxDrift = Math.max(maxDrift, rd.poses[i].p.distanceTo(sleepPos[i]));
    assert(maxDrift < 0.3, `Ragdoll drifted ${maxDrift.toFixed(4)}m after sleep (expected < 0.3m)`);
  }

  // BOT_DIFFICULTY config table validation
  {
    for (const key of ['scavs', 'pmc', 'snipers', 'black', 'goons', 'boss'] as const) {
      assert(BOT_DIFFICULTY[key]?.tier === key, `Missing BOT_DIFFICULTY.${key}`);
    }
    const scav = BOT_DIFFICULTY.scavs;
    for (const eliteKey of ['black', 'goons', 'boss'] as const) {
      const e = BOT_DIFFICULTY[eliteKey];
      assert(e.reactMin < scav.reactMin, `${eliteKey}.reactMin must be faster than scavs`);
      assert(e.spreadRad < scav.spreadRad, `${eliteKey}.spreadRad must be tighter than scavs`);
      assert(e.aimTrackRate > scav.aimTrackRate, `${eliteKey}.aimTrackRate must be faster than scavs`);
      assert(e.flankFreq > scav.flankFreq, `${eliteKey}.flankFreq must exceed scavs`);
      assert(e.coverFreq > scav.coverFreq, `${eliteKey}.coverFreq must exceed scavs`);
      assert(e.grenadeEnabled === true && scav.grenadeEnabled === false, `${eliteKey} should allow grenades while scavs do not`);
    }
    assert(botDifficultyOf({ faction: 'black', role: 'regular', spawnKind: 'street' }).tier === 'black', 'botDifficultyOf black mismatch');
    assert(botDifficultyOf({ faction: 'black', role: 'goon_assault', spawnKind: 'boss' }).tier === 'goons', 'botDifficultyOf goons mismatch');
    assert(botDifficultyOf({ faction: 'boss', role: 'boss', spawnKind: 'boss' }).tier === 'boss', 'botDifficultyOf boss mismatch');
    assert(botDifficultyOf({ faction: 'scavs', role: 'regular', spawnKind: 'street' }).tier === 'scavs', 'botDifficultyOf scavs mismatch');
  }
  console.log('ok   Block 7: Bandit threat score, <2m override, non-sliding ragdoll (<0.3m post-sleep), & BOT_DIFFICULTY verified');

  console.log('[p1aTest] ALL WAVE 2A (BLOCKS 5-7) CHECKS PASSED.');
  return 0;
}
