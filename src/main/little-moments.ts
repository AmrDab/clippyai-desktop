/**
 * little-moments.ts — Clippy's scripted moments: no model call, ever.
 *
 * Owner 2026-12-13: "too dependent on AI to power him… scripts to make him
 * seem more alive… don't overcomplicate." Ideas from Stretchly (BSD-2: a focus
 * streak ends after 5 min idle; a shuffle bag for lines) and Shimeji-ee (BSD:
 * weighted pick among the behaviours whose condition holds). No code copied.
 *
 * Pure: no Electron imports. scheduler.ts gathers the context, shows the
 * bubble and runs the button actions; this file only decides.
 */

export interface MomentContext {
  now: number;
  /** 0 = Sunday … 6 = Saturday (local). */
  weekday: number;
  /** Local hour 0-23. */
  hour: number;
  /** Minutes since the user was last away 5+ minutes (or locked the PC). */
  focusMin: number;
  onBattery: boolean;
  /** 0-100, or null when unknown. */
  batteryPct: number | null;
  /** Free space on the home drive in GB, or null when unknown. */
  freeDiskGB: number | null;
  /** Top-level Downloads files older than 30 days (count and total GB). */
  oldDownloads: { count: number; gb: number } | null;
  /** First name from the profile, or ''. */
  name: string;
}

export type MomentAction = 'open-youtube' | 'tidy-downloads' | 'open-storage' | 'dismiss';

export interface MomentButton { label: string; action: MomentAction; primary?: boolean }

export interface Moment {
  id: string;
  /** Warnings jump the queue and skip the daily cap and the gap between moments. */
  kind: 'warning' | 'moment';
  when: (c: MomentContext) => boolean;
  cooldownMin: number;
  /** Relative weight in the random pick (warnings: order wins instead). */
  weight: number;
  /** Shown at most once a day per slot (time-of-day moments share a slot). */
  slot?: 'morning' | 'evening' | 'friday';
  lines: string[];
  buttons?: MomentButton[];
  animate: string;
}

const NOT_NOW: MomentButton = { label: 'Not now', action: 'dismiss' };

