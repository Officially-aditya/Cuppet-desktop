use super::*;
use block2::RcBlock;
use objc2::{rc::Retained, AnyThread};
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSWorkspace};
use objc2_core_graphics::{CGDataProvider, CGImage, CGRectIntersectsRect};
use objc2_foundation::{NSError, NSRect, NSString};
use objc2_screen_capture_kit::{
    SCContentFilter, SCScreenshotManager, SCShareableContent, SCStreamConfiguration,
};
use std::{
    ffi::{c_void, CStr, CString},
    ptr::null_mut,
    sync::mpsc,
};

type Ref = *mut c_void;
#[repr(C)]
#[derive(Default, Clone, Copy)]
struct Point {
    x: f64,
    y: f64,
}
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(dict: Ref) -> bool;
    static kAXTrustedCheckOptionPrompt: Ref;
    fn AXUIElementCreateApplication(pid: i32) -> Ref;
    fn AXUIElementGetPid(element: Ref, pid: *mut i32) -> i32;
    fn AXUIElementCreateSystemWide() -> Ref;
    fn AXUIElementCopyElementAtPosition(element: Ref, x: f32, y: f32, out: *mut Ref) -> i32;
    fn AXUIElementCopyAttributeValue(element: Ref, key: Ref, out: *mut Ref) -> i32;
    fn AXUIElementCopyActionNames(element: Ref, out: *mut Ref) -> i32;
    fn AXUIElementIsAttributeSettable(element: Ref, key: Ref, out: *mut u8) -> i32;
    fn AXUIElementSetAttributeValue(element: Ref, key: Ref, value: Ref) -> i32;
    fn AXUIElementPerformAction(element: Ref, action: Ref) -> i32;
    fn AXUIElementSetMessagingTimeout(element: Ref, seconds: f32) -> i32;
    fn AXUIElementGetTypeID() -> usize;
    fn AXValueGetTypeID() -> usize;
    fn AXValueGetValue(value: Ref, kind: i32, out: *mut Point) -> bool;
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
    fn CGEventSourceCounterForEventType(state: i32, kind: u32) -> u32;
    fn CGEventCreateMouseEvent(source: Ref, kind: u32, p: Point, button: u32) -> Ref;
    fn CGEventCreateKeyboardEvent(source: Ref, key: u16, down: bool) -> Ref;
    fn CGEventSetIntegerValueField(event: Ref, field: u32, value: i64);
    fn CGEventSetFlags(event: Ref, flags: u64);
    fn CGEventPostToPid(pid: i32, event: Ref);
}
#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(r: Ref);
    fn CFRetain(r: Ref) -> Ref;
    fn CFEqual(a: Ref, b: Ref) -> bool;
    fn CFGetTypeID(r: Ref) -> usize;
    fn CFStringGetTypeID() -> usize;
    fn CFArrayGetTypeID() -> usize;
    fn CFStringCreateWithCString(a: Ref, s: *const i8, encoding: u32) -> Ref;
    fn CFStringGetCString(r: Ref, s: *mut i8, n: isize, encoding: u32) -> bool;
    fn CFArrayGetCount(r: Ref) -> isize;
    fn CFArrayGetValueAtIndex(r: Ref, i: isize) -> Ref;
    fn CFNumberGetTypeID() -> usize;
    fn CFNumberGetValue(value: Ref, kind: isize, out: *mut f64) -> bool;
    static kCFBooleanTrue: Ref;
    static kCFBooleanFalse: Ref;
    fn CFDictionaryCreate(
        a: Ref,
        keys: *const Ref,
        values: *const Ref,
        n: isize,
        k: Ref,
        v: Ref,
    ) -> Ref;
    fn dlsym(handle: Ref, symbol: *const i8) -> Ref;
}
// All Handle instances own a Create, Copy or Retain reference.
pub struct Handle(Ref);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) }
    }
}
impl Clone for Handle {
    fn clone(&self) -> Self {
        Self(unsafe { CFRetain(self.0) })
    }
}
impl Handle {
    fn owned(p: Ref) -> Option<Self> {
        if p.is_null() {
            None
        } else {
            Some(Self(p))
        }
    }
    fn string(s: &str) -> Self {
        unsafe {
            Self::owned(CFStringCreateWithCString(
                null_mut(),
                CString::new(s).unwrap().as_ptr(),
                0x08000100,
            ))
            .unwrap()
        }
    }
    fn attr(&self, key: &str) -> Option<Self> {
        let mut p = null_mut();
        if unsafe { AXUIElementCopyAttributeValue(self.0, Self::string(key).0, &mut p) } != 0 {
            return None;
        }
        Self::owned(p)
    }
    fn text(&self) -> String {
        unsafe {
            if CFGetTypeID(self.0) != CFStringGetTypeID() {
                return String::new();
            }
            let mut buf = [0i8; 4096];
            if !CFStringGetCString(self.0, buf.as_mut_ptr(), 4096, 0x08000100) {
                return String::new();
            }
            CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned()
        }
    }
    fn label(&self, key: &str) -> String {
        self.attr(key).map(|v| v.text()).unwrap_or_default()
    }
    fn array(&self, kind: usize) -> Vec<Self> {
        unsafe {
            if CFGetTypeID(self.0) != CFArrayGetTypeID() {
                return vec![];
            }
            (0..CFArrayGetCount(self.0).min(512))
                .filter_map(|i| {
                    let p = CFArrayGetValueAtIndex(self.0, i);
                    if p.is_null() || CFGetTypeID(p) != kind {
                        None
                    } else {
                        Self::owned(CFRetain(p))
                    }
                })
                .collect()
        }
    }
    fn children(&self, key: &str) -> Vec<Self> {
        self.attr(key)
            .map(|v| v.array(unsafe { AXUIElementGetTypeID() }))
            .unwrap_or_default()
    }
    fn windows(&self, pid: i32) -> Vec<Self> {
        let mut windows = self.children("AXWindows");
        // During startup an app can expose a main or focused window before
        // its window array is ready. Only accept that app's own AX windows.
        if windows.is_empty() {
            for key in ["AXMainWindow", "AXFocusedWindow"] {
                let Some(w) = self.attr(key) else { continue };
                let mut owner = 0;
                if unsafe {
                    CFGetTypeID(w.0) == AXUIElementGetTypeID()
                        && AXUIElementGetPid(w.0, &mut owner) == 0
                } && owner == pid
                    && w.label("AXRole") == "AXWindow"
                    && !windows.iter().any(|other| other.same(&w))
                {
                    windows.push(w);
                }
            }
        }
        windows
    }
    fn point(&self, key: &str, kind: i32) -> Result<Point> {
        unsafe {
            let v = self.attr(key).ok_or(LOST)?;
            let mut p = Point::default();
            if CFGetTypeID(v.0) != AXValueGetTypeID()
                || !AXValueGetValue(v.0, kind, &mut p)
                || !p.x.is_finite()
                || !p.y.is_finite()
            {
                return Err(LOST);
            }
            Ok(p)
        }
    }
    fn bounds(&self) -> Result<Bounds> {
        let p = self.point("AXPosition", 1)?;
        let s = self.point("AXSize", 2)?;
        Ok(Bounds {
            x: p.x as i32,
            y: p.y as i32,
            w: s.x as u32,
            h: s.y as u32,
        })
    }
    fn perform(&self, name: &str) -> Result<()> {
        if unsafe { AXUIElementPerformAction(self.0, Self::string(name).0) } == 0 {
            Ok(())
        } else {
            Err(DENIED)
        }
    }
    fn same(&self, other: &Self) -> bool {
        unsafe { CFEqual(self.0, other.0) }
    }
    fn matches(&self, key: &str, other: &Self) -> bool {
        self.attr(key).is_some_and(|a| a.same(other))
    }
    // WebKit can expose a remote accessibility subtree without AXWindow.
    // Require a path back to the retained window even for those controls.
    fn belongs_to(&self, window: &Self) -> bool {
        let mut current = self.clone();
        for _ in 0..=32 {
            if current.same(window) {
                return true;
            }
            if let Some(owner) = current.attr("AXWindow") {
                return owner.same(window);
            }
            if current.label("AXRole") == "AXWindow" {
                return false;
            }
            let Some(parent) = current.attr("AXParent") else {
                return false;
            };
            current = parent;
        }
        false
    }
    fn window_id(&self) -> Result<u32> {
        unsafe {
            // Optional AX-to-WindowServer bridge. Never infer identity from geometry.
            let addr = dlsym((-2isize) as Ref, c"_AXUIElementGetWindow".as_ptr());
            if addr.is_null() {
                return Err("Cannot identify window for capture");
            }
            let get: unsafe extern "C" fn(Ref, *mut u32) -> i32 = std::mem::transmute(addr);
            let mut id = 0;
            if get(self.0, &mut id) != 0 || id == 0 {
                return Err(LOST);
            }
            Ok(id)
        }
    }
}
pub fn status(prompt: bool, screen: bool) -> Value {
    unsafe {
        if prompt && !screen {
            if let Some(dict) = Handle::owned(CFDictionaryCreate(
                null_mut(),
                &raw const kAXTrustedCheckOptionPrompt,
                &raw const kCFBooleanTrue,
                1,
                null_mut(),
                null_mut(),
            )) {
                AXIsProcessTrustedWithOptions(dict.0);
            }
        }
        if prompt && screen {
            CGRequestScreenCaptureAccess();
        }
        json!({"accessibility":AXIsProcessTrusted(),"screen":CGPreflightScreenCaptureAccess()})
    }
}
fn inputs() -> u32 {
    [1, 3, 10, 22, 25].into_iter().fold(0u32, |a, t| {
        a.wrapping_add(unsafe { CGEventSourceCounterForEventType(1, t) })
    })
}
pub struct Target {
    app: Retained<NSRunningApplication>,
    app_name: String,
    ax: Handle,
    window: Handle,
    selected_id: Option<u32>,
    title: String,
    selected_title: String,
    inputs: u32,
}

