import { carryOrigin } from './bubble-origin';
import { uiLang } from './lang';
import * as telemetry from './telemetry';
import { elapsedBucket } from './telemetry';
import { OnboardingTracker, type OnboardingStep } from './onboarding-track';
import { app, BrowserWindow, screen, ipcMain, Rectangle, Display } from 'electron';
import path from 'path';
import { createLogger } from './logger';
// v0.20.0-alpha.12 — static import (no cycle: window-follow only imports
// Brain type + electron; the agent's "lazy require avoids cycle" comment
// was a false alarm and that lazy require got tree-shaken in alpha.11).
import * as windowFollowMod from './window-follow';
import * as quitState from './quit-state';
import { clampRectToDisplay, clampMoveToDisplay, rectNeedsClamp } from './window-geometry';
import { appIconPath } from './app-icon';
import { isRideLocked, applyIgnoreMouse } from './ride-lock';

const log = createLogger('Window');

// v0.22 — set when the main renderer was reloaded after a crash/freeze; the
// fresh renderer takes it once it's ready (its listeners register only after
// the sprite loads, so a message pushed at did-finish-load would be lost).
let recoveredPending = false;
export function takeRecovered(): boolean {
  const r = recoveredPending;
  recoveredPending = false;
  return r;
}

let settingsWindow: BrowserWindow | null = null;
let onboardingWindow: BrowserWindow | null = null;
let onboardingTracker: OnboardingTracker | null = null;

/** Setup screen step reached (from the renderer or main). Sent once per step. */
export function noteOnboardingStep(step: OnboardingStep): void {
  if (!onboardingTracker) return;
  if (onboardingTracker.note(step, Date.now())) telemetry.track('onboarding_step', { step });
}

// Small window sized to Clippy sprite — expands when bubble shows.
//
// v0.19.0 PR-2.1 — three target sizes to match the new adaptive bubble
// states (compact / standard / expanded). Pre-fix the window had only
// two sizes (140×110 collapsed, 320×380 expanded), but bubble v2's
// natural sizes (compact 280, standard 340, expanded 480) overflow
// the 320-wide expanded window — the left edge of the bubble's text
// was being clipped because Electron clips renderer content to window
// bounds. Each tier here is the bubble's natural width plus padding
// for Clippy's sprite footprint.
const CLIPPY_WIDTH = 140;
const CLIPPY_HEIGHT = 110;
const BUBBLE_COMPACT_WIDTH = 340;
const BUBBLE_COMPACT_HEIGHT = 200;
const BUBBLE_STANDARD_WIDTH = 380;
const BUBBLE_STANDARD_HEIGHT = 420;
// Expanded: the 490×610 panel sits ABOVE the sprite like standard mode (style.css
// `.bubble[data-state="expanded"]`: bottom 104px, 5px top/right inset), tail
// pointing down at Clippy, who stands below its bottom-right. The window is the
// old 500×620 plus the 99px sprite strip. The transparent strip left of Clippy
// is click-through (renderer toggles 'window-ignore-mouse').
const BUBBLE_EXPANDED_WIDTH = 500;
const EXPANDED_SPRITE_STRIP = 99;
const BUBBLE_EXPANDED_HEIGHT = 620 + EXPANDED_SPRITE_STRIP;
// Smallest expanded window (panel ≈ 250px) used when Clippy sits near the top
// of the display; below this we fall back to the old clamp-and-shift.
const BUBBLE_EXPANDED_MIN_HEIGHT = 360;
// Legacy aliases — kept so existing call sites that expect the old
// "expanded" semantic (= standard in the new vocabulary) still work.
const EXPANDED_WIDTH = BUBBLE_STANDARD_WIDTH;
const EXPANDED_HEIGHT = BUBBLE_STANDARD_HEIGHT;

type BubbleSizeState = 'collapsed' | 'compact' | 'standard' | 'expanded';

function dimsFor(state: BubbleSizeState): { width: number; height: number } {
  switch (state) {
    case 'collapsed': return { width: CLIPPY_WIDTH, height: CLIPPY_HEIGHT };
    case 'compact':   return { width: BUBBLE_COMPACT_WIDTH,  height: BUBBLE_COMPACT_HEIGHT  };
    case 'standard':  return { width: BUBBLE_STANDARD_WIDTH, height: BUBBLE_STANDARD_HEIGHT };
    case 'expanded':  return { width: BUBBLE_EXPANDED_WIDTH, height: BUBBLE_EXPANDED_HEIGHT };
  }
}

