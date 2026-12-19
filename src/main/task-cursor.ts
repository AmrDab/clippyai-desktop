/**
 * task-cursor.ts — while a task runs, Clippy rides the real mouse pointer.
 *
 * Once Clippy himself starts driving input in a task (noteInput, called when an
 * input tool is dispatched) and the pointer then moves, his window follows the
 * pointer (the sprite's ANCHOR on it; getCursorScreenPoint is already DIP, the
 * space placeOn works in), polled at ~30 Hz. Before that he stays home, so a
 * pure question, or a task that only presses buttons by name, never moves him.
 * He never chases the user: a user who grabs the mouse cancels the task
 * (user-takeover.ts) and he goes home. When the task ends (done, failed or
 * Stop) he glides back to EXACTLY where he started. Windows and macOS;
 * elsewhere every call is a no-op.
 *
 * On Windows the system pointer is hidden while he rides it, so Clippy himself
 * is the pointer (task-pointer.ts); it is put back at the end. macOS cannot hide the
 * system pointer: he only rides along.
 *
 * While he rides (and while one of his own actions runs) his window lets mouse
 * input pass through, so a click or drag lands on the app, not on him.
 *
 * Own screen captures: he stays out of Clippy's OWN captures but remains in
 * screen recordings. Protection is therefore switched on only around each
 * capture (withCaptureProtection), never for the whole task. On Windows 10
 * 2004+ Electron's setContentProtection uses WDA_EXCLUDEFROMCAPTURE (the
 * window is omitted, no black box; see electron.d.ts, setContentProtection).
 * On macOS it sets NSWindow.sharingType = none for the same span.
 *
 * Lifecycle takes injected deps so it is unit-tested with fakes. Imports are
 * static (a lazy require('./x') cannot be resolved by the packaged app).
 */

import { screen } from 'electron';
import { createLogger } from './logger';
import type { ToolResult } from './types/tool-result';
import { taskPointer } from './task-pointer';
import { setRideLock } from './ride-lock';

export interface Rect { x: number; y: number; width: number; height: number }
export interface Pt { x: number; y: number }

export interface CursorWindow {
  isDestroyed(): boolean;
  getBounds(): Rect;
  setBounds(r: Rect): void;
  setContentProtection(enable: boolean): void;
  /** Let the OS pass mouse input through the window (his own drags/clicks never land on him). */
  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void;
}

/** The ride lock and the renderer's 'ride-state' (production wiring at the bottom). */
export type RideHook = (riding: boolean, win: CursorWindow) => void;

export interface TaskCursorDeps {
  platform: string;
  /** The real mouse pointer, in DIP (Electron screen.getCursorScreenPoint). May throw. */
  pointer(): Pt;
  /** The Clippy-styled system pointer (Windows; a no-op elsewhere). */
  pointerStyle: { begin(): Promise<void>; end(): Promise<void> };
  /**
   * Called when he starts / stops riding: turns the click-through lock (ride-lock.ts)
   * on / off and tells the renderer to hide the bubble / allow it again. Off is called
   * BEFORE his window is made clickable again.
   */
  ride: RideHook;
  /** Poll interval of the pointer while he rides it (~30 Hz). */
  followMs: number;
  /** Work area of the display nearest this DIP point. */
  workAreaAt(dip: Pt): Rect;
  log: { info(msg: string, data?: unknown): void };
  /** Wait after switching capture protection on, so the compositor applies it. */
  protectionSettleMs: number;
}

export const GLIDE_MS = 250;
export const GLIDE_CAP_MS = 400;
const STEP_MS = 16;
/**
 * The sprite box (#clippy-container, style.css) is 124x93, 3 px from the
 * window's bottom and right edges, whatever the window size (the bubble grows
 * up-left from that corner). ANCHOR is the spot on him the action point lands
 * on: the middle of the clip, just under his eyes (owner 2026-12-16: overlaid
 * on the cursor, not beside it).
 */
export const SPRITE = { width: 124, height: 93, right: 3, bottom: 3 };
export const ANCHOR = { x: 53, y: 44 };
/** A bottom-right corner this far from where we left it means the user dragged him. */
const MANUAL_MOVE_PX = 3;

