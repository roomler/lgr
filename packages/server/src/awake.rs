//! A Mac that is a shop's server does not go to sleep (FR-20.148, B27): with macOS's own settings a desktop
//! Mac nobody touches does, and the tills lose their server.
//!
//! - **The service holds a power assertion** while it runs ([`hold`]), of the kind `caffeinate -i` holds. It
//!   changes no setting and ends with the process, however that ends: a removal has nothing to undo.
//! - What it cannot do is a person's: a lid that is closed and "Sleep" in the Apple menu still put the Mac to
//!   sleep, FileVault holds every start until a password is typed, and a power cut leaves the Mac off unless
//!   its setting says otherwise. `lgr-server status` says what this Mac answers of them ([`Power::look`]).
//! - `status` asks the system and never the supervisor: an assertion is held when macOS lists it.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

/// The assertion's name, by which `pmset -g assertions` shows it.
const NAME: &str = "LGR Server: the tills need this Mac";

/// What a Mac says of itself. `None`: it does not say.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Power {
    pub kept_awake: Option<bool>,
    /// It has a battery and a lid.
    pub portable: Option<bool>,
    /// "Start up automatically after a power failure".
    pub starts_after_power_cut: Option<bool>,
    pub file_vault: Option<bool>,
}

impl Power {
    /// `ask`: what a program prints, `None` when it cannot be asked. None of them needs root.
    pub fn look(ask: &dyn Fn(&str, &[&str]) -> Option<String>) -> Power {
        let pmset = |of: &[&str]| ask("/usr/bin/pmset", of);
        Power {
            kept_awake: pmset(&["-g", "assertions"]).map(|said| said.lines().any(|l| l.contains("PreventUserIdleSystemSleep") && l.contains(NAME))),
            portable: pmset(&["-g", "batt"]).map(|said| said.contains("InternalBattery")),
            starts_after_power_cut: pmset(&["-g"]).and_then(|said| {
                said.lines().find_map(|l| match l.split_whitespace().collect::<Vec<_>>()[..] {
                    ["autorestart", on, ..] => Some(on == "1"),
                    _ => None,
                })
            }),
            file_vault: ask("/usr/bin/fdesetup", &["status"]).and_then(|said| match (said.contains("FileVault is On"), said.contains("FileVault is Off")) {
                (true, false) => Some(true),
                (false, true) => Some(false),
                _ => None,
            }),
        }
    }

    pub fn json(&self) -> serde_json::Value {
        serde_json::json!({ "keptAwake": self.kept_awake, "portable": self.portable, "startsAfterPowerCut": self.starts_after_power_cut, "fileVault": self.file_vault })
    }

    /// What `lgr-server status` prints of it, each with what a person does.
    pub fn lines(&self) -> Vec<String> {
        let lid = if self.portable == Some(true) { ". It still does when its lid is closed: leave it open" } else { "" };
        let awake = match self.kept_awake {
            Some(true) => format!("kept awake while the server runs{lid}"),
            Some(false) => format!("NOT kept awake: this Mac may go to sleep, and the tills then lose their server. Restart the service, or turn automatic sleep off in System Settings{lid}"),
            None => format!("macOS does not say whether this Mac is kept awake{lid}"),
        };
        let cut = match (self.starts_after_power_cut, self.portable) {
            (Some(true), _) => "it starts by itself when the power is back",
            (Some(false), _) => "it stays OFF after a power cut: turn on \"Start up automatically after a power failure\" in System Settings, Energy",
            (None, Some(true)) => "it runs on its battery in a power cut, and has to be turned on by hand once that is empty",
            (None, _) => "macOS does not say whether it starts by itself after a power cut",
        };
        let vault = match self.file_vault {
            Some(true) => "FileVault is ON: after every start of this Mac the server waits until a person types a password at its screen",
            Some(false) => "FileVault is off, so the server starts with the Mac",
            None => "macOS does not say whether FileVault is on, which holds the server back until a person types a password",
        };
        vec![format!("  this Mac {awake}"), format!("           {cut}"), format!("           {vault}")]
    }
}

/// [`Power::look`], of this Mac.
pub fn here() -> Power {
    Power::look(&|program, args| {
        let out = std::process::Command::new(program).args(args).output().ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
    })
}

#[cfg(target_os = "macos")]
pub use mac::hold;

#[cfg(target_os = "macos")]
mod mac {
    use super::NAME;
    use std::ffi::{c_char, c_void, CString};
    use std::ptr::null;

