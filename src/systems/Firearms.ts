import { type Object3D, Quaternion, type Scene, Vector3 } from 'three';
import { type BulletHit, type EchoPlace, type GunMech, type GunSound, sfx, type StepSurface } from '../audio/Sound';
import { tr } from '../core/i18n';
import { ensureStackUid, type ItemId, type ItemStack, magCaliberOf, magCapacityOf, magFitsGun, isMagItem } from '../data/items';
import type { InputManager } from '../input/InputManager';
import type { Player } from '../player/Player';
import type { Particles } from '../render/Particles';
import type { Surface } from '../render/look/surfaces';
import { GunFx } from '../weapons/GunFx';
import { type AmmoId, capacityOf, damageOf, falloff, GUNS, type GunId, isGun, isMod, MODS, noiseOf } from '../weapons/guns';
import { type AmmoSource, type GunEvent, type GunInput, GunState } from '../weapons/gunState';
import type { Inventory } from './Inventory';
import { applyZonalArmor, type HitZone } from './Armor';
import type { Bandit, BanditHit, FactionId } from './Bandits';
import type { HitResult, ZombieSim } from './zombies';
import type { RayHitDetail } from '../world/CollisionWorld';
import type { DoorBulletResult } from '../world/Doors';

export interface BlastSpec {
  radius: number;
  damage: number;
  impulse: number;
  noise: number;
  selfDamage?: number;
  shrapnel?: number;
}

/**
 * Firearms in the world (CLAUDE.md «Огнестрельное оружие»): the gun in hand's logic (weapons/gunState) on the
 * player's input, its shots as rays from the eye with the gun's spread (wide from the hip, tight in the
 * sights, wider on the move; the class's handling narrows it and the recoil), the nearest zombie or wall
 * on each ray takes it (the head double, a leg slows; dust, scraps of cloth, sparks — no blood), the noise
 * the zombies and hordes come to, the RPG's rocket and its blast, the butt strike. The viewmodel animates
 * (gunView), GunFx leaves the flash, the cases and the magazines, the HUD shows the rounds.
 */

export interface FirearmsWorld {
  input: InputManager;
  player: Player;
  inventory: Inventory;
  zombies: ZombieSim;
  particles: Particles;
  /** The world scene (cases, magazines, the flash's light). */
  scene: Scene;
  toast(text: string, ms: number): void;
  /** The world camera (the arms' space is its own). */
  camera: Object3D;
  rayHit(o: Vector3, d: Vector3, max: number): number;
  rayHitDetail?(o: Vector3, d: Vector3, max: number, ignoreGlass?: boolean): RayHitDetail | null;
  doorBullet?(owner: number, dmg: number): DoorBulletResult | null;
  doorsBlast?(at: Vector3, radius: number, dmg: number): { brokenGlassAt: Vector3[] };
  surface(o: Vector3, d: Vector3, dist: number): Surface | null;
  /** A noise zombies and hordes hear, m. */
  noise(x: number, y: number, z: number, r: number): void;
  /** Where the floor is under a point. */
  groundY(x: number, y: number, z: number): number;
  /** The player hurt by their own blast or bullet ricochet (hp of 100). */
  hurtSelf(hp: number, cause?: 'blast' | 'ricochet'): void;
  /** A blast sets the cars within r on fire. */
  igniteCars(x: number, y: number, z: number, r: number): void;
  /** A bullet on a car: its alarm may go off. */
  carHit(x: number, y: number, z: number): void;
  /** Glass pane struck by bullet or melee: plays 3D shatter + settle and spawns floor shard zones. */
  onBreakGlass?(at: Vector3, dir: Vector3): void;
  /** Building window glass struck by bullet (Stage 1 crack + outward shards while bullet penetrates). */
  onWindowBullet?(owner: number, at: Vector3, dir: Vector3, nx: number, ny: number, nz: number): boolean;
  /** Building window glass shattered directly by melee/blast (Stage 2 clean removal + shards). */
  onWindowShatter?(owner: number, dir: Vector3): boolean;
  /** Vehicle hit callback returning `'glass'` (already handled), `'metal'`, or `'miss'` (grazed OBB corner), else null. */
  onVehicleBulletHit?(o: Vector3, d: Vector3, dist: number, at: Vector3, playSound: boolean): 'glass' | 'metal' | 'miss' | null;
  /** Non-vehicle solid world impact hook (e.g. shootable explosive fuel barrels). */
  onWorldBulletImpact?(at: Vector3): void;
  /** The class's handling of firearms (1 none, 1.3 military, 1.5 SWAT). */
  handling(): number;
  /** Indoors / an alley / a street (the echo). */
  place(): EchoPlace;
  /** Surface under the shooter's feet for shell casing drop sound. */
  surfaceAt?(): StepSurface;
  /** A zombie or bandit hit (skills, kills count). */
  onHit?(killed: boolean, head: boolean, target?: 'zombie' | 'bandit', faction?: FactionId): void;
  /** Fired as soon as the player begins a reload sequence so nearby bots can push. */
  onReloadStart?(): void;
  /** Drops an item stack onto the ground (e.g. spent magazine during full-rig running reload). */
  onDropWorldItem?(stack: ItemStack, pos: Vector3): void;
  /** Hostile survivor bots. */
  bandits?: {
    hitTest(o: Vector3, d: Vector3, max: number, slack?: number): BanditHit | null;
    hit(
      bot: Bandit,
      dmg: number,
      fromX: number,
      fromZ: number,
      head: boolean,
      zone?: HitZone,
      attackerKind?: 'player' | 'bot',
      attackerId?: number | null,
      ballistics?: { caliber?: AmmoId; angleDeg?: number },
    ): boolean;
    blastDamage?(at: Vector3, radius: number, maxDmg: number): FactionId[] | void;
  };
}

/** What the HUD shows of the gun in hand. */
export interface GunHudState {
  id: GunId;
  name: string;
  mag: number;
  chamber: boolean;
  capacity: number;
  reserve: number;
  mode: string;
  busy: boolean;
  reloadK: number;
  reloading: boolean;
  jammed: boolean;
  ads: boolean;
  /** Seconds left for the Tarkov-style mag-check readout beside the white silhouette. */
  magCheckLeft: number;
  /** Seconds left for chamber-check popup readout & its captured status. */
  chamberCheckLeft?: number;
  chamberCheckStatus?: 'loaded' | 'empty' | 'jammed' | null;
  /** Seconds left for fire-mode indicator toast after switching fire mode. */
  modeSwitchLeft?: number;
  /** Crosshair spread now (deg), the kind of crosshair. */
  spread: number;
  crosshair: 'cross' | 'circle' | 'none';
}

const SOUND: Record<GunId, GunSound> = {
  pistol_g17: 'pistol',
  pistol_m1911: 'pistol45',
  shotgun_pump: 'shotgun',
  rifle_m4a1: 'rifle',
  rifle_ak: 'ak',
  rifle_hunting: 'hunting',
  launcher_rpg: 'rpg',
};
const BULLET: Partial<Record<Surface, BulletHit>> = {
  wood: 'wood',
  roof: 'wood',
  foliage: 'soft',
  metal: 'metal',
  trim: 'metal',
  lamp: 'metal',
  carPaint: 'car',
  busPaint: 'car',
  glass: 'glass',
  windowGlass: 'glass',
  carGlass: 'glass',
  rubber: 'soft',
  ground: 'soft',
};
/** The butt strike: reach, damage. */
const BASH = { reach: 1.5, damage: [12, 18] as const };
const ROCKET = { speed: 55, gravity: 2.5, life: 4 };

