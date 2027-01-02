//! #1526: a till that showed the app when its update began shows it again after the restart.
//!
//! The shell keeps on disk whether its app window (`lgr-web`) is open, and the version that says so.
//! A start whose version is not the one kept is the start an update (or a way back) made: if the
//! window was open then, it opens again. Read off the version, not written by the install, so it holds
//! however the restart came: the shell's own install, the way back, a crash loop's rollback, and an
//! installer somebody else ran (per-machine, a package manager).
//!
//! ⚠ The same version starting again is a reboot, a quit or a crash: `openLgrOnLaunch` alone rules
//! there. ⚠ And never for another server than the one the window showed: a till whose pairing changed
//! starts on the shell's own page. A server that does not answer is no reason to stay there: the window
//! opens on the "unreachable" page, which tries again until the server answers (`web::open`).

use std::path::{Path, PathBuf};

/// What the shell's window was, as the version that ran said it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Shown {
    pub version: String,
    pub server: String,
    pub open: bool,
}

pub fn path_in(dir: &Path) -> PathBuf {
    dir.join("window-state.json")
}

/// ⚠ An unreadable file is "nothing kept": the till starts on the shell's page, as before #1526.
pub fn read(path: &Path) -> Option<Shown> {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok())
}

/// Keep `shown`, written only when it differs from what is on disk.
pub fn keep(path: &Path, shown: &Shown) -> Result<(), String> {
    if read(path).as_ref() == Some(shown) {
        return Ok(());
    }
    let text = serde_json::to_string(shown).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text).and_then(|()| std::fs::rename(&tmp, path)).map_err(|e| e.to_string())
}

/// Whether this start opens the app because an update restarted a till that showed it.
pub fn after_update(kept: Option<&Shown>, running: &str, server: &str) -> bool {
    kept.is_some_and(|k| k.open && k.version != running && !server.is_empty() && k.server == server)
}

/// A crash-looping `running` hands over to the version before it. It never kept its own window (nothing
/// is kept before the UI is up), so what is kept is still the word of the very version gone back to:
/// named as `running`'s, that version's start reads it as the start an update made. What was kept is the answer.
pub fn hand_back(path: &Path, running: &str) -> Option<Shown> {
    let was = read(path)?;
    let _ = keep(path, &Shown { version: running.to_string(), ..was.clone() });
    Some(was)
}

/// It hands over to nobody after all, and starts itself: what was kept stands, or this start would not show the app.
pub fn not_handed_back(path: &Path, was: Option<Shown>) {
    if let Some(was) = was {
        let _ = keep(path, &was);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SRV: &str = "https://10.0.0.1:4443";

    fn shown(version: &str, open: bool) -> Shown {
        Shown { version: version.into(), server: SRV.into(), open }
    }

    fn file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lgr-1526-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        path_in(&dir)
    }

    #[test]
    fn an_update_shows_the_app_again_only_where_it_was_shown() {
        assert!(after_update(Some(&shown("0.1.18", true)), "0.1.19", SRV));
        // A way back is an update too.
        assert!(after_update(Some(&shown("0.1.19", true)), "0.1.18", SRV));
        assert!(!after_update(Some(&shown("0.1.18", false)), "0.1.19", SRV), "it stood on the overview");
        assert!(!after_update(None, "0.1.19", SRV));
    }

    #[test]
    fn a_plain_restart_and_another_pairing_stay_on_the_overview() {
        assert!(!after_update(Some(&shown("0.1.19", true)), "0.1.19", SRV), "a reboot, a quit, a crash");
        assert!(!after_update(Some(&shown("0.1.18", true)), "0.1.19", "https://10.0.0.2:4443"), "another server");
        assert!(!after_update(Some(&Shown { server: String::new(), ..shown("0.1.18", true) }), "0.1.19", ""), "no pairing");
    }

    #[test]
    fn a_crash_loop_s_way_back_shows_the_app_again() {
        let p = file("crash");
        keep(&p, &shown("0.1.18", true)).unwrap();
        // 0.1.19 starts three times and never reaches its UI: each start shows the app, none keeps a word.
        for _ in 0..3 {
            assert!(after_update(read(&p).as_ref(), "0.1.19", SRV));
        }
        let was = hand_back(&p, "0.1.19");
        assert!(after_update(read(&p).as_ref(), "0.1.18", SRV));
        // Its installer did not start: 0.1.19 starts once more, and shows the app.
        not_handed_back(&p, was);
        assert!(after_update(read(&p).as_ref(), "0.1.19", SRV));
        // One that stood on the overview still does.
        keep(&p, &shown("0.1.18", false)).unwrap();
        hand_back(&p, "0.1.19");
        assert!(!after_update(read(&p).as_ref(), "0.1.18", SRV));
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn what_is_kept_reads_back_and_a_broken_file_is_nothing_kept() {
        let p = file("keep");
        assert_eq!(read(&p), None);
        let was = hand_back(&p, "0.1.19");
        not_handed_back(&p, was);
        assert_eq!(read(&p), None, "nothing kept is nothing to hand back");
        keep(&p, &shown("0.1.19", true)).unwrap();
        assert_eq!(read(&p), Some(shown("0.1.19", true)));
        std::fs::write(&p, "{").unwrap();
        assert_eq!(read(&p), None);
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }
}
