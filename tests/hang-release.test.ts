/** A hung task that has to be let go still ends its Power pass and starts the quiet window. */
import { describe, it, expect, vi, afterEach } from 'vitest';

// Brain writes its profile and memory files under app.getPath(): a throwaway folder.
const dir = vi.hoisted(() => `${process.env.TEMP || '/tmp'}/clippy-test-home/hang-release`);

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
vi.mock('../src/main/user-takeover', () => ({ userTakeover: { start: () => {}, stop: () => {} } }));

import { Brain } from '../src/main/brain';

describe('a hung task during a Power pass', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('is released with the pass cleared, the pill dropped and the quiet window set', async () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const brain = new Brain({ isDestroyed: () => false, isFocused: () => false, webContents: { send } } as never);
    const b = brain as any;
    b.historyPath = '';
    b.history = [];
    b.mode = 'awake';
    b.greetedOnWake = true;
    b.lastUserRequest = 'tidy my desktop';
    b.captureTurnContext = () => new Promise(() => {}); // never answers, and nothing aborts it

    void brain.retryLastWithPowerPass();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(b.powerPassActive).toBe(true);
    expect(brain.isBusy()).toBe(true);
    send.mockClear();

    await vi.advanceTimersByTimeAsync(140_000); // 120 s idle + the release delay
    expect(brain.isBusy()).toBe(false);
    expect(b.powerPassActive).toBe(false);
    expect(send).toHaveBeenCalledWith('power-pass', false);
    expect(b.noRepeatUntil).toBeGreaterThan(Date.now());
  });
});
