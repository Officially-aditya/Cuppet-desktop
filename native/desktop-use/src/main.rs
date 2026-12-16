//! Each process owns exactly one picker and at most one non-renewable grant.
//! The parent owns the private pipes. Closing either pipe ends the session.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::time::{Duration, Instant};

mod pixels;
mod safety;
use safety::{sensitive, Exposure};
#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod platform;
#[cfg(target_os = "windows")]
#[path = "windows.rs"]
mod platform;
#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod platform;

type Result<T> = std::result::Result<T, &'static str>;
const LOST: &str = "Window closed, changed, or no longer accessible";
const DENIED: &str = "Desktop action denied";
const STALE: &str = "Stale snapshot. Observe again";
const RESTRICTED: &str =
    "No input sent. Leave restricted controls to the user. Use only unrelated enabled controls";
const SENSITIVE: &str = "Sensitive control detected. Hand back to the user";
const PROTECTED_STOP: &str = "Cuppet stopped sharing because this window is still protected. Leave sensitive steps to the user";
const WINDOW_PENDING: &str =
    "Window still shared. The app is rebuilding its accessible controls. Wait and observe again";
const WINDOW_UNLISTED: &str =
    "Window still shared. macOS is not listing the selected window. Bring the same window into view";
const WINDOW_MINIMIZED: &str =
    "Window still shared. The selected window is minimized. Restore it from the Dock before observing again";
const WINDOW_BOUNDS: &str =
    "Window still shared. macOS cannot read its position or size. Wait for the window to settle";
const UNFOCUSED: &str = "Window still shared. No input sent. Observe again. Foreground actions need the selected window in front. Wait for the user or use focus when they are idle";
const INTERRUPTED: &str = "Window still shared. User input interrupted control before dispatch. Wait for the user to finish, then observe again before acting";
const NO_FRAME: &str = "Window still shared. Use the accessible controls for now. Observe again for a fresh screenshot before any pointer action";
const UNCERTAIN: &str = "Action outcome uncertain. Do not repeat. Hand back to the user";
const UNCONFIRMED: &str = "Unconfirmed. Do not repeat this action";
const EFFECT_TIMEOUT: Duration = Duration::from_secs(3);
const READ_SETTLE_TIMEOUT: Duration = Duration::from_millis(750);
const LIMIT: usize = 256;

fn window_paused(error: &str) -> bool {
    matches!(
        error,
        WINDOW_PENDING | WINDOW_UNLISTED | WINDOW_MINIMIZED | WINDOW_BOUNDS
    )
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Observe,
    Foreground,
    Background,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Press {},
    SetValue {
        text: String,
    },
    Scroll {
        direction: Direction,
    },
    Click {
        x: u32,
        y: u32,
    },
    DoubleClick {
        x: u32,
        y: u32,
    },
    Drag {
        x: u32,
        y: u32,
        #[serde(rename = "endX")]
        end_x: u32,
        #[serde(rename = "endY")]
        end_y: u32,
    },
    Key {
        key: Key,
    },
    Focus {},
}
#[derive(Debug, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Up,
    Down,
}
#[derive(Debug, Deserialize, Copy, Clone)]
#[serde(rename_all = "lowercase")]
enum Key {
    Left,
    Right,
    Up,
    Down,
    Tab,
    Escape,
    Home,
    End,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Status {},
    Permission {
        screen: bool,
    },
    List {
        #[serde(rename = "bundleId")]
        bundle_id: Option<String>,
    },
    Grant {
        index: usize,
        mode: Mode,
        screenshots: bool,
    },
    Observe {
        #[serde(default)]
        screenshot: bool,
    },
    // Only the local controller can request this after user approval.
    Resume {},
    Act {
        #[serde(rename = "snapshotId")]
        snapshot: u64,
        #[serde(rename = "ref")]
        reference: Option<usize>,
        input: Action,
    },
}

