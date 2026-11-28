import {
  type ArmorPlateState,
  BACKPACK_CAPACITY,
  type BagSection,
  ensureStackUid,
  isFlashlightItem,
  isMagItem,
  isPlateItem,
  type ItemId,
  ITEMS,
  type ItemStack,
  magCaliberOf,
  magCapacityOf,
  onePiece,
  PLATE_IDS,
  PLATE_SPECS,
  WEAR_SLOTS,
  type WearSlot,
} from '../data/items';
import { type AmmoId, GUNS, type GunId, isFlashlightMod, isGun, MOD_FITS, MOD_IDS, MODS, type ModId } from '../weapons/guns';
import { type GunInst, newInst } from '../weapons/gunState';
import { defaultPlateForVest } from './Armor';

/** Quick slots 1–4. */
export const QUICK_SLOTS = 4;

/** Tactical rig grid capacity in 1×1 cell units (12 cells = 4 vertical 1×2 mag slots + 4 single pouches). */
export const RIG_SLOTS = 12;
export const POCKET_SLOTS = 4;

export function itemGridSize(id: ItemId): [number, number] {
  return isMagItem(id) ? [1, 2] : [1, 1];
}

export type Worn = Record<WearSlot, ItemId | null>;

export interface StackMeta {
  mods?: ModId[];
  magAmmo?: number;
  magCaliber?: AmmoId;
  plateHp?: number;
  helmetHits?: number;
  plate?: ArmorPlateState | null;
  battery?: number;
}

export interface AddItemMeta extends StackMeta {
  bagZone?: BagSection;
}

export interface PartitionedInventory {
  rigStacks: ItemStack[];
  pocketStacks: ItemStack[];
  packStacks: ItemStack[];
  rigUsed: number;
  pocketUsed: number;
  packUsed: number;
  rigFree: number;
}

export interface InventoryData {
  /** [id, count, dirt?, tint?] — dirt and tint only on clothing. */
  stacks: [ItemId, number, number?, number?][];
  /** Optional per-stack manual section override ('rig' | 'pockets' | 'pack'). */
  stackZones?: (BagSection | null)[];
  /** Optional per-stack state (gun mods, mag rounds, plate durability, helmet hits). */
  stackMeta?: (StackMeta | null)[];
  hand: ItemId | null;
  /** Wear of the weapon in hand, 0..1. */
  handWear?: number;
  worn?: Partial<Worn>;
  /** Dirt of the worn pieces, 0..1 (older saves: clean). */
  wornDirt?: Partial<Record<WearSlot, number>>;
  /** Colors of worn pieces that differ from the item default. */
  wornTint?: Partial<Record<WearSlot, number>>;
  /** Ballistic hits accumulated on currently worn helmet (breaks at 9). */
  wornHelmetHits?: number;
  /** Ballistic armor plate currently installed inside worn vest. */
  wornPlate?: ArmorPlateState | null;
  /** Each firearm's rounds, mods, fire mode (one per kind: the survivor carries one of each). */
  guns?: Partial<Record<GunId, GunInst>>;
  quick?: (ItemId | null)[];
}

/**
 * Stacks of items under a weight limit, the item held in the right hand and the clothes worn.
 * Worn clothes don't count toward the backpack's weight (they are on the body, not in the bag).
 */
export class Inventory {
  readonly stacks: ItemStack[] = [];
  hand: ItemId | null = 'knife';
  /** How worn the weapon in hand is, 0..1 (it breaks at 1). */
  handWear = 0;
  readonly worn: Worn = { outfit: null, head: null, face: null, mask: null, torso: null, vest: null, hands: null, legs: null, feet: null, back: null, bag: null };
  readonly wornDirt: Record<WearSlot, number> = { outfit: 0, head: 0, face: 0, mask: 0, torso: 0, vest: 0, hands: 0, legs: 0, feet: 0, back: 0, bag: 0 };
  readonly wornTint: Partial<Record<WearSlot, number>> = {};
  wornHelmetHits = 0;
  wornPlate: ArmorPlateState | null = null;
  /** Each firearm kind's state: rounds loaded, mods, mode, jam (its wear is the stack's / the hand's). */
  readonly guns: Partial<Record<GunId, GunInst>> = {};
  /** Quick slots 1–4: what the keys draw (filled as weapons are picked up). */
  readonly quick: (ItemId | null)[] = [null, null, null, null];
  /** Bumped on every change, so UI can redraw lazily. */
  version = 0;

  /** Backpack limit, kg (the class can add or take a little). */
  capacity: number;

