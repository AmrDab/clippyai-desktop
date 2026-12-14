/** little-moments.ts: picking, cooldowns, slots, the shuffle bag and "less of this". No model calls. */
import { describe, it, expect } from 'vitest';
import * as lm from '../src/main/little-moments';

const MON_0905 = new Date(2026, 10, 23, 9, 5).getTime();
const ctx = (over: Partial<lm.MomentContext> = {}): lm.MomentContext => ({
  now: MON_0905, weekday: 1, hour: 9, focusMin: 10, onBattery: false, batteryPct: null,
  freeDiskGB: 200, oldDownloads: { count: 0, gb: 0 }, name: 'Amr', ...over,
});
const byId = (id: string) => lm.MOMENTS.find((m) => m.id === id)!;

describe('pickMoment', () => {
  it('a warning beats everything and skips the gap and daily cap', () => {
    const s = lm.emptyState();
    s.lastAnyAt = MON_0905 - 60_000; // a moment a minute ago
    s.day = lm.localDay(MON_0905); s.shownToday = lm.DAILY_CAP;
    const m = lm.pickMoment(ctx({ onBattery: true, batteryPct: 9, focusMin: 200 }), s);
    expect(m?.id).toBe('battery-low');
  });

  it('nothing eligible: null; morning on a Monday picks one of the morning moments', () => {
    expect(lm.pickMoment(ctx({ hour: 13 }), lm.emptyState())).toBeNull();
    const ids = new Set([0, 0.3, 0.7, 0.99].map((r) => lm.pickMoment(ctx(), lm.emptyState(), () => r)?.id));
    expect([...ids].every((id) => id === 'monday-morning' || id === 'morning')).toBe(true);
  });

  it('a time-of-day slot is used once a day, whichever moment used it', () => {
    const s = lm.emptyState();
    lm.markShown(byId('monday-morning'), ctx(), s);
    const later = MON_0905 + 2 * 3600_000;
    expect(lm.pickMoment(ctx({ now: later, hour: 10 }), s)).toBeNull();
  });

  it('20 minutes between moments and at most 6 a day', () => {
    const s = lm.emptyState();
    const c = ctx({ hour: 14, weekday: 3, focusMin: 100 });
    expect(lm.pickMoment(c, s)?.id).toBe('break');
    lm.markShown(byId('break'), c, s);
    const dl = { count: 50, gb: 1 };
    expect(lm.pickMoment(ctx({ ...c, now: c.now + 10 * 60_000, oldDownloads: dl }), s)).toBeNull();
    expect(lm.pickMoment(ctx({ ...c, now: c.now + 21 * 60_000, oldDownloads: dl }), s)?.id).toBe('downloads-tidy');
    s.shownToday = lm.DAILY_CAP;
    expect(lm.pickMoment(ctx({ ...c, now: c.now + 21 * 60_000, oldDownloads: dl }), s)).toBeNull();
  });
});

describe('less of this', () => {
  it('each click multiplies the cooldown by 4; the third turns it off; reset brings it back', () => {
    const s = lm.emptyState();
    const brk = byId('break');
    const c = ctx({ hour: 14, weekday: 3, focusMin: 100 });
    lm.markShown(brk, c, s);
    expect(lm.lessOfThis('break', s)).toBe(1);
    // base 120 min x4 = 8 h: still cooling down after 3 h, eligible after 9 h
    expect(lm.isEligible(brk, ctx({ ...c, now: c.now + 3 * 3600_000 }), s)).toBe(false);
    expect(lm.isEligible(brk, ctx({ ...c, now: c.now + 9 * 3600_000 }), s)).toBe(true);
    lm.lessOfThis('break', s);
    expect(lm.lessOfThis('break', s)).toBe(lm.LEVEL_OFF);
    expect(lm.isEligible(brk, ctx({ ...c, now: c.now + 30 * 86400_000 }), s)).toBe(false);
    lm.resetLevels(s);
    expect(lm.isEligible(brk, ctx({ ...c, now: c.now + 30 * 86400_000 }), s)).toBe(true);
  });

  it('three ignores in a row count as one "less"; a button press resets the streak', () => {
    const s = lm.emptyState();
    lm.markIgnored('break', s); lm.markIgnored('break', s);
    lm.markAnswered('break', s);
    lm.markIgnored('break', s); lm.markIgnored('break', s);
    expect(s.moments.break.level).toBe(0);
    expect(lm.markIgnored('break', s)).toBe(1);
  });
});

describe('lines', () => {
  it('the shuffle bag shows every line before repeating, never the same line twice in a row', () => {
    const s = lm.emptyState();
    const m = byId('morning');
    let prev = -1;
    const seen: number[] = [];
    let seed = 7;
    const rand = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
    for (let i = 0; i < m.lines.length * 6; i++) {
      const idx = lm.nextLine(m, s, rand);
      expect(idx).not.toBe(prev);
      prev = idx;
      seen.push(idx);
    }
    expect(new Set(seen.slice(0, m.lines.length)).size).toBe(m.lines.length);
  });

  it('fills the placeholders', () => {
    expect(lm.fillLine('Good morning{comma_name}!', ctx())).toBe('Good morning, Amr!');
    expect(lm.fillLine('Good morning{comma_name}!', ctx({ name: '' }))).toBe('Good morning!');
    expect(lm.fillLine('{focus} straight!', ctx({ focusMin: 100 }))).toBe('1 hour 40 minutes straight!');
    expect(lm.fillLine('Battery is at {battery}%.', ctx({ batteryPct: 9 }))).toBe('Battery is at 9%.');
  });

  it('every moment has lines and no line is long', () => {
    for (const m of lm.MOMENTS) {
      expect(m.lines.length).toBeGreaterThan(1);
      for (const l of m.lines) expect(l.length).toBeLessThan(140);
    }
  });
});

describe('focus streak', () => {
  it('starts on the first tick and resets after 5 minutes away', () => {
    expect(lm.nextFocusStart(0, 10, 1000)).toBe(1000);
    expect(lm.nextFocusStart(500, 10, 1000)).toBe(500);
    expect(lm.nextFocusStart(500, 300, 1000)).toBe(1000);
  });
});
