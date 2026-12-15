/**
 * Support bundle assembly for the "Report issue" flow.
 *
 * v0.11.28 — replaces the old single-string log upload.
 * Reports v2 — section order (assembleBundle in bundle-trim.ts):
 *   1) Summary — conversation, last task, plan, settings, windows
 *   2) System fingerprint (OS, version, monitors, DPI, electron version)
 *   3) Task slice — last user request's log lines, isolated by task_id
 *   4) clippy.log, last 30 minutes in full
 *   5) clippy.log, older lines (the oldest are trimmed first)
 *   6) Boot log (last 4KB) — pre-whenReady crash diagnostics
 *   7) Crash dump filenames (not the dumps themselves)
 *
 * All sections are PII-scrubbed before assembly. Output is capped to
 * 400000 chars (the /report KV limit); only old log lines give way.
 */
import { app, screen } from 'electron';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { scrubPII } from './logger';
import { assembleBundle } from './bundle-trim';
import { stripFreeText, type ReportSummary } from './report-summary';

const BOOT_LOG_TAIL = 4000;
const TASK_SLICE_MAX_LINES = 400;

interface SystemInfo {
  app_version: string;
  electron_version: string;
  node_version: string;
  os_platform: string;
  os_release: string;
  os_arch: string;
  total_mem_gb: number;
  cpu_count: number;
  display_count: number;
  primary_display: { width: number; height: number; scale: number } | null;
}

function collectSystemInfo(): SystemInfo {
  let primary: SystemInfo['primary_display'] = null;
  let displayCount = 0;
  try {
    const displays = screen.getAllDisplays();
    displayCount = displays.length;
    const p = screen.getPrimaryDisplay();
    primary = {
      width: p.size.width,
      height: p.size.height,
      scale: p.scaleFactor,
    };
  } catch { /* screen API unavailable pre-ready, fine */ }

  return {
    app_version: app.getVersion(),
    electron_version: process.versions.electron || 'unknown',
    node_version: process.versions.node || 'unknown',
    os_platform: process.platform,
    os_release: os.release(),
    os_arch: process.arch,
    total_mem_gb: Math.round(os.totalmem() / 1024 / 1024 / 1024 * 10) / 10,
    cpu_count: os.cpus().length,
    display_count: displayCount,
    primary_display: primary,
  };
}

function readBootLog(): string {
  try {
    const p = path.join(app.getPath('appData'), 'ClippyAI', 'boot.log');
    if (!fs.existsSync(p)) return '';
    return fs.readFileSync(p, 'utf-8').slice(-BOOT_LOG_TAIL);
  } catch { return ''; }
}

function listCrashDumps(): string[] {
  try {
    const dir = app.getPath('crashDumps');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith('.dmp')).slice(-5);
  } catch { return []; }
}

/**
 * Pull the lines belonging to the most recent task_id from the log content.
 * Each line is JSONL with an optional `task_id` field. Taking the last
 * non-empty task_id and grabbing its lines isolates the failing turn for
 * the engineer reviewing the bundle. Reports v2: the NEWEST 400 lines of
 * that task are kept (it used to be the first 200).
 */
function extractLastTaskSlice(content: string): { task_id: string | null; slice: string } {
  const lines = content.split('\n');
  // Walk backwards to find the most recent task_id
  let lastTaskId: string | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (typeof obj.task_id === 'string' && obj.task_id) {
        lastTaskId = obj.task_id;
        break;
      }
    } catch { /* skip non-JSON lines */ }
  }
  if (!lastTaskId) return { task_id: null, slice: '(no task_id seen — older log format or no recent task)' };

  const sliceLines: string[] = [];
  for (const line of lines) {
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.task_id === lastTaskId) sliceLines.push(line);
    } catch { /* skip non-JSON */ }
  }
  return { task_id: lastTaskId, slice: sliceLines.slice(-TASK_SLICE_MAX_LINES).join('\n') };
}

/**
 * @param content  the raw clippy.log text
 * @param summary  the Reports v2 summary object (leave out for a bare bundle)
 * @param auto     automatic report: every free-text field is stripped from the log first
 */
export function buildBundle(
  content: string,
  summary?: ReportSummary,
  auto = false,
): { logs: string; manifest: Record<string, unknown> } {
  const sys = collectSystemInfo();
  // The boot.log tail is free-form text: an automatic report does not carry it.
  const boot = auto ? '' : readBootLog();
  const dumps = listCrashDumps();
  const log = auto ? stripFreeText(content) : content;
  const { task_id, slice } = extractLastTaskSlice(log);

  const { bundle, trimmedOlderChars } = assembleBundle({
    summaryJson: summary ? JSON.stringify(summary, null, 2) : '(none)',
    systemJson: JSON.stringify(sys, null, 2),
    taskId: task_id,
    taskSlice: slice,
    logContent: log,
    boot,
    crashDumps: dumps,
  }, Date.now(), scrubPII);

  const manifest: Record<string, unknown> = {
    schema: 2,
    schema_version: 1,
    created_at: new Date().toISOString(),
    app_version: sys.app_version,
    last_task_id: task_id,
    has_boot_log: !!boot,
    crash_dump_count: dumps.length,
    bundle_chars: bundle.length,
    trimmed_older_chars: trimmedOlderChars,
  };

  return { logs: bundle, manifest };
}