const _o = new Vector3();
const _d = new Vector3();
const _r = new Vector3();
const _u = new Vector3();
const _p = new Vector3();
const _p2 = new Vector3();
const _rayO = new Vector3();
const _origO = new Vector3();
const _shpD = new Vector3();
const _n = new Vector3();
const _ricO = new Vector3();
const _ricD = new Vector3();
const _ricN = new Vector3();
const _ricEnd = new Vector3();
const _ricPerp1 = new Vector3();
const _ricPerp2 = new Vector3();
const _ricHitPt = new Vector3();
const _q = new Quaternion();

interface Rocket {
  pos: Vector3;
  vel: Vector3;
  t: number;
}

export class Firearms {
  readonly fx: GunFx;
  /** The logic of the gun in hand (a new one each time it is drawn: its rounds stay in the inventory). */
  state: GunState | null = null;
  private current: GunId | null = null;
  /** R held: a long press inspects. */
  private reloadHeld = -1;
  private inspectFromHold = false;
  private smokeT = 0;
  private prevAds = false;
  private readonly pendingCasings: { t: number; shell: boolean }[] = [];
  private rockets: Rocket[] = [];
  /** The burst's climb on the view this pull. */
  private climb = 0;
  /** Seconds since the last shot (the HUD fades out 3 s after). */
  sinceUse = 99;
  /** Seconds left for Tarkov-style mag-check overlay below crosshair. */
  magCheckT = 0;
  /** Anti-spam cooldown (seconds) for manual mag check (T / Alt+T / touch). */
  private magCheckCooldown = 0;
  /** Seconds left for chamber-check overlay & its inspected result. */
  chamberCheckT = 0;
  private chamberCheckCooldown = 0;
  private chamberCheckStatus: 'loaded' | 'empty' | 'jammed' | null = null;
  /** Seconds left for fire-mode toast after toggling fire mode. */
  private modeSwitchT = 0;
  /** The noise of the last shot (the HUD's wave), m, and how long ago. */
  lastNoise = 0;
  /** A hit to show: 'body' | 'head', fresh. */
  hitMark: 'body' | 'head' | null = null;
  /** Hit-marker age. */
  hitMarkT = 9;
  /** Distance to a wall straight ahead (the gun goes up and back near it), m. */
  wallDist = 99;
  private shotTotalPellets = 1;
  private shotHitSounds = 0;
  private shotSurfaceLookups = 0;
  private shotLastSurface: Surface | null = null;
  private shotHitMarked = false;
  private shotRicochets = 0;
  private pendingMagSwap: {
    gunId: GunId;
    useUid: string;
    useId: ItemId;
    useAmmo: number;
    oldMagId: ItemId;
    oldAmmo: number;
    running: boolean;
    dropOldToGround: boolean;
  } | null = null;

  constructor(private readonly w: FirearmsWorld) {
    this.fx = new GunFx(w.scene);
    this.fx.groundY = w.groundY;
  }

  private finalizeMagSwap(id: GunId): number | null {
    const sw = this.pendingMagSwap;
    if (!sw || sw.gunId !== id) return null;
    this.pendingMagSwap = null;
    const inv = this.w.inventory;
    if (inv.removeByUid(sw.useUid, 1) === 0) return 0;

    const g = GUNS[id];
    const extMod = isMod(sw.useId) && MODS[sw.useId].slot === 'mag' ? sw.useId : null;
    const inst = inv.gun(id);
    const prevExt = inst.mods.find((m) => MODS[m].slot === 'mag');
    if (extMod && prevExt !== extMod) {
      inst.mods = inst.mods.filter((m) => MODS[m].slot !== 'mag');
      inst.mods.push(extMod);
      inv.version++;
    } else if (!extMod && prevExt) {
      inst.mods = inst.mods.filter((m) => MODS[m].slot !== 'mag');
      inv.version++;
    }

    const cal = magCaliberOf(sw.oldMagId) ?? g.caliber;
    const oldStack: ItemStack = { id: sw.oldMagId, count: 1, dirt: 0, magAmmo: sw.oldAmmo, magCaliber: cal };
    ensureStackUid(oldStack);
    if (sw.dropOldToGround && this.w.onDropWorldItem) {
      const pos = this.w.player.controller?.position ?? this.w.camera.getWorldPosition(_o);
      this.w.onDropWorldItem(oldStack, pos);
      if (sw.oldAmmo > 0) this.dropMag(id);
    } else {
      const part = inv.partitionCarried();
      const targetZone = !sw.running && part.rigFree < 2 ? 'pack' : part.rigFree >= 2 ? 'rig' : 'pack';
      const stored = inv.add(sw.oldMagId, 1, 0, undefined, undefined, { magAmmo: sw.oldAmmo, magCaliber: cal, bagZone: targetZone });
      if (stored === 0 && this.w.onDropWorldItem) {
        const pos = this.w.player.controller?.position ?? this.w.camera.getWorldPosition(_o);
        this.w.onDropWorldItem(oldStack, pos);
      }
    }
    return sw.useAmmo;
  }

  private ammo(id: GunId): AmmoSource {
    const inv = this.w.inventory;
    const g = GUNS[id];
    return {
      count: (a) => (this.pendingMagSwap?.gunId === id ? Math.max(1, this.pendingMagSwap.useAmmo) : inv.count(a)),
      take: (a, n) => {
        const swapped = this.finalizeMagSwap(id);
        return swapped !== null ? swapped : inv.remove(a, n);
      },
      give: (a, n) => {
        if (this.pendingMagSwap?.gunId === id) return;
        if (n > 0) inv.add(a, n);
      },
      spareMags: () => (this.pendingMagSwap?.gunId === id ? 1 : g.mag ? inv.count(g.mag) : 0),
      takeMag: () => (this.pendingMagSwap?.gunId === id ? true : g.mag ? inv.remove(g.mag, 1) > 0 : false),
    };
  }

  /** The gun in hand now (the viewmodel has switched to it). */
  get gun(): GunId | null {
    return this.current;
  }

