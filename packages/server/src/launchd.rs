//! launchd as the service manager of a master on macOS (FR-20.147, B26): the calls `pointer.rs` makes
//! of systemd and of the Windows SCM, made of launchd. No rule of an update is here: what is
//! observed is a [`Observed`] like the other two, and `helper.rs` judges it by the same numbers.
//!
//! Two LaunchDaemons: `ai.lgrai.server` runs `<root>/current/lgr-server service run` as `_lgrserver`,
//! `ai.lgrai.server.update` runs `<root>/lkg/lgr-server update-helper` as root. The links are Linux's
//! (`pointer.rs`), so a switch is the same rename.
//!
//! What launchd does, measured on macOS 26.7 (2026-12-29), and what follows from it:
//! - ⚠ **`ExitTimeOut` is capped at 60 s**: 3600 in the plist reads back `exit timeout = 60`. After
//!   `kickstart -k`, `bootout` or a shutdown, launchd ends the supervisor 60 s after its SIGTERM. So
//!   the helper asks for a stop with `launchctl kill SIGTERM`, which starts no such clock, and
//!   `KeepAlive` starts the service again. And since launchd's own limit does not clear the long
//!   stop, the API keeps its short wait (`config::service_manager_runs_this` stays false here).
//! - ⚠ launchd does not say that a service is stopping after `launchctl kill` (`state = running`): the
//!   helper that asked remembers it ([`Jobs::asked`]). After `kickstart -k` it says `SIGTERMed`.
//! - ⚠ A crash more than `ThrottleInterval` after the start is started again AT ONCE: no look once a
//!   second sees it down. `runs` counts every start, an asked one too, and `last exit code` says how
//!   the run before ended: together they count crashes only ([`Jobs::observe`]).
//! - `kickstart` waits out `ThrottleInterval`, so the helper's is 10 s, under `HAND_OVER_GRACE`.
//! - `bootout` returns before the process has ended, and a `bootstrap` meanwhile fails: it is waited for.
//! - It ends the process it started and that one's group, and no other: the database and the API, each
//!   a session of its own (`child.rs`), outlive a supervisor that was killed. systemd ends the whole
//!   cgroup. So the service's start clears them first ([`leftovers`]).
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use crate::birth::Process;
use crate::pointer::Observed;
use anyhow::{Context, Result};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const LABEL: &str = "ai.lgrai.server";
pub const HELPER_LABEL: &str = "ai.lgrai.server.update";
pub const DAEMONS: &str = "/Library/LaunchDaemons";
/// The account the service runs as: it owns the data and nothing else.
pub const USER: &str = "_lgrserver";

/// The longest `ExitTimeOut` launchd honours.
pub const EXIT_LIMIT: Duration = Duration::from_secs(60);
/// How long a `bootout` is waited for: past [`EXIT_LIMIT`], at which launchd ends the process itself.
const GONE_WAIT: Duration = Duration::from_secs(75);
/// The mark `KeepAlive`'s `PathState` watches, under `<root>/update/` (root's alone): while it is there
/// launchd starts the helper again after its run ends. See [`Jobs::keep_helper_restart`].
pub const HELPER_RESTART_MARK: &str = "helper-restart";

/// Names the data folder in both definitions (`config.rs`).
const DATA_ENV: &str = "LGR_SERVER_DATA";

pub fn plist_of(label: &str) -> PathBuf {
    Path::new(DAEMONS).join(format!("{label}.plist"))
}

/// Text inside a plist's `<string>`: a data directory may hold an `&`.
pub fn xml(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// The helper's LaunchDaemon: at boot, whenever the service touches the wake file, and again after a
/// run that ended while the restart mark is there. Root, as the systemd unit is.
pub fn helper_plist(exe: &Path, root: &Path, data: &Path) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{HELPER_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>{exe}</string><string>update-helper</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>LGR_SERVER_DATA</key><string>{data}</string></dict>
  <key>RunAtLoad</key><true/>
  <!-- The service's user may touch this file. That only starts the helper, which reads nothing from it. -->
  <key>WatchPaths</key>
  <array><string>{data}/run/update-wake</string></array>
  <!-- There only while the update state marks what a run must take up. In a folder only root writes. -->
  <key>KeepAlive</key>
  <dict><key>PathState</key><dict><key>{root}/update/{HELPER_RESTART_MARK}</key><true/></dict></dict>
  <key>ThrottleInterval</key><integer>10</integer>
</dict>
</plist>
"#,
        exe = xml(&exe.display().to_string()),
        root = xml(&root.display().to_string()),
        data = xml(&data.display().to_string()),
    )
}

