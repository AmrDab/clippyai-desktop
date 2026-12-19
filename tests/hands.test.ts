import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Call = { result: { text: string }; transportFailed: boolean; sent: boolean };
const st = vi.hoisted(() => ({
  ready: true,
  /** how long ensureClawd takes to bring clawdcursor up (ms); null = it never comes up */
  startMs: 0 as number | null,
  calls: [] as Array<{ tool: string; args: Record<string, unknown>; timeout?: number }>,
  replies: [] as Array<{ result: { text: string }; transportFailed: boolean; sent: boolean }>,
  restart: true,
  restarts: 0,
  ensureWaits: [] as number[],
}));

vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  serializeErr: (e: unknown) => e,
}));
vi.mock('../src/main/clawd-fallback', () => ({
  READY_TIMEOUT_MS: 45_000,
  TIER5_FALLBACK_MAP: { smart_click: 'smart_click', read_screen: 'read_screen', mouse_click: 'mouse_click', get_windows: 'get_windows' },
  tier5Args: (name: string, p: Record<string, unknown>) => (name.startsWith('mouse_') ? { ...p, space: 'screen' } : p),
  isClawdReady: () => st.ready,
  ensureClawd: async (wait: number) => {
    st.ensureWaits.push(wait);
    if (st.ready) return true;
    if (st.startMs === null) { await new Promise((r) => setTimeout(r, wait)); return false; }
    await new Promise((r) => setTimeout(r, st.startMs!));
    st.ready = true;
    return true;
  },
  restartClawd: async () => { st.restarts++; st.ready = st.restart; return st.restart; },
  callClawdToolChecked: async (tool: string, args: Record<string, unknown>, timeout?: number): Promise<Call> => {
    st.calls.push({ tool, args, timeout });
    return st.replies.shift() ?? { result: { text: 'ok' }, transportFailed: false, sent: true };
  },
}));

import { handsCall, setHandsNotifier, resetHandsState, COLD_START_LINES, RESTART_LINE, HANDS_UNAVAILABLE_TEXT, COLD_NOTICE_MS, HANDS_TOOLS } from '../src/main/hands';

const said: string[] = [];
const dropped: Call = { result: { text: '(error:CLAWD_FAILED) Connection closed' }, transportFailed: true, sent: true };
const notSent: Call = { result: { text: '(error:CLAWD_FAILED) clawdcursor not ready' }, transportFailed: true, sent: false };

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(st, { ready: true, startMs: 0, calls: [], replies: [], restart: true, restarts: 0, ensureWaits: [] });
  said.length = 0;
  resetHandsState();
  setHandsNotifier((t) => said.push(t));
});
afterEach(() => { vi.useRealTimers(); });

describe('a hands call', () => {
  it('HANDS_TOOLS is the Tier-5 map', () => {
    expect([...HANDS_TOOLS].sort()).toEqual(['get_windows', 'mouse_click', 'read_screen', 'smart_click']);
  });

  it('runs the tool in clawdcursor with the screen-space args, silently when ready', async () => {
    const r = await handsCall('mouse_click', { x: 10, y: 20 });
    expect(r.text).toBe('ok');
    expect(st.calls).toEqual([{ tool: 'mouse_click', args: { x: 10, y: 20, space: 'screen' }, timeout: 30_000 }]);
    expect(said).toEqual([]);
  });

  it('smart_click gets a receipt (unverified when it ran, error when it did not)', async () => {
    const ok = await handsCall('smart_click', { target: 'Save' });
    expect(ok.receipt).toMatchObject({ tool: 'smart_click', status: 'unverified', executed: true, execution_path: 'clawdcursor' });
    st.replies = [{ result: { text: '(error:CLAWD_FAILED) {"error":"no_clickable_target"}' }, transportFailed: false, sent: true }];
    const bad = await handsCall('smart_click', { target: 'Nope' });
    expect(bad.receipt).toMatchObject({ status: 'error', executed: false });
    expect((await handsCall('read_screen', {})).receipt).toBeUndefined();
  });
});

