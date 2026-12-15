import { describe, it, expect } from 'vitest';
import { NoiseGate, TalkTurn } from '../src/renderer/noise-gate';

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



describe('TalkTurn', () => {
  it('passes the request, then closes by itself after a second of silence', () => {
    const t = new TalkTurn(1000, 8000);
    t.begin(0);
    expect(t.update(true, 100)).toBe(true);
    expect(t.update(false, 900)).toBe(false);   // a short pause between words
    expect(t.listening).toBe(true);
    expect(t.update(true, 1200)).toBe(true);    // keeps talking
    expect(t.update(false, 2300)).toBe(false);
    expect(t.listening).toBe(false);            // done: the mic is shut
    expect(t.update(true, 2400)).toBe(false);   // a TV after that never gets in
  });

  it('closes when nothing is said', () => {
    const t = new TalkTurn(1000, 8000);
    t.begin(0);
    t.update(false, 5000);
    expect(t.listening).toBe(true);
    t.update(false, 8100);
    expect(t.listening).toBe(false);
  });

  it('waiting in silence never hits the request length limit', () => {
    const t = new TalkTurn(1000, 180_000, 30_000);
    t.begin(0);
    t.update(false, 60_000);
    expect(t.listening).toBe(true);
    expect(t.update(true, 61_000)).toBe(true);
  });
});
