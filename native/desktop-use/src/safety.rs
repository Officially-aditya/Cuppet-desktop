//! Distinguish private input and prompts from ordinary text and individual
//! controls. A mailbox can contain both a Delete button and a safe search box.

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub(super) enum Exposure {
    Normal,
    Action,
    Redact,
    Screen,
}

fn normalized(s: &str) -> String {
    let mut result = String::new();
    let mut separator = false;
    for c in s.chars() {
        if matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        {
            continue;
        }
        if c.is_alphanumeric() {
            if separator {
                result.push(' ');
                separator = false;
            }
            result.push(c.to_ascii_lowercase());
        } else {
            separator = !result.is_empty();
        }
    }
    result
}

fn phrase(s: &str, words: &str) -> bool {
    s.match_indices(words).any(|(i, _)| {
        (i == 0 || s[..i].ends_with(' '))
            && (i + words.len() == s.len() || s[i + words.len()..].starts_with(' '))
    })
}

fn private(s: &str) -> bool {
    [
        "password",
        "securetext",
        "passcode",
        "credential",
        "credit card",
        "card number",
        "security code",
        "verification code",
        "private key",
        "recovery phrase",
    ]
    .iter()
    .any(|term| s.contains(term))
        || phrase(s, "one time")
        || s.split_whitespace()
            .any(|word| matches!(word, "otp" | "cvv" | "cvc"))
}

// Match whole words so "application confirmation" and "Deleted Items"
// don't behave like the Confirm and Delete commands.
fn command(s: &str) -> bool {
    s.split_whitespace().any(|word| {
        matches!(
            word,
            "delete" | "confirm" | "purchase" | "authorize" | "payment"
        )
    }) || [
        "sign in",
        "send money",
        "pay now",
        "place order",
        "allow access",
    ]
    .iter()
    .any(|words| phrase(s, words))
}

pub(super) fn sensitive(s: &str) -> bool {
    let s = normalized(s);
    protected_role(&s) || command(&s)
}

fn protected_role(role: &str) -> bool {
    private(role) || role.ends_with("dialog") || role == "axsheet"
}

pub(super) fn classify(role: &str, label: &str, value: &str, actions: &[&str]) -> Exposure {
    let role = normalized(role);
    if protected_role(&role) {
        return Exposure::Screen;
    }
    let label = normalized(label);
    let value = normalized(value);
    let input = actions.contains(&"set_value")
        || matches!(
            role.as_str(),
            "axtextfield"
                | "axtextarea"
                | "axcombobox"
                | "edit"
                | "entry"
                | "text box"
                | "combo box"
        );
    let page = matches!(
        role.as_str(),
        "axwindow" | "axwebarea" | "document" | "document web" | "frame" | "window"
    );
    if private(&label) || private(&value) {
        return if input || page {
            Exposure::Screen
        } else {
            Exposure::Redact
        };
    }
    if command(&label) || (!input && command(&value)) {
        if input || (page && (label.starts_with("sign in") || label.starts_with("authorize"))) {
            return Exposure::Screen;
        }
        if !page {
            return Exposure::Action;
        }
    }
    Exposure::Normal
}
