// Finds web servers listening on this machine, so the Browser tab can offer them instead of
// making the user type the address. Listening ports come from lsof (macOS, Linux), ss (Linux)
// or netstat (Windows); each one is then asked for `/` over HTTP, and only ports that answer
// like a web server are listed. Nothing here sends data anywhere but 127.0.0.1 and ::1.
import { execFile } from 'node:child_process';
import { request } from 'node:http';

/** Ports probed when the system tools are missing: the defaults of common dev servers. */
export const COMMON_DEV_PORTS = [3000, 3001, 3002, 4000, 4200, 4321, 5000, 5173, 5174, 5500, 6006, 8000, 8080, 8081, 8888, 9000];
const MAX_CANDIDATES = 48;
const LIST_TIMEOUT_MS = 2500;
const PROBE_TIMEOUT_MS = 800;
const TITLE_BYTES = 32 * 1024;
// Cuppet's own processes are not the user's dev servers.
const OWN_PROCESS = /^(?:cuppet|electron)\b/i;

/** `host:port` as printed by lsof, ss or netstat, split into its parts. */
export function parseListenAddress(value) {
  const text = String(value ?? '').trim();
  const match = /^(.*):(\d{1,5})$/.exec(text);
  if (!match) return null;
  const port = Number(match[2]);
  if (!(port > 0 && port < 65536)) return null;
  const host = match[1].replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  return { host, port };
}

/** Addresses reachable as localhost: loopback, or every interface. */
export function isLocalListenHost(host) {
  return ['*', '0.0.0.0', '::', '127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1'].includes(host) || /^127\./.test(host);
}

/** Listening TCP sockets from `lsof -nP -iTCP -sTCP:LISTEN -Fpcn`. */
export function parseLsof(output) {
  const sockets = [];
  let pid = 0;
  let command = '';
  for (const line of String(output ?? '').split('\n')) {
    const field = line[0];
    const value = line.slice(1).trim();
    if (field === 'p') { pid = Number(value) || 0; command = ''; }
    else if (field === 'c') command = value;
    else if (field === 'n') {
      const address = parseListenAddress(value);
      if (address) sockets.push({ ...address, pid, process: command });
    }
  }
  return sockets;
}

/** Listening TCP sockets from `ss -ltnpH`. */
export function parseSs(output) {
  const sockets = [];
  for (const line of String(output ?? '').split('\n')) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 4) continue;
    const local = columns[0] === 'LISTEN' ? columns[3] : columns[2];
    const address = parseListenAddress(local);
    if (!address) continue;
    const users = /users:\(\("([^"]*)",pid=(\d+)/.exec(line);
    sockets.push({ ...address, pid: users ? Number(users[2]) : 0, process: users ? users[1] : '' });
  }
  return sockets;
}

/**
 * Listening TCP sockets from `netstat -ano -p TCP` (Windows). The state column is translated on
 * non-English Windows (ABHÖREN, ESCUCHANDO...), so a listening socket is recognised by its
 * foreign address instead: only listening sockets have foreign port 0.
 */
export function parseNetstat(output) {
  const sockets = [];
  for (const line of String(output ?? '').split('\n')) {
    const columns = line.trim().split(/\s+/);
    if (columns[0]?.toUpperCase() !== 'TCP' || columns.length < 5) continue;
    if (columns[3].toUpperCase() !== 'LISTENING' && !/:0$/.test(columns[2])) continue;
    const address = parseListenAddress(columns[1]);
    if (address) sockets.push({ ...address, pid: Number(columns[4]) || 0, process: '' });
  }
  return sockets;
}

/** Process names by PID from `tasklist /fo csv /nh` (Windows), without the `.exe`. */
export function parseTasklist(output) {
  const names = new Map();
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const match = /^"([^"]*)","(\d+)"/.exec(line.trim());
    if (match) names.set(Number(match[2]), match[1].replace(/\.exe$/i, ''));
  }
  return names;
}

function run(command, args) {
  return new Promise((resolve) => {
    try {
      execFile(command, args, { timeout: LIST_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
        // lsof exits 1 when nothing matches; its output is still usable.
        resolve(error && !stdout ? null : String(stdout ?? ''));
      });
    } catch {
      resolve(null);
    }
  });
}

