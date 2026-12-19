/**
 * ride-lock.ts — while Clippy rides the real pointer (task-cursor.ts) his
 * window must stay click-through: the pointer is always over him, so a window
 * that can be hit would take the agent's own clicks (and the user's). window.ts
 * re-applies click-through instead of turning it off while this is on.
 */

let locked = false;

export function setRideLock(on: boolean): void { locked = on; }
export function isRideLocked(): boolean { return locked; }

/**
 * The one place window.ts sets click-through: `wantIgnore` is what it would
 * have asked for (click-through only ever applies to the expanded window);
 * while he rides the answer is always click-through.
 */
export function applyIgnoreMouse(win: { setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void }, wantIgnore: boolean): void {
  if (locked || wantIgnore) win.setIgnoreMouseEvents(true, { forward: true });
  else win.setIgnoreMouseEvents(false);
}
