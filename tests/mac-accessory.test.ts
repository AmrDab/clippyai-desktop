/** macOS: Clippy is an accessory app so he can sit over full-screen Spaces (window.ts). */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const app = vi.hoisted(() => ({ setActivationPolicy: vi.fn(), focus: vi.fn() }));
vi.mock('electron', () => ({ app, BrowserWindow: class {}, screen: {}, ipcMain: { handle: () => {}, on: () => {} } }));
vi.mock('../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../src/main/telemetry', () => ({ track: () => {} }));
vi.mock('../src/main/window-follow', () => ({ noteManualMove: () => {} }));

import { useAccessoryPolicy, focusForUser, pinToAllSpaces } from '../src/main/window';
import type { BrowserWindow } from 'electron';

const realPlatform = process.platform;
const on = (p: string) => Object.defineProperty(process, 'platform', { value: p });

describe('mac accessory app', () => {
  afterEach(() => { on(realPlatform); vi.clearAllMocks(); });

  it('darwin: sets the accessory policy, steals focus for user windows, keeps skipTransformProcessType', () => {
    on('darwin');
    const win = { setVisibleOnAllWorkspaces: vi.fn() };
    useAccessoryPolicy();
    focusForUser();
    pinToAllSpaces(win as unknown as BrowserWindow);
    expect(app.setActivationPolicy).toHaveBeenCalledWith('accessory');
    expect(app.focus).toHaveBeenCalledWith({ steal: true });
    expect(win.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  });

  it('win32: nothing changes', () => {
    on('win32');
    const win = { setVisibleOnAllWorkspaces: vi.fn() };
    useAccessoryPolicy();
    focusForUser();
    pinToAllSpaces(win as unknown as BrowserWindow);
    expect(app.setActivationPolicy).not.toHaveBeenCalled();
    expect(app.focus).not.toHaveBeenCalled();
    expect(win.setVisibleOnAllWorkspaces).not.toHaveBeenCalled();
  });

  it('startup sets the policy as soon as the app is ready, before any window', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8');
    const ready = src.indexOf('app.whenReady()');
    const policy = src.indexOf('useAccessoryPolicy();', ready);
    expect(policy).toBeGreaterThan(ready);
    expect(policy).toBeLessThan(src.indexOf('launchMainApp();', ready));
    expect(policy).toBeLessThan(src.indexOf('launchWithOnboarding();', ready));
  });
});