// ── Pure placement ───────────────────────────────────────────────────────────

/** Offset of ANCHOR from the window's top-left, for a window of this size. */
export function anchorOffset(size: { width: number; height: number }): Pt {
  return {
    x: size.width - SPRITE.right - SPRITE.width + ANCHOR.x,
    y: size.height - SPRITE.bottom - SPRITE.height + ANCHOR.y,
  };
}

/**
 * The window rect (same size) that puts ANCHOR on `point` (DIP). The sprite
 * is kept inside the work area; the transparent rest of the window (or an
 * open bubble) may run past the edge.
 */
export function placeOn(point: Pt, size: { width: number; height: number }, wa: Rect): Rect {
  const sx0 = size.width - SPRITE.right - SPRITE.width; // sprite left inside the window
  const sy0 = size.height - SPRITE.bottom - SPRITE.height;
  const spriteX = Math.min(Math.max(point.x - ANCHOR.x, wa.x), wa.x + wa.width - SPRITE.width);
  const spriteY = Math.min(Math.max(point.y - ANCHOR.y, wa.y), wa.y + wa.height - SPRITE.height);
  return { x: Math.round(spriteX - sx0), y: Math.round(spriteY - sy0), width: size.width, height: size.height };
}

const easeInOut = (k: number): number => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);

// ── Which tools act where he sits ────────────────────────────────────────────

/** Tools whose action can land on the spot he sits on: his window ignores the mouse while they run. */
const ACTS_AT_POINT = new Set([
  'mouse_click', 'mouse_double_click', 'mouse_triple_click', 'mouse_right_click', 'mouse_hover', 'mouse_scroll', 'mouse_drag',
  'smart_click', 'smart_type', 'invoke_element',
]);

// ── Lifecycle ────────────────────────────────────────────────────────────────

