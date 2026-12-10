import { describe, it, expect } from 'vitest';
import { clampRectToDisplay, clampMoveToDisplay, rectNeedsClamp } from '../src/main/window-geometry';

const primary = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
const leftDisplay = { workArea: { x: -2560, y: 0, width: 2560, height: 1400 } };
const clippy = { width: 300, height: 360 };

describe('clampRectToDisplay — display-change clamp (plan §1.5)', () => {
  it('leaves a rect that already fits alone', () => {
    const r = { x: 1600, y: 660, ...clippy };
    expect(clampRectToDisplay(r, primary)).toEqual(r);
    expect(rectNeedsClamp(r, primary)).toBe(false);
  });

  it('pulls a rect left behind on an unplugged right-hand monitor back into the primary work area', () => {
    const r = { x: 1920 + 1500, y: 300, ...clippy }; // was on the second display
    const c = clampRectToDisplay(r, primary);
    expect(c).toEqual({ x: 1920 - 300, y: 300, ...clippy });
    expect(rectNeedsClamp(r, primary)).toBe(true);
  });

  it('handles negative-coordinate displays (monitor to the left of primary)', () => {
    const r = { x: -3000, y: -50, ...clippy };
    expect(clampRectToDisplay(r, leftDisplay)).toEqual({ x: -2560, y: 0, ...clippy });
  });

  it('respects the taskbar: bottom edge is the work area, not the screen', () => {
    const r = { x: 100, y: 1040 - 100, ...clippy }; // hangs below the work area after a DPI change
    expect(clampRectToDisplay(r, primary)).toEqual({ x: 100, y: 1040 - 360, ...clippy });
  });

  it('shifts, never shrinks, and rounds', () => {
    const r = { x: 10.6, y: 20.4, ...clippy };
    const c = clampRectToDisplay(r, primary);
    expect(c.width).toBe(300);
    expect(c.height).toBe(360);
    expect(Number.isInteger(c.x) && Number.isInteger(c.y)).toBe(true);
  });
});

describe('clampMoveToDisplay — dragging between monitors', () => {
  // A laptop screen with a monitor above its right-hand side (2026-12-10 report:
  // "why can't I drag Clippy any higher or to the other screen").
  const laptop = { bounds: { x: 0, y: 0, width: 1707, height: 1067 }, workArea: { x: 0, y: 0, width: 1707, height: 1019 } };
  const upper = { bounds: { x: 1242, y: -1080, width: 1920, height: 1080 }, workArea: { x: 1242, y: -1080, width: 1920, height: 1032 } };
  const within = (p: { x: number; y: number }, b: typeof laptop.bounds): boolean =>
    p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
  const displayAt = (p: { x: number; y: number }): typeof laptop | null => (within(p, upper.bounds) ? upper : within(p, laptop.bounds) ? laptop : null);
  const sprite = { width: 140, height: 110 };

  /** Drag by `dy` px per mouse event; the cursor starts on the sprite's centre and stops where no screen is. */
  function drag(start: { x: number; y: number }, dy: number, events: number, pick: 'cursor' | 'centre'): { x: number; y: number } {
    let pos = { ...start };
    let cursor = { x: start.x + sprite.width / 2, y: start.y + sprite.height / 2 };
    for (let i = 0; i < events; i++) {
      const next = { x: cursor.x, y: cursor.y + dy };
      if (!displayAt(next)) break; // the pointer cannot leave the screens
      cursor = next;
      const target = { x: pos.x, y: pos.y + dy, ...sprite };
      const centre = { x: target.x + sprite.width / 2, y: target.y + sprite.height / 2 };
      const display = (pick === 'cursor' ? displayAt(cursor) : displayAt(centre)) ?? laptop;
      pos = clampMoveToDisplay(target, display);
    }
    return pos;
  }

  it('picked by the window centre, Clippy stops under the top edge (the bug)', () => {
    expect(drag({ x: 1400, y: 400 }, -6, 200, 'centre')).toEqual({ x: 1400, y: 0 });
  });

  it('picked by the cursor, Clippy goes up onto the monitor above', () => {
    const end = drag({ x: 1400, y: 400 }, -6, 200, 'cursor');
    expect(end.y).toBeLessThan(upper.workArea.y + upper.workArea.height - sprite.height / 2 + 1);
    expect(end.y).toBeGreaterThanOrEqual(upper.workArea.y);
    expect(end.x).toBe(1400);
  });

  it('and comes back down across the upper monitor\'s taskbar', () => {
    const end = drag({ x: 1400, y: -600 }, 6, 200, 'cursor');
    expect(end.y).toBeGreaterThanOrEqual(0);
    expect(drag({ x: 1400, y: -600 }, 6, 200, 'centre').y).toBeLessThan(0); // the old choice was stuck here too
  });

  it('stays on the laptop screen where no monitor lies above', () => {
    expect(drag({ x: 300, y: 400 }, -6, 200, 'cursor')).toEqual({ x: 300, y: 0 });
  });

  it('keeps half the window on screen sideways and at the bottom, and the whole top', () => {
    expect(clampMoveToDisplay({ x: -500, y: -40, ...sprite }, laptop)).toEqual({ x: -70, y: 0 });
    expect(clampMoveToDisplay({ x: 5000, y: 5000, ...sprite }, laptop)).toEqual({ x: 1707 - 70, y: 1019 - 55 });
  });
});
