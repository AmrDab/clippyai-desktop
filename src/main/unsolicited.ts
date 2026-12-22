/**
 * unsolicited.ts — a line Clippy said on his own (a proactive tip, a rule
 * suggestion such as "Want me to summarize yesterday's tabs and emails?", a
 * greeting, a scripted moment).
 *
 * Brain.noteOwnLine puts those lines into the conversation history, so a user
 * who answers one ("yes") reaches the model with something to refer to.
 *
 * The line is untrusted: a tip is written from what was on the screen, and a
 * rule suggestion can carry a window title. A line that trips the injection
 * scanner never enters the history. Pure: no Electron imports.
 */

import { scanForInjection, gateInjectionVerdict } from './security/injection-scan';

/** The line to remember, or null: empty, the silent sentinel, or injection signals. */
export function ownLineForHistory(text: string): string | null {
  const line = (text || '').trim();
  if (!line || line.includes('__SILENT__')) return null;
  const verdict = scanForInjection(line);
  return verdict.findings.length > 0 && gateInjectionVerdict(line, verdict).surface ? null : line;
}
