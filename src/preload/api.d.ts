/**
 * Single source of truth for the renderer-facing API surface exposed by
 * `src/preload/index.ts` via contextBridge.exposeInMainWorld('clippy', ...).
 *
 * Why this file exists:
 *   v0.12.0 had three separate `declare global { interface Window }` blocks
 *   in onboarding.ts, settings.ts, and main.ts — each declaring a partial
 *   subset of Window.clippy. They drifted from the actual preload, missing
 *   handlers (testClawdCursor, openSubscriptionPortal, etc.) showed as TS
 *   errors. tsc --noEmit emitted 17 errors that vite silently transpiled
 *   past, so they shipped to users.
 *
 * Format: ambient declaration file — NO `import`/`export` statements at the
 * top level. That keeps it in the global scope so `interface Window` merges
 * into the built-in Window and `declare module '*.mjs'` applies project-wide.
 * If you ever add an import here, both effects break silently.
 *
 * Rules:
 *   - This file is the ONLY place Window.clippy is augmented.
 *   - It must mirror src/preload/index.ts exactly. Adding/removing a method
 *     in the preload is a two-file edit (preload + this).
 */

/** Mirrors src/main/dispatch.ts DispatchStatus. */
interface DispatchStatus {
  state: 'none' | 'waiting' | 'paired';
  phoneOn: boolean;
  pairedAt: number;
}

/** v0.21 — mirrors src/main/byok.ts ByokStatus. Never carries the key. */
interface ByokStatus {
  enabled: boolean;
  provider: string;
  baseUrl: string;
  model: string;
  keyPresent: boolean;
  keyHint: string;
  encryptionAvailable: boolean;
  active: boolean;
  brainLabel: string;
  kit: { cached: boolean; version: string; checkedAt: number };
  presets: Array<{ id: string; label: string; api: 'openai' | 'anthropic' | 'gemini'; baseUrl: string; defaultModel: string; needsKey: boolean; keyUrl?: string }>;
}

