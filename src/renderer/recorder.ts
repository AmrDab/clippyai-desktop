/**
 * v0.17.0 — Audio capture for voice input.
 *
 * Pipeline:
 *   getUserMedia → AudioContext at 16 kHz mono → MediaStreamSource →
 *   AudioWorkletNode (or ScriptProcessor fallback) collects raw Float32
 *   frames → on stop, concatenate → resample to 16 kHz if needed →
 *   downmix to mono → encode as 16-bit PCM WAV → return Uint8Array.
 *
 * Why we encode to WAV in the renderer instead of just sending raw PCM:
 *   whisper-cli reads its audio via libsndfile/dr_wav, which expects
 *   standard PCM WAV headers. The encoder is ~30 LOC. Easier than
 *   teaching the main process about raw-PCM framing and lets us debug
 *   by saving the .wav for manual playback during dev.
 *
 * Why 16 kHz mono: whisper's encoder downsamples everything to 16 kHz
 * mono internally anyway. Doing it once at capture-time means we send
 * 10x less data over IPC (vs 48 kHz stereo) — meaningful for a 30-second
 * clip.
 */

import { isDeadMic, rmsOf } from '../main/voice-gate';
import { cleanMicLabel, listMics, otherMics, resolveMic, type Mic, type MicPref } from './mic-select';
import { SpeechEnd } from './noise-gate';

// Automatic mode: how long the default microphone, then each other one, is
// listened to before it is called dead.
const DEFAULT_PROBE_MS = 500;
const OTHER_PROBE_MS = 300;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type RecorderState = 'idle' | 'requesting' | 'recording' | 'encoding';

export interface RecorderEvents {
  onStateChange?: (s: RecorderState) => void;
  /** Called every ~150ms while recording with a 0..1 amplitude value.
   *  Useful for the bubble UI to render a level meter / pulse. */
  onLevel?: (level: number) => void;
  /** Called when audio is captured + encoded. The Uint8Array is a
   *  standard 16 kHz mono 16-bit PCM .wav ready to send to the main
   *  process for whisper-cli. */
  onResult?: (wav: Uint8Array, durationMs: number, clip: RecordedClip) => void;
  /** Automatic mode found the default microphone dead and moved to one with
   *  signal. Fires once; the new microphone is kept for the session. */
  onMicSwitched?: (deadLabel: string, liveLabel: string) => void;
  onError?: (msg: string) => void;
}

/** What the recorder knows about a finished clip besides its audio. */
export interface RecordedClip {
  /** RMS of the whole clip, 0..1. Near 0 means the microphone gave silence. */
  rms: number;
  /** Name of the microphone the clip came from ('' when unknown). */
  micLabel: string;
}

export class Recorder {
  private events: RecorderEvents;
  private state: RecorderState = 'idle';
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: ScriptProcessorNode | null = null;
  private buffers: Float32Array[] = [];
  private startedAt = 0;
  // Some browsers won't grant 16 kHz directly — we accept whatever
  // AudioContext gives us and resample on encode.
  private actualSampleRate = 16000;
  // Cap recording at 30 s so a forgotten hotkey doesn't blow up RAM.
  private maxDurationMs = 30_000;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  // Level metering — RMS computed on each onaudioprocess tick.
  private levelTimer: ReturnType<typeof setInterval> | null = null;
  private lastLevelSamples: Float32Array | null = null;
  private micLabel = '';
  private micPref: MicPref | null = null;
  // Automatic mode: the microphone that had signal when the default was
  // dead. Kept for the session so later recordings open it directly.
  private autoMic: Mic | null = null;
  private onDefaultMic = false;
  // Bumped by every start(), so a dead-mic probe left over from an earlier
  // recording can tell it is stale.
  private run = 0;
  // Ends the recording by itself once the user stops talking (noise-gate.ts SpeechEnd).
  private speechEnd: SpeechEnd | null = null;

  constructor(events: RecorderEvents = {}) {
    this.events = events;
  }

