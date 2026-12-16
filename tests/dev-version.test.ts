import { describe, it, expect } from 'vitest';
import { devVersionHeaders } from '../src/main/dev-version';

const V = '1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d';

describe('devVersionHeaders', () => {
  it('sends nothing in a packaged build, even with the env var set', () => {
    expect(devVersionHeaders(true, { CLIPPY_CF_VERSION: V })).toEqual({});
  });
  it('sends the override header when unpackaged with a valid version', () => {
    expect(devVersionHeaders(false, { CLIPPY_CF_VERSION: V })).toEqual({
      'Cloudflare-Workers-Version-Overrides': `clippyai-api="${V}"`,
    });
  });
  it('sends nothing when the env var is unset', () => {
    expect(devVersionHeaders(false, {})).toEqual({});
  });
  it('ignores invalid values', () => {
    for (const bad of ['', 'short', 'x'.repeat(20), `${V}"; evil="1`, 'a'.repeat(41)]) {
      expect(devVersionHeaders(false, { CLIPPY_CF_VERSION: bad })).toEqual({});
    }
  });
});