export const MOMENTS: Moment[] = [
  // ── Warnings ──────────────────────────────────────────────────
  {
    id: 'battery-low', kind: 'warning', cooldownMin: 30, weight: 1, animate: 'GetAttention',
    when: (c) => c.onBattery && c.batteryPct !== null && c.batteryPct <= 15,
    lines: [
      'Battery is at {battery}%. Might be time to plug in.',
      "Heads up: {battery}% battery left. I'd find a charger.",
      'Only {battery}% battery. Save your work, just in case.',
    ],
  },
  {
    id: 'disk-low', kind: 'warning', cooldownMin: 24 * 60, weight: 1, animate: 'GetAttention',
    when: (c) => c.freeDiskGB !== null && c.freeDiskGB < 10,
    lines: [
      'Your drive is down to {freeGB} GB free. Want to see what is taking the space?',
      'Only {freeGB} GB of disk left. Things slow down when it fills up.',
    ],
    buttons: [{ label: 'Open storage settings', action: 'open-storage', primary: true }, NOT_NOW],
  },
  // ── Break ─────────────────────────────────────────────────────
  {
    id: 'break', kind: 'moment', cooldownMin: 120, weight: 3, animate: 'GestureUp',
    when: (c) => c.focusMin >= 90 && c.hour >= 8 && c.hour < 23,
    lines: [
      "You've been at it for {focus}. Stretch break? I can put something on while you rest.",
      '{focus} straight! Your eyes could use a few minutes off. Something to watch?',
      'Time for a breather? {focus} is a long stretch. I can find you a video.',
      'Quick break? Stand up, refill your water, maybe a short video. You earned it.',
    ],
    buttons: [{ label: '▶ Open YouTube', action: 'open-youtube', primary: true }, NOT_NOW],
  },
  // ── Housekeeping ──────────────────────────────────────────────
  {
    id: 'downloads-tidy', kind: 'moment', cooldownMin: 3 * 24 * 60, weight: 2, animate: 'CheckingSomething',
    when: (c) => c.oldDownloads !== null && (c.oldDownloads.count >= 40 || c.oldDownloads.gb >= 2),
    lines: [
      'Your Downloads folder has {oldCount} files older than a month. Want me to move them into one folder?',
      'Downloads is getting crowded: {oldCount} old files. I can tuck them into a dated folder. Nothing gets deleted.',
    ],
    buttons: [{ label: '🧹 Tidy Downloads', action: 'tidy-downloads', primary: true }, NOT_NOW],
  },
  // ── Time of day ───────────────────────────────────────────────
  {
    id: 'monday-morning', kind: 'moment', cooldownMin: 0, weight: 4, slot: 'morning', animate: 'Wave',
    when: (c) => c.weekday === 1 && c.hour >= 6 && c.hour < 11,
    lines: [
      'Happy Monday{comma_name}! New week, clean slate.',
      'Morning{comma_name}. Mondays are easier with coffee. And a paperclip.',
      "It's Monday{comma_name}. Let's ease into it.",
    ],
  },
  {
    id: 'morning', kind: 'moment', cooldownMin: 0, weight: 2, slot: 'morning', animate: 'Wave',
    when: (c) => c.hour >= 6 && c.hour < 11,
    lines: [
      'Good morning{comma_name}! What is first on the list?',
      'Morning{comma_name}. I am here if you need anything.',
      'Hey{comma_name}, good morning! Coffee first, then the world.',
      'Rise and shine{comma_name}. Let us make today a good one.',
    ],
  },
  {
    id: 'friday', kind: 'moment', cooldownMin: 0, weight: 3, slot: 'friday', animate: 'Congratulate',
    when: (c) => c.weekday === 5 && c.hour >= 14 && c.hour < 19,
    lines: [
      "It's Friday afternoon{comma_name}. The weekend is in sight!",
      'Friday! Anything you want wrapped up before the weekend?',
      'Almost the weekend{comma_name}. You made it through another week.',
    ],
  },
  {
    id: 'evening', kind: 'moment', cooldownMin: 0, weight: 2, slot: 'evening', animate: 'Wave',
    when: (c) => c.hour >= 18 && c.hour < 23,
    lines: [
      'Evening{comma_name}. Winding down soon?',
      'Long day? Do not forget to save your work before you stop.',
      'Good evening{comma_name}. Anything I can help you finish up?',
    ],
  },
];

// ── Per-moment memory ──────────────────────────────────────────

export interface MomentMemory {
  lastShown: number;
  /** "Less of this" level: cooldown x4 per level, 3 = off. */
  level: number;
  /** Times shown and closed with no click, in a row. */
  ignored: number;
  /** Shuffle bag of line indexes still to show, and the last index shown. */
  bag: number[];
  lastLine: number;
}

export interface MomentsState {
  moments: Record<string, MomentMemory>;
  /** Slot -> local YYYY-MM-DD it was last used. */
  slotDay: Record<string, string>;
  lastAnyAt: number;
  /** Local YYYY-MM-DD and how many non-warning moments were shown that day. */
  day: string;
  shownToday: number;
}

export const LEVEL_OFF = 3;
export const IGNORES_PER_LEVEL = 3;
export const GAP_MIN = 20;
export const DAILY_CAP = 6;

export function emptyState(): MomentsState {
  return { moments: {}, slotDay: {}, lastAnyAt: 0, day: '', shownToday: 0 };
}

function mem(state: MomentsState, id: string): MomentMemory {
  return state.moments[id] ?? (state.moments[id] = { lastShown: 0, level: 0, ignored: 0, bag: [], lastLine: -1 });
}

