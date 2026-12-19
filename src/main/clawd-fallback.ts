/**
 * Tier-5 fallback via clawdcursor subprocess.
 *
 * When in-process tools fail with structured codes (UI_NOT_FOUND, AX_ERROR,
 * TIMEOUT, BRIDGE_DEAD), retry the equivalent clawdcursor tool.
 *
 * Where clawdcursor comes from:
 *   - Windows installer and macOS app: resources/clawdcursor
 *     (scripts/vendor-clawdcursor.js), run by Clippy's own executable under
 *     ELECTRON_RUN_AS_NODE. The user installs nothing.
 *   - Dev: <repo>/vendor/clawdcursor (npm run vendor).
 *   - No bundled copy (an older Mac build): a global install on PATH, when there is one.
 *   None of these: this module stays disabled and Clippy runs without it.
 *
 * Transport: MCP over stdio (`clawdcursor mcp`, the granular surface where
 * every action is its own tool). No port, no token file, no single-instance
 * lock; the child exits when Clippy's end of its stdin closes.
 *
 * Lifecycle:
 *   - ensureClawd(): the first tool call that needs the fallback starts the
 *     child and waits for the MCP handshake. Non-blocking for everything else.
 *   - On unexpected exit: rate-limited respawn (max 3 / 60s).
 *   - stopClawd(): closes stdin, then SIGTERM / SIGKILL (the SDK's 2s graces).
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import { app } from 'electron';
import { createLogger, serializeErr } from './logger';
import type { ToolResult } from './types/tool-result';

const log = createLogger('Clawd');
const execFileAsync = promisify(execFile);

/** The bundled copy (started through its launcher) or a global install's command. */
export type ClawdSource = { kind: 'bundled'; launcher: string } | { kind: 'global'; bin: string };

interface McpToolResult {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  isError?: boolean;
}

interface McpClient {
  callTool(params: { name: string; arguments?: Record<string, unknown> }, resultSchema?: undefined, options?: { timeout?: number }): Promise<unknown>;
  close(): Promise<void>;
  onclose?: () => void;
}

let client: McpClient | null = null;
let childPid: number | null = null;
// undefined = not looked for yet; null = neither a bundled copy nor a global install.
let source: ClawdSource | null | undefined;
let locating: Promise<ClawdSource | null> | null = null;
// Not found, failed to start, or the respawn limit was hit: off until Clippy restarts.
let disabled = false;
let respawns: number[] = [];
let intentionalStop = false;
const MAX_RESPAWNS_60S = 3;
// The first start in a session can take ~24 s (a cold disk, antivirus): the
// handshake may finish in the background, so a tool call never waits that long.
export const READY_TIMEOUT_MS = 45_000;
/** A tool call waits this long for a start in progress, then goes on without the fallback. */
const CALL_WAIT_MS = 8_000;

/**
 * Map of in-process tool names → clawdcursor tool names where an equivalent
 * exists.
 *
 * Mappings derived from clawdcursor's tool registry (on macOS the global
 * install lives under the npm prefix, e.g.
 * /usr/local/lib/node_modules/clawdcursor/dist/tools/*.js or
 * ~/.npm-global/...). Only tools with genuinely matching semantics are mapped.
 *
 * NOT mapped (intentional):
 *   - macOS app-scripting tools (mail_*, calendar_*, reminders_*): these go
 *     through AppleScript/Apple Events in-process; falling back to blind UI
 *     clicks is worse than surfacing the AppleScript error.
 *   - File tools (read_file, write_file, list_files, search_files_content):
 *     no clawdcursor equivalent; the in-process Node fs is authoritative.
 *   - System tools (system_info, list_processes, kill_process, ping_host,
 *     http_request, run_shell): no equivalent or no benefit from a
 *     subprocess hop.
 *   - Agent loop (plan): clippy-internal.
 *   - Speech (speak_text): no clawdcursor counterpart.
 *   - Window management nuances (minimize_all_windows, show_desktop): no
 *     direct counterpart; minimize_window IS mapped.
 *   - cdp_* tools: clippy already owns the CDP client (Tier 0); a second
 *     CDP attach would conflict.
 *   - detect_webview_apps: in-process is authoritative.
 *   - desktop_screenshot: in-process via sharp is fast and sufficient.
 *
 * Mapped (equivalent semantics):
 */
