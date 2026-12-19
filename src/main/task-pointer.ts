/**
 * task-pointer.ts — the real mouse pointer turns into Clippy's while he rides it.
 *
 * Windows only (macOS apps cannot restyle the system pointer: he only rides
 * along there). begin() swaps the normal arrow and the hand for the .cur files
 * in assets/cursors (SetSystemCursor, via the persistent PowerShell host and
 * assets/scripts/task-pointer.ps1: no native build); end() puts the user's own
 * scheme back (SPI_SETCURSORS reloads it, whatever it is).
 *
 * Crash safety: a marker file in userData says "the pointer is Clippy's". It is
 * written before the swap and deleted after the restore, so a start after a
 * hard kill finds it and restores (restoreStale). A quit or process exit while
 * on restores synchronously. A failure only logs; it never fails a task.
 *
 * The core takes its effects as deps so it is unit-tested with fakes.
 */

import { app } from 'electron';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { createLogger } from './logger';
import { psScript } from './win-host';

export interface TaskPointerDeps {
  platform: string;
  markerPath(): string;
  /** The two .cur files. */
  files(): { arrow: string; hand: string };
  /** task-pointer.ps1 in the PowerShell host. Rejects on failure. */
  run(mode: 'on' | 'off', files: { arrow: string; hand: string }): Promise<void>;
  /** The same restore, blocking (quit / process exit, where the host is going away). */
  restoreSync(): void;
  fs: { writeFileSync(p: string, d: string): void; unlinkSync(p: string): void; existsSync(p: string): boolean };
  log: { info(msg: string, data?: unknown): void };
}

export function createTaskPointer(deps: TaskPointerDeps) {
  const win = deps.platform === 'win32';
  let on = false;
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
        on = true;
        await deps.run('on', deps.files());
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
        await deps.run('off', deps.files());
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
        await deps.run('off', deps.files());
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

export const taskPointer = createTaskPointer({
  platform: process.platform,
  markerPath: () => path.join(app.getPath('userData'), 'task-pointer-on'),
  files: () => ({ arrow: path.join(cursorsDir(), 'clippy-arrow.cur'), hand: path.join(cursorsDir(), 'clippy-hand.cur') }),
  run: async (mode, f) => {
    await psScript('task-pointer.ps1', { Mode: mode, ...(mode === 'on' ? { Arrow: f.arrow, Hand: f.hand } : {}) }, { timeoutMs: 8000 });
  },
  restoreSync: restoreCursorsBlocking,
  fs,
  log,
});

// A hard exit with the pointer Clippy's puts it back (a kill with no event is the marker's job).
process.on('exit', () => taskPointer.restoreNow());
