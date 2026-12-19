/**
 * task-pointer.ts — while he rides the pointer, Clippy himself IS the pointer.
 *
 * Windows only (macOS apps cannot hide the system pointer for other apps: he
 * only rides along there). begin() makes every system pointer shape invisible
 * (assets/cursors/clippy-blank.cur via SetSystemCursor, through the persistent
 * PowerShell host and assets/scripts/task-pointer.ps1: no native build), so
 * only Clippy shows where the pointer is (owner 2026-12-18: "just clippy
 * himself", not a small Clippy on an arrow); end() puts the user's own scheme
 * back (SPI_SETCURSORS reloads it, whatever it is).
 *
 * Crash safety (an invisible pointer must never be left behind):
 *   - a marker file in userData, written before the swap and deleted after the
 *     restore: a start after a hard kill finds it and restores (restoreStale);
 *   - a quit or process exit while on restores synchronously;
 *   - a detached watchdog started with the first swap waits for Clippy's
 *     process to end and then restores, which covers a hard kill with no
 *     restart (restoring when nothing was swapped is harmless).
 * A failure only logs; it never fails a task.
 *
 * The core takes its effects as deps so it is unit-tested with fakes.
 */

import { app } from 'electron';
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { createLogger } from './logger';
import { psScript } from './win-host';

export interface TaskPointerDeps {
  platform: string;
  markerPath(): string;
  /** The invisible .cur every pointer shape becomes. */
  cursorFile(): string;
  /** task-pointer.ps1 in the PowerShell host. Rejects on failure. */
  run(mode: 'on' | 'off', cursorFile: string): Promise<void>;
  /** Starts the restore-on-exit watchdog (once per app run). */
  startWatchdog(): void;
  /** The same restore, blocking (quit / process exit, where the host is going away). */
  restoreSync(): void;
  fs: { writeFileSync(p: string, d: string): void; unlinkSync(p: string): void; existsSync(p: string): boolean };
  log: { info(msg: string, data?: unknown): void };
}

export function createTaskPointer(deps: TaskPointerDeps) {
  const win = deps.platform === 'win32';
  let on = false;
  let watchdog = false;
  // begin / end / restoreStale never overlap: each waits for the one before.
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (job: () => Promise<void>): Promise<void> => (chain = chain.then(job, job));

  const rmMarker = (): void => { try { deps.fs.unlinkSync(deps.markerPath()); } catch { /* already gone */ } };

  function begin(): Promise<void> {
    if (!win) return Promise.resolve();
    return enqueue(async () => {
      if (on) return;
      try {
        deps.fs.writeFileSync(deps.markerPath(), String(Date.now())); // before the swap
        if (!watchdog) { watchdog = true; try { deps.startWatchdog(); } catch { /* the marker still covers the next start */ } }
        on = true;
        await deps.run('on', deps.cursorFile());
        deps.log.info('Task.pointer', { event: 'on', ok: true });
      } catch (err) {
        deps.log.info('Task.pointer', { event: 'on', ok: false, err: String(err) });
        // A half-done swap still needs the restore: leave on=true so end() runs it.
      }
    });
  }

  function end(): Promise<void> {
    if (!win) return Promise.resolve();
    return enqueue(async () => {
      if (!on) return;
      try {
        await deps.run('off', deps.cursorFile());
        on = false;
        rmMarker();
        deps.log.info('Task.pointer', { event: 'off', ok: true });
      } catch (err) {
        // The marker stays: the next start retries the restore.
        deps.log.info('Task.pointer', { event: 'off', ok: false, err: String(err) });
        try { deps.restoreSync(); on = false; rmMarker(); } catch { /* next start */ }
      }
    });
  }

  /** At app start: a marker left by a killed run means the pointer may still be Clippy's. */
  function restoreStale(): Promise<void> {
    if (!win) return Promise.resolve();
    return enqueue(async () => {
      if (on || !deps.fs.existsSync(deps.markerPath())) return;
      try {
        await deps.run('off', deps.cursorFile());
        rmMarker();
        deps.log.info('Task.pointer', { event: 'restore_stale', ok: true });
      } catch (err) {
        deps.log.info('Task.pointer', { event: 'restore_stale', ok: false, err: String(err) });
      }
    });
  }

  /** Quit / process exit: restore at once if he is on. */
  function restoreNow(): void {
    if (!win || !on) return;
    try {
      deps.restoreSync();
      on = false;
      rmMarker();
      deps.log.info('Task.pointer', { event: 'off_sync', ok: true });
    } catch (err) {
      deps.log.info('Task.pointer', { event: 'off_sync', ok: false, err: String(err) });
    }
  }

  return { begin, end, restoreStale, restoreNow, isOn: () => on };
}

// ── Production wiring ────────────────────────────────────────────────────────

const log = createLogger('TaskPointer');

/** Packaged: resources/cursors. Dev: <app>/assets/cursors (same as the PowerShell scripts). */
function cursorsDir(): string {
  const bundled = path.join(process.resourcesPath || '', 'cursors');
  return fs.existsSync(bundled) ? bundled : path.join(app.getAppPath(), 'assets', 'cursors');
}

/** SPI_SETCURSORS (0x57) without the script file: the host is gone by quit time. */
const RESTORE_CODE =
  "Add-Type -Namespace Clippy -Name Spi -MemberDefinition '[DllImport(\"user32.dll\", SetLastError=true)] public static extern bool SystemParametersInfoW(uint a, uint b, IntPtr c, uint d);'; " +
  '[void][Clippy.Spi]::SystemParametersInfoW(0x57, 0, [IntPtr]::Zero, 0)';

function restoreCursorsBlocking(): void {
  if (process.platform !== 'win32') return;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', RESTORE_CODE], { timeout: 5000, windowsHide: true });
}

/** A detached PowerShell that waits for this process to end, then restores the pointers. */
function startRestoreWatchdog(): void {
  if (process.platform !== 'win32') return;
  const code = `try { Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue } catch {}; ${RESTORE_CODE}`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', code], {
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
  log.info('Task.pointer', { event: 'watchdog', pid: child.pid });
}

export const taskPointer = createTaskPointer({
  platform: process.platform,
  markerPath: () => path.join(app.getPath('userData'), 'task-pointer-on'),
  cursorFile: () => path.join(cursorsDir(), 'clippy-blank.cur'),
  run: async (mode, file) => {
    await psScript('task-pointer.ps1', { Mode: mode, ...(mode === 'on' ? { Cursor: file } : {}) }, { timeoutMs: 8000 });
  },
  startWatchdog: startRestoreWatchdog,
  restoreSync: restoreCursorsBlocking,
  fs,
  log,
});

// A hard exit with the pointer Clippy's puts it back (a kill with no event is the marker's job).
process.on('exit', () => taskPointer.restoreNow());
