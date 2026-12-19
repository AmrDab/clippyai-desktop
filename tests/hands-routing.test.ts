/**
 * executeTool: with hands mode 'clawdcursor' the model's on-screen tools run in
 * clawdcursor (hands.ts), inside the same takeover / flying-cursor / capture
 * wrappers, with no second run in-process or through the Tier-5 fallback.
 * Nothing is started and nothing moves: hands, the cursor and the takeover
 * monitor are fakes.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import os from 'os';

const m = vi.hoisted(() => ({
  order: [] as string[],
  handsCall: vi.fn(),
  callClawdTool: vi.fn(),
  ensureClawd: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => os.tmpdir(), getAppPath: () => process.cwd() },
  clipboard: { availableFormats: () => [], readText: () => '', writeText: () => {} },
  BrowserWindow: class {}, screen: {}, shell: {}, nativeImage: {},
}));
vi.mock('../src/main/clawd-fallback', () => ({
  TIER5_FALLBACK_MAP: { smart_click: 'smart_click', focus_window: 'focus_window', ocr_read_screen: 'ocr_read_screen', read_screen: 'read_screen' },
  ensureClawd: (...a: unknown[]) => m.ensureClawd(...a),
  callClawdTool: (...a: unknown[]) => m.callClawdTool(...a),
  clawdState: () => ({ state: 'disabled' }),
  tier5Args: (_n: string, p: unknown) => p,
}));
vi.mock('../src/main/hands', () => ({
  HANDS_TOOLS: new Set(['smart_click', 'focus_window', 'ocr_read_screen', 'read_screen']),
  handsCall: (...a: unknown[]) => m.handsCall(...a),
}));
vi.mock('../src/main/task-cursor', () => ({
  taskCursor: {
    aroundTool: async (tool: string, _p: unknown, run: () => Promise<unknown>) => { m.order.push(`around:${tool}`); return run(); },
    withCaptureProtection: async (capture: () => Promise<unknown>) => { m.order.push('capture'); return capture(); },
  },
}));
vi.mock('../src/main/user-takeover', async (orig) => {
  const real = await orig<typeof import('../src/main/user-takeover')>();
  return {
    ...real,
    noteClippyInputFor: (tool: string, ms: number) => { m.order.push(`grace:${tool}:${ms}`); },
    noteClippyInput: (tool: string) => { m.order.push(`grace-after:${tool}`); },
    arm: () => {},
  };
});
vi.mock('child_process', async (orig) => {
  const real = await orig<typeof import('child_process')>();
  return { ...real, execFile: (...a: unknown[]) => m.execFile(...a) };
});

import { executeTool } from '../src/main/tools';
import { setHandsMode, resetHandsMode } from '../src/main/hands-mode';

const originalPlatform = process.platform;
beforeAll(() => { Object.defineProperty(process, 'platform', { value: 'win32' }); });
afterAll(() => { Object.defineProperty(process, 'platform', { value: originalPlatform }); });
beforeEach(() => {
  m.order.length = 0;
  resetHandsMode();
  m.handsCall.mockReset().mockResolvedValue({ text: 'from clawdcursor' });
  m.callClawdTool.mockReset().mockResolvedValue({ text: 'tier5' });
  m.ensureClawd.mockReset().mockResolvedValue(true);
  // in-process PowerShell is never spawned: any attempt fails
  m.execFile.mockReset().mockImplementation((_f: string, a: string[], _o: unknown, cb: (e: Error) => void) => { if (!a.join(' ').includes('get-foreground-window')) m.order.push('in-process'); cb(new Error('no powershell in tests')); });
});

const model = { viaModel: true };

describe('hands mode clawdcursor (the default)', () => {
  it('a model call runs in clawdcursor, in place of the in-process body', async () => {
    const r = await executeTool('focus_window', { title: 'Notepad' }, model);
    expect(r.text).toBe('from clawdcursor');
    expect(m.handsCall).toHaveBeenCalledWith('focus_window', { title: 'Notepad' });
    expect(m.order).not.toContain('in-process');
  });

  it('keeps the takeover grace and the flying cursor around it', async () => {
    await executeTool('smart_click', { target: 'Save' }, model);
    expect(m.order).toEqual(['grace:smart_click:75000', 'around:smart_click', 'capture', 'grace-after:smart_click']);
  });

  it.each(['smart_click', 'read_screen', 'ocr_read_screen'])('%s is run under capture protection', async (tool) => {
    await executeTool(tool, { target: 'Save' }, model);
    expect(m.order).toContain('capture');
    expect(m.order.indexOf(`around:${tool}`)).toBeLessThan(m.order.indexOf('capture'));
  });

  it('focus_window is not capture-protected (it never captures)', async () => {
    await executeTool('focus_window', { title: 'x' }, model);
    expect(m.order).not.toContain('capture');
  });

  it('no silent fallback and no double run: a failure stays the failure, Tier 5 is not tried', async () => {
    m.handsCall.mockResolvedValue({ text: '(error:UI_NOT_FOUND) not there' }); // a fallback-eligible code
    const r = await executeTool('smart_click', { target: 'Save' }, model);
    expect(r.text).toBe('(error:UI_NOT_FOUND) not there');
    expect(m.handsCall).toHaveBeenCalledTimes(1);
    expect(m.ensureClawd).not.toHaveBeenCalled();
    expect(m.callClawdTool).not.toHaveBeenCalled();
    expect(m.order).not.toContain('in-process');
  });

  it('a call that is not the model\'s (screen context, verification, undo) stays in-process', async () => {
    await executeTool('focus_window', { title: 'Notepad' });
    expect(m.handsCall).not.toHaveBeenCalled();
    expect(m.order).toContain('in-process');
  });

  it('tools with no clawdcursor twin are untouched', async () => {
    const r = await executeTool('get_current_time_tz', { timezone: 'UTC' }, model);
    expect(m.handsCall).not.toHaveBeenCalled();
    expect(r.text).toBeTruthy();
  });
});

describe('hands mode legacy', () => {
  it('in-process first, the Tier-5 fallback after: today\'s behaviour', async () => {
    setHandsMode('legacy');
    m.execFile.mockImplementation((_f: string, a: string[], _o: unknown, cb: (e: Error | null, o?: unknown) => void) => {
      m.order.push('in-process');
      cb(null, { stdout: '{"success":false,"error":"Window not found matching Title=\'zzz\' ProcessId=0"}', stderr: '' });
    });
    const r = await executeTool('focus_window', { title: 'zzz' }, model);
    expect(m.handsCall).not.toHaveBeenCalled();
    expect(m.order).toContain('in-process');
    // UI_NOT_FOUND is fallback-eligible: clawdcursor ran as the fallback, once
    expect(m.ensureClawd).toHaveBeenCalledTimes(1);
    expect(m.callClawdTool).toHaveBeenCalledTimes(1);
    expect(r.text).toBe('tier5');
  });
});

describe('takeover grace for clawdcursor\'s input tools', () => {
  it('focus_window holds the grace (its focus sends input: live test 2026-12-19)', async () => {
    await executeTool('focus_window', { title: 'Notepad' }, model);
    expect(m.order).toEqual(['grace:focus_window:75000', 'around:focus_window', 'grace-after:focus_window']);
  });
  it('minimize_window too (in-process or not)', async () => {
    await executeTool('minimize_window', { title: 'Notepad' });
    expect(m.order[0]).toMatch(/^grace:minimize_window:/);
  });
  it('the reads send no input: no grace', async () => {
    for (const t of ['read_screen', 'ocr_read_screen', 'smart_read', 'get_active_window', 'get_windows', 'get_focused_element', 'find_element', 'wait_for_element']) {
      m.order.length = 0;
      await executeTool(t, {}, model);
      expect(m.order.some((o) => o.startsWith('grace:')), t).toBe(false);
    }
  });
});

describe('name-first tools', () => {
  it('invoke_element, find_element, wait_for_element always run in clawdcursor, in either mode', async () => {
    for (const mode of ['clawdcursor', 'legacy'] as const) {
      setHandsMode(mode);
      m.handsCall.mockClear();
      await executeTool('invoke_element', { name: 'Save' }, model);
      await executeTool('find_element', { name: 'Save' });
      await executeTool('wait_for_element', { name: 'Save', timeoutMs: 2000 });
      expect(m.handsCall.mock.calls.map((c) => c[0])).toEqual(['invoke_element', 'find_element', 'wait_for_element']);
    }
  });

  it('invoke_element holds the takeover grace like any input tool', async () => {
    await executeTool('invoke_element', { name: 'Save' }, model);
    expect(m.order[0]).toMatch(/^grace:invoke_element:/);
  });
});