export function createTaskCursor(deps: TaskCursorDeps) {
  const on = deps.platform === 'win32' || deps.platform === 'darwin';
  let win: CursorWindow | null = null;
  let active = false;
  let home: Rect | null = null;
  /** Bottom-right corner of the last rect we set; a drift from it = the user dragged him. */
  let lastBR: Pt | null = null;
  let glideToken = 0;
  let cancelGlide: (() => void) | null = null;
  let endPromise: Promise<void> = Promise.resolve();
  let protectDepth = 0;
  // Riding the pointer (see the header): armed by noteInput, on once the pointer moves.
  let inputStarted = false;
  let following = false;
  let arriving = false;
  let lastPt: Pt | null = null;
  let followTimer: ReturnType<typeof setInterval> | null = null;

  const alive = (w: CursorWindow | null): w is CursorWindow => !!w && !w.isDestroyed();

  function put(w: CursorWindow, r: Rect): void {
    w.setBounds({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) });
    // Where the OS actually put him: if it clamped the rect (macOS keeps windows
    // below the menu bar), that is not the user dragging him.
    const got = w.getBounds();
    lastBR = { x: got.x + got.width, y: got.y + got.height };
  }

  /** If the user dragged him since we last placed him, his drop spot is the new home. */
  function adoptDrag(cur: Rect, h: Rect, br: Pt | null = lastBR): Rect {
    if (!br) return h;
    const brx = cur.x + cur.width; const bry = cur.y + cur.height;
    if (Math.abs(brx - br.x) <= MANUAL_MOVE_PX && Math.abs(bry - br.y) <= MANUAL_MOVE_PX) return h;
    const moved = { x: brx - h.width, y: bry - h.height, width: h.width, height: h.height };
    deps.log.info('Task.cursor', { event: 'manual_move_new_home', home: moved });
    return moved;
  }

  /** Eased glide of the window to `to` (same size). Resolves on arrival, or at the cap. */
  function glide(w: CursorWindow, from: Rect, to: Rect): Promise<void> {
    cancelGlide?.();
    const token = ++glideToken;
    return new Promise<void>((resolve) => {
      let finished = false;
      let stepTimer: ReturnType<typeof setTimeout> | null = null;
      let capTimer: ReturnType<typeof setTimeout> | null = null;
      const done = (): void => {
        if (finished) return;
        finished = true;
        if (stepTimer) clearTimeout(stepTimer);
        if (capTimer) clearTimeout(capTimer);
        if (cancelGlide === done) cancelGlide = null;
        resolve();
      };
      cancelGlide = done;
      capTimer = setTimeout(done, GLIDE_CAP_MS);
      const t0 = Date.now();
      const step = (): void => {
        if (finished || token !== glideToken) return done();
        try {
          if (w.isDestroyed()) return done();
          const k = Math.min(1, (Date.now() - t0) / GLIDE_MS);
          const e = k >= 1 ? 1 : easeInOut(k);
          put(w, { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, width: to.width, height: to.height });
          if (k >= 1) return done();
        } catch { return done(); }
        stepTimer = setTimeout(step, STEP_MS);
      };
      step();
    });
  }

  function begin(target: CursorWindow): void {
    if (!on || active) return;
    try {
      win = target;
      home = { ...target.getBounds() };
      lastBR = { x: home.x + home.width, y: home.y + home.height };
      active = true;
      endPromise = Promise.resolve();
    } catch { win = null; home = null; }
  }

  /** Fly to a DIP point (placed just outside the window). Resolves on arrival. */
  async function moveTo(dip: Pt, tool = ''): Promise<void> {
    if (!active || !alive(win)) return;
    try {
      const cur = win.getBounds();
      if (home) home = adoptDrag(cur, home);
      const target = placeOn(dip, cur, deps.workAreaAt(dip));
      deps.log.info('Task.cursor', { tool, point: dip, to: { x: target.x, y: target.y } });
      await glide(win, cur, target);
    } catch { /* never fail a task over this */ }
  }

  /**
   * Glide home and finish on the exact saved bounds. Idempotent; safe on every
   * exit path. If a bubble has resized him meanwhile he is put back at the
   * same bottom-right corner (the bubble grows from that corner).
   */
  function end(): Promise<void> {
    void stopFollowing();
    if (!active) return endPromise;
    active = false;
    const w = win; const h = home;
    win = null; home = null;
    const wasBR = lastBR;
    lastBR = null;
    endPromise = (async () => {
      cancelGlide?.();
      if (!alive(w) || !h) return;
      try {
        const cur = w.getBounds();
        const homeNow = adoptDrag(cur, h, wasBR);
        const to = { x: homeNow.x + homeNow.width - cur.width, y: homeNow.y + homeNow.height - cur.height, width: cur.width, height: cur.height };
        if (cur.x !== to.x || cur.y !== to.y) {
          deps.log.info('Task.cursor', { event: 'home', to: { x: to.x, y: to.y } });
          await glide(w, cur, to);
        }
        if (alive(w)) {
          const fin = w.getBounds();
          if (fin.x !== to.x || fin.y !== to.y) put(w, to); // exact, whatever the glide did
        }
      } catch { /* swallow */ }
    })();
    return endPromise;
  }

  /**
   * Clippy has started driving input in this task (an input tool is being
   * dispatched): from here the pointer is followed once it moves. The pointer
   * at this moment is the baseline, so only a move he makes counts.
   */
  function noteInput(): void {
    if (!active || inputStarted || !on) return;
    inputStarted = true;
    try { lastPt = deps.pointer(); } catch { lastPt = null; }
    followTimer = setInterval(tick, deps.followMs);
    (followTimer as { unref?: () => void }).unref?.();
  }

  function tick(): void {
    if (!active || !alive(win) || arriving) return;
    let p: Pt;
    try { p = deps.pointer(); } catch { return; }
    if (!Number.isFinite(p?.x) || !Number.isFinite(p?.y)) return;
    if (lastPt && p.x === lastPt.x && p.y === lastPt.y) return; // only act when it changed
    const first = !following;
    lastPt = p;
    if (first) {
      following = true;
      try { deps.ride(true, win); } catch { /* best effort */ }
      try { win.setIgnoreMouseEvents(true, { forward: true }); } catch { /* best effort */ }
      void deps.pointerStyle.begin().catch(() => { /* logged by task-pointer */ });
      deps.log.info('Task.cursor', { event: 'follow_start', point: p });
      // First he flies to the pointer; ticks wait until he is there.
      arriving = true;
      void moveTo(p, 'follow').finally(() => { arriving = false; });
      return;
    }
    try {
      const cur = win.getBounds();
      const t = placeOn(p, cur, deps.workAreaAt(p));
      if (t.x !== cur.x || t.y !== cur.y) put(win, t);
    } catch { /* never fail a task over this */ }
  }

  /**
   * Stop riding: the polling, the click-through lock, the bubble hiding and the
   * Clippy pointer. Idempotent, safe on every exit path. Resolves once the user's
   * own pointer is back.
   */
  function stopFollowing(): Promise<void> {
    if (followTimer) { clearInterval(followTimer); followTimer = null; }
    const was = following;
    inputStarted = false; following = false; arriving = false; lastPt = null;
    if (was) {
      try { if (win) deps.ride(false, win); } catch { /* best effort */ }
      try { if (alive(win)) win.setIgnoreMouseEvents(false); } catch { /* window gone */ }
      deps.log.info('Task.cursor', { event: 'follow_stop' });
    }
    // Always asked: a task that never moved the pointer has nothing to restore (no-op there).
    return deps.pointerStyle.end().catch(() => { /* logged by task-pointer */ });
  }

  /**
   * A moment the user must see or click something (an approval card, a question,
   * a sign-in): the ride stops first, with his pointer back and his window
   * clickable. The task goes on; the next input tool starts the ride again.
   */
  function stopRide(): Promise<void> {
    return stopFollowing();
  }

  /**
   * Run one tool call: while an action that can land on the spot he sits on
   * runs, his window lets the mouse through; while he rides the pointer it
   * already does.
   */
  async function aroundTool(tool: string, _params: Record<string, unknown>, run: () => Promise<ToolResult>): Promise<ToolResult> {
    if (!active) return run();
    const w = ACTS_AT_POINT.has(tool) && !following ? win : null;
    try {
      try { if (alive(w)) w.setIgnoreMouseEvents(true); } catch { /* best effort */ }
      return await run();
    } finally {
      try { if (alive(w) && !following) w.setIgnoreMouseEvents(false); } catch { /* window gone */ }
    }
  }

  /**
   * Hide him from Clippy's OWN capture (not from screen recordings): protection
   * is on only while `capture` runs, and always switched off again.
   */
  async function withCaptureProtection<T>(capture: () => Promise<T>): Promise<T> {
    const w = win;
    if (!on || !active || !alive(w)) return capture();
    try {
      if (protectDepth++ === 0) {
        w.setContentProtection(true);
        await new Promise((r) => setTimeout(r, deps.protectionSettleMs));
      }
    } catch { /* capture anyway */ }
    try {
      return await capture();
    } finally {
      protectDepth = Math.max(0, protectDepth - 1);
      if (protectDepth === 0) {
        try { if (!w.isDestroyed()) w.setContentProtection(false); } catch { /* window gone */ }
      }
    }
  }

  return { begin, end, moveTo, noteInput, stopRide, aroundTool, withCaptureProtection, isActive: () => active, isFollowing: () => following };
}

// ── Production wiring ────────────────────────────────────────────────────────

const log = createLogger('TaskCursor');

export const taskCursor = createTaskCursor({
  platform: process.platform,
  pointer: () => screen.getCursorScreenPoint(),
  pointerStyle: taskPointer,
  ride: (riding, w) => {
    setRideLock(riding);
    (w as unknown as { webContents?: { isDestroyed(): boolean; send(ch: string, p: unknown): void } }).webContents?.send('ride-state', { riding });
  },
  followMs: 33,
  workAreaAt: (dip) => screen.getDisplayNearestPoint(dip).workArea,
  log,
  protectionSettleMs: 60,
});
