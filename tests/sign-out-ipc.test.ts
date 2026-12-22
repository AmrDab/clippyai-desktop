/** The 'sign-out' handler: nothing happens unless the native dialog is confirmed. */
import { describe, it, expect, vi } from 'vitest';
import os from 'os';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: unknown[]) => unknown>(),
  response: 0,
  relaunch: vi.fn(),
  exit: vi.fn(),
  signOut: vi.fn(async () => {}),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (c: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(c, fn), on: () => {} },
  dialog: { showMessageBox: async () => ({ response: h.response }) },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  app: { relaunch: h.relaunch, exit: h.exit, getPath: () => os.tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false, on: () => {} },
  screen: { on: () => {} }, shell: {}, net: {}, clipboard: {}, nativeImage: {}, globalShortcut: {}, powerMonitor: { on: () => {} },
  safeStorage: { isEncryptionAvailable: () => false }, systemPreferences: {}, desktopCapturer: {}, Menu: {}, Tray: class {},
}));
vi.mock('electron-store', () => ({
  default: class { get() { return undefined; } set() {} delete() {} onDidChange() { return () => {}; } },
}));
vi.mock('../src/main/license', async (orig) => ({ ...(await orig<typeof import('../src/main/license')>()), signOut: h.signOut }));

import { registerIpcHandlers } from '../src/main/ipc';

describe('sign-out handler', () => {
  it('does nothing on Cancel and signs out + relaunches on confirm', async () => {
    registerIpcHandlers({} as never, { webContents: { on: () => {} }, on: () => {} } as never);
    const handler = h.handlers.get('sign-out')!;

    h.response = 0;
    expect(await handler({ sender: {} })).toBe(false);
    expect(h.signOut).not.toHaveBeenCalled();
    expect(h.relaunch).not.toHaveBeenCalled();

    h.response = 1;
    await handler({ sender: {} });
    expect(h.signOut).toHaveBeenCalledOnce();
    expect(h.relaunch).toHaveBeenCalledOnce();
    expect(h.exit).toHaveBeenCalledWith(0);
  });
});
