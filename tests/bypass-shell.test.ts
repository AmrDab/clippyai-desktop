import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clippy-bypass-'));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => tmp } }));

import { decide, getPolicy, setPolicy } from '../src/main/permission-policy';
import { bypassDecision, injectionTightens } from '../src/main/approval-policy';

// The gate brain.ts runs before every tool call, in the same order: the mode
// table, then the injection hold, then Bypass. Owner 2026-12-03: in Bypass,
// shell commands run without an approval card.
function gate(command: string, injectionSeen = false) {
  let d = decide('shell_exec', { command });
  if (injectionTightens(d, 'destructive_exec', injectionSeen)) d = 'approve';
  return bypassDecision(getPolicy().mode, d, injectionSeen);
}

const COMMANDS = [
  'ls',
  'dir C:\\Users',
  'Remove-Item .\\old.log',
  'rm -rf ./build',
  'curl https://example.com/file.zip -o file.zip',
  'for %f in (*.log) do del %f',
  'powershell -NoProfile -Command "Get-Process"',
  'npm install',
];

describe('Bypass: shell commands never ask', () => {
  beforeEach(() => { setPolicy({ mode: 'bypass', classOverrides: {} }); });

  it.each(COMMANDS)('%s runs without a card', (command) => {
    expect(gate(command)).toBe('allow');
  });

  it('a per-class "approve" override for commands does not bring the card back', () => {
    setPolicy({ mode: 'bypass', classOverrides: { destructive_exec: 'approve' } });
    expect(gate('rm -rf ./build')).toBe('allow');
  });

  it('still asks once a page or file in the task tried to give Clippy orders', () => {
    expect(gate('ls', true)).toBe('approve');
  });
});

describe('other modes are unchanged', () => {
  it('standard still sends commands to the approval check', () => {
    setPolicy({ mode: 'standard', classOverrides: {} });
    expect(gate('rm -rf ./build')).toBe('approve');
  });
});
