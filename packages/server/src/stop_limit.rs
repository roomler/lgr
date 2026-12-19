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
//! it), it wakes the helper. A drop-in that says the limit is left alone and nothing is woken.
//!
//! B44 W6m (the fresh review of #1375, F4): each run of the helper also looks for an update
//! (`helper::try_update`), which the supervisor's own wakes keep to one an hour for a candidate whose
//! last attempt failed (#952, `updates::next_try`). So this wakes the helper only while its unit is
//! idle (`systemctl show`'s `ActiveState`, [`HelperRun`]: a wake while it runs would merge into that
//! run), and stops at the first run that began after its wake (another `InvocationID`) and ended
//! with the drop-in still saying otherwise ([`Asked::NotKept`]): that run could not write it (its log
//! says why), and waking again would only look for the update again. A wake that started no run (the
//! same id, idle) is made again, every [`EVERY`], [`WAKES`] times at most; a unit it cannot read
//! wakes nothing ([`Asked::Unseen`]).
//!
//! B44 W6m (F3): only where systemd runs the machine and the server is installed ([`wanted`]): in the
//! image, or a Linux with no systemd, there is no unit and no helper to wake (`updates.rs#Elsewhere`,
//! `helper.rs#begin`).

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
    /// [`WAKES`] wakes that started no run of the helper, and the drop-in still does not say the limit.
    GaveUp,
    /// A run of the helper woken for it ended, and the drop-in still does not say the limit (the
    /// helper's log says why): not woken again (#952's throttle on its look for an update).
    NotKept { wakes: u32 },
    /// The helper's unit could not be read: nothing is woken blind.
    Unseen,
}

/// B44 W6m (F3): the install root the start asks for the stop limit with, when it asks at all: only
/// where systemd runs the machine (`systemd`, `pointer::has_systemd`) and the server is installed.
pub fn wanted(systemd: bool, root: Option<Root>) -> Option<Root> {
    root.filter(|_| systemd)
}

/// B44 W6m (F4): one look at the update helper's unit: the id of its latest run (`InvocationID`,
/// empty before any) and whether a run is going on (a oneshot: `activating` while it runs, then
/// `inactive` or `failed`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HelperRun {
    pub id: String,
    pub running: bool,
}

impl HelperRun {
    /// From `systemctl show <unit> --property=InvocationID,ActiveState`.
    pub fn from_show(text: &str) -> Self {
        let mut run = HelperRun { id: String::new(), running: false };
        for line in text.lines() {
            match line.trim().split_once('=') {
                Some(("InvocationID", v)) => run.id = v.to_string(),
                Some(("ActiveState", v)) => run.running = matches!(v, "activating" | "active" | "reloading" | "deactivating"),
                _ => {}
            }
        }
        run
    }
}

/// The helper's unit as `systemctl show` says it, which the service user may read.
#[cfg(target_os = "linux")]
fn helper_run() -> Result<HelperRun> {
    crate::pointer::systemctl(&["show", crate::pointer::HELPER_UNIT, "--property=InvocationID,ActiveState"]).map(|t| HelperRun::from_show(&t))
}

/// What the start of the service runs, on Linux under systemd (`main.rs`, [`wanted`]): [`ask`] with
/// the drop-in's path, the helper's wake and its unit. Kept for the round, as a service is
/// (`Supervisor::add_service`).
#[cfg(target_os = "linux")]
pub async fn run(root: Root, version: String, data: std::path::PathBuf) {
    let file = Path::new(crate::service::STOP_LIMIT_DROPIN);
    let still = "the service's stop limit is still not beside its unit: a stop that waits for a fiscal operation may be cut at the unit's own limit until the update helper writes it";
    match ask(&root, &version, file, EVERY, || crate::pointer::wake_helper(&data), helper_run).await {
        Asked::Kept { wakes: 0 } | Asked::GoneBack => {}
        Asked::Kept { wakes } => tracing::info!(wakes, file = crate::service::STOP_LIMIT_DROPIN, "the update helper wrote the service's stop limit beside its unit"),
        Asked::GaveUp => tracing::warn!(wakes = WAKES, file = crate::service::STOP_LIMIT_DROPIN, "{still} (no run of it started)"),
        Asked::NotKept { wakes } => tracing::warn!(wakes, file = crate::service::STOP_LIMIT_DROPIN, "{still} (its run ended without it: its log says why)"),
        Asked::Unseen => tracing::warn!(file = crate::service::STOP_LIMIT_DROPIN, "{still} (its unit could not be read)"),
    }
}

