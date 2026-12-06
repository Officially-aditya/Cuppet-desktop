// Smoke check for the agent driving Browser tab pages: `npx electron scripts/smoke-browser-agent.mjs`.
// Drives a local test page that the Browser tab never shows, the way the agent does when the panel is closed.
import { app, BrowserWindow, session, WebContentsView } from 'electron';
import { createServer } from 'node:http';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBrowserPanes } from '../src/main/browser-pane.mjs';
import { createBrowserAgent } from '../src/main/browser-agent.mjs';

const PAGE = `<!doctype html><title>Agent smoke</title>
<style>body{font:14px sans-serif;margin:0;padding:16px} #tall{height:2400px} #box{height:80px;overflow:auto;border:1px solid #999} #box div{height:400px}
#cover{position:relative} #shield{position:absolute;inset:0;background:rgba(0,0,0,.1)} .card{cursor:pointer;padding:4px;border:1px solid #ccc;width:120px}</style>
<h1>Agent smoke page</h1>
<form action="/submitted" method="get"><label for="q">Search</label> <input id="q" name="q" value="old"></form>
<textarea id="notes" aria-label="Notes"></textarea>
<label>Size <select id="size"><option value="s">Small</option><option value="m">Medium</option><option value="l">Large</option></select></label>
<label><input type="checkbox" id="agree"> I agree</label>
<button id="go" onclick="document.getElementById('out').textContent='clicked '+(++window.n||(window.n=1))">Press me</button>
<p id="out">idle</p>
<div class="card" onclick="document.getElementById('out').textContent='card'">Clickable card</div>
<div id="cover"><button id="hidden-button">Covered</button><div id="shield"></div></div>
<div id="box" aria-label="Scroll box"><div>inner</div></div>
<a href="/next">Next page</a>
<div id="keys" tabindex="0" aria-label="Key target" onkeydown="this.textContent='key '+event.key">keys</div>
<div id="tall"></div>
<p>Bottom text</p>`;

const TOOLS_PAGE = `<!doctype html><meta name="viewport" content="width=device-width"><title>Agent tools</title>
<style>body{font:14px sans-serif;margin:0;padding:16px} .box{width:140px;height:50px;border:1px solid #999;margin:8px 0}</style>
<button id="ask" onclick="document.getElementById('out').textContent='confirm '+confirm('Delete everything?')">Delete</button>
<div class="box" id="src" draggable="true" ondragstart="event.dataTransfer.setData('text/plain','card-1')">Drag source</div>
<div class="box" id="dst" aria-label="Drop zone" tabindex="0" ondragover="event.preventDefault()" ondrop="event.preventDefault();document.getElementById('out').textContent='dropped '+event.dataTransfer.getData('text/plain')">Drop zone</div>
<div class="box" id="knob" aria-label="Pointer knob" tabindex="0" style="touch-action:none">Pointer knob</div>
<label>Avatar <input type="file" id="file" onchange="document.getElementById('out').textContent='file '+[...this.files].map(f=>f.name+':'+f.size).join(',')"></label>
<button id="pick" onclick="document.getElementById('hidden-file').click()">Upload photos</button><input type="file" id="hidden-file" multiple hidden onchange="document.getElementById('out').textContent='picked '+this.files.length">
<p id="out">idle</p><p id="width"></p>
<script>
let start = null;
const knob = document.getElementById('knob');
knob.addEventListener('pointerdown', (e) => { start = e.clientX; knob.setPointerCapture(e.pointerId); });
knob.addEventListener('pointerup', (e) => { if (start !== null) document.getElementById('out').textContent = 'slid ' + (e.clientX - start > 50); start = null; });
fetch('/api/missing').catch(() => {});
</script>`;

