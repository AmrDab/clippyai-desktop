import { app } from 'electron';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createLogger, serializeErr } from './logger';

const log = createLogger('ParakeetModel');

/**
 * NVIDIA Parakeet TDT 0.6B v3 (int8, 25 languages) in sherpa-onnx format.
 * ~670 MB, so it is NOT in the installer: it is fetched once, in the
 * background, shortly after launch and kept under userData (an app update
 * does not touch it). Until every file is downloaded AND its sha256 matched,
 * `isModelReady()` is false and speech-to-text stays on the bundled whisper.
 */
const REVISION = '47ae16ffe8296c615b38407145d645adf5f9e8c0';
const BASE_URL = `https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/${REVISION}/`;

export interface ModelFile { name: string; size: number; sha256: string }

export const MODEL_FILES: ModelFile[] = [
  { name: 'encoder.int8.onnx', size: 653312901, sha256: '269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8' },
  { name: 'decoder.int8.onnx', size: 11845274, sha256: '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5' },
  { name: 'joiner.int8.onnx', size: 6355277, sha256: 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98' },
  { name: 'tokens.txt', size: 93939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' },
];

const MARKER = 'verified';
const START_DELAY_MS = 2 * 60_000;
const MIN_FREE_BYTES = 1.5 * 1024 ** 3;
const MAX_ATTEMPTS = 4;
const BACKOFF_MS = [30_000, 120_000, 300_000];

/** Platforms with a bundled sherpa-onnx addon (see electron-builder.yml). */
export function parakeetSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin';
}

export function modelDir(): string {
  return path.join(app.getPath('userData'), 'models', 'parakeet-tdt-0.6b-v3-int8');
}

/** All files present at the right size AND the marker written (marker only
 *  appears after every sha256 passed). */
export function isModelReady(dir: string = modelDir(), files: ModelFile[] = MODEL_FILES): boolean {
  try {
    if (!fs.existsSync(path.join(dir, MARKER))) return false;
    return files.every((f) => fs.statSync(path.join(dir, f.name)).size === f.size);
  } catch {
    return false;
  }
}

export type ModelState = 'ready' | 'missing' | 'waiting' | 'downloading' | 'retrying' | 'failed' | 'low-disk';
export interface ModelStatus { state: ModelState; downloadedBytes: number; totalBytes: number; error?: string }

let status: ModelStatus = { state: 'missing', downloadedBytes: 0, totalBytes: MODEL_FILES.reduce((n, f) => n + f.size, 0) };
let inFlight: Promise<boolean> | null = null;

export function getModelStatus(): ModelStatus {
  return { ...status };
}

export interface DownloadDeps {
  dir: string;
  files: ModelFile[];
  baseUrl: string;
  fetchFn: typeof fetch;
  freeBytes: (dir: string) => Promise<number>;
  sleep: (ms: number) => Promise<void>;
}

function realDeps(): DownloadDeps {
  return {
    dir: modelDir(),
    files: MODEL_FILES,
    baseUrl: BASE_URL,
    fetchFn: (...a) => fetch(...a),
    freeBytes: async (dir) => {
      const s = await fs.promises.statfs(dir);
      return Number(s.bavail) * Number(s.bsize);
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

async function sha256Of(file: string): Promise<string> {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** Download one file into `<name>.part` (resuming with a Range request),
 *  verify its sha256, then rename it into place. A file sitting at its final
 *  name was therefore always verified. */
async function fetchFile(d: DownloadDeps, f: ModelFile, onBytes: (n: number) => void): Promise<void> {
  const final = path.join(d.dir, f.name);
  const part = final + '.part';
  try {
    if (fs.statSync(final).size === f.size) return;
  } catch { /* not there yet */ }

  let have = 0;
  try { have = fs.statSync(part).size; } catch { /* fresh */ }
  if (have > f.size) { fs.rmSync(part, { force: true }); have = 0; }

  if (have < f.size) {
    const res = await d.fetchFn(d.baseUrl + f.name, have > 0 ? { headers: { Range: `bytes=${have}-` } } : {});
    if (res.status === 416) { fs.rmSync(part, { force: true }); throw new Error(`${f.name}: bad range, restarting`); }
    if (!(res.status === 200 || res.status === 206) || !res.body) throw new Error(`${f.name}: HTTP ${res.status}`);
    // 200 on a ranged request = the server ignored Range: start over.
    if (res.status === 200) have = 0;
    const fh = await fs.promises.open(part, have > 0 ? 'a' : 'w');
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        await fh.write(chunk);
        have += chunk.byteLength;
        onBytes(chunk.byteLength);
      }
    } finally {
      await fh.close();
    }
  }

  if (fs.statSync(part).size !== f.size) throw new Error(`${f.name}: incomplete (${fs.statSync(part).size}/${f.size})`);
  const sum = await sha256Of(part);
  if (sum !== f.sha256) {
    fs.rmSync(part, { force: true });
    throw new Error(`${f.name}: sha256 mismatch`);
  }
  fs.renameSync(part, final);
}

/** One attempt at the whole model. Throws on any failure (the .part files of
 *  a network failure are kept for the next attempt). */
async function attempt(d: DownloadDeps): Promise<void> {
  const total = d.files.reduce((n, f) => n + f.size, 0);
  let done = 0;
  for (const f of d.files) {
    try { done += fs.statSync(path.join(d.dir, f.name)).size; } catch {
      try { done += fs.statSync(path.join(d.dir, f.name + '.part')).size; } catch { /* none */ }
    }
  }
  let lastStep = Math.floor((done / total) * 10);
  status = { state: 'downloading', downloadedBytes: done, totalBytes: total };
  for (const f of d.files) {
    await fetchFile(d, f, (n) => {
      done += n;
      status = { state: 'downloading', downloadedBytes: done, totalBytes: total };
      const step = Math.floor((done / total) * 10);
      if (step > lastStep) { lastStep = step; log.info('Parakeet model download', { percent: step * 10 }); }
    });
  }
  fs.writeFileSync(path.join(d.dir, MARKER), new Date().toISOString());
}

/** Download + verify the model. Resolves true when it is ready, false when
 *  skipped or given up for this session. Never runs two at once. */
export function ensureModel(overrides: Partial<DownloadDeps> = {}): Promise<boolean> {
  if (inFlight) return inFlight;
  const d = { ...realDeps(), ...overrides };
  inFlight = (async () => {
    try {
      if (isModelReady(d.dir, d.files)) { status = { ...status, state: 'ready', downloadedBytes: status.totalBytes }; return true; }
      fs.mkdirSync(d.dir, { recursive: true });
      const free = await d.freeBytes(d.dir).catch(() => Infinity);
      if (free < MIN_FREE_BYTES) {
        log.warn('Parakeet model skipped: not enough free disk', { freeMB: Math.round(free / 1048576) });
        status = { ...status, state: 'low-disk' };
        return false;
      }
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        try {
          await attempt(d);
          log.info('Parakeet model ready');
          status = { ...status, state: 'ready', downloadedBytes: status.totalBytes, error: undefined };
          return true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn('Parakeet model download failed', { attempt: i + 1, ...serializeErr(err) });
          if (i === MAX_ATTEMPTS - 1) { status = { ...status, state: 'failed', error: msg }; return false; }
          status = { ...status, state: 'retrying', error: msg };
          await d.sleep(BACKOFF_MS[Math.min(i, BACKOFF_MS.length - 1)]);
        }
      }
      return false;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Called once at app ready (Windows, macOS): after a short delay, fetch the model
 *  if it is missing. Does nothing when it is already there. */
export function startBackgroundDownload(platform: NodeJS.Platform = process.platform, delayMs: number = START_DELAY_MS): void {
  if (!parakeetSupported(platform) || isModelReady()) {
    if (isModelReady()) status = { ...status, state: 'ready', downloadedBytes: status.totalBytes };
    return;
  }
  status = { ...status, state: 'waiting' };
  setTimeout(() => {
    void ensureModel().catch((err) => log.warn('Parakeet model download crashed', serializeErr(err)));
  }, delayMs).unref();
}
