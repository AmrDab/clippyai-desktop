/** task-cursor.ts: Clippy flies to each action's spot and glides home. Fakes only; nothing moves on screen. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('electron', () => ({ screen: {} }));
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  serializeErr: (e: unknown) => e,
}));

import { createTaskCursor, toDipFor, placeOn, anchorOffset, ANCHOR, SPRITE, pointsBefore, pointAfter, type Rect, type Pt, type CursorWindow } from '../src/main/task-cursor';

const WA: Rect = { x: 0, y: 0, width: 1920, height: 1040 };
const SIZE = { width: 140, height: 110 };
/** The idle window that puts his anchor on (x, y). */
const on = (x: number, y: number): Rect => { const o = anchorOffset(SIZE); return { x: x - o.x, y: y - o.y, ...SIZE }; };

function fakeWin(start: Rect) {
  let b = { ...start };
  let destroyed = false;
  const protection: boolean[] = [];
  const passThrough: boolean[] = [];
  const w: CursorWindow & { sets: Rect[]; drag(r: Rect): void; destroy(): void; protection: boolean[]; passThrough: boolean[] } = {
    isDestroyed: () => destroyed,
    getBounds: () => ({ ...b }),
    setBounds: (r) => { b = { ...r }; w.sets.push({ ...r }); },
    setContentProtection: (f) => { protection.push(f); },
    setIgnoreMouseEvents: (f) => { passThrough.push(f); },
    sets: [],
    protection,
    passThrough,
    drag: (r) => { b = { ...r }; }, // the user's own drag: no setBounds from us
    destroy: () => { destroyed = true; },
  };
  return w;
}

