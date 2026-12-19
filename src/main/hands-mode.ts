/**
 * hands-mode.ts — who does the on-screen work: clawdcursor (the default; legacy on macOS) or,
 * with 'legacy', Clippy's in-process tools first and clawdcursor only as a
 * fallback. The server sends it on /v1/turn responses (`hands`); the last
 * valid value wins, and a response without it (or with an unknown value)
 * changes nothing.
 */

import { createLogger } from './logger';

const log = createLogger('Hands');

export type HandsMode = 'clawdcursor' | 'legacy';

/** macOS stays on legacy for now: clawdcursor's Mac typing needs the System Events Automation permission ClippyAI lacks (-1743). */
function defaultMode(): HandsMode { return process.platform === 'darwin' ? 'legacy' : 'clawdcursor'; }

let mode: HandsMode = defaultMode();

export function getHandsMode(): HandsMode { return mode; }

/** Takes whatever the server sent. Returns true when it was a valid mode. */
export function setHandsMode(raw: unknown): boolean {
  if (raw !== 'clawdcursor' && raw !== 'legacy') return false;
  if (raw !== mode) {
    mode = raw;
    log.info('Hands.mode', { mode });
  }
  return true;
}

/** Tests only. */
export function resetHandsMode(): void { mode = defaultMode(); }