/// FR-20.149: a definition on disk brought up to `text`, which this version writes for the data folder it is given; `true`
/// when it was written. An update by the server itself runs no package's script and no `service install`, so what a
/// release changes in a LaunchDaemon came to no Mac that updates itself. ⚠ launchd goes on with the definition it
/// loaded: what is written counts from the Mac's next start, or after `service install`.
///
/// Kept of what is there: its environment (`environment`), which an administrator may add to (`service_env.rs`), the data
/// folder among it. A definition that is not there is not made (a removal), and one that does not read is left alone.
pub fn keep_definition(file: &Path, environment: &dyn Fn(&Path) -> Result<BTreeMap<String, String>>, text: &dyn Fn(&Path) -> String) -> Result<bool> {
    use std::io::Write;
    let said = match std::fs::read(file) {
        Ok(said) => said,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e).with_context(|| format!("reading {}", file.display())),
    };
    let mut vars = environment(file)?;
    let data = vars.remove(DATA_ENV).with_context(|| format!("{} names no data folder", file.display()))?;
    let own = format!("<key>{DATA_ENV}</key><string>{}</string>", xml(&data));
    let all = vars.iter().fold(own.clone(), |all, (k, v)| format!("{all}<key>{}</key><string>{}</string>", xml(k), xml(v)));
    let wanted = text(Path::new(&data)).replacen(&own, &all, 1);
    if said == wanted.as_bytes() {
        return Ok(false);
    }
    // Not named `.plist` until it is whole and on the disk: launchd loads every one it finds here at the next start.
    let incoming = file.with_extension("plist.incoming");
    let written = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&incoming)?;
        f.write_all(wanted.as_bytes())?;
        // launchd refuses a definition others than root may write.
        #[cfg(unix)]
        f.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o644))?;
        f.sync_all()?;
        std::fs::rename(&incoming, file)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&incoming);
    }
    written.with_context(|| format!("writing {}", file.display())).map(|()| true)
}

/// [`keep_definition`] for the two LaunchDaemons of the server installed under `root`, in `daemons`: the labels of those written.
pub fn keep_definitions(root: &crate::install::Root, daemons: &Path, environment: &dyn Fn(&Path) -> Result<BTreeMap<String, String>>) -> Result<Vec<&'static str>> {
    let exe = |link: &str| root.0.join(link).join(crate::install::exe_name());
    let server = |data: &Path| crate::service::launchd_plist(&exe("current"), USER, data);
    let helper = |data: &Path| helper_plist(&exe("lkg"), &root.0, data);
    let mut written = vec![];
    for (label, text) in [(LABEL, &server as &dyn Fn(&Path) -> String), (HELPER_LABEL, &helper)] {
        if keep_definition(&daemons.join(format!("{label}.plist")), environment, text)? {
            written.push(label);
        }
    }
    Ok(written)
}

/// What `launchctl print system/<label>` says of a job, of the lines read here. The manual calls the
/// format no interface: a line that is missing reads as nothing, never as a crash.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Printed {
    pub state: String,
    pub pid: Option<u32>,
    pub runs: Option<u32>,
    /// The run before this one ended by itself in an error, or by a signal.
    pub ended_badly: bool,
}

pub fn printed(text: &str) -> Printed {
    // The job's own lines have one tab; its coalitions' `state = active` have two.
    let get = |k: &str| text.lines().find_map(|l| l.strip_prefix('\t')?.strip_prefix(k)?.strip_prefix(" = ")).map(str::trim);
    Printed {
        state: get("state").unwrap_or_default().to_string(),
        pid: get("pid").and_then(|p| p.parse().ok()).filter(|&p| p != 0),
        runs: get("runs").and_then(|r| r.parse().ok()),
        // `0`, `3: EX_...` or `(never exited)`; a signal says so on a line of its own instead.
        ended_badly: get("last terminating signal").is_some() || get("last exit code").and_then(|c| c.split(':').next()?.trim().parse::<i32>().ok()).is_some_and(|c| c != 0),
    }
}

/// `launchctl`, or the tests' double: the answer, or what it refused with.
pub type Launchctl<'a> = &'a mut dyn FnMut(&[&str]) -> Result<String>;

/// What one process (a run of the helper) knows of the service's job between its looks.
#[derive(Debug, Default)]
pub struct Jobs {
    /// The process a stop was asked of with `launchctl kill`, and when.
    asked: Option<(u32, Instant)>,
    last_runs: Option<u32>,
    was_stopping: bool,
    /// At the last look: a job launchd has. One it has not, nobody has started.
    pub loaded: bool,
    crashes: u32,
}

