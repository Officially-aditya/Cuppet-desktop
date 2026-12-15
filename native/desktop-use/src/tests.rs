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
    calls: std::rc::Rc<Cell<usize>>,
    frame: Cell<u8>,
    unchanged: Cell<bool>,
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
    fn perform(&self, _: Option<&bool>, _: &Action, _: Bounds, _: Mode) -> Result<()> {
        self.calls.set(self.calls.get() + 1);
        if !self.unchanged.get() {
            self.changed.set(!self.changed.get())
        }
        Ok(())
    }
    fn guard(&self, mode: Mode) -> Result<()> {
        if self.lost.get() || (mode == Mode::Foreground && self.input.get()) {
            Err(LOST)
        } else {
            Ok(())
        }
    }
    fn capture(&self, _: Bounds) -> Result<String> {
        if self.lose_access_on_capture {
            self.lost.set(true);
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
fn stop_and_takeover() {
    for i in 0..4 {
        let mut s = session(Mode::Foreground, false);
        s.observe(false).unwrap();
        match i {
            0 => s.target.lost.set(true),
            1 => s.target.input.set(true),
            2 => s.started -= Duration::from_secs(601),
            _ => s.target.secret.set(true),
        }
        assert!(s.act(1, Some(1), Action::Press {}).is_err());
        assert!(s.observe(false).is_err());
        assert_eq!(s.target.calls.get(), 0)
    }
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
fn no_retry_after_ambiguous_outcome() {
    let mut s = session(Mode::Foreground, false);
    s.target.unchanged.set(true);
    s.observe(false).unwrap();
    let reply = s.act(1, Some(1), Action::Press {}).unwrap();
    assert!(reply["outcome"].as_str().unwrap().contains("Unconfirmed"));
    s.observe(false).unwrap();
    assert!(s.act(3, Some(1), Action::Press {}).is_err());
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
