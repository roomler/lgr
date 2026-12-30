//! The shell's object while its till sells (FR-20 B59, #1290): what the installer of the per-machine build looks for
//! before it changes anything. Only on that build: the per-user one installs by itself, in a turn.
//!
//! The other half, the shell's answer to an installer that asks, is `outside.rs`.

#[path = "../../installer/src/ask.rs"]
pub mod ask;
#[path = "../../installer/src/in_use.rs"]
pub mod in_use;

use std::sync::atomic::{AtomicBool, Ordering};

/// The hub's last word (`desktop:sells`). It stands while the link is down: a till whose server is gone may still be
/// in the middle of a sale, and the hub says it anew at each connection.
static HUB_SAYS: AtomicBool = AtomicBool::new(false);

pub fn hub_says(sells: bool) {
    HUB_SAYS.store(sells, Ordering::SeqCst);
}

/// Whether this shell asks the hub to be told (`sells` in `desktop:auth`): Windows, installed for the whole machine.
pub fn wanted() -> bool {
    cfg!(windows) && !crate::update::detect_install_kind_here().may_self_install()
}

/// No sale is under way, as far as this shell knows: what the object says, at one look.
#[cfg(windows)]
pub fn quiet(bridge: &crate::bridge::BridgeState) -> bool {
    let long_ago = bridge.secs_since_last_command().is_none_or(|s| s.max(0) as u64 >= ask::AFTER_COMMAND.as_secs());
    long_ago && !bridge.is_busy() && !HUB_SAYS.load(Ordering::SeqCst)
}

/// The `desktop:auth` of a shell. ⚠ `sells` only when it is wanted: a hub sends nothing unasked, and an older one
/// ignores it.
pub fn auth(token: &str, wanted: bool) -> serde_json::Value {
    let mut auth = serde_json::json!({ "type": "desktop:auth", "token": token });
    if wanted {
        auth["sells"] = true.into();
    }
    auth
}

/// Holds the object from now on, whenever it is due. Once a process.
#[cfg(windows)]
pub fn keep(bridge: std::sync::Arc<crate::bridge::BridgeState>, warn: impl Fn(&str) + Send + 'static) {
    use std::time::{Duration, Instant};
    static ONCE: std::sync::Once = std::sync::Once::new();
    if !wanted() {
        return;
    }
    ONCE.call_once(|| {
        std::thread::spawn(move || {
            let (began, mut hold, mut held, mut said) = (Instant::now(), ask::Hold::default(), None, false);
            loop {
                let since = bridge.secs_since_last_command().map(|s| Duration::from_secs(s.max(0) as u64));
                if !hold.look(began.elapsed(), HUB_SAYS.load(Ordering::SeqCst), bridge.is_busy(), since) {
                    held = None;
                } else if held.is_none() {
                    held = ask::windows::Selling::hold().inspect_err(|e| {
                        if !std::mem::replace(&mut said, true) {
                            warn(&format!("an installer cannot be told that this till sells: {e}"));
                        }
                    }).ok();
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        });
    });
}
#[cfg(not(windows))]
pub fn keep(_: std::sync::Arc<crate::bridge::BridgeState>, _: impl Fn(&str) + Send + 'static) {}

#[cfg(test)]
mod tests {
    #[test]
    fn the_hub_is_asked_only_by_a_shell_that_wants_it() {
        assert_eq!(super::auth("t", true), serde_json::json!({ "type": "desktop:auth", "token": "t", "sells": true }));
        assert_eq!(super::auth("t", false), serde_json::json!({ "type": "desktop:auth", "token": "t" }));
    }
}
