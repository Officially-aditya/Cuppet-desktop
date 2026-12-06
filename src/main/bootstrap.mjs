import { app, BrowserWindow, ipcMain, session, shell } from 'electron';
import { createIpcRegistrar } from './ipc-boundary.mjs';
import { installCodexAuthIpc } from './codex-auth.mjs';
import { installMacAutoUpdater } from './auto-update.mjs';
import { applyLocalCliEnvironment } from '../runtime/local-cli-environment.mjs';
import { BROWSER_PARTITION } from './browser-pane.mjs';

if (process.platform === 'win32' && !app.commandLine.hasSwitch('force-color-profile')) {
  app.commandLine.appendSwitch('force-color-profile', 'srgb');
}

const singleInstance = app.requestSingleInstanceLock();

if (!singleInstance) {
  app.quit();
} else {
  // LaunchServices/Finder starts macOS apps with launchd's reduced PATH. Recover
  // only the user's login-shell PATH before importing the desktop runtime so the
  // runtime child and Settings probes resolve the same local CLIs as Terminal.
  applyLocalCliEnvironment();

  if (process.env.CUPPET_INTERNAL_GUI_CLI_SMOKE === '1') {
    // Acceptance mode intentionally crosses the same bootstrap -> runtime-child
    // boundary as the real app, but does not construct renderer/Settings state.
    await import('./gui-cli-smoke-entry.mjs');
  } else {
    installSecurityGuards();
    installCodexAuthIpc(createIpcRegistrar({ ipcMain, getWindow: () => BrowserWindow.getAllWindows()[0], rendererUrl: new URL('../../dist-renderer/index.html', import.meta.url).href }));
    app.on('second-instance', () => {
      const window = BrowserWindow.getAllWindows()[0];
      if (!window) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    });
    await import('./main.mjs');
    app.whenReady().then(() => installMacAutoUpdater()).catch(() => undefined);
  }
}

function installSecurityGuards() {
  app.on('web-contents-created', (_event, contents) => {
    // Pages in the workspace panel's Browser tab may browse the web; browser-pane.mjs sets their own
    // policy (http and https only, sandboxed, no permissions, no new windows).
    if (contents.session === session.fromPartition(BROWSER_PARTITION)) return;
    contents.setWindowOpenHandler(({ url }) => {
      if (safeExternalUrl(url)) void shell.openExternal(url).catch(() => undefined);
      return { action: 'deny' };
    });
    contents.on('will-navigate', (event, url) => {
      const current = contents.getURL();
      if (!sameLocalDocument(current, url)) event.preventDefault();
    });
  });

  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
  });
}

function sameLocalDocument(current, next) {
  try {
    const currentUrl = new URL(current);
    const nextUrl = new URL(next);
    return currentUrl.protocol === 'file:' && nextUrl.protocol === 'file:' && currentUrl.pathname === nextUrl.pathname;
  } catch {
    return false;
  }
}

function safeExternalUrl(value) {
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
}
