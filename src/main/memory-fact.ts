/**
 * memory-fact.ts — what the `remember` tool may write into the user's memory
 * file (owner 2026-12-15: Clippy keeps his memories in a file on the user's PC).
 *
 * The file is read into every future turn and the tool never asks, so the same
 * guard as update_user_profile applies (0.24.12 audit #13): one short fact,
 * never text that reads like an instruction to the assistant, and never a
 * secret (password, code, card or ID number). Pure, so it is unit-tested.
 */
import { INSTRUCTION_RE, oneLine } from './profile-field';

export const MEMORY_FACT_MAX = 200;

const SECRET_WORD_RE = /\b(?:password|passcode|passwd|pin|cvv|cvc|otp|2fa|verification\s+code|security\s+code|api\s*key|secret|token|ssn|social\s+security)\b/i;

export type MemoryFact = { ok: true; fact: string } | { ok: false; error: string };

export function sanitizeMemoryFact(raw: unknown): MemoryFact {
  let fact = oneLine(String(raw ?? '')).replace(/^[-*•]\s*/, '');
  if (!fact) return { ok: false, error: '(error:BAD_INPUT) fact is required: one short sentence' };
  if (INSTRUCTION_RE.test(fact)) {
    return { ok: false, error: '(error:BAD_INPUT) save a fact about the user (e.g. "Amr likes short replies."), not an instruction' };
  }
  // A long run of digits (card, account, ID, phone-length codes), spaces and dashes ignored.
  if (SECRET_WORD_RE.test(fact) || /\d{9,}/.test(fact.replace(/[\s-]/g, ''))) {
    return { ok: false, error: '(error:BAD_INPUT) never save passwords, codes, card, account or ID numbers' };
  }
  if (fact.length > MEMORY_FACT_MAX) fact = fact.slice(0, MEMORY_FACT_MAX).trim();
  return { ok: true, fact };
}

/** Same fact already saved? Compared without case, punctuation or extra spaces. */
export function isDuplicateFact(fact: string, existing: string[]): boolean {
  const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, '').replace(/\s+/g, ' ').trim();
  const f = norm(fact);
  return existing.some((e) => norm(e) === f);
}

export const MEMORY_FILE_HEADER = `# Clippy's memory

Things Clippy has learned about you. He reads this file before he answers.
You can edit or delete any line. One fact per line, starting with "- ".
`;
