use super::*;
use block2::RcBlock;
use objc2::{rc::Retained, AnyThread};
use objc2_app_kit::{
    NSApplicationActivationOptions, NSEvent, NSEventModifierFlags, NSEventType,
    NSRunningApplication, NSWorkspace,
};
use objc2_core_graphics::{
    CGDataProvider, CGDisplayBounds, CGEvent, CGImage, CGMainDisplayID, CGRectIntersectsRect,
};
use objc2_foundation::{NSError, NSPoint, NSProcessInfo, NSRect, NSString};
use objc2_screen_capture_kit::{
    SCContentFilter, SCScreenshotManager, SCShareableContent, SCStreamConfiguration,
};
use std::{
    ffi::{c_void, CString},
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
#[repr(C)]
#[derive(Default)]
struct CFRange {
    location: isize,
    length: isize,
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
    fn AXValueGetValue(value: Ref, kind: i32, out: Ref) -> bool;
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
    fn CGEventSourceCounterForEventType(state: i32, kind: u32) -> u32;
    fn CGEventCreateKeyboardEvent(source: Ref, key: u16, down: bool) -> Ref;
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
    fn CFStringGetLength(r: Ref) -> isize;
    fn CFStringGetCharacters(r: Ref, range: CFRange, buffer: *mut u16);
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
    fn read_text(&self) -> Option<String> {
        unsafe {
            if CFGetTypeID(self.0) != CFStringGetTypeID() {
                return None;
            }
            // An unavailable value must never verify a request to clear a
            // field. Read by length so an embedded NUL cannot hide a suffix.
            let length = CFStringGetLength(self.0);
            if !(0..=4096).contains(&length) {
                return None;
            }
            let mut units = vec![0; length as usize];
            CFStringGetCharacters(
                self.0,
                CFRange {
                    location: 0,
                    length,
                },
                units.as_mut_ptr(),
            );
            String::from_utf16(&units).ok()
        }
    }
    fn text(&self) -> String {
        self.read_text().unwrap_or_default()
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
                || !AXValueGetValue(v.0, kind, (&raw mut p).cast())
                || !p.x.is_finite()
                || !p.y.is_finite()
            {
                return Err(LOST);
            }
            Ok(p)
        }
    }
    fn selected_range(&self) -> Option<(usize, usize)> {
        const AX_CF_RANGE: i32 = 4;
        let value = self.attr("AXSelectedTextRange")?;
        let mut range = CFRange::default();
        unsafe {
            if CFGetTypeID(value.0) != AXValueGetTypeID()
                || !AXValueGetValue(value.0, AX_CF_RANGE, (&raw mut range).cast())
            {
                return None;
            }
        }
        Some((
            range.location.try_into().ok()?,
            range.length.try_into().ok()?,
        ))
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
#[test]
fn field_readback_preserves_nuls_and_distinguishes_missing_text_from_empty() {
    for text in ["", "📬 pay", "mail\0extra"] {
        let value = NSString::from_str(text);
        // NSString and CFString are toll-free bridged. Transfer one retain.
        let handle = Handle(Retained::into_raw(value).cast());
        assert_eq!(handle.read_text().as_deref(), Some(text));
    }
    assert_eq!(Handle::string(&"x".repeat(4097)).read_text(), None);
    assert_eq!(
        unsafe { Handle(CFRetain(kCFBooleanTrue)) }.read_text(),
        None
    );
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
        // Activation is asynchronous. Activating an already active app can
        // also switch back to its previous key window after AXRaise.
        let baseline = inputs();
        if !self.is_focused() {
            if !self.app.isActive() {
                self.app
                    .activateWithOptions(NSApplicationActivationOptions::empty());
            }
            if inputs() != baseline {
                return Err(INTERRUPTED);
            }
            self.window.perform("AXRaise").map_err(|_| UNFOCUSED)?;
        }
        // The key window can be published before its first responder. Wait
        // for stable focus without reactivating, raising or sending input
        // again. Some windows never expose a focused control.
        let mut consecutive = 0;
        let deadline = Instant::now() + Duration::from_secs(1);
        while Instant::now() < deadline {
            if inputs() != baseline {
                return Err(INTERRUPTED);
            }
            if self.is_focused() {
                consecutive += 1;
                if consecutive >= 2
                    && (self.ax.attr("AXFocusedUIElement").is_some() || consecutive >= 6)
                {
                    return Ok(());
                }
            } else {
                consecutive = 0;
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        Err(UNFOCUSED)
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
        let mut name = e.label("AXTitle");
        let description = e.label("AXDescription");
        if safety::protected_role(&role)
            || safety::protected_role(&subrole)
            || safety::credential_input(&role, &name, false)
            || safety::credential_input(&role, &description, false)
        {
            t.protected = true;
            return Ok(());
        }
        if name.is_empty() {
            name = description;
        } else if !description.is_empty() && description != name {
            // WebKit can put an accessible name in either attribute.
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
        let value = e.attr("AXValue").and_then(|v| unsafe {
            if CFGetTypeID(v.0) == CFStringGetTypeID() {
                v.read_text()
            } else if matches!(
                role.as_str(),
                "AXCheckBox" | "AXSlider" | "AXRadioButton" | "AXSwitch"
            ) {
                // A CF debug description can include a different pointer on
                // every read, incorrectly invalidating a stable snapshot.
                let mut number = 0.0;
                if v.0 == kCFBooleanTrue || v.0 == kCFBooleanFalse {
                    Some((v.0 == kCFBooleanTrue).to_string())
                } else if CFGetTypeID(v.0) == CFNumberGetTypeID()
                    && CFNumberGetValue(v.0, 6, &mut number)
                {
                    Some(number.to_string())
                } else {
                    None
                }
            } else {
                None
            }
        });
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
    fn mouse(&self, b: Bounds, x: u32, y: u32, kind: NSEventType, count: isize) -> Result<()> {
        // Only the first down may be refused as unsent. After it, a lost
        // window, changed hit or interruption must never invite a retry.
        let refuse = |error| {
            if kind == NSEventType::LeftMouseDown && count == 1 {
                error
            } else {
                UNCERTAIN
            }
        };
        self.guard().map_err(refuse)?;
        if self.window.bounds().map_err(|_| refuse(WINDOW_BOUNDS))? != b {
            return Err(refuse(STALE));
        }
        let window_id = self.selected_id.ok_or(LOST)?;
        // Hit-test in screen space, but never use screen coordinates to
        // dispatch to a particular window in another process.
        unsafe {
            let p = Point {
                x: b.x as f64 + x as f64,
                y: b.y as f64 + y as f64,
            };
            let mut r = null_mut();
            let system = Handle::owned(AXUIElementCreateSystemWide()).ok_or(LOST)?;
            if AXUIElementCopyElementAtPosition(system.0, p.x as f32, p.y as f32, &mut r) != 0 {
                return Err(refuse(STALE));
            }
            let hit = Handle::owned(r).ok_or(LOST)?;
            let role = hit.label("AXRole");
            if !hit.belongs_to(&self.window) {
                return Err(refuse(STALE));
            }
            if safety::protected_role(&role)
                || safety::protected_role(&hit.label("AXSubrole"))
                || safety::credential_input(&role, &hit.label("AXTitle"), false)
                || safety::credential_input(&role, &hit.label("AXDescription"), false)
            {
                return Err(DENIED);
            }
        }
        let event = window_mouse_event(window_id, x, y, kind, count).map_err(refuse)?;
        if self.window.window_id()? != window_id {
            return Err(LOST);
        }
        self.check_control(Mode::Foreground, false)
            .map_err(refuse)?;
        CGEvent::post_to_pid(self.app.processIdentifier(), Some(&event));
        Ok(())
    }
}

// A bare CGEvent posted to a PID decodes as windowNumber 0. AppKit needs
// the destination in the event itself. The helper owns no NSWindow, so
// AppKit flips y against the primary display when serializing the event.
// The resulting CGEvent must contain the top-left *window* point.
fn window_mouse_event(
    window_id: u32,
    x: u32,
    y: u32,
    kind: NSEventType,
    count: isize,
) -> Result<Retained<CGEvent>> {
    if window_id == 0 {
        return Err(LOST);
    }
    let height = CGDisplayBounds(CGMainDisplayID()).size.height;
    if !height.is_finite() || height <= 0.0 {
        return Err(STALE);
    }
    let mouse = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
        kind,
        NSPoint::new(x as f64, height - y as f64),
        NSEventModifierFlags::empty(),
        NSProcessInfo::processInfo().systemUptime(),
        window_id as isize,
        None,
        0,
        count,
        if kind == NSEventType::LeftMouseUp { 0.0 } else { 1.0 },
    ).ok_or(DENIED)?;
    let event = mouse.CGEvent().ok_or(DENIED)?;
    // A display change between the two conversions can invalidate the point.
    if CGEvent::location(Some(&event)) != NSPoint::new(x as f64, y as f64) {
        return Err(STALE);
    }
    Ok(event)
}

#[test]
fn pid_mouse_events_preserve_window_and_local_point_across_serialization() {
    // No input is posted. Decode the wire representation like the target
    // process, without relying on the NSEvent instance that created it.
    use NSEventType as Kind;
    assert!(matches!(
        window_mouse_event(0, 0, 0, Kind::LeftMouseDown, 1),
        Err(LOST)
    ));
    if CGDisplayBounds(CGMainDisplayID()).size.height <= 0.0 {
        // Headless runners can only exercise the no-display refusal.
        assert!(matches!(
            window_mouse_event(1234, 546, 203, Kind::LeftMouseDown, 1),
            Err(STALE)
        ));
        return;
    }
    for (id, x, y, kind, count) in [
        (1234, 546, 203, Kind::LeftMouseDown, 1),
        (1234, 546, 203, Kind::LeftMouseUp, 1),
        (1235, 0, 0, Kind::LeftMouseDown, 2),
        (1235, 0, 0, Kind::LeftMouseUp, 2),
        (1236, 1300, 2050, Kind::LeftMouseDragged, 1),
    ] {
        let event = window_mouse_event(id, x, y, kind, count).unwrap();
        let bytes = CGEvent::new_data(None, Some(&event)).unwrap();
        let received = CGEvent::from_data(None, Some(&bytes)).unwrap();
        let decoded = NSEvent::eventWithCGEvent(&received).unwrap();
        assert_eq!(decoded.windowNumber(), id as isize);
        assert_eq!(decoded.r#type(), kind);
        assert_eq!(decoded.clickCount(), count);
        assert_eq!(
            CGEvent::location(Some(&received)),
            NSPoint::new(x as f64, y as f64)
        );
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
        let owner = safety::owner_pid();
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
                || owner == Some(pid as u32)
                || (owner.is_none() && name == "Electron")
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
        if !unsafe { AXIsProcessTrusted() } || self.app.isTerminated() {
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
        if !t.protected && self.is_focused() {
            if let Some(focus) = self.ax.attr("AXFocusedUIElement") {
                t.locate_focus(|e| e.same(&focus));
                if let Some(index) = t.focused_ref {
                    let (_, element) = &t.entries[index - 1];
                    if t.editable_values.contains_key(&index) {
                        t.selection = element.selected_range();
                    }
                }
            }
        }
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
            Action::Focus {} => self.focus(),
            Action::Key { key } => unsafe {
                let code = [123, 124, 126, 125, 48, 53, 115, 119, 36][key as usize];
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
                    self.mouse(b, x, y, NSEventType::LeftMouseDown, count)?;
                    self.mouse(b, x, y, NSEventType::LeftMouseUp, count)?;
                }
                Ok(())
            }
            Action::Drag { x, y, end_x, end_y } => {
                self.mouse(b, x, y, NSEventType::LeftMouseDown, 1)?;
                // Space out samples so AppKit doesn't coalesce the entire
                // drag into one jump at the release point.
                for i in 1..=10 {
                    std::thread::sleep(Duration::from_millis(16));
                    self.mouse(
                        b,
                        (x * (10 - i) + end_x * i) / 10,
                        (y * (10 - i) + end_y * i) / 10,
                        NSEventType::LeftMouseDragged,
                        1,
                    )?;
                }
                self.mouse(b, end_x, end_y, NSEventType::LeftMouseUp, 1)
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
