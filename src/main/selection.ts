/**
 * selection.ts — read and replace the text the user has highlighted (Windows).
 *
 * While the user types in Clippy's bubble, Clippy has the keyboard, so a bare
 * Ctrl+C copies nothing from their document (report 33934fe6: "fix grammar in
 * the words I highlighted" in Google Docs). Both steps here first bring the
 * user's own window to the front, and both put the clipboard back afterwards.
 *
 * replace only overwrites what get_selection read: it copies the selection
 * again and stops if the text is no longer the same.
 *
 * Pure (the keyboard, clipboard and focus come in as deps) so it unit-tests.
 */

export interface SelectionDeps {
  /** Bring the app the user was in to the front. */
  focusUserWindow(): Promise<{ ok: boolean; title?: string; error?: string }>;
  /** Press a key combination in the focused window. */
  pressKey(combo: string): Promise<{ ok: boolean; error?: string }>;
  clipboard: {
    /** Everything on the clipboard now, to put back with restore(). */
    save(): unknown;
    restore(saved: unknown): void;
    readText(): string;
    writeText(text: string): void;
    clear(): void;
  };
  sleep(ms: number): Promise<void>;
}

export type SelectionError = 'NO_WINDOW' | 'KEY_FAILED' | 'NOTHING_SELECTED' | 'NO_SELECTION_READ' | 'SELECTION_CHANGED';
export type CopyResult = { ok: true; text: string; window?: string } | { ok: false; code: SelectionError; detail?: string };
export type PasteResult = { ok: true; window?: string; replaced: number } | { ok: false; code: SelectionError; detail?: string };

/** How long an app may take to fill the clipboard after Ctrl+C. */
const COPY_WAIT_MS = 900;
const COPY_STEP_MS = 60;
/** How long an app may take to read the clipboard after Ctrl+V. */
const PASTE_SETTLE_MS = 400;
/** A selection read longer ago than this is not replaced without a new read. */
const READ_VALID_MS = 5 * 60_000;

let lastRead: { text: string; at: number } | null = null;

/**
 * In a terminal, Ctrl+C with nothing selected stops the running program, so
 * the selection tools never press it there.
 */
export function isTerminalProcess(processName: string): boolean {
  return /^(?:windowsterminal|wt|cmd|powershell|pwsh|conhost|openconsole|mintty|wezterm-gui|alacritty|putty|kitty|tabby|hyper)(?:\.exe)?$/i.test(processName.trim());
}

/** Line endings and outer blanks differ between two copies of the same text. */
const same = (a: string, b: string): boolean => a.replace(/\r\n?/g, '\n').trim() === b.replace(/\r\n?/g, '\n').trim();

async function copyNow(d: SelectionDeps): Promise<CopyResult> {
  const focus = await d.focusUserWindow();
  if (!focus.ok) return { ok: false, code: 'NO_WINDOW', detail: focus.error };
  d.clipboard.clear();
  const key = await d.pressKey('ctrl+c');
  if (!key.ok) return { ok: false, code: 'KEY_FAILED', detail: key.error };
  for (let waited = 0; waited < COPY_WAIT_MS; waited += COPY_STEP_MS) {
    await d.sleep(COPY_STEP_MS);
    const text = d.clipboard.readText();
    if (text) return { ok: true, text, window: focus.title };
  }
  return { ok: false, code: 'NOTHING_SELECTED' };
}

/** The text highlighted in the user's window. The clipboard is left as it was. */
export async function copySelection(d: SelectionDeps, now: number = Date.now()): Promise<CopyResult> {
  const saved = d.clipboard.save();
  try {
    const res = await copyNow(d);
    lastRead = res.ok ? { text: res.text, at: now } : null;
    return res;
  } finally {
    d.clipboard.restore(saved);
  }
}

/** Paste `text` over the selection copySelection read, if it is still selected. */
export async function pasteOverSelection(d: SelectionDeps, text: string, now: number = Date.now()): Promise<PasteResult> {
  if (!lastRead || now - lastRead.at > READ_VALID_MS) return { ok: false, code: 'NO_SELECTION_READ' };
  const saved = d.clipboard.save();
  try {
    const current = await copyNow(d);
    if (!current.ok) return current;
    if (!same(current.text, lastRead.text)) return { ok: false, code: 'SELECTION_CHANGED' };
    d.clipboard.writeText(text);
    const key = await d.pressKey('ctrl+v');
    if (!key.ok) return { ok: false, code: 'KEY_FAILED', detail: key.error };
    await d.sleep(PASTE_SETTLE_MS);
    const replaced = lastRead.text.length;
    lastRead = null; // the selection is gone once pasted over
    return { ok: true, window: current.window, replaced };
  } finally {
    d.clipboard.restore(saved);
  }
}

/** Tests only. */
export function _resetSelectionForTests(): void { lastRead = null; }