export const TIER5_FALLBACK_MAP: Record<string, string> = {
  // UI-automation primitives — exact name match, exact semantics
  smart_click: 'smart_click',
  smart_type: 'smart_type',
  smart_read: 'smart_read',
  read_screen: 'read_screen',
  get_active_window: 'get_active_window',
  get_windows: 'get_windows',
  get_focused_element: 'get_focused_element',
  focus_window: 'focus_window',
  minimize_window: 'minimize_window',
  // Mouse/keyboard primitives — clawdcursor uses nut-js too, but if our
  // in-process call hit a UI_NOT_FOUND from a coordinate-resolver miss,
  // clawdcursor's a11y reasoner may resolve the same intent differently.
  mouse_click: 'mouse_click',
  mouse_double_click: 'mouse_double_click',
  mouse_right_click: 'mouse_right_click',
  mouse_hover: 'mouse_hover',
  mouse_drag: 'mouse_drag',
  mouse_scroll: 'mouse_scroll',
  type_text: 'type_text',
  key_press: 'key_press',
  // OCR — clawdcursor has its own OCR pipeline that may succeed on inputs
  // ours fails on.
  ocr_read_screen: 'ocr_read_screen',
};

/**
 * clawdcursor 2.4 reads x,y as pixels of its own screenshot unless told
 * otherwise; Clippy's coordinates are physical screen pixels.
 */
export function tier5Args(fallbackName: string, params: Record<string, unknown>): Record<string, unknown> {
  return fallbackName.startsWith('mouse_') ? { ...params, space: 'screen' } : params;
}

/**
 * The launcher of the bundled copy, or null when this build has none.
 * Packaged: resources/clawdcursor. Dev: <app>/vendor/clawdcursor.
 */
export function resolveClawdBundle(o: {
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
  exists: (p: string) => boolean;
}): string | null {
  const root = o.isPackaged ? path.join(o.resourcesPath, 'clawdcursor') : path.join(o.appPath, 'vendor', 'clawdcursor');
  const launcher = path.join(root, 'clippy-launch.js');
  return o.exists(launcher) ? launcher : null;
}

async function detectBinary(): Promise<string | null> {
  try {
    // v0.20.0 — `where` is Windows-only; on macOS/Linux it doesn't exist, so
    // detection ALWAYS failed (silently disabling the Tier-5 fallback). Use the
    // platform-correct locator: `where` on Windows, `command -v` elsewhere.
    const [bin, args] = process.platform === 'win32'
      ? ['where', ['clawdcursor']]
      : ['/bin/sh', ['-c', 'command -v clawdcursor']];
    const { stdout } = await execFileAsync(bin as string, args as string[], { timeout: 3000 });
    const first = stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 0);
    return first || null;
  } catch {
    return null;
  }
}

/** The bundled copy when this build has one (a synchronous check), else a global install. */
async function locateClawd(): Promise<ClawdSource | null> {
  if (source !== undefined) return source;
  const launcher = resolveClawdBundle({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath || '',
    appPath: app.getAppPath(),
    exists: fs.existsSync,
  });
  if (launcher) return (source = { kind: 'bundled', launcher });
  locating ??= detectBinary().then((bin) => (source = bin ? { kind: 'global', bin } : null));
  return locating;
}

/**
 * True when clawdcursor can be started on this machine: the server offers its
 * `requires: 'clawd'` tools on this, and the child starts on the first call.
 * A bundled copy answers at once; a global install from the second call on
 * (the PATH lookup is asynchronous).
 */
export function isClawdAvailable(): boolean {
  if (source === undefined) void locateClawd();
  return !!source && !disabled;
}

/** For clawd_status: running, startable (starts on first use), or off. */
export function clawdState(): { state: 'ready' | 'available' | 'disabled'; source?: ClawdSource['kind']; pid?: number } {
  if (client) return { state: 'ready', source: source?.kind, ...(childPid ? { pid: childPid } : {}) };
  return isClawdAvailable() ? { state: 'available', source: source?.kind } : { state: 'disabled' };
}

