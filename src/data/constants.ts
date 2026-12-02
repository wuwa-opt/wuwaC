/**
 * Data layer: schema-free constant tuples shared by `schema.ts` and the
 * domain layer so runtime modules (including `optimizer.worker`) never pull
 * `zod` or schema definitions just to enumerate attributes or stat keys.
 */

export const ATTRIBUTES = [
  'Glacio',
  'Fusion',
  'Electro',
  'Aero',
  'Spectro',
  'Havoc',
] as const;

export const STAT_KEYS = [
  'hp',
  'hpPct',
  'atk',
  'atkPct',
  'def',
  'defPct',
  'critRate',
  'critDmg',
  'energyRegen',
  'healingBonus',
  'dmgBonus:Glacio',
  'dmgBonus:Fusion',
  'dmgBonus:Electro',
  'dmgBonus:Aero',
  'dmgBonus:Spectro',
  'dmgBonus:Havoc',
  'dmgBonus:basic',
  'dmgBonus:heavy',
  'dmgBonus:skill',
  'dmgBonus:liberation',
  'dmgBonus:intro',
  'dmgBonus:outro',
  'dmgBonus:echo',
  'dmgBonus:coordinated',
  'amplify',
  'negativeStatusAmplify',
  'tuneBreakBoost',
  'defIgnore',
  'defReduction',
  'resistancePenetration',
  'specialBase',
  'specialBonus',
] as const;