describe('cold start', () => {
  it('waits up to 45 s and says ONE line after 1.5 s', async () => {
    st.ready = false; st.startMs = 5_000;
    const p = handsCall('read_screen', {});
    await vi.advanceTimersByTimeAsync(COLD_NOTICE_MS - 1);
    expect(said).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(said).toHaveLength(1);
    expect(COLD_START_LINES).toContain(said[0]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await p).text).toBe('ok');
    expect(st.ensureWaits).toEqual([45_000]);
    // a second call while it is warm adds nothing
    await handsCall('read_screen', {});
    expect(said).toHaveLength(1);
  });

  it('says nothing when it is up within 1.5 s', async () => {
    st.ready = false; st.startMs = 800;
    const p = handsCall('read_screen', {});
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await p).text).toBe('ok');
    expect(said).toEqual([]);
  });

  it('says it once per cold start, not once per call', async () => {
    st.ready = false; st.startMs = null; // never comes up
    const first = handsCall('read_screen', {});
    await vi.advanceTimersByTimeAsync(2_000);
    const second = handsCall('read_screen', {});
    await vi.advanceTimersByTimeAsync(2_000);
    expect(said).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all([first, second]);
    // up later; a new cold start (it went away again) may say a line again
    st.ready = true;
    await handsCall('read_screen', {});
    st.ready = false; st.startMs = 3_000;
    const third = handsCall('read_screen', {});
    await vi.advanceTimersByTimeAsync(5_000);
    await third;
    expect(said).toHaveLength(2);
  });

  it('after 45 s without it: a plain HANDS_UNAVAILABLE error, no tool call', async () => {
    st.ready = false; st.startMs = null;
    const p = handsCall('smart_click', { target: 'Save' });
    await vi.advanceTimersByTimeAsync(46_000);
    const r = await p;
    expect(r.text).toBe(`(error:HANDS_UNAVAILABLE) ${HANDS_UNAVAILABLE_TEXT}`);
    expect(HANDS_UNAVAILABLE_TEXT).toBe("My hands aren't responding right now. Try again in a moment.");
    expect(st.calls).toHaveLength(0);
    expect(r.receipt).toMatchObject({ status: 'error', executed: false });
  });
});

describe('a dropped connection', () => {
  it('restarts once, says so, and runs a read-only tool again', async () => {
    st.replies = [dropped, { result: { text: 'the screen' }, transportFailed: false, sent: true }];
    const r = await handsCall('read_screen', {});
    expect(r.text).toBe('the screen');
    expect(st.restarts).toBe(1);
    expect(st.calls).toHaveLength(2);
    expect(said).toEqual([RESTART_LINE]);
  });

  it.each(['smart_click', 'mouse_click'])('does NOT run %s again: the action may or may not have happened', async (tool) => {
    st.replies = [dropped];
    const r = await handsCall(tool, { target: 'Send', x: 1, y: 2 });
    expect(st.restarts).toBe(1);
    expect(st.calls).toHaveLength(1);
    expect(r.text).toMatch(/^\(error:HANDS_INTERRUPTED\) .*may or may not have happened.*Look at the screen again/);
    expect(said).toEqual([RESTART_LINE]);
  });

  it('a request that never left Clippy is safe to send again, whatever the tool', async () => {
    st.replies = [notSent, { result: { text: 'Clicked "Save"' }, transportFailed: false, sent: true }];
    const r = await handsCall('smart_click', { target: 'Save' });
    expect(r.text).toBe('Clicked "Save"');
    expect(st.calls).toHaveLength(2);
  });

  it('a second drop on the retry is HANDS_UNAVAILABLE', async () => {
    st.replies = [dropped, dropped];
    const r = await handsCall('get_windows', {});
    expect(r.text).toMatch(/^\(error:HANDS_UNAVAILABLE\) My hands aren't responding/);
    expect(st.restarts).toBe(1);
    expect(st.calls).toHaveLength(2);
  });

  it('clawdcursor would not restart (off, or the respawn limit): HANDS_UNAVAILABLE', async () => {
    st.replies = [dropped]; st.restart = false;
    const r = await handsCall('read_screen', {});
    expect(r.text).toMatch(/^\(error:HANDS_UNAVAILABLE\)/);
    expect(st.calls).toHaveLength(1);
  });

  it('a tool-level failure (element not found) is returned as is: no restart, no retry', async () => {
    st.replies = [{ result: { text: '(error:CLAWD_FAILED) no such element' }, transportFailed: false, sent: true }];
    const r = await handsCall('read_screen', {});
    expect(r.text).toBe('(error:CLAWD_FAILED) no such element');
    expect(st.restarts).toBe(0);
    expect(said).toEqual([]);
  });
});

describe('read_screen arguments', () => {
  it('mode ocr is ocr_read_screen, find is find_element, the rest is a plain read', async () => {
    const { handsTarget } = await import('../src/main/hands');
    expect(handsTarget('read_screen', { mode: 'ocr', find: 'x' })).toEqual({ tool: 'ocr_read_screen', params: {} });
    expect(handsTarget('read_screen', { find: ' Send ' })).toEqual({ tool: 'find_element', params: { name: 'Send' } });
    expect(handsTarget('read_screen', { mode: 'accessibility' })).toEqual({ tool: 'read_screen', params: {} });
    expect(handsTarget('smart_click', { target: 'OK' })).toEqual({ tool: 'smart_click', params: { target: 'OK' } });
  });
});
