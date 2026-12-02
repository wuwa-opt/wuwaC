import {
  BUFF_PRESETS,
  isAutoApplied,
  resolvePresetMods,
  type BuffPreset,
} from '../data/buffPresets.ts';
import {
  CHAIN_COMBAT_PRESETS,
  type ChainNotePreset,
  type ChainPreset,
  type ChainSheetPreset,
} from '../data/chainPresets.ts';
import { STAT_KEYS } from '../data/constants.ts';
import type {
  CharacterData,
  OwnedEcho,
  RosterEntry,
  SonataSetData,
  StatKey,
  WeaponData,
} from '../data/schema.ts';

/**
 * Domain layer: stat-sheet aggregation (reference doc §1).
 * Pure functions, no React. Units: ratios are decimals, flats are raw.
 */

/** Aggregated combat stats for one character in one loadout. */
export type StatSheet = Record<StatKey, number>;

/** Zeroed sheet. Documented base values (crit 5%/150%) are seeded in `computeStats`, not here. */
export function emptySheet(): StatSheet {
  const sheet = {} as StatSheet;
  for (let i = 0; i < STAT_KEYS.length; i += 1) sheet[STAT_KEYS[i]] = 0;
  return sheet;
}

/**
 * Curve lookup honoring ascension at exact breakpoint levels. Curves
 * carry post-ascension `.5` tiers (verified: 20.5/40.5/…/80.5); the k-th
 * breakpoint tier (1-based, data order) resolves iff ascension >= k.
 * Non-breakpoint levels behave exactly like `lookupCurve` (post-tier
 * values are already baked into the entries above each breakpoint).
 */
export function lookupAscendedCurve(
  points: { level: number; value: number }[],
  level: number,
  ascension: number,
): number {
  const tiers = [...new Set(points.filter((p) => !Number.isInteger(p.level)).map((p) => Math.floor(p.level)))].sort(
    (a, b) => a - b,
  );
  const rank = tiers.indexOf(level) + 1;
  const probe = rank > 0 && ascension >= rank ? level + 0.5 : level;
  return lookupCurve(points, probe);
}

/** Last curve point at or below `level` (ascension `.5` tiers included). Throws when below the first point. */
export function lookupCurve(points: { level: number; value: number }[], level: number): number {
  let found: number | null = null;
  for (const p of points) {
    if (p.level <= level) found = p.value;
    else break;
  }
  if (found === null) throw new Error(`no curve entry at or below level ${level}`);
  return found;
}

export interface BaseStats {
  hp: number;
  atk: number;
  def: number;
}

/**
 * Character base stats at (level, ascension).
 *
 * Curves carry duplicate levels at ascension breakpoints (verified:
 * 20/40/50/60/70/80, pre-ascension entry first). The k-th duplicated level
 * (1-based) resolves to its post-ascension entry iff ascension >= k.
 */
export function getBaseStatsAtLevel(
  character: CharacterData,
  level: number,
  ascension: number,
): BaseStats {
  const counts = new Map<number, number>();
  for (const e of character.baseStats) counts.set(e.level, (counts.get(e.level) ?? 0) + 1);
  const dupLevels = [...counts.entries()]
    .filter(([, n]) => n > 1)
    .map(([lv]) => lv)
    .sort((a, b) => a - b);
  const atLevel = character.baseStats.filter((e) => e.level === level);
  if (atLevel.length > 1) {
    const rank = dupLevels.indexOf(level) + 1;
    const entry = ascension >= rank ? atLevel[atLevel.length - 1] : atLevel[0];
    return { hp: entry.hp, atk: entry.atk, def: entry.def };
  }
  const pool =
    atLevel.length > 0 ? atLevel : character.baseStats.filter((e) => e.level <= level);
  if (pool.length === 0) throw new Error(`no base stats at or below level ${level}`);
  const entry = pool[pool.length - 1];
  return { hp: entry.hp, atk: entry.atk, def: entry.def };
}

/**
 * Total ATK (Fandom wiki ATK page, CC-BY-SA):
 * ATK = (BaseATK_character + BaseATK_weapon) × (1 + BonusATKPercent) + FlatBonusATK
 */
