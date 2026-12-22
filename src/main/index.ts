import { app, BrowserWindow, dialog, globalShortcut, crashReporter, powerMonitor, shell } from 'electron';
import { decidePower, isSleepTrigger, type PowerState, type PowerTrigger } from './power-wake';
import { installNavigationGuards } from './nav-guard';
import fs from 'fs';
import path from 'path';

// ── EARLY BOOT DIAGNOSTICS (BEFORE any other code) ───────────────────
//
// A customer hit a 0xc0000005 access violation in Electron's native
// bootstrap — logger.ts had not yet been initialized, so we have no trace
// of what stage of startup failed. Everything below must run BEFORE any
// other import or initialization can possibly trigger a crash.

// 1. Persist a tiny "I got this far" marker to a guaranteed-writable path
//    so we can see in the next launch exactly which startup phase died.
const BOOT_LOG_PATH = (() => {
  try {
    // app.getPath('userData') isn't available before whenReady, but the
    // path is deterministic per-platform:
    //   Windows: %APPDATA%\ClippyAI\boot.log
    //   macOS:   ~/Library/Application Support/ClippyAI/boot.log
    // v0.20 port note: the mac fork hardcoded the darwin path; restored
    // the win32 branch when the tree was adopted back into this repo.
    let dir = '';
    if (process.platform === 'win32') {
      const appData = process.env.APPDATA || '';
      if (!appData) return '';
      dir = path.join(appData, 'ClippyAI');
    } else {
      const home = process.env.HOME || '';
      if (!home) return '';
      dir = path.join(home, 'Library', 'Application Support', 'ClippyAI');
    }
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, 'boot.log');
  } catch { return ''; }
})();

function bootLog(phase: string): void {
  if (!BOOT_LOG_PATH) return;
  try {
    const line = `${new Date().toISOString()} | pid=${process.pid} | ${phase}\n`;
    // appendFileSync is synchronous — even if we crash the next line, this
    // line has flushed to disk.
    fs.appendFileSync(BOOT_LOG_PATH, line);
  } catch { /* ignore — we tried */ }
}

bootLog('PROCESS_START');

// 2. Enable the native crash reporter IMMEDIATELY. Writes a .dmp file to
//    app.getPath('crashDumps') when the main or any child process crashes.
//    uploadToServer:false — we don't have a crash-receive endpoint, users
//    can attach the dump via the Report Issue feature instead.
try {
  crashReporter.start({
    productName: 'ClippyAI',
    companyName: 'Cloudana',
    submitURL: '', // required field, empty is fine with uploadToServer:false
    uploadToServer: false,
    ignoreSystemCrashHandler: false,
    compress: true,
  });
  bootLog('CRASH_REPORTER_STARTED');
} catch (err) {
  bootLog(`CRASH_REPORTER_FAILED: ${err instanceof Error ? err.message : String(err)}`);
}

// 3. Disable hardware acceleration ON WINDOWS ONLY.
//
// HISTORY: a broken GPU driver on Windows customer machines tore down the
// main process with 0xc0000005 (access violation) when Chromium tried to
// initialize the GPU subsystem. CPU-only rendering was the safe choice.
//
// v0.20.0-alpha.3 — gated to win32. On macOS the GPU stack is far more
// stable AND the always-on-top translucent bubble + sprite animations rely
// on Core Animation / Metal to feel fluid. With this flag set unconditionally
// every CSS transform, every sprite drawImage, every setBounds on the
// frameless transparent window went through SwiftShader (software WebGL).
// That's "0% CPU but the interface still feels laggy" — the GPU process
// shipped with --use-gl=angle --use-angle=swiftshader-webgl and the
// renderer with --disable-gpu-compositing. Visible in `ps aux` on alpha.2.
//
// If a Mac user ever reports a GPU crash, we can flip this back to
// unconditional + add a setting — but the default needs to favor real
// GPU acceleration on the platform that handles it well.
if (process.platform === 'win32') {
  app.disableHardwareAcceleration();
  bootLog('HW_ACCELERATION_DISABLED');
}

