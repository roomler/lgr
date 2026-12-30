//! What starts a till after an install that was cut off (FR-20 B59, #1290).
//!
//! From the moment Y's installer removes X until Y's file is there, the disk holds no program, and the login item and the
//! shortcut name a file that is gone, or after a cut of the power one that holds zeros. An installer that is ended there, or the PC's power, leaves a till that nothing
//! starts. X is whole in `previous\` by then. So the installer writes one line before its first change: at a sign-in,
//! start that one if no program is installed, which is a file that begins as one. It goes with the install's end, good or bad, and with an uninstall.
//!
//! ⚠ In `cmd`, not in the shell: the X of the first update knows nothing of this block.
//! ⚠ It asks nobody for rights: whoever signs in starts it as themselves.

use crate::keep::{FOLDER, PROGRAM};
use std::path::Path;

/// The machine's, as whoever installs is not the one who signs in.
pub const KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
pub const NAME: &str = "LGR Desktop after an install that was cut off";

fn written(installed: &str, kept: &str) -> String {
    format!(r#"cmd.exe /d /c findstr /bm MZ "{installed}">nul 2>&1||if exist "{kept}" start "" "{kept}""#)
}

/// ⚠ An error for a folder that `cmd` would read otherwise, or that is longer than Windows takes for such a line.
pub fn line(install_dir: &Path) -> Result<String, String> {
    let installed = install_dir.join(PROGRAM).display().to_string();
    let kept = install_dir.join(FOLDER).join(PROGRAM).display().to_string();
    if installed.contains(['%', '"', '^']) {
        return Err(format!("{installed} cannot be written down"));
    }
    let line = written(&installed, &kept);
    // Windows' own limit for a line of this key.
    if line.chars().count() > 260 {
        return Err(format!("{installed} is too long"));
    }
    Ok(line)
}

#[cfg(windows)]
use windows_sys::Win32::System::Registry::HKEY;

#[cfg(windows)]
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

#[cfg(windows)]
pub fn arm(install_dir: &Path) -> Result<(), String> {
    use windows_sys::Win32::System::Registry::{RegFlushKey, HKEY_LOCAL_MACHINE};
    arm_at(HKEY_LOCAL_MACHINE, KEY, install_dir, |key| unsafe { RegFlushKey(key) })
}

/// `flush`: ⚠ the line is on the disk when this returns. Windows writes the registry seconds later, and it is for a cut
/// of the power.
#[cfg(windows)]
fn arm_at(root: HKEY, key: &str, install_dir: &Path, flush: impl Fn(HKEY) -> u32) -> Result<(), String> {
    use windows_sys::Win32::System::Registry::{RegCloseKey, RegOpenKeyExW, RegSetValueExW, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_SZ};
    let line = wide(&line(install_dir)?);
    let mut open = std::ptr::null_mut();
    let done = unsafe {
        match RegOpenKeyExW(root, wide(key).as_ptr(), 0, KEY_QUERY_VALUE | KEY_SET_VALUE, &mut open) {
            0 => {
                let set = RegSetValueExW(open, wide(NAME).as_ptr(), 0, REG_SZ, line.as_ptr().cast(), (line.len() * 2) as u32);
                let done = if set == 0 { flush(open) } else { set };
                RegCloseKey(open);
                done
            }
            e => e,
        }
    };
    if done == 0 { Ok(()) } else { Err(format!("error {done}")) }
}

#[cfg(windows)]
pub fn disarm() -> Result<(), String> {
    use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows_sys::Win32::System::Registry::{RegDeleteKeyValueW, HKEY_LOCAL_MACHINE};
    match unsafe { RegDeleteKeyValueW(HKEY_LOCAL_MACHINE, wide(KEY).as_ptr(), wide(NAME).as_ptr()) } {
        0 | ERROR_FILE_NOT_FOUND => Ok(()),
        e => Err(format!("the line for a cut install stays: error {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_line_starts_the_kept_program_only_where_none_is_installed() {
        let folder = Path::new(r"C:\Program Files\LGR Desktop");
        let (installed, kept) = (folder.join(PROGRAM), folder.join(FOLDER).join(PROGRAM));
        assert_eq!(
            line(folder).unwrap(),
            format!(r#"cmd.exe /d /c findstr /bm MZ "{}">nul 2>&1||if exist "{}" start "" "{}""#, installed.display(), kept.display(), kept.display())
        );
        assert!(line(Path::new(r"C:\100% till")).is_err());
        assert!(line(Path::new(&format!(r"C:\{}", "a".repeat(120)))).is_err());
    }

    /// What `cmd` makes of that very line, with the start said instead of done.
    #[cfg(windows)]
    #[test]
    fn the_line_as_cmd_reads_it() {
        use std::os::windows::process::CommandExt;
        let dir = std::env::temp_dir().join(format!("lgr net & {}", std::process::id()));
        let (installed, kept) = (dir.join(PROGRAM), dir.join(FOLDER).join(PROGRAM));
        std::fs::create_dir_all(kept.parent().unwrap()).unwrap();
        let starts = || {
            let line = written(&installed.display().to_string(), &kept.display().to_string()).replace("start \"\"", "echo starts");
            let done = std::process::Command::new("cmd.exe").raw_arg(line.strip_prefix("cmd.exe ").unwrap()).output().unwrap();
            assert!(done.stderr.is_empty(), "{done:?}");
            String::from_utf8(done.stdout).unwrap().starts_with("starts")
        };
        let program = std::env::current_exe().unwrap();
        let mut seen = vec![starts()];
        std::fs::write(&kept, "MZ").unwrap();
        seen.push(starts());
        for zeros in [0, 1, 5_000_000] {
            std::fs::write(&installed, vec![0; zeros]).unwrap();
            seen.push(starts());
        }
        std::fs::copy(program, &installed).unwrap();
        seen.push(starts());
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(seen, [false, true, true, true, true, false], "none at all, none installed, three of zeros, a program");
    }

    /// In a key of this test's own, never in the machine's.
    #[cfg(windows)]
    #[test]
    fn the_line_is_written_down_and_flushed() {
        use windows_sys::Win32::System::Registry::{RegCloseKey, RegCreateKeyW, RegDeleteKeyW, RegFlushKey, RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ};
        let key = format!(r"Software\lgr-installer-test-{}", std::process::id());
        let folder = Path::new(r"C:\Program Files\LGR Desktop");
        assert_eq!(arm_at(HKEY_CURRENT_USER, &key, folder, |_| 0), Err("error 2".into()), "no such key is said");
        // What is there at the moment of the flush.
        let seen = std::cell::RefCell::new(vec![]);
        let flush = |open: HKEY| {
            let (mut said, mut bytes) = ([0u16; 512], 1024);
            unsafe {
                assert_eq!(RegGetValueW(open, std::ptr::null(), wide(NAME).as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), said.as_mut_ptr().cast(), &mut bytes), 0);
                seen.borrow_mut().push(said[..bytes as usize / 2].to_vec());
                RegFlushKey(open)
            }
        };
        let mut open = std::ptr::null_mut();
        let armed = unsafe {
            assert_eq!(RegCreateKeyW(HKEY_CURRENT_USER, wide(&key).as_ptr(), &mut open), 0);
            RegCloseKey(open);
            let armed = [arm_at(HKEY_CURRENT_USER, &key, folder, flush), arm_at(HKEY_CURRENT_USER, &key, folder, |_| 1453)];
            RegDeleteKeyW(HKEY_CURRENT_USER, wide(&key).as_ptr());
            armed
        };
        assert_eq!(armed, [Ok(()), Err("error 1453".into())]);
        assert_eq!(*seen.borrow(), [wide(&line(folder).unwrap())]);
    }
}