/** Listening sockets on this machine, or null when no system tool could list them. */
export async function listListeningSockets({ platform = process.platform, exec = run } = {}) {
  if (platform === 'win32') {
    const output = await exec('netstat', ['-ano', '-p', 'TCP']);
    if (output === null) return null;
    const sockets = parseNetstat(output);
    // netstat gives only PIDs. The names let Cuppet's own processes be left out, as elsewhere.
    if (sockets.some((socket) => socket.pid)) {
      const tasks = await exec('tasklist', ['/fo', 'csv', '/nh']);
      const names = tasks === null ? new Map() : parseTasklist(tasks);
      for (const socket of sockets) socket.process = names.get(socket.pid) ?? '';
    }
    return sockets;
  }
  const lsof = await exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn']);
  if (lsof !== null) return parseLsof(lsof);
  if (platform === 'linux') {
    const ss = await exec('ss', ['-ltnpH']);
    if (ss !== null) return parseSs(ss);
  }
  return null;
}

/** The ports worth probing: local, unprivileged, not Cuppet's own, one entry per port. */
export function devServerCandidates(sockets, { ownPid = process.pid } = {}) {
  const byPort = new Map();
  for (const socket of sockets) {
    if (!isLocalListenHost(socket.host) || socket.port < 1024) continue;
    if (socket.pid && socket.pid === ownPid) continue;
    if (OWN_PROCESS.test(socket.process || '')) continue;
    const existing = byPort.get(socket.port);
    // Prefer the IPv4 loopback address, which every dev server answers on when it listens there.
    const host = socket.host === '::1' ? '::1' : '127.0.0.1';
    if (!existing) byPort.set(socket.port, { port: socket.port, host, process: socket.process || '' });
    else if (existing.host === '::1' && host !== '::1') existing.host = host;
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port).slice(0, MAX_CANDIDATES);
}

/** The text of the first <title> in an HTML document, tidied, or ''. */
export function htmlTitle(html) {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html ?? ''));
  if (!match) return '';
  return match[1]
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim().slice(0, 120);
}

/** Asks `/` on one port. Resolves to `{ title }` when an HTTP server answers, otherwise null. */
export function probeHttp({ host, port }, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    let req;
    try {
      req = request({ host, port, path: '/', method: 'GET', timeout: timeoutMs, headers: { Accept: 'text/html,*/*', Connection: 'close' } }, (res) => {
        const html = /html/i.test(String(res.headers['content-type'] ?? ''));
        if (!html) {
          res.resume();
          done({ title: '' });
          req.destroy();
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length >= TITLE_BYTES || /<\/title>/i.test(body)) {
            done({ title: htmlTitle(body) });
            req.destroy();
          }
        });
        res.on('end', () => done({ title: htmlTitle(body) }));
        res.on('error', () => done({ title: htmlTitle(body) }));
      });
    } catch {
      done(null);
      return;
    }
    req.on('timeout', () => { req.destroy(); done(null); });
    req.on('error', () => done(null));
    req.end();
  });
}

/**
 * Web servers on this machine, as `{ port, url, process, title }`, lowest port first.
 * Falls back to probing COMMON_DEV_PORTS when the listening ports cannot be listed.
 */
export async function listDevServers({ platform = process.platform, exec, probe = probeHttp, ownPid = process.pid } = {}) {
  const sockets = await listListeningSockets({ platform, ...(exec ? { exec } : {}) }).catch(() => null);
  const candidates = sockets
    ? devServerCandidates(sockets, { ownPid })
    : COMMON_DEV_PORTS.map((port) => ({ port, host: '127.0.0.1', process: '' }));
  const results = await Promise.all(candidates.map(async (candidate) => {
    const answer = await probe(candidate).catch(() => null);
    if (!answer) return null;
    return { port: candidate.port, url: `http://localhost:${candidate.port}/`, process: candidate.process, title: answer.title || '' };
  }));
  return results.filter(Boolean);
}
