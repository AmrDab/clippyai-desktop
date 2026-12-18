import { describe, it, expect } from 'vitest';
import { createMacReshow, RESHOW_MIN_GAP_MS, type ReshowDeps } from '../src/main/mac-reshow';

function setup(over: Partial<ReshowDeps> = {}) {
  let t = 0;
  const timers: Array<() => void> = [];
  const state = { shows: 0, visible: false, awake: true, quitting: false, appHidden: false };
  const deps: ReshowDeps = {
    platform: 'darwin',
    isQuitting: () => state.quitting,
    isAwake: () => state.awake,
    appHidden: () => state.appHidden,
    isVisible: () => state.visible,
    showInactive: () => { state.shows++; },
    now: () => t,
    later: (fn) => { timers.push(fn); },
    log: () => {},
    ...over,
  };
  const onHide = createMacReshow(deps);
  const flush = () => { while (timers.length) timers.shift()!(); };
  return { onHide, flush, state, advance: (ms: number) => { t += ms; } };
}

describe('mac-reshow', () => {
  it('shows him again when macOS hides the window while he is awake (Mac test 2026-12-17)', () => {
    const s = setup();
    s.onHide(); s.flush();
    expect(s.state.shows).toBe(1);
  });

  it('leaves our own hides alone: asleep, quitting, the app hidden, or already back', () => {
    for (const k of ['awake', 'quitting', 'appHidden', 'visible'] as const) {
      const s = setup();
      if (k === 'awake') s.state.awake = false; else s.state[k] = true;
      s.onHide(); s.flush();
      expect(s.state.shows, k).toBe(0);
    }
  });

  it('does nothing on Windows', () => {
    const s = setup({ platform: 'win32' });
    s.onHide(); s.flush();
    expect(s.state.shows).toBe(0);
  });

  it('never loops against the OS: at most one reshow per gap', () => {
    const s = setup();
    s.onHide(); s.flush();
    s.onHide(); s.flush();
    expect(s.state.shows).toBe(1);
    s.advance(RESHOW_MIN_GAP_MS);
    s.onHide(); s.flush();
    expect(s.state.shows).toBe(2);
  });
});
