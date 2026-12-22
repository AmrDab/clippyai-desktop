/** A line Clippy said on his own is part of the conversation the model sees. */
import { describe, it, expect, vi } from 'vitest';

// Brain writes its profile and memory files under app.getPath(): a throwaway folder.
const dir = vi.hoisted(() => `${process.env.TEMP || '/tmp'}/clippy-test-home/offers-history`);

vi.mock('electron', () => ({
  BrowserWindow: class {},
  app: { isPackaged: false, getPath: () => dir, getVersion: () => '0.0.0', getName: () => 'test', getAppPath: () => '', on: () => {}, getLocale: () => 'en-US' },
  powerMonitor: { getSystemIdleTime: () => 0, isOnBatteryPower: () => false, on: () => {} },
  shell: {}, screen: {}, ipcMain: { on: () => {}, handle: () => {} }, globalShortcut: {}, clipboard: {}, dialog: {}, desktopCapturer: {}, nativeImage: {}, safeStorage: {}, systemPreferences: {}, Notification: class {},
}));
vi.mock('electron-store', () => ({
  default: class {
    private d: Record<string, unknown>;
    constructor(o?: { defaults?: Record<string, unknown> }) { this.d = structuredClone(o?.defaults ?? {}); }
    get(k: string, dflt?: unknown) { return this.d[k] ?? dflt; }
    set(k: string, v: unknown) { this.d[k] = v; }
    delete(k: string) { delete this.d[k]; }
    get store() { return this.d; }
  },
}));

import { Brain } from '../src/main/brain';

const win = { isDestroyed: () => false, isFocused: () => false, webContents: { send: vi.fn() } };

type Turn = { role: string; parts: Array<{ text?: string }> };
const textOf = (c: Turn) => c.parts.map((p) => p.text ?? '').join('');

describe('a rule offer and the "yes" that follows', () => {
  it('the offer ends the history, and the next turn sends it in contents', async () => {
    const brain = new Brain(win as never);
    const b = brain as any;
    b.historyPath = '';
    b.history = [];
    b.mode = 'awake';
    b.greetedOnWake = true;
    b.captureScreenContext = async () => 'Active: {"processName":"chrome","title":"x"}';
    b.captureTurnContext = async () => ({ context: '', outcome: 'ok', process: 'chrome', source: 'window' });
    b.holdForInterruptionCost = () => false;
    const suggestions = await import('../src/main/contextual-suggestions');
    const offer = "Morning! Want me to summarize yesterday's tabs and emails?";
    const spy = vi.spyOn(suggestions, 'match').mockReturnValue({ id: 'morning', say: offer, animation: 'Wave', minEnergy: 'subtle', when: {} });

    await b.proactiveCheck(true);
    expect(win.webContents.send).toHaveBeenCalledWith('clippy-speak', expect.objectContaining({ text: offer }));
    expect(textOf(b.history.at(-1))).toBe(offer);
    expect(b.history.at(-1).role).toBe('model');
    await b.proactiveCheck(true); // the same line again is not stacked
    expect(b.history.length).toBe(1);
    spy.mockRestore();

    let sent: Turn[] = [];
    b.callTurn = async (contents: Turn[]) => {
      sent = structuredClone(contents);
      return { parts: [{ text: 'On it.' }], finish_reason: 'stop', tokens_used: 1, tokens_allowed: 100 };
    };
    await brain.handleUserMessage('yes');
    // The request opens with a user turn; the offer still comes before the "yes".
    expect(sent.map((c) => c.role)).toEqual(['user', 'model', 'user']);
    expect(textOf(sent[0])).toBe('(Clippy spoke first.)');
    expect(textOf(sent[1])).toBe(offer);
    expect(textOf(sent[2]).startsWith('yes')).toBe(true);
    expect(sent[1]).not.toHaveProperty('unprompted');
    // The marker is neither saved nor shown in the history panel.
    expect(b.history.map(textOf)).toEqual([offer, 'yes', 'On it.']);
    expect(brain.getConversation().map((c) => c.text)).toEqual([offer, 'yes', 'On it.']);
  }, 30_000);
});
