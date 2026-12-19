import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * clawdcursor 2.4 as Clippy runs it: the copy bundled in the installer, over
 * MCP stdio. The SDK client, its stdio transport and the PATH lookup are
 * faked — no process is started and nothing moves on screen.
 */

const state = vi.hoisted(() => ({
  appPath: '',
  isPackaged: false,
  globalBin: '' as string, // what `where clawdcursor` prints; '' = not installed
  transports: [] as Array<{ params: { command: string; args: string[]; env: Record<string, string>; stderr: string } }>,
  clients: [] as Array<{ onclose?: () => void }>,
  connectOptions: [] as unknown[],
  calls: [] as Array<{ params: { name: string; arguments?: Record<string, unknown> }; options?: { timeout?: number } }>,
  failConnect: false,
  respond: (_tool: string): unknown => ({ content: [{ type: 'text', text: 'ok' }] }),
}));

vi.mock('electron', () => ({
  app: { get isPackaged() { return state.isPackaged; }, getAppPath: () => state.appPath, getVersion: () => '0.0.0-test' },
}));
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  serializeErr: (e: unknown) => e,
}));
vi.mock('child_process', async () => {
  const { promisify } = await import('util');
  const execFile = Object.assign(() => {}, {
    [promisify.custom]: async () => {
      if (!state.globalBin) throw new Error('not found');
      return { stdout: `${state.globalBin}\n`, stderr: '' };
    },
  });
  return { execFile, default: { execFile } };
});
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', async () => {
  const { EventEmitter } = await import('events');
  class StdioClientTransport {
    pid = 4242;
    stderr = new EventEmitter();
    constructor(public params: (typeof state.transports)[number]['params']) { state.transports.push(this); }
  }
  return { StdioClientTransport };
});
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => {
  class Client {
    onclose?: () => void;
    constructor() { state.clients.push(this); }
    async connect(_transport: unknown, options: unknown) {
      state.connectOptions.push(options);
      if (state.failConnect) throw new Error('initialize timed out');
    }
    async callTool(params: (typeof state.calls)[number]['params'], _schema: unknown, options: { timeout?: number }) {
      state.calls.push({ params, options });
      const r = state.respond(params.name);
      if (r instanceof Error) throw r;
      return r;
    }
    async close() { this.onclose?.(); } // the SDK reports its own close too
  }
  return { Client };
});

