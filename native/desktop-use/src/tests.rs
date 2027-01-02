use super::*;
use std::cell::Cell;

#[derive(Default)]
struct Fake {
    title: Option<&'static str>,
    changed: Cell<bool>,
    lost: Cell<bool>,
    lose_access_on_capture: bool,
    secure_on_capture: bool,
    truncate_on_capture: bool,
    truncated: Cell<bool>,
    focus_lost_on_capture: bool,
    replaced: Cell<bool>,
    secret: Cell<bool>,
    inbox: bool,
    inline_code: bool,
    keyboard_focus: Cell<Option<bool>>,
    focus_after_click: Option<bool>,
    selection_after_click: Option<(usize, usize)>,
    large_window: bool,
    last_pointer: Cell<Option<(u32, u32, u32, u32)>>,
    edited_value: Option<String>,
    selection: Cell<Option<(usize, usize)>>,
    caret_on_key: Option<usize>,
    input: Cell<bool>,
    baseline: bool,
    unfocused: Cell<bool>,
    input_on_capture: bool,
    input_on_dispatch: bool,
    blur_on_dispatch: bool,
    paused: Cell<bool>,
    no_frame: Cell<bool>,
    calls: std::rc::Rc<Cell<usize>>,
    frame: Cell<u8>,
    redraw_frame_on_dispatch: bool,
    unchanged: Cell<bool>,
    delayed_reads: Cell<usize>,
    missing_reads: Cell<usize>,
    missing_after_press: usize,
    control_title: Option<String>,
    clock: bool,
    input_while_missing: bool,
    lose_while_missing: bool,
    redraw_while_waiting: bool,
    replace_on_change: bool,
    interrupt_on_change: bool,
    sensitive_on_change: bool,
    captures: Cell<usize>,
}
impl Window for Fake {
    type Element = bool;
    fn list() -> Result<Vec<Self>> {
        Ok(vec![Fake::default(), Fake::default()])
    }
    fn list_for_bundle(id: &str) -> Result<Vec<Self>> {
        match id {
            "com.apple.Safari" => Ok(vec![Fake::default()]),
            "test.help" => Ok(vec![Fake {
                title: Some("Safari · System Settings and Keychain help"),
                ..Fake::default()
            }]),
            "test.no-window" => Ok(vec![]),
            _ => Err(DENIED),
        }
    }
    fn title(&self) -> String {
        self.title
            .unwrap_or("Safari · Cuppet demo (40, 40) · com.apple.Safari")
            .into()
    }
    fn app_name(&self) -> String {
        "Sa\nfa\u{202e}ri".into()
    }
    fn read(&self) -> Result<Tree<bool>> {
        if self.missing_reads.get() > 0 {
            self.missing_reads.set(self.missing_reads.get() - 1);
            if self.input_while_missing {
                self.input.set(true);
            }
            if self.lose_while_missing {
                self.lost.set(true);
            }
            return Err(WINDOW_PENDING);
        }
        if self.calls.get() > 0 && self.delayed_reads.get() > 0 {
            self.delayed_reads.set(self.delayed_reads.get() - 1);
            if self.delayed_reads.get() == 0 {
                self.changed.set(true);
                if self.replace_on_change {
                    self.replaced.set(true);
                }
                if self.interrupt_on_change {
                    self.input.set(!self.input.get());
                }
                if self.sensitive_on_change {
                    self.secret.set(true);
                }
            }
        }
        let mut t = Tree::new(Bounds {
            x: -50,
            y: 10,
            w: if self.large_window { 1920 } else { 10 },
            h: if self.large_window { 1080 } else { 10 },
        });
        t.push(
            self.replaced.get(),
            0,
            if self.secret.get() {
                "AXSecureTextField"
            } else {
                "button"
            }
            .into(),
            if self.redraw_while_waiting && self.calls.get() > 0 {
                "Loading"
            } else {
                self.control_title.as_deref().unwrap_or("Test")
            }
            .into(),
            if self.changed.get() {
                self.edited_value.clone().unwrap_or_else(|| "true".into())
            } else {
                "false".into()
            },
            Some(vec!["press", "set_value"]),
        );
        if self.inline_code {
            t.push(
                true,
                1,
                "AXRow".into(),
                "Verification code".into(),
                "987654".to_string(),
                Some(vec!["press"]),
            );
        }
        if self.inbox {
            t.push(
                true,
                1,
                "AXButton".into(),
                "Delete".into(),
                String::new(),
                Some(vec!["press"]),
            );
            t.push(
                true,
                1,
                "AXRow".into(),
                "Infosys application confirmation".into(),
                String::new(),
                Some(vec!["press"]),
            );
            t.push(
                true,
                1,
                "AXTextField".into(),
                "Search mail".into(),
                self.changed.get().to_string(),
                Some(vec!["set_value"]),
            );
        }
        if self.clock {
            t.push(
                true,
                0,
                "AXStaticText".into(),
                "Clock".into(),
                self.calls.get().to_string(),
                Some(vec![]),
            );
        }
        t.locate_focus(|element| self.keyboard_focus.get() == Some(*element));
        t.truncated = self.truncated.get();
        if self.changed.get() {
            t.selection = self.selection.get();
        }
        Ok(t)
    }
    fn same(a: &bool, b: &bool) -> bool {
        a == b
    }
    fn begin(&mut self, _: Mode) -> Result<()> {
        Ok(())
    }
    fn perform(&self, _: Option<&bool>, action: &Action, _: Bounds, _: Mode) -> Result<()> {
        self.calls.set(self.calls.get() + 1);
        match *action {
            Action::Click { x, y } | Action::DoubleClick { x, y } => {
                self.last_pointer.set(Some((x, y, x, y)));
                if let Some(field) = self.focus_after_click {
                    self.keyboard_focus.set(Some(field));
                }
                if let Some(selection) = self.selection_after_click {
                    self.selection.set(Some(selection));
                }
            }
            Action::Drag { x, y, end_x, end_y } => {
                self.last_pointer.set(Some((x, y, end_x, end_y)));
            }
            _ => {}
        }
        if matches!(action, Action::Key { key: Key::Tab }) && self.keyboard_focus.get().is_some() {
            self.keyboard_focus.set(Some(true));
        }
        if let (Action::Key { .. }, Some(offset)) = (action, self.caret_on_key) {
            self.selection.set(Some((offset, 0)));
        }
        self.missing_reads.set(self.missing_after_press);
        if self.redraw_frame_on_dispatch {
            self.frame.set(1);
        }
        if matches!(action, Action::Focus {}) {
            self.unfocused.set(false);
        } else if !self.unchanged.get() && self.delayed_reads.get() == 0 {
            self.changed.set(!self.changed.get())
        }
        if self.input_on_dispatch {
            self.input.set(!self.input.get());
        }
        if self.blur_on_dispatch {
            self.unfocused.set(true);
        }
        Ok(())
    }
    fn guard(&self) -> Result<()> {
        if self.lost.get() {
            Err(LOST)
        } else if self.paused.get() {
            Err(WINDOW_PENDING)
        } else {
            Ok(())
        }
    }
    fn focused(&self) -> Result<bool> {
        Ok(!self.unfocused.get())
    }
    fn mark_input(&mut self) {
        self.baseline = self.input.get();
    }
    fn input_changed(&self, _: Mode) -> Result<bool> {
        Ok(self.baseline != self.input.get())
    }
    fn capture(&self, _: Bounds) -> Result<String> {
        self.captures.set(self.captures.get() + 1);
        if self.lose_access_on_capture {
            self.lost.set(true);
        }
        if self.secure_on_capture {
            self.secret.set(true);
        }
        if self.truncate_on_capture {
            self.truncated.set(true);
        }
        if self.focus_lost_on_capture {
            self.keyboard_focus.set(None);
        }
        if self.no_frame.get() {
            return Err(NO_FRAME);
        }
        if self.input_on_capture {
            self.input.set(!self.input.get());
        }
        Ok(format!("image{}", self.frame.get()))
    }
}
#[test]
fn losing_access_during_capture_discards_the_frame_and_previous_references() {
    let mut s = session(Mode::Background, true);
    s.observe(true).unwrap();
    s.target.lose_access_on_capture = true;
    assert_eq!(s.observe(true), Err(LOST));
    assert!(s.previous.is_none());
    assert_eq!(s.count, 1);
    assert_eq!(s.act(1, Some(1), Action::Press {}), Err(LOST));
    assert_eq!(s.target.calls.get(), 0);
}