// ── v0.20.0-alpha.14 — anchor-aware bubble geometry ────────────────────
//
// Pre-fix the window grew by always shifting up + left, assuming Clippy
// lives in the screen's bottom-right corner. But the window is freely
// draggable AND window-follow.ts repositions it under whatever window the
// user hovers — so on the left/top edge or a second display the expanded
// bubble fell off-screen, the y=0 clamp pinned the top edge while the
// bubble CSS still drew below, and the collapse offset (recomputed from
// live size) drifted whenever a setBounds had been clamped, so Clippy
// "walked" across the screen over repeated show/hide.
//
// New model — Clippy's sprite is pinned to the window's BOTTOM-RIGHT
// corner (see #clippy-container in style.css). That sprite corner is the
// invariant we preserve across every resize:
//
//   anchor = (x + w, y + h)   // bottom-right of the window = Clippy
//
// On resize we keep `anchor` fixed and grow the bubble AWAY from it
// (up + left) by default, then clamp the resulting rect into the work
// area of the display the window actually sits on. If the grown rect
// can't fit above the anchor (Clippy near the top edge), we flip it to
// grow downward and tell the renderer so the tail flips too. The exact
// pre-expand origin is stored so collapse restores it verbatim rather
// than re-deriving it from a possibly-clamped size.

/** Which vertical side of Clippy the bubble body occupies. */
type BubbleSide = 'above' | 'below';

// clampRectToDisplay lives in window-geometry.ts (v0.23 — pure, unit-tested).

/** The display the window's center currently sits on. */
function displayForWindow(win: BrowserWindow): Display {
  const [x, y] = win.getPosition();
  const [w, h] = win.getSize();
  return screen.getDisplayNearestPoint({ x: Math.round(x + w / 2), y: Math.round(y + h / 2) });
}

/**
 * macOS: alwaysOnTop('screen-saver') does not cross Spaces, so when the agent
 * opens an app that lives in its own native full-screen Space, Clippy stayed
 * behind on the old desktop. Join every Space, including full-screen ones.
 *
 * Only an accessory (UIElement) app may join another app's full-screen Space, so
 * on macOS Clippy runs as one (useAccessoryPolicy): no Dock icon, no Cmd+Tab
 * entry, no visible menu bar; the menu-bar Tray is how he is reached. With a
 * Dock icon he vanished whenever the frontmost app was full screen.
 * skipTransformProcessType: the policy is already set, and letting Electron
 * transform the process itself on each call would flip it and flash.
 */
/** macOS: see pinToAllSpaces. Call once after `ready`, before the first window. */
export function useAccessoryPolicy(): void {
  // Electron's default application menu stays set (we never replace it): with no
  // visible menu bar, Cmd+C/V/X/A/Z in our inputs still route through its Edit
  // roles. Verify on a Mac.
  if (process.platform === 'darwin') app.setActivationPolicy('accessory');
}

/**
 * macOS: an accessory app's windows can open behind the frontmost app. Only for
 * windows the user asked for; Clippy and his cards are already on top.
 */
export function focusForUser(): void {
  if (process.platform === 'darwin') app.focus({ steal: true });
}

export function pinToAllSpaces(win: BrowserWindow): void {
  if (process.platform !== 'darwin') return;
  try {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  } catch (err) {
    log.warn('setVisibleOnAllWorkspaces failed (non-fatal)', { err: err instanceof Error ? err.message : String(err) });
  }
}

