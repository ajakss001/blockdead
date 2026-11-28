import { type ArmorPlateState, type ItemId, PLATE_SPECS, type WearSlot } from '../data/items';
import type { AmmoId } from '../weapons/guns';
import type { Worn } from './Inventory';

export type HitZone = 'head' | 'face' | 'torso' | 'limbs';

export const HELMET_MAX_HITS = 9;

export const CALIBER_ARMOR_WEAR: Readonly<Record<AmmoId, number>> = {
  ammo_9mm: 9,
  ammo_45: 11,
  ammo_12: 14,
  ammo_556: 22,
  ammo_762: 26,
  ammo_308: 38,
  rocket_rpg: 120,
};

export function defaultPlateForVest(vestId: ItemId | null | undefined): ArmorPlateState | null {
  if (vestId === 'vestSwat') return { id: 'plateCeramic', hp: PLATE_SPECS.plateCeramic.maxHp, maxHp: PLATE_SPECS.plateCeramic.maxHp };
  if (vestId === 'vestMilitary') return { id: 'plateSteel', hp: PLATE_SPECS.plateSteel.maxHp, maxHp: PLATE_SPECS.plateSteel.maxHp };
  return null;
}

export interface ArmorHitOptions {
  caliber?: AmmoId;
  /** Incidence angle against surface normal in degrees (0 = perpendicular dead-on, 85 = grazing tangent). */
  angleDeg?: number;
  /** Accumulated hits already sustained by this helmet (breaks at 9). */
  helmetHits?: number;
  /** Ballistic plate installed inside vest (`undefined` = legacy vest base curve; `null` = empty plate carrier). */
  plate?: ArmorPlateState | null;
  rng?: () => number;
  /** When true (default under ballistic options), unarmored/broken head & face hits are lethal (1000 dmg). */
  lethalUnarmoredHead?: boolean;
}

export interface ArmorHitResult {
  damage: number;
  reduction: number;
  hitSlot: 'head' | 'vest' | null;
  armored: boolean;
  ricochet?: boolean;
  lethal?: boolean;
  broken?: boolean;
  nextHelmetHits?: number;
  helmetJustBroke?: boolean;
  nextPlate?: ArmorPlateState | null;
  plateJustBroke?: boolean;
}

const HELMET_BASE: Readonly<Record<string, number>> = {
  helmetSwat: 0.35,
  helmetMilitary: 0.32,
  helmetFire: 0.28,
  helmetConstruction: 0.2,
};

const CALIBER_RICOCHET_MUL: Readonly<Record<AmmoId, number>> = {
  ammo_9mm: 1.2,
  ammo_45: 1.15,
  ammo_12: 1.1,
  ammo_556: 0.78,
  ammo_762: 0.66,
  ammo_308: 0.38,
  rocket_rpg: 0,
};

const HELMET_RICOCHET_TIER: Readonly<Record<string, number>> = {
  helmetSwat: 1.15,
  helmetMilitary: 1.0,
  helmetFire: 0.78,
  helmetConstruction: 0.35,
};

/**
 * Unified ballistic zonal armor calculation shared by both player and bandit bots.
 * Calling without `opts` preserves exact legacy fractional reduction curves; passing `opts`
 * enables face/headshot instant lethality, grazing ricochet rolls, 9-hit helmet breakage, and plate degradation.
 */