  /**
   * While the game is being made (the dev server, unless `?weight=1`): no carry limit — anything fits, the
   * weight is only shown. Set by the world scene; tests keep the limit.
   */
  static noOverload = false;

  constructor(capacity = BACKPACK_CAPACITY) {
    this.capacity = capacity;
  }

  /** What the bag weighs as carried: the contents, made lighter by a good backpack. */
  get weight(): number {
    return this.rawWeight * (1 - this.reduce);
  }

  /** The contents as they are. */
  get rawWeight(): number {
    let w = this.hand ? ITEMS[this.hand].weight : 0;
    for (const s of this.stacks) w += ITEMS[s.id].weight * s.count;
    return w;
  }

  /** Carry limit: pockets and the class (`capacity`) plus the bag on the back and a vest's pouches. */
  get limit(): number {
    let l = this.capacity;
    for (const slot of WEAR_SLOTS) {
      const id = this.worn[slot];
      if (id) l += ITEMS[id].wear?.pack?.capacity ?? 0;
    }
    return l;
  }

  /** How much lighter the bag makes its contents (0..1). */
  get reduce(): number {
    const id = this.worn.back;
    return id ? (ITEMS[id].wear?.pack?.reduce ?? 0) : 0;
  }

  count(id: ItemId): number {
    let n = 0;
    for (const s of this.stacks) if (s.id === id) n += s.count;
    return n;
  }

  /** How many of `id` fit by weight. */
  room(id: ItemId): number {
    if (Inventory.noOverload) return Number.MAX_SAFE_INTEGER;
    return Math.max(0, Math.floor((this.limit - this.weight + 1e-6) / (ITEMS[id].weight * (1 - this.reduce))));
  }

  /** Partition carried items into tactical rig (12 cells), pockets (4 cells), and backpack. */
  partitionCarried(): PartitionedInventory {
    const rigStacks: ItemStack[] = [];
    const pocketStacks: ItemStack[] = [];
    const packStacks: ItemStack[] = [];
    let rigUsed = 0;
    let pocketUsed = 0;
    let packUsed = 0;
    const deferred: ItemStack[] = [];

    for (const s of this.stacks) {
      ensureStackUid(s);
      const [, ch] = itemGridSize(s.id);
      if (s.bagZone === 'rig' && this.worn.vest && rigUsed + ch <= RIG_SLOTS) {
        rigStacks.push(s);
        rigUsed += ch;
      } else if (s.bagZone === 'pockets' && ch === 1 && pocketUsed + 1 <= POCKET_SLOTS) {
        pocketStacks.push(s);
        pocketUsed += 1;
      } else if (s.bagZone === 'pack') {
        packStacks.push(s);
        packUsed += ch;
      } else {
        deferred.push(s);
      }
    }

    for (const s of deferred) {
      const def = ITEMS[s.id];
      const [, ch] = itemGridSize(s.id);
      if (this.worn.vest && (isMagItem(s.id) || def.kind === 'ammo' || isPlateItem(s.id)) && rigUsed + ch <= RIG_SLOTS) {
        rigStacks.push(s);
        rigUsed += ch;
      } else if (ch === 1 && def.weight <= 0.6 && pocketUsed + 1 <= POCKET_SLOTS) {
        pocketStacks.push(s);
        pocketUsed += 1;
      } else {
        packStacks.push(s);
        packUsed += ch;
      }
    }

    const rigFree = this.worn.vest ? Math.max(0, RIG_SLOTS - rigUsed) : 0;
    return { rigStacks, pocketStacks, packStacks, rigUsed, pocketUsed, packUsed, rigFree };
  }

