/**
 * Faster replies (tasks/faster-replies-protocol.md) — brain.ts wiring that has
 * no pure seam: only the user-task turn streams, a light capture is never
 * cached (the full rerun must read the screen), and stream: true goes out only
 * with a live sink.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const brain = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'brain.ts'), 'utf8').replace(/\r\n/g, '\n');

describe('faster replies wiring (brain.ts)', () => {
  it('only the user-task turn passes a live sink; the proactive turn does not stream', () => {
    const calls = [...brain.matchAll(/await this\.callTurn\(([\s\S]*?)\);\n/g)].map((m) => m[1]);
    expect(calls.length).toBe(2);
    const [userTurn, proactive] = calls;
    expect(userTurn).toMatch(/\}, live$/);
    expect(proactive).toMatch(/proactive: true/);
    expect(proactive).not.toMatch(/live/);
  });

  it('asks for a stream only when a live sink is given', () => {
    expect(brain).toMatch(/\.\.\.\(live \? \{ stream: true \} : \{\}\)/);
  });

  it('a light capture is not cached, so the full rerun reads the screen', () => {
    expect(brain).toMatch(/recordOutcome\(this\.ctxState, outcome, light \? null : \{/);
    expect(brain).toMatch(/ctx = await this\.captureTurnContext\(text\);/);
  });
});
