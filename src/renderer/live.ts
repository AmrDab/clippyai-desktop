/**
 * Live mode (Power): the WebRTC link to Clippy's realtime voice. Main
 * (main/live.ts) decides what to do with each event; this page only connects,
 * plays the voice, and passes events both ways.
 */

/** Events main acts on; the rest stay in the page. */
import { NoiseGate, TalkTurn } from './noise-gate';

const FORWARD = new Set([
  'session.started',
  'session.input_transcript.delta',
  'session.delegation.created',
  'session.usage.updated',
  'session.closed',
  'session.paused',
  'session.resumed',
  'error',
]);

export class LiveClient {
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private mic: MediaStream | null = null;
  private audio: HTMLAudioElement | null = null;
  active = false;
  /** Clippy's voice is talking (from output transcript deltas); drives the sprite. */
  onSpeaking: (speaking: boolean) => void = () => {};
  private speakingTimer: number | undefined;
  private spoke = false;
  private ctx: AudioContext | null = null;
  private gate: NoiseGate | null = null;
  private gateTimer: number | undefined;
  /**
   * The mic is open for one request at a time (TalkTurn) and reopens by itself
   * once Clippy has finished talking (never while he talks, so he doesn't hear
   * himself), until the user ends Live mode.
   */
  private turn = new TalkTurn(1000, 180_000);
  private relistenTimer: number | undefined;
  /** The voice service heard words in this turn (not just a noise that opened the gate). */
  private heardWords = false;
  private seenTypes = new Set<string>();
  /** The mic opened or closed: drives the mic button and tells main. */
  onListening: (listening: boolean) => void = () => {};
  private said = '';

