/**
 * proactive/gates.ts — pure decisions for the proactive loop's gates.
 *
 * v0.24.16 — fixes "proactive is on but Clippy never speaks". Two gates in
 * brain.ts closed on an active user from both sides:
 *
 *   1. Idle gate: `idleMs >= proactiveInterval` skipped the tick. With a short
 *      interval (15 s) a tick only ran if the user had touched input in the
 *      last 15 s.
 *   2. Interruption-cost gate: any input in the last 5 s gives cost 1.3, which
 *      is exactly the suppress line, so the tick was dropped.
 *
 * Together a tip could only fire when the user had been idle for 5 s to one
 * interval at the instant of a tick. A dropped tick had also already recorded
 * the screen as "seen", so the following ticks were skipped as
 * screen_unchanged (live log: forceFire -> lumiere_high_interruption_cost,
 * repeated).
 *
 * The intent of the cost gate stays: never talk over someone who is typing.
 * What changes is that "typing right now" DEFERS the tip to the next pause
 * instead of discarding it.
 */

/** Cost at/above which a proactive fire is held back this instant. */
export const LUMIERE_COST_SUPPRESS = 1.3;

/**
 * Cost at/above which the moment is expensive for a lasting reason (a call, a
 * presentation, Do Not Disturb): drop the tick, do not retry.
 * interruption-cost.ts: typing alone = 1.3, high-cost app = 1.4, DND = 1.5.
 */
export const LUMIERE_COST_HARD = 1.4;

/** How soon to look again after holding a tip back for typing. */
export const DEFER_RETRY_MS = 6_000;
/**
 * Quick re-checks per held-back tip. After these the tip is still not lost:
 * it stays pending and the regular check interval picks it up.
 */
export const MAX_DEFER_RETRIES = 5;

/** The user is "away" only after this long, however short the check interval. */
export const MIN_AWAY_MS = 120_000;

export type CostVerdict = 'fire' | 'defer' | 'drop';

/**
 * What to do with a tip given the interruption cost.
 *   fire  — cheap enough, speak.
 *   defer — the user is mid-input. Keep the screen "unseen" so the tip stays
 *           pending, however long the typing lasts. Never downgraded to drop:
 *           found live, a drop after the retries ran out lost the tip exactly
 *           as before the fix.
 *   drop  — call / presentation / DND: the moment is wrong for a lasting
 *           reason, let this one go.
 */
export function costVerdict(costMult: number): CostVerdict {
  if (!(costMult >= LUMIERE_COST_SUPPRESS)) return 'fire';
  return costMult >= LUMIERE_COST_HARD ? 'drop' : 'defer';
}

/** Whether a deferred tip gets one more quick re-check (else wait for the next regular tick). */
export function shouldQuickRetry(quickRetriesSoFar: number): boolean {
  return quickRetriesSoFar < MAX_DEFER_RETRIES;
}

/**
 * Idle time after which nobody is at the machine and the tick is skipped.
 * Never shorter than MIN_AWAY_MS, so a short check interval does not turn a
 * reading pause into "away".
 */
export function awayCutoffMs(proactiveIntervalMs: number): number {
  const interval = Number.isFinite(proactiveIntervalMs) ? proactiveIntervalMs : 0;
  return Math.max(interval, MIN_AWAY_MS);
}
