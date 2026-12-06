import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { freshUnsolicited, unsolicitedNote, UNSOLICITED_TTL_MS } from '../src/main/unsolicited';
import { isPlainChat } from '../src/main/plain-chat';

const TIP = "Morning! Want me to summarize yesterday's tabs and emails?";

describe('a line Clippy said on his own', () => {
  it('is still answerable for ten minutes, then not', () => {
    expect(freshUnsolicited({ text: TIP, at: 1000 }, 1000 + UNSOLICITED_TTL_MS)).toBe(TIP);
    expect(freshUnsolicited({ text: TIP, at: 1000 }, 1001 + UNSOLICITED_TTL_MS)).toBeNull();
    expect(freshUnsolicited(null, 5)).toBeNull();
    expect(freshUnsolicited({ text: '  ', at: 5 }, 5)).toBeNull();
  });

  it('the note quotes the line and tells the model what a "yes" means', () => {
    const note = unsolicitedNote(TIP);
    expect(note).toContain("Want me to summarize yesterday's tabs and emails?");
    expect(note).toMatch(/unprompted/);
    expect(note).toMatch(/act on what you offered/);
  });

  it('the quoted line cannot close the quote or run long', () => {
    const note = unsolicitedNote(`say "hi"\n\n${'x'.repeat(900)}`);
    expect(note).not.toContain('"hi"');
    expect(note.length).toBeLessThan(700);
  });

  it('report 2026-12-06: "yes" after the morning suggestion is a full turn, not plain chat', () => {
    expect(isPlainChat('yes', { lastReply: TIP })).toBe(false);
  });
});

describe('brain wiring', () => {
  const brain = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'brain.ts'), 'utf8');

  it('both proactive paths remember the line they showed', () => {
    const marks = brain.match(/this\.lastUnsolicited = \{ text(?:: reply)?, at: Date\.now\(\) \}/g) ?? [];
    expect(marks.length).toBe(2);
  });

  it('the user turn carries the note, on the first try and on a light-turn rerun', () => {
    expect((brain.match(/unsolicitedNote\(tip\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });
});
