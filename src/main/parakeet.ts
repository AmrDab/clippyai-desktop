import { app, utilityProcess, type UtilityProcess } from 'electron';
import os from 'os';
import path from 'path';
import { createLogger, serializeErr } from './logger';
import { isModelReady, modelDir, parakeetSupported } from './parakeet-model';

const log = createLogger('Parakeet');

/** The engine process is killed after this long without a clip. */
const IDLE_UNLOAD_MS = 10 * 60_000;
const LOAD_TIMEOUT_MS = 60_000;
const TRANSCRIBE_TIMEOUT_MS = 20_000;

export interface ParakeetResult { ok: boolean; text?: string; error?: string; elapsedMs?: number }

type WorkerMsg =
  | { type: 'loaded'; ms: number }
  | { type: 'load-error'; error: string }
  | { type: 'result'; id: number; text?: string; error?: string };

let proc: UtilityProcess | null = null;
let loading: Promise<void> | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let nextId = 1;
const pending = new Map<number, (m: { text?: string; error?: string }) => void>();

export function isReady(platform: NodeJS.Platform = process.platform): boolean {
  return parakeetSupported(platform) && isModelReady();
}

function unload(reason: string): void {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const p = proc;
  proc = null;
  loading = null;
  if (p) {
    log.info('Parakeet unloaded', { reason });
    try { p.kill(); } catch { /* already gone */ }
  }
  for (const [id, done] of pending) { pending.delete(id); done({ error: `engine stopped (${reason})` }); }
}

function touch(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => unload('idle'), IDLE_UNLOAD_MS);
  idleTimer.unref();
}

/**
 * The worker bundle, from the app root: this module is bundled into
 * out/main/chunks/ (stt.ts is loaded lazily), so __dirname pointed at a file
 * that is not there and the engine exited 1 on every voice press (owner run,
 * 2026-12-16; whisper took over silently).
 */
export function workerPath(): string {
  return path.join(app.getAppPath(), 'out', 'main', 'parakeet-worker.js');
}

/** Start the engine process and load the model if that has not happened yet. */
function ensureLoaded(): Promise<void> {
  if (loading && proc) return loading;
  const t0 = Date.now();
  const child = utilityProcess.fork(workerPath(), [], { serviceName: 'Parakeet STT' });
  proc = child;
  const p = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('model load timeout')); unload('load timeout'); }, LOAD_TIMEOUT_MS);
    child.on('message', (m: WorkerMsg) => {
      if (m.type === 'loaded') {
        clearTimeout(timer);
        log.info('Parakeet loaded', { loadMs: m.ms, spawnMs: Date.now() - t0 - m.ms });
        resolve();
      } else if (m.type === 'load-error') {
        clearTimeout(timer);
        reject(new Error(m.error));
        unload('load error');
      } else if (m.type === 'result') {
        const done = pending.get(m.id);
        if (done) { pending.delete(m.id); done(m); }
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (proc === child) { reject(new Error(`engine exited (${code})`)); unload(`exit ${code}`); }
    });
    child.postMessage({ type: 'load', dir: modelDir(), threads: Math.min(4, Math.max(2, Math.floor(os.cpus().length / 2))) });
  });
  loading = p;
  p.catch(() => { /* surfaced to the caller of transcribe/prewarm */ });
  return p;
}

/** Call when recording starts: the process spawns and the model loads while
 *  the user is still talking, so the clip does not wait for it. */
export function prewarm(): void {
  if (!isReady()) return;
  touch();
  ensureLoaded().catch((err) => log.warn('Parakeet prewarm failed', serializeErr(err)));
}

/** 16 kHz mono 16-bit PCM WAV (the recorder's format) to float samples. */
export function wavToFloat32(wav: Uint8Array): Float32Array {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let off = 12;
  while (off + 8 <= wav.byteLength) {
    const id = String.fromCharCode(wav[off], wav[off + 1], wav[off + 2], wav[off + 3]);
    const size = view.getUint32(off + 4, true);
    if (id === 'data') {
      const n = Math.floor(Math.min(size, wav.byteLength - off - 8) / 2);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = view.getInt16(off + 8 + i * 2, true) / 32768;
      return out;
    }
    off += 8 + size + (size & 1);
  }
  throw new Error('WAV has no data chunk');
}

/** Transcribe a WAV clip. Any failure comes back as ok:false so the caller
 *  can fall back to whisper for this clip. */
export async function transcribe(wav: Uint8Array): Promise<ParakeetResult> {
  const t0 = Date.now();
  try {
    const samples = wavToFloat32(wav);
    touch();
    await ensureLoaded();
    const child = proc;
    if (!child) throw new Error('engine not running');
    const id = nextId++;
    const r = await new Promise<{ text?: string; error?: string }>((resolve) => {
      const timer = setTimeout(() => { pending.delete(id); resolve({ error: 'transcribe timeout' }); unload('transcribe timeout'); }, TRANSCRIBE_TIMEOUT_MS);
      pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
      child.postMessage({ type: 'transcribe', id, samples });
    });
    touch();
    const elapsedMs = Date.now() - t0;
    if (r.error !== undefined) return { ok: false, error: r.error, elapsedMs };
    log.info('Parakeet transcribe', { chars: (r.text || '').length, elapsedMs });
    return { ok: true, text: r.text || '', elapsedMs };
  } catch (err) {
    log.warn('Parakeet transcribe failed', serializeErr(err));
    return { ok: false, error: err instanceof Error ? err.message : String(err), elapsedMs: Date.now() - t0 };
  }
}