export function computeAtk(
  baseCharacterAtk: number,
  baseWeaponAtk: number,
  sheet: StatSheet,
): number {
  return (baseCharacterAtk + baseWeaponAtk) * (1 + sheet.atkPct) + sheet.atk;
}

/**
 * Total Max HP (Fandom wiki HP page, CC-BY-SA):
 * MaxHP = BaseHP_character × (1 + %HPBonus) + HPFlatBonus.
 * No weapon base exists — weapons only contribute via secondary/passive,
 * which already flow into sheet.hpPct/sheet.hp. Parallel to computeAtk,
 * the character base stays OUT of the sheet (see computeStats).
 */
export function computeHp(baseCharacterHp: number, sheet: StatSheet): number {
  return baseCharacterHp * (1 + sheet.hpPct) + sheet.hp;
}

/**
 * Total DEF, parallel to HP (no explicit wiki formula page; Stats page
 * confirms DEF-scaling skills exist and no weapon carries a DEF base —
 * all weapons contribute ATK base + one secondary only):
 * DEF = BaseDEF_character × (1 + %DEFBonus) + DEFFlatBonus.
 */
export function computeDef(baseCharacterDef: number, sheet: StatSheet): number {
  return baseCharacterDef * (1 + sheet.defPct) + sheet.def;
}

/**
 * Ability stat for a scaling tag. ATK includes the weapon base; HP/DEF do
 * not (see computeHp/computeDef). Bases flow separately from the sheet —
 * exactly like computeAtk — so the sheet carries bonuses only.
 */
export function computeAbilityStat(
  scaling: 'ATK' | 'HP' | 'DEF',
  bases: { atkCharacter: number; atkWeapon: number; hpCharacter: number; defCharacter: number },
  sheet: StatSheet,
): number {
  switch (scaling) {
    case 'ATK':
      return computeAtk(bases.atkCharacter, bases.atkWeapon, sheet);
    case 'HP':
      return computeHp(bases.hpCharacter, sheet);
    case 'DEF':
      return computeDef(bases.defCharacter, sheet);
  }
}

export interface ComputeStatsResult {
  sheet: StatSheet;
  /** Base ATK inputs for `computeAtk`, resolved at the roster levels. */
  baseAtk: { character: number; weapon: number };
  /** Base HP/DEF inputs for `computeHp`/`computeDef` (no weapon base exists). */
  baseHp: { character: number };
  baseDef: { character: number };
  /**
   * Effects seen but not applied (untranscribed conditional/custom sonata
   * bonuses, weapon passives, chain ranks). Surfaced, never silently dropped.
   */
  warnings: string[];
  /**
   * Transcribed full-uptime/stack assumptions applied to the sheet
   * (wielded weapon passive, met Sonata thresholds, main-slot Echo,
   * chain ranks). Rendered next to the score so applied optimism is
   * never silent.
   */
  appliedAssumptions: string[];
}

export interface ComputeStatsInput {
  character: CharacterData;
  weapon: WeaponData;
  roster: RosterEntry;
  echoes: OwnedEcho[];
  sonataSets: SonataSetData[];
  /** Slot-1 echo: its transcribed main-slot bonus applies (other slots never do). */
  mainEcho?: OwnedEcho;
}

/**
 * Auto-applied transcription lookups, built once. `computeStats` runs in
 * the optimizer hot loop, so these are Maps — never a linear preset scan.
 */
const WEAPON_PRESETS = new Map<string, BuffPreset>();
const SONATA_PRESETS = new Map<string, BuffPreset>();
const ECHO_PRESETS = new Map<string, BuffPreset>();
for (const preset of BUFF_PRESETS) {
  if (!isAutoApplied(preset)) continue;
  if (preset.source === 'Weapon') WEAPON_PRESETS.set(preset.sourceRef, preset);
  else if (preset.source === 'Sonata' && preset.sonataPieceCount !== undefined) {
    SONATA_PRESETS.set(`${preset.sourceRef}@${preset.sonataPieceCount}`, preset);
  } else if (preset.source === 'Echo') ECHO_PRESETS.set(preset.sourceRef, preset);
}
/** Chain transcriptions by `${characterId}@${rank}` (all scopes — sheet applies here, others silence warnings). */
const CHAIN_BY_RANK = new Map<string, ChainPreset[]>();
for (const preset of CHAIN_COMBAT_PRESETS) {
  const key = `${preset.characterId}@${preset.rank}`;
  const list = CHAIN_BY_RANK.get(key);
  if (list) list.push(preset);
  else CHAIN_BY_RANK.set(key, [preset]);
}

