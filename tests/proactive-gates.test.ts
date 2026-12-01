import { describe, it, expect } from 'vitest';
import { costVerdict, awayCutoffMs, MAX_DEFER_RETRIES, MIN_AWAY_MS } from '../src/main/proactive/gates';
import { currentInterruptionCost } from '../src/main/proactive/interruption-cost';

// Regression: "proactive is on but Clippy never speaks" (v0.24.15, live log:
// Proactive.forceFire -> Proactive.filtered lumiere_high_interruption_cost).
describe('proactive gates', () => {
  it('a user who just touched input defers the tip instead of losing it', () => {
    const cost = currentInterruptionCost({ app: 'chrome', idleSec: 1 });
    expect(costVerdict(cost, 0)).toBe('defer');
  });

  it('a short pause lets the tip through', () => {
    expect(costVerdict(currentInterruptionCost({ app: 'chrome', idleSec: 6 }), 0)).toBe('fire');
    expect(costVerdict(currentInterruptionCost({ app: 'chrome', idleSec: 10 }), 3)).toBe('fire');
  });

  it('a call or presentation drops the tick with no retry', () => {
    expect(costVerdict(currentInterruptionCost({ app: 'Zoom', idleSec: 20 }), 0)).toBe('drop');
    expect(costVerdict(currentInterruptionCost({ app: 'Microsoft PowerPoint', idleSec: 1 }), 0)).toBe('drop');
    expect(costVerdict(currentInterruptionCost({ app: 'chrome', idleSec: 1, doNotDisturb: true }), 0)).toBe('drop');
  });

  it('gives up deferring after the retry budget', () => {
    const cost = currentInterruptionCost({ app: 'chrome', idleSec: 0 });
    expect(costVerdict(cost, MAX_DEFER_RETRIES - 1)).toBe('defer');
    expect(costVerdict(cost, MAX_DEFER_RETRIES)).toBe('drop');
  });

  it('a short check interval does not make a reading pause count as away', () => {
    expect(awayCutoffMs(15_000)).toBe(MIN_AWAY_MS);
    expect(awayCutoffMs(10_000)).toBe(MIN_AWAY_MS);
    expect(awayCutoffMs(300_000)).toBe(300_000);
    expect(awayCutoffMs(Number.NaN)).toBe(MIN_AWAY_MS);
  });

  it('there is a firing window at every allowed interval (10 s to 300 s)', () => {
    for (const interval of [10_000, 15_000, 60_000, 180_000, 300_000]) {
      const idleSec = 6; // paused for a moment
      const away = idleSec * 1000 >= awayCutoffMs(interval);
      const verdict = costVerdict(currentInterruptionCost({ app: 'chrome', idleSec }), 0);
      expect(away).toBe(false);
      expect(verdict).toBe('fire');
    }
  });
});
