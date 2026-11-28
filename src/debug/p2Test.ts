import './domStub';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import { PerspectiveCamera, Scene, Vector3 } from 'three';
import { ensureStackUid, isFlashlightItem, ITEMS } from '../data/items';
import type { GameContext } from '../GameContext';
import { Player } from '../player/Player';
import { QUALITY_PRESETS } from '../render/QualityPresets';
import { craft, RECIPES, type CraftWorld } from '../systems/Crafting';
import { Bandits, type BanditWorld } from '../systems/Bandits';
import { ZombieSim } from '../systems/zombies';
import { Inventory } from '../systems/Inventory';
import { RENDERED_ITEM_ICONS } from '../ui/renderedIcons';
import { isFlashlightMod, MOD_FITS } from '../weapons/guns';
import { GunFx } from '../weapons/GunFx';
import { CollisionWorld } from '../world/CollisionWorld';
import { FLOOR_H } from '../world/gen/highrise';
import { WindowPanes, type WindowPaneSpot } from '../world/WindowPanes';
import { GLB_WORLD_SPECS, type GlbModelId, LOD1_WORLD_MODELS, lodSwitchDistOf } from '../world/worldModels';
import { loadCharactersNode } from './nodeCharacters';

const proc = (globalThis as unknown as { process: { getBuiltinModule(m: string): unknown } }).process;
const fs = proc.getBuiltinModule('node:fs') as {
  existsSync(p: string): boolean;
  statSync(p: string): { size: number };
};
const path = proc.getBuiltinModule('node:path') as { resolve(...a: string[]): string };

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function approx(a: number, b: number, eps = 1e-4): boolean {
  return Math.abs(a - b) <= eps;
}

