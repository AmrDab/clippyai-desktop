/**
 * "Sign out" forgets the account and keeps what Clippy learned.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { mem, secrets, userData } = vi.hoisted(() => ({
  mem: new Map<string, unknown>(),
  secrets: { clearAllSecrets: vi.fn(async () => {}) },
  userData: { dir: '' },
}));
vi.mock('electron-store', () => ({
  default: class {
    constructor(opts: { defaults?: Record<string, unknown> } = {}) {
      for (const [k, v] of Object.entries(opts.defaults ?? {})) if (!mem.has(k)) mem.set(k, v);
    }
    get(k: string) { return mem.get(k); }
    set(k: string, v: unknown) { mem.set(k, v); }
  },
}));
vi.mock('electron', () => ({
  net: {},
  app: { getPath: () => userData.dir, getVersion: () => '0.0.0-test', isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../src/main/skills/secrets', () => secrets);

import { saveLicense, signOut, isLicensed, getPlan, getBuddyName, getTtsVoice, setApiKeyPresence, hasApiKey, recordUsage, getUsage } from '../src/main/license';
import { writeOnboardingProfile, updateUserFields, getUserFields } from '../src/main/profile';

describe('signOut', () => {
  beforeEach(() => { userData.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signout-')); });

  it('clears the account and keeps the buddy, profile, history and connected apps', async () => {
    saveLicense('CLIPPY-AB2C-DE3F-GH4J', 'power', 'Paperclip', 'Zira');
    recordUsage(10, 100);
    setApiKeyPresence('notion', true);
    const history = path.join(userData.dir, 'action-history.json');
    fs.writeFileSync(history, '[1]');
    updateUserFields({ Name: 'Sam', Likes: 'tea' });

    await signOut();

    expect(isLicensed()).toBe(false);
    expect(getPlan()).toBe('');
    expect(mem.get('validated')).toBe(false);
    expect(getUsage()).toEqual({ tokensUsed: 0, tokensAllowed: 0 });
    expect(getBuddyName()).toBe('Paperclip');
    expect(getTtsVoice()).toBe('Zira');
    expect(hasApiKey('notion')).toBe(true);
    expect(secrets.clearAllSecrets).not.toHaveBeenCalled();
    expect(getUserFields()).toMatchObject({ Name: 'Sam', Likes: 'tea' });
    expect(fs.readFileSync(history, 'utf8')).toBe('[1]');
  });

  it('signing back in does not rewrite USER.md or restart the first-run ritual', () => {
    updateUserFields({ Name: 'Sam', Likes: 'tea' });
    writeOnboardingProfile({ buddyName: 'Paperclip', ttsVoice: '', userName: 'Sam' });
    expect(getUserFields()).toMatchObject({ Name: 'Sam', Likes: 'tea' });
    expect(fs.existsSync(path.join(userData.dir, 'profile', 'BOOTSTRAP.md'))).toBe(false);
  });
});