impl Jobs {
    /// The service, as launchd says it. `auto_restarts` counts, like systemd's `NRestarts`, the starts
    /// launchd made by itself after the process ended badly, and never one that was asked for.
    pub fn observe(&mut self, ctl: Launchctl) -> Observed {
        // Not loaded (a person's `bootout`, a first install): not running.
        let said = ctl(&["print", &format!("system/{LABEL}")]).map(|t| printed(&t));
        self.loaded = said.is_ok();
        let p = said.unwrap_or_default();
        let asked = self.asked.is_some_and(|(pid, _)| p.pid == Some(pid));
        let stopping = p.pid.is_some() && (asked || p.state.starts_with("SIG"));
        if let (Some(before), Some(runs)) = (self.last_runs, p.runs) {
            // A stop asked for that launchd cut at its limit ends by a signal, and is no crash.
            if runs > before && p.ended_badly && !self.was_stopping {
                self.crashes += runs - before;
            }
        }
        self.last_runs = p.runs.or(self.last_runs);
        self.was_stopping = stopping;
        Observed { running: p.state == "running" && p.pid.is_some() && !stopping, pid: p.pid, auto_restarts: Some(self.crashes), crashed: None, stopping, stop_hint: None }
    }

    /// Restart the service, or start it: what makes a moved link take effect. Never waits for the stop.
    pub fn restart(&mut self, ctl: Launchctl, plist: &Path) -> Result<()> {
        let job = format!("system/{LABEL}");
        let Ok(text) = ctl(&["print", &job]) else {
            return ctl(&["bootstrap", "system", &plist.to_string_lossy()]).map(|_| ());
        };
        match printed(&text).pid {
            None => ctl(&["kickstart", &job]).map(|_| ()),
            // A stop that ran past the unit's limit on Linux, where systemd ends it: launchd does, at its own.
            Some(pid) if self.asked.is_some_and(|(p, at)| p == pid && at.elapsed() >= crate::service::UNIT_STOP_LIMIT) => ctl(&["kickstart", "-k", &job]).map(|_| ()),
            Some(pid) => {
                ctl(&["kill", "SIGTERM", &job])?;
                if self.asked.is_none_or(|(p, _)| p != pid) {
                    self.asked = Some((pid, Instant::now()));
                }
                Ok(())
            }
        }
    }
}

/// Start the helper, loading its job when a person took it out.
pub fn start_helper(ctl: Launchctl, plist: &Path) -> Result<()> {
    let job = format!("system/{HELPER_LABEL}");
    if ctl(&["print", &job]).is_err() {
        // RunAtLoad starts it.
        return ctl(&["bootstrap", "system", &plist.to_string_lossy()]).map(|_| ());
    }
    ctl(&["kickstart", &job]).map(|_| ())
}

/// The helper started again after its run ends (`on`), by the mark launchd watches; `true` when it
/// changed. Off again at the end of a run that ended well ([`crate::helper::entry`]), so as under
/// systemd only an abnormal end is followed by a start. A person stops it with `launchctl bootout`.
pub fn keep_helper_restart(mark: &Path, on: bool) -> Result<bool> {
    if mark.exists() == on {
        return Ok(false);
    }
    if on {
        std::fs::write(mark, "").with_context(|| format!("writing {}", mark.display()))?;
    } else {
        std::fs::remove_file(mark).with_context(|| format!("removing {}", mark.display()))?;
    }
    Ok(true)
}

/// Take a job out and wait until its process has ended. One that is not loaded is no error.
pub fn bootout(ctl: Launchctl, label: &str, clock: &mut dyn crate::helper::Clock) -> Result<()> {
    let job = format!("system/{label}");
    if ctl(&["print", &job]).is_err() {
        return Ok(());
    }
    let asked = ctl(&["bootout", &job]);
    let until = clock.elapsed() + GONE_WAIT;
    while ctl(&["print", &job]).is_ok() {
        if clock.elapsed() >= until {
            return asked.map(|_| ()).and_then(|()| anyhow::bail!("{label} is still there {} s after launchd was asked to end it", GONE_WAIT.as_secs()));
        }
        clock.sleep(Duration::from_millis(500));
    }
    Ok(())
}

/// Load `label` from `plist`, in place of what is loaded. ⚠ Enabled first: a first install by the package leaves the
/// server disabled, and launchd loads no disabled job. For a start a person asks for alone (`service install`).
pub fn load(ctl: Launchctl, label: &str, plist: &Path, clock: &mut dyn crate::helper::Clock) -> Result<()> {
    bootout(ctl, label, clock)?;
    ctl(&["enable", &format!("system/{label}")])?;
    ctl(&["bootstrap", "system", &plist.to_string_lossy()]).map(|_| ())
}