  fixedUpdate(dt: number): void {
    const { input, inventory: inv, player } = this.w;
    const vm = player.viewmodel;
    const hand = inv.hand;
    this.sinceUse += dt;
    this.magCheckT = Math.max(0, this.magCheckT - dt);
    this.magCheckCooldown = Math.max(0, this.magCheckCooldown - dt);
    this.chamberCheckT = Math.max(0, this.chamberCheckT - dt);
    this.chamberCheckCooldown = Math.max(0, this.chamberCheckCooldown - dt);
    this.modeSwitchT = Math.max(0, this.modeSwitchT - dt);
    this.hitMarkT += dt;
    for (let i = this.pendingCasings.length - 1; i >= 0; i--) {
      this.pendingCasings[i].t -= dt;
      if (this.pendingCasings[i].t <= 0) {
        const c = this.pendingCasings[i];
        this.pendingCasings.splice(i, 1);
        const pos = this.w.player.controller?.position ?? this.w.camera.getWorldPosition(_o);
        sfx.casing({ x: pos.x, y: pos.y + 0.05, z: pos.z }, c.shell, this.w.surfaceAt?.() ?? 'asphalt');
      }
    }
    this.updateRockets(dt);
    // The gun in the hands is the one the viewmodel shows (after the switch).
    const id = isGun(hand) && vm.gun === hand ? hand : null;
    if (id !== this.current || (id && this.state && inv.gun(id) !== this.state.inst)) {
      this.pendingMagSwap = null;
      this.current = id;
      this.climb = 0;
      if (id) {
        const inst = inv.gun(id);
        inst.wear = inv.handWear;
        this.state = new GunState(id, inst, this.ammo(id));
        this.state.speed = 1 + (this.w.handling() - 1) * 0.4;
        this.sinceUse = 0;
        this.magCheckT = 0;
        this.chamberCheckT = 0;
        this.chamberCheckStatus = null;
        this.modeSwitchT = 0;
        sfx.gunMech('draw');
      } else this.state = null;
    }
    const gs = this.state;
    if (!id || !gs) {
      vm.gunView.wall = 0;
      vm.gunView.wallDist = 99;
      vm.gunView.ads = false;
      // Keep the gun's state shown to the viewmodel during the switch away.
      input.consumePressed('reload');
      input.consumePressed('inspect');
      input.consumePressed('checkAmmo');
      input.consumePressed('checkChamber');
      input.consumePressed('fireMode');
      input.consumePressed('bash');
      return;
    }
    const g = GUNS[id];
    const c = player.controller;
    // A wall straight ahead: compute live eye when controller has position (avoids 1-frame crouch lag), fallback to camera in unit tests.
    if (c.position && typeof c.eyeHeight === 'function') {
      _o.set(c.position.x, c.position.y + c.eyeHeight(1), c.position.z);
      const cp = Math.cos(c.pitch);
      _d.set(-Math.sin(c.yaw) * cp, Math.sin(c.pitch), -Math.cos(c.yaw) * cp);
    } else {
      this.w.camera.getWorldPosition(_o);
      this.w.camera.getWorldDirection(_d);
    }
    const hit = this.w.rayHit(_o, _d, 2);
    this.wallDist = hit < 0 ? 99 : hit;
    const reachOut = g.cls === 'pistol' ? 0.62 : g.cls === 'launcher' ? 0.55 : 0.85;
    vm.gunView.wall = Math.max(0, Math.min(1, (reachOut + 0.15 - this.wallDist) / 0.45));
    vm.gunView.wallDist = this.wallDist;
    // R: a tap reloads, held inspects. T / Alt+T / touch checks magazine; Shift+T checks chamber.
    let reload = false;
    let inspect = input.consumePressed('inspect');
    const busy = player.busy || vm.switching;
    const wantCheckMag = input.consumePressed('checkAmmo');
    const wantCheckChamber = input.consumePressed('checkChamber');
    const checkMag = wantCheckMag && this.magCheckCooldown <= 0 && !busy && !gs.busy;
    if (checkMag) this.magCheckCooldown = 1.5;
    const checkChamber = wantCheckChamber && this.chamberCheckCooldown <= 0 && !busy && !gs.busy;
    if (checkChamber) this.chamberCheckCooldown = 1.2;
    if (input.consumePressed('reload')) {
      this.reloadHeld = 0;
      this.inspectFromHold = false;
    }
    if (this.reloadHeld >= 0) {
      if (input.isHeld('reload')) {
        this.reloadHeld += dt;
        if (this.reloadHeld > 0.45 && !this.inspectFromHold) {
          this.inspectFromHold = true;
          inspect = true;
        }
      } else {
        if (!this.inspectFromHold) reload = true;
        this.reloadHeld = -1;
      }
    }
    if (gs.action === 'idle' && this.pendingMagSwap) {
      gs.speed = 1 + (this.w.handling() - 1) * 0.4;
      this.pendingMagSwap = null;
    }

    if (reload && !busy && gs.action === 'idle' && !gs.inst.jammed && g.feed === 'mag') {
      const running = Boolean(c.sprinting || (typeof c.speed === 'number' && c.speed > 2.8));
      const part = inv.partitionCarried();
      const compatRig = part.rigStacks
        .filter((s) => magFitsGun(s.id, id) && (s.magAmmo ?? 0) > 0)
        .sort((a, b) => (b.magAmmo ?? 0) - (a.magAmmo ?? 0));
      const compatPack = part.packStacks
        .filter((s) => magFitsGun(s.id, id) && (s.magAmmo ?? 0) > 0)
        .sort((a, b) => (b.magAmmo ?? 0) - (a.magAmmo ?? 0));
      const allCompat = inv.stacks.filter((s) => magFitsGun(s.id, id) && (s.magAmmo ?? 0) > 0);
      const rigMagCount = part.rigStacks.filter((s) => isMagItem(s.id)).length;
      const baseSpeed = 1 + (this.w.handling() - 1) * 0.4;
      const oldMagId: ItemId = (gs.inst.mods.find((m) => MODS[m].slot === 'mag') as ItemId | undefined) ?? g.mag!;

      if (running) {
        if (compatRig.length === 0) {
          this.w.toast(tr('На бегу перезарядка только из разгрузки!', 'Running reload requires a mag in your tactical rig!'), 1300);
          reload = false;
        } else {
          const best = compatRig[0];
          this.pendingMagSwap = {
            gunId: id,
            useUid: best.uid!,
            useId: best.id,
            useAmmo: best.magAmmo ?? magCapacityOf(best.id),
            oldMagId,
            oldAmmo: gs.inst.mag,
            running: true,
            dropOldToGround: rigMagCount >= 4 || part.rigFree < 2,
          };
          gs.speed = baseSpeed;
        }
      } else if (compatRig.length > 0) {
        const best = compatRig[0];
        this.pendingMagSwap = {
          gunId: id,
          useUid: best.uid!,
          useId: best.id,
          useAmmo: best.magAmmo ?? magCapacityOf(best.id),
          oldMagId,
          oldAmmo: gs.inst.mag,
          running: false,
          dropOldToGround: false,
        };
        gs.speed = baseSpeed;
      } else if (compatPack.length > 0 || allCompat.length > 0) {
        const best = compatPack[0] ?? allCompat[0];
        this.pendingMagSwap = {
          gunId: id,
          useUid: best.uid!,
          useId: best.id,
          useAmmo: best.magAmmo ?? magCapacityOf(best.id),
          oldMagId,
          oldAmmo: gs.inst.mag,
          running: false,
          dropOldToGround: false,
        };
        gs.speed = baseSpeed * 0.72;
      } else {
        this.pendingMagSwap = null;
        gs.speed = baseSpeed;
      }
    }

    const pulled = input.consumePressed('attack');
    const trigger = input.isHeld('attack');
    const minWall = g.cls === 'pistol' ? 0.52 : 0.72;
    const canFire = !busy && !c.sprinting && vm.gunView.wall < 0.5 && this.wallDist > minWall;
    const inp: GunInput = {
      trigger: trigger && canFire,
      pulled: pulled && !busy,
      reload: reload && !busy,
      mode: input.consumePressed('fireMode') && !busy,
      inspect: inspect && !busy,
      checkMag: checkMag && !busy,
      checkChamber: checkChamber && !busy,
      bash: input.consumePressed('bash') && !busy && vm.gunView.wall < 0.5,
      canFire,
    };
    const events = gs.update(dt, inp);
    for (const e of events) this.event(id, gs, e);
    if (!trigger) this.climb = Math.max(0, this.climb - dt * 2);
    inv.handWear = gs.inst.wear;
    // The viewmodel's view of it.
    const gv = vm.gunView;
    gv.action = gs.action;
    gv.t = gs.t;
    gv.duration = gs.duration;
    gv.open = gs.open;
    gv.chamber = gs.inst.chamber;
    gv.mag = gs.inst.mag;
    gv.capacity = capacityOf(id, gs.inst.mods);
    gv.mods = gs.inst.mods;
    gv.ads = input.isHeld('aim');
    if (gv.ads && !this.prevAds && !busy && !c.sprinting) sfx.ads(g.cls === 'pistol');
    this.prevAds = gv.ads;
    player.zoom = g.zoom;
    if (gv.ads || trigger || gs.busy) this.sinceUse = Math.min(this.sinceUse, 0.5);
    // Compact wispy gunsmoke forward of the muzzle after sustained fire (never blocking ADS sight picture).
    if (this.smokeT > 0) {
      this.smokeT -= dt;
      if (Math.random() < dt * 8) {
        this.muzzleWorld(_p);
        this.w.camera.getWorldDirection(_d);
        _p.addScaledVector(_d, 0.42);
        if (gv.ads) _p.y -= 0.05;
        this.w.particles.muzzleSmoke(_p.x, _p.y, _p.z, _d.x, _d.y, _d.z);
      }
    }
  }

