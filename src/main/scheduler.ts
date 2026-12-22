import { BrowserWindow, app, powerMonitor, shell } from 'electron';
import Store from 'electron-store';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Brain } from './brain';
import { brainSettingsStore, getUserProfile } from './brain';
import { createLogger } from './logger';
import { afterApprovals } from './approval';
import { isBubbleBusy } from './ui-busy';
import * as lm from './little-moments';

const log = createLogger('Scheduler');

/**
 * Scripted "little moments" (little-moments.ts): breaks, housekeeping and
 * time-of-day lines, with NO model call. Was three fixed pings (v0.16.1)
 * gated on Proactive Mode, so users with AI tips off never saw them; they now
 * have their own switch, littleMomentsEnabled (owner 2026-12-13).
 *
 * One tick a minute. A moment shows only when the user is at the PC but not
 * mid-input, Clippy is awake and not on a task, nothing is in the bubble, and
 * the user has not chatted in the last 10 minutes.
 */

const TICK_MS = 60 * 1000;
const FIRST_TICK_MS = 2 * 60 * 1000; // never on top of the launch greeting
const RECENT_CHAT_MS = 10 * 60 * 1000;
const PRESENT_MAX_IDLE_SEC = 120; // away: nobody to talk to
const MID_INPUT_IDLE_SEC = 3; // typing or moving right now: wait
const SCAN_EVERY_MS = 30 * 60 * 1000;
const OLD_DOWNLOAD_DAYS = 30;
const PARTIAL = /\.(crdownload|part|partial|tmp|download)$/i;

let timer: NodeJS.Timeout | null = null;
let firstTimer: NodeJS.Timeout | null = null;
let focusStart = 0;
let battery: { pct: number | null } = { pct: null };
let disk: { at: number; gb: number | null } = { at: 0, gb: null };
let downloads: { at: number; v: lm.MomentContext['oldDownloads'] } = { at: 0, v: null };

const store = new Store<{ state: lm.MomentsState }>({ name: 'little-moments', defaults: { state: lm.emptyState() } });
let state: lm.MomentsState = store.get('state') ?? lm.emptyState();
const save = (): void => { try { store.set('state', state); } catch (err) { log.warn('save failed', { err: String(err) }); } };

function momentsEnabled(): boolean {
  return brainSettingsStore.get('littleMomentsEnabled') !== false;
}

/** Battery level reported by the renderer (navigator.getBattery). */
export function setBatteryLevel(pct: unknown): void {
  battery = { pct: typeof pct === 'number' && pct >= 0 && pct <= 100 ? Math.round(pct) : null };
}

async function freeDiskGB(now: number): Promise<number | null> {
  if (now - disk.at < SCAN_EVERY_MS) return disk.gb;
  disk.at = now;
  try {
    const s = await fs.promises.statfs(os.homedir());
    disk.gb = (Number(s.bavail) * Number(s.bsize)) / 1e9;
  } catch { disk.gb = null; }
  return disk.gb;
}

function downloadsDir(): string {
  try { return app.getPath('downloads'); } catch { return path.join(os.homedir(), 'Downloads'); }
}

/** Top-level files only, older than 30 days, not a download in progress. */
async function oldDownloadFiles(): Promise<Array<{ full: string; size: number }>> {
  const dir = downloadsDir();
  const cutoff = Date.now() - OLD_DOWNLOAD_DAYS * 86_400_000;
  const out: Array<{ full: string; size: number }> = [];
  for (const ent of await fs.promises.readdir(dir, { withFileTypes: true })) {
    if (!ent.isFile() || PARTIAL.test(ent.name) || ent.name.startsWith('.') || ent.name.toLowerCase() === 'desktop.ini') continue;
    const full = path.join(dir, ent.name);
    try {
      const st = await fs.promises.stat(full);
      if (st.mtimeMs < cutoff) out.push({ full, size: st.size });
    } catch { /* gone or locked */ }
  }
  return out;
}

async function oldDownloads(now: number): Promise<lm.MomentContext['oldDownloads']> {
  if (now - downloads.at < SCAN_EVERY_MS) return downloads.v;
  downloads.at = now;
  try {
    const files = await oldDownloadFiles();
    downloads.v = { count: files.length, gb: files.reduce((s, f) => s + f.size, 0) / 1e9 };
  } catch { downloads.v = null; }
  return downloads.v;
}

async function buildContext(now: number, idleSec: number): Promise<lm.MomentContext> {
  focusStart = lm.nextFocusStart(focusStart, idleSec, now);
  const d = new Date(now);
  let onBattery = false;
  try { onBattery = powerMonitor.isOnBatteryPower(); } catch { /* unsupported */ }
  return {
    now,
    weekday: d.getDay(),
    hour: d.getHours(),
    focusMin: (now - focusStart) / 60_000,
    onBattery,
    batteryPct: battery.pct,
    freeDiskGB: await freeDiskGB(now),
    oldDownloads: await oldDownloads(now),
    name: (getUserProfile().Name || '').split(/\s+/)[0] || '',
  };
}

function fire(win: BrowserWindow, brain: Brain, m: lm.Moment, text: string): void {
  if (win.isDestroyed()) return;
  log.info('Moment.show', { id: m.id, text });
  const actions = m.buttons?.map((b) => ({ label: b.label, action: b.action, primary: !!b.primary }));
  // Not part of a task: wait for a pending "Can I ...?" prompt to be answered
  // first, or this bubble would replace it (which counts as Deny).
  afterApprovals(() => {
    if (!win.isDestroyed()) win.webContents.send('clippy-speak', { text, animate: m.animate, ruleId: `moment:${m.id}`, actions });
    if (!win.isDestroyed()) brain.noteOwnLine(text); // a typed "yes" must reach the model with the question
  });
}

