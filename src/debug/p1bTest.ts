import './domStub';
import { PerspectiveCamera, Scene, Vector3 } from 'three';
import { loadBody } from '../characters/assets';
import { ensureStackUid, isMagItem, isPlateItem, type ItemStack, PLATE_SPECS } from '../data/items';
import type { InputManager } from '../input/InputManager';
import { PlayerController } from '../player/PlayerController';
import { Viewmodel } from '../player/Viewmodel';
import { Particles } from '../render/Particles';
import { applyZonalArmor, HELMET_MAX_HITS } from '../systems/Armor';
import {
  BANDIT_BODY_ID,
  Bandits,
  type Bandit,
  type FactionId,
  type SpawnBotOptions,
  type SpawnKind,
} from '../systems/Bandits';
import { type ContainerRef, Containers } from '../systems/Containers';
import { Firearms, type FirearmsWorld } from '../systems/Firearms';
import { Inventory, POCKET_SLOTS, RIG_SLOTS } from '../systems/Inventory';
import { ZombieSim } from '../systems/zombies';
import { RENDERED_ITEM_ICONS } from '../ui/renderedIcons';
import { CollisionWorld } from '../world/CollisionWorld';
import { FLOOR_H } from '../world/gen/highrise';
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
  await loadBody('swat_m');

  const fsMod = 'node:fs';
  const pathMod = 'node:path';
  const fs = (await import(/* @vite-ignore */ fsMod)) as {
    existsSync(p: string): boolean;
    statSync(p: string): { size: number };
  };
  const path = (await import(/* @vite-ignore */ pathMod)) as {
    resolve(...segs: string[]): string;
  };

  // ---------------------------------------------------------------------------
  // 1) Block 8: Headshot lethality, face unarmored, helmet ricochet & 9-hit breakage, ballistic plates
  // ---------------------------------------------------------------------------
  {
    // Unarmored headshot = instant lethal
    const bareHead = applyZonalArmor(22, 'head', { head: null, vest: null }, {}, { caliber: 'ammo_9mm', angleDeg: 10, helmetHits: 0, lethalUnarmoredHead: true });
    assert(bareHead.lethal === true && bareHead.damage >= 1000 && !bareHead.armored, 'Unarmored headshot must be instant lethal');

    // Face / eyes hit = always lethal even with SWAT helmet + best ricochet roll
    const faceHit = applyZonalArmor(18, 'face', { head: 'helmetSwat', vest: 'vestSwat' }, {}, { caliber: 'ammo_9mm', angleDeg: 80, helmetHits: 0, rng: () => 0 });
    assert(faceHit.lethal === true && faceHit.damage >= 1000 && !faceHit.armored, 'Face shot must always be lethal even with SWAT helmet');

    // Grazing ricochet vs dead-on check + 9-hit helmet breakage
    const graze = applyZonalArmor(45, 'head', { head: 'helmetSwat' }, { head: 0 }, { caliber: 'ammo_9mm', angleDeg: 74, helmetHits: 0, rng: () => 0.2 });
    assert(graze.ricochet === true && graze.damage <= 5 && graze.lethal === false, 'Grazing 9mm off fresh SWAT helmet should ricochet with low roll');

    let hits = 0;
    let brokeOn = -1;
    for (let i = 1; i <= 9; i++) {
      const r = applyZonalArmor(30, 'head', { head: 'helmetMilitary' }, { head: 0 }, { caliber: 'ammo_9mm', angleDeg: 75, helmetHits: hits, rng: () => 0.01 });
      hits = r.nextHelmetHits ?? hits;
      if (r.helmetJustBroke) brokeOn = i;
    }
    assert(hits === HELMET_MAX_HITS && brokeOn === 9, `Expected helmet to break on exactly 9th hit (hits=${hits}, brokeOn=${brokeOn})`);

    const postBreak = applyZonalArmor(20, 'head', { head: 'helmetMilitary' }, { head: 1 }, { caliber: 'ammo_9mm', angleDeg: 80, helmetHits: hits });
    assert(postBreak.broken === true && postBreak.reduction === 0 && !postBreak.armored && postBreak.lethal === true && postBreak.damage >= 1000, 'Broken helmet must give 0 protection and allow lethal headshot');

    // Ballistic plate: 5.56 / 7.62 degrades plate until broken ('plateBroken' -> 0 protection), replaceable via Inventory
    let plate = { id: 'plateCeramic' as const, hp: PLATE_SPECS.plateCeramic.maxHp, maxHp: PLATE_SPECS.plateCeramic.maxHp };
    let shatteredOn = -1;
    for (let i = 1; i <= 6; i++) {
      const r = applyZonalArmor(40, 'torso', { vest: 'vestSwat' }, { vest: 0 }, { caliber: 'ammo_556', plate });
      assert(r.armored === true && r.damage < 40, `Intact plate hit #${i} should mitigate torso damage`);
      plate = r.nextPlate as typeof plate;
      if ((plate.id as string) === 'plateBroken') {
        shatteredOn = i;
        break;
      }
    }
    assert(shatteredOn === 4 && (plate.id as string) === 'plateBroken' && plate.hp === 0, `85HP ceramic plate should shatter on 4th 5.56 hit (shatteredOn=${shatteredOn})`);
    const brokenTorso = applyZonalArmor(40, 'torso', { vest: 'vestSwat' }, { vest: 0 }, { caliber: 'ammo_556', plate });
    assert(brokenTorso.broken === true && brokenTorso.reduction === 0 && brokenTorso.damage === 40 && !brokenTorso.armored, 'Shattered plate must offer zero ballistic reduction');
  }

  // Bandit helmet breakage & plate shatter in combat
  {
    const world = new CollisionWorld();
    const scene = new Scene();
    const zombies = new ZombieSim({ groundY: () => 0, resolveCircle: () => {}, rayHit: () => -1 }, 0);
    const containers = new Containers(333);
    const bandits = new Bandits({
      scene,
      groundY: (_x, _z, y = 0) => Math.max(0, Math.floor((y + 0.1) / FLOOR_H) * FLOOR_H),
      resolveCircle: (pos, r) => world.resolveCircle(pos, r),
      rayHit: (ox, oy, oz, dx, dy, dz, max) => world.rayHit(ox, oy, oz, dx, dy, dz, max),
      rayHitDetail: (ox, oy, oz, dx, dy, dz, max) => world.rayHitDetail(ox, oy, oz, dx, dy, dz, max),
      boxesNear: (x, z, r, out) => world.boxesNear(x, z, r, (b) => out.push(b)),
      buildingsNear: () => [],
      addRagdoll: () => {},
      removeRagdoll: () => {},
      zombies,
      noise() {},
      hurtPlayer() {},
      placeAt: () => 'street',
      onDropLoot: (bot) => containers.addLoose({ id: BANDIT_BODY_ID + bot.id, type: 'bodyBandit', x: bot.pos.x, z: bot.pos.z, y: bot.pos.y, zone: 'downtown' }, bot.loot, bot.corpse),
      onRemoveCorpse: (bot) => containers.removeLoose(BANDIT_BODY_ID + bot.id),
    });
    const spawn = bandits as unknown as SpawnFn;
    const bot = spawn.spawnBot(0, 0, 0, 'black', 'street', 'rifle_ak', true);
    bot.worn = { ...bot.worn, head: 'helmetSwat', vest: 'vestSwat' };
    bot.helmetHits = 8;
    bot.plate = { id: 'plateSteel', hp: 20, maxHp: PLATE_SPECS.plateSteel.maxHp };
    // 1 hit to plate with 7.62 (26 wear) shatters 20 HP steel plate
    bandits.hit(bot, 20, 0, 10, false, 'torso', 'player', null, { caliber: 'ammo_762' });
    assert(bot.plate?.id === 'plateBroken' && bot.plate.hp === 0, `Bot plate should shatter after 7.62 hit (got ${bot.plate?.id})`);
    // 9th hit to helmet breaks helmet
    bandits.hit(bot, 35, 0, 10, true, 'head', 'player', null, { caliber: 'ammo_9mm', angleDeg: 75 });
    assert(bot.helmetHits === 9 && (bot.wornDirt.head ?? 0) >= 1, `Bot 9th helmet hit should break helmet (hits=${bot.helmetHits}, dirt=${bot.wornDirt.head})`);
    // 10th hit kills bot cleanly via lethal broken-helmet headshot
    const killed = bandits.hit(bot, 25, 0, 10, true, 'head', 'player', null, { caliber: 'ammo_9mm', angleDeg: 75 });
    assert(killed && bot.isDead, 'Bot 10th hit into broken helmet must be lethal');
    bandits.dispose();
  }
  console.log('ok   Block 8: headshot lethality, face kill, helmet ricochet/9-hit breakage & plate degradation verified');

  // ---------------------------------------------------------------------------
  // 2) Block 9: Non-stacking mags, 4-mag rig, running reload, ground drop, pack speed, round-by-round packing
  // ---------------------------------------------------------------------------
  {
    const inv = new Inventory(45);
    Inventory.noOverload = false;
    inv.wearByUid(ensureStackUid((inv.add('vestSwat', 1), inv.stacks[0])));
    assert(inv.wornPlate?.id === 'plateCeramic' && inv.wornPlate.hp === 85, 'Wearing SWAT vest should equip default ceramic plate');

    // Replace broken plate with composite plate via Inventory API
    inv.wornPlate = { id: 'plateBroken', hp: 0, maxHp: 85 };
    inv.add('plateComposite', 1);
    const compStack = inv.stacks.find((s) => s.id === 'plateComposite')!;
    assert(inv.installPlate(ensureStackUid(compStack)), 'Installing fresh composite plate should succeed');
    assert(inv.wornPlate?.id === 'plateComposite' && inv.wornPlate.hp === 120, 'Active vest plate should be composite 120/120');
    assert(inv.stacks.some((s) => s.id === 'plateBroken'), 'Previous broken plate should swap back into inventory');

    // Non-stacking individual magazines + 4-mag rig capacity
    inv.stacks.length = 0;
    inv.add('mag_ak', 4);
    inv.add('ammo_762', 60);
    const magStacks = inv.stacks.filter((s) => s.id === 'mag_ak');
    assert(magStacks.length === 4 && magStacks.every((s) => s.count === 1 && s.magAmmo === 30), '4 mags must stay unstacked (4 instances of 30/30)');
    const part = inv.partitionCarried();
    assert(part.rigStacks.filter((s) => isMagItem(s.id)).length === 4, `Rig should hold all 4 1x2 mags (got ${part.rigStacks.filter((s) => isMagItem(s.id)).length})`);
    assert(RIG_SLOTS === 12 && POCKET_SLOTS === 4, 'Rig must have 12 cells (4 mags + 4 pouches)');

    // Round-by-round packing + caliber check
    magStacks[0].magAmmo = 10;
    inv.add('ammo_556', 30);
    const a556 = inv.stacks.find((s) => s.id === 'ammo_556')!;
    const a762 = inv.stacks.find((s) => s.id === 'ammo_762')!;
    assert(inv.loadAmmoIntoMag(ensureStackUid(a556), ensureStackUid(magStacks[0]), 1) === 0, 'Mismatched 5.56 into AK mag must refuse');
    let packed = 0;
    for (let i = 0; i < 5; i++) packed += inv.loadAmmoIntoMag(ensureStackUid(a762), ensureStackUid(magStacks[0]), 1);
    assert(packed === 5 && magStacks[0].magAmmo === 15 && a762.count === 55, `Expected 15/30 mag & 55 ammo left (got ${magStacks[0].magAmmo}, ammo=${a762.count})`);
  }

  // Running reload (rig only + full-rig drop to ground) vs standing pack reload penalty
  {
    const scene = new Scene();
    const camera = new PerspectiveCamera(75, 16 / 9, 0.05, 200);
    const sim = new ZombieSim({ groundY: () => 0, resolveCircle: () => {}, rayHit: () => -1 }, 0);
    const inv = new Inventory(50);
    inv.add('vestSwat', 1);
    inv.wear('vestSwat');
    inv.add('rifle_ak', 1);
    inv.equip('rifle_ak');
    inv.gun('rifle_ak').chamber = true;
    inv.gun('rifle_ak').mag = 5;

    // 4 mags filling all 4 mag slots in rig (30/30 each)
    inv.add('mag_ak', 4);
    assert(inv.partitionCarried().rigStacks.filter((s) => isMagItem(s.id)).length === 4, 'Rig should start with 4 mags');

    const held = new Set<string>();
    const pressed = new Set<string>();
    const mockInput = {
      isHeld: (k: string) => held.has(k),
      consumePressed: (k: string) => pressed.delete(k),
    } as unknown as InputManager;

    const vm = new Viewmodel();
    vm.setBody('swat_m', 1);
    const ctrl = new PlayerController(new Vector3(), 0);
    const p = { controller: ctrl, viewmodel: vm, busy: false, shake() {} } as unknown as FirearmsWorld['player'];
    const dropped: ItemStack[] = [];
    const containers = new Containers(555);
    const w: FirearmsWorld = {
      input: mockInput,
      player: p,
      inventory: inv,
      zombies: sim,
      particles: new Particles(),
      scene,
      toast() {},
      camera,
      rayHit: () => 20,
      surface: () => 'concrete',
      noise() {},
      groundY: () => 0,
      hurtSelf() {},
      igniteCars() {},
      carHit() {},
      handling: () => 1,
      place: () => 'street',
      onDropWorldItem: (stack, pos) => {
        dropped.push(stack);
        containers.addLoose(
          { id: 2_050_000_000 + dropped.length, type: 'droppedItem', x: pos.x, z: pos.z, y: pos.y, zone: 'downtown' } as ContainerRef,
          [stack],
        );
      },
    };
    const fa = new Firearms(w);
    const step = () => {
      vm.fixedUpdate(1 / 60, false);
      fa.fixedUpdate(1 / 60);
      vm.update(1 / 60, { lookX: 0, lookY: 0, stepPhase: 0, speed: 0, sprinting: false, flashlightOn: false });
    };
    vm.equip('rifle_ak');
    for (let i = 0; i < 120; i++) step();

    // Case A: Running with FULL rig (4 mags) -> reload succeeds & drops old 5-rd mag to ground!
    ctrl.sprinting = true;
    pressed.add('reload');
    step();
    const actA = fa.state?.action as string | undefined;
    assert(actA === 'reload', `Running reload with rig mags should start reload (got ${actA})`);
    for (let i = 0; i < 200; i++) step();
    const magAfterA = fa.state?.inst.mag as number | undefined;
    assert(magAfterA === 30, `Loaded fresh 30-rd rig mag (got ${magAfterA})`);
    assert(dropped.length === 1 && dropped[0].id === 'mag_ak' && dropped[0].magAmmo === 5, `Old 5-rd mag should drop to ground (dropped=${JSON.stringify(dropped)})`);
    assert(containers.looseRefs.length === 1 && containers.looseRefs[0].type === 'droppedItem', 'Dropped mag must exist as pickable ground container');

    // Case B: Running with NO mag in rig (only mag in backpack) -> refused!
    for (const s of [...inv.stacks]) if (s.id === 'mag_ak') inv.removeByUid(ensureStackUid(s), 1);
    if (fa.state) fa.state.inst.mag = 3;
    inv.add('mag_ak', 1, 0, undefined, undefined, { magAmmo: 19, bagZone: 'pack' });
    pressed.add('reload');
    step();
    const actB = fa.state?.action as string | undefined;
    assert(actB === 'idle', `Running reload with ONLY backpack mag must be refused (got ${actB})`);

    // Case C: Standing still with backpack mag -> succeeds at reduced speed (~0.72x)
    ctrl.sprinting = false;
    pressed.add('reload');
    step();
    const actC = fa.state?.action as string | undefined;
    const speedC = fa.state?.speed ?? 1;
    assert(actC === 'reload' && speedC < 0.8, `Standing backpack reload should proceed slower (action=${actC}, speed=${speedC})`);
    for (let i = 0; i < 240; i++) step();
    const magAfterC = fa.state?.inst.mag as number | undefined;
    assert(magAfterC === 19, `Standing backpack reload should load exact 19 rounds (got ${magAfterC})`);
  }

  // 3D icons & plate icons exist cleanly
  {
    const requiredIcons = [
      'mag_ak',
      'mag_m4',
      'mag_g17',
      'mag_m1911',
      'mod_ext_mag_ak',
      'mod_ext_mag_m4',
      'mod_ext_mag_g17',
      'plateSteel',
      'plateCeramic',
      'plateComposite',
      'plateBroken',
    ] as const;
    for (const id of requiredIcons) {
      assert(RENDERED_ITEM_ICONS.includes(id), `RENDERED_ITEM_ICONS missing ${id}`);
      const p = path.resolve('public/icons/items', `${id}.png`);
      assert(fs.existsSync(p) && fs.statSync(p).size > 200, `Missing or tiny rendered PNG icon: ${p}`);
      assert(isMagItem(id) || isPlateItem(id), `Unexpected test item id ${id}`);
    }
  }
  console.log('ok   Block 9: non-stacking mags, 4-mag rig, running/pack reload, ground drop, packing & 3D icons verified');

  console.log('[p1bTest] ALL WAVE 2B (BLOCKS 8-9) CHECKS PASSED.');
  return 0;
}
