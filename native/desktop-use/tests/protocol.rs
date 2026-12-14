use std::io::Write;
use std::process::{Command, Stdio};
fn run(input: &[u8]) -> Vec<serde_json::Value> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_cuppet-desktop-use"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect()
}
#[test]
fn probe_only_no_permissions_or_window_enumeration() {
    let replies = run(b"{\"op\":\"status\"}\n{\"op\":\"observe\"}\n{\"op\":\"status\"}\n");
    assert_eq!(replies.len(), 2);
    assert!(replies[0]["result"]["accessibility"].is_boolean());
    assert!(replies[0]["result"]["screen"].is_boolean());
    assert_eq!(replies[1]["fatal"], true);
}
#[test]
fn invalid_frame_exits_without_echoing_content() {
    let replies =
        run(b"{\"op\":\"grant\",\"index\":0,\"mode\":\"foreground\",\"screenshots\":true}\n");
    assert_eq!(replies[0]["ok"], false);
    assert!(run(&[b'a'; 16385]).is_empty());
    assert!(run(b"{\"op\":\"status\"}").is_empty());
    let replies = run(b"{\"op\":\"status\",\"text\":\"SENSITIVE_TEST\"}\n");
    assert_eq!(replies[0]["fatal"], true);
    assert!(!replies[0].to_string().contains("SENSITIVE_TEST"));
}
