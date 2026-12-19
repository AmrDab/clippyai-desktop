/**
 * mac-reshow.ts — macOS ordered Clippy's window out with no hide() of ours
 * (Mac tests 2026-12-17: 3.6 s after unlocking, and minutes after a tip), and he
 * stayed gone while awake. Every hide of ours goes with sleep (summon hotkey,
 * close, lock) or with quitting, so a hide while awake is put right.
 */

export interface ReshowDeps {
  platform: string;
  isQuitting(): boolean;
  isAwake(): boolean;
  /** The user hid the whole app (Cmd+H): leave that alone. */
  appHidden(): boolean;
  showInactive(): void;
  now(): number;
  later(fn: () => void, ms: number): void;
  log(msg: string, data: Record<string, unknown>): void;
}

export const RESHOW_DELAY_MS = 300;
/** Never fight the OS in a loop. */
export const RESHOW_MIN_GAP_MS = 2000;

/** Returns the window 'hide' listener. */
export function createMacReshow(deps: ReshowDeps): () => void {
  let last = -Infinity;
  return () => {
    if (deps.platform !== 'darwin') return;
    deps.later(() => {
      // No isVisible() check: on macOS it stays true after the OS orders the window out (Mac test 2026-12-19),
      // and showInactive on a window still on screen does nothing.
      const why = deps.isQuitting() ? 'quitting' : !deps.isAwake() ? 'asleep' : deps.appHidden() ? 'app_hidden'
        : deps.now() - last < RESHOW_MIN_GAP_MS ? 'too_soon' : null;
      // Mac test 2026-12-18: he hid and stayed hidden with no reshow; this says which check held it.
      if (why) { deps.log('Window.reshow skipped', { why }); return; }
      const now = deps.now();
      last = now;
      deps.log('Window.reshow after an OS hide', {});
      deps.showInactive();
    }, RESHOW_DELAY_MS);
  };
}
