import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({ screen: {} }));
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  serializeErr: (e: unknown) => e,
}));

import { pointAfter } from '../src/main/task-cursor';
import { makeReceipt } from '../src/main/receipt';

// Result strings as clawdcursor 2.5 writes them (smart-tools: smart_click, a11y: invoke_element).
const OCR = 'Clicked "Send" via OCR (matched "Send" at 812,640)';
const OCR_DPI = 'Clicked "Send" via OCR (matched "Send" at 1218,960 — DPI-corrected from physical 1624,1280)';
const BOUNDS = 'Clicked "Save" via a11y bounds (coordinate fallback at 400,300)';
const A11Y = 'Clicked [Button] "Send" via UI Automation (invoke_element)';
const INVOKED = 'Invoked [Button] "Send" via a11y.';

describe('pointAfter reads clawdcursor result text', () => {
  it('smart_click via OCR and via a11y bounds', () => {
    expect(pointAfter('smart_click', { text: OCR })).toEqual({ x: 812, y: 640 });
    expect(pointAfter('smart_click', { text: BOUNDS })).toEqual({ x: 400, y: 300 });
  });

  it('takes the corrected click point, not the physical one', () => {
    expect(pointAfter('smart_click', { text: OCR_DPI })).toEqual({ x: 1218, y: 960 });
  });

  it('is not fooled by text of the matched label', () => {
    expect(pointAfter('smart_click', { text: 'Clicked "Meet at 5,6" via OCR (matched "Meet at 5,6" at 300,400)' })).toEqual({ x: 300, y: 400 });
  });

  it('invoke_element too, when its text names a point', () => {
    expect(pointAfter('invoke_element', { text: 'Clicked "Send" via OCR (matched "Send" at 70,80)' })).toEqual({ x: 70, y: 80 });
  });

  it('a press by accessibility name names no point: he stays where he is', () => {
    expect(pointAfter('smart_click', { text: A11Y })).toBeNull();
    expect(pointAfter('invoke_element', { text: INVOKED })).toBeNull();
  });

  it('an error result gives no point', () => {
    expect(pointAfter('smart_click', { text: '(error:CLAWD_FAILED) {"error":"no_clickable_target","tried":["ocr at 5,5"]}' })).toBeNull();
    expect(pointAfter('invoke_element', { text: '(error:HANDS_UNAVAILABLE) My hands aren\'t responding right now.' })).toBeNull();
  });

  it('works with the receipt handsCall attaches (no bounds in it)', () => {
    const receipt = makeReceipt('smart_click', 'unverified', true, { target: 'Send' }, 'clawdcursor');
    expect(pointAfter('smart_click', { text: OCR, receipt })).toEqual({ x: 812, y: 640 });
    const failed = makeReceipt('smart_click', 'error', false, { target: 'Send' }, 'clawdcursor');
    expect(pointAfter('smart_click', { text: OCR, receipt: failed })).toBeNull();
  });

  it('other tools never read text (smart_type, read_screen)', () => {
    expect(pointAfter('smart_type', { text: OCR })).toBeNull();
    expect(pointAfter('read_screen', { text: OCR })).toBeNull();
  });

  it('the in-process receipt route is unchanged', () => {
    const receipt = makeReceipt('smart_click', 'unverified', true, { bounds: { x: 100, y: 200, width: 40, height: 20 } }, 'uia');
    expect(pointAfter('smart_click', { text: 'x', receipt })).toEqual({ x: 120, y: 210 });
  });
});

describe('pointAfter reads invoke_element coordinate fallbacks', () => {
  it('"via coordinate fallback (x,y)" and "after error (x,y)"', () => {
    expect(pointAfter('invoke_element', { text: 'Invoked "Save" via coordinate fallback (400,300)' })).toEqual({ x: 400, y: 300 });
    expect(pointAfter('invoke_element', { text: 'Invoked "Save" via coordinate fallback after error (12,34)' })).toEqual({ x: 12, y: 34 });
  });
});
