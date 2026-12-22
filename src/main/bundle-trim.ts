/**
 * Splitting clippy.log for a bug report (Reports v2 §6). The old bundle
 * appended the whole log and cut it from the START at the size cap, so on a
 * busy day the newest lines (the moment of the problem) were the ones lost.
 * Here the newest lines always win: the last 30 minutes in full, then older
 * lines, with the OLDEST dropped first when the budget runs out.
 */

export const RECENT_WINDOW_MS = 30 * 60 * 1000;

export interface LogSplit {
  /** Lines from the last 30 minutes (oldest first), trimmed from the start only if they alone exceed the budget. */
  recent: string;
  /** Older lines (oldest first), trimmed from the start to fit what the budget has left. */
  older: string;
  /** Characters of log dropped (always from the oldest end). */
  trimmedOlderChars: number;
}

/** The ISO `ts` of one JSONL log line, or null when the line is not JSON or has none. */
function lineTime(line: string): number | null {
  const m = line.match(/^\{"ts":"([^"]+)"/);
  if (!m) return null;
  const t = Date.parse(m[1]);
  return Number.isNaN(t) ? null : t;
}

/** Keep the newest whole lines whose joined length (with \n) fits `budget`. */
function keepNewest(lines: string[], budget: number): string[] {
  let used = 0;
  let from = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = lines[i].length + 1;
    if (used + cost > budget) break;
    used += cost;
    from = i;
  }
  return lines.slice(from);
}

export function splitLog(content: string, nowMs: number, budget: number): LogSplit {
  const lines = content.split('\n').filter((l) => l.length > 0);
  const cutoff = nowMs - RECENT_WINDOW_MS;

  // Walk back from the newest line; a line with no timestamp belongs to the
  // window of the line before it (a stack trace, a wrapped message).
  let firstRecent = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lineTime(lines[i]);
    if (t !== null && t < cutoff) break;
    firstRecent = i;
  }
  const olderAll = lines.slice(0, firstRecent);
  const recentAll = lines.slice(firstRecent);

  const recent = keepNewest(recentAll, Math.max(0, budget));
  const recentChars = recent.join('\n').length;
  const older = keepNewest(olderAll, Math.max(0, budget - recentChars));

  const total = lines.reduce((n, l) => n + l.length + 1, 0);
  const kept = [...older, ...recent].reduce((n, l) => n + l.length + 1, 0);
  return { recent: recent.join('\n'), older: older.join('\n'), trimmedOlderChars: total - kept };
}

export const MAX_BUNDLE_CHARS = 400_000;

export interface BundleParts {
  summaryJson: string;
  systemJson: string;
  taskId: string | null;
  taskSlice: string;
  logContent: string;
  boot: string;
  crashDumps: string[];
}

/**
 * The report text (§6): summary, system info, last task slice, the last 30
 * minutes of clippy.log in full, older lines, boot.log tail, crash dumps.
 * Every part is scrubbed BEFORE it is measured, so the cap is exact and the
 * log lines are the only thing that gives way: the oldest go first.
 */
export function assembleBundle(
  p: BundleParts,
  nowMs: number,
  scrub: (s: string) => string,
  cap = MAX_BUNDLE_CHARS,
): { bundle: string; trimmedOlderChars: number } {
  const head = [
    '=== summary ===', scrub(p.summaryJson),
    '\n=== system info ===', scrub(p.systemJson),
    '\n=== last task slice ===', `task_id: ${p.taskId || '(none)'}`, scrub(p.taskSlice),
  ].join('\n');
  const tail: string[] = [];
  if (p.boot) tail.push('\n=== boot.log (last 4KB) ===', scrub(p.boot));
  if (p.crashDumps.length > 0) tail.push('\n=== crash dumps on disk ===', scrub(p.crashDumps.join('\n')));
  const tailText = tail.join('\n');

  const recentHeader = '\n=== clippy.log (last 30 min, full) ===\n';
  const olderHeader = '\n=== clippy.log (older, trimmed from the start) ===\n';
  const overhead = head.length + tailText.length + recentHeader.length + olderHeader.length + 4;
  const split = splitLog(scrub(p.logContent), nowMs, Math.max(0, cap - overhead));

  const bundle = [head, recentHeader + split.recent, olderHeader + split.older, tailText].join('\n');
  return { bundle, trimmedOlderChars: split.trimmedOlderChars };
}