fn session(mode: Mode, screenshots: bool) -> Session<Fake> {
    let mut e = Engine::<Fake>::default();
    assert!(e.run(Request::Observe { screenshot: false }).is_err());
    e.run(Request::List { bundle_id: None }).unwrap();
    assert!(e
        .run(Request::Grant {
            index: 2,
            mode,
            screenshots
        })
        .is_err());
    let other = e.choices[0].calls.clone();
    let grant = e
        .run(Request::Grant {
            index: 1,
            mode,
            screenshots,
        })
        .unwrap();
    assert_eq!(grant, json!({"ready":true, "appName":"Safari"}));
    assert!(e.run(Request::List { bundle_id: None }).is_err());
    assert!(e
        .run(Request::Grant {
            index: 0,
            mode,
            screenshots
        })
        .is_err());
    assert!(!std::rc::Rc::ptr_eq(
        &other,
        &e.session.as_ref().unwrap().target.calls
    ));
    assert_eq!(other.get(), 0);
    e.session.unwrap()
}
#[test]
fn one_shot_refs_and_scope() {
    let mut s = session(Mode::Background, false);
    assert!(s.observe(true).is_err());
    s.observe(false).unwrap();
    assert!(s.act(0, Some(1), Action::Press {}).is_err());
    assert!(s.act(1, Some(1), Action::Press {}).is_ok());
    assert!(s.act(1, Some(1), Action::Press {}).is_err());
    s.target.replaced.set(true);
    assert!(s.act(2, Some(1), Action::Press {}).is_err());
    s.observe(false).unwrap();
    s.target.changed.set(false);
    assert!(s.act(3, Some(1), Action::Press {}).is_err());
    assert_eq!(s.target.calls.get(), 1);
}
#[test]
fn stop_on_lost_access_expiry_or_sensitive_controls() {
    for i in 0..3 {
        let mut s = session(Mode::Foreground, false);
        s.observe(false).unwrap();
        match i {
            0 => s.target.lost.set(true),
            1 => s.started -= Duration::from_secs(601),
            _ => s.target.secret.set(true),
        }
        assert!(s.act(1, Some(1), Action::Press {}).is_err());
        assert!(s.observe(false).is_err());
        assert_eq!(s.target.calls.get(), 0)
    }
}

#[test]
fn inbox_controls_are_available_for_the_requested_task_without_changing_modes() {
    let mut s = session(Mode::Background, false);
    s.target.inbox = true;
    let view = s.observe(false).unwrap();
    assert!(view.get("restricted").is_none());
    assert_eq!(view["nodes"][1]["label"], "Delete");
    assert_eq!(view["nodes"][1]["enabled"], true);
    assert_eq!(view["nodes"][1]["actions"], json!(["press"]));
    assert_eq!(view["nodes"][2]["actions"], json!(["press"]));
    assert_eq!(view["nodes"][3]["actions"], json!(["set_value"]));
    let found = s
        .act(
            1,
            Some(4),
            Action::SetValue {
                text: "true".into(),
            },
        )
        .unwrap();
    assert_eq!(found["nodes"][3]["value"], "true");
    s.act(2, Some(3), Action::Press {}).unwrap();
    s.act(3, Some(2), Action::Press {}).unwrap();
    assert_eq!(s.target.calls.get(), 3);
    assert!(!s.uncertain);
    // The grant still cannot perform unsupported operations or reuse a ref.
    assert_eq!(s.act(3, Some(2), Action::Press {}), Err(STALE));
    assert_eq!(
        s.act(4, Some(2), Action::SetValue { text: "x".into() }),
        Err(STALE)
    );
    s.observe(false).unwrap();
    assert_eq!(s.act(5, None, Action::Key { key: Key::Tab }), Err(DENIED));
    assert_eq!(s.target.calls.get(), 3);
}

#[test]
fn ordinary_dialogs_titles_commands_and_search_values_do_not_change_capabilities() {
    let mut s = session(Mode::Foreground, true);
    let mut tree = s.target.read().unwrap();
    for (role, label, value, action) in [
        ("AXWindow", "Sign in · System Settings", "", "scroll"),
        ("AXWebArea", "Authorize this app", "", "scroll"),
        ("AXDialog", "Confirm changes", "", "press"),
        ("dialog", "Save file", "", "press"),
        ("AXSheet", "Delete draft?", "", "press"),
        ("AXButton", "Sign in", "", "press"),
        ("AXButton", "Confirm payment", "", "press"),
        ("AXButton", "Place order", "", "press"),
        ("AXButton", "Allow access", "", "press"),
        ("AXButton", "Send money", "", "press"),
        ("AXButton", "", "Purchase", "press"),
        (
            "AXTextField",
            "Search mail",
            "password reset verification code",
            "set_value",
        ),
        ("AXTextField", "Confirm email", "delete", "set_value"),
        ("AXRow", "Payment confirmation received", "", "press"),
        ("AXRow", "Private key documentation", "", "press"),
        ("AXLink", "Forgot password?", "", "press"),
        (
            "AXWebArea",
            "Reset your password: Getting started",
            "",
            "scroll",
        ),
        ("AXRow", "Error code 404", "", "press"),
        ("AXRow", "One-time offer", "", "press"),
    ] {
        tree.push(
            true,
            1,
            role.into(),
            label.into(),
            value.to_string(),
            Some(vec![action]),
        );
        assert!(!tree.protected, "{role} {label} {value}");
        let node = &tree.entries.last().unwrap().0;
        assert_eq!(node.actions, [action], "{role} {label} {value}");
        assert_eq!(node.label, label);
        assert_eq!(node.value, value);
    }
    tree.push(
        true,
        2,
        "AXStaticText".into(),
        "Delete".into(),
        String::new(),
        Some(vec![]),
    );
    tree.push(
        true,
        1,
        "AXButton".into(),
        "Confirm".into(),
        String::new(),
        None,
    );
    let view = s.snapshot(tree, true).unwrap();
    assert_eq!(view["image"], "image0");
    assert!(view.get("restricted").is_none());
    let nodes = view["nodes"].as_array().unwrap();
    assert_eq!(nodes[nodes.len() - 3]["actions"], json!(["press"]));
    assert_eq!(nodes.last().unwrap()["enabled"], false);
    assert_eq!(nodes.last().unwrap()["actions"], json!([]));
}

#[test]
fn secure_roles_and_credential_fields_still_prevent_capture() {
    for (role, label) in [
        ("AXSecureTextField", ""),
        ("password text", "Search"),
        ("AXSystemDialog", ""),
        ("AXTextField", "Password"),
        ("entry", "Verification code"),
        ("edit", "One-time code"),
        ("AXTextField", "Security code"),
        ("AXTextField", "Recovery phrase"),
        ("custom", "Passcode"),
    ] {
        let mut t = session(Mode::Foreground, true).target.read().unwrap();
        t.push(
            true,
            1,
            role.into(),
            label.into(),
            "secret".to_string(),
            Some(vec!["set_value"]),
        );
        assert!(t.protected, "{role} {label}");
        assert!(!serde_json::to_string(&t.nodes())
            .unwrap()
            .contains("secret"));
    }
}

#[test]
fn foreground_inbox_supports_enter_and_visual_input_with_a_fresh_snapshot() {
    let mut s = session(Mode::Foreground, true);
    s.target.inbox = true;
    s.target.keyboard_focus.set(Some(false));
    for input in [
        json!({"action":"key", "key":"enter"}),
        json!({"action":"key", "key":"tab"}),
        json!({"action":"click", "x":1, "y":1}),
        json!({"action":"double_click", "x":1, "y":1}),
        json!({"action":"drag", "x":1, "y":1, "endX":3, "endY":3}),
    ] {
        let view = s.observe(true).unwrap();
        assert_eq!(view["image"], "image0");
        let action: Action = serde_json::from_value(input).unwrap();
        let count = s.target.calls.get();
        let result = s.act(s.count, None, action).unwrap();
        assert_eq!(s.target.calls.get(), count + 1);
        assert_eq!(result["image"], "image0");
        assert!(!s.uncertain);
    }
}

#[test]
fn tab_moves_focus_without_a_redraw_and_enter_cannot_follow_an_unseen_focus_change() {
    let mut s = session(Mode::Foreground, false);
    s.target.inbox = true;
    s.target.unchanged.set(true);
    s.target.keyboard_focus.set(Some(false));
    assert_eq!(s.observe(false).unwrap()["focusedRef"], 1);
    let moved = s.act(1, None, Action::Key { key: Key::Tab }).unwrap();
    assert_eq!(moved["focusedRef"], 2);
    assert!(!s.uncertain);
    s.target.keyboard_focus.set(Some(false));
    assert_eq!(s.act(2, None, Action::Key { key: Key::Enter }), Err(STALE));
    assert_eq!(s.target.calls.get(), 1);
    s.target.unfocused.set(true);
    assert!(s.observe(false).unwrap().get("focusedRef").is_none());
}

#[test]
fn inline_passcode_hides_the_subtree_and_frame_without_blocking_a_sibling() {
    let mut s = session(Mode::Background, true);
    let mut t = s.target.read().unwrap();
    for (depth, label) in [
        (1, "One-time passcode 987654"),
        (2, "987654"),
        (1, "Search mail"),
    ] {
        t.push(
            true,
            depth,
            "AXRow".into(),
            label.into(),
            label.to_string(),
            Some(vec!["press"]),
        );
    }
    assert!(!t.protected);
    let view = s.snapshot(t, true).unwrap();
    assert!(!view.to_string().contains("987654"));
    assert!(view.get("image").is_none());
    assert!(view.get("screenshotError").is_some());
    assert_eq!(s.target.captures.get(), 0);
    for i in [1, 2] {
        assert_eq!(view["nodes"][i]["actions"], json!([]));
    }
    assert_eq!(view["nodes"][3]["actions"], json!(["press"]));
}

