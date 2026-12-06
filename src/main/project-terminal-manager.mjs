import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, posix as posixPath, win32 as win32Path } from 'node:path';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';

const require = createRequire(import.meta.url);
let pty = null;
try {
  pty = require('node-pty');
} catch {}

const MAX_WRITE_BYTES = 64 * 1024;
const MAX_EVENT_BYTES = 128 * 1024;

export class ProjectTerminalManager {
  #request;
  #spawn;
  #pty;
  #usePty;
  #sessions = new Map();
  #startTokens = new Map();
  // Owners whose `destroyed` cleanup is registered. One listener per renderer, not per start.
  #watchedOwners = new Set();

  constructor({ request, spawnProcess = spawn, usePty = true, ptyModule = pty } = {}) {
    if (typeof request !== 'function') throw new TypeError('ProjectTerminalManager requires a runtime request function');
    this.#request = request;
    this.#spawn = spawnProcess;
    this.#pty = ptyModule;
    this.#usePty = spawnProcess === spawn && usePty !== false;
  }

  async start(sender, projectId, options = {}) {
    if (!sender || typeof sender.send !== 'function') throw new Error('Terminal requires a renderer owner');
    const id = boundedId(projectId) || 'default';

    for (const session of [...this.#sessions.values()]) {
      if (session.ownerId !== sender.id || session.closed) continue;
      if (session.projectId === id) return terminalDescriptor(session);
      this.#stopSession(session);
    }

    const startToken = randomUUID();
    this.#startTokens.set(sender.id, startToken);
    const root = await resolveProjectTerminalRoot(this.#request, id);
    const shell = await resolveTerminalShell();
    if (this.#startTokens.get(sender.id) !== startToken) throw new Error('Terminal start was superseded');

    const sessionId = `terminal_${randomUUID()}`;
    const cols = Number.isInteger(options?.cols) && options.cols > 0 ? options.cols : 80;
    const rows = Number.isInteger(options?.rows) && options.rows > 0 ? options.rows : 24;

    let ptyProcess = null;
    let child = null;

    if (this.#usePty && this.#pty && typeof this.#pty.spawn === 'function') {
      try {
        ptyProcess = this.#pty.spawn(shell, [], {
          name: 'xterm-256color',
          cols,
          rows,
          cwd: root,
          env: {
            ...process.env,
            PWD: root,
            TERM: 'xterm-256color',
            COLORTERM: 'truecolor',
          },
        });
      } catch {
        ptyProcess = null;
      }
    }

    if (this.#usePty && !ptyProcess && process.platform !== 'win32') {
      try {
        ptyProcess = ptySpawnWithPython(shell, {
          cols,
          rows,
          cwd: root,
          env: {
            ...process.env,
            PWD: root,
            TERM: 'xterm-256color',
            COLORTERM: 'truecolor',
          },
        });
      } catch {
        ptyProcess = null;
      }
    }

    if (!ptyProcess) {
      const args = process.platform === 'win32' ? [] : ['-i'];
      child = this.#spawn(shell, args, {
        cwd: root,
        env: {
          ...process.env,
          PWD: root,
          TERM: process.env.TERM || 'xterm-256color',
          COLORTERM: process.env.COLORTERM || 'truecolor',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    }

    if (this.#startTokens.get(sender.id) === startToken) this.#startTokens.delete(sender.id);

    const session = {
      id: sessionId,
      projectId: id,
      root,
      shell,
      ownerId: sender.id,
      sender,
      child,
      ptyProcess,
      pty: Boolean(ptyProcess),
      closed: false,
      startedAt: Date.now(),
    };
    this.#sessions.set(sessionId, session);

    if (ptyProcess) {
      // The Python fallback delivers raw bytes, so a UTF-8 character can straddle two chunks.
      const decoder = new StringDecoder('utf8');
      ptyProcess.onData((data) => this.#emitOutput(session, 'stdout', Buffer.isBuffer(data) ? decoder.write(data) : data));
      ptyProcess.onExit(({ exitCode, signal }) => {
        const alreadyClosed = session.closed;
        session.closed = true;
        // ConPTY's output worker remains alive after the shell exits until kill
        // disposes it. Windows node-pty rejects POSIX signal arguments.
        if (process.platform === 'win32' && !alreadyClosed) {
          try { ptyProcess.kill(); } catch {}
        }
        this.#emit(session, { type: 'exit', code: Number.isInteger(exitCode) ? exitCode : null, signal: signal || null });
        this.#sessions.delete(session.id);
      });
    } else if (child) {
      const stdout = new StringDecoder('utf8');
      const stderr = new StringDecoder('utf8');
      child.stdout?.on('data', (chunk) => this.#emitOutput(session, 'stdout', Buffer.isBuffer(chunk) ? stdout.write(chunk) : chunk));
      child.stderr?.on('data', (chunk) => this.#emitOutput(session, 'stderr', Buffer.isBuffer(chunk) ? stderr.write(chunk) : chunk));
      child.on('error', (error) => {
        this.#emit(session, { type: 'error', message: cleanError(error) });
        // A shell that never spawned emits no `exit`, so close the session here.
        if (child.pid === undefined && !session.closed) {
          session.closed = true;
          this.#emit(session, { type: 'exit', code: null, signal: null });
          this.#sessions.delete(session.id);
        }
      });
      child.on('exit', (code, signal) => {
        if (session.closed && !this.#sessions.has(session.id)) return;
        session.closed = true;
        this.#emit(session, { type: 'exit', code: Number.isInteger(code) ? code : null, signal: signal || null });
        this.#sessions.delete(session.id);
      });
    }

    if (typeof sender.once === 'function' && !this.#watchedOwners.has(sender.id)) {
      this.#watchedOwners.add(sender.id);
      const ownerId = sender.id;
      sender.once('destroyed', () => {
        this.#watchedOwners.delete(ownerId);
        this.stopOwner(ownerId);
      });
    }

    return terminalDescriptor(session);
  }

  write(sender, sessionId, value) {
    const session = this.#ownedSession(sender, sessionId);
    const text = typeof value === 'string' ? value : '';
    if (!text) return { written: false };
    if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_BYTES) throw new Error('Terminal input is too large');
    if (session.ptyProcess) {
      session.ptyProcess.write(text);
      return { written: true };
    }
    if (!session.child?.stdin?.writable) throw new Error('Terminal is not accepting input');
    const input = text.replace(/\r/g, '\n');
    session.child.stdin.write(input);
    return { written: true };
  }

  resize(sender, sessionId, cols, rows) {
    const session = this.#ownedSession(sender, sessionId);
    if (session.closed) return { resized: false };
    const c = Number.isInteger(cols) && cols > 0 ? cols : 80;
    const r = Number.isInteger(rows) && rows > 0 ? rows : 24;
    if (session.ptyProcess?.resize) {
      try {
        session.ptyProcess.resize(c, r);
        return { resized: true, cols: c, rows: r };
      } catch {
        return { resized: false };
      }
    }
    return { resized: false };
  }

  interrupt(sender, sessionId) {
    const session = this.#ownedSession(sender, sessionId);
    if (session.closed) return { interrupted: false };
    if (session.ptyProcess) {
      session.ptyProcess.write('\x03');
      return { interrupted: true };
    }
    const interrupted = session.child?.kill ? session.child.kill('SIGINT') : false;
    return { interrupted };
  }

  stop(sender, sessionId) {
    const session = this.#ownedSession(sender, sessionId);
    return this.#stopSession(session);
  }

  stopOwner(ownerId) {
    this.#startTokens.delete(ownerId);
    for (const session of [...this.#sessions.values()]) {
      if (session.ownerId === ownerId) this.#stopSession(session);
    }
  }

  stopAll() {
    this.#startTokens.clear();
    for (const session of [...this.#sessions.values()]) this.#stopSession(session);
  }

  #ownedSession(sender, sessionId) {
    const id = boundedId(sessionId);
    const session = this.#sessions.get(id);
    if (!session || session.closed) throw new Error('Terminal session is not active');
    if (!sender || session.ownerId !== sender.id) throw new Error('Terminal session belongs to another renderer');
    return session;
  }

  #stopSession(session) {
    if (!session || session.closed) return { stopped: false };
    session.closed = true;
    if (session.ptyProcess?.kill) {
      try {
        if (process.platform === 'win32') session.ptyProcess.kill();
        else session.ptyProcess.kill('SIGTERM');
      } catch {}
    }
    try { session.child?.stdin?.end(); } catch {}
    try { session.child?.kill?.('SIGTERM'); } catch {}
    this.#sessions.delete(session.id);
    return { stopped: true };
  }

  #emitOutput(session, stream, chunk) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
    if (!text) return;
    // Large chunks are split across events. Dropping the excess would lose shell output.
    for (const part of splitUtf8(text, MAX_EVENT_BYTES)) this.#emit(session, { type: 'output', stream, data: part });
  }

  #emit(session, payload) {
    if (session.sender?.isDestroyed?.()) return;
    try {
      session.sender.send('cuppet:terminal:event', {
        sessionId: session.id,
        projectId: session.projectId,
        ...payload,
      });
    } catch {}
  }
}

export async function resolveProjectTerminalRoot(request, projectId) {
  const id = boundedId(projectId);
  if (!id || id === 'default') {
    return resolveFallbackTerminalRoot();
  }
  let project = null;
  if (typeof request === 'function') {
    try {
      project = await request('project.get', { projectId: id });
    } catch {}
  }
  if (!project || project.missing) {
    return resolveFallbackTerminalRoot();
  }
  const configured = typeof project?.canonicalPath === 'string' ? project.canonicalPath.trim() : '';
  const isAbs = process.platform === 'win32' ? win32Path.isAbsolute(configured) : posixPath.isAbsolute(configured);
  if (!configured || !isAbs || configured.includes('\0')) {
    throw new Error('The canonical project root is invalid');
  }
  try {
    const root = await realpath(configured);
    const metadata = await stat(root);
    if (!metadata.isDirectory()) return resolveFallbackTerminalRoot();
    return root;
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return resolveFallbackTerminalRoot();
    }
    throw error;
  }
}

export async function resolveFallbackTerminalRoot(platform = process.platform, env = process.env, statImpl = stat) {
  if (platform === 'win32') {
    const candidates = [
      homedir(),
      env.USERPROFILE,
      env.HOME,
      env.SystemDrive ? `${env.SystemDrive}\\` : 'C:\\',
    ].filter((value) => typeof value === 'string' && win32Path.isAbsolute(value));

    for (const candidate of candidates) {
      try {
        const metadata = await statImpl(candidate);
        if (metadata.isDirectory()) return candidate;
      } catch {}
    }
    return env.SystemDrive ? `${env.SystemDrive}\\` : 'C:\\';
  }

  const candidates = [
    homedir(),
    env.HOME,
    '/',
  ].filter((value) => typeof value === 'string' && posixPath.isAbsolute(value));

  for (const candidate of candidates) {
    try {
      const resolved = await realpath(candidate);
      const metadata = await statImpl(resolved);
      if (metadata.isDirectory()) return resolved;
    } catch {}
  }
  return '/';
}

export async function resolveTerminalShell(platform = process.platform, env = process.env, accessImpl = access) {
  if (platform === 'win32') {
    const systemRoot = env.SystemRoot || env.windir || 'C:\\Windows';
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const localAppData = env.LOCALAPPDATA || '';
    const candidates = [
      env.ComSpec || env.COMSPEC,
      win32Path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      win32Path.join(systemRoot, 'System32', 'cmd.exe'),
      win32Path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
      win32Path.join(programFiles, 'Git', 'bin', 'bash.exe'),
      localAppData ? win32Path.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe') : null,
      env.SHELL,
    ].filter((value) => typeof value === 'string' && win32Path.isAbsolute(value));

    for (const candidate of candidates) {
      try {
        await accessImpl(candidate);
        return candidate;
      } catch {}
    }
    return env.ComSpec || env.COMSPEC || 'powershell.exe';
  }

  const candidates = [env.SHELL, platform === 'darwin' ? '/bin/zsh' : null, '/bin/bash', '/bin/sh']
    .filter((value) => typeof value === 'string' && posixPath.isAbsolute(value));
  for (const candidate of candidates) {
    try {
      await accessImpl(candidate);
      return candidate;
    } catch {}
  }
  throw new Error('No supported shell was found');
}

function terminalDescriptor(session) {
  return {
    sessionId: session.id,
    projectId: session.projectId,
    cwd: session.root,
    shell: session.shell,
    startedAt: session.startedAt,
    pty: Boolean(session.pty),
  };
}

function boundedId(value) {
  return typeof value === 'string' ? value.trim().slice(0, 256) : '';
}

export function splitUtf8(value, maxBytes) {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return [value];
  const parts = [];
  let part = '';
  let bytes = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > maxBytes && part) {
      parts.push(part);
      part = '';
      bytes = 0;
    }
    part += character;
    bytes += size;
  }
  if (part) parts.push(part);
  return parts;
}

function cleanError(error) {
  return error instanceof Error ? error.message : String(error ?? 'Terminal error');
}

function ptySpawnWithPython(shell, { cols = 80, rows = 24, cwd = process.cwd(), env = process.env } = {}) {
  const pyCode = `
import os, sys, select, pty, fcntl, termios, struct, signal

cols = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else 80
rows = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 24
shell = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else '/bin/zsh'
cwd = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else os.getcwd()

try: os.chdir(cwd)
except Exception: pass

env = os.environ.copy()
env['PWD'] = cwd
env['TERM'] = 'xterm-256color'
env['COLORTERM'] = 'truecolor'

pid, master_fd = pty.fork()
if pid == 0:
    try: os.close(3)
    except Exception: pass
    os.execlpe(shell, shell, '-l', env)

fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

ctrl_buf = b''
watched = [0, 3, master_fd]
try:
    while True:
        rfds, _, _ = select.select(watched, [], [])
        if master_fd in rfds:
            try:
                data = os.read(master_fd, 4096)
                if not data: break
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
            except OSError:
                break
        if 0 in rfds:
            try:
                data = os.read(0, 4096)
                if not data: break
                os.write(master_fd, data)
            except OSError:
                break
        if 3 in rfds:
            try:
                cdata = os.read(3, 1024)
                if not cdata:
                    # A closed resize pipe stays readable; keep selecting on it and the loop spins.
                    watched.remove(3)
                else:
                    ctrl_buf += cdata
                    while b'\\n' in ctrl_buf:
                        line, ctrl_buf = ctrl_buf.split(b'\\n', 1)
                        line = line.strip()
                        if not line: continue
                        parts = line.split(b';')
                        if len(parts) == 2:
                            try:
                                new_c, new_r = int(parts[0]), int(parts[1])
                                fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack('HHHH', new_r, new_c, 0, 0))
                                try: os.kill(pid, signal.SIGWINCH)
                                except ProcessLookupError: pass
                            except Exception: pass
            except OSError:
                if 3 in watched: watched.remove(3)
finally:
    try: os.close(master_fd)
    except Exception: pass
    try: os.close(3)
    except Exception: pass

# Report the shell's exit status, not this helper's.
code = 0
try:
    _, status = os.waitpid(pid, 0)
    if os.WIFEXITED(status): code = os.WEXITSTATUS(status)
    elif os.WIFSIGNALED(status): code = 128 + os.WTERMSIG(status)
except Exception: pass
sys.exit(code)
`;

  const child = spawn('python3', ['-c', pyCode, String(cols), String(rows), shell, cwd], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  child.stdin?.on('error', () => {});
  child.stdio?.[3]?.on('error', () => {});

  return {
    write(data) {
      if (child.stdin?.writable) child.stdin.write(data);
    },
    resize(newCols, newRows) {
      if (child.stdio?.[3]?.writable) {
        child.stdio[3].write(`${newCols};${newRows}\n`);
      }
    },
    onData(cb) {
      child.stdout?.on('data', (chunk) => cb(chunk));
    },
    onExit(cb) {
      child.on('exit', (exitCode, signal) => cb({ exitCode, signal }));
    },
    kill(signal) {
      try { child.stdio?.[3]?.end(); } catch {}
      child.kill(signal);
    },
  };
}