/**
 * Clippy is the "agent at work" indicator (in front during a task; a click on
 * him stops it), so clawdcursor's own pill is not drawn (owner: "no pill for
 * when hes working"). CLAWD_PILL_CMD hosts the pill in a command that draws
 * nothing and lives until its stdin closes; clawdcursor keeps its outline and
 * glow while that command runs. CLAWD_OWN_UI_PIDS marks Clippy's own window.
 * Exported for tests.
 */
export function clawdHostEnv(platform: string = process.platform, pid: number = process.pid): Record<string, string> {
  const silentPill = platform === 'win32' ? ['cmd.exe', '/d', '/c', 'more >nul'] : ['/bin/sh', '-c', 'cat >/dev/null'];
  return { CLAWD_PILL_CMD: JSON.stringify(silentPill), CLAWD_OWN_UI_PIDS: String(pid) };
}

/**
 * The command that serves clawdcursor's tools over stdio, and its environment.
 *   CLAWDCURSOR_CONSENT  the one-time consent, so no tool answers "run a command first"
 *   CLAWD_NO_PAUSE       a pause card would go to the silent pill command and hold a call for 45 s
 *   CLAWD_TELEMETRY      clawdcursor's own telemetry is on by default; never from a Clippy user's machine
 * The bundled copy runs on Clippy's executable as Node; its launcher removes
 * ELECTRON_RUN_AS_NODE again so the apps clawdcursor opens do not inherit it.
 */
export function clawdSpawn(
  src: ClawdSource,
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
  hostEnv: Record<string, string> = clawdHostEnv(),
): { command: string; args: string[]; env: Record<string, string> } {
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;
  Object.assign(childEnv, hostEnv, { CLAWDCURSOR_CONSENT: 'true', CLAWD_NO_PAUSE: '1', CLAWD_TELEMETRY: '0' });
  if (src.kind === 'global') return { command: src.bin, args: ['mcp'], env: childEnv };
  return { command: execPath, args: [src.launcher, 'mcp'], env: { ...childEnv, ELECTRON_RUN_AS_NODE: '1' } };
}

/**
 * v0.21 containment — lazy start. clawdcursor used to be spawned at every
 * boot before the user asked for anything. Now the first tool call that
 * needs the fallback starts it and waits for the MCP handshake (bounded by
 * READY_TIMEOUT_MS). Resolves true when the tools are usable. Cheap once
 * resolved either way.
 */
let starting: Promise<void> | null = null;
let startFailures = 0;
export async function ensureClawd(maxWaitMs = CALL_WAIT_MS): Promise<boolean> {
  if (client) return true;
  if (disabled) return false;
  if (!starting) {
    starting = startClawd().catch((err) => log.warn('clawdcursor start failed', serializeErr(err)))
      .finally(() => { starting = null; });
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([starting, new Promise<void>((r) => { timer = setTimeout(r, maxWaitMs); })]);
  clearTimeout(timer);
  return client !== null;
}

/** True while the clawdcursor child is connected and its tools are usable. */
export function isClawdReady(): boolean {
  return client !== null;
}

/** A task is starting (every plan has hands): start the fallback now, so a click that needs it doesn't wait for a cold start. */
export function prewarmClawd(): void {
  if (!client && !disabled && !starting) void ensureClawd(0);
}

async function startClawd(): Promise<void> {
  if (client || disabled) return;

  const src = await locateClawd();
  if (!src) {
    disabled = true;
    log.info('clawdcursor not found — Tier 5 fallback disabled');
    return;
  }

  intentionalStop = false;

  // Loaded on first use: most sessions never need the fallback.
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ ...clawdSpawn(src), stderr: 'pipe' });
  // clawdcursor logs to stderr in MCP mode; keep the tail for a failed start.
  let stderrTail = '';
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4000);
  });
  const c = new Client({ name: 'clippyai', version: app.getVersion() }, { capabilities: {} });

  try {
    await c.connect(transport, { timeout: READY_TIMEOUT_MS });
  } catch (err) {
    // The first start after install can pass the limit while antivirus scans the
    // new files (24 s once, 4-5 s after). One more try on the next call, then off.
    startFailures++;
    if (startFailures >= 2) disabled = true;
    log.warn(`clawdcursor failed to start — ${disabled ? 'Tier 5 disabled' : 'will retry on the next call'}`, { source: src.kind, err: serializeErr(err), stderr: stderrTail.slice(-500) });
    await c.close().catch(() => { /* never connected */ });
    return;
  }

  client = c as unknown as McpClient;
  childPid = transport.pid;
  log.info('clawdcursor ready', { source: src.kind, pid: childPid });

  c.onclose = () => {
    client = null;
    childPid = null;
    if (intentionalStop) {
      log.info('clawdcursor stopped (intentional)');
      return;
    }
    log.warn('clawdcursor exited unexpectedly', { stderr: stderrTail.slice(-500) });
    // Rate-limited respawn
    const now = Date.now();
    respawns = respawns.filter((t) => now - t < 60_000);
    if (respawns.length >= MAX_RESPAWNS_60S) {
      log.error('clawdcursor respawn rate limit hit — staying disabled');
      disabled = true;
      return;
    }
    respawns.push(now);
    setTimeout(() => { void ensureClawd(); }, 1000);
  };
}