  /** Adds up to `count`; returns how many were actually added. Non-stacking items split into individual instances. */
  add(id: ItemId, count = 1, dirt = 0, tint?: number, mods?: ModId[], meta?: AddItemMeta): number {
    const def = ITEMS[id];
    const single = onePiece(def);
    let left = Math.min(count, this.room(id));
    const added = left;
    if (!single) {
      for (const s of this.stacks) {
        if (left === 0) break;
        if (s.id !== id || s.count >= def.stack) continue;
        const put = Math.min(left, def.stack - s.count);
        s.count += put;
        left -= put;
      }
    }
    while (left > 0) {
      const put = single ? 1 : Math.min(left, def.stack);
      const s: ItemStack = single
        ? {
            id,
            count: 1,
            dirt,
            ...(tint !== undefined ? { tint } : {}),
            ...(mods?.length ? { mods: [...mods] } : {}),
          }
        : { id, count: put };
      if (isMagItem(id)) {
        const cap = magCapacityOf(id);
        s.magAmmo = meta?.magAmmo !== undefined ? Math.max(0, Math.min(cap, meta.magAmmo)) : cap;
        const cal = meta?.magCaliber ?? magCaliberOf(id);
        if (cal) s.magCaliber = cal;
      } else if (isPlateItem(id)) {
        s.plateHp = meta?.plateHp !== undefined ? Math.max(0, meta.plateHp) : PLATE_SPECS[id].maxHp;
      } else if (isFlashlightItem(id)) {
        s.battery = meta?.battery !== undefined ? Math.max(0, Math.min(1, meta.battery)) : 1;
      }
      if (meta?.helmetHits !== undefined) s.helmetHits = meta.helmetHits;
      if (meta?.plate !== undefined) s.plate = meta.plate ? { ...meta.plate } : null;
      if (meta?.bagZone) s.bagZone = meta.bagZone;
      ensureStackUid(s);
      this.stacks.push(s);
      left -= put;
    }
    if (added > 0) {
      if (isGun(id) && mods?.length) {
        const inst = this.gun(id);
        for (const m of mods) {
          if (MOD_FITS[m].includes(id) && !inst.mods.some((x) => MODS[x].slot === MODS[m].slot)) {
            inst.mods.push(m);
          }
        }
      }
      this.version++;
      if (ITEMS[id].equip) this.autoQuick(id);
    }
    return added;
  }

  /** Loads rounds from an ammo stack into an individual magazine item; returns rounds moved. */
  loadAmmoIntoMag(ammoUid: string, magUid: string, count = 1): number {
    const ammo = this.stackByUid(ammoUid);
    const mag = this.stackByUid(magUid);
    if (!ammo || !mag || !isMagItem(mag.id)) return 0;
    const cal = magCaliberOf(mag.id);
    if (!cal || ammo.id !== cal) return 0;
    const cap = magCapacityOf(mag.id);
    const cur = mag.magAmmo ?? 0;
    const move = Math.min(Math.max(0, cap - cur), Math.max(0, count), ammo.count);
    if (move <= 0) return 0;
    ammo.count -= move;
    if (ammo.count <= 0) {
      const idx = this.stacks.indexOf(ammo);
      if (idx >= 0) this.stacks.splice(idx, 1);
    }
    mag.magAmmo = cur + move;
    mag.magCaliber = cal;
    this.version++;
    return move;
  }

  /** Inserts a ballistic plate stack into the currently worn vest (old/broken plate returns to bag if possible). */
  installPlate(uid: string): boolean {
    if (!this.worn.vest) return false;
    const s = this.stackByUid(uid);
    if (!s || !isPlateItem(s.id) || s.id === 'plateBroken') return false;
    const hp = s.plateHp ?? PLATE_SPECS[s.id].maxHp;
    if (hp <= 0) return false;
    const prev = this.wornPlate;
    this.removeByUid(uid, 1);
    if (prev && this.add(prev.id, 1, 0, undefined, undefined, { plateHp: prev.hp }) === 0) {
      this.add(s.id, 1, 0, undefined, undefined, { plateHp: hp });
      return false;
    }
    this.wornPlate = { id: s.id, hp, maxHp: PLATE_SPECS[s.id].maxHp };
    this.version++;
    return true;
  }

  /** Removes the installed ballistic plate from the worn vest into inventory. */
  removePlate(): boolean {
    if (!this.worn.vest || !this.wornPlate) return false;
    const prev = this.wornPlate;
    if (this.add(prev.id, 1, 0, undefined, undefined, { plateHp: prev.hp }) === 0) return false;
    this.wornPlate = null;
    this.version++;
    return true;
  }

  /** True if the player holds or carries any firearm. */
  hasAnyGun(): boolean {
    return (!!this.hand && isGun(this.hand)) || this.stacks.some((s) => isGun(s.id));
  }

  stackByUid(uid: string): ItemStack | undefined {
    return this.stacks.find((s) => ensureStackUid(s) === uid);
  }

  /** The state of a firearm kind (made on first use: empty, no mods). */
  gun(id: GunId): GunInst {
    return (this.guns[id] ??= newInst(id, 0));
  }

  /** A weapon picked up goes to the first free quick slot (melee to 1, firearms from 2). */
  autoQuick(id: ItemId): void {
    if (this.quick.includes(id)) return;
    const from = isGun(id) ? 1 : 0;
    for (let i = from; i < QUICK_SLOTS; i++) {
      if (!this.quick[i] || !this.has(this.quick[i]!)) {
        this.quick[i] = id;
        return;
      }
    }
  }

