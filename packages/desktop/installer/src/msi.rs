//! The actions as Windows Installer calls them. `SameFolder`, `AskShell` and `KeepPlan` are immediate: the first two run
//! before anything is changed, and only an immediate action can read the properties. The others run in the script, as
//! SYSTEM, with the folders `KeepPlan` wrote down for them.
//!
//! ⚠ As SYSTEM nothing is written, moved or removed but in a folder of its own under Program Files (`folder.rs`), and
//! its one line in the machine's registry (`net.rs`).

use crate::{ask, folder, in_use, keep, net};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use windows_sys::Win32::System::ApplicationInstallationAndServicing::{
    MsiCloseHandle, MsiCreateRecord, MsiGetProductInfoW, MsiGetPropertyW, MsiProcessMessage, MsiRecordSetStringW, MsiSetPropertyW,
    INSTALLMESSAGE, INSTALLMESSAGE_ERROR, INSTALLMESSAGE_INFO, MSIHANDLE,
};

const ERROR_SUCCESS: u32 = 0;
const ERROR_MORE_DATA: u32 = 234;
const ERROR_INSTALL_FAILURE: u32 = 1603;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

/// `MB_ICONERROR`, for the message box of an install with a screen.
const MB_ICONERROR: INSTALLMESSAGE = 0x10;

fn say(install: MSIHANDLE, text: &str) {
    tell(install, INSTALLMESSAGE_INFO, &format!("LGR Desktop: {text}"));
}

/// One line in the installer's log, and an error on its screen when it has one. ⚠ The text is field 1, never the
/// template: `[` in a template is a property.
fn tell(install: MSIHANDLE, kind: INSTALLMESSAGE, text: &str) {
    unsafe {
        let record = MsiCreateRecord(1);
        if record == 0 {
            return;
        }
        let (template, text) = (wide("[1]"), wide(text));
        MsiRecordSetStringW(record, 0, template.as_ptr());
        MsiRecordSetStringW(record, 1, text.as_ptr());
        MsiProcessMessage(install, kind, record);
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

struct Steady(Instant);
impl ask::Clock for Steady {
    fn now(&self) -> Duration {
        self.0.elapsed()
    }
    fn sleep(&self, d: Duration) {
        std::thread::sleep(d);
    }
}

/// The installer's object once it goes on: it stands until this process ends, which is when the install is over, so a
/// shell that said "go on" sees when it can start again (`test-installers.ps1` shows it).
static ASKING: Mutex<Option<ask::windows::Ask>> = Mutex::new(None);

/// The look, then the question. `Err`: the words for whoever reads the log or sits at the screen.
fn free(install: MSIHANDLE) -> Result<(), String> {
    if ask::windows::sells() {
        return Err("this till sells now, or a document printed on it a moment ago. Try again later".into());
    }
    let version = property(install, "ProductVersion").unwrap_or_default();
    // ⚠ With no right to make it, nobody can say whether a shell runs: no going on.
    let asking = ask::windows::Ask::raise(&version).map_err(|e| ask::could_not_ask(&e))?;
    match ask::wait(asking.word(), &Steady(Instant::now())) {
        ask::Installer::GoesOn { shell } => {
            say(install, if shell { "the shell says go on" } else { "no shell answers, going on" });
            *ASKING.lock().unwrap_or_else(|e| e.into_inner()) = Some(asking);
            Ok(())
        }
        ask::Installer::TriesLater(why) => Err(format!("{why}. Try again later")),
    }
}

/// `DllEntry="AskShell"`: before InstallValidate, where Windows Installer closes programs that hold its files.
#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn AskShell(install: MSIHANDLE) -> u32 {
    before(install, "updated", free)
}

/// A look before anything is changed: its refusal is the installer's end, in words.
fn before(install: MSIHANDLE, not: &str, look: fn(MSIHANDLE) -> Result<(), String>) -> u32 {
    match std::panic::catch_unwind(|| look(install)).unwrap_or_else(|_| Err("its installer failed".into())) {
        Ok(()) => ERROR_SUCCESS,
        Err(why) => {
            tell(install, INSTALLMESSAGE_ERROR | MB_ICONERROR, &format!("LGR Desktop was not {not}, and nothing was changed: {why}."));
            ERROR_INSTALL_FAILURE
        }
    }
}

/// `DllEntry="SameFolder"`: before Windows Installer settles its folders. ⚠ The template takes INSTALLDIR from the
/// registry of the ACCOUNT that installs, so SYSTEM would put Y elsewhere than a person put X.
#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn SameFolder(install: MSIHANDLE) -> u32 {
    before(install, "installed", |install| {
        let x = property(install, "WIX_UPGRADE_DETECTED").unwrap_or_default().split(';').find_map(location);
        let account = property(install, "Manufacturer").and_then(|m| folder::of_account(&m));
        match folder::choose(&folder::program_files()?, x, property(install, "INSTALLDIR").map(PathBuf::from), account, |dir| dir.join(keep::PROGRAM).is_file())? {
            Some(dir) if !set_property(install, "INSTALLDIR", &dir.display().to_string()) => Err(format!("its folder {} cannot be set", dir.display())),
            Some(dir) => {
                say(install, &format!("it goes to {}", dir.display()));
                Ok(())
            }
            None => Ok(()),
        }
    })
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
    let from = old.split(';').find_map(location).unwrap_or_else(|| PathBuf::from(&to)).join(keep::PROGRAM);
    say(install, &format!("the version installed is {} at {}, kept in {to}{}", if old.is_empty() { "none" } else { &old }, from.display(), keep::FOLDER));
    // Whose install the marks in previous\ are (`keep.rs`).
    let by = property(install, "ProductCode").unwrap_or_default();
    let keep = format!("{}|{to}|{by}", from.display());
    let set = set_property(install, "KeepPrevious", &keep)
        && set_property(install, "KeepUndo", &to)
        && set_property(install, "KeepWhole", &to)
        && set_property(install, "KeepCommit", &to)
        && set_property(install, "ForgetPrevious", &own.display().to_string());
    if set { ERROR_SUCCESS } else { ERROR_INSTALL_FAILURE }
}

