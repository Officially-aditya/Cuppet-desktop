import { createHash } from 'node:crypto';
import { access, chmod, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { codexRuntimeKey } from '../src/runtime/codex-app-server.mjs';

const RELEASE = 'rust-v0.177.3';
const VERSION = '0.177.3';
const ARTIFACTS = Object.freeze({
  'darwin-arm64': { asset: 'codex-app-server-package-aarch64-apple-darwin.tar.gz', sha256: 'b3ac37367b48c7388b6814827e41089ab5dc65b44999e690de85b81f8df90084' },
  'darwin-x64': { asset: 'codex-app-server-package-x86_64-apple-darwin.tar.gz', sha256: '424be3b183cdb13bbe539de8dd28e568c614d2708d1e122ae62b8da1bd4a08a3' },
  'linux-x64': { asset: 'codex-app-server-package-x86_64-unknown-linux-musl.tar.gz', sha256: '1a60babf6e4b62981a2e67e95c4404b2263a4c2b1ca4e5c5e6aa65108993b81d' },
  'linux-arm64': { asset: 'codex-app-server-package-aarch64-unknown-linux-musl.tar.gz', sha256: 'cce9f4fa29922d3444a7de1171368f2dc3dfd659cf733018bb09b5ac88c6c172' },
  'win32-x64': { asset: 'codex-app-server-package-x86_64-pc-windows-msvc.tar.gz', sha256: '2dd369cfcba5c45c9eac0e7190f470725a5583643e131830968d39d656a39943' },
  'win32-arm64': { asset: 'codex-app-server-package-aarch64-pc-windows-msvc.tar.gz', sha256: '97392dd949fc3d852e845c5d0e72c41a51e2330e48f60f2fd3f5501646045c62' },
});

const args = Object.fromEntries(process.argv.slice(2).map((value) => {
  const [key, ...rest] = value.replace(/^--/, '').split('='); return [key, rest.join('=') || true];
}));
const runtime = String(args.runtime || codexRuntimeKey());
const artifact = ARTIFACTS[runtime];
if (!artifact) throw new Error(`No pinned Codex app-server package for ${runtime || 'this platform'}`);

const stagingRoot = resolve(String(args.output || 'vendor/codex'));
const destination = join(stagingRoot, runtime);
const downloaded = args.archive ? resolve(String(args.archive)) : join(tmpdir(), `cuppet-${artifact.asset}`);
const temporary = join(tmpdir(), `cuppet-codex-stage-${process.pid}-${Date.now()}`);

try {
  if (!args.archive) await download(`https://github.com/openai/codex/releases/download/${RELEASE}/${artifact.asset}`, downloaded);
  const archive = await readFile(downloaded);
  const digest = sha256(archive);
  if (digest !== artifact.sha256) throw new Error(`Codex app-server package checksum mismatch for ${runtime}: expected ${artifact.sha256}, got ${digest}`);

  await rm(temporary, { recursive: true, force: true });
  await mkdir(temporary, { recursive: true });
  const extracted = spawnSync('tar', ['-xzf', '-'], { cwd: temporary, input: archive, stdio: ['pipe', 'inherit', 'inherit'] });
  if (extracted.status !== 0) throw new Error(`Unable to extract ${artifact.asset}`);

  const packageRoot = await findPackageRoot(temporary, runtime);
  if (!packageRoot) throw new Error(`${artifact.asset} did not contain a complete Codex app-server package`);

  await rm(destination, { recursive: true, force: true });
  await mkdir(stagingRoot, { recursive: true });
  await cp(packageRoot, destination, { recursive: true });

  const executableSuffix = runtime.startsWith('win32-') ? '.exe' : '';
  const target = join(destination, 'bin', `codex-app-server${executableSuffix}`);
  const codeModeHost = join(destination, 'bin', `codex-code-mode-host${executableSuffix}`);
  if (!runtime.startsWith('win32-')) {
    await chmod(target, 0o755);
    await chmod(codeModeHost, 0o755);
  }

  const packageManifest = JSON.parse(await readFile(join(destination, 'codex-package.json'), 'utf8'));
  if (packageManifest.version !== VERSION) throw new Error(`Codex package version mismatch: expected ${VERSION}, got ${packageManifest.version || 'unknown'}`);

  await writeFile(join(destination, 'manifest.json'), `${JSON.stringify({
    schemaVersion: 2,
    vendor: 'OpenAI',
    product: 'codex-app-server-package',
    version: VERSION,
    release: RELEASE,
    runtime,
    asset: artifact.asset,
    archiveSha256: artifact.sha256,
    requiredHelpers: ['codex-code-mode-host'],
    source: `https://github.com/openai/codex/releases/tag/${RELEASE}`,
  }, null, 2)}\n`, 'utf8');
  console.log(`Staged official Codex app-server package ${VERSION} for ${runtime} at ${destination}`);
} finally {
  await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  if (!args.archive) await rm(downloaded, { force: true }).catch(() => undefined);
}

async function download(url, path) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`Unable to download Codex app-server package (${response.status})`);
  await writeFile(path, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
}

async function findPackageRoot(root, runtime) {
  const executableSuffix = runtime.startsWith('win32-') ? '.exe' : '';
  const queue = [root];
  while (queue.length) {
    const directory = queue.shift();
    const entries = await readdir(directory, { withFileTypes: true });
    const names = new Set(entries.map((entry) => entry.name));
    if (names.has('codex-package.json')) {
      try {
        await access(join(directory, 'bin', `codex-app-server${executableSuffix}`));
        await access(join(directory, 'bin', `codex-code-mode-host${executableSuffix}`));
        return directory;
      } catch {}
    }
    for (const entry of entries) {
      if (entry.isDirectory()) queue.push(join(directory, entry.name));
    }
  }
  return null;
}

function sha256(buffer) { return createHash('sha256').update(buffer).digest('hex'); }
