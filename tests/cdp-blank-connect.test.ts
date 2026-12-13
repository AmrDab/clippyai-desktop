/** cdp_connect on a blank debug tab says the user's browser is not connected (owner log 2026-12-12). */
import { describe, it, expect, vi } from 'vitest';
import os from 'os';

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => os.tmpdir(), getAppPath: () => process.cwd() },
  clipboard: {}, BrowserWindow: class {}, screen: {}, shell: {}, nativeImage: {},
}));
vi.mock('../src/main/clawd-fallback', () => ({
  TIER5_FALLBACK_MAP: {}, ensureClawd: async () => false, isClawdReady: () => false,
  getClawdHandle: () => null, isClawdInstalled: () => false, callClawdTool: async () => ({ text: '' }),
  submitClawdTask: async () => ({ text: '' }),
}));

import { isBlankPageUrl } from '../src/main/tools';

describe('isBlankPageUrl', () => {
  it('blank and new-tab pages', () => {
    for (const u of ['', 'about:blank', 'edge://newtab/', 'chrome://newtab', 'chrome://new-tab-page/', 'chrome-search://local-ntp/local-ntp.html', undefined]) {
      expect(isBlankPageUrl(u)).toBe(true);
    }
  });
  it('real pages are not blank', () => {
    for (const u of ['https://job-boards.greenhouse.io/innodata/jobs/1', 'edge://settings', 'about:blankish']) {
      expect(isBlankPageUrl(u)).toBe(false);
    }
  });
});
