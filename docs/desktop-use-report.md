# Desktop use in Cuppet

**Engineering decision report · 14 December 2026 · Proposal**

> Implementation update · See [Desktop use](desktop-use.md) for the Rust engine, setup and current limitations. The following report records the original proposal.

## Decision

Build **one Cuppet-controlled path for observing and operating a window selected by the user**. Start with a local macOS arm64 pilot. Use the existing provider tool interfaces, keep consent in the runtime, and have Electron main supervise a small native helper. Evaluate Cua Driver behind that interface against a minimal Swift implementation before committing to an engine.

The main reason to own the tool path is portability. T3 Code demonstrates how to handle a provider's approval request, but the provider still needs a functioning desktop service. Cuppet already has a way to deliver tools to multiple providers. Its biggest gaps are window control, local consent and keeping sensitive observations out of ordinary history.

The first useful task is to reproduce a bug in a running desktop app. For example, a developer selects their test app, asks Cuppet to change a filter and verify the result, watches each action, and can stop it immediately. Cuppet reports what changed and where the flow failed. Existing workspace tools handle the code fix. A web app should still go through the project Browser tab or the connected Chrome integration.

Two decisions matter before shipping.

- **Who can authorize access?** Only a person at the local desktop, for a named window, provider and turn. Reading a window can expose as much information as typing into it.
- **What can we promise?** Start with a visible, supervised window and supported accessibility actions. Treat background input, arbitrary screen coordinates, simultaneous agents, locked devices and remote operation as separate projects.

### Scope and evidence