  /** A shot went off (the HUD's noise wave). */
  onShot?: (noise: number) => void;


  render(gameDt: number): void {
    this.fx.update(gameDt);
    // The flash sprite rides on the muzzle of the gun in hand, and is cleared whenever no unsuppressed gun is active.
    const gm = this.w.player.viewmodel.gunModel;
    const f = this.fx.flash;
    if (!gm) {
      this.fx.clearMuzzleFlash();
      return;
    }
    if (f.parent !== gm.root) gm.root.add(f);
    gm.muzzle(f.position).z -= 0.03;
    if (this.w.player.viewmodel.gunView.mods.includes('mod_suppressor')) {
      this.fx.clearMuzzleFlash();
    }
  }

  /** The HUD's view of the gun in hand, or null. */
  hud(): GunHudState | null {
    const id = this.current;
    const gs = this.state;
    if (!id || !gs) return null;
    const g = GUNS[id];
    const inst = gs.inst;
    const vm = this.w.player.viewmodel;
    return {
      id,
      name: g.name,
      mag: inst.mag + (inst.chamber ? 1 : 0),
      chamber: inst.chamber,
      capacity: capacityOf(id, inst.mods),
      reserve: this.w.inventory.count(g.caliber),
      mode:
        g.modes.length > 1
          ? inst.mode === 'auto'
            ? tr('АВТО', 'AUTO')
            : tr('ОДИН', 'SEMI')
          : g.action === 'pump'
            ? tr('ПОМПА', 'PUMP')
            : g.action === 'bolt'
              ? tr('ЗАТВОР', 'BOLT')
              : '',
      busy: gs.busy,
      reloadK: gs.duration > 0 ? gs.t / gs.duration : 0,
      reloading: gs.action === 'reload' || gs.action === 'reloadEmpty' || gs.action.startsWith('load') || gs.action === 'unjam',
      jammed: inst.jammed,
      ads: vm.ads > 0.6,
      magCheckLeft: Math.max(0, this.magCheckT),
      chamberCheckLeft: Math.max(0, this.chamberCheckT),
      chamberCheckStatus: this.chamberCheckStatus,
      modeSwitchLeft: Math.max(0, this.modeSwitchT),
      spread: this.spread(id),
      crosshair: g.cls === 'launcher' ? 'none' : g.pellets ? 'circle' : 'cross',
    };
  }

  /** The cone now, degrees (half-angle). */
  spread(id: GunId): number {
    const g = GUNS[id];
    const vm = this.w.player.viewmodel;
    const c = this.w.player.controller;
    const base = g.spread.hip + (g.spread.aim - g.spread.hip) * vm.ads;
    const move = Math.min(1, c.speed / 4.5) * g.spread.move;
    const burst = this.climb * 0.6;
    return (base + move + burst) / this.w.handling();
  }

  private event(id: GunId, gs: GunState, e: GunEvent): void {
    const g = GUNS[id];
    const vm = this.w.player.viewmodel;
    const p = this.w.player;
    const mods = gs.inst.mods;
    const mech = (m: GunMech) => sfx.gunMech(m, id === 'rifle_ak' ? 0.85 : id.startsWith('pistol') ? 1.15 : 1);
    switch (e.kind) {
      case 'shot': {
        this.sinceUse = 0;
        const handling = this.w.handling();
        const suppressed = mods.includes('mod_suppressor');
        // Recoil: the gun in the hands, the view (climbing in a burst), the camera's jolt.
        vm.fire(g.recoil.up / handling, g.recoil.side / handling, g.recoil.back / handling);
        const c = p.controller;
        const adsK = 1 - 0.4 * vm.ads;
        c.pitch = Math.min(1.45, c.pitch + ((g.recoil.up * 0.6 + g.recoil.climb * Math.min(10, e.burst)) * adsK) / handling);
        c.yaw += ((Math.random() * 2 - 1) * g.recoil.side * 0.6 * adsK) / handling;
        this.climb = Math.min(6, this.climb + (g.modes.includes('auto') && gs.inst.mode === 'auto' ? 1 : 0.3));
        p.shake(g.recoil.shake * (1 - 0.6 * vm.ads));
        sfx.gunShot(SOUND[id], null, suppressed, this.w.place());
        // The M4's brighter click on its last three rounds.
        if (id === 'rifle_m4a1' && gs.inst.mag < 3) mech('lastRounds');
        this.muzzleWorld(_p);
        if (suppressed) this.fx.noFlash();
        else this.fx.muzzleFlash(_p, g.cls === 'launcher' ? 2.2 : g.pellets ? 1.4 : 1);
        if (e.burst >= 3 || g.pellets || g.cls === 'launcher') this.smokeT = g.cls === 'launcher' ? 0.9 : 0.45;
        const eye = this.w.camera.getWorldPosition(_o);
        const nx = eye.x;
        const ny = eye.y;
        const nz = eye.z;
        const r = noiseOf(id, mods);
        this.lastNoise = r;
        this.onShot?.(r);
        if (g.cls === 'launcher') this.launch();
        else {
          const nPellets = g.pellets ?? 1;
          this.shotTotalPellets = nPellets;
          this.shotHitSounds = 0;
          this.shotSurfaceLookups = 0;
          this.shotLastSurface = null;
          this.shotHitMarked = false;
          this.shotRicochets = 0;
          for (let i = 0; i < nPellets; i++) this.bullet(id, mods);
        }
        // Alert AI after resolving pellets so unalerted Stealth First Strike shots trigger ×1.75 crit damage first.
        this.w.noise(nx, ny, nz, r);
        p.controller.addNoise(Math.min(1, r / 60));
        if (g.cls !== 'launcher' && g.action !== 'pump' && g.action !== 'bolt') {
          this.pendingCasings.push({ t: 0.3 + Math.random() * 0.2, shell: false });
        }
        if (gs.inst.mag === 0 && !gs.inst.chamber && g.cls === 'pistol') mech('slideLock');
        break;
      }
      case 'casing':
        this.ejectCase(id);
        break;
      case 'dry':
        mech('dry');
        this.w.toast(tr('Пусто — перезарядка (R)', 'Empty — reload (R)'), 900);
        break;
      case 'jam':
        mech('jam');
        this.w.toast(tr('Заклинило — R', 'Jammed — R'), 1200);
        break;
      case 'magOut':
        if (gs.action === 'checkMag') sfx.gunMech('magCheck', id === 'rifle_ak' ? 0.94 : g.cls === 'pistol' ? 1.08 : 1);
        else if (id !== 'rifle_ak' && id !== 'rifle_m4a1') mech('magOut');
        if (e.drop) this.dropMag(id);
        break;
      case 'magIn':
        if (gs.action === 'checkMag') {
          sfx.gunMech('magIn', id === 'rifle_ak' ? 0.96 : g.cls === 'pistol' ? 1.12 : 1);
          p.shake(0.06);
        } else {
          if (id !== 'rifle_ak' && id !== 'rifle_m4a1') mech('magIn');
          p.shake(0.08);
        }
        break;
      case 'magCheckRead':
        this.magCheckT = 2.6;
        this.chamberCheckT = 0;
        break;
      case 'chamberPull':
        sfx.gunMech(g.action === 'pump' ? 'pump' : g.action === 'bolt' ? 'bolt' : 'magCheck', g.cls === 'pistol' ? 1.16 : 1.08);
        p.shake(0.04);
        break;
      case 'chamberCheckRead':
        this.chamberCheckT = 2.4;
        this.magCheckT = 0;
        this.chamberCheckStatus = e.jammed ? 'jammed' : e.loaded ? 'loaded' : 'empty';
        break;
      case 'chamberClose':
        sfx.gunMech(g.action === 'pump' ? 'pump' : g.action === 'bolt' ? 'bolt' : 'magCheck', g.cls === 'pistol' ? 1.08 : 0.96);
        p.shake(0.04);
        break;
      case 'rackPull':
        if (id === 'rifle_ak') {
          sfx.gunMech('rackAkPull', 0.94);
          p.shake(0.05);
        }
        break;
      case 'rack':
        if (id === 'rifle_ak') {
          sfx.gunMech('rackAkRelease', 0.95);
          p.shake(0.11);
        } else if (id === 'rifle_m4a1') {
          sfx.gunMech('boltCatch', 1.02);
          p.shake(0.09);
        } else if (g.cls === 'pistol') {
          sfx.gunMech('slideRelease', 1.06);
          p.shake(0.07);
        } else {
          mech('rack');
          p.shake(0.1);
        }
        break;
      case 'cycle':
        mech(g.action === 'pump' ? 'pump' : 'bolt');
        this.pendingCasings.push({ t: 0.3 + Math.random() * 0.2, shell: !!g.pellets });
        break;
      case 'shellIn':
        mech('shell');
        break;
      case 'rocketIn':
        mech('rocket');
        break;
      case 'mode':
        mech('dry');
        this.modeSwitchT = 1.8;
        break;
      case 'unjammed':
        this.ejectCase(id);
        this.pendingCasings.push({ t: 0.3 + Math.random() * 0.2, shell: !!g.pellets });
        break;
      case 'bash':
        this.bash(id);
        break;
      case 'start':
        if (e.action === 'holster') mech('holster');
        else if (e.action === 'reload' || e.action === 'reloadEmpty' || e.action === 'loadStart') {
          this.w.onReloadStart?.();
          if (e.action !== 'loadStart') {
            if (id === 'rifle_ak' || id === 'rifle_m4a1') mech('reloadRifle');
            else if (g.cls === 'pistol') sfx.ads(true);
          }
        }
        break;
    }
  }

