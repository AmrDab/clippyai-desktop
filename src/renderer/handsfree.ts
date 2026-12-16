/**
 * Hands-free mode: Live mode without a cloud voice. The same noise gate and
 * talk turn as renderer/live.ts decide when the user has stopped talking; the
 * request is transcribed on the computer (bundled Whisper, Apple Speech on a
 * Mac) and main runs it as a normal request, so Clippy's own speech voice
 * answers. The mic reopens when main says the task is done and Clippy has
 * stopped talking.
 */

import { NoiseGate, TalkTurn } from './noise-gate';
import { encodeWav } from './recorder';

/** Audio kept from just before the gate opened, so the first syllable isn't cut. */
const PRE_ROLL_MS = 400;
/** The gate's tail. The clip is kept whole once speech starts, so a long tail only delayed the end of a request. */
const HOLD_MS = 300;

export class HandsFreeClient {
  active = false;
  onListening: (listening: boolean) => void = () => {};
  private mic: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private node: ScriptProcessorNode | null = null;
  private gate = new NoiseGate(HOLD_MS);
  /** 0.7 s of quiet ends a request (owner 2026-12-16: faster than Live's 1 s). */
  private turn = new TalkTurn(700, 180_000);
  private pre: Float32Array[] = [];
  private clip: Float32Array[] = [];
  private rate = 48000;
  private relistenTimer: number | undefined;

  constructor(private readonly isSpeaking: () => boolean) {}

  async start(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
      });
      const ctx = new AudioContext();
      this.ctx = ctx;
      this.rate = ctx.sampleRate;
      this.gate = new NoiseGate(HOLD_MS);
      const src = ctx.createMediaStreamSource(this.mic);
      const node = ctx.createScriptProcessor(2048, 1, 1);
      this.node = node;
      node.onaudioprocess = (e) => this.onFrame(new Float32Array(e.inputBuffer.getChannelData(0)));
      src.connect(node);
      node.connect(ctx.destination);
      window.clippy.log?.('INFO', 'Live', 'handsfree.mic', { label: this.mic.getAudioTracks()[0]?.label, rate: this.rate });
      this.listenWhenQuiet();
    } catch (err) {
      window.clippy.log?.('WARN', 'Live', 'handsfree start failed', { err: String(err) });
      window.clippy.liveEvent?.({ type: 'connection.failed' });
      this.stop();
    }
  }

  stop(): void {
    this.active = false;
    window.clearTimeout(this.relistenTimer);
    this.unlisten();
    try { this.node?.disconnect(); } catch { /* gone */ }
    if (this.node) this.node.onaudioprocess = null;
    this.node = null;
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.mic?.getTracks().forEach((t) => t.stop());
    this.mic = null;
  }

  /** Open the mic once Clippy has stopped talking (he must not hear himself). */
  listenWhenQuiet(): void {
    window.clearTimeout(this.relistenTimer);
    let quiet = 0;
    const check = (): void => {
      if (!this.active || this.turn.listening) return;
      quiet = this.isSpeaking() ? 0 : quiet + 1;
      if (quiet >= 3) this.listen();
      else this.relistenTimer = window.setTimeout(check, 150);
    };
    this.relistenTimer = window.setTimeout(check, 150);
  }

  unlisten(): void {
    if (!this.turn.listening) return;
    this.turn.end();
    this.setListening(false);
  }

  private listen(): void {
    if (!this.active || this.turn.listening) return;
    this.pre = [];
    this.clip = [];
    this.turn.begin(performance.now());
    this.setListening(true);
  }

  private setListening(on: boolean): void {
    this.onListening(on);
    window.clippy.liveEvent?.({ type: 'mic.state', listening: on });
  }

  private onFrame(frame: Float32Array): void {
    // Clippy's own voice neither teaches the gate the room nor reaches a request.
    if (!this.active || this.isSpeaking()) return;
    let sum = 0;
    for (const v of frame) sum += v * v;
    const now = performance.now();
    const voice = this.gate.update(Math.sqrt(sum / frame.length), now);
    if (!this.turn.listening) return;
    this.turn.update(voice, now);
    if (this.clip.length || voice) {
      if (!this.clip.length) this.clip = this.pre;
      this.clip.push(frame);
    } else {
      this.pre.push(frame);
      const keep = Math.ceil((PRE_ROLL_MS / 1000) * this.rate / frame.length);
      if (this.pre.length > keep) this.pre.shift();
    }
    if (!this.turn.listening) {
      this.setListening(false);
      const clip = this.clip;
      this.clip = [];
      this.pre = [];
      if (clip.length) void this.send(clip);
      else this.listenWhenQuiet(); // nothing said for a long while: keep listening
    }
  }

  private async send(clip: Float32Array[]): Promise<void> {
    const started = performance.now();
    const res = await window.clippy.transcribeAudio?.(encodeWav(clip, this.rate)).catch(() => null);
    const text = res?.ok ? (res.text ?? '').trim() : '';
    window.clippy.log?.('INFO', 'Live', 'handsfree.transcribed', { ms: Math.round(performance.now() - started), ok: !!res?.ok, chars: text.length });
    if (!this.active) return;
    // A noise, or nothing Whisper could read: listen again. Otherwise main runs
    // it and sends 'listen' when the task is done.
    if (!text) { this.listenWhenQuiet(); return; }
    window.clippy.liveEvent?.({ type: 'local.heard', text });
  }
}
