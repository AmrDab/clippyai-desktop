import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Engine choice on Windows: Parakeet when its model is verified-ready,
 * whisper-cli otherwise and whenever Parakeet fails. Nothing is spawned:
 * whisper's child process and the Parakeet engine are faked.
 */

const state = vi.hoisted(() => ({
  ready: true,
  parakeet: { ok: true, text: 'hello from parakeet' } as { ok: boolean; text?: string; error?: string },
  parakeetCalls: 0,
  whisperCalls: 0,
}));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '' } }));
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  serializeErr: (e: unknown) => e,
}));
vi.mock('../src/main/license', () => ({ isOpenAiKeyPresent: () => false, getSttEngine: () => 'apple' }));
vi.mock('../src/main/mac-bridge-native', () => ({ isBridgeAvailable: () => false, transcribe: vi.fn() }));
vi.mock('../src/main/openai-voice', () => ({ transcribeWithOpenAi: vi.fn() }));
vi.mock('../src/main/parakeet', () => ({
  isReady: () => state.ready,
  transcribe: async () => { state.parakeetCalls++; return state.parakeet; },
}));
vi.mock('fs', async (orig) => {
  const real = await orig<typeof import('fs')>();
  const patched = { ...real, existsSync: () => true, writeFileSync: () => {}, unlinkSync: () => {} };
  return { ...patched, default: patched };
});
vi.mock('child_process', async () => {
  const { EventEmitter } = await import('events');
  const spawn = () => {
    state.whisperCalls++;
    const p = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    setTimeout(() => { p.stdout.emit('data', Buffer.from('hello from whisper\n')); p.emit('close', 0); }, 0);
    return p;
  };
  return { spawn, default: { spawn } };
});

/** 1 s of a loud 16 kHz mono tone as WAV: passes the silence / low-energy gate. */
function loudWav(): Buffer {
  const n = 16000;
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 8) * 12000), 44 + i * 2);
  return b;
}

describe('STT engine choice (Windows)', () => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    state.ready = true;
    state.parakeet = { ok: true, text: 'hello from parakeet' };
    state.parakeetCalls = 0;
    state.whisperCalls = 0;
    vi.resetModules();
  });

  it('uses Parakeet when its model is ready', async () => {
    const { transcribeWav } = await import('../src/main/stt');
    const r = await transcribeWav(loudWav());
    expect(r.text).toBe('hello from parakeet');
    expect(state.whisperCalls).toBe(0);
  });

  it('uses whisper when the model is not ready', async () => {
    state.ready = false;
    const { transcribeWav } = await import('../src/main/stt');
    const r = await transcribeWav(loudWav());
    expect(r.text).toBe('hello from whisper');
    expect(state.parakeetCalls).toBe(0);
  });

  it('falls back to whisper for the clip when Parakeet fails', async () => {
    state.parakeet = { ok: false, error: 'worker crashed' };
    const { transcribeWav } = await import('../src/main/stt');
    const r = await transcribeWav(loudWav());
    expect(r.text).toBe('hello from whisper');
    expect(state.parakeetCalls).toBe(1);
    expect(state.whisperCalls).toBe(1);
  });
});
