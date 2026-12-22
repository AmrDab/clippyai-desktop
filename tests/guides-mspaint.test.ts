import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false } }));

import { getGuidePrompt } from '../src/main/guides';

describe('Paint guide', () => {
  it('tells the model a paste floats: commit it outside the selection, never with Esc', () => {
    for (const proc of ['mspaint', 'mspaint.exe']) {
      const prompt = getGuidePrompt(proc);
      expect(prompt).toContain('paste_image');
      expect(prompt).toContain('FLOATING selection');
      expect(prompt).toContain('OUTSIDE the selection');
      expect(prompt).toContain('NEVER press Esc');
    }
  });
});
