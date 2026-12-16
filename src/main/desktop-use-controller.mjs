import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { supportsDesktopImages, validDesktopApp } from '../shared/desktop-use.mjs';

export const STOP_KEY = process.platform === 'darwin' ? 'Command+Shift+Escape' : 'Control+Alt+Shift+S';
const stopped = () => new Error('Desktop use stopped.');
const labels = { observe: 'Observe', foreground: 'Foreground control', background: 'Background control' };
const providerId = (provider) => provider.providerID || provider.primary?.providerID;
const aliases = new Map([
  ['google chrome', 'chrome'], ['brave browser', 'brave'], ['microsoft edge', 'edge'], ['msedge', 'edge'],
  ['com.apple.safari', 'safari'], ['apple safari', 'safari'],
  ['visual studio code', 'code'], ['vs code', 'code'], ['file explorer', 'explorer'],
]);
function appKey(name) {
  const key = name.trim().toLowerCase().replace(/\.(app|exe)$/, '');
  return aliases.get(key) ?? key;
}

export class DesktopPipe {
  #child;
  #pending;
  #data = '';
  #closed = false;
  constructor(binary, onExit) {
    const child = (this.#child = spawn(binary, [], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      // Development builds can share an executable name with other Electron apps.
      env: { ...process.env, CUPPET_DESKTOP_OWNER_PID: String(process.pid) },
    }));
    const died = () => {
      if (this.#closed) return;
      this.close();
      onExit();
    };
    child.on('error', died);
    child.on('exit', died);
    child.stdin.on('error', died);
    child.stdout.on('error', died);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.#data += chunk;
      if (!this.#pending || this.#data.length > 5_000_000) return died();
      if (!this.#data.includes('\n')) return;
      try {
        const reply = JSON.parse(this.#data);
        this.#data = '';
        if (typeof reply.ok !== 'boolean') return died();
        this.#pending.resolve(reply);
      } catch {
        died();
      }
    });
  }
  request(payload) {
    if (this.#closed || this.#pending) throw stopped();
    const line = JSON.stringify(payload) + '\n';
    if (Buffer.byteLength(line) > 16384) throw stopped();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(), payload.op === 'list' ? 25000 : 12000);
      this.#pending = {
        resolve: (reply) => {
          clearTimeout(timer);
          this.#pending = null;
          resolve(reply);
        },
        reject: () => {
          clearTimeout(timer);
          reject(stopped());
        },
      };
      this.#child.stdin.write(line);
    });
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#pending?.reject();
    this.#pending = null;
    this.#data = '';
    this.#child.kill('SIGKILL');
  }
}

