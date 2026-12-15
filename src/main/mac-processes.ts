/**
 * list_processes / kill_process on macOS (the Windows versions are PowerShell
 * scripts). Owner's Mac test 2026-12-15: both answered "not supported", the
 * model retried five times and then hung 30 s in a shell command.
 *
 * Processes come from `ps`; an app matches by its executable name or its
 * bundle name (".../FaceTime.app/Contents/MacOS/FaceTime"). kill_process
 * ends a match like Windows does: SIGTERM, then SIGKILL if it is still up
 * after 2 s. The approval card in front of it is unchanged.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import type { ToolResult } from './types/tool-result';
import type { KillTarget } from './approval-policy';

const run = promisify(execFile);

export interface MacProc { pid: number; ppid: number; cpu: number; rssKb: number; exe: string; name: string; app: string }

/** Never ended: the system's own processes and Clippy itself. */
const PROTECTED = new Set(['kernel_task', 'launchd', 'loginwindow', 'windowserver', 'dock', 'systemuiserver', 'finder', 'controlcenter', 'coreaudiod']);

/** Parses `ps -axo pid=,ppid=,pcpu=,rss=,comm=` (comm = full path, may hold spaces). */
export function parsePs(out: string): MacProc[] {
  const procs: MacProc[] = [];
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const exe = m[5].trim();
    const app = exe.match(/\/([^/]+)\.app\/Contents\/MacOS\//)?.[1] ?? '';
    procs.push({ pid: +m[1], ppid: +m[2], cpu: +m[3], rssKb: +m[4], exe, name: path.posix.basename(exe), app });
  }
  return procs;
}

const norm = (s: string) => s.toLowerCase().replace(/\.app$/, '').trim();

/** Processes a name refers to: exact executable or app name (case ignored). */
export function matchByName(procs: MacProc[], name: string, selfPids: number[] = []): MacProc[] {
  const want = norm(name);
  if (!want) return [];
  return procs.filter((p) =>
    (norm(p.name) === want || norm(p.app) === want) &&
    !PROTECTED.has(norm(p.name)) && !selfPids.includes(p.pid));
}

async function readProcs(): Promise<MacProc[]> {
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,pcpu=,rss=,comm='], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 });
  return parsePs(stdout);
}

const selfPids = () => [process.pid, process.ppid];

export async function listProcessesMac(params: Record<string, unknown>): Promise<ToolResult> {
  const procs = await readProcs();
  const query = String(params.query ?? '').trim().toLowerCase().substring(0, 100);
  const top = Math.min(Math.max(Number(params.top) || 10, 1), 50);
  const byCpu = String(params.sortBy || 'ram') === 'cpu';
  const picked = query
    ? procs.filter((p) => p.name.toLowerCase().includes(query) || p.app.toLowerCase().includes(query))
    : [...procs].sort((a, b) => (byCpu ? b.cpu - a.cpu : b.rssKb - a.rssKb)).slice(0, top);
  if (picked.length === 0) return { text: query ? `No running process matches "${query}".` : 'No processes found.' };
  const lines = picked.map((p) => `${p.app || p.name} (pid ${p.pid}) · ${Math.round(p.rssKb / 1024)} MB · ${p.cpu}% CPU`);
  return { text: `${query ? `Processes matching "${query}"` : `Top ${picked.length} by ${byCpu ? 'CPU' : 'memory'}`}:\n${lines.join('\n')}` };
}

function targetsFor(procs: MacProc[], params: Record<string, unknown>): MacProc[] | string {
  if (params.procPid !== undefined) {
    const pid = Number(params.procPid);
    const p = procs.find((x) => x.pid === pid);
    if (!p) return `No process with pid ${pid}.`;
    if (PROTECTED.has(norm(p.name)) || selfPids().includes(pid)) return `${p.name} is protected and was not ended.`;
    return [p];
  }
  const name = String(params.name ?? params.window ?? '').trim();
  if (!name) return 'Error: procPid, name or window is required';
  const hits = matchByName(procs, name, selfPids());
  return hits.length ? hits : `No running app or process named "${name}". Use list_processes with query to find its exact name.`;
}

export async function resolveKillTargetsMac(params: Record<string, unknown>): Promise<KillTarget[] | null> {
  try {
    const t = targetsFor(await readProcs(), params);
    return typeof t === 'string' ? [] : t.map((p) => ({ name: p.app || p.name }));
  } catch { return null; }
}

export async function killProcessMac(params: Record<string, unknown>): Promise<ToolResult> {
  const t = targetsFor(await readProcs(), params);
  if (typeof t === 'string') return { text: t };
  const pids = t.map((p) => p.pid);
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
  await new Promise((r) => setTimeout(r, 2000));
  const alive = new Set((await readProcs()).map((p) => p.pid));
  const stubborn = pids.filter((pid) => alive.has(pid));
  for (const pid of stubborn) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  const names = [...new Set(t.map((p) => p.app || p.name))].join(', ');
  return { text: `Ended ${names} (${pids.length} process${pids.length === 1 ? '' : 'es'}${stubborn.length ? `, ${stubborn.length} force-killed` : ''}).` };
}