/// The first id from 499 down to 450 (macOS's range for role accounts) that neither list of
/// `dscl . -list /Users UniqueID` and `/Groups PrimaryGroupID` holds: `before` first, if it is one.
pub fn free_id(users: &str, groups: &str, before: Option<u32>) -> Option<u32> {
    let taken = |id: u32| users.lines().chain(groups.lines()).any(|l| l.split_whitespace().last() == Some(id.to_string().as_str()));
    before.into_iter().filter(|id| (450..=499).contains(id)).chain((450..=499).rev()).find(|&id| !taken(id))
}

/// What a killed supervisor left running: the processes of `uid` that launchd now holds (parent 1),
/// whose program lies under `versions`, in the order they are ended: the API, then the database.
/// From `ps -axo pid=,ppid=,uid=,comm=`.
pub fn leftovers(ps: &str, me: u32, uid: u32, versions: &Path) -> [Vec<u32>; 2] {
    let (databases, others) = ps
        .lines()
        .filter_map(|l| {
            let mut rest = l;
            let mut number = || {
                rest = rest.trim_start();
                let (n, after) = rest.split_once(char::is_whitespace)?;
                rest = after;
                n.parse::<u32>().ok()
            };
            let (pid, parent, owner) = (number()?, number()?, number()?);
            let program = Path::new(rest.trim());
            (pid != me && parent == 1 && owner == uid && program.starts_with(versions)).then(|| (pid, program.ends_with("mongod")))
        })
        .partition::<Vec<_>, _>(|&(_, database)| database);
    [others, databases].map(|kind| kind.into_iter().map(|(pid, _)| pid).collect())
}

/// FR-20.156: those of `pids`, found by a look before, that are still what it found. `born`: when the process began that has an id now;
/// `again`: a look made after that. One it finds, with the same start before and after it, is the one that is meant.
///
/// ⚠ Never the other way: with no answer of `again`, or of `born`, the id alone tells, or the database of a dead supervisor would hold its files
/// for good.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn still_meant(pids: &[u32], born: &dyn Fn(u32) -> Option<u64>, again: &mut dyn FnMut() -> Option<[Vec<u32>; 2]>) -> Vec<u32> {
    let before: Vec<Process> = pids.iter().map(|&pid| Process { pid, born: born(pid) }).collect();
    let found = again();
    let there = |p: &Process| found.as_ref().is_none_or(|f| f.iter().flatten().any(|&pid| pid == p.pid));
    let still: Vec<u32> = before.iter().filter(|p| there(p) && !p.given_out_again(born(p.pid))).map(|p| p.pid).collect();
    if found.is_none() || before.iter().any(|p| p.born.is_none() && still.contains(&p.pid)) {
        tracing::warn!(?still, "not all of these could be looked at again: told by their ids alone");
    }
    still
}