/**
 * Start clawdcursor again after a dropped connection: close whatever is left of
 * the old child, then start a fresh one (waits for the handshake). The respawn
 * limit of the exit handler still applies to the deaths themselves; false when
 * clawdcursor is off or did not come up.
 */
export async function restartClawd(): Promise<boolean> {
  if (client) await stopClawd();
  return ensureClawd(READY_TIMEOUT_MS);
}

export async function stopClawd(): Promise<void> {
  intentionalStop = true;
  const c = client;
  client = null;
  childPid = null;
  if (c) await c.close().catch(() => { /* already gone */ });
}

/** An MCP tools/call result as a ToolResult. Exported for tests. */
export function toToolResult(result: McpToolResult): ToolResult {
  const content = result.content ?? [];
  const textPart = content.find((c) => c.type === 'text');
  const imagePart = content.find((c) => c.type === 'image' && c.data);
  const text = textPart?.text ?? JSON.stringify(result);
  // Tool-level failures come back as a normal result with isError — tag them
  // so callers see it.
  if (result.isError) return { text: `(error:CLAWD_FAILED) ${text.slice(0, 1500)}` };
  return {
    text,
    ...(imagePart ? { image: { data: imagePart.data!, mimeType: imagePart.mimeType ?? 'image/png' } } : {}),
  };
}

/**
 * One call, with what the caller needs to know about a failure:
 *   transportFailed  the child died or the connection dropped (not a tool-level
 *                    error, not a timeout): restarting it may help
 *   sent             the request reached the connection; false = it certainly did not run
 */
export interface ClawdCall { result: ToolResult; transportFailed: boolean; sent: boolean }

// MCP SDK error codes: ConnectionClosed -32000, RequestTimeout -32001.
const MCP_CONNECTION_CLOSED = -32000;

export async function callClawdToolChecked(
  name: string,
  params: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<ClawdCall> {
  const c = client;
  if (!c) return { result: { text: `(error:CLAWD_FAILED) clawdcursor not ready` }, transportFailed: true, sent: false };
  try {
    const result = toToolResult(await c.callTool({ name, arguments: params || {} }, undefined, { timeout: timeoutMs }) as McpToolResult);
    return { result, transportFailed: false, sent: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown } | null)?.code;
    const dropped = code === MCP_CONNECTION_CLOSED || client !== c || /\b(EPIPE|ECONNRESET)\b|connection closed|not connected/i.test(msg);
    return { result: { text: `(error:CLAWD_FAILED) ${msg}` }, transportFailed: dropped, sent: true };
  }
}

export async function callClawdTool(
  name: string,
  params: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<ToolResult> {
  return (await callClawdToolChecked(name, params, timeoutMs)).result;
}
