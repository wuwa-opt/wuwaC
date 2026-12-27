import { planUpgrades, type PlanInput, type PlanResponse } from './upgrade.ts';

self.onmessage = (event: MessageEvent<PlanInput>) => {
  try {
    self.postMessage({ plan: planUpgrades(event.data) } satisfies PlanResponse);
  } catch (err) {
    self.postMessage({ error: err instanceof Error ? err.message : 'Could not evaluate the rotation.' } satisfies PlanResponse);
  }
};