  getState(): RecorderState {
    return this.state;
  }

  /** The microphone chosen in Settings → Voice; null or an empty deviceId
   *  means Automatic. Takes effect on the next start(). */
  setMic(pref: MicPref | null): void {
    this.micPref = pref;
  }

  // Requests 16 kHz; browsers may ignore the hint, which is fine — we
  // resample on encode. No deviceId = the system default microphone.
  private getStream(deviceId?: string): Promise<MediaStream> {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        channelCount: 1,
        sampleRate: 16000,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  }

  /** The chosen microphone, or the system default when none is chosen or
   *  the chosen one is gone (unplugged since). */
  private async openMic(): Promise<MediaStream> {
    this.onDefaultMic = false;
    if (this.micPref?.deviceId) {
      try {
        const mic = resolveMic(this.micPref, listMics(await navigator.mediaDevices.enumerateDevices()));
        if (mic) return await this.getStream(mic.deviceId);
      } catch { /* gone: fall back to Automatic */ }
    } else if (this.autoMic) {
      try {
        return await this.getStream(this.autoMic.deviceId);
      } catch { this.autoMic = null; }
    }
    this.onDefaultMic = true;
    return this.getStream();
  }

  /**
   * Automatic mode. A default microphone at 0% input volume, or a dock jack
   * with nothing plugged in, records true digital silence. If the first
   * ~500 ms are that, listen to every other microphone for ~300 ms (all at
   * once, so the wait does not grow with their number) and move the
   * recording to the first one with signal. The clip restarts at the switch:
   * what the dead microphone gave is dropped. Recording has already begun
   * when this runs, so a working default costs no delay.
   */
  private async skipDeadMic(run: number): Promise<void> {
    const live = (): boolean => run === this.run && this.state === 'recording';
    const need = (this.actualSampleRate * DEFAULT_PROBE_MS) / 1000;
    const giveUp = Date.now() + DEFAULT_PROBE_MS + 1000;
    const captured = (): number => this.buffers.reduce((n, b) => n + b.length, 0);
    while (live() && captured() < need && Date.now() < giveUp) await sleep(50);
    if (!live() || captured() === 0 || !isDeadMic(rmsOf(this.buffers))) return;

    const deadLabel = this.micLabel;
    let mics: Mic[];
    try {
      mics = otherMics(listMics(await navigator.mediaDevices.enumerateDevices()), deadLabel);
    } catch { return; }
    const streams = await Promise.all(mics.map((m) => this.probeMic(m)));
    const found = live() ? streams.findIndex((s) => s !== null) : -1;
    streams.forEach((s, i) => { if (s && i !== found) s.getTracks().forEach((t) => t.stop()); });
    if (found < 0 || !this.ctx || !this.node) return;

    try { this.source?.disconnect(); } catch { /* ignore */ }
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = streams[found];
    this.source = this.ctx.createMediaStreamSource(this.stream!);
    this.source.connect(this.node);
    this.buffers = [];
    this.startedAt = Date.now();
    this.onDefaultMic = false;
    this.autoMic = mics[found];
    this.micLabel = mics[found].label;
    this.events.onMicSwitched?.(deadLabel, this.micLabel);
  }

  /** An open stream from `mic` if it carries signal, else null (and closed). */
  private async probeMic(mic: Mic): Promise<MediaStream | null> {
    let stream: MediaStream;
    try { stream = await this.getStream(mic.deviceId); } catch { return null; }
    try {
      if (!this.ctx) throw new Error('recording ended');
      const source = this.ctx.createMediaStreamSource(stream);
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 4096;
      source.connect(analyser);
      await sleep(OTHER_PROBE_MS);
      const samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      source.disconnect();
      if (!isDeadMic(rmsOf([samples]))) return stream;
    } catch { /* the recording ended mid-probe */ }
    stream.getTracks().forEach((t) => t.stop());
    return null;
  }

