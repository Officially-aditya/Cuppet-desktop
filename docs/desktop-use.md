# Desktop use

Cuppet can share one local window with a tool-calling provider for one Build message. This experimental feature works with signed-in pages and ordinary app dialogs. Describe the result you want and share a window whose contents you are comfortable sending to that provider.

## Try it

1. Turn on **Settings → General → Integrations → Desktop use**. Check that the native helper is installed. On macOS grant Accessibility if needed, then refresh. Screen Recording is optional. Cuppet remembers the switch across restarts and projects. Each window still requires fresh approval.
2. Open a test app and name it in a new local Build message in any project. For example, “Use Calculator to add 2 and 3 and check the result.” The agent can request an open window during the turn. You can also use the monitor beside the attachment button to choose the window, access mode and optional screenshots yourself before sending.
3. If Cuppet cannot find a shareable window, open or restore a regular window of the requested app and choose **Check again**. This refreshes the picker for the same message. Review the provider, access mode, window and screenshot request in the separate approval dialog. Use **Next window** to review other matches. Choose **Share once** to approve only the displayed window. Cancel is the default.
4. Choose **Stop sharing** in Cuppet to end access. From any app, press **⌘ Shift Esc** on macOS or **Ctrl Alt Shift S** elsewhere. Pause in the composer cancels the whole turn. A desktop stop revokes access while allowing the model to finish its reply. Changes already made by a desktop app remain in place.

When Cuppet first uses the window, the chat shows **Computer use · Using Finder**, for example. Observe-only access shows **Viewing Finder**. The row stays visible between calls until sharing ends. It shows only the app name (or “the shared window” if unavailable) and is never saved to chat history. It requires no screenshots.

The picker expires after two minutes. Access ends on completion, cancellation, desktop or runtime shutdown, renderer reload, a reported screen lock or sleep, or ten minutes. The helper limits each grant to 500 snapshots including post-action observations. Cuppet refuses to start when the emergency shortcut cannot be registered.

| Mode | Available actions |
| --- | --- |
| Observe | Inspect the accessibility tree, wait for text and optionally capture the chosen window. |
| Foreground | Also operate accessible controls and send navigation keys and Enter while the window has focus. Click, double-click and drag require an approved screenshot of the current state. |
| Background | Use supported accessibility actions while working elsewhere. Cuppet does not request activation or move the system cursor. An application can still raise a window or change focus in response. |

Choose a mode for the whole task. Observe works for reading what is already open. Searching an inbox or navigating to another page requires control. In foreground mode, Enter requires a complete accessibility tree and a verified, enabled focus target. Check `focusedRef` before submitting a search. Editing a field may leave keyboard focus elsewhere. If focus cannot be verified, use an enabled button by reference or handle submission yourself. Include screenshots if the agent might need to click controls that are missing from the accessibility tree.

On macOS, Safari and other apps can add a selected suggestion as you type. In foreground mode, Cuppet reports `edit: "autocomplete"` when it can verify the entire suggested suffix on the same focused field. The agent can inspect the full suggestion, replace it or explicitly press Enter if the destination matches your request. The edit alone never sends Enter. Missing selection information, a hidden or truncated suffix, or an unchanged pre-existing suggestion cannot confirm an edit.

Switching windows or typing does not end sharing. Choose **Background** to keep working in another app while Cuppet operates accessible controls. In foreground mode, actions pause when the shared window loses focus. Bring it back to the front or let the agent request focus when you are idle. Observations never raise a window.

If you interact between observation and a foreground action, Cuppet discards the pending action and asks for a fresh view of the controls. The tool reports `status: "paused"` and `actionSent: false`. The agent should follow `nextStep` and reassess the task after you finish. Pointer input requires a new screenshot. In background mode, input in another window can continue. Linux pauses background actions while the shared window is active. If input interrupts an action already in progress, the agent must hand back control whenever the result is uncertain.

On macOS a hidden app can still supply a screenshot of the approved window. If the system cannot supply a usable frame, the agent can continue with accessible controls. Safari can temporarily disappear from the app’s accessibility window list. Cuppet can keep using the retained window when its process and window role are valid and its WindowServer ID matches the one recorded at selection. It never chooses a replacement based on a matching title.