  /** In the bag or in the hand. */
  has(id: ItemId): boolean {
    return this.hand === id || this.count(id) > 0;
  }

  /** Puts `id` into quick slot `i` (out of any other). */
  setQuick(i: number, id: ItemId | null): void {
    for (let k = 0; k < QUICK_SLOTS; k++) if (this.quick[k] === id) this.quick[k] = null;
    this.quick[i] = id;
    this.version++;
  }

  private syncGunStackMods(gun: GunId): void {
    const mods = [...this.gun(gun).mods];
    for (const s of this.stacks) if (s.id === gun) s.mods = [...mods];
  }

  /** A mod from the bag onto a gun (the one already in that slot back into the bag, preserving light battery). */
  attachMod(gun: GunId, mod: ModId, modUid?: string): boolean {
    if (!MOD_FITS[mod].includes(gun)) return false;
    let modStack: ItemStack | undefined;
    if (modUid) {
      const cand = this.stackByUid(modUid);
      if (cand && cand.id === mod) modStack = cand;
    } else if (isFlashlightMod(mod)) {
      for (const s of this.stacks) {
        if (s.id !== mod) continue;
        if (!modStack || (s.battery ?? 1) > (modStack.battery ?? 1)) modStack = s;
      }
    } else {
      modStack = this.stacks.find((s) => s.id === mod);
    }
    if (!modStack) return false;

    const inst = this.gun(gun);
    const old = inst.mods.find((m) => MODS[m].slot === MODS[mod].slot);
    const inBattery = isFlashlightMod(mod) ? Math.max(0, Math.min(1, modStack.battery ?? 1)) : undefined;
    const oldBattery = old && isFlashlightMod(old) ? Math.max(0, Math.min(1, inst.lightBattery ?? 1)) : undefined;

    this.removeByUid(ensureStackUid(modStack), 1);
    if (old) {
      inst.mods = inst.mods.filter((m) => m !== old);
      if (isFlashlightMod(old)) delete inst.lightBattery;
      this.add(old, 1, 0, undefined, undefined, oldBattery !== undefined ? { battery: oldBattery } : undefined);
    }
    inst.mods.push(mod);
    if (inBattery !== undefined) inst.lightBattery = inBattery;
    this.syncGunStackMods(gun);
    this.version++;
    return true;
  }

  detachMod(gun: GunId, mod: ModId): boolean {
    const inst = this.gun(gun);
    if (!inst.mods.includes(mod)) return false;
    if (isFlashlightMod(mod)) {
      const bat = Math.max(0, Math.min(1, inst.lightBattery ?? 1));
      if (this.add(mod, 1, 0, undefined, undefined, { battery: bat }) === 0) return false;
      delete inst.lightBattery;
    } else if (this.add(mod, 1) === 0) {
      return false;
    }
    inst.mods = inst.mods.filter((m) => m !== mod);
    this.syncGunStackMods(gun);
    this.version++;
    return true;
  }

  /** Best carried handheld flashlight stack (prefers non-empty highest battery). */
  activeFlashlightStack(): ItemStack | null {
    let best: ItemStack | null = null;
    for (const s of this.stacks) {
      if (s.id !== 'flashlight') continue;
      if (!best || (s.battery ?? 1) > (best.battery ?? 1)) best = s;
    }
    return best;
  }

  /** Equipped firearm in hand with a rail-mounted weapon light (`mod_flashlight` or `mod_flashlight_diy`). */
  equippedGunLight(): { gunId: GunId; inst: GunInst; modId: ModId } | null {
    if (!this.hand || !isGun(this.hand)) return null;
    const inst = this.gun(this.hand);
    const modId = inst.mods.find((m) => isFlashlightMod(m));
    return modId ? { gunId: this.hand, inst, modId } : null;
  }

  hasHandheldFlashlight(): boolean {
    return this.stacks.some((s) => s.id === 'flashlight');
  }