#[derive(Serialize, Clone, Debug, PartialEq)]
struct Node {
    #[serde(rename = "ref")]
    index: usize,
    depth: u8,
    role: String,
    label: String,
    value: String,
    enabled: bool,
    actions: Vec<&'static str>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    restricted: bool,
}
fn clean(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        .take(160)
        .collect()
}
fn blocked(application: &str) -> bool {
    application.to_lowercase().contains("cuppet") || protected_title(application)
}
// Titles can include the name of a project open in a browser. Check Cuppet
// against the application itself while still excluding sensitive windows.
fn protected_title(s: &str) -> bool {
    let s = s.to_lowercase();
    [
        "keychain",
        "1password",
        "bitwarden",
        "keepass",
        "system settings",
        "windows security",
        "loginwindow",
        "securityagent",
        "polkit",
        "pinentry",
    ]
    .iter()
    .any(|t| s.contains(t))
}
#[derive(PartialEq, Debug, Clone, Copy)]
struct Bounds {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
}
struct Tree<E> {
    entries: Vec<(Node, E)>,
    protected: bool,
    bounds: Bounds,
    truncated: bool,
    redacted: bool,
    // Walkers visit parents before children. Keep a restricted control's
    // descendants out of reach, even when they expose separate actions.
    restricted_parent: Option<(usize, Exposure)>,
}
impl<E> Tree<E> {
    fn new(bounds: Bounds) -> Self {
        Self {
            entries: vec![],
            protected: false,
            bounds,
            truncated: false,
            redacted: false,
            restricted_parent: None,
        }
    }
    fn push(
        &mut self,
        element: E,
        depth: u8,
        role: String,
        label: String,
        value: String,
        actions: Option<Vec<&'static str>>,
    ) {
        // Inspect the full label before clipping it for the provider.
        let exposure = safety::classify(
            &role,
            &label,
            &value,
            actions.as_deref().unwrap_or_default(),
        );
        if exposure == Exposure::Screen {
            self.protected = true;
            return;
        }
        self.restricted_parent = self
            .restricted_parent
            .filter(|(i, _)| self.entries[*i].0.depth < depth);
        let inherited = self
            .restricted_parent
            .map_or(Exposure::Normal, |(_, level)| level);
        let exposure = inherited.max(exposure);
        let restricted = exposure != Exposure::Normal;
        if exposure > inherited {
            // A button can have an empty name with its caption in a child.
            // Walk past layout groups to the nearest press target. If a
            // restricted subtree contains private text, redact it throughout.
            let mut root = self.entries.len();
            if let Some((parent, _)) = self.restricted_parent {
                root = parent;
            } else if !actions.as_ref().is_some_and(|a| a.contains(&"press")) {
                let mut below = depth;
                for (i, (n, _)) in self.entries.iter().enumerate().rev() {
                    if n.depth >= below {
                        continue;
                    }
                    below = n.depth;
                    if n.actions.contains(&"press") {
                        root = i;
                        break;
                    }
                }
            }
            for (n, _) in &mut self.entries[root..] {
                n.restrict(exposure);
            }
            self.restricted_parent = Some((root, exposure));
        }
        self.redacted |= exposure == Exposure::Redact;
        let mut node = Node {
            index: self.entries.len() + 1,
            depth,
            role: clean(&role),
            label: clean(&label),
            value: clean(&value),
            enabled: actions.is_some(),
            actions: actions.unwrap_or_default(),
            restricted: false,
        };
        if restricted {
            node.restrict(exposure);
        }
        self.entries.push((node, element));
    }
    fn restricted(&self) -> bool {
        self.entries.iter().any(|(n, _)| n.restricted)
    }
    fn nodes(&self) -> Vec<&Node> {
        self.entries.iter().map(|(n, _)| n).collect()
    }
}
impl Node {
    fn restrict(&mut self, exposure: Exposure) {
        self.restricted = true;
        self.enabled = false;
        self.actions.clear();
        self.value.clear();
        if exposure == Exposure::Redact {
            self.label.clear();
        }
    }
}
trait Window: Sized {
    type Element;
    fn list() -> Result<Vec<Self>>;
    fn list_for_bundle(_id: &str) -> Result<Vec<Self>> {
        Err(DENIED)
    }
    fn title(&self) -> String;
    // The picker title can include private document names and tab titles.
    fn app_name(&self) -> String;
    fn read(&self) -> Result<Tree<Self::Element>>;
    fn same(a: &Self::Element, b: &Self::Element) -> bool;
    fn perform(
        &self,
        element: Option<&Self::Element>,
        action: &Action,
        bounds: Bounds,
        mode: Mode,
    ) -> Result<()>;
    fn capture(&self, bounds: Bounds) -> Result<String>;
    // Identity and permission checks apply even when only reading a window.
    fn guard(&self) -> Result<()>;
    fn focused(&self) -> Result<bool>;
    fn mark_input(&mut self);
    fn input_changed(&self, mode: Mode) -> Result<bool>;
    fn check_control(&self, mode: Mode, focusing: bool) -> Result<()> {
        let focused = self.focused()?;
        match mode {
            Mode::Observe => Err(DENIED),
            Mode::Background if !focused => Ok(()),
            Mode::Foreground if !focused && !focusing => Err(UNFOCUSED),
            _ if self.input_changed(mode)? => Err(INTERRUPTED),
            _ => Ok(()),
        }
    }
    fn begin(&mut self, mode: Mode) -> Result<()>;
}
struct Session<W: Window> {
    target: W,
    mode: Mode,
    screenshots: bool,
    started: Instant,
    count: u64,
    previous: Option<(Tree<W::Element>, Option<String>)>,
    uncertain: bool,
}
impl<W: Window> Session<W> {
    fn check(&self) -> Result<()> {
        if self.started.elapsed() > Duration::from_secs(600) || self.count >= 500 {
            return Err("Session limit reached");
        }
        self.target.guard()
    }
    fn observe(&mut self, image: bool) -> Result<Value> {
        self.previous = None;
        if image && !self.screenshots {
            return Err("Screenshots were not approved");
        }
        let tree = self
            .read_when_ready(Instant::now() + READ_SETTLE_TIMEOUT, None)?
            .0;
        let mut view = self.snapshot(tree, image)?;
        if self.uncertain {
            view["status"] = json!("unconfirmed");
        }
        Ok(view)
    }
    // A tab or Space transition can temporarily hide the window or remove a
    // child mid-walk. Discard that entire read. Never retry input or relax
    // identity checks, and keep the input baseline across failed reads.
    fn read_when_ready(
        &mut self,
        deadline: Instant,
        after_action: Option<&Action>,
    ) -> Result<(Tree<W::Element>, bool)> {
        let mut started = false;
        let mut interrupted = false;
        let mut delay = Duration::from_millis(50);
        loop {
            let result = self.check().and_then(|_| {
                if !started {
                    if let Some(action) = after_action {
                        let focusing = matches!(action, Action::Focus {});
                        interrupted = self.target.check_control(self.mode, focusing).is_err();
                    }
                    if self.mode != Mode::Observe {
                        self.target.mark_input();
                    }
                    started = true;
                }
                self.read_tree()
            });
            match result {
                Ok(tree) => return Ok((tree, interrupted)),
                Err(error @ (WINDOW_PENDING | WINDOW_UNLISTED | WINDOW_BOUNDS)) => {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        return Err(error);
                    }
                    std::thread::sleep(delay.min(remaining));
                    delay = (delay * 2).min(Duration::from_millis(250));
                }
                Err(error) => return Err(error),
            }
        }
    }
    fn read_tree(&self) -> Result<Tree<W::Element>> {
        let tree = self.target.read()?;
        if tree.protected {
            return Err(SENSITIVE);
        }
        Ok(tree)
    }
    fn snapshot(&mut self, tree: Tree<W::Element>, image: bool) -> Result<Value> {
        let mut result =
            json!({"snapshotId":self.count+1,"nodes":tree.nodes(),"truncated":tree.truncated});
        if tree.restricted() {
            result["restricted"] = json!(true);
        }
        if image && tree.redacted {
            result["screenshotError"] = json!(
                "Screenshot withheld to protect private text. Use unrelated enabled controls"
            );
        } else if image {
            if tree.bounds.w == 0
                || tree.bounds.h == 0
                || tree.bounds.w > 8192
                || tree.bounds.h > 8192
                || tree.bounds.w * tree.bounds.h > 16_777_216
            {
                return Err("Unsupported window size");
            }
            match self.target.capture(tree.bounds) {
                Ok(frame) => {
                    result["image"] = json!(frame);
                    result["width"] = json!(tree.bounds.w);
                    result["height"] = json!(tree.bounds.h);
                }
                Err(NO_FRAME) => result["screenshotError"] = json!(NO_FRAME),
                Err(error) => return Err(error),
            }
        }
        self.check()?;
        if self.mode != Mode::Observe {
            result["focused"] = json!(self.target.focused()?);
        }
        self.count += 1;
        self.previous = Some((tree, result["image"].as_str().map(str::to_owned)));
        Ok(result)
    }
    // AXPress can return before a browser has even started navigating. Poll
    // only the approved tree, checking for input before and after each read.
    // Publish one snapshot and capture at most one post-action frame.
    fn observe_effect(
        &mut self,
        before: &Tree<W::Element>,
        action: &Action,
        element: Option<&W::Element>,
        frame: Option<&str>,
    ) -> Result<(Value, bool)> {
        let focusing = matches!(action, Action::Focus {});
        let start = Instant::now();
        let deadline = start + EFFECT_TIMEOUT;
        // Some pointer and key actions only change pixels. Allow a short
        // redraw before taking the single result frame. Missing controls
        // still get the full read budget, even for these actions.
        let effect_deadline = if frame.is_some() && element.is_none() {
            start + READ_SETTLE_TIMEOUT
        } else {
            deadline
        };
        let mut delay = Duration::from_millis(130);
        loop {
            std::thread::sleep(delay);
            let (tree, interrupted) = self.read_when_ready(deadline, Some(action))?;
            let interrupted =
                interrupted || self.target.check_control(self.mode, focusing).is_err();
            let ready = match action {
                Action::Focus {} => true,
                // A redraw elsewhere cannot confirm a field edit. Wait for
                // the requested value on the same retained element.
                Action::SetValue { text } => element.is_some_and(|target| {
                    tree.entries
                        .iter()
                        .any(|(n, e)| n.value == *text && W::same(e, target))
                }),
                _ => before.bounds != tree.bounds || before.nodes() != tree.nodes(),
            };
            let remaining = effect_deadline.saturating_duration_since(Instant::now());
            if !interrupted && !ready && !remaining.is_zero() {
                delay = (delay * 2).min(Duration::from_millis(500)).min(remaining);
                continue;
            }
            let view = self.snapshot(tree, frame.is_some())?;
            let interrupted =
                interrupted || self.target.check_control(self.mode, focusing).is_err();
            let verified = match action {
                // The exact field value remains verifiable after a focus switch.
                Action::SetValue { .. } => ready,
                Action::Focus {} => !interrupted && view["focused"] == true,
                _ => {
                    !interrupted
                        && (ready || view["image"].as_str().is_some_and(|new| Some(new) != frame))
                }
            };
            return Ok((view, verified));
        }
    }
    fn act(&mut self, snapshot: u64, reference: Option<usize>, action: Action) -> Result<Value> {
        if let Err(error) = self.check() {
            self.previous = None;
            return Err(error);
        }
        if self.mode == Mode::Observe {
            return Err(DENIED);
        }
        if self.uncertain {
            return Err(UNCERTAIN);
        }
        if self.count != snapshot {
            return Err(STALE);
        }
        let (before, frame) = self.previous.take().ok_or(STALE)?;
        let focusing = matches!(action, Action::Focus {});
        self.target.check_control(self.mode, focusing)?;
        let image = frame.is_some();
        let now = self.read_tree()?;
        // Refuse a blocked target in the supplied snapshot even if unrelated
        // controls have since changed. A stale warning could invite a retry.
        if reference
            .and_then(|r| r.checked_sub(1))
            .and_then(|i| before.entries.get(i))
            .is_some_and(|(n, _)| n.restricted)
        {
            return Err(RESTRICTED);
        }
        // Focus targets the retained window itself. A background app can
        // animate or rebuild its controls while the user switches windows.
        if !focusing && (before.bounds != now.bounds || before.nodes() != now.nodes()) {
            return Err(STALE);
        }
        let b = now.bounds;
        // Coordinates and keys lack a validated control reference. They
        // cannot be used to reach a disabled control or one of its children.
        if now.restricted()
            && matches!(
                action,
                Action::Click { .. }
                    | Action::DoubleClick { .. }
                    | Action::Drag { .. }
                    | Action::Key { .. }
            )
        {
            return Err(RESTRICTED);
        }
        let point = |x: u32, y: u32| image && x < b.w && y < b.h;
        let semantic = match &action {
            Action::Press {} => Some("press"),
            Action::SetValue { text }
                if text.len() <= 2048 && !text.chars().any(char::is_control) =>
            {
                Some("set_value")
            }
            Action::Scroll { .. } => Some("scroll"),
            Action::Click { .. } | Action::DoubleClick { .. } | Action::Drag { .. }
                if !image && self.screenshots && self.mode == Mode::Foreground =>
            {
                return Err(NO_FRAME);
            }
            Action::Click { x, y } | Action::DoubleClick { x, y } if point(*x, *y) => None,
            Action::Drag { x, y, end_x, end_y } if point(*x, *y) && point(*end_x, *end_y) => None,
            Action::Focus {} | Action::Key { .. } => None,
            _ => return Err(DENIED),
        };
        let element = if let Some(name) = semantic {
            let i = reference.and_then(|r| r.checked_sub(1)).ok_or(DENIED)?;
            // A plausible ref can be absent from the current control list.
            // Nothing was dispatched. Invalidate this snapshot and refresh.
            let (n, e) = now.entries.get(i).ok_or(STALE)?;
            if !n.enabled || !n.actions.contains(&name) || !W::same(&before.entries[i].1, e) {
                return Err(STALE);
            }
            Some(e)
        } else {
            if reference.is_some() || self.mode != Mode::Foreground {
                return Err(DENIED);
            }
            if let Some(previous) = frame.as_ref().filter(|_| !focusing) {
                if self.target.capture(b)? != *previous {
                    return Err(STALE);
                }
            }
            None
        };
        self.check()?;
        self.target.check_control(self.mode, focusing)?;
        self.uncertain = true;
        if let Err(error) = self.target.perform(element, &action, b, self.mode) {
            // Backends only report these before dispatch. A partial sequence
            // must never be retried, even if focus returns.
            if matches!(error, INTERRUPTED | UNFOCUSED | STALE) || window_paused(error) {
                self.uncertain = false;
                return Err(error);
            }
            return Err(UNCERTAIN);
        }
        // Focus has no application-side input to replay. Losing the race
        // to a user switching apps again must not poison the next snapshot.
        if focusing {
            self.uncertain = false;
        }
        let (mut after, verified) =
            match self.observe_effect(&before, &action, element, frame.as_deref()) {
                Ok(result) => result,
                Err(SENSITIVE) => return Err(UNCERTAIN),
                Err(error) if focusing => return Err(error),
                // An inaccessible window after dispatch is never a pre-dispatch
                // pause. Keep the pipe readable and the action lock engaged.
                Err(error) if window_paused(error) => {
                    return Ok(json!({
                        "status": "unconfirmed",
                        "outcome": UNCONFIRMED,
                        "pause": "window",
                        "message": error,
                    }))
                }
                Err(_) => return Err(UNCERTAIN),
            };
        if focusing && !verified {
            after["status"] = json!("paused");
            after["outcome"] = json!("Focus interrupted. Window still shared");
            after["nextStep"] =
                json!("Wait for the user to finish, then observe again before acting");
            return Ok(after);
        }
        after["outcome"] = json!(if verified {
            "Observed UI change. Verify the intended effect before continuing"
        } else {
            UNCONFIRMED
        });
        self.uncertain = !verified;
        if self.uncertain {
            after["status"] = json!("unconfirmed");
        }
        Ok(after)
    }
}
#[derive(Default)]
struct Engine<W: Window> {
    choices: Vec<W>,
    session: Option<Session<W>>,
    suspended: bool,
}
impl<W: Window> Engine<W> {
    fn run(&mut self, req: Request) -> Result<Value> {
        if let Some(s) = &mut self.session {
            if self.suspended {
                if !matches!(req, Request::Resume {}) {
                    return Err(DENIED);
                }
                // No polling, borrowed references, screenshots or dispatch.
                // One local approval permits one check of the original grant.
                let view = match s.observe(false) {
                    Err(SENSITIVE) => return Err(PROTECTED_STOP),
                    other => other?,
                };
                self.suspended = false;
                return Ok(view);
            }
            let result = match req {
                Request::Observe { screenshot } => s.observe(screenshot),
                Request::Act {
                    snapshot,
                    reference,
                    input,
                } => s.act(snapshot, reference, input),
                _ => Err(DENIED),
            };
            if matches!(result, Err(SENSITIVE)) {
                if s.uncertain {
                    return Err(UNCERTAIN);
                }
                s.previous = None;
                self.suspended = true;
            }
            return result;
        }
        match req {
            Request::Status {} => Ok(platform::status(false, false)),
            Request::Permission { screen } => Ok(platform::status(true, screen)),
            Request::List { bundle_id } => {
                self.choices.clear();
                self.choices = match bundle_id {
                    Some(id) => W::list_for_bundle(&id)?,
                    None => W::list()?,
                }
                .into_iter()
                .filter(|w| !protected_title(&w.title()))
                .take(128)
                .collect();
                Ok(json!({
                    "windows": self.choices.iter().map(|w| clean(&w.title())).collect::<Vec<_>>(),
                    "appNames": self.choices.iter().map(|w| clean(&w.app_name())).collect::<Vec<_>>(),
                }))
            }
            Request::Grant {
                index,
                mode,
                screenshots,
            } => {
                if index >= self.choices.len() {
                    return Err(DENIED);
                }
                let mut target = self.choices.swap_remove(index);
                self.choices.clear();
                target.begin(mode)?;
                let app_name = clean(&target.app_name());
                self.session = Some(Session {
                    target,
                    mode,
                    screenshots,
                    started: Instant::now(),
                    count: 0,
                    previous: None,
                    uncertain: false,
                });
                Ok(json!({"ready":true, "appName":app_name}))
            }
            _ => Err(DENIED),
        }
    }
}
fn main() {
    let mut engine = Engine::<platform::Target> {
        choices: vec![],
        session: None,
        suspended: false,
    };
    let mut stdin = io::stdin().lock();
    loop {
        let mut buf = Vec::new();
        if stdin
            .by_ref()
            .take(16385)
            .read_until(b'\n', &mut buf)
            .is_err()
            || buf.last() != Some(&b'\n')
            || buf.len() > 16384
        {
            break;
        }
        let result = serde_json::from_slice(&buf)
            .map_err(|_| "Invalid desktop request")
            .and_then(|req| engine.run(req));
        let response = response(result);
        if writeln!(io::stdout().lock(), "{}", response).is_err() || response["fatal"] == true {
            break;
        }
    }
}
fn response(result: Result<Value>) -> Value {
    match result {
        Ok(value) => json!({"ok":true,"result":value}),
        Err(error) => {
            let reason = match error {
                RESTRICTED => "restricted",
                SENSITIVE => "sensitive",
                STALE => "stale",
                UNFOCUSED => "focus",
                INTERRUPTED => "input",
                NO_FRAME => "frame",
                _ if window_paused(error) => "window",
                _ => return json!({"ok":false,"error":error,"fatal":true}),
            };
            json!({"ok":false,"error":error,"fatal":false,"pause":reason})
        }
    }
}
#[cfg(test)]
mod tests;