/**
 * Whether `computeStats` would apply a main-slot bonus for this character
 * holding this echo definition in slot 1. Lets the optimizer bound its
 * best-main rescoring to carriers instead of all five slots.
 */
export function hasMainEchoBonus(characterId: string, echoDefId: string): boolean {
  const preset = ECHO_PRESETS.get(echoDefId);
  return (
    preset !== undefined &&
    (preset.requiresCharacterIds === undefined || preset.requiresCharacterIds.includes(characterId))
  );
}

/** One-line disclosure for an applied preset, e.g. "Verdant Summit R5 — full stacks (2)". */
function describeApplied(
  preset: BuffPreset,
  resolution: { weaponRank?: number },
): string {
  const rank = preset.mods.some((m) => m.valuesByRank) ? ` R${resolution.weaponRank ?? 5}` : '';
  return preset.assumption ? `${preset.label}${rank} — ${preset.assumption}` : `${preset.label}${rank}`;
}

/** One-line disclosure for an applied chain rank, e.g. "Jiyan S3 — Full uptime on the 8s window …". */
function describeChainApplied(characterName: string, entry: ChainSheetPreset): string {
  const head = `${characterName} S${entry.rank}`;
  return entry.assumption ? `${head} — ${entry.assumption}` : head;
}

/**
 * Aggregate a full loadout into a StatSheet: character base + weapon
 * (ATK curve + secondary) + forte nodes + resonance chain + echo
 * main/secondary/substats + triggered Sonata bonuses.
 *
 * Assumptions (TODOs, all warned or documented):
 * - Forte nodes are all active — `RosterEntry` tracks no unlock state yet.
 * - Weapon uses the last curve entry at/below its level (no weapon
 *   ascension tracked yet — same TODO class as character ascension).
 * - Transcribed `conditional`/`custom` effects (wielded weapon passive, met
 *   Sonata thresholds, slot-1 Echo bonus) auto-apply at full stacks and
 *   full uptime, disclosed via `appliedAssumptions`; untranscribed ones warn.
 */
