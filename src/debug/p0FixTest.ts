import './domStub';
import { Mesh, type MeshStandardMaterial, PerspectiveCamera, Scene, Vector3 } from 'three';
import { EventBus } from '../core/EventBus';
import type { GameEvents } from '../core/events';
import { InputManager } from '../input/InputManager';
import { Viewmodel, type ViewmodelFrame } from '../player/Viewmodel';
import { Particles } from '../render/Particles';
import { type Bandit, Bandits, type BanditWorld, type FactionId, type SpawnKind } from '../systems/Bandits';
import { applyCorpseMarauderDecay, Containers, type CorpseData } from '../systems/Containers';
import { Firearms, type FirearmsWorld } from '../systems/Firearms';
import { Inventory } from '../systems/Inventory';
import { Skills } from '../systems/Skills';
import { ZombieSim, type ZombieWorld } from '../systems/zombies';
import { giveLoadout } from '../weapons/give';
import { type GunId, GUNS, type ModId } from '../weapons/guns';
import { GunModel } from '../weapons/gunModel';
import { CollisionWorld } from '../world/CollisionWorld';
import { FLOOR_H } from '../world/gen/highrise';
import { WindowPanes, type WindowPaneSpot, windowSpotKey } from '../world/WindowPanes';
import { loadCharactersNode } from './nodeCharacters';

const proc = (globalThis as unknown as { process: { getBuiltinModule(m: string): unknown } }).process;
type Fs = { readFileSync(p: string, e: string): string };

const frame = (o: Partial<ViewmodelFrame> = {}): ViewmodelFrame => ({
  lookX: 0,
  lookY: 0,
  stepPhase: 0,
  speed: 0,
  sprinting: false,
  flashlightOn: false,
  ...o,
});

