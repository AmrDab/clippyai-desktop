/** An approval card ends the ride first: pointer restored, window clickable, THEN the card is sent. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({ screen: {} }));
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  serializeErr: (e: unknown) => e,
  redactArgs: (a: unknown) => a,
}));

import { requestApproval, setBeforeCard, cancelAllApprovals } from '../src/main/approval';
import { createTaskCursor, type CursorWindow, type Rect } from '../src/main/task-cursor';

const HOME: Rect = { x: 1760, y: 920, width: 140, height: 110 };

beforeEach(() => { vi.useFakeTimers(); });

describe('requestApproval and the ride', () => {
  it('runs the hook and waits for it before the card goes to the renderer', async () => {
    const order: string[] = [];
    setBeforeCard(async () => { await new Promise((r) => setTimeout(r, 50)); order.push('hook done'); });
    const win = { isDestroyed: () => false, webContents: { send: (ch: string) => order.push(`send:${ch}`) } };
    const p = requestApproval(win as never, { tool: 'smart_click', summary: "Click 'Send'", actionClass: 'destructive_send' });
    await vi.advanceTimersByTimeAsync(10);
    expect(order).toEqual([]); // not shown yet
    await vi.advanceTimersByTimeAsync(100);
    expect(order).toEqual(['hook done', 'send:approval-request']);
    cancelAllApprovals();
    await expect(p).resolves.toBe('cancelled');
    setBeforeCard(null);
  });

  it('a throwing hook never blocks the card', async () => {
    setBeforeCard(async () => { throw new Error('boom'); });
    const sent: string[] = [];
    const win = { isDestroyed: () => false, webContents: { send: (ch: string) => sent.push(ch) } };
    const p = requestApproval(win as never, { tool: 'x', summary: 'y', actionClass: 'desktop_input' });
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toEqual(['approval-request']);
    cancelAllApprovals(); await p;
    setBeforeCard(null);
  });

  it('with the real task cursor: pointer restored and lock released before the card is sent', async () => {
    const order: string[] = [];
    const mouse = { x: 0, y: 0 };
    let b = { ...HOME };
    const w: CursorWindow = {
      isDestroyed: () => false, getBounds: () => ({ ...b }), setBounds: (r) => { b = { ...r }; },
      setContentProtection() {}, setIgnoreMouseEvents: (f) => { order.push(`ignore:${f}`); },
    };
    const tc = createTaskCursor({
      platform: 'win32', pointer: () => ({ ...mouse }), followMs: 33,
      pointerStyle: { begin: async () => { order.push('pointer:on'); }, end: async () => { await new Promise((r) => setTimeout(r, 20)); order.push('pointer:restored'); } },
      ride: (on) => { order.push(`ride:${on}`); },
      workAreaAt: () => ({ x: 0, y: 0, width: 1920, height: 1040 }), log: { info() {} }, protectionSettleMs: 0,
    });
    tc.begin(w); tc.noteInput();
    mouse.x = 500; mouse.y = 400;
    await vi.advanceTimersByTimeAsync(600);
    expect(tc.isFollowing()).toBe(true);
    order.length = 0;
    setBeforeCard(() => tc.stopRide());
    const win = { isDestroyed: () => false, webContents: { send: (ch: string) => order.push(`send:${ch}`) } };
    const p = requestApproval(win as never, { tool: 'smart_click', summary: "Click 'Delete'", actionClass: 'destructive_file' });
    await vi.advanceTimersByTimeAsync(100);
    expect(order).toEqual(['ride:false', 'ignore:false', 'pointer:restored', 'send:approval-request']);
    expect(tc.isFollowing()).toBe(false);
    cancelAllApprovals(); await p;
    setBeforeCard(null);
  });
});