  async start(): Promise<void> {
    if (this.active) return;
    this.active = true;
    this.spoke = false;
    this.seenTypes.clear();
    try {
      // No automatic gain: it turns a quiet room's hiss up between words.
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
      });
      const sendTrack = this.gated(this.mic);
      const pc = new RTCPeerConnection();
      this.pc = pc;
      this.audio = new Audio();
      this.audio.autoplay = true;
      pc.ontrack = (e) => {
        if (!this.audio) return;
        this.audio.srcObject = e.streams[0];
        this.audio.play().catch((err) => window.clippy.log?.('WARN', 'Live', 'voice playback blocked', { err: String(err) }));
      };
      pc.onconnectionstatechange = () => {
        if (this.active && (pc.connectionState === 'failed' || pc.connectionState === 'disconnected')) {
          window.clippy.liveEvent?.({ type: 'connection.failed' });
        }
      };
      pc.addTrack(sendTrack, new MediaStream([sendTrack]));
      const dc = pc.createDataChannel('oai-events');
      this.dc = dc;
      dc.onmessage = (m) => this.onMessage(m.data);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await this.iceGathered(pc);
      const answer = await window.clippy.liveOffer!(pc.localDescription!.sdp);
      if (!answer?.sdp || !this.active) { this.teardown(); return; }
      await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
      this.logMic();
      this.listen();
    } catch (err) {
      window.clippy.log?.('WARN', 'Live', 'start failed', { err: String(err) });
      window.clippy.liveEvent?.({ type: 'connection.failed' });
      this.teardown();
    }
  }

  /** Ask the session to close (main gets session.closed with the usage), then tear down. */
  stop(): void {
    if (!this.active) return;
    this.active = false;
    try { this.dc?.send(JSON.stringify({ type: 'session.close' })); } catch { /* channel gone */ }
    window.setTimeout(() => this.teardown(), 1500);
  }

  /** Open the mic for one request; it closes by itself when the user stops talking. */
  listen(): void {
    if (!this.active || this.turn.listening) return;
    this.turn.begin(performance.now());
    this.heardWords = false;
    this.setListening(true);
  }

  /** Reopen the mic after `ms` unless Clippy starts talking (then: when he stops). */
  private relistenSoon(ms: number): void {
    window.clearTimeout(this.relistenTimer);
    this.relistenTimer = window.setTimeout(() => this.listen(), ms);
  }

  /** Close the mic now (the voice key pressed again). */
  unlisten(): void {
    if (!this.turn.listening) return;
    this.turn.end();
    this.setListening(false);
  }

  get listening(): boolean { return this.turn.listening; }

  private setListening(on: boolean): void {
    this.onListening(on);
    window.clippy.liveEvent?.({ type: 'mic.state', listening: on });
  }

  send(ev: Record<string, unknown>): void {
    if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(ev));
  }

  private onMessage(data: string): void {
    let ev: { type?: string };
    try { ev = JSON.parse(data); } catch { return; }
    if (ev.type && !this.seenTypes.has(ev.type)) {
      // Each event type once per session, name only: shows what the voice service
      // sends that Clippy doesn't act on (e.g. a request it never delegated).
      this.seenTypes.add(ev.type);
      window.clippy.log?.('INFO', 'Live', 'event.type', { type: ev.type });
    }
    if (ev.type === 'session.input_transcript.delta') this.heardWords = true;
    if (ev.type === 'session.output_transcript.delta') {
      if (!this.spoke) { this.spoke = true; window.clippy.log?.('INFO', 'Live', 'voice.first_words'); }
      window.clearTimeout(this.relistenTimer);
      this.said += (ev as { delta?: string }).delta ?? '';
      this.onSpeaking(true);
      window.clearTimeout(this.speakingTimer);
      this.speakingTimer = window.setTimeout(() => {
        this.onSpeaking(false);
        window.clippy.liveEvent?.({ type: 'voice.said', text: this.said.slice(0, 300) });
        this.said = '';
        if (this.active && !this.turn.listening) this.relistenSoon(300);
      }, 900);
      return;
    }
    if (ev.type && FORWARD.has(ev.type)) window.clippy.liveEvent?.(ev);
  }

  /**
   * The mic through the noise gate: true silence goes out between words, so the
   * voice service knows when the user has stopped talking.
   */
  private gated(mic: MediaStream): MediaStreamTrack {
    const ctx = new AudioContext();
    this.ctx = ctx;
    const src = ctx.createMediaStreamSource(mic);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    const out = ctx.createMediaStreamDestination();
    src.connect(analyser);
    src.connect(gain).connect(out);
    const gate = new NoiseGate();
    this.gate = gate;
    const buf = new Float32Array(analyser.fftSize);
    this.gateTimer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const now = performance.now();
      const was = this.turn.listening;
      const pass = this.turn.update(gate.update(Math.sqrt(sum / buf.length), now), now);
      gain.gain.setTargetAtTime(pass ? 1 : 0, ctx.currentTime, 0.015);
      if (was && !this.turn.listening) {
        this.setListening(false);
        // Words: wait for Clippy's reply (he talks, then the mic reopens). Only a
        // noise: listen again right away, after a beat for late transcript words.
        window.clearTimeout(this.relistenTimer);
        this.relistenTimer = window.setTimeout(() => this.relistenSoon(this.heardWords ? 2400 : 0), 600);
      }
    }, 50);
    return out.stream.getAudioTracks()[0];
  }

  /** Which mic Live mode uses and whether audio leaves the PC (first 30 s): 'Live heard nothing' is otherwise invisible. */
  private logMic(): void {
    const track = this.mic?.getAudioTracks()[0];
    window.clippy.log?.('INFO', 'Live', 'mic', { label: track?.label, muted: track?.muted, state: track?.readyState, settings: track?.getSettings() });
    let n = 0;
    const tick = window.setInterval(async () => {
      if (!this.pc || ++n > 6) { window.clearInterval(tick); return; }
      let bytesSent = 0; let level: number | undefined;
      (await this.pc.getStats()).forEach((r) => {
        if (r.type === 'outbound-rtp' && r.kind === 'audio') bytesSent = r.bytesSent;
        if (r.type === 'media-source' && r.kind === 'audio') level = r.audioLevel;
      });
      window.clippy.log?.('INFO', 'Live', 'mic.stats', { bytesSent, level, floor: this.gate?.floor, open: this.gate?.open, conn: this.pc.connectionState });
    }, 5000);
  }

  private iceGathered(pc: RTCPeerConnection): Promise<void> {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => { if (pc.iceGatheringState === 'complete') resolve(); };
      pc.addEventListener('icegatheringstatechange', done);
      window.setTimeout(resolve, 2500);
    });
  }

  private teardown(): void {
    this.active = false;
    window.clearTimeout(this.relistenTimer);
    if (this.turn.listening) { this.turn.end(); this.onListening(false); }
    this.onSpeaking(false);
    window.clearInterval(this.gateTimer);
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.gate = null;
    this.mic?.getTracks().forEach((t) => t.stop());
    this.mic = null;
    try { this.dc?.close(); } catch { /* closed */ }
    try { this.pc?.close(); } catch { /* closed */ }
    this.dc = null;
    this.pc = null;
    if (this.audio) { this.audio.srcObject = null; this.audio = null; }
  }
}
