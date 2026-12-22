/**
 * Building and sending a bug report (Reports v2): the app-state snapshot, the
 * POST to /report, and the opt-in screenshot. The automatic reports reuse it
 * (auto-report.ts).
 */
import { app, BrowserWindow, desktopCapturer, net, screen } from 'electron';
import os from 'os';
import { createLogger, serializeErr } from './logger';
import type { AppState, Rect } from './report-summary';
import { MAX_SCREENSHOT_CHARS } from './report-payload';

const log = createLogger('Report');

/** Plain settings values the report may carry. Supplied by ipc.ts, which owns the stores. */
export type SettingsProvider = () => Record<string, unknown>;

export interface StateSources {
  settings: SettingsProvider;
  mainWindow: BrowserWindow;
  mode: () => 'awake' | 'sleep';
}

const rect = (r: { x: number; y: number; width: number; height: number }): Rect => ({ x: r.x, y: r.y, width: r.width, height: r.height });

/** Displays, Clippy's window and settings now. Reads Electron only: nothing is spawned. */
export function collectAppState(src: StateSources): AppState {
  let displays: AppState['windows']['displays'] = [];
  try {
    const primaryId = screen.getPrimaryDisplay().id;
    displays = screen.getAllDisplays().map((d) => ({
      id: d.id, bounds: rect(d.bounds), workArea: rect(d.workArea), scale: d.scaleFactor, primary: d.id === primaryId,
    }));
  } catch { /* screen API unavailable pre-ready */ }
  let clippy: AppState['windows']['clippy'] = null;
  try {
    const w = src.mainWindow;
    if (!w.isDestroyed()) clippy = { bounds: rect(w.getBounds()), visible: w.isVisible(), alwaysOnTop: w.isAlwaysOnTop(), mode: src.mode() };
  } catch { /* window gone */ }
  let settings: Record<string, unknown> = {};
  try { settings = src.settings(); } catch { /* best effort */ }
  return {
    app: { version: app.getVersion(), platform: process.platform, os_release: os.release(), locale: app.getLocale() },
    settings,
    windows: { displays, clippy },
  };
}

/** POST a report body; resolves with the HTTP status (a 2xx is the only success). */
export function postReport(body: Record<string, unknown>): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const req = net.request({ url: 'https://api.clippyai.app/report', method: 'POST' });
    req.setHeader('Content-Type', 'application/json');
    req.on('response', (res) => { res.on('data', () => { /* drain */ }); resolve(res.statusCode); });
    req.on('error', reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

const HIDE_SETTLE_MS = 350;

/**
 * Primary display as a JPEG data URL, at most 1600 px wide, quality 70. The
 * window the report dialog lives in is hidden first so it is not in the
 * picture, and shown again afterwards. Returns null when the OS gives nothing
 * (no Screen Recording permission): the report then goes without one.
 */
export async function captureScreenshot(dialogWindow: BrowserWindow | null): Promise<string | null> {
  const wasVisible = !!dialogWindow && !dialogWindow.isDestroyed() && dialogWindow.isVisible();
  try {
    if (wasVisible) {
      dialogWindow!.hide();
      await new Promise((r) => setTimeout(r, HIDE_SETTLE_MS));
    }
    const primary = screen.getPrimaryDisplay();
    for (const maxWidth of [1600, 1200, 800]) {
      const width = Math.min(maxWidth, Math.round(primary.size.width * primary.scaleFactor));
      const height = Math.round(width * primary.size.height / primary.size.width);
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } });
      const src = sources.find((s) => s.display_id === String(primary.id)) ?? sources[0];
      if (!src || src.thumbnail.isEmpty()) return null;
      const url = `data:image/jpeg;base64,${src.thumbnail.toJPEG(70).toString('base64')}`;
      if (url.length <= MAX_SCREENSHOT_CHARS) return url;
    }
    return null;
  } catch (err) {
    log.warn('Screenshot capture failed', serializeErr(err));
    return null;
  } finally {
    if (wasVisible && dialogWindow && !dialogWindow.isDestroyed()) dialogWindow.show();
  }
}
