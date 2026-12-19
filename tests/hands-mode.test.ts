import { describe, it, expect, vi, beforeEach } from 'vitest';

const info = vi.hoisted(() => vi.fn());
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info, warn() {}, error() {}, debug() {} }),
  serializeErr: (e: unknown) => e,
}));

import { getHandsMode, setHandsMode, resetHandsMode } from '../src/main/hands-mode';

beforeEach(() => { resetHandsMode(); info.mockClear(); });

describe('hands mode from the server (/v1/turn `hands`)', () => {
  it('is clawdcursor until the server says otherwise', () => {
    expect(getHandsMode()).toBe('clawdcursor');
  });

  it('takes "legacy" and "clawdcursor" and keeps the last one', () => {
    expect(setHandsMode('legacy')).toBe(true);
    expect(getHandsMode()).toBe('legacy');
    expect(setHandsMode('clawdcursor')).toBe(true);
    expect(getHandsMode()).toBe('clawdcursor');
  });

  it('ignores an unknown or absent value (the last one stays)', () => {
    setHandsMode('legacy');
    for (const v of [undefined, null, '', 'hybrid', 'LEGACY', 1, {}]) {
      expect(setHandsMode(v)).toBe(false);
      expect(getHandsMode()).toBe('legacy');
    }
  });

  it('logs a change once, not every turn', () => {
    setHandsMode('clawdcursor'); // same as the default: no change
    setHandsMode('legacy');
    setHandsMode('legacy');
    setHandsMode('legacy');
    expect(info.mock.calls.filter((c) => c[0] === 'Hands.mode')).toEqual([['Hands.mode', { mode: 'legacy' }]]);
  });
});
