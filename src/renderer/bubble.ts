import { Recorder } from './recorder';
import { HEARD_NOTHING, SHORT_CLIP_MS, isSilentClip, micSwitchedMessage, silentMicMessage } from '../main/voice-gate';
import { type ChatMessage, visibleHistory, fromPersisted, composerHeight, recallStep } from './chat-history';
import { typeTotalMs, typedText, hasMarkdown, splitBanner, DeferredCollapse, RECOIL_MS, shouldAutoMinimize } from './bubble-motion';
import { reducedMotion } from './motion';
import { VOICE_ACCELERATOR_DEFAULT, acceleratorLabel } from '../main/hotkey-defs';

// v0.12.3 — auto-hide is now configurable via Settings.bubbleAutoHideMs.
// 0 = "Manual" (never auto-hide). Default 30000 (was 20000 — 20s stole long
// replies mid-read per UX audit finding #4).
const DEFAULT_AUTO_HIDE_MS = 30000;
// v0.19.0 PR-2 — state machine + tint system. Compact = ambient one-liner
// (auto-fades, no input). Standard = the v0.12 behavior; default for any
// reply or any text > 80 chars. Expanded = full chat panel with history,
// chips, and a larger input row.
export type BubbleState = 'compact' | 'standard' | 'expanded';
export type BubbleTint  = 'default' | 'info' | 'warning' | 'busy' | 'error' | 'success';
export type DefaultBubbleState = 'compact' | 'standard';
/** What #bubble looks like (style.css [data-surface]), derived from the state
 *  and what it holds: a status pill, a flyout with the text field, a
 *  notification banner (action buttons), or the chat panel (expanded). */
export type BubbleSurface = 'pill' | 'flyout' | 'banner' | 'panel';

// v0.22 — header status after a task ends (main's TaskOutcome values).
const OUTCOME_LABELS: Record<string, string> = {
  done: 'Done', stopped: 'Stopped', stuck: 'Stuck', step_limit: 'Step limit',
  failed: "Didn't work", unconfirmed: 'Not confirmed',
};
const OUTCOME_SHOW_MS = 6000;

// Short ambient tips render in compact unless the caller forces standard.
// Threshold matches the 80-char split used for typewriter speed elsewhere.
const COMPACT_TEXT_THRESHOLD = 80;

// Smart-avoidance — slide ~120px in the opposite direction when the cursor
// closes to within this distance. Re-checked on every cursor pump; the
// state is debounced via requestAnimationFrame so we don't thrash transforms.
const AVOIDANCE_RADIUS_PX = 90;
const AVOIDANCE_RELEASE_PX = 220; // hysteresis — cursor must leave further than entry

const INPUT_PLACEHOLDER = 'Ask Clippy anything…';
const TYPING_HTML = '<span class="typing" role="img" aria-label="Clippy is thinking"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>';

export interface SuggestionChip {
  label: string;
  /** Free-form action string passed back through onSend. PR-3 will route
   *  this through a contextual-suggestion engine; PR-2 ships the render
   *  contract only, so the action is just user text. */
  action: string;
}

interface BubbleActionButton {
  label: string;
  /** Optional handler. If omitted, clicking the button sends `label` as
   *  user text — same pattern as a chip but rendered inline with the tip. */
  onClick?: (btn: HTMLButtonElement) => void;
  /** Optional style hint — "primary" gets the accent fill, anything else
   *  is a quieter outline. */
  variant?: 'primary' | 'ghost';
}

export class BubbleController {
  private bubble: HTMLElement;
  private bubbleText: HTMLElement;
  private actionsArea: HTMLElement;
  private history: HTMLElement;
  private chips: HTMLElement;
  private inputArea: HTMLElement;
  private input: HTMLTextAreaElement;
  private sendBtn: HTMLButtonElement;
  private clearBtn: HTMLButtonElement | null;
  /** v0.21 — a task is running (main's working-start/stop). */
  private working = false;
  /** v0.21.1 — header status ("Ready" / "Working · 12 s") + its ticker. */
  private statusEl = document.getElementById('bubble-status');
  private workingTimer: ReturnType<typeof setInterval> | null = null;
  /** v0.21 — position in sent-message recall (↑/↓); null = not recalling. */
  private recallIdx: number | null = null;
  private micBtn: HTMLButtonElement | null;
  /** Live mode (Power) takes the mic button; returns true when it handled the click. */
  micIntercept: (() => Promise<boolean>) | null = null;
  /** Runs as dictation starts: main.ts stops his speech so the mic never records his own reply. */
  onVoiceStart: (() => void) | null = null;
  /** Live mode's mic is open: same look as recording. */
  setLiveListening(on: boolean): void { this.micBtn?.classList.toggle('recording', on); }
  private micLevel: HTMLElement | null;
  private expandHandle: HTMLButtonElement | null;
  private header: HTMLElement;
  private minimizeBtn: HTMLButtonElement | null;
  private pinBtn: HTMLButtonElement | null;
  private closeBtn: HTMLButtonElement | null;
  private onSend: (text: string) => void;
  private typeTimer: number | null = null;
  /** Auto-minimize (bubble-motion.ts shouldAutoMinimize): when the surface was last used or changed. */
  private lastActivity = Date.now();
  /** The current prompt waits for the user (approval, agent question): never auto-minimized. */
  private sticky = false;
  private hintTimer: number | null = null;
  // Phase 3 — fires once if a speakWithActions prompt is replaced or hidden
  // before the user picked a button (approval prompt → treat as "no").
  private pendingDismiss: (() => void) | null = null;
  private chatHistory: ChatMessage[] = [];
  /** A streamed reply is showing as live text (showPartial); its task, so a late clear of another task is ignored. */
  private live: { taskId: string } | null = null;
  private showingHistory: boolean = false;
  // v0.12.3 — runtime-configurable auto-hide. 0 = manual / never auto-hide.
  private autoHideMs: number = DEFAULT_AUTO_HIDE_MS;
  // v0.17.0 — voice input.
  private recorder: Recorder | null = null;
  private voiceEnabled: boolean = true;
  private animCb: ((name: string) => void) | null = null;
  // v0.19.0 — state machine + UX prefs.
  private state: BubbleState = 'standard';
  private tint: BubbleTint = 'default';
  private defaultState: DefaultBubbleState = 'standard';
  private pinned: boolean = false;
  // Cached bubble bounds + avoidance state. Recomputed on each state change;
  // not per-tick — getBoundingClientRect is cheap but doing it inside the
  // cursor pump (~60Hz) is still wasted work.
  private bubbleRect: DOMRect | null = null;
  private avoiding: '' | 'left' | 'right' | 'up' | 'down' = '';