/// End them, as the supervisor's own stop does: the API first, by its own grace, so a receipt that ends
/// meanwhile is still written down, and the database after it is gone. SIGTERM, then SIGKILL.
pub fn end_in_turn(look: &mut dyn FnMut() -> [Vec<u32>; 2], signal: &mut dyn FnMut(&[u32], bool), clock: &mut dyn crate::helper::Clock) {
    for (kind, grace) in [crate::config::api_grace(crate::config::API_STOP_WAIT), crate::mongod::GRACE].into_iter().enumerate() {
        let left = std::mem::take(&mut look()[kind]);
        if left.is_empty() {
            continue;
        }
        signal(&left, false);
        let until = clock.elapsed() + grace;
        loop {
            clock.sleep(Duration::from_millis(250));
            let left = std::mem::take(&mut look()[kind]);
            if left.is_empty() {
                break;
            }
            if clock.elapsed() >= until {
                signal(&left, true);
                clock.sleep(Duration::from_millis(500));
                break;
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub mod live {
    //! The same names `pointer::unix` has for systemd, on this machine's launchd.
    use super::*;
    use crate::install::Root;
    use std::sync::Mutex;

    static JOBS: Mutex<Option<Jobs>> = Mutex::new(None);

    pub fn launchctl(args: &[&str]) -> Result<String> {
        let out = std::process::Command::new("/bin/launchctl").args(args).output().context("running launchctl")?;
        if !out.status.success() {
            anyhow::bail!("launchctl {args:?} ({}): {}", out.status, String::from_utf8_lossy(&out.stderr).trim());
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    fn jobs<T>(f: impl FnOnce(&mut Jobs) -> T) -> T {
        f(JOBS.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(Jobs::default))
    }

    fn mark() -> Option<PathBuf> {
        Root::here().map(|r| r.update().join(HELPER_RESTART_MARK))
    }

    /// A definition's `EnvironmentVariables`, as macOS reads them, whoever wrote the file and in whatever form.
    pub fn environment(plist: &Path) -> Result<BTreeMap<String, String>> {
        let out = std::process::Command::new("/usr/bin/plutil").args(["-extract", "EnvironmentVariables", "json", "-o", "-"]).arg(plist).output().context("running plutil")?;
        if !out.status.success() {
            anyhow::bail!("{} does not read: {}", plist.display(), String::from_utf8_lossy(&out.stderr).trim());
        }
        serde_json::from_slice(&out.stdout).with_context(|| format!("the environment {} names", plist.display()))
    }

    pub fn observe() -> Result<Observed> {
        Ok(jobs(|j| j.observe(&mut launchctl)))
    }
    /// The service is loaded: with `KeepAlive`, it runs or was tried.
    pub fn loaded() -> bool {
        jobs(|j| {
            j.observe(&mut launchctl);
            j.loaded
        })
    }
    /// An installed server's service starts with no helper beside it (systemd has `Wants=`). Not yet
    /// installed: `service install` loads both.
    pub fn starts_unwatched() -> bool {
        plist_of(HELPER_LABEL).exists()
    }
    pub fn restart() -> Result<()> {
        jobs(|j| j.restart(&mut launchctl, &plist_of(LABEL)))
    }
    /// launchd sets no limit on a job that runs.
    pub fn helper_run_limit() -> Option<Duration> {
        None
    }
    pub fn start_helper() -> Result<()> {
        super::start_helper(&mut launchctl, &plist_of(HELPER_LABEL))
    }
    pub fn helper_can_restart() -> bool {
        true
    }
    pub fn keep_helper_restart(on: bool) -> Result<bool> {
        super::keep_helper_restart(&mark().context("this lgr-server is not part of an installed server")?, on)
    }
    pub fn helper_restart_in_force() -> bool {
        mark().is_some_and(|m| m.exists())
    }
    pub fn remove_helper() -> Result<()> {
        bootout(&mut launchctl, HELPER_LABEL, &mut crate::helper::Wall(Instant::now()))?;
        let _ = std::fs::remove_file(plist_of(HELPER_LABEL));
        Ok(())
    }

    /// End what a killed supervisor left (the database holds its files, the API its port), before the
    /// service starts them again.
    pub fn clear_leftovers() {
        // SAFETY: geteuid(2) cannot fail.
        end_leftovers(unsafe { libc::geteuid() });
    }

    /// What a supervisor of the user `uid` left when it was ended: launchd ends one that takes over 60 s to stop,
    /// and its database would run on over files a removal deletes.
    pub fn end_leftovers(uid: u32) {
        let Some(root) = Root::here() else { return };
        let look = || {
            let out = std::process::Command::new("/bin/ps").args(["-axo", "pid=,ppid=,uid=,comm="]).output().ok().filter(|o| !o.stdout.is_empty());
            out.map(|o| leftovers(&String::from_utf8_lossy(&o.stdout), std::process::id(), uid, &root.versions()))
        };
        let mut signal = |pids: &[u32], kill: bool| {
            let pids = still_meant(pids, &crate::birth::born, &mut || look());
            tracing::warn!(?pids, kill, "the last supervisor was ended without its children: ending them");
            // SAFETY: killpg(2) takes a group's number.
            pids.iter().for_each(|&p| unsafe { libc::killpg(p as i32, if kill { libc::SIGKILL } else { libc::SIGTERM }); });
        };
        end_in_turn(&mut || look().unwrap_or_default(), &mut signal, &mut crate::helper::Wall(Instant::now()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn print(state: &str, pid: u32, runs: u32, last: &str) -> String {
        let pid = if pid == 0 { String::new() } else { format!("\tpid = {pid}\n") };
        format!("system/{LABEL} = {{\n\tactive count = 1\n\tstate = {state}\n\n\texit timeout = 60\n\truns = {runs}\n{pid}\t{last}\n\n\tjetsam coalition = {{\n\t\tID = 928\n\t\tstate = active\n\t}}\n}}\n")
    }
    #[derive(Clone, Default)]
    struct Fake(std::rc::Rc<std::cell::Cell<Duration>>);
    impl crate::helper::Clock for Fake {
        fn elapsed(&self) -> Duration {
            self.0.get()
        }
        fn sleep(&mut self, d: Duration) {
            self.0.set(self.0.get() + d);
        }
    }

    const NEVER: &str = "last exit code = (never exited)";
    const WELL: &str = "last exit code = 0";

    /// macOS 26.7's own words, line for line.
    #[test]
    fn launchctl_print_is_read() {
        assert_eq!(printed(&print("running", 1116, 1, NEVER)), Printed { state: "running".into(), pid: Some(1116), runs: Some(1), ended_badly: false });
        assert!(!printed(&print("running", 1168, 2, WELL)).ended_badly);
        assert!(printed(&print("running", 1307, 4, "last exit code = 3")).ended_badly);
        assert!(printed(&print("running", 1307, 4, "last exit code = 78: EX_CONFIG")).ended_badly);
        assert!(printed(&print("running", 1475, 6, "last terminating signal = Killed: 9")).ended_badly);
        assert_eq!(printed("Could not find service"), Printed::default());
    }

    /// The watch counts what systemd's `NRestarts` counts: launchd's own start after a crash, however
    /// fast, and never a restart someone asked for (`helper.rs#Watch`).
    #[test]
    fn only_a_crash_is_counted_and_an_asked_restart_is_not() {
        let mut jobs = Jobs::default();
        let mut see = |text: String| jobs.observe(&mut |_: &[&str]| Ok(text.clone()));
        assert_eq!(see(print("running", 10, 7, "last exit code = 3")).auto_restarts, Some(0), "what came before the first look");
        // Started again at once: only `runs` tells.
        assert_eq!(see(print("running", 11, 8, "last exit code = 3")).auto_restarts, Some(1));
        assert_eq!(see(print("running", 11, 8, "last exit code = 3")).auto_restarts, Some(1), "counted once");
        assert_eq!(see(print("running", 12, 9, WELL)).auto_restarts, Some(1), "an administrator's restart");
        assert_eq!(see(print("running", 13, 10, "last terminating signal = Killed: 9")).auto_restarts, Some(2));
        // `kickstart -k`: stopping, then cut at launchd's 60 s.
        let o = see(print("SIGTERMed", 13, 10, WELL));
        assert!(o.stopping && !o.running, "{o:?}");
        assert_eq!(see(print("running", 14, 11, "last terminating signal = Killed: 9")).auto_restarts, Some(2), "a stop that was cut is no crash");
        // Loaded afresh: `runs` begins again.
        assert_eq!(see(print("running", 15, 1, NEVER)).auto_restarts, Some(2));
        let gone = Jobs::default().observe(&mut |_: &[&str]| anyhow::bail!("113"));
        assert!(!gone.running && !gone.stopping, "{gone:?}");
    }

    /// Every call of a switch, in order: a running service gets SIGTERM (never `kickstart -k`, which
    /// ends it at 60 s) and reads as stopping until another process runs; one that is down is
    /// started; one a person took out is loaded.
    #[test]
    fn a_restart_asks_an_orderly_stop_and_sees_it_through() {
        let mut jobs = Jobs::default();
        let mut calls: Vec<String> = vec![];
        let mut answer = Ok(print("running", 41, 1, NEVER));
        let plist = Path::new("/L/ai.plist");
        macro_rules! ctl {
            () => {
                &mut |a: &[&str]| {
                    calls.push(a.join(" "));
                    if a[0] == "print" { answer.as_ref().map(String::clone).map_err(|e: &&str| anyhow::anyhow!("{e}")) } else { Ok(String::new()) }
                }
            };
        }
        jobs.restart(ctl!(), plist).unwrap();
        assert!(jobs.observe(ctl!()).stopping, "launchd still says running");
        answer = Ok(print("running", 42, 2, WELL));
        let o = jobs.observe(ctl!());
        assert_eq!((o.running, o.stopping, o.pid, o.auto_restarts), (true, false, Some(42), Some(0)));
        answer = Ok(print("not running", 0, 2, WELL));
        jobs.restart(ctl!(), plist).unwrap();
        answer = Err("113");
        jobs.restart(ctl!(), plist).unwrap();
        // A stop asked longer ago than systemd would let it run: ended.
        answer = Ok(print("running", 42, 2, WELL));
        if let Some(long_ago) = Instant::now().checked_sub(crate::service::UNIT_STOP_LIMIT) {
            jobs.asked = Some((42, long_ago));
            jobs.restart(ctl!(), plist).unwrap();
            assert_eq!(calls.pop().unwrap(), "kickstart -k system/ai.lgrai.server");
        }
        calls.retain(|c| !c.starts_with("print"));
        assert_eq!(calls, ["kill SIGTERM system/ai.lgrai.server", "kickstart system/ai.lgrai.server", "bootstrap system /L/ai.plist"]);
    }

    #[test]
    fn a_job_is_waited_out_before_it_is_loaded_again() {
        let (mut calls, mut looks) = (vec![], 0);
        load(&mut |a: &[&str]| {
            calls.push(a[0].to_string());
            looks += (a[0] == "print") as u32;
            if a[0] == "print" && looks > 3 { anyhow::bail!("113") } else { Ok(String::new()) }
        }, LABEL, Path::new("/p"), &mut Fake::default()).unwrap();
        assert_eq!(calls, ["print", "bootout", "print", "print", "print", "enable", "bootstrap"]);
        // One that never goes is said, and nothing is loaded over it.
        assert!(load(&mut |a: &[&str]| { assert_ne!(a[0], "bootstrap"); Ok(String::new()) }, LABEL, Path::new("/p"), &mut Fake::default()).is_err());
    }

    #[test]
    fn the_helpers_restart_is_a_mark_only_root_can_write() {
        let dir = tempfile::tempdir().unwrap();
        let mark = dir.path().join(HELPER_RESTART_MARK);
        assert!(!keep_helper_restart(&mark, false).unwrap());
        assert!(keep_helper_restart(&mark, true).unwrap() && mark.exists());
        assert!(!keep_helper_restart(&mark, true).unwrap());
        assert!(keep_helper_restart(&mark, false).unwrap() && !mark.exists());
        let plist = helper_plist(Path::new("/opt/lgr-server/lkg/lgr-server"), Path::new("/opt/lgr-server"), Path::new("/Library/Application Support/LGR"));
        assert!(plist.contains("<key>/opt/lgr-server/update/helper-restart</key><true/>"), "{plist}");
        assert!(plist.contains("<string>/Library/Application Support/LGR/run/update-wake</string>"));
        assert!(!plist.contains("UserName"), "root, which moves the links");
    }

    /// FR-20.149: an older version's definitions become this one's, which are the package's own; what an administrator
    /// added to the environment stays; one that is not there is not made.
    #[cfg(unix)]
    #[test]
    fn a_definition_an_older_version_wrote_is_brought_up_to_date() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = crate::install::Root("/opt/lgr-server".into());
        let data = (DATA_ENV.to_string(), "/Library/Application Support/LGR".to_string());
        let vars = std::cell::RefCell::new(BTreeMap::from([data]));
        let environment = |_: &Path| Ok(vars.borrow().clone());
        let keep = || keep_definitions(&root, dir.path(), &environment);
        assert!(keep().unwrap().is_empty());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0, "a removed server's definitions stay away");

        let (server, helper) = (include_str!("../packaging/macos/ai.lgrai.server.plist"), include_str!("../packaging/macos/ai.lgrai.server.update.plist"));
        let (server_file, helper_file) = (dir.path().join("ai.lgrai.server.plist"), dir.path().join("ai.lgrai.server.update.plist"));
        let read = |f: &Path| std::fs::read_to_string(f).unwrap();
        // As a version before FR-20.149 wrote it.
        std::fs::write(&server_file, server.replace("  <key>SessionCreate</key><true/>\n", "")).unwrap();
        // What a run that was killed left, open to all.
        let left = dir.path().join("ai.lgrai.server.plist.incoming");
        std::fs::write(&left, "half").unwrap();
        std::fs::set_permissions(&left, std::fs::Permissions::from_mode(0o666)).unwrap();
        std::fs::write(&helper_file, helper).unwrap();
        assert_eq!(keep().unwrap(), [LABEL]);
        assert_eq!((read(&server_file).as_str(), read(&helper_file).as_str()), (server, helper));
        assert_eq!(std::fs::metadata(&server_file).unwrap().permissions().mode() & 0o777, 0o644);
        assert!(keep().unwrap().is_empty(), "written once");

        vars.borrow_mut().insert("LGR_SERVER_EXTRA_CA".into(), "/etc/a & b.pem".into());
        std::fs::write(&server_file, "an administrator's, in a form of its own").unwrap();
        assert_eq!(keep().unwrap(), [LABEL, HELPER_LABEL]);
        let own = "<key>LGR_SERVER_DATA</key><string>/Library/Application Support/LGR</string>";
        assert_eq!(read(&server_file), server.replace(own, &format!("{own}<key>LGR_SERVER_EXTRA_CA</key><string>/etc/a &amp; b.pem</string>")));
        assert!(keep().unwrap().is_empty());

        // One whose environment does not read, or that names no data folder: left as it is.
        std::fs::write(&server_file, "broken").unwrap();
        assert!(keep_definitions(&root, dir.path(), &|_| anyhow::bail!("no")).is_err());
        assert!(keep_definitions(&root, dir.path(), &|_| Ok(BTreeMap::new())).is_err());
        assert_eq!(read(&server_file), "broken");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2, "nothing else is left in launchd's folder");
    }

    #[test]
    fn only_what_a_dead_supervisor_left_is_ended() {
        let ps = "  1     0     0 /sbin/launchd\n 70     1   487 /opt/lgr-server/versions/1.0.0/lgr-server\n 71     1   487 /opt/lgr-server/versions/1.0.0/bin/mongod\n 72    70   487 /opt/lgr-server/versions/1.0.0/bin/bun\n 73     1   501 /opt/lgr-server/versions/1.0.0/bin/mongod\n 74     1   487 /usr/sbin/cfprefsd\n";
        assert_eq!(leftovers(ps, 70, 487, Path::new("/opt/lgr-server/versions")), [vec![], vec![71]]);
        assert_eq!(leftovers(&ps.replace(" 72    70", " 72     1"), 70, 487, Path::new("/opt/lgr-server/versions")), [vec![72], vec![71]]);
    }

    /// The database stays until the API is gone, or was ended after its own grace.
    #[test]
    fn a_dead_supervisors_api_is_ended_before_its_database() {
        for (api_takes, killed) in [(25, false), (999, true)] {
            let clock = Fake::default();
            let (now, said) = (clock.clone(), std::cell::RefCell::new(vec![]));
            let gone = |pid: u32, after: u64| said.borrow().iter().any(|&(p, kill, at)| p == pid && (kill || now.0.get() >= at + Duration::from_secs(after)));
            end_in_turn(
                &mut || [if gone(72, api_takes) { vec![] } else { vec![72] }, if gone(71, 1) { vec![] } else { vec![71] }],
                &mut |pids, kill| said.borrow_mut().extend(pids.iter().map(|&p| (p, kill, now.0.get()))),
                &mut clock.clone(),
            );
            let said = said.into_inner();
            let of = |pid: u32| said.iter().filter(|s| s.0 == pid).copied().collect::<Vec<_>>();
            assert_eq!((of(72).len(), of(72).last().unwrap().1, of(71).len()), (1 + killed as usize, killed, 1), "{said:?}");
            assert!(of(71)[0].2 >= Duration::from_secs(api_takes.min(40)), "{said:?}");
        }
    }

    /// FR-20.156 (#1911): 71 ended after the look that found it, and its id is another's: at once, between the two looks at its start, or
    /// after them. It is not ended. What is still there is, and so is all of it when nothing can be asked.
    #[test]
    fn what_was_given_the_id_of_a_dead_supervisors_child_is_not_ended() {
        let still = |starts_of_71: [Option<u64>; 2], again: Option<[Vec<u32>; 2]>| {
            let looks = std::cell::Cell::new(0);
            let born = |pid: u32| if pid == 71 { starts_of_71[looks.get()] } else { Some(1) };
            still_meant(&[71, 72], &born, &mut || {
                looks.set(1);
                again.clone()
            })
        };
        assert_eq!(still([Some(1), Some(1)], Some([vec![72], vec![71]])), [71, 72]);
        assert_eq!(still([Some(9), Some(9)], Some([vec![72], vec![]])), [72], "the look after it does not find it");
        assert_eq!(still([Some(1), Some(9)], Some([vec![72], vec![71]])), [72], "given out after that look");
        assert_eq!(still([Some(1), Some(1)], None), [71, 72], "the look was not answered");
        assert_eq!(still([None, None], Some([vec![72], vec![71]])), [71, 72], "a start that cannot be read");
    }

    #[test]
    fn the_account_takes_an_id_nobody_has() {
        assert_eq!(free_id("_a  499\nroot 0\n", "_b 498\n", None), Some(497));
        assert_eq!(free_id(&(450..500).map(|i| format!("u {i}\n")).collect::<String>(), "", Some(470)), None);
        // The account made again takes the id its data has; never a person's, root's, or another account's.
        assert_eq!(free_id("root 0\n", "", Some(470)), Some(470));
        for other in [0, 501, 499] {
            assert_eq!(free_id("root 0\n_a 499\n", "", Some(other)), Some(498));
        }
        assert_eq!(xml("/a & b"), "/a &amp; b");
    }
}
