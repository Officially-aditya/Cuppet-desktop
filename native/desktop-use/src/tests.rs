use super::*;
use std::cell::Cell;

#[derive(Default)]
struct Fake {
    changed: Cell<bool>,
    lost: Cell<bool>,
    lose_access_on_capture: bool,
    replaced: Cell<bool>,
    secret: Cell<bool>,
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
            "test.no-window" => Ok(vec![]),
            _ => Err(DENIED),
        }
    }
    fn title(&self) -> String {
        "Safari · Cuppet demo (40, 40) · com.apple.Safari".into()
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
            w: 10,
            h: 10,
        });
        t.push(
            self.replaced.get(),
            0,
            "button".into(),
            if self.secret.get() {
                "Password"
            } else if self.redraw_while_waiting && self.calls.get() > 0 {
                "Loading"
            } else {
                "Test"
            }
            .into(),
            self.changed.get().to_string(),
            Some(vec!["press", "set_value"]),
        );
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
fn delayed_press_returns_the_updated_controls_and_allows_the_next_step_once() {
    let mut s = session(Mode::Background, true);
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
fn delayed_sensitive_controls_block_the_frame_and_any_followup_action() {
    let mut s = session(Mode::Background, true);
    s.observe(true).unwrap();
    s.target.delayed_reads.set(2);
    s.target.sensitive_on_change = true;
    assert_eq!(s.act(1, Some(1), Action::Press {}), Err(UNCERTAIN));
    assert_eq!(s.target.captures.get(), 1);
    assert!(s.previous.is_none());
    assert_eq!(s.act(1, Some(1), Action::Press {}), Err(UNCERTAIN));
    assert_eq!(s.target.calls.get(), 1);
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
fn browsers_are_eligible_but_sensitive_apps_are_not() {
    for app in [
        "com.apple.Safari",
        "Google Chrome",
        "Firefox",
        "msedge",
        "Brave Browser",
    ] {
        assert!(!blocked(app), "{app}");
    }
    for app in [
        "com.cuppet.desktop",
        "1Password",
        "Keychain Access",
        "System Settings",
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
