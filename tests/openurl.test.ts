/** open_url never reports "Opened" for an address that opens nothing real. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const openExternal = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('electron', () => ({ shell: { openExternal } }));

import { openUrl } from '../src/main/skills/openurl';
import { httpUrlOrNull } from '../src/main/security/net-guard';

beforeEach(() => openExternal.mockClear());

describe('openUrl', () => {
  it.each([
    'https://edge://extensions/',
    'http://chrome://flags',
    'https://about:blank',
    'https://edge:extensions',
  ])('refuses %s and opens nothing', async (url) => {
    const r = await openUrl({ url });
    expect(r.text).toMatch(/^\(error:BAD_URL\)/);
    expect(r.text).toContain('pass it alone');
    expect(openExternal).not.toHaveBeenCalled();
    expect(httpUrlOrNull(url)).toBeNull(); // navigate_browser refuses it too
  });

  it("does not hand a browser's own page to the OS", async () => {
    for (const url of ['edge://extensions', 'about:blank']) {
      expect((await openUrl({ url })).text).toMatch(/^\(error:SCHEME_NOT_ALLOWED\)/);
    }
    expect(openExternal).not.toHaveBeenCalled();
  });

  it.each([
    'https://example.com:8080/a',
    'http://localhost:3000',
    'https://chrome:9222/json',
    'https://user:secret@example.com/',
    'https://example.com/?u=https://b.example',
    'mailto:a@b.com',
  ])('still opens %s', async (url) => {
    expect((await openUrl({ url })).text).toBe(`Opened ${url}`);
    expect(openExternal).toHaveBeenCalledWith(url);
  });
});
