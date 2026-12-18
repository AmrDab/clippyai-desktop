/**
 * plain-chat.ts — is a user message plain chat (a greeting, maths, a fact, a
 * joke, advice) or does answering it need the computer?
 *
 * Plain chat goes out as a light /v1/turn (short prompt, one `use_computer`
 * tool, no screen dump: tasks/faster-replies-protocol.md). A wrong "light" only
 * costs one extra turn (the model calls use_computer and the brain reruns the
 * message as a full turn), a wrong "full" costs only speed, so every doubt
 * answers FULL. Pure: no Electron imports.
 */

import { isScreenQuestion } from './screen-context';

export interface PlainChatContext {
  /** An image goes with the message (the cursor-vision capture). */
  attachedImage?: boolean;
  /** An approval card or a running task is waiting on the user. */
  pending?: boolean;
  /** Clippy's previous reply: when it offered an action, this message answers it (a follow-up). */
  lastReply?: string;
  /** Names / slugs of installed skills: a message naming one wants that skill. */
  skillNames?: readonly string[];
  /** App / process names the app knows (the app guides). */
  knownApps?: readonly string[];
}

// The contract's action verbs, as stems (inflected forms are matched by stemCandidates).
const ACTION_VERBS = new Set([
  'open', 'close', 'click', 'type', 'send', 'email', 'mail', 'reply', 'move', 'copy', 'paste', 'delete',
  'rename', 'save', 'download', 'install', 'run', 'launch', 'start', 'play', 'search', 'find', 'browse',
  'book', 'buy', 'schedule', 'remind', 'set', 'change', 'fix', 'create',
  // The remember tool is not on a light turn: "remember my favourite colour is green" got
  // "Noted" with nothing saved (Mac test 2026-12-17).
  'remember', 'memorize', 'memorise',
]);
const IRREGULAR: Record<string, string> = { sent: 'send', found: 'find', bought: 'buy', ran: 'run' };
// Screen / deictic words: the message points at something on the computer.
const DEICTIC = new Set([
  'screen', 'this', 'that', 'here', 'these', 'window', 'tab', 'page', 'app', 'file', 'folder', 'desktop',
  'clipboard', 'selected',
]);
// Live information: the answer needs a lookup (a light turn would only escalate, one wasted turn).
const LIVE_DATA = new Set([
  'weather', 'forecast', 'temperature', 'news', 'headline', 'latest', 'price', 'stock', 'score', 'traffic',
]);
const LIVE_PHRASE_RE = /\bwhat\s+time\b|\btime\s+(?:is\s+it\s+)?in\b/i;
const ACTION_PHRASE_RE = /\b(?:write|wrote|writing)\s+to\b|\blook(?:s|ed|ing)?\s+up\b|\bgo(?:es|ing)?\s+to\b|\bturn(?:s|ed|ing)?\s+(?:on|off)\b|\bmak(?:e|es|ing)\s+(?:me\s+)?(?:a|an|the|new|my)?\s*(?:new\s+)?(?:file|folder|document|doc|spreadsheet|presentation|note)s?\b/i;
const URL_RE = /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|org|net|io|ai|app|dev|co|edu|gov|me|tv|ly|uk|de|fr|es|pt|br|in|us)\b/i;
const PATH_RE = /(?:^|[\s"'(])(?:[a-z]:[\\/]|\\\\|~[\\/]|\.{1,2}[\\/]|\/(?:users|home|mnt|var|etc|tmp|opt|applications|volumes)\b)|\w\\\w/i;
const FILE_EXT_RE = /\b[\w-]+\.(?:txt|pdf|docx?|xlsx?|pptx?|csv|png|jpe?g|gif|webp|svg|zip|rar|7z|exe|msi|dmg|md|json|js|ts|py|html?|css|mp3|wav|mp4|mov|mkv|log|ini|cfg|xml|ya?ml)\b/i;
// A letter outside ASCII (é, ñ, a non-Latin script): the word lists above are English, so it is a doubt.
const NON_ASCII_LETTER_RE = /(?![\x00-\x7F])\p{L}/u;
// Common apps by unambiguous name (the guides add their own process names via ctx.knownApps).
const COMMON_APPS = [
  'chrome', 'firefox', 'safari', 'outlook', 'gmail', 'excel', 'powerpoint', 'onenote', 'notepad', 'spotify',
  'slack', 'discord', 'whatsapp', 'telegram', 'youtube', 'figma', 'photoshop', 'vscode', 'vs code',
  'visual studio', 'file explorer', 'finder', 'microsoft word', 'ms word', 'microsoft teams',
];

/** The word and the stems it may be an inflection of ("opening" → open, "typed" → type, "running" → run). */
function stemCandidates(word: string): string[] {
  const out = [word];
  if (IRREGULAR[word]) out.push(IRREGULAR[word]);
  if (/(?:ied|ies)$/.test(word)) out.push(`${word.slice(0, -3)}y`); // copied → copy, replies → reply
  for (const suf of ['ing', 'ed', 'es', 's', 'd']) {
    if (!word.endsWith(suf) || word.length - suf.length < 2) continue;
    const base = word.slice(0, -suf.length);
    out.push(base);
    if (suf === 'ing' || suf === 'ed') {
      out.push(`${base}e`); // typing → type
      if (base.length > 2 && base[base.length - 1] === base[base.length - 2]) out.push(base.slice(0, -1)); // running → run
    }
  }
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function namesAny(text: string, names: readonly string[]): boolean {
  for (const raw of names) {
    const n = raw.trim().toLowerCase().replace(/\.exe$/, '');
    if (n.length < 3) continue; // a 2-letter process name would match ordinary words
    if (new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(n)}(?![\\p{L}\\p{N}])`, 'iu').test(text)) return true;
  }
  return false;
}

/**
 * Clippy's reply ended on a question that offered an action ("Want me to open
 * Outlook?"): the user's next message ("yes") answers it and needs the tools.
 * A chatty question ("Anything else?") does not make the next message FULL.
 */
const OFFER_RE = /\b(?:want|like)\s+me\s+to\b|\b(?:shall|should|can|may)\s+i\b|\bi\s+can\b/i;

function offeredAction(reply: string | undefined): boolean {
  const r = (reply || '').trim();
  if (!/\?\s*\W{0,4}\s*$/u.test(r)) return false;
  const questions = r.split(/(?<=[.!?])\s+/).filter((s) => s.includes('?'));
  const last = questions[questions.length - 1];
  return OFFER_RE.test(last) || !isPlainChat(last);
}

/** True when the message is plain chat (send `light: true`); false (FULL) on any sign of the computer, and when unsure. */
export function isPlainChat(text: string, ctx: PlainChatContext = {}): boolean {
  const t = (text || '').trim();
  if (!t) return false;
  if (ctx.attachedImage || ctx.pending || offeredAction(ctx.lastReply)) return false;
  if (isScreenQuestion(t)) return false;
  if (URL_RE.test(t) || PATH_RE.test(t) || FILE_EXT_RE.test(t)) return false;
  if (ACTION_PHRASE_RE.test(t) || LIVE_PHRASE_RE.test(t)) return false;
  if (NON_ASCII_LETTER_RE.test(t)) return false;
  const lower = t.toLowerCase();
  for (const raw of lower.match(/[a-z']+/g) ?? []) {
    const word = raw.replace(/'s$/, '').replace(/^'+|'+$/g, '');
    if (!word) continue;
    for (const c of stemCandidates(word)) {
      if (ACTION_VERBS.has(c) || DEICTIC.has(c) || LIVE_DATA.has(c)) return false;
    }
  }
  if (namesAny(lower, COMMON_APPS) || namesAny(lower, ctx.knownApps ?? [])) return false;
  if (namesAny(lower, ctx.skillNames ?? [])) return false;
  return true;
}
