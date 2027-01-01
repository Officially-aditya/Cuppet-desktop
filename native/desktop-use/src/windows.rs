use super::*;
use windows::{
    core::BSTR,
    Win32::{
        Foundation::{HWND, LPARAM, POINT, RECT, WPARAM},
        Graphics::Gdi::*,
        Storage::Xps::PrintWindow,
        System::Com::*,
        UI::{Accessibility::*, Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
    },
};

pub fn status(_: bool, _: bool) -> Value {
    json!({"accessibility":true,"screen":true})
}
type Element = IUIAutomationElement;
pub struct Target {
    uia: IUIAutomation,
    hwnd: HWND,
    root: Element,
    pid: u32,
    title: String,
    last: u32,
}
fn last_input() -> u32 {
    unsafe {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            ..Default::default()
        };
        if GetLastInputInfo(&mut info).as_bool() {
            info.dwTime
        } else {
            0
        }
    }
}
fn bounds(hwnd: HWND) -> Result<Bounds> {
    unsafe {
        let mut r = RECT::default();
        GetWindowRect(hwnd, &mut r).map_err(|_| LOST)?;
        Ok(Bounds {
            x: r.left,
            y: r.top,
            w: (r.right - r.left) as u32,
            h: (r.bottom - r.top) as u32,
        })
    }
}
impl Target {
    unsafe fn walk(
        &self,
        walker: &IUIAutomationTreeWalker,
        t: &mut Tree<Element>,
        e: Element,
        d: u8,
    ) -> Result<()> {
        if d > 18 || t.entries.len() >= LIMIT {
            t.truncated = true;
            return Ok(());
        }
        if e.CurrentProcessId().map_err(|_| LOST)? as u32 != self.pid {
            return Err(LOST);
        }
        if e.CurrentIsPassword().map_err(|_| LOST)?.as_bool() {
            t.protected = true;
            return Ok(());
        }
        let role = e
            .CurrentLocalizedControlType()
            .map_err(|_| LOST)?
            .to_string();
        let label = e.CurrentName().map_err(|_| LOST)?.to_string();
        let mut actions = vec![];
        if e.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            .is_ok()
            || e.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                .is_ok()
        {
            actions.push("press")
        }
        if e.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
            .is_ok()
        {
            actions.push("scroll")
        }
        let mut value = None;
        if let Ok(v) = e.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
            // A failed read cannot confirm a request to clear the field.
            value = v.CurrentValue().ok().map(|s| s.to_string());
            if !v.CurrentIsReadOnly().map_err(|_| LOST)?.as_bool() {
                actions.push("set_value")
            }
        } else if let Ok(toggle) =
            e.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
        {
            value = Some(toggle.CurrentToggleState().map_err(|_| LOST)?.0.to_string());
        }
        t.push(
            e.clone(),
            d,
            role,
            label,
            value,
            e.CurrentIsEnabled()
                .map_err(|_| LOST)?
                .as_bool()
                .then_some(actions),
        );
        let mut child = walker.GetFirstChildElement(&e);
        while let Ok(c) = child {
            if t.truncated || t.protected {
                break;
            }
            self.walk(walker, t, c.clone(), d + 1)?;
            child = walker.GetNextSiblingElement(&c);
        }
        Ok(())
    }
    unsafe fn pointer(&self, b: Bounds, x: u32, y: u32, msg: u32) -> Result<()> {
        self.guard()?;
        let mut p = POINT {
            x: b.x + x as i32,
            y: b.y + y as i32,
        };
        let hit = WindowFromPoint(p);
        if GetAncestor(hit, GA_ROOT) != self.hwnd
            || !ScreenToClient(hit, &mut p).as_bool()
            || p.x < 0
            || p.y < 0
        {
            return Err(DENIED);
        }
        let l = LPARAM(((p.y << 16) | (p.x & 65535)) as isize);
        if let Err(error) = self.check_control(Mode::Foreground, false) {
            return Err(if msg == WM_LBUTTONDOWN {
                error
            } else {
                UNCERTAIN
            });
        }
        PostMessageW(Some(hit), msg, WPARAM(usize::from(msg != WM_LBUTTONUP)), l).map_err(|_| LOST)
    }
}
impl Window for Target {
    type Element = Element;
    fn list() -> Result<Vec<Self>> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED)
                .ok()
                .map_err(|_| LOST)?;
            let uia: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).map_err(|_| LOST)?;
            let mut all = Vec::new();
            let walker = uia.ControlViewWalker().map_err(|_| LOST)?;
            let desktop = uia.GetRootElement().map_err(|_| LOST)?;
            let owner = safety::owner_pid();
            let mut child = walker.GetFirstChildElement(&desktop);
            while let Ok(root) = child {
                child = walker.GetNextSiblingElement(&root);
                let Ok(hwnd) = root.CurrentNativeWindowHandle() else {
                    continue;
                };
                if hwnd.is_invalid() || !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool()
                {
                    continue;
                }
                let Ok(pid) = root.CurrentProcessId() else {
                    continue;
                };
                let Ok(name) = root.CurrentName() else {
                    continue;
                };
                let Ok(b) = bounds(hwnd) else { continue };
                if name.is_empty() || owner == Some(pid as u32) {
                    continue;
                }
                let title = format!("{} · PID {} ({}, {})", name, pid, b.x, b.y);
                let target = Self {
                    uia: uia.clone(),
                    hwnd,
                    root,
                    pid: pid as u32,
                    title,
                    last: 0,
                };
                // CurrentName is page-controlled in a browser. Use the process
                // identity instead, including for the self-window check.
                let app = target.app_name();
                if app.is_empty() || blocked(&app) {
                    continue;
                }
                all.push(target);
                if all.len() >= 128 {
                    break;
                }
            }
            Ok(all)
        }
    }
    fn title(&self) -> String {
        self.title.clone()
    }
    fn app_name(&self) -> String {
        use windows::core::PWSTR;
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
            PROCESS_QUERY_LIMITED_INFORMATION,
        };
        // UIA's CurrentName is the window title. Only expose the executable stem.
        let mut path = [0u16; 1024];
        let mut len = path.len() as u32;
        unsafe {
            let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, self.pid)
            else {
                return String::new();
            };
            let result = QueryFullProcessImageNameW(
                process,
                PROCESS_NAME_WIN32,
                PWSTR(path.as_mut_ptr()),
                &mut len,
            );
            let _ = CloseHandle(process);
            if result.is_err() {
                return String::new();
            }
        }
        std::path::Path::new(&String::from_utf16_lossy(&path[..len as usize]))
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    }
    fn same(a: &Element, b: &Element) -> bool {
        unsafe {
            let Ok(uia) =
                CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            else {
                return false;
            };
            uia.CompareElements(a, b).is_ok_and(|v| v.as_bool())
        }
    }
    fn begin(&mut self, mode: Mode) -> Result<()> {
        unsafe {
            self.guard()?;
            if mode == Mode::Foreground {
                let _ = SetForegroundWindow(self.hwnd);
            }
            self.guard()
        }
    }
    fn guard(&self) -> Result<()> {
        unsafe {
            let mut pid = 0;
            GetWindowThreadProcessId(self.hwnd, Some(&mut pid));
            if pid != self.pid
                || !IsWindowVisible(self.hwnd).as_bool()
                || IsIconic(self.hwnd).as_bool()
                || !Self::same(
                    &self.root,
                    &self.uia.ElementFromHandle(self.hwnd).map_err(|_| LOST)?,
                )
            {
                return Err(LOST);
            }
            Ok(())
        }
    }
    fn focused(&self) -> Result<bool> {
        Ok(unsafe { GetForegroundWindow() == self.hwnd })
    }
    fn mark_input(&mut self) {
        self.last = last_input();
    }
    fn input_changed(&self, _: Mode) -> Result<bool> {
        Ok(self.last == 0 || self.last != last_input())
    }
    fn read(&self) -> Result<Tree<Element>> {
        unsafe {
            let mut t = Tree::new(bounds(self.hwnd)?);
            self.walk(
                &self.uia.ControlViewWalker().map_err(|_| LOST)?,
                &mut t,
                self.root.clone(),
                0,
            )?;
            if !t.protected {
                t.locate_focus(|e| e.CurrentHasKeyboardFocus().is_ok_and(|v| v.as_bool()));
            }
            Ok(t)
        }
    }
    fn perform(&self, e: Option<&Element>, a: &Action, b: Bounds, mode: Mode) -> Result<()> {
        unsafe {
            self.guard()?;
            if bounds(self.hwnd)? != b {
                return Err(LOST);
            }
            self.check_control(mode, matches!(a, Action::Focus {}))?;
            match *a {
                Action::Press {} => {
                    let e = e.ok_or(DENIED)?;
                    if let Ok(v) =
                        e.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                    {
                        v.Invoke()
                    } else {
                        e.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                            .map_err(|_| LOST)?
                            .Toggle()
                    }
                }
                .map_err(|_| DENIED),
                Action::SetValue { ref text } => e
                    .ok_or(DENIED)?
                    .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                    .map_err(|_| LOST)?
                    .SetValue(&BSTR::from(text.as_str()))
                    .map_err(|_| DENIED),
                Action::Scroll { ref direction } => e
                    .ok_or(DENIED)?
                    .GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
                    .map_err(|_| LOST)?
                    .Scroll(
                        ScrollAmount_NoAmount,
                        if *direction == Direction::Up {
                            ScrollAmount_LargeDecrement
                        } else {
                            ScrollAmount_LargeIncrement
                        },
                    )
                    .map_err(|_| DENIED),
                Action::Focus {} => SetForegroundWindow(self.hwnd).ok().map_err(|_| UNFOCUSED),
                Action::Key { key } => {
                    let code = [37, 39, 38, 40, 9, 27, 36, 35, 13][key as usize];
                    let mut info = GUITHREADINFO {
                        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
                        ..Default::default()
                    };
                    GetGUIThreadInfo(GetWindowThreadProcessId(self.hwnd, None), &mut info)
                        .map_err(|_| LOST)?;
                    if GetAncestor(info.hwndFocus, GA_ROOT) != self.hwnd {
                        return Err(DENIED);
                    }
                    self.check_control(mode, false)?;
                    for msg in [WM_KEYDOWN, WM_KEYUP] {
                        PostMessageW(Some(info.hwndFocus), msg, WPARAM(code), LPARAM(1))
                            .map_err(|_| DENIED)?;
                    }
                    Ok(())
                }
                Action::Click { x, y } | Action::DoubleClick { x, y } => {
                    self.pointer(b, x, y, WM_LBUTTONDOWN)?;
                    self.pointer(b, x, y, WM_LBUTTONUP)?;
                    if matches!(a, Action::DoubleClick { .. }) {
                        self.pointer(b, x, y, WM_LBUTTONDBLCLK)?;
                        self.pointer(b, x, y, WM_LBUTTONUP)?;
                    }
                    Ok(())
                }
                Action::Drag { x, y, end_x, end_y } => {
                    self.pointer(b, x, y, WM_LBUTTONDOWN)?;
                    self.pointer(b, end_x, end_y, WM_MOUSEMOVE)?;
                    self.pointer(b, end_x, end_y, WM_LBUTTONUP)
                }
            }
        }
    }
    fn capture(&self, b: Bounds) -> Result<String> {
        unsafe {
            if b.w == 0 || b.h == 0 || b.w > 8192 || b.h > 8192 || b.w * b.h > 16777216 {
                return Err(DENIED);
            }
            let dc = GetWindowDC(Some(self.hwnd));
            if dc.is_invalid() {
                return Err(LOST);
            }
            let mem = CreateCompatibleDC(Some(dc));
            let bmp = CreateCompatibleBitmap(dc, b.w as i32, b.h as i32);
            let result = (|| {
                if bmp.is_invalid() || mem.is_invalid() {
                    return Err(LOST);
                }
                let prev = SelectObject(mem, bmp.into());
                let ok = PrintWindow(
                    self.hwnd,
                    mem,
                    windows::Win32::Storage::Xps::PRINT_WINDOW_FLAGS(2),
                );
                SelectObject(mem, prev);
                if !ok.as_bool() {
                    return Err(LOST);
                }
                let mut info = BITMAPINFO::default();
                info.bmiHeader = BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: b.w as i32,
                    biHeight: -(b.h as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    ..Default::default()
                };
                let mut bytes = vec![0u8; (b.w * b.h * 4) as usize];
                if GetDIBits(
                    mem,
                    bmp,
                    0,
                    b.h,
                    Some(bytes.as_mut_ptr().cast()),
                    &mut info,
                    DIB_RGB_COLORS,
                ) != b.h as i32
                {
                    return Err(LOST);
                }
                pixels::encode(b, &bytes, b.w as usize * 4)
            })();
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(mem);
            ReleaseDC(Some(self.hwnd), dc);
            result
        }
    }
}