import { createWindow, createOnboardingWindow, getOnboardingWindow, getSettingsWindow, useAccessoryPolicy, focusForUser } from './window';
import { activateFromUrl, findActivateUrl, planLabel } from './activate';
import { getBuddyName, getTtsVoice, saveLicense, getPlan } from './license';
import { refreshPlan } from './account';
import { uiLang } from './lang';
import { t } from './i18n';
import { isBubbleBusy } from './ui-busy';
import { setupTray } from './tray';
import { registerHotkey } from './hotkey';
import { Brain } from './brain';
import { registerIpcHandlers } from './ipc';
import { initStartup } from './startup';
import { isLicensed, revalidateIfNeeded } from './license';
import { isProfileSetUp } from './brain';
import { initTools, cleanupTools } from './tools';
import { createLogger, cleanOldLogs, serializeErr } from './logger';
import { initUpdater, checkForUpdates, startPeriodicUpdateChecks, startIdleInstall, consumeUpdateResume } from './updater';
import { startScheduler, stopScheduler } from './scheduler';
import { checkWhatsNew, claimNamePrompt } from './whats-new';
// v0.20.0-alpha.12 — STATIC import (NOT dynamic import()/require()) so
// Rollup keeps this module in the bundle. The alpha.11 attempt used
// `import('./window-follow').then(...)` and `require('./window-follow')`
// which both get tree-shaken; the runtime crashed with "module load
// failed (non-fatal)". 5th occurrence of this Rollup bug — see memory
// entry feedback-clippy-bundle-anchors.
import * as windowFollowMod from './window-follow';
import * as quitState from './quit-state';
import { createMacReshow } from './mac-reshow';
import * as gamesMod from './games';
import { brainSettingsStore } from './brain';
import * as approvalMod from './approval';
import * as telemetry from './telemetry';
import * as dispatchMod from './dispatch';
import { initLive } from './live';
import { runUserMessage } from './ipc';
import { refreshTrayTooltip } from './tray';
import { getLicenseKey } from './license';
import { startBackgroundDownload as startParakeetDownload } from './parakeet-model';
import { prewarmClawd } from './clawd-fallback';
import { taskPointer } from './task-pointer';

bootLog('IMPORTS_LOADED');

const log = createLogger('App');

// ── Debug switches are refused in a packaged build ───────────────
// `ClippyAI --remote-debugging-port=9222` would open DevTools (CDP) on every
// renderer, and from there the preload APIs reach the main-process tools; no
// Electron 29 fuse covers it. Clippy never launches itself with these (the
// cdp-spawn/tools uses pass them to Edge/Chrome, not to ClippyAI). Chromium
// also takes `-switch` and, on Windows, `/switch` and any letter case.
if (app.isPackaged && process.argv.slice(1).some((a) => /^(--?|\/)(remote-debugging-(port|pipe|address)|inspect(-brk|-port)?|js-flags|remote-allow-origins)\b/i.test(a))) {
  log.warn('Refusing to start with a debugging switch');
  app.exit(1);
}

// With the inspect fuse off (scripts/after-pack.js) Node installs no SIGUSR1
// handler, so the default action ended the app: any same-user process could
// kill Clippy with `kill -USR1`. Ignore it (Mac test report, 0.24.3 check d).
if (process.platform !== 'win32') process.on('SIGUSR1', () => log.warn('Ignored SIGUSR1'));

// ── Single instance lock ─────────────────────────────────────────
// BUG FIX: `app.quit()` is async — it queues a quit for the next tick but
// execution continues. If we didn't early-return here, the rest of this file
// (whenReady handler, window creation, etc.) would still run in parallel with
// the quit, racing against the primary instance. That's how we'd get "Clippy
// refuses to open after update" — the new process launches as a second
// instance, tries to initialize, and crashes half-initialized.
// Using app.exit(0) for synchronous immediate shutdown.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  log.info('Another instance is already running — quitting');
  app.exit(0);
}

let mainWindow: BrowserWindow | null = null;
let brain: Brain | null = null;

