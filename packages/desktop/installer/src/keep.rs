//! The files of `previous\`: X's program, one version deep. Plain file moves, so that the tests run anywhere.
//!
//! ⚠ **One file at a time, never the folder:** a till that went back runs X from `previous\`, and Windows renames a
//! running program but no folder that holds one.
//!
//! While an install is under way the version kept before is `.old`, or `.first` says there was none: the undo needs to
//! tell "nothing was kept yet" from "this install did not get that far". `.by` says whose install it is, by its
//! ProductCode. A commit leaves none of them; a cut of the power may, and the next version's install then finds them.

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

/// Whether `file` can be a program: it begins as one, and its end is there. ⚠ After a cut of the power a file may have its
/// name and its length and hold zeros, all of it or from some place on.
pub fn is_program(file: &Path) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    let look = || -> io::Result<bool> {
        let mut file = fs::File::open(file)?;
        let (mut begins, mut end) = ([0u8; 2], vec![]);
        file.read_exact(&mut begins)?;
        // Longer than what a linker fills up with zeros.
        let from = file.metadata()?.len().saturating_sub(4096);
        file.seek(SeekFrom::Start(from))?;
        file.read_to_end(&mut end)?;
        Ok(&begins == b"MZ" && end.iter().any(|b| *b != 0))
    };
    look().unwrap_or(false)
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Did {
    Kept,
    /// X has no program on the disk, or a file that is none: the install that repairs it is not refused for that.
    Nothing,
    /// The till runs the version kept before, so X is one that failed there: the version kept stays.
    Stays,
}

/// Copies the installed program of X (`from`) to `previous\`. `runs`: whether the till runs the program there now
/// (`in_use.rs`). `by`: the ProductCode of the installer that asks. `through`: [`on_disk`].
pub fn keep(from: &Path, install_dir: &Path, by: &str, runs: impl Fn(&Path) -> bool, through: impl Fn(&Path) -> io::Result<()>) -> io::Result<Did> {
    if !is_program(from) {
        return Ok(Did::Nothing);
    }
    let kept = Kept::of(install_dir);
    // ⚠ This very install, cut off after it had kept X and gone on with: what is installed by now may be Y itself. One that
    // another version's install left behind is no such thing: that one is over, and X is what it installed.
    let left_behind = kept.program().is_file() && (kept.part("old").exists() || kept.part("first").exists());
    if left_behind && fs::read_to_string(kept.part("by")).is_ok_and(|b| b == by) {
        return Ok(Did::Kept);
    }
    fs::create_dir_all(&kept.dir)?;
    if kept.part("old").exists() {
        if left_behind && !same(from, &kept.program())? {
            // That install came through but for its commit, so what it kept is the version before `from`.
            commit(install_dir)?;
        } else {
            // It was cut off before it changed `from`: the version kept before is the one to go on from.
            fs::rename(kept.part("old"), kept.program())?;
        }
    }
    for left in ["first", "by", "new", "gone"] {
        // `gone` still runs, perhaps: it is only in the way of the next one.
        let gone = remove(&kept.part(left));
        if left != "gone" {
            gone?;
        }
    }
    // ⚠ With no `.old` and no `.first` the undo and the commit change nothing.
    if kept.program().is_file() && runs(&kept.program()) {
        return Ok(Did::Stays);
    }
    fs::copy(from, kept.part("new"))?;
    // ⚠ Before its name says that it is whole, and before X is removed: the power may go in between.
    through(&kept.part("new"))?;
    // ⚠ Before `.old` or `.first`, which mean nothing without it, and as whole on the disk.
    fs::write(kept.part("by"), by)?;
    through(&kept.part("by"))?;
    if kept.program().exists() {
        fs::rename(kept.program(), kept.part("old"))?;
    } else {
        fs::write(kept.part("first"), b"")?;
    }
    fs::rename(kept.part("new"), kept.program())?;
    Ok(Did::Kept)
}

