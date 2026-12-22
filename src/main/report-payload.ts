/**
 * The JSON bodies POSTed to /report (Reports v2 §1, §4, §5). Pure so the
 * rules (screenshot only when ticked, no free text in an automatic report)
 * can be tested without a network or Electron.
 */
import type { ReportSummary } from './report-summary';

export const MIN_HAPPENED_CHARS = 5;
export const MAX_TRYING_CHARS = 1000;
export const MAX_HAPPENED_CHARS = 2000;
export const MAX_SCREENSHOT_CHARS = 1_500_000;

export interface UserReportInput {
  trying: string;
  happened: string;
  /** The user ticked "Attach a screenshot": a JPEG data URL, else absent. */
  screenshot?: string | null;
}

export function validateUserInput(input: UserReportInput): string | null {
  if ((input.happened ?? '').trim().length < MIN_HAPPENED_CHARS) return 'Tell us what happened (at least a few words).';
  return null;
}

interface Common {
  key: string;
  version: string;
  logs: string;
  manifest: Record<string, unknown>;
  summary: ReportSummary;
}

export function buildUserPayload(c: Common & { input: UserReportInput }): Record<string, unknown> {
  const trying = (c.input.trying ?? '').trim().slice(0, MAX_TRYING_CHARS);
  const happened = (c.input.happened ?? '').trim().slice(0, MAX_HAPPENED_CHARS);
  const description = `Trying: ${trying}\nHappened: ${happened}\n\n[manifest] ${JSON.stringify(c.manifest)}`.slice(0, 4000);
  const body: Record<string, unknown> = {
    key: c.key,
    version: c.version,
    description,
    logs: c.logs,
    schema: 2,
    kind: 'user',
    trying,
    happened,
    summary: c.summary,
  };
  const shot = c.input.screenshot;
  if (shot && shot.startsWith('data:image/jpeg;base64,') && shot.length <= MAX_SCREENSHOT_CHARS) body.screenshot = shot;
  return body;
}

/** No screenshot, no trying/happened, and a fixed description: nothing the user wrote. */
export function buildAutoPayload(c: Common & { trigger: string }): Record<string, unknown> {
  return {
    key: c.key,
    version: c.version,
    description: `[auto] ${c.trigger}\n\n[manifest] ${JSON.stringify(c.manifest)}`.slice(0, 4000),
    logs: c.logs,
    schema: 2,
    kind: 'auto',
    summary: c.summary,
  };
}

/** What the dialog is told. 'no-screenshot': sent, but the ticked picture could not be taken. */
export function reportSent(status: number, wanted: boolean, screenshot: string | null): boolean | 'no-screenshot' {
  if (status < 200 || status >= 300) return false;
  return wanted && !screenshot ? 'no-screenshot' : true;
}
