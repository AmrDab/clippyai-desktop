import { ClippyController, AgentData, HdSprite } from './clippy';
import { BubbleController } from './bubble';
import { TTS } from './tts';
import { clickAction } from './click-action';
import { powerOfferLabel, resetLine } from './upgrade-card';
import { t, isLang, type Key, type Lang } from '../main/i18n';
import { VOICE_ACCELERATOR_DEFAULT, acceleratorLabel } from '../main/hotkey-defs';
import { EASE_OUT, DUR, reducedMotion } from './motion';
import { silentGapMs, AFTER_SPEECH_MS, type ScriptPayload, type ScriptLine } from '../main/first-run';
import { reactToDrop, lookFor, emptyDragState } from './drag-react';
import { LiveClient } from './live';
import { HandsFreeClient } from './handsfree';
import { createRideState } from './ride-state';

// Window.clippy types live in src/preload/api.d.ts (single source of truth).

// v0.11.28 — pipe uncaught renderer errors to the main-process JSONL log so
// they show up in support reports. Previously the only visible record was
// DevTools console which the user can't see.
function installRendererLogBridge(component: string): void {
  const send = (level: 'WARN' | 'ERROR', message: string, data?: unknown) => {
    try { window.clippy.log?.(level, component, message, data); } catch { /* bridge unavailable, drop silently */ }
  };
  window.addEventListener('error', (e) => {
    send('ERROR', 'Uncaught error', {
      message: e.message,
      filename: e.filename,
      lineno: e.lineno,
      colno: e.colno,
      stack: e.error instanceof Error ? e.error.stack?.split('\n').slice(0, 8).join('\n') : undefined,
    });
  });
  window.addEventListener('unhandledrejection', (e) => {
    const reason = e.reason;
    send('ERROR', 'Unhandled promise rejection', {
      message: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack?.split('\n').slice(0, 8).join('\n') : undefined,
    });
  });
}