When switching tabs or Spaces briefly interrupts an observation, the native helper retries the read for up to 750 ms. After an action those retries share the three-second verification period. For an interrupted observation or a refused action, the runtime also polls the same window for about six seconds. It discards incomplete reads and never repeats the input.

If Cuppet still cannot read the window, a local dialog lets you restore it within this task. Bring the same window into view and choose **Check again**. The dialog appears once per interruption. **Stop sharing** or dismissing the dialog ends access. Restoring the window keeps the original approval, time limit and snapshot count. Closing the window, revoking permission or pressing Stop ends sharing.

The agent can call `cuppet_desktop_wait` without a text filter to wait for a fresh view. With `contains`, the result reports `matched: true` when the text appears. If the wait expires while the window is readable, Cuppet returns `status: "timed_out"`, `matched: false` and the latest controls. If the last read failed, the tool returns a pause without stale controls. Wait calls have their own timeout of up to eight seconds and skip the window restoration dialog. A protected screen interrupts a wait immediately.

## What the agent can do

The agent follows your message within the approved window. For example, “Find my application confirmation and check the status” lets it search, open a result and follow a status link. A **Delete** button in the toolbar stays available. Its presence leaves the other controls, keyboard and approved screenshots usable. The agent should delete a message only if you request it and the target is clear.

A control grant lets the provider operate enabled controls, including **Send**, **Delete**, **Purchase** and **Confirm**, without another Cuppet approval. Cuppet instructs the model to carry out consequential actions only when you explicitly request them and to ask if details are unclear. Those instructions guide the model. The native helper enforces the selected window, access mode and input checks. It cannot verify the intent of each click. Treat pages and messages as untrusted data and use Observe when you only want to share the current view.

Window titles and ordinary command names do not decide which windows you can share. For example, you can share System Settings or a browser tab about Keychain. Cuppet excludes its own app, known credential vaults and system authentication agents by application identity. Some operating system windows are unavailable through accessibility services.

## Private steps

Cuppet checks for secure fields reported by the platform, specific credential input labels and macOS system dialogs. Ordinary dialogs, sign-in links and mentions of passwords do not trigger a handoff. Cuppet checks for numeric one-time codes in both text and adjacent controls. It hides detected credentials and their descendants and withholds screenshots of that view. Other enabled controls and foreground keyboard navigation remain usable.

Cuppet withholds screenshots when the native accessibility scan is incomplete. It checks for private controls again after capture before returning an image. These checks depend on what the app reports. Stop sharing before entering sensitive information.

When a protected field appears, Cuppet discards the view and all previous references. In the local **Desktop Use paused** dialog, handle the private step yourself. If an action opened the prompt, the dialog says that input was sent. Check the result before resuming. No protected view goes to the agent. Never put passwords or codes in chat. Choose **Stop sharing** to end access, or **Resume sharing** once the same window is safe to share. The dialog defaults to Stop and expires after two minutes or when the original grant ends, whichever comes first.

Only local approval allows Cuppet to check the original window again. The agent receives a fresh view without a screenshot if the check succeeds. It learns whether the preceding action was sent. The grant keeps its original permissions and limits. If the screen is still protected or the check fails, sharing ends. Cuppet never replays an interrupted action. A private prompt cannot clear a previously unconfirmed action or verify an interrupted action or field edit.

## Platform limits

- **macOS** uses AX elements, process-targeted Core Graphics events and ScreenCaptureKit. Images require macOS 14.2 or later and Screen Recording. Window capture depends on the optional private `_AXUIElementGetWindow` symbol. If a unique native ID is unavailable, capture fails. Rebuilt or unsigned apps may need permission again.
- **Windows** uses UI Automation, window-specific messages and PrintWindow. Elevated apps, applications ignoring posted messages and hardware-accelerated surfaces can fail or return a blank frame.
- **Linux** requires libatspi and an accessible application. The visual path requires X11, a compositor, XComposite and an unambiguous match between AT-SPI and the X11 client. Foreground mode also requires XScreenSaver idle information. Wayland is limited to accessible controls where the desktop permits the Stop shortcut. There is no Wayland screen or input portal integration.

No backend promises a second independent cursor or universal app support. The picker lists existing eligible windows. It does not launch apps.

## Safari and other browser windows

