//! The one place this installer writes files in (FR-20 B59, #1290): a folder under Program Files, where only an
//! administrator may. Y goes where X is, since the shell, the login item and the kept version are looked for beside it.
//!
//! ⚠ Every action that runs as SYSTEM asks [`under`] itself, whatever the plan before it wrote down.

use std::path::{Path, PathBuf};

/// `dir` is a folder below `files`, by its name alone. ⚠ Any other spelling Windows would accept is a no.
pub fn under(files: &Path, dir: &Path) -> bool {
    let parts = |p: &Path| p.to_string_lossy().split(['\\', '/']).filter(|s| !s.is_empty()).map(str::to_lowercase).collect::<Vec<_>>();
    let (files, dir) = (parts(files), parts(dir));
    // Windows drops a dot or a space at the end of a name, so "..", ". ." and "x." are all something else.
    files.len() > 1 && dir.len() > files.len() && dir.starts_with(&files) && !dir[files.len()..].iter().any(|s| s.ends_with(['.', ' ']) || s.contains(':'))
}

/// The package's own folder under Program Files (`productName`).
pub const NAME: &str = "LGR Desktop";

fn same(a: &Path, b: &Path) -> bool {
    let plain = |p: &Path| p.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase();
    plain(a) == plain(b)
}

/// Where Y goes: where X is (`x`), else `asked`, or with neither the installer's own folder (`None`). `Err`: the words of
/// the refusal, before anything is changed.
///
/// `account`: the folder this account's registry names, which Windows Installer takes for `asked` whatever was asked. The
/// per-user build writes it, and its uninstaller leaves it there. So it counts only while a program is in it (`holds`).
pub fn choose(files: &Path, x: Option<PathBuf>, asked: Option<PathBuf>, account: Option<PathBuf>, holds: impl Fn(&Path) -> bool) -> Result<Option<PathBuf>, String> {
    match (x, asked) {
        (Some(x), _) if under(files, &x) => Ok(Some(x)),
        (Some(x), _) => Err(format!("the version installed is in {}, and only one under {} can be updated. Uninstall it, then install this one", x.display(), files.display())),
        (None, Some(to)) if under(files, &to) => Ok(None),
        (None, Some(to)) if !account.is_some_and(|a| same(&a, &to)) => {
            Err(format!("it is installed for everybody on this PC, so only under {}, not in {}. Choose a folder there", files.display(), to.display()))
        }
        (None, Some(to)) if holds(&to) => Err(format!(
            "this account has an LGR Desktop of its own in {}, and this one is for everybody on this PC. Uninstall that one first, in the Settings of Windows under Apps, and leave \"Delete the application data\" unticked, so that this till stays registered. Then start this installer again",
            to.display()
        )),
        (None, Some(_)) => Ok(Some(files.join(NAME))),
        _ => Ok(None),
    }
}

/// The folder this account's registry names, as the package's own search reads it: an MSI's `InstallDir`, else the
/// per-user build's.
#[cfg(windows)]
pub fn of_account(manufacturer: &str) -> Option<PathBuf> {
    let key = format!(r"Software\{manufacturer}\{NAME}");
    ["InstallDir", ""].into_iter().find_map(|name| text(windows_sys::Win32::System::Registry::HKEY_CURRENT_USER, &key, name).ok().filter(|t| !t.is_empty())).map(PathBuf::from)
}