  /** Effective illumination source, gun-blocking status, and active battery charge (0..1). */
  activeLightStatus(): { hasAny: boolean; blockedByGun: boolean; source: 'gun' | 'hand' | 'none'; charge: number } {
    const gl = this.equippedGunLight();
    if (gl) {
      return { hasAny: true, blockedByGun: false, source: 'gun', charge: Math.max(0, Math.min(1, gl.inst.lightBattery ?? 1)) };
    }
    const hs = this.activeFlashlightStack();
    if (this.hand && isGun(this.hand)) {
      return {
        hasAny: hs !== null,
        blockedByGun: true,
        source: 'none',
        charge: hs ? Math.max(0, Math.min(1, hs.battery ?? 1)) : 0,
      };
    }
    if (hs) {
      return { hasAny: true, blockedByGun: false, source: 'hand', charge: Math.max(0, Math.min(1, hs.battery ?? 1)) };
    }
    return { hasAny: false, blockedByGun: false, source: 'none', charge: 0 };
  }

  /** Drains battery on the active weapon rail light or handheld flashlight. Returns remaining charge (0..1). */
  drainActiveLight(delta: number): number {
    const gl = this.equippedGunLight();
    if (gl) {
      const cur = gl.inst.lightBattery ?? 1;
      const next = Math.max(0, cur - delta);
      gl.inst.lightBattery = next;
      return next;
    }
    const hs = this.activeFlashlightStack();
    if (!hs) return 0;
    const cur = hs.battery ?? 1;
    const next = Math.max(0, cur - delta);
    hs.battery = next;
    return next;
  }

  /** Recharges a specific flashlight/rail light or the best active/most-depleted light owned. */
  rechargeFlashlight(amount: number, target?: { uid?: string; gunSlot?: boolean }): { ok: boolean; charge: number; reason?: string } {
    const gl = this.equippedGunLight();
    if (target?.gunSlot) {
      if (!gl) return { ok: false, charge: 0, reason: 'no_flashlight' };
      gl.inst.lightBattery = Math.min(1, Math.max(0, (gl.inst.lightBattery ?? 1) + amount));
      this.version++;
      return { ok: true, charge: gl.inst.lightBattery };
    }
    if (target?.uid) {
      const s = this.stackByUid(target.uid);
      if (s && isFlashlightItem(s.id)) {
        s.battery = Math.min(1, Math.max(0, (s.battery ?? 1) + amount));
        this.version++;
        return { ok: true, charge: s.battery };
      }
      if (s && isGun(s.id)) {
        const inst = this.gun(s.id);
        if (!inst.mods.some((m) => isFlashlightMod(m))) return { ok: false, charge: 0, reason: 'no_flashlight' };
        inst.lightBattery = Math.min(1, Math.max(0, (inst.lightBattery ?? 1) + amount));
        this.version++;
        return { ok: true, charge: inst.lightBattery };
      }
      return { ok: false, charge: 0, reason: 'no_flashlight' };
    }

    if (gl && (gl.inst.lightBattery ?? 1) < 0.999) {
      gl.inst.lightBattery = Math.min(1, Math.max(0, (gl.inst.lightBattery ?? 1) + amount));
      this.version++;
      return { ok: true, charge: gl.inst.lightBattery };
    }
    let lowestStack: ItemStack | null = null;
    for (const s of this.stacks) {
      if (!isFlashlightItem(s.id)) continue;
      if (!lowestStack || (s.battery ?? 1) < (lowestStack.battery ?? 1)) lowestStack = s;
    }
    if (lowestStack && ((lowestStack.battery ?? 1) < 0.999 || !gl)) {
      lowestStack.battery = Math.min(1, Math.max(0, (lowestStack.battery ?? 1) + amount));
      this.version++;
      return { ok: true, charge: lowestStack.battery };
    }
    for (const s of this.stacks) {
      if (!isGun(s.id)) continue;
      const inst = this.gun(s.id);
      if (inst.mods.some((m) => isFlashlightMod(m))) {
        inst.lightBattery = Math.min(1, Math.max(0, (inst.lightBattery ?? 1) + amount));
        this.version++;
        return { ok: true, charge: inst.lightBattery };
      }
    }
    if (gl) {
      gl.inst.lightBattery = Math.min(1, Math.max(0, (gl.inst.lightBattery ?? 1) + amount));
      this.version++;
      return { ok: true, charge: gl.inst.lightBattery };
    }
    return { ok: false, charge: 0, reason: 'no_flashlight' };
  }

  /** Disassembles `mod_flashlight_diy` back into handheld `flashlight` with exact battery charge (tape lost). */
  disassembleDiyLight(uid: string): { ok: boolean; battery: number } {
    const s = this.stackByUid(uid);
    if (!s || s.id !== 'mod_flashlight_diy') return { ok: false, battery: 0 };
    const bat = Math.max(0, Math.min(1, s.battery ?? 1));
    const bagZone = s.bagZone;
    this.removeByUid(uid, 1);
    if (this.add('flashlight', 1, 0, undefined, undefined, { battery: bat, bagZone }) === 0) {
      this.add('mod_flashlight_diy', 1, 0, undefined, undefined, { battery: bat, bagZone });
      return { ok: false, battery: bat };
    }
    return { ok: true, battery: bat };
  }