#[test]
fn a_code_preview_protects_its_value_without_locking_the_rest_of_the_inbox() {
    let mut s = session(Mode::Foreground, true);
    s.target.inline_code = true;
    s.target.inbox = true;
    let view = s.observe(true).unwrap();
    assert!(!view.to_string().contains("987654"));
    assert_eq!(view["nodes"][1]["restricted"], true);
    assert_eq!(view["nodes"][2]["actions"], json!(["press"]));
    assert_eq!(s.act(1, Some(2), Action::Press {}), Err(RESTRICTED));
    s.observe(true).unwrap();
    assert_eq!(s.act(2, None, Action::Click { x: 1, y: 1 }), Err(NO_FRAME));
    assert_eq!(s.target.calls.get(), 0);
    s.observe(true).unwrap();
    s.act(3, None, Action::Key { key: Key::Tab }).unwrap();
    s.act(4, Some(4), Action::Press {}).unwrap();
    assert_eq!(s.target.calls.get(), 2);
    assert_eq!(s.target.captures.get(), 0);
}

#[test]
fn a_private_title_cannot_disable_every_control_and_a_split_code_stays_private() {
    let mut s = session(Mode::Foreground, true);
    let mut tree = s.target.read().unwrap();
    for (depth, role, label) in [
        (1, "AXWebArea", "Your verification code is 456789"),
        (2, "AXGroup", "One-time code"),
        (3, "AXLink", "123456"),
        (2, "AXButton", "Search mail"),
    ] {
        tree.push(
            true,
            depth,
            role.into(),
            label.into(),
            String::new(),
            Some(vec!["press"]),
        );
    }
    let view = s.snapshot(tree, true).unwrap();
    for code in ["123456", "456789"] {
        assert!(!view.to_string().contains(code));
    }
    assert_eq!(view["nodes"][4]["actions"], json!(["press"]));
    assert_eq!(s.target.captures.get(), 0);
}

#[test]
fn code_formats_hide_text_and_pixels_without_restricting_ordinary_numbers() {
    for (label, value) in [
        ("Your verification code is 987654", ""),
        ("987654 is your verification code", ""),
        ("Your verification code for Example is 987654", ""),
        ("Your verification code is 9 8 7 6 5 4", ""),
        ("Your verification code is ９８７６５４", ""),
        ("Your verification code for Example", "987-654"),
        ("", "Use ۹۸۷۶۵۴ as your one-time password"),
    ] {
        let mut s = session(Mode::Observe, true);
        let mut tree = s.target.read().unwrap();
        for (name, text) in [
            (label, value),
            ("Payment receipt 987654", ""),
            ("OTP help", ""),
        ] {
            tree.push(
                true,
                1,
                "AXStaticText".into(),
                name.into(),
                text.to_string(),
                Some(vec![]),
            );
        }
        let view = s.snapshot(tree, true).unwrap();
        assert_eq!(view["nodes"][1]["label"], "", "{label}");
        assert_eq!(view["nodes"][1]["value"], "", "{value}");
        assert_eq!(view["nodes"][1]["restricted"], true);
        assert_eq!(view["nodes"][2]["label"], "Payment receipt 987654");
        assert_eq!(view["nodes"][3]["label"], "OTP help");
        assert!(view.get("image").is_none());
        assert_eq!(s.target.captures.get(), 0);
    }
}

#[test]
fn caption_and_number_siblings_in_either_order_clear_readbacks_and_controls() {
    for digits in [
        vec!["987654"],
        vec!["987", "654"],
        vec!["9", "8", "7", "6", "5", "4"],
    ] {
        for reverse in [false, true] {
            let mut s = session(Mode::Observe, true);
            let mut tree = s.target.read().unwrap();
            let mut fragments = digits.clone();
            fragments.insert(if reverse { digits.len() } else { 0 }, "Verification code");
            let nested = digits.len() > 1;
            for text in &fragments {
                let caption = *text == "Verification code";
                tree.push(
                    true,
                    1,
                    "AXStaticText".into(),
                    if nested {
                        format!("{text}\n")
                    } else {
                        (*text).to_string()
                    },
                    if caption {
                        String::new()
                    } else {
                        format!("{text}\n")
                    },
                    Some(if caption {
                        vec![]
                    } else {
                        vec!["press", "set_value"]
                    }),
                );
                if nested && !caption {
                    tree.push(
                        true,
                        2,
                        "AXStaticText".into(),
                        (*text).to_string(),
                        String::new(),
                        Some(vec![]),
                    );
                }
            }
            let end = tree.entries.len();
            tree.push(
                false,
                1,
                "AXCheckBox".into(),
                "Open receipt".into(),
                "1".to_string(),
                Some(vec!["press"]),
            );
            tree.push(
                false,
                1,
                "AXStaticText".into(),
                "123456".into(),
                String::new(),
                Some(vec![]),
            );
            for (node, _) in &tree.entries[1..end] {
                if node.label == "Verification code" {
                    continue;
                }
                assert!(node.restricted);
                assert!(!node.enabled && node.actions.is_empty());
                assert!(node.label.is_empty() && node.value.is_empty());
                assert!(!tree.editable_values.contains_key(&node.index));
                assert!(!tree.original_texts.contains_key(&node.index));
            }
            let view = s.snapshot(tree, true).unwrap();
            assert!(view.get("image").is_none());
            assert_eq!(view["nodes"][end]["actions"], json!(["press"]));
            assert_eq!(view["nodes"][end + 1]["label"], "123456");
        }
    }
}

#[test]
fn secure_prompt_during_capture_discards_observation_and_blocks_dispatch() {
    for action in [
        None,
        Some(Action::Click { x: 1, y: 1 }),
        Some(Action::Key { key: Key::Enter }),
    ] {
        let mut s = session(Mode::Foreground, true);
        s.target.keyboard_focus.set(Some(false));
        s.observe(true).unwrap();
        s.target.secure_on_capture = true;
        let result = match action {
            Some(input) => s.act(1, None, input),
            None => s.observe(true),
        };
        assert_eq!(result, Err(SENSITIVE));
        assert_eq!(s.target.calls.get(), 0);
        assert!(s.previous.is_none());
        assert_eq!(s.count, 1);
    }
}