export async function main(): Promise<number> {
  await loadCharactersNode();
  const fails: string[] = [];
  const check = (ok: boolean, what: string) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
    if (!ok) fails.push(what);
  };

  // ── Block 1: Magazines (split GLBs, empty mag hides all rounds, dark follower, flush fit) ──────
  {
    const fs = proc.getBuiltinModule('fs') as Fs;
    const manifest = JSON.parse(fs.readFileSync('public/models/weapons/weapons.json', 'utf8')) as Record<
      string,
      { parts?: string[] }
    >;
    const magIds = [
      'mag_m4',
      'mag_ak',
      'mag_pistol_g17',
      'mag_pistol_m1911',
      'mod_ext_mag_m4',
      'mod_ext_mag_ak',
      'mod_ext_mag_g17',
    ];
    for (const id of magIds) {
      const p = manifest[id]?.parts ?? [];
      check(p.includes('body') && p.includes('topRound'), `Block1: ${id} manifest split parts = [${p.join(', ')}]`);
    }

    for (const [gid, mods] of [
      ['rifle_m4a1', []],
      ['rifle_m4a1', ['mod_ext_mag_m4']],
      ['rifle_ak', []],
      ['pistol_g17', []],
    ] as [GunId, ModId[]][]) {
      const gm = new GunModel(gid);
      if (mods.length) gm.setMods(mods);
      const cap = mods.includes('mod_ext_mag_m4') ? 40 : GUNS[gid].capacity;

      gm.setMagFill(0, cap);
      const hasOrangeFollower = (() => {
        let orange = false;
        gm.magAmmoGroup.traverse((o) => {
          if (o instanceof Mesh && o.name === 'follower') {
            const hex = (o.material as MeshStandardMaterial).color?.getHex?.();
            if (hex === 0xc96c2a) orange = true;
          }
        });
        return orange;
      })();
      check(!hasOrangeFollower, `Block1: ${gid}${mods.length ? '+ext' : ''} follower is non-orange`);
      check(
        gm.visibleMagRounds === 0 && !gm.visibleTopRound,
        `Block1: ${gid}${mods.length ? '+ext' : ''} empty mag hides rounds & topRound (rounds=${gm.visibleMagRounds}, top=${gm.visibleTopRound})`,
      );

      gm.setMagFill(cap, cap);
      check(
        gm.visibleMagRounds > 0,
        `Block1: ${gid}${mods.length ? '+ext' : ''} full mag shows rounds (rounds=${gm.visibleMagRounds})`,
      );
    }

    // M4A1 & AK magwell seating check (top of seated procedural mag extends inside receiver with <= 2mm gap).
    for (const gid of ['rifle_m4a1', 'rifle_ak'] as GunId[]) {
      const gm = new GunModel(gid);
      gm.root.updateWorldMatrix(true, true);
      const magY = gm.parts.mag.position.y;
      const seatedY = gm.sockets.mag[1];
      check(Math.abs(magY - seatedY) <= 0.002, `Block1: ${gid} magwell socket alignment gap <= 2mm (${(Math.abs(magY - seatedY) * 1000).toFixed(2)} mm)`);
    }
  }

  // ── Block 2: Ghost Muzzle Flash & Gun Framing at Sprint/Wall ──────────────────────────────────
  {
    const wallZ = { v: -1 };
    const world: ZombieWorld = {
      groundY: () => 0,
      resolveCircle() {},
      rayHit(_ox, _oy, oz, _dx, _dy, dz, max) {
        if (wallZ.v < 0 || dz > -1e-6) return -1;
        const t = (oz + wallZ.v) / -dz;
        return t > 0 && t < max ? t : -1;
      },
    };
    const vm = new Viewmodel();
    vm.setBody('male', 1);
    vm.setAspect(16 / 9);
    const input = new InputManager('kbm', new EventBus<GameEvents>());
    input.setActive(true);
    const inv = new Inventory(999);
    const sim = new ZombieSim(world, 0);
    const camera = new PerspectiveCamera(70, 16 / 9, 0.05, 500);
    camera.position.set(0, 1.6, 0);
    const scene = new Scene();
    scene.add(camera);
    camera.updateMatrixWorld(true);
    const ctl = { sprinting: false, pitch: 0, yaw: 0, speed: 0, addNoise() {} };
    const player = { viewmodel: vm, controller: ctl, busy: false, zoom: 1, shake() {} };
    const w: FirearmsWorld = {
      input,
      player: player as never,
      inventory: inv,
      zombies: sim,
      particles: new Particles(),
      scene,
      camera,
      toast() {},
      rayHit: (o, d, max) => world.rayHit(o.x, o.y, o.z, d.x, d.y, d.z, max),
      surface: () => 'concrete' as never,
      noise: (x, y, z, r) => sim.noiseAt(x, y, z, r),
      groundY: () => 0,
      hurtSelf() {},
      igniteCars() {},
      carHit() {},
      handling: () => 1,
      place: () => 'street',
    };
    const fa = new Firearms(w);
    const step = (f: Partial<ViewmodelFrame> = {}) => {
      vm.fixedUpdate(1 / 60, false);
      fa.fixedUpdate(1 / 60);
      vm.update(1 / 60, frame({ sprinting: ctl.sprinting, ...f }));
      fa.render(1 / 60);
    };

    inv.restore({ stacks: [], hand: null });
    giveLoadout(inv, 'rifle_ak');
    vm.equip('rifle_ak');
    for (let i = 0; i < 120; i++) step();

    const startLoaded = fa.state!.loaded;
    ctl.sprinting = true;
    input.press('attack');
    let anySprintFlash = false;
    for (let i = 0; i < 20; i++) {
      step();
      if (fa.fx.flash.visible) anySprintFlash = true;
    }
    input.release('attack');
    ctl.sprinting = false;
    step();
    check(
      !anySprintFlash && fa.state!.loaded === startLoaded,
      `Block2: sprint + held LMB -> 0 flashes & 0 shots (${startLoaded} -> ${fa.state!.loaded})`,
    );

    // Distant blast must NEVER turn on the viewmodel muzzle flash sprite.
    fa.explode(new Vector3(0, 1, -15));
    check(!fa.fx.flash.visible, 'Block2: world explode() uses point light only, never viewmodel muzzle flash');

    // Clear blast/step and fire 1 real shot -> exactly 1 round consumed, 1 flash on shot frame, clears next frame.
    for (let i = 0; i < 20; i++) step();
    const preShot = fa.state!.loaded;
    input.press('attack');
    vm.fixedUpdate(1 / 60, false);
    fa.fixedUpdate(1 / 60);
    vm.update(1 / 60, frame());
    const flashOnShot = fa.fx.flash.visible;
    fa.render(1 / 60);
    input.release('attack');
    step();
    const flashAfterShot = fa.fx.flash.visible;
    check(
      fa.state!.loaded === preShot - 1 && flashOnShot && !flashAfterShot,
      `Block2: 1 real shot -> -1 round (${preShot}->${fa.state!.loaded}), flash 1 frame then cleared`,
    );

    // Wall at 0.55 m keeps rifle framed in viewport (not dropped off bottom edge to -0.45).
    wallZ.v = 0.55;
    for (let i = 0; i < 60; i++) step();
    check(
      vm.gunPose.pos.y > -0.25,
      `Block2: wall-tuck keeps rifle framed (pos.y=${vm.gunPose.pos.y.toFixed(3)} > -0.25)`,
    );
    wallZ.v = -1;
    fa.dispose();
    vm.dispose();
  }

  // ── Block 3: Window Glass Persistence, Non-Shoving, 8-Variant Atlas ───────────────────────────
  {
    const scene = new Scene();
    const cw = new CollisionWorld();
    const wp = new WindowPanes(scene, cw);
    const spotA: WindowPaneSpot = { cx: 10, cy: 1.6, cz: 0, sx: 1.2, sy: 1.4, sz: 0.04 };
    const spotB: WindowPaneSpot = { cx: 12.4, cy: 1.6, cz: 0, sx: 1.2, sy: 1.4, sz: 0.04 };
    wp.addChunk(1, [spotA, spotB]);

    const detA = cw.rayHitDetail(10, 1.6, 2, 0, 0, -1, 5, false);
    const detB = cw.rayHitDetail(12.4, 1.6, 2, 0, 0, -1, 5, false);
    check(Boolean(detA && detB), 'Block3: both intact windows have raycast colliders');

    if (detA && detB) {
      wp.bulletHit(detA.owner, new Vector3(10.15, 1.75, 0));
      wp.bulletHit(detB.owner, new Vector3(12.22, 1.48, 0));
      const vA = wp.variantOf(detA.owner);
      const vB = wp.variantOf(detB.owner);
      check(
        wp.isCracked(detA.owner) && wp.isCracked(detB.owner) && vA >= 0 && vB >= 0 && vA !== vB,
        `Block3: 2 adjacent panes get distinct crack variants (vA=${vA}, vB=${vB})`,
      );

      wp.shatter(detA.owner);
      const afterShatter = cw.rayHitDetail(10, 1.6, 2, 0, 0, -1, 5, false);
      wp.removeChunk(1);
      wp.addChunk(1, [spotA, spotB]);
      const afterReload = cw.rayHitDetail(10, 1.6, 2, 0, 0, -1, 5, false);
      check(
        !afterShatter && !afterReload && wp.isBrokenKey(spotA),
        `Block3: shattered window key=${windowSpotKey(spotA)} never respawns on removeChunk+addChunk`,
      );

      const savedKeys = wp.serialize();
      const cw2 = new CollisionWorld();
      const wp2 = new WindowPanes(new Scene(), cw2);
      wp2.restore(savedKeys);
      wp2.addChunk(1, [spotA, spotB]);
      const afterSaveRestore = cw2.rayHitDetail(10, 1.6, 2, 0, 0, -1, 5, false);
      const bRestored = cw2.rayHitDetail(12.4, 1.6, 2, 0, 0, -1, 5, false);
      check(
        !afterSaveRestore && Boolean(bRestored),
        'Block3: serialize/restore persists broken window absent while keeping intact neighbors',
      );
      wp2.dispose();
    }

    // Non-shoving overlap check when streaming glass intersects player capsule.
    const actorPos = new Vector3(20, 0.8, 0);
    const spotOverlap: WindowPaneSpot = { cx: 20, cy: 1.6, cz: 0, sx: 1.4, sy: 1.6, sz: 0.04 };
    wp.overlapsActor = () => true;
    wp.addChunk(2, [spotOverlap]);
    const beforeX = actorPos.x;
    const beforeZ = actorPos.z;
    cw.resolveCircle(actorPos, 0.35, 1.75);
    check(
      Math.hypot(actorPos.x - beforeX, actorPos.z - beforeZ) < 1e-6,
      'Block3: streaming glass with overlapsActor=true creates rayOnly collider that never shoves actor',
    );
    wp.dispose();
  }

  // ── Block 4: Kill Counters, Corpse Loot + Mod Persistence, Marauder Decay & Zombie Group ──────
  {
    const cw = new CollisionWorld();
    const scene = new Scene();
    const zWorld: ZombieWorld = {
      groundY: () => 0,
      resolveCircle: (p, r) => cw.resolveCircle(p, r),
      rayHit: () => -1,
    };
    const zombies = new ZombieSim(zWorld, 0, 1993);
    const bandits = new Bandits({
      scene,
      groundY: () => 0,
      resolveCircle: (p, r) => cw.resolveCircle(p, r),
      rayHit: () => -1,
      rayHitDetail: () => null,
      boxesNear: () => {},
      buildingsNear: () => [],
      onBreakGlass: () => {},
      addRagdoll: () => {},
      removeRagdoll: () => {},
      zombies,
      noise: () => {},
      hurtPlayer: () => {},
      placeAt: () => 'street',
    } as BanditWorld);

    const skills = new Skills();
    const recordKill = (kind: 'zombie' | 'bandit', faction?: FactionId) => {
      if (kind === 'bandit') {
        skills.banditKills++;
        if (faction) skills.banditKillsByFaction[faction] = (skills.banditKillsByFaction[faction] ?? 0) + 1;
      } else {
        skills.zombieKills++;
      }
      skills.kills = skills.zombieKills + skills.banditKills;
    };

    // Spawn & kill 3 zombies (2 via direct/gun hit + 1 via Firearms explode) and 2 bandits (gun + ramByCar)
    const vm = new Viewmodel();
    vm.setBody('male', 1);
    const input = new InputManager('kbm', new EventBus<GameEvents>());
    input.setActive(true);
    const inv = new Inventory(999);
    const camera = new PerspectiveCamera(70, 16 / 9, 0.05, 500);
    camera.position.set(0, 1.6, 0);
    const fa = new Firearms({
      input,
      player: { viewmodel: vm, controller: { sprinting: false, pitch: 0, yaw: 0, speed: 0, addNoise() {} }, busy: false, zoom: 1, shake() {} } as never,
      inventory: inv,
      zombies,
      bandits,
      particles: new Particles(),
      scene,
      camera,
      toast() {},
      rayHit: () => -1,
      surface: () => 'concrete' as never,
      noise: () => {},
      groundY: () => 0,
      hurtSelf: () => {},
      igniteCars: () => {},
      carHit: () => {},
      handling: () => 1,
      place: () => 'street',
      onHit: (killed, _head, target, faction) => {
        if (killed) recordKill(target ?? 'zombie', faction);
      },
    });
    giveLoadout(inv, 'rifle_hunting');
    vm.equip('rifle_hunting');

    for (let i = 0; i < 2; i++) {
      const z = zombies.spawnAt(0, -4 - i, 'idle', 'worker');
      if (zombies.hit(z, 500, 0, 0, true)) recordKill('zombie');
    }
    zombies.spawnAt(0, -10, 'idle', 'worker'); // killed by blast below
    fa.explode(new Vector3(0, 1, -10));

    const spawner = bandits as unknown as {
      spawnBot(rx: number, sy: number, rz: number, faction: FactionId, kind: SpawnKind, weapon: string, isGun: boolean): Bandit;
    };
    const b1 = spawner.spawnBot(3, 0, 0, 'scavs', 'street', 'rifle_ak', true);
    if (bandits.hit(b1, 500, 0, 0, true)) recordKill('bandit', b1.faction);
    const b2 = spawner.spawnBot(10, 0, 0, 'bear', 'street', 'rifle_m4a1', true);
    b2.hp = 30;
    for (const fac of bandits.ramByCar(10, 0, 35, 0, 2.0)) recordKill('bandit', fac);

    check(
      skills.zombieKills === 3 &&
        skills.banditKills === 2 &&
        skills.kills === 5 &&
        skills.banditKillsByFaction.scavs === 1 &&
        skills.banditKillsByFaction.bear === 1,
      `Block4: kill counters track separately (zombies=${skills.zombieKills}/3, bandits=${skills.banditKills}/2, total=${skills.kills}/5)`,
    );

    // Containers gun mod persistence across serialize -> restore
    const c1 = new Containers(1993);
    c1.put({ id: 99, type: 'crate', x: 0, z: 0, y: 0, zone: 'downtown' }, 'water', 1);
    const st = c1.contents({ id: 99, type: 'crate', x: 0, z: 0, y: 0, zone: 'downtown' });
    st.push({ id: 'rifle_m4a1', count: 1, dirt: 0, mods: ['mod_suppressor', 'mod_ext_mag_m4'] });
    const ser = c1.serialize();
    const c2 = new Containers(1993);
    c2.restore(ser);
    const restoredGun = c2.contents({ id: 99, type: 'crate', x: 0, z: 0, y: 0, zone: 'downtown' }).find((s) => s.id === 'rifle_m4a1');
    check(
      Boolean(restoredGun?.mods?.includes('mod_suppressor') && restoredGun?.mods?.includes('mod_ext_mag_m4')),
      `Block4: Containers serialize/restore preserves gun mods (${restoredGun?.mods?.join(',')})`,
    );

    // Marauder hourly decay (0-40%, highest-value first)
    const testCorpse: CorpseData = {
      name: 'Fallen',
      tierLabel: 'Player corpse',
      tier: 'regular',
      slots: {
        hand: { id: 'rifle_m4a1', count: 1, mods: ['mod_suppressor'] },
        head: { id: 'helmetSwat', count: 1 },
      },
      pockets: [{ id: 'apple', count: 2 }, { id: 'bandage', count: 1 }],
      rig: [{ id: 'ammo_556', count: 30 }],
      backpack: [{ id: 'beans', count: 1 }, { id: 'chips', count: 1 }, { id: 'water', count: 1 }, { id: 'junk', count: 1 }],
      searchedPockets: false,
      searchedRig: false,
      searchedBackpack: false,
    };
    // Total 9 items; with rng returning 0.9 -> frac = 0.36 -> ~3 highest-value items removed (rifle_m4a1, helmetSwat, bandage)
    const removed = applyCorpseMarauderDecay(testCorpse, 1, () => 0.9);
    const remCount = Object.keys(testCorpse.slots).length + testCorpse.pockets.length + testCorpse.rig.length + testCorpse.backpack.length;
    check(
      removed >= 1 && removed <= 4 && remCount === 9 - removed && !testCorpse.slots.hand && testCorpse.backpack.some((s) => s.id === 'junk'),
      `Block4: marauder decay removes ${removed} high-value items first (gun gone, junk remains)`,
    );

    // Zombie corpse group spawn (4-8 zombies in 15-25m ring, feeders targeted at corpse)
    const zGroup = zombies.spawnCorpseGroup(40, FLOOR_H * 0, -25, 6);
    const distsOk = zGroup.every((zb) => {
      const d = Math.hypot(zb.pos.x - 40, zb.pos.z + 25);
      return d >= 14.5 && d <= 25.5;
    });
    const feedersCount = zGroup.filter((zb) => Boolean(zb.feedingAt)).length;
    check(
      zGroup.length === 6 && distsOk && feedersCount >= 2,
      `Block4: spawnCorpseGroup spawns ${zGroup.length} zombies in 15-25m radius (${feedersCount} feeding)`,
    );

    fa.dispose();
    vm.dispose();
    bandits.dispose();
  }

  console.log(fails.length ? `\n${fails.length} FAILED` : '\nall ok');
  return fails.length ? 1 : 0;
}
