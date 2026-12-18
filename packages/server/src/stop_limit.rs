//! B44 W6: the unit's stop limit, asked for by the service itself at its start, on Linux.
//!
//! The update helper writes the limit of a whole stop in a drop-in beside the unit at each of its
//! starts (`service::keep_stop_limit`, B44 W5), and the helper that runs is the last known good
//! version's. So the first switch INTO a version that writes it is watched by a helper that does
//! not, and once that version is confirmed the drop-in is still missing until its own helper first
//! runs (the next start of the service, or the next update due): a stop meanwhile (an operator's, a
//! reboot, a package's) has the old unit's 30 s, which cuts a stop that waits for a fiscal operation.
//!
//! ⚠ The service cannot write the drop-in itself: it runs as the service user (`User=lgr`), which
//! may neither write `/etc/systemd/system` nor ask systemd to read it again. What it may do is wake
//! the helper (`pointer::wake_helper`, the file `lgr-server-update.path` watches; a wake runs what a
//! start of the service runs: the helper looks for an update and installs one only at an open gate).
//! So at its start ([`run`]), while the drop-in does not say the limit (`service::stop_limit_kept`,
//! the comparison `keep_stop_limit` makes before it writes) and this version is the known good one
//! (`migration_hold::confirmed`: then the helper that runs is this version's, whose start writes
//! it), it wakes the helper. A wake while the helper runs is lost (its unit is a oneshot, and a path
//! unit's start of a unit already starting merges into it), so it wakes it again every [`EVERY`],
//! [`WAKES`] times at most. A drop-in that says the limit is left alone and nothing is woken.

#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use std::path::Path;
use std::time::Duration;

use anyhow::Result;

use crate::install::{Root, UpdateState};

/// How often the drop-in and the update state are read again.
pub const EVERY: Duration = Duration::from_secs(60);

/// How many times the helper is woken for the drop-in, at most, in one start of the service.
pub const WAKES: u32 = 10;

/// How a start's ask for the stop limit ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Asked {
    /// The drop-in says the limit, after this many wakes of the helper (none when it already did).
    Kept { wakes: u32 },
    /// This version was gone back from: the version gone back to keeps its own unit's limit.
    GoneBack,
    /// [`WAKES`] wakes, and the drop-in still does not say the limit (the helper's log says why).
    GaveUp,
}

/// What the start of the service runs, on Linux (`main.rs`): [`ask`] with the drop-in's path and the
/// helper's wake. Kept for the round, as a service is (`Supervisor::add_service`).
pub async fn run(root: Root, version: String, data: std::path::PathBuf) {
    let file = Path::new(crate::service::STOP_LIMIT_DROPIN);
    match ask(&root, &version, file, EVERY, || crate::pointer::wake_helper(&data)).await {
        Asked::Kept { wakes: 0 } | Asked::GoneBack => {}
        Asked::Kept { wakes } => tracing::info!(wakes, file = crate::service::STOP_LIMIT_DROPIN, "the update helper wrote the service's stop limit beside its unit"),
        Asked::GaveUp => tracing::warn!(
            wakes = WAKES,
            file = crate::service::STOP_LIMIT_DROPIN,
            "the service's stop limit is still not beside its unit: a stop that waits for a fiscal operation may be cut at the unit's own limit until the update helper writes it (its log says why)"
        ),
    }
}

