import { DesktopSettings } from './DesktopUse';
import { useCallback, useEffect, useState } from 'react';
import type { BrowserControlStatus } from '../types';
import { SelectControl } from './SelectControl';
import {
  WORKSPACE_PANEL_SETTING_EVENT,
  readWorkspaceLinksEnabled,
  readWorkspacePanelEnabled,
  writeWorkspaceLinksEnabled,
  writeWorkspacePanelEnabled,
} from './workspace-panel-state';

import {
  readPermissionMode,
  readSendBehavior,
  writePermissionMode,
  writeSendBehavior,
  type PermissionMode,
  type SendBehavior,
} from './behavior-preferences';

export function GeneralPanel() {
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(() => readPermissionMode());
  const [sendBehavior, setSendBehavior] = useState<SendBehavior>(() => readSendBehavior());
  const [workspacePanel, setWorkspacePanel] = useState(readWorkspacePanelEnabled);
  const [workspaceLinks, setWorkspaceLinks] = useState(readWorkspaceLinksEnabled);
  const [browserControl, setBrowserControl] = useState<BrowserControlStatus | null>(null);
  const [browserBusy, setBrowserBusy] = useState(false);

  useEffect(() => {
    const sync = () => {
      setWorkspacePanel(readWorkspacePanelEnabled());
      setWorkspaceLinks(readWorkspaceLinksEnabled());
    };
    window.addEventListener(WORKSPACE_PANEL_SETTING_EVENT, sync);
    return () => window.removeEventListener(WORKSPACE_PANEL_SETTING_EVENT, sync);
  }, []);

  const changePermissionMode = (value: string) => {
    const next: PermissionMode = value === 'full' ? 'full' : value === 'auto' ? 'auto' : 'default';
    setPermissionMode(next);
    writePermissionMode(next);
  };

  const changeSendBehavior = (value: string) => {
    const next: SendBehavior = value === 'steer' ? 'steer' : 'queue';
    setSendBehavior(next);
    writeSendBehavior(next);
  };

  const refreshBrowserControl = useCallback(async () => {
    try { setBrowserControl(await window.cuppet.integrations.browserControl.status()); }
    catch (error) {
      setBrowserControl({ available: false, running: false, connected: false, message: error instanceof Error ? error.message : String(error) });
    }
  }, []);

  useEffect(() => {
    void refreshBrowserControl();
    const unsubscribe = window.cuppet.onEvent((event) => {
      if (event?.type === 'integration.browser-control.updated' && event.status) setBrowserControl(event.status);
    });
    return unsubscribe;
  }, [refreshBrowserControl]);

  useEffect(() => {
    if (!browserControl?.running || browserControl.connected) return;
    const timer = window.setInterval(() => void refreshBrowserControl(), 1_000);
    return () => window.clearInterval(timer);
  }, [browserControl?.connected, browserControl?.running, refreshBrowserControl]);

  const toggleBrowserControl = async () => {
    setBrowserBusy(true);
    try {
      const next = browserControl?.running
        ? await window.cuppet.integrations.browserControl.disconnect()
        : await window.cuppet.integrations.browserControl.connect();
      setBrowserControl(next);
    } catch (error) {
      setBrowserControl((current) => ({ ...current, message: error instanceof Error ? error.message : String(error) }));
    } finally { setBrowserBusy(false); }
  };

  const browserState = browserControl?.connected ? 'Connected' : browserControl?.running ? 'Waiting for Chrome' : browserControl?.available === false ? 'Unavailable' : browserControl ? 'Ready' : 'Checking…';
  const browserDescription = browserControl?.message || 'Connect the browserControl Chrome extension to give Cuppet a local browser MCP.';

  return <div className="general-settings-stack">
    <div className="settings-card general-settings-card">
      <div className="settings-card-heading">
        <div><h3>General behaviour</h3><p>Choose how Cuppet handles permissions and messages while it is working.</p></div>
      </div>
      <div className="settings-row general-settings-row">
        <div><strong>Permissions</strong><span>Default asks before protected actions. Auto approves web fetches and actions scoped to the active project. Full access approves project actions automatically; deletion outside the project stays blocked. On Mac/Linux, commands stay sandboxed and push/DMG helpers still require approval.</span></div>
        <div className="general-settings-control">
          <SelectControl
            ariaLabel="Permissions"
            value={permissionMode}
            onChange={changePermissionMode}
            options={[{ value: 'default', label: 'Default' }, { value: 'auto', label: 'Auto' }, { value: 'full', label: 'Full access' }]}
          />
        </div>
      </div>
      <div className="settings-row general-settings-row">
        <div><strong>Send message behaviour</strong><span>Queue waits for the current turn to finish. Steer adds the message to the running turn without stopping it.</span></div>
        <div className="general-settings-control">
          <SelectControl
            ariaLabel="Send message behaviour"
            value={sendBehavior}
            onChange={changeSendBehavior}
            options={[{ value: 'queue', label: 'Queue' }, { value: 'steer', label: 'Steer' }]}
          />
        </div>
      </div>
    </div>

    <div className="settings-card general-settings-card">
      <div className="settings-card-heading">
        <div><h3>Workspace panel</h3><p>Show Files, Changes, Browser and the project graph beside project chats.</p></div>
      </div>
      <label className="settings-toggle-row">
        <div><strong>Workspace panel (preview)</strong><span>Show Files, Changes, Browser and the project graph in a resizable right-hand panel instead of a floating overlay.</span></div>
        <input type="checkbox" role="switch" checked={workspacePanel} onChange={(event) => { writeWorkspacePanelEnabled(event.target.checked); setWorkspacePanel(event.target.checked); }} />
      </label>
      <label className="settings-toggle-row">
        <div><strong>Open chat links in workspace panel</strong><span>Open clicked project file references in the Files tab and web links in the Browser tab instead of external apps.</span></div>
        <input type="checkbox" role="switch" disabled={!workspacePanel} checked={workspaceLinks} onChange={(event) => { writeWorkspaceLinksEnabled(event.target.checked); setWorkspaceLinks(event.target.checked); }} />
      </label>
    </div>

    <div className="settings-card general-settings-card integrations-card">
      <div className="settings-card-heading">
        <div><h3>Integrations</h3><p>Connect local tools that Cuppet can use while it works. Once Chrome is connected, ask Cuppet to use the browser in plain language. Mentioning @browserControl is optional.</p></div>
      </div>
      <DesktopSettings />
      <div className="settings-row general-settings-row integration-row">
        <div>
          <div className="integration-title-row"><strong>Chrome</strong><span className={`settings-status-pill compact${browserControl?.connected ? '' : ' muted'}`}>{browserState}</span></div>
          <span>browserControl · {browserDescription}</span>
        </div>
        <div className="integration-actions">
          <button
            type="button"
            className={browserControl?.running ? 'ghost-button settings-action-button' : 'primary-button settings-action-button'}
            disabled={browserBusy || browserControl === null || (!browserControl.running && browserControl.available === false)}
            onClick={() => void toggleBrowserControl()}
          >{browserBusy ? 'Working…' : browserControl?.running ? 'Disconnect' : 'Connect Chrome'}</button>
        </div>
      </div>
      {browserControl?.running && !browserControl.connected && <p className="general-settings-note">If Chrome does not connect automatically, open the browserControl extension once. It will discover Cuppet on localhost and reconnect locally.</p>}
    </div>
  </div>;
}