async function init(): Promise<void> {
  installRendererLogBridge('Renderer.main');
  // 'hidden' while main logs the window as shown = Chromium stopped drawing him.
  document.addEventListener('visibilitychange', () => {
    try { window.clippy.log?.('INFO', 'Renderer.main', 'Visibility', { state: document.visibilityState }); } catch { /* bridge unavailable */ }
  });
  console.log('[Main] Initializing ClippyAI renderer...');

  // v0.19.0 PR-6 — set data-platform so the Liquid Glass theme picks up
  // wherever it's referenced. On the main window this is mostly a no-op
  // visually since the bubble has its own treatment, but the first-win
  // overlay (created below at runtime) keys off it. We also set it on
  // documentElement so deeply-nested CSS variables resolve cleanly.
  (function setPlatform(): void {
    const p = (navigator.platform || '').toLowerCase();
    let plat = 'other';
    if (p.includes('mac')) plat = 'mac';
    else if (p.includes('win')) plat = 'win';
    document.body.setAttribute('data-platform', plat);
    document.documentElement.setAttribute('data-platform', plat);
  })();

  let agentData: AgentData;
  let spriteDataUri: string;
  let hdSprite: HdSprite | undefined;

  try {
    const [agentModule, mapModule, hdModule] = await Promise.all([
      import('../../assets/agents/clippy/agent.mjs'),
      import('../../assets/agents/clippy/map.mjs'),
      // v0.20.2 — xBRZ 3x sheet; optional, the 1x sheet remains the fallback.
      import('../../assets/agents/clippy/map@3x.mjs').catch(() => null),
    ]);
    // Wildcard `*.mjs` declarations type the default export as `unknown` to
    // avoid lying about an asset we don't validate. Cast at the boundary.
    agentData = agentModule.default as AgentData;
    spriteDataUri = mapModule.default as string;
    hdSprite = (hdModule?.default as HdSprite | undefined) ?? undefined;
    console.log('[Main] Assets loaded. Animations:', Object.keys(agentData.animations).length);
  } catch (err) {
    console.error('[Main] Failed to load assets:', err);
    window.clippy.log?.('ERROR', 'Renderer.main', 'Failed to load assets', {
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack?.split('\n').slice(0, 8).join('\n') : undefined,
    });
    return;
  }

  const canvas = document.getElementById('clippy-canvas') as HTMLCanvasElement;
  const clippyCtrl = new ClippyController(canvas, spriteDataUri, agentData, hdSprite);
  const tts = new TTS();
  // Live mode (main/live.ts): Clippy's realtime voice replaces the speech voice while it is on.
  const live = new LiveClient();
  live.onSpeaking = (speaking) => { if (speaking) clippyCtrl.playNamed('Explain'); };
  // Hands-free (the default engine): the same loop, transcribed on the computer, answered by the speech voice.
  const handsFree = new HandsFreeClient(() => tts.isSpeaking());
  window.clippy.onLiveControl?.((p) => {
    if (p.action === 'start') {
      if (p.engine === 'gpt') { tts.stop(); void live.start(); } else void handsFree.start();
    } else if (p.action === 'listen') {
      if (handsFree.active) handsFree.listenWhenQuiet(); else { tts.stop(); live.listen(); }
    } else if (p.action === 'unlisten') { live.unlisten(); handsFree.unlisten(); }
    else { live.stop(); handsFree.stop(); }
  });
  window.clippy.onLiveCommand?.((ev) => live.send(ev));
  const speakAloud = (text: string): void => { if (!live.active) tts.speak(text); };
  // Saved Text-to-speech setting (or mute): what waking up restores.
  let ttsWanted = true;

  // UI language for first-run surfaces (chosen once in main from the Windows display languages).
  let LANG: Lang = 'en';
  const T = (key: Key, vars?: Record<string, string | number>): string => t(LANG, key, vars);

  try {
    const config = await window.clippy.getConfig();
    if (isLang(config.lang)) { LANG = config.lang; tts.setUiLang(LANG); }
    if (config.ttsVoice) tts.setPreferredVoice(config.ttsVoice as string);
    if (config.speechRate) tts.setRate(config.speechRate as number);
    if (config.ttsEnabled === false) { ttsWanted = false; tts.setEnabled(false); }
    // v0.20.0 (voice v1) — apply persisted TTS engine (System default /
    // OpenAI premium). If OpenAI fails at speak-time, tts.ts falls back.
    if (config.ttsEngine === 'openai') tts.setEngine('openai');
  } catch {}
  // Live engine switch from Settings → Voice.
  window.clippy.onTtsEngine?.((engine) => tts.setEngine(engine));

  // v0.16.1 — Interaction-frequency mood tracker. Every user-initiated
  // interaction (click on Clippy, sent message, drag) appends a timestamp
  // to interactionLog. Every 60s we prune to a 1hr window and recompute
  // mood: 0 in last 60min = grumpy, 5+ in last 30min = happy, else neutral.
  // The controller's own cascade can override this with drowsy/dozing
  // when truly idle; noteActivity() resets cascade so user actions always
  // win over cascade decay.
  const interactionLog: number[] = [];
  function noteUserInteraction(): void {
    interactionLog.push(Date.now());
    clippyCtrl.noteActivity();
  }
  function recomputeMood(): void {
    const now = Date.now();
    // Prune anything older than 1hr in-place
    while (interactionLog.length > 0 && now - interactionLog[0] > 3_600_000) {
      interactionLog.shift();
    }
    const inLastHour = interactionLog.length;
    const inLast30 = interactionLog.filter((t) => now - t <= 1_800_000).length;
    let next: 'happy' | 'grumpy' | 'neutral';
    if (inLast30 >= 5) next = 'happy';
    else if (inLastHour === 0) next = 'grumpy';
    else next = 'neutral';
    // Only override mood if controller isn't cascade-sleeping. drowsy/dozing
    // take precedence — user has been quiet AND no cursor movement, that's
    // a stronger signal than "0 interactions in the last hour".
    const cur = clippyCtrl.getMood();
    if (cur !== 'drowsy' && cur !== 'dozing') clippyCtrl.setMood(next);
  }
  // Recompute every 60s. Cheap (array filter on at most a few dozen entries).
  setInterval(recomputeMood, 60_000);

  let lastUserText = '';
  const bubbleCtrl = new BubbleController(async (userText) => {
    lastUserText = userText;
    noteUserInteraction(); // v0.16.1 — sent message counts as engagement
    clippyCtrl.think();
    try {
      // v0.11.29 — fire-and-forget the IPC. Brain emits 'clippy-speak' for
      // EVERY reply (including the same `response` we'd get here), and the
      // onSpeak listener below renders + speaks it. Calling bubbleCtrl.speak
      // and tts.speak here too caused EVERY message to render TWICE in the
      // bubble + speak TWICE through TTS. Per support report 573d7579.
      await window.clippy.sendMessage(userText);
    } catch {
      // v0.12.5 — visually distinct error reply + retry button.
      bubbleCtrl.speakError("Sorry, I couldn't connect right now.", () => {
        if (lastUserText) void window.clippy.sendMessage(lastUserText);
      });
      clippyCtrl.alert();
    }
  });
  handsFree.onListening = (on) => bubbleCtrl.setLiveListening(on);
  live.onListening = (on) => {
    bubbleCtrl.setLiveListening(on);
    // No bubble text here: it would replace an Approve card that is up.
  };
  // Power: the mic button talks to Live mode (main decides; false = use the recorder).
  bubbleCtrl.micIntercept = async () => (await window.clippy.liveMic?.()) === true;
  // Mac test 2026-12-17: the voice key pressed while he was still talking sent his own words.
  bubbleCtrl.onVoiceStart = () => tts.stop();

  // v0.21 — seed the chat panel with the persisted conversation (main's
  // conversation-history.json) so "Keeps history" survives a restart.
  window.clippy.getConversation?.()
    .then((rows) => bubbleCtrl.loadHistory(rows))
    .catch(() => { /* non-fatal — panel starts empty */ });

  // === IPC Event Listeners ===
  // v0.19.0 — track the rule_id of the currently-visible proactive tip so
  // "Don't suggest this again" in the context menu knows which rule to deny.
  let currentRuleId: string | undefined;

  // While he rides the real pointer his bubble stays hidden (it interrupted the work): what he
  // says is still spoken and logged, just not shown. Main ends the ride before any card the
  // user must see or click, and when the task ends.
  const ride = createRideState();
  window.clippy.onRideState?.(({ riding }) => { ride.set(riding); if (riding) bubbleCtrl.hide(); });

  window.clippy.onSpeak(({ text, animate, ruleId, tint, actions }) => {
    const safeText = text || '';
    const momentId = ruleId?.startsWith('moment:') ? ruleId.slice('moment:'.length) : '';
    if (safeText && momentId && actions?.length) {
      // A scripted little moment with buttons (scheduler.ts). Closing it with
      // no button pressed counts as ignored; three in a row = "less of this".
      bubbleCtrl.speakWithActions(safeText, actions.map((a) => ({
        label: a.label,
        variant: a.primary ? 'primary' as const : 'ghost' as const,
        onClick: () => {
          window.clippy.momentAction?.(momentId, a.action);
          bubbleCtrl.hide();
        },
      })), { tint: 'default', onDismiss: () => window.clippy.momentIgnored?.(momentId) });
      speakAloud(safeText);
    } else if (safeText) {
      if (ride.showsBubble()) bubbleCtrl.speak(safeText, tint ? { tint } : {});
      speakAloud(safeText);
    }
    if (animate) clippyCtrl.playNamed(animate);
    // Track rule source for context-menu "Don't suggest this again" / "Less of this".
    currentRuleId = ruleId;
    bubbleCtrl.contextRuleId = ruleId;
  });

  // Battery level for the low-battery moment (Electron has no API for it in main).
  void (navigator as Navigator & { getBattery?: () => Promise<{ level: number; addEventListener: (e: string, f: () => void) => void }> })
    .getBattery?.().then((b) => {
      const report = (): void => window.clippy.reportBattery?.(Math.round(b.level * 100));
      report();
      b.addEventListener('levelchange', report);
    }).catch(() => { /* no battery API: the moment never fires */ });

  // A streamed reply arriving: live text only (no voice, no history); the
  // onSpeak above replaces it with the final reply.
  window.clippy.onSpeakPartial?.(({ taskId, text }) => {
    if (!ride.showsBubble()) return;
    bubbleCtrl.showPartial(taskId, text || '');
  });

  // feat/pricing-free-tier — a /v1/turn response carrying upgrade_cta:'power'
  // (free user hit the monthly token cap, or asked for automation that needs
  // Power). Show the worker's warm Clippy line WITH a "Get Power" button that
  // opens the Power checkout. Speak it too so it reads naturally; the button
  // is the affordance. Don't nag: the buttons show at most once per 24 h per
  // session — later hits still show Clippy's line, just without them.
  // v0.22 — the card also says when free tokens come back, and the button
  // carries the $1-first-month offer while it runs (upgrade-card.ts).
  const UPGRADE_PROMPT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
  let lastUpgradePromptAt = 0;
  window.clippy.onUpgrade?.(({ text, power_pass_available, power_pass_used, reset_date }) => {
    const upgradeAction = {
      label: powerOfferLabel(),
      variant: 'primary' as const,
      onClick: (btn: HTMLButtonElement) => {
        // Respond on the press: grey out and say what is happening (also stops a double click opening checkout twice).
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = T('checkout.opening');
        const restore = () => { btn.disabled = false; btn.textContent = label; };
        // Checkout runs in main; needs_email opens the setup window by itself.
        void window.clippy.upgrade?.('power').then((r) => {
          if (r.status === 'opened') bubbleCtrl.speak(T('checkout.opened'));
          else if (r.status === 'error') bubbleCtrl.speakError(T('checkout.error'));
          else restore();
        }).catch(() => bubbleCtrl.speakError(T('checkout.error')));
      },
    };
    const reset = resetLine(reset_date, Date.now());
    const safeText = `${text || "I'm tapped out on free tokens this month."}${reset ? ` ${reset}` : ''}`;
    // A power_pass_used reply ("comes back tomorrow — want Power all the
    // time?") always shows the CTA: the user just spent today's pass.
    const cooledDown = Date.now() - lastUpgradePromptAt < UPGRADE_PROMPT_COOLDOWN_MS && !power_pass_used;
    if (power_pass_available === true) {
      // v0.21 — free daily Power pass. Offered whenever the server says it's
      // still unused today (not subject to the 24 h upsell cooldown — it's a
      // perk, not a nag). Clicking re-runs the last request with
      // power_pass:true on every turn of that task (brain.ts).
      bubbleCtrl.speakWithActions(safeText, [
        { label: "⚡ Use a free Power request", variant: 'primary', onClick: () => {
          bubbleCtrl.showThinking();
          clippyCtrl.think();
          void window.clippy.usePowerPass?.();
        } },
        { ...upgradeAction, variant: 'ghost' },
      ], { tint: 'default' });
    } else if (cooledDown) {
      bubbleCtrl.speak(safeText);
    } else {
      lastUpgradePromptAt = Date.now();
      bubbleCtrl.speakWithActions(safeText, [
        upgradeAction,
        // No-op onClick so "Maybe later" dismisses without sending stray text.
        { label: 'Maybe later', variant: 'ghost', onClick: () => { bubbleCtrl.hide(); } },
      ], { tint: 'default' });
    }
    speakAloud(safeText);
    clippyCtrl.playNamed('Alert');
  });
  // Tell main when the user is mid-conversation (draft, open chat, prompt waiting)
  // so idle update restarts don't land on top of it.
  let reportedBusy = false;
  setInterval(() => {
    const busy = bubbleCtrl.isBusyForPrompt();
    if (busy !== reportedBusy) { reportedBusy = busy; window.clippy.setBubbleBusy?.(busy); }
  }, 2000);
  // v0.21 — "⚡ Power" pill while a pass task runs; main clears it at task end.
  const powerPill = document.getElementById('power-pass-pill');
  window.clippy.onPowerPass?.((active) => powerPill?.classList.toggle('hidden', !active));

  // Phase 3 guardrails — "Can I …?" before a gated tool runs. Approve/Deny
  // answer by id; replacing or hiding the bubble while pending counts as
  // Deny. TTS says only the generic line — never the args.
  // A countdown under the buttons shows main's auto-deny timeout
  // (approval.ts APPROVAL_TIMEOUT_MS); at zero the prompt closes as Deny.
  window.clippy.onApprovalRequest?.(({ id, summary, reason, timeoutMs }) => {
    let answered = false;
    let tick: ReturnType<typeof setInterval> | null = null;
    const answer = (approved: boolean) => {
      if (tick) { clearInterval(tick); tick = null; }
      if (answered) return;
      answered = true;
      void window.clippy.respondApproval(id, approved);
    };
    // Summaries start with a capitalized verb ("Click 'Send'"): "Can I click 'Send'?".
    const action = String(summary).replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase());
    // The banner's first line is its title, the rest its body (splitBanner).
    bubbleCtrl.speakWithActions(`Can I **${action}**?${reason ? `\n${reason}` : ''}`, [
      { label: 'Approve', variant: 'primary', onClick: () => { answer(true); bubbleCtrl.showThinking(); } },
      { label: 'Deny', variant: 'ghost', onClick: () => { answer(false); bubbleCtrl.hide(); } },
    ], { sticky: true, onDismiss: () => answer(false) });
    const total = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 60_000;
    const deadline = Date.now() + total;
    const countdown = document.createElement('span');
    countdown.className = 'approval-countdown';
    countdown.innerHTML = '<span class="approval-countdown-text"></span><span class="approval-countdown-bar" aria-hidden="true"><i></i></span>';
    const text = countdown.querySelector<HTMLElement>('.approval-countdown-text')!;
    countdown.querySelector<HTMLElement>('.approval-countdown-bar i')!.style.animationDuration = `${total}ms`;
    const render = () => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      text.textContent = `Auto-deny in ${left}s`;
      countdown.toggleAttribute('data-urgent', left <= 10); // last ten seconds: rose, and it stays
      return left;
    };
    render();
    document.getElementById('bubble-actions')?.appendChild(countdown);
    tick = setInterval(() => {
      // Bubble replaced (new prompt, reply, hide) — onDismiss already denied.
      if (!countdown.isConnected) { if (tick) clearInterval(tick); tick = null; return; }
      if (render() === 0) { answer(false); bubbleCtrl.hide(); }
    }, 1000);
    speakAloud("Can I go ahead?");
    clippyCtrl.playNamed('GetAttention');
  });

  // Closing the bubble with its X means "stop": end any speech still playing too.
  // (Report a0280c48: he kept talking after the user closed him.)
  document.getElementById('bubble-close')?.addEventListener('click', () => tts.stop());

  window.clippy.onModeChange((mode) => {
    if (mode === 'sleep') {
      bubbleCtrl.hide();
      clippyCtrl.sleep();
      tts.setEnabled(false);
    } else {
      tts.setEnabled(ttsWanted);
      clippyCtrl.wake();
      bubbleCtrl.speak("I'm awake and ready to help!");
      tts.speak("I'm awake and ready to help!");
    }
  });

  // "hey clippy" typed anywhere: he answers the call out loud, ready to type.
  // (A wake from sleep says "I'm awake" first; this line supersedes it.)
  window.clippy.onSummonChat(() => {
    const line = 'You summoned me? Here I am. What can I do?';
    bubbleCtrl.speak(line, { autoState: 'standard' });
    bubbleCtrl.focusInput();
    clippyCtrl.playNamed('Greeting');
    tts.speak(line);
  });

  window.clippy.onTtsToggle((enabled) => { ttsWanted = enabled; tts.setEnabled(enabled); });
  window.clippy.onSpeechRate((rate) => tts.setRate(rate));

  // v0.16.0 — load pitch + volume on launch + listen for live updates.
  try {
    const cfg2 = await window.clippy.getConfig();
    if (typeof cfg2.speechPitch === 'number') tts.setPitch(cfg2.speechPitch);
    if (typeof cfg2.speechVolume === 'number') tts.setVolume(cfg2.speechVolume);
  } catch { /* defaults applied */ }
  window.clippy.onSpeechPitch?.((p) => tts.setPitch(p));
  window.clippy.onSpeechVolume?.((v) => tts.setVolume(v));
  window.clippy.onSpeechVoice?.((v) => tts.setPreferredVoice(v));
  // v0.12.3 — apply persisted bubble auto-hide on startup + on change.
  // v0.19.0 PR-2 — also apply bubbleDefaultState + bubblePinned. Same
  // config call, so we fold both into the existing try/catch.
  try {
    const cfg = await window.clippy.getConfig();
    const ms = Number(cfg.bubbleAutoHideMs);
    if (Number.isFinite(ms) && ms >= 0) bubbleCtrl.setAutoHideMs(ms);
    const defState = cfg.bubbleDefaultState;
    if (defState === 'compact' || defState === 'standard') {
      bubbleCtrl.setDefaultState(defState);
    }
    if (cfg.bubblePinned === true) bubbleCtrl.setPinned(true);
  } catch { /* config not available; keep defaults */ }
  window.clippy.onBubbleAutoHide?.((ms) => bubbleCtrl.setAutoHideMs(ms));
  window.clippy.onBubbleDefaultState?.((s) => bubbleCtrl.setDefaultState(s));
  window.clippy.onBubblePinned?.((p) => bubbleCtrl.setPinned(p));
  // v0.20.0-alpha.14 — main flips the bubble side (above/below Clippy) when
  // he's near a screen edge; renderer toggles the tail to keep it pointing
  // at him.
  window.clippy.onBubbleSide?.((side) => bubbleCtrl.setSide(side));

  window.clippy.onPlayAnimation((name) => clippyCtrl.playNamed(name));

  // v0.16.0 — task-in-progress animation loop. Replaces the prior one-shot
  // 'Thinking' that froze Clippy during long tasks. Brain emits at handleUser
  // Message entry and finally{}.
  window.clippy.onWorkingStart?.(() => { clippyCtrl.startWorkingLoop(); bubbleCtrl.setWorking(true); });
  window.clippy.onWorkingStop?.((p) => { clippyCtrl.stopWorkingLoop(); bubbleCtrl.setWorking(false, p?.outcome); });

  // No step ticker (owner, 2026-11-19: "no pill for when hes working"): the
  // sprite's working loop above is the only busy signal; main's task:step
  // events are not shown.

  // v0.17.0 — voice input wiring. Bubble owns the Recorder; main wires
  // the sprite animation hook (so Hearing_1 plays while we record) and
  // the global push-to-talk hotkey IPC (main → renderer voice-start/stop).
  bubbleCtrl.setAnimCallback((name) => clippyCtrl.playNamed(name));
  // Apply persisted voice-enabled config
  try {
    const cfgV = await window.clippy.getConfig();
    if (cfgV.voiceEnabled === false) bubbleCtrl.setVoiceEnabled(false);
  } catch { /* defaults — voice enabled */ }
  window.clippy.onVoiceToggle?.((enabled) => bubbleCtrl.setVoiceEnabled(enabled));
  window.clippy.onVoiceStart?.(() => { void bubbleCtrl.startVoice(); });
  window.clippy.onVoiceStop?.(() => { void bubbleCtrl.stopVoice(); });

  // v0.16.0 — cursor-look. Main process pumps cursor position at 1Hz when
  // idle; we periodically (max once per 8s) glance toward the cursor with
  // the appropriate Look* animation. High-lifelikeness, low cost.
  // During play-tag mode, this listener is overridden by the tag controller.
  // v0.16.1 — also drives the sleep-cascade ticker: any cursor delta > 5px
  // counts as "activity" and resets drowsy/dozing back to neutral.
  let lastLookAt = 0;
  let playTagActive = false;
  let lastCursorMx = -9999;
  let lastCursorMy = -9999;

  function handleCursorPos(pos: { cx: number; cy: number; mx: number; my: number }): void {
    // v0.16.1 — activity detection (runs even when Clippy is mid-action so
    // sleep cascade still resets while a "What can I help you with" bubble
    // is showing). Threshold 5px filters out noise like sub-pixel jitter
    // and tablet-stylus jitter.
    if (lastCursorMx !== -9999) {
      const moveDist = Math.hypot(pos.mx - lastCursorMx, pos.my - lastCursorMy);
      if (moveDist > 5) clippyCtrl.noteActivity();
    }
    lastCursorMx = pos.mx;
    lastCursorMy = pos.my;
    // v0.16.1 — step the sleep cascade each tick. Cheap (just a Date.now()
    // diff + maybe a mood mutation). Happens regardless of working/sleeping
    // because the controller's own guards handle those cases internally.
    clippyCtrl.tickSleepCascade();

    if (playTagActive) return; // tag controller handles cursor below
    // Don't interrupt: skip if Clippy is mid-action or mid-working-loop or sleeping
    if ((clippyCtrl as unknown as { isPlayingAction: boolean }).isPlayingAction) return;
    if ((clippyCtrl as unknown as { isWorking: boolean }).isWorking) return;
    if ((clippyCtrl as unknown as { isSleeping: boolean }).isSleeping) return;
    // v0.16.1 — also skip look-glances when dozing (Clippy is "asleep" via
    // cascade; a passing cursor shouldn't yank him alert without real
    // activity, which already reset mood above).
    if (clippyCtrl.getMood() === 'dozing') return;
    // v0.16.2 — bumped from 8s to 25s. Was too eager: Clippy glanced every
    // 8s any time the cursor was > 80px away, which on a 1440p monitor is
    // ALWAYS. Combined with idle cycle + working loop this made Clippy
    // feel jittery. 25s + the cursor-pos pump only firing on actual cursor
    // delta means a stationary user gets a calm Clippy.
    if (Date.now() - lastLookAt < 25000) return;
    const dx = pos.mx - pos.cx;
    const dy = pos.my - pos.cy;
    const dist = Math.hypot(dx, dy);
    if (dist < 80) return; // cursor on top of Clippy — don't look "at self"
    lastLookAt = Date.now();
    const angleDeg = Math.atan2(dy, dx) * 180 / Math.PI;
    if (angleDeg > -45 && angleDeg <= 45) clippyCtrl.playNamed('LookRight');
    else if (angleDeg > 45 && angleDeg <= 135) clippyCtrl.playNamed('LookDown');
    else if (angleDeg > 135 || angleDeg <= -135) clippyCtrl.playNamed('LookLeft');
    else clippyCtrl.playNamed('LookUp');
  }

  // v0.16.0 — play-tag. Brain detects "wanna play tag" / "let's play tag"
  // / "tag, you're it" in the user's message and emits play-tag-start.
  // Renderer then chases the cursor by calling window.clippy.moveWindow
  // with a flee/seek vector. Caught when overlap < 30px.
  window.clippy.onPlayTagStart?.(() => {
    playTagActive = true;
    clippyCtrl.playNamed('Searching');
    bubbleCtrl.speak("You can't catch me! 📎");
  });
  window.clippy.onPlayTagStop?.(() => {
    playTagActive = false;
  });
  function handleTagCursor(pos: { cx: number; cy: number; mx: number; my: number }): void {
    if (!playTagActive) return;
    const dx = pos.mx - pos.cx;
    const dy = pos.my - pos.cy;
    const dist = Math.hypot(dx, dy);
    if (dist < 35) {
      // Caught!
      playTagActive = false;
      clippyCtrl.playNamed('Congratulate');
      bubbleCtrl.speak(`Tag! You got me! 📎`);
      return;
    }
    // Flee — move opposite to cursor + a touch of jitter so Clippy doesn't
    // run dead-straight (boring) and doesn't get cornered against the edge.
    const speed = 10;
    const nx = -(dx / dist) * speed + (Math.random() - 0.5) * 6;
    const ny = -(dy / dist) * speed + (Math.random() - 0.5) * 6;
    window.clippy.moveWindow(Math.round(nx), Math.round(ny));
  }

  window.clippy.onCursorPos?.((pos) => {
    handleCursorPos(pos);
    handleTagCursor(pos);
  });

  // v0.21 — local mini-games (main/games.ts drives them; this side only
  // renders bubble lines / buttons and reports clicks + Esc).
  let activeGame: 'catch' | 'hide' | 'rps' | null = null;
  window.clippy.onGameState?.(({ game }) => {
    activeGame = game;
    if (game) playTagActive = false;
  });
  window.clippy.onGameSay?.(({ text, animate, hideBubble }) => {
    if (hideBubble) bubbleCtrl.hide();
    if (text) bubbleCtrl.speak(text);
    if (animate) clippyCtrl.playNamed(animate);
  });
  window.clippy.onGamePrompt?.(({ text, actions, animate }) => {
    bubbleCtrl.speakWithActions(text, actions.map((a) => ({
      label: a.label,
      variant: a.value.startsWith('rps:') || a.value.startsWith('start:') || a.value === 'again' ? 'primary' : 'ghost',
      onClick: () => { void window.clippy.gameAction?.(a.value); },
    })), { sticky: true, tint: 'default' });
    if (animate) clippyCtrl.playNamed(animate);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeGame) void window.clippy.gameAction?.('stop:esc');
  });

  // === v0.19.0 PR-6 — first-5-wins overlay (post-onboarding) ==========
  // The scripted first run (below) opens this at its last step. We surface a non-modal pop-up
  // above Clippy's bubble with the same 5 chips as step 6. Click any
  // chip and the overlay fires the prompt as a normal user message via
  // 'first-win-chip', then closes itself.
  //
  // The chip list is the same FIRST_WINS catalog the onboarding window
  // renders, imported lazily to avoid pulling the whole catalog module
  // unless we actually need it.
  let firstWinOverlayEl: HTMLElement | null = null;
  async function showFirstWinOverlay(opts: { silent?: boolean } = {}): Promise<void> {
    if (firstWinOverlayEl) return; // already showing — re-trigger is no-op
    const { paidFirstWins } = await import('./app-catalog');
    let plan = '';
    try { plan = String((await window.clippy.getConfig()).plan || ''); } catch { /* free-safe chips */ }
    firstWinOverlayEl = document.createElement('div');
    firstWinOverlayEl.id = 'first-win-overlay';
    const header = document.createElement('div');
    header.id = 'first-win-overlay-header';
    const headerLabel = document.createElement('span');
    headerLabel.textContent = T('hello');
    header.appendChild(headerLabel);
    const closeBtn = document.createElement('button');
    closeBtn.id = 'first-win-overlay-close';
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', T('close'));
    closeBtn.addEventListener('click', dismissFirstWinOverlay);
    header.appendChild(closeBtn);
    firstWinOverlayEl.appendChild(header);
    // Two free chips in the user's language (label and prompt, so the answer comes back in it), then Power chips.
    const chips = [
      { label: T('chip.screen'), prompt: T('chip.screen.prompt') },
      { label: T('chip.reply'), prompt: T('chip.reply.prompt') },
      ...paidFirstWins(plan),
    ];
    for (const chip of chips) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'first-win-chip';
      btn.textContent = chip.label;
      btn.addEventListener('click', async () => {
        // Disable the whole row so a fast-double-click doesn't fire two
        // first-turn messages. The overlay tears down immediately on a
        // successful pump.
        firstWinOverlayEl!.querySelectorAll('button').forEach((b) => (b as HTMLButtonElement).disabled = true);
        try {
          await window.clippy.fireFirstWinChip?.(chip.prompt);
        } catch { /* main logs */ }
        dismissFirstWinOverlay();
      });
      firstWinOverlayEl.appendChild(btn);
    }
    const hint = document.createElement('div');
    hint.id = 'first-win-overlay-hint';
    hint.textContent = T('hello.hotkey', { hotkey: acceleratorLabel(VOICE_ACCELERATOR_DEFAULT, (navigator.platform || '').toLowerCase().includes('mac') ? 'mac' : 'win') });
    firstWinOverlayEl.appendChild(hint);
    document.body.appendChild(firstWinOverlayEl);
    // The "try me" line is spoken once, here; the header only shows it.
    if (!opts.silent) {
      clippyCtrl.playNamed('GetAttention');
      bubbleCtrl.speak(T('hello'));
      tts.speak(T('hello'));
    }
  }
  function dismissFirstWinOverlay(): void {
    const el = firstWinOverlayEl;
    if (!el) return;
    firstWinOverlayEl = null;
    if (reducedMotion()) { el.remove(); return; }
    // Leaves the way it came in: down and out, 150 ms.
    el.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(8px)' }],
      { duration: DUR.fast, easing: EASE_OUT }).finished.then(() => el.remove(), () => el.remove());
  }

  // === Scripted first run (first-run.ts) ================================
  // Main builds the lines (wake-up, name reaction, plan line, follow-up); this
  // plays them: animation + bubble + voice, each line advancing once the
  // previous one has been spoken (+0.6 s), or after a fixed pause when the
  // voice is off. A click or a key press during the wake-up jumps to the
  // sticky name question, which opens the input with a "Type your name" hint.
  let scriptToken = 0;
  let scriptSkip = false;
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  async function waitSpoken(text: string, token: number): Promise<void> {
    const live = () => !scriptSkip && token === scriptToken;
    await sleep(250); // give the voice a moment to start
    if (tts.isEnabled() && tts.isSpeaking()) {
      const until = Date.now() + 20_000;
      while (tts.isSpeaking() && live() && Date.now() < until) await sleep(100);
      if (live()) await sleep(AFTER_SPEECH_MS);
    } else {
      const end = Date.now() + silentGapMs(text);
      while (Date.now() < end && live()) await sleep(100);
    }
  }

  function playLine(line: ScriptLine, sticky: boolean, token: number): void {
    const anims = Array.isArray(line.animate) ? line.animate : [line.animate];
    if (anims[0]) clippyCtrl.playNamed(anims[0]);
    anims.slice(1).forEach((name, i) => setTimeout(() => { if (token === scriptToken) clippyCtrl.playNamed(name); }, 1100 * (i + 1)));
    bubbleCtrl.speak(line.text, { autoState: 'standard', sticky });
    tts.speak(line.text);
  }

  async function playFirstRunScript(p: ScriptPayload): Promise<void> {
    const token = ++scriptToken;
    scriptSkip = false;
    const asking = !!p.askName;
    const skip = () => { scriptSkip = true; };
    if (asking) {
      document.addEventListener('pointerdown', skip, true);
      document.addEventListener('keydown', skip, true);
    } else {
      bubbleCtrl.setInputPlaceholder(null); // the name was answered: normal placeholder again
    }
    try {
      if (p.intro) clippyCtrl.playNamed(p.intro);
      if (p.startDelayMs) await sleep(p.startDelayMs);
      for (let i = 0; i < p.lines.length; i++) {
        if (token !== scriptToken) return;
        const line = p.lines[i];
        const last = i === p.lines.length - 1;
        if (scriptSkip && asking && !last) continue; // jump straight to the question
        const sticky = asking && last;
        playLine(line, sticky, token);
        if (sticky) {
          bubbleCtrl.setInputPlaceholder(p.askName!);
          bubbleCtrl.focusInput();
          return;
        }
        await waitSpoken(line.text, token);
      }
      if (token !== scriptToken) return;
      if (p.chips === 'speak') await showFirstWinOverlay();
      else if (p.chips === 'silent') await showFirstWinOverlay({ silent: true });
    } finally {
      document.removeEventListener('pointerdown', skip, true);
      document.removeEventListener('keydown', skip, true);
    }
  }
  window.clippy.onFirstRunScript?.((payload) => { void playFirstRunScript(payload); });

  // When a chip fires (from either the onboarding step-6 OR the overlay
  // here), main.ts pumps that string back to the renderer via
  // 'first-win-chip'. We route it through the same path as a typed
  // message — bubble speak, animate, fire IPC sendMessage. This way the
  // brain treats it as the user's first ask, contextual suggestions can
  // tune off it, and chat history is populated correctly.
  window.clippy.onFirstWinChip?.((text) => {
    if (!text) return;
    dismissFirstWinOverlay();
    bubbleCtrl.speak(text);
    clippyCtrl.think();
    void (async () => {
      try { await window.clippy.sendMessage(text); }
      catch { bubbleCtrl.speakError("Sorry, I couldn't connect right now."); clippyCtrl.alert(); }
    })();
  });

  // === Auto-update (explicit bubble buttons, NO click hijacking) ===
  // v0.21 — the previous "click me to download/restart" flag stayed armed
  // long after the bubble auto-hid, so a later click meant to open the chat
  // started a download or quit the app to install. Offers are now buttons;
  // "Later" snoozes the offer in main (24h / until relaunch). A downloaded
  // update is also reachable from the tray ("Restart to update") and
  // installs when the user quits Clippy — never on a click.
  const later = (version: string) => ({
    label: 'Later',
    variant: 'ghost' as const,
    onClick: () => { void window.clippy.snoozeUpdate(version); bubbleCtrl.hide(); },
  });

  // v0.22 — one-shot notices, pulled now that the listeners are up: a crash
  // recovery (window.ts) wins over what's new (whats-new.ts).
  const showWhatsNew = ({ version, notes }: { version: string; notes: string[] }) => {
    clippyCtrl.playNamed('GetAttention');
    bubbleCtrl.speakWithActions(`I just updated to **v${version}**! What's new:\n${notes.map((n) => `- ${n}`).join('\n')}`, [
      { label: 'Nice!', variant: 'primary', onClick: () => { bubbleCtrl.hide(); } },
      { label: 'Full changelog', variant: 'ghost', onClick: () => { void window.clippy.openExternalUrl('https://clippyai.app/changelog'); } },
    ], { sticky: true, tint: 'default' });
  };
  const showRecovered = () => {
    clippyCtrl.playNamed('Alert');
    bubbleCtrl.speakWithActions("Whoa, I tripped over my own paperclip there. I'm back! Want to tell the team what happened?", [
      { label: 'Send a report', variant: 'primary', onClick: () => { void window.clippy.openReport?.(); bubbleCtrl.hide(); } },
      { label: 'Not now', variant: 'ghost', onClick: () => { bubbleCtrl.hide(); } },
    ], { sticky: true, tint: 'default' });
  };
  void (async () => {
    try {
      if (await window.clippy.takeRecovered?.()) { showRecovered(); return; }
      const news = await window.clippy.takeWhatsNew?.();
      if (news) showWhatsNew(news);
    } catch { /* non-fatal — no notice */ }
  })();

  window.clippy.onUpdateAvailable((version) => {
    clippyCtrl.playNamed('GetAttention');
    bubbleCtrl.speakWithActions(`v${version} is available! 📎`, [
      {
        label: 'Download',
        variant: 'primary',
        onClick: () => {
          bubbleCtrl.speak('Downloading update...');
          clippyCtrl.playNamed('Searching');
          void window.clippy.downloadUpdate();
        },
      },
      later(version),
    ], { tint: 'default' });
  });

  window.clippy.onUpdateReady((version, stale) => {
    if (stale) {
      // Windows installs by itself; this only fires when an update has waited for days. No voice.
      bubbleCtrl.speakWithActions(`I have an update ready (v${version}). It takes about 20 seconds.`, [
        { label: 'Restart now', variant: 'primary', onClick: () => { bubbleCtrl.speak('Installing update, restarting...'); void window.clippy.installUpdate(); } },
        later(version),
      ], { tint: 'default' });
      return;
    }
    clippyCtrl.playNamed('GetAttention');
    bubbleCtrl.speakWithActions(`v${version} is ready! 📎`, [
      {
        label: 'Restart to update',
        variant: 'primary',
        onClick: () => {
          bubbleCtrl.speak('Installing update, restarting...');
          void window.clippy.installUpdate();
        },
      },
      later(version),
    ], { tint: 'default' });
    tts.speak('Update ready!');
  });

  // Auto-update silent-failure fallback: after two failed quitAndInstall
  // attempts for the same version (e.g. Gatekeeper blocking the installer),
  // we stop retrying and send the user to the download page on R2
  // (download.clippyai.app, never GitHub) to install manually. Breaks the
  // update loop.
  window.clippy.onUpdateFailed(({ version }) => {
    // v0.19.0 PR-2.2 — guard against empty/unknown version. Main is
    // supposed to suppress the bubble entirely in that case (see
    // updater.ts on('error') handler), but defense-in-depth: never
    // ship the phrase "vunknown" in a user-facing speech bubble.
    if (!version || version === 'unknown' || version === '0.0.0') return;
    clippyCtrl.playNamed('GetAttention');
    bubbleCtrl.speakWithActions(`Auto-update to v${version} isn't working on this machine. 📎`, [
      {
        label: 'Open download page',
        variant: 'primary',
        onClick: () => {
          bubbleCtrl.speak(`Opening the download page for v${version}...`);
          void window.clippy.openManualUpdate();
        },
      },
      later(version),
    ], { tint: 'default' });
  });

  // === Drag + Click handling ===
  // v0.16.1 — Drag inertia. Capture per-mousemove (timestamp, dx, dy) in a
  // small ring buffer; on mouseup compute velocity from the last ~120ms of
  // motion and apply a friction-only decay loop until vx,vy < 0.5. Calls
  // window.clippy.moveWindow with integer deltas just like a live drag.
  // The main process bounds-clamps so we can't fling Clippy offscreen.
  // v0.16.2 — removed gravity from the loop (was causing infinite fall).
  let isDragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let hasMoved = false;
  // Ring buffer of recent drag samples for velocity calculation.
  type DragSample = { t: number; dx: number; dy: number };
  const dragSamples: DragSample[] = [];
  let inertiaRAF: number | null = null;
  // He notices being moved (drag-react.ts): looks where he is pulled, and
  // reacts to the drop. Scripted, no AI.
  const dragState = emptyDragState();
  const dragTimes: number[] = [];
  let dragScreen = '';
  let lastLook = '';
  let dragLookAt = 0;
  let releaseSpeed = 0;
  type ScreenPos = Screen & { availLeft: number; availTop: number };
  const screenKey = (): string => { const sc = window.screen as ScreenPos; return `${sc.availLeft},${sc.availTop},${sc.availWidth}`; };

  function stopInertia(): void {
    if (inertiaRAF !== null) {
      cancelAnimationFrame(inertiaRAF);
      inertiaRAF = null;
    }
  }

  canvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    stopInertia(); // grabbing during inertia cancels it
    isDragging = true;
    hasMoved = false;
    dragStartX = e.screenX;
    dragStartY = e.screenY;
    dragSamples.length = 0;
    dragScreen = screenKey();
    lastLook = '';
    releaseSpeed = 0;
    canvas.style.cursor = 'grabbing';
  });

  // Expanded window: the strip left of Clippy is transparent, so let desktop clicks
  // through it. Forwarded mouse-moves keep arriving while ignoring, which is how we
  // turn it back off. Never while dragging (the drag starts on the sprite anyway).
  let clickThrough = false;
  // Any state change: turn click-through off in main too (not just our copy), so the two
  // can never disagree while the pointer is parked on the strip.
  const bubbleEl = document.getElementById('bubble');
  if (bubbleEl) new MutationObserver(() => {
    if (clickThrough) { clickThrough = false; window.clippy.setWindowIgnoreMouse?.(false); }
  }).observe(bubbleEl, { attributes: true, attributeFilter: ['data-state'] });
  document.addEventListener('mousemove', (e) => {
    if (isDragging) return;
    const expandedOpen = document.getElementById('bubble')?.getAttribute('data-state') === 'expanded';
    const target = e.target as Element | null;
    // Only the bare page (html/body) is the transparent strip; anything drawn on it
    // (panel, Clippy, the first-run overlay, …) stays clickable.
    const want = expandedOpen && (target === document.body || target === document.documentElement);
    if (want !== clickThrough) {
      clickThrough = want;
      window.clippy.setWindowIgnoreMouse?.(want);
    }
  });

  document.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    const dx = e.screenX - dragStartX;
    const dy = e.screenY - dragStartY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      hasMoved = true;
      window.clippy.moveWindow(dx, dy, true);
      // Record sample for velocity. Keep ring buffer ≤ 8 entries (200-300ms
      // of motion at 60Hz mousemove); older samples get dropped to keep
      // velocity reactive to recent flick direction, not the whole drag.
      dragSamples.push({ t: performance.now(), dx, dy });
      if (dragSamples.length > 8) dragSamples.shift();
      // Look the way he is being pulled (a few times a second, on a change).
      const t = performance.now();
      if (t - dragLookAt > 350 && !bubbleCtrl.isWorking()) {
        const sx = dragSamples.reduce((a, p) => a + p.dx, 0);
        const sy = dragSamples.reduce((a, p) => a + p.dy, 0);
        const look = lookFor(sx, sy);
        if (look && look !== lastLook) { clippyCtrl.playNamed(look); lastLook = look; }
        dragLookAt = t;
      }
      dragStartX = e.screenX;
      dragStartY = e.screenY;
    }
  });

  document.addEventListener('mouseup', () => {
    if (isDragging && hasMoved) {
      // v0.16.1 — End of a real drag: launch inertia from buffered velocity.
      // Compute average dx/dy per ms over the last ~120ms of samples, then
      // feed that into the RAF-driven flick loop. Friction 0.92 per frame
      // gives a ~500ms decay at 60Hz; that's snappy without feeling broken.
      const now = performance.now();
      const recent = dragSamples.filter((s) => now - s.t < 120);
      if (recent.length >= 2) {
        const span = Math.max(16, recent[recent.length - 1].t - recent[0].t);
        const sumDx = recent.reduce((s, p) => s + p.dx, 0);
        const sumDy = recent.reduce((s, p) => s + p.dy, 0);
        // Velocity in px per 16ms-frame
        let vx = (sumDx / span) * 16;
        let vy = (sumDy / span) * 16;
        // Cap fling speed so a vigorous flick can't teleport Clippy.
        const MAX_V = 40;
        const mag = Math.hypot(vx, vy);
        releaseSpeed = mag;
        if (mag > MAX_V) { vx = vx / mag * MAX_V; vy = vy / mag * MAX_V; }
        // Only animate inertia if the user actually flicked, not a slow lift.
        if (mag > 4) {
          // BUG FIX from v0.16.1: previously we added GRAVITY=0.6 per frame to
          // vy. With FRICTION=0.92, gravity's terminal velocity is
          // 0.6/(1-0.92) = 7.5 px/frame — well above the 1.0 termination
          // threshold. Result: ANY drag triggered an infinite vy=7.5 fall
          // until the main-process window-bounds clamp parked Clippy at the
          // bottom of the screen. Per support report e8f2fb63 — "when clippy
          // is moved, he falls to the bottom of the desktop".
          //
          // Friction-only inertia: a flick decays naturally, Clippy stays
          // where you put him. Desktop pets don't need gravity — the window
          // is alwaysOnTop, no floor metaphor applies.
          const FRICTION = 0.92;
          const step = () => {
            vx *= FRICTION;
            vy *= FRICTION;
            window.clippy.moveWindow(Math.round(vx), Math.round(vy));
            if (Math.abs(vx) < 0.5 && Math.abs(vy) < 0.5) {
              inertiaRAF = null;
              return;
            }
            inertiaRAF = requestAnimationFrame(step);
          };
          inertiaRAF = requestAnimationFrame(step);
        }
      }
      dragSamples.length = 0;
      noteUserInteraction(); // dragging counts as engagement
      // React once the fling has settled, so the edge and screen checks see where he landed.
      const dropAt = Date.now();
      dragTimes.push(dropAt);
      while (dragTimes.length && dropAt - dragTimes[0] > 30_000) dragTimes.shift();
      const speed = releaseSpeed;
      const startScreen = dragScreen;
      setTimeout(() => {
        if (bubbleCtrl.isWorking()) return; // mid-task: don't interrupt it
        const s = window.screen as ScreenPos;
        const edge = 40;
        const nearEdge = window.screenX - s.availLeft < edge || window.screenY - s.availTop < edge
          || s.availLeft + s.availWidth - (window.screenX + window.outerWidth) < edge
          || s.availTop + s.availHeight - (window.screenY + window.outerHeight) < edge;
        const r = reactToDrop({ speed, dragsRecent: dragTimes.length, changedScreen: screenKey() !== startScreen, nearEdge }, dragState, Date.now());
        clippyCtrl.playNamed(r.animation);
        if (r.line && !bubbleCtrl.isOpen()) bubbleCtrl.speak(r.line, { ephemeral: true });
      }, 650);
    }
    if (isDragging && !hasMoved) {
      // Single click on Clippy
      console.log('[Main] Clippy clicked!');
      noteUserInteraction(); // v0.16.1 — click counts as engagement

      // Barge-in (report 2026-06-15: "clippy kept talking… when a user clicks
      // on him he should stop talking and engage"). A click ALWAYS interrupts
      // whatever Clippy is currently saying, on either TTS engine.
      const wasSpeaking = tts.isSpeaking();
      tts.stop();

      const action = clickAction({ activeGame, wasSpeaking, working: bubbleCtrl.isWorking(), bubbleOpen: bubbleCtrl.isOpen() });
      if (action === 'game-found') {
        // v0.21 — hide-and-seek: clicking him = found. Don't open the chat.
        void window.clippy.gameAction?.('found');
      } else if (action === 'stop') {
        // Mid-task: the click is Stop (same path as the composer's Stop
        // button). minimize() first so a pending approval is answered Deny.
        bubbleCtrl.minimize();
        void window.clippy.stopTask?.().catch(() => { /* non-fatal — task ends on its own */ });
      } else if (action === 'close') {
        // The text box is open: it recoils into him. Draft and history stay;
        // a prompt still waiting counts as dismissed.
        bubbleCtrl.minimize();
      } else if (action === 'engage') {
        // Interrupted mid-speech: yield to the user. Keep the reply text
        // visible and just open the input — don't talk over them with a
        // canned prompt.
        bubbleCtrl.engageForReply();
        clippyCtrl.wave();
      } else {
        // Normal click — open the chat panel (recent conversation + composer).
        bubbleCtrl.openChat();
        clippyCtrl.wave();
      }
    }
    isDragging = false;
    canvas.style.cursor = 'pointer';
  });

  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    // v0.19.0 — pass the current rule_id (if any) so the context menu can
    // show "Don't suggest this again" for rule-fired tips.
    window.clippy.showContextMenu(currentRuleId);
  });

  console.log('[Main] ClippyAI renderer initialized successfully');
}

init();