function make(over: Partial<Parameters<typeof createTaskCursor>[0]> = {}) {
  return createTaskCursor({
    platform: 'win32',
    toDip: (p) => p,
    workAreaAt: () => WA,
    log: { info() {} },
    protectionSettleMs: 0,
    ...over,
  });
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('placeOn: he lands on the point', () => {
  /** The anchor spot on him, in screen coordinates, for a window rect. */
  const anchorAt = (r: Rect): Pt => { const o = anchorOffset(r); return { x: r.x + o.x, y: r.y + o.y }; };
  const spriteOf = (r: Rect): Rect => ({ x: r.x + r.width - SPRITE.right - SPRITE.width, y: r.y + r.height - SPRITE.bottom - SPRITE.height, width: SPRITE.width, height: SPRITE.height });
  it('idle window: his anchor is exactly on the point', () => {
    const r = placeOn({ x: 500, y: 400 }, SIZE, WA);
    expect(r).toEqual(on(500, 400));
    expect(anchorAt(r)).toEqual({ x: 500, y: 400 });
  });
  it('an open bubble (big window): the sprite, not the window corner, lands on the point (owner run 2026-12-16)', () => {
    const big = { width: 540, height: 760 };
    const r = placeOn({ x: 388, y: 552 }, big, WA);
    expect(anchorAt(r)).toEqual({ x: 388, y: 552 });
    expect(r.x).toBeLessThan(0); // the bubble may run off-screen; he does not
  });
  it('near an edge the sprite stays on screen, as close to the point as it can', () => {
    for (const p of [{ x: 2, y: 2 }, { x: 1918, y: 1038 }, { x: 1918, y: 2 }, { x: 2, y: 1038 }]) {
      const sp = spriteOf(placeOn(p, SIZE, WA));
      expect(sp.x).toBeGreaterThanOrEqual(WA.x); expect(sp.y).toBeGreaterThanOrEqual(WA.y);
      expect(sp.x + sp.width).toBeLessThanOrEqual(WA.x + WA.width); expect(sp.y + sp.height).toBeLessThanOrEqual(WA.y + WA.height);
      expect(p.x >= sp.x && p.x <= sp.x + sp.width && p.y >= sp.y && p.y <= sp.y + sp.height).toBe(true);
    }
  });
  it('a second monitor with an offset (and negative) origin', () => {
    const wa2: Rect = { x: 1920, y: -200, width: 1280, height: 1000 };
    expect(anchorAt(placeOn({ x: 2500, y: 100 }, SIZE, wa2))).toEqual({ x: 2500, y: 100 });
    const left: Rect = { x: -1280, y: 0, width: 1280, height: 1000 };
    expect(anchorAt(placeOn({ x: -600, y: 500 }, SIZE, left))).toEqual({ x: -600, y: 500 });
  });
  it('the anchor is inside the sprite box', () => {
    expect(ANCHOR.x).toBeGreaterThan(0); expect(ANCHOR.x).toBeLessThan(SPRITE.width);
    expect(ANCHOR.y).toBeGreaterThan(0); expect(ANCHOR.y).toBeLessThan(SPRITE.height);
  });
});

describe('which tools act at a point', () => {
  it('args known before: clicks, hover, drag, scroll with x,y', () => {
    expect(pointsBefore('mouse_click', { x: 10, y: 20 })).toEqual({ start: { x: 10, y: 20 }, end: null });
    expect(pointsBefore('mouse_double_click', { x: '5', y: 6 }).start).toEqual({ x: 5, y: 6 });
    expect(pointsBefore('mouse_hover', { x: 1, y: 2 }).start).toEqual({ x: 1, y: 2 });
    expect(pointsBefore('mouse_drag', { startX: 1, startY: 2, endX: 30, endY: 40 })).toEqual({ start: { x: 1, y: 2 }, end: { x: 30, y: 40 } });
    expect(pointsBefore('mouse_scroll', { x: 7, y: 8 }).start).toEqual({ x: 7, y: 8 });
  });
  it('no point: default scroll, typing, keys, screenshots', () => {
    for (const t of ['mouse_scroll', 'type_text', 'key_press', 'desktop_screenshot', 'smart_click']) {
      expect(pointsBefore(t, {})).toEqual({ start: null, end: null });
    }
    expect(pointsBefore('mouse_click', { x: 'abc', y: 1 }).start).toBeNull();
  });
  const rc = (evidence: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ text: '', receipt: { executed: true, status: 'verified', evidence, ...over } }) as never;
  it('after: UIA bounds centre, or the OCR click point; nothing when it did not run', () => {
    expect(pointAfter('smart_click', rc({ bounds: { x: 100, y: 200, width: 40, height: 20 } }))).toEqual({ x: 120, y: 210 });
    expect(pointAfter('smart_click', rc({ coords: { x: 55, y: 66 } }))).toEqual({ x: 55, y: 66 });
    expect(pointAfter('smart_type', rc({ bounds: { x: 0, y: 0, width: 10, height: 10 } }))).toEqual({ x: 5, y: 5 });
    expect(pointAfter('smart_click', rc({ coords: { x: 1, y: 1 } }, { executed: false }))).toBeNull();
    expect(pointAfter('smart_click', rc({ coords: { x: 1, y: 1 } }, { status: 'error' }))).toBeNull();
    expect(pointAfter('smart_click', { text: 'x' } as never)).toBeNull();
    expect(pointAfter('mouse_click', rc({ coords: { x: 1, y: 1 } }))).toBeNull();
  });
});

