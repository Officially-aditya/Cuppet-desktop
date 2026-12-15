import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const STOP_KEY = process.platform === 'darwin' ? 'Command+Shift+Escape' : 'Control+Alt+Shift+S';
const stopped = () => new Error('Desktop use stopped.');
const labels = { observe: 'Observe', foreground: 'Foreground control', background: 'Background control' };
const imageProviders = new Set(['codex', 'claude-code', 'kiro', 'opencode', 'antigravity']);
const providerId = (provider) => provider.providerID || provider.primary?.providerID;

export class DesktopPipe {
  #child;
  #pending;
  #data = '';
  #closed = false;
  constructor(binary, onExit) {
    const child = (this.#child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }));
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
  constructor({ root, request, provider, confirm, shortcut, indicator, notify, pipe }) {
    this.binary = join(root, 'desktop-use', 'cuppet-desktop-use' + (process.platform === 'win32' ? '.exe' : ''));
    Object.assign(this, { request, provider, confirm, shortcut, indicator, notify, pipe });
    this.pipe ??= (onExit) => new DesktopPipe(this.binary, onExit);
  }
  state() {
    const a = this.#active;
    return {
      enabled: this.#enabled,
      ready: existsSync(this.binary),
      sharing: a?.live ? a.label : '',
      activity: a?.activity ?? null,
      images: imageProviders.has(providerId(this.provider())),
    };
  }
  enable(value) {
    this.#enabled = value === true;
    if (!this.#enabled) this.stop();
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
    if (!this.#enabled || this.#active?.live || this.#active?.confirming) throw new Error('Desktop use is disabled or busy.');
    this.stop();
    const a = (this.#active = { selection: randomUUID() });
    try {
      a.pipe = this.pipe(() => this.stop(a));
      a.timer = setTimeout(() => this.stop(a), 120000);
      const reply = await a.pipe.request({ op: 'list' });
      if (a !== this.#active || !reply.ok) throw new Error(reply.error || 'Window selection expired.');
      a.windows = reply.result.windows;
      return { selection: a.selection, windows: a.windows, images: this.state().images };
    } catch (error) {
      this.stop(a);
      throw error;
    }
  }
  async send(params, choice) {
    const a = this.#active;
    const { index, mode, screenshots, selection } = choice;
    if (
      !a ||
      a.live ||
      a.confirming ||
      a.selection !== selection ||
      !Number.isInteger(index) ||
      !a.windows?.[index] ||
      !Object.hasOwn(labels, mode) ||
      typeof screenshots !== 'boolean'
    )
      throw new Error('Select a desktop window again.');
    a.confirming = true;
    a.sessionId = params.sessionId;
    a.prompt = new AbortController();
    const providerID = providerId(params.provider);
    try {
      if (!providerID || (screenshots && !imageProviders.has(providerID)))
        throw new Error('This provider does not support desktop images.');
      const current = await this.request('session.mode.get', { sessionId: params.sessionId });
      if (current.mode !== 'build') throw new Error('Desktop use requires Build mode.');
      if (this.#active !== a) throw stopped();
      a.label = a.windows[index];
      const ok = await this.confirm({
        type: 'warning',
        signal: a.prompt.signal,
        title: 'Share a window with Cuppet?',
        message: labels[mode] + ' · ' + providerID,
        detail: [
          a.label,
          '',
          'For this message only, the provider can read window text' +
            (screenshots ? ' and receive screenshots' : '') +
            (mode === 'observe' ? '.' : ' and operate this window. Actions can change data.'),
          'For a browser, this includes other tabs in the window and any signed-in pages opened here. Use a separate window without private tabs.',
          'Provider logs and replies may include shared content. Stop before handling secrets or sensitive confirmations.',
          '',
          'Stop with ' + STOP_KEY + ' or the floating Stop button.',
        ].join('\n'),
        buttons: ['Cancel', 'Share once'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (!ok || this.#active !== a) throw stopped();
      a.registered = this.shortcut.register(STOP_KEY, () => this.stop(a));
      if (!a.registered) throw new Error('Cannot register the desktop Stop shortcut.');
      clearTimeout(a.timer);
      a.timer = setTimeout(() => this.stop(a), 600000);
      a.live = true;
      a.token = randomUUID();
      a.providerID = providerID;
      a.indicator = await this.indicator(labels[mode] + ' · ' + a.label, () => this.stop(a));
      if (a !== this.#active) {
        a.indicator.close();
        throw stopped();
      }
      const grant = await a.pipe.request({ op: 'grant', index, mode, screenshots });
      if (!grant.ok || grant.result?.ready !== true || this.#active !== a) throw new Error(grant.error || 'Desktop use stopped.');
      a.appName = grant.result.appName?.trim() || '';
      a.observeOnly = mode === 'observe';
      this.notify(this.state());
      return await this.request('desktop.send', { ...params, grant: { token: a.token, mode, screenshots } });
    } catch (error) {
      this.stop(a);
      throw error;
    }
  }
  async handle(event) {
    const a = this.#active;
    if (!a?.live || event.token !== a.token) return;
    if (event.type === 'desktop.closed') {
      this.stop(a, false);
      return;
    }
    if (
      event.type !== 'desktop.request' ||
      event.sessionId !== a.sessionId ||
      event.providerID !== a.providerID ||
      !['act', 'observe'].includes(event.request?.op)
    )
      return this.stop(a);
    try {
      // Keep one live row across quick calls and wait polls, outside the tool journal.
      if (!a.activity) {
        a.activity = { sessionId: a.sessionId, appName: a.appName, observeOnly: a.observeOnly };
        this.notify(this.state());
      }
      const actions = new Map([
        ['press', 'Pressing a control'],
        ['set_value', 'Editing a field'],
        ['key', 'Navigating'],
        ['click', 'Clicking'],
        ['drag', 'Dragging'],
        ['double_click', 'Double-clicking'],
        ['scroll', 'Scrolling'],
        ['focus', 'Focusing'],
      ]);
      a.indicator.activity(
        event.request.op === 'observe'
          ? event.request.screenshot
            ? 'Capturing window'
            : 'Inspecting'
          : (actions.get(event.request.input?.action) ?? 'Acting'),
      );
      const reply = await a.pipe.request(event.request);
      if (this.#active !== a) return;
      const accepted = await this.request('desktop.respond', { token: a.token, requestId: event.requestId, reply });
      if (!accepted || reply.fatal) this.stop(a);
      else if (a === this.#active) a.indicator.activity(reply.ok ? 'Shared' : 'Rechecking');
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
    a.prompt?.abort();
    a.pipe?.close();
    if (a.registered) this.shortcut.unregister(STOP_KEY);
    a.indicator?.close();
    if (a.live && inform) void this.request('desktop.stop', { token: a.token }).catch(() => {});
    this.notify(this.state());
  }
}