// ── clippyai:// deep links (one-click license activation) ────────────
// electron-builder.yml `protocols` registers the scheme in the installer
// (NSIS registry / Info.plist); setAsDefaultProtocolClient covers an
// unpackaged dev run, where Windows needs the exe + script path to launch.
if (process.defaultApp && process.argv.length >= 2) {
  app.setAsDefaultProtocolClient('clippyai', process.execPath, [path.resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient('clippyai');
}

// A URL that arrives before the windows exist (macOS open-url can fire before
// ready; Windows/Linux pass it in argv) waits here until whenReady is done.
let pendingActivateUrl: string | null = findActivateUrl(process.argv);
let windowsReady = false;

function queueActivateUrl(url: string): void {
  if (windowsReady) void handleActivateUrl(url);
  else pendingActivateUrl = url;
}

// macOS delivers protocol URLs here (must be registered before ready).
app.on('open-url', (event, url) => {
  event.preventDefault();
  queueActivateUrl(url);
});

app.on('second-instance', (_event, argv) => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  // Windows/Linux: the OS launched a second instance with the URL in argv.
  const url = findActivateUrl(argv);
  if (url) queueActivateUrl(url);
  if (argv.includes('--send-test-exception')) telemetry.sendTestException();
});

// A first-launch URL can arrive while the renderer is still loading; a send
// before did-finish-load is silently dropped.
function whenLoaded(win: BrowserWindow): Promise<void> {
  if (!win.webContents.isLoading()) return Promise.resolve();
  return new Promise((resolve) => win.webContents.once('did-finish-load', () => resolve()));
}

async function handleActivateUrl(url: string): Promise<void> {
  // Never log the URL (it carries the token) — outcome + plan only.
  // Any web page can open a clippyai:// link (one browser prompt), so an
  // already-licensed app asks before a link replaces its license — and
  // before the token is redeemed. Onboarding (no license yet, the user just
  // requested the email) proceeds without asking.
  if (!getOnboardingWindow() && isLicensed()) {
    focusForUser(); // the user clicked the link: the question must not open behind
    const { response } = await dialog.showMessageBox({
      type: 'question',
      buttons: ['Use the new license', 'Keep my current license'],
      defaultId: 1,
      cancelId: 1,
      message: 'Activate a different ClippyAI license?',
      detail: 'An activation link was opened. Continue only if you just clicked it in your own ClippyAI email — it replaces the license this computer uses now.',
    });
    if (response !== 0) {
      log.info('Activate.declined');
      return;
    }
  }
  const result = await activateFromUrl(url);
  const onboarding = getOnboardingWindow();
  if (onboarding) await whenLoaded(onboarding);
  else if (mainWindow && !mainWindow.isDestroyed()) await whenLoaded(mainWindow);
  if (!result.ok) {
    log.warn('Activate.failed', { error: result.error });
    telemetry.track('activation', { outcome: 'fail', error: result.error });
    onboarding?.webContents.send('activation-result', { ok: false, message: result.message });
    if (onboarding) focusForUser();
    onboarding?.focus();
    return;
  }
  saveLicense(result.licenseKey, result.plan, getBuddyName() || 'Clippy', getTtsVoice());
  log.info('Activate.ok', { plan: result.plan });
  telemetry.track('activation', { outcome: 'ok' });
  if (onboarding) {
    // Onboarding advances itself (Meet Clippy) and persists name/voice on Next.
    // The key is already saved here in main; it never goes to the window.
    onboarding.webContents.send('activation-result', { ok: true, plan: result.plan });
    focusForUser();
    onboarding.focus();
  } else if (mainWindow && !mainWindow.isDestroyed()) {
    const text = `You're all set — ${planLabel(result.plan)} is active! 📎`;
    log.info('Clippy.say', { text, animation: 'Congratulate', trigger: 'activation' });
    mainWindow.webContents.send('clippy-speak', { text, animate: 'Congratulate' });
  }
}

// Uncaught errors — log loudly, never crash. Previously called app.exit(1)
// which killed the user's session mid-task on any non-EPIPE throw (e.g.
// PSBridge stdout listener throwing because psQueue.shift() returned
// undefined). The asymmetry with unhandledRejection (which only logs) was
// itself a bug — they should behave the same way. The user sees Clippy
// "shut down on its own and had to be reopened mid task" because of this.
//
// EPIPE BRANCH REMOVED (was lines 113-115).
// What it was masking: psCommand() in tools.ts used psBridge! (non-null
// assertion) to write to stdin AFTER the exit handler could have nulled
// psBridge — a classic TOCTOU race. The OS pipe was closed but the write
// still fired, producing EPIPE. The swallower hid ~500K of these per
// session from clippy-2026-05-05.log.1.
//
// Why it is now safe to remove: tools.ts safePsWrite() wraps every
// stdin.write() in try/catch and returns boolean. psCommand() atomically
// snapshots psBridge before the ready-check and uses the snapshot for
// the write — the module variable changing concurrently no longer matters.
// No write can reach an uncaught exception path.
//
// How to detect regression: if EPIPE ever returns here, search boot.log
// for lines matching "UNCAUGHT_EXCEPTION.*EPIPE". That would mean a new
// code path in tools.ts (or elsewhere) is writing to a pipe without going
// through safePsWrite.
process.on('uncaughtException', (err) => {
  bootLog(`UNCAUGHT_EXCEPTION: ${err.message}`);
  log.error('Uncaught exception (continuing)', err.stack || err.message);
  telemetry.trackException(err, { kind: 'uncaught_exception' });
  // Do NOT exit. The renderer + agent loop are robust to one tool failing.
  // A crash here is worse than any individual tool error.
});

// Unhandled promise rejections — previously silent, could mask bugs.
// HARDENED (v0.20.0): the prior handler logged only `reason.message`, which
// made the 29h, 18,544-line "conversion failure" storm in
// clippy-2026-05-27.log impossible to trace — no stack, and it flooded the
// log at 1Hz forever. We now (1) log the full stack on the FIRST sighting of
// each distinct reason, and (2) rate-limit repeats so a tight reject loop can
// never flood again: repeats are counted and summarized at most once/minute.
interface RejectionRecord { count: number; lastLoggedAt: number; }

/**
 * Pure throttle bookkeeping for the unhandledRejection handler, extracted so
 * the rate-limit logic can be unit-tested without spawning a process or
 * triggering real rejections (see scripts/test-rejection-throttle.js).
 *
 * Mutates `map` in place and returns a decision:
 *   - isFirst:   true on the FIRST sighting of `key` — the caller should log
 *                the full stack.
 *   - shouldLog: true when the caller should emit a log line. Always true on
 *                the first sighting; on repeats, true at most once per
 *                throttleMs (and resets the window + repeat counter when it
 *                fires) so a tight reject loop can never flood again.
 *   - count:     repeats accumulated since the last log fired (0 on first
 *                sighting; the running tally otherwise, reset to 0 when a
 *                throttled summary is emitted).
 *
 * Behavior is identical to the prior inline handler: first → log with stack;
 * repeats → counted, summarized at most once/minute.
 */
export function recordRejection(
  map: Map<string, RejectionRecord>,
  key: string,
  now: number,
  throttleMs: number,
): { shouldLog: boolean; isFirst: boolean; count: number } {
  const seen = map.get(key);
  if (!seen) {
    map.set(key, { count: 0, lastLoggedAt: now });
    return { shouldLog: true, isFirst: true, count: 0 };
  }
  seen.count++;
  if (now - seen.lastLoggedAt >= throttleMs) {
    seen.lastLoggedAt = now;
    const count = seen.count;
    seen.count = 0;
    return { shouldLog: true, isFirst: false, count };
  }
  return { shouldLog: false, isFirst: false, count: seen.count };
}

const _rejThrottle = new Map<string, RejectionRecord>();
const _REJ_THROTTLE_MS = 60_000;
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  const stack = reason instanceof Error ? (reason.stack || msg) : msg;
  const key = msg || 'unknown';
  const now = Date.now();
  const decision = recordRejection(_rejThrottle, key, now, _REJ_THROTTLE_MS);
  if (decision.isFirst) {
    bootLog(`UNHANDLED_REJECTION: ${msg}`);
    log.error('Unhandled rejection', stack);
    telemetry.trackException(reason, { kind: 'unhandled_rejection' });
  } else if (decision.shouldLog) {
    log.error('Unhandled rejection (repeating)', `${stack} — ${decision.count}× in the last minute`);
  }
  // Do NOT exit — promise rejections are usually recoverable (network
  // errors, missing optional features). Logging is enough.
});