describe('lifecycle', () => {
  const HOME: Rect = { x: 1760, y: 920, width: 140, height: 110 };

  it('flies to the point, then home restores the exact saved bounds', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    const p = tc.moveTo({ x: 400, y: 300 }, 'mouse_click');
    await vi.advanceTimersByTimeAsync(500);
    await p;
    expect(w.getBounds()).toEqual(on(400, 300));
    const e = tc.end();
    await vi.advanceTimersByTimeAsync(500);
    await e;
    expect(w.getBounds()).toEqual(HOME);
    expect(tc.isActive()).toBe(false);
  });

  it('the glide is eased through intermediate steps and takes about 250 ms', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    void tc.moveTo({ x: 400, y: 300 });
    await vi.advanceTimersByTimeAsync(120);
    const mid = w.getBounds();
    expect(mid.x).toBeLessThan(HOME.x); expect(mid.x).toBeGreaterThan(on(400, 300).x);
    await vi.advanceTimersByTimeAsync(200);
    expect(w.getBounds().x).toBe(on(400, 300).x);
    expect(w.sets.every((r) => Number.isInteger(r.x) && Number.isInteger(r.y) && r.width === 140 && r.height === 110)).toBe(true);
  });

  it('a new moveTo cancels the glide in flight', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    const a = tc.moveTo({ x: 400, y: 300 });
    await vi.advanceTimersByTimeAsync(60);
    const b = tc.moveTo({ x: 800, y: 500 });
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all([a, b]);
    expect(w.getBounds().x).toBe(on(800, 500).x);
  });

  it('end is idempotent and works after an error / Stop (called from finally)', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    void tc.moveTo({ x: 400, y: 300 });
    await vi.advanceTimersByTimeAsync(10);
    const e1 = tc.end(); const e2 = tc.end(); // Stop mid-glide, then finally
    await vi.advanceTimersByTimeAsync(600);
    await Promise.all([e1, e2]);
    expect(w.getBounds()).toEqual(HOME);
    const before = w.sets.length;
    await tc.end();
    expect(w.sets.length).toBe(before);
  });

  it('moveTo when inactive is a no-op; begin twice keeps the first home', async () => {
    const tc = make(); const w = fakeWin(HOME);
    await tc.moveTo({ x: 400, y: 300 });
    expect(w.sets).toHaveLength(0);
    tc.begin(w);
    void tc.moveTo({ x: 400, y: 300 });
    await vi.advanceTimersByTimeAsync(500);
    tc.begin(w); // second begin: ignored
    const e = tc.end(); await vi.advanceTimersByTimeAsync(500); await e;
    expect(w.getBounds()).toEqual(HOME);
  });

  it('linux: everything is a no-op', async () => {
    const tc = make({ platform: 'linux' }); const w = fakeWin(HOME);
    tc.begin(w);
    expect(tc.isActive()).toBe(false);
    await tc.moveTo({ x: 400, y: 300 }); await tc.end();
    expect(w.sets).toHaveLength(0);
    const cap = vi.fn(async () => 1);
    await tc.withCaptureProtection(cap);
    expect(w.protection).toEqual([]);
    expect(cap).toHaveBeenCalled();
  });

  it('a destroyed window or a throwing setBounds never throws', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    w.setBounds = () => { throw new Error('conversion failure'); };
    const p = tc.moveTo({ x: 400, y: 300 });
    await vi.advanceTimersByTimeAsync(500);
    await expect(p).resolves.toBeUndefined();
    w.destroy();
    await expect(tc.moveTo({ x: 1, y: 1 })).resolves.toBeUndefined();
    await expect(tc.end()).resolves.toBeUndefined();
  });

  it('physical points go through the injected DIP converter (and a throwing one skips the move)', async () => {
    const tc = make({ toDip: (p) => ({ x: p.x / 2, y: p.y / 2 }) }); const w = fakeWin(HOME);
    tc.begin(w);
    void tc.moveToPhysical({ x: 800, y: 600 });
    await vi.advanceTimersByTimeAsync(500);
    expect(w.getBounds()).toEqual(on(400, 300));
    const tc2 = make({ toDip: () => { throw new Error('no'); } }); const w2 = fakeWin(HOME);
    tc2.begin(w2);
    await tc2.moveToPhysical({ x: 1, y: 1 });
    expect(w2.sets).toHaveLength(0);
  });

  it('a drag by the user mid-task makes his drop spot the new home', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    void tc.moveTo({ x: 400, y: 300 });
    await vi.advanceTimersByTimeAsync(500);
    w.drag({ x: 100, y: 100, width: 140, height: 110 });
    const e = tc.end();
    await vi.advanceTimersByTimeAsync(500);
    await e;
    expect(w.getBounds()).toEqual({ x: 100, y: 100, ...SIZE });
  });

  it('a bubble that resized him mid-task goes home to the same bottom-right corner', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    void tc.moveTo({ x: 400, y: 300 });
    await vi.advanceTimersByTimeAsync(500);
    const br = { x: on(400, 300).x + 140, y: on(400, 300).y + 110 };
    w.drag({ x: br.x - 360, y: br.y - 400, width: 360, height: 400 }); // bubble grows from the corner
    const e = tc.end();
    await vi.advanceTimersByTimeAsync(500);
    await e;
    const b = w.getBounds();
    expect({ x: b.x + b.width, y: b.y + b.height }).toEqual({ x: HOME.x + HOME.width, y: HOME.y + HOME.height });
  });
});

