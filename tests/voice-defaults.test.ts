/** voice-defaults.ts: Clippy's default voice per OS, and the voices onboarding saved without asking. */
import { describe, it, expect } from 'vitest';
import { pickDefaultVoice, isUnchosenOnboardingVoice } from '../src/main/voice-defaults';

// Real getVoices() name orders (English part): Windows 11, and macOS (Mac run 2026-12-17).
const WIN = ['Microsoft David - English (United States)', 'Microsoft Mark - English (United States)', 'Microsoft Zira - English (United States)'];
const MAC = ['Albert', 'Bad News', 'Daniel', 'Eddy (English (United States))', 'Fred', 'Ralph', 'Reed (English (United Kingdom))', 'Reed (English (United States))', 'Samantha'];

describe('pickDefaultVoice', () => {
  it('Windows: Microsoft Mark, not the first voice (David)', () => {
    expect(pickDefaultVoice(WIN)).toBe('Microsoft Mark - English (United States)');
  });
  it('macOS: US Reed, not the first voice (Albert) or UK Reed', () => {
    expect(pickDefaultVoice(MAC)).toBe('Reed (English (United States))');
  });
  it('neither installed: no default (the caller falls back)', () => {
    expect(pickDefaultVoice(['Microsoft Zira - English (United States)', 'Samantha'])).toBeUndefined();
  });
});

describe('isUnchosenOnboardingVoice', () => {
  it('flags only what onboarding saved for everyone', () => {
    expect(isUnchosenOnboardingVoice('Albert')).toBe(true);
    expect(isUnchosenOnboardingVoice('Microsoft David - English (United States)')).toBe(true);
    for (const kept of ['', 'Microsoft Mark - English (United States)', 'Microsoft Zira - English (United States)', 'Daniel', 'Reed (English (United States))']) {
      expect(isUnchosenOnboardingVoice(kept)).toBe(false);
    }
  });
});