  /** The gun's muzzle in the world. */
  private muzzleWorld(out: Vector3): Vector3 {
    const gm = this.w.player.viewmodel.gunModel;
    if (!gm) return this.w.camera.getWorldPosition(out);
    gm.root.updateWorldMatrix(true, false);
    gm.muzzle(out).applyMatrix4(gm.root.matrixWorld);
    return this.armsToWorld(out);
  }

  /** A point in the arms' space (the viewmodel camera = the eye) to the world. */
  private armsToWorld(v: Vector3): Vector3 {
    this.w.camera.updateWorldMatrix(true, false);
    return v.applyMatrix4(this.w.camera.matrixWorld);
  }

  private ejectCase(id: GunId): void {
    const g = GUNS[id];
    if (g.cls === 'launcher') return;
    const gm = this.w.player.viewmodel.gunModel;
    if (!gm) return;
    gm.root.updateWorldMatrix(true, false);
    _p.set(...gm.sockets.eject).applyMatrix4(gm.root.matrixWorld);
    this.armsToWorld(_p);
    this.w.camera.getWorldQuaternion(_q);
    _r.set(1, 0, 0).applyQuaternion(_q);
    _u.set(0, 1, 0).applyQuaternion(_q);
    this.fx.eject(_p, _r, _u, !!g.pellets);
  }

  private dropMag(_id: GunId): void {
    const vm = this.w.player.viewmodel;
    const gm = vm.gunModel;
    if (!gm) return;
    gm.parts.mag.updateWorldMatrix(true, false);
    gm.parts.mag.getWorldPosition(_p);
    this.armsToWorld(_p);
    this.w.camera.getWorldQuaternion(_q);
    this.fx.dropMag(_p, _q, _p2.set(0, -0.5, 0));
  }

  /** One bullet (a pellet): multi-hop ray supporting door material penetration/ricochet/glass shatter and Stealth First Strike. */
  private bullet(id: GunId, mods: readonly string[]): void {
    const g = GUNS[id];
    const o = this.w.camera.getWorldPosition(_o);
    const d = this.w.camera.getWorldDirection(_d);
    // A random direction in the cone (uniform over the disc).
    const half = (this.spread(id) * Math.PI) / 180;
    this.w.camera.getWorldQuaternion(_q);
    const a = Math.random() * Math.PI * 2;
    const rr = Math.sqrt(Math.random()) * Math.tan(half);
    d.addScaledVector(_r.set(1, 0, 0).applyQuaternion(_q), Math.cos(a) * rr).addScaledVector(_u.set(0, 1, 0).applyQuaternion(_q), Math.sin(a) * rr).normalize();
    _origO.copy(o);
    _rayO.copy(o);
    let remain = g.range * 4;
    let traveled = 0;
    let dmgMul = 1;
    const isMulti = this.shotTotalPellets > 1;
    for (let hop = 0; hop < 3 && remain > 0.05; hop++) {
      const det = this.w.rayHitDetail ? this.w.rayHitDetail(_rayO, d, remain) : null;
      const wall = det ? det.t : this.w.rayHit(_rayO, d, remain);
      const lim = wall >= 0 ? wall : remain;
      const z = this.w.zombies.hitTest(_rayO, d, lim, 0.02);
      const bHit = this.w.bandits?.hitTest(_rayO, d, z ? z.dist : lim, 0.03);
      if (bHit) {
        this.hitBandit(id, mods as never, bHit, _origO, dmgMul, traveled + bHit.dist);
        return;
      }
      if (z) {
        this.hitZombie(id, mods as never, z, _origO, dmgMul, traveled + z.dist);
        return;
      }
      if (wall < 0) return;
      if (det && det.door && this.w.doorBullet) {
        const [lo, hi] = damageOf(id, mods as never);
        const nom = ((lo + hi) * 0.5) * falloff(id, traveled + wall) * dmgMul;
        const dr = this.w.doorBullet(det.owner, nom);
        if (dr) {
          _p.copy(_rayO).addScaledVector(d, wall - 0.015);
          _n.set(det.nx, det.ny, det.nz);
          this.fx.addBulletHole(_p, _n, dr.kind === 'lab' ? 'metal' : dr.kind === 'glass' ? 'glass' : 'wood');
          if (dr.kind === 'lab') {
            this.w.particles.sparks(_p.x, _p.y, _p.z, 6);
            if (!isMulti || this.shotHitSounds < 2) {
              sfx.bulletHit('metal', _p);
              this.shotHitSounds++;
            }
            this.tryRicochet(id, mods, _p, d, _n, 'metal', traveled + wall, remain - wall, dmgMul);
            return;
          }
          if (dr.kind === 'glass') {
            if (dr.glassShattered) {
              if (!isMulti || this.shotHitSounds < 2) {
                this.w.onBreakGlass?.(_p, d);
                this.shotHitSounds++;
              }
            }
            const step = wall + 0.08;
            _rayO.addScaledVector(d, step);
            traveled += step;
            remain -= step;
            dmgMul *= dr.mul;
            continue;
          }
          // Wood or barricaded plank door: splinter, attenuate, and continue ray (solid door collider remains intact).
          this.w.particles.burst(_p, 5, 0.55);
          if (!isMulti || this.shotHitSounds < 2) {
            sfx.bulletHit('wood', _p);
            this.shotHitSounds++;
          }
          const step = wall + 0.30;
          _rayO.addScaledVector(d, step);
          traveled += step;
          remain -= step;
          dmgMul *= dr.mul;
          continue;
        }
      }
      // Building window glass: penetrates cleanly (92% damage retained), Stage 1 spiderweb crack + outward shards.
      if (det && det.glass && !det.door && this.w.onWindowBullet) {
        _p.copy(_rayO).addScaledVector(d, wall);
        const handled = this.w.onWindowBullet(det.owner, _p, d, det.nx, det.ny, det.nz);
        if (handled) {
          if (!isMulti || this.shotHitSounds < 2) {
            sfx.bulletHit('glass', _p);
            this.shotHitSounds++;
          }
          const step = wall + 0.32;
          _rayO.addScaledVector(d, step);
          traveled += step;
          remain -= step;
          dmgMul *= 0.92;
          continue;
        }
      }
      this.hitWorld(_rayO, d, wall, det, id, mods, traveled, remain, dmgMul);
      return;
    }
  }

