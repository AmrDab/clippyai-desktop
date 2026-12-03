// v0.23.1 — proactive tips are a separate request with no chat history, so
// they came out in English for users who chat in French. Send a short sample
// of the user's own recent messages so the tip matches their language.
type Turn = { role: 'user' | 'model'; parts: readonly object[] };

const SAMPLE_CHARS = 160;

export function languageSample(history: readonly Turn[]): string {
  const texts: string[] = [];
  for (let i = history.length - 1; i >= 0 && texts.length < 3; i--) {
    const h = history[i];
    if (h.role !== 'user') continue;
    const t = h.parts.map((p) => ('text' in p && typeof p.text === 'string' ? p.text : '')).join(' ').replace(/\s+/g, ' ').trim();
    if (t.length >= 4) texts.push(t);
  }
  return texts.join(' / ').slice(0, SAMPLE_CHARS);
}

/** Proactive tips named Mac keys (⌘⇧4, Cmd+Shift+T) to Windows users: the
 *  tip request carried no hint the model acted on. Say it in the message. */
function shortcutHint(platform?: string): string {
  if (platform === 'win32') return '\n\nThe user is on Windows. Any keyboard shortcut in the tip must use Windows keys (Ctrl, Alt, Shift, Win). Never Cmd, ⌘ or Option.';
  if (platform === 'darwin') return '\n\nThe user is on macOS. Any keyboard shortcut in the tip must use Mac keys (⌘, ⌥, ⌃, ⇧).';
  return '';
}

export function proactiveMessage(context: string, sample: string, platform?: string): string {
  const screen = `Current screen:\n${context}${shortcutHint(platform)}`;
  if (!sample) return screen;
  return `${screen}\n\nWrite the tip in the language the user writes to you in (not the language on screen). Their recent messages: «${sample}»`;
}
