import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { ProjectTerminalManager, resolveFallbackTerminalRoot, resolveProjectTerminalRoot, resolveTerminalShell, splitUtf8 } from '../src/main/project-terminal-manager.mjs';
import { spawnSync } from 'node:child_process';

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    writable: true,
    writes: [],
    ended: false,
    write(value) { this.writes.push(value); },
    end() { this.ended = true; },
  };
  child.kills = [];
  child.kill = (signal) => {
    child.kills.push(signal);
    return true;
  };
  return child;
}

function sender(id = 1) {
  const owner = new EventEmitter();
  owner.id = id;
  owner.events = [];
  owner.send = (channel, payload) => owner.events.push([channel, payload]);
  owner.isDestroyed = () => false;
  return owner;
}

test('terminal root comes only from runtime canonicalPath', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cuppet-terminal-root-'));
  try {
    const calls = [];
    const resolved = await resolveProjectTerminalRoot(async (method, params) => {
      calls.push([method, params]);
      return { id: 'project-1', canonicalPath: root, path: '/renderer/supplied/path' };
    }, 'project-1');
    assert.equal(resolved, await realpath(root));
    assert.deepEqual(calls, [['project.get', { projectId: 'project-1' }]]);

    await assert.rejects(
      () => resolveProjectTerminalRoot(async () => ({ id: 'project-1', path: root }), 'project-1'),
      /canonical project root is invalid/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('terminal falls back to device root / homedir when project is missing or deleted from disk', async () => {
  const missingProjectResolved = await resolveProjectTerminalRoot(async () => ({ id: 'missing-proj', missing: true }), 'missing-proj');
  assert.equal(missingProjectResolved, await realpath(homedir()));

  const deletedPath = join(tmpdir(), `nonexistent-${Date.now()}`);
  const deletedFromDiskResolved = await resolveProjectTerminalRoot(async () => ({ id: 'deleted-proj', canonicalPath: deletedPath }), 'deleted-proj');
  assert.equal(deletedFromDiskResolved, await realpath(homedir()));

  const defaultResolved = await resolveProjectTerminalRoot(async () => null, null);
  assert.equal(defaultResolved, await realpath(homedir()));
});

test('switching project stops the previous renderer-owned shell and rebinds cwd', async () => {
  const rootA = await mkdtemp(join(tmpdir(), 'cuppet-terminal-a-'));
  const rootB = await mkdtemp(join(tmpdir(), 'cuppet-terminal-b-'));
  const spawned = [];
  const children = [];
  const manager = new ProjectTerminalManager({
    request: async (_method, { projectId }) => ({ id: projectId, canonicalPath: projectId === 'a' ? rootA : rootB }),
    spawnProcess: (shell, args, options) => {
      const child = fakeChild();
      spawned.push({ shell, args, options });
      children.push(child);
      return child;
    },
  });
  const owner = sender(7);
  try {
    const first = await manager.start(owner, 'a');
    assert.equal(first.cwd, await realpath(rootA));
    assert.equal(spawned[0].options.cwd, await realpath(rootA));

    const second = await manager.start(owner, 'b');
    assert.equal(second.cwd, await realpath(rootB));
    assert.equal(spawned[1].options.cwd, await realpath(rootB));
    assert.deepEqual(children[0].kills, ['SIGTERM']);
    assert.equal(children[0].stdin.ended, true);
    assert.throws(() => manager.write(owner, first.sessionId, 'pwd\n'), /not active/i);

    manager.write(owner, second.sessionId, 'cd src\npwd\n');
    assert.deepEqual(children[1].stdin.writes, ['cd src\npwd\n']);
  } finally {
    manager.stopAll();
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});

test('terminal sessions are renderer-owned', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cuppet-terminal-owner-'));
  const manager = new ProjectTerminalManager({
    request: async () => ({ canonicalPath: root }),
    spawnProcess: () => fakeChild(),
  });
  const owner = sender(11);
  const other = sender(12);
  try {
    const terminal = await manager.start(owner, 'project-1');
    assert.throws(() => manager.write(other, terminal.sessionId, 'pwd\n'), /another renderer/i);
    assert.throws(() => manager.stop(other, terminal.sessionId), /another renderer/i);
  } finally {
    manager.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});

test('a superseded async start cannot spawn an old project shell', async () => {
  const rootA = await mkdtemp(join(tmpdir(), 'cuppet-terminal-race-a-'));
  const rootB = await mkdtemp(join(tmpdir(), 'cuppet-terminal-race-b-'));
  let releaseA;
  const waitA = new Promise((resolve) => { releaseA = resolve; });
  const spawned = [];
  const manager = new ProjectTerminalManager({
    request: async (_method, { projectId }) => {
      if (projectId === 'a') await waitA;
      return { canonicalPath: projectId === 'a' ? rootA : rootB };
    },
    spawnProcess: (_shell, _args, options) => {
      spawned.push(options.cwd);
      return fakeChild();
    },
  });
  const owner = sender(19);
  try {
    const staleStart = manager.start(owner, 'a');
    const current = await manager.start(owner, 'b');
    releaseA();
    await assert.rejects(staleStart, /superseded/i);
    assert.equal(current.cwd, await realpath(rootB));
    assert.deepEqual(spawned, [await realpath(rootB)]);
  } finally {
    manager.stopAll();
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});

test('terminal resize delegates to active session and enforces renderer ownership', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cuppet-terminal-resize-'));
  const manager = new ProjectTerminalManager({
    request: async () => ({ canonicalPath: root }),
    spawnProcess: () => fakeChild(),
  });
  const owner = sender(21);
  const other = sender(22);
  try {
    const terminal = await manager.start(owner, 'project-1');
    const result = manager.resize(owner, terminal.sessionId, 120, 40);
    assert.deepEqual(result, { resized: false }); // fakeChild has no ptyProcess.resize
    assert.throws(() => manager.resize(other, terminal.sessionId, 120, 40), /another renderer/i);
  } finally {
    manager.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});

test('resolveTerminalShell resolves Windows shells including ComSpec, PowerShell, and cmd.exe', async () => {
  // Test ComSpec priority
  const comspec = await resolveTerminalShell('win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, async () => {});
  assert.equal(comspec, 'C:\\Windows\\System32\\cmd.exe');

  // Test PowerShell candidate resolution
  const psResolved = await resolveTerminalShell('win32', { SystemRoot: 'C:\\Windows' }, async (cand) => {
    if (cand.includes('powershell.exe')) return;
    throw new Error('missing');
  });
  assert.match(psResolved, /WindowsPowerShell[/\\]v1\.0[/\\]powershell\.exe/);

  // Test fallback to powershell.exe when none pass accessImpl
  const fallback = await resolveTerminalShell('win32', {}, async () => {
    throw new Error('missing');
  });
  assert.equal(fallback, 'powershell.exe');

  // POSIX throws when no supported shell found
  await assert.rejects(
    () => resolveTerminalShell('linux', {}, async () => { throw new Error('missing'); }),
    /No supported shell was found/i,
  );
});

test('resolveFallbackTerminalRoot returns drive root on Windows when needed', async () => {
  const winRoot = await resolveFallbackTerminalRoot('win32', { SystemDrive: 'D:' }, async () => {
    throw new Error('no dir');
  });
  assert.equal(winRoot, 'D:\\');
});

test('Windows terminal cleanup disposes the PTY without unsupported signal arguments', { skip: process.platform !== 'win32' }, async () => {
  const processes = [];
  const manager = new ProjectTerminalManager({
    request: async () => null,
    ptyModule: {
      spawn() {
        const child = {
          kills: 0,
          onData() {},
          onExit(handler) { this.exit = handler; },
          kill(...args) {
            assert.equal(args.length, 0, 'Windows PTYs reject POSIX signals');
            this.kills += 1;
          },
        };
        processes.push(child);
        return child;
      },
    },
  });
  const owner = sender(30);
  try {
    const first = await manager.start(owner, 'default');
    manager.stop(owner, first.sessionId);
    assert.equal(processes[0].kills, 1, 'stopping the terminal must dispose the native process');
    processes[0].exit({ exitCode: 0 });
    assert.equal(processes[0].kills, 1, 'a stopped terminal must not be disposed twice');

    const second = await manager.start(owner, 'default');
    processes[1].exit({ exitCode: 0 });
    assert.equal(processes[1].kills, 1, 'natural shell exit must also dispose the ConPTY worker');
    assert.throws(() => manager.write(owner, second.sessionId, 'echo test\r'), /not active/i);
  } finally {
    manager.stopAll();
  }
});

function pipeManager(root, children = []) {
  return new ProjectTerminalManager({
    request: async () => ({ canonicalPath: root }),
    spawnProcess: () => {
      const child = fakeChild();
      child.pid = 1234;
      children.push(child);
      return child;
    },
  });
}

test('restarting the terminal registers one renderer cleanup listener, not one per start', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cuppet-terminal-listeners-'));
  const manager = pipeManager(root);
  const owner = sender(40);
  try {
    for (let index = 0; index < 15; index += 1) {
      const session = await manager.start(owner, `project-${index}`);
      manager.stop(owner, session.sessionId);
    }
    assert.equal(owner.listenerCount('destroyed'), 1);
    await manager.start(owner, 'project-last');
    owner.emit('destroyed');
    assert.equal(owner.listenerCount('destroyed'), 0);
    await manager.start(owner, 'project-again');
    assert.equal(owner.listenerCount('destroyed'), 1, 'a renderer that comes back gets a fresh listener');
  } finally {
    manager.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});

test('pipe output keeps UTF-8 characters split across chunks and reports that no PTY is attached', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cuppet-terminal-utf8-'));
  const children = [];
  const manager = pipeManager(root, children);
  const owner = sender(41);
  try {
    const session = await manager.start(owner, 'project-1');
    assert.equal(session.pty, false);
    const bytes = Buffer.from('héllo 🚀\n', 'utf8');
    children[0].stdout.emit('data', bytes.subarray(0, 2));
    children[0].stdout.emit('data', bytes.subarray(2, 8));
    children[0].stdout.emit('data', bytes.subarray(8));
    const text = owner.events.filter(([, event]) => event.type === 'output').map(([, event]) => event.data).join('');
    assert.equal(text, 'héllo 🚀\n');
  } finally {
    manager.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});

test('large output is split across events instead of being cut off', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cuppet-terminal-large-'));
  const children = [];
  const manager = pipeManager(root, children);
  const owner = sender(42);
  try {
    await manager.start(owner, 'project-1');
    const big = 'é'.repeat(100_000) + 'end';
    children[0].stdout.emit('data', big);
    const parts = owner.events.filter(([, event]) => event.type === 'output').map(([, event]) => event.data);
    assert.ok(parts.length > 1);
    assert.equal(parts.join(''), big);
    for (const part of parts) assert.ok(Buffer.byteLength(part, 'utf8') <= 128 * 1024);
    assert.deepEqual(splitUtf8('abc', 2), ['ab', 'c']);
    assert.deepEqual(splitUtf8('🚀🚀', 5), ['🚀', '🚀'], 'a character is never split');
  } finally {
    manager.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});

test('a shell that fails to spawn ends the session instead of leaving it open', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cuppet-terminal-spawn-error-'));
  const children = [];
  const manager = new ProjectTerminalManager({
    request: async () => ({ canonicalPath: root }),
    spawnProcess: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
  });
  const owner = sender(43);
  try {
    const session = await manager.start(owner, 'project-1');
    children[0].emit('error', new Error('spawn ENOENT'));
    const types = owner.events.map(([, event]) => event.type);
    assert.deepEqual(types, ['error', 'exit']);
    assert.throws(() => manager.write(owner, session.sessionId, 'pwd\r'), /not active/i);
  } finally {
    manager.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});

const hasPython = process.platform !== 'win32' && spawnSync('python3', ['-c', 'import pty'], { stdio: 'ignore' }).status === 0;

test('the Python PTY fallback reports the shell exit code', { skip: !hasPython, timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cuppet-terminal-python-'));
  const manager = new ProjectTerminalManager({ request: async () => ({ canonicalPath: root }), ptyModule: null });
  const owner = sender(44);
  try {
    const session = await manager.start(owner, 'project-1', { cols: 100, rows: 30 });
    assert.equal(session.pty, true);
    manager.resize(owner, session.sessionId, 120, 40);
    manager.write(owner, session.sessionId, 'stty size; exit 7\r');
    const exit = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('shell did not exit')), 10_000);
      const poll = setInterval(() => {
        const found = owner.events.find(([, event]) => event.type === 'exit');
        if (found) { clearTimeout(timer); clearInterval(poll); resolve(found[1]); }
      }, 20);
    });
    assert.equal(exit.code, 7);
    const output = owner.events.filter(([, event]) => event.type === 'output').map(([, event]) => event.data).join('');
    assert.match(output, /40 120/);
  } finally {
    manager.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});

