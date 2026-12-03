import { describe, it, expect } from 'vitest';
import { TurnStreamParser, type TurnStreamEvent } from '../src/main/turn-stream';

const FINAL = { parts: [{ text: 'Hello there!' }], done: true, finish_reason: 'stop', tokens_used: 10, tokens_remaining: 90 };
const STREAM = [
  'event: delta\ndata: {"text":"Hel"}\n\n',
  'event: delta\ndata: {"text":"lo there!"}\n\n',
  `event: final\ndata: ${JSON.stringify(FINAL)}\n\n`,
].join('');

function feedAll(chunks: Array<string | Uint8Array>): TurnStreamEvent[] {
  const p = new TurnStreamParser();
  const out: TurnStreamEvent[] = [];
  for (const c of chunks) out.push(...p.push(c));
  out.push(...p.end());
  return out;
}

const EXPECTED: TurnStreamEvent[] = [
  { type: 'delta', text: 'Hel' },
  { type: 'delta', text: 'lo there!' },
  { type: 'final', data: FINAL },
];

describe('TurnStreamParser', () => {
  it('parses several events from one chunk', () => {
    expect(feedAll([STREAM])).toEqual(EXPECTED);
  });

  it('gives the same events whatever the chunk boundaries (every split point)', () => {
    for (let i = 0; i <= STREAM.length; i++) {
      expect(feedAll([STREAM.slice(0, i), STREAM.slice(i)])).toEqual(EXPECTED);
    }
    // One character at a time.
    expect(feedAll(STREAM.split(''))).toEqual(EXPECTED);
  });

  it('accepts CRLF and lone CR line ends, also with the CRLF split across chunks', () => {
    const crlf = STREAM.replace(/\n/g, '\r\n');
    expect(feedAll([crlf])).toEqual(EXPECTED);
    for (let i = 0; i <= crlf.length; i++) {
      expect(feedAll([crlf.slice(0, i), crlf.slice(i)])).toEqual(EXPECTED);
    }
    expect(feedAll([STREAM.replace(/\n/g, '\r')])).toEqual(EXPECTED);
  });

  it('decodes a UTF-8 character split across byte chunks', () => {
    const bytes = new TextEncoder().encode('event: delta\ndata: {"text":"café 📎"}\n\n');
    for (let i = 0; i <= bytes.length; i++) {
      expect(feedAll([bytes.slice(0, i), bytes.slice(i)])).toEqual([{ type: 'delta', text: 'café 📎' }]);
    }
  });

  it('ignores unknown events, comments and events with no name', () => {
    const s = ': keep-alive\n\nevent: ping\ndata: {}\n\ndata: {"text":"x"}\n\nevent: thinking\ndata: {"text":"secret"}\n\nevent: reset\ndata: {}\n\n';
    expect(feedAll([s])).toEqual([{ type: 'reset' }]);
  });

  it('maps an error event to today\'s error object (status kept)', () => {
    const s = 'event: error\ndata: {"error":"limit_reached","detail":"cap","status":429}\n\n';
    expect(feedAll([s])).toEqual([{ type: 'error', data: { error: 'limit_reached', detail: 'cap', status: 429 } }]);
  });

  it('a malformed final or error still ends the stream as an error', () => {
    expect(feedAll(['event: final\ndata: {oops\n\n'])).toEqual([{ type: 'error', data: { error: 'parse_error' } }]);
    expect(feedAll(['event: error\ndata: nope\n\n'])).toEqual([{ type: 'error', data: { error: 'ai_error' } }]);
  });

  it('drops a malformed or empty delta without ending the stream', () => {
    expect(feedAll(['event: delta\ndata: {bad\n\nevent: delta\ndata: {"text":""}\n\nevent: delta\ndata: {"text":"ok"}\n\n']))
      .toEqual([{ type: 'delta', text: 'ok' }]);
  });

  it('joins multi-line data and flushes a last event with no blank line at the end', () => {
    expect(feedAll(['event: final\ndata: {"parts":[],\ndata: "done":true}'])).toEqual([{ type: 'final', data: { parts: [], done: true } }]);
  });

  it('returns events only once they are complete', () => {
    const p = new TurnStreamParser();
    expect(p.push('event: delta\ndata: {"text":"a"}\n')).toEqual([]);
    expect(p.push('\n')).toEqual([{ type: 'delta', text: 'a' }]);
  });
});