fn same(a: &Path, b: &Path) -> io::Result<bool> {
    Ok(fs::metadata(a)?.len() == fs::metadata(b)?.len() && fs::read(a)? == fs::read(b)?)
}

/// Windows writes a file's bytes some seconds after the program that wrote them: this returns once they are on the disk.
pub fn on_disk(file: &Path) -> io::Result<()> {
    fs::File::options().write(true).open(file)?.sync_all()
}

/// The install failed: `previous\` as it was before [`keep`], however far that came. `false`: nothing was changed, since
/// no program is installed and the one kept is all this till has (an install that was cut off, then failed again).
pub fn undo(install_dir: &Path) -> io::Result<bool> {
    let kept = Kept::of(install_dir);
    if kept.program().is_file() && !is_program(&install_dir.join(PROGRAM)) {
        return Ok(false);
    }
    remove(&kept.part("new"))?;
    if kept.part("old").exists() {
        fs::rename(kept.part("old"), kept.program())?;
    } else if kept.part("first").exists() {
        remove(&kept.program())?;
        remove(&kept.part("first"))?;
    }
    remove(&kept.part("by"))?;
    // Only when it is empty.
    let _ = fs::remove_dir(&kept.dir);
    Ok(true)
}

/// The install is done: the version kept before goes.
pub fn commit(install_dir: &Path) -> io::Result<()> {
    let kept = Kept::of(install_dir);
    remove(&kept.part("first"))?;
    if remove(&kept.part("old")).is_err() {
        // It runs. Out of the way, so that no later undo takes it for its own.
        fs::rename(kept.part("old"), kept.part("gone"))?;
    }
    remove(&kept.part("by"))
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
    use crate::in_use;

    fn keep(from: &Path, install_dir: &Path) -> io::Result<Did> {
        keep_by("{Y}", from, install_dir)
    }
    /// By the installer with this ProductCode.
    fn keep_by(by: &str, from: &Path, install_dir: &Path) -> io::Result<Did> {
        super::keep(from, install_dir, by, |_| false, on_disk)
    }

    #[test]
    fn the_version_a_till_went_back_to_is_never_lost_whatever_comes() {
        let t = Till::new("back");
        let data = t.0.join("data");
        let kept = t.0.join(FOLDER).join(PROGRAM);
        let next = |version: &str, failed: bool| {
            let installed = t.installed(version);
            let did = super::keep(&installed, &t.0, version, |p| in_use::says(&data, p, &installed), on_disk).unwrap();
            if failed { undo(&t.0).map(|_| ()) } else { commit(&t.0) }.unwrap();
            did
        };
        assert_eq!(next("X, which works", false), Did::Kept);
        // Y failed here, and the till runs X from previous\. Z's install fails, then goes through. Z fails too, and the
        // till goes back again: the same with the next one.
        in_use::say(&data, &kept, &t.installed("Y")).unwrap();
        for (version, failed) in [("Y", true), ("Y", false)] {
            assert_eq!(next(version, failed), Did::Stays);
            assert_eq!(t.previous(), only("X, which works"));
        }
        in_use::say(&data, &kept, &t.installed("Z, too")).unwrap();
        assert_eq!(next("Z, too", false), Did::Stays);
        assert_eq!(t.previous(), only("X, which works"));
        // The installed one is proven: it is kept from the next on.
        in_use::say(&data, &kept, &t.installed("V is good")).unwrap();
        in_use::over(&data).unwrap();
        in_use::over(&data).unwrap();
        assert_eq!(next("V is good", false), Did::Kept);
        assert_eq!(t.previous(), only("V is good"));
    }

    /// The word is of the installed version that failed, not of every one after it.
    #[test]
    fn a_word_left_over_holds_no_later_version_back() {
        let t = Till::new("left-over");
        let data = t.0.join("data");
        let kept = t.0.join(FOLDER).join(PROGRAM);
        let next = |version: &str| {
            let installed = t.installed(version);
            let did = super::keep(&installed, &t.0, version, |p| in_use::says(&data, p, &installed), on_disk).unwrap();
            commit(&t.0).unwrap();
            did
        };
        assert_eq!(next("X"), Did::Kept);
        in_use::say(&data, &kept, &t.installed("Y failed")).unwrap();
        assert_eq!(next("Y failed"), Did::Stays);
        assert_eq!(next("Z is another one"), Did::Kept);
        assert_eq!(t.previous(), only("Z is another one"));
        // After an install that was cut off there is no installed one, and that is said too.
        fs::remove_file(t.0.join(PROGRAM)).unwrap();
        in_use::say(&data, &kept, &t.0.join(PROGRAM)).unwrap();
        assert!(in_use::says(&data, &kept, &t.0.join(PROGRAM)));
        assert!(!in_use::says(&data, &kept, &t.installed("V")));
    }

    #[test]
    fn a_word_of_another_file_or_one_that_cannot_be_read_keeps_nothing() {
        let t = Till::new("stale");
        let kept = t.installed("X");
        let failed = t.0.join("failed.exe");
        fs::write(&failed, "Y").unwrap();
        assert!(!in_use::says(&t.0, &kept, &failed));
        in_use::say(&t.0, &kept, &failed).unwrap();
        assert!(in_use::says(&t.0, &kept, &failed));
        t.installed("another version");
        assert!(!in_use::says(&t.0, &kept, &failed));
        t.installed("X");
        // The last is right, and longer than any two lengths.
        for text in ["", "3", "one 1", "3 1 1", "1 3", &format!("3 1{}", " ".repeat(40))] {
            fs::write(t.0.join("LGR Desktop").join("runs-previous"), text).unwrap();
            assert!(!in_use::says(&t.0, &kept, &failed), "{text}");
        }
        assert!(in_use::say(&t.0, &t.0.join("none"), &failed).is_err());
    }

    /// The folder is the shell's, and the installer reads one file in it.
    #[cfg(windows)]
    #[test]
    fn a_word_behind_a_link_or_in_no_file_is_not_read() {
        let t = Till::new("link");
        let kept = t.installed("X");
        let (there, here) = (t.0.join("elsewhere"), t.0.join("data"));
        in_use::say(&there, &kept, &kept).unwrap();
        assert!(in_use::says(&there, &kept, &kept));
        fs::create_dir_all(&here).unwrap();
        let link = here.join("LGR Desktop");
        let made = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&link).arg(there.join("LGR Desktop")).output().unwrap();
        assert!(made.status.success(), "{made:?}");
        assert_eq!(fs::read_to_string(link.join("runs-previous")).unwrap(), "3 3", "the link leads there");
        assert!(!in_use::says(&here, &kept, &kept));
        fs::remove_dir(&link).unwrap();
        fs::create_dir_all(link.join("runs-previous")).unwrap();
        assert!(!in_use::says(&here, &kept, &kept), "a folder in its place");
        assert!(in_use::open(Path::new(r"\\.\NUL")).is_err(), "no file of a disk");
    }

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
            fs::write(&at, format!("MZ{version}")).unwrap();
            at
        }
        fn previous(&self) -> Vec<(String, String)> {
            let Ok(dir) = fs::read_dir(self.0.join(FOLDER)) else { return vec![] };
            let mut all: Vec<_> = dir
                .map(|f| f.unwrap())
                .map(|f| (f.file_name().into_string().unwrap(), fs::read_to_string(f.path()).unwrap().trim_start_matches("MZ").to_string()))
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
        assert_eq!(keep(&t.installed("X"), &t.0).unwrap(), Did::Kept);
        commit(&t.0).unwrap();
        assert_eq!(t.previous(), only("X"));
        assert_eq!(keep(&t.installed("Y"), &t.0).unwrap(), Did::Kept);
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
    fn an_install_cut_off_after_its_own_file_keeps_x_when_it_is_run_again() {
        for older in [None, Some("W")] {
            let t = Till::new(&format!("again-{}", older.is_some()));
            if let Some(w) = older {
                keep(&t.installed(w), &t.0).unwrap();
                commit(&t.0).unwrap();
            }
            keep(&t.installed("X"), &t.0).unwrap();
            // Y's file is there, the power goes, and Windows goes on with the install.
            assert_eq!(keep(&t.installed("Y"), &t.0).unwrap(), Did::Kept);
            commit(&t.0).unwrap();
            assert_eq!(t.previous(), only("X"), "older: {older:?}");
            // And the next one keeps Y, as ever.
            keep_by("{Z}", &t.0.join(PROGRAM), &t.0).unwrap();
            commit(&t.0).unwrap();
            assert_eq!(t.previous(), only("Y"));
        }
    }

    /// The power went after Y was installed and before its commit was done, and nobody ran Y again. Then Z comes.
    #[test]
    fn what_another_install_left_behind_is_no_sign_that_this_one_kept_anything() {
        for (older, failed) in [(None, false), (Some("W"), false), (None, true), (Some("W"), true)] {
            let t = Till::new(&format!("left-{}-{failed}", older.is_some()));
            if let Some(w) = older {
                keep_by("{X}", &t.installed(w), &t.0).unwrap();
                commit(&t.0).unwrap();
            }
            keep_by("{Y}", &t.installed("X"), &t.0).unwrap();
            assert_eq!(keep_by("{Z}", &t.installed("Y"), &t.0).unwrap(), Did::Kept);
            if failed {
                assert!(undo(&t.0).unwrap());
            } else {
                commit(&t.0).unwrap();
            }
            assert_eq!(t.previous(), only(if failed { "X" } else { "Y" }), "older: {older:?}, Z failed: {failed}");
        }
    }

    #[test]
    fn an_install_cut_off_before_it_changed_x_costs_the_version_kept_before_nothing() {
        let t = Till::new("before");
        keep_by("{X}", &t.installed("W"), &t.0).unwrap();
        commit(&t.0).unwrap();
        keep_by("{Y}", &t.installed("X"), &t.0).unwrap();
        // X is still the one installed when Z comes, and Z fails.
        keep_by("{Z}", &t.installed("X"), &t.0).unwrap();
        undo(&t.0).unwrap();
        assert_eq!(t.previous(), only("W"));
    }

    #[test]
    fn a_file_of_zeros_is_never_taken_for_a_program() {
        let t = Till::new("zeros");
        let at = t.0.join(PROGRAM);
        let mut half = b"MZ".to_vec();
        half.resize(20_000, 1);
        fs::write(&at, &half).unwrap();
        assert!(is_program(&at));
        half[9_000..].fill(0);
        for none in [vec![], b"M".to_vec(), vec![0; 20_000], [vec![0; 20_000], b"end".to_vec()].concat(), half] {
            keep(&t.installed("X"), &t.0).unwrap();
            fs::write(&at, &none).unwrap();
            assert!(!is_program(&at));
            // It is not kept in the place of X, and an undo takes it for no program of this till.
            assert_eq!(keep_by("{Z}", &at, &t.0).unwrap(), Did::Nothing);
            assert!(!undo(&t.0).unwrap());
            assert_eq!(fs::read(t.0.join(FOLDER).join(PROGRAM)).unwrap(), b"MZX");
        }
        assert!(!is_program(&t.0), "a folder");
    }

    /// As a program of the till's user can: it asks to be told before anybody else opens the file, and never answers.
    #[cfg(windows)]
    #[test]
    fn a_word_that_somebody_holds_makes_nobody_wait() {
        use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
        use windows_sys::Win32::System::{Ioctl::FSCTL_REQUEST_OPLOCK_LEVEL_1, Threading::CreateEventW, IO::{DeviceIoControl, OVERLAPPED}};
        let t = Till::new("held");
        let kept = t.installed("X");
        in_use::say(&t.0, &kept, &kept).unwrap();
        const OVERLAPPED_FILE: u32 = 0x4000_0000;
        let held = fs::File::options().read(true).custom_flags(OVERLAPPED_FILE).open(t.0.join("LGR Desktop").join("runs-previous")).unwrap();
        let mut over: OVERLAPPED = unsafe { std::mem::zeroed() };
        over.hEvent = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        let (none, mut n) = (std::ptr::null_mut(), 0);
        let asked = unsafe { DeviceIoControl(held.as_raw_handle().cast(), FSCTL_REQUEST_OPLOCK_LEVEL_1, none, 0, none, 0, &mut n, &mut over) };
        assert_eq!((asked, io::Error::last_os_error().raw_os_error()), (0, Some(997)), "it is held");
        let (said, says) = std::sync::mpsc::channel();
        let data = t.0.clone();
        std::thread::spawn(move || said.send(in_use::says(&data, &kept, &kept)));
        let answer = says.recv_timeout(std::time::Duration::from_secs(5));
        drop(held);
        assert_eq!(answer, Ok(false), "it is read as nothing, at once");
        assert!(in_use::says(&t.0, &t.0.join(PROGRAM), &t.0.join(PROGRAM)), "and is read once it is free");
    }

    #[test]
    fn an_undo_never_takes_the_only_program_of_a_till() {
        for older in [None, Some("W")] {
            let t = Till::new(&format!("only-{}", older.is_some()));
            if let Some(w) = older {
                keep(&t.installed(w), &t.0).unwrap();
                commit(&t.0).unwrap();
            }
            keep(&t.installed("X"), &t.0).unwrap();
            fs::remove_file(t.0.join(PROGRAM)).unwrap();
            assert_eq!(keep(&t.0.join(PROGRAM), &t.0).unwrap(), Did::Nothing);
            assert!(!undo(&t.0).unwrap());
            assert_eq!(fs::read_to_string(t.0.join(FOLDER).join(PROGRAM)).unwrap(), "MZX");
            // The next install that is done leaves that one alone.
            t.installed("Y");
            commit(&t.0).unwrap();
            assert_eq!(t.previous(), only("X"));
        }
    }

    #[test]
    fn what_is_kept_is_on_the_disk_before_it_takes_its_name() {
        let t = Till::new("through");
        keep(&t.installed("W"), &t.0).unwrap();
        commit(&t.0).unwrap();
        let seen = std::cell::RefCell::new(vec![]);
        let x = t.installed("X");
        super::keep(&x, &t.0, "{Y}", |_| false, |file| {
            seen.borrow_mut().push((file.to_path_buf(), t.previous()));
            on_disk(file)
        })
        .unwrap();
        let (new, by) = (format!("{PROGRAM}.new"), format!("{PROGRAM}.by"));
        let first = vec![(PROGRAM.into(), "W".into()), (new.clone(), "X".into())];
        let then = vec![(PROGRAM.into(), "W".into()), (by.clone(), "{Y}".into()), (new.clone(), "X".into())];
        assert_eq!(*seen.borrow(), [(t.0.join(FOLDER).join(new), first), (t.0.join(FOLDER).join(by), then)]);
        commit(&t.0).unwrap();
        // One that cannot be written through is an install that fails, and nothing is lost.
        let y = t.installed("Y");
        assert!(super::keep(&y, &t.0, "{Z}", |_| false, |_| Err(io::Error::other("the disk"))).is_err());
        assert!(undo(&t.0).unwrap());
        assert_eq!(t.previous(), only("X"));
    }

    #[test]
    fn nothing_to_keep_is_no_refusal_and_an_uninstall_leaves_nothing() {
        let t = Till::new("none");
        assert_eq!(keep(&t.0.join(PROGRAM), &t.0).unwrap(), Did::Nothing);
        assert!(!t.0.join(FOLDER).exists());
        keep(&t.installed("X"), &t.0).unwrap();
        commit(&t.0).unwrap();
        fs::remove_file(t.0.join(PROGRAM)).unwrap();
        forget(&t.0).unwrap();
        assert!(!t.0.exists());
    }
}