// Every window carries the preload bridge: none of them may be navigated to
// a web page or open an in-app child window (nav-guard.ts).
installNavigationGuards(app, (url) => shell.openExternal(url), {
  devUrl: process.env.ELECTRON_RENDERER_URL,
  rendererDir: path.join(__dirname, '../renderer'),
}, (kind, target) => {
  // Only the origin: a full address can carry tokens or document text.
  let origin = 'invalid';
  try { origin = new URL(target).origin; } catch { /* keep 'invalid' */ }
  log.warn('Navigation blocked', { kind, origin });
});

app.whenReady().then(async () => {
  bootLog('APP_READY');
  useAccessoryPolicy(); // macOS: Clippy over full-screen apps (window.ts)
  log.info('ClippyAI starting', { version: app.getVersion() });
  log.info('Crash dumps path', app.getPath('crashDumps'));
  telemetry.initTelemetry({ getPlan });

  // Clippy reads his own brain files before doing anything else. The
  // result is cached; the same OrientationResult is what the onboarding
  // window queries via the orient-brain IPC. See src/main/orient.ts for
  // the canonical-truth rationale.
  const { orient } = await import('./orient');
  orient();

  initStartup();
  cleanOldLogs();
  startParakeetDownload(); // Windows + macOS: fetch the speech model in the background (2 min after launch)
  // The removed "Connect an agent" feature kept an access token here: delete it on upgraded installs.
  try { fs.rmSync(path.join(app.getPath('userData'), 'agent-server.json'), { force: true }); } catch { /* best-effort */ }

  // Initialize direct tools (in-process, no server)
  try {
    await initTools();
  } catch (err) {
    log.warn('Tools init failed — desktop automation may be limited', serializeErr(err));
  }
  // A run that was killed with the pointer Clippy-styled left a marker: put the user's own pointer back.
  void taskPointer.restoreStale();

  // v0.21 containment — two boot-time host probes moved to first use:
  //  - clawdcursor (Tier 5 fallback) used to be spawned here at every boot
  //    when found on PATH: a persistent child listening on 127.0.0.1:3847,
  //    a token rotation + icacls in ~/.clawdcursor, and `--accept` passed on
  //    the user's behalf — all before the user asked for anything. It is
  //    now started lazily by ensureClawd() the first time a tool call
  //    actually needs the fallback (see tools.ts).
  //  - the mail-environment probe (3 hidden `powershell -ExecutionPolicy
  //    Bypass` registry/AppX reads) now runs on the first user turn /
  //    first email send instead (brain.ts, tools.ts).

  // v0.15.0 — mcp-chrome probe. Detects whether the user has the mcp-chrome
  // extension running on localhost:12306. When present, browser tools route
  // through the user's REAL signed-in tabs instead of a spawned debug
  // browser. Non-blocking; the extension is optional.
  import('./mcp-chrome').then((m) =>
    m.probeMcpChrome().then((s) => {
      if (s.ready) log.info('mcp-chrome ready — browser tools will use user session');
      else log.info('mcp-chrome not detected — browser tools will use spawned CDP fallback');
    }).catch((err) => log.warn('mcp-chrome probe failed (non-fatal)', err.message)),
  );

  if (isLicensed()) {
    log.info('License found, revalidating...');
    const stillValid = await revalidateIfNeeded();
    if (stillValid) {
      bootLog('LAUNCHING_MAIN');
      launchMainApp();
      // The 24 h check may have been skipped; the plan can still have changed
      // on the server (paid on the web, cancelled). Background, never blocks.
      void refreshPlan();
    } else {
      bootLog('LICENSE_INVALID_ONBOARDING');
      log.warn('License key no longer valid — showing onboarding');
      launchWithOnboarding();
    }
  } else {
    bootLog('NO_LICENSE_ONBOARDING');
    log.info('No valid license — showing onboarding');
    launchWithOnboarding();
  }
  windowsReady = true;
  if (pendingActivateUrl) {
    const url = pendingActivateUrl;
    pendingActivateUrl = null;
    void handleActivateUrl(url);
  }
  bootLog('WHENREADY_COMPLETE');
  telemetry.track('app_start', { licensed: isLicensed(), ...telemetry.startInfo() });
  // Owner-only: prove the exceptions path from a packaged build (docs: telemetry.ts header).
  if (process.argv.includes('--send-test-exception') || process.env.CLIPPY_TEST_EXCEPTION === '1') telemetry.sendTestException();
  telemetry.trackMetric('cold_start_ms', Math.round(process.uptime() * 1000));
});

