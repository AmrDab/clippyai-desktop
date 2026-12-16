/**
 * Live mode (Power): talk to Clippy while he works.
 *
 * GPT-Live is Clippy's voice (realtime, full duplex, interruptible). It has no
 * tools: when the user asks for something it delegates, and we run what the
 * user said through the normal Power task (runUserMessage → brain → /v1/turn →
 * approvals). Each step goes back into the voice session as quiet progress
 * (session.thinking.append) and the result is spoken (session.commentary.append).
 *
 * The WebRTC connection lives in the bubble's page (renderer/live.ts). The
 * server (/v1/live/session) forwards the SDP offer with its key and checks the
 * plan and the monthly minutes; audio goes straight between the app and OpenAI.
 *
 * Hands-free (the default engine, owner 2026-12-16: no paid voice): the page
 * (renderer/handsfree.ts) transcribes each request on the computer and sends it
 * as 'local.heard'; it runs as a normal request, Clippy's speech voice answers,
 * and the mic reopens when the task is done. GPT-Live stays for dev runs with
 * CLIPPY_LIVE_ENGINE=gpt.
 */

import { app, BrowserWindow, ipcMain, systemPreferences } from 'electron';
import { randomUUID } from 'crypto';
import type { Brain } from './brain';
import { runUserMessage } from './ipc';
import * as dispatchMod from './dispatch';
import * as approvalMod from './approval';
import { prewarmClawd } from './clawd-fallback';
import { getLicenseKey, getPlan } from './license';
import { createLogger } from './logger';
import { clip, taskFromTranscript, isStopRequest, approvalAnswer, isAllDone, VOICE_APPROVABLE } from './live-core';

const log = createLogger('Live');
const API_BASE = 'https://api.clippyai.app';
/** Ends a session nobody has spoken in for this long (and no task runs). */
const IDLE_MS = 3 * 60_000;
const LIVE_PLANS = new Set(['power', 'max']);
/** Dev runs only: send Live requests to a staged server version (wrangler versions, 0% traffic). */
function devHeaders(): Record<string, string> {
  const v = !app.isPackaged ? process.env.CLIPPY_CF_VERSION : undefined;
  return v ? { 'Cloudflare-Workers-Version-Overrides': `clippyai-api="${v}"` } : {};
}

const ENGINE: 'local' | 'gpt' = !app.isPackaged && process.env.CLIPPY_LIVE_ENGINE === 'gpt' ? 'gpt' : 'local';

let brain: Brain | null = null;
let win: BrowserWindow | null = null;
let active = false;
let heard = '';
let lastSpeechAt = 0;
/** The delegation the running task answers; progress goes to it. */
let taskDelegation: string | null = null;
/** A card raised by the running Live task that a spoken yes/no may answer (VOICE_APPROVABLE classes only). */
let pendingApproval: { id: string; byVoice: boolean } | null = null;
let reportedSeconds = 0;
let idleTimer: NodeJS.Timeout | null = null;
let lastStepAt = 0;
/** Hands-free: a request is running (the mic reopens when it ends). */
let localBusy = false;
const ACKS = ['On it!', 'Sure!', 'Okay!', 'Got it!'];
let ackTurn = 0;

export function isLiveActive(): boolean { return active; }

/** Power and Max have Live mode; on those plans the voice key starts it. */
export function canUseLive(): boolean { return LIVE_PLANS.has(getPlan()); }

