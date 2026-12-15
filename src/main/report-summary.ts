/**
 * The `summary` object of a bug report (Reports v2 §2) and the free-text
 * stripping for automatic reports (§5). Pure: it is fed the log text and an
 * app-state snapshot, so it never touches Electron and can be unit-tested.
 * The caller scrubs the result with scrubPII.
 */

export interface AppState {
  app: { version: string; platform: string; os_release: string; locale: string };
  /** Plain settings only: never a key, token or license. */
  settings: Record<string, unknown>;
  windows: {
    displays: Array<{ id: number; bounds: Rect; workArea: Rect; scale: number; primary: boolean }>;
    clippy: { bounds: Rect | null; visible: boolean; alwaysOnTop: boolean; mode: 'awake' | 'sleep' } | null;
  };
}

export interface Rect { x: number; y: number; width: number; height: number }

export interface TaskStep {
  ts: string;
  kind: 'turn' | 'tool';
  request_id?: string;
  provider?: string;
  model?: string;
  finish_reason?: string;
  tool?: string;
  ok?: boolean;
  ms?: number;
  error?: string;
}

export interface ReportSummary {
  generated_at: string;
  app: AppState['app'];
  plan: { plan: string | null; tokens_remaining: number | null; basic: boolean } | null;
  settings: AppState['settings'];
  windows: AppState['windows'] & { foreground: { title: string | null; process: string; bounds: Rect | null } | null };
  conversation?: Array<{ ts: string; role: 'user' | 'clippy'; trigger?: string; text: string }>;
  last_task: {
    task_id: string;
    request?: string;
    outcome: string;
    steps: TaskStep[];
    final_text?: string;
  } | null;
  request_ids: string[];
}

interface LogLine {
  ts: string;
  msg: string;
  task_id?: string;
  data?: Record<string, unknown>;
}

const MAX_CONVERSATION = 20;
const MAX_STEPS = 60;

function parseLines(content: string): LogLine[] {
  const out: LogLine[] = [];
  for (const raw of content.split('\n')) {
    if (!raw.startsWith('{')) continue;
    try {
      const o = JSON.parse(raw);
      if (o && typeof o.ts === 'string' && typeof o.msg === 'string') {
        out.push({ ts: o.ts, msg: o.msg, task_id: typeof o.task_id === 'string' ? o.task_id : undefined, data: o.data && typeof o.data === 'object' ? o.data : undefined });
      }
    } catch { /* not a JSON line */ }
  }
  return out;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** How a task ended, from its Task.end line (`no_end` = the line never came: the #58 hang). */
export function taskOutcome(end: LogLine | undefined): string {
  if (!end) return 'no_end';
  const reason = str(end.data?.abortReason);
  if (reason === 'user_stop') return 'stopped';
  if (reason === 'hung') return 'hung';
  if (reason) return reason === 'task_failed_sentinel' ? 'failed' : reason;
  return end.data?.taskCompleted === false ? 'failed' : 'done';
}

function buildLastTask(lines: LogLine[]): ReportSummary['last_task'] {
  let taskId: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].task_id) { taskId = lines[i].task_id; break; }
  }
  if (!taskId) return null;
  const mine = lines.filter((l) => l.task_id === taskId);
  const steps: TaskStep[] = [];
  let request: string | undefined;
  let end: LogLine | undefined;
  for (const l of mine) {
    const d = l.data ?? {};
    switch (l.msg) {
      case 'User.message': request = str(d.text) ?? request; break;
      case 'Turn.ok':
        steps.push({ ts: l.ts, kind: 'turn', request_id: str(d.request_id), provider: str(d.provider), model: str(d.model), finish_reason: str(d.finish_reason), ms: num(d.elapsed_ms) });
        break;
      case 'Turn.error':
        steps.push({ ts: l.ts, kind: 'turn', request_id: str(d.request_id), ok: false, error: str(d.error), ms: num(d.elapsed_ms) });
        break;
      case 'Tool.result': {
        const out = str(d.output) ?? '';
        steps.push({ ts: l.ts, kind: 'tool', tool: str(d.tool), ok: !/^\(error:|^error\b/i.test(out), ms: num(d.elapsed_ms) });
        break;
      }
      case 'Tool.error':
        steps.push({ ts: l.ts, kind: 'tool', tool: str(d.tool), ok: false, ms: num(d.elapsed_ms), error: str(d.error) });
        break;
      case 'Task.end': end = l; break;
      default: break;
    }
  }
  return {
    task_id: taskId,
    request,
    outcome: taskOutcome(end),
    steps: steps.slice(-MAX_STEPS),
    final_text: str(end?.data?.finalText),
  };
}