  /** Dirt of the piece `remove(id, 1)` would take (the last stack of it), 0 if none. */
  peekDirt(id: ItemId): number {
    for (let i = this.stacks.length - 1; i >= 0; i--) if (this.stacks[i].id === id) return this.stacks[i].dirt ?? 0;
    return 0;
  }

  /** Tint of the piece `remove(id, 1)` would take, if it has one. */
  peekTint(id: ItemId): number | undefined {
    for (let i = this.stacks.length - 1; i >= 0; i--) if (this.stacks[i].id === id) return this.stacks[i].tint;
    return undefined;
  }

  /** Removes up to `count` of `id`; returns how many were removed. */
  remove(id: ItemId, count = 1): number {
    let left = count;
    for (let i = this.stacks.length - 1; i >= 0 && left > 0; i--) {
      const s = this.stacks[i];
      if (s.id !== id) continue;
      const take = Math.min(left, s.count);
      s.count -= take;
      left -= take;
      if (s.count === 0) this.stacks.splice(i, 1);
    }
    if (left < count) this.version++;
    return count - left;
  }

  /** Removes up to `count` strictly from the stack identified by `uid`. */
  removeByUid(uid: string, count = 1): number {
    const idx = this.stacks.findIndex((s) => ensureStackUid(s) === uid);
    if (idx < 0) return 0;
    const s = this.stacks[idx];
    const take = Math.min(count, s.count);
    s.count -= take;
    if (s.count <= 0) this.stacks.splice(idx, 1);
    if (take > 0) this.version++;
    return take;
  }

  private swapWearSlot(slot: WearSlot, id: ItemId, dirt: number, tint: number | undefined, helmetHits?: number, plate?: ArmorPlateState | null): boolean {
    const old = this.worn[slot];
    const oldDirt = this.wornDirt[slot];
    const oldTint = this.wornTint[slot];
    const oldHelmetHits = slot === 'head' ? this.wornHelmetHits : undefined;
    const oldPlate = slot === 'vest' ? this.wornPlate : undefined;
    if (old && this.add(old, 1, oldDirt, oldTint, undefined, { helmetHits: oldHelmetHits, plate: oldPlate }) === 0) {
      return false;
    }
    this.worn[slot] = id;
    this.wornDirt[slot] = dirt;
    if (tint !== undefined) this.wornTint[slot] = tint;
    else delete this.wornTint[slot];
    if (slot === 'head') this.wornHelmetHits = helmetHits ?? (dirt >= 1 ? 9 : 0);
    if (slot === 'vest') this.wornPlate = plate !== undefined ? plate : defaultPlateForVest(id);
    this.version++;
    return true;
  }

  wearByUid(uid: string): boolean {
    const s = this.stackByUid(uid);
    if (!s) return false;
    const id = s.id;
    const slot = ITEMS[id].wear?.slot;
    if (!slot) return false;
    const dirt = s.dirt ?? 0;
    const tint = s.tint;
    const helmetHits = s.helmetHits;
    const plate = s.plate;
    const bagZone = s.bagZone;
    this.removeByUid(uid, 1);
    if (!this.swapWearSlot(slot, id, dirt, tint, helmetHits, plate)) {
      this.add(id, 1, dirt, tint, undefined, { helmetHits, plate, bagZone });
      return false;
    }
    return true;
  }

  equipByUid(uid: string): boolean {
    const s = this.stackByUid(uid);
    if (!s) return false;
    const id = s.id;
    if (!ITEMS[id].equip || this.hand === id) return false;
    const wear = s.dirt ?? 0;
    const mods = s.mods ? [...s.mods] : undefined;
    if (this.removeByUid(uid, 1) === 0) return false;
    const prev = this.hand;
    const prevWear = this.handWear;
    const prevMods = prev && isGun(prev) ? [...this.gun(prev).mods] : undefined;
    this.hand = id;
    this.handWear = wear;
    if (mods?.length && isGun(id)) {
      const inst = this.gun(id);
      for (const m of mods) if (MOD_FITS[m].includes(id) && !inst.mods.some((x) => MODS[x].slot === MODS[m].slot)) inst.mods.push(m);
    }
    if (prev && this.add(prev, 1, prevWear, undefined, prevMods) === 0) {
      this.hand = prev;
      this.handWear = prevWear;
      this.add(id, 1, wear, undefined, mods);
      return false;
    }
    this.version++;
    return true;
  }

