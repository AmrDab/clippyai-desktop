/** task-cursor.ts: Clippy flies to each action's spot and glides home. Fakes only; nothing moves on screen. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('electron', () => ({ screen: {} }));
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  serializeErr: (e: unknown) => e,
}));

import { createTaskCursor, placeBeside, pointsBefore, pointAfter, POINT_GAP, type Rect, type Pt, type CursorWindow } from '../src/main/task-cursor';

const WA: Rect = { x: 0, y: 0, width: 1920, height: 1040 };
const SIZE = { width: 140, height: 110 };
const inside = (r: Rect, p: Pt) => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;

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

describe('placeBeside', () => {
  it('normal: window just below-right of the point', () => {
    expect(placeBeside({ x: 500, y: 400 }, SIZE, WA)).toEqual({ x: 500 + POINT_GAP, y: 400 + POINT_GAP, ...SIZE });
  });
  it('right edge flips to the left side', () => {
    const r = placeBeside({ x: 1900, y: 400 }, SIZE, WA)!;
    expect(r.x + r.width).toBeLessThanOrEqual(1900 - POINT_GAP + 0);
    expect(r.y).toBe(400 + POINT_GAP);
  });
  it('bottom edge flips above', () => {
    const r = placeBeside({ x: 500, y: 1030 }, SIZE, WA)!;
    expect(r.y + r.height).toBe(1030 - POINT_GAP);
    expect(r.x).toBe(500 + POINT_GAP);
  });
  it('bottom-right corner flips both ways', () => {
    const r = placeBeside({ x: 1915, y: 1035 }, SIZE, WA)!;
    expect(r.x + r.width).toBe(1915 - POINT_GAP);
    expect(r.y + r.height).toBe(1035 - POINT_GAP);
  });
  it('top-left corner stays below-right', () => {
    expect(placeBeside({ x: 2, y: 2 }, SIZE, WA)).toEqual({ x: 2 + POINT_GAP, y: 2 + POINT_GAP, ...SIZE });
  });
  it('a second monitor with an offset origin (and a negative one)', () => {
    const wa2: Rect = { x: 1920, y: -200, width: 1280, height: 1000 };
    const r = placeBeside({ x: 3190, y: 790 }, SIZE, wa2)!;
    expect(r.x).toBeGreaterThanOrEqual(wa2.x);
    expect(r.x + r.width).toBeLessThanOrEqual(wa2.x + wa2.width);
    expect(r.y + r.height).toBeLessThanOrEqual(wa2.y + wa2.height);
    const left: Rect = { x: -1280, y: 0, width: 1280, height: 1000 };
    const l = placeBeside({ x: -1270, y: 10 }, SIZE, left)!;
    expect(l.x).toBeGreaterThanOrEqual(-1280);
    expect(inside(l, { x: -1270, y: 10 })).toBe(false);
  });
  it('the point is never inside the window: many points, several work areas, outside the area too', () => {
    const areas: Rect[] = [WA, { x: 1920, y: -200, width: 1280, height: 1000 }, { x: -1280, y: 0, width: 1280, height: 720 }, { x: 0, y: 0, width: 300, height: 200 }];
    for (const wa of areas) {
      for (let ix = -20; ix <= 22; ix++) {
        for (let iy = -20; iy <= 22; iy++) {
          const p = { x: Math.round(wa.x + (wa.width * ix) / 20), y: Math.round(wa.y + (wa.height * iy) / 20) };
          const r = placeBeside(p, SIZE, wa);
          if (r) expect(inside(r, p), JSON.stringify({ p, wa, r })).toBe(false);
        }
      }
    }
  });
  it('a work area too small to keep the point out of the window: no move', () => {
    expect(placeBeside({ x: 50, y: 50 }, SIZE, { x: 0, y: 0, width: 100, height: 100 })).toBeNull();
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
    expect(w.getBounds()).toEqual({ x: 400 + POINT_GAP, y: 300 + POINT_GAP, ...SIZE });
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
    expect(mid.x).toBeLessThan(HOME.x); expect(mid.x).toBeGreaterThan(406);
    await vi.advanceTimersByTimeAsync(200);
    expect(w.getBounds().x).toBe(406);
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
    expect(w.getBounds().x).toBe(800 + POINT_GAP);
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

  it('non-win32: everything is a no-op', async () => {
    const tc = make({ platform: 'darwin' }); const w = fakeWin(HOME);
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
    expect(w.getBounds()).toMatchObject({ x: 400 + POINT_GAP, y: 300 + POINT_GAP });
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
    const br = { x: 406 + 140, y: 306 + 110 };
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
    expect(atRun).toEqual({ x: 406, y: 306, ...SIZE });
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
    expect(w.getBounds()).toEqual({ x: 650 + POINT_GAP, y: 520 + POINT_GAP, ...SIZE });
  });
  it('mouse_drag: start before, end after; type_text: he stays put', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    let atRun: Rect | null = null;
    const p = tc.aroundTool('mouse_drag', { startX: 100, startY: 100, endX: 900, endY: 700 }, async () => { atRun = w.getBounds(); return { text: 'ok' }; });
    await vi.advanceTimersByTimeAsync(500);
    await p;
    expect(atRun).toEqual({ x: 106, y: 106, ...SIZE });
    await vi.advanceTimersByTimeAsync(500);
    expect(w.getBounds()).toEqual({ x: 906, y: 706, ...SIZE });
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
  it('his own mouse action passes through him (a drag path crossing his window lands on the app)', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    let duringRun: boolean[] = [];
    // A stroke heading down-right: the end point is inside where he parks beside the start.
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
    // No point, no pass-through.
    await tc.aroundTool('smart_click', { target: 'Save' }, async () => ({ text: 'ok' }));
    expect(w.passThrough.length).toBe(4);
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