  private hitBandit(id: GunId, mods: readonly never[], res: BanditHit, o: Vector3, dmgMul = 1, distOverride?: number): void {
    const [lo, hi] = damageOf(id, mods);
    const stealthCrit = res.bot.state === 'patrol' && res.bot.investigateT <= 0 ? 1.75 : 1;
    const dmg = (lo + Math.random() * (hi - lo)) * falloff(id, distOverride ?? res.dist) * (res.head ? 2 : 1) * dmgMul * stealthCrit;
    const killed = this.w.bandits!.hit(res.bot, dmg, o.x, o.z, res.head, res.zone, 'player', null, {
      caliber: GUNS[id].caliber,
      angleDeg: res.angleDeg,
    });
    const armRes = res.bot.lastArmorHit;
    const ricochet = Boolean(armRes?.ricochet);
    const armored = Boolean(armRes?.armored) || applyZonalArmor(1, res.zone, res.bot.worn, res.bot.wornDirt).armored;
    const isMulti = this.shotTotalPellets > 1;
    if (!isMulti || this.shotHitSounds < 2) {
      if (ricochet) {
        this.w.particles.sparks(res.point.x, res.point.y, res.point.z, 9);
        sfx.bulletHit('metal', res.point);
        sfx.ricochet(res.point);
        sfx.armorHit();
      } else {
        this.w.particles.burst(res.point, res.head ? 8 : 6, 0.7);
        this.cloth(res.point);
        sfx.bulletHit(armored ? 'metal' : 'flesh', res.point);
        if (armored) sfx.armorHit();
      }
      this.shotHitSounds++;
    }
    this.hitMark = (res.head && !ricochet) || stealthCrit > 1 ? 'head' : 'body';
    this.hitMarkT = 0;
    if (!isMulti || !this.shotHitMarked) {
      sfx.hitMarker((res.head && !ricochet) || stealthCrit > 1);
      this.shotHitMarked = true;
    }
    this.w.onHit?.(killed, res.head && !ricochet, 'bandit', res.bot.faction);
  }

  private hitZombie(id: GunId, mods: readonly never[], res: HitResult, o: Vector3, dmgMul = 1, distOverride?: number): void {
    const [lo, hi] = damageOf(id, mods);
    const dmg = (lo + Math.random() * (hi - lo)) * falloff(id, distOverride ?? res.dist) * (res.head ? 2 : 1) * dmgMul;
    const killed = this.w.zombies.hit(res.zombie, dmg, o.x, o.z, res.head, res.point, GUNS[id].pellets ? 1.2 : 1.4);
    const isMulti = this.shotTotalPellets > 1;
    if (!isMulti || this.shotHitSounds < 2) {
      // No blood: dust off the clothes, a scrap of cloth.
      this.w.particles.burst(res.point, res.head ? 8 : 6, 0.7);
      this.cloth(res.point);
      sfx.bulletHit('flesh', res.point);
      this.shotHitSounds++;
    }
    this.hitMark = res.head ? 'head' : 'body';
    this.hitMarkT = 0;
    if (!isMulti || !this.shotHitMarked) {
      sfx.hitMarker(res.head);
      this.shotHitMarked = true;
    }
    this.w.onHit?.(killed, res.head, 'zombie');
  }

  /** Scraps of cloth torn off by a hit: dark specks falling. */
  private cloth(at: Vector3): void {
    for (let i = 0; i < 3; i++) {
      this.w.particles.drop(at.x, at.y, at.z, this.w.groundY(at.x, at.y, at.z), (Math.random() - 0.5) * 1.5, Math.random() * 1.5, (Math.random() - 0.5) * 1.5, 0.02);
    }
  }

  /** A bullet on the world: by what it is made of — pooled decal, dust, sparks and a ricochet, splinters, glass, a car's tin. */
  private hitWorld(
    o: Vector3,
    d: Vector3,
    dist: number,
    det: RayHitDetail | null = null,
    id?: GunId,
    mods: readonly string[] = [],
    traveled = 0,
    remain = 0,
    dmgMul = 1,
  ): void {
    const isMulti = this.shotTotalPellets > 1;
    const at = _p.copy(o).addScaledVector(d, dist - 0.02);
    if (det) _n.set(det.nx, det.ny, det.nz);
    else _n.copy(d).negate();
    const withSound = !isMulti || this.shotHitSounds < 2;
    const vehHit = this.w.onVehicleBulletHit?.(o, d, dist, at, withSound) ?? null;
    if (vehHit === 'miss') return;
    if (vehHit === 'glass') {
      if (withSound) this.shotHitSounds++;
      this.w.particles.burst(at, isMulti && this.shotHitSounds > 1 ? 2 : 5, 0.55);
      return;
    }
    let s = this.shotLastSurface;
    if (!vehHit && (!isMulti || this.shotSurfaceLookups < 2)) {
      s = this.w.surface(o, d, dist);
      this.shotSurfaceLookups++;
      this.shotLastSurface = s;
    }
    const kind: BulletHit = vehHit === 'metal' ? 'car' : (s && BULLET[s]) ?? 'concrete';
    const holeKind = kind === 'wood' ? 'wood' : kind === 'metal' || kind === 'car' ? 'metal' : kind === 'glass' ? 'glass' : 'stone';
    const breakingGlass = kind === 'glass' && Boolean(this.w.onBreakGlass);
    if (!breakingGlass && (!isMulti || this.shotHitSounds < 2)) this.fx.addBulletHole(at, _n, holeKind);
    if (kind === 'glass' && this.w.onBreakGlass) {
      if (withSound) {
        this.w.onBreakGlass(at, d);
        this.shotHitSounds++;
      }
    } else if (withSound) {
      sfx.bulletHit(kind, at);
      this.shotHitSounds++;
    }
    const pt = this.w.particles;
    const nScale = isMulti && this.shotHitSounds > 1 ? 0.5 : 1;
    if (kind === 'metal' || kind === 'car') pt.sparks(at.x, at.y, at.z, Math.max(2, Math.round(6 * nScale)));
    else pt.burst(at, Math.max(2, Math.round((kind === 'glass' ? 3 : 7) * nScale)), kind === 'soft' ? 0.4 : 0.6);
    if (kind === 'car' && (!isMulti || this.shotSurfaceLookups <= 2)) this.w.carHit(at.x, at.y, at.z);
    this.w.onWorldBulletImpact?.(at);
    if (id) this.tryRicochet(id, mods, at, d, _n, kind, traveled + dist, remain - dist, dmgMul);
  }

