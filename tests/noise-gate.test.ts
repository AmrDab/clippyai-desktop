import { describe, it, expect } from 'vitest';
import { NoiseGate } from '../src/renderer/noise-gate';

/** Feed `ms` of a constant level in 50 ms readings; returns the last decision. */
function feed(g: NoiseGate, level: number, ms: number, t: { now: number }): boolean {
  let open = false;
  for (let i = 0; i < ms / 50; i++) { t.now += 50; open = g.update(level, t.now); }
  return open;
}

describe('NoiseGate', () => {
  it('stays shut on a steady hiss, opens for speech, shuts again after the tail', () => {
    const g = new NoiseGate(600);
    const t = { now: 0 };
    expect(feed(g, 0.03, 3000, t)).toBe(false);       // the owner's mic between words
    expect(g.floor).toBeGreaterThan(0.02);
    expect(feed(g, 0.15, 1500, t)).toBe(true);        // talking
    expect(feed(g, 0.03, 300, t)).toBe(true);         // word ending kept
    expect(feed(g, 0.03, 600, t)).toBe(false);        // done talking: silence goes out
  });

  it('a quiet room still lets normal speech through', () => {
    const g = new NoiseGate();
    const t = { now: 0 };
    expect(feed(g, 0.002, 2000, t)).toBe(false);
    expect(feed(g, 0.05, 200, t)).toBe(true);
  });
});
