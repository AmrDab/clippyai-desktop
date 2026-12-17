/**
 * Copies clawdcursor's runtime into ./vendor/clawdcursor so electron-builder
 * can ship it inside the Windows installer and the macOS app
 * (resources/clawdcursor).
 *
 * This runs at build time. At runtime Clippy starts the copy with its own
 * executable: `ClippyAI.exe clippy-launch.js mcp` under ELECTRON_RUN_AS_NODE
 * (src/main/clawd-fallback.ts), so the user needs neither Node nor npm.
 *
 * macOS: the source is `npm root -g`/clawdcursor, and the copy keeps the darwin
 * natives of BOTH arm64 and x64 (one build run makes both DMGs). The global
 * copy only has the arm64 sharp binaries when it was installed on an Apple
 * Silicon Mac; the x64 ones are fetched into a temp folder here
 * (npm i --no-save --force --ignore-scripts, so `npm` must be on PATH and
 * online). The app's own sharp 0.34.5 needs its x64 copies on the build Mac:
 *   npm i --no-save --force @img/sharp-darwin-x64@0.34.5 @img/sharp-libvips-darwin-x64@1.2.4 sherpa-onnx-darwin-x64@2.0.4
 * (an unpinned install pulls sharp 0.35.6: a mismatch).
 *
 * Only what runs is copied: package.json, dist/, the PowerShell helpers and
 * the node_modules packages dist/surface/cli.js loads (it is one esbuild
 * bundle; the rest of clawdcursor's node_modules is already inside it).
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// The version Clippy's fallback is written against (tool names, arguments,
// the `mcp` mode). Any other global install is refused, never copied.
const CLAWDCURSOR_VERSION = '2.5.0';

/** Where the global clawdcursor lives: %APPDATA%\npm on Windows, `npm root -g` on macOS. */
function sourceDir(platform = process.platform) {
  if (platform === 'darwin') {
    return path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), 'clawdcursor');
  }
  return path.resolve(process.env.APPDATA || '', 'npm', 'node_modules', 'clawdcursor');
}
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
 * Natives to leave out of the copy for a platform. The Windows build keeps
 * win32-x64 only; the macOS build keeps darwin arm64 AND x64 (and the
 * architecture-neutral libnut-darwin), and drops win32/linux/wasm.
 */
function isForeignNative(name, platform = process.platform) {
  if (platform !== 'darwin') return isOtherPlatform(name);
  if (/^@nut-tree-fork\/libnut-(win32|linux)$/.test(name)) return true;
  return /^@img\/sharp(-libvips)?-/.test(name) && !/-darwin-(arm64|x64)$/.test(name);
}

/** The darwin natives the app needs for both CPUs, pinned to the versions of clawdcursor 2.5.0's sharp. */
const DARWIN_SHARP = [
  '@img/sharp-darwin-arm64@0.35.6',
  '@img/sharp-libvips-darwin-arm64@1.3.5',
  '@img/sharp-darwin-x64@0.35.6',
  '@img/sharp-libvips-darwin-x64@1.3.5',
];