/// [`run`], with the drop-in's path, the pause and the wake passed in.
pub async fn ask<W>(root: &Root, version: &str, file: &Path, every: Duration, wake: W) -> Asked
where
    W: Fn() -> Result<()>,
{
    let mut wakes = 0;
    loop {
        if crate::service::stop_limit_kept(file) {
            return Asked::Kept { wakes };
        }
        match UpdateState::load(root) {
            Ok(s) if crate::migration_hold::gone_back(&s, version) => return Asked::GoneBack,
            Ok(s) if crate::migration_hold::confirmed(&s, version) => {
                if wakes == WAKES {
                    return Asked::GaveUp;
                }
                if let Err(e) = wake() {
                    tracing::warn!(error = %format!("{e:#}"), "the update helper could not be woken for the service's stop limit");
                }
                wakes += 1;
            }
            // Watched (the helper that runs is the version before's, which does not write it), or the
            // state cannot be read: read again.
            _ => {}
        }
        tokio::time::sleep(every).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::install::Attempt;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Arc;

    fn state(lkg: &str, attempting: Option<&str>) -> UpdateState {
        UpdateState {
            current: attempting.unwrap_or(lkg).into(),
            last_known_good: lkg.into(),
            previous: String::new(),
            attempting: attempting.map(|v| Attempt { version: v.into(), from: lkg.into(), at: 1, by: "helper".into() }),
            failed: vec![],
        }
    }

    /// A helper that writes the drop-in at the `writes_at`-th wake (0: never), counting each wake.
    fn helper(file: &Path, writes_at: u32, woken: Arc<AtomicU32>) -> impl Fn() -> Result<()> {
        let file = file.to_path_buf();
        move || {
            let n = woken.fetch_add(1, Ordering::SeqCst) + 1;
            if n == writes_at {
                std::fs::create_dir_all(file.parent().unwrap())?;
                std::fs::write(&file, crate::service::stop_limit_dropin())?;
            }
            Ok(())
        }
    }

    /// B44 W6: after the switch INTO this version is confirmed, the start wakes the helper until the
    /// drop-in says the limit (a wake lost while the helper runs is made again); nothing while the
    /// switch is watched.
    #[tokio::test]
    async fn a_confirmed_start_wakes_the_helper_until_the_drop_in_says_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        let file = dir.path().join("lgr-server.service.d").join("stop-limit.conf");
        state("0.1.12", Some("0.1.14")).save(&root).unwrap();
        let woken = Arc::new(AtomicU32::new(0));
        let task = {
            let (root, file, wake) = (root.clone(), file.clone(), helper(&file, 3, woken.clone()));
            tokio::spawn(async move { ask(&root, "0.1.14", &file, Duration::from_millis(10), wake).await })
        };
        // Watched by the version before's helper: nothing is woken.
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(woken.load(Ordering::SeqCst), 0);
        // Confirmed: woken until its helper wrote it (two wakes lost, the third written).
        state("0.1.14", None).save(&root).unwrap();
        assert_eq!(task.await.unwrap(), Asked::Kept { wakes: 3 });
        assert_eq!(woken.load(Ordering::SeqCst), 3);
    }

    /// B44 W6: idempotent: a drop-in that says the limit wakes nothing, at any start; one that says
    /// otherwise (an older text) is asked for.
    #[tokio::test]
    async fn a_drop_in_that_says_the_limit_wakes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        let file = dir.path().join("stop-limit.conf");
        state("0.1.14", None).save(&root).unwrap();
        std::fs::write(&file, crate::service::stop_limit_dropin()).unwrap();
        let woken = Arc::new(AtomicU32::new(0));
        for _ in 0..2 {
            assert_eq!(ask(&root, "0.1.14", &file, Duration::from_millis(1), helper(&file, 0, woken.clone())).await, Asked::Kept { wakes: 0 });
        }
        assert_eq!(woken.load(Ordering::SeqCst), 0);
        std::fs::write(&file, "[Service]\nTimeoutStopSec=30\n").unwrap();
        assert_eq!(ask(&root, "0.1.14", &file, Duration::from_millis(1), helper(&file, 1, woken.clone())).await, Asked::Kept { wakes: 1 });
    }

    /// B44 W6: a helper that never writes it is woken [`WAKES`] times, then no more; a version gone
    /// back from asks nothing.
    #[tokio::test]
    async fn the_wakes_are_bounded_and_a_version_gone_back_from_asks_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        let file = dir.path().join("stop-limit.conf");
        state("0.1.14", None).save(&root).unwrap();
        let woken = Arc::new(AtomicU32::new(0));
        assert_eq!(ask(&root, "0.1.14", &file, Duration::from_millis(1), helper(&file, 0, woken.clone())).await, Asked::GaveUp);
        assert_eq!(woken.load(Ordering::SeqCst), WAKES);
        let mut gone = state("0.1.12", None);
        gone.failed.push(crate::install::Failure { version: "0.1.14".into(), at: 1, reason: "it did not run cleanly".into() });
        gone.save(&root).unwrap();
        let woken = Arc::new(AtomicU32::new(0));
        assert_eq!(ask(&root, "0.1.14", &file, Duration::from_millis(1), helper(&file, 0, woken.clone())).await, Asked::GoneBack);
        assert_eq!(woken.load(Ordering::SeqCst), 0);
    }

    /// B44 W6: the start of the service on Linux runs [`run`] (the seam: `main.rs` names it under
    /// the same `cfg` as the night restart, with this version and its install root).
    #[test]
    fn the_start_of_the_service_asks_for_the_stop_limit_on_linux() {
        let main = include_str!("main.rs").replace("\r\n", "\n");
        let at = main.find("stop_limit::run(").expect("the start runs stop_limit::run");
        let before = &main[..at];
        let gate = before.rfind("#[cfg(target_os = \"linux\")]").expect("under a cfg");
        assert!(before[gate..].lines().count() <= 4, "the cfg gates the call:\n{}", &main[gate..at + 80]);
        assert!(main[..gate].contains("supervisor::run("), "inside the supervisor's start");
    }
}