/**
 * Wire Electron's powerMonitor to Clippy's mode so Clippy sleeps when
 * the OS sleeps (or the screen locks) and wakes when it wakes. Runs once
 * at app launch and is idempotent — `app` is a singleton so re-listeners
 * would just stack up; we only call this from launchMainApp.
 *
 * Behavior:
 *   - Remembers the mode we were in BEFORE the suspend so manual-sleep
 *     state survives a lock/unlock cycle. If you manually put Clippy to
 *     sleep and then lock the screen, unlock does NOT auto-wake him.
 *   - Only restores to 'awake' on resume; never auto-flips from 'sleep'
 *     to 'awake' if the user didn't choose 'awake' themselves.
 *
 * Cross-platform:
 *   macOS    — suspend (sleep/lid), resume, lock-screen, unlock-screen
 *   Windows  — suspend, resume, lock-screen, unlock-screen
 *   Linux    — suspend, resume (lock-screen support varies by DE)
 */
let _powerMonitorWired = false;
let _power: PowerState = { autoSlept: false, locked: false };

function wirePowerMonitor(brainRef: Brain, mw: BrowserWindow): void {
  if (_powerMonitorWired) return;
  _powerMonitorWired = true;

  // The OS's own answer, for a lock no event announced (Clippy started in a
  // locked session; a resume that lands on the lock screen).
  const systemLocked = (): boolean => {
    try { return powerMonitor.getSystemIdleState(1) === 'locked'; } catch { return false; }
  };

  const onPower = (trigger: PowerTrigger): void => {
    const d = decidePower(_power, trigger, brainRef.getMode() === 'sleep', systemLocked());
    _power = d.state;
    const sleepSide = isSleepTrigger(trigger);
    if (d.action === 'none') {
      // The watchdog asks every few seconds; only real events are worth a line.
      if (trigger !== 'activity-watchdog') log.info(sleepSide ? 'PowerMonitor.suspend_noop' : 'PowerMonitor.resume_noop', { trigger, reason: d.reason });
      return;
    }
    log.info(d.action === 'sleep' ? 'PowerMonitor.suspend → sleep' : 'PowerMonitor.resume → awake', { trigger });
    const mode = d.action === 'sleep' ? 'sleep' : 'awake';
    brainRef.setMode(mode);
    if (!mw.isDestroyed()) mw.webContents.send('mode-change', mode);
  };

  powerMonitor.on('suspend', () => onPower('suspend'));
  powerMonitor.on('resume', () => onPower('resume'));
  powerMonitor.on('lock-screen', () => onPower('lock-screen'));
  powerMonitor.on('unlock-screen', () => onPower('unlock-screen'));
  // Started while the screen is locked (Windows restarts apps before the
  // sign-in after an update): no lock-screen event will come for this lock.
  if (systemLocked()) onPower('started-locked');

  // Wake-on-activity watchdog. macOS can fire a spurious `suspend` with NO
  // matching `resume` (observed: resume → suspend 1.4s later → stuck asleep
  // 51 min while the user kept working). Since wake otherwise only happens on
  // an OS resume/unlock, Clippy gets stranded asleep — and an asleep Clippy
  // stops following windows ("can't switch between windows"). Safety net: if we
  // auto-slept (_power.autoSlept) but the user is clearly active
  // (low system idle), wake back up. Only ever undoes OUR auto-sleep; a real
  // system sleep suspends this process so the timer doesn't run.
  const WAKE_WATCHDOG_MS = 4000;
  const WAKE_ON_ACTIVITY_IDLE_SEC = 3;
  setInterval(() => {
    try {
      if (brainRef.getMode() !== 'sleep') return;
      if (!_power.autoSlept) return; // honor manual/real sleeps
      // Activity at the lock screen is the password being typed: onPower
      // keeps him asleep until the unlock.
      if (powerMonitor.getSystemIdleTime() <= WAKE_ON_ACTIVITY_IDLE_SEC) {
        onPower('activity-watchdog');
      }
    } catch { /* non-fatal */ }
  }, WAKE_WATCHDOG_MS);
  // 'shutdown' fires on Linux/macOS when the OS is about to shut down.
  // We can't block it; just log so we know why the next session looks
  // like a fresh start.
  powerMonitor.on('shutdown', () => log.info('PowerMonitor.shutdown', { pid: process.pid }));

  log.info('PowerMonitor wired', { platform: process.platform });
}

