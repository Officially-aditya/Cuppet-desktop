//! AT-SPI object references are the authority. X11 is optional and only used
//! when an unambiguous matching client can be identified for visual control.
use super::*;
use std::{
    ffi::{c_char, c_void, CStr, CString},
    ptr::null_mut,
};
use x11rb::{
    connection::Connection,
    protocol::{composite, screensaver, xproto::*},
    rust_connection::RustConnection,
    CURRENT_TIME, NONE,
};
type Ptr = *mut c_void;
#[repr(C)]
struct Rect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}
#[link(name = "libatspi.so.0", kind = "dylib", modifiers = "+verbatim")]
extern "C" {
    fn atspi_init() -> i32;
    fn atspi_get_desktop(i: i32) -> Ptr;
    fn atspi_accessible_clear_cache(e: Ptr);
    fn atspi_accessible_get_child_count(e: Ptr, err: Ptr) -> i32;
    fn atspi_accessible_get_child_at_index(e: Ptr, i: i32, err: Ptr) -> Ptr;
    fn atspi_accessible_get_process_id(e: Ptr, err: Ptr) -> u32;
    fn atspi_accessible_get_name(e: Ptr, err: Ptr) -> *mut c_char;
    fn atspi_accessible_get_role_name(e: Ptr, err: Ptr) -> *mut c_char;
    fn atspi_accessible_get_state_set(e: Ptr) -> Ptr;
    fn atspi_state_set_contains(e: Ptr, state: i32) -> i32;
    fn atspi_accessible_get_component_iface(e: Ptr) -> Ptr;
    fn atspi_component_get_extents(e: Ptr, coord: i32, err: Ptr) -> *mut Rect;
    fn atspi_component_grab_focus(e: Ptr, err: Ptr) -> i32;
    fn atspi_accessible_get_text_iface(e: Ptr) -> Ptr;
    fn atspi_text_get_text(e: Ptr, start: i32, end: i32, err: Ptr) -> *mut c_char;
    fn atspi_accessible_get_action_iface(e: Ptr) -> Ptr;
    fn atspi_action_get_n_actions(e: Ptr, err: Ptr) -> i32;
    fn atspi_action_get_action_name(e: Ptr, index: i32, err: Ptr) -> *mut c_char;
    fn atspi_action_do_action(e: Ptr, index: i32, err: Ptr) -> i32;
    fn atspi_accessible_get_editable_text_iface(e: Ptr) -> Ptr;
    fn atspi_editable_text_set_text_contents(e: Ptr, text: *const c_char, err: Ptr) -> i32;
}
#[link(name = "libgobject-2.0.so.0", kind = "dylib", modifiers = "+verbatim")]
extern "C" {
    fn g_object_unref(e: Ptr);
    fn g_object_ref(e: Ptr) -> Ptr;
}
#[link(name = "libglib-2.0.so.0", kind = "dylib", modifiers = "+verbatim")]
extern "C" {
    fn g_free(p: Ptr);
}
unsafe fn string(p: *mut c_char) -> String {
    if p.is_null() {
        return String::new();
    }
    let s = CStr::from_ptr(p).to_string_lossy().into_owned();
    g_free(p.cast());
    s
}
pub struct Object(Ptr);
impl Drop for Object {
    fn drop(&mut self) {
        unsafe { g_object_unref(self.0) }
    }
}
impl Clone for Object {
    fn clone(&self) -> Self {
        Self(unsafe { g_object_ref(self.0) })
    }
}
impl Object {
    fn owned(p: Ptr) -> Result<Self> {
        if p.is_null() {
            Err(LOST)
        } else {
            Ok(Self(p))
        }
    }
    fn children(&self) -> Vec<Self> {
        unsafe {
            atspi_accessible_clear_cache(self.0);
            (0..atspi_accessible_get_child_count(self.0, null_mut()).min(512))
                .filter_map(|i| {
                    Self::owned(atspi_accessible_get_child_at_index(self.0, i, null_mut())).ok()
                })
                .collect()
        }
    }
    fn pid(&self) -> u32 {
        unsafe { atspi_accessible_get_process_id(self.0, null_mut()) }
    }
    fn name(&self) -> String {
        unsafe { string(atspi_accessible_get_name(self.0, null_mut())) }
    }
    fn role(&self) -> String {
        unsafe { string(atspi_accessible_get_role_name(self.0, null_mut())) }
    }
    fn state(&self, n: i32) -> bool {
        unsafe {
            Self::owned(atspi_accessible_get_state_set(self.0))
                .is_ok_and(|s| atspi_state_set_contains(s.0, n) != 0)
        }
    }
    fn bounds(&self) -> Result<Bounds> {
        unsafe {
            let c = Self::owned(atspi_accessible_get_component_iface(self.0))?;
            let p = atspi_component_get_extents(c.0, 0, null_mut());
            let r = p.as_ref().ok_or(LOST)?;
            let b = Bounds {
                x: r.x,
                y: r.y,
                w: r.w as u32,
                h: r.h as u32,
            };
            g_free(p.cast());
            Ok(b)
        }
    }
    fn action(&self, names: &[&str]) -> Option<(Self, i32)> {
        unsafe {
            let a = Self::owned(atspi_accessible_get_action_iface(self.0)).ok()?;
            let i = (0..atspi_action_get_n_actions(a.0, null_mut()).min(32)).find(|&i| {
                names.contains(
                    &string(atspi_action_get_action_name(a.0, i, null_mut()))
                        .to_lowercase()
                        .as_str(),
                )
            })?;
            Some((a, i))
        }
    }
    fn walk(&self, t: &mut Tree<Object>, d: u8) -> Result<()> {
        unsafe {
            if t.entries.len() >= LIMIT || d > 18 {
                t.truncated = true;
                return Ok(());
            }
            atspi_accessible_clear_cache(self.0);
            let role = self.role();
            if role.is_empty() {
                return Err(LOST);
            }
            if safety::protected_role(&role) {
                t.protected = true;
                return Ok(());
            }
            let mut actions = vec![];
            if self.action(PRESS).is_some() {
                actions.push("press")
            }
            if self.action(&["scroll up", "scroll down"]).is_some() {
                actions.push("scroll")
            }
            let mut value = None;
            if self.state(7)
                && Self::owned(atspi_accessible_get_editable_text_iface(self.0)).is_ok()
            {
                actions.push("set_value")
            }
            if self.state(4) {
                value = Some("checked".into());
            } else if let Ok(text) = Self::owned(atspi_accessible_get_text_iface(self.0)) {
                // Read beyond the entire 2048-byte edit budget. Tree::push
                // separately caps the public preview at 160 characters.
                let raw = atspi_text_get_text(text.0, 0, 4096, null_mut());
                if !raw.is_null() {
                    value = Some(string(raw));
                }
            }
            t.push(
                self.clone(),
                d,
                role,
                self.name(),
                value,
                self.state(8).then_some(actions),
            );
            for c in self.children() {
                if t.protected || t.truncated {
                    break;
                }
                c.walk(t, d + 1)?
            }
            Ok(())
        }
    }
}
const PRESS: &[&str] = &["press", "click", "activate", "toggle"];
fn x11() -> bool {
    std::env::var_os("WAYLAND_DISPLAY").is_none() && std::env::var_os("DISPLAY").is_some()
}
pub fn status(_: bool, _: bool) -> Value {
    json!({"accessibility":unsafe{atspi_init()==0},"screen":x11()})
}
struct Client {
    conn: RustConnection,
    root: u32,
    id: u32,
}
impl Client {
    fn atom(&self, key: &str) -> Result<u32> {
        self.conn
            .intern_atom(true, key.as_bytes())
            .map_err(|_| LOST)?
            .reply()
            .map(|r| r.atom)
            .map_err(|_| LOST)
    }
    fn props(&self, id: u32, key: &str) -> Result<Vec<u32>> {
        let r = self
            .conn
            .get_property(false, id, self.atom(key)?, AtomEnum::ANY, 0, 4096)
            .map_err(|_| LOST)?
            .reply()
            .map_err(|_| LOST)?;
        let values = r.value32().ok_or(LOST)?.collect();
        Ok(values)
    }
    fn identify(&self, pid: u32, b: Bounds) -> Result<u32> {
        let ids = self.props(self.root, "_NET_CLIENT_LIST")?;
        let matches = ids
            .into_iter()
            .filter(|&id| {
                if self.props(id, "_NET_WM_PID").ok() != Some(vec![pid]) {
                    return false;
                }
                let Some(g) = self.conn.get_geometry(id).ok().and_then(|c| c.reply().ok()) else {
                    return false;
                };
                let Some(p) = self
                    .conn
                    .translate_coordinates(id, self.root, 0, 0)
                    .ok()
                    .and_then(|c| c.reply().ok())
                else {
                    return false;
                };
                b == Bounds {
                    x: p.dst_x as i32,
                    y: p.dst_y as i32,
                    w: g.width as u32,
                    h: g.height as u32,
                }
            })
            .collect::<Vec<_>>();
        if let [id] = matches.as_slice() {
            Ok(*id)
        } else {
            Err(LOST)
        }
    }
    fn new(pid: u32, b: Bounds) -> Result<Self> {
        if !x11() {
            return Err(DENIED);
        }
        let (conn, n) = x11rb::connect(None).map_err(|_| LOST)?;
        let root = conn.setup().roots[n].root;
        let mut c = Self { root, conn, id: 0 };
        c.id = c.identify(pid, b)?;
        Ok(c)
    }
    fn idle(&self) -> Result<u32> {
        screensaver::query_info(&self.conn, self.root)
            .map_err(|_| LOST)?
            .reply()
            .map(|r| r.ms_since_user_input)
            .map_err(|_| LOST)
    }
    fn event(&self, b: Bounds, x: u32, y: u32, kind: u8, detail: u8, state: u16) -> Result<()> {
        let event = ButtonPressEvent {
            response_type: kind,
            detail,
            sequence: 0,
            time: CURRENT_TIME,
            root: self.root,
            event: self.id,
            child: NONE,
            root_x: (b.x + x as i32) as i16,
            root_y: (b.y + y as i32) as i16,
            event_x: x as i16,
            event_y: y as i16,
            state: state.into(),
            same_screen: true,
        };
        self.conn
            .send_event(false, self.id, EventMask::NO_EVENT, event)
            .map_err(|_| LOST)?
            .check()
            .map_err(|_| LOST)
    }
    fn capture(&self, b: Bounds) -> Result<String> {
        let c = &self.conn;
        composite::query_version(c, 0, 4)
            .map_err(|_| LOST)?
            .reply()
            .map_err(|_| LOST)?;
        let pixmap = c.generate_id().map_err(|_| LOST)?;
        composite::name_window_pixmap(c, self.id, pixmap)
            .map_err(|_| LOST)?
            .check()
            .map_err(|_| LOST)?;
        let result = c
            .get_image(
                ImageFormat::Z_PIXMAP,
                pixmap,
                0,
                0,
                b.w as u16,
                b.h as u16,
                u32::MAX,
            )
            .map_err(|_| LOST)?
            .reply();
        let _ = c.free_pixmap(pixmap);
        let r = result.map_err(|_| LOST)?;
        if !matches!(r.depth, 24 | 32) || r.data.len() != b.w as usize * b.h as usize * 4 {
            return Err(LOST);
        }
        pixels::encode(b, &r.data, b.w as usize * 4)
    }
}
pub struct Target {
    app: Object,
    win: Object,
    pid: u32,
    title: String,
    client: Option<Client>,
    observed: Instant,
}
impl super::Window for Target {
    type Element = Object;
    fn list() -> Result<Vec<Self>> {
        unsafe {
            if atspi_init() != 0 {
                return Err("AT-SPI unavailable");
            }
            let desktop = Object::owned(atspi_get_desktop(0))?;
            let mut all = vec![];
            let owner = safety::owner_pid();
            for app in desktop.children() {
                let pid = app.pid();
                if pid == 0 || owner == Some(pid) || blocked(&app.name()) {
                    continue;
                }
                for win in app.children() {
                    if win.role() != "frame" || win.pid() != pid {
                        continue;
                    }
                    let Ok(b) = win.bounds() else { continue };
                    let title = format!(
                        "{} · {} ({}, {}) · PID {pid}",
                        app.name(),
                        win.name(),
                        b.x,
                        b.y
                    );
                    all.push(Self {
                        app: app.clone(),
                        win,
                        pid,
                        title,
                        client: None,
                        observed: Instant::now(),
                    });
                }
            }
            Ok(all)
        }
    }
    fn title(&self) -> String {
        self.title.clone()
    }
    fn app_name(&self) -> String {
        self.app.name()
    }
    fn same(a: &Object, b: &Object) -> bool {
        a.0 == b.0
    }
    fn begin(&mut self, mode: Mode) -> Result<()> {
        unsafe {
            self.client = Client::new(self.pid, self.win.bounds()?).ok();
            self.guard()?;
            if mode == Mode::Foreground {
                if self.client.is_none() {
                    return Err("Foreground control needs a uniquely matched X11 window");
                }
                let c = Object::owned(atspi_accessible_get_component_iface(self.win.0))?;
                atspi_component_grab_focus(c.0, null_mut());
                std::thread::sleep(Duration::from_millis(120));
            }
            self.guard()
        }
    }
    fn guard(&self) -> Result<()> {
        if self.win.pid() != self.pid || !self.app.children().iter().any(|w| w.0 == self.win.0) {
            return Err(LOST);
        }
        if let Some(c) = &self.client {
            if c.identify(self.pid, self.win.bounds()?)? != c.id {
                return Err(LOST);
            }
        }
        Ok(())
    }
    fn focused(&self) -> Result<bool> {
        if let Some(c) = &self.client {
            return Ok(c.props(c.root, "_NET_ACTIVE_WINDOW")? == [c.id]);
        }
        Ok(self.win.state(1)) // AT-SPI STATE_ACTIVE
    }
    fn mark_input(&mut self) {
        self.observed = Instant::now();
    }
    fn input_changed(&self, mode: Mode) -> Result<bool> {
        // Background control on Linux yields while the frame is active,
        // including on Wayland where there is no global idle counter.
        if mode == Mode::Background {
            return Ok(true);
        }
        let idle = self.client.as_ref().ok_or(LOST)?.idle()?;
        Ok((idle as u128) + 5 < self.observed.elapsed().as_millis())
    }
    fn read(&self) -> Result<Tree<Object>> {
        let mut t = Tree::new(self.win.bounds()?);
        self.win.walk(&mut t, 0)?;
        if !t.protected {
            t.locate_focus(|e| e.state(12)); // AT-SPI STATE_FOCUSED
        }
        Ok(t)
    }
    fn perform(&self, e: Option<&Object>, action: &Action, b: Bounds, mode: Mode) -> Result<()> {
        unsafe {
            self.guard()?;
            if self.win.bounds()? != b {
                return Err(LOST);
            }
            if let Some(e) = e {
                if e.pid() != self.pid {
                    return Err(LOST);
                }
                self.check_control(mode, false)?;
                let ok = if let Action::SetValue { text } = action {
                    let edit = Object::owned(atspi_accessible_get_editable_text_iface(e.0))?;
                    atspi_editable_text_set_text_contents(
                        edit.0,
                        CString::new(text.as_str()).map_err(|_| DENIED)?.as_ptr(),
                        null_mut(),
                    )
                } else {
                    let (a, i) = e
                        .action(match action {
                            Action::Press {} => PRESS,
                            Action::Scroll {
                                direction: Direction::Up,
                            } => &["scroll up"],
                            Action::Scroll {
                                direction: Direction::Down,
                            } => &["scroll down"],
                            _ => return Err(DENIED),
                        })
                        .ok_or(DENIED)?;
                    atspi_action_do_action(a.0, i, null_mut())
                };
                return if ok == 0 { Err(DENIED) } else { Ok(()) };
            }
            let c = self.client.as_ref().ok_or(LOST)?;
            self.check_control(mode, matches!(action, Action::Focus {}))?;
            match *action {
                Action::Focus {} => {
                    let component =
                        Object::owned(atspi_accessible_get_component_iface(self.win.0))?;
                    if atspi_component_grab_focus(component.0, null_mut()) == 0 {
                        return Err(UNFOCUSED);
                    }
                }
                Action::Click { x, y } | Action::DoubleClick { x, y } => {
                    for i in 0..if matches!(action, Action::Click { .. }) {
                        1
                    } else {
                        2
                    } {
                        if i > 0 {
                            self.check_control(mode, false).map_err(|_| UNCERTAIN)?;
                        }
                        c.event(b, x, y, 4, 1, 0)?;
                        c.event(b, x, y, 5, 1, 256)?;
                    }
                }
                Action::Drag { x, y, end_x, end_y } => {
                    c.event(b, x, y, 4, 1, 0)?;
                    self.check_control(mode, false).map_err(|_| UNCERTAIN)?;
                    c.event(b, end_x, end_y, 6, 0, 256)?;
                    c.event(b, end_x, end_y, 5, 1, 256)?;
                }
                Action::Key { key } => {
                    let sym = [
                        0xff51, 0xff53, 0xff52, 0xff54, 0xff09, 0xff1b, 0xff50, 0xff57, 0xff0d,
                    ][key as usize];
                    let first = c.conn.setup().min_keycode;
                    let map = c
                        .conn
                        .get_keyboard_mapping(first, c.conn.setup().max_keycode - first + 1)
                        .map_err(|_| LOST)?
                        .reply()
                        .map_err(|_| LOST)?;
                    let code = first
                        + map
                            .keysyms
                            .chunks(map.keysyms_per_keycode as usize)
                            .position(|k| k[0] == sym)
                            .ok_or(DENIED)? as u8;
                    self.check_control(mode, false)?;
                    c.event(b, 0, 0, 2, code, 0)?;
                    c.event(b, 0, 0, 3, code, 0)?;
                }
                _ => return Err(DENIED),
            }
            Ok(())
        }
    }
    fn capture(&self, b: Bounds) -> Result<String> {
        self.client
            .as_ref()
            .ok_or("Window capture requires X11 and a compositor")?
            .capture(b)
    }
}
