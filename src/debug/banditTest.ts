import './domStub';
import { Quaternion, Scene, Vector3 } from 'three';
import { StaticBatch } from '../render/StaticBatch';
import { Particles } from '../render/Particles';
import { bodyParts, PARTS, type Ragdoll } from '../physics/ragdoll';
import { stand } from '../characters/rig';
import { applyZonalArmor } from '../systems/Armor';
import {
  angleDiff,
  areFactionsHostile,
  BANDIT_BODY_ID,
  BOT_ADS_RAISE_MAX,
  BOT_ADS_RAISE_MIN,
  BOT_ADS_SPEED,
  type Bandit,
  Bandits,
  type BanditWorld,
  type FactionId,
  type SpawnBotOptions,
  type SpawnKind,
} from '../systems/Bandits';
import { Containers, type ContainerRef } from '../systems/Containers';
import { ZombieSim, type ZombieWorld } from '../systems/zombies';
import { CollisionWorld } from '../world/CollisionWorld';
import { Doors } from '../world/Doors';
import { type BuildingDesc, buildHighriseShell, FLOOR_H, local } from '../world/gen/highrise';
import { buildHighriseInterior } from '../world/gen/highriseInterior';
import { buildHouse, Builder } from '../world/gen/pieces';
import { mulberry32 } from '../core/random';
import { loadCharactersNode } from './nodeCharacters';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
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

  const createHarness = (
    doors?: Doors,
    world = new CollisionWorld(),
    scene = new Scene(),
    groundFn?: (x: number, z: number, y?: number) => number,
  ) => {
    const zWorld: ZombieWorld = {
      groundY: groundFn ?? (() => 0),
      resolveCircle: (p, r) => world.resolveCircle(p, r),
      rayHit: (ox, oy, oz, dx, dy, dz, max) => world.rayHit(ox, oy, oz, dx, dy, dz, max),
    };
    const zombies = new ZombieSim(zWorld, 0);
    const containers = new Containers(1993);
    const ragdolls: Ragdoll[] = [];
    const lootedDrops: number[] = [];
    let playerDmg = 0;
    let glassBreaks = 0;

    const bWorld: BanditWorld = {
      scene,
      groundY: groundFn ?? ((_x, _z, y = 0) => Math.max(0, Math.floor((y + 0.1) / FLOOR_H) * FLOOR_H)),
      resolveCircle: (pos, r) => world.resolveCircle(pos, r),
      rayHit: (ox, oy, oz, dx, dy, dz, max, ignoreGlass = false) => world.rayHit(ox, oy, oz, dx, dy, dz, max, ignoreGlass),
      rayHitDetail: (ox, oy, oz, dx, dy, dz, max, ignoreGlass = false) => world.rayHitDetail(ox, oy, oz, dx, dy, dz, max, ignoreGlass),
      boxesNear: (x, z, r, out) => world.boxesNear(x, z, r, (b) => out.push(b)),
      buildingsNear: () => [],
      doorsNear: doors ? (x, y, z, r) => doors.doorsNear(x, y, z, r) : undefined,
      onBreakGlass: (at) => {
        if (world.breakGlassAt(at.x, at.y, at.z, 0.7)) glassBreaks++;
      },
      addRagdoll: (rd) => ragdolls.push(rd),
      removeRagdoll: () => {},
      zombies,
      noise() {},
      hurtPlayer(hp, _fx, _fz, _cause) {
        playerDmg += hp;
      },
      placeAt: () => 'indoor',
      onDropLoot: (bot) => {
        lootedDrops.push(bot.id);
        containers.addLoose(
          {
            id: BANDIT_BODY_ID + bot.id,
            type: 'bodyBandit',
            x: bot.pos.x,
            z: bot.pos.z,
            y: bot.pos.y,
            zone: 'downtown',
          },
          bot.loot,
          bot.corpse,
        );
      },
      onRemoveCorpse: (bot) => containers.removeLoose(BANDIT_BODY_ID + bot.id),
      openDoorNear: doors
        ? (x, y, z, radius = 1.7) => {
            const near = doors.closedNear(x, y, z, radius);
            return near ? doors.toggle(near.ref) : false;
          }
        : undefined,
    };

    const bandits = new Bandits(bWorld);
    return {
      scene,
      world,
      containers,
      zombies,
      bandits,
      ragdolls,
      spawn: (bandits as unknown as SpawnFn),
      lootedDrops,
      get playerDmg() { return playerDmg; },
      get glassBreaks() { return glassBreaks; },
      resetPlayerDmg() { playerDmg = 0; },
    };
  };

  // 1) Thin 0.12m interior wall & real buildHouse partition must completely block LOS and shots (including close to wall).
  {
    const h = createHarness();
    const b = new Builder(new StaticBatch(), h.world);
    buildHouse(b, { x0: 0, z0: 0, w: 10, d: 8, frontPlusZ: true, rand: mulberry32(42) });
    // Center dividing partition is at x ~ 5.0 (Living room on left x < 5.0, Bedroom/Kitchen on right x > 5.12).
    h.spawn.spawnBot(2.2, 0, 5.5, 'pmc', 'indoor', 'rifle_ak', true);
    const bot = h.bandits.list[0];
    // Player pressed near the partition wall inside Bedroom (z ~ 4.0, center between z=2.0 and z=6.0 doorways).
    const px = 5.45;
    const py = 0;
    const pz = 4.0;
    assert(!h.bandits.hasLineOfSight(bot.pos.x, bot.pos.y + 1.5, bot.pos.z, px, py + 1.56, pz), 'Bot sees through 0.12m house partition wall');
    bot.pos.set(2.2, 0, 4.0);
    // Seal the two partition doorways cleanly when testing 3s of continuous shooting so flanking AI cannot walk through an open doorway.
    h.world.addBox(4.94, 1.4, 5.1, 2.6, 0, 3);
    h.world.addBox(4.94, 5.4, 5.1, 6.6, 0, 3);
    bot.state = 'combat';
    bot.reactT = 0;
    for (let i = 0; i < 180; i++) {
      h.bandits.update(1 / 60, px, py, pz, false, false);
    }
    assert(
      h.playerDmg === 0,
      `Bot damaged player through house partition (${h.playerDmg} dmg, botPos=(${bot.pos.x.toFixed(2)},${bot.pos.z.toFixed(2)}), los=${h.bandits.hasLineOfSight(bot.pos.x, bot.pos.y + 1.5, bot.pos.z, px, py + 1.56, pz)})`,
    );
    h.bandits.dispose();
  }

  // 2) Highrise inter-storey slabs and roof slabs must block vertical LOS & shots between floors.
  {
    const h = createHarness();
    const desc: BuildingDesc = {
      id: 9001,
      cx: 0,
      cz: 0,
      w: 16,
      d: 14,
      floors: 3,
      facade: 'facadeConcrete',
      flip: false,
      kind: 'apartments',
      seed: 1234,
    };
    const b = new Builder(new StaticBatch(), h.world);
    buildHighriseShell(b, desc, mulberry32(77));
    buildHighriseInterior(b, desc, 1, (k) => 10000 + k * 500);
    const L = local(desc);
    const roomX = (L.ix0 + L.ix1) * 0.5;
    const roomZ = (L.iz0 + L.czA) * 0.5;

    // Bot on ground floor (y = 0), player directly above on 1st floor (y = FLOOR_H).
    h.spawn.spawnBot(roomX, 0, roomZ, 'pmc', 'indoor', 'rifle_m4a1', true);
    const floorBot = h.bandits.list[0];
    assert(!h.bandits.hasLineOfSight(floorBot.pos.x, floorBot.pos.y + 1.5, floorBot.pos.z, roomX, FLOOR_H + 1.4, roomZ), 'Bot sees upward through highrise floor slab');
    floorBot.state = 'combat';
    floorBot.reactT = 0;
    for (let i = 0; i < 120; i++) h.bandits.update(1 / 60, roomX, FLOOR_H, roomZ, false, false);
    assert(h.playerDmg === 0, `Floor-0 bot shot player through floor slab (${h.playerDmg} dmg)`);

    // Roof sniper (y = 3 * FLOOR_H), player directly below on top floor (y = 2 * FLOOR_H).
    h.spawn.spawnBot(roomX, 3 * FLOOR_H, roomZ, 'snipers', 'sniper', 'rifle_hunting', true);
    const sniper = h.bandits.list[1];
    assert(!h.bandits.hasLineOfSight(sniper.pos.x, sniper.pos.y + 1.5, sniper.pos.z, roomX, 2 * FLOOR_H + 1.4, roomZ), 'Sniper sees downward through highrise roof slab');
    sniper.state = 'combat';
    sniper.reactT = 0;
    for (let i = 0; i < 120; i++) h.bandits.update(1 / 60, roomX, 2 * FLOOR_H, roomZ, false, false);
    assert(h.playerDmg === 0, `Roof sniper shot player through roof slab (${h.playerDmg} dmg)`);
    h.bandits.dispose();
  }

  // 3) Closed door blocks LOS & damage; opening the door restores LOS.
  {
    const h = createHarness();
    // Solid wall at z = 0 with a 1.0 m doorway gap [-0.5, 0.5] and side corridor walls so flanking stays inside corridor
    h.world.addBox(-5, -0.1, -0.5, 0.1, 0, 3);
    h.world.addBox(0.5, -0.1, 5, 0.1, 0, 3);
    h.world.addBox(-1.2, -4, -0.55, 0, 0, 3);
    h.world.addBox(0.55, -4, 1.2, 0, 0, 3);
    h.world.addBox(-1.2, -4.1, 1.2, -3.9, 0, 3); // Seal back of corridor so closed-door check stays in front of door
    const doors = new Doors(h.scene, h.world);
    doors.add(1, [{ hx: -0.5, hz: 0, y: 0, yaw: 0, swing: 1, barricaded: false, width: 1.0, height: 2.1, open: false }]);
    h.spawn.spawnBot(0, 0, -2.5, 'scavs', 'street', 'pistol_g17', true);
    const bot = h.bandits.list[0];
    assert(!h.bandits.hasLineOfSight(bot.pos.x, 1.5, bot.pos.z, 0, 1.4, 2.5), 'Bot sees through closed door');
    bot.state = 'combat';
    bot.reactT = 0;
    for (let i = 0; i < 120; i++) h.bandits.update(1 / 60, 0, 0, 2.5, false, false);
    assert(h.playerDmg === 0, `Bot dealt damage through closed door (${h.playerDmg})`);
    assert(doors.toggle({ building: 1, index: 0 }), 'Failed to open test door');
    assert(h.bandits.hasLineOfSight(bot.pos.x, 1.5, bot.pos.z, 0, 1.4, 2.5), 'LOS stayed blocked after opening door');
    h.bandits.dispose();
  }

  // 4) Living bots cannot be looted; dead bots drop corpse container and CAN be looted; static crates stay lootable.
  {
    const h = createHarness();
    h.spawn.spawnBot(0, 0, 0, 'scavs', 'street', 'pistol_g17', true);
    const bot = h.bandits.list[0];
    assert(bot.isDead === false, 'New bot must have isDead === false');
    assert(h.lootedDrops.length === 0, 'Living bot dropped loot on spawn');

    const fakeAliveRef: ContainerRef = { id: BANDIT_BODY_ID + bot.id, type: 'bodyBandit', x: 0, z: 0, y: 0, zone: 'downtown' };
    const crateRef: ContainerRef = { id: 42, type: 'crate', x: 2, z: 2, y: 0, zone: 'town' };
    const canLoot = (ref: ContainerRef) => {
      if (ref.type !== 'bodyBandit') return true;
      const found = h.bandits.findByBodyId(ref.id);
      return !found || (found.isDead && found.state === 'dead');
    };
    assert(canLoot(fakeAliveRef) === false, 'Living bandit ref must NOT be lootable');
    assert(canLoot(crateRef) === true, 'Static crate must remain lootable');

    // Kill bot and step updates so ragdoll settles / corpse container spawns
    const killed = bot.hit(400, 5, 5, false, 'limbs');
    const refreshed = h.bandits.list[0];
    assert(killed && refreshed.isDead && refreshed.state === 'dead', 'Bot failed to enter isDead state');
    for (let i = 0; i < 160; i++) h.bandits.update(1 / 60, 10, 0, 10, false, false);
    assert(h.lootedDrops.includes(bot.id), 'Dead bot did not register lootable corpse container');
    assert(canLoot(fakeAliveRef) === true, 'Dead bandit corpse must be lootable');
    h.bandits.dispose();
  }

  // 5) 2x HP across all factions (scavs = 180, pmc = 250, snipers = 260).
  {
    const h = createHarness();
    h.spawn.spawnBot(0, 0, 0, 'scavs', 'street', 'pistol_g17', true);
    h.spawn.spawnBot(3, 0, 0, 'pmc', 'street', 'rifle_ak', true);
    h.spawn.spawnBot(6, 0, 0, 'snipers', 'sniper', 'rifle_hunting', true);
    assert(h.bandits.list[0].maxHp === 180, `Expected scavs maxHp=180, got ${h.bandits.list[0].maxHp}`);
    assert(h.bandits.list[1].maxHp === 250, `Expected pmc maxHp=250, got ${h.bandits.list[1].maxHp}`);
    assert(h.bandits.list[2].maxHp === 260, `Expected snipers maxHp=260, got ${h.bandits.list[2].maxHp}`);
    h.bandits.dispose();
  }

  // 6) Unified zonal armor works identically for player & bandits (head->helmet only, torso->vest only, limbs->0%).
  {
    const helmetOnly = { head: 'helmetMilitary' as const, vest: null };
    const vestOnly = { head: null, vest: 'vestSwat' as const };
    const both = { head: 'helmetSwat' as const, vest: 'vestSwat' as const };

    const hArm = applyZonalArmor(100, 'head', helmetOnly);
    assert(Math.abs(hArm.reduction - 0.32) < 1e-6 && hArm.damage === 68 && hArm.armored, 'Helmet head mitigation mismatch');
    const hVestMiss = applyZonalArmor(100, 'head', vestOnly);
    assert(hVestMiss.reduction === 0 && hVestMiss.damage === 100 && !hVestMiss.armored, 'Vest must NOT protect head');
    const tVest = applyZonalArmor(100, 'torso', vestOnly);
    assert(Math.abs(tVest.reduction - 0.4) < 1e-6 && Math.abs(tVest.damage - 60) < 1e-6 && tVest.armored, 'SWAT vest torso mitigation mismatch');
    const limbUnarmored = applyZonalArmor(100, 'limbs', both);
    assert(limbUnarmored.reduction === 0 && limbUnarmored.damage === 100 && !limbUnarmored.armored, 'Limbs must not receive armor reduction');

    // Verify PMC bot takes exact same zonal damage reduction on head/torso/limbs
    const h = createHarness();
    h.spawn.spawnBot(0, 0, 0, 'pmc', 'street', 'rifle_ak', true);
    const pmc = h.bandits.list[0];
    pmc.worn = { ...pmc.worn, head: 'helmetSwat', vest: 'vestSwat' };
    pmc.wornDirt = { head: 0, vest: 0 };
    const hpBeforeHead = pmc.hp;
    pmc.hit(100, 5, 5, true, 'head');
    assert(Math.abs((hpBeforeHead - pmc.hp) - 65) < 0.01, `PMC head damage mismatch: took ${hpBeforeHead - pmc.hp}`);
    const hpBeforeTorso = pmc.hp;
    pmc.hit(100, 5, 5, false, 'torso');
    assert(Math.abs((hpBeforeTorso - pmc.hp) - 60) < 0.01, `PMC torso damage mismatch: took ${hpBeforeTorso - pmc.hp}`);
    const hpBeforeLimb = pmc.hp;
    pmc.hit(100, 5, 5, false, 'limbs');
    assert(Math.abs((hpBeforeLimb - pmc.hp) - 100) < 0.01, `PMC limb damage mismatch: took ${hpBeforeLimb - pmc.hp}`);
    h.bandits.dispose();
  }

  // 7) Faction hostility matrix: Aegis Bio vs Valkyrie Corp vs Scavs vs Black Raiders vs Boss.
  {
    assert(areFactionsHostile('aegis', 'valkyrie') === true, 'Aegis Bio and Valkyrie Corp must be hostile');
    assert(areFactionsHostile('aegis', 'scavs') === true, 'Aegis Bio and Scavs must be hostile');
    assert(areFactionsHostile('valkyrie', 'black') === true, 'Valkyrie Corp and Black Raiders must be hostile');
    assert(areFactionsHostile('black', 'scavs') === true, 'Black Raiders and Scavs must be hostile');
    assert(areFactionsHostile('boss', 'aegis') === true, 'Boss faction and Aegis Bio must be hostile');
    assert(areFactionsHostile('aegis', 'aegis') === false, 'Aegis Bio must not shoot own faction');
    assert(areFactionsHostile('valkyrie', 'valkyrie') === false, 'Valkyrie Corp must not shoot own faction');
    assert(areFactionsHostile('black', 'black') === false, 'Black Raiders must not shoot own faction');
    assert(areFactionsHostile('scavs', 'scavs') === false, 'Scavs must not shoot own faction');

    const h = createHarness();
    const aegis = h.spawn.spawnBot(0, 0, 0, 'aegis', 'street', 'rifle_ak', true);
    const valkyrie = h.spawn.spawnBot(0, 0, 10, 'valkyrie', 'street', 'pistol_g17', true);
    aegis.yaw = 0;
    aegis.patrolYaw = 0;
    valkyrie.yaw = Math.PI;
    valkyrie.patrolYaw = Math.PI;
    // Place observer player at 65m (outside 38m aggro sightRange, inside 96m despawn radius).
    for (let i = 0; i < 1200 && !aegis.isDead && !valkyrie.isDead; i++) {
      h.bandits.update(1 / 60, 0, 0, 65, false, false);
    }
    // Step further so settled corpse registers loot container
    for (let i = 0; i < 160; i++) h.bandits.update(1 / 60, 0, 0, 65, false, false);
    assert(aegis.hp < aegis.maxHp || valkyrie.hp < valkyrie.maxHp, 'Hostile factions did not exchange gunfire damage');
    assert(aegis.isDead || valkyrie.isDead, `Cross-faction firefight failed to produce a kill (aegis=${aegis.hp}, valkyrie=${valkyrie.hp})`);
    const deadBot = aegis.isDead ? aegis : valkyrie;
    assert(h.lootedDrops.includes(deadBot.id), 'Bot killed by rival faction did not drop lootable corpse');
    h.bandits.dispose();
  }

  // 8) Tactical bots open closed doors blocking their path via openDoorNear.
  {
    const world = new CollisionWorld();
    const scene = new Scene();
    world.addBox(-5, -0.1, -0.5, 0.1, 0, 3);
    world.addBox(0.5, -0.1, 5, 0.1, 0, 3);
    const doorsInWorld = new Doors(scene, world);
    doorsInWorld.add(1, [{ hx: -0.5, hz: 0, y: 0, yaw: 0, swing: 1, barricaded: false, width: 1.0, height: 2.1, open: false }]);
    const hDoor = createHarness(doorsInWorld, world, scene);

    const bot = hDoor.spawn.spawnBot(0, 0, -1.2, 'aegis', 'indoor', 'rifle_ak', true);
    bot.investigateX = 0;
    bot.investigateZ = 2.5;
    bot.investigateT = 4.0;
    assert(doorsInWorld.describe({ building: 1, index: 0 }) === 'closed', 'Door must start closed');
    for (let i = 0; i < 90; i++) {
      doorsInWorld.update(1 / 60);
      hDoor.bandits.update(1 / 60, 0, 0, 50, false, false);
    }
    assert(doorsInWorld.describe({ building: 1, index: 0 }) === 'open', 'Bot failed to open closed door on its path');
    assert(hDoor.bandits.hasLineOfSight(bot.pos.x, 1.5, bot.pos.z, 0, 1.4, 2.5), 'LOS stayed blocked after bot opened door');
    hDoor.bandits.dispose();
  }

  // 9) Indoor ambusher waits silently crouched behind cover until player enters LOS.
  {
    const h = createHarness();
    h.world.addBox(-6, 3.8, 6, 4.2, 0, 3); // Wall at z=4 blocking initial LOS
    const rat = h.spawn.spawnBot(0, 0, 0, 'scavs', 'indoor', 'shotgun_pump', true, [], { role: 'ambusher' });
    rat.yaw = 0;
    rat.patrolYaw = 0;
    const startPos = rat.pos.clone();
    for (let i = 0; i < 40; i++) h.bandits.update(1 / 60, 0, 0, 8, false, false);
    assert(rat.crouching === true, 'Indoor ambusher must wait in crouched stance');
    assert(!rat.ambushTriggered, 'Ambusher triggered without LOS');
    assert(rat.pos.distanceTo(startPos) < 0.05, 'Ambusher abandoned ambush spot prematurely');
    assert(h.playerDmg === 0, 'Ambusher fired through wall');

    // Step player into the room with direct LOS
    for (let i = 0; i < 110; i++) h.bandits.update(1 / 60, 0, 0, 3.0, false, false);
    const ratAfter: Bandit = h.bandits.list[0];
    assert(ratAfter.ambushTriggered && ratAfter.state === 'combat', 'Ambusher failed to engage when player entered LOS');
    assert(h.playerDmg > 0, 'Ambusher failed to deal damage once ambush triggered');
    h.bandits.dispose();
  }

  // 10) Boss + Guard escort: boss has high HP, guard orbits/protects alive boss and rushes aggressively if boss dies.
  {
    const h = createHarness();
    const bossPreset = {
      id: 'komendant',
      name: 'Комендант Мороз',
      hp: 520,
      weapon: 'rifle_ak' as const,
      mods: ['mod_suppressor', 'mod_ext_mag_ak', 'mod_flashlight'] as ('mod_suppressor' | 'mod_ext_mag_ak' | 'mod_flashlight')[],
      worn: { outfit: 'outfitMilitary' as const, head: 'helmetSwat' as const, face: 'gogglesTactical' as const, mask: 'balaclava' as const, torso: null, vest: 'vestSwat' as const, hands: 'tacticalGloves' as const, legs: null, feet: 'combatBoots' as const, back: 'backpackMilitary' as const, bag: null },
      tint: 0x582422,
    };
    const boss = h.spawn.spawnBot(0, 0, 0, 'boss', 'boss', 'rifle_ak', true, bossPreset.mods, { role: 'boss', squadId: 99, bossPreset });
    const guard = h.spawn.spawnBot(14, 0, 0, 'boss', 'boss', 'rifle_ak', true, [], { role: 'guard', squadId: 99, bossId: boss.id });
    assert(boss.maxHp >= 430, `Boss maxHp too low: ${boss.maxHp}`);
    assert(guard.maxHp === 270, `Guard maxHp mismatch: ${guard.maxHp}`);

    // While patrolling out of combat (player at 65m), guard moves back toward alive boss
    const initDistToBoss = guard.pos.distanceTo(boss.pos);
    for (let i = 0; i < 120; i++) h.bandits.update(1 / 60, 0, 0, 65, false, false);
    assert(guard.pos.distanceTo(boss.pos) < initDistToBoss - 1.5, 'Escort guard failed to stay with/return to living boss');

    // Kill boss and verify guard sees player at 18m and pushes aggressively toward player
    boss.hit(2000, 0, 20, true, 'limbs');
    assert(boss.isDead, 'Boss should be dead');
    const guardStartDistToPlayer = guard.pos.distanceTo(new Vector3(guard.pos.x, 0, 20));
    for (let i = 0; i < 120; i++) h.bandits.update(1 / 60, guard.pos.x, 0, 20, false, false);
    const guardEndDistToPlayer = guard.pos.distanceTo(new Vector3(guard.pos.x, 0, 20));
    assert(guardEndDistToPlayer < guardStartDistToPlayer - 2.0, `Enraged guard did not aggressively push player after boss death (${guardStartDistToPlayer.toFixed(2)} -> ${guardEndDistToPlayer.toFixed(2)})`);
    h.bandits.dispose();
  }

  // 11) Two-handed 2-bone IK pose: elbows bend naturally and rifle barrel points at target (no zombie arms).
  {
    const h = createHarness();
    const bot = h.spawn.spawnBot(0, 0, 0, 'scavs', 'street', 'rifle_ak', true, [], {
      bossPreset: {
        id: 'ik_test',
        name: 'IKBot',
        hp: 200,
        weapon: 'rifle_ak',
        mods: [],
        worn: { outfit: null, head: null, face: null, mask: null, torso: 'hoodie', vest: null, hands: null, legs: 'jeans', feet: 'boots', back: null, bag: null },
        tint: 0x444444,
      },
    });
    bot.state = 'combat';
    bot.reactT = 0;
    bot.aiming = 1;
    // Place target directly along +Z at 12m; lock bot yaw toward target and run updates to converge aimBlend=1
    for (let i = 0; i < 35; i++) {
      bot.aiming = 1;
      bot.yaw = 0;
      h.bandits.update(1 / 60, 0, 0, 12, false, false);
    }
    const vis = bot.visual;
    assert(vis !== null && vis.gunModel !== null, 'Bot rig & gunModel missing after update');
    bot.root.updateMatrixWorld(true);
    const getPos = (name: string) => vis.rig.bone(name).getWorldPosition(new Vector3());
    const shR = getPos('RightArm');
    const elR = getPos('RightForeArm');
    const haR = getPos('RightHand');
    const shL = getPos('LeftArm');
    const elL = getPos('LeftForeArm');
    const haL = getPos('LeftHand');
    const uR = elR.clone().sub(shR).normalize();
    const fR = haR.clone().sub(elR).normalize();
    const uL = elL.clone().sub(shL).normalize();
    const fL = haL.clone().sub(elL).normalize();
    assert(Math.abs(shL.z - shR.z) > 0.04, `Torso lacks bladed twist (|shL.z - shR.z|=${Math.abs(shL.z - shR.z).toFixed(3)})`);
    assert(uR.dot(fR) < 0.96, `Right arm stiff/straight like zombie pose (dot=${uR.dot(fR).toFixed(3)})`);
    assert(uL.dot(fL) < 0.96, `Left arm stiff/straight like zombie pose (dot=${uL.dot(fL).toFixed(3)})`);

    // Check rifle barrel (-Z local on GunModel) points toward target (+Z)
    const barrelWorld = new Vector3(0, 0, -1).applyQuaternion(vis.gunModel.root.getWorldQuaternion(new Quaternion())).normalize();
    const toTarget = new Vector3(0 - bot.pos.x, 0, 12 - bot.pos.z).normalize();
    const horizBarrel = new Vector3(barrelWorld.x, 0, barrelWorld.z).normalize();
    assert(horizBarrel.dot(toTarget) >= 0.90, `Weapon barrel misaligned with target (dot=${horizBarrel.dot(toTarget).toFixed(3)})`);
    h.bandits.dispose();
  }

  // 12) A* navigation through side door around wall + intact window glass (no head-on window grinding).
  {
    const world = new CollisionWorld();
    const scene = new Scene();
    // Room x in [-3, 3], z in [0, 6]; front window glass [-1.2, 1.2] at z=0, closed side door at x=3, z=[2, 3].
    world.addBox(-3.1, -0.1, -1.2, 0.1, 0, 3);
    world.addBox(-1.2, -0.1, 1.2, 0.1, 0, 2.5, true); // intact windowGlass
    world.addBox(1.2, -0.1, 3.1, 0.1, 0, 3);
    world.addBox(-3.1, 0, -2.9, 6, 0, 3); // left wall
    world.addBox(-3.1, 5.9, 3.1, 6.1, 0, 3); // back wall
    world.addBox(2.9, 0, 3.1, 2.0, 0, 3); // right wall segment 1
    world.addBox(2.9, 3.0, 3.1, 6.0, 0, 3); // right wall segment 2 leaving [2.0, 3.0] doorway
    const doorsInWorld = new Doors(scene, world);
    doorsInWorld.add(1, [{ hx: 3.0, hz: 2.0, y: 0, yaw: -Math.PI / 2, swing: 1, barricaded: false, width: 1.0, height: 2.1, open: false }]);
    const h = createHarness(doorsInWorld, world, scene);

    const bot = h.spawn.spawnBot(0, 0, -2.5, 'scavs', 'street', 'bat', false);
    bot.yaw = 0;
    bot.patrolYaw = 0;
    assert(h.bandits.hasLineOfSight(bot.pos.x, 1.5, bot.pos.z, 0, 1.5, 4.0) === true, 'Bot must see player through intact windowGlass');

    for (let i = 0; i < 420; i++) {
      doorsInWorld.update(1 / 60);
      h.bandits.update(1 / 60, 0, 0, 4.0, false, false);
    }
    assert(
      doorsInWorld.describe({ building: 1, index: 0 }) === 'open',
      `A* bot failed to route to and open side door around glass (pos=${bot.pos.x.toFixed(2)},${bot.pos.z.toFixed(2)})`,
    );
    assert(bot.pos.z > 0.5, `Bot stuck outside wall/window instead of entering room via side door (pos=${bot.pos.x.toFixed(2)},${bot.pos.z.toFixed(2)})`);
    assert(h.glassBreaks === 0, 'Melee bot broke window instead of navigating through door');
    h.bandits.dispose();
  }

  // 13) Window glass: transparent for LOS, solid for movement, armed bot holds standoff & shoots through breaking glass.
  {
    const h = createHarness();
    h.world.addBox(-12, -0.1, -1.5, 0.1, 0, 3);
    h.world.addBox(-1.5, -0.1, 1.5, 0.1, 0, 2.5, true); // intact windowGlass
    h.world.addBox(1.5, -0.1, 12, 0.1, 0, 3);

    // Walk check: glass collider must stop player/bot capsule movement
    const walkProbe = new Vector3(0, 0, -0.1);
    h.world.resolveCircle(walkProbe, 0.34);
    assert(walkProbe.z <= -0.34, `Window glass failed to block walking (probe.z=${walkProbe.z.toFixed(3)})`);

    const bot = h.spawn.spawnBot(0, 0, -6.0, 'aegis', 'street', 'rifle_ak', true);
    bot.yaw = 0;
    bot.patrolYaw = 0;
    bot.glassFlank = false;
    assert(h.bandits.hasLineOfSight(bot.pos.x, 1.5, bot.pos.z, 0, 1.5, 4.0) === true, 'LOS must pass through intact glass');

    for (let i = 0; i < 150; i++) h.bandits.update(1 / 60, 0, 0, 4.0, false, false);
    assert(h.glassBreaks > 0, 'Armed bot failed to shatter window glass when shooting player behind it');
    assert(h.playerDmg > 0, 'Bot bullets through broken glass failed to hit player');
    assert(bot.pos.z < -1.0, `Armed bot rushed forehead-first into window glass (z=${bot.pos.z.toFixed(2)})`);
    h.bandits.dispose();
  }

  // 14) Anti-stuck watchdog (0.8s / < 0.2m): marks blocked direction and reroutes around wide obstacle.
  {
    const h = createHarness();
    h.world.addBox(-2.2, 0.65, 2.2, 0.95, 0, 3);
    const bot = h.spawn.spawnBot(0, 0, 0.28, 'aegis', 'street', 'rifle_ak', true);
    bot.yaw = 0;
    bot.patrolYaw = 0;
    bot.state = 'combat';
    bot.reactT = 0;
    bot.investigateX = 0;
    bot.investigateZ = 5.0;
    bot.investigateT = 10;
    // Inject stale direct waypoint pinning bot into wall at z=0.65 so anti-stuck must trigger after 0.8s
    bot.navPath = [{ x: 0, y: 0, z: 5.0 }];
    bot.navIdx = 0;
    bot.navTimer = 5.0;
    bot.navGoalX = 0;
    bot.navGoalZ = 5.0;

    for (let i = 0; i < 130; i++) h.bandits.update(1 / 60, 0, 0, 5.0, false, false);
    assert(bot.blockedSpots.length >= 1, 'Anti-stuck watchdog failed to flag blocked spot after 0.8s < 0.2m stall');
    assert(Math.abs(bot.pos.x) > 1.2 || bot.pos.z > 1.2, `Bot remained stuck after anti-stuck replan (${bot.pos.x.toFixed(2)},${bot.pos.z.toFixed(2)})`);
    h.bandits.dispose();
  }

  // 15) Turn-rate limit (no 1-frame spinbot) + no shooting when barrel is misaligned (> 12 deg).
  {
    const h = createHarness();
    const scav = h.spawn.spawnBot(0, 0, 0, 'scavs', 'street', 'rifle_ak', true);
    const aegis = h.spawn.spawnBot(5, 0, 0, 'aegis', 'street', 'rifle_ak', true);
    const scavDeg = (scav.maxTurnRate * 180) / Math.PI;
    const aegisDeg = (aegis.maxTurnRate * 180) / Math.PI;
    assert(scavDeg >= 119.9 && scavDeg <= 160.1, `Scav turn rate out of [120,160] deg/s: ${scavDeg.toFixed(1)}`);
    assert(aegisDeg >= 179.9 && aegisDeg <= 240.1, `Aegis turn rate out of [180,240] deg/s: ${aegisDeg.toFixed(1)}`);
    h.bandits.dispose();

    const hTurn = createHarness();
    const bot = hTurn.spawn.spawnBot(0, 0, 0, 'scavs', 'street', 'rifle_ak', true);
    bot.yaw = 0;
    bot.patrolYaw = 0;
    bot.state = 'combat';
    bot.reactT = 0;
    bot.fireCd = 0;
    bot.investigateX = 0;
    bot.investigateZ = -10;
    bot.investigateT = 10;

    let checkedSideways = false;
    for (let i = 0; i < 130; i++) {
      const prevYaw = bot.yaw;
      hTurn.bandits.update(1 / 60, 0, 0, -10, false, false);
      const stepDelta = Math.abs(angleDiff(prevYaw, bot.yaw));
      assert(stepDelta <= bot.maxTurnRate / 60 + 1e-4, `Spinbot jump detected: delta=${stepDelta.toFixed(4)} > cap=${(bot.maxTurnRate / 60).toFixed(4)}`);
      const angErrDeg = (Math.abs(angleDiff(bot.yaw, Math.atan2(0 - bot.pos.x, -10 - bot.pos.z))) * 180) / Math.PI;
      if (angErrDeg > 12.1) {
        checkedSideways = true;
        assert(hTurn.playerDmg === 0, `Bot fired sideways while angled ${angErrDeg.toFixed(1)} deg off target`);
      }
    }
    assert(checkedSideways, 'Bot did not experience off-angle turning frames');
    assert(hTurn.playerDmg > 0, 'Bot failed to fire after smoothly turning onto target');
    hTurn.bandits.dispose();
  }

  // 16) Target stickiness (1.5-2.5s lock prevents oscillation) + immediate override on <4m close threat.
  {
    const h = createHarness();
    const bot = h.spawn.spawnBot(0, 0, 0, 'aegis', 'street', 'rifle_ak', true);
    bot.yaw = 0;
    bot.patrolYaw = 0;
    const zmb = h.zombies.spawnAt(0.5, 11.5, 'idle');
    h.bandits.update(1 / 60, 0, 0, 9.5, false, false);
    assert(bot.lockedKind === 'player', `Expected initial lock on closer player, got ${bot.lockedKind}`);
    assert(bot.targetLockT >= 1.4 && bot.targetLockT <= 2.55, `Expected targetLockT in [1.5,2.5], got ${bot.targetLockT.toFixed(2)}`);

    // Even when zombie moves slightly closer (8.0m < 9.5m) for 50 ticks (< lock cooldown), bot stays locked on player
    for (let i = 0; i < 50; i++) {
      zmb.pos.set(0.5, 0, i % 2 === 0 ? 7.8 : 9.0);
      h.bandits.update(1 / 60, 0, 0, 9.5, false, false);
      assert(bot.lockedKind === 'player', `Bot oscillated off locked player onto ${bot.lockedKind} during lock window`);
    }

    // Move zombie inside < 4m danger zone in front of bot -> immediate target override
    const fwdX = Math.sin(bot.yaw);
    const fwdZ = Math.cos(bot.yaw);
    zmb.pos.set(bot.pos.x + fwdX * 2.4, 0, bot.pos.z + fwdZ * 2.4);
    h.bandits.update(1 / 60, 0, 0, 12.0, false, false);
    const botAfterClose: Bandit = h.bandits.list[0];
    assert(botAfterClose.lockedKind === 'zombie', `Bot failed to switch lock onto <4m close zombie (got ${botAfterClose.lockedKind})`);
    h.bandits.dispose();
  }

  // 17) Realistic 116 deg frontal FOV (blind behind back when silent) + EFT human reaction time per faction.
  {
    const h = createHarness();
    const scav = h.spawn.spawnBot(0, 0, 0, 'scavs', 'street', 'rifle_ak', true);
    scav.yaw = 0;
    scav.patrolYaw = 0;
    for (let i = 0; i < 45; i++) h.bandits.update(1 / 60, 0, 0, -10, false, false);
    assert(scav.state === 'patrol' && h.playerDmg === 0, 'Scav detected silent player 10m behind back');

    // Step player into frontal FOV -> triggers combat with [0.45, 0.75]s scav reaction
    h.bandits.update(1 / 60, 0, 0, 10, false, false);
    const scavSpotted: Bandit = h.bandits.list[0];
    assert(scavSpotted.state === 'combat', 'Scav failed to spot player inside frontal FOV');
    assert(scavSpotted.reactT >= 0.42 && scavSpotted.reactT <= 0.76, `Scav reaction time out of [0.45,0.75]s: ${scavSpotted.reactT.toFixed(3)}s`);
    for (let i = 0; i < 24; i++) h.bandits.update(1 / 60, 0, 0, 10, false, false);
    assert(h.playerDmg === 0, 'Scav fired before finishing human reaction time');

    const aegis = h.spawn.spawnBot(15, 0, 0, 'aegis', 'street', 'rifle_ak', true);
    aegis.yaw = 0;
    aegis.patrolYaw = 0;
    h.bandits.update(1 / 60, 15, 0, 10, false, false);
    assert(aegis.state === 'combat', 'Aegis Bio failed to spot player in front');
    assert(aegis.reactT >= 0.22 && aegis.reactT <= 0.41, `Aegis Bio reaction time out of [0.25,0.40]s: ${aegis.reactT.toFixed(3)}s`);
    h.bandits.dispose();
  }

  // 18) Aim tracking inertia (smooth lag on fast lateral strafe) + EFT accuracy warm-up progression.
  {
    const h = createHarness();
    const bot = h.spawn.spawnBot(0, 0, 0, 'aegis', 'street', 'rifle_ak', true);
    bot.yaw = 0;
    bot.patrolYaw = 0;
    bot.fireCd = 0;
    h.bandits.update(1 / 60, 0, 0, 12, false, false);
    bot.reactT = 0;

    // Sprint player sideways at 6 m/s -> aimPos trails behind instantaneous px cleanly
    let px = 0;
    for (let i = 0; i < 18; i++) {
      px += 6 / 60;
      h.bandits.update(1 / 60, px, 0, 12, false, false, false, 6, 0);
    }
    assert(Math.abs(bot.aimPos.x - px) > 0.15, `Aim snapped pixel-perfectly with zero inertia (lag=${Math.abs(bot.aimPos.x - px).toFixed(3)})`);

    // Hold target stationary -> aim converges and bot fires >= 2 warm-up shots with accumulating aimWarmupT
    for (let i = 0; i < 95; i++) h.bandits.update(1 / 60, px, 0, 12, false, false, false, 0, 0);
    assert(Math.abs(bot.aimPos.x - px) < 0.08, `Aim failed to converge on stationary target (err=${Math.abs(bot.aimPos.x - px).toFixed(3)})`);
    assert(bot.aimShots >= 2 && bot.aimWarmupT > 0.4, `Warm-up failed to progress (aimShots=${bot.aimShots}, warmupT=${bot.aimWarmupT.toFixed(2)})`);
    h.bandits.dispose();
  }

  // 19) Strict sprint/ADS lockout: weapon lowered & 0 shots during sprint, 0.25-0.35s ADS raise after sprint, and <= BOT_ADS_SPEED while shooting.
  {
    const h = createHarness();
    const bot = h.spawn.spawnBot(0, 0, 28, 'aegis', 'street', 'rifle_ak', true);
    bot.yaw = Math.PI;
    bot.patrolYaw = Math.PI;
    bot.state = 'combat';
    bot.reactT = 0;
    bot.fireCd = 0;

    let sawSprint = false;
    let sawPostSprintRaise = false;
    let shotsFired = 0;
    let prevAmmo = bot.ammoInMag;
    let prevMode = bot.moveMode;

    for (let i = 0; i < 300; i++) {
      h.bandits.update(1 / 60, 0, 0, 0, false, false);
      if (bot.moveMode === 'sprint') {
        sawSprint = true;
        assert(bot.aiming === 0, `Bot kept weapon raised in ADS during sprint (aiming=${bot.aiming.toFixed(2)})`);
        assert(bot.ammoInMag === prevAmmo, 'Bot fired while sprinting');
      }
      if (prevMode === 'sprint' && bot.moveMode !== 'sprint') {
        assert(
          bot.adsRaiseT >= BOT_ADS_RAISE_MIN - 0.03 && bot.adsRaiseT <= BOT_ADS_RAISE_MAX + 0.03,
          `Post-sprint ADS raise delay out of [0.25,0.35]s: ${bot.adsRaiseT.toFixed(3)}`,
        );
      }
      if (bot.adsRaiseT > 0.02) {
        sawPostSprintRaise = true;
        assert(bot.ammoInMag === prevAmmo, `Bot fired during ADS raise delay (adsRaiseT=${bot.adsRaiseT.toFixed(3)})`);
      }
      if (bot.ammoInMag < prevAmmo) {
        shotsFired += prevAmmo - bot.ammoInMag;
        assert(
          bot.actualSpeed <= BOT_ADS_SPEED + 0.18 && bot.moveMode !== 'sprint',
          `Bot shot at non-ADS speed (${bot.actualSpeed.toFixed(2)} m/s, mode=${bot.moveMode})`,
        );
      }
      prevAmmo = bot.ammoInMag;
      prevMode = bot.moveMode;
    }
    assert(sawSprint, 'Bot failed to sprint when closing from 28 m');
    assert(sawPostSprintRaise, 'Bot skipped post-sprint ADS raise lockout');
    assert(shotsFired >= 2, `Bot failed to fire after stopping sprint (shotsFired=${shotsFired})`);
    h.bandits.dispose();
  }

  // 20) Cover-to-cover tactical loop: SEEK_COVER -> IN_COVER -> PEEK_AND_SHOOT -> RETREAT_OR_FLANK.
  {
    const h = createHarness();
    // Low vehicle/barrier cover between bot at (2, 0, 2.5) and player at (0, 0, 15.0)
    h.world.addBox(-1.5, 5.2, 1.5, 6.2, 0, 1.15);
    const bot = h.spawn.spawnBot(2.2, 0, 2.5, 'valkyrie', 'street', 'rifle_m4a1', true);
    bot.yaw = 0;
    bot.patrolYaw = 0;
    bot.reactT = 0;
    bot.fireCd = 0;

    const visited = new Set<string>();
    let peekShots = 0;
    let prevAmmo = bot.ammoInMag;
    for (let i = 0; i < 420; i++) {
      h.bandits.update(1 / 60, 0, 0, 15.0, false, false);
      visited.add(bot.tacticState);
      if (bot.tacticState === 'IN_COVER') {
        assert(bot.crouching === true, 'Bot failed to crouch while IN_COVER');
        assert(bot.ammoInMag === prevAmmo, 'Bot fired blindly while crouching IN_COVER');
      }
      if (bot.ammoInMag < prevAmmo) {
        assert(bot.tacticState === 'PEEK_AND_SHOOT', `Cover bot fired outside PEEK_AND_SHOOT (${bot.tacticState})`);
        peekShots += prevAmmo - bot.ammoInMag;
      }
      prevAmmo = bot.ammoInMag;
    }
    assert(visited.has('SEEK_COVER'), `Never visited SEEK_COVER (visited=[${[...visited].join(',')}])`);
    assert(visited.has('IN_COVER'), `Never visited IN_COVER (visited=[${[...visited].join(',')}])`);
    assert(visited.has('PEEK_AND_SHOOT'), `Never visited PEEK_AND_SHOOT (visited=[${[...visited].join(',')}])`);
    assert(visited.has('RETREAT_OR_FLANK'), `Never visited RETREAT_OR_FLANK (visited=[${[...visited].join(',')}])`);
    assert(peekShots >= 3, `Bot failed to fire peek burst from cover (peekShots=${peekShots})`);
    h.bandits.dispose();
  }

  // 21) Player reload trigger: 1-2 closest/assault bots enter PUSH_RELOAD sprint, close distance, raise gun, and open fire.
  {
    const h = createHarness();
    const assault = h.spawn.spawnBot(0, 0, 17, 'black', 'boss', 'rifle_m4a1', true, [], { role: 'goon_assault', squadId: 77 });
    const raider = h.spawn.spawnBot(4, 0, 18, 'black', 'street', 'rifle_ak', true, [], { role: 'regular', squadId: 77 });
    const marksman = h.spawn.spawnBot(-5, 0, 22, 'black', 'boss', 'rifle_hunting', true, [], { role: 'goon_marksman', squadId: 77 });
    assault.yaw = Math.PI;
    raider.yaw = Math.PI;
    marksman.yaw = Math.PI;
    const startDist = assault.pos.distanceTo(new Vector3(0, 0, 0));

    h.bandits.onPlayerReloading(new Vector3(0, 0, 0));
    assert(assault.tacticState === 'PUSH_RELOAD' && assault.moveMode === 'sprint' && assault.aiming === 0, 'Assault goon did not initiate PUSH_RELOAD sprint');
    assert(raider.tacticState === 'PUSH_RELOAD' && raider.moveMode === 'sprint', 'Second close gunner did not join reload push');
    assert(marksman.tacticState !== 'PUSH_RELOAD', 'Marksman abandoned sniper overwatch during reload push');

    let prevAmmo = assault.ammoInMag;
    let shotsAfterStop = 0;
    for (let i = 0; i < 240; i++) {
      h.bandits.update(1 / 60, 0, 0, 0, false, false);
      if (assault.moveMode === 'sprint') {
        assert(assault.ammoInMag === prevAmmo, 'Assault rusher fired while sprinting during PUSH_RELOAD');
      } else if (assault.ammoInMag < prevAmmo) {
        shotsAfterStop += prevAmmo - assault.ammoInMag;
      }
      prevAmmo = assault.ammoInMag;
    }
    const endDist = assault.pos.distanceTo(new Vector3(0, 0, 0));
    assert(endDist <= startDist - 6.0, `Reload pusher failed to close 8-15m toward player (${startDist.toFixed(1)} -> ${endDist.toFixed(1)})`);
    assert(shotsAfterStop >= 1, 'Reload pusher failed to open fire after stopping sprint & raising weapon');
    h.bandits.dispose();
  }

  // 22) Closed glass doors, wall corners, and crouched low-cover strictly block bot LOS and bullets.
  {
    // 22a: Closed glass door blocks LOS & damage completely
    const hGlassDoor = createHarness();
    hGlassDoor.world.addBox(-5, -0.1, -0.5, 0.1, 0, 3);
    hGlassDoor.world.addBox(0.5, -0.1, 5, 0.1, 0, 3);
    const glassDoors = new Doors(hGlassDoor.scene, hGlassDoor.world);
    glassDoors.add(2, [{ hx: -0.5, hz: 0, y: 0, yaw: 0, swing: 1, barricaded: false, style: 'glass', width: 1.0, height: 2.1, open: false }]);
    const gb = hGlassDoor.spawn.spawnBot(0, 0, -2.5, 'pmc', 'street', 'rifle_ak', true);
    assert(!hGlassDoor.bandits.hasLineOfSight(gb.pos.x, 1.45, gb.pos.z, 0, 1.4, 2.5), 'Bot has LOS through closed glass door');
    gb.state = 'combat';
    gb.reactT = 0;
    for (let i = 0; i < 90; i++) hGlassDoor.bandits.update(1 / 60, 0, 0, 2.5, false, false);
    assert(hGlassDoor.playerDmg === 0, `Bot dealt ${hGlassDoor.playerDmg} dmg through closed glass door`);
    hGlassDoor.bandits.dispose();

    // 22b: Corner wall-graze guard prevents hitting player tucked 0.22 m behind wall corner
    const hCorner = createHarness();
    hCorner.world.addBox(-5, -0.15, 0, 0.15, 0, 3);
    const cb = hCorner.spawn.spawnBot(0.38, 0, -6.0, 'aegis', 'street', 'rifle_ak', true);
    cb.yaw = 0;
    cb.state = 'combat';
    cb.reactT = 0;
    for (let i = 0; i < 90; i++) hCorner.bandits.update(1 / 60, -0.22, 0, 0.55, false, false);
    assert(hCorner.playerDmg === 0, `Corner graze dealt ${hCorner.playerDmg} dmg through wall corner`);
    hCorner.bandits.dispose();

    // 22c: Crouched player behind 1.2 m solid barrier stays hidden and unhit
    const hCrouch = createHarness();
    hCrouch.world.addBox(-4, -0.2, 4, 0.2, 0, 1.2);
    const crb = hCrouch.spawn.spawnBot(0, 0, -7.0, 'pmc', 'street', 'rifle_m4a1', true);
    crb.yaw = 0;
    for (let i = 0; i < 90; i++) hCrouch.bandits.update(1 / 60, 0, 0, 4.0, false, false, false, 0, 0, 0, false, true);
    assert(hCrouch.playerDmg === 0, `Bot saw/shot crouched player behind 1.2 m barrier (${hCrouch.playerDmg} dmg)`);
    hCrouch.bandits.dispose();
  }

  // 23) Ragdoll corpse clamping on raised sidewalk step (minY >= groundY + 0.05 across all body parts).
  {
    const sidewalkGround = (x: number, _z: number) => (x > 0.2 ? 0.14 : 0);
    const h = createHarness(undefined, new CollisionWorld(), new Scene(), sidewalkGround);
    const bot = h.spawn.spawnBot(0.45, 0.14, 0, 'scavs', 'street', 'rifle_ak', true);
    h.bandits.update(1 / 60, 20, 0, 20, false, false);
    const scale = bot.visual!.scale;
    const shape = stand(bot.visual!.body, 1).shape;
    const parts = bodyParts(shape);
    bot.hit(500, -2.5, 0, false, 'torso');
    const rd = h.ragdolls[0];
    assert(!!rd, 'Ragdoll not created on bot death');
    for (let i = 0; i < 200; i++) rd.step();
    assert(rd.asleep === true, 'Ragdoll failed to settle and sleep within 200 steps');
    for (let pIdx = 0; pIdx < PARTS; pIdx++) {
      const pose = rd.poses[pIdx];
      const [hx, hy, hz] = parts[pIdx].h.map((v) => v * scale) as [number, number, number];
      const { x: qx, y: qy, z: qz, w: qw } = pose.q;
      const halfWorldY =
        Math.abs(2 * (qx * qy + qw * qz)) * hx +
        Math.abs(1 - 2 * (qx * qx + qz * qz)) * hy +
        Math.abs(2 * (qy * qz - qw * qx)) * hz;
      const minY = pose.p.y - halfWorldY;
      const gy = sidewalkGround(pose.p.x, pose.p.z);
      assert(minY >= gy + 0.048, `Part ${pIdx} sank below groundY+0.05 (minY=${minY.toFixed(3)}, gy=${gy.toFixed(3)})`);
    }
    h.bandits.dispose();
  }

  // 24) Compact low-opacity fast-clearing gunsmoke in Particles.muzzleSmoke.
  {
    const pt = new Particles();
    pt.muzzleSmoke(0, 1.5, 0, 0, 0, -1);
    const aLook = pt.points.geometry.getAttribute('aLook') as { array: Float32Array };
    const aPos = pt.points.geometry.getAttribute('position') as { array: Float32Array };
    assert(aLook.array[0] > 0 && aLook.array[0] <= 0.07, `Initial smoke too large: ${aLook.array[0].toFixed(3)} m`);
    assert(aLook.array[2] > 0 && aLook.array[2] <= 0.25, `Initial smoke opacity too high: ${aLook.array[2].toFixed(3)}`);
    for (let i = 0; i < 5; i++) {
      pt.update(0.05);
      if (aPos.array[1] > -900) {
        assert(aLook.array[0] <= 0.24, `Expanding smoke too large: ${aLook.array[0].toFixed(3)} m`);
        assert(aLook.array[2] <= 0.25, `Smoke opacity exceeded 0.25: ${aLook.array[2].toFixed(3)}`);
      }
    }
    for (let i = 0; i < 4; i++) pt.update(0.05); // 0.45 s total -> must be fully expired
    assert(aPos.array[1] < -900, `Gunsmoke lingered past 0.45 s (y=${aPos.array[1]})`);
    pt.dispose();
  }

  // 25) Aegis Bio & Valkyrie Corp deploy strictly in 3-man Goons squads with military(AK) / SWAT(M4A1) gear.
  {
    const h = createHarness();
    const runner = h.bandits as unknown as {
      trySpawnSquad(px: number, pz: number, playerArmed: boolean, room: number): void;
    };
    const seenAegis: Bandit[][] = [];
    const seenValkyrie: Bandit[][] = [];
    for (let i = 0; i < 60; i++) {
      runner.trySpawnSquad(0, 0, true, 12);
      const bySquad = new Map<number, Bandit[]>();
      for (const b of h.bandits.list) {
        if (b.faction === 'aegis' || b.faction === 'valkyrie') {
          const arr = bySquad.get(b.squadId) ?? [];
          arr.push(b);
          bySquad.set(b.squadId, arr);
        }
      }
      for (const sq of bySquad.values()) {
        if (sq[0].faction === 'aegis') seenAegis.push(sq);
        else seenValkyrie.push(sq);
      }
      for (let j = h.bandits.list.length - 1; j >= 0; j--) h.bandits.list[j].state = 'dead';
      h.bandits.dispose();
    }
    assert(seenAegis.length > 0 && seenValkyrie.length > 0, `Expected both Aegis Bio and Valkyrie Corp squads (aegis=${seenAegis.length}, valkyrie=${seenValkyrie.length})`);
    for (const sq of seenAegis) {
      assert(sq.length === 3, `Aegis Bio must spawn only in trios, got ${sq.length}`);
      const roles = new Set(sq.map((b) => b.role));
      assert(roles.has('goon_assault') && roles.has('goon_support') && roles.has('goon_marksman'), 'Aegis Bio trio missing Goons roles');
      for (const b of sq) {
        assert(b.weapon === 'rifle_ak', `Aegis Bio expected rifle_ak, got ${b.weapon}`);
        assert(b.worn.outfit === 'outfitMilitary' && b.worn.vest === 'vestMilitary' && b.worn.head === 'helmetMilitary', 'Aegis Bio expected full military gear');
      }
    }
    for (const sq of seenValkyrie) {
      assert(sq.length === 3, `Valkyrie Corp must spawn only in trios, got ${sq.length}`);
      const roles = new Set(sq.map((b) => b.role));
      assert(roles.has('goon_assault') && roles.has('goon_support') && roles.has('goon_marksman'), 'Valkyrie Corp trio missing Goons roles');
      for (const b of sq) {
        assert(b.weapon === 'rifle_m4a1', `Valkyrie Corp expected rifle_m4a1, got ${b.weapon}`);
        assert(b.worn.outfit === 'outfitSwat' && b.worn.vest === 'vestSwat' && b.worn.head === 'helmetSwat', 'Valkyrie Corp expected full SWAT gear');
      }
    }
  }

  console.log('[banditTest] ALL 25 SUITES PASSED (walls/doors, factions, bosses, 2-bone IK, nav, glass, anti-stuck, turn/FOV/lock/warm-up, sprint/ADS/cover/reload-push/corpse/smoke/corps).');
  return 0;
}
