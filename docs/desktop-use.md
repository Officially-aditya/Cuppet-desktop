# Desktop use

Cuppet can share one local window with a tool-calling provider for one Build message. This is an experimental capability. Start with an unsaved test document or disposable app. Avoid private information, real accounts and destructive workflows.

## Try it

1. Open **Settings → General → Integrations → Desktop use**. Check that the native helper is installed. On macOS grant Accessibility if needed, then refresh. Screen Recording is optional. The switch resets when you quit Cuppet.
2. Open a test app, return to an idle Build chat and choose the monitor beside the attachment button. Pick a window and an access mode. Select screenshots only when a vision-capable model needs them.
3. Describe the check, for example “Read the test counter, increment it once and report the new value.” Send the message. Read the local dialog, including the provider, access mode and selected window. Cancel is the default.
4. Watch the floating indicator. Use **Stop**, **⌘ Shift Esc** on macOS or **Ctrl Alt Shift S** elsewhere to stop sharing. Pause in the composer cancels the whole turn. A desktop stop revokes access while allowing the model to finish its reply. Changes already made by a desktop app remain in place.

The picker expires after two minutes. Access ends on completion, cancellation, desktop or runtime shutdown, renderer reload, a reported screen lock or sleep, or ten minutes. The helper limits each grant to 500 snapshots including post-action observations. Cuppet refuses to start when the emergency shortcut cannot be registered.

| Mode | Available actions |
| --- | --- |
| Observe | Inspect the accessibility tree, wait for text and optionally capture the chosen window. |
| Foreground | Also operate accessible controls and send navigation keys. Click, double-click and drag require an approved screenshot of the current state. Physical input or a focus change can interrupt control. |
| Background | Use supported accessibility actions without requesting activation or moving the system cursor. An application can still raise a window or change focus in response. |

## Platform limits

- **macOS** uses AX elements, process-targeted Core Graphics events and ScreenCaptureKit. Images require macOS 14.2 or later and Screen Recording. Window capture depends on the optional private `_AXUIElementGetWindow` symbol. If a unique native ID is unavailable, capture fails. Rebuilt or unsigned apps may need permission again.
- **Windows** uses UI Automation, window-specific messages and PrintWindow. Elevated apps, applications ignoring posted messages and hardware-accelerated surfaces can fail or return a blank frame.
- **Linux** requires libatspi and an accessible application. The visual path requires X11, a compositor, XComposite and an unambiguous match between AT-SPI and the X11 client. Foreground mode also requires XScreenSaver idle information. Wayland is limited to accessible controls where the desktop permits the Stop shortcut. There is no Wayland screen or input portal integration.

No backend promises a second independent cursor or universal app support. The picker lists existing eligible windows. It does not launch apps. Browser work belongs in Cuppet's browser tools.

## Safari with Codex on macOS

When Codex's Computer Use plugin is available, ask for Safari in a new local Build message. Cuppet shows a native approval dialog naming the chat. **Allow for This Turn** lets Codex read and control Safari, including signed-in pages and other tabs. Stop the chat to end access early. Cancel is the default. Full Access cannot approve the prompt.

This permission applies to Safari through the plugin. It leaves the window picker, browser extensions and macOS privacy permissions unchanged. Remote messages, queued messages, Plan mode and delegated agents cannot request it. Cuppet does not save the decision for future turns.

When a turn uses Computer Use, Cuppet shuts down that chat's Codex app-server and its capture helpers before reporting completion, including when the turn fails or you stop it. The next message starts a fresh server and keeps your chat history. Other chats stay open.

## Data and authority

Electron main owns the picker process, native approval dialog, shortcut and indicator. Each process retains OS objects across the picker and grant. The renderer never gets an input or capture RPC. A separate local send path skips durable queueing, retries and chat rerouting. The provider cannot select or replace the target by supplying a PID, title or coordinates. Plan mode, Full Access, stored approvals, ordinary messages, queued turns and Cuppet delegates cannot create a grant.

The runtime supplies `cuppet_desktop_observe`, `cuppet_desktop_wait` and, for control grants, `cuppet_desktop_act`. It sends images as image content only on enabled tool transports. Text-only paths use accessibility data. The provider sees the shared contents and may retain them. Provider-generated replies, summaries and external logs can reproduce data. The desktop bridge keeps raw tool arguments, snapshots and frames outside Cuppet's ordinary tool journal, screenshot cards and execution cache. It cannot police other tools, commands or external agents running with their own OS permissions.

References expire on observation or use. The helper re-reads the tree and checks the selected object before acting. Visual input also requires a matching frame. The response contains fresh state. An observed change alone cannot prove the intended effect. An uncertain outcome blocks further actions. Sensitive-role and label checks are best effort. Custom controls, inaccessible fields, off-tree content, localized prompts and screenshots can expose secrets. Handle sensitive steps yourself after stopping access.

## Development and validation

Use a current stable Rust toolchain with the platform SDK, Node 22 and the existing project prerequisites. Linux requires the AT-SPI and GLib shared libraries at runtime. The native component uses Rust source on every platform.

```sh
npm run desktop:test
npm run desktop:stage
node --test test/desktop-use.test.mjs
npm run renderer:verify
npm run desktop:smoke
```

Staging builds the locked crate and probes the executable in `vendor/desktop-use`. Start and release scripts stage for the host platform. Run the Electron smoke in a graphical session. It uses the real status probe, shortcut and floating indicator with simulated window choices. It never requests permissions or operates other apps.

For a live acceptance check, open two independent test windows with identical contents at different positions. Select only the second one. Verify observation first, then repeat with control and confirm that the first window stays unchanged. Repeat with a changed layout, foreground focus loss, Stop during a wait, a closed target, revoked permissions and a follow-up without sharing. Check that an unexpected modal or unconfirmed change cannot cause a repeated action. Test images with a known test pattern and an image-disabled control. Run these checks on each target OS with the intended provider before relying on desktop actions.
