/**
 * governor.ts — risky-action governor (v0.21).
 *
 * Pure, synchronous classifier. Given a desktop-input tool call plus whatever
 * context the caller could resolve cheaply (the label it is about to click,
 * the page URL, the key chord, the active window title) it answers: "does
 * this look like money / a send / a delete / an app-kill?" If so it returns
 * the Clippy actionClass the call should be ESCALATED to before it runs, and
 * a one-line reason for the approval bubble. `null` means "nothing risky
 * recognised — keep the tool's static actionClass".
 *
 * The permission policy (permission-policy.ts) then decides with the
 * escalated class exactly as it would for a natively-destructive tool, so an
 * escalated click behaves like outlook_send_email / delete_file under every
 * Guardrails mode: standard + cautious ask, trusted asks only for purchases
 * (and for whatever the user overrides per class).
 *
 * Patterns are ported from plip-oss `src/mcp_vision/core/governor.py`
 * (MIT, Copyright (c) 2026 Hussain) and adapted to Clippy's class model.
 * Matching is case-insensitive on word boundaries; `-`/`_` in selectors are
 * treated as spaces so `#place-order-btn` reads as "place order btn".
 *
 * Deliberate departures from plip (each one is a judgement call):
 *   - bare "order", "book", "booking", "trash", "post"-as-noun are NOT risky
 *     ("Order history", "Address Book", the Trash folder, the "Posts" tab).
 *     Only the verb forms are ("place order", "book now", "empty trash").
 *   - "add to cart" is NOT risky — reversible, no money moves until checkout.
 *   - "payment method(s)/history/settings" is navigation, not a payment.
 *   - "remove filter(s)/formatting/highlight/sort" is cosmetic.
 *   - "terminal", "iterm", "sudo", "root" labels are dropped: clicking a
 *     Terminal icon launches an app (system_control, allowed in standard).
 *     Shell execution is governed by shell_exec's own destructive_exec class.
 *   - "send/submit feedback" stays risky: it still posts text under the
 *     user's identity.
 *   - Plain Enter/Return is escalated only on a checkout surface (window
 *     title / page URL). It is never a send: in a mail app it adds a line to
 *     the body, runs a search or opens a message, and asking there would
 *     prompt on every search box.
 *   - The send chords (Ctrl+Enter, Cmd+Enter, Alt+S, Cmd+Shift+D) count as a
 *     send in a mail client (outlook, olk, thunderbird, Mail), in a browser
 *     on a mail page, and on a compose surface.
 *   - Typing into a terminal or the Run dialog is escalated to
 *     destructive_exec only when the text or key submits the line (a newline
 *     or Enter). Typing a line without running it is plain desktop input.
 */

import type { ActionClass } from './tool-meta';

export interface RiskInput {
  tool: string;
  args: Record<string, unknown>;
  /** Label of the element about to be clicked/typed into, when known. */
  resolvedLabel?: string;
  /** Page URL (CDP / browser tools). */
  url?: string;
  /** Key chord for key_press, e.g. "ctrl+enter". */
  keys?: string;
  /** Active window title / focused element name — used for coordinate clicks + Enter. */
  context?: string;
  /** Foreground process / app name ("WindowsTerminal", "powershell", "Terminal"). */
  process?: string;
}

export interface RiskVerdict {
  class: ActionClass;
  reason: string;
  /** Set only when a Send-type or Delete-type control or key was recognised
   *  (not a credential field, a checkout, or a click judged by its window).
   *  approval-policy uses it: "send the email" + a Send button runs unasked. */
  /** 'terminal': a line typed into a shell that passed the shell_exec checks
   *  (tools.ts assessRisk decides that); "run X in PowerShell" runs unasked. */
  family?: 'send' | 'delete' | 'terminal';
}

/** Tools the governor looks at. Anything else returns null immediately. */
export const GOVERNED_TOOLS: ReadonlySet<string> = new Set([
  'smart_click', 'mouse_click', 'mouse_double_click', 'mouse_right_click', 'key_press', 'smart_type', 'type_text',
  'cdp_click', 'cdp_type', 'browser_click', 'browser_type', 'shortcuts_execute', 'invoke_element',
]);

const CLICK_TOOLS = new Set(['smart_click', 'mouse_click', 'mouse_double_click', 'mouse_right_click', 'cdp_click', 'browser_click']);
const TYPE_TOOLS = new Set(['smart_type', 'type_text', 'cdp_type', 'browser_type']);

// ── Label patterns (grouped by the actionClass they escalate to) ──────────