    const UTF8: u32 = 0x0800_0100;
    const ON: u32 = 255;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(allocator: *const c_void, text: *const c_char, encoding: u32) -> *const c_void;
        fn CFRelease(cf: *const c_void);
    }
    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPMAssertionCreateWithName(kind: *const c_void, level: u32, name: *const c_void, id: *mut u32) -> i32;
        fn IOPMAssertionRelease(id: u32) -> i32;
    }

    /// The assertion, until it goes or the process ends.
    pub struct Held(u32);
    impl Drop for Held {
        fn drop(&mut self) {
            // SAFETY: an id IOKit gave, released once.
            unsafe { IOPMAssertionRelease(self.0) };
        }
    }

    /// This Mac kept awake. A server that cannot have it runs all the same, and `status` says so.
    pub fn hold() -> Option<Held> {
        let [kind, name] = ["PreventUserIdleSystemSleep", NAME].map(|s| CString::new(s).expect("no NUL in it"));
        let mut id = 0u32;
        // SAFETY: both texts are NUL-terminated and live until the call is over; what is created is released once.
        let rc = unsafe {
            let made = [&kind, &name].map(|s| CFStringCreateWithCString(null(), s.as_ptr(), UTF8));
            let rc = if made.iter().any(|s| s.is_null()) { -1 } else { IOPMAssertionCreateWithName(made[0], ON, made[1], &mut id) };
            made.into_iter().filter(|s| !s.is_null()).for_each(|s| CFRelease(s));
            rc
        };
        if rc != 0 {
            tracing::warn!(rc, "macOS does not keep this Mac awake for the server: it may go to sleep");
            return None;
        }
        Some(Held(id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A Mac as its programs print it.
    fn mac(assertions: &'static str, settings: &'static str, battery: &'static str, vault: &'static str) -> Power {
        Power::look(&move |program, args| {
            Some(match (program, args) {
                ("/usr/bin/pmset", ["-g", "assertions"]) => assertions,
                ("/usr/bin/pmset", ["-g", "batt"]) => battery,
                ("/usr/bin/pmset", ["-g"]) => settings,
                ("/usr/bin/fdesetup", ["status"]) => vault,
                other => panic!("{other:?}"),
            }
            .to_string())
        })
    }

    const HELD: &str = "Assertion status system-wide:\n   PreventUserIdleSystemSleep     1\nListed by owning process:\n   pid 812(lgr-server): [0x0000a1] 00:05:01 PreventUserIdleSystemSleep named: \"LGR Server: the tills need this Mac\" \n";
    const NOT_HELD: &str = "Assertion status system-wide:\n   PreventUserIdleSystemSleep     1\nListed by owning process:\n   pid 96(coreaudiod): [0x0000a2] 00:05:01 PreventUserIdleSystemSleep named: \"audio\" \n";

    #[test]
    fn a_mac_that_is_set_up_for_a_server_asks_nothing_of_a_person() {
        let p = mac(HELD, "Currently in use:\n autorestart          1\n sleep                1 (sleep prevented by lgr-server)\n", "Now drawing from 'AC Power'\n", "FileVault is Off.\n");
        assert_eq!(p, Power { kept_awake: Some(true), portable: Some(false), starts_after_power_cut: Some(true), file_vault: Some(false) });
        let said = p.lines().join("\n");
        assert!(said.contains("kept awake while the server runs\n"), "{said}");
        for word in ["NOT", "OFF", "ON:", "lid", "does not say"] {
            assert!(!said.contains(word), "{word}: {said}");
        }
        assert_eq!(p.json(), serde_json::json!({ "keptAwake": true, "portable": false, "startsAfterPowerCut": true, "fileVault": false }));
    }

    #[test]
    fn what_a_person_must_do_is_said() {
        let p = mac(NOT_HELD, " autorestart          0\n", "Now drawing from 'AC Power'\n", "FileVault is On.\n");
        assert_eq!(p, Power { kept_awake: Some(false), portable: Some(false), starts_after_power_cut: Some(false), file_vault: Some(true) });
        let said = p.lines().join("\n");
        for word in ["NOT kept awake", "stays OFF after a power cut", "FileVault is ON"] {
            assert!(said.contains(word), "{word}: {said}");
        }
        // A MacBook has no such setting, and a lid.
        let said = mac(HELD, " sleep 1\n", "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged\n", "FileVault is Off.\n").lines().join("\n");
        assert!(said.contains("lid") && said.contains("battery"), "{said}");
    }

    #[test]
    fn what_a_mac_does_not_say_is_not_taken_for_an_answer() {
        assert_eq!(Power::look(&|_, _| None), Power::default());
        assert_eq!(mac(HELD, "", "", "Error: not permitted\n").file_vault, None);
        let said = Power::default().lines();
        assert_eq!(said.iter().filter(|l| l.contains("macOS does not say")).count(), 3, "{said:?}");
    }
}
