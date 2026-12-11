import { describe, it, expect } from 'vitest';
import { decidePower, type PowerState, type PowerTrigger } from '../src/main/power-wake';

type Step = PowerTrigger | { trigger: PowerTrigger; systemLocked: boolean };

/** Feed events to a Clippy that starts awake (or asleep by the user's choice); returns his mode after each. */
function run(steps: Step[], startAsleep = false): string[] {
  let state: PowerState = { autoSlept: false, locked: false };
  let sleeping = startAsleep;
  return steps.map((s) => {
    const trigger = typeof s === 'string' ? s : s.trigger;
    const d = decidePower(state, trigger, sleeping, typeof s === 'string' ? false : s.systemLocked);
    state = d.state;
    if (d.action === 'sleep') sleeping = true;
    if (d.action === 'wake') sleeping = false;
    return `${trigger}:${sleeping ? 'asleep' : 'awake'}${d.action === 'none' ? `(${d.reason})` : ''}`;
  });
}

describe('Clippy sleeps and wakes with the computer', () => {
  it('stays asleep while the password is typed at the lock screen, and wakes on the unlock', () => {
    // The 2026-12-11 log: the activity watchdog woke him seconds before every
    // unlock, and he said the wake greeting aloud at the lock screen.
    expect(run(['lock-screen', 'activity-watchdog', 'activity-watchdog', 'unlock-screen'])).toEqual([
      'lock-screen:asleep',
      'activity-watchdog:asleep(screen_locked)',
      'activity-watchdog:asleep(screen_locked)',
      'unlock-screen:awake',
    ]);
  });

  it('a resume that lands on the lock screen does not wake him either', () => {
    expect(run(['lock-screen', 'suspend', 'resume', 'activity-watchdog', 'unlock-screen'])).toEqual([
      'lock-screen:asleep',
      'suspend:asleep(already_sleeping)',
      'resume:asleep(screen_locked)',
      'activity-watchdog:asleep(screen_locked)',
      'unlock-screen:awake',
    ]);
  });

  it('a lock no event announced is taken from the OS', () => {
    expect(run(['suspend', { trigger: 'resume', systemLocked: true }, { trigger: 'activity-watchdog', systemLocked: true }, 'unlock-screen'])).toEqual([
      'suspend:asleep',
      'resume:asleep(screen_locked)',
      'activity-watchdog:asleep(screen_locked)',
      'unlock-screen:awake',
    ]);
  });

  it('started in a locked session, he sleeps until the unlock', () => {
    expect(run(['started-locked', { trigger: 'activity-watchdog', systemLocked: true }, 'unlock-screen'])).toEqual([
      'started-locked:asleep',
      'activity-watchdog:asleep(screen_locked)',
      'unlock-screen:awake',
    ]);
  });

  it('with no lock screen, the resume wakes him', () => {
    expect(run(['suspend', 'resume'])).toEqual(['suspend:asleep', 'resume:awake']);
  });

  it('a suspend with no matching resume is undone by activity (the watchdog\'s purpose)', () => {
    expect(run(['suspend', 'activity-watchdog'])).toEqual(['suspend:asleep', 'activity-watchdog:awake']);
  });

  it('a Clippy the user put to sleep stays asleep through lock and unlock', () => {
    expect(run(['lock-screen', 'activity-watchdog', 'unlock-screen', 'resume'], true)).toEqual([
      'lock-screen:asleep(already_sleeping)',
      'activity-watchdog:asleep(was_not_auto_slept)',
      'unlock-screen:asleep(was_not_auto_slept)',
      'resume:asleep(was_not_auto_slept)',
    ]);
  });

  it('the next lock works the same after an unlock', () => {
    expect(run(['lock-screen', 'unlock-screen', 'lock-screen', 'activity-watchdog', 'unlock-screen']).slice(2)).toEqual([
      'lock-screen:asleep',
      'activity-watchdog:asleep(screen_locked)',
      'unlock-screen:awake',
    ]);
  });
});