export function applyZonalArmor(
  rawDamage: number,
  zone: HitZone,
  worn: Readonly<Partial<Worn>>,
  wornDirt?: Readonly<Partial<Record<WearSlot, number>>>,
  opts?: ArmorHitOptions,
): ArmorHitResult {
  if (zone === 'face') {
    return {
      damage: opts ? Math.max(rawDamage, 1000) : rawDamage,
      reduction: 0,
      hitSlot: null,
      armored: false,
      lethal: true,
    };
  }

  if (zone === 'head') {
    const h = worn.head ?? null;
    const base = h ? (HELMET_BASE[h] ?? 0) : 0;
    const hits = opts?.helmetHits ?? 0;
    const helmetBroken = !h || base <= 0 || hits >= HELMET_MAX_HITS || (wornDirt?.head ?? 0) >= 1;

    if (helmetBroken) {
      return {
        damage: opts && opts.lethalUnarmoredHead !== false ? Math.max(rawDamage, 1000) : rawDamage,
        reduction: 0,
        hitSlot: null,
        armored: false,
        broken: Boolean(h),
        lethal: true,
        nextHelmetHits: hits,
      };
    }

    if (!opts) {
      const wear = Math.min(1, Math.max(0, wornDirt?.head ?? 0));
      const reduction = base * (1 - wear * 0.25);
      return {
        damage: rawDamage * (1 - reduction),
        reduction,
        hitSlot: 'head',
        armored: reduction > 0,
      };
    }

    const nextHelmetHits = Math.min(HELMET_MAX_HITS, hits + 1);
    const helmetJustBroke = nextHelmetHits >= HELMET_MAX_HITS;
    const caliber = opts.caliber ?? 'ammo_9mm';
    const g = Math.min(1, Math.max(0, (opts.angleDeg ?? 35) / 85));
    const angleBase = 0.08 + 0.77 * Math.pow(g, 1.35);
    const durFac = 0.35 + 0.65 * Math.max(0, 1 - hits / HELMET_MAX_HITS);
    const ricChance = Math.min(
      0.92,
      Math.max(0.02, angleBase * (CALIBER_RICOCHET_MUL[caliber] ?? 0.75) * (HELMET_RICOCHET_TIER[h!] ?? 0.8) * durFac),
    );
    const roll = (opts.rng ?? Math.random)();
    if (roll < ricChance) {
      return {
        damage: Math.min(rawDamage, 5),
        reduction: 0.95,
        hitSlot: 'head',
        armored: true,
        ricochet: true,
        lethal: false,
        nextHelmetHits,
        helmetJustBroke,
      };
    }

    // Non-ricochet penetration / blunt trauma
    const heavyPen =
      caliber === 'ammo_308' ||
      h === 'helmetConstruction' ||
      (caliber === 'ammo_762' && (hits >= 5 || h !== 'helmetSwat'));
    if (heavyPen) {
      return {
        damage: opts.lethalUnarmoredHead !== false ? Math.max(rawDamage, 1000) : rawDamage * 0.92,
        reduction: 0.08,
        hitSlot: 'head',
        armored: true,
        ricochet: false,
        lethal: true,
        nextHelmetHits,
        helmetJustBroke,
      };
    }

    const reduction = base * (1 - (hits / HELMET_MAX_HITS) * 0.5);
    return {
      damage: rawDamage * (1 - reduction),
      reduction,
      hitSlot: 'head',
      armored: reduction > 0,
      ricochet: false,
      lethal: false,
      nextHelmetHits,
      helmetJustBroke,
    };
  }

  if (zone === 'torso' && worn.vest) {
    const v = worn.vest;
    const base = v === 'vestSwat' ? 0.4 : v === 'vestMilitary' ? 0.34 : 0.3;
    const plate = opts?.plate;

    if (plate !== undefined) {
      if (!plate) {
        // Empty plate carrier: minimal soft liner mitigation
        const soft = 0.12 * (1 - Math.min(1, Math.max(0, wornDirt?.vest ?? 0)) * 0.25);
        return {
          damage: rawDamage * (1 - soft),
          reduction: soft,
          hitSlot: 'vest',
          armored: true,
          nextPlate: null,
        };
      }
      if (plate.id === 'plateBroken' || plate.hp <= 0) {
        return {
          damage: rawDamage,
          reduction: 0,
          hitSlot: null,
          armored: false,
          broken: true,
          nextPlate: { id: 'plateBroken', hp: 0, maxHp: plate.maxHp },
        };
      }
      const spec = PLATE_SPECS[plate.id];
      const calWear = CALIBER_ARMOR_WEAR[opts?.caliber ?? 'ammo_556'] ?? 20;
      const nextHp = Math.max(0, plate.hp - calWear);
      const plateJustBroke = nextHp <= 0;
      const nextPlate: ArmorPlateState = plateJustBroke
        ? { id: 'plateBroken', hp: 0, maxHp: plate.maxHp }
        : { id: plate.id, hp: nextHp, maxHp: plate.maxHp };
      const reduction = spec.reduction * (0.65 + 0.35 * (plate.hp / Math.max(1, plate.maxHp)));
      return {
        damage: rawDamage * (1 - reduction),
        reduction,
        hitSlot: 'vest',
        armored: reduction > 0,
        nextPlate,
        plateJustBroke,
      };
    }

    const wear = Math.min(1, Math.max(0, wornDirt?.vest ?? 0));
    const reduction = base * (1 - wear * 0.25);
    return {
      damage: rawDamage * (1 - reduction),
      reduction,
      hitSlot: 'vest',
      armored: reduction > 0,
    };
  }

  return { damage: rawDamage, reduction: 0, hitSlot: null, armored: false };
}
