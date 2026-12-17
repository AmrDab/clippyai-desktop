import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

/**
 * The Parakeet model downloader: HTTP Range resume, sha256 check, marker only
 * after verification, one download at a time, skip on low disk. fetch and the
 * disk-space probe are faked; files live in a throwaway temp folder.
 */

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), isPackaged: false } }));
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  serializeErr: (e: unknown) => ({ error: String(e) }),
}));

import { ensureModel, isModelReady, getModelStatus, parakeetSupported, startBackgroundDownload, type ModelFile } from '../src/main/parakeet-model';

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const A = Buffer.from('a'.repeat(1000));
const B = Buffer.from('bee-bee-bee-bee');
const files: ModelFile[] = [
  { name: 'a.bin', size: A.length, sha256: sha(A) },
  { name: 'b.txt', size: B.length, sha256: sha(B) },
];
const content: Record<string, Buffer> = { 'a.bin': A, 'b.txt': B };

let dir: string;
let requests: Array<{ url: string; range?: string }>;
let corrupt: Record<string, number>; // name -> how many responses to corrupt

function body(buf: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { c.enqueue(new Uint8Array(buf.subarray(0, 100))); c.enqueue(new Uint8Array(buf.subarray(100))); c.close(); } });
}

const fakeFetch = (async (url: string, init?: { headers?: { Range?: string } }) => {
  const name = url.split('/').pop()!;
  const range = init?.headers?.Range;
  requests.push({ url, range });
  let buf = content[name];
  if (corrupt[name] > 0) { corrupt[name]--; buf = Buffer.from(buf); buf[0] ^= 0xff; }
  if (range) {
    const from = Number(/bytes=(\d+)-/.exec(range)![1]);
    return new Response(body(buf.subarray(from)), { status: 206 });
  }
  return new Response(body(buf), { status: 200 });
}) as unknown as typeof fetch;

const deps = (over: Record<string, unknown> = {}) => ({
  dir, files, baseUrl: 'https://example.test/m/', fetchFn: fakeFetch,
  freeBytes: async () => 100 * 1024 ** 3, sleep: async () => {}, ...over,
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parakeet-test-'));
  requests = [];
  corrupt = {};
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('parakeet model downloader', () => {
  it('downloads, verifies, and writes the marker only at the end', async () => {
    expect(isModelReady(dir, files)).toBe(false);
    expect(await ensureModel(deps())).toBe(true);
    expect(isModelReady(dir, files)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'a.bin')).equals(A)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'a.bin.part'))).toBe(false);
    expect(getModelStatus().state).toBe('ready');
  });

  it('is not ready without the marker, even with every file present', async () => {
    for (const f of files) fs.writeFileSync(path.join(dir, f.name), content[f.name]);
    expect(isModelReady(dir, files)).toBe(false);
  });

  it('resumes from a .part with a Range request', async () => {
    fs.writeFileSync(path.join(dir, 'a.bin.part'), A.subarray(0, 400));
    expect(await ensureModel(deps())).toBe(true);
    expect(requests[0].range).toBe('bytes=400-');
    expect(fs.readFileSync(path.join(dir, 'a.bin')).equals(A)).toBe(true);
  });

  it('starts over when the server ignores Range (200)', async () => {
    fs.writeFileSync(path.join(dir, 'a.bin.part'), A.subarray(0, 400));
    const ignoring = (async (url: string) => fakeFetch(url)) as unknown as typeof fetch;
    expect(await ensureModel(deps({ fetchFn: ignoring }))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'a.bin')).equals(A)).toBe(true);
  });

  it('a sha256 mismatch deletes the file and retries', async () => {
    corrupt['a.bin'] = 1;
    const sleep = vi.fn(async () => {});
    expect(await ensureModel(deps({ sleep }))).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(requests.filter((r) => r.url.endsWith('a.bin'))).toHaveLength(2);
    expect(fs.readFileSync(path.join(dir, 'a.bin')).equals(A)).toBe(true);
  });

  it('gives up after repeated mismatches and writes no marker', async () => {
    corrupt['a.bin'] = 99;
    expect(await ensureModel(deps())).toBe(false);
    expect(isModelReady(dir, files)).toBe(false);
    expect(fs.existsSync(path.join(dir, 'verified'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'a.bin'))).toBe(false);
    expect(getModelStatus().state).toBe('failed');
  });

  it('retries after a network failure and keeps going', async () => {
    let calls = 0;
    const flaky = (async (url: string, init?: object) => {
      if (calls++ === 0) throw new Error('network down');
      return fakeFetch(url, init as never);
    }) as unknown as typeof fetch;
    expect(await ensureModel(deps({ fetchFn: flaky }))).toBe(true);
  });

  it('never runs two downloads at once', async () => {
    const p1 = ensureModel(deps());
    const p2 = ensureModel(deps());
    expect(p2).toBe(p1);
    await p1;
    expect(requests.filter((r) => r.url.endsWith('a.bin'))).toHaveLength(1);
  });

  it('skips the download when the disk is nearly full', async () => {
    expect(await ensureModel(deps({ freeBytes: async () => 100 * 1024 ** 2 }))).toBe(false);
    expect(requests).toHaveLength(0);
    expect(getModelStatus().state).toBe('low-disk');
  });
});

describe('platforms', () => {
  it('runs on Windows and macOS only', () => {
    expect(parakeetSupported('win32')).toBe(true);
    expect(parakeetSupported('darwin')).toBe(true);
    expect(parakeetSupported('linux')).toBe(false);
  });

  it('schedules the background download on macOS at the same delay, and not on Linux', () => {
    vi.useFakeTimers();
    try {
      // the real model is not in the test userData folder, so the download would start after the delay
      startBackgroundDownload('linux');
      expect(getModelStatus().state).not.toBe('waiting');
      startBackgroundDownload('darwin');
      expect(getModelStatus().state).toBe('waiting');
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
