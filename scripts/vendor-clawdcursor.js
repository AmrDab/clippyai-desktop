/**
 * Copies clawdcursor's runtime into ./vendor/clawdcursor so electron-builder
 * can ship it inside the Windows installer (resources/clawdcursor).
 *
 * This runs at build time. At runtime Clippy starts the copy with its own
 * executable: `ClippyAI.exe clippy-launch.js mcp` under ELECTRON_RUN_AS_NODE
 * (src/main/clawd-fallback.ts), so the user needs neither Node nor npm.
 *
 * Only what runs is copied: package.json, dist/, the PowerShell helpers and
 * the node_modules packages dist/surface/cli.js loads (it is one esbuild
 * bundle; the rest of clawdcursor's node_modules is already inside it).
 */

// macOS: different strategy (local install copy, else guides-only bundle).
if (process.platform === 'darwin' && require.main === module) {
  require('./vendor-clawdcursor-mac.js');
  return;
}

const fs = require('fs');
const path = require('path');

// The version Clippy's fallback is written against (tool names, arguments,
// the `mcp` mode). Any other global install is refused, never copied.
const CLAWDCURSOR_VERSION = '2.4.0';

const SRC = path.resolve(process.env.APPDATA || '', 'npm', 'node_modules', 'clawdcursor');
const DEST = path.resolve(__dirname, '..', 'vendor', 'clawdcursor');

// The packages cli.js loads from node_modules; their dependencies follow.
const RUNTIME_DEPS = ['sharp', '@nut-tree-fork/nut-js', 'playwright-core', 'clipboardy'];

// Electron-as-Node reads the CLI's arguments wrongly unless argv[1] is the CLI
// itself, and ELECTRON_RUN_AS_NODE must not reach the apps clawdcursor starts
// (an Electron app that inherits it runs as plain Node instead of opening).
const LAUNCHER = `// Written by scripts/vendor-clawdcursor.js. Clippy starts clawdcursor through
// this file with its own executable (ELECTRON_RUN_AS_NODE=1).
delete process.env.ELECTRON_RUN_AS_NODE;
process.argv[1] = require('path').join(__dirname, 'dist', 'surface', 'cli.js');
require(process.argv[1]);
`;

const SKIP_FILES = new Set([
  'CHANGELOG.md',
  'README.md',
  'readme.md',
  'SKILL.md',
  'eslint.config.js',
]);

const SKIP_SUFFIXES = ['.map', '.d.ts', '.md'];

const SKIP_DIRS = new Set([
  '__tests__',
  'test',
  'tests',
  'docs',
  'doc',
  '.github',
  '.vscode',
]);

function isSkippedFile(fileName) {
  return SKIP_FILES.has(fileName) || SKIP_SUFFIXES.some((suffix) => fileName.endsWith(suffix));
}

/** Prebuilt binaries for another OS or CPU: a win32-x64 build never loads them. */
function isOtherPlatform(name) {
  if (/^@nut-tree-fork\/libnut-(darwin|linux)$/.test(name)) return true;
  return /^@img\/sharp-/.test(name) && !/-win32-x64$/.test(name);
}

/**
 * Every package the roots need at runtime, as directories relative to
 * `nodeModules` ('sharp', 'execa/node_modules/cross-spawn'). Follows
 * dependencies and optionalDependencies, and finds each one the way Node
 * does: the nearest node_modules going up from the package that asks.
 */
function dependencyClosure(nodeModules, roots, skip = isOtherPlatform) {
  const found = new Set();
  const visit = (name, fromDir, optional) => {
    if (skip(name)) return;
    let pkgDir = null;
    for (let dir = fromDir; ; dir = path.dirname(dir)) {
      const candidate = path.basename(dir) === 'node_modules' ? path.join(dir, name) : path.join(dir, 'node_modules', name);
      if (fs.existsSync(path.join(candidate, 'package.json'))) { pkgDir = candidate; break; }
      if (dir === nodeModules) break;
    }
    if (!pkgDir) {
      if (optional) return; // an optional dependency npm did not install here
      throw new Error(`${name} is not installed (needed from ${fromDir})`);
    }
    if (found.has(pkgDir)) return;
    found.add(pkgDir);
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    for (const dep of Object.keys(pkg.dependencies || {})) visit(dep, pkgDir, false);
    for (const dep of Object.keys(pkg.optionalDependencies || {})) visit(dep, pkgDir, true);
  };
  for (const root of roots) visit(root, nodeModules, false);
  return [...found].map((dir) => path.relative(nodeModules, dir).replace(/\\/g, '/')).sort();
}

let totalFiles = 0;
let skippedFiles = 0;
let totalSize = 0;

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  totalFiles++;
  totalSize += fs.statSync(dest).size;
}

/** Copy a directory with the strip rules. A package's nested node_modules is left out: the closure lists those. */
function copyRecursive(src, dest) {
  if (!fs.existsSync(src)) return;

  const stat = fs.statSync(src);

  if (stat.isDirectory()) {
    const dirName = path.basename(src);
    if (SKIP_DIRS.has(dirName) || dirName === 'node_modules') {
      return;
    }

    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
    return;
  }

  if (isSkippedFile(path.basename(src))) {
    skippedFiles++;
    return;
  }

  copyFile(src, dest);
}

function cleanDest() {
  if (fs.existsSync(DEST)) {
    fs.rmSync(DEST, { recursive: true, force: true });
  }
}

function main() {
  console.log('=== Vendoring ClawdCursor ===');
  console.log(`Source: ${SRC}`);
  console.log(`Dest:   ${DEST}`);

  const srcPkg = path.join(SRC, 'package.json');
  const installed = fs.existsSync(srcPkg) ? JSON.parse(fs.readFileSync(srcPkg, 'utf8')).version : null;
  if (installed !== CLAWDCURSOR_VERSION) {
    console.error(`\n[ERROR] Clippy bundles clawdcursor ${CLAWDCURSOR_VERSION}, but ${installed ? `version ${installed} is` : 'no copy is'} installed at: ${SRC}`);
    console.error(`Install the pinned version first: npm install -g clawdcursor@${CLAWDCURSOR_VERSION}`);
    process.exit(1);
  }

  cleanDest();
  copyFile(srcPkg, path.join(DEST, 'package.json'));
  copyRecursive(path.join(SRC, 'dist'), path.join(DEST, 'dist'));
  for (const script of fs.readdirSync(path.join(SRC, 'scripts')).filter((f) => f.endsWith('.ps1'))) {
    copyFile(path.join(SRC, 'scripts', script), path.join(DEST, 'scripts', script));
  }
  const nodeModules = path.join(SRC, 'node_modules');
  const packages = dependencyClosure(nodeModules, RUNTIME_DEPS);
  for (const pkg of packages) {
    copyRecursive(path.join(nodeModules, pkg), path.join(DEST, 'node_modules', pkg));
  }
  fs.writeFileSync(path.join(DEST, 'clippy-launch.js'), LAUNCHER);
  totalFiles++;
  totalSize += Buffer.byteLength(LAUNCHER);

  console.log(`\n✓ clawdcursor ${CLAWDCURSOR_VERSION}: copied ${totalFiles} files (${(totalSize / 1024 / 1024).toFixed(1)} MB), ${packages.length} packages`);
  console.log(`  Skipped ${skippedFiles} files (docs, maps, type declarations)`);
  console.log(`\nReady for packaging.`);
}

if (require.main === module) main();

module.exports = { CLAWDCURSOR_VERSION, LAUNCHER, dependencyClosure, isOtherPlatform, isSkippedFile };