export class DesktopController {
  #active;
  #enabled = false;
  #preferencePath;
  constructor({ root, request, provider, confirm, shortcut, notify, pipe, preferencePath }) {
    this.binary = join(root, 'desktop-use', 'cuppet-desktop-use' + (process.platform === 'win32' ? '.exe' : ''));
    Object.assign(this, { request, provider, confirm, shortcut, notify, pipe });
    this.pipe ??= (onExit) => new DesktopPipe(this.binary, onExit);
    this.#preferencePath = preferencePath;
    if (preferencePath) {
      try {
        this.#enabled = JSON.parse(readFileSync(preferencePath, 'utf8')).enabled === true;
      } catch { /* First launch and invalid preferences default to off. */ }
    }
  }
  state() {
    const a = this.#active;
    return {
      enabled: this.#enabled,
      ready: existsSync(this.binary),
      sharing: a?.live ? a.label : '',
      activity: a?.activity ?? null,
      images: supportsDesktopImages(providerId(this.provider())),
    };
  }
  enable(value) {
    const enabled = value === true;
    if (!enabled) {
      this.#enabled = false;
      this.stop();
    }
    if (this.#preferencePath) writeFileSync(this.#preferencePath, JSON.stringify({ enabled }) + '\n', { mode: 0o600 });
    this.#enabled = enabled;
    this.notify(this.state());
    return this.state();
  }
  async status(permission) {
    if (!this.state().ready) return this.state();
    const pipe = this.pipe(() => {});
    try {
      const reply = await pipe.request(permission ? { op: 'permission', screen: permission === 'screen' } : { op: 'status' });
      if (!reply.ok) throw stopped();
      return { ...this.state(), ...reply.result };
    } finally {
      pipe.close();
    }
  }
  async list() {
    if (!this.#enabled || this.#active?.live || this.#active?.confirming || this.#active?.token) throw new Error('Desktop use is disabled or busy.');
    this.stop();
    const a = { selection: randomUUID() };
    await this.#list(a);
    return { selection: a.selection, windows: a.windows, images: this.state().images };
  }
  async #list(a) {
    this.#active = a;
    try {
      a.timer = setTimeout(() => this.stop(a), 120000);
      await this.#scan(a);
    } catch (error) {
      this.stop(a, false);
      throw error;
    }
  }
  async #scan(a) {
    if (this.#active !== a) throw stopped();
    const pipe = this.pipe(() => {
      if (a.pipe === pipe) this.stop(a);
    });
    a.pipe = pipe;
    const reply = await pipe.request(a.bundleId ? { op: 'list', bundleId: a.bundleId } : { op: 'list' });
    if (a !== this.#active || !reply.ok) throw new Error(reply.error || 'Window selection expired.');
    a.windows = reply.result.windows;
    a.apps = reply.result.appNames;
  }
  async #offerRefresh(a, app) {
    // Release all picker handles while the user opens or restores the window.
    // A fresh process also refreshes NSWorkspace's list of running apps.
    a.pipe.close();
    a.pipe = null;
    const { mode } = await this.request('session.mode.get', { sessionId: a.sessionId });
    if (mode !== 'build' || this.#active !== a) return false;
    const refresh = await this.confirm({
      type: 'info',
      signal: a.prompt.signal,
      title: 'Find a window for Cuppet',
      message: 'No shareable window found',
      detail: [
        ...(a.origin ? ['Requested by ' + a.origin, ''] : []),
        'Cuppet couldn’t find a window for “' + app + '”.',
        'Open or restore a regular window in this app and bring it into view. Then choose Check again.',
        '',
        'You’ll review the window before sharing anything.',
      ].join('\n'),
      buttons: ['Cancel', 'Check again'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return refresh === true && this.#active === a;
  }
  async send(params, choice) {
    const a = this.#active;
    const { index, mode, screenshots, selection } = choice;
    if (
      !a ||
      a.token ||
      a.live ||
      a.confirming ||
      a.selection !== selection ||
      !Number.isInteger(index) ||
      !a.windows?.[index] ||
      !Object.hasOwn(labels, mode) ||
      typeof screenshots !== 'boolean'
    )
      throw new Error('Select a desktop window again.');
    a.sessionId = params.sessionId;
    a.providerID = providerId(params.provider);
    try {
      await this.#approve(a, [index], mode, screenshots);
      return await this.request('desktop.send', { ...params, grant: { token: a.token, mode, screenshots } });
    } catch (error) {
      this.stop(a);
      throw error;
    }
  }
  async #access({ token, sessionId, providerID, requestId, request }) {
    const respond = reply => this.request('desktop.respond', { token, requestId, reply });
    const { app, mode, screenshots } = request;
    if (!this.#enabled || this.#active || !token || !requestId || !sessionId || !providerID ||
        !validDesktopApp(app) || !Object.hasOwn(labels, mode) || typeof screenshots !== 'boolean' ||
        (screenshots && !supportsDesktopImages(providerID))) {
      await respond({ ok: false, error: 'Desktop use is unavailable or busy.' }).catch(() => {});
      return;
    }
    const origin = String(request.origin ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 120);
    const key = appKey(app);
    // Only Cuppet chooses a bundle identifier. Never accept a model-supplied
    // process identifier, window title or bundle selector as a native filter.
    const bundleId = process.platform === 'darwin' && key === 'safari' ? 'com.apple.Safari' : undefined;
    const a = { token, sessionId, providerID, origin, bundleId };
    let error = 'Cannot list windows. Check Desktop use permissions in Cuppet.';
    try {
      await this.#list(a);
      const matches = [];
      a.prompt = new AbortController();
      for (;;) {
        if (this.#active !== a) return;
        // Use the helper's application identity. Window titles can be set by web pages.
        if (!Array.isArray(a.apps) || a.apps.length !== a.windows.length) {
          error = 'Desktop helper could not identify applications. Check the Cuppet installation.';
          throw stopped();
        }
        for (const index of a.windows.keys()) {
          const name = a.apps[index];
          if (name && appKey(name) === key) matches.push(index);
        }
        if (matches.length) break;
        error = 'Window sharing was cancelled. Do not retry.';
        if (!await this.#offerRefresh(a, app)) throw stopped();
        error = 'Cannot list windows. Check Desktop use permissions in Cuppet.';
        await this.#scan(a);
      }
      error = 'Window sharing was declined or could not start. Do not retry.';
      await this.#approve(a, matches, mode, screenshots);
      if (!await respond({ ok: true })) this.stop(a, false);
    } catch {
      this.stop(a, false);
      // Never send the inventory, titles or native errors to the agent.
      await respond({ ok: false, error }).catch(() => {});
    }
  }
  async #approve(a, indices, mode, screenshots) {
    a.confirming = true;
    a.prompt ??= new AbortController();
    const { providerID } = a;
    if (!providerID || (screenshots && !supportsDesktopImages(providerID)))
      throw new Error('This provider does not support desktop images.');
    const current = await this.request('session.mode.get', { sessionId: a.sessionId });
    if (current.mode !== 'build') throw new Error('Desktop use requires Build mode.');
    let index;
    for (let position = 0; ; position = (position + 1) % indices.length) {
      index = indices[position];
      if (this.#active !== a) throw stopped();
      a.label = a.windows[index];
      const ok = await this.confirm({
        type: 'warning',
        signal: a.prompt.signal,
        title: 'Share a window with Cuppet?',
        message: labels[mode] + ' · ' + providerID +
          (indices.length > 1 ? ' · Window ' + (position + 1) + ' of ' + indices.length : ''),
        detail: [
          ...(a.origin ? ['Requested by ' + a.origin, ''] : []),
          a.label,
          '',
          'For this message only, the provider can read window text' +
            (screenshots ? ' and receive screenshots' : '') +
            (mode === 'observe' ? '.' : ' and operate this window. It can send, delete and confirm purchases without another Cuppet prompt.'),
          'For a browser, this includes other tabs in the window and any signed-in pages opened here. Use a separate window without private tabs.',
          'Provider logs and replies may include shared content. Stop before entering secrets.',
          '',
          'Choose Stop sharing in Cuppet or press ' + STOP_KEY + ' from any app.',
        ].join('\n'),
        buttons: indices.length > 1 ? ['Cancel', 'Share once', 'Next window'] : ['Cancel', 'Share once'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (this.#active !== a) throw stopped();
      if (ok === true) break;
      if (ok !== 'next' || indices.length === 1) throw stopped();
    }
    if ((await this.request('session.mode.get', { sessionId: a.sessionId })).mode !== 'build' || this.#active !== a) throw stopped();
    a.registered = this.shortcut.register(STOP_KEY, () => this.stop(a));
    if (!a.registered) throw new Error('Cannot register the desktop Stop shortcut.');
    clearTimeout(a.timer);
    a.timer = setTimeout(() => this.stop(a), 600000);
    a.live = true;
    a.token ??= randomUUID();
    const grant = await a.pipe.request({ op: 'grant', index, mode, screenshots });
    if (!grant.ok || grant.result?.ready !== true || this.#active !== a) throw new Error(grant.error || 'Desktop use stopped.');
    a.appName = grant.result.appName?.trim() || '';
    a.observeOnly = mode === 'observe';
    this.notify(this.state());
  }
  async #handoff(a) {
    // Keep the native lock and the original grant deadline while the local
    // user works. A duplicate request cannot consume the same approval.
    a.handoff = 'confirming';
    a.handoffTimer = setTimeout(() => this.stop(a), 120_000);
    const resume = await this.confirm({
      type: 'warning',
      signal: a.prompt.signal,
      title: 'Desktop Use paused',
      message: 'A protected field or system prompt appeared',
      detail: [
        a.appName || 'The shared window',
        '',
        ...(a.sentBeforePause ? ['An action was sent. Check its effect before you resume. Cuppet won’t repeat it.'] : []),
        'Sharing is paused. Handle any sensitive step privately and close the prompt. Never put passwords or security codes in chat.',
        '',
        'When this window is safe to share again, choose Resume sharing. Cuppet will check the same window once and share a fresh view with ' + a.providerID + ' under the original permissions.',
        'If the protected screen remains, sharing will stop.',
      ].join('\n'),
      buttons: ['Stop sharing', 'Resume sharing'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (this.#active !== a || resume !== true) throw stopped();
    const { mode } = await this.request('session.mode.get', { sessionId: a.sessionId });
    if (this.#active !== a || mode !== 'build') throw stopped();
    clearTimeout(a.handoffTimer);
    const reply = await a.pipe.request({ op: 'resume' });
    if (!reply.ok || !Number.isInteger(reply.result?.snapshotId) || !Array.isArray(reply.result.nodes) ||
        reply.result.image != null || reply.result.status === 'unconfirmed') throw stopped();
    a.handoff = null;
    return reply;
  }
  async handle(event) {
    if (event.type === 'desktop.request' && event.request?.op === 'access') return this.#access(event);
    const a = this.#active;
    if (!a?.token || event.token !== a.token) return;
    if (event.type === 'desktop.closed') {
      this.stop(a, false);
      return;
    }
    if (
      !a.live ||
      event.type !== 'desktop.request' ||
      event.sessionId !== a.sessionId ||
      event.providerID !== a.providerID ||
      (a.handoff
        ? a.handoff !== 'pending' || event.request?.op !== 'handoff'
        : !['act', 'observe', 'restore'].includes(event.request?.op))
    )
      return this.stop(a);
    try {
      // Keep one live row across quick calls and wait polls, outside the tool journal.
      if (!a.activity) {
        a.activity = { sessionId: a.sessionId, appName: a.appName, observeOnly: a.observeOnly };
        this.notify(this.state());
      }
      if (event.request.op === 'restore') {
        if (!a.windowPaused) return this.stop(a);
        a.windowPaused = false;
        const resume = await this.confirm({
          type: 'info',
          signal: a.prompt.signal,
          title: 'Resume Desktop Use',
          message: 'Bring the shared window back into view',
          detail: [
            a.appName || 'The shared window',
            '',
            'Cuppet paused because it still can’t read this window. Restore the same window, then choose Check again to continue this task.',
            'Cuppet will only check that window. It won’t repeat an action or extend sharing.',
          ].join('\n'),
          buttons: ['Stop sharing', 'Check again'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (this.#active !== a) return;
        if (resume !== true) return this.stop(a);
        const accepted = await this.request('desktop.respond', { token: a.token, requestId: event.requestId, reply: { ok: true } });
        if (!accepted) this.stop(a);
        return;
      }
      let reply = event.request.op === 'handoff' ? await this.#handoff(a) : await a.pipe.request(event.request);
      if (this.#active !== a) return;
      a.uncertain ||= reply.ok && reply.result?.status === 'unconfirmed';
      if (reply.pause === 'sensitive') {
        if (a.uncertain || reply.ok !== false || reply.fatal !== false) return this.stop(a);
        a.sentBeforePause = reply.actionSent === true;
        if (a.sentBeforePause && event.request.op !== 'act') return this.stop(a);
        a.handoff = 'pending';
        // Preserve only whether input was sent. Never forward private content.
        reply = { ok: false, fatal: false, pause: 'sensitive', ...(a.sentBeforePause && { actionSent: true }) };
      }
      a.windowPaused = reply.ok === false && reply.fatal === false && reply.pause === 'window';
      const accepted = await this.request('desktop.respond', { token: a.token, requestId: event.requestId, reply });
      if (!accepted || reply.fatal) this.stop(a);
    } catch {
      this.stop(a);
    }
  }
  stopSession(sessionId) {
    if (this.#active?.sessionId === sessionId) this.stop();
  }
  stop(a = this.#active, inform = true) {
    if (!a || this.#active !== a) return;
    this.#active = null;
    clearTimeout(a.timer);
    clearTimeout(a.handoffTimer);
    a.prompt?.abort();
    a.pipe?.close();
    if (a.registered) this.shortcut.unregister(STOP_KEY);
    if (a.token && inform) void this.request('desktop.stop', { token: a.token }).catch(() => {});
    this.notify(this.state());
  }
}