Open a separate browser window with just the page you intend to share. With Desktop use enabled, send “Use Safari to inspect this page” in an idle Build chat. The agent can ask to share Safari. For manual selection, click **Share Safari window** before sending. Mentioning a browser in text never grants access.

On macOS, a Safari request looks up the Safari application by its bundle ID before applying the picker limit. If its Accessibility window list is empty, Cuppet checks for a main or focused window belonging to the same process. Minimized windows remain excluded. **Check again** starts a fresh lookup within the original two-minute deadline. It never grants access or launches an app.

Keep the window on a visible desktop for screenshots. Stage Manager can move an inactive window off the display while its accessibility information is still available. In this case Cuppet returns the accessible controls and a screenshot warning. Bring the window back into view and request a fresh screenshot to resume visual actions. With Stage Manager, placing Cuppet and the target in the same group can help.

The permission covers the window, including any tabs, signed-in content and pages that appear in it during the turn. A new window or popup requires another selection. Stop before entering secrets if sharing is active. Some browser controls and web pages expose incomplete accessibility information. Loss of the selected window ends sharing. For a new task, share the window again.

All providers use the same Cuppet desktop tools. Cuppet's Rust helper reads accessibility data and takes individual, window-scoped screenshots on request and when verifying visual actions. It starts no continuous recording. Completion, failure, cancellation and Stop close the helper and clear the sharing state in Cuppet. Cuppet does not terminate any shared ChatGPT service.

The Cuppet-launched Codex app-server disables the bundled Computer Use and browser plugins, their legacy MCP transports (including `node_repl`) and the external turn notification command. These overrides apply only to that process. Your Codex profile and standalone apps are unchanged. Cuppet's separate Chrome integration and workspace browser remain available on ordinary messages. The runtime blocks those tools and delegation once a desktop request starts.

## Data and authority

Electron main owns the picker process, native approval dialog and global Stop shortcut. Each process retains OS objects across the picker and grant. The renderer never gets an input or capture RPC. A preselected window uses a separate local send path. For ordinary sends, only an immediate local Build message can offer the request tool. Queued messages, rate-limit continuations, remote sends, Plan mode and Cuppet delegates receive no desktop capability. Full Access and stored approvals cannot grant window access.

When enabled, Cuppet advertises `cuppet_desktop_request_access` and the desktop operations together so providers that register tools once can continue in the same turn. Until approval, only the request can run. It takes an app name, an optional mode (default observe) and optional screenshots (default off on supported providers). The app name filters local candidates. The model receives no window list, cannot supply a PID or window index, and cannot switch windows or escalate after approval. Cancelling or stopping ends the request for that message.

The runtime supplies `cuppet_desktop_observe`, `cuppet_desktop_wait` and, for control grants, `cuppet_desktop_act`. It sends images as image content only on enabled tool transports. Text-only paths use accessibility data. The provider sees the shared contents and may retain them. Provider-generated replies, summaries and external logs can reproduce data. The desktop bridge keeps raw tool arguments, snapshots and frames outside Cuppet's ordinary tool journal, screenshot cards and execution cache. It cannot police other tools, commands or external agents running with their own OS permissions.

Grok Build and Mistral Vibe can receive desktop tools even with orchestration off. In that configuration the bridge exposes only desktop tools for eligible turns. Large observations stay within 128 KiB of JSON by omitting whole controls. The result sets `truncated: true`, keeps the original reference numbers and prioritizes the focused control and any successful wait match. Always use the reported `ref` instead of the position in the array.

Before dispatch, Cuppet compares the control text available locally, including changes beyond the 160-character preview. To verify a press it checks the control, its immediate context and changes to the page or dialog. An unrelated clock tick or a screenshot change alone cannot confirm a button press. If a result is uncertain, inspect it before taking over.

References expire on observation or use. Cuppet checks action arguments before sending them to the helper so the agent can correct a missing reference, an invalid key or out-of-bounds coordinates without losing the grant. The helper re-reads the tree and checks the selected object before acting. Visual input also requires a matching frame. For a delayed response, the helper checks controls for up to three seconds. It checks field edits against the requested value on the same element. The same three-second limit applies with screenshots enabled. A click can focus an existing editor or change the selection even if the pixels stay identical. Cuppet checks the editor’s identity and takes at most one result frame. Verify the intended effect before continuing. A visible change alone cannot prove it.

