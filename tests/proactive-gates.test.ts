import { describe, it, expect } from 'vitest';
import { costVerdict, shouldQuickRetry, awayCutoffMs, MAX_DEFER_RETRIES, MIN_AWAY_MS } from '../src/main/proactive/gates';
import { currentInterruptionCost } from '../src/main/proactive/interruption-cost';

// Regression: "proactive is on but Clippy never speaks" (v0.24.15, live log:
// Proactive.forceFire -> Proactive.filtered lumiere_high_interruption_cost).
describe('proactive gates', () => {
  it('a user who just touched input defers the tip instead of losing it', () => {
    const cost = currentInterruptionCost({ app: 'chrome', idleSec: 1 });
    expect(costVerdict(cost)).toBe('defer');
  });

  it('a short pause lets the tip through', () => {
    expect(costVerdict(currentInterruptionCost({ app: 'chrome', idleSec: 6 }))).toBe('fire');
    expect(costVerdict(currentInterruptionCost({ app: 'chrome', idleSec: 10 }))).toBe('fire');
  });

  it('a call or presentation drops the tick with no retry', () => {
    expect(costVerdict(currentInterruptionCost({ app: 'Zoom', idleSec: 20 }))).toBe('drop');
    expect(costVerdict(currentInterruptionCost({ app: 'Microsoft PowerPoint', idleSec: 1 }))).toBe('drop');
    expect(costVerdict(currentInterruptionCost({ app: 'chrome', idleSec: 1, doNotDisturb: true }))).toBe('drop');
  });

  it('typing never drops the tip, however long it lasts (found in live testing)', () => {
    const cost = currentInterruptionCost({ app: 'chrome', idleSec: 0 });
    expect(costVerdict(cost)).toBe('defer');
    // Quick re-checks are bounded; after that the regular interval retries.
    expect(shouldQuickRetry(0)).toBe(true);
    expect(shouldQuickRetry(MAX_DEFER_RETRIES - 1)).toBe(true);
    expect(shouldQuickRetry(MAX_DEFER_RETRIES)).toBe(false);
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
      const verdict = costVerdict(currentInterruptionCost({ app: 'chrome', idleSec }));
      expect(away).toBe(false);
      expect(verdict).toBe('fire');
    }
  });
});