This is a source review with local, non-interactive checks. I compared [Cuppet `84826d9f`](https://github.com/Officially-aditya/Cuppet-desktop/tree/84826d9fc6bf0daa8408e78233358d04da850998) (0.9.0-alpha.43), [OpenAI Codex `8b7448bd`](https://github.com/openai/codex/tree/8b7448bd1489ccff187abb4d59a35809f9fd020d) and [T3 Code `88eddab0`](https://github.com/pingdotgg/t3code/tree/88eddab0f993c7d384937f86cd84ba64c1e2d0ce). No real desktop input, OS permission requests or end-to-end provider sessions were used to establish these findings.

## What the reference products actually do

### Codex combines a desktop service with agent tools

The [Computer Use guide](https://learn.chatgpt.com/docs/computer-use) separates desktop setup, app approval and ordinary coding permissions. A user can pick an app, approve access and optionally remember that decision. On macOS, Screen Recording and Accessibility serve different purposes. Codex can work in the background with its [own cursor](https://openai.com/index/codex-for-almost-everything/). On Windows the documented experience uses the active desktop and can move the user's pointer. OpenAI's [demonstration at 5m14s](https://www.youtube.com/watch?v=D_FCYsshMI4&t=314s) explains how screenshots and accessibility information complement each other.

The public code shows where the agent meets the desktop integration.

- [Bundled hooks](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/plugin/src/bundled_hooks.rs#L75-L98) identify both Computer Use plugins. On stop, interruption and subagent completion, the older plugin targets `node_repl.turn_ended` and the unified plugin targets `cua_repl.turn_ended`. [The release pinned by Cuppet](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/plugin/src/bundled_hooks.rs#L73-L97) contains the same hooks. [Legacy notifications](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/hooks/src/legacy_notify.rs#L51-L126) also recognize platform-specific helpers. Cleanup has to work on interruption as well as success.
- [Configuration types](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/config/src/computer_use.rs) describe macOS bundle IDs and Windows packaged app IDs or executable identity. [Managed requirements](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/config/src/browser_computer_use_requirements.rs#L96-L125) add policy constraints. Display names alone make a poor security boundary.
- The [app-server protocol](https://learn.chatgpt.com/docs/app-server) supports host-supplied dynamic tools and Model Context Protocol (MCP) elicitation, where a tool server requests a user's decision. The [Responses API guide](https://developers.openai.com/api/docs/guides/tools-computer-use) likewise puts execution and observation in the application's environment.

**Implication for Cuppet.** I found no documented way in these sources to redistribute OpenAI's desktop service with a third-party app-server client. The public hooks do not establish how its private background input delivery works. Plan around the ability to supply tools and return observations.

### T3 Code separates capture, approval and execution

| Path | Evidence | What Cuppet can reuse |
| --- | --- | --- |
| User-initiated context | [SnapShots](https://github.com/pingdotgg/t3code/blob/88eddab0f993c7d384937f86cd84ba64c1e2d0ce/docs/user/snap-shot.md) attach a window image and optional accessible text to a draft. The [Mac capture code](https://github.com/pingdotgg/t3code/blob/88eddab0f993c7d384937f86cd84ba64c1e2d0ce/apps/desktop/src/snapShot/MacSnapShot.ts) targets a window ID, validates the PNG and resizes it. A [worker](https://github.com/pingdotgg/t3code/blob/88eddab0f993c7d384937f86cd84ba64c1e2d0ce/apps/desktop/src/snapShot/SnapShotAccessibilityWorker.ts) loads `xa11y`. | Let users preview one capture before sharing it. Isolate slow native accessibility reads. A snapshot grants no authority to act. |
| Codex-backed control | [Merged PR #8058](https://github.com/pingdotgg/t3code/pull/8058) added app prompts. The [adapter](https://github.com/pingdotgg/t3code/blob/88eddab0f993c7d384937f86cd84ba64c1e2d0ce/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L7146-L7250) checks for an active turn, translates a supported `mcpServer/elicitation/request` into an approval and returns the decision. The [form mapper](https://github.com/pingdotgg/t3code/blob/88eddab0f993c7d384937f86cd84ba64c1e2d0ce/apps/server/src/provider/CodexMcpElicitation.ts#L108-L199) derives app labels and available approval durations. | Advertise only supported choices. Cancel unrecognized forms and stale requests. Avoid inheriting T3's automatic acceptance of some external requests in Full Access. |
| Activity | [Presentation code](https://github.com/pingdotgg/t3code/blob/88eddab0f993c7d384937f86cd84ba64c1e2d0ce/apps/server/src/provider/CodexToolPresentation.ts#L195-L220) maps Computer Use to an app identity and icon. [Tool classification](https://github.com/pingdotgg/t3code/blob/88eddab0f993c7d384937f86cd84ba64c1e2d0ce/packages/shared/src/toolActivity.ts#L37-L56) recognizes `cua_repl.js`. | Show which app is being operated and what happened. Keep raw inputs out of the activity feed. |

The same approval route appears in [T3 v0.1.2](https://github.com/pingdotgg/t3code/blob/v0.1.2/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L5378-L5455). T3 also handles [Claude MCP consent](https://github.com/pingdotgg/t3code/blob/88eddab0f993c7d384937f86cd84ba64c1e2d0ce/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L5493-L5548). These handlers depend on a working tool server. T3's [device tools](https://github.com/pingdotgg/t3code/blob/88eddab0f993c7d384937f86cd84ba64c1e2d0ce/packages/provider-core/src/server/orchestrationInstructions.ts#L48-L62) target mobile simulators and emulators.

**Important distinction.** The [proposal to embed Cua Driver](https://github.com/pingdotgg/t3code/pull/5533) closed without merging. Treat the proposed engine as an option to evaluate. The merged work covers the approval flow. Reports of [a missing Windows transport](https://github.com/pingdotgg/t3code/issues/8318), [competing browser tools](https://github.com/pingdotgg/t3code/issues/11579) and [cleanup failures on macOS](https://github.com/pingdotgg/t3code/issues/21282) suggest specific regression tests. They concern particular versions and configurations.

## Where Cuppet needs changes

### Reuse the tool path, change its defaults

Cuppet already has three useful building blocks. [RuntimeService](../src/runtime/service.mjs) assembles integrations per turn. [ToolRuntime](../src/runtime/tool-runtime.mjs) advertises tools and handles execution and permissions. [JournaledToolRuntime](../src/runtime/journaled-tool-runtime.mjs) wraps provider calls with the [execution kernel](../src/runtime/execution/execution-kernel.mjs). [AppBrowserHost](../src/runtime/app-browser.mjs) demonstrates how to send a private request to [Electron main](../src/main/main.mjs) and correlate the response. Main handles `app-browser.request` before forwarding ordinary events to the renderer.

Keep the three surfaces distinct.

| Surface | Current or proposed behavior |
| --- | --- |
| `cuppet_browser_*` | Operates the project's embedded Browser tab. Keep this first for local web testing. |
| `browser_*` | [BrowserControlManager](../src/runtime/browser-control-manager.mjs) talks to a connected Chrome extension. Connection can automatically make the tools available on later turns. |
| Proposed `cuppet_desktop_*` | Operates one explicitly shared native window. Require fresh local opt-in even if the helper is healthy. Prevent bypass of browser policy by excluding browsers from the pilot. |

Cuppet's existing [remote control](phase-c2-remote-control.md) is a way to operate a session from another device. It does not provide OS input. Keep it outside the pilot.

### Provider support is uneven

| Provider path | What works today | Required work |
| --- | --- | --- |
| Codex | [Staging](../scripts/stage-codex-app-server.mjs) pins app-server 0.177.3. The inspected arm64 package includes the code-mode host and exec server. I found no desktop driver there. [CodexProvider](../src/runtime/codex-provider.mjs) supplies dynamic tools to ephemeral threads, dispatches `item/tool/call`, and forwards `inputText` and `inputImage`. | Start here. Test both native masking settings. The app-server [initialization](../src/runtime/codex-app-server.mjs) opts into experimental APIs. Recheck tool and image behavior on upgrades. |
| Agent Client Protocol (ACP) providers | The [Cuppet MCP bridge](../src/runtime/providers/transports/acp/cuppet-mcp-tool-session.mjs) builds a turn catalog and serializes text and images. | Exercise each provider and model with a known image and a negative control. Test the 128-tool catalog limit, cached sessions, cancellation and actual image comprehension. An image-capable bridge alone proves little about the model. |
| Direct API adapters | The tool loops in [ToolRuntime](../src/runtime/tool-runtime.mjs#L142-L154) and [JournaledToolRuntime](../src/runtime/journaled-tool-runtime.mjs#L414-L447) construct tool messages from the text output. | Allow accessibility text only where tested. Add provider-specific image result encoding before enabling visual tasks. Never paste base64 into text as a fallback. |

**Why a T3-style approval patch alone falls short.** Cuppet sets Codex `approvalPolicy: 'never'` and expects Cuppet to approve its own tools. The [server request handler](../src/runtime/codex-provider.mjs#L355-L379) declines native command and file approvals and returns an unsupported-method error for MCP elicitation and `item/permissions/requestApproval`. If pursuing native plugin support separately, verify the installed service, negotiated capabilities, request policy, identity, cancellation and cleanup first. Keep unsupported forms closed and distinguish OS/app consent from filesystem permission requests. Cuppet-owned dynamic tools can use the existing bridge without this dependency.

### Two small checks exposed design constraints

I ran 119 existing tests across 12 files covering browser routing, the tool runtime, Codex, ACP, permissions, screenshots, capability selection and remote commands. All passed. I also used synthetic calls on Node 22.21.0. The results below describe current infrastructure. No desktop tool exists in this build.

| Check | Observed result | Design consequence |
| --- | --- | --- |
| Pass hypothetical `desktop-read` and `desktop-control` actions to a non-interactive [PermissionBroker](../src/runtime/permissions.mjs), varying Default, Auto, Full Access and Plan mode. | Default and Auto required interaction. Full Access allowed both actions even with Plan mode on. Existing `browser-control` was denied in Plan mode. | Enforce a separate desktop policy **before** Full Access, exact-session approvals and generic browser read rules. A new action string alone is insufficient. Even `forcePrompt` still consults the session approval cache. |
| Send an unknown `cuppet_desktop_type` call with a synthetic marker through ToolRuntime and spy on an in-memory database stub. | The raw marker reached `createToolExecution` before dispatch rejected the tool. | Apply the desktop redaction rule before parsing, validation and execution. Include malformed, cancelled and denied calls. |

## Proposed design

```mermaid
flowchart TD
  U[Local user] -->|Pick window, approve, stop| M[Electron main]
  P[Provider] -->|Typed call| T[ToolRuntime]
  T --> B[Runtime desktop policy]
  B <-->|Private request and reply| M
  M <-->|Private channel| H[Supervised native helper]
  H <-->|Inspect or act| W[Selected window]
  T -->|Approved observation| P
  T -->|Sanitized receipt| D[Activity and SQLite]
```

**Runtime.** Add `desktop-use.mjs` beside `app-browser.mjs`. Wire it through [runtime startup](../src/runtime/main.mjs), RuntimeService, JournaledToolRuntime, [execution capabilities](../src/runtime/execution/execution-capabilities.mjs) and ToolRuntime. Reserve the tool names and check the grant at discovery **and** execution. Exclude delegated workers, queued follow-ups, headless sessions, benchmarks and remote requests. Keep desktop mutations out of file undo. If a controlled app changes project files, refresh workspace state and surface the diff.

**Electron main.** Add a desktop controller to own the picker, trusted local approval UI, stop shortcut and helper lifecycle. Mirror the private Browser request/reply pattern with request IDs, timeouts, cancellation and a generation number invalidated on disconnect. Limit [renderer IPC](../src/shared/ipc-contract.mjs) to setup, selecting a target, replying to an outstanding local prompt and stopping. Use the existing [IPC sender checks](../src/main/ipc-boundary.mjs) and correlate the prompt in main. No generic input, script execution or helper connection details should reach the renderer or providers.

**Native helper.** Prefer a short-lived, versioned executable communicating over inherited private pipes. Pin and verify the packaged binary. Validate message sizes, operation schemas, target identity and expiry again immediately before any OS call. Use a single active controller across all projects. Stop accepting work if main disappears, a heartbeat expires or the session locks. An agent must never be able to start the helper independently and gain access from OS permissions alone. Test caller authentication in the packaged build.

### A turn in practice

1. The user enables **Desktop use** in Settings and chooses **Share window** in the composer. Show the target, provider, data to be sent and available actions. Use a dedicated prompt because the current [permission UI](../src/renderer/react/PermissionModal.tsx) offers session-wide reuse of an exact decision. Offer **View once**, **Control this turn** and **Cancel**. Allow a separate choice for sharing pixels. An `@desktop` mention can open the picker. Text alone never grants access.
2. Main resolves the selected window to OS identity, including verified application identity, process instance and window handle. Bind the grant to the local user, session, turn, provider, target, allowed operations and deadline. Keep it in memory. Reject ambiguous matches, even for two windows with the same title.
3. `cuppet_desktop_observe()` returns a bounded accessibility tree with temporary element references, a snapshot ID and optionally one scaled image. Use roles, labels, state and bounds. Exclude hidden and secure values. No full-desktop inventory goes to the model.
4. `cuppet_desktop_act({snapshotId, ref, action, value?})` performs one allowed action such as pressing a button, setting a text value or scrolling a list. Resolve the reference again. If focus, document, geometry, permissions or ownership changed, return `stale_target` and reacquire consent where needed. Start with individually reviewed actions in a test app. Bind the local confirmation to this specific action and value. Never offer unrestricted keystrokes, clipboard access or arbitrary commands.
5. Observe the result. For a filter change, check the selected value and displayed results. Treat a successful OS call as a dispatch acknowledgement. If delivery is uncertain, return `outcome_unknown` and inspect before any retry. Deduplicate action IDs to avoid double submission.
6. A visible indicator names the app and provides **Stop**. Local takeover, revocation, sleep, lock, timeout, provider switch, crash or turn end invalidates outstanding requests and clears references. Release any held input and discard late responses. The stop path must work while the model or renderer is stalled.

## Safety and data handling

| Risk | Proposed rule |
| --- | --- |
| Overbroad consent | Separate observation and control. Block control in Plan mode and require a local grant for reads in every mode. Never inherit Auto, Full Access, “always”, project trust or another agent's grant. |
| Remote access | [Remote commands](../src/runtime/remote/commands.mjs) can send, steer and reply to permissions. The [protocol](../src/runtime/remote/protocol.mjs) projects permission and tool events. Use a local-only pending queue outside ordinary `permission.list` and `permission.reply`. Carry trusted origin through dispatch. Reject remote steering and exclude the sensitive session from remote reads, streams, attach snapshots and replay, including assistant text that may repeat screen contents. |
| Instructions inside apps | Treat all screen text, images and accessibility data as untrusted. Never let an app authorize a new target, change the task or request credentials. Restrict the pilot to approved apps and controls. Block Cuppet itself, terminals, password managers, system permission prompts and file pickers. Hand off sign-in, sending, deleting, purchases and publishing. If intent or effect is ambiguous, pause. |
| Data leakage | Before any [database write](../src/runtime/database.mjs#L309-L348), event, error, diagnostic, journal entry or memory capture, produce a separate receipt with operation, app ID, decision, time and outcome. Keep typed values, titles, raw trees and pixels out. Avoid `browserScreenshots` and the screenshot card store. Filter provider-native events too. Test redaction with unique markers. |
| Provider exposure | Explain that the chosen provider receives the approved observation and may retain it. Keep observations out of reusable context. Normal chat replies can also quote content, so tell the user what is saved and keep the pilot on non-sensitive test data. Masking secure fields cannot guarantee a screenshot contains no secrets. Default to minimal text, offer a local image preview and refuse uncertain captures. Local redaction cannot recall data already sent. |
| Other automation paths | Restrict competing desktop plugins and general MCP servers during the pilot. Verify whether shell tools or helper subprocesses can inherit desktop access in packaged builds. If that isolation fails, limit the trial to an isolated test account or VM. A policy on one tool family cannot constrain unrelated processes. |

## Engine and platform choices

| Option | Benefit | Limit or adoption test |
| --- | --- | --- |
| Forward Codex-native requests | Smallest integration for a compatible, already provisioned Codex installation. | Requires a working desktop service and policy integration. Poor coverage for other providers. Keep optional. |
| Cua Driver behind a Cuppet adapter | The [SDK](https://cua.ai/docs/cua-driver/guides/use-the-sdk) offers window observations, element tokens and targeted input. Fast way to measure coverage. | Its [standard permission mode](https://cua.ai/docs/cua-driver/guides/permissions) permits broad interaction. Use bounded permissions, pin the version and constrain every call in Cuppet. Verify private transport, permission ownership, shutdown, redistribution terms and absence of automatic fallback to a different runtime. |
| Small platform-specific helper | Direct control over allowed operations, capture lifetime and process identity. Clear fallback if an existing driver exposes too much. | Cuppet owns native packaging, accessibility quirks, OS updates and compatibility tests. Build a narrow reference implementation first. |

**Selection rule.** Run both candidate engines against the same two-window fixture. Adopt Cua Driver only if it meets all isolation and stop criteria, works in the packaged app and reduces implementation or maintenance work. Otherwise ship the narrow native implementation once it passes. Avoid exposing either engine's generic command surface through user-configured MCP.

- **macOS arm64 first.** Prototype [window-filtered ScreenCaptureKit](https://developer.apple.com/documentation/screencapturekit/sccontentfilter/init%28desktopindependentwindow%3A%29) capture plus [Accessibility element actions](https://developer.apple.com/documentation/applicationservices/1462091-axuielementperformaction) in Swift. Check [Accessibility trust](https://developer.apple.com/documentation/applicationservices/1459186-axisprocesstrustedwithoptions) in the executing process. Request only permissions needed for the chosen operation. Test which app appears in System Settings after packaging and upgrades. If a custom canvas has no usable controls, return an explicit unsupported result. Later evaluate opt-in, window-relative coordinates against scaling, occlusion and focus races.
- **Windows x64 next.** Combine [Windows Graphics Capture](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture) with [UI Automation](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-uiautomationoverview). Start on the active, unlocked desktop. If later using [SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput), account for integrity-level restrictions. Stop at elevated or secure UI and never request elevation to complete an action.
- **Linux later.** Evaluate the [Wayland RemoteDesktop portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html) with a user-selected capture source and AT-SPI for accessible controls. Test per compositor. Disable control where single-window isolation cannot be demonstrated.

**Distribution affects the decision.** [Release policy](release-security.md) documents unsigned macOS and Windows builds. The [Mac configuration](../build/electron-builder.release.json) currently disables code signing identity, hardened runtime and notarization. Keep the initial trial internal. For public distribution I recommend signing the host and helper, enabling and testing hardened runtime, [notarizing macOS artifacts](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution/) and verifying identity across updates. This is a proposed release condition. Development experiments can proceed now.

## Delivery plan and acceptance tests

| Stage | Deliverable | Pass criteria |
| --- | --- | --- |
| 1. Prove the boundary | Fake helper, local grant handling, redaction and a packaged macOS two-window fixture. Compare the SDK and Swift implementation. | No calls before consent, after revocation, from a remote or delegated run, or against the second window. Confirm denial under Full Access and Plan mode. No marker in SQLite, activity, logs, relay, memory or diagnostics, even for malformed and aborted calls. |
| 2. Observe | Local picker, user preview, one approved observation and a Codex turn. | Read a known label from accessibility data and a distinct image-only value from a controlled screenshot. Fail safely on revoked OS permissions, blank capture, oversized payload, expired target and a text-only model. Check that unrelated window content is absent. |
| 3. Control | Press, set value, scroll and verify. Show the app, action and independent Stop control. | Verify a filter change, editable field and scroll position using fixture-owned state. Exercise duplicate calls, a changed document, a modal, a moved window, a malicious label, helper crash, lock and stop mid-request. Zero wrong-target actions or new dispatches after stop. Never silently repeat an uncertain action. |
| 4. Expand | ACP and direct adapters, then a signed Windows pilot. | Repeat the same suite per model, adapter and OS. Include reconnect, stale tool lists, mixed DPI, unsupported controls, permission revocation and upgrade tests. Track verified task completion, time per observation, image bytes per turn and unwanted focus changes. Publish only combinations that pass. |

### First engineering task

Implement the fake helper and failing policy tests alongside [permission tests](../test/c1-permissions.test.mjs), [browser routing](../test/browser-control-routing.test.mjs), [Codex tests](../test/codex-provider.test.mjs) and [remote commands](../test/c2-remote-commands.test.mjs). Then run the packaged comparison with a disposable fixture app. The key result is whether Cuppet can operate exactly one approved window and reliably stop, even if a provider, renderer or helper misbehaves.