  /** Begin capturing from the chosen mic (the default one in Automatic).
   *  Resolves once the worklet is actually receiving frames; rejects on
   *  permission denial. */
  async start(): Promise<void> {
    if (this.state !== 'idle') return; // idempotent
    const run = ++this.run;
    this.setState('requesting');
    try {
      this.stream = await this.openMic();
    } catch (err) {
      this.cleanup();
      this.setState('idle');
      const msg = err instanceof Error ? err.message : String(err);
      this.events.onError?.(`Microphone access denied: ${msg}`);
      throw err;
    }

    this.micLabel = cleanMicLabel(this.stream.getAudioTracks()[0]?.label ?? '');

    // Try to create at 16 kHz; fall back to default if browser refuses.
    try {
      this.ctx = new AudioContext({ sampleRate: 16000 });
    } catch {
      this.ctx = new AudioContext();
    }
    this.actualSampleRate = this.ctx.sampleRate;
    this.source = this.ctx.createMediaStreamSource(this.stream);

    // We use ScriptProcessorNode rather than AudioWorklet for a single
    // reason: AudioWorklets require a module load via the AudioContext,
    // which means publishing a separate JS file as an asset and getting
    // its URL right under electron-vite's bundling. ScriptProcessor is
    // deprecated-but-still-supported and runs entirely in this file.
    // For 30-second voice clips at 16 kHz, the perf cost is negligible.
    const bufSize = 4096;
    this.node = this.ctx.createScriptProcessor(bufSize, 1, 1);
    this.node.onaudioprocess = (e) => {
      const channel = e.inputBuffer.getChannelData(0);
      // Copy: the underlying buffer is reused by the audio thread.
      this.buffers.push(new Float32Array(channel));
      this.lastLevelSamples = channel;
    };
    this.source.connect(this.node);
    // ScriptProcessor needs to be connected to destination to fire on Chromium.
    this.node.connect(this.ctx.destination);

    this.buffers = [];
    this.startedAt = Date.now();
    this.setState('recording');
    this.speechEnd = new SpeechEnd(this.maxDurationMs);
    this.speechEnd.begin(performance.now());
    if (this.onDefaultMic) void this.skipDeadMic(run);

    // Level meter: report RMS every 150ms.
    this.levelTimer = setInterval(() => {
      if (!this.lastLevelSamples) return;
      let sum = 0;
      for (let i = 0; i < this.lastLevelSamples.length; i++) {
        const s = this.lastLevelSamples[i];
        sum += s * s;
      }
      const rms = Math.sqrt(sum / this.lastLevelSamples.length);
      // Compress to 0..1 with a perceptual curve; raw RMS is too quiet
      // visually because speech-level audio rarely exceeds 0.15 RMS.
      const level = Math.min(1, Math.pow(rms * 6, 0.7));
      this.events.onLevel?.(level);
      if (this.speechEnd?.update(rms, performance.now()) && this.state === 'recording') void this.stop();
    }, 150);

    // Hard cap on duration.
    this.maxDurationTimer = setTimeout(() => {
      this.events.onError?.('Recording capped at 30 seconds.');
      void this.stop();
    }, this.maxDurationMs);
  }

  /** Stop capturing + encode to WAV. Fires onResult with the byte array. */
  async stop(): Promise<void> {
    if (this.state !== 'recording') return;
    this.setState('encoding');

    // Detach audio graph FIRST so no more frames accumulate.
    if (this.node) {
      try { this.node.disconnect(); } catch { /* ignore */ }
      this.node.onaudioprocess = null as unknown as (e: AudioProcessingEvent) => void;
    }
    if (this.source) {
      try { this.source.disconnect(); } catch { /* ignore */ }
    }
    if (this.levelTimer) { clearInterval(this.levelTimer); this.levelTimer = null; }
    if (this.maxDurationTimer) { clearTimeout(this.maxDurationTimer); this.maxDurationTimer = null; }
    this.speechEnd = null;

    const durationMs = Date.now() - this.startedAt;
    const rms = rmsOf(this.buffers);
    const wav = encodeWav(this.buffers, this.actualSampleRate);
    this.buffers = [];

    // Now actually shut down the stream + audio context.
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.ctx) {
      try { await this.ctx.close(); } catch { /* ignore */ }
      this.ctx = null;
    }
    this.source = null;
    this.node = null;

