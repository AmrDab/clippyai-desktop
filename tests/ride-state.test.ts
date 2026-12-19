import { describe, it, expect } from 'vitest';
import { createRideState } from '../src/renderer/ride-state';

describe('the bubble while he rides', () => {
  it('shows normally, is held back while riding, and comes back when the ride ends', () => {
    const r = createRideState();
    expect(r.showsBubble()).toBe(true);
    r.set(true);
    expect(r.showsBubble()).toBe(false);
    r.set(false);
    expect(r.showsBubble()).toBe(true);
  });
  it('a stray value counts as not riding', () => {
    const r = createRideState();
    r.set(undefined as never);
    expect(r.showsBubble()).toBe(true);
  });
});