describe('aroundTool order', () => {
  const HOME: Rect = { x: 1760, y: 920, width: 140, height: 110 };
  it('mouse_click: moves first, then runs the action', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    let atRun: Rect | null = null;
    const p = tc.aroundTool('mouse_click', { x: 400, y: 300 }, async () => { atRun = w.getBounds(); return { text: 'ok' }; });
    await vi.advanceTimersByTimeAsync(500);
    await p;
    expect(atRun).toEqual(on(400, 300));
  });
  it('smart_click: runs the action first, then moves to where it landed', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    let atRun: Rect | null = null;
    const p = tc.aroundTool('smart_click', { target: 'Save' }, async () => {
      atRun = w.getBounds();
      return { text: 'ok', receipt: { executed: true, status: 'verified', evidence: { bounds: { x: 600, y: 500, width: 100, height: 40 } } } } as never;
    });
    await p;
    expect(atRun).toEqual(HOME);
    await vi.advanceTimersByTimeAsync(500);
    expect(w.getBounds()).toEqual(on(650, 520));
  });
  it('mouse_drag: start before, end after; type_text: he stays put', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    let atRun: Rect | null = null;
    const p = tc.aroundTool('mouse_drag', { startX: 100, startY: 100, endX: 900, endY: 700 }, async () => { atRun = w.getBounds(); return { text: 'ok' }; });
    await vi.advanceTimersByTimeAsync(500);
    await p;
    expect(atRun).toEqual(on(100, 100));
    await vi.advanceTimersByTimeAsync(500);
    expect(w.getBounds()).toEqual(on(900, 700));
    const n = w.sets.length;
    await tc.aroundTool('type_text', { text: 'hi' }, async () => ({ text: 'ok' }));
    expect(w.sets.length).toBe(n);
  });
  it('an action that throws still propagates, inactive just runs it', async () => {
    const tc = make();
    await expect(tc.aroundTool('mouse_click', { x: 1, y: 1 }, async () => ({ text: 'inactive' }))).resolves.toEqual({ text: 'inactive' });
    const w = fakeWin(HOME); tc.begin(w);
    const p = tc.aroundTool('key_press', {}, async () => { throw new Error('boom'); });
    await expect(p).rejects.toThrow('boom');
  });
  it('his own action passes through him (he sits on the spot; a drag path can cross him)', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    let duringRun: boolean[] = [];
    // A stroke heading down-right from where he sits.
    const p = tc.aroundTool('mouse_drag', { startX: 400, startY: 300, endX: 460, endY: 350 }, async () => { duringRun = [...w.passThrough]; return { text: 'ok' }; });
    await vi.advanceTimersByTimeAsync(500);
    await p;
    expect(duringRun).toEqual([true]);
    expect(w.passThrough).toEqual([true, false]);
    // Restored even when the action throws.
    const q = tc.aroundTool('mouse_click', { x: 500, y: 400 }, async () => { throw new Error('boom'); });
    const settled = expect(q).rejects.toThrow('boom');
    await vi.advanceTimersByTimeAsync(500);
    await settled;
    expect(w.passThrough).toEqual([true, false, true, false]);
    // smart_click too (its OCR fallback is a real click); typing does not.
    await tc.aroundTool('smart_click', { target: 'Save' }, async () => ({ text: 'ok' }));
    expect(w.passThrough).toEqual([true, false, true, false, true, false]);
    await tc.aroundTool('type_text', { text: 'hi' }, async () => ({ text: 'ok' }));
    expect(w.passThrough.length).toBe(6);
  });
});

describe('withCaptureProtection', () => {
  const HOME: Rect = { x: 1760, y: 920, width: 140, height: 110 };
  it('protection on, capture, protection off', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    const seen: boolean[][] = [];
    const p = tc.withCaptureProtection(async () => { seen.push([...w.protection]); return 7; });
    await vi.advanceTimersByTimeAsync(10);
    await expect(p).resolves.toBe(7);
    expect(seen[0]).toEqual([true]);
    expect(w.protection).toEqual([true, false]);
  });
  it('switches back off when the capture throws', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    const p = tc.withCaptureProtection(async () => { throw new Error('capture failed'); });
    const assertion = expect(p).rejects.toThrow('capture failed');
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    expect(w.protection).toEqual([true, false]);
  });
  it('overlapping captures: off only after the last one', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    let release!: () => void;
    const slow = tc.withCaptureProtection(() => new Promise<void>((r) => { release = r; }));
    await vi.advanceTimersByTimeAsync(10);
    await tc.withCaptureProtection(async () => 1);
    expect(w.protection).toEqual([true]);
    release(); await slow;
    expect(w.protection).toEqual([true, false]);
  });
  it('outside a task he is not touched', async () => {
    const tc = make(); const w = fakeWin(HOME);
    await tc.withCaptureProtection(async () => 1);
    expect(w.protection).toEqual([]);
  });
});

