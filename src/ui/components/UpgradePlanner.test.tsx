import 'fake-indexeddb/auto';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadBundledSnapshot } from '../../data/index.ts';
import type { OwnedEcho } from '../../data/schema.ts';
import { standardMob } from '../../domain/damage.ts';
import type { PlanInput, PlanResponse } from '../../optimizer/upgrade.ts';
import { useCalculatorStore } from '../../state/calculator.ts';
import { UpgradePlanner } from './UpgradePlanner.tsx';

const snapshot = loadBundledSnapshot();
const character = snapshot.characters.find((c) => c.id === 'jiyan')!;
const weapon = snapshot.weapons.find((w) => w.id === 'verdant-summit')!;
const picks = ['hooscamp', 'chirpuff', 'traffic-illuminator', 'dwarf-cassowary', 'fusion-warrior'];
const inventory = new Map<string, OwnedEcho>([...picks, 'whiff-whaff'].map((id) => [id, {
  id, echoDefId: id, cost: 1, sonataId: 'sierra-gale', level: 5, rarity: 5,
  mainStat: { stat: 'atkPct', value: 0.06 }, substats: [{ stat: 'atk', value: 40 }],
  equippedTo: null, origin: 'manual',
}]));
const props = {
  picks, inventory, snapshot,
  context: {
    character, weapon, sonataSets: snapshot.sonataSets, enemy: standardMob(90),
    roster: { characterId: character.id, level: 90, ascension: 6, resonanceChain: 0, forteLevels: {},
      weaponId: weapon.id, weaponLevel: 90, weaponRank: 1 },
    blocks: [{ id: 'b', skillId: '1001101', motionName: 'Stage 1 DMG', forteLevel: 10, activeBuffIds: [] }],
    buffs: [], globalBuffIds: [], crit: 'expected' as const, rotationTime: 10,
  },
};

const jobs: PlannerWorker[] = [];
const latest = () => jobs.at(-1)!;
class PlannerWorker {
  input!: PlanInput;
  onmessage!: (event: { data: PlanResponse }) => void;
  terminate = vi.fn();
  postMessage(input: PlanInput) {
    jobs.push(this);
    this.input = input;
  }
  reply(data: PlanResponse) {
    act(() => this.onmessage({ data }));
  }
}

beforeEach(() => {
  jobs.length = 0;
  vi.stubGlobal('Worker', PlannerWorker);
  useCalculatorStore.setState({ minStatTexts: {} });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

it('requires a complete loadout and discards old responses on changes and cancellation', () => {
  const { rerender } = render(<UpgradePlanner {...props} picks={picks.slice(1)} />);
  click('Echo upgrades and farming');
  expect(screen.getByText(/Pick five different Echoes/)).toBeTruthy();
  rerender(<UpgradePlanner {...props} />);
  click('Analyze upgrades');
  const old = latest();
  expect(old.input.candidate?.id).toBe(picks[0]);
  fireEvent.change(screen.getByLabelText(/Unfinished 5/), { target: { value: 'whiff-whaff' } });
  expect(old.terminate).toHaveBeenCalledOnce();
  click('Analyze upgrades');
  expect(latest().input.candidate?.id).toBe('whiff-whaff');
  old.reply({ error: 'stale' });
  click('Cancel analysis');
  expect(latest().terminate).toHaveBeenCalledOnce();
  latest().reply({ error: 'stale' });
  expect(screen.queryByText('stale')).toBeNull();
  click('Analyze upgrades');
  latest().reply({ error: 'Invalid rotation' });
  expect(screen.getByText('Invalid rotation')).toBeTruthy();
});

it('reports owned matches outside the loadout and clears results when minimum stats change', () => {
  render(<UpgradePlanner {...props} />);
  click('Echo upgrades and farming');
  fireEvent.change(screen.getByLabelText(/Unfinished 5/), { target: { value: '' } });
  fireEvent.change(screen.getByLabelText(/Sonata to farm/), { target: { value: 'sierra-gale' } });
  click('Analyze upgrades');
  expect(latest().input.candidate).toBeUndefined();
  expect(latest().input.farmSet).toBe('sierra-gale');
  latest().reply({ plan: {
    baseline: 100, skippedSlots: [],
    targets: [{ slot: 2, before: 120, after: 150, definitions: [picks[0], 'whiff-whaff'],
      mainStat: { stat: 'atkPct', value: 0.18 }, cost: 1, sonataId: 'sierra-gale' }],
  } });
  expect(latest().terminate).toHaveBeenCalledOnce();
  expect(screen.getByText('+30 DPR (+25%)')).toBeTruthy();
  expect(screen.getByText(/1 matching copy outside this loadout/)).toBeTruthy();
  act(() => { useCalculatorStore.setState({ minStatTexts: { critRate: '70' } }); });
  expect(screen.queryByText('Farming targets')).toBeNull();
  click('Analyze upgrades');
  expect(latest().input.minimums).toEqual({ critRate: 0.7 });
});
