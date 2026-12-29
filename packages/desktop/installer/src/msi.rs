//! The actions as Windows Installer calls them. `KeepPlan` is immediate, since only an immediate action can read the
//! database and the properties; the others run in the script, as SYSTEM, with the folders it wrote down for them.

use crate::keep;
use std::path::{Path, PathBuf};
use windows_sys::Win32::System::ApplicationInstallationAndServicing::{
    MsiCloseHandle, MsiCreateRecord, MsiGetProductInfoW, MsiGetPropertyW, MsiProcessMessage, MsiRecordSetStringW, MsiSetPropertyW,
    INSTALLMESSAGE_INFO, MSIHANDLE,
};

const ERROR_SUCCESS: u32 = 0;
const ERROR_MORE_DATA: u32 = 234;
const ERROR_INSTALL_FAILURE: u32 = 1603;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

/// One line in the installer's log. ⚠ The text is field 1, never the template: `[` in a template is a property.
fn say(install: MSIHANDLE, text: &str) {
    unsafe {
        let record = MsiCreateRecord(1);
        if record == 0 {
            return;
        }
        let (template, text) = (wide("[1]"), wide(&format!("LGR Desktop: {text}")));
        MsiRecordSetStringW(record, 0, template.as_ptr());
        MsiRecordSetStringW(record, 1, text.as_ptr());
        MsiProcessMessage(install, INSTALLMESSAGE_INFO, record);
        MsiCloseHandle(record);
    }
}

/// A string Windows Installer hands over by the two-call pattern. None: it has none, or an empty one.
fn read(call: impl Fn(*mut u16, *mut u32) -> u32) -> Option<String> {
    let mut buf = vec![0u16; 512];
    loop {
        let mut len = buf.len() as u32;
        match call(buf.as_mut_ptr(), &mut len) {
            ERROR_SUCCESS => return Some(String::from_utf16_lossy(&buf[..len as usize])).filter(|s| !s.is_empty()),
            ERROR_MORE_DATA => buf = vec![0u16; len as usize + 1],
            _ => return None,
        }
    }
}

fn property(install: MSIHANDLE, name: &str) -> Option<String> {
    let name = wide(name);
    read(|buf, len| unsafe { MsiGetPropertyW(install, name.as_ptr(), buf, len) })
}

fn set_property(install: MSIHANDLE, name: &str, value: &str) -> bool {
    let (name, value) = (wide(name), wide(value));
    unsafe { MsiSetPropertyW(install, name.as_ptr(), value.as_ptr()) == ERROR_SUCCESS }
}

/// Where a product that is installed says it is (`ARPINSTALLLOCATION`, which the bundler's template sets).
fn location(product: &str) -> Option<PathBuf> {
    let (product, what) = (wide(product), wide("InstallLocation"));
    read(|buf, len| unsafe { MsiGetProductInfoW(product.as_ptr(), what.as_ptr(), buf, len) }).map(PathBuf::from)
}

/// No path holds a `|`.
fn plan(install: MSIHANDLE) -> u32 {
    let Some(to) = property(install, "INSTALLDIR") else {
        say(install, "no INSTALLDIR, so no version can be kept");
        return ERROR_INSTALL_FAILURE;
    };
    // An uninstall: where this product is, whatever INSTALLDIR says today.
    let own = property(install, "ProductCode").and_then(|p| location(&p)).unwrap_or_else(|| PathBuf::from(&to));
    let old = property(install, "WIX_UPGRADE_DETECTED").unwrap_or_default();
    // X may be in another folder than Y: installed by a person who chose one.
    let from = old.split(';').find_map(location).unwrap_or_else(|| PathBuf::from(&to)).join(keep::PROGRAM);
    say(install, &format!("the version installed is {} at {}, kept in {to}{}", if old.is_empty() { "none" } else { &old }, from.display(), keep::FOLDER));
    let keep = format!("{}|{to}", from.display());
    let set = set_property(install, "KeepPrevious", &keep)
        && set_property(install, "KeepUndo", &to)
        && set_property(install, "KeepCommit", &to)
        && set_property(install, "ForgetPrevious", &own.display().to_string());
    if set { ERROR_SUCCESS } else { ERROR_INSTALL_FAILURE }
}

/// A panic must not unwind into msiexec.
fn guarded(install: MSIHANDLE, action: &str, run: impl FnOnce(&str) -> Result<String, String> + std::panic::UnwindSafe) -> u32 {
    let data = property(install, "CustomActionData").unwrap_or_default();
    let done = std::panic::catch_unwind(move || if data.is_empty() { Err("no folder was written down for it".into()) } else { run(&data) });
    match done.unwrap_or_else(|_| Err("it panicked".into())) {
        Ok(said) => {
            say(install, &format!("{action}: {said}"));
            ERROR_SUCCESS
        }
        Err(e) => {
            say(install, &format!("{action} FAILED: {e}"));
            ERROR_INSTALL_FAILURE
        }
    }
}

#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn KeepPlan(install: MSIHANDLE) -> u32 {
    std::panic::catch_unwind(|| plan(install)).unwrap_or(ERROR_INSTALL_FAILURE)
}

#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn KeepPrevious(install: MSIHANDLE) -> u32 {
    guarded(install, "KeepPrevious", |data| {
        let (from, to) = data.split_once('|').ok_or("its folders cannot be read")?;
        match keep::keep(Path::new(from), Path::new(to)) {
            Ok(true) => Ok(format!("kept {from}")),
            Ok(false) => Ok(format!("nothing to keep, no {from}")),
            Err(e) => Err(e.to_string()),
        }
    })
}

#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn KeepUndo(install: MSIHANDLE) -> u32 {
    guarded(install, "KeepUndo", |to| keep::undo(Path::new(to)).map(|()| "as it was".into()).map_err(|e| e.to_string()))
}

#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn KeepCommit(install: MSIHANDLE) -> u32 {
    guarded(install, "KeepCommit", |to| keep::commit(Path::new(to)).map(|()| "done".into()).map_err(|e| e.to_string()))
}

#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn ForgetPrevious(install: MSIHANDLE) -> u32 {
    guarded(install, "ForgetPrevious", |own| keep::forget(Path::new(own)).map(|()| "gone".into()).map_err(|e| e.to_string()))
}