export function localDay(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Cooldown after "less of this": x4 per level. */
export function effectiveCooldownMin(m: Moment, level: number): number {
  return m.cooldownMin * Math.pow(4, level);
}

/** Eligible to show now (its own rules only; the runner checks the user is free). */
export function isEligible(m: Moment, c: MomentContext, state: MomentsState): boolean {
  const mm = state.moments[m.id];
  if (mm && mm.level >= LEVEL_OFF) return false;
  if (m.slot && state.slotDay[m.slot] === localDay(c.now)) return false;
  if (mm && mm.lastShown > 0 && c.now - mm.lastShown < effectiveCooldownMin(m, mm.level) * 60_000) return false;
  if (m.kind === 'moment') {
    if (state.lastAnyAt > 0 && c.now - state.lastAnyAt < GAP_MIN * 60_000) return false;
    if (state.day === localDay(c.now) && state.shownToday >= DAILY_CAP) return false;
  }
  return m.when(c);
}

/** Warnings first (in list order), else a weighted random pick. */
export function pickMoment(c: MomentContext, state: MomentsState, rand: () => number = Math.random, list: Moment[] = MOMENTS): Moment | null {
  const eligible = list.filter((m) => isEligible(m, c, state));
  const warning = eligible.find((m) => m.kind === 'warning');
  if (warning) return warning;
  const total = eligible.reduce((s, m) => s + m.weight, 0);
  if (total <= 0) return null;
  let r = rand() * total;
  for (const m of eligible) {
    r -= m.weight;
    if (r < 0) return m;
  }
  return eligible[eligible.length - 1];
}

/** Next line index from the shuffle bag; never the same line twice in a row. */
export function nextLine(m: Moment, state: MomentsState, rand: () => number = Math.random): number {
  const mm = mem(state, m.id);
  if (mm.bag.length === 0) {
    const bag = m.lines.map((_, i) => i);
    for (let i = bag.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [bag[i], bag[j]] = [bag[j], bag[i]];
    }
    // The bag is popped from the end: keep the last-shown line off the top.
    if (bag.length > 1 && bag[bag.length - 1] === mm.lastLine) [bag[0], bag[bag.length - 1]] = [bag[bag.length - 1], bag[0]];
    mm.bag = bag;
  }
  const idx = mm.bag.pop() as number;
  mm.lastLine = idx;
  return idx;
}

function humanMinutes(min: number): string {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  if (h === 0) return `${m} minutes`;
  const hs = h === 1 ? '1 hour' : `${h} hours`;
  return m < 5 ? hs : `${hs} ${m} minutes`;
}

export function fillLine(template: string, c: MomentContext): string {
  return template
    .replace('{comma_name}', c.name ? `, ${c.name}` : '')
    .replace('{focus}', humanMinutes(c.focusMin))
    .replace('{battery}', String(c.batteryPct ?? ''))
    .replace('{freeGB}', c.freeDiskGB === null ? '' : String(Math.max(0, Math.round(c.freeDiskGB * 10) / 10)))
    .replace('{oldCount}', String(c.oldDownloads?.count ?? ''))
    .replace(/^(\w)/, (s) => s.toUpperCase());
}

/** Record that a moment was shown. Returns the text to say. */
export function markShown(m: Moment, c: MomentContext, state: MomentsState, rand: () => number = Math.random): string {
  const text = fillLine(m.lines[nextLine(m, state, rand)], c);
  const mm = mem(state, m.id);
  mm.lastShown = c.now;
  if (m.slot) state.slotDay[m.slot] = localDay(c.now);
  if (m.kind === 'moment') {
    const today = localDay(c.now);
    if (state.day !== today) { state.day = today; state.shownToday = 0; }
    state.shownToday++;
    state.lastAnyAt = c.now;
  }
  return text;
}

/** "Less of this" from the right-click menu. Returns the new level. */
export function lessOfThis(id: string, state: MomentsState): number {
  const mm = mem(state, id);
  mm.level = Math.min(LEVEL_OFF, mm.level + 1);
  mm.ignored = 0;
  return mm.level;
}

/** Closed with no click: three in a row count as one "less of this". */
export function markIgnored(id: string, state: MomentsState): number {
  const mm = mem(state, id);
  mm.ignored++;
  if (mm.ignored >= IGNORES_PER_LEVEL) return lessOfThis(id, state);
  return mm.level;
}

/** A button was pressed (even "Not now" is an answer, not an ignore). */
export function markAnswered(id: string, state: MomentsState): void {
  mem(state, id).ignored = 0;
}

/** Settings switch off and on: everything comes back. */
export function resetLevels(state: MomentsState): void {
  for (const mm of Object.values(state.moments)) { mm.level = 0; mm.ignored = 0; }
}

/** Focus streak in minutes: resets after 5+ min away (Stretchly's natural break). */
export const AWAY_RESET_SEC = 300;
export function nextFocusStart(focusStart: number, idleSec: number, now: number): number {
  return focusStart === 0 || idleSec >= AWAY_RESET_SEC ? now : focusStart;
}
