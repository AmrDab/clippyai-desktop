/**
 * Client-side limits for automatic technical reports (Reports v2 §5):
 * at most 1 per 10 minutes and 3 per 24 hours per install. The server caps too.
 */
export const AUTO_MIN_GAP_MS = 10 * 60 * 1000;
export const AUTO_MAX_PER_DAY = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Send times (epoch ms) still inside the last 24 hours. */
export function recentSends(sentAt: number[], now: number): number[] {
  return sentAt.filter((t) => typeof t === 'number' && now - t < DAY_MS && t <= now);
}

export function autoReportAllowed(sentAt: number[], now: number): { ok: true } | { ok: false; reason: 'gap' | 'daily' } {
  const recent = recentSends(sentAt, now);
  if (recent.length >= AUTO_MAX_PER_DAY) return { ok: false, reason: 'daily' };
  if (recent.some((t) => now - t < AUTO_MIN_GAP_MS)) return { ok: false, reason: 'gap' };
  return { ok: true };
}

/** Automatic reports are for faults on our side: not for a cancel, an offline PC, a cap or a rejected key. */
const NOT_OURS = new Set(['cancelled', 'network', 'unreachable', 'limit_reached', 'invalid_key', 'subscription_inactive', 'feature_locked']);
export function isReportableTurnError(error: string | undefined): boolean {
  return !!error && !NOT_OURS.has(error);
}
