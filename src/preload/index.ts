import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('clippy', {
  sendMessage: (text: string) => ipcRenderer.invoke('user-message', text),

  // executeTool removed from preload — only brain.ts (main process) should call it directly
  testClawdCursor: () => ipcRenderer.invoke('test-clawdcursor'),

  validateLicense: (key: string) => ipcRenderer.invoke('validate-license', key),

  // Onboarding v3 — email + 6-digit code. Main stores the key; it never comes back here.
  trackOnboarding: (step: string) => ipcRenderer.send('onboarding-track', step),
  sendCode: (email: string) => ipcRenderer.invoke('account:send-code', email),
  verifyCode: (email: string, code: string) => ipcRenderer.invoke('account:verify-code', email, code),
  savePersona: (buddyName: string, ttsVoice: string) => ipcRenderer.invoke('save-persona', buddyName, ttsVoice),
  // Bubble reports "user is mid-conversation" (draft, open chat, prompt waiting) so main doesn't interrupt.
  setBubbleBusy: (busy: boolean) => ipcRenderer.send('bubble-busy', busy),
  momentAction: (id: string, action: string) => ipcRenderer.send('moment-action', id, action),
  momentIgnored: (id: string) => ipcRenderer.send('moment-ignored', id),
  reportBattery: (pct: number | null) => ipcRenderer.send('battery-level', pct),
  onPlanChanged: (cb: (plan: string) => void) => {
    ipcRenderer.on('plan-changed', (_e, plan) => cb(plan));
  },
  // Checkout via main (Bearer key), then main polls /validate and announces the new plan.
  upgrade: (plan: 'power' | 'max') => ipcRenderer.invoke('account:upgrade', plan),
  saveLicense: (key: string, plan: string, buddyName: string, ttsVoice: string) =>
    ipcRenderer.invoke('save-license', key, plan, buddyName, ttsVoice),

  orientBrain: () => ipcRenderer.invoke('orient-brain'),

  getConfig: () => ipcRenderer.invoke('get-config'),

  // ── v0.17.8 — Guardrails (permission policy + action history)
  guardrails: {
    getPolicy: () => ipcRenderer.invoke('guardrails:get-policy'),
    setPolicy: (next: { mode?: string; classOverrides?: Record<string, string> }) =>
      ipcRenderer.invoke('guardrails:set-policy', next),
    getHistory: () => ipcRenderer.invoke('guardrails:get-history'),
    clearHistory: () => ipcRenderer.invoke('guardrails:clear-history'),
    // v0.19.0 — undo a recorded action by id. Returns { ok, detail }.
    undoAction: (id: string) => ipcRenderer.invoke('action-undo', id),
  },

  // ── v0.23 — Memory card (learned per-app workflows)
  memory: {
    list: () => ipcRenderer.invoke('memory:list'),
    forgetApp: (app: string) => ipcRenderer.invoke('memory:forget-app', app),
    forgetAll: () => ipcRenderer.invoke('memory:forget-all'),
  },

  // v0.21 — bubble history panel: persisted conversation (user + Clippy turns).
  getConversation: () => ipcRenderer.invoke('conversation:get'),
  clearConversation: () => ipcRenderer.invoke('conversation:clear'),
  stopTask: () => ipcRenderer.invoke('task:stop'),

  updateSettings: (settings: Record<string, unknown>) =>
    ipcRenderer.invoke('update-settings', settings),

  onSpeak: (cb: (payload: { text: string; animate: string; tint?: 'info' | 'warning' | 'error' | 'success' }) => void) => {
    ipcRenderer.on('clippy-speak', (_e, payload) => cb(payload));
  },
  // Live mode (main/live.ts): the page holds the WebRTC link to the voice model.
  liveOffer: (sdp: string) => ipcRenderer.invoke('live-offer', sdp),
  liveEvent: (ev: unknown) => ipcRenderer.send('live-event', ev),
  liveMic: () => ipcRenderer.invoke('live-mic'),
  onLiveControl: (cb: (p: { action: 'start' | 'stop' | 'listen' | 'unlisten'; engine?: 'local' | 'gpt' }) => void) => {
    ipcRenderer.on('live-control', (_e, p) => cb(p));
  },
  onLiveCommand: (cb: (ev: Record<string, unknown>) => void) => {
    ipcRenderer.on('live-command', (_e, ev) => cb(ev));
  },
  // A streamed reply's text so far; '' clears it (brain.ts, faster replies).
  onSpeakPartial: (cb: (payload: { taskId: string; text: string }) => void) => {
    ipcRenderer.on('clippy-speak-partial', (_e, payload) => cb(payload));
  },

  // feat/pricing-free-tier — capped free user hit the token cap. Carries the
  // worker's warm Clippy line; renderer shows it with an Upgrade affordance.
  onUpgrade: (cb: (payload: { text: string; cta: string; power_pass_available?: boolean; power_pass_used?: boolean; reset_date?: string }) => void) => {
    ipcRenderer.on('clippy-upgrade', (_e, payload) => cb(payload));
  },

  // Phase 3 guardrails — main asks "Can I …?"; renderer answers by id.
  onApprovalRequest: (cb: (payload: { id: string; tool: string; summary: string; actionClass: string; reason?: string; timeoutMs?: number }) => void) => {
    ipcRenderer.on('approval-request', (_e, payload) => cb(payload));
  },
  respondApproval: (id: string, approved: boolean) => ipcRenderer.invoke('approval-response', id, approved),

  onModeChange: (cb: (mode: 'awake' | 'sleep') => void) => {
    ipcRenderer.on('mode-change', (_e, mode) => cb(mode));
  },
  // "hey clippy" typed anywhere: open the chat, as a click on him does.
  onSummonChat: (cb: () => void) => {
    ipcRenderer.on('summon-chat', () => cb());
  },

  onTtsToggle: (cb: (enabled: boolean) => void) => {
    ipcRenderer.on('tts-toggle', (_e, enabled) => cb(enabled));
  },

  onSpeechRate: (cb: (rate: number) => void) => {
    ipcRenderer.on('speech-rate', (_e, rate) => cb(rate));
  },
  // v0.16.0 — pitch + volume live updates
  onSpeechPitch: (cb: (pitch: number) => void) => {
    ipcRenderer.on('speech-pitch', (_e, pitch) => cb(pitch));
  },
  onSpeechVolume: (cb: (volume: number) => void) => {
    ipcRenderer.on('speech-volume', (_e, volume) => cb(volume));
  },
  onSpeechVoice: (cb: (voice: string) => void) => {
    ipcRenderer.on('speech-voice', (_e, voice) => cb(voice));
  },

  onProactiveToggle: (cb: (enabled: boolean) => void) => {
    ipcRenderer.on('proactive-toggle', (_e, enabled) => cb(enabled));
  },

  // v0.18.0 — dedicated channel for interval-only changes; boolean
  // `proactive-toggle` channel kept intact because tray.ts uses it.
  onProactiveInterval: (cb: (intervalMs: number) => void) => {
    ipcRenderer.on('proactive-interval', (_e, ms) => cb(ms));
  },

  // v0.12.3 — bubble auto-hide setting changed; bubble.ts updates its
  // internal autoHideMs without a window reload.
  onBubbleAutoHide: (cb: (ms: number) => void) => {
    ipcRenderer.on('bubble-auto-hide', (_e, ms) => cb(ms));
  },

  // v0.19.0 PR-2 — bubble v2 default state + pin. Both push from main →
  // renderer on settings change so BubbleController reacts immediately.
  onBubbleDefaultState: (cb: (state: 'compact' | 'standard') => void) => {
    ipcRenderer.on('bubble-default-state', (_e, state) => cb(state));
  },

  // v0.19.0 — bubble pinned flag
  onBubblePinned: (cb: (pinned: boolean) => void) => {
    ipcRenderer.on('bubble-pinned', (_e, pinned) => cb(pinned));
  },

  // v0.12.5 — manual proactive trigger from Settings UI.
  fireProactiveTip: () => ipcRenderer.invoke('fire-proactive-tip'),

  // v0.14.1 — Settings → Skills tab
  skillsList: () => ipcRenderer.invoke('skills-list'),
  skillsSearch: (query: string) => ipcRenderer.invoke('skills-search', query),
  skillsInstall: (slug: string, version?: string) => ipcRenderer.invoke('skills-install', slug, version),
  skillsUninstall: (slug: string) => ipcRenderer.invoke('skills-uninstall', slug),
  // v0.14.1 — Settings → Brain "Mail Setup" status
  mailEnvStatus: () => ipcRenderer.invoke('mail-env-status'),
  // v0.14.1 — Settings → About active-model display
  activeModel: () => ipcRenderer.invoke('active-model'),

  // v0.15.0 — Settings → Web mcp-chrome status + refresh
  mcpChromeStatus: () => ipcRenderer.invoke('mcp-chrome-status'),
  mcpChromeRefresh: () => ipcRenderer.invoke('mcp-chrome-refresh'),

  setClickThrough: (enabled: boolean) => {
    ipcRenderer.send('set-click-through', enabled);
  },

  openSettings: () => {
    ipcRenderer.send('open-settings');
  },

  // v0.19.0 — optional ruleId so main can add "Don't suggest this again"
  // when the visible tip was fired by a deterministic rule.
  showContextMenu: (ruleId?: string) => {
    ipcRenderer.send('show-context-menu', ruleId);
  },
  addSuggestionDenylist: (ruleId: string) =>
    ipcRenderer.invoke('add-suggestion-denylist', ruleId),

  onPlayAnimation: (cb: (name: string) => void) => {
    ipcRenderer.on('play-animation', (_e, name) => cb(name));
  },

  // v0.21 — "Your own AI model" (BYOK). The key goes main-ward once via
  // byokSave; status only ever returns a "••••1234" hint.
  byokStatus: () => ipcRenderer.invoke('byok:status'),
  byokSave: (input: { enabled?: boolean; provider?: string; baseUrl?: string; model?: string; apiKey?: string }) => ipcRenderer.invoke('byok:save', input),
  byokClearKey: () => ipcRenderer.invoke('byok:clear-key'),
  byokTest: () => ipcRenderer.invoke('byok:test'),

  // Clippy Dispatch — Settings → Clippy Dispatch (pair a phone that sends tasks).
  dispatchStatus: () => ipcRenderer.invoke('dispatch:status'),
  dispatchPair: () => ipcRenderer.invoke('dispatch:pair'),
  dispatchQr: () => ipcRenderer.invoke('dispatch:qr'),
  dispatchUnpair: () => ipcRenderer.invoke('dispatch:unpair'),
  onDispatchChanged: (cb: (status: { state: 'none' | 'waiting' | 'paired'; phoneOn: boolean; pairedAt: number }) => void) => {
    ipcRenderer.on('dispatch:changed', (_e, status) => cb(status));
  },

  // v0.17.0 — Voice input. Renderer encodes WAV in src/renderer/recorder.ts
  // and calls this to transcribe via bundled whisper.cpp in main.
  transcribeAudio: (wav: Uint8Array, initialPrompt?: string) =>
    ipcRenderer.invoke('transcribe-audio', wav, initialPrompt),
  sttStatus: () => ipcRenderer.invoke('stt-status'),
  sttPrewarm: () => ipcRenderer.send('stt-prewarm'),
  // Voice input microphone chosen in Settings → Voice ('' = Automatic).
  getMicDevice: () => ipcRenderer.invoke('get-mic-device'),
  setMicDevice: (deviceId: string, label: string) => ipcRenderer.invoke('set-mic-device', deviceId, label),

  // v0.20.0 (voice v1) — optional OpenAI TTS. synthesizeSpeech returns
  // audio BYTES (the key stays in main); on unavailable/error the renderer
  // falls back to local SpeechSynthesis. setOpenAiKey is write-only (no
  // getter exists), clearOpenAiKey wipes Keychain + presence + reverts to
  // the free System engine.
  synthesizeSpeech: (text: string, voice?: string) =>
    ipcRenderer.invoke('synthesize-speech', text, voice),
  setOpenAiKey: (token: string) => ipcRenderer.invoke('set-openai-key', token),
  clearOpenAiKey: () => ipcRenderer.invoke('clear-openai-key'),
  // Main pushes the engine choice so tts.ts switches live on settings change.
  onTtsEngine: (cb: (engine: 'system' | 'openai') => void) => {
    ipcRenderer.on('tts-engine', (_e, engine) => cb(engine));
  },
  // v0.17.0 — global push-to-talk hotkey signals from main process
  onVoiceStart: (cb: () => void) => {
    ipcRenderer.on('voice-start', () => cb());
  },
  onVoiceStop: (cb: () => void) => {
    ipcRenderer.on('voice-stop', () => cb());
  },
  // v0.17.0 — voice enable/disable from Settings → push to renderer
  onVoiceToggle: (cb: (enabled: boolean) => void) => {
    ipcRenderer.on('voice-toggle', (_e, enabled) => cb(enabled));
  },
  // v0.16.0 — task-in-progress animation loop. Brain emits 'working-start'
  // at handleUserMessage entry and 'working-stop' in its finally{}. Renderer
  // cycles WORKING_ANIMS continuously between them so Clippy never freezes.
  onWorkingStart: (cb: () => void) => {
    ipcRenderer.on('working-start', () => cb());
  },
  // v0.22 — carries how the task ended (done / stopped / stuck / …).
  // While Clippy rides the real pointer the bubble is hidden: lines are spoken, not shown.
  onRideState: (cb: (p: { riding: boolean }) => void) => {
    ipcRenderer.on('ride-state', (_e, p) => cb(p));
  },
  onWorkingStop: (cb: (payload?: { outcome?: string }) => void) => {
    ipcRenderer.on('working-stop', (_e, payload) => cb(payload));
  },
  // Step ticker: emitted before each tool call so the bubble shows what
  // Clippy is doing right now without triggering TTS.
  onTaskStep: (cb: (step: { label: string; tool: string }) => void) => {
    ipcRenderer.on('task:step', (_e, step) => cb(step));
  },

  // v0.16.0 — periodic cursor position pump (main → renderer). At 1Hz when
  // idle (so Clippy can glance at the cursor), 30Hz during play-tag.
  onCursorPos: (cb: (pos: { cx: number; cy: number; mx: number; my: number }) => void) => {
    ipcRenderer.on('cursor-pos', (_e, pos) => cb(pos));
  },

  // v0.16.0 — play-tag mode toggle.
  onPlayTagStart: (cb: () => void) => {
    ipcRenderer.on('play-tag-start', () => cb());
  },
  onPlayTagStop: (cb: () => void) => {
    ipcRenderer.on('play-tag-stop', () => cb());
  },

  // v0.19.0 — follow-me cursor mode. Renderer calls followMeStop('esc')
  // when user presses Esc while follow mode is active.
  followMeActive: () => ipcRenderer.invoke('follow-me-active'),
  followMeStop: (reason: string) => ipcRenderer.send('follow-me-stop', reason),

  // v0.21 — local mini-games (games.ts). Main drives Clippy's bubble via
  // game-say / game-prompt; the renderer answers with gameAction values.
  onGameState: (cb: (payload: { game: 'catch' | 'hide' | 'rps' | null }) => void) => {
    ipcRenderer.on('game-state', (_e, payload) => cb(payload));
  },
  onGameSay: (cb: (payload: { text?: string; animate?: string; hideBubble?: boolean }) => void) => {
    ipcRenderer.on('game-say', (_e, payload) => cb(payload));
  },
  onGamePrompt: (cb: (payload: { text: string; actions: Array<{ label: string; value: string }>; animate?: string }) => void) => {
    ipcRenderer.on('game-prompt', (_e, payload) => cb(payload));
  },
  gameAction: (value: string) => ipcRenderer.invoke('game-action', value),
  // Catch overlay window (game-overlay.html) ⇄ main.
  gameOverlay: {
    ready: () => ipcRenderer.send('game-overlay:ready'),
    setIgnoreMouse: (ignore: boolean) => ipcRenderer.send('game-overlay:ignore-mouse', ignore),
    ballRest: (p: { x: number; y: number; r: number; speed: number; distance: number; weak: boolean }) =>
      ipcRenderer.send('game-overlay:ball-rest', p),
    stop: () => ipcRenderer.send('game-overlay:stop'),
    onInit: (cb: (p: { wa: { x: number; y: number; width: number; height: number }; anchor: { x: number; y: number }; reducedMotion: boolean }) => void) => {
      ipcRenderer.on('game-overlay:init', (_e, p) => cb(p));
    },
    onCarry: (cb: (p: { anchor: { x: number; y: number } | null }) => void) => {
      ipcRenderer.on('game-overlay:carry', (_e, p) => cb(p));
    },
    onBallReady: (cb: (p: { anchor: { x: number; y: number } }) => void) => {
      ipcRenderer.on('game-overlay:ball-ready', (_e, p) => cb(p));
    },
  },

  // v0.21 — free daily Power pass: re-run the last request with power_pass:true.
  usePowerPass: () => ipcRenderer.invoke('use-power-pass'),
  onPowerPass: (cb: (active: boolean) => void) => {
    ipcRenderer.on('power-pass', (_e, active) => cb(!!active));
  },

  moveWindow: (deltaX: number, deltaY: number, held?: boolean) => {
    ipcRenderer.send('move-window', deltaX, deltaY, held === true);
  },

  expandWindow: () => {
    ipcRenderer.send('expand-window');
  },

  collapseWindow: () => {
    ipcRenderer.send('collapse-window');
  },

  // v0.19.0 PR-2.1 — state-keyed window resize. bubble.setState() fires
  // this whenever the bubble's visual state changes so the host window
  // re-fits the new dimensions instead of clipping the bubble's left
  // edge.
  setBubbleWindowSize: (state: 'collapsed' | 'compact' | 'standard' | 'expanded') => {
    ipcRenderer.send('bubble-window-size', state);
  },

  // Expanded window only: click-through while the pointer is over neither the
  // panel nor Clippy. Main ignores it in every other size.
  setWindowIgnoreMouse: (ignore: boolean) => {
    ipcRenderer.send('window-ignore-mouse', ignore);
  },

  // v0.20.0-alpha.14 — main pushes which side of Clippy the bubble body
  // grows on (anchor-aware, multi-display) so the renderer can flip the
  // tail. 'above' = Clippy below the bubble; 'below' = Clippy above it.
  onBubbleSide: (cb: (side: 'above' | 'below') => void) => {
    ipcRenderer.on('bubble-side', (_e, side) => cb(side));
  },

  closeWindow: () => {
    ipcRenderer.send('close-onboarding');
  },

  // v1 — writing assistant (⌥G). The card renderer applies the corrected
  // text (main writes it into the focused field), dismisses the card, and
  // receives the correction payload pushed from main.
  writingApply: (value: string) => ipcRenderer.invoke('writing-assist:apply', value),
  writingDismiss: () => ipcRenderer.send('writing-assist:dismiss'),
  onWritingAssistData: (cb: (d: { original: string; corrected: string; count: number; app: string }) => void) => {
    ipcRenderer.on('writing-assist:data', (_e, d) => cb(d));
  },
  // Always-on writing badge: the watcher pops a pill near the field; clicking
  // it opens the full ⌥G correction card (main → triggerWritingAssist).
  writingBadgeOpen: () => ipcRenderer.send('writing-badge:open'),
  onWritingBadgeCount: (cb: (count: number) => void) => {
    ipcRenderer.on('writing-badge:count', (_e, count: number) => cb(count));
  },

  // License management
  openExternalUrl: (url: string) => ipcRenderer.invoke('open-external-url', url),
  resetApp: () => ipcRenderer.invoke('reset-app'),
  signOut: () => ipcRenderer.invoke('sign-out'),

  // ── Permission walkthrough (onboarding)
  getPermissions: () => ipcRenderer.invoke('get-permissions'),
  openPermissionPane: (kind: string) => ipcRenderer.invoke('open-permission-pane', kind),
  requestScreenRecording: () => ipcRenderer.invoke('request-screen-recording'),
  restartApp: () => ipcRenderer.invoke('restart-app'),
  openOnboarding: () => ipcRenderer.send('open-onboarding'),
  onOnboardingComplete: () => ipcRenderer.invoke('onboarding-complete'),
  // Onboarding v2 — clippyai://activate deep link redeemed by main. On ok the
  // key rides along so the Meet Clippy save path is identical to a pasted key.
  onActivationResult: (cb: (r: { ok: boolean; plan?: string; message?: string }) => void) => {
    ipcRenderer.on('activation-result', (_e, r) => cb(r));
  },
  // Onboarding v2 — "Try it" tutorial. Start shows the main window + wakes the
  // brain without closing onboarding; finish runs the post-onboarding prompts.
  startTutorial: () => ipcRenderer.invoke('onboarding-tutorial-start'),
  finishOnboarding: () => ipcRenderer.invoke('onboarding-finish'),
  onTutorialEvent: (cb: (ev: 'started' | 'answered') => void) => {
    ipcRenderer.on('onboarding-tutorial', (_e, ev) => cb(ev));
  },

  // v0.19.0 PR-6 — onboarding app picker + API-key state. Tokens never
  // leave main once written: setApiKey is write-only, getApiKeys returns
  // only presence booleans, clearApiKey wipes both the keychain entry +
  // the in-store flag.
  getUserApps: () => ipcRenderer.invoke('get-user-apps'),
  setUserApps: (apps: string[]) => ipcRenderer.invoke('set-user-apps', apps),
  getApiKeys: () => ipcRenderer.invoke('get-api-keys'),
  setApiKey: (appId: string, token: string) => ipcRenderer.invoke('set-api-key', appId, token),
  clearApiKey: (appId: string) => ipcRenderer.invoke('clear-api-key', appId),
  fireFirstWinChip: (text: string) => ipcRenderer.invoke('first-win-chip', text),
  // Scripted first run (first-run.ts): wake-up, name exchange, chips. Payload is built in main.
  onFirstRunScript: (cb: (payload: { lines: { text: string; animate: string | string[] }[]; chips: 'speak' | 'silent' | 'none'; intro?: string; startDelayMs?: number; askName?: string }) => void) => {
    ipcRenderer.on('first-run-script', (_e, payload) => cb(payload));
  },
  onFirstWinChip: (cb: (text: string) => void) => {
    ipcRenderer.on('first-win-chip', (_e, text) => cb(text));
  },

  // Auto-update
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  openManualUpdate: () => ipcRenderer.invoke('open-manual-update'),
  snoozeUpdate: (version: string) => ipcRenderer.invoke('snooze-update', version),
  // v0.22 — first launch after a minor update (main/whats-new.ts).
  takeWhatsNew: () => ipcRenderer.invoke('take-whats-new'),
  // v0.22 — main reloaded a crashed / frozen renderer (window.ts).
  takeRecovered: () => ipcRenderer.invoke('take-recovered'),
  openReport: () => ipcRenderer.invoke('open-report'),
  onUpdateAvailable: (cb: (version: string) => void) => {
    ipcRenderer.on('update-available', (_e, version) => cb(version));
  },
  onUpdateNotAvailable: (cb: () => void) => {
    ipcRenderer.on('update-not-available', () => cb());
  },
  onUpdateReady: (cb: (version: string, stale?: boolean) => void) => {
    ipcRenderer.on('update-ready', (_e, version, stale) => cb(version, stale === true));
  },
  onUpdateFailed: (cb: (payload: { version: string; reason: string; manualUrl: string }) => void) => {
    ipcRenderer.on('update-failed', (_e, payload) => cb(payload));
  },

  // User profile
  getUserProfile: () => ipcRenderer.invoke('get-user-profile'),
  saveUserProfile: (data: Record<string, string>) => ipcRenderer.invoke('save-user-profile', data),
  isProfileSetUp: () => ipcRenderer.invoke('is-profile-set-up'),

  // Log viewer
  readLogFile: () => ipcRenderer.invoke('read-log-file'),
  clearLogFile: () => ipcRenderer.invoke('clear-log-file'),
  reportLogs: (input: { trying: string; happened: string; screenshot: boolean }) =>
    ipcRenderer.invoke('report-logs', input),

  // Launch-on-startup (wired in settings)
  getLaunchOnStartup: () => ipcRenderer.invoke('get-launch-on-startup'),
  setLaunchOnStartup: (enabled: boolean) => ipcRenderer.invoke('set-launch-on-startup', enabled),

  // Stripe customer portal (Manage Subscription link)
  openSubscriptionPortal: () => ipcRenderer.invoke('open-subscription-portal'),

  // v0.11.28 — renderer→main log bridge. Lets bubble/clippy/settings code
  // pipe errors and warnings into the same JSONL file as main, so support
  // reports include UI-side failures (animation load errors, IPC failures
  // before main.handle responds, click-handler exceptions, etc).
  log: (
    level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR',
    component: string,
    message: string,
    data?: unknown,
  ) => {
    ipcRenderer.send('renderer-log', { level, component, message, data });
  },
});