  /**
   * Puts on clothing from the backpack; what was in that slot goes back into the backpack.
   * Returns false if it isn't clothing, isn't in the bag, or the old piece doesn't fit.
   */
  wear(id: ItemId): boolean {
    const slot = ITEMS[id].wear?.slot;
    if (!slot || this.count(id) === 0) return false;
    let lastStack: ItemStack | undefined;
    for (let i = this.stacks.length - 1; i >= 0; i--) {
      if (this.stacks[i].id === id) {
        lastStack = this.stacks[i];
        break;
      }
    }
    if (!lastStack) return false;
    return this.wearByUid(ensureStackUid(lastStack));
  }

  /** Takes off into the backpack; false if it doesn't fit. */
  takeOff(slot: WearSlot): boolean {
    const id = this.worn[slot];
    if (!id) return false;
    // A bag (or pouches) can come off only if everything still fits without it.
    const pack = ITEMS[id].wear?.pack;
    if (pack && !Inventory.noOverload) {
      const reduce = slot === 'back' ? 0 : this.reduce;
      if ((this.rawWeight + ITEMS[id].weight) * (1 - reduce) > this.limit - pack.capacity + 1e-6) return false;
    }
    const meta: AddItemMeta = {};
    if (slot === 'head') meta.helmetHits = this.wornHelmetHits;
    if (slot === 'vest') meta.plate = this.wornPlate;
    if (this.add(id, 1, this.wornDirt[slot], this.wornTint[slot], undefined, meta) === 0) return false;
    this.worn[slot] = null;
    this.wornDirt[slot] = 0;
    delete this.wornTint[slot];
    if (slot === 'head') this.wornHelmetHits = 0;
    if (slot === 'vest') this.wornPlate = null;
    this.version++;
    return true;
  }

  /** Takes a hand-held item from the backpack; the previous one goes back in. */
  equip(id: ItemId): boolean {
    if (!ITEMS[id].equip || this.hand === id) return false;
    const match = this.stacks.find((s) => s.id === id);
    if (!match) return false;
    return this.equipByUid(ensureStackUid(match));
  }

  /** Hand → backpack; false if it doesn't fit. */
  holster(): boolean {
    if (!this.hand) return false;
    const mods = isGun(this.hand) ? [...this.gun(this.hand).mods] : undefined;
    if (this.add(this.hand, 1, this.handWear, undefined, mods) === 0) return false;
    this.hand = null;
    this.handWear = 0;
    this.version++;
    return true;
  }

  /** One blow's wear of the weapon in hand (`rate`: the skill makes it less). True if it broke. */
  wearHand(rate = 1): boolean {
    const n = this.hand ? ITEMS[this.hand].durability : undefined;
    if (!n) return false;
    this.handWear = Math.min(1, this.handWear + rate / n);
    if (this.handWear < 1 - 1e-6) return false;
    this.hand = null;
    this.handWear = 0;
    this.version++;
    return true;
  }

  serialize(): InventoryData {
    const stackMeta: (StackMeta | null)[] = this.stacks.map((s) => {
      const m: StackMeta = {};
      if (s.mods?.length) m.mods = [...s.mods];
      if (s.magAmmo !== undefined) m.magAmmo = s.magAmmo;
      if (s.magCaliber) m.magCaliber = s.magCaliber;
      if (s.plateHp !== undefined) m.plateHp = s.plateHp;
      if (s.helmetHits !== undefined) m.helmetHits = s.helmetHits;
      if (s.plate !== undefined) m.plate = s.plate ? { ...s.plate } : null;
      if (s.battery !== undefined) m.battery = s.battery;
      return Object.keys(m).length > 0 ? m : null;
    });
    return {
      stacks: this.stacks.map((s) => (s.tint !== undefined ? [s.id, s.count, s.dirt ?? 0, s.tint] : s.dirt !== undefined ? [s.id, s.count, s.dirt] : [s.id, s.count])),
      stackZones: this.stacks.map((s) => s.bagZone ?? null),
      stackMeta,
      hand: this.hand,
      handWear: this.handWear,
      worn: { ...this.worn },
      wornDirt: { ...this.wornDirt },
      wornTint: { ...this.wornTint },
      wornHelmetHits: this.wornHelmetHits,
      wornPlate: this.wornPlate ? { ...this.wornPlate } : null,
      guns: JSON.parse(JSON.stringify(this.guns)) as Partial<Record<GunId, GunInst>>,
      quick: [...this.quick],
    };
  }

