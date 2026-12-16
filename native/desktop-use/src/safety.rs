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
pub(super) fn private_preview(role: &str, label: &str, value: &str) -> bool {
    // A labelled group may expose the code only in a descendant. Other
    // providers split the caption and the code across label and value.
    let split =
        (!value.is_empty() && value != label) || matches!(role, "AXGroup" | "group" | "grouping");
    (split && credential_label(label)) || inline_secret(label) || inline_secret(value)
}

fn inline_secret(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    if text.contains("-----BEGIN PRIVATE KEY-----")
        || text
            .split_once([':', '='])
            .is_some_and(|(field, value)| !value.trim().is_empty() && credential_label(field))
    {
        return true;
    }
    let s = normalized(text);
    [
        "otp",
        "passcode",
        "one time code",
        "one time password",
        "verification code",
        "security code",
        "cvv",
        "cvc",
    ]
    .iter()
    .any(|name| {
        s.match_indices(name).any(|(i, _)| {
            if i > 0 && !s[..i].ends_with(' ') {
                return false;
            }
            let Some(rest) = s[i + name.len()..].strip_prefix(' ') else {
                return false;
            };
            let value = rest.strip_prefix("is ").unwrap_or(rest);
            value.split_whitespace().next().is_some_and(|word| {
                (3..=10).contains(&word.len()) && word.bytes().all(|b| b.is_ascii_digit())
            })
        })
    })
}
