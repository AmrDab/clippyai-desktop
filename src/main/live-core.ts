/**
 * Live mode (Power): pure helpers, no Electron. See live.ts.
 *
 * GPT-Live's delegation event carries no task text, so the task is what the
 * user said since the last delegation (the input transcript).
 */

/** Longest text sent back into the voice session (its limit is 500 tokens). */
export const LIVE_APPEND_MAX = 1200;

export function clip(text: string, max = LIVE_APPEND_MAX): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** "Hey Clippy," and filler at the start are not part of the task. */
export function taskFromTranscript(heard: string): string {
  return heard
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:(?:hey|hi|ok(?:ay)?|'?kay|so|um+|uh+)[,.!]?\s+)*(?:clippy[,.!]?\s*)?/i, '')
    .replace(/^[\s,.;:!?-]+/, '')
    .trim();
}

const STOP_RE = /^(?:please\s+)?(?:stop|cancel|never ?mind|hold on|wait|forget it|abort)\b(?:\s+(?:it|that|this|please|now))*[.!]?$/i;

/** The whole request is "stop" (not "stop the music in Spotify"). */
export function isStopRequest(text: string): boolean {
  return STOP_RE.test(text.trim());
}

const YES_RE = /^(?:yes|yeah|yep|yup|sure|ok(?:ay)?|go ahead|do it|approve(?:d)?|confirm(?:ed)?|please do)\b/i;
const NO_RE = /^(?:no|nope|nah|don'?t|do not|deny|denied|cancel|stop)\b/i;

/** A spoken answer to "Can I …?" or null when it is something else. */
export function approvalAnswer(text: string): 'yes' | 'no' | null {
  const t = text.trim();
  if (NO_RE.test(t)) return 'no';
  if (YES_RE.test(t)) return 'yes';
  return null;
}