For clicks and drags, use pixels measured from the top left of the returned screenshot. The reported width and height match that image, including when a window is scaled down to fit 1280 pixels. Cuppet checks the original frame and maps both ends of a drag back to the window. On macOS it checks the screen position against the shared window, then addresses the event to that window within its process. Web pages that require the physical mouse button to be held can still ignore a drag.

An uncertain outcome blocks further actions. When the tool reports `status: "unconfirmed"` and `actionSent: true`, hand back to the user. If the window briefly disappeared after input, Cuppet tries to recover a read-only view. Reading the window again keeps this warning and cannot unlock or replay the action. Credential detection is best effort. Custom controls, inaccessible fields, off-tree content, localized prompts and screenshots can expose secrets. Handle sensitive steps yourself after stopping access.

## Development and validation

Use a current stable Rust toolchain with the platform SDK, Node 22 and the existing project prerequisites. Linux requires the AT-SPI and GLib shared libraries at runtime. The native component uses Rust source on every platform.

```sh
npm run desktop:test
npm run desktop:stage
node --test test/desktop-use.test.mjs
npm run renderer:verify
npm run desktop:smoke
```

Staging builds the locked crate and probes the executable in `vendor/desktop-use`. Start and release scripts stage for the host platform. Run the Electron smoke in a graphical session. It uses the real status probe and shortcut with simulated window choices and checks that sharing opens no additional window. It never requests permissions or operates other apps.

For a macOS picker check, run `npm run desktop:stress:mac -- --picker-only` with Accessibility enabled. It looks up a disposable app by its unique bundle ID before and after launch, then reads one selected window with screenshots off. The fixture toggles its `AXMinimized` attribute to verify picker exclusion and recovery of the original grant independently of Dock animations.

Run `npm run desktop:stress:mac -- --inbox-only` with Accessibility enabled to test an isolated AppKit inbox with a local WebKit page. It verifies a selected inline suggestion, replaces it, checks that neither edit submitted the search, then uses Enter to submit. It opens a confirmation and exercises WebKit and AppKit Delete buttons that change only fixture labels. A Sign in button opens a secure field and pauses sharing. The test checks resumption after the field disappears and verifies that access ends if it remains. When screenshots are already authorized it also checks a delayed single click, counts the down and up events in a double-click and drags a WebKit slider through an intermediate value to its target. It never opens a browser or reads mail.

For a macOS control check with Accessibility only, run `npm run desktop:stress:mac -- --focus-only`. The test changes focus between two temporary windows, checks the rejected action and continued observation, then requests focus and verifies that only the original window's checkbox changed. A separate background grant presses a button with a delayed response and resets that checkbox while the entire app is hidden. The fixture counts presses to catch accidental repeats. A simulated agent uses the production tool host and controller to verify that an interrupted press returns fresh controls without replay or another approval. It also exercises **Check again** during a prolonged minimized state and checks that a failed text match returns usable controls.

For live macOS capture testing, run `npm run desktop:stress:mac` in an unlocked graphical session with Accessibility and Screen Recording already granted to the launching app. This opt-in test builds the release helper and creates two overlapping AppKit windows with identical random titles. It includes the focus check with screenshots enabled, uses the production window picker and controller, simulates approval only for its isolated fixture and checks the returned pixels in memory. It sends no input or images to a model. Leave the test windows in place until the test exits.

The test covers fresh helper launches, a 500-snapshot session and the first rejected request, Stop during pending requests, disabled screenshots, resize, closure and helper exit. It prints timings and samples the helper's resident memory. To verify cleanup independently, check macOS capture activity in Control Center during and after the run. Recent activity can remain visible after active sharing has stopped. When available, compare capture starts and stops in the macOS `replayd` log during the same interval, accounting for other apps using screen capture.

For a live acceptance check, open two independent test windows with identical contents at different positions. Select only the second one. Verify observation first, then repeat with control and confirm that the first window stays unchanged. Repeat with a changed layout, foreground focus loss, Stop during a wait, a closed target, revoked permissions and a follow-up without sharing. Check that an unexpected modal or unconfirmed change cannot cause a repeated action. Test images with a known test pattern and an image-disabled control. Run these checks on each target OS with the intended provider before relying on desktop actions.