async function countGlbTris(io: NodeIO, filePath: string): Promise<number> {
  const doc = await io.read(filePath);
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

export async function main(): Promise<number> {
  await MeshoptDecoder.ready;
  await loadCharactersNode();

  // ── Block 10: Flashlight Item, Battery State, DIY Rail Light & Disassembly ──
  {
    assert(ITEMS.flashlight.stack === 1 && isFlashlightItem('flashlight'), 'flashlight must be non-stacking item');
    assert(isFlashlightMod('mod_flashlight') && isFlashlightMod('mod_flashlight_diy'), 'isFlashlightMod must recognize both rail lights');

    const inv = new Inventory(50);
    assert(inv.activeLightStatus().hasAny === false, 'Empty inventory must report no flashlight');
    const noBat = inv.rechargeFlashlight(1);
    assert(!noBat.ok && noBat.reason === 'no_flashlight', 'Recharging without any flashlight must refuse cleanly');

    // Two flashlights remain distinct with independent battery levels
    inv.add('flashlight', 1, 0, undefined, undefined, { battery: 0.35 });
    inv.add('flashlight', 1, 0, undefined, undefined, { battery: 0.8 });
    assert(inv.stacks.filter((s) => s.id === 'flashlight').length === 2, 'Flashlights must not stack');
    assert(inv.hasHandheldFlashlight(), 'hasHandheldFlashlight must be true');
    assert(approx(inv.activeLightStatus().charge, 0.8), 'activeLightStatus must pick best handheld flashlight (0.8)');

    // Player setFlashlight blocks when no light exists
    const scene = new Scene();
    const cam = new PerspectiveCamera(75, 1, 0.08, 100);
    const cw = new CollisionWorld();
    const toasts: string[] = [];
    const ctx = {
      quality: { preset: QUALITY_PRESETS.low },
      events: { on: () => () => {} },
      hud: { toast: (m: string) => toasts.push(m) },
      input: { consumePressed: () => false, isHeld: () => false },
    } as unknown as GameContext;
    const emptyInv = new Inventory(20);
    const p = new Player(ctx, cam, scene, cw, new Vector3(0, 0, 0), 0);
    p.getLightStatus = () => emptyInv.activeLightStatus();
    p.setFlashlight(true);
    assert(p.flashlightOn === false && toasts.length > 0, 'Player.setFlashlight(true) without a flashlight must stay off & toast');

    // Draining active light decrements exact handheld stack
    const leftAfterDrain = inv.drainActiveLight(0.12);
    assert(approx(leftAfterDrain, 0.68), `Expected 0.68 after 0.12 drain, got ${leftAfterDrain}`);

    // Serialize/restore round-trip preserves exact battery & gun lightBattery
    const snap = inv.serialize();
    const inv2 = new Inventory(50);
    inv2.restore(snap);
    const bats = inv2.stacks.filter((s) => s.id === 'flashlight').map((s) => s.battery ?? -1).sort();
    assert(bats.length === 2 && approx(bats[0], 0.35) && approx(bats[1], 0.68), `Restored flashlight batteries mismatch: ${bats}`);

    // Craft diy_flashlight preserving exact charge & consuming tape
    const singleInv = new Inventory(50);
    singleInv.add('flashlight', 1, 0, undefined, undefined, { battery: 0.43 });
    singleInv.add('tape', 1);
    const diyRecipe = RECIPES.find((r) => r.id === 'diy_flashlight')!;
    const craftWorld: CraftWorld = { inventory: singleInv, nearFire: () => false, place: () => null, onXp: () => {} };
    const craftRes = craft(diyRecipe, craftWorld);
    assert(craftRes.ok, `diy_flashlight craft failed: ${craftRes.text}`);
    assert(singleInv.count('flashlight') === 0 && singleInv.count('tape') === 0, 'Craft must consume flashlight + tape');
    const diyStack = singleInv.stacks.find((s) => s.id === 'mod_flashlight_diy');
    assert(diyStack && approx(diyStack.battery ?? -1, 0.43), `DIY light must keep 0.43 battery (got ${diyStack?.battery})`);

    // Attach to all 6 rail weapons & verify Viewmodel underLight + lightBattery transfer
    const railGuns = ['pistol_g17', 'pistol_m1911', 'rifle_m4a1', 'rifle_ak', 'shotgun_pump', 'rifle_hunting'] as const;
    for (const gId of railGuns) {
      assert(MOD_FITS.mod_flashlight.includes(gId), `mod_flashlight must fit ${gId}`);
      assert(MOD_FITS.mod_flashlight_diy.includes(gId), `mod_flashlight_diy must fit ${gId}`);
    }
    singleInv.add('rifle_ak', 1);
    singleInv.equip('rifle_ak');
    assert(singleInv.attachMod('rifle_ak', 'mod_flashlight_diy', ensureStackUid(diyStack!)), 'Attach mod_flashlight_diy to AK');
    assert(approx(singleInv.gun('rifle_ak').lightBattery ?? -1, 0.43), 'Attached gun must hold 0.43 lightBattery');

    p.viewmodel.equip('rifle_ak');
    for (let i = 0; i < 60; i++) {
      p.viewmodel.fixedUpdate(1 / 60, false);
      p.viewmodel.update(1 / 60, { lookX: 0, lookY: 0, stepPhase: 0, speed: 0, sprinting: false, flashlightOn: false });
    }
    p.viewmodel.gunView.mods = [...singleInv.gun('rifle_ak').mods];
    assert(p.viewmodel.underLight === true && p.viewmodel.lightBlocked === false, 'Viewmodel.underLight must accept mod_flashlight_diy');

    const afterGunDrain = singleInv.drainActiveLight(0.1);
    assert(approx(afterGunDrain, 0.33), `Draining gun rail light failed: ${afterGunDrain}`);

    // Rail exclusivity swaps old light cleanly with preserved charge
    singleInv.add('mod_flashlight', 1, 0, undefined, undefined, { battery: 0.91 });
    assert(singleInv.attachMod('rifle_ak', 'mod_flashlight'), 'Attach factory mod_flashlight replacing DIY light');
    assert(approx(singleInv.gun('rifle_ak').lightBattery ?? -1, 0.91), 'Factory light charge must be 0.91 on gun');
    const swappedDiy = singleInv.stacks.find((s) => s.id === 'mod_flashlight_diy');
    assert(swappedDiy && approx(swappedDiy.battery ?? -1, 0.33), 'Swapped DIY light must return with 0.33 battery');

    p.viewmodel.gunView.mods = [...singleInv.gun('rifle_ak').mods];
    assert(p.viewmodel.underLight === true && p.viewmodel.lightBlocked === false, 'Viewmodel.underLight must accept mod_flashlight');

    // Disassemble DIY light recovers flashlight preserving 0.33 battery & never returns tape
    const unmakeRecipe = RECIPES.find((r) => r.id === 'unmake_diy_flashlight')!;
    const unmakeRes = craft(unmakeRecipe, craftWorld);
    assert(unmakeRes.ok, `unmake_diy_flashlight failed: ${unmakeRes.text}`);
    assert(singleInv.count('mod_flashlight_diy') === 0 && singleInv.count('tape') === 0, 'Disassembly must remove DIY light & lose tape');
    const backTorch = singleInv.stacks.find((s) => s.id === 'flashlight');
    assert(backTorch && approx(backTorch.battery ?? -1, 0.33), 'Recovered flashlight must preserve exact 0.33 charge');

    // Rechargeable with batteries item
    const rc = singleInv.rechargeFlashlight(1, { uid: ensureStackUid(backTorch!) });
    assert(rc.ok && approx(backTorch!.battery ?? 0, 1.0), 'Battery must recharge targeted flashlight to 100%');

    // Icons generated cleanly
    for (const id of ['flashlight', 'mod_flashlight_diy'] as const) {
      assert(RENDERED_ITEM_ICONS.includes(id), `RENDERED_ITEM_ICONS missing ${id}`);
      const iconPath = path.resolve('public/icons/items', `${id}.png`);
      assert(fs.existsSync(iconPath) && fs.statSync(iconPath).size > 500, `Missing/tiny PNG icon: ${iconPath}`);
    }
  }
  console.log('ok   Block 10: flashlight item, per-item battery, DIY craft/disassembly, 6 rail weapons & icons verified');

  // ── Block 11: Catastrophe LOD1s, Polygon Budgets, WindowPanes O(cracked), GunFx & Bandits ──
  {
    const io = new NodeIO()
      .registerExtensions(ALL_EXTENSIONS)
      .registerDependencies({ 'meshopt.decoder': MeshoptDecoder });

    const catIds = (Object.keys(GLB_WORLD_SPECS) as GlbModelId[]).filter(
      (id) => 'dir' in GLB_WORLD_SPECS[id] && GLB_WORLD_SPECS[id].dir === 'catastrophe',
    );
    assert(catIds.length === 20, `Expected 20 catastrophe specs, got ${catIds.length}`);
    for (const id of catIds) {
      assert(LOD1_WORLD_MODELS.has(id), `LOD1_WORLD_MODELS missing catastrophe asset ${id}`);
      const lodPath = path.resolve('public/models/catastrophe/lod', GLB_WORLD_SPECS[id].file);
      assert(fs.existsSync(lodPath) && fs.statSync(lodPath).size > 1000, `Missing catastrophe LOD1 GLB: ${lodPath}`);
    }

    const fe0 = await countGlbTris(io, path.resolve('public/models/world/fire_escape_smart_top.glb'));
    const fe1 = await countGlbTris(io, path.resolve('public/models/world/lod/fire_escape_smart_top.glb'));
    const rw0 = await countGlbTris(io, path.resolve('public/models/catastrophe/razor_wire_coil.glb'));
    const rw1 = await countGlbTris(io, path.resolve('public/models/catastrophe/lod/razor_wire_coil.glb'));
    assert(fe0 <= 3200 && fe1 <= 600, `fire_escape_smart_top out of budget: LOD0=${fe0}, LOD1=${fe1}`);
    assert(rw0 <= 2000 && rw1 <= 500, `razor_wire_coil out of budget: LOD0=${rw0}, LOD1=${rw1}`);
    assert(lodSwitchDistOf('fire_escape_smart_top') <= 14, 'fire_escape_smart_top switch dist must be <= 14m');

    // WindowPanes O(cracked) scan speed & functionality check
    const wpScene = new Scene();
    const wpWorld = new CollisionWorld();
    const wp = new WindowPanes(wpScene, wpWorld);
    const spots: WindowPaneSpot[] = [];
    for (let i = 0; i < 2000; i++) {
      spots.push({ cx: i * 2, cy: 1.5, cz: 20, sx: 1.0, sy: 1.5, sz: 0.08 });
    }
    wp.addChunk(1, spots);
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) wp.shatterCrackedNear(0, 1.0, 0, 0.35);
    const dtScan = performance.now() - t0;
    assert(dtScan < 10, `1000 shatterCrackedNear calls on 2000 intact panes took ${dtScan.toFixed(2)}ms (>=10ms)`);

    // Crack one pane via hit -> body near -> must shatter cleanly via crackedSet
    const hit = wpWorld.rayHitDetail(0, 1.5, 19, 0, 0, 1, 5, false);
    assert(hit?.glass && wp.bulletHit(hit.owner)?.newlyCracked, 'Pane must enter Stage 1 cracked');
    const broken = wp.shatterCrackedNear(0, 1.0, 20, 0.45);
    assert(broken.length === 1, 'Cracked pane must shatter via crackedSet on player overlap');
    wp.dispose();

    // GunFx idle update skips matrix uploads
    const fxScene = new Scene();
    const fx = new GunFx(fxScene);
    const caseAttr = (fx as unknown as { caseMesh: { instanceMatrix: { version: number } } }).caseMesh.instanceMatrix;
    const magAttr = (fx as unknown as { magMesh: { instanceMatrix: { version: number } } }).magMesh.instanceMatrix;
    const cVer0 = caseAttr.version;
    const mVer0 = magAttr.version;
    for (let i = 0; i < 60; i++) fx.update(1 / 60);
    assert(caseAttr.version === cVer0 && magAttr.version === mVer0, 'GunFx.update idle must not upload case/mag matrices');
    fx.dispose();

    // Bandits synchronous visual fallback even when scavs roll outfitMechanic
    const bScene = new Scene();
    const bWorld = new CollisionWorld();
    const zombies = new ZombieSim(
      { groundY: () => 0, resolveCircle: (p, r) => bWorld.resolveCircle(p, r), rayHit: () => -1 },
      0,
    );
    const bw: BanditWorld = {
      scene: bScene,
      groundY: (_x, _z, y = 0) => Math.max(0, Math.floor((y + 0.1) / FLOOR_H) * FLOOR_H),
      resolveCircle: (p, r) => bWorld.resolveCircle(p, r),
      rayHit: (ox, oy, oz, dx, dy, dz, max) => bWorld.rayHit(ox, oy, oz, dx, dy, dz, max),
      rayHitDetail: (ox, oy, oz, dx, dy, dz, max) => bWorld.rayHitDetail(ox, oy, oz, dx, dy, dz, max),
      boxesNear: (x, z, r, out) => bWorld.boxesNear(x, z, r, (b) => out.push(b)),
      buildingsNear: () => [],
      onBreakGlass: () => {},
      addRagdoll: () => {},
      removeRagdoll: () => {},
      zombies,
      noise: () => {},
      hurtPlayer: () => {},
      placeAt: () => 'street',
    };
    const bandits = new Bandits(bw);
    const spawner = bandits as unknown as {
      spawnBot(x: number, y: number, z: number, f: string, k: string, w: string, g: boolean): { visual: unknown };
    };
    for (let i = 0; i < 16; i++) {
      const bot = spawner.spawnBot(i * 2, 0, 0, 'scavs', 'street', 'rifle_ak', true);
      assert(bot.visual !== null, `Scav bot #${i} spawned with null visual (flake regression)`);
    }
    bandits.dispose();
  }
  console.log('ok   Block 11: 20 catastrophe LOD1s, tri budgets, WindowPanes O(cracked), GunFx idle skip & Bandits sync visuals verified');

  console.log('[p2Test] ALL WAVE 3 (BLOCKS 10-11) CHECKS PASSED.');
  return 0;
}
