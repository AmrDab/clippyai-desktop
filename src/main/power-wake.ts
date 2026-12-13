/**
 * power-wake.ts — when Clippy sleeps and wakes with the computer.
 *
 * Clippy sleeps when the computer sleeps or the screen locks, and wakes when
 * it comes back, but only if he was awake before. While the screen is locked
 * nothing but the unlock wakes him: a wake at the lock screen (the resume
 * after sleep, or the keys of the password itself) made him greet the user
 * aloud before they had signed in (2026-12-11).
 *
 * Pure (no Electron) so the rules unit-test.
 */

export type PowerTrigger = 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen' | 'activity-watchdog' | 'started-locked';

export interface PowerState {
  /** Clippy was awake when the computer slept or locked, so he wakes with it. */
  autoSlept: boolean;
  /** The screen is locked: a lock-screen came and its unlock-screen has not. */
  locked: boolean;
}

export type PowerDecision =
  | { action: 'sleep' | 'wake'; state: PowerState }
  | { action: 'none'; reason: 'already_sleeping' | 'was_not_auto_slept' | 'screen_locked'; state: PowerState };

/** True for the triggers that put Clippy to sleep. */
export function isSleepTrigger(trigger: PowerTrigger): boolean {
  return trigger === 'suspend' || trigger === 'lock-screen' || trigger === 'started-locked';
}

/**
 * What a power event does to Clippy.
 * @param sleeping      Clippy is asleep now (by this module or by the user).
 * @param systemLocked  The OS reports a locked screen now (covers a lock no event announced).
 */
export function decidePower(state: PowerState, trigger: PowerTrigger, sleeping: boolean, systemLocked = false): PowerDecision {
  if (isSleepTrigger(trigger)) {
    const next = { ...state, locked: state.locked || trigger !== 'suspend' };
    // Asleep already: a sleep the user chose stays theirs, and unlock does not undo it.
    if (sleeping) return { action: 'none', reason: 'already_sleeping', state: next };
    return { action: 'sleep', state: { ...next, autoSlept: true } };
  }
  const locked = trigger === 'unlock-screen' ? false : state.locked || systemLocked;
  const next = { ...state, locked };
  if (!state.autoSlept) return { action: 'none', reason: 'was_not_auto_slept', state: next };
  if (locked) return { action: 'none', reason: 'screen_locked', state: next };
  return { action: 'wake', state: { ...next, autoSlept: false } };
}
