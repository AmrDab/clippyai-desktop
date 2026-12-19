import { describe, it, expect } from 'vitest';
import { classifyRisk, governedView, GOVERNED_TOOLS } from '../src/main/governor';

const risk = (tool: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) => classifyRisk({ tool, args, ...extra });

describe('invoke_element is governed like smart_click', () => {
  it('is a governed tool', () => {
    expect(GOVERNED_TOOLS.has('invoke_element')).toBe(true);
  });

  it.each([
    ['Send', 'destructive_send'],
    ['Delete', 'destructive_file'],
    ['Place order', 'destructive_purchase'],
  ])('a click on "%s" is %s, the same as smart_click', (name, cls) => {
    const viaInvoke = risk('invoke_element', { name });
    const viaSmart = risk('smart_click', { target: name });
    expect(viaInvoke?.class).toBe(cls);
    expect(viaInvoke).toEqual(viaSmart);
    expect(risk('invoke_element', { name, action: 'click' })).toEqual(viaSmart);
  });

  it('an automationId stands in for a missing name', () => {
    expect(risk('invoke_element', { automationId: 'Delete' })?.class).toBe('destructive_file');
  });

  it('a benign click is not risky', () => {
    expect(risk('invoke_element', { name: 'Save draft' })).toBeNull();
    expect(risk('invoke_element', { name: 'Order history' })).toBeNull();
  });

  it('smart_click judges the "name" alias too (clawdcursor accepts it)', () => {
    expect(risk('smart_click', { name: 'Send' })?.class).toBe('destructive_send');
  });
});

describe('invoke_element set-value is judged as typing', () => {
  it('typing into a credential field is risky, like smart_type', () => {
    const v = risk('invoke_element', { name: 'Password', action: 'set-value', value: 'hunter2' });
    expect(v?.class).toBe('destructive_send');
    expect(v).toEqual(risk('smart_type', { target: 'Password', text: 'hunter2' }));
  });

  it('plain text into a plain field is not risky', () => {
    expect(risk('invoke_element', { name: 'Subject', action: 'set-value', value: 'Lunch?' })).toBeNull();
  });

  it('a value with a newline into a terminal submits the line (destructive_exec)', () => {
    const v = risk('invoke_element', { name: 'Terminal', action: 'set-value', value: 'rm -rf x\n' }, { process: 'WindowsTerminal', context: 'PowerShell' });
    expect(v?.class).toBe('destructive_exec');
    expect(v?.family).toBe('terminal');
    // without a newline nothing runs
    expect(risk('invoke_element', { name: 'Terminal', action: 'set-value', value: 'dir' }, { process: 'WindowsTerminal', context: 'PowerShell' })).toBeNull();
  });

  it('set-value is judged as typing into the field, not as pressing a button', () => {
    expect(risk('invoke_element', { name: 'Send', action: 'set-value', value: 'hello' })?.class).toBe('destructive_send'); // field named Send: same as smart_type target
    expect(governedView('invoke_element', { name: 'Send', action: 'set-value', value: 'x' })).toEqual({ tool: 'smart_type', args: { target: 'Send', text: 'x' } });
  });
});

describe('the other invoke_element actions are not risky', () => {
  it.each(['get-value', 'focus', 'expand', 'collapse'])('%s', (action) => {
    expect(governedView('invoke_element', { name: 'Delete', action })).toBeNull();
    expect(risk('invoke_element', { name: 'Delete', action })).toBeNull();
  });
});

describe('invoke_element fails closed', () => {
  it.each(['Click ', 'CLICK', 'toggle', 'invoke', 'select', ''])('action "%s" is judged as a click', (action) => {
    expect(risk('invoke_element', { name: 'Delete', action })?.class).toBe('destructive_file');
  });

  it('a risky automationId is judged even beside a harmless name', () => {
    expect(risk('invoke_element', { name: 'OK', automationId: 'Send' })?.class).toBe('destructive_send');
  });

  it('read-only actions are recognised after trimming and case', () => {
    expect(governedView('invoke_element', { name: 'Delete', action: ' Get-Value ' })).toBeNull();
  });
});

describe('invoke_element identifiers are judged one by one', () => {
  it('a harmless or excluded name cannot hide a risky automationId', () => {
    expect(risk('invoke_element', { name: "Don't send", automationId: 'Send' })?.class).toBe('destructive_send');
  });
});
