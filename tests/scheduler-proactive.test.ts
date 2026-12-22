/**
 * Little moments (scheduler.ts) follow their own switch, not Proactive Mode,
 * and only speak when the user is at the PC, not mid-input, and Clippy is free.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const h = vi.hoisted(() => ({
  settings: { littleMomentsEnabled: true, proactiveEnabled: false } as Record<string, unknown>,
  idleSec: 10,
  busy: false,
  bubbleBusy: false,
  downloads: '',
}));
vi.mock('electron', () => ({
  BrowserWindow: class {},
  app: { getPath: () => h.downloads },
  powerMonitor: { getSystemIdleTime: () => h.idleSec, isOnBatteryPower: () => false, on: () => {} },
  shell: { openExternal: async () => {}, openPath: async () => '' },
}));
vi.mock('electron-store', () => ({
  default: class { private d: Record<string, unknown> = {}; get(k: string) { return this.d[k]; } set(k: string, v: unknown) { this.d[k] = v; } },
}));
vi.mock('../src/main/brain', () => ({
  brainSettingsStore: { get: (k: string) => h.settings[k] },
  getUserProfile: () => ({ Name: 'Amr Dabbas' }),
}));
vi.mock('../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../src/main/approval', () => ({ afterApprovals: (fn: () => void) => fn() }));
vi.mock('../src/main/ui-busy', () => ({ isBubbleBusy: () => h.bubbleBusy }));

import { startScheduler, stopScheduler, tidyDownloads } from '../src/main/scheduler';
import type { Brain } from '../src/main/brain';
import type { BrowserWindow } from 'electron';

const noted: string[] = [];

function setup() {
  const sends: Array<{ ch: string; p: any }> = [];
  const win = { isDestroyed: () => false, webContents: { send: (ch: string, p: any) => sends.push({ ch, p }) } };
  noted.length = 0;
  const brain = { getMode: () => 'awake', isBusy: () => h.busy, lastUserMessageAt: 0, noteOwnLine: (t: string) => noted.push(t) };
  startScheduler(win as unknown as BrowserWindow, brain as unknown as Brain);
  return sends;
}

describe('little moments in the scheduler', () => {
  beforeEach(() => {
    h.downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'clippy-dl-'));
    h.settings.littleMomentsEnabled = true;
    h.idleSec = 10; h.busy = false; h.bubbleBusy = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date(2026, 10, 23, 9, 5)); // a Monday, 09:05
  });
  afterEach(() => {
    stopScheduler();
    vi.useRealTimers();
  });

  it('greets on a Monday morning with Proactive Mode off, once, as a moment', async () => {
    const sends = setup();
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 100);
    await vi.waitFor(() => expect(sends.length).toBe(1));
    expect(sends[0].ch).toBe('clippy-speak');
    expect(sends[0].p.ruleId).toMatch(/^moment:(monday-morning|morning)$/);
    expect(sends[0].p.text).toMatch(/Amr/);
    expect(sends[0].p.text).not.toMatch(/Dabbas/);
    expect(noted).toEqual([sends[0].p.text]); // a typed "yes" has the question to refer to
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(sends.length).toBe(1); // the morning slot is used for today
  });

  it('stays quiet when switched off, mid-input, away, busy, or with the bubble in use', async () => {
    const quiet = async (set: () => void) => {
      set();
      const sends = setup();
      await vi.advanceTimersByTimeAsync(2 * 60_000 + 100);
      stopScheduler();
      return sends;
    };
    expect(await quiet(() => { h.settings.littleMomentsEnabled = false; })).toEqual([]);
    h.settings.littleMomentsEnabled = true;
    expect(await quiet(() => { h.idleSec = 1; })).toEqual([]);
    expect(await quiet(() => { h.idleSec = 600; })).toEqual([]);
    h.idleSec = 10;
    expect(await quiet(() => { h.busy = true; })).toEqual([]);
    h.busy = false;
    expect(await quiet(() => { h.bubbleBusy = true; })).toEqual([]);
  });
});

describe('tidyDownloads', () => {
  it('moves only top-level files older than 30 days, never partial downloads or folders', async () => {
    vi.useRealTimers();
    h.downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'clippy-dl-'));
    const old = Date.now() / 1000 - 40 * 86400;
    const mk = (name: string, age: number | null) => {
      const p = path.join(h.downloads, name);
      fs.writeFileSync(p, 'x');
      if (age !== null) fs.utimesSync(p, age, age);
    };
    mk('old-report.pdf', old);
    mk('old-setup.exe', old);
    mk('new.txt', null);
    mk('stuck.crdownload', old);
    fs.mkdirSync(path.join(h.downloads, 'a folder'));
    const r = await tidyDownloads();
    expect(r.moved).toBe(2);
    expect(fs.readdirSync(r.folder).sort()).toEqual(['old-report.pdf', 'old-setup.exe']);
    expect(fs.existsSync(path.join(h.downloads, 'new.txt'))).toBe(true);
    expect(fs.existsSync(path.join(h.downloads, 'stuck.crdownload'))).toBe(true);
    expect(fs.existsSync(path.join(h.downloads, 'a folder'))).toBe(true);
  });
});