interface LabelRule { re: RegExp; cls: ActionClass; what: string }

const LABEL_RULES: LabelRule[] = [
  { cls: 'destructive_purchase', what: 'purchase',
    re: /\b(buy(\s+now)?|purchase|pay(\s+now)?|payment|check\s?out|place\s+(your\s+|the\s+|my\s+)?order|order\s+now|(confirm|complete|submit)\s+(your\s+|the\s+|my\s+)?(order|purchase|payment|booking)|complete\s+purchase|confirm\s+payment|book\s+now|reserve|transfer|wire|authori[sz]e\s+payment)\b/i },
  { cls: 'destructive_send', what: 'send',
    re: /\b(send|submit|reply\s+all|send\s+(now|email|message|invite))\b/i },
  { cls: 'share_public', what: 'publish',
    re: /\b(publish|post|share\s+(now|publicly|to))\b/i },
  { cls: 'destructive_file', what: 'delete',
    re: /\b(delete|remove|erase|wipe|destroy|discard|uninstall|format|empty\s+trash|move\s+to\s+trash)\b/i },
  // A paid subscribe: "Subscribe" with a price or plan word. A bare "Subscribe"
  // (a newsletter checkbox, owner benchmark 0.24.11) does not ask; on a checkout,
  // pricing, plans or upgrade page it still does (PURCHASE_URL / context).
  { cls: 'destructive_purchase', what: 'paid subscription',
    re: /\bsubscribe\b.*(?:[$€£]|\/\s?mo\b|\b(?:month|monthly|year|yearly|annual|plan|premium|trial|pro|plus)\b)|(?:[$€£]|\b(?:premium|trial|plan|pro|plus)\b).*\bsubscribe\b/i },
  { cls: 'destructive_exec', what: 'confirmation',
    re: /\b(confirm|authori[sz]e)\b/i },
];

/** Labels that contain a risky word but are benign. Checked first. */
const LABEL_EXCLUSIONS: RegExp[] = [
  /\b(add\s+to\s+cart)\b/i,
  /\b(payment\s+(methods?|history|options?|settings))\b/i,
  /\b(remove\s+(filters?|formatting|highlight|sort))\b/i,
  /\b(order\s+(history|details|status)|my\s+orders|sort\s+order|order\s+by)\b/i,
  /\b(transfer\s+(files?|data|settings))\b/i,
  /\b(post\s+office|posts|blog\s+posts|format\s+(painter|text|cells?|paragraph))\b/i,
  /\b(confirm(ed|ation)\s+(email|number|code))\b/i,
];

/** Credential-shaped fields: typing into them escalates. */
const CREDENTIAL_LABEL = /\b(password|passwd|passcode|pin|ssn|social\s+security|cvv|cvc|security\s+code|card\s+number)\b/i;

// ── URL patterns ─────────────────────────────────────────────────────────

