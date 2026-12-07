import { describe, it, expect, beforeEach } from 'vitest';
import { copySelection, pasteOverSelection, isTerminalProcess, _resetSelectionForTests, type SelectionDeps } from '../src/main/selection';

// A fake desktop: one app window with a selection, Clippy's bubble holding the
// keyboard until focusUserWindow runs (report 33934fe6).
function desktop(opts: { selected?: string; focusFails?: boolean; clipboard?: string } = {}) {
  const state = {
    clipboard: opts.clipboard ?? 'what the user had copied',
    selected: opts.selected ?? '',
    doc: `before [${opts.selected ?? ''}] after`,
    focused: 'clippy' as 'clippy' | 'app',
    keys: [] as string[],
  };
  const deps: SelectionDeps = {
    focusUserWindow: async () => {
      if (opts.focusFails) return { ok: false, error: 'no window' };
      state.focused = 'app';
      return { ok: true, title: 'Untitled document - Google Docs' };
    },
    pressKey: async (combo) => {
      state.keys.push(combo);
      if (state.focused !== 'app') return { ok: true }; // the keys went to Clippy's own box
      if (combo === 'ctrl+c' && state.selected) state.clipboard = state.selected;
      if (combo === 'ctrl+v') {
        state.doc = state.doc.replace(`[${state.selected}]`, `[${state.clipboard}]`);
        state.selected = '';
      }
      return { ok: true };
    },
    clipboard: {
      save: () => state.clipboard,
      restore: (saved) => { state.clipboard = saved as string; },
      readText: () => state.clipboard,
      writeText: (t) => { state.clipboard = t; },
      clear: () => { state.clipboard = ''; },
    },
    sleep: async () => {},
  };
  return { state, deps };
}

describe('selection: read what the user highlighted', () => {
  beforeEach(() => _resetSelectionForTests());

  it('focuses the user window before copying, and returns the highlighted text', async () => {
    const { state, deps } = desktop({ selected: 'Amy were abel to help' });
    const res = await copySelection(deps);
    expect(res).toEqual({ ok: true, text: 'Amy were abel to help', window: 'Untitled document - Google Docs' });
    expect(state.focused).toBe('app');
  });

  it('puts the clipboard back as it was', async () => {
    const { state, deps } = desktop({ selected: 'some words', clipboard: 'my old copy' });
    await copySelection(deps);
    expect(state.clipboard).toBe('my old copy');
  });

  it('says so when nothing is highlighted, and still restores the clipboard', async () => {
    const { state, deps } = desktop({ selected: '', clipboard: 'my old copy' });
    expect(await copySelection(deps)).toEqual({ ok: false, code: 'NOTHING_SELECTED' });
    expect(state.clipboard).toBe('my old copy');
  });

  it('does not press any key when the user window cannot be focused', async () => {
    const { state, deps } = desktop({ selected: 'x', focusFails: true });
    expect(await copySelection(deps)).toEqual({ ok: false, code: 'NO_WINDOW', detail: 'no window' });
    expect(state.keys).toEqual([]);
  });
});

describe('selection: terminals are left alone', () => {
  it('knows a terminal from an app', () => {
    for (const p of ['WindowsTerminal', 'cmd', 'powershell.exe', 'pwsh', 'conhost', 'OpenConsole', 'mintty']) expect(isTerminalProcess(p), p).toBe(true);
    for (const p of ['msedge', 'chrome', 'WINWORD', 'notepad', 'Code', 'cmdpal', 'explorer']) expect(isTerminalProcess(p), p).toBe(false);
  });
});

describe('selection: replace what was read', () => {
  beforeEach(() => _resetSelectionForTests());

  it('pastes the new text over the selection and restores the clipboard', async () => {
    const { state, deps } = desktop({ selected: 'Amy were abel to help', clipboard: 'my old copy' });
    await copySelection(deps);
    const res = await pasteOverSelection(deps, 'Amy was able to help');
    expect(res).toEqual({ ok: true, window: 'Untitled document - Google Docs', replaced: 21 });
    expect(state.doc).toBe('before [Amy was able to help] after');
    expect(state.clipboard).toBe('my old copy');
  });

  it('refuses without a read first', async () => {
    const { state, deps } = desktop({ selected: 'x' });
    expect(await pasteOverSelection(deps, 'y')).toEqual({ ok: false, code: 'NO_SELECTION_READ' });
    expect(state.keys).toEqual([]);
  });

  it('refuses when the selection is no longer the text that was read', async () => {
    const { state, deps } = desktop({ selected: 'first paragraph' });
    await copySelection(deps);
    state.selected = 'a different paragraph';
    state.doc = 'before [a different paragraph] after';
    expect(await pasteOverSelection(deps, 'fixed')).toEqual({ ok: false, code: 'SELECTION_CHANGED' });
    expect(state.doc).toBe('before [a different paragraph] after');
  });

  it('refuses when the selection was dropped', async () => {
    const { state, deps } = desktop({ selected: 'first paragraph' });
    await copySelection(deps);
    state.selected = '';
    expect(await pasteOverSelection(deps, 'fixed')).toEqual({ ok: false, code: 'NOTHING_SELECTED' });
  });

  it('a read older than five minutes is not replaced', async () => {
    const { deps } = desktop({ selected: 'first paragraph' });
    await copySelection(deps, 1_000);
    expect(await pasteOverSelection(deps, 'fixed', 1_000 + 5 * 60_000 + 1)).toEqual({ ok: false, code: 'NO_SELECTION_READ' });
  });

  it('one read allows one replace', async () => {
    const { state, deps } = desktop({ selected: 'teh' });
    await copySelection(deps);
    await pasteOverSelection(deps, 'the');
    state.selected = 'the';
    expect(await pasteOverSelection(deps, 'again')).toEqual({ ok: false, code: 'NO_SELECTION_READ' });
  });

  it('line endings do not count as a change', async () => {
    const { state, deps } = desktop({ selected: 'line one\r\nline two' });
    await copySelection(deps);
    state.selected = 'line one\nline two';
    state.doc = 'before [line one\nline two] after';
    expect((await pasteOverSelection(deps, 'fixed')).ok).toBe(true);
  });
});