let tmp: string;
async function load() {
  vi.resetModules(); // the module keeps its child in module state: a fresh copy per test
  return import('../src/main/clawd-fallback');
}
function withBundle(): string {
  const launcher = path.join(tmp, 'vendor', 'clawdcursor', 'clippy-launch.js');
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.writeFileSync(launcher, '');
  return launcher;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-bundle-'));
  Object.assign(state, {
    appPath: tmp, isPackaged: false, globalBin: '', transports: [], clients: [], connectOptions: [], calls: [], failConnect: false,
    respond: () => ({ content: [{ type: 'text', text: 'ok' }] }),
  });
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('resolveClawdBundle', () => {
  const res = path.join('C:', 'Program Files', 'ClippyAI', 'resources');
  const app = path.join('C:', 'dev', 'clippy');
  const packagedLauncher = path.join(res, 'clawdcursor', 'clippy-launch.js');
  const devLauncher = path.join(app, 'vendor', 'clawdcursor', 'clippy-launch.js');

  it('packaged: the copy under resources', async () => {
    const { resolveClawdBundle } = await load();
    expect(resolveClawdBundle({ isPackaged: true, resourcesPath: res, appPath: app, exists: (p) => p === packagedLauncher })).toBe(packagedLauncher);
  });

  it('dev: the vendored copy in the repo', async () => {
    const { resolveClawdBundle } = await load();
    expect(resolveClawdBundle({ isPackaged: false, resourcesPath: res, appPath: app, exists: (p) => p === devLauncher })).toBe(devLauncher);
  });

  it('packaged never falls back to the dev path, and no copy is null', async () => {
    const { resolveClawdBundle } = await load();
    expect(resolveClawdBundle({ isPackaged: true, resourcesPath: res, appPath: app, exists: (p) => p === devLauncher })).toBeNull();
    expect(resolveClawdBundle({ isPackaged: false, resourcesPath: res, appPath: app, exists: () => false })).toBeNull();
  });
});

describe('clawdSpawn', () => {
  const hostEnv = { CLAWD_PILL_CMD: '["x"]', CLAWD_OWN_UI_PIDS: '77' };

  it('bundled: Clippy itself as Node runs the launcher in mcp mode', async () => {
    const { clawdSpawn } = await load();
    const spec = clawdSpawn({ kind: 'bundled', launcher: 'R:\\clawdcursor\\clippy-launch.js' }, 'C:\\ClippyAI.exe', { PATH: 'p', GONE: undefined }, hostEnv);
    expect(spec.command).toBe('C:\\ClippyAI.exe');
    expect(spec.args).toEqual(['R:\\clawdcursor\\clippy-launch.js', 'mcp']); // no --compact: the granular tools
    expect(spec.env).toEqual({
      PATH: 'p',
      ...hostEnv,
      CLAWDCURSOR_CONSENT: 'true',
      CLAWD_NO_PAUSE: '1',
      CLAWD_TELEMETRY: '0',
      ELECTRON_RUN_AS_NODE: '1',
    });
  });

  it('global install: its own command, on its own Node', async () => {
    const { clawdSpawn } = await load();
    const spec = clawdSpawn({ kind: 'global', bin: '/usr/local/bin/clawdcursor' }, '/Applications/ClippyAI', { PATH: 'p' }, hostEnv);
    expect(spec.command).toBe('/usr/local/bin/clawdcursor');
    expect(spec.args).toEqual(['mcp']);
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(spec.env).toMatchObject({ CLAWDCURSOR_CONSENT: 'true', CLAWD_NO_PAUSE: '1', CLAWD_TELEMETRY: '0', ...hostEnv });
  });
});

describe('tier5Args', () => {
  it('marks the six mouse tools as screen coordinates', async () => {
    const { tier5Args, TIER5_FALLBACK_MAP } = await load();
    const mouse = Object.values(TIER5_FALLBACK_MAP).filter((t) => t.startsWith('mouse_')).sort();
    expect(mouse).toEqual(['mouse_click', 'mouse_double_click', 'mouse_drag', 'mouse_hover', 'mouse_right_click', 'mouse_scroll']);
    for (const tool of mouse) {
      const params = { x: 1200, y: 640 };
      expect(tier5Args(tool, params)).toEqual({ x: 1200, y: 640, space: 'screen' });
      expect(params).toEqual({ x: 1200, y: 640 }); // the caller's object is not changed
    }
  });

  it('leaves every other tool alone', async () => {
    const { tier5Args } = await load();
    const params = { target: 'Send' };
    expect(tier5Args('smart_click', params)).toBe(params);
    expect(tier5Args('type_text', { text: 'hi' })).toEqual({ text: 'hi' });
  });
});

describe('toToolResult', () => {
  it('returns the text and the image', async () => {
    const { toToolResult } = await load();
    expect(toToolResult({ content: [{ type: 'text', text: 'Clicked OK' }] })).toEqual({ text: 'Clicked OK' });
    expect(toToolResult({ content: [{ type: 'text', text: 'shot' }, { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }] }))
      .toEqual({ text: 'shot', image: { data: 'AAAA', mimeType: 'image/jpeg' } });
  });

  it('tags an isError result', async () => {
    const { toToolResult } = await load();
    expect(toToolResult({ content: [{ type: 'text', text: 'No element named "OK"' }], isError: true }).text)
      .toBe('(error:CLAWD_FAILED) No element named "OK"');
  });
});

describe('availability', () => {
  it('a bundled copy is available at once and nothing is started', async () => {
    withBundle();
    const m = await load();
    expect(m.isClawdAvailable()).toBe(true);
    expect(m.clawdState()).toEqual({ state: 'available', source: 'bundled' });
    expect(state.transports).toHaveLength(0);
  });

  it('no bundle: a global install is used', async () => {
    state.globalBin = '/usr/local/bin/clawdcursor';
    const m = await load();
    expect(m.isClawdAvailable()).toBe(false); // the PATH lookup has not answered yet
    await vi.waitFor(() => expect(m.isClawdAvailable()).toBe(true));
    expect(m.clawdState()).toEqual({ state: 'available', source: 'global' });
    expect(await m.ensureClawd()).toBe(true);
    expect(state.transports[0].params.command).toBe('/usr/local/bin/clawdcursor');
    expect(state.transports[0].params.args).toEqual(['mcp']);
  });

  it('a bundle wins over a global install', async () => {
    const launcher = withBundle();
    state.globalBin = '/usr/local/bin/clawdcursor';
    const m = await load();
    expect(await m.ensureClawd()).toBe(true);
    expect(state.transports[0].params.args).toEqual([launcher, 'mcp']);
  });

  it('neither: disabled', async () => {
    const m = await load();
    expect(await m.ensureClawd()).toBe(false);
    expect(m.isClawdAvailable()).toBe(false);
    expect(m.clawdState()).toEqual({ state: 'disabled' });
    expect((await m.callClawdTool('smart_click', { target: 'OK' })).text).toBe('(error:CLAWD_FAILED) clawdcursor not ready');
  });
});

describe('lifecycle over stdio', () => {
  it('starts once on first use and calls tools with the timeout', async () => {
    const launcher = withBundle();
    const m = await load();
    expect(await Promise.all([m.ensureClawd(), m.ensureClawd()])).toEqual([true, true]);
    expect(state.transports).toHaveLength(1);
    expect(state.transports[0].params).toMatchObject({ command: process.execPath, args: [launcher, 'mcp'], stderr: 'pipe' });
    expect(state.transports[0].params.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(state.connectOptions[0]).toEqual({ timeout: 45_000 });
    expect(m.clawdState()).toEqual({ state: 'ready', source: 'bundled', pid: 4242 });

    expect(await m.callClawdTool('mouse_click', { x: 5, y: 6, space: 'screen' }, 8_000)).toEqual({ text: 'ok' });
    expect(state.calls[0]).toEqual({ params: { name: 'mouse_click', arguments: { x: 5, y: 6, space: 'screen' } }, options: { timeout: 8_000 } });
  });

  it('a tool error and a transport error both come back as CLAWD_FAILED', async () => {
    withBundle();
    const m = await load();
    await m.ensureClawd();
    state.respond = () => ({ content: [{ type: 'text', text: 'Window not found' }], isError: true });
    expect((await m.callClawdTool('focus_window', { title: 'x' })).text).toBe('(error:CLAWD_FAILED) Window not found');
    state.respond = () => new Error('MCP error -32001: Request timed out');
    expect((await m.callClawdTool('read_screen', {})).text).toBe('(error:CLAWD_FAILED) MCP error -32001: Request timed out');
  });

  it('callClawdToolChecked tells a dropped connection from a tool error or a timeout', async () => {
    withBundle();
    const m = await load();
    expect(await m.callClawdToolChecked('read_screen', {})).toMatchObject({ transportFailed: true, sent: false }); // not started: nothing was sent
    await m.ensureClawd();
    state.respond = () => ({ content: [{ type: 'text', text: 'Window not found' }], isError: true });
    expect(await m.callClawdToolChecked('focus_window', {})).toMatchObject({ transportFailed: false, sent: true });
    state.respond = () => Object.assign(new Error('MCP error -32001: Request timed out'), { code: -32001 });
    expect(await m.callClawdToolChecked('read_screen', {})).toMatchObject({ transportFailed: false, sent: true });
    state.respond = () => Object.assign(new Error('MCP error -32000: Connection closed'), { code: -32000 });
    const dropped = await m.callClawdToolChecked('read_screen', {});
    expect(dropped).toMatchObject({ transportFailed: true, sent: true });
    expect(dropped.result.text).toMatch(/^\(error:CLAWD_FAILED\) /);
  });

  it('restartClawd closes what is left and starts a fresh child', async () => {
    withBundle();
    const m = await load();
    await m.ensureClawd();
    expect(m.isClawdReady()).toBe(true);
    expect(await m.restartClawd()).toBe(true);
    expect(state.transports).toHaveLength(2);
    expect(m.isClawdReady()).toBe(true);
    expect(await m.callClawdTool('read_screen', {})).toEqual({ text: 'ok' });
  });

  it('a failed start is tried once more (a slow first start after install), then the fallback is off', async () => {
    withBundle();
    state.failConnect = true;
    const m = await load();
    expect(await m.ensureClawd()).toBe(false);
    expect(await m.ensureClawd()).toBe(false);
    expect(state.transports).toHaveLength(2); // one retry
    expect(m.isClawdAvailable()).toBe(false);
    expect(await m.ensureClawd()).toBe(false);
    expect(state.transports).toHaveLength(2); // not tried again
  });

  it('a prewarm starts the fallback once; a tool call then finds it ready', async () => {
    withBundle();
    const m = await load();
    m.prewarmClawd();
    m.prewarmClawd();
    expect(await m.ensureClawd()).toBe(true);
    expect(state.transports).toHaveLength(1);
  });

  it('a retry after a slow first start brings the fallback up', async () => {
    withBundle();
    state.failConnect = true;
    const m = await load();
    expect(await m.ensureClawd()).toBe(false);
    state.failConnect = false;
    expect(await m.ensureClawd()).toBe(true);
  });

  it('respawns after an unexpected exit, at most 3 times a minute', async () => {
    withBundle();
    const m = await load();
    await m.ensureClawd();
    vi.useFakeTimers();
    for (let i = 1; i <= 3; i++) {
      state.clients[state.clients.length - 1].onclose?.(); // the child died
      expect(m.clawdState().state).toBe('available');
      await vi.advanceTimersByTimeAsync(1000);
      expect(state.transports).toHaveLength(1 + i);
      expect(m.clawdState().state).toBe('ready');
    }
    state.clients[state.clients.length - 1].onclose?.();
    await vi.advanceTimersByTimeAsync(5000);
    expect(state.transports).toHaveLength(4);
    expect(m.isClawdAvailable()).toBe(false);
    expect(await m.ensureClawd()).toBe(false);
  });

  it('stopClawd closes the connection and does not respawn', async () => {
    withBundle();
    const m = await load();
    await m.ensureClawd();
    vi.useFakeTimers();
    await m.stopClawd();
    await vi.advanceTimersByTimeAsync(5000);
    expect(state.transports).toHaveLength(1);
    expect(m.clawdState().state).toBe('available');
  });
});

describe('macOS', () => {
  const res = '/Applications/ClippyAI.app/Contents/Resources';
  const launcher = `${res}/clawdcursor/clippy-launch.js`;

  it('packaged: the bundled copy under Contents/Resources is the source, ahead of a global install', async () => {
    const { resolveClawdBundle } = await load();
    expect(resolveClawdBundle({ isPackaged: true, resourcesPath: res, appPath: '/x', exists: (p) => p.replace(/\\/g, '/') === launcher })).not.toBeNull();
    state.globalBin = '/opt/homebrew/bin/clawdcursor';
    withBundle();
    const m = await load();
    expect(m.clawdState().source).toBe('bundled');
  });

  it('no bundle: the global install is still the fallback', async () => {
    const { resolveClawdBundle } = await load();
    expect(resolveClawdBundle({ isPackaged: true, resourcesPath: res, appPath: '/x', exists: () => false })).toBeNull();
  });

  it('starts the bundle with the app executable as Node and the sh silent pill', async () => {
    const { clawdSpawn, clawdHostEnv } = await load();
    const hostEnv = clawdHostEnv('darwin', 77);
    expect(JSON.parse(hostEnv.CLAWD_PILL_CMD)).toEqual(['/bin/sh', '-c', 'cat >/dev/null']);
    const spec = clawdSpawn({ kind: 'bundled', launcher }, '/Applications/ClippyAI.app/Contents/MacOS/ClippyAI', { PATH: '/usr/bin' }, hostEnv);
    expect(spec.command).toBe('/Applications/ClippyAI.app/Contents/MacOS/ClippyAI');
    expect(spec.args).toEqual([launcher, 'mcp']);
    expect(spec.env).toMatchObject({ ELECTRON_RUN_AS_NODE: '1', CLAWDCURSOR_CONSENT: 'true', CLAWD_OWN_UI_PIDS: '77' });
  });
});
