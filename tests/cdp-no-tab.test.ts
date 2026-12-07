import { describe, it, expect, afterEach } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { WebSocketServer } from 'ws';
import { getCdpClient } from '../src/main/cdp-client';

// A stand-in for the browser's debug port: the HTTP discovery endpoints plus
// one WebSocket that answers every command with an empty result.
async function fakeBrowser(opts: { headless?: boolean; pages?: number } = {}) {
  const calls: string[] = [];
  let closed = false;
  const server = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const port = (server.address() as AddressInfo).port;
    const page = (id: string) => ({ id, type: 'page', url: 'about:blank', title: '', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}` });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/json/version') {
      res.end(JSON.stringify({
        'User-Agent': `Mozilla/5.0 ${opts.headless ? 'HeadlessChrome' : 'Chrome'}/158.0.0.0 Edg/158.0.0.0`,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/b1`,
      }));
    } else if (req.url === '/json') {
      // What the leftover hidden Edge listed in report 33934fe6: extension pages only.
      res.end(JSON.stringify([
        { id: 'x1', type: 'background_page', url: 'chrome-extension://abc/offscreen.html', title: '', webSocketDebuggerUrl: '' },
        { id: 'x2', type: 'page', url: 'chrome-extension://abc/options.html', title: '', webSocketDebuggerUrl: '' },
        ...Array.from({ length: opts.pages ?? 0 }, (_, i) => page(`p${i}`)),
      ]));
    } else if (req.url?.startsWith('/json/new') && req.method === 'PUT') {
      res.end(JSON.stringify(page('new1')));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string };
      calls.push(`WS ${req.url} ${msg.method}`);
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
      if (msg.method === 'Browser.close') void stop();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const stop = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const c of wss.clients) c.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return { port: (server.address() as AddressInfo).port, calls, stop };
}

describe('debug browser with no page open', () => {
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await getCdpClient().disconnect();
    await stop?.();
  });

  it('connect opens a tab instead of failing', async () => {
    const b = await fakeBrowser();
    stop = b.stop;
    const res = await getCdpClient().connect(b.port);
    expect(res.ok).toBe(true);
    expect(b.calls).toContain('PUT /json/new?about:blank');
  });

  it('connect uses an existing page and opens nothing', async () => {
    const b = await fakeBrowser({ pages: 1 });
    stop = b.stop;
    const res = await getCdpClient().connect(b.port);
    expect(res.ok).toBe(true);
    expect(b.calls.some((c) => c.startsWith('PUT'))).toBe(false);
  });

  it('browserInfo tells a hidden browser from a visible one', async () => {
    const hidden = await fakeBrowser({ headless: true });
    stop = hidden.stop;
    await getCdpClient().connect(hidden.port);
    expect((await getCdpClient().browserInfo())?.headless).toBe(true);
    await getCdpClient().disconnect();
    await hidden.stop();
    const visible = await fakeBrowser();
    stop = visible.stop;
    await getCdpClient().connect(visible.port);
    expect((await getCdpClient().browserInfo())?.headless).toBe(false);
  });

  it('closeBrowser asks the browser to exit and reports the port quiet', async () => {
    const b = await fakeBrowser({ headless: true });
    stop = b.stop;
    await getCdpClient().connect(b.port);
    expect(await getCdpClient().closeBrowser()).toBe(true);
    expect(b.calls).toContain('WS /devtools/browser/b1 Browser.close');
    expect(await getCdpClient().browserInfo()).toBeNull();
  });
});
