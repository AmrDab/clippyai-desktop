/**
 * net-guard.ts — checks on where a tool is about to send something.
 * Pure, so every branch is unit-tested (tests/net-guard.test.ts).
 */

import net from 'net';

// One DNS label: letters, digits, hyphens, not starting or ending with a hyphen.
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
// A real host label is short. A long one is how data rides a DNS lookup
// (`<base64 of a file>.attacker.example`), so ping_host refuses it.
const MAX_LABEL = 30;
const MAX_LABELS = 6;
const MAX_HOST = 100;

/** True for an IPv4/IPv6 address or a plain hostname ping_host may look up. */
export function isPingableHost(host: string): boolean {
  const h = String(host ?? '').trim();
  if (!h || h.length > MAX_HOST) return false;
  if (net.isIP(h)) return true;
  const labels = h.replace(/\.$/, '').split('.');
  if (labels.length > MAX_LABELS) return false;
  return labels.every((l) => l.length <= MAX_LABEL && LABEL.test(l));
}

/**
 * The URL a browser-navigation tool may open: http(s) only. A bare domain
 * ("example.com/x") gets https://. Anything else (file:, javascript:,
 * ms-msdt:, search-ms:, a local path...) is null: shell.openExternal would
 * hand it to whatever protocol handler is installed.
 */
export function httpUrlOrNull(raw: string): string | null {
  let url = String(raw ?? '').trim();
  if (!url) return null;
  if (isDoubledScheme(url)) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url) || /^[\w.-]+:\d+(?:[/?#]|$)/.test(url)) {
    if (!/^(?:localhost|[\w-]+(?:\.[\w-]+)+)(?::\d+)?(?:[/?#]|$)/i.test(url)) return null;
    url = `https://${url}`;
  }
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * "https://edge://settings": a second scheme where the host should be. It
 * parses as a real https address (host "edge"), so the browser opens a dead
 * page and the tool reports success. Never a real address. The same without
 * slashes (https://about:blank, https://edge:extensions) counts for the schemes
 * a model writes that way; a digit after the colon is a port, not a scheme.
 */
export function isDoubledScheme(raw: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/(?:[a-z][a-z0-9+.-]*:\/\/|(?:about|edge|chrome|brave):(?!\d))/i.test(String(raw ?? '').trim());
}

export type InternalBrowser = 'msedge' | 'chrome' | 'brave';
const INTERNAL_SCHEMES: Record<string, InternalBrowser> = { edge: 'msedge', chrome: 'chrome', brave: 'brave' };
// Pages a person opens by hand. Not the debug hosts (crash, kill, hang, quit,
// restart...) that take the browser down, and not the pages that list saved
// passwords or payment cards: those the user opens themselves.
const INTERNAL_PAGES = new Set([
  'settings', 'extensions', 'history', 'downloads', 'favorites', 'bookmarks', 'flags', 'version',
  'newtab', 'help', 'apps', 'about', 'gpu', 'system', 'policy', 'management',
]);
const SAVED_SECRETS_PATH = /\/(?:passwords?|passkeys?|payments?|wallet|autofill|addresses|personalinfo)(?:\/|$)/i;

/**
 * A browser's own page (edge://settings/privacy, chrome://extensions). No OS
 * handler exists for these schemes, so they go to that browser's executable.
 * The shape is strict because the address ends up on a command line.
 */
export function browserInternalUrl(raw: string): { browser: InternalBrowser; url: string } | null {
  const m = /^(edge|chrome|brave):\/\/([a-z][a-z0-9-]*)((?:\/[A-Za-z0-9_.-]*)*)(\?[A-Za-z0-9_.=&%-]*)?$/i.exec(String(raw ?? '').trim());
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  const page = m[2].toLowerCase();
  if (!INTERNAL_PAGES.has(page) || m[3].includes('..') || SAVED_SECRETS_PATH.test(m[3]) || raw.length > 200) return null;
  return { browser: INTERNAL_SCHEMES[scheme], url: `${scheme}://${page}${m[3]}${m[4] ?? ''}` };
}