#[test]
fn secure_prompt_during_result_capture_preserves_dispatch_status_without_replay() {
    let mut s = session(Mode::Foreground, true);
    s.observe(true).unwrap();
    s.target.secure_on_capture = true;
    let reply = response(s.act(1, Some(1), Action::Press {}));
    assert_eq!(reply["pause"], "sensitive");
    assert_eq!(reply["actionSent"], true);
    assert!(reply.get("result").is_none() && s.previous.is_none());
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn incomplete_walk_withholds_pixels_and_blocks_enter_even_with_a_visible_focus() {
    let mut s = session(Mode::Foreground, true);
    s.target.keyboard_focus.set(Some(false));
    s.target.truncate_on_capture = true;
    assert_eq!(s.observe(true), Err(WINDOW_PENDING));
    assert!(s.previous.is_none());
    let view = s.observe(true).unwrap();
    assert!(view.get("image").is_none());
    assert!(view["screenshotError"]
        .as_str()
        .unwrap()
        .contains("incomplete"));
    assert_eq!(view["truncated"], true);
    assert_eq!(view["focusedRef"], 1);
    assert_eq!(s.target.captures.get(), 1);
    assert_eq!(
        s.act(1, None, Action::Key { key: Key::Enter }),
        Err(RESTRICTED)
    );
    assert_eq!(s.target.calls.get(), 0);
    let view = s.observe(true).unwrap();
    assert_eq!(view["nodes"][0]["enabled"], true);
    s.act(2, Some(1), Action::Press {}).unwrap();
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn enter_requires_visible_safe_focus_but_restricted_views_still_allow_navigation() {
    for focus in [None, Some(true)] {
        let mut s = session(Mode::Foreground, true);
        s.target.inline_code = focus.is_some();
        s.target.keyboard_focus.set(focus);
        let view = s.observe(true).unwrap();
        assert!(view.get("focusedRef").is_none());
        assert_eq!(
            s.act(1, None, Action::Key { key: Key::Enter }),
            Err(RESTRICTED)
        );
        assert_eq!(s.target.calls.get(), 0);
        s.observe(false).unwrap();
        s.act(2, None, Action::Key { key: Key::Tab }).unwrap();
        s.target.keyboard_focus.set(Some(false));
        s.observe(false).unwrap();
        s.act(4, None, Action::Key { key: Key::Enter }).unwrap();
        assert_eq!(s.target.calls.get(), 2);
    }
    let mut s = session(Mode::Foreground, true);
    s.target.keyboard_focus.set(Some(false));
    let mut disabled = s.target.read().unwrap();
    disabled.entries[0].0.enabled = false;
    assert!(!disabled.can_enter());
    s.observe(true).unwrap();
    s.target.focus_lost_on_capture = true;
    assert_eq!(
        s.act(1, None, Action::Key { key: Key::Enter }),
        Err(RESTRICTED)
    );
    assert_eq!(s.target.calls.get(), 0);
}

#[test]
fn protected_screens_require_local_resume_or_end_without_disclosing_data() {
    let read = || Request::Observe { screenshot: true };
    let press = || Request::Act {
        snapshot: 1,
        reference: Some(1),
        input: Action::Press {},
    };
    for pre_dispatch in [false, true] {
        let mut engine = Engine {
            session: Some(session(Mode::Foreground, true)),
            ..Engine::default()
        };
        assert_eq!(engine.run(Request::Resume {}), Err(DENIED));
        engine.run(read()).unwrap();
        engine.session.as_ref().unwrap().target.secret.set(true);
        let blocked = response(engine.run(if pre_dispatch { press() } else { read() }));
        assert_eq!(blocked["fatal"], false);
        assert_eq!(blocked["pause"], "sensitive");
        assert!(blocked.get("result").is_none());
        let s = engine.session.as_ref().unwrap();
        assert!(s.previous.is_none());
        assert_eq!(s.target.captures.get(), 1);
        assert_eq!(s.target.calls.get(), 0);
        s.target.secret.set(false);
        // Even a cleared prompt can't be polled or operated by the model.
        assert_eq!(engine.run(read()), Err(DENIED));
        assert_eq!(engine.run(press()), Err(DENIED));
        let fresh = engine.run(Request::Resume {}).unwrap();
        assert_eq!(fresh["snapshotId"], 2);
        assert!(fresh.get("image").is_none());
        assert_eq!(engine.run(press()), Err(STALE));
        assert_eq!(engine.run(Request::Resume {}), Err(DENIED));
        engine
            .run(Request::Act {
                snapshot: 2,
                reference: Some(1),
                input: Action::Press {},
            })
            .unwrap();
        assert_eq!(engine.session.as_ref().unwrap().target.calls.get(), 1);
    }
    for cause in ["remaining", "expired", "lost", "budget"] {
        let mut engine = Engine {
            session: Some(session(Mode::Observe, true)),
            ..Engine::default()
        };
        engine.session.as_ref().unwrap().target.secret.set(true);
        assert_eq!(engine.run(read()), Err(SENSITIVE));
        let s = engine.session.as_mut().unwrap();
        s.target.secret.set(cause == "remaining");
        match cause {
            "expired" => s.started -= Duration::from_secs(601),
            "lost" => s.target.lost.set(true),
            "budget" => s.count = 500,
            _ => {}
        }
        let reply = response(engine.run(Request::Resume {}));
        assert_eq!(reply["fatal"], true);
        assert!(reply.get("result").is_none());
        assert_eq!(engine.session.as_ref().unwrap().target.captures.get(), 0);
    }
}

#[test]
fn a_protected_screen_can_never_clear_an_uncertain_dispatch() {
    let mut s = session(Mode::Foreground, true);
    s.uncertain = true;
    s.target.secret.set(true);
    let mut e = Engine {
        session: Some(s),
        ..Engine::default()
    };
    let reply = response(e.run(Request::Observe { screenshot: true }));
    assert_eq!(reply["fatal"], true);
    assert_eq!(reply["error"], UNCERTAIN);
    assert!(!e.suspended);
    assert_eq!(e.run(Request::Resume {}), Err(DENIED));
}

#[test]
fn focus_loss_keeps_the_window_readable_and_invalidates_blocked_actions() {
    let mut s = session(Mode::Foreground, true);
    s.observe(true).unwrap();
    s.target.unfocused.set(true);
    assert_eq!(s.act(1, Some(1), Action::Press {}), Err(UNFOCUSED));
    let view = s.observe(true).unwrap();
    assert_eq!(view["image"], "image0");
    assert_eq!(view["focused"], false);
    assert_eq!(s.act(2, None, Action::Click { x: 2, y: 2 }), Err(UNFOCUSED));
    s.target.unfocused.set(false);
    assert_eq!(s.act(2, None, Action::Click { x: 2, y: 2 }), Err(STALE));
    s.observe(false).unwrap();
    s.act(3, Some(1), Action::Press {}).unwrap();
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn input_invalidates_the_action_but_a_new_observation_can_resume_control() {
    let mut s = session(Mode::Foreground, false);
    s.observe(false).unwrap();
    s.target.input.set(true);
    assert_eq!(s.act(1, Some(1), Action::Press {}), Err(INTERRUPTED));
    assert_eq!(s.target.calls.get(), 0);
    let fresh = s.observe(false).unwrap();
    assert_eq!(s.act(1, Some(1), Action::Press {}), Err(STALE));
    s.act(
        fresh["snapshotId"].as_u64().unwrap(),
        Some(1),
        Action::Press {},
    )
    .unwrap();
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn absent_control_reference_gets_a_fresh_view_without_dispatch() {
    let mut s = session(Mode::Background, false);
    s.observe(false).unwrap();
    let reply = response(s.act(1, Some(LIMIT), Action::Press {}));
    assert_eq!(reply["fatal"], false);
    assert_eq!(reply["pause"], "stale");
    assert!(s.previous.is_none());
    assert_eq!(s.target.calls.get(), 0);
    s.observe(false).unwrap();
    s.act(2, Some(1), Action::Press {}).unwrap();
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn only_transient_pre_dispatch_errors_keep_the_pipe_open() {
    for (error, reason) in [
        (STALE, "stale"),
        (INTERRUPTED, "input"),
        (UNFOCUSED, "focus"),
        (NO_FRAME, "frame"),
        (WINDOW_PENDING, "window"),
        (WINDOW_UNLISTED, "window"),
        (WINDOW_MINIMIZED, "window"),
        (WINDOW_BOUNDS, "window"),
    ] {
        let reply = response(Err(error));
        assert_eq!(reply["fatal"], false);
        assert_eq!(reply["pause"], reason);
    }
    for error in [
        LOST,
        DENIED,
        UNCERTAIN,
        "Invalid desktop request",
        "Session limit reached",
    ] {
        assert_eq!(response(Err(error))["fatal"], true);
    }
}

#[test]
fn temporarily_missing_controls_never_revive_a_consumed_snapshot() {
    let mut s = session(Mode::Foreground, false);
    s.observe(false).unwrap();
    s.target.paused.set(true);
    assert_eq!(s.act(1, Some(1), Action::Press {}), Err(WINDOW_PENDING));
    s.target.paused.set(false);
    assert_eq!(s.act(1, Some(1), Action::Press {}), Err(STALE));
    s.observe(false).unwrap();
    s.act(2, Some(1), Action::Press {}).unwrap();
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn temporary_gaps_during_observation_or_navigation_only_retry_reads() {
    let mut s = session(Mode::Background, false);
    s.target.missing_reads.set(2);
    s.target.missing_after_press = 2;
    let initial = s.observe(false).unwrap();
    assert_eq!(initial["snapshotId"], 1);
    assert_eq!(s.target.calls.get(), 0);
    let result = s.act(1, Some(1), Action::Press {}).unwrap();
    assert_eq!(result["snapshotId"], 2);
    assert_eq!(result["nodes"][0]["value"], "true");
    assert!(!s.uncertain);
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn takeover_during_a_gap_cannot_validate_or_repeat_a_press() {
    let mut s = session(Mode::Foreground, false);
    s.target.missing_after_press = 1;
    s.target.input_while_missing = true;
    s.observe(false).unwrap();
    let result = s.act(1, Some(1), Action::Press {}).unwrap();
    assert_eq!(result["status"], "unconfirmed");
    assert_eq!(s.act(2, Some(1), Action::Press {}), Err(UNCERTAIN));
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn incomplete_reads_cannot_outlive_a_grant_or_expose_sensitive_controls() {
    for lost in [true, false] {
        let mut s = session(Mode::Background, true);
        s.observe(false).unwrap();
        s.target.lose_while_missing = lost;
        s.target.secret.set(!lost);
        s.target.missing_reads.set(1);
        assert_eq!(
            s.observe(true),
            Err(if lost {
                LOST
            } else {
                "Sensitive control detected. Hand back to the user"
            })
        );
        assert!(s.previous.is_none());
        assert_eq!(s.count, 1);
        assert_eq!(s.target.captures.get(), 0);
    }
}

#[test]
fn persistent_gaps_are_bounded_and_never_redispatch_input() {
    let mut s = session(Mode::Background, false);
    s.observe(false).unwrap();
    s.target.missing_reads.set(usize::MAX);
    assert_eq!(s.observe(false), Err(WINDOW_PENDING));
    assert!(s.previous.is_none());
    assert_eq!(s.act(1, Some(1), Action::Press {}), Err(STALE));
    assert_eq!(s.target.calls.get(), 0);
    s.target.missing_reads.set(0);
    s.target.missing_after_press = usize::MAX;
    s.observe(false).unwrap();
    let reply = response(s.act(2, Some(1), Action::Press {}));
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["result"]["pause"], "window");
    assert_eq!(reply["result"]["message"], WINDOW_PENDING);
    assert_eq!(reply["result"]["status"], "unconfirmed");
    assert!(reply["result"].get("snapshotId").is_none());
    assert!(reply["result"].get("nodes").is_none());
    assert!(s.previous.is_none());
    assert_eq!(s.target.calls.get(), 1);
    assert!(s.uncertain);
    assert_eq!(s.count, 2);
    s.target.missing_reads.set(0);
    let fresh = s.observe(false).unwrap();
    assert_eq!(fresh["snapshotId"], 3);
    assert_eq!(fresh["status"], "unconfirmed");
    assert_eq!(s.act(3, Some(1), Action::Press {}), Err(UNCERTAIN));
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn pointer_coordinates_match_the_delivered_png_including_both_drag_endpoints() {
    let mut s = session(Mode::Foreground, true);
    s.target.large_window = true;
    let view = s.observe(true).unwrap();
    assert_eq!(view["width"], 1280);
    assert_eq!(view["height"], 720);
    for action in [
        Action::Click { x: 1280, y: 719 },
        Action::DoubleClick { x: 1, y: 720 },
        Action::Drag {
            x: 0,
            y: 0,
            end_x: 1,
            end_y: 720,
        },
    ] {
        assert_eq!(s.act(s.count, None, action), Err(DENIED));
        s.observe(true).unwrap();
    }
    assert_eq!(s.target.calls.get(), 0);
    for action in [
        Action::Click { x: 640, y: 360 },
        Action::DoubleClick { x: 640, y: 360 },
    ] {
        s.act(s.count, None, action).unwrap();
        assert_eq!(s.target.last_pointer.get(), Some((960, 540, 960, 540)));
    }
    s.act(
        s.count,
        None,
        Action::Drag {
            x: 0,
            y: 0,
            end_x: 1279,
            end_y: 719,
        },
    )
    .unwrap();
    assert_eq!(s.target.last_pointer.get(), Some((0, 0, 1919, 1079)));
    assert_eq!(s.target.calls.get(), 3);
}

#[test]
fn slow_click_waits_for_the_page_without_resending_or_burst_capture() {
    let mut s = session(Mode::Foreground, true);
    s.observe(true).unwrap();
    // Four reads exceed the old screenshot-only deadline.
    s.target.delayed_reads.set(4);
    let view = s.act(1, None, Action::Click { x: 1, y: 2 }).unwrap();
    assert_eq!(view["nodes"][0]["value"], "true");
    assert_eq!(view["snapshotId"], 2);
    assert!(!s.uncertain);
    assert_eq!(s.target.calls.get(), 1);
    assert_eq!(s.target.captures.get(), 3);
}

#[test]
fn clicking_a_field_can_change_only_focus_or_caret_without_painting() {
    let mut s = selected_field(true);
    s.target.keyboard_focus.set(None);
    s.target.focus_after_click = Some(false);
    s.observe(true).unwrap();
    let view = s.act(1, None, Action::Click { x: 1, y: 2 }).unwrap();
    assert_eq!(view["focusedRef"], 1);
    assert!(!s.uncertain);
    s.target.selection_after_click = Some((1, 0));
    s.act(2, None, Action::Click { x: 2, y: 2 }).unwrap();
    assert!(!s.uncertain);
    s.target.selection_after_click = Some((0, 4));
    s.act(3, None, Action::DoubleClick { x: 2, y: 2 }).unwrap();
    assert!(!s.uncertain);
    assert_eq!(s.target.calls.get(), 3);
}

#[test]
fn a_replacement_or_invalid_selection_does_not_prove_a_click_moved_the_cursor() {
    let s = selected_field(true);
    let before = s.target.read().unwrap();
    for selection in [None, Some((usize::MAX, 2)), Some((8, 1))] {
        s.target.selection.set(selection);
        let after = s.target.read().unwrap();
        assert!(!Session::<Fake>::moved_text_cursor(&before, &after));
    }
    // A replacement field has exactly the same text, role and ref.
    s.target.replaced.set(true);
    s.target.keyboard_focus.set(Some(true));
    s.target.selection.set(Some((1, 0)));
    let after = s.target.read().unwrap();
    assert_eq!(before.nodes(), after.nodes());
    assert!(!Session::<Fake>::moved_text_cursor(&before, &after));
}

#[test]
fn a_noop_click_or_interrupted_focus_change_still_locks_control() {
    for interrupted in [false, true] {
        let mut s = selected_field(true);
        if interrupted {
            s.target.keyboard_focus.set(None);
            s.target.focus_after_click = Some(false);
            s.target.input_on_dispatch = true;
        }
        s.observe(true).unwrap();
        let view = s.act(1, None, Action::Click { x: 1, y: 2 }).unwrap();
        assert_eq!(view["status"], "unconfirmed");
        assert_eq!(s.observe(false).unwrap()["status"], "unconfirmed");
        assert_eq!(
            s.act(3, None, Action::Key { key: Key::Enter }),
            Err(UNCERTAIN)
        );
        assert_eq!(s.target.calls.get(), 1);
    }
}

#[test]
fn delayed_visual_and_key_effects_need_only_one_dispatch_and_one_result() {
    for action in [
        Action::Click { x: 1, y: 2 },
        Action::DoubleClick { x: 1, y: 2 },
        Action::Drag {
            x: 1,
            y: 2,
            end_x: 3,
            end_y: 4,
        },
        Action::Key { key: Key::Tab },
    ] {
        let mut s = session(Mode::Foreground, true);
        s.observe(true).unwrap();
        s.target.delayed_reads.set(2);
        let view = s.act(1, None, action).unwrap();
        assert_eq!(view["nodes"][0]["value"], "true");
        assert_eq!(view["snapshotId"], 2);
        assert!(!s.uncertain);
        assert_eq!(s.target.calls.get(), 1);
        // First view, pre-dispatch comparison, one resulting frame.
        assert_eq!(s.target.captures.get(), 3);
    }
}

#[test]
fn a_pixel_only_change_cannot_override_a_user_interruption() {
    for interrupted in [false, true] {
        let mut s = session(Mode::Foreground, true);
        s.target.unchanged.set(true);
        s.target.redraw_frame_on_dispatch = true;
        s.target.input_on_dispatch = interrupted;
        s.observe(true).unwrap();
        let view = s.act(1, None, Action::Click { x: 1, y: 2 }).unwrap();
        assert_eq!(view["image"], "image1");
        assert_eq!(view["nodes"][0]["value"], "false");
        assert_eq!(s.uncertain, interrupted);
        assert_eq!(s.target.calls.get(), 1);
        assert_eq!(s.target.captures.get(), 3);
    }
}

#[test]
fn field_verification_waits_for_the_original_element_despite_other_changes() {
    for replaced in [false, true] {
        let mut s = session(Mode::Background, false);
        s.observe(false).unwrap();
        s.target.redraw_while_waiting = true;
        s.target.replace_on_change = replaced;
        s.target.delayed_reads.set(2);
        let view = s
            .act(
                1,
                Some(1),
                Action::SetValue {
                    text: "true".into(),
                },
            )
            .unwrap();
        assert_eq!(view["nodes"][0]["value"], "true");
        assert_eq!(s.uncertain, replaced);
        if replaced {
            assert_eq!(view["status"], "unconfirmed");
            assert_eq!(s.act(2, Some(1), Action::Press {}), Err(UNCERTAIN));
        }
        assert_eq!(s.target.calls.get(), 1);
    }
}

#[test]
fn explicit_focus_survives_visual_churn_and_a_second_switch_without_replaying_input() {
    let mut s = session(Mode::Foreground, true);
    s.target.unfocused.set(true);
    s.observe(true).unwrap();
    s.target.frame.set(1);
    s.target.blur_on_dispatch = true;
    let view = s.act(1, None, Action::Focus {}).unwrap();
    assert_eq!(view["focused"], false);
    assert_eq!(view["status"], "paused");
    assert_eq!(s.target.calls.get(), 1);
    s.target.blur_on_dispatch = false;
    s.observe(true).unwrap();
    assert_eq!(s.act(3, None, Action::Focus {}).unwrap()["focused"], true);
    s.act(4, Some(1), Action::Press {}).unwrap();
    assert_eq!(s.target.calls.get(), 3);
}

#[test]
fn selected_completion_keeps_control_without_submitting_or_replaying_the_edit() {
    let mut s = session(Mode::Foreground, false);
    let prefix = "https://mail.example.org/";
    s.target.keyboard_focus.set(Some(false));
    s.target.edited_value = Some(format!("{prefix}inbox"));
    s.target.selection.set(Some((prefix.len(), 5)));
    s.observe(false).unwrap();
    let view = s
        .act(
            1,
            Some(1),
            Action::SetValue {
                text: prefix.into(),
            },
        )
        .unwrap();
    assert_eq!(view["edit"], "autocomplete");
    assert_eq!(view["nodes"][0]["value"], format!("{prefix}inbox"));
    assert_eq!(view["focusedRef"], 1);
    assert!(!s.uncertain);
    assert_eq!(s.target.calls.get(), 1);
    s.act(2, None, Action::Key { key: Key::Enter }).unwrap();
    assert_eq!(s.target.calls.get(), 2);
}

#[test]
fn autocomplete_requires_the_entire_visible_suffix_in_utf16_on_the_focused_field() {
    let mut target = Fake::default();
    target.changed.set(true);
    target.keyboard_focus.set(Some(false));
    target.edited_value = Some("📬a🦀b".into());
    let mut tree = target.read().unwrap();
    let node = &tree.entries[0].0;
    // Prefix and suffix each span two characters, three UTF-16 units, five bytes.
    for range in [
        None,
        Some((2, 2)),
        Some((5, 5)),
        Some((3, 0)),
        Some((3, 2)),
        Some((3, 4)),
    ] {
        tree.selection = range;
        assert_eq!(tree.edit_match(node, "📬a"), None, "{range:?}");
    }
    tree.selection = Some((3, 3));
    assert_eq!(tree.edit_match(node, "📬a"), Some(EditMatch::Autocomplete));
    assert_eq!(tree.edit_match(node, "📬x"), None);
    tree.focused_ref = None;
    assert_eq!(tree.edit_match(node, "📬a"), None);

    for (prefix, suffix, expected) in [
        ("", "mail".into(), None),
        ("m", "ai\u{202e}l".into(), None),
        ("m", "x".repeat(159), Some(EditMatch::Autocomplete)),
        ("m", "x".repeat(160), None),
    ] {
        target.edited_value = Some(format!("{prefix}{suffix}"));
        target
            .selection
            .set(Some((prefix.len(), suffix.encode_utf16().count())));
        let tree = target.read().unwrap();
        assert_eq!(
            tree.edit_match(&tree.entries[0].0, prefix),
            expected,
            "{suffix:?}"
        );
    }
}

#[test]
fn unavailable_readback_does_not_confirm_an_empty_edit() {
    let mut tree = Fake::default().read().unwrap();
    for (value, expected) in [(None, None), (Some(String::new()), Some(EditMatch::Exact))] {
        tree.push(
            true,
            1,
            "AXTextField".into(),
            "Search".into(),
            value,
            Some(vec!["set_value"]),
        );
        assert_eq!(
            tree.edit_match(&tree.entries.last().unwrap().0, ""),
            expected
        );
    }
}

fn suggestion(mode: Mode, screenshots: bool) -> Session<Fake> {
    let mut s = session(mode, screenshots);
    s.target.keyboard_focus.set(Some(false));
    s.target.edited_value = Some("mail.org".into());
    s.target.selection.set(Some((4, 4)));
    s
}

fn assert_suggestion_unconfirmed(mut s: Session<Fake>) {
    let view = s
        .act(
            1,
            Some(1),
            Action::SetValue {
                text: "mail".into(),
            },
        )
        .unwrap();
    assert_eq!(view["status"], "unconfirmed");
    assert!(view.get("edit").is_none());
    assert_eq!(
        s.act(2, None, Action::Key { key: Key::Enter }),
        Err(UNCERTAIN)
    );
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn autocomplete_cannot_override_user_input_or_loss_of_focus() {
    for blur in [false, true] {
        let mut s = suggestion(Mode::Foreground, false);
        s.target.input_on_dispatch = !blur;
        s.target.blur_on_dispatch = blur;
        s.observe(false).unwrap();
        assert_suggestion_unconfirmed(s);
    }
}

#[test]
fn background_edit_needs_an_exact_value_even_when_the_window_is_frontmost() {
    let mut s = suggestion(Mode::Background, false);
    s.observe(false).unwrap();
    assert_suggestion_unconfirmed(s);
}

fn selected_field(screenshots: bool) -> Session<Fake> {
    let s = suggestion(Mode::Foreground, screenshots);
    s.target.changed.set(true);
    s.target.unchanged.set(true);
    s
}

#[test]
fn an_existing_suggestion_cannot_confirm_an_ineffective_edit() {
    let mut s = selected_field(false);
    s.observe(false).unwrap();
    assert_suggestion_unconfirmed(s);
}

#[test]
fn a_suggestion_already_selected_at_dispatch_is_not_an_edit_effect() {
    let mut s = selected_field(false);
    s.target.keyboard_focus.set(None);
    s.target.selection.set(None);
    s.observe(false).unwrap();
    // The app focused the field and selected its suffix before the edit.
    s.target.keyboard_focus.set(Some(false));
    s.target.selection.set(Some((4, 4)));
    assert_suggestion_unconfirmed(s);
}

#[test]
fn enter_rejects_changed_selection_or_text_outside_the_preview() {
    for change_text in [false, true] {
        let mut s = selected_field(false);
        let visible = "x".repeat(160);
        if change_text {
            s.target.edited_value = Some(format!("{visible}a"));
        }
        s.observe(false).unwrap();
        if change_text {
            s.target.edited_value = Some(format!("{visible}b"));
        } else {
            s.target.selection.set(Some((4, 0)));
        }
        assert_eq!(s.act(1, None, Action::Key { key: Key::Enter }), Err(STALE));
        assert_eq!(s.target.calls.get(), 0);
    }
}

#[test]
fn a_selection_collapse_can_confirm_navigation_but_not_submission() {
    for (key, offset) in [(Key::Left, 4), (Key::Right, 8), (Key::Enter, 8)] {
        let mut s = selected_field(false);
        s.target.caret_on_key = Some(offset);
        s.observe(false).unwrap();
        let view = s.act(1, None, Action::Key { key }).unwrap();
        assert_eq!(view["nodes"][0]["value"], "mail.org");
        assert_eq!(s.uncertain, matches!(key, Key::Enter), "{key:?}");
        assert_eq!(s.target.calls.get(), 1);
    }
}

#[test]
fn caret_redraws_neither_block_nor_confirm_enter_on_a_known_field() {
    let mut s = selected_field(true);
    s.observe(true).unwrap();
    s.target.frame.set(2);
    s.target.redraw_frame_on_dispatch = true;
    let view = s.act(1, None, Action::Key { key: Key::Enter }).unwrap();
    assert_eq!(view["image"], "image1");
    assert_eq!(view["status"], "unconfirmed");
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn verify_the_entire_edit_without_publishing_more_than_the_preview() {
    let preview = "x".repeat(160);
    for (requested, observed, confirmed) in [
        ("🦀".repeat(512), "🦀".repeat(512), true),
        (preview.clone(), format!("{preview}extra"), false),
        ("mail".into(), "ma\u{202e}il".into(), false),
    ] {
        let mut s = session(Mode::Foreground, false);
        let visible = clean(&observed);
        s.target.edited_value = Some(observed);
        s.observe(false).unwrap();
        let view = s
            .act(1, Some(1), Action::SetValue { text: requested })
            .unwrap();
        assert_eq!(view["nodes"][0]["value"], visible);
        assert!(!view.to_string().contains("extra"));
        assert!(!view.to_string().contains(&"🦀".repeat(161)));
        assert_eq!(!s.uncertain, confirmed);
        assert_eq!(s.target.calls.get(), 1);
    }
}

#[test]
fn confirmed_field_value_survives_focus_switch_but_unverified_effects_stay_locked() {
    for changed in [true, false] {
        let mut s = session(Mode::Foreground, false);
        s.observe(false).unwrap();
        s.target.blur_on_dispatch = true;
        s.target.unchanged.set(!changed);
        let view = s
            .act(
                1,
                Some(1),
                Action::SetValue {
                    text: "true".into(),
                },
            )
            .unwrap();
        assert_eq!(view["focused"], false);
        s.target.blur_on_dispatch = false;
        s.target.unfocused.set(false);
        s.observe(false).unwrap();
        let next = s.act(3, Some(1), Action::Press {});
        if changed {
            assert!(next.is_ok());
            assert_eq!(s.target.calls.get(), 2);
        } else {
            assert_eq!(next, Err(UNCERTAIN));
            assert_eq!(s.target.calls.get(), 1);
        }
    }
}

#[test]
fn background_input_elsewhere_is_allowed_but_takeover_blocks_the_old_action() {
    let mut s = session(Mode::Background, false);
    s.target.unfocused.set(true);
    s.observe(false).unwrap();
    s.target.input.set(true);
    s.act(1, Some(1), Action::Press {}).unwrap();
    s.target.unfocused.set(false);
    s.target.input.set(false);
    assert_eq!(s.act(2, Some(1), Action::Press {}), Err(INTERRUPTED));
    assert_eq!(s.observe(false).unwrap()["focused"], true);
    assert_eq!(s.act(3, None, Action::Focus {}), Err(DENIED));
    s.target.unfocused.set(true);
    s.observe(false).unwrap();
    s.act(4, Some(1), Action::Press {}).unwrap();
    assert_eq!(s.target.calls.get(), 2);
}

#[test]
fn foreground_focus_is_explicit_and_yields_to_user_input() {
    let mut s = session(Mode::Foreground, false);
    s.target.unfocused.set(true);
    s.observe(false).unwrap();
    s.target.input.set(true);
    assert_eq!(s.act(1, None, Action::Focus {}), Err(INTERRUPTED));
    assert_eq!(s.target.calls.get(), 0);
    s.observe(false).unwrap();
    assert_eq!(s.act(2, None, Action::Focus {}).unwrap()["focused"], true);
    assert_eq!(s.act(2, None, Action::Key { key: Key::Tab }), Err(STALE));
    s.act(3, None, Action::Key { key: Key::Tab }).unwrap();
    assert_eq!(s.target.calls.get(), 2);
}

#[test]
fn capture_interruption_and_off_display_frames_never_allow_stale_clicks() {
    let mut s = session(Mode::Foreground, true);
    let click = || Action::Click { x: 1, y: 2 };
    s.observe(true).unwrap();
    s.target.input_on_capture = true;
    assert_eq!(s.act(1, None, click()), Err(INTERRUPTED));
    s.observe(true).unwrap();
    s.target.input_on_capture = false;
    assert_eq!(s.act(2, None, click()), Err(INTERRUPTED));
    s.observe(true).unwrap();
    s.target.no_frame.set(true);
    assert_eq!(s.act(3, None, click()), Err(NO_FRAME));
    let view = s.observe(true).unwrap();
    assert_eq!(view["screenshotError"], NO_FRAME);
    assert!(view.get("image").is_none() && view.get("width").is_none());
    assert_eq!(view["nodes"][0]["label"], "Test");
    s.target.no_frame.set(false);
    assert_eq!(s.act(4, None, click()), Err(NO_FRAME));
    s.observe(true).unwrap();
    s.act(5, None, click()).unwrap();
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn input_during_dispatch_cannot_confirm_or_replay_an_action() {
    let mut s = session(Mode::Foreground, false);
    s.observe(false).unwrap();
    s.target.input_on_dispatch = true;
    let reply = s.act(1, Some(1), Action::Press {}).unwrap();
    assert!(reply["outcome"].as_str().unwrap().contains("Unconfirmed"));
    s.observe(false).unwrap();
    assert_eq!(s.act(3, Some(1), Action::Press {}), Err(UNCERTAIN));
    assert_eq!(s.target.calls.get(), 1);
}
#[test]
fn modes_and_bounds() {
    for mode in [Mode::Observe, Mode::Background, Mode::Foreground] {
        let mut s = session(mode, true);
        s.observe(false).unwrap();
        assert!(s.act(1, None, Action::Click { x: 9, y: 9 }).is_err());
        s.observe(true).unwrap();
        assert!(s.act(2, None, Action::Click { x: 10, y: 9 }).is_err());
        s.observe(true).unwrap();
        assert!(s
            .act(
                3,
                None,
                Action::Drag {
                    x: 0,
                    y: 0,
                    end_x: 10,
                    end_y: 0
                }
            )
            .is_err());
        s.observe(true).unwrap();
        assert_eq!(
            s.act(4, None, Action::Click { x: 9, y: 9 }).is_ok(),
            mode == Mode::Foreground
        );
        if mode == Mode::Observe {
            assert!(s.act(4, Some(1), Action::Press {}).is_err())
        }
    }
}
#[test]
fn a_relabelled_target_outside_the_preview_invalidates_a_pending_press() {
    let mut s = session(Mode::Background, false);
    let prefix = "界".repeat(160);
    s.target.control_title = Some(format!("{prefix}old"));
    let view = s.observe(false).unwrap();
    assert_eq!(view["nodes"][0]["label"], prefix);
    assert!(!view.to_string().contains("old"));
    s.target.control_title = Some(format!("{prefix}new"));
    assert_eq!(s.act(1, Some(1), Action::Press {}), Err(STALE));
    assert_eq!(s.target.calls.get(), 0);
    s.observe(false).unwrap();
    s.act(2, Some(1), Action::Press {}).unwrap();
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn a_clock_tick_and_repaint_cannot_confirm_a_noop_press() {
    let mut s = session(Mode::Foreground, true);
    s.target.clock = true;
    s.target.unchanged.set(true);
    s.target.redraw_frame_on_dispatch = true;
    s.observe(true).unwrap();
    let view = s.act(1, Some(1), Action::Press {}).unwrap();
    assert_eq!(view["nodes"][1]["value"], "1");
    assert_eq!(view["image"], "image1");
    assert_eq!(view["status"], "unconfirmed");
    assert_eq!(s.observe(false).unwrap()["status"], "unconfirmed");
    assert_eq!(s.act(3, Some(1), Action::Press {}), Err(UNCERTAIN));
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn verification_distinguishes_passive_changes_other_buttons_and_navigation() {
    let target = Fake {
        clock: true,
        ..Default::default()
    };
    let before = target.read().unwrap();
    target.calls.set(1);
    let mut after = target.read().unwrap();
    let effect =
        |tree: &Tree<bool>, reference| Session::<Fake>::visible_effect(&before, tree, reference);
    assert!(!effect(&after, None));
    after.push(
        true,
        0,
        "AXButton".into(),
        "Results".into(),
        None,
        Some(vec!["press"]),
    );
    assert!(!effect(&after, Some(1)));
    // A search submitted with Enter can change a separate results control.
    assert!(effect(&after, None));
    after.push(
        true,
        0,
        "AXSheet".into(),
        "Details".into(),
        None,
        Some(vec![]),
    );
    assert!(effect(&after, Some(1)));
    after.truncated = true;
    assert!(!effect(&after, Some(1)));
    assert!(!Session::<Fake>::visible_effect(&after, &before, Some(1)));
    assert!(!Session::<Fake>::visible_effect(&after, &before, None));
    after.entries[0].0.value = "changed".into();
    assert!(effect(&after, Some(1)));
}

#[test]
fn renumbering_the_same_focused_control_is_not_a_tab_effect() {
    let target = Fake::default();
    target.keyboard_focus.set(Some(false));
    let before = target.read().unwrap();
    let mut after = Tree::new(before.bounds);
    after.push(
        true,
        0,
        "AXStaticText".into(),
        "Clock".into(),
        None,
        Some(vec![]),
    );
    after.push(
        false,
        0,
        "button".into(),
        "Test".into(),
        "false".to_string(),
        Some(vec!["press", "set_value"]),
    );
    after.locate_focus(|element| !*element);
    assert_ne!(before.focused_ref, after.focused_ref);
    assert!(!Session::<Fake>::focus_moved(&before, &after));
    assert!(!Session::<Fake>::visible_effect(&before, &after, None));
}

#[test]
fn delayed_press_returns_the_updated_controls_and_allows_the_next_step_once() {
    let mut s = session(Mode::Background, true);
    // The clock changes on the first poll, the actual button on the third.
    s.target.clock = true;
    s.target.unfocused.set(true);
    s.observe(true).unwrap();
    s.target.delayed_reads.set(3);
    let view = s.act(1, Some(1), Action::Press {}).unwrap();
    assert_eq!(view["nodes"][0]["value"], "true");
    assert_eq!(view["focused"], false);
    assert_eq!(view["snapshotId"], 2);
    assert_eq!(s.target.captures.get(), 2);
    assert_eq!(s.target.calls.get(), 1);
    assert_eq!(s.act(1, Some(1), Action::Press {}), Err(STALE));
    let fresh = s.observe(false).unwrap();
    s.act(
        fresh["snapshotId"].as_u64().unwrap(),
        Some(1),
        Action::SetValue {
            text: "false".into(),
        },
    )
    .unwrap();
    assert_eq!(s.target.calls.get(), 2);
}

#[test]
fn user_input_during_delayed_verification_cannot_unlock_control() {
    let mut s = session(Mode::Foreground, false);
    s.observe(false).unwrap();
    s.target.delayed_reads.set(2);
    s.target.interrupt_on_change = true;
    let view = s.act(1, Some(1), Action::Press {}).unwrap();
    assert_eq!(view["nodes"][0]["value"], "true");
    assert_eq!(view["status"], "unconfirmed");
    let fresh = s.observe(false).unwrap();
    assert_eq!(fresh["status"], "unconfirmed");
    assert_eq!(s.act(3, Some(1), Action::Press {}), Err(UNCERTAIN));
    assert_eq!(s.target.calls.get(), 1);
}

#[test]
fn opening_a_protected_page_waits_for_local_resume_and_never_replays_the_press() {
    let mut s = session(Mode::Background, true);
    s.observe(true).unwrap();
    s.target.delayed_reads.set(2);
    s.target.sensitive_on_change = true;
    let mut engine = Engine {
        session: Some(s),
        ..Engine::default()
    };
    let press = |snapshot| Request::Act {
        snapshot,
        reference: Some(1),
        input: Action::Press {},
    };
    let pause = response(engine.run(press(1)));
    assert_eq!(pause["fatal"], false);
    assert_eq!(pause["pause"], "sensitive");
    assert_eq!(pause["actionSent"], true);
    assert!(pause.get("result").is_none());
    let s = engine.session.as_ref().unwrap();
    assert_eq!(s.target.captures.get(), 1);
    assert!(s.previous.is_none());
    assert_eq!(s.target.calls.get(), 1);
    s.target.secret.set(false);
    assert_eq!(engine.run(press(1)), Err(DENIED));
    assert_eq!(
        engine.run(Request::Observe { screenshot: true }),
        Err(DENIED)
    );
    let fresh = engine.run(Request::Resume {}).unwrap();
    assert_eq!(fresh["snapshotId"], 2);
    assert!(fresh.get("image").is_none());
    assert!(fresh.get("status").is_none());
    assert_eq!(engine.run(press(1)), Err(STALE));
    assert_eq!(engine.session.as_ref().unwrap().target.calls.get(), 1);
    engine.run(press(2)).unwrap();
    assert_eq!(engine.session.as_ref().unwrap().target.calls.get(), 2);
}

#[test]
fn a_private_prompt_cannot_confirm_an_interrupted_press_or_unverified_edit() {
    for (interrupt, input) in [
        (true, Action::Press {}),
        (
            false,
            Action::SetValue {
                text: "true".into(),
            },
        ),
    ] {
        let mut s = session(Mode::Foreground, true);
        s.observe(true).unwrap();
        s.target.delayed_reads.set(1);
        s.target.interrupt_on_change = interrupt;
        s.target.sensitive_on_change = true;
        let mut e = Engine {
            session: Some(s),
            ..Engine::default()
        };
        let action = Request::Act {
            snapshot: 1,
            reference: Some(1),
            input,
        };
        assert_eq!(e.run(action), Err(UNCERTAIN));
        assert!(!e.suspended);
        assert_eq!(e.run(Request::Resume {}), Err(DENIED));
        let s = e.session.as_ref().unwrap();
        assert_eq!(s.target.captures.get(), 1);
        assert_eq!(s.target.calls.get(), 1);
        assert!(s.uncertain);
    }
}

#[test]
fn no_retry_after_ambiguous_outcome() {
    let mut s = session(Mode::Foreground, false);
    s.target.unchanged.set(true);
    s.observe(false).unwrap();
    let reply = s.act(1, Some(1), Action::Press {}).unwrap();
    assert!(reply["outcome"].as_str().unwrap().contains("Unconfirmed"));
    s.target.changed.set(true);
    let fresh = s.observe(false).unwrap();
    assert_eq!(fresh["status"], "unconfirmed");
    assert_eq!(s.act(3, Some(1), Action::Press {}), Err(UNCERTAIN));
    assert_eq!(s.target.calls.get(), 1);
}
#[test]
fn reject_invalid_inputs() {
    for bad in [
        r#"{"op":"observe","pid":123}"#,
        r#"{"op":"act","snapshotId":1,"input":{"action":"key","key":"return"}}"#,
        r#"{"op":"act","snapshotId":0,"input":{"action":"press","text":"oops"}}"#,
        r#"{"op":"act","snapshotId":1,"input":{"action":"click","x":-1,"y":0}}"#,
    ] {
        assert!(serde_json::from_str::<Request>(bad).is_err())
    }
    let mut s = session(Mode::Foreground, false);
    s.observe(false).unwrap();
    assert!(s
        .act(
            1,
            Some(1),
            Action::SetValue {
                text: "bad\ninput".into()
            }
        )
        .is_err());
    assert_eq!(s.target.calls.get(), 0);
}
#[test]
fn png_dimensions_and_pointer_mapping_agree_even_when_rounding_or_unscaled() {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    for (w, h, width, height) in [
        (1, 1, 1, 1),
        (1280, 8, 1280, 8),
        (1281, 3, 1280, 2),
        (721, 1440, 640, 1280),
        (1, 8192, 1, 1280),
    ] {
        let b = Bounds {
            x: -1920,
            y: -290,
            w,
            h,
        };
        let png = pixels::encode(b, &vec![0; (4 * w * h) as usize], (4 * w) as usize).unwrap();
        let image = image::load_from_memory(&STANDARD.decode(png).unwrap()).unwrap();
        assert_eq!((image.width(), image.height()), (width, height));
        assert_eq!(pixels::size(b), (width, height));
        for (x, y) in [(0, 0), (width / 2, height / 2), (width - 1, height - 1)] {
            let (wx, wy) = pixels::window_point(b, x, y).unwrap();
            assert!(wx < w && wy < h);
            if (width, height) == (w, h) {
                assert_eq!((wx, wy), (x, y));
            }
        }
        for (x, y) in [(width, 0), (0, height), (u32::MAX, u32::MAX)] {
            assert_eq!(pixels::window_point(b, x, y), Err(DENIED));
        }
    }
}

#[test]
fn window_pixels() {
    let b = Bounds {
        x: 0,
        y: 0,
        w: 2,
        h: 1,
    };
    assert!(pixels::encode(b, &[1, 2, 3], 8).is_err());
    assert!(pixels::encode(b, &[0; 8], usize::MAX).is_err());
    assert!(pixels::encode(b, &[0; 8], 8)
        .unwrap()
        .starts_with("iVBORw0KGgo"));
}
#[test]
fn identical_windows_stay_isolated_during_action_and_focus_loss() {
    let mut e = Engine::<Fake>::default();
    e.run(Request::List { bundle_id: None }).unwrap();
    let first = e.choices[0].calls.clone();
    let second = e.choices[1].calls.clone();
    e.run(Request::Grant {
        index: 1,
        mode: Mode::Foreground,
        screenshots: false,
    })
    .unwrap();
    e.run(Request::Observe { screenshot: false }).unwrap();
    let act = |snapshot| Request::Act {
        snapshot,
        reference: Some(1),
        input: Action::Press {},
    };
    e.run(act(1)).unwrap();
    e.session.as_ref().unwrap().target.input.set(true);
    assert!(e.run(act(2)).is_err());
    assert_eq!(first.get(), 0);
    assert_eq!(second.get(), 1);
}

#[test]
fn visual_action_needs_a_matching_frame_even_when_accessibility_is_unchanged() {
    let mut s = session(Mode::Foreground, true);
    s.observe(true).unwrap();
    s.target.frame.set(2);
    assert_eq!(s.act(1, None, Action::Click { x: 1, y: 1 }), Err(STALE));
    assert_eq!(s.target.calls.get(), 0);
}

#[test]
fn scoped_picker_never_reuses_stale_choices_or_falls_back_to_unfiltered_windows() {
    let mut e = Engine::<Fake>::default();
    let request = |id: &str| serde_json::from_value(json!({"op":"list","bundleId":id})).unwrap();
    let unfiltered = serde_json::from_str(r#"{"op":"list"}"#).unwrap();
    assert_eq!(
        e.run(unfiltered).unwrap()["windows"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let result = e.run(request("com.apple.Safari")).unwrap();
    assert_eq!(result["appNames"], json!(["Safari"]));
    assert_eq!(e.choices.len(), 1);
    assert_eq!(
        e.run(request("test.no-window")).unwrap()["windows"],
        json!([])
    );
    assert!(e.choices.is_empty());
    e.run(request("com.apple.Safari")).unwrap();
    assert_eq!(e.run(request("unknown")), Err(DENIED));
    assert!(e.choices.is_empty());
    assert!(serde_json::from_str::<Request>(r#"{"op":"list","pid":1}"#).is_err());
}

#[test]
fn a_page_title_cannot_hide_a_shareable_window() {
    let mut e = Engine::<Fake>::default();
    let result = e
        .run(Request::List {
            bundle_id: Some("test.help".into()),
        })
        .unwrap();
    assert_eq!(result["appNames"], json!(["Safari"]));
}

#[test]
fn only_the_app_identity_can_exclude_a_window_from_the_picker() {
    for app in [
        "com.apple.Safari",
        "Google Chrome",
        "Firefox",
        "msedge",
        "Brave Browser",
        "System Settings",
        "com.apple.systempreferences",
        "Keychain Documentation",
        "Bitwarden Help",
    ] {
        assert!(!blocked(app), "{app}");
    }
    for app in [
        "com.cuppet.desktop",
        "1Password",
        "Keychain Access",
        "com.apple.keychainaccess",
        "SecurityAgent",
    ] {
        assert!(blocked(app), "{app}");
    }
    let mut e = Engine::<Fake>::default();
    let result = e.run(Request::List { bundle_id: None }).unwrap();
    assert_eq!(result["windows"].as_array().unwrap().len(), 2);
    assert_eq!(result["appNames"], json!(["Safari", "Safari"]));
    assert!(result["windows"][1]
        .as_str()
        .unwrap()
        .contains("Cuppet demo"));
}