  restore(data: InventoryData): void {
    this.stacks.length = 0;
    for (let i = 0; i < data.stacks.length; i++) {
      const [id, count, dirt, tint] = data.stacks[i];
      if (!ITEMS[id]) continue;
      const zone = data.stackZones?.[i];
      const meta = data.stackMeta?.[i];
      const bagZone: BagSection | undefined = zone === 'rig' || zone === 'pockets' || zone === 'pack' ? zone : undefined;
      const s: ItemStack = onePiece(ITEMS[id])
        ? { id, count: 1, dirt: dirt ?? 0, ...(tint !== undefined ? { tint } : {}), ...(bagZone ? { bagZone } : {}) }
        : { id, count, ...(bagZone ? { bagZone } : {}) };
      if (meta) {
        if (meta.mods?.length) s.mods = meta.mods.filter((m) => (MOD_IDS as readonly string[]).includes(m));
        if (meta.magAmmo !== undefined) s.magAmmo = meta.magAmmo;
        if (meta.magCaliber) s.magCaliber = meta.magCaliber;
        if (meta.plateHp !== undefined) s.plateHp = meta.plateHp;
        if (meta.helmetHits !== undefined) s.helmetHits = meta.helmetHits;
        if (meta.plate !== undefined && (meta.plate === null || (PLATE_IDS as readonly string[]).includes(meta.plate.id))) {
          s.plate = meta.plate;
        }
        if (meta.battery !== undefined) s.battery = Math.max(0, Math.min(1, meta.battery));
      }
      if (isMagItem(id) && s.magAmmo === undefined) {
        s.magAmmo = magCapacityOf(id);
        const cal = magCaliberOf(id);
        if (cal) s.magCaliber = cal;
      }
      if (isPlateItem(id) && s.plateHp === undefined) {
        s.plateHp = PLATE_SPECS[id].maxHp;
      }
      if (isFlashlightItem(id) && s.battery === undefined) {
        s.battery = 1;
      }
      ensureStackUid(s);
      this.stacks.push(s);
    }
    this.hand = data.hand && ITEMS[data.hand] ? data.hand : null;
    this.handWear = this.hand ? Math.min(1, Math.max(0, data.handWear ?? 0)) : 0;
    const saved: Partial<Worn> = { ...data.worn };
    for (const slot of WEAR_SLOTS) {
      const id = saved[slot];
      const real = id ? ITEMS[id]?.wear?.slot : undefined;
      if (id && real && real !== slot && !saved[real]) {
        saved[real] = id;
        saved[slot] = null;
      }
    }
    if (data.worn && !('back' in data.worn)) saved.back = 'backpackSchool';
    for (const slot of WEAR_SLOTS) {
      const id = saved[slot] ?? null;
      this.worn[slot] = id && ITEMS[id]?.wear?.slot === slot ? id : null;
      this.wornDirt[slot] = this.worn[slot] ? Math.min(1, Math.max(0, data.wornDirt?.[slot] ?? 0)) : 0;
      const tint = data.wornTint?.[slot];
      if (this.worn[slot] && tint !== undefined) this.wornTint[slot] = tint;
      else delete this.wornTint[slot];
    }
    this.wornHelmetHits = this.worn.head ? Math.min(9, Math.max(0, data.wornHelmetHits ?? 0)) : 0;
    this.wornPlate = this.worn.vest
      ? data.wornPlate !== undefined
        ? data.wornPlate
        : defaultPlateForVest(this.worn.vest)
      : null;
    for (const k of Object.keys(this.guns)) delete this.guns[k as GunId];
    for (const [id, g] of Object.entries(data.guns ?? {})) {
      if (!(id in GUNS) || !g) continue;
      const base = newInst(id as GunId, 0);
      this.guns[id as GunId] = { ...base, ...g, mods: (g.mods ?? []).filter((m) => (MOD_IDS as readonly string[]).includes(m)) };
    }
    for (let i = 0; i < QUICK_SLOTS; i++) {
      const id = data.quick?.[i] ?? null;
      this.quick[i] = id && ITEMS[id] ? id : null;
    }
    if (!data.quick) {
      if (this.hand) this.autoQuick(this.hand);
      for (const s of this.stacks) if (ITEMS[s.id].equip) this.autoQuick(s.id);
    }
    this.version++;
  }
}