// Run only on the retained AX object. Its process and live window role
// must already have been checked before relying on an unlisted window.
fn check_window_id(listed: bool, selected: Option<u32>, current: Option<u32>) -> Result<()> {
    match (selected, current) {
        (Some(a), Some(b)) if a != b => Err(LOST),
        (Some(_), Some(_)) => Ok(()),
        _ if listed => Ok(()),
        _ => Err(WINDOW_UNLISTED),
    }
}

#[test]
fn retained_window_needs_an_exact_positive_match_while_missing_from_ax() {
    assert_eq!(check_window_id(false, Some(12), Some(12)), Ok(()));
    for listed in [false, true] {
        assert_eq!(check_window_id(listed, Some(12), Some(13)), Err(LOST));
        for (selected, current) in [(None, None), (Some(12), None), (None, Some(12))] {
            assert_eq!(
                check_window_id(listed, selected, current),
                if listed { Ok(()) } else { Err(WINDOW_UNLISTED) }
            );
        }
    }
}

impl Target {
    fn is_focused(&self) -> bool {
        self.ax
            .attr("AXFrontmost")
            .is_some_and(|v| unsafe { v.0 == kCFBooleanTrue })
            && self.ax.matches("AXFocusedWindow", &self.window)
    }
    fn focus(&self) -> Result<()> {
        self.app
            .activateWithOptions(NSApplicationActivationOptions::empty());
        self.window.perform("AXRaise")?;
        for _ in 0..15 {
            if self.is_focused() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        Err("Bring the selected window to the front")
    }
    fn walk(&self, t: &mut Tree<Handle>, e: Handle, d: u8) -> Result<()> {
        if d > 32 || t.entries.len() >= LIMIT {
            t.truncated = true;
            return Ok(());
        }
        let role = e.label("AXRole");
        if role.is_empty() {
            // A disappearing descendant during a tab/focus change invalidates
            // this tree, not the retained window. Never return a partial tree.
            return Err(WINDOW_PENDING);
        }
        let subrole = e.label("AXSubrole");
        // AppKit can report AXDialog on the original standard window when
        // the entire app is hidden. This exception is only for that retained
        // root with the same WindowServer ID. Still inspect every descendant.
        let hidden_root = d == 0
            && role == "AXWindow"
            && subrole == "AXDialog"
            // NSRunningApplication's cached flag can lag in this pipe loop.
            && self.ax.attr("AXHidden").is_some_and(|v| unsafe { v.0 == kCFBooleanTrue })
            && self.selected_id.is_some_and(|id| e.window_id() == Ok(id));
        if (!hidden_root && sensitive(&subrole)) || matches!(role.as_str(), "AXSheet" | "AXDialog")
        {
            t.protected = true;
            return Ok(());
        }
        let mut name = e.label("AXTitle");
        let description = e.label("AXDescription");
        if name.is_empty() {
            name = description;
        } else if sensitive(&description) && description != name {
            // WebKit can expose an innocuous title alongside the actual
            // action or field name. Check both before clipping the label.
            name.push(' ');
            name.push_str(&description);
        }
        let mut actions = vec![];
        let mut raw = null_mut();
        unsafe {
            if AXUIElementCopyActionNames(e.0, &mut raw) == 0 {
                if let Some(list) = Handle::owned(raw) {
                    let names = list.array(CFStringGetTypeID());
                    if names.iter().any(|n| n.text() == "AXPress") {
                        actions.push("press")
                    }
                    if names.iter().any(|n| {
                        matches!(n.text().as_str(), "AXScrollUpByPage" | "AXScrollDownByPage")
                    }) {
                        actions.push("scroll")
                    }
                }
            }
            let mut flag = 0;
            if matches!(role.as_str(), "AXTextField" | "AXTextArea" | "AXComboBox")
                && AXUIElementIsAttributeSettable(e.0, Handle::string("AXValue").0, &mut flag) == 0
                && flag == 1
            {
                actions.push("set_value")
            }
        }
        let value = e
            .attr("AXValue")
            .map(|v| unsafe {
                if CFGetTypeID(v.0) == CFStringGetTypeID() {
                    v.text()
                } else if matches!(
                    role.as_str(),
                    "AXCheckBox" | "AXSlider" | "AXRadioButton" | "AXSwitch"
                ) {
                    // A CF debug description can include a different pointer on
                    // every read, incorrectly invalidating a stable snapshot.
                    let mut number = 0.0;
                    if v.0 == kCFBooleanTrue || v.0 == kCFBooleanFalse {
                        (v.0 == kCFBooleanTrue).to_string()
                    } else if CFGetTypeID(v.0) == CFNumberGetTypeID()
                        && CFNumberGetValue(v.0, 6, &mut number)
                    {
                        number.to_string()
                    } else {
                        String::new()
                    }
                } else {
                    String::new()
                }
            })
            .unwrap_or_default();
        let enabled = !e
            .attr("AXEnabled")
            .is_some_and(|v| unsafe { v.0 == kCFBooleanFalse });
        let children = e.children("AXChildren");
        t.push(e, d, role, name, value, enabled.then_some(actions));
        for child in children {
            if t.protected || t.truncated {
                break;
            }
            self.walk(t, child, d + 1)?;
        }
        Ok(())
    }
    fn mouse(&self, b: Bounds, x: u32, y: u32, kind: u32, count: i64) -> Result<()> {
        unsafe {
            self.guard().map_err(|e| {
                if kind == 1 && count == 1 {
                    e
                } else {
                    UNCERTAIN
                }
            })?;
            let p = Point {
                x: b.x as f64 + x as f64,
                y: b.y as f64 + y as f64,
            };
            let mut r = null_mut();
            let system = Handle::owned(AXUIElementCreateSystemWide()).ok_or(LOST)?;
            if AXUIElementCopyElementAtPosition(system.0, p.x as f32, p.y as f32, &mut r) != 0 {
                return Err(DENIED);
            }
            let hit = Handle::owned(r).ok_or(LOST)?;
            if !hit.belongs_to(&self.window)
                || sensitive(&hit.label("AXSubrole"))
                || sensitive(&hit.label("AXTitle"))
                || sensitive(&hit.label("AXDescription"))
            {
                return Err(DENIED);
            }
            let event =
                Handle::owned(CGEventCreateMouseEvent(null_mut(), kind, p, 0)).ok_or(DENIED)?;
            CGEventSetIntegerValueField(event.0, 1, count);
            CGEventSetFlags(event.0, 0);
            if let Err(error) = self.check_control(Mode::Foreground, false) {
                // Only the first mouse-down can be safely refused as unsent.
                return Err(if kind == 1 && count == 1 {
                    error
                } else {
                    UNCERTAIN
                });
            }
            CGEventPostToPid(self.app.processIdentifier(), event.0);
            Ok(())
        }
    }
}
// Stage Manager can report an off-display thumbnail as "on screen" even
// while Accessibility still reports the full window at its old position.
fn check_capture_frame(frame: NSRect, displays: impl IntoIterator<Item = NSRect>) -> Result<()> {
    if displays.into_iter().any(|d| CGRectIntersectsRect(frame, d)) {
        Ok(())
    } else {
        Err(NO_FRAME)
    }
}

#[test]
fn capture_needs_a_display_but_accepts_negative_and_partial_bounds() {
    use objc2_foundation::{NSPoint, NSSize};
    let rect = |x, y, w, h| NSRect::new(NSPoint::new(x, y), NSSize::new(w, h));
    let displays = [rect(0., 0., 1470., 956.), rect(-1920., -290., 1920., 1080.)];
    let window = rect(-1500., 90., 740., 540.);
    assert!(check_capture_frame(window, displays).is_ok());
    assert!(check_capture_frame(window, [displays[0]]).is_err());
    assert!(check_capture_frame(window, []).is_err());
    assert!(check_capture_frame(rect(-2243., 387., 115., 106.), displays).is_err());
    assert!(check_capture_frame(rect(1469., 50., 200., 200.), displays).is_ok());
    assert!(check_capture_frame(rect(1470., 50., 200., 200.), displays).is_err());
}

impl Target {
    fn list_windows(bundle: Option<&str>) -> Result<Vec<Self>> {
        if !unsafe { AXIsProcessTrusted() } {
            return Err("Enable Accessibility first");
        }
        let mut all = vec![];
        let apps = match bundle {
            Some(id) => NSRunningApplication::runningApplicationsWithBundleIdentifier(
                &NSString::from_str(id),
            ),
            None => NSWorkspace::sharedWorkspace().runningApplications(),
        };
        for app in apps.iter() {
            let pid = app.processIdentifier();
            let id = app
                .bundleIdentifier()
                .map(|v| v.to_string())
                .unwrap_or_default();
            if bundle.is_some_and(|expected| id != expected) {
                continue;
            }
            let mut name = app
                .localizedName()
                .map(|s| s.to_string())
                .unwrap_or_default();
            if id == "com.apple.Safari" {
                name = "Safari".into();
            }
            if pid <= 0
                || name.is_empty()
                || id.is_empty()
                || blocked(&id)
                || blocked(&name)
                || name == "Electron"
            {
                continue;
            }
            let Some(ax) = Handle::owned(unsafe { AXUIElementCreateApplication(pid) }) else {
                continue;
            };
            unsafe {
                AXUIElementSetMessagingTimeout(ax.0, if bundle.is_some() { 1.0 } else { 0.25 });
            }
            // Avoid two extra AX round trips to every windowless background
            // process when populating the manual, all-apps picker.
            let windows = if bundle.is_some() {
                ax.windows(pid)
            } else {
                ax.children("AXWindows")
            };
            for w in windows {
                if w.label("AXSubrole") != "AXStandardWindow"
                    || w.attr("AXMinimized")
                        .is_some_and(|m| unsafe { m.0 == kCFBooleanTrue })
                {
                    continue;
                }
                let Ok(b) = w.bounds() else { continue };
                let selected_title = w.label("AXTitle");
                let title = format!("{name} · {id} · ({}, {}) · {selected_title}", b.x, b.y);
                all.push(Self {
                    app: app.clone(),
                    app_name: name.clone(),
                    ax: ax.clone(),
                    selected_id: w.window_id().ok(),
                    window: w,
                    title,
                    selected_title,
                    inputs: 0,
                });
            }
        }
        Ok(all)
    }
}
impl Window for Target {
    type Element = Handle;
    fn list() -> Result<Vec<Self>> {
        Self::list_windows(None)
    }
    fn list_for_bundle(id: &str) -> Result<Vec<Self>> {
        Self::list_windows(Some(id))
    }
    fn title(&self) -> String {
        self.title.clone()
    }
    fn app_name(&self) -> String {
        self.app_name.clone()
    }
    fn same(a: &Handle, b: &Handle) -> bool {
        a.same(b)
    }
    fn begin(&mut self, mode: Mode) -> Result<()> {
        self.guard()?;
        if self.window.label("AXTitle") != self.selected_title {
            return Err("Window title changed. Select the window again");
        }
        if mode == Mode::Foreground {
            // Activation is best effort. Stage Manager can leave the window
            // behind another app even though its AX handle remains valid.
            let _ = self.focus();
        }
        self.guard()
    }
    fn guard(&self) -> Result<()> {
        if !unsafe { AXIsProcessTrusted() }
            || self.app.isTerminated()
            || protected_title(&self.window.label("AXTitle"))
        {
            return Err(LOST);
        }
        let pid = self.app.processIdentifier();
        let listed = self
            .ax
            .children("AXWindows")
            .iter()
            .any(|w| self.window.same(w));
        if !listed {
            // A closed or invalidated AX window can no longer report its role.
            let mut owner = 0;
            if unsafe { AXUIElementGetPid(self.window.0, &mut owner) } != 0
                || owner != pid
                || self.window.label("AXRole") != "AXWindow"
            {
                return Err(LOST);
            }
        }
        if self
            .window
            .attr("AXMinimized")
            .is_some_and(|m| unsafe { m.0 == kCFBooleanTrue })
        {
            return Err(WINDOW_MINIMIZED);
        }
        // Safari may omit a live background window from all three AX
        // attributes. Require the picker-time WindowServer ID in that case.
        // Never swap in a different object, even if its title or ID matches.
        let known_to_ax = listed
            || self.ax.matches("AXMainWindow", &self.window)
            || self.ax.matches("AXFocusedWindow", &self.window);
        let current_id = self.selected_id.and_then(|_| self.window.window_id().ok());
        check_window_id(known_to_ax, self.selected_id, current_id)
    }
    fn focused(&self) -> Result<bool> {
        Ok(self.is_focused())
    }
    fn mark_input(&mut self) {
        self.inputs = inputs();
    }
    fn input_changed(&self, _: Mode) -> Result<bool> {
        Ok(self.inputs != inputs())
    }
    fn read(&self) -> Result<Tree<Handle>> {
        let mut t = Tree::new(self.window.bounds().map_err(|_| WINDOW_BOUNDS)?);
        self.walk(&mut t, self.window.clone(), 0)?;
        Ok(t)
    }
    fn perform(&self, e: Option<&Handle>, a: &Action, b: Bounds, mode: Mode) -> Result<()> {
        self.guard()?;
        if self.window.bounds().map_err(|_| WINDOW_BOUNDS)? != b {
            return Err(STALE);
        }
        if let Some(e) = e {
            if !e.belongs_to(&self.window) {
                return Err(STALE);
            }
            self.check_control(mode, false)?;
            return match a {
                Action::Press {} => e.perform("AXPress"),
                Action::Scroll { direction } => e.perform(if *direction == Direction::Up {
                    "AXScrollUpByPage"
                } else {
                    "AXScrollDownByPage"
                }),
                Action::SetValue { text }
                    if unsafe {
                        AXUIElementSetAttributeValue(
                            e.0,
                            Handle::string("AXValue").0,
                            Handle::string(text).0,
                        )
                    } == 0 =>
                {
                    Ok(())
                }
                _ => Err(DENIED),
            };
        }
        self.check_control(mode, matches!(a, Action::Focus {}))?;
        match *a {
            Action::Focus {} => self.focus().map_err(|_| UNFOCUSED),
            Action::Key { key } => unsafe {
                let code = [123, 124, 126, 125, 48, 53, 115, 119][key as usize];
                for down in [true, false] {
                    let event = Handle::owned(CGEventCreateKeyboardEvent(null_mut(), code, down))
                        .ok_or(DENIED)?;
                    CGEventSetFlags(event.0, 0);
                    CGEventPostToPid(self.app.processIdentifier(), event.0);
                }
                Ok(())
            },
            Action::Click { x, y } | Action::DoubleClick { x, y } => {
                for count in 1..=if matches!(a, Action::Click { .. }) {
                    1
                } else {
                    2
                } {
                    self.mouse(b, x, y, 1, count)?;
                    self.mouse(b, x, y, 2, count)?;
                }
                Ok(())
            }
            Action::Drag { x, y, end_x, end_y } => {
                self.mouse(b, x, y, 1, 1)?;
                for i in 1..=10 {
                    self.mouse(
                        b,
                        (x * (10 - i) + end_x * i) / 10,
                        (y * (10 - i) + end_y * i) / 10,
                        6,
                        1,
                    )?;
                }
                self.mouse(b, end_x, end_y, 2, 1)
            }
            _ => Err(DENIED),
        }
    }
    fn capture(&self, b: Bounds) -> Result<String> {
        unsafe {
            if !CGPreflightScreenCaptureAccess() || !objc2::available!(macos = 14.2) {
                return Err("Screen Recording or macOS 14.2 is required");
            }
            // Connect to WindowServer on the main thread. Initializing Core Graphics
            // inside ScreenCaptureKit's content-filter callback can abort the process.
            if objc2_core_graphics::CGMainDisplayID() == 0 {
                return Err("No main display available");
            }
            let id = self.window.window_id()?;
            let pid = self.app.processIdentifier();
            let (tx, rx) = mpsc::channel();
            let block = RcBlock::new(move |content: *mut SCShareableContent, _: *mut NSError| {
                let Some(content) = content.as_ref() else {
                    let _ = tx.send(Err(NO_FRAME));
                    return;
                };
                let found = content.windows().iter().find(|w| {
                    w.windowID() == id
                        && w.owningApplication()
                            .is_some_and(|app| app.processID() == pid)
                });
                let Some(window) = found else {
                    let _ = tx.send(Err(NO_FRAME));
                    return;
                };
                if let Err(reason) = check_capture_frame(
                    window.frame(),
                    content.displays().iter().map(|display| display.frame()),
                ) {
                    let _ = tx.send(Err(reason));
                    return;
                }
                let filter = SCContentFilter::initWithDesktopIndependentWindow(
                    SCContentFilter::alloc(),
                    &window,
                );
                let config = SCStreamConfiguration::new();
                config.setWidth(b.w as usize);
                config.setHeight(b.h as usize);
                config.setShowsCursor(false);
                config.setIgnoreShadowsSingleWindow(true);
                config.setIncludeChildWindows(false);
                let tx = tx.clone();
                let done = RcBlock::new(move |img: *mut CGImage, _: *mut NSError| {
                    let result = (|| {
                        let img = img.as_ref();
                        if img.is_none() {
                            return Err(NO_FRAME);
                        }
                        if CGImage::width(img) != b.w as usize
                            || CGImage::height(img) != b.h as usize
                            || CGImage::bits_per_pixel(img) != 32
                        {
                            return Err(NO_FRAME);
                        }
                        let provider = CGImage::data_provider(img).ok_or(LOST)?;
                        let data = CGDataProvider::data(Some(&provider)).ok_or(LOST)?;
                        pixels::encode(b, data.as_bytes_unchecked(), CGImage::bytes_per_row(img))
                    })();
                    let _ = tx.send(result);
                });
                SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(
                    &filter,
                    &config,
                    Some(&done),
                );
            });
            // The on-screen-only inventory drops hidden and inactive apps.
            // Still filter to the exact retained window ID and owning PID.
            SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(true,false,&block);
            let image = rx
                .recv_timeout(Duration::from_secs(5))
                .unwrap_or(Err(NO_FRAME));
            if !CGPreflightScreenCaptureAccess() || self.window.window_id()? != id {
                return Err(LOST);
            }
            if self.window.bounds().map_err(|_| WINDOW_BOUNDS)? != b {
                return Err(STALE);
            }
            image
        }
    }
}
