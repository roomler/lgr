//! The files of `previous\`: X's program, one version deep. Plain file moves, so that the tests run anywhere.
//!
//! ⚠ **One file at a time, never the folder:** a till that went back runs X from `previous\`, and Windows renames a
//! running program but no folder that holds one.
//!
//! While an install is under way the version kept before is `.old`, or `.first` says there was none: the undo needs to
//! tell "nothing was kept yet" from "this install did not get that far". A commit leaves neither.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// The shell's program, the one file its package holds.
pub const PROGRAM: &str = "lgr-desktop.exe";
pub const FOLDER: &str = "previous";

struct Kept {
    dir: PathBuf,
}

impl Kept {
    fn of(install_dir: &Path) -> Self {
        Self { dir: install_dir.join(FOLDER) }
    }
    fn program(&self) -> PathBuf {
        self.dir.join(PROGRAM)
    }
    fn part(&self, what: &str) -> PathBuf {
        self.dir.join(format!("{PROGRAM}.{what}"))
    }
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Copies the installed program of X (`from`) to `previous\`. `Ok(false)`: X has no program on the disk, so there is
/// nothing to keep, and the install that repairs it is not refused for that.
pub fn keep(from: &Path, install_dir: &Path) -> io::Result<bool> {
    if !from.is_file() {
        return Ok(false);
    }
    let kept = Kept::of(install_dir);
    fs::create_dir_all(&kept.dir)?;
    // Left by an install that was cut off: its version kept before is the one to go on from.
    if kept.part("old").exists() {
        fs::rename(kept.part("old"), kept.program())?;
    }
    for left in ["first", "new", "gone"] {
        // `gone` still runs, perhaps: it is only in the way of the next one.
        let gone = remove(&kept.part(left));
        if left != "gone" {
            gone?;
        }
    }
    fs::copy(from, kept.part("new"))?;
    if kept.program().exists() {
        fs::rename(kept.program(), kept.part("old"))?;
    } else {
        fs::write(kept.part("first"), b"")?;
    }
    fs::rename(kept.part("new"), kept.program())?;
    Ok(true)
}

/// The install failed: `previous\` as it was before [`keep`], however far that came.
pub fn undo(install_dir: &Path) -> io::Result<()> {
    let kept = Kept::of(install_dir);
    remove(&kept.part("new"))?;
    if kept.part("old").exists() {
        fs::rename(kept.part("old"), kept.program())?;
    } else if kept.part("first").exists() {
        remove(&kept.program())?;
        remove(&kept.part("first"))?;
    }
    // Only when it is empty.
    let _ = fs::remove_dir(&kept.dir);
    Ok(())
}

/// The install is done: the version kept before goes.
pub fn commit(install_dir: &Path) -> io::Result<()> {
    let kept = Kept::of(install_dir);
    remove(&kept.part("first"))?;
    if remove(&kept.part("old")).is_err() {
        // It runs. Out of the way, so that no later undo takes it for its own.
        fs::rename(kept.part("old"), kept.part("gone"))?;
    }
    Ok(())
}

/// The application is uninstalled: nothing stays, and its folder goes when it is empty.
pub fn forget(install_dir: &Path) -> io::Result<()> {
    let dir = Kept::of(install_dir).dir;
    if dir.exists() {
        fs::remove_dir_all(&dir)?;
    }
    let _ = fs::remove_dir(install_dir);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Till(PathBuf);
    impl Till {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("lgr-keep-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Till(dir)
        }
        fn installed(&self, version: &str) -> PathBuf {
            let at = self.0.join(PROGRAM);
            fs::write(&at, version).unwrap();
            at
        }
        fn previous(&self) -> Vec<(String, String)> {
            let Ok(dir) = fs::read_dir(self.0.join(FOLDER)) else { return vec![] };
            let mut all: Vec<_> = dir
                .map(|f| f.unwrap())
                .map(|f| (f.file_name().into_string().unwrap(), fs::read_to_string(f.path()).unwrap()))
                .collect();
            all.sort();
            all
        }
    }
    impl Drop for Till {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn only(version: &str) -> Vec<(String, String)> {
        vec![(PROGRAM.into(), version.into())]
    }

    #[test]
    fn keeps_the_version_it_replaces_one_deep() {
        let t = Till::new("deep");
        assert!(keep(&t.installed("X"), &t.0).unwrap());
        commit(&t.0).unwrap();
        assert_eq!(t.previous(), only("X"));
        assert!(keep(&t.installed("Y"), &t.0).unwrap());
        commit(&t.0).unwrap();
        assert_eq!(t.previous(), only("Y"));
    }

    #[test]
    fn an_install_that_fails_leaves_previous_as_it_was() {
        let t = Till::new("undo");
        keep(&t.installed("X"), &t.0).unwrap();
        undo(&t.0).unwrap();
        assert!(!t.0.join(FOLDER).exists(), "a first install that failed leaves no folder");
        keep(&t.installed("X"), &t.0).unwrap();
        commit(&t.0).unwrap();
        keep(&t.installed("Y"), &t.0).unwrap();
        undo(&t.0).unwrap();
        assert_eq!(t.previous(), only("X"));
    }

    #[test]
    fn an_undo_of_an_install_that_kept_nothing_removes_nothing() {
        let t = Till::new("early");
        keep(&t.installed("X"), &t.0).unwrap();
        commit(&t.0).unwrap();
        undo(&t.0).unwrap();
        assert_eq!(t.previous(), only("X"));
    }

    #[test]
    fn an_install_cut_off_is_gone_on_from() {
        let t = Till::new("cut");
        keep(&t.installed("X"), &t.0).unwrap();
        commit(&t.0).unwrap();
        // Cut off after the version kept before was moved aside.
        fs::rename(t.0.join(FOLDER).join(PROGRAM), t.0.join(FOLDER).join(format!("{PROGRAM}.old"))).unwrap();
        fs::write(t.0.join(FOLDER).join(format!("{PROGRAM}.new")), "half").unwrap();
        keep(&t.installed("Y"), &t.0).unwrap();
        undo(&t.0).unwrap();
        assert_eq!(t.previous(), only("X"));
    }

    #[test]
    fn nothing_to_keep_is_no_refusal_and_an_uninstall_leaves_nothing() {
        let t = Till::new("none");
        assert!(!keep(&t.0.join(PROGRAM), &t.0).unwrap());
        assert!(!t.0.join(FOLDER).exists());
        keep(&t.installed("X"), &t.0).unwrap();
        commit(&t.0).unwrap();
        fs::remove_file(t.0.join(PROGRAM)).unwrap();
        forget(&t.0).unwrap();
        assert!(!t.0.exists());
    }
}