interface Window {
  clippy: {
    // ── Conversation
    sendMessage: (text: string) => Promise<string>;

    // ── Diagnostics
    testClawdCursor: () => Promise<boolean>;

    // ── License management
    validateLicense: (key: string) => Promise<{ valid: boolean; plan: string; reason?: string }>;
    /** Setup-screen step for the funnel (fixed enum, see onboarding-track.ts). */
    trackOnboarding: (step: 'email_focused' | 'code_screen_shown' | 'resend_clicked') => void;
    /** Onboarding v3 — emails a 6-digit code. */
    sendCode: (email: string) => Promise<{ ok: true } | { ok: false; error: string; retryAfter?: number }>;
    /** Verifies the code; on success main has already stored the key + plan. */
    verifyCode: (email: string, code: string) => Promise<{ ok: true; plan: string } | { ok: false; error: string; triesLeft?: number; retryAfter?: number }>;
    /** Meet Clippy step after a code sign-in (key already saved in main). */
    savePersona: (buddyName: string, ttsVoice: string) => Promise<boolean>;
    /** Upgrade via /v1/checkout in main. 'needs_email' = the email screen was opened first. */
    upgrade: (plan: 'power' | 'max') => Promise<{ status: 'needs_email' } | { status: 'opened' } | { status: 'updating' } | { status: 'already'; plan: string } | { status: 'error'; message: string }>;
    setBubbleBusy: (busy: boolean) => void;
    /** Little moments (scheduler.ts): a button pressed, a bubble closed unanswered, the battery level. */
    momentAction?: (id: string, action: string) => void;
    momentIgnored?: (id: string) => void;
    reportBattery?: (pct: number | null) => void;
    onPlanChanged: (cb: (plan: string) => void) => void;
    saveLicense: (key: string, plan: string, buddyName: string, ttsVoice: string) => Promise<boolean>;
    /** Full local reset → relaunch into onboarding. Main shows a native
     *  confirm dialog first and resolves false if the user cancels; on
     *  confirm the app relaunches, so this never resolves true in practice. */
    resetApp: () => Promise<boolean>;
    signOut: () => Promise<boolean>;

    /** Permission walkthrough (onboarding). */
    getPermissions: () => Promise<{
      screenRecording: 'granted' | 'denied' | 'undetermined';
      accessibility: 'granted' | 'denied';
      automation: Record<string, 'granted' | 'denied' | 'undetermined' | 'unknown'>;
    } | null>;
    openPermissionPane: (kind: 'accessibility' | 'screenRecording' | 'automation') => Promise<boolean>;
    requestScreenRecording: () => Promise<{ granted: boolean }>;
    restartApp: () => Promise<boolean>;

    openExternalUrl: (url: string) => Promise<boolean>;
    openOnboarding: () => void;
    onOnboardingComplete: () => Promise<void>;
    /** Onboarding v2 — result of a clippyai://activate deep link redeemed by main. */
    onActivationResult: (cb: (r: { ok: boolean; plan?: string; licenseKey?: string; message?: string }) => void) => void;
    /** Onboarding v2 — "Try it" tutorial: show Clippy + wake the brain while the wizard stays open. */
    startTutorial: () => Promise<boolean>;
    /** Onboarding v2 — post-tutorial close: name prompt / first-win overlay. */
    finishOnboarding: () => Promise<boolean>;
    onTutorialEvent: (cb: (ev: 'started' | 'answered') => void) => void;

    // ── v0.19.0 PR-6 — onboarding app picker + API-key state.
    // Tokens never leave main once written: setApiKey is write-only,
    // getApiKeys returns presence booleans (not raw values), clearApiKey
    // wipes both keychain + the in-store flag.
    getUserApps?: () => Promise<string[]>;
    setUserApps?: (apps: string[]) => Promise<string[]>;
    getApiKeys?: () => Promise<Record<string, boolean>>;
    setApiKey?: (appId: string, token: string) => Promise<{ ok: boolean; error?: string }>;
    clearApiKey?: (appId: string) => Promise<{ ok: boolean; error?: string }>;
    fireFirstWinChip?: (text: string) => Promise<boolean>;
    onFirstRunScript?: (cb: (payload: { lines: { text: string; animate: string | string[] }[]; chips: 'speak' | 'silent' | 'none'; intro?: string; startDelayMs?: number; askName?: string }) => void) => void;
    onFirstWinChip?: (cb: (text: string) => void) => void;

    // ── Brain orientation (soul.md → identity.md → …)
    orientBrain: () => Promise<{ ok: boolean; files: Record<string, boolean>; bytesRead: number; brainDir: string }>;

    // ── Settings
    getConfig: () => Promise<Record<string, unknown>>;
    updateSettings: (settings: Record<string, unknown>) => Promise<boolean>;

    // ── Memory card (v0.23) — learned per-app workflows
    memory?: {
      list: () => Promise<Array<{ app: string; workflowCount: number }>>;
      forgetApp: (app: string) => Promise<boolean>;
      forgetAll: () => Promise<boolean>;
    };

    // ── Guardrails (v0.17.8)
    guardrails: {
      getPolicy: () => Promise<{ mode: 'cautious' | 'standard' | 'trusted' | 'bypass'; classOverrides: Record<string, 'allow' | 'approve' | 'block'> }>;
      setPolicy: (next: { mode?: 'cautious' | 'standard' | 'trusted' | 'bypass'; classOverrides?: Record<string, 'allow' | 'approve' | 'block'> }) =>
        Promise<{ mode: 'cautious' | 'standard' | 'trusted' | 'bypass'; classOverrides: Record<string, 'allow' | 'approve' | 'block'> }>;
      getHistory: () => Promise<Array<{
        id: string; ts: string; tool: string; tier: number;
        actionClass: string | null; argsSummary: string;
        outcome: 'success' | 'failure' | 'unverified' | 'approval_denied' | 'blocked';
        detail: string; taskId?: string;
        /** v0.19.0 — inverse action descriptor. Present if entry is undoable (or noop). */
        inverse?: {
          kind: 'restore-file' | 'rename' | 'move' | 'delete-calendar-event' | 'delete-email-draft' | 'restore-clipboard' | 'recreate-from-args' | 'noop';
          reason?: string;
          [key: string]: unknown;
        };
        /** v0.19.0 — true once undo has been successfully applied. */
        undone?: boolean;
        /** v0.19.0 — ISO timestamp of when undo was applied. */
        undoneAt?: string;
        /** v0.21 — action receipt (smart_click / write_file / blocked). */
        receipt?: {
          status: 'verified' | 'unverified' | 'blocked' | 'stale' | 'error';
          executed: boolean | null;
          execution_path?: string;
          evidence: Record<string, unknown>;
        };
      }>>;
      clearHistory: () => Promise<boolean>;
      /** v0.19.0 — undo a recorded action by id. Returns { ok, detail }. */
      undoAction: (id: string) => Promise<{ ok: boolean; detail?: string }>;
    };

    // ── v0.21 — bubble history panel (brain's persisted conversation)
    getConversation?: () => Promise<Array<{ role: 'user' | 'model'; text: string }>>;
    clearConversation?: () => Promise<boolean>;
    stopTask?: () => Promise<boolean>;

    // ── Speech / TTS
    // v0.19.0 — ruleId present when a deterministic rule fired the tip
    onSpeak: (cb: (payload: { text: string; animate: string; ruleId?: string; tint?: 'info' | 'warning' | 'error' | 'success'; actions?: Array<{ label: string; action: string; primary?: boolean }> }) => void) => void;
    /** A streamed reply's text so far (live, not history, not spoken); '' clears it. The next onSpeak replaces it. */
    onSpeakPartial?: (cb: (payload: { taskId: string; text: string }) => void) => void;
    /** feat/pricing-free-tier — token-cap upsell for capped free users. */
    onUpgrade?: (cb: (payload: { text: string; cta: string; power_pass_available?: boolean; power_pass_used?: boolean; reset_date?: string }) => void) => void;
    /** v0.21 — free daily Power pass: re-run the last request with power_pass:true. */
    usePowerPass?: () => Promise<string>;
    onPowerPass?: (cb: (active: boolean) => void) => void;
    /** Phase 3 guardrails — main asks "Can I …?" before a gated tool runs. */
    onApprovalRequest?: (cb: (payload: { id: string; tool: string; summary: string; actionClass: string; reason?: string; timeoutMs?: number }) => void) => void;
    respondApproval: (id: string, approved: boolean) => Promise<boolean>;
    onTtsToggle: (cb: (enabled: boolean) => void) => void;
    onSpeechRate: (cb: (rate: number) => void) => void;
    /** v0.16.0 — pitch + volume live updates */
    onSpeechPitch?: (cb: (pitch: number) => void) => void;
    onSpeechVolume?: (cb: (volume: number) => void) => void;
    /** v0.20.0-alpha.20 — live TTS voice change (was restart-only). */
    onSpeechVoice?: (cb: (voice: string) => void) => void;

    // ── Mode
    onModeChange: (cb: (mode: 'awake' | 'sleep') => void) => void;
    /** "hey clippy" typed anywhere — open the chat. */
    onSummonChat: (cb: () => void) => void;
    onProactiveToggle: (cb: (enabled: boolean) => void) => void;
    /** v0.18.0 — separate channel for interval-only changes */
    onProactiveInterval: (cb: (intervalMs: number) => void) => void;
    /** v0.12.3 — bubble auto-hide ms; 0 = manual */
    onBubbleAutoHide: (cb: (ms: number) => void) => void;
    /** v0.19.0 PR-2 — bubble v2 default state + pin. */
    onBubbleDefaultState?: (cb: (state: 'compact' | 'standard') => void) => void;
    /** v0.19.0 — bubble pinned flag broadcast from settings */
    onBubblePinned?: (cb: (pinned: boolean) => void) => void;
    /** v0.12.5 — manual proactive trigger from Settings UI */
    fireProactiveTip?: () => Promise<{ ok: boolean; reason?: string }>;

    // v0.14.1 — Skills tab
    skillsList?: () => Promise<Array<{
      slug: string;
      name: string;
      description: string;
      version: string;
      installedAt: string;
      toolName: string;
      installPath: string;
      capability_tags: string[];
    }>>;
    skillsSearch?: (query: string) => Promise<Array<{
      slug: string;
      name: string;
      summary: string;
      version: string;
      score: number;
      safety: 'safe' | 'consent' | 'reject';
      capability_tags: string[];
    }>>;
    skillsInstall?: (slug: string, version?: string) => Promise<{ ok: boolean; slug?: string; name?: string; version?: string; error?: string }>;
    skillsUninstall?: (slug: string) => Promise<{ ok: boolean; error?: string }>;
    /** v0.14.1 — Brain → Mail Setup status panel */
    mailEnvStatus?: () => Promise<{
      // win32 (mail-env.ts MailEnvironment)
      classic_outlook_com: boolean;
      new_outlook_installed: boolean;
      default_is_olk: boolean;
      // darwin
      apple_mail_installed: boolean;
      outlook_mac_installed: boolean;
      default_mailto_handler: string | null;
      default_is_outlook: boolean;
      probed_at: string;
    } | null>;
    /** v0.14.1 — About → active AI model string (e.g. gpt-4o-mini / gpt-5.x) */
    activeModel?: () => Promise<string | null>;
    /** v0.16.0 — task-in-progress animation loop signals */
    onWorkingStart?: (cb: () => void) => void;
    onRideState?: (cb: (p: { riding: boolean }) => void) => void;
    onWorkingStop?: (cb: (payload?: { outcome?: string }) => void) => void;
    /** Step ticker: called before each tool so the bubble can show what Clippy is doing. */
    onTaskStep?: (cb: (step: { label: string; tool: string }) => void) => void;
    /** v0.17.0 — Voice input (offline whisper.cpp transcription) */
    transcribeAudio?: (wav: Uint8Array, initialPrompt?: string) => Promise<{ ok: boolean; text?: string; error?: string; elapsedMs?: number }>;
    liveOffer?: (sdp: string) => Promise<{ sdp?: string; error?: string }>;
    liveEvent?: (ev: unknown) => void;
    liveMic?: () => Promise<boolean>;
    onLiveControl?: (cb: (p: { action: 'start' | 'stop' | 'listen' | 'unlisten'; engine?: 'local' | 'gpt' }) => void) => void;
    onLiveCommand?: (cb: (ev: Record<string, unknown>) => void) => void;
    sttStatus?: () => Promise<{ ready: boolean; reason?: string }>;
    /** Recording started: lets main warm the on-device Parakeet engine. */
    sttPrewarm?: () => void;
    /** Voice input microphone chosen in Settings → Voice; deviceId '' = Automatic. */
    getMicDevice?: () => Promise<{ deviceId: string; label: string }>;
    setMicDevice?: (deviceId: string, label: string) => Promise<boolean>;
    /** v0.20.0 (voice v1) — optional OpenAI TTS proxy. Returns audio bytes
     *  on ok; `unavailable` means no key configured (renderer uses local
     *  SpeechSynthesis). The key never crosses this bridge. */
    synthesizeSpeech?: (text: string, voice?: string) => Promise<{
      ok: boolean;
      audio?: Uint8Array;
      mimeType?: string;
      error?: string;
      unavailable?: boolean;
    }>;
    /** Write-only: stores the OpenAI key in Keychain. No getter exists. */
    setOpenAiKey?: (token: string) => Promise<{ ok: boolean; error?: string }>;
    clearOpenAiKey?: () => Promise<{ ok: boolean; error?: string }>;
    onTtsEngine?: (cb: (engine: 'system' | 'openai') => void) => void;
    onVoiceStart?: (cb: () => void) => void;
    onVoiceStop?: (cb: () => void) => void;
    onVoiceToggle?: (cb: (enabled: boolean) => void) => void;
    /** v0.16.0 — cursor position pump for liveliness (cursor-look + play-tag) */
    onCursorPos?: (cb: (pos: { cx: number; cy: number; mx: number; my: number }) => void) => void;
    /** v0.16.0 — play-tag mode toggle */
    onPlayTagStart?: (cb: () => void) => void;
    onPlayTagStop?: (cb: () => void) => void;
    /** v0.21 — "Your own AI model" (BYOK) Settings panel. */
    byokStatus?: () => Promise<ByokStatus>;
    byokSave?: (input: { enabled?: boolean; provider?: string; baseUrl?: string; model?: string; apiKey?: string }) => Promise<{ ok: boolean; error?: string; status: ByokStatus }>;
    byokClearKey?: () => Promise<ByokStatus>;
    byokTest?: () => Promise<{ ok: boolean; message: string }>;
    /** Clippy Dispatch Settings panel. The link (and its QR) carries the pairing secret. */
    dispatchStatus?: () => Promise<DispatchStatus | null>;
    dispatchPair?: () => Promise<{ url: string; qrDataUrl: string } | { error: string } | null>;
    dispatchQr?: () => Promise<{ url: string; qrDataUrl: string } | null>;
    dispatchUnpair?: () => Promise<DispatchStatus | null>;
    onDispatchChanged?: (cb: (status: DispatchStatus) => void) => void;
    /** v0.19.0 — follow-me cursor mode */
    followMeActive?: () => Promise<boolean>;
    followMeStop?: (reason: string) => void;
    /** v0.21 — local mini-games (main/games.ts ⇄ renderer) */
    onGameState?: (cb: (payload: { game: 'catch' | 'hide' | 'rps' | null }) => void) => void;
    onGameSay?: (cb: (payload: { text?: string; animate?: string; hideBubble?: boolean }) => void) => void;
    onGamePrompt?: (cb: (payload: { text: string; actions: Array<{ label: string; value: string }>; animate?: string }) => void) => void;
    gameAction?: (value: string) => Promise<void>;
    /** v0.21 — Catch overlay window bridge (game-overlay.ts) */
    gameOverlay?: {
      ready: () => void;
      setIgnoreMouse: (ignore: boolean) => void;
      ballRest: (p: { x: number; y: number; r: number; speed: number; distance: number; weak: boolean }) => void;
      stop: () => void;
      onInit: (cb: (p: { wa: { x: number; y: number; width: number; height: number }; anchor: { x: number; y: number }; reducedMotion: boolean }) => void) => void;
      onCarry: (cb: (p: { anchor: { x: number; y: number } | null }) => void) => void;
      onBallReady: (cb: (p: { anchor: { x: number; y: number } }) => void) => void;
    };
    /** v0.15.0 — Settings → Web → mcp-chrome extension status */
    mcpChromeStatus?: () => Promise<{
      ready: boolean;
      url: string;
      detected_at: string | null;
      tool_count: number;
      tools: string[];
      error?: string;
    } | null>;
    mcpChromeRefresh?: () => Promise<{
      ready: boolean;
      url: string;
      detected_at: string | null;
      tool_count: number;
      tools: string[];
      error?: string;
    } | null>;

    // ── Window control
    setClickThrough: (enabled: boolean) => void;
    openSettings: () => void;
    /** v0.19.0 — optional ruleId for "Don't suggest this again" context-menu item */
    showContextMenu: (ruleId?: string) => void;
    /** v0.19.0 — append a rule_id to the suggestion denylist */
    addSuggestionDenylist?: (ruleId: string) => Promise<boolean>;
    moveWindow: (deltaX: number, deltaY: number, held?: boolean) => void;
    expandWindow: () => void;
    collapseWindow: () => void;
    /** v0.19.0 PR-2.1 — state-keyed window resize for bubble v2 (compact/standard/expanded each map to a different window dimension so the bubble doesn't clip) */
    setBubbleWindowSize: (state: 'collapsed' | 'compact' | 'standard' | 'expanded') => void;
    setWindowIgnoreMouse?: (ignore: boolean) => void;
    /** v0.20.0-alpha.14 — main pushes the side the bubble body grows on
     *  (anchor-aware / multi-display) so the renderer can flip the tail. */
    onBubbleSide?: (cb: (side: 'above' | 'below') => void) => void;
    closeWindow: () => void;

    // ── v1 writing assistant (⌥G)
    /** Apply the corrected text to the system-wide focused field. Returns
     *  ok:false (+ error) when the surface isn't AX-writable. */
    writingApply?: (value: string) => Promise<{ ok: boolean; error?: string }>;
    /** Close the writing-assist card window. */
    writingDismiss?: () => void;
    /** Receive the correction payload pushed from main once the card loads. */
    onWritingAssistData?: (cb: (d: { original: string; corrected: string; count: number; app: string }) => void) => void;

    // ── Animation playback
    onPlayAnimation: (cb: (name: string) => void) => void;

    // ── Auto-update
    checkForUpdates: () => Promise<boolean>;
    downloadUpdate: () => Promise<boolean>;
    installUpdate: () => Promise<boolean>;
    openManualUpdate: () => Promise<boolean>;
    /** v0.21 — "Later" on an update offer: quiet for 24h or until relaunch. */
    snoozeUpdate: (version: string) => Promise<boolean>;
    takeWhatsNew?: () => Promise<{ version: string; notes: string[] } | null>;
    takeRecovered?: () => Promise<boolean>;
    openReport?: () => Promise<void>;
    onUpdateAvailable: (cb: (version: string) => void) => void;
    onUpdateNotAvailable: (cb: () => void) => void;
    onUpdateReady: (cb: (version: string, stale?: boolean) => void) => void;
    onUpdateFailed: (cb: (payload: { version: string; reason: string; manualUrl: string }) => void) => void;

    // ── User profile
    getUserProfile: () => Promise<Record<string, string>>;
    saveUserProfile: (data: Record<string, string>) => Promise<boolean>;
    isProfileSetUp: () => Promise<boolean>;

    // ── Logs / support
    readLogFile: () => Promise<string>;
    clearLogFile: () => Promise<boolean>;
    reportLogs: (input: { trying: string; happened: string; screenshot: boolean }) => Promise<boolean | 'no-screenshot'>;

    // ── Launch on startup
    getLaunchOnStartup: () => Promise<boolean>;
    setLaunchOnStartup: (enabled: boolean) => Promise<boolean>;

    // ── Subscription
    openSubscriptionPortal: () => Promise<boolean>;

    // ── Renderer→main log bridge (v0.11.28)
    log?: (
      level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR',
      component: string,
      message: string,
      data?: unknown,
    ) => void;
  };
}

// Bundled animation assets shipped under assets/agents/clippy/. Loaded via
// dynamic import() at runtime; without these declarations TS reports
// TS7016 "Could not find a declaration file for module '...mjs'".
declare module '*.mjs' {
  const value: unknown;
  export default value;
}
