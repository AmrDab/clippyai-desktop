import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';

vi.mock('electron', () => ({ app: { isPackaged: false } }));

import { splitLog, assembleBundle, MAX_BUNDLE_CHARS } from '../src/main/bundle-trim';
import { buildSummary, stripFreeText, scrubDeep, type AppState } from '../src/main/report-summary';
import { buildUserPayload, buildAutoPayload, reportSent, validateUserInput, MAX_SCREENSHOT_CHARS } from '../src/main/report-payload';
import { autoReportAllowed, recentSends, isReportableTurnError, AUTO_MIN_GAP_MS, AUTO_MAX_PER_DAY } from '../src/main/auto-report-caps';
import { startTaskWatchdog, withHeartbeat } from '../src/main/task-watchdog';
import { newRequestId, withRequestId, REQUEST_ID_HEADER } from '../src/main/turn-request-id';
import { scrubPII, createLogger, setCurrentTaskId, getLastTaskActivityAt } from '../src/main/logger';
import { TaskSlot, TaskSuperseded, assertLive } from '../src/main/task-guard';
import { senderIsWindow } from '../src/main/ipc-guard';

const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const at = (minAgo: number): string => new Date(NOW - minAgo * 60_000).toISOString();
const line = (minAgo: number, msg: string, data?: unknown, task_id?: string): string =>
  JSON.stringify({ ts: at(minAgo), level: 'INFO', component: 'Brain', msg, ...(task_id ? { task_id } : {}), ...(data !== undefined ? { data } : {}) });

const STATE: AppState = {
  app: { version: '0.24.19', platform: 'win32', os_release: '10.0.26100', locale: 'en-US' },
  settings: { proactive: true, voice: 'on' },
  windows: { displays: [], clippy: null },
};

describe('splitLog: the newest lines are kept', () => {
  const old = Array.from({ length: 50 }, (_, i) => line(120 - i, 'Old.line', { n: i }));
  const recent = [line(20, 'Recent.a'), line(10, 'Recent.b'), line(1, 'Recent.newest')];
  const content = [...old, ...recent].join('\n');

  it('puts the last 30 minutes in recent, the rest in older', () => {
    const s = splitLog(content, NOW, 1_000_000);
    expect(s.recent.split('\n')).toHaveLength(3);
    expect(s.older.split('\n')).toHaveLength(50);
    expect(s.trimmedOlderChars).toBe(0);
  });

  it('trims older lines from the START when the budget runs out', () => {
    const recentLen = recent.join('\n').length;
    const s = splitLog(content, NOW, recentLen + 600);
    expect(s.recent).toContain('Recent.newest');
    const kept = s.older.split('\n').filter(Boolean);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(50);
    // the lines that survive are the newest of the old ones
    expect(kept[kept.length - 1]).toContain('"n":49');
    expect(s.older).not.toContain('"n":0}');
    expect(s.trimmedOlderChars).toBeGreaterThan(0);
  });

  it('keeps the newest recent lines when recent alone is over budget', () => {
    const s = splitLog(content, NOW, line(1, 'Recent.newest').length + 5);
    expect(s.recent).toContain('Recent.newest');
    expect(s.recent).not.toContain('Recent.a');
    expect(s.older).toBe('');
  });

  it('treats a line with no timestamp as part of the window before it', () => {
    const c = [line(100, 'Old'), 'plain trailing text', line(5, 'New')].join('\n');
    const s = splitLog(c, NOW, 100_000);
    expect(s.older).toContain('Old');
    expect(s.recent).toContain('New');
  });
});