app.whenReady().then(async () => {
  setTimeout(() => { console.log('FAIL the smoke check timed out'); app.exit(2); }, 100_000);
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    if (request.url.startsWith('/submitted')) response.end(`<title>Submitted</title><p>${new URL(request.url, 'http://x').searchParams.get('q')}</p>`);
    else if (request.url.startsWith('/next')) response.end('<title>Next</title><p>Second page</p>');
    else if (request.url.startsWith('/tools')) response.end(TOOLS_PAGE);
    else if (request.url.startsWith('/api/missing')) { response.statusCode = 404; response.end('missing'); }
    else if (request.url.startsWith('/alert')) response.end('<title>Alerting</title><script>alert("Welcome back")</script><p>after alert</p>');
    else if (request.url.startsWith('/leave')) response.end('<title>Unsaved</title><script>addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = ""; })</script><input id="draft" aria-label="Draft">');
    else response.end(PAGE);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://localhost:${server.address().port}`;
  const window = new BrowserWindow({ show: false, width: 900, height: 700 });
  await window.loadURL('data:text/html,<input id=composer autofocus><p>host</p>');
  window.showInactive();
  const panes = createBrowserPanes({ WebContentsView, session, getWindow: () => window });
  const activity = [];
  const agent = createBrowserAgent({ panes, onActivity: (event) => activity.push(event) });
  const failures = [];
  const check = (label, ok, detail = '') => { console.log(`${ok ? 'ok' : 'FAIL'} ${label}${detail ? ` -- ${detail}` : ''}`); if (!ok) failures.push(label); };
  const run = (op, args = {}) => agent.run('p1', op, { expectOrigin: origin, ...args });
  const attempt = async (op, args) => { try { return await run(op, args); } catch (error) { return { error: error.message }; } };
  const pageText = async (id) => (await panes.agentPage('p1')).contents.executeJavaScript(`document.getElementById(${JSON.stringify(id)})?.${id === 'q' || id === 'notes' || id === 'size' ? 'value' : id === 'agree' ? 'checked' : 'textContent'}`);

  let result = await run('navigate', { url: `${origin}/` });
  check('navigate loads a page the tab never showed', /Agent smoke/.test(result.text), result.text.split('\n')[0]);

  result = await run('snapshot');
  const ref = (pattern) => result.text.split('\n').find((line) => pattern.test(line))?.match(/^\[(e\d+)\]/)?.[1];
  const refs = {
    q: ref(/textbox "Search"/), notes: ref(/textbox "Notes"/), size: ref(/combobox "Size/), agree: ref(/checkbox "I agree"/),
    go: ref(/button "Press me"/), card: ref(/clickable "Clickable card"/), covered: ref(/button "Covered"/), box: ref(/Scroll box/), next: ref(/link "Next page"/), keys: ref(/Key target/),
  };
  check('snapshot lists the controls with refs', Object.values(refs).every(Boolean), JSON.stringify(refs));
  check('snapshot includes headings and text', /heading "Agent smoke page" level=1/.test(result.text) && /text "idle"/.test(result.text));

  result = await run('click', { ref: refs.go });
  check('click fires the button handler', (await pageText('out')) === 'clicked 1', result.text.split('\n')[0]);
  await run('click', { ref: refs.card });
  check('click reaches a cursor:pointer element', (await pageText('out')) === 'card');
  result = await attempt('click', { ref: refs.covered });
  check('a covered element is refused', /covered by/.test(result.error ?? ''), result.error);
  await run('click', { ref: refs.agree });
  check('click toggles a checkbox', (await pageText('agree')) === true);

  result = await run('type', { ref: refs.notes, text: 'hello world' });
  check('type replaces a textarea value', (await pageText('notes')) === 'hello world', result.text.split('\n')[0]);
  result = await run('type', { ref: refs.notes, text: '!', clear: false });
  check('type with clear: false appends', (await pageText('notes')) === 'hello world!');
  await run('select', { ref: refs.size, values: ['Large'] });
  check('select picks an option by label', (await pageText('size')) === 'l');
  await run('click', { ref: refs.keys });
  await run('press', { key: 'ArrowDown' });
  check('press sends a key to the focused element', (await pageText('keys')) === 'key ArrowDown', await pageText('keys'));

  result = await run('scroll', { direction: 'down' });
  check('scroll moves the page', /Scrolled the page down/.test(result.text), result.text);
  result = await run('scroll', { ref: refs.box, direction: 'down', amount: 100 });
  check('scroll moves an inner container', /Scrolled .*Scroll box/.test(result.text), result.text);

  result = await run('screenshot');
  check(`screenshot of a hidden page (${result.image?.width}x${result.image?.height})`, result.image?.dataUrl?.startsWith('data:image/jpeg;base64,') && result.image.width >= 1000);

  result = await run('evaluate', { expression: '() => ({ title: document.title, n: window.n })' });
  check('evaluate runs in the page', /"title": "Agent smoke"/.test(result.text) && /"n": 1/.test(result.text), result.text);
  result = await attempt('evaluate', { expression: '() => { throw new Error("boom") }' });
  check('evaluate reports what a script threw', /threw: Error: boom/.test(result.error ?? ''), result.error);
  result = await attempt('evaluate', { expression: 'if (true) {' });
  check('evaluate reports a syntax error', /could not run/.test(result.error ?? ''), result.error);

  result = await run('snapshot');
  const qRef = result.text.split('\n').find((line) => /textbox "Search"/.test(line))?.match(/^\[(e\d+)\]/)?.[1];
  check('refs stay stable across snapshots', qRef === refs.q);
  result = await run('type', { ref: refs.q, text: 'cuppet agent', submit: true });
  check('type with submit submits the form', /Submitted/.test(result.text) && panes.state('p1').url.includes('q=cuppet+agent'), result.text.replace(/\n/g, ' | '));
  result = await run('wait', { text: 'cuppet agent', timeoutMs: 3000 });
  check('wait finds text', /Found/.test(result.text), result.text);
  result = await attempt('click', { ref: refs.go });
  check('refs from a previous page are stale', /no longer on the page/.test(result.error ?? ''), result.error);

  result = await run('navigate', { action: 'back' });
  check('navigate back', /Agent smoke/.test(result.text), result.text.split('\n')[0]);
  result = await attempt('click', { ref: 'e1', expectOrigin: 'https://example.com' });
  check('a request for another origin is refused', /moved to/.test(result.error ?? ''), result.error);

  // Dialogs, the network log, page size, uploads and drags go through the DevTools session.
  result = await run('navigate', { url: `${origin}/tools` });
  check('navigate to the tools page', /Agent tools/.test(result.text), result.text.split('\n')[0]);
  result = await run('snapshot');
  const toolRef = (pattern) => result.text.split('\n').find((line) => pattern.test(line))?.match(/^\[(e\d+)\]/)?.[1];
  const tools = { ask: toolRef(/button "Delete"/), src: toolRef(/Drag source/), dst: toolRef(/Drop zone/), knob: toolRef(/Pointer knob/), file: toolRef(/button "Avatar/), pick: toolRef(/button "Upload photos"/) };
  check('tools page refs', Object.values(tools).every(Boolean), JSON.stringify(tools) + ' ' + result.text.split('\n').filter((l) => l.startsWith('[')).join(' / '));

  result = await run('network');
  check('network lists the failed request', /GET 404 .*\/api\/missing/.test(result.text), result.text.replace(/\n/g, ' | '));
  result = await run('network', { failedOnly: false, contains: '/tools' });
  check('network can list every request', /GET 200 .*\/tools \(Document\)/.test(result.text), result.text.replace(/\n/g, ' | '));

  result = await run('click', { ref: tools.ask });
  check('a click that opens a confirm reports the dialog', /confirm dialog: "Delete everything\?"/.test(result.text), result.text.replace(/\n/g, ' | '));
  result = await attempt('snapshot');
  check('other tools are refused while the dialog is open', /cuppet_browser_dialog/.test(result.error ?? ''), result.error);
  result = await run('status');
  check('status reports the open dialog', /confirm dialog/.test(result.text), result.text.replace(/\n/g, ' | '));
  result = await run('dialog', { accept: false });
  check('dialog dismisses the confirm', /Dismissed a confirm dialog/.test(result.text) && (await pageText('out')) === 'confirm false', `${result.text.split('\n')[0]} / ${await pageText('out')}`);
  result = await attempt('dialog', {});
  check('dialog with none open explains', /No dialog is open/.test(result.error ?? ''), result.error);

  result = await run('drag', { fromRef: tools.src, toRef: tools.dst });
  check('drag performs HTML drag and drop', (await pageText('out')) === 'dropped card-1', `${result.text.split('\n')[0]} / ${await pageText('out')}`);
  const knobBox = await (await panes.agentPage('p1')).contents.executeJavaScript("(() => { const r = document.getElementById('knob').getBoundingClientRect(); return { x: r.x + 10, y: r.y + r.height / 2 }; })()");
  await run('screenshot');
  const shot = (await run('screenshot')).image;
  const toShot = (value, axis) => value * (axis === 'x' ? shot.width / 1280 : shot.height / 800);
  result = await run('drag', { fromX: toShot(knobBox.x, 'x'), fromY: toShot(knobBox.y, 'y'), toX: toShot(knobBox.x + 120, 'x'), toY: toShot(knobBox.y, 'y') });
  check('drag by position moves a pointer control', (await pageText('out')) === 'slid true', `${result.text.split('\n')[0]} / ${await pageText('out')}`);

  const fixture = join(tmpdir(), `cuppet-agent-upload-${process.pid}.txt`);
  writeFileSync(fixture, 'hello upload');
  result = await run('upload', { ref: tools.file, files: [fixture] });
  check('upload sets a file input', (await pageText('out')) === `file ${fixture.split(/[\\/]/).pop()}:12`, `${result.text.split('\n')[0]} / ${await pageText('out')}`);
  result = await run('upload', { ref: tools.pick, files: [fixture, fixture] });
  check('upload answers the chooser a button opens', (await pageText('out')) === 'picked 2', `${result.text.split('\n')[0]} / ${await pageText('out')}`);
  result = await attempt('upload', { ref: tools.dst, files: [fixture] });
  check('upload on an element that opens no chooser is refused', /did not open a file chooser/.test(result.error ?? ''), result.error);
  result = await attempt('upload', { ref: tools.ask, files: [fixture] });
  check('upload on an element that opens a dialog says so', /opened a dialog instead/.test(result.error ?? ''), result.error);
  await run('dialog', { accept: false });
  rmSync(fixture, { force: true });

  result = await run('resize', { width: 390, height: 600, mobile: true });
  check('resize sets a phone size', /390×600 CSS pixels, with mobile layout/.test(result.text), result.text);
  result = await run('screenshot');
  check('a screenshot shows only the resized page', result.image && Math.abs(result.image.width / result.image.height - 390 / 600) < 0.02, `${result.image?.width}x${result.image?.height}`);
  result = await run('navigate', { url: `${origin}/tools` });
  const innerWidth = await (await panes.agentPage('p1')).contents.executeJavaScript('innerWidth');
  check('the size stays after navigating', innerWidth === 390, String(innerWidth));
  result = await run('status');
  check('status reports the page size', /set to 390×600/.test(result.text), result.text.replace(/\n/g, ' | '));
  result = await run('resize', { width: 2400, height: 1600 });
  check('a size larger than the tab is drawn scaled down', /drawn at \d+%/.test(result.text), result.text);
  result = await run('resize', { reset: true });
  check('resize reset', /own size again: 1280×800/.test(result.text), result.text);
  result = await attempt('resize', { width: 50, height: 50 });
  check('resize refuses a tiny size', /whole-number width/.test(result.error ?? ''), result.error);

  result = await run('navigate', { url: `${origin}/alert` });
  check('an alert while loading is reported by navigate', /alert dialog: "Welcome back"/.test(result.text), result.text.replace(/\n/g, ' | '));
  result = await run('dialog', {});
  check('accepting the alert lets the page finish', /Accepted an alert dialog/.test(result.text) && /Alerting/.test(result.text), result.text.replace(/\n/g, ' | '));

  result = await run('navigate', { url: `${origin}/leave` });
  result = await run('snapshot');
  const draft = result.text.split('\n').find((line) => /textbox "Draft"/.test(line))?.match(/^\[(e\d+)\]/)?.[1];
  await run('click', { ref: draft });
  await run('type', { ref: draft, text: 'unsaved words' });
  result = await run('navigate', { url: `${origin}/next` });
  check('a page that asks "Leave site?" stays open', /stayed open/.test(result.text) && panes.state('p1').url.endsWith('/leave'), result.text.replace(/\n/g, ' | '));
  result = await run('navigate', { url: `${origin}/next`, force: true });
  check('force leaves the page', /Second page|Next/.test(result.text) && panes.state('p1').url.endsWith('/next'), result.text.replace(/\n/g, ' | '));

  const composerFocused = await window.webContents.executeJavaScript('document.activeElement?.id');
  check('the Cuppet window keeps its own focus', composerFocused === 'composer', composerFocused);
  check('activity was reported', activity.some((event) => event.phase === 'start') && activity.every((event) => event.projectId === 'p1'));

  panes.show('p1', { x: 400, y: 40, width: 270, height: 360 }, 'tablet');
  await run('navigate', { url: `${origin}/` });
  result = await run('resize', { width: 420, height: 640 });
  check('agent can set a custom viewport from a device preset', /420×640/.test(result.text), result.text);
  result = await run('resize', { reset: true });
  check('reset returns to the selected Tablet viewport', /768×1024/.test(result.text), result.text);
  result = await run('snapshot');
  await run('click', { ref: ref(/button "Press me"/) });
  check('agent click uses the scale of the selected viewport', (await pageText('out')) === 'clicked 1');

  server.close();
  panes.destroyAll();
  window.destroy();
  app.exit(failures.length ? 1 : 0);
});