  constructor(onSend: (text: string) => void) {
    this.bubble = document.getElementById('bubble')!;
    this.bubbleText = document.getElementById('bubble-text')!;
    this.actionsArea = document.getElementById('bubble-actions')!;
    this.history = document.getElementById('bubble-history')!;
    this.chips = document.getElementById('bubble-chips')!;
    this.inputArea = document.getElementById('bubble-input-area')!;
    this.input = document.getElementById('bubble-input') as HTMLTextAreaElement;
    this.sendBtn = document.getElementById('bubble-send') as HTMLButtonElement;
    this.clearBtn = document.getElementById('bubble-clear') as HTMLButtonElement | null;
    this.micBtn = document.getElementById('bubble-mic') as HTMLButtonElement | null;
    // index.html hardcodes the Windows label; the macOS default is ⌘⇧Space.
    if (this.micBtn && (navigator.platform || '').toLowerCase().includes('mac')) {
      this.micBtn.title = `Click to speak (${acceleratorLabel(VOICE_ACCELERATOR_DEFAULT, 'mac')}) · Esc cancels`;
    }
    this.micLevel = this.micBtn ? this.micBtn.querySelector('.mic-level') : null;
    this.expandHandle = document.getElementById('bubble-expand-handle') as HTMLButtonElement | null;
    this.header = document.getElementById('bubble-header')!;
    this.minimizeBtn = document.getElementById('bubble-minimize') as HTMLButtonElement | null;
    this.pinBtn = document.getElementById('bubble-pin') as HTMLButtonElement | null;
    this.closeBtn = document.getElementById('bubble-close') as HTMLButtonElement | null;
    this.onSend = onSend;

    // Clippy's reactions (listening halo / working beam) follow what the
    // bubble shows, so watch it instead of hooking every place the text is replaced.
    const sync = (): void => this.syncReactions();
    const mo = new MutationObserver(sync);
    mo.observe(this.bubbleText, { childList: true });
    mo.observe(this.history, { childList: true });
    mo.observe(this.bubble, { attributes: true, attributeFilter: ['class'] });
    // The surface (pill / flyout / banner / panel) follows the same content.
    const surface = new MutationObserver(() => this.syncSurface());
    surface.observe(this.bubbleText, { childList: true, attributes: true, attributeFilter: ['class'] });
    surface.observe(this.inputArea, { attributes: true, attributeFilter: ['class'] });
    surface.observe(this.actionsArea, { attributes: true, attributeFilter: ['class'] });
    // The surface itself never scrolls; its history and text do. The panel opens
    // while the window is still the collapsed size, the content overflows for a
    // moment and focusing the field scrolled the whole surface, which stayed
    // scrolled after the window grew: the header (minimize, close) sat above the top.
    this.bubble.addEventListener('scroll', () => { if (this.bubble.scrollTop !== 0) this.bubble.scrollTop = 0; });

    // Initial state — keep the standard-state default so legacy callers
    // (e.g. update prompts) keep getting the multi-line layout.
    this.setState('standard');
    this.setTint('default', { hint: false });

    // ── Mic button (unchanged from v0.17.2) ────────────────────────
    if (this.micBtn) {
      this.micBtn.addEventListener('click', async (e) => {
        e.preventDefault(); e.stopPropagation();
        if (!this.isRecording() && this.micIntercept && await this.micIntercept()) return;
        if (this.isRecording()) {
          void this.stopVoice();
        } else if (this.recorder?.getState() === 'encoding') {
          return;
        } else {
          void this.startVoice();
        }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && this.isRecording()) {
          e.preventDefault();
          this.cancelVoice();
        }
      });
    }

