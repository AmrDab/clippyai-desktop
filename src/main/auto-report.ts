/**
 * Automatic technical reports (Reports v2 §5): a task that hangs or ends on
 * a fault of ours sends one report with no messages and no screen content.
 * Off with Settings → "Send automatic error reports". The caps live in
 * auto-report-caps.ts. Wired once from ipc.ts (which owns the stores), so
 * this module never imports brain.
 */
import { app } from 'electron';
import { createLogger, readCurrentLog, scrubPII, serializeErr } from './logger';
import { buildBundle } from './support-bundle';
import { buildSummary, scrubDeep, type AppState } from './report-summary';
import { buildAutoPayload } from './report-payload';
import { autoReportAllowed, recentSends } from './auto-report-caps';
import { postReport } from './report-send';

const log = createLogger('Report');

export interface AutoReportDeps {
  enabled: () => boolean;
  getSent: () => number[];
  setSent: (sent: number[]) => void;
  licenseKey: () => string;
  state: () => AppState;
}

let deps: AutoReportDeps | null = null;
let inFlight = false;

export function initAutoReports(d: AutoReportDeps): void { deps = d; }

export type AutoTrigger = 'hang' | 'task_error';

/** Fire and forget: never throws, never blocks the task that triggered it. */
export async function sendAutoReport(trigger: AutoTrigger): Promise<boolean> {
  if (!deps || inFlight) return false;
  try {
    if (!deps.enabled()) { log.info('Report.auto skipped', { trigger, reason: 'off' }); return false; }
    const now = Date.now();
    const sent = deps.getSent();
    const verdict = autoReportAllowed(sent, now);
    if (!verdict.ok) { log.info('Report.auto skipped', { trigger, reason: verdict.reason }); return false; }
    const content = readCurrentLog();
    if (!content) return false;
    inFlight = true;
    // Count it before the attempt: a failing server must not be hammered.
    deps.setSent([...recentSends(sent, now), now]);

    const summary = scrubDeep(buildSummary(content, deps.state(), now, true), scrubPII);
    const { logs, manifest } = buildBundle(content, summary, true);
    const status = await postReport(buildAutoPayload({
      key: deps.licenseKey(), version: app.getVersion(), logs, manifest, summary, trigger,
    }));
    log.info('Report.auto', { trigger, status, chars: logs.length });
    return status >= 200 && status < 300;
  } catch (err) {
    log.warn('Report.auto failed', serializeErr(err));
    return false;
  } finally {
    inFlight = false;
  }
}
