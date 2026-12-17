import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

// scripts/vendor-clawdcursor.js copies clawdcursor's runtime into the Windows
// installer. Requiring it runs nothing; the copy itself is `npm run vendor`.
const vendor = createRequire(import.meta.url)('../scripts/vendor-clawdcursor.js') as {
  CLAWDCURSOR_VERSION: string;
  LAUNCHER: string;
  dependencyClosure(nodeModules: string, roots: string[]): string[];
  isOtherPlatform(name: string): boolean;
  isForeignNative(name: string, platform?: string): boolean;
  missingDarwinSharp(has: (name: string) => boolean): string[];
  DARWIN_SHARP: string[];
  isSkippedFile(fileName: string): boolean;
};

let tmp: string;
// realpath: Node hands the launcher its real directory (macOS tmp is a symlink).
beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawd-vendor-'))); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/** A fake node_modules: { 'pkg' or 'pkg/node_modules/nested': package.json fields }. */
function tree(packages: Record<string, { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }>): string {
  const nodeModules = path.join(tmp, 'node_modules');
  for (const [dir, pkg] of Object.entries(packages)) {
    fs.mkdirSync(path.join(nodeModules, dir), { recursive: true });
    fs.writeFileSync(path.join(nodeModules, dir, 'package.json'), JSON.stringify({ name: dir.split('node_modules/').pop(), ...pkg }));
  }
  return nodeModules;
}

describe('dependencyClosure', () => {
  it('follows dependencies and optionalDependencies, and nothing else', () => {
    const nodeModules = tree({
      sharp: { dependencies: { 'detect-libc': '*' }, optionalDependencies: { '@img/sharp-win32-x64': '*', '@img/sharp-darwin-arm64': '*', '@img/sharp-linux-x64': '*' } },
      'detect-libc': {},
      '@img/sharp-win32-x64': {},
      '@img/sharp-darwin-arm64': {}, // installed, but for another platform
      express: { dependencies: { 'detect-libc': '*' } }, // clawdcursor's own dependency: already inside cli.js
    });
    expect(vendor.dependencyClosure(nodeModules, ['sharp'])).toEqual(['@img/sharp-win32-x64', 'detect-libc', 'sharp']);
  });

  it('finds a nested copy the way Node does', () => {
    const nodeModules = tree({
      clipboardy: { dependencies: { execa: '*' } },
      execa: { dependencies: { 'cross-spawn': '*' } },
      'execa/node_modules/cross-spawn': { dependencies: { which: '*' } },
      'execa/node_modules/which': {},
      'cross-spawn': { dependencies: { 'path-key': '*' } }, // the top-level copy belongs to something else
      'path-key': {},
      which: {},
    });
    expect(vendor.dependencyClosure(nodeModules, ['clipboardy'])).toEqual([
      'clipboardy', 'execa', 'execa/node_modules/cross-spawn', 'execa/node_modules/which',
    ]);
  });

  it('ends on a dependency cycle', () => {
    const nodeModules = tree({ a: { dependencies: { b: '*' } }, b: { dependencies: { a: '*' } } });
    expect(vendor.dependencyClosure(nodeModules, ['a'])).toEqual(['a', 'b']);
  });

  it('refuses a missing dependency, and skips a missing optional one', () => {
    const nodeModules = tree({ a: { dependencies: { gone: '*' } }, b: { optionalDependencies: { gone: '*' } } });
    expect(() => vendor.dependencyClosure(nodeModules, ['a'])).toThrow(/gone is not installed/);
    expect(vendor.dependencyClosure(nodeModules, ['b'])).toEqual(['b']);
  });
});

describe('strip rules', () => {
  it('skips the binaries of other platforms', () => {
    for (const name of ['@nut-tree-fork/libnut-darwin', '@nut-tree-fork/libnut-linux', '@img/sharp-wasm32', '@img/sharp-darwin-arm64', '@img/sharp-libvips-linux-x64']) {
      expect(vendor.isOtherPlatform(name), name).toBe(true);
    }
    for (const name of ['@nut-tree-fork/libnut-win32', '@nut-tree-fork/libnut', '@img/sharp-win32-x64', '@img/colour', 'sharp']) {
      expect(vendor.isOtherPlatform(name), name).toBe(false);
    }
  });

  it('skips type declarations, maps and docs', () => {
    for (const name of ['index.d.ts', 'cli.js.map', 'README.md', 'CHANGELOG.md']) expect(vendor.isSkippedFile(name), name).toBe(true);
    for (const name of ['index.js', 'package.json', 'ps-bridge.ps1', 'libnut.node', 'LICENSE']) expect(vendor.isSkippedFile(name), name).toBe(false);
  });
});

describe('launcher', () => {
  it('pins the version Clippy is written against', () => {
    expect(vendor.CLAWDCURSOR_VERSION).toBe('2.5.0');
  });

  it('hands the CLI its own path and arguments, without ELECTRON_RUN_AS_NODE', () => {
    const cli = path.join(tmp, 'dist', 'surface', 'cli.js');
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, 'console.log(JSON.stringify({ argv: process.argv.slice(1), leaked: process.env.ELECTRON_RUN_AS_NODE ?? null }));');
    const launcher = path.join(tmp, 'clippy-launch.js');
    fs.writeFileSync(launcher, vendor.LAUNCHER);
    const out = execFileSync(process.execPath, [launcher, 'mcp', '--help'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
    expect(JSON.parse(out)).toEqual({ argv: [cli, 'mcp', '--help'], leaked: null });
  });
});

describe('macOS copy', () => {
  it('keeps the darwin natives of both CPUs and drops win32, linux and wasm', () => {
    for (const name of ['@img/sharp-darwin-arm64', '@img/sharp-darwin-x64', '@img/sharp-libvips-darwin-arm64', '@img/sharp-libvips-darwin-x64', '@nut-tree-fork/libnut-darwin', '@img/colour', 'sharp', '@nut-tree-fork/libnut']) {
      expect(vendor.isForeignNative(name, 'darwin'), name).toBe(false);
    }
    for (const name of ['@img/sharp-win32-x64', '@img/sharp-libvips-linux-x64', '@img/sharp-linuxmusl-arm64', '@img/sharp-wasm32', '@nut-tree-fork/libnut-win32', '@nut-tree-fork/libnut-linux']) {
      expect(vendor.isForeignNative(name, 'darwin'), name).toBe(true);
    }
  });

  it('the Windows rules are unchanged', () => {
    for (const name of ['@img/sharp-darwin-x64', '@nut-tree-fork/libnut-darwin', '@img/sharp-wasm32']) expect(vendor.isForeignNative(name, 'win32'), name).toBe(true);
    for (const name of ['@img/sharp-win32-x64', '@nut-tree-fork/libnut-win32']) expect(vendor.isForeignNative(name, 'win32'), name).toBe(false);
  });

  it('asks npm only for the sharp packages the global copy lacks (arm64 build Mac: the x64 pair)', () => {
    const has = new Set(['@img/sharp-darwin-arm64', '@img/sharp-libvips-darwin-arm64']);
    expect(vendor.missingDarwinSharp((n) => has.has(n))).toEqual(['@img/sharp-darwin-x64@0.35.6', '@img/sharp-libvips-darwin-x64@1.3.5']);
    expect(vendor.missingDarwinSharp(() => true)).toEqual([]);
  });
});