/**
 * v0.23 — closing the window (Alt+F4 / red X) puts Clippy to sleep instead of
 * leaving him hidden-but-awake (plan §1.5). window.ts already prevents the
 * close and hides; this listener runs after it and flips the mode so the
 * next summon-hotkey press wakes him in one go.
 */
function wireCloseToSleep(brainRef: Brain, mw: BrowserWindow): void {
  mw.on('close', () => {
    if (quitState.isQuitting()) return;
    if (brainRef.getMode() === 'sleep') return;
    log.info('Window.close → sleep');
    brainRef.setMode('sleep');
    if (!mw.isDestroyed()) mw.webContents.send('mode-change', 'sleep');
  });
}

/** macOS can order his window out on its own while he is awake (mac-reshow.ts). */
function wireMacReshow(brainRef: Brain, mw: BrowserWindow): void {
  mw.on('hide', createMacReshow({
    platform: process.platform,
    isQuitting: () => quitState.isQuitting(),
    isAwake: () => brainRef.getMode() === 'awake',
    appHidden: () => app.isHidden(),
    showInactive: () => { if (!mw.isDestroyed()) mw.showInactive(); },
    now: () => Date.now(),
    later: (fn, ms) => { setTimeout(fn, ms); },
    log: (msg, data) => log.info(msg, data),
  }));
}

/** Something besides a brain task is in use: setup/Settings open, a game, an approval prompt. */
function isBusyElsewhere(): boolean {
  return !!getOnboardingWindow() || !!getSettingsWindow()
    || gamesMod.isActive()
    || approvalMod.hasPendingApproval()
    || isBubbleBusy(); // half-typed text, open chat panel, or a prompt waiting for an answer
}

/**
 * Clippy Dispatch (phone → PC). The phone's task takes the same path as a
 * typed message; On / Off / Stop are the tray's "Wake Up", the right-click
 * menu's "Sleep" and the Stop button. Every mode change, whatever caused it,
 * reaches the phone (and the tray menu) through brain.onModeChange.
 */