describe('macOS', () => {
  const HOME: Rect = { x: 1760, y: 920, width: 140, height: 110 };
  const mac = () => make({ platform: 'darwin' });

  it('toDip is the identity on darwin (points are DIP) and the converter elsewhere', () => {
    const conv = vi.fn((p: Pt) => ({ x: p.x / 2, y: p.y / 2 }));
    expect(toDipFor('darwin', conv)({ x: 800, y: 600 })).toEqual({ x: 800, y: 600 });
    expect(conv).not.toHaveBeenCalled();
    expect(toDipFor('win32', conv)({ x: 800, y: 600 })).toEqual({ x: 400, y: 300 });
  });

  it('flies to a point and glides home to the exact saved bounds', async () => {
    const tc = mac(); const w = fakeWin(HOME);
    tc.begin(w);
    expect(tc.isActive()).toBe(true);
    void tc.moveToPhysical({ x: 400, y: 300 }, 'mouse_click'); // global points: no scaling
    await vi.advanceTimersByTimeAsync(500);
    expect(w.getBounds()).toEqual(on(400, 300));
    const e = tc.end();
    await vi.advanceTimersByTimeAsync(500);
    await e;
    expect(w.getBounds()).toEqual(HOME);
  });

  it('an OS clamp near the top of the screen is not a user drag: home stays put (Mac run 2026-12-17)', async () => {
    const logs: unknown[] = [];
    const tc = make({ platform: 'darwin', log: { info: (_m, d) => { logs.push(d); } } });
    const w = fakeWin(HOME);
    // AppKit without enableLargerThanScreen: a window's top never goes above the menu bar (y 30).
    const set = w.setBounds;
    w.setBounds = (r) => set({ ...r, y: Math.max(30, r.y) });
    tc.begin(w);
    for (const p of [{ x: 1098, y: 20 }, { x: 273, y: 28 }, { x: 900, y: 500 }]) {
      void tc.moveTo(p, 'mouse_click');
      await vi.advanceTimersByTimeAsync(500);
    }
    const e = tc.end();
    await vi.advanceTimersByTimeAsync(500);
    await e;
    expect(logs.some((d) => (d as { event?: string })?.event === 'manual_move_new_home')).toBe(false);
    expect(w.getBounds()).toEqual(HOME);
  });

  it('a mouse tool call moves him, with pass-through around the action', async () => {
    const tc = mac(); const w = fakeWin(HOME);
    tc.begin(w);
    const run = tc.aroundTool('mouse_click', { x: 400, y: 300 }, async () => ({ text: 'Clicked at (400,300)' }));
    await vi.advanceTimersByTimeAsync(500);
    await run;
    expect(w.getBounds()).toEqual(on(400, 300));
    expect(w.passThrough).toEqual([true, false]);
  });

  it('an AX smart_click receipt (bounds in points) moves him to the element centre', async () => {
    const tc = mac(); const w = fakeWin(HOME);
    tc.begin(w);
    const result = { text: 'Clicked', receipt: { tool: 'smart_click', status: 'unverified', executed: true, evidence: { bounds: { x: 300, y: 200, width: 200, height: 100 } } } } as never;
    const run = tc.aroundTool('smart_click', { target: 'Send' }, async () => result);
    await vi.advanceTimersByTimeAsync(500);
    await run;
    expect(w.getBounds()).toEqual(on(400, 250));
  });

  it('hides him from his own captures only: protection on around the capture, off after', async () => {
    const tc = mac(); const w = fakeWin(HOME);
    tc.begin(w);
    const seen: boolean[][] = [];
    const p = tc.withCaptureProtection(async () => { seen.push([...w.protection]); return 7; });
    await vi.advanceTimersByTimeAsync(10);
    await expect(p).resolves.toBe(7);
    expect(seen[0]).toEqual([true]);
    expect(w.protection).toEqual([true, false]);
  });

  it('outside a task he is not touched', async () => {
    const tc = mac(); const w = fakeWin(HOME);
    const cap = vi.fn(async () => 1);
    await tc.withCaptureProtection(cap);
    expect(w.protection).toEqual([]);
    expect(cap).toHaveBeenCalled();
  });
});
