import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cwd = join(root, 'native', 'desktop-use');
const target = join(cwd, 'target');
const name = 'cuppet-desktop-use' + (process.platform === 'win32' ? '.exe' : '');
const build = spawnSync('cargo', ['build', '--locked', '--release', '--target-dir', target], { cwd, stdio: 'inherit' });
if (build.error || build.status !== 0) throw build.error || new Error('Desktop engine build failed');
const out = join(root, 'vendor', 'desktop-use');
mkdirSync(out, { recursive: true });
const binary = join(out, name);
copyFileSync(join(target, 'release', name), binary + '.tmp');
chmodSync(binary + '.tmp', 0o755);
renameSync(binary + '.tmp', binary);
const probe = spawnSync(binary, [], { input: '{"op":"status"}\n', encoding: 'utf8', timeout: 5000, windowsHide: true });
if (probe.status !== 0 || typeof JSON.parse(probe.stdout).result?.accessibility !== 'boolean')
  throw new Error('Desktop engine probe failed');
