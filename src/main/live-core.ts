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

const YES_RE = /^(?:yes|yeah|yep|yup|sure|ok(?:ay)?|go ahead|do it|approve|approved|yes please|yes go ahead)$/i;
const NO_RE = /^(?:no|nope|nah|don'?t|do not|deny|no thanks|no don'?t)$/i;

/**
 * A spoken answer to "Can I …?": the WHOLE utterance must be a short yes or no
 * ("yes, but delete the other one" or a question is neither). Anything else → null.
 */
export function approvalAnswer(text: string): 'yes' | 'no' | null {
  if (text.includes('?')) return null;
  const t = text.trim().replace(/[.!,]+/g, '').replace(/\s+/g, ' ').trim();
  if (NO_RE.test(t)) return 'no';
  if (YES_RE.test(t)) return 'yes';
  return null;
}

/**
 * Action classes a spoken yes may approve. Sending, deleting, running code and
 * system changes always need a click on the card.
 */
export const VOICE_APPROVABLE = new Set(['read_only', 'desktop_input', 'browser_navigate']);

const DONE_RE = /^(?:(?:ok(?:ay)?|thanks?|thank you|cool|great)[,.!]?\s+)*(?:all done|i'?m done|we'?re done|that'?s all|that'?s it|done|bye|goodbye|bye bye|see you|stop listening)(?:\s+(?:for now|clippy|thanks|thank you))*[.!]?$/i;

/** The user is ending the conversation ("all done", "that's all", "bye"). */
export function isAllDone(text: string): boolean {
  return DONE_RE.test(taskFromTranscript(text).trim());
}
