/**
 * turn-stream.ts — incremental parser for a streamed /v1/turn reply
 * (`content-type: text/event-stream`, tasks/faster-replies-protocol.md).
 *
 * Standard SSE framing (`event:` / `data:` lines, a blank line ends an event;
 * LF, CRLF or CR line ends; a chunk may end anywhere, even inside a UTF-8
 * character). Events: `delta` {text}, `reset` {}, `final` (the JSON /v1/turn
 * returns today), `error` (today's error JSON + status). Anything else is
 * ignored. Pure (no Electron) so it unit-tests.
 */

export type TurnStreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'reset' }
  | { type: 'final'; data: unknown }
  | { type: 'error'; data: { error: string; [k: string]: unknown } };

export class TurnStreamParser {
  private readonly decoder = new TextDecoder('utf-8');
  private buf = '';
  private event = '';
  private data: string[] = [];

  /** Feed one network chunk; returns the events it completed (in order). */
  push(chunk: Uint8Array | string): TurnStreamEvent[] {
    this.buf += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    return this.drain();
  }

  /** The stream ended: flush what is left (an event missing its final blank line still counts). */
  end(): TurnStreamEvent[] {
    this.buf += this.decoder.decode();
    if (this.buf) this.buf += '\n'; // a last line with no line end
    const out = this.drain();
    const last = this.dispatch();
    if (last) out.push(last);
    return out;
  }

  private drain(): TurnStreamEvent[] {
    const out: TurnStreamEvent[] = [];
    for (;;) {
      const i = this.buf.search(/\r\n|\n|\r/);
      if (i < 0) break;
      // A lone CR at the very end may be the first half of a CRLF split across chunks.
      if (this.buf[i] === '\r' && i === this.buf.length - 1) break;
      const len = this.buf.startsWith('\r\n', i) ? 2 : 1;
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + len);
      if (line === '') {
        const ev = this.dispatch();
        if (ev) out.push(ev);
        continue;
      }
      if (line.startsWith(':')) continue; // comment / keep-alive
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') this.event = value;
      else if (field === 'data') this.data.push(value);
    }
    return out;
  }

  /** Completes the pending event (if any) and resets the field state. */
  private dispatch(): TurnStreamEvent | null {
    const name = this.event;
    const hasData = this.data.length > 0;
    const raw = this.data.join('\n');
    this.event = '';
    this.data = [];
    if (!name && !hasData) return null;
    return toEvent(name, raw);
  }
}

function parseJson(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return undefined; }
}

function toEvent(name: string, raw: string): TurnStreamEvent | null {
  switch (name) {
    case 'delta': {
      const d = parseJson(raw) as { text?: unknown } | undefined;
      return d && typeof d.text === 'string' && d.text ? { type: 'delta', text: d.text } : null;
    }
    case 'reset':
      return { type: 'reset' };
    case 'final': {
      const d = parseJson(raw);
      return d && typeof d === 'object' ? { type: 'final', data: d } : { type: 'error', data: { error: 'parse_error' } };
    }
    case 'error': {
      const d = parseJson(raw) as { error?: unknown } | undefined;
      return d && typeof d === 'object' && typeof d.error === 'string'
        ? { type: 'error', data: d as { error: string } }
        : { type: 'error', data: { error: 'ai_error' } };
    }
    default:
      return null; // unknown events are ignored
  }
}
