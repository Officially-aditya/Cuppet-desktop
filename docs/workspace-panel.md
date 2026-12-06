# Cuppet Desktop workspace panel

Updated: 2026-12-06
Plan: *Cuppet Desktop workspace panel plan (file tree, changes and browser)*, 25 November 2026, phases 0–6.

## Goal

Give chat a modern, list-first right-hand workspace inspector (**Files**, **Changes**, **Browser**, **Memory**). Opening the panel starts on a clean workspace overview list; clicking any item opens it into the top tab bar (and closing opened tabs returns to the list). Chat stays the main surface.

The panel is a preview. Turn it on in **Settings → General → Workspace panel (preview)**. With it off, the memory graph keeps its old overlay.

## Status by phase

- **Memory:** displays saved project/session/global memory records (`cognitive.memoryQuery`), an inline remember composer (`cuppet.memory.remember`), forget/cite actions, and a separate **Semantic index** sub-view with PE3 router metrics and an optional structure canvas (distinct from the **Files** tree).
- **Files:** browse the project, filter by changed files, search by name (`/` shortcut), drag the tree splitter, preview text (with word wrap and line jumps), images, SVGs, and rendered Markdown (`Preview | Source`), and add file/selection references straight to the chat composer.
- **Changes:** review edits scoped to **This chat**, **Selected turn**, or **Git** (`Uncommitted` and `Branch` diffs via `projects.gitDiff`), switch between Unified and side-by-side Split diffs, jump between hunks, undo the latest reversible edit, and send individual diff hunks or files to chat.
- **Browser:** preview your app in an isolated browser with an always-accessible local dev-server menu, **Full / Mobile / Tablet** viewport presets, a page console error/warning drawer with one-click context sending to chat, and an annotator with region crop, highlight box, and arrow tools.

| Phase | Deliverable | Status |
| --- | --- | --- |
| 0 | Panel shell, Memory tab | Done. Available on active project chats and project drafts; state (open, tab, width) saved per project under `cuppet.desktop.*`, adapting to collapsed sidebars and narrow overlay viewports (`<= 860px`). |
| 1 | Changes tab | Done. Diff parser in `diff-parse.ts`, model in `changes-model.ts`, syntax-highlighted Unified/Split rendering, Git working-tree/branch scopes, hunk citations, and Undo latest edit. |
| 2 | Files tab | Done, with lazy listing, paging past 2,000 entries, Changed filter, git-ignored entries dimmed, search (`/`), resizable split preview (text, image, Markdown, SVG), live refresh, and composer citations. |
| 3 | Browser tab | Done, with dev-server popover, viewport presets (Full, Mobile, Tablet), console error drawer/chat bridge, downloads to Downloads, pop-ups, and dimmed still cover under dialogs. |
| 4 | Annotate to chat | Done, with region crop, highlight boxes, arrows, dimension readout, and composer attachment. |
| 5 | Agent-driven browser | Done. The agent drives the Browser tab page with 18 `cuppet_browser_*` tools (see below), with every provider: built-in models through the tool runtime, and Codex, Kiro, OpenCode, Claude Code and Antigravity through Cuppet's session MCP server. browserControl screenshots also render as collapsible transcript cards. |
| 6 | Polish and release | Done: link routing (`Settings → General → Open chat links in workspace panel`), palette actions, shortcuts, accessible names, Windows fixes, this note and the README. |

## Keyboard and palette

| Action | macOS | Windows and Linux |
| --- | --- | --- |
| Show or hide the panel | ⌥⌘B | Ctrl+Alt+B |
| Files tab | ⌥⌘1 | Ctrl+Alt+1 |
| Changes tab | ⌥⌘2 | Ctrl+Alt+2 |
| Browser tab | ⌥⌘3 | Ctrl+Alt+3 |
| Memory tab | ⌥⌘4 | Ctrl+Alt+4 |

A tab shortcut hides the panel when that tab is already showing. The same five actions appear in the `/` palette as "Toggle workspace panel" and "Show … tab"; from the palette a tab is always shown, never hidden. The shortcuts are ignored while a modal is open.

Implementation notes:

- `workspace-panel-commands.ts` defines the shortcuts and palette entries. Palette entries have `authority: 'renderer'`, so `use-chat-palette.tsx` sends them to `App` as a `cuppet:renderer-command` window event instead of to the runtime.
- On macOS the physical key decides, because Option changes the typed character (⌥⌘1 types ¡). On Windows and Linux the typed character must also match, because AltGr reports Ctrl+Alt. AltGr+2 (`@` or `²` on many layouts) and AltGr+7 (`{` on German keyboards) keep typing.
- When a Browser tab page has focus, Electron main catches these keys in `before-input-event` and replays them in the Cuppet window (`APP_SHORTCUTS` in `src/main/browser-pane.mjs`). The same AltGr rule applies there.