/// [`run`], with the drop-in's path, the pause, the wake and the look at the helper's unit passed in.
pub async fn ask<W, H>(root: &Root, version: &str, file: &Path, every: Duration, wake: W, helper: H) -> Asked
where
    W: Fn() -> Result<()>,
    H: Fn() -> Result<HelperRun>,
{
    let mut wakes = 0;
    // The helper's latest run when it was last woken: a run the wake started has another id.
    let mut woken: Option<String> = None;
    loop {
        if crate::service::stop_limit_kept(file) {
            return Asked::Kept { wakes };
        }
        match UpdateState::load(root) {
            Ok(s) if crate::migration_hold::gone_back(&s, version) => return Asked::GoneBack,
            Ok(s) if crate::migration_hold::confirmed(&s, version) => {
                let now = match helper() {
                    Ok(now) => now,
                    Err(e) => {
                        tracing::warn!(error = %format!("{e:#}"), "the update helper's unit could not be read: it is not woken for the service's stop limit");
                        return Asked::Unseen;
                    }
                };
                // A run going on: it keeps the drop-in at its start, or is the version before's,
                // and ends; looked at again.
                if !now.running {
                    if woken.as_ref().is_some_and(|id| *id != now.id) {
                        return Asked::NotKept { wakes };
                    }
                    if wakes == WAKES {
                        return Asked::GaveUp;
                    }
                    if let Err(e) = wake() {
                        tracing::warn!(error = %format!("{e:#}"), "the update helper could not be woken for the service's stop limit");
                    }
                    wakes += 1;
                    woken = Some(now.id);
                }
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
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::Arc;

    fn state(lkg: &str, attempting: Option<&str>) -> UpdateState {
        UpdateState {
            current: attempting.unwrap_or(lkg).into(),
            last_known_good: lkg.into(),
            previous: String::new(),
            attempting: attempting.map(|v| Attempt { version: v.into(), from: lkg.into(), at: 1, by: "helper".into() }),
            failed: vec![],
            ..Default::default()
        }
    }

    /// A fake helper and its unit. Wake `n` (from 1) is lost (starts no run) while `n < runs_from`;
    /// from `runs_from` on (0: never) each wake starts a run that ends at once, and writes the
    /// drop-in when `writes` is set. `busy`: a run is going on (no wake made then).
    #[derive(Clone)]
    struct Fake {
        file: std::path::PathBuf,
        runs_from: u32,
        writes: bool,
        woken: Arc<AtomicU32>,
        runs: Arc<AtomicU32>,
        busy: Arc<AtomicBool>,
    }

    impl Fake {
        fn new(file: &Path, runs_from: u32, writes: bool) -> Self {
            Fake { file: file.to_path_buf(), runs_from, writes, woken: Arc::default(), runs: Arc::default(), busy: Arc::default() }
        }
        fn wake(&self) -> impl Fn() -> Result<()> {
            let f = self.clone();
            move || {
                assert!(!f.busy.load(Ordering::SeqCst), "never woken while a run goes on");
                let n = f.woken.fetch_add(1, Ordering::SeqCst) + 1;
                if f.runs_from != 0 && n >= f.runs_from {
                    f.runs.fetch_add(1, Ordering::SeqCst);
                    if f.writes {
                        std::fs::create_dir_all(f.file.parent().unwrap())?;
                        std::fs::write(&f.file, crate::service::stop_limit_dropin())?;
                    }
                }
                Ok(())
            }
        }
        fn unit(&self) -> impl Fn() -> Result<HelperRun> {
            let f = self.clone();
            move || Ok(HelperRun { id: format!("run-{}", f.runs.load(Ordering::SeqCst)), running: f.busy.load(Ordering::SeqCst) })
        }
        fn woken(&self) -> u32 {
            self.woken.load(Ordering::SeqCst)
        }
    }

    /// B44 W6: after the switch INTO this version is confirmed, the start wakes the helper until the
    /// drop-in says the limit (a wake that started no run is made again); nothing while the switch is
    /// watched. B44 W6m (F4): nothing while a run of the helper goes on.
    #[tokio::test]
    async fn a_confirmed_start_wakes_the_helper_until_the_drop_in_says_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        let file = dir.path().join("lgr-server.service.d").join("stop-limit.conf");
        state("0.1.12", Some("0.1.14")).save(&root).unwrap();
        let fake = Fake::new(&file, 3, true);
        fake.busy.store(true, Ordering::SeqCst);
        let task = {
            let (root, file, wake, unit) = (root.clone(), file.clone(), fake.wake(), fake.unit());
            tokio::spawn(async move { ask(&root, "0.1.14", &file, Duration::from_millis(10), wake, unit).await })
        };
        // Watched by the version before's helper: nothing is woken.
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(fake.woken(), 0);
        // Confirmed, the version before's run still going: nothing yet.
        state("0.1.14", None).save(&root).unwrap();
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(fake.woken(), 0);
        // Ended: woken until its helper wrote it (two wakes lost, the third ran and wrote).
        fake.busy.store(false, Ordering::SeqCst);
        assert_eq!(task.await.unwrap(), Asked::Kept { wakes: 3 });
        assert_eq!(fake.woken(), 3);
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
        let fake = Fake::new(&file, 0, false);
        for _ in 0..2 {
            assert_eq!(ask(&root, "0.1.14", &file, Duration::from_millis(1), fake.wake(), fake.unit()).await, Asked::Kept { wakes: 0 });
        }
        assert_eq!(fake.woken(), 0);
        std::fs::write(&file, "[Service]\nTimeoutStopSec=30\n").unwrap();
        let fake = Fake::new(&file, 1, true);
        assert_eq!(ask(&root, "0.1.14", &file, Duration::from_millis(1), fake.wake(), fake.unit()).await, Asked::Kept { wakes: 1 });
    }

    /// B44 W6: wakes that start no run are made [`WAKES`] times, then no more; a version gone back
    /// from asks nothing.
    #[tokio::test]
    async fn the_wakes_are_bounded_and_a_version_gone_back_from_asks_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        let file = dir.path().join("stop-limit.conf");
        state("0.1.14", None).save(&root).unwrap();
        let fake = Fake::new(&file, 0, false);
        assert_eq!(ask(&root, "0.1.14", &file, Duration::from_millis(1), fake.wake(), fake.unit()).await, Asked::GaveUp);
        assert_eq!(fake.woken(), WAKES);
        let mut gone = state("0.1.12", None);
        gone.failed.push(crate::install::Failure { version: "0.1.14".into(), at: 1, reason: "it did not run cleanly".into() });
        gone.save(&root).unwrap();
        let fake = Fake::new(&file, 0, false);
        assert_eq!(ask(&root, "0.1.14", &file, Duration::from_millis(1), fake.wake(), fake.unit()).await, Asked::GoneBack);
        assert_eq!(fake.woken(), 0);
    }

    /// B44 W6m (the fresh review of #1375, F4): a run of the helper the wake started that ended without
    /// the drop-in (it could not write it) is not followed by another wake: each run also looks for an
    /// update, which #952 keeps to one an hour for a candidate that failed. A unit that cannot be read
    /// wakes nothing.
    #[tokio::test]
    async fn a_run_that_ended_without_the_drop_in_is_not_woken_again() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        let file = dir.path().join("stop-limit.conf");
        state("0.1.14", None).save(&root).unwrap();
        let fake = Fake::new(&file, 1, false);
        assert_eq!(ask(&root, "0.1.14", &file, Duration::from_millis(1), fake.wake(), fake.unit()).await, Asked::NotKept { wakes: 1 });
        assert_eq!(fake.woken(), 1);
        // One wake lost first, then a run that ends without it: two wakes, one run.
        let fake = Fake::new(&file, 2, false);
        assert_eq!(ask(&root, "0.1.14", &file, Duration::from_millis(1), fake.wake(), fake.unit()).await, Asked::NotKept { wakes: 2 });
        assert_eq!(fake.runs.load(Ordering::SeqCst), 1);
        let fake = Fake::new(&file, 1, true);
        let unseen = || -> Result<HelperRun> { anyhow::bail!("systemctl: no such unit") };
        assert_eq!(ask(&root, "0.1.14", &file, Duration::from_millis(1), fake.wake(), unseen).await, Asked::Unseen);
        assert_eq!(fake.woken(), 0);
    }

    /// B44 W6m (F4): the helper's unit as `systemctl show` says it.
    #[test]
    fn the_helpers_unit_is_read_from_systemctl_show() {
        let run = |text: &str| HelperRun::from_show(text);
        assert_eq!(run("InvocationID=ab12\nActiveState=activating\n"), HelperRun { id: "ab12".into(), running: true });
        assert_eq!(run("ActiveState=inactive\nInvocationID=ab12\n"), HelperRun { id: "ab12".into(), running: false });
        assert_eq!(run("InvocationID=\nActiveState=failed\n"), HelperRun { id: String::new(), running: false });
    }

    /// B44 W6m (the fresh review of #1375, F3): asked only where systemd runs the machine and the server
    /// is installed (no unit and no helper in the image or a Linux without systemd), and the start of
    /// the service on Linux runs [`run`] through that gate (the seam: `main.rs` names it under the same
    /// `cfg` as the night restart, with this version and its install root).
    #[test]
    fn the_start_of_the_service_asks_for_the_stop_limit_under_systemd_only() {
        let root = Root(std::path::PathBuf::from("/opt/lgr-server"));
        assert_eq!(wanted(true, Some(root.clone())), Some(root.clone()));
        assert_eq!(wanted(false, Some(root)), None);
        assert_eq!(wanted(true, None), None);
        let main = include_str!("main.rs").replace("\r\n", "\n");
        let at = main.find("stop_limit::run(").expect("the start runs stop_limit::run");
        let before = &main[..at];
        let gate = before.rfind("#[cfg(target_os = \"linux\")]").expect("under a cfg");
        assert!(before[gate..].lines().count() <= 4, "the cfg gates the call:\n{}", &main[gate..at + 80]);
        assert!(
            before[gate..].contains("if let Some(root) = stop_limit::wanted(pointer::has_systemd(), install::Root::here()) {"),
            "through the gate:\n{}",
            &main[gate..at + 80]
        );
        assert!(main[..gate].contains("supervisor::run("), "inside the supervisor's start");
    }
}
