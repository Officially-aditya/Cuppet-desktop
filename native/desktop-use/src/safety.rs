//! Window titles and command names do not grant or revoke access.

// Electron main supplies its own process ID when it spawns the helper.
// This is never a target selector in a provider or renderer request.
pub(super) fn owner_pid() -> Option<u32> {
    std::env::var("CUPPET_DESKTOP_OWNER_PID").ok()?.parse().ok()
}

// Check application identities, never document names or tab titles.
pub(super) fn blocked(application: &str) -> bool {
    matches!(
        application.trim().to_ascii_lowercase().as_str(),
        "cuppet"
            | "com.cuppet.desktop"
            | "keychain access"
            | "com.apple.keychainaccess"
            | "passwords"
            | "com.apple.passwords"
            | "1password"
            | "com.1password.1password"
            | "bitwarden"
            | "com.bitwarden.desktop"
            | "keepass"
            | "keepassxc"
            | "org.keepassxc.keepassxc"
            | "windows security"
            | "credentialuibroker"
            | "loginwindow"
            | "com.apple.loginwindow"
            | "securityagent"
            | "com.apple.securityagent"
            | "polkit"
            | "pinentry"
            | "pinentry-mac"
            | "pinentry-qt"
            | "pinentry-gtk-2"
    )
}

pub(super) fn protected_role(role: &str) -> bool {
    matches!(
        role,
        "AXSecureTextField" | "AXSystemDialog" | "password text"
    )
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

// Some apps expose verification codes and other secrets as ordinary edits.
// Match a field name, never a query, page title or command caption.
pub(super) fn credential_input(role: &str, label: &str, editable: bool) -> bool {
    if !editable
        && !matches!(
            role,
            "AXTextField" | "AXTextArea" | "edit" | "entry" | "text box"
        )
    {
        return false;
    }
    credential_label(label)
}

fn credential_label(label: &str) -> bool {
    let label = normalized(label);
    let field = label.strip_prefix("enter ").unwrap_or(&label);
    let field = field.strip_prefix("your ").unwrap_or(field);
    matches!(
        field,
        "password"
            | "current password"
            | "new password"
            | "confirm password"
            | "passcode"
            | "one time password"
            | "one time code"
            | "one time passcode"
            | "otp"
            | "verification code"
            | "security code"
            | "cvv"
            | "cvc"
            | "credit card number"
            | "card number"
            | "recovery phrase"
            | "private key"
    )
}

// Hide literal credentials in mail previews without hiding password help,
// payment receipts or search results simply for mentioning those topics.
pub(super) struct Preview {
    pub restricted: bool,
    pub code_caption: bool,
}

pub(super) fn preview(role: &str, label: &str, value: &str) -> Preview {
    // A labelled group may expose the code only in a descendant. Other
    // providers split the caption and the code across label and value.
    let split =
        (!value.is_empty() && value != label) || matches!(role, "AXGroup" | "group" | "grouping");
    let mut preview = Preview {
        restricted: (split && credential_label(label))
            || inline_secret(label)
            || inline_secret(value),
        code_caption: false,
    };
    // Some platforms report the caption as the label and the digits as
    // the value. Check both together before shortening either for display.
    let mut text = normalized(label);
    if !value.is_empty() && value != label {
        text.push(' ');
        text.push_str(&normalized(value));
    }
    for name in CODE_NAMES {
        for (start, _) in text.match_indices(name) {
            let left = &text[..start];
            let right = &text[start + name.len()..];
            if (!left.is_empty() && !left.ends_with(' '))
                || (!right.is_empty() && !right.starts_with(' '))
            {
                continue;
            }
            preview.code_caption = true;
            if nearby_digits(left.split_whitespace().rev())
                || nearby_digits(right.split_whitespace())
            {
                preview.restricted = true;
                return preview;
            }
        }
    }
    preview
}

fn inline_secret(text: &str) -> bool {
    text.contains("-----BEGIN PRIVATE KEY-----")
        || text
            .split_once([':', '='])
            .is_some_and(|(field, value)| !value.trim().is_empty() && credential_label(field))
}

const CODE_NAMES: &[&str] = &[
    "otp",
    "passcode",
    "one time code",
    "one time password",
    "verification code",
    "security code",
    "cvv",
    "cvc",
];

// Allow a short intervening service name and either word order. A run
// can be split by spaces or punctuation and use non-ASCII digits.
fn nearby_digits<'a>(words: impl Iterator<Item = &'a str>) -> bool {
    let mut digits = 0;
    for word in words.take(10) {
        if word.chars().all(char::is_numeric) {
            digits += word.chars().count();
            if digits >= 3 {
                return true;
            }
        } else {
            digits = 0;
        }
    }
    false
}

// A sibling may contain an entire code, a chunk, or just one digit.
pub(super) fn numeric_fragment(label: &str, value: &str) -> bool {
    let numeric = |s: &str| s.chars().any(char::is_numeric) && !s.chars().any(char::is_alphabetic);
    // Named checkboxes and switches often expose their state as 0 or 1.
    numeric(label)
        || (numeric(value)
            && (label.is_empty() || value.chars().filter(|c| c.is_numeric()).count() >= 3))
}