describe('assembleBundle', () => {
  const parts = (logContent: string) => ({
    summaryJson: '{"s":1}', systemJson: '{"sys":1}', taskId: 't1', taskSlice: 'SLICE',
    logContent, boot: 'BOOT', crashDumps: ['a.dmp'],
  });

  it('orders the sections as the spec says', () => {
    const { bundle } = assembleBundle(parts(line(1, 'X')), NOW, (s) => s);
    const order = ['=== summary ===', '=== system info ===', '=== last task slice ===',
      '=== clippy.log (last 30 min, full) ===', '=== clippy.log (older, trimmed from the start) ===',
      '=== boot.log', '=== crash dumps on disk ==='].map((h) => bundle.indexOf(h));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('stays under 400,000 chars and drops the oldest log lines, never the newest', () => {
    const big = Array.from({ length: 6000 }, (_, i) => line(600 - i / 12, 'Filler', { i, pad: 'x'.repeat(80) })).join('\n');
    const content = `${big}\n${line(0.5, 'The.very.last.line')}`;
    expect(content.length).toBeGreaterThan(MAX_BUNDLE_CHARS);
    const { bundle, trimmedOlderChars } = assembleBundle(parts(content), NOW, (s) => s);
    expect(bundle.length).toBeLessThanOrEqual(MAX_BUNDLE_CHARS);
    expect(bundle).toContain('The.very.last.line');
    expect(bundle).toContain('"i":5999');
    expect(bundle).not.toContain('"i":0,');
    expect(trimmedOlderChars).toBeGreaterThan(0);
  });

  it('scrubs every part', () => {
    const { bundle } = assembleBundle({ ...parts('mail me at a@b.com'), boot: 'x@y.org' }, NOW, scrubPII);
    expect(bundle).not.toContain('a@b.com');
    expect(bundle).not.toContain('x@y.org');
  });
});

describe('buildSummary', () => {
  const T = 'task-2';
  const log = [
    line(50, 'User.message', { text: 'old question', length: 12 }, 'task-1'),
    line(49, 'Task.end', { taskCompleted: true, abortReason: null, finalText: 'done' }, 'task-1'),
    line(9, 'Clippy.say', { text: 'Want me to tidy your desktop?', trigger: 'proactive' }),
    line(8, 'User.message', { text: 'yes', length: 3 }, T),
    line(8, 'Task.start', { activeProcessAtStart: 'chrome.exe' }, T),
    line(7, 'Turn.ok', { step: 1, elapsed_ms: 900, tokens_remaining: 0, plan: 'free', provider: 'deepseek', model: 'deepseek-v4', request_id: 'aaaaaaaa-0000-4000-8000-000000000001', finish_reason: 'stop' }, T),
    line(7, 'Tool.call', { tool: 'list_files', args: { path: 'C:/x' } }, T),
    line(6, 'Tool.result', { tool: 'list_files', elapsed_ms: 40, output: 'a.txt b.txt' }, T),
    line(6, 'Tool.result', { tool: 'read_file', elapsed_ms: 10, output: '(error:NOT_FOUND) {len:3}' }, T),
    line(5, 'Turn.error', { step: 2, error: 'timeout', elapsed_ms: 60000, request_id: 'aaaaaaaa-0000-4000-8000-000000000002' }, T),
  ].join('\n');

  it('builds the conversation from User.message and Clippy.say, offers included', () => {
    const s = buildSummary(log, STATE, NOW);
    expect(s.conversation!.map((c) => [c.role, c.text])).toEqual([
      ['user', 'old question'], ['clippy', 'Want me to tidy your desktop?'], ['user', 'yes'],
    ]);
    expect(s.conversation![1].trigger).toBe('proactive');
  });

  it('keeps only the last 20 conversation entries', () => {
    const many = Array.from({ length: 30 }, (_, i) => line(30 - i, 'User.message', { text: `m${i}`, length: 2 }, `t${i}`)).join('\n');
    const c = buildSummary(many, STATE, NOW).conversation!;
    expect(c).toHaveLength(20);
    expect(c[0].text).toBe('m10');
    expect(c[19].text).toBe('m29');
  });

  it('describes the last task: steps, request ids, no_end outcome', () => {
    const s = buildSummary(log, STATE, NOW);
    expect(s.last_task!.task_id).toBe(T);
    expect(s.last_task!.request).toBe('yes');
    expect(s.last_task!.outcome).toBe('no_end');
    const steps = s.last_task!.steps;
    expect(steps.map((x) => x.kind)).toEqual(['turn', 'tool', 'tool', 'turn']);
    expect(steps[0]).toMatchObject({ provider: 'deepseek', model: 'deepseek-v4', finish_reason: 'stop' });
    expect(steps[1]).toMatchObject({ tool: 'list_files', ok: true });
    expect(steps[2]).toMatchObject({ tool: 'read_file', ok: false });
    expect(steps[3]).toMatchObject({ ok: false, error: 'timeout' });
    expect(s.request_ids).toEqual(['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002']);
  });

  it('maps Task.end to done / stopped / hung', () => {
    const end = (d: object) => buildSummary([line(2, 'User.message', { text: 'q', length: 1 }, 'z'), line(1, 'Task.end', d, 'z')].join('\n'), STATE, NOW).last_task!.outcome;
    expect(end({ taskCompleted: true, abortReason: null })).toBe('done');
    expect(end({ taskCompleted: false, abortReason: 'user_stop' })).toBe('stopped');
    expect(end({ taskCompleted: false, abortReason: 'hung' })).toBe('hung');
  });

  it('takes plan from the last Turn.ok and the foreground only from the log', () => {
    const s = buildSummary(log, STATE, NOW);
    expect(s.plan).toEqual({ plan: 'free', tokens_remaining: 0, basic: true });
    expect(s.windows.foreground).toEqual({ title: null, process: 'chrome.exe', bounds: null });
    expect(buildSummary('', STATE, NOW).windows.foreground).toBeNull();
    expect(buildSummary('', STATE, NOW).plan).toBeNull();
  });

  it('an automatic summary has no conversation, request or final text', () => {
    const s = buildSummary(log, STATE, NOW, true);
    expect(s.conversation).toBeUndefined();
    expect(s.last_task!.request).toBeUndefined();
    expect(s.last_task!.final_text).toBeUndefined();
    expect(s.last_task!.steps.length).toBe(4);
    const json = JSON.stringify(s);
    expect(json).not.toContain('tidy your desktop');
    expect(json).not.toContain('a.txt');
  });
});

describe('stripFreeText (automatic reports)', () => {
  const raw = [
    line(3, 'User.message', { text: 'my secret plan', length: 14 }, 't'),
    line(3, 'Clippy.say', { text: 'Hello there friend', trigger: 'reply' }, 't'),
    line(2, 'Turn.ok', { text_preview: 'preview words', provider: 'deepseek', request_id: 'r1', tool_calls: ['read_screen'] }, 't'),
    line(2, 'Tool.call', { tool: 'type_text', args: { text: { len: 5 }, path: 'C:/docs/private.docx' } }, 't'),
    line(2, 'Tool.result', { tool: 'list_files', output: 'private.docx', elapsed_ms: 5 }, 't'),
    line(1, 'Task.end', { finalText: 'I sent your email', taskCompleted: false, abortReason: 'hung' }, 't'),
    line(1, 'Turn.error', { error: 'ai_error', detail: 'upstream 502', nested: { description: 'secret desc', keep: 1 } }, 't'),
    'not json: dear diary',
  ].join('\n');
  const out = stripFreeText(raw);

  it('removes text, finalText, text_preview, description, output and args', () => {
    for (const leaked of ['my secret plan', 'Hello there friend', 'preview words', 'private.docx', 'I sent your email', 'secret desc', 'dear diary']) {
      expect(out).not.toContain(leaked);
    }
    for (const key of ['"text"', '"finalText"', '"text_preview"', '"description"', '"output"', '"args"']) {
      expect(out).not.toContain(key);
    }
  });

  it('keeps names, timings, tool names, errors, ids and finish data', () => {
    expect(out).toContain('"msg":"Turn.ok"');
    expect(out).toContain('"request_id":"r1"');
    expect(out).toContain('"provider":"deepseek"');
    expect(out).toContain('read_screen');
    expect(out).toContain('"tool":"list_files"');
    expect(out).toContain('"error":"ai_error"');
    expect(out).toContain('"abortReason":"hung"');
    expect(out).not.toContain('upstream 502'); // detail is free text
  });
});

// A resume-like sentence planted in every field a log line or summary could carry it.
const SECRET = 'Jane Doe resume: 14 years at Acme Corp, jane@example.com';
describe('automatic reports are an allowlist', () => {
  const T = 'task-9';
  const planted = [
    line(5, 'User.message', { text: SECRET, length: 50 }, T),
    line(4, 'Turn.error', {
      step: 1, error: SECRET, detail: SECRET, message: SECRET, url: `https://x.test/${SECRET}`, path: `C:/${SECRET}`,
      title: SECRET, stderr: SECRET, stack: `Error: ${SECRET}\n at f`, query: SECRET, elapsed_ms: 7, request_id: 'rid-1', provider: 'deepseek',
      extra: { nested: SECRET }, newField: SECRET,
    }, T),
    line(3, 'Tool.error', { step: 2, tool: 'read_file', error: SECRET, elapsed_ms: 3 }, T),
    line(3, 'Task.start', { activeProcessAtStart: SECRET, screenSource: 'window', historyMessages: 4 }, T),
    JSON.stringify({ ts: at(2), level: 'WARN', component: 'PsHost', msg: `ps-host said ${SECRET}`, task_id: T }),
    line(2, 'Turn.error', { step: 3, error: 'timeout', request_id: 'rid-2' }, T),
  ].join('\n');

  it('leaves no trace of the planted text in the stripped log or the auto bundle', () => {
    const out = stripFreeText(planted);
    for (const bit of ['Jane', 'resume', 'Acme', 'example.com', 'x.test', 'C:/', 'at f']) expect(out).not.toContain(bit);
    expect(out).toContain('"request_id":"rid-1"');
    expect(out).toContain('"elapsed_ms":7');
    expect(out).toContain('"error":"timeout"'); // a code survives
    const { bundle } = assembleBundle({
      summaryJson: JSON.stringify(buildSummary(planted, STATE, NOW, true)), systemJson: '{}', taskId: T,
      taskSlice: stripFreeText(planted), logContent: out, boot: '', crashDumps: [],
    }, NOW, (x) => x);
    expect(bundle).not.toContain('Jane');
    expect(bundle).not.toContain('resume');
  });

  it('keeps only code-shaped strings in the auto summary (step errors, foreground, ids)', () => {
    const s = buildSummary(planted, STATE, NOW, true);
    const json = JSON.stringify(s);
    for (const bit of ['Jane', 'resume', 'Acme', 'example.com']) expect(json).not.toContain(bit);
    const steps = s.last_task!.steps;
    expect(steps.find((x) => x.request_id === 'rid-2')!.error).toBe('timeout');
    expect(steps.find((x) => x.request_id === 'rid-1')!.error).toBeUndefined();
    expect(steps.find((x) => x.tool === 'read_file')!.error).toBeUndefined();
    expect(s.windows.foreground).toBeNull();
    expect(s.request_ids).toEqual(['rid-1', 'rid-2']);
  });

  it('a manual summary is unchanged: it still carries messages and error text', () => {
    const m = JSON.stringify(buildSummary(planted, STATE, NOW));
    expect(m).toContain('Jane Doe');
  });

  it('a crash line keeps its message, error class and code, and no free text', () => {
    const err = { name: 'TypeError', code: 'ERR_X', message: 'C:\\Users\\bob\\secret.txt not found', stack: 'TypeError: secret.txt\n at f' };
    const out = stripFreeText(JSON.stringify({ ts: at(1), level: 'ERROR', component: 'IPC', msg: 'handleUserMessage threw', data: err }));
    expect(JSON.parse(out)).toMatchObject({ msg: 'handleUserMessage threw' });
    expect(JSON.parse(out).data).toEqual({ name: 'TypeError', code: 'ERR_X' });
    expect(out).not.toContain('secret');
  });

  it('drops a name that is not an error\'s', () => {
    const out = stripFreeText(JSON.stringify({ ts: at(1), level: 'INFO', component: 'X', msg: 'x', data: { name: 'resume.docx', step: 1 } }));
    expect(JSON.parse(out).data).toEqual({ step: 1 });
  });

  it('drops a non-code message name but keeps the line shape', () => {
    const out = stripFreeText(JSON.stringify({ ts: at(1), level: 'INFO', component: 'X', msg: 'has spaces and text', data: { step: 1 } }));
    expect(JSON.parse(out)).toMatchObject({ msg: 'other', data: { step: 1 } });
  });
});

describe('payloads', () => {
  const common = { key: 'K', version: '0.24.19', logs: 'LOGS', manifest: { schema: 2 }, summary: buildSummary('', STATE, NOW) };
  const shot = 'data:image/jpeg;base64,/9j/AAAA';

  it('a user report is schema 2, kind user, with trying/happened and the Trying/Happened description', () => {
    const p = buildUserPayload({ ...common, input: { trying: ' open paint ', happened: 'nothing drew', screenshot: null } });
    expect(p).toMatchObject({ schema: 2, kind: 'user', trying: 'open paint', happened: 'nothing drew', key: 'K', logs: 'LOGS' });
    expect(String(p.description).startsWith('Trying: open paint\nHappened: nothing drew')).toBe(true);
    expect(p).not.toHaveProperty('screenshot');
  });

  it('attaches the screenshot only when one was captured (ticked), and only a JPEG data URL under the cap', () => {
    expect(buildUserPayload({ ...common, input: { trying: '', happened: 'broken thing', screenshot: shot } })).toHaveProperty('screenshot', shot);
    expect(buildUserPayload({ ...common, input: { trying: '', happened: 'broken thing', screenshot: 'data:image/png;base64,AA' } })).not.toHaveProperty('screenshot');
    expect(buildUserPayload({ ...common, input: { trying: '', happened: 'broken thing', screenshot: shot + 'A'.repeat(MAX_SCREENSHOT_CHARS) } })).not.toHaveProperty('screenshot');
  });

  it('says so when the ticked screenshot could not be taken', () => {
    expect(reportSent(200, true, null)).toBe('no-screenshot');
    expect(reportSent(200, true, shot)).toBe(true);
    expect(reportSent(200, false, null)).toBe(true);
    expect(reportSent(500, true, null)).toBe(false);
    const src = fs.readFileSync(path.join(__dirname, '../src/renderer/logs.html'), 'utf-8');
    expect(src).toContain("ok === 'no-screenshot'");
  });

  it('clips trying to 1000 and happened to 2000 chars', () => {
    const p = buildUserPayload({ ...common, input: { trying: 't'.repeat(1500), happened: 'h'.repeat(2500) } });
    expect((p.trying as string).length).toBe(1000);
    expect((p.happened as string).length).toBe(2000);
  });

  it('requires at least 5 characters of "what happened"', () => {
    expect(validateUserInput({ trying: 'x', happened: '    ab ' })).not.toBeNull();
    expect(validateUserInput({ trying: '', happened: 'abcde' })).toBeNull();
  });

  it('an automatic report carries no screenshot, trying or happened, and a fixed description', () => {
    const p = buildAutoPayload({ ...common, trigger: 'hang' });
    expect(p).toMatchObject({ schema: 2, kind: 'auto' });
    for (const k of ['screenshot', 'trying', 'happened']) expect(p).not.toHaveProperty(k);
    expect(String(p.description).startsWith('[auto] hang')).toBe(true);
  });
});

describe('scrubDeep', () => {
  it('scrubs every string inside the summary', () => {
    const s = scrubDeep({ a: ['mail x@y.com'], b: { c: 'key CLIPPY-ABCD-EFGH-JKLM', n: 3 } }, scrubPII);
    expect(JSON.stringify(s)).not.toContain('x@y.com');
    expect(JSON.stringify(s)).not.toContain('ABCD-EFGH');
    expect(s.b.n).toBe(3);
  });
});

describe('automatic report caps', () => {
  it('allows the first, then blocks inside 10 minutes', () => {
    expect(autoReportAllowed([], NOW)).toEqual({ ok: true });
    expect(autoReportAllowed([NOW - 5 * 60_000], NOW)).toEqual({ ok: false, reason: 'gap' });
    expect(autoReportAllowed([NOW - AUTO_MIN_GAP_MS - 1], NOW)).toEqual({ ok: true });
  });

  it('allows 3 per 24 hours, then blocks until the oldest ages out', () => {
    const h = 3_600_000;
    const three = [NOW - 5 * h, NOW - 3 * h, NOW - 1 * h];
    expect(three.length).toBe(AUTO_MAX_PER_DAY);
    expect(autoReportAllowed(three, NOW)).toEqual({ ok: false, reason: 'daily' });
    expect(autoReportAllowed([NOW - 25 * h, ...three.slice(1)], NOW)).toEqual({ ok: true });
    expect(recentSends([NOW - 25 * h, NOW - h], NOW)).toEqual([NOW - h]);
  });

  it('reports our faults, not a cancel, an offline PC, a cap or a rejected key', () => {
    for (const e of ['ai_error', 'timeout', 'parse_error', 'service_unavailable']) expect(isReportableTurnError(e)).toBe(true);
    for (const e of ['cancelled', 'network', 'unreachable', 'limit_reached', 'invalid_key', 'subscription_inactive', undefined]) expect(isReportableTurnError(e)).toBe(false);
  });
});

describe('task watchdog', () => {
  afterEach(() => { vi.useRealTimers(); });

  function run(opts: { waiting?: () => boolean } = {}) {
    let now = 0;
    let last = 0;
    let tick: () => void = () => {};
    const onHang = vi.fn();
    const stop = startTaskWatchdog({
      lastActivity: () => last, waitingOnUser: opts.waiting ?? (() => false), onHang,
      now: () => now, setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {},
    });
    return { onHang, stop, tick: () => tick(), at: (n: number) => { now = n; }, activity: (n: number) => { last = n; } };
  }

  it('fires once after 120 s with no activity', () => {
    const w = run();
    w.at(119_000); w.tick();
    expect(w.onHang).not.toHaveBeenCalled();
    w.at(120_000); w.tick(); w.tick();
    expect(w.onHang).toHaveBeenCalledTimes(1);
  });

  it('activity resets the clock', () => {
    const w = run();
    w.at(100_000); w.activity(100_000);
    w.at(200_000); w.tick();
    expect(w.onHang).not.toHaveBeenCalled();
    w.at(220_000); w.tick();
    expect(w.onHang).toHaveBeenCalledTimes(1);
  });

  it('does not fire while an approval card waits on the user, or after stop()', () => {
    const w = run({ waiting: () => true });
    w.at(500_000); w.tick();
    expect(w.onHang).not.toHaveBeenCalled();
    const x = run();
    x.stop(); x.at(500_000); x.tick();
    expect(x.onHang).not.toHaveBeenCalled();
  });

  it('a tool heartbeat ticks while it runs and stops after', async () => {
    vi.useFakeTimers();
    const touch = vi.fn();
    const p = withHeartbeat(touch, () => new Promise<string>((r) => setTimeout(() => r('ok'), 95_000)));
    await vi.advanceTimersByTimeAsync(95_000);
    expect(await p).toBe('ok');
    expect(touch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(touch).toHaveBeenCalledTimes(3);
  });

  // 0.24.23: a hands call may hold the takeover grace for 75 s (cold start 45 s + the action 30 s).
  it('a 75 s hands call late in an idle stretch is not a hang', async () => {
    vi.useFakeTimers();
    let last = Date.now();
    const onHang = vi.fn();
    const stop = startTaskWatchdog({ lastActivity: () => last, waitingOnUser: () => false, onHang });
    await vi.advanceTimersByTimeAsync(60_000); // the model call before the tool logged nothing
    const p = withHeartbeat(() => { last = Date.now(); }, () => new Promise<void>((r) => setTimeout(r, 75_000)));
    await vi.advanceTimersByTimeAsync(75_000);
    await p;
    expect(onHang).not.toHaveBeenCalled();
    stop();
  });

  // Background lines inherit the running task's id: they must not count.
  it('a hung task still fires at 120 s while proactive gate lines keep logging', async () => {
    vi.useFakeTimers();
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const brain = createLogger('Brain');
    const follow = createLogger('WindowFollow');
    setCurrentTaskId('hung-task');
    brain.info('Task.start', {});
    const started = Date.now();
    const onHang = vi.fn();
    const stop = startTaskWatchdog({ lastActivity: () => Math.max(started, getLastTaskActivityAt()), waitingOnUser: () => false, onHang });
    const noise = setInterval(() => {
      brain.info('Proactive.tick', { gate: 'task_in_flight' });
      follow.info('WindowFollow.move', {});
    }, 5_000);
    await vi.advanceTimersByTimeAsync(110_000);
    expect(onHang).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onHang).toHaveBeenCalledTimes(1);
    clearInterval(noise);
    stop();
    setCurrentTaskId(undefined);
    out.mockRestore();
  });

  it('task, turn and tool lines are a sign of life', () => {
    vi.useFakeTimers();
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    setCurrentTaskId('live-task');
    for (const msg of ['User.message', 'Task.start', 'Turn.ok', 'Turn retry', 'Turn: server unreachable', 'Tool.call', 'Approval.resolved', 'Hands.call']) {
      vi.advanceTimersByTime(1000);
      createLogger('Brain').info(msg);
      expect(getLastTaskActivityAt(), msg).toBe(Date.now());
    }
    setCurrentTaskId(undefined);
    out.mockRestore();
  });
});

describe('request id', () => {
  it('is a uuid v4, new each call, and tags a reply', () => {
    const a = newRequestId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newRequestId()).not.toBe(a);
    expect(withRequestId({ error: 'timeout' }, a)).toEqual({ error: 'timeout', request_id: a });
    expect(REQUEST_ID_HEADER).toBe('X-Clippy-Request-Id');
  });

  it('brain.ts sends the header on /v1/turn and logs request_id on Turn.ok and Turn.error', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/main/brain.ts'), 'utf-8');
    expect(src).toMatch(/req\.setHeader\(REQUEST_ID_HEADER, requestId\)/);
    expect(src).toMatch(/resolveTurn\(withRequestId\(r, requestId\)\)/);
    expect(src).toMatch(/log\.info\('Turn\.error', \{[^}]*request_id: resp\.request_id/);
    expect(src).toMatch(/log\.info\('Turn\.ok', \{[^}]*request_id: okResp\.request_id/s);
  });
});

describe('report-logs only from the Logs window', () => {
  const logs = { webContents: { id: 1 } };
  it('senderIsWindow accepts only the Logs window\'s own page', () => {
    expect(senderIsWindow({ sender: logs.webContents }, logs)).toBe(true);
    expect(senderIsWindow({ sender: { id: 2 } }, logs)).toBe(false);
    expect(senderIsWindow({ sender: logs.webContents }, null)).toBe(false);
  });
  it('ipc.ts gates the handler on getLogWindow() before doing anything', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/main/ipc.ts'), 'utf-8');
    const h = src.slice(src.indexOf("ipcMain.handle('report-logs'"));
    const gate = h.indexOf('senderIsWindow(event, getLogWindow())');
    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThan(h.indexOf('captureScreenshot('));
    expect(h.slice(gate, gate + 200)).toContain('return false');
  });
});

describe('a released task never acts again', () => {
  // The loop shape of handleUserMessage: a checkpoint before each turn, before each tool, after each await, before speaking.
  async function runTask(token: ReturnType<TaskSlot['begin']>, tools: Array<() => Promise<void>>, fx: { tool: () => void; speak: () => void; history: () => void }) {
    try {
      for (const t of tools) {
        assertLive(token);
        fx.tool();
        await t();
        assertLive(token);
      }
      assertLive(token);
      fx.speak();
      fx.history();
    } catch (e) {
      if (e instanceof TaskSuperseded) return 'superseded';
      throw e;
    }
    return 'done';
  }

  it('does not call another tool, speak or push history after being released while a new task runs', async () => {
    const slot = new TaskSlot();
    const fx = { tool: vi.fn(), speak: vi.fn(), history: vi.fn() };
    let unstick: () => void = () => {};
    const stuck = new Promise<void>((r) => { unstick = r; });
    const old = slot.begin('old', () => () => {});
    const oldRun = runTask(old, [() => stuck, async () => {}], fx);
    await Promise.resolve();
    expect(fx.tool).toHaveBeenCalledTimes(1);

    expect(slot.release('old')).toBe(true); // forced release (onTaskHung)
    slot.begin('new', () => () => {});      // the next message starts a task (cancelRequested would be reset here)
    unstick();                              // the old, stuck await finally resolves
    expect(await oldRun).toBe('superseded');
    expect(fx.tool).toHaveBeenCalledTimes(1);
    expect(fx.speak).not.toHaveBeenCalled();
    expect(fx.history).not.toHaveBeenCalled();
  });

  it('beginning a new task also cancels a task that was never released', () => {
    const slot = new TaskSlot();
    const a = slot.begin('a', () => () => {});
    slot.begin('b', () => () => {});
    expect(() => assertLive(a)).toThrow(TaskSuperseded);
  });

  it('the old task\'s finally leaves the new task\'s slot, running id and hang watch intact', () => {
    const slot = new TaskSlot();
    const stopOld = vi.fn();
    const stopNew = vi.fn();
    slot.begin('old', () => stopOld);
    expect(slot.release('old')).toBe(true);
    expect(stopOld).toHaveBeenCalledTimes(1);
    const fresh = slot.begin('new', () => stopNew);

    expect(slot.finish('old')).toBe(false); // old finally{}: not the owner, tears nothing down
    expect(slot.release('old')).toBe(false);
    expect(slot.runningTaskId).toBe('new');
    expect(stopNew).not.toHaveBeenCalled();
    expect(() => assertLive(fresh)).not.toThrow();

    expect(slot.finish('new')).toBe(true);
    expect(stopNew).toHaveBeenCalledTimes(1);
    expect(slot.runningTaskId).toBeNull();
  });

  it('brain.ts has the checkpoints and only tears down shared state for the owning task', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/main/brain.ts'), 'utf-8');
    expect((src.match(/assertLive\(taskToken\)/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(src).toMatch(/if \(this\.taskSlot\.finish\(task_id\)\) await this\.teardownTask\(text\)/);
    expect(src).toMatch(/err instanceof TaskSuperseded\) \{ log\.info\('Task\.superseded'/);
    expect(src).toMatch(/if \(err instanceof TaskSuperseded\) throw err;/);
  });
});
