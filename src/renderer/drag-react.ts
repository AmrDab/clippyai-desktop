/**
 * drag-react.ts — Clippy notices being moved (owner 2026-12-13: "he should
 * recognise when he's being moved"). Scripted, no AI: he looks where he is
 * pulled, and on the drop picks an animation and sometimes a short line from
 * what just happened (flung, new monitor, parked by an edge, moved again and
 * again). Pure, so it is unit-tested without a window.
 */

export interface DropInfo {
  /** Release speed in px per frame (the inertia fling speed). */
  speed: number;
  /** Drags (including this one) in the last 30 seconds. */
  dragsRecent: number;
  /** The window ended on a different display than it started on. */
  changedScreen: boolean;
  /** The window ended within 40 px of a screen edge. */
  nearEdge: boolean;
}

export interface DragState {
  lastLineAt: number;
  last: Record<string, number>;
}

export type DropKind = 'again' | 'screen' | 'fling' | 'edge' | 'drop';

export const LINES: Record<DropKind, string[]> = {
  again: ["Okay, okay, I'll stay put!", 'Make up your mind!', "I'm getting dizzy…", 'Is this a game? I like games.'],
  screen: ['Ooh, a new screen.', 'New monitor, new view.', 'Nice, more room over here.'],
  fling: ['Wheee!', 'Whoa, gentle!', "I'm a paperclip, not a frisbee!"],
  edge: ['Cozy corner.', 'Out of the way. Got it.', "I'll hang out over here."],
  drop: ["Here's good.", 'Nice spot.', 'New view!', 'Comfy.'],
};

const ANIMATION: Record<DropKind, string> = {
  again: 'Alert',
  screen: 'Greeting',
  fling: 'Congratulate',
  edge: 'Wave',
  drop: 'LookDown',
};

export const FLING_SPEED = 25;
export const AGAIN_COUNT = 3;
/** Quiet time between lines (an "again" line ignores it). */
export const LINE_COOLDOWN_MS = 90_000;
/** A plain drop says something this often (after the cooldown). */
export const PLAIN_DROP_CHANCE = 0.3;

export function emptyDragState(): DragState {
  return { lastLineAt: 0, last: {} };
}

export function dropKind(info: DropInfo): DropKind {
  if (info.dragsRecent >= AGAIN_COUNT) return 'again';
  if (info.changedScreen) return 'screen';
  if (info.speed >= FLING_SPEED) return 'fling';
  if (info.nearEdge) return 'edge';
  return 'drop';
}

/** The animation always plays; the line is null when he keeps quiet. */
export function reactToDrop(info: DropInfo, state: DragState, now: number, rand: () => number = Math.random): { animation: string; line: string | null; kind: DropKind } {
  const kind = dropKind(info);
  const animation = ANIMATION[kind];
  const cooled = now - state.lastLineAt >= LINE_COOLDOWN_MS;
  const speaks = kind === 'again'
    ? now - state.lastLineAt >= 15_000
    : cooled && (kind !== 'drop' || rand() < PLAIN_DROP_CHANCE);
  if (!speaks) return { animation, line: null, kind };
  const pool = LINES[kind];
  let idx = Math.floor(rand() * pool.length);
  if (pool.length > 1 && idx === state.last[kind]) idx = (idx + 1) % pool.length;
  state.last[kind] = idx;
  state.lastLineAt = now;
  return { animation, line: pool[idx], kind };
}

/** Which way to look while being pulled by (dx, dy); null for tiny moves. */
export function lookFor(dx: number, dy: number): string | null {
  if (Math.hypot(dx, dy) < 6) return null;
  const angle = Math.atan2(dy, dx) * 180 / Math.PI; // 0 = right, 90 = down
  const dirs: Array<[number, string]> = [
    [0, 'LookRight'], [45, 'LookDownRight'], [90, 'LookDown'], [135, 'LookDownLeft'],
    [180, 'LookLeft'], [-180, 'LookLeft'], [-135, 'LookUpLeft'], [-90, 'LookUp'], [-45, 'LookUpRight'],
  ];
  let best = dirs[0];
  for (const d of dirs) if (Math.abs(angle - d[0]) < Math.abs(angle - best[0])) best = d;
  return best[1];
}
