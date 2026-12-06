import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  COMMON_DEV_PORTS,
  devServerCandidates,
  htmlTitle,
  isLocalListenHost,
  listDevServers,
  listListeningSockets,
  parseListenAddress,
  parseLsof,
  parseNetstat,
  parseSs,
  parseTasklist,
  probeHttp,
} from '../src/main/dev-servers.mjs';

test('listen addresses from lsof, ss and netstat are split into host and port', () => {
  assert.deepEqual(parseListenAddress('*:3000'), { host: '*', port: 3000 });
  assert.deepEqual(parseListenAddress('[::1]:5173'), { host: '::1', port: 5173 });
  assert.deepEqual(parseListenAddress('[fe80::1%lo0]:8080'), { host: 'fe80::1', port: 8080 });
  assert.deepEqual(parseListenAddress('127.0.0.1:65535'), { host: '127.0.0.1', port: 65535 });
  assert.equal(parseListenAddress('127.0.0.1:0'), null);
  assert.equal(parseListenAddress('127.0.0.1:70000'), null);
  assert.equal(parseListenAddress('nonsense'), null);
  for (const host of ['*', '0.0.0.0', '::', '127.0.0.1', '127.0.1.1', '::1', 'localhost']) assert.equal(isLocalListenHost(host), true, host);
  assert.equal(isLocalListenHost('192.168.1.20'), false);
});

test('lsof, ss and netstat output become listening sockets', () => {
  const lsof = 'p101\ncnode\nn*:3000\nn[::1]:3000\np202\ncpostgres\nn127.0.0.1:5432\n';
  assert.deepEqual(parseLsof(lsof), [
    { host: '*', port: 3000, pid: 101, process: 'node' },
    { host: '::1', port: 3000, pid: 101, process: 'node' },
    { host: '127.0.0.1', port: 5432, pid: 202, process: 'postgres' },
  ]);
  const ss = 'LISTEN 0 511 0.0.0.0:5173 0.0.0.0:* users:(("node",pid=77,fd=20))\nLISTEN 0 128 [::]:22 [::]:*\n';
  assert.deepEqual(parseSs(ss), [
    { host: '0.0.0.0', port: 5173, pid: 77, process: 'node' },
    { host: '::', port: 22, pid: 0, process: '' },
  ]);
  const netstat = '  Proto  Local Address  Foreign Address  State  PID\n  TCP    0.0.0.0:8080   0.0.0.0:0        LISTENING  4242\n  TCP    127.0.0.1:9000 127.0.0.1:5000   ESTABLISHED  9\n';
  assert.deepEqual(parseNetstat(netstat), [{ host: '0.0.0.0', port: 8080, pid: 4242, process: '' }]);
  // German Windows prints ABHÖREN for LISTENING; the foreign port 0 still marks it.
  const german = '  TCP    127.0.0.1:5173  0.0.0.0:0  ABHÖREN  31\r\n  TCP    [::]:3000  [::]:0  ABHÖREN  32\r\n  TCP    127.0.0.1:5173  127.0.0.1:50000  HERGESTELLT  31\r\n';
  assert.deepEqual(parseNetstat(german), [
    { host: '127.0.0.1', port: 5173, pid: 31, process: '' },
    { host: '::', port: 3000, pid: 32, process: '' },
  ]);
  const tasklist = '"System Idle Process","0","Services","0","8 K"\r\n"node.exe","31","Console","1","52.100 K"\r\n"Cuppet.exe","32","Console","1","90.000 K"\r\n';
  assert.deepEqual([...parseTasklist(tasklist)], [[0, 'System Idle Process'], [31, 'node'], [32, 'Cuppet']]);
});

test('candidates are local, unprivileged, not Cuppet itself, and one per port', () => {
  const candidates = devServerCandidates([
    { host: '::1', port: 3000, pid: 1, process: 'node' },
    { host: '*', port: 3000, pid: 1, process: 'node' },
    { host: '127.0.0.1', port: 80, pid: 2, process: 'nginx' },
    { host: '192.168.1.5', port: 4000, pid: 3, process: 'node' },
    { host: '127.0.0.1', port: 5000, pid: 99, process: 'node' },
    { host: '127.0.0.1', port: 6000, pid: 4, process: 'Electron Helper' },
    { host: '127.0.0.1', port: 7000, pid: 5, process: 'cuppet-runtime' },
    { host: '::1', port: 8000, pid: 6, process: 'python3' },
  ], { ownPid: 99 });
  assert.deepEqual(candidates, [
    { port: 3000, host: '127.0.0.1', process: 'node' },
    { port: 8000, host: '::1', process: 'python3' },
  ]);
});

