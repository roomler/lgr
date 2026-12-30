//! Windows' sign-in entry of this program (FR-14.7), where the autostart plugin is not enough.
//!
//! - The per-user build's uninstaller removes the entry, and `settings.json` stays. The per-machine build that follows
//!   it would show "start at sign-in" as on and never start: so a start writes the entry where it is missing.
//! - While this process runs from `previous\`, the plugin would name that file (`beside.rs#login_line`).
#![cfg_attr(not(windows), allow(dead_code))]

/// What the registry has under one name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Has {
    Nothing,
    Value(Vec<u8>),
    /// ⚠ Never taken for nothing.
    Unread,
}

/// Whether the entry is to be written: the setting asks for it, there is none, and nobody switched it off in Windows.
///
/// `switch`: what Task Manager and Windows' Settings keep of it, which outlives the entry. An odd first byte or a time at
/// its end is "off". `policies`: `DisableCurrentUserRun`, of the machine and of the user.
pub fn missing(wanted: bool, line: &Has, switch: &Has, policies: &[Has]) -> bool {
    let on = match switch {
        Has::Nothing => true,
        Has::Value(v) => v.len() == 12 && v[0] % 2 == 0 && v[4..].iter().all(|b| *b == 0),
        Has::Unread => false,
    };
    let allowed = policies.iter().all(|p| match p {
        Has::Nothing => true,
        Has::Value(v) => v.iter().all(|b| *b == 0),
        Has::Unread => false,
    });
    wanted && *line == Has::Nothing && on && allowed
}

/// At a start: the entry the settings ask for, where it is missing. ⚠ Not for a developer's build, which would enter itself.
#[cfg(windows)]
pub fn restore(app: &tauri::AppHandle) {
    use tauri::Manager;
    if cfg!(debug_assertions) {
        return;
    }
    let log = &app.state::<crate::AppState>().logger;
    let done = std::env::current_exe().map_err(|e| e.to_string()).and_then(|here| here::restore(here::WINDOWS, &app.package_info().name, &here, crate::settings::load(app).autostart));
    match done {
        Ok(true) => log.info("autostart: the entry was missing in Windows, and is written again as the settings ask"),
        Ok(false) => {}
        Err(e) => log.warn(&format!("autostart: the missing entry could not be written: {e}")),
    }
}
#[cfg(not(windows))]
pub fn restore(_: &tauri::AppHandle) {}

/// A person's word, in the plugin's place while this process runs from `previous\`.
#[cfg(windows)]
pub fn enable(name: &str) -> Result<(), String> {
    here::enable(here::WINDOWS, name, &std::env::current_exe().map_err(|e| e.to_string())?)
}
#[cfg(not(windows))]
pub fn enable(_: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
mod here {
    use super::Has;
    use std::path::Path;
    use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows_sys::Win32::System::Registry::{RegGetValueW, RegSetKeyValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, REG_BINARY, REG_SZ, RRF_RT_ANY};

    pub const WINDOWS: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion";
    pub const RUN: &str = "Run";
    pub const SWITCH: &str = r"Explorer\StartupApproved\Run";
    pub const POLICY: (&str, &str) = (r"Policies\Explorer", "DisableCurrentUserRun");

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    pub fn read(root: HKEY, key: &str, name: &str) -> Has {
        let mut data = [0u8; 1024];
        let mut size = data.len() as u32;
        // SAFETY: both names end in NUL, `data` is `size` bytes, and all of it outlives the call.
        match unsafe { RegGetValueW(root, wide(key).as_ptr(), wide(name).as_ptr(), RRF_RT_ANY, std::ptr::null_mut(), data.as_mut_ptr().cast(), &mut size) } {
            0 => Has::Value(data[..size as usize].to_vec()),
            ERROR_FILE_NOT_FOUND => Has::Nothing,
            _ => Has::Unread,
        }
    }

    pub fn set(key: &str, name: &str, kind: u32, data: &[u8]) -> Result<(), String> {
        // SAFETY: both names end in NUL, and `data` outlives the call.
        match unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, wide(key).as_ptr(), wide(name).as_ptr(), kind, data.as_ptr().cast(), data.len() as u32) } {
            0 => Ok(()),
            e => Err(format!("error {e}")),
        }
    }

    fn write_line(under: &str, name: &str, program: &Path) -> Result<(), String> {
        let line: Vec<u8> = wide(&crate::beside::login_line(program)).iter().flat_map(|c| c.to_le_bytes()).collect();
        set(&format!(r"{under}\{RUN}"), name, REG_SZ, &line)
    }

    /// `true`: it was missing, and is written. ⚠ The entry alone: Windows' switch is a person's.
    pub fn restore(under: &str, name: &str, program: &Path, wanted: bool) -> Result<bool, String> {
        let policy = format!(r"{under}\{}", POLICY.0);
        let policies = [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER].map(|root| read(root, &policy, POLICY.1));
        let (line, switch) = (read(HKEY_CURRENT_USER, &format!(r"{under}\{RUN}"), name), read(HKEY_CURRENT_USER, &format!(r"{under}\{SWITCH}"), name));
        if !super::missing(wanted, &line, &switch, &policies) {
            return Ok(false);
        }
        write_line(under, name, program).map(|()| true)
    }

    pub fn enable(under: &str, name: &str, program: &Path) -> Result<(), String> {
        write_line(under, name, program)?;
        // What the Task Manager's switch says of it.
        set(&format!(r"{under}\{SWITCH}"), name, REG_BINARY, &[2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    }
}

#[cfg(test)]
#[path = "login_item_tests.rs"]
mod tests;