function wireDispatch(brainRef: Brain, mw: BrowserWindow): void {
  const setMode = (mode: 'awake' | 'sleep'): void => {
    if (brainRef.getMode() === mode) return;
    brainRef.setMode(mode);
    if (!mw.isDestroyed()) mw.webContents.send('mode-change', mode);
  };
  brainRef.onModeChange = () => { dispatchMod.modeChanged(); refreshTrayTooltip(); };
  approvalMod.watchApprovals(dispatchMod.approvalEvent);
  dispatchMod.initDispatch({
    mode: () => brainRef.getMode(),
    wake: () => {
      if (mw.isDestroyed()) return;
      if (!mw.isVisible()) mw.show();
      setMode('awake');
    },
    sleep: () => setMode('sleep'),
    stop: () => { brainRef.stopTask(); },
    run: (text) => runUserMessage(brainRef, mw, text),
    resolveApproval: approvalMod.resolveApproval,
    track: (name) => telemetry.track(name),
    usable: () => !getOnboardingWindow(),
    licenseKey: getLicenseKey,
    notify: (status) => {
      const s = getSettingsWindow();
      if (s && !s.isDestroyed()) s.webContents.send('dispatch:changed', status);
    },
  });
}

function launchMainApp(): void {
  const resume = consumeUpdateResume(); // silent relaunch after an idle install
  mainWindow = createWindow();
  brain = new Brain(mainWindow);
  registerIpcHandlers(brain, mainWindow);
  setupTray(mainWindow, brain);
  registerHotkey(mainWindow, brain);
  wireCloseToSleep(brain, mainWindow);
  wireMacReshow(brain, mainWindow);
  wireDispatch(brain, mainWindow);
  initLive(brain, mainWindow);

  // v0.16.0 — start the cursor position pump at 1Hz so Clippy can glance
  // toward the user's cursor. Renderer's cursor-look logic throttles
  // glances to one per 8s. Bumps to 30Hz briefly during play-tag mode
  // via the play-tag IPC handlers in ipc.ts.
  import('./window').then((w) => {
    if (mainWindow) w.startCursorPoll(mainWindow);
  });

  // v0.19.0 — inject window reference into follow-me module so subsequent
  // callers (tools, IPC) don't need to pass it explicitly.
  import('./follow-me').then((fm) => {
    if (mainWindow) fm.setMainWindow(mainWindow);
    // Saved Follow Mode sliders (Settings → Brain) apply from the first start.
    fm.setOptions({
      offsetX: brainSettingsStore.get('followOffsetX'),
      offsetY: brainSettingsStore.get('followOffsetY'),
      easing: brainSettingsStore.get('followEasing'),
    });
  }).catch((err: Error) => log.warn('follow-me module load failed (non-fatal)', err.message));
  // v0.21 — local mini-games: inject the window + register their IPC.
  gamesMod.setMainWindow(mainWindow);

  // v0.20.0-alpha.11 — start the focused-window follow loop. Polls the
  // active-window API at 1Hz and glides Clippy to the bottom-right corner
  // of whatever window is in front, so he doesn't seem "stuck" when the
  // user switches Spaces / monitors / apps. Respects a 30s cooldown after
  // any manual drag and skips during in-flight tool calls.
  try {
    const enabled = brainSettingsStore.get('windowFollowEnabled');
    if (enabled !== false) {
      windowFollowMod.startWindowFollow(mainWindow, brain);
    } else {
      log.info('WindowFollow disabled in settings, skipping start');
    }
  } catch (err) {
    log.warn('WindowFollow start failed (non-fatal)', serializeErr(err));
  }

  brain.setMode('awake');
  mainWindow.webContents.send('mode-change', 'awake');
  if (resume?.asleep) {
    // Idle-install relaunch: back to the state the user left him in.
    brain.setMode('sleep');
    mainWindow.webContents.send('mode-change', 'sleep');
  }

  // v0.20.0-alpha.7 — follow the OS power state. When the system suspends
  // (lid close, low battery, manual sleep) or locks the screen, Clippy goes
  // to sleep too — no proactive ticks, no in-flight tool fire, no animation.
  // On resume/unlock we restore whatever mode we were in BEFORE the suspend.
  // If the user had manually put Clippy to sleep before locking, unlock
  // does NOT silently wake it. powerMonitor works cross-platform (mac/
  // win32/linux); each event maps to whatever signal the OS surfaces:
  //   - mac: suspend = sleep / hibernate, lock-screen = TouchID lock
  //   - win32: suspend = sleep, lock-screen = Win+L
  //   - linux: suspend = systemd sleep, lock-screen = X/Wayland session-lock
  wirePowerMonitor(brain, mainWindow);

  initUpdater(mainWindow);
  setTimeout(() => checkForUpdates(), 10_000);
  startPeriodicUpdateChecks(); // re-check every 24h in case app stays running
  startIdleInstall(() => brain?.isBusy() ?? false, isBusyElsewhere, () => brain?.getMode() === 'sleep'); // idle 10 min + nothing in use: install and relaunch

  // v0.16.1 — time-based liveliness pings (morning greet, stretch reminder,
  // wrap-up tip). Setinterval-based, gated on brain.getMode() === 'awake'
  // and once-per-day for daily events. See src/main/scheduler.ts.
  startScheduler(mainWindow, brain);

  // clawdcursor is every plan's hands: start it a few seconds after launch (off the boot path),
  // so the first click of the day does not wait for a cold start.
  setTimeout(() => {
    try { prewarmClawd(); } catch (err) { log.warn('clawdcursor prewarm failed', serializeErr(err)); }
  }, 5000).unref?.();

  // v0.22 — once after a minor update: what's new (whats-new.ts).
  checkWhatsNew(isProfileSetUp());

  if (!resume && !isProfileSetUp() && claimNamePrompt()) {
    // Existing users without a saved name: asked once, never again. (New users
    // get the greeting + chips after setup instead, see ipc.ts.)
    setTimeout(() => {
      // D9: log direct webContents.send so the audit trail matches what
      // the user actually saw on screen.
      const text = t(uiLang(), 'name.ask.existing');
      log.info('Clippy.say', { text, animation: 'Wave', trigger: 'name_prompt' });
      brain?.beginNameQuestion(); // the next message is checked as a name (first-run.ts)
      mainWindow?.webContents.send('clippy-speak', { text, animate: 'Wave' });
    }, 3000);
  }

  log.info('ClippyAI ready');
}

