/**
 * The license key is the bearer credential for the Clippy API: it must be kept
 * encrypted with safeStorage when the OS can encrypt, and older plaintext keys
 * must be moved over on first read.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import os from 'os';

const { mem, safe } = vi.hoisted(() => ({
  mem: new Map<string, unknown>(),
  safe: { available: true },
}));
vi.mock('electron-store', () => ({
  default: class {
    constructor(opts: { defaults?: Record<string, unknown> } = {}) {
      for (const [k, v] of Object.entries(opts.defaults ?? {})) if (!mem.has(k)) mem.set(k, v);
    }
    get(k: string) { return mem.get(k); }
    set(k: string, v: unknown) { mem.set(k, v); }
    delete(k: string) { mem.delete(k); }
    clear() { mem.clear(); }
  },
}));
vi.mock('electron', () => ({
  net: { request: () => { throw new Error('no network in tests'); } },
  app: { getPath: () => os.tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => safe.available,
    // Reversible stand-in for DPAPI/Keychain: never equal to the plaintext.
    encryptString: (s: string) => Buffer.from('enc:' + Buffer.from(s).toString('hex')),
    decryptString: (b: Buffer) => Buffer.from(b.toString().slice(4), 'hex').toString(),
  },
}));
vi.mock('../src/main/skills/secrets', () => ({ clearAllSecrets: async () => {} }));

import { saveLicense, getLicenseKey, isLicensed, isFirstRun, clearLicense } from '../src/main/license';

const KEY = 'CLIPPY-AB2C-DE3F-GH4J';
const storedText = () => JSON.stringify([...mem.entries()]);

describe('license key at rest', () => {
  beforeEach(() => {
    safe.available = true;
    mem.set('licenseKey', '');
    mem.set('licenseKeyEnc', '');
  });

  it('saves the key encrypted, never in plaintext', () => {
    saveLicense(KEY, 'pro', 'Clippy', '');
    expect(storedText()).not.toContain(KEY);
    expect(mem.get('licenseKeyEnc')).toBeTruthy();
    expect(getLicenseKey()).toBe(KEY);
    expect(isLicensed()).toBe(true);
    expect(isFirstRun()).toBe(false);
  });

  it('moves a plaintext key from an older version into encrypted storage on read', () => {
    mem.set('licenseKey', KEY);
    expect(getLicenseKey()).toBe(KEY);
    expect(mem.get('licenseKey')).toBe('');
    expect(storedText()).not.toContain(KEY);
    expect(getLicenseKey()).toBe(KEY);
  });

  it('falls back to plaintext when the OS cannot encrypt (Linux without a keyring)', () => {
    safe.available = false;
    saveLicense(KEY, 'pro', 'Clippy', '');
    expect(mem.get('licenseKey')).toBe(KEY);
    expect(getLicenseKey()).toBe(KEY);
  });

  it('clearLicense removes both forms', () => {
    saveLicense(KEY, 'pro', 'Clippy', '');
    clearLicense();
    expect(mem.get('licenseKey')).toBe('');
    expect(mem.get('licenseKeyEnc')).toBe('');
    expect(isLicensed()).toBe(false);
  });
});
