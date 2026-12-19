/** task-cursor.ts: Clippy flies to each action's spot and glides home. Fakes only; nothing moves on screen. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('electron', () => ({ screen: {} }));
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  serializeErr: (e: unknown) => e,
}));

import { createTaskCursor, placeOn, anchorOffset, ANCHOR, SPRITE, type Rect, type Pt, type CursorWindow } from '../src/main/task-cursor';

const WA: Rect = { x: 0, y: 0, width: 1920, height: 1040 };
const SIZE = { width: 140, height: 110 };
/** The idle window that puts his anchor on (x, y). */
const on = (x: number, y: number): Rect => { const o = anchorOffset(SIZE); return { x: x - o.x, y: y - o.y, ...SIZE }; };

function fakeWin(start: Rect) {
  let b = { ...start };
  let destroyed = false;
  const protection: boolean[] = [];
  const passThrough: boolean[] = [];
  const forward: boolean[] = [];
  const w: CursorWindow & { sets: Rect[]; drag(r: Rect): void; destroy(): void; protection: boolean[]; passThrough: boolean[]; forward: boolean[] } = {
    isDestroyed: () => destroyed,
    getBounds: () => ({ ...b }),
    setBounds: (r) => { b = { ...r }; w.sets.push({ ...r }); },
    setContentProtection: (f) => { protection.push(f); },
    setIgnoreMouseEvents: (f, o) => { passThrough.push(f); if (o?.forward) forward.push(true); },
    sets: [],
    protection,
    passThrough,
    forward,
    drag: (r) => { b = { ...r }; }, // the user's own drag: no setBounds from us
    destroy: () => { destroyed = true; },
  };
  return w;
}

/** The real pointer (DIP) and the Clippy-styled pointer, as fakes. */
const mouse: Pt = { x: 0, y: 0 };
const style = { calls: [] as string[], begin: async () => { style.calls.push('begin'); }, end: async () => { style.calls.push('end'); } };
const FOLLOW_MS = 33;
const rideLog: Array<'on' | 'off'> = [];

function make(over: Partial<Parameters<typeof createTaskCursor>[0]> = {}) {
  return createTaskCursor({
    platform: 'win32',
    pointer: () => ({ ...mouse }),
    pointerStyle: style,
    followMs: FOLLOW_MS,
    ride: (on) => { rideLog.push(on ? 'on' : 'off'); },
    workAreaAt: () => WA,
    log: { info() {} },
    protectionSettleMs: 0,
    ...over,
  });
}

beforeEach(() => { vi.useFakeTimers(); mouse.x = 0; mouse.y = 0; style.calls.length = 0; rideLog.length = 0; });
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