export function computeStats(input: ComputeStatsInput): ComputeStatsResult {
  const { character, weapon, roster, echoes, sonataSets, mainEcho } = input;
  const sheet = emptySheet();
  const warnings: string[] = [];
  const appliedAssumptions: string[] = [];
  const add = (stat: StatKey, value: number): void => {
    sheet[stat] += value;
  };
  const resolution = { weaponRank: roster.weaponRank, attribute: character.attribute };
  const applyPreset = (preset: BuffPreset): void => {
    for (const mod of resolvePresetMods(preset, resolution)) add(mod.stat, mod.value);
    appliedAssumptions.push(describeApplied(preset, resolution));
  };
  const gateAllows = (preset: BuffPreset): boolean =>
    preset.requiresCharacterIds === undefined || preset.requiresCharacterIds.includes(character.id);

  // Documented bases (reference doc §1/§6). Other stats start at 0 —
  // no base Energy Regen etc. is documented, so none is seeded.
  sheet.critRate += 0.05;
  sheet.critDmg += 1.5;

  const base = getBaseStatsAtLevel(character, roster.level, roster.ascension);
  // Character bases stay OUT of the sheet (bonuses only) — they flow through
  // computeAtk/computeHp/computeDef's base × (1+pct) + flat formulas, exactly
  // like base ATK already did. (Previously sheet.hp/sheet.def were seeded
  // with the base; v2 aligns all three stats.)


  const weaponAscension = roster.weaponAscension ?? 0;
  const weaponAtk = lookupAscendedCurve(weapon.atkByLevel, roster.weaponLevel, weaponAscension);
  if (weapon.secondaryStat) {
    add(
      weapon.secondaryStat.stat,
      lookupAscendedCurve(weapon.secondaryStat.byLevel, roster.weaponLevel, weaponAscension),
    );
  }
  if (weapon.passive.effect.kind === 'stat') {
    add(weapon.passive.effect.stat, scaledByRank(weapon.passive.effect.value, roster.weaponRank));
  }
  const weaponPreset = WEAPON_PRESETS.get(weapon.id);
  if (weaponPreset && gateAllows(weaponPreset)) {
    applyPreset(weaponPreset);
  } else if (weapon.passive.effect.kind !== 'stat') {
    warnings.push(`weapon passive "${weapon.passive.name}" not applied (${weapon.passive.effect.kind})`);
  }

  // Forte unlocks are user-declared (the provider ships no gating data);
  // an absent id set keeps the legacy all-active behavior.
  const unlocked = roster.forteUnlockedIds === undefined ? null : new Set(roster.forteUnlockedIds);
  for (const node of character.forteNodes) {
    if (unlocked !== null && !unlocked.has(node.id)) continue;
    add(node.stat, node.value);
  }

  for (const rank of character.resonanceChain) {
    if (rank.rank > roster.resonanceChain) continue;
    if (rank.effect.kind === 'stat') add(rank.effect.stat, rank.effect.value);
    const chainEntries = CHAIN_BY_RANK.get(`${character.id}@${rank.rank}`) ?? [];
    for (const entry of chainEntries) {
      if (entry.scope !== 'sheet') continue;
      for (const mod of entry.mods) add(mod.stat, mod.value);
      appliedAssumptions.push(describeChainApplied(character.name, entry));
    }
    if (rank.effect.kind !== 'stat') {
      const isNote = (e: ChainPreset): e is ChainNotePreset => e.scope === 'note';
      const modeled = chainEntries.some((e) => !isNote(e) || e.appliedElsewhere !== undefined);
      if (chainEntries.length === 0) {
        warnings.push(`resonance chain S${rank.rank} "${rank.name}" not applied (${rank.effect.kind})`);
      } else if (!modeled) {
        const reason = chainEntries.find(isNote)?.reason ?? 'untranscribed';
        warnings.push(`resonance chain S${rank.rank} "${rank.name}" not modeled: ${reason}`);
      }
    }
  }

  for (const echo of echoes) {
    add(echo.mainStat.stat, echo.mainStat.value);
    if (echo.secondMainStat) add(echo.secondMainStat.stat, echo.secondMainStat.value);
    for (const sub of echo.substats) add(sub.stat, sub.value);
  }

  // Sonata piece counts use distinct Echo definitions — duplicate copies of
  // the exact same Echo do not count twice (reference doc §3).
  const piecesBySonata = new Map<string, Set<string>>();
  for (const echo of echoes) {
    let set = piecesBySonata.get(echo.sonataId);
    if (!set) {
      set = new Set();
      piecesBySonata.set(echo.sonataId, set);
    }
    set.add(echo.echoDefId);
  }
  for (const set of sonataSets) {
    const pieces = piecesBySonata.get(set.id)?.size ?? 0;
    if (pieces === 0) continue;
    for (const bonus of set.bonuses) {
      if (bonus.pieceCount > pieces) continue;
      if (bonus.effect.kind === 'stat') {
        add(bonus.effect.stat, bonus.effect.value);
        continue;
      }
      const preset = SONATA_PRESETS.get(`${set.id}@${bonus.pieceCount}`);
      if (preset && gateAllows(preset)) applyPreset(preset);
      else warnings.push(`sonata "${set.name}" ${bonus.pieceCount}pc not applied (${bonus.effect.kind})`);
    }
  }

  if (mainEcho) {
    const preset = ECHO_PRESETS.get(mainEcho.echoDefId);
    if (preset && gateAllows(preset)) applyPreset(preset);
  }

  return {
    sheet,
    baseAtk: { character: base.atk, weapon: weaponAtk },
    baseHp: { character: base.hp },
    baseDef: { character: base.def },
    warnings,
    appliedAssumptions,
  };
}

/**
 * Scale a rank-1 structured value to the owned refinement rank.
 * Structured passives are stored at rank 1; refinement scaling is linear
 * in the count of owned copies — TODO: verify linearity per weapon once a
 * structured passive ships (today every passive is `custom`, so this is
 * forward-looking scaffolding, exercised by unit tests).
 */
export function scaledByRank(rankOneValue: number, rank: number): number {
  if (!Number.isInteger(rank) || rank < 1 || rank > 5) {
    throw new Error(`weapon rank must be 1-5, got ${rank}`);
  }
  return rankOneValue * rank;
}
