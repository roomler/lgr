//! The version before, beside the installed one (FR-20 B59, #1290): the per-machine build's way back on Windows.
//!
//! Y's installer keeps X's program in `previous\` (`installer/src/keep.rs`). Going back starts that program: no installer
//! runs, no right is needed, and nothing under the program folder is written. The choice is `refused` in
//! `update-state.json`, so each later start of Y passes through Y's start guard straight to X, until a newer build is
//! installed (`UpdateState::on_start`).
//!
//! ⚠ One route for every way back, the start guard's. A shell that runs (a failed check, a person, an administrator)
//! starts ITSELF again and leaves (`install.rs`, `go`): an X from before this block waits for nobody, and started beside
//! a shell that runs it would hand over to that one and end.
#![cfg_attr(not(windows), allow(dead_code))]

use crate::outside::{core, installed};
use crate::update::{is_upgrade, same_version, KeptError, UpdateState};
use std::path::{Path, PathBuf};

/// Where the version before is kept for the program `here`, or `None`: `here` is that version itself.
pub fn of(here: &Path) -> Option<PathBuf> {
    (installed(here) == here).then(|| Some(here.parent()?.join("previous").join(here.file_name()?))).flatten()
}

/// The same for this process, on the build that has one.
pub fn here() -> Option<PathBuf> {
    if !crate::till_object::wanted() {
        return None;
    }
    of(&std::env::current_exe().ok()?)
}

/// `kept` is the version `fallback`, and its publisher's. ⚠ Both, on the very file that is started.
pub fn proven(kept: &Path, fallback: &str, version: impl Fn(&Path) -> Option<String>, signed: impl Fn(&Path) -> Result<bool, String>) -> Result<(), KeptError> {
    if version(kept).is_none_or(|v| core(&v) != core(fallback)) {
        return Err(KeptError::Missing);
    }
    match signed(kept) {
        Ok(true) => Ok(()),
        Ok(false) => Err(KeptError::Invalid("not signed by its publisher".into())),
        Err(e) => Err(KeptError::Invalid(e)),
    }
}

/// `proven` on this PC. ⚠ It asks Windows for the signature: a second, and on a slow PC some.
#[cfg(windows)]
pub fn proven_here(kept: &Path, fallback: &str) -> Result<(), KeptError> {
    proven(kept, fallback, crate::rollback::file_version, |p| crate::install::authenticode(p).map(|a| a.trusted()))
}
#[cfg(not(windows))]
pub fn proven_here(_: &Path, _: &str) -> Result<(), KeptError> {
    Err(KeptError::Missing)
}

/// The version `running` can go back to, by its file: the last good one, older, and not refused itself.
pub fn offered(state: &UpdateState, running: &str, kept: Option<&str>) -> Option<String> {
    let x = &state.last_known_good;
    let is_x = kept.is_some_and(|v| core(v) == core(x)) && is_upgrade(x, running) && !same_version(x, &state.refused);
    is_x.then(|| x.clone())
}

/// Starts the version in `previous\`. `Ok`: it runs, or handed over to a shell that does, and the caller leaves for it.
/// ⚠ Never a question for rights: `Command` is `CreateProcess`, which fails where `ShellExecute` would ask.
pub fn start(kept: &Path, program_data: Option<PathBuf>, own: impl Iterator<Item = std::ffi::OsString>, warn: impl Fn(&str)) -> Result<(), String> {
    // ⚠ First: an X from before this block writes none, and the next installer would keep the version that failed.
    let said = program_data.ok_or("no ProgramData".to_string()).and_then(|d| crate::till_object::in_use::say(&d, kept).map_err(|e| e.to_string()));
    if let Err(e) = said {
        warn(&format!("the next installer cannot be told which version works here: {e}"));
    }
    let own = own.filter(|a| !a.to_string_lossy().starts_with(crate::outside::AFTER));
    let mut child = std::process::Command::new(kept).args(own).spawn().map_err(|e| format!("not_started: {e}"))?;
    for _ in 0..20 {
        std::thread::sleep(std::time::Duration::from_millis(100));
        match child.try_wait() {
            Ok(Some(ended)) if !ended.success() => return Err(format!("it ended at once: {ended}")),
            Ok(Some(_)) => return Ok(()),
            _ => {}
        }
    }
    Ok(())
}

/// The version kept could not be started for the way back a turn is kept for: said to the hub, and not asked for again
/// by itself. ⚠ Else this shell would ask, get its yes, start itself again and end here, for ever.
pub fn not_gone(turn_file: &Path, running: &str, why: &str) {
    let _ = crate::update::change_turn_at(turn_file, |t| {
        let Some(h) = t.held.as_mut().filter(|h| same_version(&h.version, running) && h.step == crate::update::HeldStep::GoingBack && h.alone.is_none()) else { return };
        let (turn, knows) = (h.turn.clone(), h.not_made_ok);
        // A hub that does not know the word: an administrator ends the turn (`way_back_stuck`).
        h.way_back_stuck |= !knows;
        if knows {
            t.not_made(&turn, why);
        }
    });
}

/// The login item of a program at `here`, as the autostart plugin writes it: always the installed one's.
///
/// ⚠ The plugin takes the program that runs. From `previous\` every later sign-in would then start that file: past Y's
/// start guard, and past every newer version, for good.
pub fn login_line(here: &Path) -> String {
    format!("{} ", installed(here).display())
}

/// Whether this process runs from `previous\`.
pub fn runs_kept() -> bool {
    cfg!(windows) && std::env::current_exe().is_ok_and(|p| installed(&p) != p)
}

/// In the plugin's place while this process runs from `previous\`.
#[cfg(windows)]
pub fn enable_login(name: &str) -> Result<(), String> {
    use windows_sys::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_BINARY, REG_SZ};
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let line = wide(&login_line(&std::env::current_exe().map_err(|e| e.to_string())?));
    let on = [2u8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    let set = |key: &str, kind: u32, data: *const std::ffi::c_void, len: usize| {
        // SAFETY: both names end in NUL, and `data` is `len` bytes that outlive the call.
        match unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, wide(key).as_ptr(), wide(name).as_ptr(), kind, data, len as u32) } {
            0 => Ok(()),
            e => Err(format!("error {e}")),
        }
    };
    set(r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run", REG_SZ, line.as_ptr().cast(), line.len() * 2)?;
    // What the Task Manager's switch says of it.
    set(r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run", REG_BINARY, on.as_ptr().cast(), on.len())
}
#[cfg(not(windows))]
pub fn enable_login(_: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
#[path = "beside_tests.rs"]
mod tests;