/// The machine's Program Files, from the registry only an administrator may change.
#[cfg(windows)]
pub fn program_files() -> Result<PathBuf, String> {
    text(windows_sys::Win32::System::Registry::HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion", "ProgramFilesDir")
        .map(PathBuf::from)
        .map_err(|e| format!("where Windows keeps its programs cannot be read: error {e}"))
}

/// A text of the registry. `name` empty: the key's own.
#[cfg(windows)]
fn text(root: windows_sys::Win32::System::Registry::HKEY, key: &str, name: &str) -> Result<String, u32> {
    use windows_sys::Win32::System::Registry::{RegGetValueW, RRF_RT_REG_SZ};
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let mut buf = [0u16; 512];
    let mut bytes = std::mem::size_of_val(&buf) as u32;
    match unsafe { RegGetValueW(root, wide(key).as_ptr(), wide(name).as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut bytes) } {
        0 => Ok(String::from_utf16_lossy(&buf[..buf.iter().position(|c| *c == 0).unwrap_or(0)])),
        e => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILES: &str = r"C:\Program Files";

    #[test]
    fn only_a_folder_of_its_own_under_program_files() {
        for dir in [r"C:\Program Files\LGR Desktop\", r"c:\PROGRAM files\LGR Desktop", r"C:\Program Files\Tills\LGR"] {
            assert!(under(Path::new(FILES), Path::new(dir)), "{dir}");
        }
        for dir in [
            "", r"C:\", FILES, r"C:\Program Files\", r"C:\Program Files (x86)\LGR", r"D:\Tills\LGR", r"C:\Users\Public\LGR", r"C:\Program Files\..\Tills",
            r"C:\Program Files\.. \Tills", r"C:\Program Files\LGR.", r"C:\Program Files\LGR:x", r"\\?\C:\Program Files\LGR", r"C:Program Files\LGR",
        ] {
            assert!(!under(Path::new(FILES), Path::new(dir)), "{dir}");
        }
        for unknown in ["", r"C:\"] {
            assert!(!under(Path::new(unknown), Path::new(r"C:\Tills")), "with no Program Files known nothing is under it");
        }
    }

    #[test]
    fn y_goes_where_x_is_or_is_refused_in_words() {
        let choose = |x: Option<&str>, asked: Option<&str>| choose(Path::new(FILES), x.map(PathBuf::from), asked.map(PathBuf::from), None, |_| true);
        let own = r"C:\Program Files\LGR Desktop\";
        assert_eq!(choose(None, None), Ok(None));
        assert_eq!(choose(None, Some(own)), Ok(None));
        // Whatever the account that installs says.
        for asked in [None, Some(own), Some(r"C:\Users\boss\AppData\Local\LGR Desktop")] {
            assert_eq!(choose(Some(r"C:\Program Files\Tills\"), asked), Ok(Some(r"C:\Program Files\Tills\".into())));
            assert!(choose(Some(r"D:\Tills\LGR"), asked).unwrap_err().contains(r"is in D:\Tills\LGR, and only one under C:\Program Files can be updated"));
        }
        assert!(choose(None, Some(r"D:\Tills\LGR")).unwrap_err().contains(r"only under C:\Program Files, not in D:\Tills\LGR"));
    }

    /// The per-user build: refused with the way to do it while it is there, and in nobody's way once it is uninstalled.
    #[test]
    fn the_folder_of_the_accounts_own_build_counts_only_while_its_program_is_there() {
        let own = r"C:\Users\boss\AppData\Local\LGR Desktop";
        let choose = |asked: &str, holds: bool| choose(Path::new(FILES), None, Some(asked.into()), Some(own.into()), |dir| holds && same(dir, Path::new(own)));
        for asked in [own.to_string(), format!(r"{own}\"), own.to_uppercase()] {
            let why = choose(&asked, true).unwrap_err();
            assert!(why.contains("an LGR Desktop of its own in ") && why.contains("Uninstall that one first") && why.contains("unticked"), "{why}");
            assert_eq!(choose(&asked, false), Ok(Some(r"C:\Program Files\LGR Desktop".into())));
        }
        // A folder somebody typed is theirs to choose again.
        assert!(choose(r"D:\Tills\LGR", false).unwrap_err().contains("Choose a folder there"));
        assert_eq!(choose(r"C:\Program Files\Tills", true), Ok(None));
    }

    #[cfg(windows)]
    #[test]
    fn this_pc_says_where_its_programs_are() {
        assert_eq!(program_files().unwrap(), PathBuf::from(std::env::var_os("ProgramW6432").unwrap()));
    }
}