  /** Resolves a secondary ricochet bounce off metal, cars, or concrete that can kill/wound nearby bandits or the shooter. */
  private tryRicochet(
    id: GunId,
    mods: readonly string[],
    at: Vector3,
    inDir: Vector3,
    normal: Vector3,
    surfaceKind: BulletHit,
    traveled: number,
    remain: number,
    dmgMul: number,
  ): void {
    if (this.shotRicochets >= 3 || remain < 1.0) return;
    if (surfaceKind !== 'metal' && surfaceKind !== 'car' && surfaceKind !== 'concrete') return;
    _ricN.copy(normal);
    if (_ricN.lengthSq() < 1e-4) _ricN.copy(inDir).negate();
    _ricN.normalize();
    if (_ricN.dot(inDir) > 0) _ricN.negate();

    const cosInc = Math.abs(inDir.dot(_ricN));
    const chance = surfaceKind === 'metal' || surfaceKind === 'car' ? (cosInc < 0.65 ? 0.95 : 0.72) : cosInc < 0.7 ? 0.65 : 0.28;
    if (Math.random() > chance) return;
    this.shotRicochets++;

    const inDot = inDir.dot(_ricN);
    _ricD.copy(inDir).addScaledVector(_ricN, -2 * inDot).normalize();
    if (Math.abs(_ricD.y) < 0.9) _ricPerp1.set(0, 1, 0);
    else _ricPerp1.set(1, 0, 0);
    _ricPerp1.crossVectors(_ricPerp1, _ricD).normalize();
    _ricPerp2.crossVectors(_ricD, _ricPerp1).normalize();
    _ricD.addScaledVector(_ricPerp1, (Math.random() * 2 - 1) * 0.05).addScaledVector(_ricPerp2, (Math.random() * 2 - 1) * 0.05);
    const outDot = _ricD.dot(_ricN);
    if (outDot <= 0.05) _ricD.addScaledVector(_ricN, 0.08 - outDot);
    _ricD.normalize();

    _ricO.copy(at).addScaledVector(_ricN, 0.06);
    const ricMax = Math.min(35, remain * 0.7);
    sfx.ricochet(at);
    this.w.particles.sparks(at.x, at.y, at.z, 5);

    const ricWall = this.w.rayHit(_ricO, _ricD, ricMax);
    const ricLim = ricWall >= 0 ? ricWall : ricMax;

    // Self-hit check against player capsule (allows steep-angle bounce-back shots to wound or kill the shooter).
    let playerT = Infinity;
    let playerHead = false;
    const pc = this.w.player?.controller;
    if (pc?.position) {
      const pr = 0.38;
      const pBot = pc.position.y;
      const pTop = pBot + (pc.crouched ? 1.2 : 1.78);
      const ox = _ricO.x - pc.position.x;
      const oz = _ricO.z - pc.position.z;
      const a = _ricD.x * _ricD.x + _ricD.z * _ricD.z;
      let tCand = -1;
      if (a >= 1e-8) {
        const bHalf = ox * _ricD.x + oz * _ricD.z;
        const c = ox * ox + oz * oz - pr * pr;
        const disc = bHalf * bHalf - a * c;
        if (disc >= 0) {
          const sq = Math.sqrt(disc);
          const t0 = (-bHalf - sq) / a;
          const t1 = (-bHalf + sq) / a;
          tCand = t0 > 0.15 ? t0 : bHalf < 0 && t1 > 0.15 ? 0.16 : -1;
        }
      } else if (ox * ox + oz * oz <= pr * pr && Math.abs(_ricD.y) > 1e-6) {
        const ty0 = (pBot - _ricO.y) / _ricD.y;
        const ty1 = (pTop - _ricO.y) / _ricD.y;
        const loT = Math.min(ty0, ty1);
        const hiT = Math.max(ty0, ty1);
        if (hiT > 0.15) tCand = Math.max(0.16, loT);
      }
      if (tCand > 0.15 && tCand < ricLim) {
        const hitY = _ricO.y + _ricD.y * tCand;
        if (hitY >= pBot && hitY <= pTop) {
          playerT = tCand;
          playerHead = hitY >= pTop - 0.36;
          _ricHitPt.copy(_ricO).addScaledVector(_ricD, tCand);
        }
      }
    }

    const bHit = this.w.bandits?.hitTest(_ricO, _ricD, ricLim, 0.3) ?? null;
    const zHit = this.w.zombies.hitTest(_ricO, _ricD, ricLim, 0.18);
    const bDist = bHit ? bHit.dist : Infinity;
    const zDist = zHit ? zHit.dist : Infinity;

    if (playerT < ricLim && playerT <= bDist && playerT <= zDist) {
      this.fx.addRicochetTracer(_ricO, _ricHitPt);
      const [lo, hi] = damageOf(id, mods as never);
      const selfDmg = (lo + hi) * 0.5 * falloff(id, traveled + playerT) * dmgMul * (playerHead ? 2.0 : 0.85);
      this.w.hurtSelf(selfDmg, 'ricochet');
      this.w.player.shake(0.85);
      sfx.bulletHit('flesh', _ricHitPt);
      return;
    }
    if (bHit && bDist < ricLim && bDist <= zDist) {
      this.fx.addRicochetTracer(_ricO, bHit.point);
      this.hitBandit(id, mods as never, bHit, _ricO, dmgMul * 1.6, traveled + bDist);
      return;
    }
    if (zHit && zDist < ricLim) {
      this.fx.addRicochetTracer(_ricO, zHit.point);
      this.hitZombie(id, mods as never, zHit, _ricO, dmgMul * 1.1, traveled + zDist);
      return;
    }

    const endDist = ricWall >= 0 ? ricWall : Math.min(18, ricMax);
    _ricEnd.copy(_ricO).addScaledVector(_ricD, endDist);
    this.fx.addRicochetTracer(_ricO, _ricEnd);
    if (ricWall >= 0) this.w.particles.sparks(_ricEnd.x, _ricEnd.y, _ricEnd.z, 3);
  }