/** The packages of DARWIN_SHARP that a copy lacks, as npm specs. */
function missingDarwinSharp(has) {
  return DARWIN_SHARP.filter((spec) => !has(spec.slice(0, spec.lastIndexOf('@'))));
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

/** Install the missing darwin sharp packages into a temp folder and copy them in. */
function addDarwinSharp(nodeModulesDest) {
  const missing = missingDarwinSharp((name) => fs.existsSync(path.join(nodeModulesDest, name, 'package.json')));
  if (!missing.length) return;
  console.log(`Fetching for the other CPU: ${missing.join(' ')}`);
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clippy-sharp-'));
  try {
    execFileSync('npm', ['i', '--no-save', '--force', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', tmp, ...missing], { stdio: 'inherit' });
    for (const spec of missing) {
      const name = spec.slice(0, spec.lastIndexOf('@'));
      copyRecursive(path.join(tmp, 'node_modules', name), path.join(nodeModulesDest, name));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The global install builds native/ClawdCursor.app for the build Mac's CPU
 * only, but one build run makes both the arm64 and x64 DMGs. Rebuild its four
 * helpers from clawdcursor's own Swift sources as universal binaries (arm64 +
 * x86_64) and put them in the copied .app. On failure the copy keeps the
 * build Mac's CPU only, with a warning (Intel Macs then lack the helpers).
 */
function makeHelperUniversal(nativeSrc, appDest) {
  const BINS = ['ClawdCursorHost', 'clawdcursor-helper', 'screenshot-helper', 'permission-check'];
  if (!fs.existsSync(path.join(nativeSrc, 'Package.swift'))) {
    console.warn('[warn] clawdcursor native sources not found: ClawdCursor.app stays single-CPU');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clippy-clawd-native-'));
  try {
    for (const entry of ['Package.swift', 'Sources']) copyRecursive(path.join(nativeSrc, entry), path.join(tmp, entry));
    execFileSync('swift', ['build', '-c', 'release', '--arch', 'arm64', '--arch', 'x86_64'], { cwd: tmp, stdio: 'inherit' });
    const built = path.join(tmp, '.build', 'apple', 'Products', 'Release');
    for (const bin of BINS) fs.copyFileSync(path.join(built, bin), path.join(appDest, 'Contents', 'MacOS', bin));
    console.log(`ClawdCursor.app helpers rebuilt universal (arm64 + x86_64): ${BINS.join(', ')}`);
  } catch (err) {
    console.warn(`[warn] universal ClawdCursor.app build failed, keeping the build Mac's CPU only: ${err instanceof Error ? err.message : err}`);
    return;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // swift build leaves only the linker's ad-hoc signature, which codesign does not
  // accept as signed nested code: electron-builder then fails sealing the bundle at
  // ClawdCursorHost (its main executable). Sign the siblings, then the bundle.
  // electron-builder re-signs all of it with the Developer ID afterwards.
  for (const bin of BINS.filter((b) => b !== 'ClawdCursorHost')) {
    execFileSync('codesign', ['--force', '--sign', '-', path.join(appDest, 'Contents', 'MacOS', bin)], { stdio: 'inherit' });
  }
  execFileSync('codesign', ['--force', '--sign', '-', appDest], { stdio: 'inherit' });
}

function main(platform = process.platform) {
  const SRC = sourceDir(platform);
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
  if (platform === 'darwin') {
    // The AppleScript/JXA/Swift helpers dist/ runs, and the native helper app
    // when the global install built it (postinstall-native.js -> native/build.sh).
    copyRecursive(path.join(SRC, 'scripts', 'mac'), path.join(DEST, 'scripts', 'mac'));
    const helperApp = path.join(SRC, 'native', 'ClawdCursor.app');
    if (fs.existsSync(helperApp)) {
      copyRecursive(helperApp, path.join(DEST, 'native', 'ClawdCursor.app'));
      makeHelperUniversal(path.join(SRC, 'native'), path.join(DEST, 'native', 'ClawdCursor.app'));
    } else console.warn('[warn] native/ClawdCursor.app is not built in the global install (cd native && ./build.sh): screenshots, display and permission checks will not work');
  } else {
    for (const script of fs.readdirSync(path.join(SRC, 'scripts')).filter((f) => f.endsWith('.ps1'))) {
      copyFile(path.join(SRC, 'scripts', script), path.join(DEST, 'scripts', script));
    }
  }
  const nodeModules = path.join(SRC, 'node_modules');
  const packages = dependencyClosure(nodeModules, RUNTIME_DEPS, (name) => isForeignNative(name, platform));
  for (const pkg of packages) {
    copyRecursive(path.join(nodeModules, pkg), path.join(DEST, 'node_modules', pkg));
  }
  if (platform === 'darwin') addDarwinSharp(path.join(DEST, 'node_modules'));
  fs.writeFileSync(path.join(DEST, 'clippy-launch.js'), LAUNCHER);
  totalFiles++;
  totalSize += Buffer.byteLength(LAUNCHER);

  console.log(`\n✓ clawdcursor ${CLAWDCURSOR_VERSION}: copied ${totalFiles} files (${(totalSize / 1024 / 1024).toFixed(1)} MB), ${packages.length} packages`);
  console.log(`  Skipped ${skippedFiles} files (docs, maps, type declarations)`);
  console.log(`\nReady for packaging.`);
}

if (require.main === module) main();

module.exports = { CLAWDCURSOR_VERSION, LAUNCHER, DARWIN_SHARP, dependencyClosure, isOtherPlatform, isForeignNative, isSkippedFile, missingDarwinSharp, main };
