import { BrowserWindow, screen } from 'electron';

export async function showDesktopIndicator(title, stop) {
  const { x, y, width } = screen.getPrimaryDisplay().workArea;
  const win = new BrowserWindow({
    x: x + width - 362,
    y: y + 12,
    width: 350,
    height: 62,
    show: false,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    ...(process.platform === 'darwin' ? { type: 'panel' } : { skipTaskbar: true }),
    backgroundColor: '#192324',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.setAlwaysOnTop(true, 'floating');
  // The Mac panel can float over full-screen apps. Letting Electron change
  // the process type here hides all of Cuppet from the Dock and Cmd-Tab.
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.on('closed', stop);
  win.webContents.on('render-process-gone', stop);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => {
    event.preventDefault();
    stop();
  });
  const safe = title.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>body{margin:0;padding:11px 14px;display:flex;gap:12px;align-items:center;color:white;font:13px system-ui;-webkit-app-region:drag}
    main{min-width:0;flex:1}div{white-space:nowrap;text-overflow:ellipsis;overflow:hidden;margin-top:3px}b{color:#8be8c4;font-size:12px}
    a{background:#ffd7ce;color:#682619;text-decoration:none;padding:7px 14px;border-radius:8px;font-weight:600;-webkit-app-region:no-drag}</style>
    <main><b>● Cuppet Desktop Use</b><div>${safe}</div></main><a href="https://stop.invalid/">Stop</a>`;
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    win.showInactive();
    if (!win.isVisible()) throw new Error('Cannot show desktop controls.');
    return {
      close: () => {
        if (!win.isDestroyed()) win.destroy();
      },
      activity: (state) => {
        if (!win.isDestroyed())
          void win.webContents
            .executeJavaScript("document.querySelector('b').textContent=" + JSON.stringify('● Cuppet · ' + state))
            .catch(stop);
      },
    };
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
}
