/** task-pointer.ts: the pointer swap and its crash safety, with fakes (no Win32 call, no file written). */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => 'C:\\userData', getAppPath: () => 'C:\\app' } }));
vi.mock('../src/main/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  serializeErr: (e: unknown) => e,
}));
vi.mock('../src/main/win-host', () => ({ psScript: vi.fn() }));

import { createTaskPointer, type TaskPointerDeps } from '../src/main/task-pointer';

const FILE = 'C:\\c\\clippy-blank.cur';

function setup(over: Partial<TaskPointerDeps> = {}, markerExists = false) {
  const order: string[] = [];
  const marker = { exists: markerExists };
  const deps: TaskPointerDeps = {
    platform: 'win32',
    markerPath: () => 'C:\\userData\\task-pointer-on',
    cursorFile: () => FILE,
    startWatchdog: vi.fn(() => { order.push('watchdog'); }),
    run: vi.fn(async (mode, f) => { order.push(`run:${mode}${mode === 'on' ? `:${f}` : ''}`); }),
    restoreSync: vi.fn(() => { order.push('restoreSync'); }),
    fs: {
      writeFileSync: () => { marker.exists = true; order.push('marker:write'); },
      unlinkSync: () => { if (!marker.exists) throw new Error('ENOENT'); marker.exists = false; order.push('marker:delete'); },
      existsSync: () => marker.exists,
    },
    log: { info: vi.fn() },
    ...over,
  };
  return { tp: createTaskPointer(deps), deps, order, marker };
}

beforeEach(() => { vi.clearAllMocks(); });

describe('task pointer', () => {
  it('on: the marker is written BEFORE the swap; off: restore, then the marker goes', async () => {
    const { tp, order } = setup();
    await tp.begin();
    expect(tp.isOn()).toBe(true);
    await tp.end();
    expect(tp.isOn()).toBe(false);
    expect(order).toEqual(['marker:write', 'watchdog', `run:on:${FILE}`, 'run:off', 'marker:delete']);
  });

  it('begin twice swaps once; end without begin does nothing', async () => {
    const { tp, deps } = setup();
    await tp.end();
    await tp.begin(); await tp.begin();
    expect(deps.run).toHaveBeenCalledTimes(1);
    await tp.end(); await tp.end();
    expect(deps.run).toHaveBeenCalledTimes(2);
  });

  it('an end that is asked while begin is still running waits for it (no restore before the swap)', async () => {
    let release!: () => void;
    const { tp, order } = setup({ run: vi.fn(async (mode) => { if (mode === 'on') await new Promise<void>((r) => { release = r; }); order.push(`run:${mode}`); }) });
    const b = tp.begin(); const e = tp.end();
    await Promise.resolve();
    release();
    await Promise.all([b, e]);
    expect(order.filter((o) => o.startsWith('run:'))).toEqual(['run:on', 'run:off']);
  });

  it('a failed swap only logs, and still restores at the end', async () => {
    const { tp, deps, order } = setup({ run: vi.fn(async (mode) => { if (mode === 'on') throw new Error('powershell down'); }) });
    await expect(tp.begin()).resolves.toBeUndefined();
    expect(deps.log.info).toHaveBeenCalledWith('Task.pointer', expect.objectContaining({ event: 'on', ok: false }));
    await tp.end();
    expect(order).toContain('marker:delete');
  });

  it('a failed restore keeps the marker for the next start unless the synchronous restore works', async () => {
    const { tp, deps, marker } = setup({ run: vi.fn(async (mode) => { if (mode === 'off') throw new Error('host gone'); }), restoreSync: vi.fn(() => { throw new Error('no powershell'); }) });
    await tp.begin();
    await tp.end();
    expect(deps.restoreSync).toHaveBeenCalled();
    expect(marker.exists).toBe(true);
  });

  it('start with a leftover marker (the app was killed): restore and delete it', async () => {
    const { tp, order, marker } = setup({}, true);
    await tp.restoreStale();
    expect(order).toEqual(['run:off', 'marker:delete']);
    expect(marker.exists).toBe(false);
  });

  it('start without a marker does nothing', async () => {
    const { tp, deps } = setup();
    await tp.restoreStale();
    expect(deps.run).not.toHaveBeenCalled();
  });

  it('quit / exit while on restores synchronously; when off it does nothing', async () => {
    const { tp, deps, order, marker } = setup();
    tp.restoreNow();
    expect(deps.restoreSync).not.toHaveBeenCalled();
    await tp.begin();
    tp.restoreNow();
    expect(deps.restoreSync).toHaveBeenCalledTimes(1);
    expect(tp.isOn()).toBe(false);
    expect(marker.exists).toBe(false);
    expect(order.slice(-2)).toEqual(['restoreSync', 'marker:delete']);
  });

  it.each(['darwin', 'linux'])('%s: every call is a no-op', async (platform) => {
    const { tp, deps } = setup({ platform });
    await tp.begin(); await tp.restoreStale(); tp.restoreNow(); await tp.end();
    expect(deps.run).not.toHaveBeenCalled();
    expect(deps.restoreSync).not.toHaveBeenCalled();
    expect(tp.isOn()).toBe(false);
  });

  it('the restore-on-exit watchdog starts once, with the first swap', async () => {
    const { tp, deps } = setup();
    await tp.begin(); await tp.end(); await tp.begin(); await tp.end();
    expect(deps.startWatchdog).toHaveBeenCalledTimes(1);
  });
});