function launchWithOnboarding(): void {
  mainWindow = createWindow();
  mainWindow.hide();
  brain = new Brain(mainWindow);
  registerIpcHandlers(brain, mainWindow);
  setupTray(mainWindow, brain);
  registerHotkey(mainWindow, brain);
  wireCloseToSleep(brain, mainWindow);
  wireMacReshow(brain, mainWindow);
  wireDispatch(brain, mainWindow);
  initLive(brain, mainWindow);
  gamesMod.setMainWindow(mainWindow);

  // Wire updater here too — unlicensed users are the MOST likely to be on
  // a stale version (they may have installed once long ago, never paid,
  // and never relaunched). Without this, they could never auto-update.
  initUpdater(mainWindow);
  setTimeout(() => checkForUpdates(), 10_000);
  startPeriodicUpdateChecks();
  startIdleInstall(() => brain?.isBusy() ?? false, isBusyElsewhere);

  createOnboardingWindow();
  telemetry.track('onboarding_step', { step: 'opened' });
  log.info('Onboarding window opened, waiting for license entry');
}

// Mark a genuine quit IN PROGRESS before any window gets its `close` event, so
// the main window's hide-to-tray close handler lets the app actually exit.
// Covers tray Quit, menu "Quit ClippyAI", Cmd+Q, and quitAndInstall (which all
// route through app.quit() → before-quit). Without this the window blocks the
// quit and the only way out is Force Quit (and updates hang). See quit-state.ts.
app.on('before-quit', () => quitState.setQuitting());
app.on('before-quit', (e) => telemetry.onBeforeQuit(e, () => app.quit()));

// Any renderer (bubble, overlay, settings, onboarding) or helper process died.
app.on('render-process-gone', (_e, wc, details) => telemetry.trackRendererGone(wc, details));
app.on('child-process-gone', (_e, d) => { if (d.reason !== 'clean-exit') telemetry.track('child_process_gone', { type: d.type, reason: d.reason, exit_code: d.exitCode }); });

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  stopScheduler();
  dispatchMod.shutdownDispatch();
  // v0.20.0-alpha.11 — stop the focused-window follow loop. Cheap (just a
  // clearInterval) but keeps the process exit clean.
  try {
    windowFollowMod.stopWindowFollow();
  } catch { /* non-fatal */ }
  // Stop clawdcursor first — the close is async, so this starts it and
  // returns immediately. clawdcursor exits when its stdin closes; if it's
  // slow, the 2s graces + SIGTERM / SIGKILL run in the background while we
  // proceed.
  import('./clawd-fallback')
    .then((m) => m.stopClawd())
    .catch((err) => log.warn('clawdcursor stop failed', serializeErr(err)));
  taskPointer.restoreNow();
  cleanupTools();
  log.info('ClippyAI shutting down');
});

app.on('window-all-closed', () => {
  // Stay alive in system tray
});