async function tick(win: BrowserWindow, brain: Brain): Promise<void> {
  if (win.isDestroyed()) return;
  if (brain.getMode() !== 'awake') return; // never wake Clippy to talk
  if (!momentsEnabled()) return;
  if (brain.isBusy() || isBubbleBusy()) return;
  const now = Date.now();
  let idleSec = 0;
  try { idleSec = powerMonitor.getSystemIdleTime(); } catch { /* unsupported */ }
  const ctx = await buildContext(now, idleSec);
  if (idleSec >= PRESENT_MAX_IDLE_SEC || idleSec < MID_INPUT_IDLE_SEC) return;
  if (now - brain.lastUserMessageAt < RECENT_CHAT_MS) return;
  const m = lm.pickMoment(ctx, state);
  if (!m) return;
  const text = lm.markShown(m, ctx, state);
  save();
  fire(win, brain, m, text);
}

/** A button on a moment's bubble was pressed. */
export async function onMomentAction(win: BrowserWindow, id: string, action: string): Promise<void> {
  lm.markAnswered(id, state);
  save();
  log.info('Moment.action', { id, action });
  const say = (text: string, animate = 'Congratulate'): void => {
    if (!win.isDestroyed()) win.webContents.send('clippy-speak', { text, animate });
  };
  if (action === 'open-youtube') {
    await shell.openExternal('https://www.youtube.com/');
  } else if (action === 'open-storage') {
    await shell.openExternal(process.platform === 'darwin'
      ? 'x-apple.systempreferences:com.apple.settings.Storage'
      : 'ms-settings:storagesense');
  } else if (action === 'tidy-downloads') {
    const r = await tidyDownloads();
    downloads.at = 0; // rescan next time
    if (r.moved > 0) {
      say(`Done! I moved ${r.moved} old ${r.moved === 1 ? 'file' : 'files'} into "${path.basename(r.folder)}". Nothing was deleted.`);
      void shell.openPath(r.folder);
    } else {
      say('Nothing to move after all. Your Downloads folder is fine.', 'Explain');
    }
  }
}

/** Moves top-level Downloads files older than 30 days into "Old files <date>". Never deletes. */
export async function tidyDownloads(): Promise<{ moved: number; folder: string }> {
  const folder = path.join(downloadsDir(), `Old files ${lm.localDay(Date.now())}`);
  const files = await oldDownloadFiles();
  if (files.length === 0) return { moved: 0, folder };
  await fs.promises.mkdir(folder, { recursive: true });
  let moved = 0;
  for (const f of files) {
    const base = path.basename(f.full);
    let dest = path.join(folder, base);
    for (let i = 2; fs.existsSync(dest); i++) {
      const ext = path.extname(base);
      dest = path.join(folder, `${path.basename(base, ext)} (${i})${ext}`);
    }
    try { await fs.promises.rename(f.full, dest); moved++; } catch (err) { log.warn('tidy: skipped', { file: base, err: String(err) }); }
  }
  log.info('Moment.tidy', { moved, of: files.length });
  return { moved, folder };
}

/** The moment's bubble closed with no button pressed. */
export function onMomentIgnored(id: string): void {
  const level = lm.markIgnored(id, state);
  save();
  log.info('Moment.ignored', { id, level });
}

/** "Less of this" from the right-click menu. */
export function onLessOfThis(id: string): void {
  const level = lm.lessOfThis(id, state);
  save();
  log.info('Moment.less', { id, level, off: level >= lm.LEVEL_OFF });
}

/** Settings switch turned back on: every moment comes back. */
export function resetMomentLevels(): void {
  lm.resetLevels(state);
  save();
  log.info('Moment.reset');
}

export function startScheduler(win: BrowserWindow, brain: Brain): void {
  stopScheduler();
  const resetFocus = (): void => { focusStart = 0; };
  try {
    powerMonitor.on('lock-screen', resetFocus);
    powerMonitor.on('suspend', resetFocus);
  } catch { /* unsupported */ }
  const run = (): void => { tick(win, brain).catch((err) => log.warn('tick failed', { err: String(err) })); };
  // Dev runs only (never packaged): CLIPPY_MOMENTS=break,downloads-tidy shows
  // those moments one by one, 45 s apart, without waiting for their triggers.
  const forced = !app.isPackaged ? (process.env.CLIPPY_MOMENTS || '').split(',').map((x) => x.trim()).filter(Boolean) : [];
  forced.forEach((id, i) => setTimeout(() => {
    const m = lm.MOMENTS.find((x) => x.id === id);
    if (!m) return;
    void buildContext(Date.now(), 10).then((ctx) => {
      const c = { ...ctx, batteryPct: ctx.batteryPct ?? 12, freeDiskGB: ctx.freeDiskGB !== null && ctx.freeDiskGB < 10 ? ctx.freeDiskGB : 8.4, focusMin: Math.max(ctx.focusMin, 95), oldDownloads: ctx.oldDownloads ?? { count: 0, gb: 0 } };
      fire(win, brain, m, lm.markShown(m, c, state));
      save();
    });
  }, 15_000 + i * 45_000));
  firstTimer = setTimeout(() => {
    run();
    timer = setInterval(run, TICK_MS);
  }, FIRST_TICK_MS);
  log.info('Scheduler.started');
}

export function stopScheduler(): void {
  if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
  if (timer) { clearInterval(timer); timer = null; }
}
