// Manual smoke check for the Browser tab's native pages: `npx electron scripts/smoke-browser-pane.mjs`.
// Loads a local page and a refused port in a real WebContentsView and prints the reported states.
import { app, BrowserWindow, session, WebContentsView } from 'electron';
import { createServer } from 'node:http';
import { createBrowserPanes } from '../src/main/browser-pane.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

app.whenReady().then(async () => {
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end('<!doctype html><meta name="viewport" content="width=device-width"><title>Smoke page</title><a id="next" href="/next">next</a>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const window = new BrowserWindow({ show: false, width: 900, height: 700 });
  await window.loadURL('data:text/html,<p>host</p>');
  // Pages of a window that was never shown have no surface to capture.
  window.showInactive();
  const states = [];
  const panes = createBrowserPanes({ WebContentsView, session, getWindow: () => window, send: (state) => states.push(state) });
  const failures = [];
  const check = (label, ok) => { console.log(`${ok ? 'ok' : 'FAIL'} ${label}`); if (!ok) failures.push(label); };

  panes.navigate('p1', String(port));
  panes.show('p1', { x: 400, y: 40, width: 480, height: 600 });
  await wait(1500);
  let state = panes.state('p1');
  check(`page loads (${state.url}, "${state.title}")`, state.url === `http://localhost:${port}/` && state.title === 'Smoke page' && !state.error);
  check('secure for localhost', state.secure === true);

  const shot = await panes.capture('p1').catch((error) => ({ error }));
  check(`capture returns a PNG of the page (${shot.error?.message ?? `${shot.width}x${shot.height}`})`, !shot.error && shot.dataUrl.startsWith('data:image/png;base64,') && shot.width >= 480 && shot.height >= 600 && shot.url === state.url);
  panes.hide('p1');
  let hiddenRefused = false;
  try { await panes.capture('p1'); } catch { hiddenRefused = true; }
  check('a hidden page is not captured', hiddenRefused);
  panes.show('p1', { x: 400, y: 40, width: 480, height: 600 });

  const { contents } = await panes.agentPage('p1');
  const readViewport = () => contents.executeJavaScript('({ width: innerWidth, height: innerHeight, tablet: matchMedia("(min-width: 768px)").matches })');
  for (const [preset, width, height] of [['tablet', 768, 1024], ['mobile', 390, 844]]) {
    // The visible native view is smaller than either simulated viewport.
    panes.show('p1', { x: 400, y: 40, width: 270, height: 360 }, preset);
    await wait(350);
    const viewport = await readViewport();
    check(`${preset} viewport uses ${width}×${height} CSS pixels (got ${viewport.width}×${viewport.height})`,
      viewport.width === width && viewport.height === height && viewport.tablet === (preset === 'tablet'));
  }
  panes.show('p1', { x: 400, y: 40, width: 480, height: 600 }, 'full');
  await wait(350);
  const full = await readViewport();
  check('full viewport follows the visible pane', full.width === 480 && full.height === 600 && !full.tablet);

  panes.navigate('p1', `localhost:${port}/next`);
  await wait(800);
  state = panes.state('p1');
  check('history can go back', state.canGoBack === true);
  panes.command('p1', 'back');
  await wait(800);
  check('back returns to the first page', panes.state('p1').url === `http://localhost:${port}/`);

  server.close();
  panes.navigate('p1', 'localhost:1');
  await wait(1500);
  state = panes.state('p1');
  check(`refused port reports an error (${state.error?.description})`, Boolean(state.error));

  const agent = session.fromPartition('persist:cuppet-browser').getUserAgent();
  check(`user agent has no Electron token (${agent})`, !/Electron\//.test(agent));
  check('states were pushed', states.length > 3);
  panes.destroyAll();
  window.destroy();
  app.exit(failures.length ? 1 : 0);
});