function toPage(channel: string, payload?: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function say(text: string, animate = 'Explain'): void {
  toPage('clippy-speak', { text, animate });
}

function send(event: Record<string, unknown>): void {
  toPage('live-command', { event_id: `c_${randomUUID()}`, ...event });
}

function thinking(delegationId: string, content: string): void {
  send({ type: 'session.thinking.append', delegation_id: delegationId, content: clip(content) });
}

function commentary(delegationId: string, content: string): void {
  send({ type: 'session.commentary.append', delegation_id: delegationId, content: clip(content) });
}

/** macOS asks once for the mic; elsewhere the mic is already allowed or the page reports the error. */
async function micAllowed(): Promise<boolean> {
  if (process.platform !== 'darwin') return true;
  if (systemPreferences.getMediaAccessStatus('microphone') === 'granted') return true;
  try { return await systemPreferences.askForMediaAccess('microphone'); } catch { return false; }
}

export function startLive(): void {
  if (active || !win || win.isDestroyed()) return;
  if (!canUseLive()) {
    say("Live mode is a Power feature: you talk, I do it while we chat. Want to unlock it?", 'GetAttention');
    return;
  }
  active = true;
  heard = '';
  taskDelegation = null;
  reportedSeconds = 0;
  lastSpeechAt = Date.now();
  log.info('Live.start', { engine: ENGINE });
  // A cold first start of clawdcursor can take 20-45 s while Windows reads its files; start it now, not at the first request.
  prewarmClawd();
  void micAllowed().then((ok) => {
    if (!active) return;
    if (ok) { toPage('live-control', { action: 'start', engine: ENGINE }); return; }
    log.warn('Live.mic_denied');
    stopLive('mic_denied');
    say('I need the microphone for Live mode. Turn on ClippyAI in System Settings → Privacy & Security → Microphone, then try again.', 'GetAttention');
  });
  say("Live mode is on. Just talk, and I'll keep listening until you say \"all done\" or press the mic again.", 'GetAttention');
  armIdle();
}

export function stopLive(reason = 'user'): void {
  if (!active) return;
  active = false;
  log.info('Live.stop', { reason });
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  pendingApproval = null;
  taskDelegation = null;
  listening = false;
  toPage('live-control', { action: 'stop' });
}

export function toggleLive(): void {
  if (active) stopLive(); else startLive();
}

/** The mic is open for a request (the page reports it). */
let listening = false;

/**
 * The voice key or the mic button on Power: starts Live mode, and pressed again
 * ends it. In between Clippy keeps listening (owner: until "all done" or the mic).
 */
export function liveVoiceKey(): void {
  if (!active) { startLive(); return; }
  stopLive('user');
  say('Okay, Live mode is off. Press the mic when you need me.', 'Wave');
}

/** The user said "all done" (or "that's all", "bye"): end Live mode. */
function endIfDone(text: string): boolean {
  if (!active || !isAllDone(text)) return false;
  heard = '';
  stopLive('all_done');
  say('All done! Press the mic when you need me again.', 'Wave');
  return true;
}

function armIdle(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!active) return;
    if (taskDelegation || localBusy || Date.now() - lastSpeechAt < IDLE_MS) { armIdle(); return; }
    stopLive('idle');
    say('I stopped listening since it went quiet. Start Live mode again any time.', 'Wave');
  }, IDLE_MS);
}