const PURCHASE_URL = /(\/(checkout|cart|payment|billing|purchase|buy|order\/confirm|place.?order|subscribe|pricing|plans|upgrade)(\/|$|\?|#)|checkout\.stripe\.com|paypal\.com\/(cgi-bin\/webscr|checkout))/i;
const COMPOSE_URL = /(\/compose(\/|$|\?|#)|mail\.google\.com\/.*#?compose|outlook\.(live|office)\.com\/mail\/.*\/compose|#compose)/i;

/** Window titles / focused-element names that mark a send or pay surface. */
const SEND_CONTEXT = /\b(compose|new message|untitled - message|write message)\b/i;
const PURCHASE_CONTEXT = /\b(checkout|place order|payment|billing|review your order|place your order)\b/i;

// ── Key chords ───────────────────────────────────────────────────────────

// Compared after normalizeChord (control→ctrl, command/meta→cmd, option→alt, delete→del).
const RISKY_CHORDS = new Set(['alt+f4', 'ctrl+alt+del', 'cmd+q', 'cmd+shift+q', 'cmd+alt+esc']);
const ENTER_KEYS = new Set(['enter', 'return', 'ctrl+enter', 'ctrl+return', 'cmd+enter', 'cmd+return']);

// ── Terminals ────────────────────────────────────────────────────────────

// Typing a line into a shell and pressing Enter runs it: the same thing as
// shell_exec, without shell_exec's gate (0.24.12 audit #4).
const SHELL_PROCESS = /^(?:powershell(?:_ise)?|pwsh|cmd|windowsterminal|wt|openconsole|conhost|bash|zsh|sh|fish|wsl|ubuntu|mintty|git-bash|terminal|iterm2?|alacritty|wezterm(?:-gui)?|kitty|warp|hyper|tabby|cmder|conemu(?:64)?)(?:\.exe)?$/i;
/** The Win+R Run dialog is hosted by explorer.exe with the title "Run". */
const RUN_DIALOG_TITLE = /^run$/i;

/** True when keystrokes in the foreground window are executed as commands. */
export function isShellSurface(processName?: string, title?: string): boolean {
  const p = String(processName ?? '').trim();
  if (p && SHELL_PROCESS.test(p)) return true;
  return /^explorer(?:\.exe)?$/i.test(p) && RUN_DIALOG_TITLE.test(String(title ?? '').trim());
}

// ── Command lines typed outside a terminal ───────────────────────────────
// 0.24.16 — Explorer's address bar, Start search and a localized Run dialog
// run a typed command line just as a terminal does, but none of them is a
// "shell surface", so `powershell -w hidden -c …` + Enter went through as
// plain typing. A submitted line that starts like a command asks, wherever
// it is typed. Deliberately narrow: ordinary text, a search query, a URL, a
// document name or a bare app name ("notepad", "powershell") does not match;
// opening an app is system_control, and what is typed into it is judged there.
const COMMAND_HOSTS = String.raw`(?:powershell|pwsh|cmd|wscript|cscript|mshta|rundll32|regsvr32|msiexec|installutil|bitsadmin|certutil|curl|wget|wmic|schtasks|reg|net1?|sc|bash|sh|zsh|wsl|python[0-9.]*|py|node|osascript|ssh|scp|ftp|forfiles|conhost|wt|explorer|start)`;
const RUNNABLE_EXT = String.raw`(?:exe|com|scr|bat|cmd|ps1|vbs|vbe|jse?|wsf|wsh|hta|msi|msp|jar|lnk|cpl|pif|reg)`;
const COMMAND_LINE = new RegExp(
  String.raw`^["']?(?:` +
    String.raw`\\\\[\w.$-]+\\` +                                              // \\host\share…
    String.raw`|(?:[^\s"']*[\\/])?${COMMAND_HOSTS}(?:\.exe)?["']?\s+(?:[-/]\S|["']|\S*[\\/.:]\S)` + // powershell -c …, cmd /c …, mshta https://… (an argument, not "python tutorial")
    String.raw`|[^"'\r\n]*?[\\/][^"'\r\n\\/]*\.${RUNNABLE_EXT}["']?(?:\s|$)` + // a path to something runnable
    String.raw`|\S+\.${RUNNABLE_EXT}["']?\s+\S` +                             // thing.exe with arguments
    String.raw`|(?:[^\s"']*[\\/])?cmd(?:\.exe)?/[ck](?![\w-])` +               // cmd/c … (no space before the switch)
    String.raw`|%[^%\s]+%["']?\s+\S` +                                        // %COMSPEC% /c … (a program held in a variable, with arguments)
  ')', 'i');

/** True when a submitted line would be run as a command by Explorer / Start / Run. */
export function looksLikeCommandLine(line: string): boolean {
  const l = String(line ?? '').trim();
  if (!l) return false;
  if (/^https?:\/\//i.test(l)) return false; // a web address
  // file://host/share/x.exe and file:///C:/x.exe open (or run) a share or a
  // local path, exactly like the path itself. Other schemes fall through to
  // the command-line shapes below.
  if (/^["']?file:/i.test(l)) return true;
  return COMMAND_LINE.test(l);
}

/** The typed text or key chord submits the line (Enter / newline). */
export function submitsLine(tool: string, args: Record<string, unknown>, keys?: string): boolean {
  if (tool === 'key_press') return /(^|\+)(enter|return)$/.test(normalizeChord(keys ?? String(args.key ?? args.combo ?? '')));
  return /[\r\n]/.test(String(args.text ?? ''));
}

// ── Mail surfaces ────────────────────────────────────────────────────────

// In a mail client Ctrl+Enter, Cmd+Enter, Alt+S and Cmd+Shift+D send the
// message, whatever the window title says (the new Outlook composes inline
// under a "Mail - ..." title). 0.24.12 audit #5. Plain Enter is not here.
const MAIL_PROCESS = /^(?:outlook|olk|hxoutlook|thunderbird|mail)(?:\.exe)?$/i;
const BROWSER_PROCESS = /^(?:chrome|msedge|firefox|brave|opera|vivaldi|arc|safari|chromium|google chrome|microsoft edge|brave browser)(?:\.exe)?$/i;
const MAIL_PAGE_URL = /(mail\.google\.com|outlook\.(live|office|office365)\.com|mail\.yahoo\.com|mail\.proton\.me|app\.fastmail\.com|icloud\.com\/mail|mail\.zoho\.com)/i;
const MAIL_PAGE_TITLE = /\b(gmail|outlook|proton\s?mail|yahoo\s+mail|fastmail|icloud\s+mail|zoho\s+mail|compose|new message)\b/i;
const MAIL_SEND_CHORDS = new Set(['ctrl+enter', 'ctrl+return', 'cmd+enter', 'cmd+return', 'alt+s', 'cmd+shift+d']);

/** True when the foreground is a mail client, or a browser on a mail / compose page. */
export function isMailSurface(processName?: string, title?: string, url?: string): boolean {
  const p = String(processName ?? '').trim();
  if (!p) return false;
  if (MAIL_PROCESS.test(p)) return true;
  if (!BROWSER_PROCESS.test(p)) return false;
  return (!!url && (MAIL_PAGE_URL.test(url) || COMPOSE_URL.test(url))) || MAIL_PAGE_TITLE.test(String(title ?? ''));
}

function normalizeLabel(s: string): string {
  return s.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeChord(keys: string): string {
  return keys.toLowerCase().split('+').map((k) => k.trim()).filter(Boolean)
    .map((k) => (k === 'control' ? 'ctrl' : k === 'option' ? 'alt' : k === 'command' || k === 'meta' ? 'cmd' : k === 'delete' ? 'del' : k))
    .join('+');
}

function q(s: string): string {
  return s.length > 48 ? `'${s.slice(0, 45)}…'` : `'${s}'`;
}

/** Risk from a clickable label. Exported for tests; `null` when benign. */
export function classifyLabel(label: string): RiskVerdict | null {
  const norm = normalizeLabel(label);
  if (!norm) return null;
  if (LABEL_EXCLUSIONS.some((re) => re.test(norm))) return null;
  for (const rule of LABEL_RULES) {
    const m = rule.re.exec(norm);
    if (m) {
      const family = rule.what === 'send' ? 'send' : rule.what === 'delete' ? 'delete' : undefined;
      return { class: rule.cls, reason: `Looks like a ${rule.what} button: ${q(norm)}`, ...(family ? { family } : {}) };
    }
  }
  return null;
}

/** Risk from a page URL. `null` when the URL is not a pay/send surface. */
export function classifyUrl(url: string): RiskVerdict | null {
  if (!url) return null;
  let blob = url;
  try {
    const u = new URL(url);
    blob = `${u.host}${u.pathname}?${u.search}#${u.hash}`;
  } catch { /* match the raw string */ }
  if (PURCHASE_URL.test(blob)) return { class: 'destructive_purchase', reason: `This page looks like a checkout/payment page (${q(url)})` };
  if (COMPOSE_URL.test(blob)) return { class: 'destructive_send', reason: `This page looks like a mail compose window (${q(url)})` };
  return null;
}

function classifyContext(context: string): RiskVerdict | null {
  if (!context) return null;
  if (PURCHASE_CONTEXT.test(context)) return { class: 'destructive_purchase', reason: `The active window looks like a checkout (${q(context)})` };
  if (SEND_CONTEXT.test(context)) return { class: 'destructive_send', reason: `The active window looks like a message being composed (${q(context)})` };
  return null;
}

/** Risk from a key chord. Enter needs a pay context; the Ctrl/Cmd+Enter chords a send or pay one. */
export function classifyKeys(keys: string, context?: string, url?: string): RiskVerdict | null {
  const chord = normalizeChord(keys);
  if (!chord) return null;
  if (RISKY_CHORDS.has(chord)) {
    return { class: 'destructive_exec', reason: `${keys} closes or kills the current app` };
  }
  if (ENTER_KEYS.has(chord)) {
    const v = (url ? classifyUrl(url) : null) ?? (context ? classifyContext(context) : null);
    // Plain Enter submits an order, but it does not send a mail.
    const plain = chord === 'enter' || chord === 'return';
    if (v && !(plain && v.class === 'destructive_send')) return { class: v.class, reason: `${keys} would probably ${v.class === 'destructive_purchase' ? 'submit the order' : 'send the message'} — ${v.reason}`, ...(v.class === 'destructive_send' ? { family: 'send' as const } : {}) };
  }
  return null;
}

/**
 * invoke_element (clawdcursor, by accessibility name) is judged as the tool it
 * acts like: action click (default) = smart_click on `name`; set-value =
 * smart_type of `value` into `name`. get-value / focus / expand / collapse are
 * not risky (null); any other action is judged as a click. Any other tool is
 * returned as is.
 */
export function governedView(tool: string, args: Record<string, unknown>): { tool: string; args: Record<string, unknown> } | null {
  if (tool !== 'invoke_element') return { tool, args };
  // Fail closed: only the known read-only actions go unjudged; set-value is typing; anything else is a click.
  const action = String(args.action ?? 'click').trim().toLowerCase();
  if (INVOKE_READ_ONLY.has(action)) return null;
  // Both names are judged: a risky automationId must not hide behind a harmless name.
  const target = [args.name, args.automationId].filter(v => v !== undefined && v !== null && v !== '').map(String).join(' ');
  if (action === 'set-value') return { tool: 'smart_type', args: { target, text: String(args.value ?? '') } };
  return { tool: 'smart_click', args: { target } };
}

const INVOKE_READ_ONLY = new Set(['get-value', 'focus', 'expand', 'collapse']);

/** Label the tool is about to act on, from its args. */
export function labelFromArgs(tool: string, args: Record<string, unknown>): string {
  if (tool === 'smart_click' || tool === 'smart_type') return String(args.target ?? args.name ?? '');
  if (tool === 'cdp_click' || tool === 'browser_click') return String(args.text ?? args.selector ?? '');
  if (tool === 'cdp_type' || tool === 'browser_type') return String(args.label ?? args.selector ?? '');
  return '';
}

/**
 * Main entry. Returns the escalated class + reason, or null.
 * Precedence: credential field (type tools) → label → URL/context (click
 * tools and Enter-type keys only; typing on a checkout page is fine).
 */
export function classifyRisk(input: RiskInput): RiskVerdict | null {
  if (input.tool === 'invoke_element') {
    // Each identifier is judged on its own, so an exclusion matched in one cannot hide a rule matched in the other.
    const ids = [input.args.name, input.args.automationId].filter(v => v !== undefined && v !== null && v !== '');
    for (const id of ids.length ? ids : ['']) {
      const v = governedView(input.tool, { ...input.args, name: id, automationId: undefined });
      if (!v) return null;
      const r = classifyRisk({ ...input, tool: v.tool, args: v.args });
      if (r) return r;
    }
    return null;
  }
  const { tool, args } = input;
  if (!GOVERNED_TOOLS.has(tool)) return null;

  const label = input.resolvedLabel ?? labelFromArgs(tool, args);

  // Typing into a terminal or the Run dialog AND submitting is execution.
  // Typing without Enter is not: nothing runs until the line is submitted.
  if ((tool === 'type_text' || tool === 'key_press' || tool === 'smart_type')
    && isShellSurface(input.process, input.context) && submitsLine(tool, args, input.keys)) {
    return { class: 'destructive_exec', reason: `This runs what is typed in ${q(input.process || 'a terminal')}`, family: 'terminal' };
  }

  if (TYPE_TOOLS.has(tool) && label && CREDENTIAL_LABEL.test(normalizeLabel(label))) {
    return { class: 'destructive_send', reason: `Typing into a credential field: ${q(normalizeLabel(label))}` };
  }

  if (tool === 'key_press') {
    const keys = input.keys ?? String(args.key ?? '');
    const v = classifyKeys(keys, input.context, input.url);
    if (v) return v;
    if (MAIL_SEND_CHORDS.has(normalizeChord(keys)) && isMailSurface(input.process, input.context, input.url)) {
      return { class: 'destructive_send', reason: `${keys} in ${q(input.process ?? 'the mail app')} can send the message`, family: 'send' };
    }
    return null;
  }

  // A shortcut picked by intent: "send" sends whatever is being composed.
  if (tool === 'shortcuts_execute') {
    const intent = String(args.intent ?? args.action ?? '');
    return /\bsend\b/i.test(intent)
      ? { class: 'destructive_send', reason: `The ${q(intent)} shortcut sends the message`, family: 'send' }
      : null;
  }

  if (label) {
    const v = classifyLabel(label);
    if (v) return v;
  }

  // type_text ending in a newline submits whatever has focus.
  if (tool === 'type_text') {
    const text = String(args.text ?? '');
    if (/[\r\n]$/.test(text)) return classifyKeys('enter', input.context, input.url);
    return null;
  }

  if (CLICK_TOOLS.has(tool)) {
    if (input.url) {
      const v = classifyUrl(input.url);
      if (v) return v;
    }
    if (input.context) {
      const v = classifyContext(input.context);
      if (v) return v;
    }
  }
  return null;
}