    this.setState('idle');
    this.events.onResult?.(wav, durationMs, { rms, micLabel: this.micLabel });
  }

  /** Abandon the recording without emitting a result. Used when the
   *  user cancels (ESC, click-away) before releasing the hotkey. */
  cancel(): void {
    if (this.state === 'idle') return;
    this.cleanup();
    this.setState('idle');
  }

  private cleanup(): void {
    if (this.node) { try { this.node.disconnect(); } catch { /* */ } this.node = null; }
    if (this.source) { try { this.source.disconnect(); } catch { /* */ } this.source = null; }
    if (this.stream) { this.stream.getTracks().forEach((t) => t.stop()); this.stream = null; }
    if (this.ctx) { void this.ctx.close().catch(() => undefined); this.ctx = null; }
    if (this.levelTimer) { clearInterval(this.levelTimer); this.levelTimer = null; }
    if (this.maxDurationTimer) { clearTimeout(this.maxDurationTimer); this.maxDurationTimer = null; }
    this.speechEnd = null;
    this.buffers = [];
  }

  private setState(s: RecorderState): void {
    this.state = s;
    this.events.onStateChange?.(s);
  }
}

// ── WAV encoder ────────────────────────────────────────────────────────
//
// Takes a list of Float32Array frames at `sourceRate`, resamples to
// 16 kHz mono, encodes as 16-bit PCM with a standard 44-byte WAV header.
// Returns a Uint8Array ready for IPC transfer.
//
// Why hand-rolled (vs an npm package): we ship to electron-vite which
// bundles everything. Adding a dep for 30 LOC of encoding isn't worth
// the build-graph weight. The format is rigid and well-documented.

const TARGET_RATE = 16000;

export function encodeWav(buffers: Float32Array[], sourceRate: number): Uint8Array {
  // Concatenate all source buffers into one Float32Array.
  let total = 0;
  for (const b of buffers) total += b.length;
  const merged = new Float32Array(total);
  let off = 0;
  for (const b of buffers) { merged.set(b, off); off += b.length; }

  // Resample to 16 kHz if needed. Simple linear interpolation — for
  // speech-band 16 kHz target, this is acceptable; we don't need a
  // proper anti-aliasing filter because whisper's own encoder handles
  // any residual aliasing.
  const resampled = sourceRate === TARGET_RATE ? merged : resample(merged, sourceRate, TARGET_RATE);

  // Encode 16-bit PCM little-endian. 2 bytes per sample.
  const sampleCount = resampled.length;
  const dataSize = sampleCount * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);

  // RIFF header
  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, 'WAVE');
  // fmt chunk
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);              // PCM chunk size
  view.setUint16(20, 1, true);               // PCM format
  view.setUint16(22, 1, true);               // mono
  view.setUint32(24, TARGET_RATE, true);
  view.setUint32(28, TARGET_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true);               // block align
  view.setUint16(34, 16, true);              // bits per sample
  // data chunk
  writeString(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  // Samples
  let pos = 44;
  for (let i = 0; i < sampleCount; i++) {
    let s = Math.max(-1, Math.min(1, resampled[i]));
    s = s < 0 ? s * 0x8000 : s * 0x7FFF;
    view.setInt16(pos, s, true);
    pos += 2;
  }
  return new Uint8Array(buf);
}

function resample(input: Float32Array, from: number, to: number): Float32Array {
  const ratio = from / to;
  const newLen = Math.round(input.length / ratio);
  const out = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const src = i * ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const frac = src - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}

function writeString(view: DataView, offset: number, s: string): void {
  for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
}