function buildConversation(lines: LogLine[]): NonNullable<ReportSummary['conversation']> {
  const conv: NonNullable<ReportSummary['conversation']> = [];
  for (const l of lines) {
    const text = str(l.data?.text);
    if (!text) continue;
    if (l.msg === 'User.message') conv.push({ ts: l.ts, role: 'user', text });
    else if (l.msg === 'Clippy.say') conv.push({ ts: l.ts, role: 'clippy', trigger: str(l.data?.trigger), text });
  }
  return conv.slice(-MAX_CONVERSATION);
}

function buildPlan(lines: LogLine[]): ReportSummary['plan'] {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].msg !== 'Turn.ok') continue;
    const d = lines[i].data ?? {};
    const remaining = num(d.tokens_remaining) ?? null;
    const plan = str(d.plan) ?? null;
    // Basic chat = a free account that has used its monthly tokens.
    return { plan, tokens_remaining: remaining, basic: remaining !== null && remaining <= 0 && (plan === null || plan === 'free') };
  }
  return null;
}

/** The foreground app only if a recent Task.start already named it: no probe at report time. */
function buildForeground(lines: LogLine[]): { title: string | null; process: string; bounds: Rect | null } | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].msg !== 'Task.start') continue;
    const p = str(lines[i].data?.activeProcessAtStart);
    return p ? { title: null, process: p, bounds: null } : null;
  }
  return null;
}

export function buildSummary(content: string, state: AppState, nowMs: number, auto = false): ReportSummary {
  const lines = parseLines(content);
  const lastTask = buildLastTask(lines);
  if (auto && lastTask) { delete lastTask.request; delete lastTask.final_text; }
  const summary: ReportSummary = {
    generated_at: new Date(nowMs).toISOString(),
    app: state.app,
    plan: buildPlan(lines),
    settings: state.settings,
    windows: { ...state.windows, foreground: buildForeground(lines) },
    last_task: lastTask,
    request_ids: (lastTask?.steps ?? []).map((s) => s.request_id).filter((id): id is string => !!id),
  };
  if (!auto) summary.conversation = buildConversation(lines);
  return summary;
}

// ── Automatic reports: no free text (§5) ────────────────────────────

// Keys whose values can carry what the user said, what Clippy said, or what was on screen.
const FREE_TEXT_KEYS = new Set([
  'text', 'finalText', 'text_preview', 'description', 'output', 'args',
  'newMessage', 'rawPreview', 'claimed', 'preview', 'message_text', 'prompt',
]);

function stripValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripValue);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (FREE_TEXT_KEYS.has(k)) continue;
      out[k] = stripValue(val);
    }
    return out;
  }
  return v;
}

/** The log with every free-text field removed. Lines that are not JSON are dropped: nothing says what they hold. */
export function stripFreeText(content: string): string {
  const out: string[] = [];
  for (const raw of content.split('\n')) {
    if (!raw.startsWith('{')) continue;
    try { out.push(JSON.stringify(stripValue(JSON.parse(raw)))); } catch { /* drop */ }
  }
  return out.join('\n');
}

/** `scrub` applied to every string in the summary (the copy sent as JSON is scrubbed like the log). */
export function scrubDeep<T>(value: T, scrub: (s: string) => string): T {
  if (typeof value === 'string') return scrub(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, scrub)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrubDeep(v, scrub);
    return out as T;
  }
  return value;
}
