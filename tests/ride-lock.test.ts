import { describe, it, expect, beforeEach } from 'vitest';
import { setRideLock, isRideLocked, applyIgnoreMouse } from '../src/main/ride-lock';

function fakeWin() {
  const calls: Array<[boolean, unknown]> = [];
  return { calls, setIgnoreMouseEvents: (i: boolean, o?: unknown) => { calls.push([i, o]); } };
}
beforeEach(() => setRideLock(false));

describe('window.ts click-through goes through applyIgnoreMouse', () => {
  it('unlocked: as asked (resizeTo turns it off; the expanded strip turns it on)', () => {
    const w = fakeWin();
    applyIgnoreMouse(w, false);
    applyIgnoreMouse(w, true);
    expect(w.calls).toEqual([[false, undefined], [true, { forward: true }]]);
  });

  it('locked: whatever resizeTo or the renderer\'s window-ignore-mouse ask, he stays click-through', () => {
    setRideLock(true);
    expect(isRideLocked()).toBe(true);
    const w = fakeWin();
    applyIgnoreMouse(w, false); // resizeTo(non-expanded) after the bubble resized him
    applyIgnoreMouse(w, false); // window-ignore-mouse false (pointer over him)
    expect(w.calls).toEqual([[true, { forward: true }], [true, { forward: true }]]);
  });

  it('released: back to normal', () => {
    setRideLock(true); setRideLock(false);
    const w = fakeWin();
    applyIgnoreMouse(w, false);
    expect(w.calls).toEqual([[false, undefined]]);
  });
});
