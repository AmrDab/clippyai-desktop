import { describe, it, expect } from 'vitest';
import { carryOrigin } from '../src/main/bubble-origin';

// Regression: dragging Clippy while his bubble was open, then the bubble
// closing, put him back where he was before the drag (0.24.15).
describe('carryOrigin', () => {
  const origin = { x: 1770, y: 912 };   // collapsed sprite before the bubble opened
  const placedAt = { x: 1530, y: 602 }; // window top-left once the bubble was open

  it('a drag while the bubble is open moves the collapse spot by the same amount', () => {
    expect(carryOrigin(origin, placedAt, { x: 1530 - 800, y: 602 - 300 })).toEqual({ x: 970, y: 612 });
  });

  it('no move, no change', () => {
    expect(carryOrigin(origin, placedAt, { ...placedAt })).toBe(origin);
  });

  it('nothing remembered yet, or no placement noted: left alone', () => {
    expect(carryOrigin(null, placedAt, { x: 0, y: 0 })).toBeNull();
    expect(carryOrigin(origin, null, { x: 0, y: 0 })).toBe(origin);
  });

  it('a bad position never corrupts the remembered spot', () => {
    expect(carryOrigin(origin, placedAt, { x: Number.NaN, y: 10 })).toBe(origin);
  });
});
