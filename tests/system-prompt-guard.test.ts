/**
 * executeTool: input tools refuse to act in an OS permission / security prompt
 * (the foreground process, or a processName / app / title argument aimed at one),
 * on the hands path and the in-process path alike. A failed lookup lets the call
 * through. Nothing is spawned: hands, the cursor, the bridge and the PowerShell
 * host are fakes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'os';

const m = vi.hoisted(() => ({
  order: [] as string[],
  handsCall: vi.fn(),
  psScript: vi.fn(),
  activeWindow: vi.fn(),
  listWindows: vi.fn(),
  skipBody: false,
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => os.tmpdir(), getAppPath: () => process.cwd() },
  clipboard: { availableFormats: () => [], readText: () => '', writeText: () => {} },
  BrowserWindow: class {}, screen: {}, shell: {}, nativeImage: {},
}));
vi.mock('../src/main/clawd-fallback', () => ({
  TIER5_FALLBACK_MAP: { smart_click: 'smart_click' },
  ensureClawd: async () => false,
  callClawdTool: async () => ({ text: 'tier5' }),
  clawdState: () => ({ state: 'disabled' }),
  tier5Args: (_n: string, p: unknown) => p,
}));
vi.mock('../src/main/hands', () => ({
  HANDS_TOOLS: new Set(['smart_click', 'focus_window']),
  handsCall: (...a: unknown[]) => m.handsCall(...a),
}));
vi.mock('../src/main/task-cursor', () => ({
  taskCursor: {
    noteInput: () => { m.order.push('noteInput'); },
    aroundTool: async (tool: string, _p: unknown, run: () => Promise<unknown>) => { m.order.push(`around:${tool}`); return m.skipBody ? { text: 'body skipped' } : run(); },
    withCaptureProtection: async (capture: () => Promise<unknown>) => capture(),
  },
}));
vi.mock('../src/main/user-takeover', async (orig) => {
  const real = await orig<typeof import('../src/main/user-takeover')>();
  return { ...real, noteClippyInputFor: () => { m.order.push('grace'); }, noteClippyInput: () => {}, arm: () => {} };
});
vi.mock('../src/main/win-host', async (orig) => {
  const real = await orig<typeof import('../src/main/win-host')>();
  return { ...real, psScript: (...a: unknown[]) => m.psScript(...a) };
});
vi.mock('../src/main/mac-bridge-native', async (orig) => {
  const real = await orig<typeof import('../src/main/mac-bridge-native')>();
  return { ...real, isBridgeAvailable: () => true, activeWindow: (...a: unknown[]) => m.activeWindow(...a), listWindows: (...a: unknown[]) => m.listWindows(...a) };
});

import { executeTool } from '../src/main/tools';
import { setHandsMode, resetHandsMode } from '../src/main/hands-mode';

const originalPlatform = process.platform;
const setPlatform = (p: string) => Object.defineProperty(process, 'platform', { value: p });
let clock = 1_000_000;

function foreground(processName: string) {
  const w = { handle: 7, processId: 4242, processName, title: 'x', exStyle: 0, style: 0, bounds: { x: 0, y: 0, width: 10, height: 10 } };
  return { stdout: JSON.stringify({ foreground: 7, candidates: [w], success: true }), stderr: '' };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock += 10_000;
  vi.setSystemTime(clock);
  m.order.length = 0;
  m.skipBody = false;
  setPlatform('win32'); // before resetHandsMode: the default depends on the platform (legacy on macOS)
  resetHandsMode();
  m.handsCall.mockReset().mockResolvedValue({ text: 'clicked' });
  m.psScript.mockReset().mockResolvedValue(foreground('notepad'));
  m.activeWindow.mockReset();
  m.listWindows.mockReset().mockResolvedValue({ windows: [] });
});
afterEach(() => { vi.useRealTimers(); setPlatform(originalPlatform); });

describe('system prompt guard', () => {
  it('refuses a click while consent.exe (the UAC prompt) is in front', async () => {
    m.psScript.mockResolvedValue(foreground('consent'));
    const r = await executeTool('smart_click', { target: 'Yes' }, { viaModel: true });
    expect(r.text).toMatch(/^\(error:SYSTEM_PROMPT\) That is a system permission or security prompt \(consent\): only the user answers it\./);
    expect(m.handsCall).not.toHaveBeenCalled();
    expect(m.order).toEqual([]); // no grace, no cursor: nothing was started
  });

  it('refuses on the macOS path too: UserNotificationCenter in front, in-process mouse_click', async () => {
    setPlatform('darwin');
    setHandsMode('legacy');
    m.activeWindow.mockResolvedValue({ pid: 99, app: 'UserNotificationCenter', title: 'Allow', windowID: 1, bounds: {}, layer: 0, alpha: 1, minimized: false });
    const r = await executeTool('mouse_click', { x: 10, y: 10 }, { viaModel: true });
    expect(r.text).toContain('(error:SYSTEM_PROMPT)');
    expect(r.text).toContain('UserNotificationCenter');
    expect(m.order).toEqual([]);
  });

  it('macOS: a consent prompt on screen is refused even when it is not the frontmost app (UNC at layer 8)', async () => {
    setPlatform('darwin');
    setHandsMode('legacy');
    const win = (app: string, layer: number, w = 260, h = 250) => ({ pid: 1, app, title: '', windowID: 1, bounds: { x: 0, y: 0, width: w, height: h }, layer, alpha: 1, minimized: false });
    m.listWindows.mockResolvedValue({ windows: [win('Dock', 20, 2240, 1260), win('UserNotificationCenter', 8), win('TextEdit', 0, 800, 600)] });
    m.activeWindow.mockResolvedValue(win('TextEdit', 0));
    const r = await executeTool('mouse_click', { x: 10, y: 10 }, { viaModel: true });
    expect(r.text).toContain('(error:SYSTEM_PROMPT)');
    expect(r.text).toContain('UserNotificationCenter');
    expect(m.listWindows).toHaveBeenCalledWith({ onScreenOnly: true, allLayers: true });
  });

  it('macOS: a zero-size or transparent protected window does not block', async () => {
    setPlatform('darwin');
    const win = (app: string, w: number, alpha: number) => ({ pid: 1, app, title: '', windowID: 1, bounds: { x: 0, y: 0, width: w, height: w }, layer: 8, alpha, minimized: false });
    m.listWindows.mockResolvedValue({ windows: [win('UserNotificationCenter', 0, 1), win('SecurityAgent', 200, 0)] });
    m.activeWindow.mockResolvedValue({ pid: 5, app: 'TextEdit', title: '', windowID: 2, bounds: {}, layer: 0, alpha: 1, minimized: false });
    const r = await executeTool('invoke_element', { name: 'Bold' }, { viaModel: true });
    expect(r.text).not.toContain('SYSTEM_PROMPT');
  });

  it('Windows: a credential prompt that is visible but not in front is refused', async () => {
    const w = (handle: number, processName: string) => ({ handle, processId: handle, processName, title: 'x', exStyle: 0, style: 0, bounds: { x: 0, y: 0, width: 10, height: 10 } });
    m.psScript.mockResolvedValue({ stdout: JSON.stringify({ foreground: 1, candidates: [w(1, 'notepad'), w(2, 'CredentialUIBroker')], success: true }), stderr: '' });
    const r = await executeTool('smart_click', { target: 'Save' }, { viaModel: true });
    expect(r.text).toContain('(error:SYSTEM_PROMPT)');
    expect(r.text).toContain('CredentialUIBroker');
  });

  it('refuses a name-first click on the hands path', async () => {
    setPlatform('darwin');
    m.activeWindow.mockResolvedValue({ pid: 99, app: 'UserNotificationCenter', title: '', windowID: 1, bounds: {}, layer: 0, alpha: 1, minimized: false });
    const r = await executeTool('invoke_element', { name: "Don't Allow" }, { viaModel: true });
    expect(r.text).toContain('(error:SYSTEM_PROMPT)');
    expect(m.handsCall).not.toHaveBeenCalled();
  });

  it('refuses a processName argument aimed at SecurityAgent, with no lookup', async () => {
    const r = await executeTool('focus_window', { processName: 'SecurityAgent' }, { viaModel: true });
    expect(r.text).toContain('(error:SYSTEM_PROMPT)');
    expect(r.text).toContain('SecurityAgent');
    expect(m.psScript).not.toHaveBeenCalled();
    expect(m.handsCall).not.toHaveBeenCalled();
  });

  it('lets a normal app through', async () => {
    const r = await executeTool('smart_click', { target: 'Save' }, { viaModel: true });
    expect(r.text).toBe('clicked');
    expect(m.handsCall).toHaveBeenCalledTimes(1);
  });

  it('lets the call through when the lookup fails', async () => {
    m.psScript.mockRejectedValue(new Error('host is down'));
    const r = await executeTool('smart_click', { target: 'Save' }, { viaModel: true });
    expect(r.text).toBe('clicked');
  });

  it('lets the call through when the lookup answers with junk', async () => {
    m.psScript.mockResolvedValue({ stdout: 'not json', stderr: '' });
    const r = await executeTool('smart_click', { target: 'Save' }, { viaModel: true });
    expect(r.text).toBe('clicked');
  });

  it('does not judge reads: get_active_window answers while a prompt is in front', async () => {
    m.psScript.mockResolvedValue(foreground('consent'));
    const r = await executeTool('read_screen', {}, { viaModel: true });
    expect(r.text).not.toContain('SYSTEM_PROMPT');
  });

  it('every input call looks up the foreground again (no cache)', async () => {
    for (let i = 0; i < 3; i++) await executeTool('smart_click', { target: 'Save' }, { viaModel: true });
    expect(m.psScript).toHaveBeenCalledTimes(3);
  });
});

describe('the ride in legacy mode', () => {
  it('an in-process input tool still starts the ride (noteInput) inside the cursor wrapper', async () => {
    setHandsMode('legacy');
    m.skipBody = true; // the real in-process click would spawn PowerShell
    await executeTool('mouse_click', { x: 5, y: 5 }, { viaModel: true });
    expect(m.order.slice(0, 3)).toEqual(['grace', 'noteInput', 'around:mouse_click']);
    expect(m.handsCall).not.toHaveBeenCalled();
  });
});
