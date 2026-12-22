/**
 * Hang detection for a running task (Reports v2 §5, GitHub #58): a task that
 * shows no sign of life for 120 s is ended visibly instead of waiting forever.
 * "Sign of life" is a task / turn / tool log line under the task's id
 * (logger.ts keeps the time), an approval card waiting on the user, or a running tool's heartbeat.
 * Pure: the clock, the timers and the hang action are injected.
 */

export const HANG_IDLE_MS = 120_000;
export const WATCH_POLL_MS = 10_000;

export interface WatchdogOptions {
  /** Epoch ms of the most recent sign of life. */
  lastActivity: () => number;
  /** True while the user is the one being waited on (an approval card is open). */
  waitingOnUser: () => boolean;
  onHang: () => void;
  idleMs?: number;
  pollMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/** Starts the watch; returns the function that stops it. `onHang` fires at most once. */
export function startTaskWatchdog(o: WatchdogOptions): () => void {
  const now = o.now ?? Date.now;
  const set = o.setTimer ?? ((fn, ms) => setInterval(fn, ms));
  const clear = o.clearTimer ?? ((t) => clearInterval(t as ReturnType<typeof setInterval>));
  const idleMs = o.idleMs ?? HANG_IDLE_MS;
  let fired = false;
  const timer = set(() => {
    if (fired || o.waitingOnUser()) return;
    if (now() - o.lastActivity() >= idleMs) {
      fired = true;
      clear(timer);
      o.onHang();
    }
  }, o.pollMs ?? WATCH_POLL_MS);
  if (typeof (timer as { unref?: () => void })?.unref === 'function') (timer as { unref: () => void }).unref();
  return () => { fired = true; clear(timer); };
}

/**
 * Runs `run` while ticking `touch` every `everyMs`, for at most `maxMs`: a slow
 * tool (a 2-minute desktop task) is not a hang, a tool stuck for minutes is.
 */
export async function withHeartbeat<T>(touch: () => void, run: () => Promise<T>, everyMs = 30_000, maxMs = 300_000): Promise<T> {
  const started = Date.now();
  const t = setInterval(() => { if (Date.now() - started < maxMs) touch(); }, everyMs);
  try { return await run(); } finally { clearInterval(t); }
}