describe('aroundTool', () => {
  const HOME: Rect = { x: 1760, y: 920, width: 140, height: 110 };
  it('an action runs as is; inactive just runs it; a throw propagates', async () => {
    const tc = make();
    await expect(tc.aroundTool('mouse_click', { x: 1, y: 1 }, async () => ({ text: 'inactive' }))).resolves.toEqual({ text: 'inactive' });
    const w = fakeWin(HOME); tc.begin(w);
    await expect(tc.aroundTool('key_press', {}, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
  });
  it('a click-type action passes through him while it runs (he sits home, maybe on the spot); typing does not', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    let during: Array<[boolean, unknown]> = [];
    await tc.aroundTool('mouse_drag', { startX: 1, startY: 1, endX: 9, endY: 9 }, async () => { during = [...w.passThrough]; return { text: 'ok' }; });
    expect(during).toEqual([true]);
    expect(w.passThrough).toEqual([true, false]);
    await expect(tc.aroundTool('mouse_click', { x: 5, y: 5 }, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(w.passThrough).toEqual([true, false, true, false]); // restored even on a throw
    await tc.aroundTool('smart_click', { target: 'Save' }, async () => ({ text: 'ok' }));
    await tc.aroundTool('invoke_element', { name: 'Save' }, async () => ({ text: 'ok' }));
    expect(w.passThrough.length).toBe(8);
    await tc.aroundTool('type_text', { text: 'hi' }, async () => ({ text: 'ok' }));
    expect(w.passThrough.length).toBe(8);
  });
  it('it never moves him: flying to a tool\'s point is gone', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    await tc.aroundTool('mouse_click', { x: 400, y: 300 }, async () => ({ text: 'ok' }));
    await tc.aroundTool('smart_click', { target: 'x' }, async () => ({ text: 'Clicked "x" via OCR (matched "x" at 812,640)' }));
    expect(w.sets).toHaveLength(0);
  });
});

describe('riding the real pointer', () => {
  const HOME: Rect = { x: 1760, y: 920, width: 140, height: 110 };
  const moveMouse = async (x: number, y: number, ms = 600): Promise<void> => { mouse.x = x; mouse.y = y; await vi.advanceTimersByTimeAsync(ms); };

  it('he stays home until Clippy drives input: a moving pointer alone does nothing', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    await moveMouse(500, 400);
    await moveMouse(700, 300);
    expect(w.sets).toHaveLength(0);
    expect(tc.isFollowing()).toBe(false);
    expect(style.calls).toEqual([]);
  });

  it('after input began he follows only once the pointer has moved; the sprite anchor sits on it', async () => {
    mouse.x = 300; mouse.y = 200;
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    tc.noteInput();
    await vi.advanceTimersByTimeAsync(500);
    expect(w.sets).toHaveLength(0); // the pointer has not moved since: he stays home
    expect(tc.isFollowing()).toBe(false);
    await moveMouse(500, 400);
    expect(tc.isFollowing()).toBe(true);
    expect(w.getBounds()).toEqual(on(500, 400));
    await moveMouse(900, 650, 100);
    expect(w.getBounds()).toEqual(on(900, 650));
  });

  it('only acts when the pointer changed', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w); tc.noteInput();
    await moveMouse(500, 400);
    const n = w.sets.length;
    await vi.advanceTimersByTimeAsync(1000); // pointer still
    expect(w.sets.length).toBe(n);
  });

  it('the Clippy pointer is switched on when he starts riding, never for a task that did not move it', async () => {
    const quiet = make(); const w0 = fakeWin(HOME);
    quiet.begin(w0); quiet.noteInput();
    await vi.advanceTimersByTimeAsync(500);
    await quiet.end();
    expect(style.calls).toEqual(['end']); // nothing to restore: a no-op there
    style.calls.length = 0;
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w); tc.noteInput();
    await moveMouse(500, 400);
    expect(style.calls).toEqual(['begin']);
  });

  it('his window lets the mouse through while he rides, and is restored afterwards', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w); tc.noteInput();
    await moveMouse(500, 400);
    expect(w.passThrough).toEqual([true]);
    expect(w.forward).toEqual([true]);
    // an action while riding does not toggle it
    await tc.aroundTool('mouse_click', { x: 5, y: 5 }, async () => ({ text: 'ok' }));
    expect(w.passThrough).toEqual([true]);
    const e = tc.end();
    await vi.advanceTimersByTimeAsync(600);
    await e;
    expect(w.passThrough).toEqual([true, false]);
  });

  it('at the end he stops polling, the pointer is restored, and he glides to the exact home', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w); tc.noteInput();
    await moveMouse(500, 400);
    const e = tc.end();
    expect(style.calls).toEqual(['begin', 'end']);
    await vi.advanceTimersByTimeAsync(600);
    await e;
    expect(w.getBounds()).toEqual(HOME);
    expect(tc.isFollowing()).toBe(false);
    const n = w.sets.length;
    await moveMouse(100, 100, 500); // polling is over
    expect(w.sets.length).toBe(n);
  });

  it('input noted outside a task, or after the task ended, starts nothing', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.noteInput(); // no task yet
    tc.begin(w);
    await moveMouse(500, 400);
    expect(tc.isFollowing()).toBe(false);
    tc.noteInput();
    await tc.end();
    tc.noteInput();
    await moveMouse(10, 10);
    expect(w.sets).toHaveLength(0);
  });

  it('a throwing pointer or a destroyed window never fails the task', async () => {
    const tc = make({ pointer: () => { throw new Error('no screen'); } }); const w = fakeWin(HOME);
    tc.begin(w); tc.noteInput();
    await vi.advanceTimersByTimeAsync(300);
    expect(w.sets).toHaveLength(0);
    const tc2 = make(); const w2 = fakeWin(HOME);
    tc2.begin(w2); tc2.noteInput(); w2.destroy();
    await moveMouse(500, 400);
    await expect(tc2.end()).resolves.toBeUndefined();
  });

  it('no task cursor off Windows/macOS', async () => {
    const tc = make({ platform: 'linux' }); const w = fakeWin(HOME);
    tc.begin(w); tc.noteInput();
    await moveMouse(500, 400);
    expect(w.sets).toHaveLength(0);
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

  it('rides the pointer once he drives input and glides home to the exact saved bounds', async () => {
    const tc = mac(); const w = fakeWin(HOME);
    tc.begin(w);
    expect(tc.isActive()).toBe(true);
    tc.noteInput();
    mouse.x = 400; mouse.y = 300; // global points are DIP on macOS: no conversion
    await vi.advanceTimersByTimeAsync(600);
    expect(style.calls).toEqual(['begin']); // the pointer swap is Windows-only: task-pointer.ts is a no-op on darwin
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

describe('every way a task ends puts the pointer back', () => {
  const HOME: Rect = { x: 1760, y: 920, width: 140, height: 110 };
  it('end() asks for the restore whether or not he ever rode (done, failed, Stop, takeover and errors all end through it)', async () => {
    const a = make(); a.begin(fakeWin(HOME));
    await a.end();
    const b = make(); b.begin(fakeWin(HOME)); b.noteInput();
    mouse.x = 50; mouse.y = 60;
    await vi.advanceTimersByTimeAsync(600);
    const e = b.end();
    await vi.advanceTimersByTimeAsync(600);
    await e;
    expect(style.calls).toEqual(['end', 'begin', 'end']);
    await b.end(); // idempotent: asked again, harmless
    expect(style.calls.filter((c) => c === 'begin')).toHaveLength(1);
  });
  it('a task that is ended before begin() (a failed begin) still restores', async () => {
    const tc = make();
    await tc.end();
    expect(style.calls).toEqual(['end']);
  });
});

describe('the ride lock, and a user moment ending the ride', () => {
  const HOME: Rect = { x: 1760, y: 920, width: 140, height: 110 };
  const moveMouse = async (x: number, y: number, ms = 600): Promise<void> => { mouse.x = x; mouse.y = y; await vi.advanceTimersByTimeAsync(ms); };

  it('the lock and the renderer hear about the ride: on at follow_start, off when it stops', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w); tc.noteInput();
    expect(rideLog).toEqual([]);
    await moveMouse(500, 400);
    expect(rideLog).toEqual(['on']);
    const e = tc.end();
    await vi.advanceTimersByTimeAsync(600);
    await e;
    expect(rideLog).toEqual(['on', 'off']);
  });

  it('the lock is released BEFORE his window becomes clickable again', async () => {
    const events: string[] = [];
    const tc = make({ ride: (on) => { events.push(`lock:${on}`); } }); const w = fakeWin(HOME);
    const set = w.setIgnoreMouseEvents;
    w.setIgnoreMouseEvents = (f, o) => { events.push(`ignore:${f}`); set(f, o); };
    tc.begin(w); tc.noteInput();
    await moveMouse(500, 400);
    await tc.stopRide();
    expect(events).toEqual(['lock:true', 'ignore:true', 'lock:false', 'ignore:false']);
  });

  it('stopRide: pointer back, click-through off, no more following; the task goes on', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w); tc.noteInput();
    await moveMouse(500, 400);
    expect(tc.isFollowing()).toBe(true);
    await tc.stopRide();
    expect(tc.isFollowing()).toBe(false);
    expect(tc.isActive()).toBe(true);
    expect(style.calls).toEqual(['begin', 'end']);
    expect(w.passThrough.at(-1)).toBe(false);
    const n = w.sets.length;
    await moveMouse(900, 700, 300); // not polled any more
    expect(w.sets.length).toBe(n);
  });

  it('after the user answered, the next input tool starts the ride again', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w); tc.noteInput();
    await moveMouse(500, 400);
    await tc.stopRide();
    tc.noteInput();
    await moveMouse(800, 600);
    expect(tc.isFollowing()).toBe(true);
    expect(rideLog).toEqual(['on', 'off', 'on']);
    expect(style.calls).toEqual(['begin', 'end', 'begin']);
  });

  it('stopRide with no ride running is harmless', async () => {
    const tc = make(); const w = fakeWin(HOME);
    tc.begin(w);
    await expect(tc.stopRide()).resolves.toBeUndefined();
    expect(rideLog).toEqual([]);
  });
});