Inside the panel, the tab strip follows the WAI-ARIA tabs pattern (arrow keys, Home, End). The file tree is a `tree` with `treeitem` rows: Up and Down move, Right opens or enters a folder, Left closes or goes to the parent, Enter and Space toggle a folder. Rows have spoken names that include what the icons show, such as "src, folder, contains changes from this chat" or "dist, folder, ignored by git". Changed files in the Changes tab are announced with their status and line counts. The resize handle is a `separator` that responds to Left, Right, Home and End.

## New IPC surface

All entries are declared in `src/shared/ipc-contract.mjs` with argument validators and generated into the preload with `npm run ipc:generate`. `npm run ipc:check` fails if the two drift apart.

| Method or event | Purpose |
| --- | --- |
| `projects.listDirectory(projectId, path?, { offset?, limit? })` | One folder level, paged (limit at most 20,000). |
| `projects.readFile(projectId, path)` | A size-capped preview: text, image data URL or a refusal for other binary types. |
| `projects.searchFiles(projectId, query)` | File name search, at most 100 results. |
| `projects.gitDiff(projectId, { scope })` | Working-tree uncommitted (including untracked files) or branch diff against base branch. |
| `projects.watchDirectories(projectId, paths)` | Watches exactly the folders the tree shows (at most 512). |
| `projects.onFilesChanged` | Folders and children that changed, batched every 200 ms. |
| `sessions.toolImage(sessionId, executionId, index)` | A screenshot from a tool result, for transcript cards. |
| `browser.state`, `show`, `hide`, `cover`, `navigate`, `command`, `capture` | Control of the per-project page. |
| `browser.devServers()` | Local servers listening on loopback, for the dev-server pill. |
| `browser.revealDownload(downloadId)` | Shows a finished download in Finder or Explorer. |
| `browser.onState`, `onFocusAddress`, `onAppShortcut`, `onDownload` | Events from the page to the renderer. |

The plan put filesystem access in the runtime process. It lives in Electron main instead (`src/main/project-files.mjs`, `src/main/project-watch.mjs`), behind the same realpath and root-escape checks used for opening files. None of these methods are exposed to remote devices, and paired devices still receive no file contents.

## Browser isolation model

- Each project gets one `WebContentsView` owned by Electron main, laid over the Browser tab. At most three pages stay alive.
- Pages use the `persist:cuppet-browser` session, separate from the app window and from the user's Chrome. They run sandboxed with context isolation, no Node and no preload.
- Only `http:` and `https:` load in the page. Other schemes go to the operating system or are refused. `<webview>` attachment is refused.
- Every permission request is denied except sanitized clipboard writes. Camera, microphone, location and notifications are denied.
- The page never covers Cuppet's own dialogs. While any dialog overlaps the Browser tab, including approvals and questions, the page is hidden and replaced by a dimmed still.
- browserControl, which drives the user's real Chrome, is unchanged and stays separate from the in-app page.

## Agent browser tools

While the workspace panel is on and the Cuppet window is open, project chats get these tools. The agent uses the same page the Browser tab shows, so the user can watch it; with the panel closed it drives that page off screen. Requests from one project run one at a time.

| Tool | What it does |
| --- | --- |
| `status`, `snapshot`, `screenshot` | Read the page. A snapshot lists interactive elements as `[ref] role "name" state`; refs stay valid until the page navigates. Screenshots are at most 1,568 px on the long edge. |
| `navigate` | Open an address (bare `localhost:3000` works), or back, forward, reload. Reports a "Leave site?" page and leaves it only with `force`. |
| `click`, `hover`, `type`, `press`, `scroll`, `select` | Real input events, by ref or by screenshot position. Covered or disabled elements are refused unless `force`. |
| `drag` | Mouse drags in steps, and HTML drag and drop through DevTools. |
| `upload` | Chooses project files for a file input, or for the chooser a button opens. Files outside the project are refused. |
| `dialog` | Answers alert, confirm and prompt. While one is open, other tools except `screenshot`, `console` and `network` are refused with a notice. |
| `resize` | Sets a page size (200–3840 × 200–4000 CSS px), optionally mobile with touch. Kept across navigation until `reset`. |
| `wait` | Waits for text or a selector to appear or disappear, up to 30 s. |
| `evaluate` | Runs a script in the page and returns the result. |
| `console`, `network` | Page errors and warnings, and the request log (failed requests by default). |