  /** The butt strike: a short push, low damage, knocks back. */
  private bash(_id: GunId): void {
    const o = this.w.camera.getWorldPosition(_o);
    const d = this.w.camera.getWorldDirection(_d);
    const bHit = this.w.bandits?.hitTest(o, d, BASH.reach);
    const res = this.w.zombies.hitTest(o, d, BASH.reach);
    if (bHit && (!res || bHit.dist < res.dist)) {
      const wall = this.w.rayHit(o, d, bHit.dist);
      if (wall >= 0 && wall < bHit.dist - 0.1) return;
      const dmg = BASH.damage[0] + Math.random() * (BASH.damage[1] - BASH.damage[0]);
      const killed = this.w.bandits!.hit(bHit.bot, dmg, o.x, o.z, bHit.head, bHit.zone);
      sfx.strike('blunt', bHit.point, bHit.head, killed);
      this.w.particles.burst(bHit.point, 6, 0.6);
      this.w.player.viewmodel.recoil();
      this.w.onHit?.(killed, bHit.head, 'bandit', bHit.bot.faction);
      return;
    }
    if (!res) {
      const det = this.w.rayHitDetail?.(o, d, BASH.reach, false) ?? null;
      if (det?.glass && !det.door && this.w.onWindowShatter?.(det.owner, d)) {
        this.w.player.viewmodel.recoil();
        return;
      }
      sfx.swing('heavy', 0.2, o);
      return;
    }
    const wall = this.w.rayHit(o, d, res.dist);
    if (wall >= 0 && wall < res.dist - 0.1) return;
    const dmg = BASH.damage[0] + Math.random() * (BASH.damage[1] - BASH.damage[0]);
    const killed = this.w.zombies.hit(res.zombie, dmg, o.x, o.z, res.head, res.point);
    // Pushed further back than a blow does.
    res.zombie.pos.addScaledVector(_p2.set(d.x, 0, d.z).normalize(), 0.45);
        sfx.strike('blunt', res.point, res.head, killed);
    this.w.particles.burst(res.point, 6, 0.6);
    this.w.player.viewmodel.recoil();
    this.w.onHit?.(killed, res.head, 'zombie');
  }

  /** The RPG's rocket leaves the tube. */
  private launch(): void {
    const o = this.muzzleWorld(new Vector3());
    const d = this.w.camera.getWorldDirection(new Vector3());
    this.rockets.push({ pos: o, vel: d.multiplyScalar(ROCKET.speed), t: 0 });
  }

  private updateRockets(dt: number): void {
    for (let i = this.rockets.length - 1; i >= 0; i--) {
      const r = this.rockets[i];
      r.t += dt;
      r.vel.y -= ROCKET.gravity * dt;
      const step = r.vel.length() * dt;
      _d.copy(r.vel).normalize();
      const wall = this.w.rayHit(r.pos, _d, step);
      const z = this.w.zombies.hitTest(r.pos, _d, wall >= 0 ? wall : step, 0.05);
      const bHit = this.w.bandits?.hitTest(r.pos, _d, wall >= 0 ? wall : step, 0.05);
      if (Math.random() < 0.8) this.w.particles.steam(r.pos.x, r.pos.y, r.pos.z, 0.5);
      if (z || bHit || wall >= 0 || r.t > ROCKET.life || r.pos.y < this.w.groundY(r.pos.x, r.pos.y, r.pos.z)) {
        const dist = z ? z.dist : bHit ? bHit.dist : wall >= 0 ? wall : 0;
        r.pos.addScaledVector(_d, Math.max(0, dist - 0.1));
        this.explode(r.pos);
        this.rockets.splice(i, 1);
        continue;
      }
      r.pos.addScaledVector(r.vel, dt);
    }
  }

  /** The blast: damage falling off over the radius, radial shrapnel rays blocked by walls, doors shattered, ragdolls thrown. */
  explode(at: Vector3, spec?: BlastSpec): void {
    const def = GUNS.launcher_rpg.blast!;
    const b: Required<BlastSpec> = {
      radius: spec?.radius ?? def.radius,
      damage: spec?.damage ?? def.damage,
      impulse: spec?.impulse ?? def.impulse,
      noise: spec?.noise ?? GUNS.launcher_rpg.noise,
      selfDamage: spec?.selfDamage ?? 90,
      shrapnel: spec?.shrapnel ?? 24,
    };
    sfx.explosion(at);
    this.fx.blastFlash(at, b.radius);
    const pt = this.w.particles;
    pt.burst(at, 30, 3);
    pt.sparks(at.x, at.y, at.z, 24);
    for (let i = 0; i < 8; i++) pt.smoke(at.x, at.y, at.z);
    this.w.noise(at.x, at.y, at.z, b.noise);
    const doorRes = this.w.doorsBlast?.(at, b.radius, b.damage * 0.65);
    if (doorRes && this.w.onBreakGlass) {
      for (const gAt of doorRes.brokenGlassAt) {
        this.w.onBreakGlass(gAt, _shpD.subVectors(gAt, at).normalize());
      }
    }
    // Radial shrapnel rays break nearby window glass and scatter sparks along open lines of sight.
    for (let i = 0; i < b.shrapnel; i++) {
      const ang = (i / b.shrapnel) * Math.PI * 2 + (Math.random() - 0.5) * 0.25;
      const elev = (Math.random() - 0.25) * 0.35;
      _shpD.set(Math.cos(ang), elev, Math.sin(ang)).normalize();
      const det = this.w.rayHitDetail ? this.w.rayHitDetail(at, _shpD, b.radius) : null;
      const hitDist = det ? det.t : this.w.rayHit(at, _shpD, b.radius);
      if (hitDist >= 0) {
        _p.copy(at).addScaledVector(_shpD, Math.max(0.05, hitDist - 0.03));
        if (det?.glass && !det.door && this.w.onWindowShatter?.(det.owner, _shpD)) continue;
        if (det?.glass && this.w.onBreakGlass) this.w.onBreakGlass(_p, _shpD);
        else pt.sparks(_p.x, _p.y, _p.z, 2);
      }
    }
    for (const z of this.w.zombies.list) {
      if (z.state === 'dead') continue;
      const d = Math.hypot(z.pos.x - at.x, z.pos.y + 1 - at.y, z.pos.z - at.z);
      if (d > b.radius) continue;
      // Walls shelter: nothing through them.
      _p.set(z.pos.x, z.pos.y + 1, z.pos.z);
      _d.subVectors(_p, at);
      const len = _d.length();
      _d.divideScalar(len || 1);
      const wall = this.w.rayHit(at, _d, len);
      if (wall >= 0 && wall < len - 0.3) continue;
      const k = 1 - d / b.radius;
      if (this.w.zombies.hit(z, b.damage * k * k + 20 * k, at.x, at.z, false, _p.clone(), 1 + b.impulse * k * 0.25)) {
        this.w.onHit?.(true, false, 'zombie');
      }
    }
    const blastKilled = this.w.bandits?.blastDamage?.(at, b.radius, b.damage);
    if (blastKilled) for (const fac of blastKilled) this.w.onHit?.(true, false, 'bandit', fac);
    const eye = this.w.camera.getWorldPosition(_o);
    const pd = eye.distanceTo(at);
    if (pd < b.radius) {
      _d.subVectors(eye, at).normalize();
      const wall = this.w.rayHit(at, _d, pd);
      if (wall < 0 || wall > pd - 0.3) this.w.hurtSelf(b.selfDamage * (1 - pd / b.radius) ** 1.5);
    }
    this.w.player.shake(Math.max(0.3, 2.2 * (1 - pd / 30)));
    this.w.igniteCars(at.x, at.y, at.z, b.radius * 0.8);
  }

  dispose(): void {
    this.fx.dispose();
  }
}
