import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasHardcodedLocalWrite } from './browsercontrol-path-guard.mjs';
import { BROWSERCONTROL_SOURCE_REVISION } from './browsercontrol-source-pin.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sourceArg = process.argv.find((value) => value.startsWith('--source='))?.slice('--source='.length)
  ?? process.env.BROWSERCONTROL_SOURCE_ROOT
  ?? '';
if (!sourceArg) throw new Error('browserControl source is required: --source=<built browserControl checkout>');

const source = resolve(sourceArg);
const pkg = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
if (pkg.name !== 'chrome-computer-use') throw new Error(`Unexpected browserControl package: ${pkg.name || 'unknown'}`);

const sourceRevision = gitOutput(source, ['rev-parse', 'HEAD']);
if (sourceRevision !== BROWSERCONTROL_SOURCE_REVISION) {
  throw new Error(`Unsupported browserControl source revision ${sourceRevision}; expected ${BROWSERCONTROL_SOURCE_REVISION}. Update scripts/browsercontrol-source-pin.mjs only after reviewing and testing the new source.`);
}
if (gitOutput(source, ['status', '--porcelain'])) {
  throw new Error('browserControl source checkout has uncommitted changes; commit or discard them before staging.');
}

for (const required of [
  'dist/local/runtime.js',
  'node_modules/@modelcontextprotocol/server/package.json',
  'node_modules/ws/package.json',
  'node_modules/esbuild/bin/esbuild',
]) {
  await readFile(join(source, required)).catch(() => {
    throw new Error(`Built browserControl runtime is missing ${required}`);
  });
}

const target = join(root, 'vendor', 'browsercontrol');
await mkdir(target, { recursive: true });
for (const entry of await readdir(target)) {
  if (entry === '.gitkeep') continue;
  await rm(join(target, entry), { recursive: true, force: true });
}
await mkdir(join(target, 'dist', 'local'), { recursive: true });

// electron-builder deliberately filters nested node_modules from extraResources.
// Bundle browserControl and its production dependencies into the local runtime
// so the packaged app is self-contained instead of depending on a module tree
// that will not survive packaging. Some bundled dependencies (notably ws) are
// CommonJS internally, so provide a real Node require inside the ESM bundle.
const esbuild = join(source, 'node_modules', 'esbuild', 'bin', 'esbuild');
const sourceRuntime = join(source, 'dist', 'local', 'runtime.js');
const targetRuntime = join(target, 'dist', 'local', 'runtime.js');
const bundleArgs = [
  sourceRuntime,
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--target=node22',
  '--banner:js=import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  '--log-level=warning',
  `--outfile=${targetRuntime}`,
];
const bundled = spawnSync(
  process.platform === 'win32' ? process.execPath : esbuild,
  process.platform === 'win32' ? [esbuild, ...bundleArgs] : bundleArgs,
  { cwd: source, encoding: 'utf8' },
);
if (bundled.error) throw bundled.error;
if (bundled.status !== 0) {
  throw new Error(`Unable to bundle browserControl runtime: ${(bundled.stderr || bundled.stdout || '').trim()}`);
}

const bundledRuntimeCode = await readFile(targetRuntime, 'utf8');
if (hasHardcodedLocalWrite(bundledRuntimeCode)) {
  throw new Error('Built browserControl runtime writes to a fixed local device path. Fix and test the upstream source before staging.');
}
await writeFile(targetRuntime, bundledRuntimeCode, 'utf8');

// The application starts only this bundled local runtime. Do not ship the
// upstream CLI, gateway, source maps, or unbundled runtime modules alongside it.
await cp(join(source, 'package.json'), join(target, 'package.json'), { force: true });

const manifest = {
  schema: 1,
  vendor: 'Officially-aditya',
  product: 'browserControl',
  package: pkg.name,
  version: pkg.version,
  sourceRevision,
  entry: 'dist/local/runtime.js',
  bundled: true,
  localPort: 8765,
};
await writeFile(join(target, 'browsercontrol-package.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
console.log(`Staged bundled browserControl ${pkg.version} into ${target}`);

function gitOutput(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Unable to inspect browserControl source checkout: ${(result.stderr || result.stdout || '').trim()}`);
  return result.stdout.trim();
}