/// ⚠ First in each action that runs as SYSTEM and touches a file.
fn ours(dir: &str) -> Result<&Path, String> {
    let files = folder::program_files()?;
    if folder::under(&files, Path::new(dir)) { Ok(Path::new(dir)) } else { Err(format!("{dir} is not under {}", files.display())) }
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
        let [from, to, by] = data.split('|').collect::<Vec<_>>()[..] else { return Err("its folders cannot be read".into()) };
        let to = ours(to)?;
        ours(from)?;
        // ⚠ First: from here no till sells, or a shell took its word back and nothing is changed.
        let asking = ask::windows::Ask::open().ok_or("its object is gone, so no till can be told")?;
        ask::begins(asking.word()).map_err(|stands| format!("the till did not wait any longer, and nothing was changed ({stands:?}). Try again later"))?;
        drop(asking);
        // ⚠ A folder it cannot be written for is no reason to refuse the install.
        let net = net::arm(to).map_or_else(|e| format!(", and NO till starts by itself after a cut: {e}"), |()| ", with the line for a cut on the disk".into());
        let runs = |kept: &Path| in_use::program_data().is_some_and(|dir| in_use::says(&dir, kept, Path::new(from)));
        match keep::keep(Path::new(from), to, by, runs, keep::on_disk) {
            Ok(keep::Did::Kept) => Ok(format!("kept {from}{net}")),
            Ok(keep::Did::Nothing) => Ok(format!("nothing to keep, no {from}")),
            Ok(keep::Did::Stays) => Ok(format!("this till runs the version in {}, so that one stays", to.join(keep::FOLDER).display())),
            Err(e) => Err(e.to_string()),
        }
    })
}

#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn KeepUndo(install: MSIHANDLE) -> u32 {
    guarded(install, "KeepUndo", |to| {
        // ⚠ With its line for the next sign-in.
        if !keep::undo(ours(to)?).map_err(|e| e.to_string())? {
            return Ok("no program is installed, so the version kept stays".into());
        }
        net::disarm().map(|()| "as it was".into())
    })
}

/// Right after Y's file: it is whole on the disk before the install goes on, since only the line for a cut starts X in
/// its place, and that line goes with the commit. ⚠ Its failure ends no install: [`KeepCommit`] tries once more.
#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn KeepWhole(install: MSIHANDLE) -> u32 {
    guarded(install, "KeepWhole", |to| {
        let program = ours(to)?.join(keep::PROGRAM);
        keep::on_disk(&program).map_err(|e| e.to_string())?;
        if keep::is_program(&program) { Ok("the new version is on the disk".into()) } else { Err("the new version is no program".into()) }
    })
}

#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn KeepCommit(install: MSIHANDLE) -> u32 {
    guarded(install, "KeepCommit", |to| {
        let to = ours(to)?;
        // Before the line for a cut goes, once more ([`KeepWhole`]). One that cannot be opened now is no failure.
        let whole = keep::on_disk(&to.join(keep::PROGRAM)).map_or_else(|e| format!(", but Y is not on the disk for sure: {e}"), |()| String::new());
        net::disarm()?;
        keep::commit(to).map(|()| format!("done{whole}")).map_err(|e| e.to_string())
    })
}

#[allow(non_snake_case)]
#[no_mangle]
pub extern "system" fn ForgetPrevious(install: MSIHANDLE) -> u32 {
    guarded(install, "ForgetPrevious", |own| {
        net::disarm()?;
        // The till's word in ProgramData stays: a number that means nothing without the program it was said of.
        keep::forget(ours(own)?).map(|()| "gone".into()).map_err(|e| e.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_action_takes_a_folder_of_its_own_under_program_files_and_no_other() {
        let files = folder::program_files().unwrap();
        let own = files.join(folder::NAME).display().to_string();
        assert_eq!(ours(&own), Ok(Path::new(&own)));
        for other in ["", r"C:\", r"C:\Users\Public\LGR Desktop", &files.display().to_string(), &format!(r"{own}\..\..\Users")] {
            assert!(ours(other).unwrap_err().contains("is not under"), "{other}");
        }
    }
}
