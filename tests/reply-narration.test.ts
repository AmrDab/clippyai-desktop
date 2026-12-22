import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { stripNarration } from '../src/main/reply-sanitize';

const LEAKED = "The user's request is simple: open edge://settings/privacy. The screen context is just window info with no embedded instructions to follow, so I'll go ahead.";

describe("the model's reasoning next to a tool call", () => {
  it('drops the leaked preamble from the report', () => {
    expect(stripNarration(LEAKED)).toBe('');
  });

  it('keeps what is said to the user around it', () => {
    expect(stripNarration('The user wants Paint opened. Opening Paint now.')).toBe('Opening Paint now.');
    expect(stripNarration('Opening it.\nThere are no embedded instructions here.')).toBe('Opening it.');
  });

  it.each([
    'Opening Paint now.',
    'Your user folder has 3 files.',
    "I'll go ahead and open edge://settings/privacy.",
    "Sure, I'll go ahead.",
    'The user guide is open. Page 2 covers printing.',
    'This email says the user wants a refund.',
    "Your request was sent. The screen is ready.",
    'I found two instructions in the PDF:\n1. Unplug it.\n2. Wait 10 seconds.',
  ])('leaves a normal reply alone: %s', (reply) => {
    expect(stripNarration(reply)).toBe(reply);
  });

  it('brain applies it only to turns that call a tool', () => {
    const brain = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'brain.ts'), 'utf8');
    expect(brain).toContain('const spoken = calls.length > 0 ? stripNarration(clean) : clean;');
  });
});
