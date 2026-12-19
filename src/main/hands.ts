/**
 * hands.ts — clawdcursor as Clippy's hands for on-screen control.
 *
 * clawdcursor's MCP tools carry the same names as Clippy's in-process ones, so
 * the model keeps its tool names and executeTool (tools.ts) runs this instead
 * of the in-process body. This module owns what a hands call needs beyond
 * callClawdTool:
 *   - waiting for a cold start (up to 45 s), with ONE line in the bubble when
 *     it takes more than 1.5 s;
 *   - a dropped connection: restart once, say so, then retry read-only tools
 *     but never an input tool (the click may or may not have happened);
 *   - a receipt for smart_click, so the action log and verdicts work as before.
 * There is no fallback to the in-process code here: failures stay visible.
 */

import { createLogger } from './logger';
import { makeReceipt } from './receipt';
import type { ToolResult } from './types/tool-result';
import {
  TIER5_FALLBACK_MAP, READY_TIMEOUT_MS, callClawdToolChecked, ensureClawd, isClawdReady, restartClawd, tier5Args,
} from './clawd-fallback';

const log = createLogger('Hands');

/** Tools whose body runs in clawdcursor when hands mode is 'clawdcursor'. */
export const HANDS_TOOLS: ReadonlySet<string> = new Set(Object.keys(TIER5_FALLBACK_MAP));

/** Reads only: safe to run again after a restart. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read_screen', 'smart_read', 'ocr_read_screen', 'get_active_window', 'get_windows', 'get_focused_element',
  'find_element', 'wait_for_element',
]);

/** Tools clawdcursor owns outright: no in-process version exists. */
export const NAME_FIRST_TOOLS: ReadonlySet<string> = new Set(['invoke_element', 'find_element', 'wait_for_element']);

export const COLD_NOTICE_MS = 1_500;
export const COLD_START_LINES = [
  "One moment, getting my hands warmed up... just kidding, I don't have hands :(",
  "Hold on, stretching my fingers... wait. I don't have fingers either.",
  'One sec, waking up my clicking arm. It\'s a paperclip. It\'s fine.',
  'Warming up! Paperclips are faster once they\'re bent into shape.',
];
export const RESTART_LINE = 'Hang on, one sec';
export const HANDS_UNAVAILABLE_TEXT = "My hands aren't responding right now. Try again in a moment.";

/** wait_for_element waits up to 30 s inside clawdcursor. */
const CALL_TIMEOUT_MS = 30_000;
const LONG_CALL_TIMEOUT_MS: Record<string, number> = { wait_for_element: 40_000 };

let notifier: ((text: string) => void) | null = null;
/** brain.ts shows (and speaks) these lines in the bubble. */
export function setHandsNotifier(fn: ((text: string) => void) | null): void { notifier = fn; }

function say(text: string, trigger: string): void {
  log.info('Hands.say', { trigger });
  try { notifier?.(text); } catch { /* a bubble problem never fails a tool */ }
}

const unavailable = (): ToolResult => ({ text: `(error:HANDS_UNAVAILABLE) ${HANDS_UNAVAILABLE_TEXT}` });
const interrupted = (tool: string): ToolResult => ({
  text: `(error:HANDS_INTERRUPTED) My hands were interrupted during ${tool}, so it may or may not have happened. Look at the screen again before trying it again.`,
});

// One cold-start line per cold start: set when said, cleared once a call finds hands ready.
let coldNoticed = false;

async function ensureHandsReady(): Promise<boolean> {
  if (isClawdReady()) { coldNoticed = false; return true; }
  const timer = setTimeout(() => {
    if (coldNoticed) return;
    coldNoticed = true;
    say(COLD_START_LINES[Math.floor(Math.random() * COLD_START_LINES.length)], 'cold_start');
  }, COLD_NOTICE_MS);
  try {
    return await ensureClawd(READY_TIMEOUT_MS);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The model's read_screen carries Clippy's arguments (mode, find); clawdcursor's
 * read_screen has neither. mode "ocr" is its ocr_read_screen, find is find_element.
 */
export function handsTarget(tool: string, params: Record<string, unknown>): { tool: string; params: Record<string, unknown> } {
  if (tool !== 'read_screen') return { tool, params };
  if (params.mode === 'ocr') return { tool: 'ocr_read_screen', params: {} };
  if (typeof params.find === 'string' && params.find.trim()) return { tool: 'find_element', params: { name: params.find.trim() } };
  return { tool, params: {} };
}

async function run(asked: string, askedParams: Record<string, unknown>): Promise<ToolResult> {
  if (!(await ensureHandsReady())) return unavailable();
  const { tool, params } = handsTarget(asked, askedParams);
  const args = tier5Args(tool, params);
  const timeout = LONG_CALL_TIMEOUT_MS[tool] ?? CALL_TIMEOUT_MS;
  const first = await callClawdToolChecked(tool, args, timeout);
  if (!first.transportFailed) return first.result;

  say(RESTART_LINE, 'restart');
  log.warn('Hands.restart', { tool, sent: first.sent });
  if (!(await restartClawd())) return unavailable();
  // A request that never left Clippy certainly did not run: any tool may go again.
  if (!first.sent || READ_ONLY_TOOLS.has(tool)) {
    const second = await callClawdToolChecked(tool, args, timeout);
    return second.transportFailed ? unavailable() : second.result;
  }
  return interrupted(tool);
}

const isError = (text: string): boolean => text.startsWith('(error:');

/** Runs one tool in clawdcursor (everything above), logged as Hands.call. */
export async function handsCall(tool: string, params: Record<string, unknown>): Promise<ToolResult> {
  const t0 = Date.now();
  const result = await run(tool, params);
  const failed = isError(result.text);
  log.info('Hands.call', { tool, ms: Date.now() - t0, ok: !failed });
  if (tool === 'smart_click') {
    const target = String(params.target ?? params.name ?? '');
    const code = /^\(error:([A-Z_]+)\)/.exec(result.text)?.[1];
    result.receipt = failed
      // Only an interrupted call leaves "did it click?" open.
      ? makeReceipt(tool, 'error', code === 'HANDS_INTERRUPTED' ? null : false, { target, reason: result.text.slice(0, 200) }, 'clawdcursor')
      : makeReceipt(tool, 'unverified', true, { target }, 'clawdcursor');
  }
  return result;
}

/** Tests only. */
export function resetHandsState(): void { coldNoticed = false; notifier = null; }
