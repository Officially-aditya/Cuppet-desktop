import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupStaleRuntimes, runtimeArguments } from '../src/main/stale-runtimes.mjs';

const unix = ['linux', 'darwin'].includes(process.platform);
const uid = process.getuid?.();
const pid = process.pid + 10;
const profile = '/test/Application Support/cuppet-desktop';
const config = { dataDir: profile + '/runtime', execPath: '/test/Electron', entry: '/test/src/runtime/main.mjs' };
const command = config.execPath + ' ' + config.entry;
const environment = ' ELECTRON_RUN_AS_NODE=1 CUPPET_USER_DATA_DIR=' + profile + ' CUPPET_DATA_DIR=' + config.dataDir + ' PATH=/bin';
const line = (id = pid, cmd = command) => '  ' + id + '   1   ' + uid + ' Sun Dec  6 19:36:12 2026     ' + cmd;

test('Windows runtime arguments identify the profile without exposing its path', () => {
  const args = runtimeArguments(config.entry, config.dataDir, 'win32');
  assert.equal(args[0], config.entry);
  assert.match(args[1], /^--cuppet-desktop-runtime=[a-f0-9]{64}$/);
  assert.deepEqual(runtimeArguments(config.entry, config.dataDir, 'win32'), args);
  assert.notDeepEqual(runtimeArguments(config.entry, config.dataDir + '-other', 'win32'), args);
  assert.deepEqual(runtimeArguments(config.entry, config.dataDir, 'darwin'), [config.entry]);
});

async function scan(listing, ...checks) {
  const signals = [];
  const inspections = [];
  await cleanupStaleRuntimes(config, {
    inspect: async id => {
      if (id === undefined) return listing;
      inspections.push(id);
      if (!checks.length) throw new Error('process unavailable');
      return checks.shift();
    },
    signal: (...args) => signals.push(args),
    graceMs: 1,
  });
  return { signals, inspections };
}

test('startup revalidates the orphan before every signal', { skip: !unix }, async () => {
  const verified = line() + environment;
  const result = await scan(line(), verified, verified);
  assert.deepEqual(result.inspections, [pid, pid]);
  assert.deepEqual(result.signals, [[pid, 'SIGTERM'], [pid, 'SIGKILL']]);
  for (const changed of [
    undefined,
    verified.replace('19:36:12', '19:36:13'),
    verified.replace('   1   ', '   2   '),
    verified.replace('/runtime PATH', '/runtime-backup PATH'),
    verified.replace('2026     /test', '2026     /another'),
    verified.replace('ELECTRON_RUN_AS_NODE=1', 'ELECTRON_RUN_AS_NODE=0'),
    verified.replace('CUPPET_USER_DATA_DIR=', 'OTHER_DIR='),
    line(pid + 1) + environment,
  ]) {
    assert.deepEqual((await scan(line(), changed)).signals, []);
    assert.deepEqual((await scan(line(), verified, changed)).signals, [[pid, 'SIGTERM']]);
  }
});

test('startup never reads the environment of live, foreign or unrelated processes', { skip: !unix }, async () => {
  const listing = [
    line().replace('   1   ', '   47   '),
    line().replace('   ' + uid + ' Sun', '   ' + (uid + 1) + ' Sun'),
    line(0), line(1), line(-10), line(process.pid), line(2 ** 32),
    line(pid, command + ' --helper'), line(pid, 'node ' + config.entry),
    line(pid, '/a/cuppet.app/Contents/MacOS/cuppet /b/cuppet.app/Contents/Resources/app.asar/src/runtime/main.mjs'),
    'invalid process listing',
  ].join('\n');
  assert.deepEqual(await scan(listing), { inspections: [], signals: [] });
});

test('an orphaned runtime from a different macOS build must still match the desktop profile', { skip: process.platform !== 'darwin' }, async () => {
  const root = '/previous build/cuppet.app/Contents';
  const old = line(pid, root + '/MacOS/cuppet ' + root + '/Resources/app.asar/src/runtime/main.mjs');
  assert.deepEqual((await scan(old, old + environment)).signals, [[pid, 'SIGTERM']]);
  assert.deepEqual((await scan(old, old + environment.replaceAll(profile, profile + '-other'))).signals, []);
});
