/**
 * Clippy's default speaking voice (owner 2026-12-15): Microsoft Mark at 1.3x,
 * pitch 0.8, volume 70%. Used until the user picks something in Settings.
 * Mark ships with Windows; on macOS the owner picked Reed (2026-12-17), which
 * every recent Mac has. Each list entry exists on one OS only.
 */
export const DEFAULT_VOICE_NAMES = ['Microsoft Mark', 'Reed (English (United States))'] as const;

/** The default voice among these voice names, if one is installed. */
export function pickDefaultVoice(names: readonly string[]): string | undefined {
  for (const want of DEFAULT_VOICE_NAMES) {
    const hit = names.find((n) => n.startsWith(want));
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Onboarding used to save the first English voice for everyone without asking:
 * Microsoft David on Windows, Albert (a novelty voice) on macOS. A saved voice
 * like that was never chosen, so it is switched to the default once.
 */
export function isUnchosenOnboardingVoice(name: string): boolean {
  return name === 'Albert' || name.startsWith('Microsoft David');
}
export const DEFAULT_SPEECH_RATE = 1.3;
export const DEFAULT_SPEECH_PITCH = 0.8;
export const DEFAULT_SPEECH_VOLUME = 0.7;
