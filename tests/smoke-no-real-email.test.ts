/** `npm run smoke` must never send mail: it runs the Outlook script with -DryRun. */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const read = (f: string) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');

describe('smoke test and the Outlook send script', () => {
  const ps1 = read('assets/scripts/com-outlook-send-email.ps1');
  const smoke = read('scripts/smoke.js');

  it('-DryRun returns before Send()', () => {
    expect(ps1).toContain('[switch]$DryRun');
    const block = ps1.slice(ps1.indexOf('if ($DryRun)'), ps1.indexOf('$mail.Send()'));
    expect(block).toContain('dryRun = $true');
    expect(block).toMatch(/\n\s+return\b/);
    expect(ps1.match(/\.Send\(\)\n/g)).toHaveLength(1);
  });

  it('every live run of a sending or booking script in smoke is a dry run', () => {
    const runs = smoke.match(/path\.join\(SCRIPTS, 'com-outlook-[\w-]+\.ps1'\),\n[^\]]*\]/g) ?? [];
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain("'-DryRun'");
    expect(smoke).toContain('parsed.ok === true && parsed.dryRun !== true');
  });
});