Implementation: `src/runtime/app-browser.mjs` defines the tools and asks permission, and sends each request to Electron main, where `src/main/browser-agent.mjs` runs it. Page reading runs in an isolated world (`browser-agent-page.mjs`); dialogs, file choosers, emulation, drag and drop and the network log use the page's DevTools session (`browser-agent-devtools.mjs`).

Permissions:

- Reading is allowed like browserControl observation.
- Acting is asked per site; "Always" covers that site for the rest of the chat. Auto mode allows acting on localhost and loopback addresses without asking.
- `evaluate` is asked per script. `upload` is asked per site and set of files, except on local dev servers in Auto mode.
- Each acting request carries the origin the user allowed and is refused if the page has moved to another origin since.
- Full access allows everything. Plan mode allows only reading.
- The page never takes focus from the Cuppet window.

Check it with `npx electron scripts/smoke-browser-agent.mjs` and `node --test test/browser-agent-tools.test.mjs`.

## Windows

Windows is a supported target, and these parts behave differently there:

- **File watching.** On Windows an open watch handle on a folder blocks deleting or renaming it, so `rm -rf dist` would fail with EPERM while `dist` is expanded. Cuppet uses one recursive watch on the project root instead and drops events for folders that are not shown. Folders reached through a link or junction, and systems where recursive watching is unavailable, fall back to one watch per folder.
- **Paths.** Renderer paths with backslashes are normalised. Absolute, UNC and drive paths are refused, including drive-relative paths such as `C:foo`. A `:` inside a name is refused on Windows because it would address an NTFS alternate data stream.
- **Changes tab.** Tool paths are matched to the project root without regard to case, because tools report the same folder as `C:\Work` and `c:\work`.
- **Shortcuts.** Ctrl+Alt shortcuts give way to AltGr characters, as described above.
- **Window chrome.** The header draws its own minimise, maximise and close buttons in place of the macOS traffic lights.
- **Dev servers.** Listening ports come from `netstat` on Windows and from `lsof` or `ss` elsewhere. A listening socket is recognised by its foreign port 0 as well as by the `LISTENING` state, because non-English Windows translates the state (`ABHÖREN` in German). `netstat` gives only process IDs, so names come from `tasklist`, which lets Cuppet leave out its own processes as it does on macOS and Linux.
- **Downloads.** Names Windows refuses, such as `CON.txt` or `nul`, are saved with a leading `_`, and trailing dots and spaces are dropped. Two downloads whose names differ only in case get separate files, because NTFS treats them as one name.
- **Mouse buttons.** A mouse's back and forward buttons go back and forward in the Browser tab while its page has focus. Windows and Linux report them as window app-commands.
- **Files tab.** `Thumbs.db` and `desktop.ini` are hidden like `.DS_Store`, and the hidden names match without regard to case. Previews show CRLF files with plain line breaks, and UTF-16 files with a byte order mark, which Windows PowerShell 5 writes by default, as text instead of binary.

## Smoke tests

- `npx electron scripts/smoke-browser-pane.mjs` checks the native Browser view.
- After `npm run build:renderer`, `npx electron scripts/smoke-workspace-panel.mjs` checks link routing, device presets, keyboard navigation, and live Git and Files updates against local fixtures.

## Known gaps

- Very long turns can lose diffs, because the chat keeps at most 120 activity items per message.
- The panel is read-only. Editing stays with the OS editor.

## Release notes

**Workspace panel (preview).** Turn it on in **Settings → General**. It adds a resizable right-hand panel (and compact overlay drawer below 860px) with Files, Changes, Browser and Memory tabs for project chats and project drafts, plus optional routing of chat links directly into the panel.

- **Files:** browse the project, filter to chat-changed files, search by name (`/`), preview text (wrap + line jumps), images, SVGs and rendered Markdown, and cite files/lines into chat.
- **Changes:** inspect **This chat**, **Selected turn**, or **Git** (`Uncommitted` and `Branch`) diffs with Unified/Split views, hunk navigation, undo latest edit, and hunk citations to chat.
- **Browser:** preview your app in an isolated browser with an always-available local server menu, Full/Mobile/Tablet viewport presets, console error inspection with one-click sending to chat, and screenshot annotation with crop, box, and arrow tools.
- **Shortcuts:** ⌥⌘B or Ctrl+Alt+B shows the panel, and ⌥⌘1–4 or Ctrl+Alt+1–4 picks a tab. The actions are also in the `/` palette.
- **Windows:** watching the tree no longer stops other programs from deleting folders you have open in it. Dev servers are found on non-English Windows, mouse back and forward buttons work in the Browser tab, and UTF-16 files preview as text.
- **For developers:** new IPC methods `projects.listDirectory`, `readFile`, `searchFiles`, `gitDiff`, `watchDirectories` and the `browser.*` family, listed above. They are local to the desktop and not available to remote devices.
