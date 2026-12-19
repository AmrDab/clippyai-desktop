/**
 * ride-state.ts — whether the speech bubble may show. Main says 'ride-state'
 * {riding} while Clippy rides the real pointer (task-cursor.ts): the bubble is
 * hidden then, lines are only spoken. It ends before any card the user must
 * see, and when the task ends, so the final reply shows as always.
 */
export function createRideState() {
  let riding = false;
  return {
    set(on: boolean): void { riding = on === true; },
    showsBubble: (): boolean => !riding,
  };
}
