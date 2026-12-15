import { globalShortcut, BrowserWindow, app } from 'electron';
import { Brain, brainSettingsStore as settingsStore } from './brain';
import { createLogger } from './logger';
import { triggerWritingAssist } from './writing-assist';
import { getOnboardingWindow } from './window';
import { SUMMON_ACCELERATOR, VOICE_ACCELERATOR_DEFAULT, WRITING_ASSIST_ACCELERATOR, LIVE_ACCELERATOR, summonTransition } from './hotkey-defs';
import { toggleLive } from './live';

const log = createLogger('Hotkey');

// Module-local flag tracking voice recording state. globalShortcut doesn't
// give us key-up events (Electron has no real push-to-talk primitive), so
// we model voice as a TOGGLE: first press starts, second press stops.
// ESC in the renderer (handled by bubble.ts) always cancels.
let voiceRecording = false;

/**
 * The "hey clippy" wake phrase. Unlike the summon hotkey this never toggles:
 * show him if hidden, wake him if asleep, bring him forward, open the chat.
 */
export function summonToChat(win: BrowserWindow, brain: Brain): void {
  if (win.isDestroyed()) return;
  if (!win.isVisible()) win.show();
  if (brain.getMode() !== 'awake') {
    brain.setMode('awake');
    win.webContents.send('mode-change', 'awake');
  }
  // A background app may not take focus on its own: macOS needs steal;
  // on Windows the foreground lock can still refuse and flash the taskbar.
  if (process.platform === 'darwin') app.focus({ steal: true });
  win.focus();
  win.webContents.send('summon-chat');
}

export function registerHotkey(win: BrowserWindow, brain: Brain): void {
  brain.onWakeSummon = () => summonToChat(win, brain);

  // Sleep/wake toggle (existing, since v0.1)
  globalShortcut.register(SUMMON_ACCELERATOR, () => {
    // v0.23 — hidden → show + wake (one press after Alt+F4); visible → toggle.
    log.info('Summon hotkey', {
      mode: brain.getMode(), visible: win.isVisible(), minimized: win.isMinimized(), bounds: win.getBounds(),
    });
    const next = summonTransition(brain.getMode(), win.isVisible());
    if (next.mode !== brain.getMode()) brain.setMode(next.mode);

    if (next.show) {
      win.show();
    } else {
      win.hide();
    }

    win.webContents.send('mode-change', next.mode);
  });

  // Live mode (Power): realtime voice while Clippy works (live.ts).
  if (!globalShortcut.register(LIVE_ACCELERATOR, () => {
    if (brain.getMode() !== 'awake') { log.info('Live.hotkey ignored (sleeping)'); return; }
    toggleLive();
  })) log.warn('Live hotkey registration failed', { shortcut: LIVE_ACCELERATOR });

  // v0.17.0 — Voice input toggle. Default Ctrl+Shift+Space. The user can
  // disable voice entirely from Settings; we still register the hotkey
  // but the renderer ignores voice-start when voice is disabled. (Not
  // worth re-registering on config change — keeps this code simple.)
  // Failed registration usually means another app holds the shortcut;
  // log a warning rather than crashing because Settings has a fallback
  // mic button.
  const voiceShortcut = (settingsStore.get('voiceHotkey') as string) || VOICE_ACCELERATOR_DEFAULT;
  const ok = globalShortcut.register(voiceShortcut, () => {
    if (brain.getMode() !== 'awake') {
      // No voice while sleeping — wake first.
      log.info('Voice.hotkey ignored (sleeping)');
      return;
    }
    voiceRecording = !voiceRecording;
    log.info('Voice.hotkey', { state: voiceRecording ? 'start' : 'stop' });
    if (!win.isDestroyed()) {
      win.webContents.send(voiceRecording ? 'voice-start' : 'voice-stop');
    }
    // Onboarding v2 — the "Try it" screen flips to "Clippy's listening" as
    // soon as the taught hotkey is pressed (no-op when the wizard is closed).
    if (voiceRecording) getOnboardingWindow()?.webContents.send('onboarding-tutorial', 'started');
  });
  if (!ok) {
    log.warn('Voice hotkey registration failed — another app may hold it', { shortcut: voiceShortcut });
  } else {
    log.info('Voice hotkey registered', { shortcut: voiceShortcut });
  }

  // v1 — writing assistant. ⌥G reads the focused field, lints it with the
  // on-device Harper engine, and pops a correction card near the field.
  // darwin-only: triggerWritingAssist reads the focused field through the
  // Swift bridge, which throws BridgeError('platform') elsewhere — so on
  // Windows the shortcut would only steal Alt+G from other apps.
  if (process.platform !== 'darwin') return;
  const writingOk = globalShortcut.register(WRITING_ASSIST_ACCELERATOR, () => {
    if (win.isDestroyed()) return;
    // (Beta) gate — respect the live Settings toggle. Default true; checked at
    // press time so toggling in Settings takes effect immediately.
    if (settingsStore.get('writingAssistEnabled') === false) return;
    void triggerWritingAssist(win);
  });
  if (!writingOk) {
    log.warn('Writing-assist hotkey registration failed — another app may hold it', { shortcut: WRITING_ASSIST_ACCELERATOR });
  } else {
    log.info('Writing-assist hotkey registered', { shortcut: WRITING_ASSIST_ACCELERATOR });
  }
}

/** Reset the toggle state — called when the bubble's recorder finishes
 *  naturally (max-duration cap, transcription complete, etc.) so the
 *  next hotkey press starts a new recording instead of canceling a
 *  recording that already ended. */
export function noteVoiceRecorderStopped(): void {
  voiceRecording = false;
}

export function unregisterHotkeys(): void {
  globalShortcut.unregisterAll();
}