test('page titles are read from HTML and tidied', () => {
  assert.equal(htmlTitle('<html><head><title>\n  Vite &amp; React  </title></head>'), 'Vite & React');
  assert.equal(htmlTitle('<TITLE data-x="1">Docs</TITLE>'), 'Docs');
  assert.equal(htmlTitle('<p>no title</p>'), '');
  assert.equal(htmlTitle(`<title>${'x'.repeat(500)}</title>`).length, 120);
});

test('the listing tool is chosen by platform, and a missing tool gives null', async () => {
  const calls = [];
  const exec = (outputs) => async (command, args) => { calls.push([command, ...args].join(' ')); return outputs[command] ?? null; };
  assert.deepEqual(await listListeningSockets({ platform: 'win32', exec: exec({ netstat: '  TCP  127.0.0.1:3000  0.0.0.0:0  LISTENING  5\n', tasklist: '"node.exe","5","Console","1","1 K"\n' }) }), [{ host: '127.0.0.1', port: 3000, pid: 5, process: 'node' }]);
  assert.deepEqual(await listListeningSockets({ platform: 'linux', exec: exec({ ss: 'LISTEN 0 1 127.0.0.1:4000 0.0.0.0:*\n' }) }), [{ host: '127.0.0.1', port: 4000, pid: 0, process: '' }]);
  assert.equal(await listListeningSockets({ platform: 'darwin', exec: exec({}) }), null);
  assert.deepEqual(calls, ['netstat -ano -p TCP', 'tasklist /fo csv /nh', 'lsof -nP -iTCP -sTCP:LISTEN -Fpcn', 'ss -ltnpH', 'lsof -nP -iTCP -sTCP:LISTEN -Fpcn']);
});

test('on Windows, Cuppet itself is left out by process name, and a missing tasklist keeps the ports', async () => {
  const netstat = '  TCP  127.0.0.1:3000  0.0.0.0:0  LISTENING  5\n  TCP  127.0.0.1:7000  0.0.0.0:0  LISTENING  6\n';
  const tasklist = '"node.exe","5","Console","1","1 K"\n"Cuppet.exe","6","Console","1","1 K"\n';
  const probed = [];
  const probe = async ({ port }) => { probed.push(port); return { title: '' }; };
  const listed = await listDevServers({ platform: 'win32', exec: async (command) => ({ netstat, tasklist })[command] ?? null, probe, ownPid: -1 });
  assert.deepEqual(listed.map((server) => [server.port, server.process]), [[3000, 'node']]);
  const unnamed = await listListeningSockets({ platform: 'win32', exec: async (command) => (command === 'netstat' ? netstat : null) });
  assert.deepEqual(unnamed.map((socket) => [socket.port, socket.process]), [[3000, ''], [7000, '']]);
});

test('only ports that answer over HTTP are listed, and common ports are probed without a listing tool', async () => {
  const probed = [];
  const probe = async ({ port }) => { probed.push(port); return port === 5173 ? { title: 'App' } : port === 3000 ? { title: '' } : null; };
  const listed = await listDevServers({
    platform: 'darwin',
    exec: async () => 'p1\ncnode\nn*:5173\np2\ncnode\nn*:3000\np3\ncredis\nn127.0.0.1:6379\n',
    probe,
    ownPid: -1,
  });
  assert.deepEqual(listed, [
    { port: 3000, url: 'http://localhost:3000/', process: 'node', title: '' },
    { port: 5173, url: 'http://localhost:5173/', process: 'node', title: 'App' },
  ]);
  assert.deepEqual(probed.sort((a, b) => a - b), [3000, 5173, 6379]);

  probed.length = 0;
  const fallback = await listDevServers({ platform: 'darwin', exec: async () => null, probe, ownPid: -1 });
  assert.deepEqual(probed, COMMON_DEV_PORTS);
  assert.deepEqual(fallback.map((server) => server.port), [3000, 5173]);
});

test('the HTTP probe reads the title of a real server and gives null when nothing answers', async (t) => {
  const server = createServer((req, res) => {
    if (req.url !== '/') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Local app</title><body>hello</body>');
  });
  const json = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
  await Promise.all([server, json].map((item) => new Promise((resolve) => item.listen(0, '127.0.0.1', resolve))));
  t.after(() => { server.close(); json.close(); });
  assert.deepEqual(await probeHttp({ host: '127.0.0.1', port: server.address().port }), { title: 'Local app' });
  assert.deepEqual(await probeHttp({ host: '127.0.0.1', port: json.address().port }), { title: '' });

  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const port = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  assert.equal(await probeHttp({ host: '127.0.0.1', port }, { timeoutMs: 500 }), null);
});
