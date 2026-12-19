/**
 * task-cursor.ts — while a task runs, Clippy IS the cursor.
 *
 * His window flies to the screen spot of each action he takes (a click, a
 * drag, a typed field) and, when the task ends (done, failed or Stop), glides
 * back to EXACTLY where it started. Windows and macOS; elsewhere every call is
 * a no-op.
 *
 * Coordinates: Windows mouse tools and UIA bounds are physical pixels, converted
 * with screen.screenToDipPoint. On macOS every action point (CGEvent clicks,
 * AX bounds, Vision OCR boxes) is already a global point with a top-left
 * origin, which is Electron's DIP space, so the conversion is the identity
 * (screenToDipPoint is Windows-only in Electron).
 *
 * This is NOT the 0.24.9 behaviour of trailing the user's own mouse
 * (task-follow.ts explains why the owner hated that): he only moves to points
 * Clippy's own tools act on, and the user's cursor is never followed.
 *
 * He lands ON the spot (the cursor sits on him). While his own action runs his
 * window lets mouse input pass through, so a click or drag lands on the app.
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

export interface Rect { x: number; y: number; width: number; height: number }
export interface Pt { x: number; y: number }

export interface CursorWindow {
  isDestroyed(): boolean;
  getBounds(): Rect;
  setBounds(r: Rect): void;
  setContentProtection(enable: boolean): void;
  /** Let the OS pass mouse input through the window (his own drags/clicks never land on him). */
  setIgnoreMouseEvents(ignore: boolean): void;
}

export interface TaskCursorDeps {
  platform: string;
  /** Physical screen pixels -> DIP (Electron screen.screenToDipPoint). May throw. */
  toDip(p: Pt): Pt;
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

// ── Which tools act at a point ───────────────────────────────────────────────

const num = (v: unknown): number | null => (v === undefined || v === null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

function xyOf(params: Record<string, unknown>, xk = 'x', yk = 'y'): Pt | null {
  const x = num(params[xk]); const y = num(params[yk]);
  return x === null || y === null ? null : { x: Math.round(x), y: Math.round(y) };
}

const POINT_BEFORE = new Set(['mouse_click', 'mouse_double_click', 'mouse_triple_click', 'mouse_right_click', 'mouse_hover']);
const POINT_AFTER = new Set(['smart_click', 'smart_type', 'invoke_element']);
/** Through clawdcursor these name their point in the result text (see pointFromText). */
const POINT_IN_TEXT = new Set(['smart_click', 'invoke_element']);

/**
 * The click point in a clawdcursor result: "Clicked "Send" via OCR (matched "Send" at 812,640)",
 * "... via a11y bounds (coordinate fallback at 400,300)". A press by accessibility
 * name ("Invoked [Button] "Send" via a11y.") names no point: null, he stays put.
 */
function pointFromText(text: string): Pt | null {
  if (!text || text.startsWith('(')) return null;
  let last: RegExpExecArray | null = null;
  // "... at 812,640" (OCR / bounds) or "... via coordinate fallback (400,300)" (invoke_element).
  for (const m of text.matchAll(/(?:\bat |fallback(?: after error)? \()(-?\d+),(-?\d+)\b/g)) last = m;
  return last ? { x: Number(last[1]), y: Number(last[2]) } : null;
}

/**
 * Physical-pixel point(s) known from the arguments before the action runs.
 * mouse_scroll without an explicit x,y (the 640,400 default) has none.
 */
export function pointsBefore(tool: string, params: Record<string, unknown>): { start: Pt | null; end: Pt | null } {
  if (POINT_BEFORE.has(tool) || tool === 'mouse_scroll') return { start: xyOf(params), end: null };
  if (tool === 'mouse_drag') return { start: xyOf(params, 'startX', 'startY'), end: xyOf(params, 'endX', 'endY') };
  return { start: null, end: null };
}

/**
 * smart_click / smart_type learn their point from the result: the UIA bounds
 * centre (physical pixels) or the OCR click point, both from the receipt.
 */
export function pointAfter(tool: string, result: ToolResult | undefined): Pt | null {
  if (!POINT_AFTER.has(tool) || !result) return null;
  if (!result.receipt) return POINT_IN_TEXT.has(tool) ? pointFromText(result.text) : null;
  const rc = result.receipt;
  if (rc.executed !== true || rc.status === 'error') return null;
  const ev = rc.evidence as { bounds?: Partial<Rect>; coords?: Partial<Pt> };
  const b = ev.bounds;
  if (b && num(b.x) !== null && num(b.y) !== null && num(b.width) !== null && num(b.height) !== null) {
    return { x: Math.round(b.x! + b.width! / 2), y: Math.round(b.y! + b.height! / 2) };
  }
  const c = ev.coords;
  if (c && num(c.x) !== null && num(c.y) !== null) return { x: Math.round(c.x!), y: Math.round(c.y!) };
  return POINT_IN_TEXT.has(tool) ? pointFromText(result.text) : null;
}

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

  /** Same, for the point a tool reports: physical pixels on Windows, global points on macOS (see toDip). */
  async function moveToPhysical(p: Pt, tool = ''): Promise<void> {
    if (!active) return;
    let dip: Pt;
    try { dip = deps.toDip(p); } catch { return; }
    if (!Number.isFinite(dip?.x) || !Number.isFinite(dip?.y)) return;
    return moveTo({ x: Math.round(dip.x), y: Math.round(dip.y) }, tool);
  }

  /**
   * Glide home and finish on the exact saved bounds. Idempotent; safe on every
   * exit path. If a bubble has resized him meanwhile he is put back at the
   * same bottom-right corner (the bubble grows from that corner).
   */
  function end(): Promise<void> {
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
   * Run one tool call with the cursor: fly to a point known from its
   * arguments BEFORE it runs, or to one learned from its result AFTER.
   */
  async function aroundTool(tool: string, params: Record<string, unknown>, run: () => Promise<ToolResult>): Promise<ToolResult> {
    if (!active) return run();
    const pts = pointsBefore(tool, params);
    if (pts.start) await moveToPhysical(pts.start, tool);
    // He sits on the spot he acts on (and a drag's path can cross him): while
    // his own action runs, mouse input passes through him to the app. smart_*
    // too: their OCR fallback is a real click, maybe where he still sits.
    const w = pts.start || POINT_AFTER.has(tool) ? win : null;
    let result: ToolResult;
    try {
      try { if (alive(w)) w.setIgnoreMouseEvents(true); } catch { /* best effort */ }
      result = await run();
    } finally {
      try { if (alive(w)) w.setIgnoreMouseEvents(false); } catch { /* window gone */ }
    }
    if (pts.end) void moveToPhysical(pts.end, tool);
    else if (!pts.start) {
      const p = pointAfter(tool, result);
      if (p) void moveToPhysical(p, tool);
    }
    return result;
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

  return { begin, end, moveTo, moveToPhysical, aroundTool, withCaptureProtection, isActive: () => active };
}

// ── Production wiring ────────────────────────────────────────────────────────

const log = createLogger('TaskCursor');

/** Tool-reported point -> DIP: macOS points already are DIP; Windows physical pixels are converted. */
export function toDipFor(platform: string, fromPhysical: (p: Pt) => Pt): (p: Pt) => Pt {
  return platform === 'darwin' ? (p) => p : fromPhysical;
}

export const taskCursor = createTaskCursor({
  platform: process.platform,
  toDip: toDipFor(process.platform, (p) => screen.screenToDipPoint(p)),
  workAreaAt: (dip) => screen.getDisplayNearestPoint(dip).workArea,
  log,
  protectionSettleMs: 60,
});
