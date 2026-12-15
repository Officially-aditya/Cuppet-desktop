//! Each process owns exactly one picker and at most one non-renewable grant.
//! The parent owns the private pipes. Closing either pipe ends the session.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::time::{Duration, Instant};

mod pixels;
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
const LIMIT: usize = 256;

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
}
fn clean(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        .take(160)
        .collect()
}
fn sensitive(s: &str) -> bool {
    let s = s.to_lowercase();
    [
        "password",
        "securetext",
        "passcode",
        "credential",
        "one-time",
        "payment",
        "credit card",
        "security code",
        "private key",
        "recovery phrase",
        "sign in",
        "authorize",
        "purchase",
        "confirm",
        "delete",
        "send money",
        "pay now",
        "place order",
        "allow access",
    ]
    .iter()
    .any(|t| s.contains(t))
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
}
impl<E> Tree<E> {
    fn new(bounds: Bounds) -> Self {
        Self {
            entries: vec![],
            protected: false,
            bounds,
            truncated: false,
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
        let role = clean(&role);
        let label = clean(&label);
        if sensitive(&role) || sensitive(&label) {
            self.protected = true;
            return;
        }
        self.entries.push((
            Node {
                index: self.entries.len() + 1,
                depth,
                role,
                label,
                value: clean(&value),
                enabled: actions.is_some(),
                actions: actions.unwrap_or_default(),
            },
            element,
        ));
    }
    fn nodes(&self) -> Vec<&Node> {
        self.entries.iter().map(|(n, _)| n).collect()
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
    fn guard(&self, mode: Mode) -> Result<()>;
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
        self.target.guard(self.mode)
    }
    fn observe(&mut self, image: bool) -> Result<Value> {
        self.previous = None;
        self.check()?;
        if image && !self.screenshots {
            return Err("Screenshots were not approved");
        }
        let tree = self.target.read()?;
        if tree.protected {
            return Err("Sensitive control detected. Hand back to the user");
        }
        let mut result =
            json!({"snapshotId":self.count+1,"nodes":tree.nodes(),"truncated":tree.truncated});
        if image {
            if tree.bounds.w == 0
                || tree.bounds.h == 0
                || tree.bounds.w > 8192
                || tree.bounds.h > 8192
                || tree.bounds.w * tree.bounds.h > 16_777_216
            {
                return Err("Unsupported window size");
            }
            result["image"] = json!(self.target.capture(tree.bounds)?);
            result["width"] = json!(tree.bounds.w);
            result["height"] = json!(tree.bounds.h);
        }
        self.check()?;
        self.count += 1;
        self.previous = Some((tree, result["image"].as_str().map(str::to_owned)));
        Ok(result)
    }
    fn act(&mut self, snapshot: u64, reference: Option<usize>, action: Action) -> Result<Value> {
        self.check()?;
        if self.mode == Mode::Observe || self.uncertain {
            return Err(DENIED);
        }
        if self.count != snapshot {
            return Err(STALE);
        }
        let (before, frame) = self.previous.take().ok_or(STALE)?;
        let image = frame.is_some();
        let now = self.target.read()?;
        if now.protected || before.bounds != now.bounds || before.nodes() != now.nodes() {
            return Err(STALE);
        }
        let b = now.bounds;
        let point = |x: u32, y: u32| image && x < b.w && y < b.h;
        let semantic = match &action {
            Action::Press {} => Some("press"),
            Action::SetValue { text }
                if text.len() <= 2048 && !text.chars().any(char::is_control) =>
            {
                Some("set_value")
            }
            Action::Scroll { .. } => Some("scroll"),
            Action::Click { x, y } | Action::DoubleClick { x, y } if point(*x, *y) => None,
            Action::Drag { x, y, end_x, end_y } if point(*x, *y) && point(*end_x, *end_y) => None,
            Action::Focus {} | Action::Key { .. } => None,
            _ => return Err(DENIED),
        };
        let element = if let Some(name) = semantic {
            let i = reference.and_then(|r| r.checked_sub(1)).ok_or(DENIED)?;
            let (n, e) = now.entries.get(i).ok_or(DENIED)?;
            if !n.enabled || !n.actions.contains(&name) || !W::same(&before.entries[i].1, e) {
                return Err(STALE);
            }
            Some(e)
        } else {
            if reference.is_some() || self.mode != Mode::Foreground {
                return Err(DENIED);
            }
            if let Some(previous) = frame.as_ref() {
                if self.target.capture(b)? != *previous {
                    return Err(STALE);
                }
            }
            None
        };
        self.check()?;
        self.uncertain = true;
        let unknown = "Action outcome uncertain. Do not repeat. Hand back to the user";
        self.target
            .perform(element, &action, b, self.mode)
            .map_err(|_| unknown)?;
        std::thread::sleep(Duration::from_millis(130));
        let mut after = self.observe(image).map_err(|_| unknown)?;
        let changed = self.previous.as_ref().is_some_and(|(t, new_frame)| {
            before.nodes() != t.nodes() || before.bounds != t.bounds || frame != *new_frame
        });
        let verified = match &action {
            Action::SetValue { text } => self
                .previous
                .as_ref()
                .and_then(|(t, _)| t.entries.iter().find(|(_, e)| W::same(e, element.unwrap())))
                .is_some_and(|(n, _)| n.value == *text),
            Action::Focus {} => true,
            _ => changed,
        };
        after["outcome"] = json!(if verified {
            "Observed UI change. Verify the intended effect before continuing"
        } else {
            "Unconfirmed. Do not repeat this action"
        });
        self.uncertain = !verified;
        Ok(after)
    }
}
#[derive(Default)]
struct Engine<W: Window> {
    choices: Vec<W>,
    session: Option<Session<W>>,
}
impl<W: Window> Engine<W> {
    fn run(&mut self, req: Request) -> Result<Value> {
        if let Some(s) = &mut self.session {
            return match req {
                Request::Observe { screenshot } => s.observe(screenshot),
                Request::Act {
                    snapshot,
                    reference,
                    input,
                } => s.act(snapshot, reference, input),
                _ => Err(DENIED),
            };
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
        let fatal = matches!(result,Err(e) if e!=STALE);
        let response = match result {
            Ok(value) => json!({"ok":true,"result":value}),
            Err(error) => json!({"ok":false,"error":error,"fatal":fatal}),
        };
        if writeln!(io::stdout().lock(), "{}", response).is_err() || fatal {
            break;
        }
    }
}
#[cfg(test)]
mod tests;
