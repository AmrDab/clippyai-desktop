/** The memory file lives in Documents/Clippy and carries over the old MEMORY.md. */
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const h = vi.hoisted(() => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clippy-memfile-'));
  return { userData: path.join(root, 'userData'), documents: path.join(root, 'Documents') };
});
vi.mock('electron', () => ({ app: { getPath: (n: string) => (n === 'documents' ? h.documents : h.userData), isPackaged: false } }));
vi.mock('../src/main/memory-recall', () => ({
  indexMemoryBestEffort: () => {}, reindexAll: async () => {}, needsMigration: () => false, clearMigrationFlag: () => {},
  indexSize: () => 0, recallSupported: () => false, shouldReindex: () => false, recallTopK: async () => [], renderRecallBlock: () => '',
}));

import { ensureMemoryFile, appendMemory, getMemoryFacts, loadProfileBundle } from '../src/main/profile';

describe('memory file', () => {
  it('is created in Documents/Clippy, carrying over facts from the old MEMORY.md (not its template examples)', () => {
    fs.mkdirSync(path.join(h.userData, 'profile'), { recursive: true });
    fs.writeFileSync(path.join(h.userData, 'profile', 'MEMORY.md'), '# MEMORY.md\n<!--\n- example only\n-->\n- Prefers Apple Mail _(2026-05-24)_\n');
    const p = ensureMemoryFile();
    expect(p).toBe(path.join(h.documents, 'Clippy', 'Clippy memory.md'));
    const body = fs.readFileSync(p, 'utf-8');
    expect(body).toContain("# Clippy's memory");
    expect(body).toContain('- Prefers Apple Mail');
    expect(body).not.toContain('example only');
  });

  it('remember appends a dated line there, and the bundle sends it to the model', async () => {
    appendMemory("Amr's dog is called Biscuit.");
    expect(getMemoryFacts()).toEqual(['Prefers Apple Mail', "Amr's dog is called Biscuit."]);
    expect(fs.readFileSync(ensureMemoryFile(), 'utf-8')).toMatch(/- Amr's dog is called Biscuit\. _\(\d{4}-\d{2}-\d{2}\)_\n$/);
    const bundle = await loadProfileBundle({ userText: 'what is my dog called?' });
    expect(bundle).toContain('=== MEMORY.md ===');
    expect(bundle).toContain('Biscuit');
  });
});