export function createWindow(): BrowserWindow {
  const { width: screenW, height: screenH } = screen.getPrimaryDisplay().workAreaSize;

  // Position above the taskbar with safe margin
  const xPos = Math.max(0, screenW - CLIPPY_WIDTH - 10);
  const yPos = Math.max(0, screenH - CLIPPY_HEIGHT - 10);

  log.debug('Screen geometry', { screenW, screenH, xPos, yPos, width: CLIPPY_WIDTH, height: CLIPPY_HEIGHT });

  const iconPath = appIconPath();

  const win = new BrowserWindow({
    width: CLIPPY_WIDTH,
    height: CLIPPY_HEIGHT,
    x: xPos,
    y: yPos,
    icon: iconPath,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    // macOS only: by default AppKit keeps a window's top below the menu bar, so a
    // task-cursor flight to a point near the top of the screen was clamped, read
    // as a user drag and taken as his new home. Frameless + this = placed where
    // asked, as on Windows. Bubble resizes clamp themselves (clampRectToDisplay).
    enableLargerThanScreen: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  pinToAllSpaces(win);
  // NO click-through — window always receives mouse events
  // Window is small enough that it only covers Clippy
  win.setIgnoreMouseEvents(false);

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  // v0.22 — crash/freeze recovery. The renderer IS Clippy (sprite, bubble,
  // composer): if it dies or hangs, the user is left with a blank or frozen
  // window. Reload it — at most 3 times a minute, so a crash loop can't spin
  // — and flag it for the fresh renderer, so Clippy says so and offers a report.
  const recoveries: number[] = [];
  let hangTimer: ReturnType<typeof setTimeout> | null = null;
  const recover = (why: string) => {
    const now = Date.now();
    while (recoveries.length && now - recoveries[0] > 60_000) recoveries.shift();
    if (recoveries.length >= 3) { log.error('Renderer recovery gave up', { why }); return; }
    recoveries.push(now);
    log.warn('Renderer recovery: reloading', { why, attempt: recoveries.length });
    recoveredPending = true;
    win.webContents.reload();
  };
  win.webContents.on('render-process-gone', (_e, details) => {
    log.error('Renderer gone', { reason: details.reason, exitCode: details.exitCode });
    if (details.reason !== 'clean-exit' && !win.isDestroyed()) recover(details.reason);
  });
  // A hung renderer gets 15 s to come back, then is killed — which lands in
  // render-process-gone above and reloads.
  win.on('unresponsive', () => {
    log.warn('Renderer unresponsive');
    if (!hangTimer) {
      hangTimer = setTimeout(() => {
        hangTimer = null;
        if (!win.isDestroyed()) win.webContents.forcefullyCrashRenderer();
      }, 15_000);
    }
  });
  win.on('responsive', () => {
    if (hangTimer) { clearTimeout(hangTimer); hangTimer = null; log.info('Renderer responsive again'); }
  });

  // A reload (crash recovery, HMR) must never inherit a click-through window.
  win.webContents.on('did-start-loading', () => { if (!win.isDestroyed()) win.setIgnoreMouseEvents(false); });
  win.webContents.on('did-finish-load', () => {
    log.debug('Renderer loaded');
  });

  // v0.19.0 PR-2.1 / v0.20.0-alpha.14 — bubble-state-aware window sizing.
  //
  // The bubble can be in four visual modes; each needs a different window
  // dimension to render without clipping. We preserve Clippy's sprite
  // corner (the window's bottom-right) across every resize and grow the
  // bubble away from it, anchor/quadrant-aware (see the geometry comment
  // above clampRectToDisplay). Tracked state lives here, not in the
  // renderer, because bubble.ts may fire setState() faster than the resize
  // animation; main is the source of truth for "what size are we at now."
  let currentSize: BubbleSizeState = 'collapsed';
  // Exact pre-expand origin (top-left of the collapsed sprite window).
  // Captured the first time we leave 'collapsed' and restored verbatim on
  // the way back, so a clamped intermediate setBounds can't make Clippy
  // drift across the screen over repeated show/hide.
  let collapsedOrigin: { x: number; y: number } | null = null;
  // Where the window was right after the last resize. If it has moved since
  // (a drag, "Center on Screen", follow mode), collapsedOrigin moves with it;
  // otherwise closing the bubble put Clippy back where he was before the drag.
  let placedAt: { x: number; y: number } | null = null;
  const notePlaced = (): void => { const [px, py] = win.getPosition(); placedAt = { x: px, y: py }; };
  // Which side the bubble body last rendered on, so we only message the
  // renderer when it actually flips.
  let currentSide: BubbleSide = 'above';
  // The size the window was last given. A drag re-applies it on every step:
  // at a fractional display scale (225%) setPosition, and getSize + setBounds,
  // grew the window by about a pixel per step, which pushed Clippy (pinned to
  // the bottom-right corner) away from the cursor and back down from the top.
  let sizeNow = { width: CLIPPY_WIDTH, height: CLIPPY_HEIGHT };
  // Where the last move put the window. At a fractional scale getPosition
  // reads most positions back one pixel lower, so steps taken from the
  // read-back doubled every small move up or left and lost every small move
  // down or right. The next step starts from this instead, unless something
  // else has moved the window since.
  let movedTo: { x: number; y: number } | null = null;

  function resizeTo(state: BubbleSizeState): void {
    if (win.isDestroyed()) return;
    // Click-through only ever applies to the expanded window; reset it on every other size.
    // While he rides the pointer it stays click-through whatever the size (ride-lock.ts).
    if (isRideLocked() || state !== 'expanded') applyIgnoreMouse(win, false);
    if (state === currentSize) return; // idempotent
    const dims = dimsFor(state);
    const newW = dims.width;
    let newH = dims.height;
    const [x, y] = win.getPosition();
    const [oldW, oldH] = win.getSize();
    const display = displayForWindow(win);
    collapsedOrigin = carryOrigin(collapsedOrigin, placedAt, { x, y });

    if (state === 'collapsed') {
      // Restore the stored pre-expand origin verbatim. Falling back to the
      // bottom-right-preserving math only if we somehow never captured one
      // (e.g. first call is a collapse). Clamp so a display change while
      // expanded can't leave the sprite off-screen.
      const anchorRight = x + oldW;
      const anchorBottom = y + oldH;
      const origin = collapsedOrigin ?? { x: anchorRight - newW, y: anchorBottom - newH };
      const rect = clampRectToDisplay({ x: origin.x, y: origin.y, width: newW, height: newH }, display);
      log.debug('Bubble window collapse', { to: state, restored: origin, rect });
      win.setBounds(rect);
      sizeNow = { width: rect.width, height: rect.height };
      collapsedOrigin = null;
      placedAt = null;
      currentSize = state;
      setBubbleSide(win, 'above'); // collapsed sprite has no tail; reset for next open
      return;
    }

    // Growing (or moving between visible sizes). Capture the origin the
    // first time we leave 'collapsed' so collapse can restore it.
    if (currentSize === 'collapsed') collapsedOrigin = { x, y };

    // Preserve Clippy's sprite corner = the window's bottom-right.
    const anchorRight = x + oldW;
    const anchorBottom = y + oldH;
    let newX = anchorRight - newW;
    let newY = anchorBottom - newH; // grow upward by default
    let side: BubbleSide = 'above';

    const wa = display.workArea;
    if (state === 'expanded') {
      // Never push Clippy: shrink the window (hence the panel, which is
      // 100vh-based) to the room above him, down to a minimum, instead of
      // letting the clamp shift the whole window down.
      newH = Math.min(newH, wa.height, Math.max(anchorBottom - wa.y, BUBBLE_EXPANDED_MIN_HEIGHT));
      newY = anchorBottom - newH;
    }

    // If growing upward would clip the top of the work area, flip and grow
    // downward from Clippy's top edge instead (tail points up). Not for
    // expanded: Clippy is pinned to the window's bottom-right there.
    if (state !== 'expanded' && newY < wa.y && anchorBottom - oldH + newH <= wa.y + wa.height) {
      newY = anchorBottom - oldH; // keep Clippy's top edge, extend below
      side = 'below';
    }

    const rect = clampRectToDisplay({ x: newX, y: newY, width: newW, height: newH }, display);
    log.debug('Bubble window resize', { from: currentSize, to: state, oldSize: [oldW, oldH], newSize: [newW, newH], side, rect });
    win.setBounds(rect);
    sizeNow = { width: rect.width, height: rect.height };
    notePlaced();
    currentSize = state;
    setBubbleSide(win, side);
  }

  // Tell the renderer which side the bubble body sits on so it can flip the
  // tail (.bubble--below). Only emits on an actual change.
  function setBubbleSide(w: BrowserWindow, side: BubbleSide): void {
    if (side === currentSide) return;
    currentSide = side;
    if (!w.isDestroyed()) w.webContents.send('bubble-side', side);
  }

  // v0.19.0 PR-2.1 — preferred IPC: renderer-driven resize keyed by
  // bubble state. The renderer calls this every time setState() runs.
  ipcMain.on('bubble-window-size', (_event, state: BubbleSizeState) => {
    if (state !== 'collapsed' && state !== 'compact' && state !== 'standard' && state !== 'expanded') {
      log.warn('bubble-window-size: bad state, ignoring', { state });
      return;
    }
    resizeTo(state);
  });

  // Click-through for the expanded window's transparent strip: the renderer
  // asks to ignore the mouse while the pointer is over neither the panel nor
  // Clippy (forwarded mouse-moves still reach it, so it can turn this back off).
  ipcMain.on('window-ignore-mouse', (event, ignore: unknown) => {
    if (win.isDestroyed() || event.sender !== win.webContents) return;
    applyIgnoreMouse(win, ignore === true && currentSize === 'expanded');
  });

  // Legacy IPC channels — kept for backward compatibility with callers
  // that haven't migrated to the state-keyed channel yet.
  // bubble.show() sends this on every show, including right after setState('expanded');
  // it must not shrink an expanded window back to standard (it did, ~10 ms after every expand).
  ipcMain.on('expand-window', () => { if (currentSize !== 'expanded') resizeTo('standard'); });
  ipcMain.on('collapse-window', () => resizeTo('collapsed'));

  // Window drag movement — with bounds checking
  ipcMain.on('move-window', (_event, deltaX: number, deltaY: number, held?: boolean) => {
    if (win.isDestroyed()) return;
    const [readX, readY] = win.getPosition();
    const near = movedTo !== null && Math.abs(movedTo.x - readX) <= 1 && Math.abs(movedTo.y - readY) <= 1;
    const { x, y } = near && movedTo ? movedTo : { x: readX, y: readY };
    const { width: w, height: h } = sizeNow;
    // v0.20.0-alpha.14 — clamp against the display the window is on, not
    // the primary display, so drags across a multi-monitor setup don't get
    // yanked back. Keep at least half the window on screen horizontally and
    // never let the top edge leave the work area.
    const target = { x: x + deltaX, y: y + deltaY, width: w, height: h };
    // While the user holds Clippy, the display is the one the cursor is on:
    // the window's centre cannot cross a top edge (see clampMoveToDisplay),
    // so a monitor above was unreachable. Other moves (inertia, play-tag)
    // stay on the display the window is on.
    const display = held === true
      ? screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      : screen.getDisplayNearestPoint({ x: Math.round(target.x + w / 2), y: Math.round(target.y + h / 2) });
    const pos = clampMoveToDisplay(target, display);
    win.setBounds({ x: pos.x, y: pos.y, width: w, height: h });
    movedTo = pos;
    // The user is repositioning the sprite — its pre-expand origin is now
    // wherever they dropped it, so forget any stored collapse origin.
    if (currentSize === 'collapsed') collapsedOrigin = null;
    // v0.20.0-alpha.12 — bump the manual-move cooldown so the focused-
    // window follower respects the user's placement for the next 30s.
    // Static import below (no cycle — window-follow only imports brain
    // type + electron; not from window.ts) — prevents the Rollup tree-
    // shake that bit alpha.11. See memory: feedback-clippy-bundle-anchors.
    windowFollowMod.noteManualMove();
  });

  win.on('close', (e) => {
    // Hide-to-tray on the window's red-X (always-on assistant) — BUT never
    // block a genuine quit (tray/menu Quit, Cmd+Q, or the auto-updater's
    // quitAndInstall). Without this escape the app could only be Force-Quit
    // and updates hung forever waiting for a quit that the window refused.
    if (quitState.isQuitting()) return;
    e.preventDefault();
    // Mac 0.24.21: Clippy hid himself seconds after showing; this says whether a close did it.
    log.info('Window.close → hide', { bounds: win.getBounds(), focused: win.isFocused() });
    win.hide();
  });

  // Clippy sometimes vanished from screen while Electron still called the
  // window visible (2026-11-28). Log every state change so the next report
  // shows whether he was hidden, minimized or just not drawn.
  for (const ev of ['show', 'hide', 'minimize', 'restore'] as const) {
    win.on(ev as 'show', () => {
      if (!win.isDestroyed()) log.info(`Window.${ev}`, { bounds: win.getBounds() });
    });
  }

  // v0.23 — keep Clippy on a live display (plan §1.5). Unplugging the monitor
  // he sat on, or a DPI / resolution change, used to leave him off-screen
  // with tray → Center on Screen as the only rescue.
  const keepOnLiveDisplay = (): void => {
    if (win.isDestroyed()) return;
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    if (!rectNeedsClamp(bounds, display)) return;
    const clamped = clampRectToDisplay(bounds, display);
    log.info('Display changed — clamping Clippy into work area', { from: bounds, to: clamped, display: display.id });
    win.setBounds(clamped);
  };
  screen.on('display-removed', keepOnLiveDisplay);
  screen.on('display-metrics-changed', keepOnLiveDisplay);
  win.on('closed', () => {
    screen.removeListener('display-removed', keepOnLiveDisplay);
    screen.removeListener('display-metrics-changed', keepOnLiveDisplay);
  });

  mainBubbleWindow = win;
  return win;
}

/**
 * v0.20.0 — the main Clippy bubble window, captured in createWindow(). Lets
 * non-index modules (e.g. the play_animation tool) signal the sprite renderer
 * without threading the ref through every call site.
 */
let mainBubbleWindow: BrowserWindow | null = null;
export function getMainWindow(): BrowserWindow | null {
  return mainBubbleWindow && !mainBubbleWindow.isDestroyed() ? mainBubbleWindow : null;
}

// v0.16.0 — cursor position pump. Sends {cx, cy, mx, my} to renderer so
// Clippy can glance toward the cursor (cursor-look) and chase it (play-tag).
// Default: 1Hz (cursor-look only). startPlayTag() bumps to 30Hz briefly,
// stopPlayTag() returns to 1Hz. Cleaned up on win.destroy.
let cursorPollInterval: NodeJS.Timeout | null = null;
let cursorPollHzMs = 1000;

function tickCursor(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  try {
    const cursor = screen.getCursorScreenPoint();
    const [wx, wy] = win.getPosition();
    const [ww, wh] = win.getSize();
    win.webContents.send('cursor-pos', {
      cx: wx + ww / 2,
      cy: wy + wh / 2,
      mx: cursor.x,
      my: cursor.y,
    });
  } catch { /* screen API can fail during display change — non-fatal */ }
}

export function startCursorPoll(win: BrowserWindow): void {
  stopCursorPoll();
  cursorPollInterval = setInterval(() => tickCursor(win), cursorPollHzMs);
}

export function stopCursorPoll(): void {
  if (cursorPollInterval) { clearInterval(cursorPollInterval); cursorPollInterval = null; }
}

export function setCursorPollHz(win: BrowserWindow, hz: number): void {
  cursorPollHzMs = Math.max(33, Math.round(1000 / hz));
  if (cursorPollInterval) startCursorPoll(win); // restart with new rate
}

export function setClickThrough(win: BrowserWindow, enabled: boolean): void {
  // No-op on Windows — we don't use click-through anymore
}

export function createSettingsWindow(): BrowserWindow {
  focusForUser();
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    if (settingsWindow.isMinimized()) settingsWindow.restore(); // no Dock icon to restore it from
    settingsWindow.focus();
    return settingsWindow;
  }

  settingsWindow = new BrowserWindow({
    // v0.20.0-alpha.10 — was 480×600 from the v0.12 era when the nav was
    // 140 px and the layout was a simple form list. The v2 redesign widened
    // the nav to 200 px and switched to card + row + value-chip rows, which
    // need ~520 px of content width to render without right-edge clipping.
    // 760×680 is the standard Settings size used by Linear/Vercel/Raycast
    // and gives generous room for the cards without going full-window.
    // 820 matches the settings stylesheet's intended width (the v2 redesign
    // grew the CSS body to 820 but left this at 760, clipping the right edge
    // of the cards). Body is now 100vw/100vh so any resize stays correct.
    width: 820,
    height: 680,
    icon: appIconPath(),
    resizable: true,
    minWidth: 640,
    minHeight: 560,
    minimizable: false,
    maximizable: false,
    title: 'ClippyAI Settings',
    // No app menu is ever set, so on Windows/Linux Electron's default
    // "File Edit View Window Help" bar leaks into framed windows. Drop it
    // here (mac draws its menu in the system bar, not the window). Ctrl+C/V/X
    // in inputs are handled by Chromium itself off-mac — no menu needed.
    autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (process.platform !== 'darwin') settingsWindow.removeMenu();

  if (process.env.ELECTRON_RENDERER_URL) {
    settingsWindow.loadURL(`${process.env.ELECTRON_RENDERER_URL}/settings.html`);
  } else {
    settingsWindow.loadFile(path.join(__dirname, '../renderer/settings.html'));
  }

  settingsWindow.on('closed', () => { settingsWindow = null; });
  return settingsWindow;
}

/** The setup window: email + 6-digit code (and, on macOS, the rest of the wizard). */
export function createOnboardingWindow(opts: { lang?: string } = {}): BrowserWindow {
  focusForUser();
  if (onboardingWindow && !onboardingWindow.isDestroyed()) {
    if (onboardingWindow.isMinimized()) onboardingWindow.restore(); // no Dock icon to restore it from
    onboardingWindow.focus();
    return onboardingWindow;
  }

  const width = 480;
  // Windows shows only the email/code screen (no wizard after it), so a shorter window fits;
  // macOS keeps the tall one for the permission and Try-it steps.
  const height = process.platform === 'win32' ? 600 : 700;
  // Centered, but never over Clippy's bottom-right corner: during "Try it"
  // the reply bubble (expanded window: 540×660, 10px inset) must stay
  // visible beside the onboarding window, not underneath it. On 1366-wide
  // screens that shifts the window ~120px left; wider screens stay centered.
  const wa = screen.getPrimaryDisplay().workArea;
  const centeredX = Math.round(wa.x + (wa.width - width) / 2);
  const clearOfClippyX = wa.x + wa.width - BUBBLE_EXPANDED_WIDTH - 10 - width - 12;
  const x = Math.max(wa.x, Math.min(centeredX, clearOfClippyX));
  const y = Math.max(wa.y, Math.round(wa.y + (wa.height - height) / 2));

  onboardingWindow = new BrowserWindow({
    // The body is width/height:100vw/vh, so it always fills whatever size we
    // set here — no CSS pixel value to keep in sync. Height 700 (was 620):
    // at 620 the usable per-step content area was only ~398px after the
    // header + footer, so content-heavy steps (app picker, API keys) showed
    // a sliver and READ as cropped even though they scrolled. 700 gives the
    // moderate steps room to fit outright; the rest scroll with a visible
    // affordance. Fits comfortably on any display ≥768px tall.
    width,
    height,
    x,
    y,
    icon: appIconPath(),
    resizable: false,
    minimizable: false,
    maximizable: false,
    frame: false,
    // Pure white onboarding window (user preference). Opaque white background;
    // frameless still gets macOS rounded corners via roundedCorners (default).
    backgroundColor: '#ffffff',
    title: 'Welcome to ClippyAI',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const query: Record<string, string> = {};
  query.lang = opts.lang ?? uiLang();
  if (process.env.ELECTRON_RENDERER_URL) {
    const qs = new URLSearchParams(query).toString();
    onboardingWindow.loadURL(`${process.env.ELECTRON_RENDERER_URL}/onboarding.html${qs ? `?${qs}` : ''}`);
  } else {
    onboardingWindow.loadFile(path.join(__dirname, '../renderer/onboarding.html'), { query });
  }

  onboardingTracker = new OnboardingTracker(Date.now());
  onboardingWindow.on('closed', () => {
    onboardingWindow = null;
    const info = onboardingTracker?.closed(Date.now());
    onboardingTracker = null;
    if (info) telemetry.track('onboarding_step', { step: 'closed', last_step: info.lastStep, completed: info.completed, time_in_step: elapsedBucket(info.timeInStepMs) });
  });
  return onboardingWindow;
}

/** Settings window if it is open. */
export function getSettingsWindow(): BrowserWindow | null {
  return settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : null;
}

/** Logs / report window if it is open: the only page that may send a report. */
export function getLogWindow(): BrowserWindow | null {
  return logWindow && !logWindow.isDestroyed() ? logWindow : null;
}

/** Onboarding window if it is open (deep-link activation + tutorial signals). */
export function getOnboardingWindow(): BrowserWindow | null {
  return onboardingWindow && !onboardingWindow.isDestroyed() ? onboardingWindow : null;
}

let logWindow: BrowserWindow | null = null;

/** `openReport` — v0.22 "Report a problem…": open straight into the report dialog. */
export function createLogWindow(openReport = false): BrowserWindow {
  focusForUser();
  if (logWindow && !logWindow.isDestroyed()) {
    // No Dock icon to bring a minimized window back from.
    if (logWindow.isMinimized()) logWindow.restore();
    logWindow.focus();
    if (openReport) void logWindow.webContents.executeJavaScript('openReport()').catch(() => { /* page still loading */ });
    return logWindow;
  }

  logWindow = new BrowserWindow({
    width: 700,
    height: 500,
    icon: appIconPath(),
    resizable: true,
    title: 'ClippyAI Logs',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    logWindow.loadURL(`${process.env.ELECTRON_RENDERER_URL}/logs.html${openReport ? '#report' : ''}`);
  } else {
    logWindow.loadFile(path.join(__dirname, '../renderer/logs.html'), openReport ? { hash: 'report' } : {});
  }

  logWindow.on('closed', () => { logWindow = null; });
  return logWindow;
}

// ── Writing-assist card (⌥G) ───────────────────────────────────────────
//
// A small frameless glass card that pops near the focused text field with
// Clippy's correction + an Apply button. Singleton: reused (and just
// repositioned) if it's still alive, so repeated ⌥G presses don't stack
// cards. Positioned just below-left of the anchor's bottom edge, clamped to
// the work area of the display the anchor sits on.
let writingCardWindow: BrowserWindow | null = null;

const WRITING_CARD_WIDTH = 380;
const WRITING_CARD_HEIGHT = 240;

export function createWritingCardWindow(
  anchor?: { x: number; y: number; width: number; height: number },
): BrowserWindow {
  // Reposition + reuse the live singleton rather than opening a second card.
  if (writingCardWindow && !writingCardWindow.isDestroyed()) {
    if (anchor) writingCardWindow.setBounds(positionForAnchor(anchor));
    writingCardWindow.showInactive();
    return writingCardWindow;
  }

  const initialBounds = anchor ? positionForAnchor(anchor) : undefined;

  writingCardWindow = new BrowserWindow({
    width: WRITING_CARD_WIDTH,
    height: WRITING_CARD_HEIGHT,
    x: initialBounds?.x,
    y: initialBounds?.y,
    icon: appIconPath(),
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    show: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  writingCardWindow.setAlwaysOnTop(true, 'screen-saver');
  pinToAllSpaces(writingCardWindow);

  if (process.env.ELECTRON_RENDERER_URL) {
    writingCardWindow.loadURL(`${process.env.ELECTRON_RENDERER_URL}/writing-card.html`);
  } else {
    writingCardWindow.loadFile(path.join(__dirname, '../renderer/writing-card.html'));
  }

  writingCardWindow.on('closed', () => { writingCardWindow = null; });
  return writingCardWindow;
}

/** Place the card just below-left of the anchor's bottom edge, clamped into
 *  the work area of the display the anchor sits on. */
function positionForAnchor(anchor: { x: number; y: number; width: number; height: number }): Rectangle {
  const display = screen.getDisplayMatching({
    x: Math.round(anchor.x),
    y: Math.round(anchor.y),
    width: Math.max(1, Math.round(anchor.width)),
    height: Math.max(1, Math.round(anchor.height)),
  });
  const desired: Rectangle = {
    x: Math.round(anchor.x),
    y: Math.round(anchor.y + anchor.height + 8),
    width: WRITING_CARD_WIDTH,
    height: WRITING_CARD_HEIGHT,
  };
  return clampRectToDisplay(desired, display);
}

// ── Writing badge (always-on watcher) ──────────────────────────────────
//
// A tiny always-on-top pill that the writing watcher pops at the bottom-right
// corner of the field you're typing in when Clippy spots fixable issues
// (Grammarly-style). Click it → the full ⌥G correction card (ipc.ts wires
// 'writing-badge:open' → triggerWritingAssist). Singleton: repositioned +
// re-counted rather than stacked.
let writingBadgeWindow: BrowserWindow | null = null;

const WRITING_BADGE_WIDTH = 132;
const WRITING_BADGE_HEIGHT = 40;

export function createWritingBadgeWindow(
  anchor: { x: number; y: number; width: number; height: number },
  count: number,
): BrowserWindow {
  const bounds = positionBadgeForAnchor(anchor);

  if (writingBadgeWindow && !writingBadgeWindow.isDestroyed()) {
    writingBadgeWindow.setBounds(bounds);
    sendBadgeCount(writingBadgeWindow, count);
    writingBadgeWindow.showInactive();
    return writingBadgeWindow;
  }

  writingBadgeWindow = new BrowserWindow({
    width: WRITING_BADGE_WIDTH,
    height: WRITING_BADGE_HEIGHT,
    x: bounds.x,
    y: bounds.y,
    icon: appIconPath(),
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false, // never steal focus from the field being typed in
    hasShadow: false,
    backgroundColor: '#00000000',
    show: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  writingBadgeWindow.setAlwaysOnTop(true, 'screen-saver');
  pinToAllSpaces(writingBadgeWindow);

  const w = writingBadgeWindow;
  const onReady = () => { if (!w.isDestroyed()) sendBadgeCount(w, count); };
  if (process.env.ELECTRON_RENDERER_URL) {
    w.loadURL(`${process.env.ELECTRON_RENDERER_URL}/writing-badge.html`);
  } else {
    w.loadFile(path.join(__dirname, '../renderer/writing-badge.html'));
  }
  w.webContents.once('did-finish-load', onReady);
  w.on('closed', () => { writingBadgeWindow = null; });
  return writingBadgeWindow;
}

export function hideWritingBadge(): void {
  if (writingBadgeWindow && !writingBadgeWindow.isDestroyed()) writingBadgeWindow.hide();
}

function sendBadgeCount(w: BrowserWindow, count: number): void {
  try { w.webContents.send('writing-badge:count', count); } catch { /* renderer not ready */ }
}

/** Bottom-right corner of the field, nudged just inside, clamped to display. */
function positionBadgeForAnchor(anchor: { x: number; y: number; width: number; height: number }): Rectangle {
  const display = screen.getDisplayMatching({
    x: Math.round(anchor.x),
    y: Math.round(anchor.y),
    width: Math.max(1, Math.round(anchor.width)),
    height: Math.max(1, Math.round(anchor.height)),
  });
  const desired: Rectangle = {
    x: Math.round(anchor.x + anchor.width - WRITING_BADGE_WIDTH - 6),
    y: Math.round(anchor.y + anchor.height - WRITING_BADGE_HEIGHT - 6),
    width: WRITING_BADGE_WIDTH,
    height: WRITING_BADGE_HEIGHT,
  };
  return clampRectToDisplay(desired, display);
}
