/** drag-react.ts: Clippy notices being moved. Scripted, no AI. */
import { describe, it, expect } from 'vitest';
import * as dr from '../src/renderer/drag-react';

const info = (over: Partial<dr.DropInfo> = {}): dr.DropInfo => ({ speed: 2, dragsRecent: 1, changedScreen: false, nearEdge: false, ...over });

describe('dropKind', () => {
  it('again > new screen > fling > edge > plain drop', () => {
    expect(dr.dropKind(info({ dragsRecent: 3, changedScreen: true, speed: 40 }))).toBe('again');
    expect(dr.dropKind(info({ changedScreen: true, speed: 40, nearEdge: true }))).toBe('screen');
    expect(dr.dropKind(info({ speed: 30, nearEdge: true }))).toBe('fling');
    expect(dr.dropKind(info({ nearEdge: true }))).toBe('edge');
    expect(dr.dropKind(info())).toBe('drop');
  });
});

describe('reactToDrop', () => {
  it('always animates; lines respect the cooldown; a plain drop speaks only sometimes', () => {
    const s = dr.emptyDragState();
    const a = dr.reactToDrop(info({ speed: 30 }), s, 1_000_000, () => 0);
    expect(a.animation).toBe('Congratulate');
    expect(dr.LINES.fling).toContain(a.line);
    const b = dr.reactToDrop(info({ nearEdge: true }), s, 1_000_000 + 10_000, () => 0);
    expect(b.animation).toBe('Wave');
    expect(b.line).toBeNull(); // within the cooldown
    const quiet = dr.reactToDrop(info(), s, 1_000_000 + dr.LINE_COOLDOWN_MS + 1, () => 0.9);
    expect(quiet.line).toBeNull(); // plain drop, unlucky roll
    const talk = dr.reactToDrop(info(), s, 1_000_000 + dr.LINE_COOLDOWN_MS + 2, () => 0.1);
    expect(dr.LINES.drop).toContain(talk.line);
  });

  it('"moved again and again" speaks even inside the cooldown, but not twice in 15 s', () => {
    const s = dr.emptyDragState();
    dr.reactToDrop(info({ speed: 30 }), s, 0 + 1_000_000, () => 0);
    const again = dr.reactToDrop(info({ dragsRecent: 3 }), s, 1_000_000 + 20_000, () => 0);
    expect(dr.LINES.again).toContain(again.line);
    expect(dr.reactToDrop(info({ dragsRecent: 4 }), s, 1_000_000 + 25_000, () => 0).line).toBeNull();
  });

  it('never the same line twice in a row for a kind', () => {
    const s = dr.emptyDragState();
    let t = 0;
    let prev: string | null = null;
    for (let i = 0; i < 6; i++) {
      t += dr.LINE_COOLDOWN_MS + 1;
      const r = dr.reactToDrop(info({ speed: 30 }), s, t, () => 0);
      expect(r.line).not.toBe(prev);
      prev = r.line;
    }
  });
});

describe('lookFor', () => {
  it('looks the way he is pulled; ignores tiny moves', () => {
    expect(dr.lookFor(50, 0)).toBe('LookRight');
    expect(dr.lookFor(-50, 0)).toBe('LookLeft');
    expect(dr.lookFor(0, -50)).toBe('LookUp');
    expect(dr.lookFor(0, 50)).toBe('LookDown');
    expect(dr.lookFor(40, -40)).toBe('LookUpRight');
    expect(dr.lookFor(-40, 40)).toBe('LookDownLeft');
    expect(dr.lookFor(2, 2)).toBeNull();
  });
});