async function reportUsage(sessionId: string | undefined, seconds: number): Promise<void> {
  const delta = Math.max(0, Math.floor(seconds) - reportedSeconds);
  if (delta <= 0) return;
  reportedSeconds += delta;
  try {
    await fetch(`${API_BASE}/v1/live/usage`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getLicenseKey()}`, 'Content-Type': 'application/json', ...devHeaders() },
      body: JSON.stringify({ session_id: sessionId, seconds: delta }),
    });
  } catch (err) {
    log.warn('Live.usage report failed', { err: String(err) });
  }
}

async function onDelegation(id: string): Promise<void> {
  const text = taskFromTranscript(heard);
  heard = '';
  log.info('Live.delegation', { id, ...words(text) });
  if (!text) { commentary(id, "I didn't catch that."); return; }
  if (endIfDone(text)) return;

  // A spoken answer to the card this task raised. `heard` was cleared when the
  // card went up, so this is what the user said after seeing it.
  if (pendingApproval) {
    const answer = approvalAnswer(text);
    if (answer && pendingApproval.byVoice) {
      approvalMod.resolveApproval(pendingApproval.id, answer === 'yes');
      thinking(id, answer === 'yes' ? 'The user approved; the task continues.' : 'The user said no; that step is skipped.');
      return;
    }
    if (answer) {
      commentary(id, 'That step needs a click: tell the user to press Approve or Deny on the card on screen.');
      return;
    }
  }

  if (isStopRequest(text)) {
    const stopped = brain?.stopTask() ?? false;
    taskDelegation = null;
    commentary(id, stopped ? 'Stopped the task.' : 'Nothing was running.');
    return;
  }

  if (!brain || !win || win.isDestroyed()) return;
  taskDelegation = id;
  thinking(id, `Working on: ${text}`);
  let reply = '';
  try {
    reply = await dispatchMod.whileWorking(() => runUserMessage(brain!, win!, text));
  } catch (err) {
    log.error('Live task threw', { err: String(err) });
    reply = 'That failed with an error.';
  }
  // A newer request replaced this one: its own result will be spoken.
  if (taskDelegation !== id) return;
  taskDelegation = null;
  if (active) commentary(id, `Result: ${reply || 'Done.'}`);
}

/** Hands-free: one request heard and transcribed on the computer. */
async function onLocalHeard(raw: string): Promise<void> {
  lastSpeechAt = Date.now();
  const text = taskFromTranscript(raw);
  log.info('Live.heard', words(text));
  const listen = (): void => { if (active) toPage('live-control', { action: 'listen' }); };
  if (!text) { listen(); return; }
  if (endIfDone(text)) return;
  // The mic is open during a task only for a card a spoken yes/no may answer.
  if (pendingApproval) {
    const answer = approvalAnswer(text);
    if (answer && pendingApproval.byVoice) approvalMod.resolveApproval(pendingApproval.id, answer === 'yes');
    else listen();
    return;
  }
  if (isStopRequest(text)) { brain?.stopTask(); listen(); return; }
  if (localBusy || !brain || !win || win.isDestroyed()) { listen(); return; }
  // Something right away: the first real reply is a model turn (about 3 s) away.
  say(ACKS[ackTurn++ % ACKS.length], 'Writing');
  localBusy = true;
  try {
    await dispatchMod.whileWorking(() => runUserMessage(brain!, win!, text));
  } catch (err) {
    log.error('Live task threw', { err: String(err) });
    say('That failed with an error.', 'Alert');
  } finally {
    localBusy = false;
  }
  listen();
}

function onBrainEmit(channel: string, payload?: unknown): void {
  if (!active || !taskDelegation) return;
  if (channel === 'tool-step') {
    const p = payload as { tool?: string; narration?: string };
    const now = Date.now();
    if (now - lastStepAt < 1200) return; // keep the voice from narrating every click
    lastStepAt = now;
    thinking(taskDelegation, p.narration || `Using ${p.tool}`);
  }
}

function onApproval(e: approvalMod.ApprovalEvent): void {
  if (e.type === 'ask') {
    // Only cards from the running Live task. The card's own text can quote the
    // screen, so it is never sent to the voice model: the user reads it on screen.
    if (!active || !(taskDelegation || localBusy)) return;
    // A card the risk check flagged (it carries a reason) always needs a click.
    const byVoice = !e.reason && VOICE_APPROVABLE.has(e.actionClass ?? '');
    pendingApproval = { id: e.id, byVoice };
    heard = '';
    // Hands-free: the card is on screen; open the mic for a spoken yes or no.
    if (!taskDelegation) { if (byVoice) toPage('live-control', { action: 'listen' }); return; }
    commentary(taskDelegation, byVoice
      ? 'The next step needs the user\'s OK; it is shown on screen. Ask them to say yes or no.'
      : 'The next step needs the user\'s OK on screen: ask them to press Approve or Deny on the card.');
  } else if (pendingApproval?.id === e.id) {
    pendingApproval = null;
  }
}

/** What was heard or said goes in the log only on dev runs; shipped logs (sent with "Report a problem") get the length. */
function words(text: string): Record<string, unknown> {
  return app.isPackaged ? { chars: text.length } : { text: text.slice(-300) };
}

type LiveEvent = { text?: string; listening?: boolean; type?: string; delta?: string; delegation?: { id?: string }; usage?: { seconds?: number }; session?: { id?: string }; reason?: string; error?: unknown };

export function initLive(brainRef: Brain, mainWindow: BrowserWindow): void {
  if (brain) return;
  brain = brainRef;
  win = mainWindow;
  brainRef.onEmit(onBrainEmit);
  approvalMod.onApprovalEvent(onApproval);

  // Dev runs only: start Live mode once the page is up (scripted end-to-end check).
  if (!app.isPackaged && process.env.CLIPPY_LIVE_AUTOSTART === '1') {
    mainWindow.webContents.once('did-finish-load', () => setTimeout(startLive, 4000));
  }

  ipcMain.handle('live-mic', (event) => {
    if (event.sender !== mainWindow.webContents || !canUseLive()) return false;
    liveVoiceKey();
    return true;
  });

  ipcMain.handle('live-offer', async (event, sdp: unknown) => {
    if (event.sender !== mainWindow.webContents || !active || typeof sdp !== 'string') return { error: 'not_active' };
    try {
      const r = await fetch(`${API_BASE}/v1/live/session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getLicenseKey()}`, 'Content-Type': 'application/json', ...devHeaders() },
        body: JSON.stringify({ sdp }),
      });
      const body = (await r.json()) as { sdp?: string; error?: string; session_id?: string };
      log.info('Live.session', { status: r.status, error: body.error, session: body.session_id });
      if (!r.ok || !body.sdp) {
        stopLive('session_error');
        say(
          body.error === 'live_capped' ? "You've used this month's Live mode minutes. I'm still here by text and the mic button."
            : body.error === 'live_not_entitled' ? 'Live mode is a Power feature. Want to unlock it?'
              : "I couldn't start Live mode just now. Try again in a moment.",
          'Alert',
        );
        return { error: body.error || 'failed' };
      }
      return { sdp: body.sdp };
    } catch (err) {
      log.warn('Live.session failed', { err: String(err) });
      stopLive('network');
      say("I couldn't reach the server for Live mode. Check the internet and try again.", 'Alert');
      return { error: 'network' };
    }
  });

  ipcMain.on('live-event', (event, ev: LiveEvent) => {
    if (event.sender !== mainWindow.webContents || !ev || typeof ev.type !== 'string') return;
    switch (ev.type) {
      case 'session.started':
      case 'session.paused':
      case 'session.resumed':
        log.info('Live.' + ev.type.slice('session.'.length));
        break;
      case 'session.input_transcript.delta':
        if (!heard) log.info('Live.heard_start');
        heard += ev.delta ?? '';
        if (/[.?!]\s*$/.test(heard)) log.info('Live.heard', words(heard));
        lastSpeechAt = Date.now();
        break;
      case 'mic.state':
        listening = ev.listening === true;
        log.info('Live.mic', { listening });
        // "All done" may get no delegation from the voice: check what was heard once the turn ends.
        if (!listening) setTimeout(() => { endIfDone(heard); }, 400);
        break;
      case 'voice.said':
        log.info('Live.said', words(ev.text ?? ''));
        // Also in the bubble (the speakers may be muted), but never over an Approve card:
        // a new bubble message settles a pending card as "deny".
        if (ev.text?.trim()) {
          const text = ev.text.trim();
          approvalMod.afterApprovals(() => toPage('clippy-speak', { text, animate: 'Explain' }));
        }
        break;
      case 'local.heard':
        if (typeof ev.text === 'string') void onLocalHeard(ev.text);
        break;
      case 'session.delegation.created':
        if (ev.delegation?.id) void onDelegation(ev.delegation.id);
        break;
      case 'session.usage.updated':
        void reportUsage(undefined, ev.usage?.seconds ?? 0);
        break;
      case 'session.closed':
        log.info('Live.closed', { reason: ev.reason, seconds: ev.usage?.seconds });
        void reportUsage(ev.session?.id, ev.usage?.seconds ?? 0);
        if (active) stopLive(`closed:${ev.reason}`);
        break;
      case 'connection.failed':
        if (active) { stopLive('connection'); say('Live mode lost its connection. Start it again any time.', 'Alert'); }
        break;
      case 'error':
        log.warn('Live.error', { error: JSON.stringify(ev.error ?? ev).slice(0, 300) });
        break;
    }
  });
}
