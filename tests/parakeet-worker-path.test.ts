import { describe, it, expect, vi } from 'vitest';
import path from 'path';

vi.mock('electron', () => ({ app: { getAppPath: () => 'C:/Apps/ClippyAI/resources/app.asar' }, utilityProcess: { fork: vi.fn() } }));
vi.mock('../src/main/logger', () => ({ createLogger: () => ({ info() {}, warn() {}, debug() {}, error() {} }), serializeErr: (e: unknown) => e }));
vi.mock('../src/main/parakeet-model', () => ({ isModelReady: () => false, modelDir: () => '', parakeetSupported: () => true }));

import { workerPath } from '../src/main/parakeet';

describe('Parakeet worker path', () => {
  it('comes from the app root, not __dirname (the module is bundled into out/main/chunks/)', () => {
    expect(workerPath()).toBe(path.join('C:/Apps/ClippyAI/resources/app.asar', 'out', 'main', 'parakeet-worker.js'));
  });
});