    // v0.19.0 — ESC while not recording → stop follow-me if active.
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.isRecording()) {
        window.clippy.followMeActive?.().then((active: boolean) => {
          if (active) { window.clippy.followMeStop?.('esc'); }
        }).catch(() => { /* non-fatal */ });
      }
    });

    // ── Compact click → standard. Standard text-click → history. ───
    // We split the click handler by state so behavior stays predictable
    // even after a tint-driven re-render.
    this.bubble.addEventListener('click', (e) => {
      if (this.state === 'compact') {
        e.stopPropagation();
        this.setState('standard');
      }
    });
    this.bubbleText.addEventListener('click', (e) => {
      if (this.state === 'compact') return; // handled by bubble-level click
      e.stopPropagation();
      if (this.state === 'expanded') return; // history is always visible
      if (this.showingHistory) this.toggleInput();
      else this.showChatHistory();
    });

    this.sendBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.showsStop()) this.stopTask();
      else this.submit();
    });
    // v0.21 — Enter sends, Shift+Enter inserts a newline (the textarea grows
    // to 4 lines, then scrolls — see syncComposer). Enter during IME
    // composition (Chinese/Japanese/Korean) commits the candidate, never sends.
    // Esc clears a draft, else stops a running task, else falls through to
    // the document handlers (close expanded / cancel voice / stop follow-me).
    // ↑/↓ recall previously sent messages.
    this.input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.submit();
      } else if (e.key === 'Escape') {
        if (this.input.value !== '') {
          e.preventDefault();
          this.input.value = '';
          this.recallIdx = null;
          this.syncComposer();
        } else if (this.working) {
          e.preventDefault();
          this.stopTask();
        } else {
          return; // let it propagate
        }
      } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && this.canRecall(e.key)) {
        e.preventDefault();
        const sent = this.chatHistory.filter((m) => m.role === 'user').map((m) => m.text);
        const r = recallStep(sent, this.recallIdx, e.key === 'ArrowUp' ? 'up' : 'down');
        this.recallIdx = r.idx;
        this.input.value = r.text;
        this.input.setSelectionRange(r.text.length, r.text.length);
        this.syncComposer();
      }
      e.stopPropagation();
    });
    this.input.addEventListener('input', () => {
      this.recallIdx = null;
      this.syncComposer();
    });
    this.syncComposer();

    // ── Standard → expanded via corner handle ───────────────────────
    if (this.expandHandle) {
      this.expandHandle.addEventListener('click', (e) => {
        e.stopPropagation();
        this.setState('expanded');
      });
    }
    // ── Title-row controls (flyout + panel) ─────────────────────────
    if (this.minimizeBtn) {
      this.minimizeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.minimize();
      });
    }
    if (this.pinBtn) {
      this.pinBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.pinned = !this.pinned;
        this.pinBtn!.setAttribute('aria-pressed', String(this.pinned));
        // Persist so the pin survives a restart — main reads cfg.bubblePinned
        // at boot (main.ts) but nothing wrote it back, so it was silently
        // session-only despite setPinned's "persisted via settings" contract.
        window.clippy.updateSettings?.({ bubblePinned: this.pinned });
      });
    }
    if (this.closeBtn) {
      this.closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.hide();
      });
    }
    if (this.clearBtn) {
      this.clearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.askClearConversation();
      });
    }
    // ESC at top level closes the expanded panel.
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.state === 'expanded' && !this.isRecording()) {
        e.preventDefault();
        this.setState('standard');
      }
    });

    // Type-to-reply: a printable keystroke while the bubble is visible
    // routes into the input even when focus drifted elsewhere (and from
    // compact, it first expands to standard — typing IS the intent to
    // reply). Live-test 2026-06-11: keystrokes aimed at the bubble were
    // silently discarded because nothing held focus. The char is inserted
    // manually so the very first keypress is never lost to focus timing.
    document.addEventListener('keydown', (e) => {
      if (this.bubble.classList.contains('hidden')) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.length !== 1) return; // printable characters only
      if (document.activeElement === this.input) return; // normal path
      if (this.state === 'compact') this.setState('standard');
      // focus() on a hidden element is silently ignored in Chromium — keystrokes
      // would go into an invisible value buffer and Enter would never reach the
      // input's handler (because document.activeElement stays off the input).
      // Ensure the inputArea is visible before attempting to focus it.
      else if (this.inputArea.classList.contains('hidden')) this.inputArea.classList.remove('hidden');
      e.preventDefault();
      this.input.focus();
      this.input.value += e.key;
      // Keep the caret at the end so continued typing flows naturally.
      this.input.setSelectionRange(this.input.value.length, this.input.value.length);
      this.syncComposer();
    });

    // ── Auto-minimize ───────────────────────────────────────────────
    // After bubbleAutoHideMs with no sign of use: no hover, no typing, no draft
    // in the field, no task, no prompt waiting for an answer.
    const touch = (): void => { this.lastActivity = Date.now(); };
    for (const ev of ['pointermove', 'pointerdown', 'wheel', 'keydown', 'input'] as const) {
      this.bubble.addEventListener(ev, touch, { passive: true });
    }
    window.setInterval(() => {
      if (this.bubble.classList.contains('hidden')) return;
      if (shouldAutoMinimize({
        idleMs: Date.now() - this.lastActivity,
        autoHideMs: this.autoHideMs,
        pinned: this.pinned,
        hover: this.bubble.matches(':hover'),
        draft: this.input.value,
        busy: this.working || this.isRecording() || this.recorder?.getState() === 'encoding',
        waitingForUser: this.sticky,
      })) this.minimize();
    }, 1000);

    // Right-click bubble → context menu (unchanged)
    this.bubble.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      window.clippy.showContextMenu(this.contextRuleId);
    });

    // ── Smart positioning / avoidance ──────────────────────────────
    // The preload bridge already pumps cursor positions for cursor-look;
    // we hook the same stream rather than asking main for a new channel.
    window.clippy.onCursorPos?.((pos) => this.onCursorTick(pos));
  }

  // ───────────────────────────────────────────────────────────────────
  // v0.19.0 — public state + tint API
  // ───────────────────────────────────────────────────────────────────

  /** The rule or moment id of what Clippy last said (right-click "Less of this"). */
  contextRuleId: string | undefined;

  /**
   * Switch to a new visual state. Manages keyboard focus when entering
   * the input area (expanded), and clears the auto-hide timer for
   * expanded since the user has explicitly opened it.
   */
  setState(state: BubbleState): void {
    this.state = state;
    this.bubble.setAttribute('data-state', state);

    // v0.19.0 PR-2.1 — signal main so the host window resizes to fit
    // the new bubble dimensions. Without this, the renderer's bubble
    // CSS expands but the underlying Electron window stays at its
    // old (smaller) size, so the bubble's left edge gets visually
    // clipped where it overflows the window bounds.
    //
    // The bubble-window-size channel is idempotent in main, so
    // repeated calls with the same state are safe.
    try {
      const setBubbleSize = (window.clippy as unknown as { setBubbleWindowSize?: (s: string) => void }).setBubbleWindowSize;
      if (typeof setBubbleSize === 'function') {
        setBubbleSize(state);
      } else {
        // Older preload — fall back to legacy expandWindow when entering
        // any visible state, collapseWindow on hide(). This keeps the
        // bubble usable on stale preload bundles during a rolling update.
        window.clippy.expandWindow();
      }
    } catch { /* preload not ready yet — first-paint of onboarding */ }


    // Visibility of conditional regions is mostly driven by CSS via
    // [data-state], but the input area uses an .hidden class that
    // predates this PR. Reconcile.
    // v0.20.0-alpha.14 — position is now owned by the CSS (.bubble pins to
    // the host window's bottom-right gutter; .bubble--below flips it to the
    // top edge when main grows the window downward). We no longer push inline
    // bottom/right here — the old magic `bottom: 100px` decoupled the bubble
    // from the anchor-aware window and is what let Clippy "walk".
    if (state === 'expanded') {
      this.inputArea.classList.remove('hidden');
      this.input.focus();
    } else if (state === 'standard') {
      // Live-test 2026-06-11: this branch didn't exist, so compact→standard
      // left the input area .hidden and never focused it — the bubble said
      // "What can I help you with?" with no way to answer (six messages in
      // a row silently went nowhere). Standard ALWAYS shows the input,
      // focused, ready to type.
      this.inputArea.classList.remove('hidden');
      this.input.focus();
    } else if (state === 'compact') {
      // Compact has no input. Hide the input area but keep the value
      // so re-expansion preserves a half-typed message.
      this.inputArea.classList.add('hidden');
    }

    this.syncSurface();
    // Recompute cached rect for avoidance calculations.
    requestAnimationFrame(() => { this.bubbleRect = this.bubble.getBoundingClientRect(); });
  }

  /**
   * Pick the surface and the pill's icon from what the bubble holds now.
   * Runs on every state or tint change and (MutationObserver, constructor)
   * whenever the text, the action row or the input row changes, so no caller
   * has to set it.
   */
  private syncSurface(): void {
    const t = this.bubbleText;
    let surface: BubbleSurface;
    if (this.state === 'expanded') surface = 'panel';
    else if (!this.actionsArea.classList.contains('hidden')) surface = 'banner';
    // The pill is only the compact ambient one-liner. Thinking, working and
    // steps show no surface at all: Clippy's own animation says he is busy.
    else if (this.state === 'compact') surface = 'pill';
    else surface = 'flyout';

    const icon = this.tint === 'success' ? 'check' : this.tint === 'error' ? 'x' : 'clip';
    this.bubble.setAttribute('data-icon', icon);
    // The compact pill has no input; the tooltip says how to reply.
    this.bubble.title = this.state === 'compact' ? 'Click or just start typing' : '';

    if (this.bubble.getAttribute('data-surface') === surface) return;
    this.bubble.setAttribute('data-surface', surface);
    // The pill is a live status region; a reply typing out is not.
    if (surface === 'pill') {
      t.setAttribute('role', 'status');
      t.setAttribute('aria-live', 'polite');
    } else {
      t.removeAttribute('role');
      t.removeAttribute('aria-live');
    }
    requestAnimationFrame(() => { this.bubbleRect = this.bubble.getBoundingClientRect(); });
  }

  /**
   * Switch the contextual tint. Plays the one-shot hint animation
   * (glow / blink / pulse / shimmer / shake / check) unless suppressed
   * via `opts.hint = false` — useful during the constructor where we
   * set an initial tint without the visual cue.
   */
  setTint(tint: BubbleTint, opts: { hint?: boolean } = {}): void {
    this.tint = tint;
    this.bubble.setAttribute('data-tint', tint);
    this.syncSurface();
    if (opts.hint === false) return;
    // Re-add the hint class so the keyframes restart even if the user
    // re-triggered the same tint. forced reflow via void offsetWidth is
    // the standard CSS-restart trick.
    this.bubble.classList.remove('bubble--tint-hint');
    void this.bubble.offsetWidth;
    this.bubble.classList.add('bubble--tint-hint');
    if (this.hintTimer !== null) clearTimeout(this.hintTimer);
    // Strip the class once the hint animation has finished.
    this.hintTimer = window.setTimeout(() => {
      this.bubble.classList.remove('bubble--tint-hint');
      this.hintTimer = null;
    }, 1800);
  }

  /**
   * Populate suggestion chips. No-op unless the bubble is expanded —
   * chips are an expanded-only affordance. The render contract here
   * matches what PR-3's contextual-suggestion engine will emit; for
   * now any caller can pass static chips.
   */
  setSuggestionChips(suggestions: SuggestionChip[]): void {
    this.chips.innerHTML = '';
    if (!suggestions || suggestions.length === 0) {
      this.chips.classList.add('hidden');
      return;
    }
    if (this.state !== 'expanded') return; // contract: silent no-op
    this.chips.classList.remove('hidden');
    suggestions.forEach((chip, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bubble-chip';
      btn.textContent = chip.label;
      btn.style.setProperty('--i', String(i)); // drives stagger-fade
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        // Existing IPC: chips fan through onSend, matching how typed
        // messages go upstream. main.ts then calls the brain.
        this.onSend(chip.action);
      });
      this.chips.appendChild(btn);
    });
  }

  /**
   * Minimal markdown renderer — bold, inline code, code fences, bullet
   * lists. Intentionally small (~40 lines) so we don't pull `marked`
   * for what's mostly a tip-rendering feature. The output is safe HTML
   * because every non-markdown character is escaped first; markdown
   * tokens are then re-injected as element tags.
   */
  renderMarkdown(text: string): string {
    if (!text) return '';
    // 1. extract code fences first so their contents aren't touched.
    const fences: string[] = [];
    let escaped = text.replace(/```([\s\S]*?)```/g, (_m, body) => {
      const idx = fences.length;
      fences.push(String(body).replace(/^\n/, ''));
      return ` FENCE${idx} `;
    });
    // 2. escape the rest.
    escaped = escaped.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // 3. inline code (single backticks).
    escaped = escaped.replace(/`([^`\n]+)`/g, (_m, code) => `<code>${code}</code>`);
    // 4. bold (**x**).
    escaped = escaped.replace(/\*\*([^*\n]+)\*\*/g, (_m, b) => `<strong>${b}</strong>`);
    // 5. bullet lists (lines starting with "- " or "* ").
    const lines = escaped.split('\n');
    const out: string[] = [];
    let inList = false;
    for (const ln of lines) {
      const m = ln.match(/^[ \t]*[-*][ \t]+(.*)$/);
      if (m) {
        if (!inList) { out.push('<ul>'); inList = true; }
        out.push(`<li>${m[1]}</li>`);
      } else {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push(ln);
      }
    }
    if (inList) out.push('</ul>');
    let html = out.join('\n').replace(/\n/g, '<br>');
    // 6. re-inject fenced code as <pre><code>.
    html = html.replace(/ FENCE(\d+) /g, (_m, i) => {
      const body = fences[Number(i)] || '';
      const esc = body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return `<pre><code>${esc}</code></pre>`;
    });
    return html;
  }

  /**
   * v0.17.7 — render text + a row of inline action buttons. Used for
   * update prompts, confirmation flows, anything that wants explicit
   * clickable choices instead of a hidden "click Clippy" semantics.
   *
   * Backward-compat note: pre-PR-2 there was no `speakWithActions`
   * implementation, only a placeholder in index.html. Callers either
   * built their own buttons or relied on click-Clippy semantics. Now
   * they have a real entry point with the warning tint baked in.
   */
  speakWithActions(text: string, actions: BubbleActionButton[], opts: { sticky?: boolean; onDismiss?: () => void; tint?: BubbleTint } = {}): void {
    // Amber means "approve this risky action"; offers and notices pass tint 'default' (brand yellow).
    this.speak(text, { autoState: 'standard', tint: opts.tint ?? 'warning', sticky: opts.sticky });
    if (this.state !== 'expanded') {
      // Notification banner: a bold title line and a body line, shown whole
      // (no typewriter), and no text field unless a draft is in it. Typing
      // still opens the field (type-to-reply).
      this.clearTypeTimer();
      const { title, body } = splitBanner(text);
      this.bubbleText.innerHTML = `<div class="banner-title">${this.renderMarkdown(title)}</div>`
        + (body ? `<div class="banner-body">${this.renderMarkdown(body)}</div>` : '');
      if (this.input.value.trim() === '') this.inputArea.classList.add('hidden');
    }
    this.pendingDismiss = opts.onDismiss ?? null;
    this.actionsArea.innerHTML = '';
    this.actionsArea.classList.remove('hidden');
    for (const a of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = a.label;
      if (a.variant === 'primary') btn.classList.add('is-primary');
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.pendingDismiss = null; // a button was chosen — not a dismissal
        if (a.onClick) {
          try { a.onClick(btn); } catch { /* caller logs */ }
        } else {
          this.onSend(a.label);
        }
      });
      this.actionsArea.appendChild(btn);
    }
  }

  /** Backward-compat alias. Some callers used `showError` historically;
   *  it's now sugar over speakError. */
  showError(text: string, onRetry?: () => void): void {
    this.speakError(text, onRetry);
  }

  /** v0.19.0 — defaults the bubble's resting state. Compact-by-default
   *  is opt-in via Settings; standard remains the safe default for any
   *  caller that doesn't care. */
  setDefaultState(state: DefaultBubbleState): void {
    this.defaultState = state;
  }

  /** v0.20.0-alpha.14 — main (window.ts) decides whether the bubble body
   *  grows above or below Clippy based on which screen edge he's near, and
   *  pushes the chosen side here so the surface stays next to him.
   *  'above' = Clippy below the bubble (default); 'below' = Clippy above it. */
  setSide(side: 'above' | 'below'): void {
    this.bubble.classList.toggle('bubble--below', side === 'below');
    requestAnimationFrame(() => { this.bubbleRect = this.bubble.getBoundingClientRect(); });
  }

  /** v0.21 — "open the chat" (plain click on Clippy): the expanded panel
   *  with the recent conversation above the composer, instead of a fresh
   *  "What can I help you with?" line that hid everything said before. */
  openChat(): void {
    this.fireDismiss();
    this.showingHistory = false;
    this.actionsArea.classList.add('hidden');
    this.actionsArea.innerHTML = '';
    this.setState('expanded');
    this.setTint('default', { hint: false });
    this.sticky = false;
    this.show();
    this.renderHistoryPanel();
  }

  /** v0.21 — seed the panel with main's persisted conversation (brain's
   *  conversation-history.json) at startup. Prepended, so anything Clippy
   *  already said this session stays after it. */
  loadHistory(rows: unknown): void {
    const restored = fromPersisted(rows);
    if (restored.length === 0) return;
    this.chatHistory = [...restored, ...this.chatHistory];
    if (this.state === 'expanded') this.renderHistoryPanel();
  }

  /** v0.19.0 — pin toggle persisted via settings. When pinned, the
   *  bubble stays in its current expanded/standard state across
   *  successive speak() calls (auto-hide is also suppressed). */
  setPinned(pinned: boolean): void {
    this.pinned = pinned;
    if (this.pinBtn) this.pinBtn.setAttribute('aria-pressed', String(pinned));
  }

  // ───────────────────────────────────────────────────────────────────
  // Existing public API — kept backward compatible
  // ───────────────────────────────────────────────────────────────────

  /**
   * A streamed reply's text so far (main's clippy-speak-partial): shown as it
   * arrives, swapped in place on every chunk (no typewriter), never in the
   * history and never spoken. '' clears it. The reply itself comes through
   * speak(), which replaces it.
   */
  showPartial(taskId: string, text: string): void {
    if (!text) {
      if (this.live?.taskId === taskId) this.showThinking(); // back to the working look; drops the live text
      return;
    }
    const first = !this.live;
    this.live = { taskId };
    this.lastActivity = Date.now();
    if (this.state === 'expanded') {
      this.history.querySelector('.chat-thinking')?.remove();
      let row = this.history.querySelector<HTMLElement>('.chat-live');
      if (!row) {
        row = document.createElement('div');
        row.className = 'chat-msg chat-clippy chat-live';
        this.history.appendChild(row);
      }
      const label = document.createElement('span');
      label.className = 'chat-label';
      label.textContent = 'Clippy';
      row.replaceChildren(label, document.createTextNode(text));
      this.history.scrollTop = this.history.scrollHeight;
      if (first) { this.setTint('default'); this.show(); }
      return;
    }
    if (first) {
      this.showingHistory = false;
      if (!this.pinned || this.state === 'compact') this.setState('standard');
      this.setTint('default', { hint: true });
      this.show();
      this.actionsArea.classList.add('hidden');
      this.actionsArea.innerHTML = '';
      this.clearTypeTimer();
      this.bubbleText.className = '';
    }
    this.bubbleText.textContent = text;
  }

  speak(text: string, opts: { autoState?: BubbleState; tint?: BubbleTint; sticky?: boolean; ephemeral?: boolean } = {}): void {
    this.fireDismiss();
    // The live text of this reply is already on screen: swap, don't type it out again.
    const wasLive = !!this.live;
    this.live = null;
    // A quick quip (drag-react.ts) is not part of the conversation.
    if (!opts.ephemeral) this.chatHistory.push({ role: 'clippy', text, time: new Date() });
    this.showingHistory = false;
    // Pick a sane state if the caller didn't ask for one. Short tips →
    // compact (when the user has opted into it as the default); long
    // replies or anything with markdown → standard.
    const targetState: BubbleState = opts.autoState ?? this.chooseStateFor(text);
    if (!this.pinned || this.state === 'compact') {
      this.setState(targetState);
    } else if (this.state === 'standard') {
      // Pinned standard: don't resize the window, but re-show the input
      // that submit() hid while Clippy was thinking.
      this.inputArea.classList.remove('hidden');
      this.input.focus();
    }
    // Tint defaults to neutral "default" for proactive tips. Callers
    // can override via opts.tint.
    if (opts.tint) this.setTint(opts.tint);
    else this.setTint('default', { hint: this.state !== 'expanded' });

    this.show();
    this.actionsArea.classList.add('hidden');
    this.actionsArea.innerHTML = '';

    if (this.state === 'expanded') {
      // Expanded panel uses the history view for replies. Re-render
      // history including this new message.
      this.renderHistoryPanel(!wasLive);
    } else {
      this.bubbleText.textContent = '';
      this.bubbleText.className = '';
      this.clearTypeTimer();
      if (hasMarkdown(text)) this.bubbleText.innerHTML = this.renderMarkdown(text); // same rendering as the chat panel
      else if (wasLive) this.bubbleText.textContent = text;
      else this.typeOut(text);
    }
    // sticky = wait for the user (approval prompt); never auto-minimized.
    this.sticky = !!opts.sticky;
  }

  private fireDismiss(): void {
    const cb = this.pendingDismiss;
    this.pendingDismiss = null;
    if (cb) { try { cb(); } catch { /* caller logs */ } }
  }

  /**
   * v0.12.5 — visually distinct error reply with optional retry. Now
   * also flips the bubble's data-tint to "error", which both colors
   * the wash and plays the shake animation once.
   */
  speakError(text: string, onRetry?: () => void): void {
    this.fireDismiss();
    this.live = null;
    this.chatHistory.push({ role: 'clippy', text, time: new Date() });
    this.showingHistory = false;
    // Errors stay in whatever state we were in (don't escalate compact
    // → standard mid-error), but force the legacy class so older CSS
    // selectors keep matching.
    if (this.state === 'compact') this.setState('standard');
    this.setTint('error');
    this.show();
    this.actionsArea.classList.add('hidden');

    if (this.state === 'expanded') {
      this.renderHistoryPanel();
    } else {
      this.bubbleText.textContent = text;
      this.bubbleText.className = 'bubble-error';
      this.clearTypeTimer();

      if (onRetry) {
        const btn = document.createElement('button');
        btn.className = 'bubble-retry-btn';
        btn.textContent = 'Try again';
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          btn.disabled = true;
          btn.textContent = 'Retrying…';
          try { onRetry(); } catch { /* swallow */ }
        });
        this.bubbleText.appendChild(document.createElement('br'));
        this.bubbleText.appendChild(btn);
      }
    }
    this.sticky = false;
  }

  setAutoHideMs(ms: number): void {
    this.autoHideMs = Math.max(0, ms | 0);
  }

  private listening = false;

  /** Classes on #clippy-container (and the composer) that CSS turns into Clippy's reactions. */
  private syncReactions(): void {
    const thinking = !this.bubble.classList.contains('hidden')
      && !!(this.bubbleText.querySelector('.typing') || this.history.querySelector('.chat-thinking'));
    const c = document.getElementById('clippy-container');
    c?.classList.toggle('is-working', this.working);
    c?.classList.toggle('is-listening', this.listening);
    this.bubble.querySelector('.bubble-composer')?.classList.toggle('is-busy', thinking || this.working);
  }

  /**
   * Clippy is thinking / working. No status pill (owner, 2026-11-19): outside
   * the chat panel the surface recoils into Clippy and his own animation shows
   * he is busy; the reply or the error opens the flyout again. The chat panel
   * stays open and shows the ellipsis as a Clippy row.
   */
  showThinking(): void {
    // A streamed reply's live text is gone the moment Clippy is thinking again.
    this.live = null;
    this.history.querySelector('.chat-live')?.remove();
    if (this.state !== 'expanded') { this.minimize(); return; }
    this.fireDismiss();
    this.showingHistory = false;
    this.sticky = false;
    this.setTint('busy');
    this.show();
    this.actionsArea.classList.add('hidden');
    this.actionsArea.innerHTML = '';
    if (!this.history.querySelector('.chat-thinking')) {
      const row = document.createElement('div');
      row.className = 'chat-msg chat-clippy chat-thinking';
      row.innerHTML = TYPING_HTML;
      this.history.appendChild(row);
      this.history.scrollTop = this.history.scrollHeight;
    }
  }

  /** A task is running (main's working-start / working-stop). */
  isWorking(): boolean {
    return this.working;
  }

  /** The text box, a reply or a prompt is showing (not the compact pill). */
  isOpen(): boolean {
    return !this.bubble.classList.contains('hidden') && this.state !== 'compact';
  }

  /**
   * True while the user is mid-conversation: half-typed text, the chat panel
   * open, or a prompt with buttons waiting. Main reads it (via main.ts) before
   * interrupting with an offer or an idle update restart.
   */
  isBusyForPrompt(): boolean {
    // hide() (X, sleep, auto-hide) keeps `state` and the action chips as they
    // were, so only a shown bubble counts. Otherwise the macOS "vX is ready!
    // [Restart to update] [Later]" prompt, auto-hidden or slept through, read
    // as busy forever and the idle install never ran. A half-typed draft
    // still counts.
    const shown = !this.bubble.classList.contains('hidden');
    return (shown && this.state === 'expanded')
      || this.input.value.trim() !== ''
      || (shown && !this.actionsArea.classList.contains('hidden'));
  }

  /** First-run name question: swap the input's placeholder (null restores the default) and focus it. */
  setInputPlaceholder(text: string | null): void {
    this.input.placeholder = text ?? INPUT_PLACEHOLDER;
  }

  focusInput(): void {
    this.inputArea.classList.remove('hidden');
    this.input.focus();
  }

  /** Let the exit fade play, then shrink the OS window; any show() in between cancels it. */
  private collapse = new DeferredCollapse(() => window.clippy.collapseWindow());
  /** Same, for the longer recoil of minimize(). */
  private recoil = new DeferredCollapse(() => window.clippy.collapseWindow(), RECOIL_MS);

  /** Close: dismiss the surface and drop the draft. */
  hide(): void {
    this.fireDismiss();
    this.bubble.classList.remove('bubble--recoil');
    this.bubble.classList.add('hidden');
    this.hideInput();
    this.showingHistory = false;
    this.sticky = false;
    this.clearTypeTimer();
    this.recoil.cancel();
    this.collapse.schedule();
  }

  /**
   * Minimize: the surface recoils into Clippy (style.css .bubble--recoil) and
   * hides. The draft and the conversation stay, so the next open has them. A
   * prompt still waiting for an answer counts as dismissed.
   */
  minimize(): void {
    this.fireDismiss();
    if (this.bubble.classList.contains('hidden')) return;
    this.bubble.classList.add('bubble--recoil', 'hidden');
    this.showingHistory = false;
    this.sticky = false;
    this.clearTypeTimer();
    this.collapse.cancel();
    this.recoil.schedule();
  }

  // Public so smoke tests + main.ts can call it directly.
  toggleInput(): void {
    const hidden = this.inputArea.classList.contains('hidden');
    if (hidden) {
      this.inputArea.classList.remove('hidden');
      this.input.focus();
    } else {
      this.hideInput();
    }
  }

  /** Barge-in engage: the user clicked Clippy mid-speech (report 2026-06-15).
   *  Keep whatever text is already shown — don't overwrite their reply with a
   *  canned prompt — but make sure we're visible with the input open + focused
   *  (the caret in the field keeps it from auto-minimizing). The TTS audio is
   *  stopped by the caller. */
  engageForReply(): void {
    this.show();
    if (this.state === 'compact') this.setState('standard');
    if (this.inputArea.classList.contains('hidden')) {
      this.inputArea.classList.remove('hidden');
    }
    this.input.focus();
  }

  // ───────────────────────────────────────────────────────────────────
  // Private helpers
  // ───────────────────────────────────────────────────────────────────

  private chooseStateFor(text: string): BubbleState {
    // If user pinned to expanded, stay there.
    if (this.pinned && this.state === 'expanded') return 'expanded';
    if (this.pinned && this.state === 'standard') return 'standard';
    // Short tips honor the user's default-state preference.
    if (this.defaultState === 'compact' && text.length <= COMPACT_TEXT_THRESHOLD) {
      return 'compact';
    }
    return 'standard';
  }

  /** `instant`: opened from the keyboard (voice hotkey), so no fade. */
  private show(instant = false): void {
    this.collapse.cancel();
    this.recoil.cancel();
    this.bubble.classList.remove('bubble--recoil');
    this.lastActivity = Date.now();
    if (instant) {
      this.bubble.setAttribute('data-instant', '');
      requestAnimationFrame(() => this.bubble.removeAttribute('data-instant'));
    }
    this.bubble.classList.remove('hidden');
    window.clippy.expandWindow();
    // Force a rect refresh after the show transition.
    requestAnimationFrame(() => { this.bubbleRect = this.bubble.getBoundingClientRect(); });
  }

  private showChatHistory(): void {
    this.showingHistory = true;
    this.lastActivity = Date.now();
    this.bubbleText.className = 'chat-history';
    if (this.chatHistory.length === 0) {
      this.bubbleText.innerHTML = '<div class="chat-empty">No messages yet. Click to chat!</div>';
      this.toggleInput();
      return;
    }
    this.bubbleText.innerHTML = this.renderRows(visibleHistory(this.chatHistory, 8));
    this.bubbleText.scrollTop = this.bubbleText.scrollHeight;
    this.inputArea.classList.remove('hidden');
    this.input.focus();
  }

  /** Expanded-state history panel: last 20 user + Clippy turns, newest at
   *  the bottom, auto-scrolled. */
  private renderHistoryPanel(animateLast = false): void {
    const recent = visibleHistory(this.chatHistory);
    if (recent.length === 0) {
      this.history.innerHTML = '<div class="chat-empty">No messages yet. Say hello!</div>';
      return;
    }
    this.history.innerHTML = this.renderRows(recent, animateLast);
    this.history.scrollTop = this.history.scrollHeight;
  }

  /** Chat rows: user turns right/accent as plain text (no HTML injection
   *  risk); Clippy turns left, markdown-rendered. The role label is
   *  visually hidden — side + colour carry it for sighted users. */
  private renderRows(msgs: ChatMessage[], animateLast = false): string {
    return msgs.map((msg, i) => {
      const cls = animateLast && i === msgs.length - 1 ? ' is-new' : '';
      return msg.role === 'user'
      ? `<div class="chat-msg chat-user${cls}"><span class="chat-label">You</span>${this.escapeHtml(msg.text)}</div>`
      : `<div class="chat-msg chat-clippy${cls}"><span class="chat-label">Clippy</span>${this.renderMarkdown(msg.text)}</div>`;
    }).join('');
  }

  /** v0.21 — inline confirm for the header's trash button; lives in the
   *  history panel so nothing pops a native dialog over the bubble. */
  private askClearConversation(): void {
    if (this.history.querySelector('.chat-clear-confirm')) return;
    const row = document.createElement('div');
    row.className = 'chat-clear-confirm';
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', 'Clear conversation?');
    row.innerHTML = '<span>Clear this conversation?</span>'
      + '<button type="button" class="is-danger">Clear</button>'
      + '<button type="button">Keep</button>';
    const [yes, no] = Array.from(row.querySelectorAll('button'));
    yes.addEventListener('click', (e) => { e.stopPropagation(); this.clearConversation(); });
    no.addEventListener('click', (e) => { e.stopPropagation(); row.remove(); this.input.focus(); });
    this.history.appendChild(row);
    this.history.scrollTop = this.history.scrollHeight;
    yes.focus();
  }

  private clearConversation(): void {
    this.chatHistory = [];
    this.renderHistoryPanel();
    this.input.focus();
    window.clippy.clearConversation?.().catch(() => { /* non-fatal — panel is already clear */ });
  }

  /** v0.21 — keep the composer in step with its text: send is disabled
   *  while empty; the textarea grows up to 4 lines, then scrolls. */
  private syncComposer(): void {
    const stop = this.showsStop();
    this.sendBtn.disabled = !stop && this.input.value.trim() === '';
    this.sendBtn.classList.toggle('is-stop', stop);
    this.sendBtn.title = stop ? 'Stop (Esc)' : 'Send (Enter)';
    this.sendBtn.setAttribute('aria-label', stop ? 'Stop' : 'Send');
    this.input.style.height = 'auto';
    const { height, scrolls } = composerHeight(this.input.scrollHeight);
    this.input.style.height = `${height}px`;
    this.input.style.overflowY = scrolls ? 'auto' : 'hidden';
  }

  /** v0.21 — main's working-start / working-stop. While a task runs and the
   *  draft is empty, the send button becomes Stop. Typing a new message
   *  turns it back into Send (sending overrides the task, as before). */
  setWorking(working: boolean, outcome?: string): void {
    this.working = working;
    this.syncReactions();
    this.syncComposer();
    if (this.workingTimer) { clearInterval(this.workingTimer); this.workingTimer = null; }
    if (!this.statusEl) return;
    this.statusEl.dataset.busy = String(working);
    delete this.statusEl.dataset.outcome;
    if (!working) {
      // v0.22 — say how the task ended for a few seconds, then back to Ready.
      const label = outcome ? OUTCOME_LABELS[outcome] : undefined;
      if (!label) { this.statusEl.textContent = 'Ready'; return; }
      this.statusEl.textContent = label;
      this.statusEl.dataset.outcome = outcome;
      this.workingTimer = setInterval(() => this.setWorking(false), OUTCOME_SHOW_MS);
      return;
    }
    const started = Date.now();
    const tick = () => {
      this.statusEl!.textContent = `Working · ${Math.round((Date.now() - started) / 1000)} s`;
    };
    tick();
    this.workingTimer = setInterval(tick, 1000);
  }

  private showsStop(): boolean {
    return this.working && this.input.value.trim() === '';
  }

  private stopTask(): void {
    window.clippy.stopTask?.().catch(() => { /* non-fatal — task ends on its own */ });
  }

  /** ↑ recalls only from an empty draft or while already recalling, and only
   *  with the caret on the first line (↓: last line) so multi-line edits
   *  still move the caret normally. */
  private canRecall(key: 'ArrowUp' | 'ArrowDown'): boolean {
    if (this.input.value !== '' && this.recallIdx === null) return false;
    const { value, selectionStart, selectionEnd } = this.input;
    if (selectionStart !== selectionEnd) return false;
    return key === 'ArrowUp'
      ? !value.slice(0, selectionStart).includes('\n')
      : !value.slice(selectionEnd).includes('\n');
  }

  private escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  private hideInput(): void {
    this.inputArea.classList.add('hidden');
    this.input.value = '';
    this.syncComposer();
  }

  private submit(): void {
    const text = this.input.value.trim();
    if (!text) return;
    this.chatHistory.push({ role: 'user', text, time: new Date() });
    this.input.value = '';
    this.recallIdx = null;
    this.syncComposer();
    if (this.state === 'expanded') this.renderHistoryPanel(true);
    if (this.state !== 'expanded') this.hideInput();
    this.showThinking();
    this.onSend(text);
  }

  /** Reveal text at a constant rate, capped (bubble-motion.ts). Whole code points, so an emoji is never split. */
  private typeOut(text: string): void {
    if (reducedMotion() || typeTotalMs(text) <= 0) { this.bubbleText.textContent = text; return; }
    const t0 = performance.now();
    // A timer, not requestAnimationFrame: it keeps running if the window is occluded, so no bubble is left half-typed.
    this.typeTimer = window.setInterval(() => {
      const shown = typedText(text, performance.now() - t0);
      this.bubbleText.textContent = shown;
      if (shown.length >= text.length) this.clearTypeTimer();
    }, 16);
  }

  private clearTypeTimer(): void {
    if (this.typeTimer !== null) {
      clearInterval(this.typeTimer);
      this.typeTimer = null;
    }
  }

  // ── Smart-avoidance cursor pump ──────────────────────────────────
  private onCursorTick(pos: { cx: number; cy: number; mx: number; my: number }): void {
    // Skip if the bubble is hidden — no point thrashing transforms.
    if (this.bubble.classList.contains('hidden')) return;
    if (!this.bubbleRect) this.bubbleRect = this.bubble.getBoundingClientRect();
    const r = this.bubbleRect;
    if (!r) return;
    // Translate global mouse coords (mx/my) into client-space relative
    // to the window. We don't have window origin from here — preload
    // already publishes both global (mx) and clippy-relative (cx) coords;
    // cx is what we want for hit-testing against client geometry.
    const px = pos.cx;
    const py = pos.cy;
    // Closest distance from cursor to the bubble's edge (0 if inside).
    const dx = Math.max(r.left - px, 0, px - r.right);
    const dy = Math.max(r.top - py, 0, py - r.bottom);
    const dist = Math.hypot(dx, dy);

    const releaseThresh = this.avoiding ? AVOIDANCE_RELEASE_PX : AVOIDANCE_RADIUS_PX;
    if (dist < AVOIDANCE_RADIUS_PX && !this.avoiding) {
      // Direction from bubble center to cursor — slide opposite.
      const cx = (r.left + r.right) / 2;
      const cy = (r.top + r.bottom) / 2;
      const vx = px - cx;
      const vy = py - cy;
      // Pick dominant axis. Horizontal usually wins because the bubble
      // sits in a vertical strip on the right; left-slide is the most
      // common avoidance direction.
      if (Math.abs(vx) >= Math.abs(vy)) {
        this.avoiding = vx > 0 ? 'left' : 'right';
      } else {
        this.avoiding = vy > 0 ? 'up' : 'down';
      }
      this.bubble.setAttribute('data-avoid', this.avoiding);
    } else if (dist > releaseThresh && this.avoiding) {
      this.avoiding = '';
      this.bubble.removeAttribute('data-avoid');
    }
  }

  // ── v0.17.0 — Voice input (unchanged from previous patch) ───────

  isRecording(): boolean {
    return this.recorder?.getState() === 'recording' || this.recorder?.getState() === 'requesting';
  }

  setVoiceEnabled(enabled: boolean): void {
    this.voiceEnabled = enabled;
    if (this.micBtn) this.micBtn.style.display = enabled ? '' : 'none';
    if (!enabled && this.recorder) this.recorder.cancel();
  }

  setAnimCallback(cb: (name: string) => void): void {
    this.animCb = cb;
  }

  private requestAnim(name: string): void {
    if (this.animCb) this.animCb(name);
  }

  async startVoice(): Promise<void> {
    if (!this.voiceEnabled) return;
    if (this.isRecording()) return;
    this.onVoiceStart?.();
    this.show(true);
    if (this.state === 'compact') this.setState('standard');
    if (this.inputArea.classList.contains('hidden')) this.toggleInput();

    if (!this.recorder) {
      this.recorder = new Recorder({
        onLevel: (level) => {
          if (this.micLevel) {
            this.micLevel.style.setProperty('--lvl', String(0.4 + level * 1.4));
          }
          // The composer glow reads the same live level, and only while recording.
          if (this.listening) document.getElementById('clippy-container')?.style.setProperty('--lvl', String(0.4 + level * 1.4));
          if (this.micBtn?.classList.contains('recording')) {
            this.micBtn.closest<HTMLElement>('.bubble-composer')?.style.setProperty('--lvl', String(0.4 + level * 1.4));
          }
        },
        onStateChange: (s) => {
          if (this.micBtn) {
            this.micBtn.classList.toggle('recording', s === 'recording');
            this.micBtn.classList.toggle('encoding', s === 'encoding');
            const composer = this.micBtn.closest<HTMLElement>('.bubble-composer');
            composer?.classList.toggle('is-recording', s === 'recording');
            if (s !== 'recording') composer?.style.removeProperty('--lvl');
          }
          this.listening = s === 'recording';
          if (!this.listening) document.getElementById('clippy-container')?.style.removeProperty('--lvl');
          this.syncReactions();
          if (s === 'recording') this.requestAnim('Hearing_1');
          else if (s === 'idle') this.requestAnim('Idle1_1');
        },
        onResult: (wav, durationMs, clip) => {
          // Silence gate: a clip with no sound in it is never transcribed, so
          // whisper cannot turn it into "[BLANK_AUDIO]" or "you". A tap too
          // short to judge the microphone by gets the plain line.
          if (isSilentClip(clip.rms)) {
            this.speakError(durationMs >= SHORT_CLIP_MS ? silentMicMessage(clip.micLabel) : HEARD_NOTHING);
            return;
          }
          this.input.placeholder = 'Transcribing...';
          this.input.disabled = true;
          void window.clippy.transcribeAudio?.(wav)
            .then((res) => {
              this.input.disabled = false;
              this.input.placeholder = INPUT_PLACEHOLDER;
              if (!res || !res.ok) {
                this.speakError(`Voice failed: ${(res && res.error) || 'unknown error'}`);
                return;
              }
              const text = (res.text || '').trim();
              if (!text) {
                this.speakError(HEARD_NOTHING);
                return;
              }
              this.input.value = text;
              this.syncComposer();
              this.input.focus();
              if (durationMs >= 600 && text.length >= 4 && /\s/.test(text)) {
                setTimeout(() => this.submit(), 350);
              }
            })
            .catch((err) => {
              this.input.disabled = false;
              this.input.placeholder = INPUT_PLACEHOLDER;
              this.speakError(`Voice failed: ${err instanceof Error ? err.message : String(err)}`);
            });
        },
        onError: (msg) => {
          this.speakError(msg);
        },
        onMicSwitched: (deadLabel, liveLabel) => {
          // Shown while recording goes on: keep the bubble as it is.
          this.speak(micSwitchedMessage(deadLabel, liveLabel), { autoState: this.state === 'compact' ? 'standard' : this.state });
        },
      });
    }

    // The microphone chosen in Settings → Voice, read fresh so a change there
    // applies to the next recording.
    try { this.recorder.setMic((await window.clippy.getMicDevice?.()) ?? null); } catch { /* Automatic */ }

    try {
      window.clippy.sttPrewarm?.();
      await this.recorder.start();
    } catch {
      // Recorder already emitted onError
    }
  }

  async stopVoice(): Promise<void> {
    if (!this.recorder) return;
    if (this.recorder.getState() === 'recording') {
      await this.recorder.stop();
    }
  }

  cancelVoice(): void {
    if (!this.recorder) return;
    this.recorder.cancel();
    this.input.placeholder = INPUT_PLACEHOLDER;
    this.input.disabled = false;
    if (this.micBtn) {
      this.micBtn.classList.remove('recording', 'encoding');
    }
    this.requestAnim('Idle1_1');
  }
}
