//! The update helper (FR-20.20, plan step P1-8b): SYSTEM's or root's, and the only thing that moves
//! a versioned install's pointers. `lgr-server update-helper` is what the helper service runs
//! (`LGRServerUpdate`; `lgr-server-update.service`), from the last known good version.
//!
//! What it does now: it watches every switch until it is confirmed or rolled back.
//! - **Confirmed** after the service has run cleanly for 5 minutes: the supervisor up that long, and
//!   the API serving that long by its own account. Then the version is the last known
//!   good, the helper itself moves to it, and only it and the version before stay on disk.
//! - **Rolled back**, from disk and offline, when it crash-loops (3 restarts in 10 minutes), stays
//!   down, its API exits 3 times in 10 minutes or does not serve for 3 minutes under a supervisor
//!   that runs (B44, the supervisor's `apiWatch`), or it never runs cleanly within 20 minutes.
//!   The failure is recorded first, the version is never switched to again, and the helper confirms
//!   the version it went back to runs.
//!
//! ⚠ The helper that watches a switch is the last known good version's: the helper service runs
//! that version's binary (`pointer::point_helper`), never the one switched to. So the first switch
//! to a build with B44 is watched by a helper from before it, whose `health_from` ignores
//! `apiWatch`, and is judged as before. B44 protects a switch only once a version with it is the
//! known good one: from the switch after that.
//!
//! ⚠ So for B44's W5, the limits of a whole stop (the unit's `TimeoutStopSec`, which this helper
//! writes in a drop-in at its start, `service::keep_stop_limit`; the Windows wait hint, which the
//! service itself reports; the helper's own wait for a stop it asked on Windows,
//! `pointer::HELPER_STOP_WAIT`; [`LONGEST_STOP_SECS`]): the first update INTO a W5 version is still
//! governed by the old helper's limits (on Windows its two minutes before it ends the service, on
//! Ubuntu the unit's 30 s the last package laid, with no drop-in), and a stop that waits for a Z
//! report longer than those is cut. W5's limits protect a switch once a W5 version is the known
//! good one, whose helper then runs. A node lane confirms a W5 build first, then switches to a second.
//!
//! When it runs: after the package switched (the MSI starts it; on Linux the service's unit pulls it
//! in on every start), at boot, which finishes a watch a power cut interrupted, and when the
//! supervisor wakes it (P1-8c).
//!
//! With nothing to watch it looks for an update (P1-8c): the supervisor's gate first (the window, the
//! tills), then the offer from lgrai.app, which it fetches ITSELF through the supervisor's egress, the
//! bundle into `update/staging/`, its sha256, both signatures against the keys this binary carries
//! (a TEST build: and the ones its field lane names in `update/`, `signatures.rs`), the version read
//! from inside the bytes, the gate once more, and the switch, watched like any other.
//!
//! ⚠ It reads the service's health over the supervisor's own channel and nothing from the data
//! directory, which the service account may write (AC 59). On Windows that channel is a pipe the
//! service created: it is opened at identification level (`ipc.rs`), so the service account, which
//! may impersonate, can never act as SYSTEM through it.

mod by_handover;
mod follows;
pub mod page_ask;

use crate::birth::Process;
use crate::install::{self, Attempt, Lock, Plan, Root, UpdateState};
use crate::pointer;
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// How long a switch is watched and what it must do to stay. `<root>/update/helper.json` may change
/// it (SYSTEM's or root's like the rest of `update/`): the release's upgrade lane runs in minutes.
#[derive(Debug, Clone, Copy, serde::Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Tuning {
    /// FR-20.20: `last_known_good` once it has run cleanly this long.
    pub clean_secs: u64,
    /// A switch that has not run cleanly by then goes back.
    pub deadline_secs: u64,
    /// Not running at all for this long goes back.
    pub down_secs: u64,
    /// FR-20.20's crash loop: this many restarts...
    pub crash_limit: u32,
    /// ...within this long.
    pub crash_window_secs: u64,
}

impl Default for Tuning {
    fn default() -> Self {
        Self { clean_secs: 300, deadline_secs: 1200, down_secs: 180, crash_limit: 3, crash_window_secs: 600 }
    }
}

impl Tuning {
    pub fn load(root: &Root) -> Self {
        let file = root.update().join("helper.json");
        let t: Tuning = match std::fs::read_to_string(&file) {
            Ok(text) => serde_json::from_str(&text).unwrap_or_else(|e| {
                tracing::warn!(file = %file.display(), error = %e, "the helper's tuning is unreadable: the defaults apply");
                Tuning::default()
            }),
            Err(_) => Tuning::default(),
        };
        // Never a watch that cannot see anything: a clean period of a few seconds proves nothing.
        Tuning {
            clean_secs: t.clean_secs.max(10),
            deadline_secs: t.deadline_secs.max(t.clean_secs.max(10) + 30),
            down_secs: t.down_secs.max(20),
            crash_limit: t.crash_limit.max(2),
            crash_window_secs: t.crash_window_secs.max(60),
        }
    }
}

/// The supervisor's own account of itself, over its channel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Health {
    pub uptime_secs: u64,
    /// How long the API has served, by its own account; `None` while it does not answer.
    pub api_serving_secs: Option<u64>,
    /// #1062: the version of the API that serves (`apiVersion`, FR-20.138), which only a handover makes another than
    /// the home's (`homeVersion`). `None` from a supervisor that does not say, which is one from before it.
    pub version: Option<String>,
    /// FR-20.138: that API runs under the supervisor of the version before: handed over to, and nothing restarted since.
    pub handed_over: bool,
    /// B44: what the supervisor counted of its API (`apiWatch`). `None` from a supervisor from
    /// before it, which is watched as before.
    pub api: Option<ApiCounts>,
}

/// B44: the supervisor's count of its API since its process started, the switch
/// (`supervisor.rs#ApiWatch`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiCounts {
    /// Its exits the supervisor did not ask for.
    pub exits: u32,
    /// How long ago the latest of them were, oldest first.
    pub exit_secs_ago: Vec<u64>,
    /// How long since it last served; `None` while it serves, and before it first served.
    pub not_serving_secs: Option<u64>,
    /// B44 (the fresh review of #1370, F8): a stop of the API the supervisor asked for and pauses
    /// its count for: how long ago it was asked, and how long the pause may last
    /// (`stopAskedSecs`, `stopAskedLimitSecs`). `None` with none.
    pub stop_asked: Option<(u64, u64)>,
    /// FR-20.140: what the supervisor says of the version it handed over to, which it judges by itself. `None` from one that
    /// does not.
    pub judged: Option<Judged>,
}

/// FR-20.140: the supervisor's word on the version it handed over to (`supervisor.rs#ApiWatch::judge`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Judged {
    Watches,
    /// It has served its clean minutes, and is watched on by the supervisor alone.
    Clean,
    Failed(String),
}

/// B44: whether the status says the version that runs is still under watch (`apiWatch.underWatch`),
/// the word the tills' turn reads (B56): its API has not yet served its five clean minutes. `None`
/// from a supervisor that does not say, one from before it: unknown, never clean.
pub fn under_watch(status: &serde_json::Value) -> Option<bool> {
    status["apiWatch"]["underWatch"].as_bool()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Wait,
    Confirmed,
    Failed(String),
    /// #1062: the supervisor that answers runs another version (`runs`), the one before: a package
    /// moved the pointer and restarted nothing. Neither a confirmation nor a failure: the version
    /// watched runs from the service's next start, and is watched then.
    AwaitsRestart { runs: String },
    /// FR-20.140: handed over to, it has served its clean minutes under the supervisor of the version before, which watches
    /// it on by itself and wakes a run when it fails. Its confirmation waits for the restart that follows.
    LeftToTheSupervisor,
}

/// A duration as a person reads it: whole minutes, or seconds (a tuned watch is shorter than one).
fn span(secs: u64) -> String {
    if secs >= 120 && secs.is_multiple_of(60) {
        format!("{} minutes", secs / 60)
    } else {
        format!("{secs} seconds")
    }
}

/// How long something has run by now, as a person reads it.
fn roughly(secs: u64) -> String {
    match secs {
        0..120 => format!("{secs} seconds"),
        120..7200 => format!("{} minutes", secs / 60),
        _ => format!("{} hours", secs / 3600),
    }
}

/// One switch, watched: fed what the OS says about the service and what its supervisor says about
/// itself, once a second.
#[derive(Debug)]
pub struct Watch {
    /// The version watched: only a supervisor that runs it confirms it (#1062).
    expected: String,
    /// FR-20.156: when the process began that the look now judged names ([`Watch::judge`]). None: not known.
    born: Option<u64>,
    last: Option<Process>,
    /// The OS's own count of the service's automatic restarts, when it keeps one (Linux).
    last_auto: Option<u32>,
    /// Seen stopped with an error since the process last seen running (Windows).
    crash_seen: bool,
    restarts: Vec<u64>,
    /// B44: when the API exited under a supervisor that runs, on this watch's clock (an exit before
    /// the watch began is before 0).
    api_exits: Vec<i64>,
    /// B44: the supervisor process last read, and how many of its API's exits are already counted.
    api_seen: Option<(Option<Process>, u32)>,
    down_since: Option<u64>,
    /// Since when a supervisor that runs another version has answered, and the process it answered
    /// from (#1062). The time is that one process's: a restart since (an operator's, which the status
    /// asks for, after a package that restarted nothing) starts it again, because a new process
    /// answers before it has said which version it runs.
    elsewhere: Option<(u64, Option<Process>)>,
    /// B44: the seconds the service was seen stopping, which the watch does not count, and since when
    /// the stop now seen began (on the caller's clock).
    stopped_secs: u64,
    stopping_since: Option<u64>,
    /// B44 W5 (F7): the stop the SCM reports (the process stopping, B44 W6, and its checkpoint), and
    /// until when (on the caller's clock) its wait hint holds the watch still: from the time that
    /// checkpoint of that process was first seen.
    stop_hint: Option<((Option<Process>, u32), u64)>,
    /// B47 mend (F2): no confirmation before this many seconds of the watch's clock, however clean the
    /// run: a person's way back is watched through the whole crash window ([`back_numbers`]). 0: none.
    at_least: u64,
    /// FR-20.138: under the supervisor of the one before, the version handed over to is judged by that supervisor, or has
    /// served its clean minutes: it is watched on until the whole of it runs (row 80), and the deadline counts from there.
    waits_there: bool,
    deadline_from: u64,
    /// FR-20.140: the version watched was last seen under the supervisor of the one before; when this was last asked, and the
    /// time that passed while nobody looked ([`LONGEST_GAP`]).
    under_another: bool,
    looked_at: u64,
    slept: u64,
}

/// FR-20.140: a time between two looks at a version handed over to that is longer than this is one in which the machine
/// slept, or ran nothing: it counts as this much. A look takes a few seconds, and the next begins a second after it.
pub const LONGEST_GAP: u64 = 15;

/// B44: the longest stop of the service the watch counts nothing for, the ceiling of every pause for
/// a stop. Past this the service reads as not running, and a stop that hangs fails the version as
/// before. On Windows a stop is bounded sooner by the wait hint the service itself reports (W5, F7 of
/// the review of #1367: `Watch::within_hint`), so a stop the helper did not ask (an operator's
/// `Stop-Service`, a version whose own stop hangs) fails its version within the stop's own limit
/// and the down rule; a service that says no hint (Linux) is bounded by this alone.
///
/// A whole stop is its children's stops, one after the other: the API's (the ask of up to 5 s, its
/// grace, the grace again after the signal on Ubuntu), then mongod's (the ask, its 30 s grace, again
/// after the signal). Since W4 the supervisor keeps the API a long grace while fiscal work is in
/// flight (`config::api_fiscal_grace`, 1725 s: a Z report owing its float, up to 1710 s, and 15 s).
/// The order of the limits (W5), each above the one before, `the_longest_stop_is_above_every_limit_of_a_whole_stop`:
/// - Ubuntu: the whole stop ([`whole_stop`], 3520 s) < the unit's `TimeoutStopSec`
///   (`service::UNIT_STOP_LIMIT`, 3600 s) < this. The helper does not wait for a stop on Ubuntu (its
///   restart is one job, `--no-block`), and the watch after it sees `deactivating`.
/// - Windows: the whole stop under the SCM ([`whole_stop_under_scm`], 1765 s, no grace after a signal
///   that cannot be sent) < the limit the service reports (`service::SCM_STOP_LIMIT`, 1800 s) < the
///   helper's own wait for a stop it asked (`pointer::HELPER_STOP_WAIT`, 1860 s) < this.
/// - And the supervisor's own pause for an asked stop of the API (`stopAskedLimitSecs`, 5 + 1725 +
///   1725 + 180 = 3635 s at most with the default `downSecs`) < this, so the watch's pause for it
///   (F8) is the supervisor's. ⚠ With a `downSecs` tuned past 205 s (`helper.json`; the supervisor
///   pauses `longest_stop` + `downSecs`, `Supervisor::set_home`) it is not: the watch stands still
///   for this, then counts on its own clock (its deadline and its clean minutes run) for the rest of
///   the supervisor's pause (B44 W6).
///
/// ⚠ The helper's own unit on Ubuntu (`lgr-server-update.service`, written only by a package:
/// `TimeoutStartSec=10h` since #1072, 45 minutes on a master whose last package is older) can be
/// passed by a run that watches, waits before its way back (up to 5 minutes), sees the stop (up to
/// this) and watches again. systemd then ends the helper. The next run (the service's next start, a
/// boot) takes up what the update state marks (row 21): the attempt still watched, or, when the way
/// back was marked and not yet made, the way back, which `reconcile` makes and the run then watches
/// ([`resumed_watch`]). A run ended inside the watch AFTER the helper's own way back leaves nothing marked: that
/// watch is not taken up again. A way back a person asked is marked (B47, [`back_watch`]).
pub const LONGEST_STOP_SECS: u64 = 3660;

/// B44: the longest whole stop of the service with these graces, as the supervisor makes it on
/// Linux (`Supervisor::shutdown`): the API's stop, then mongod's, each the child's longest
/// (`child::longest_stop`: the ask, the grace, the grace again after the signal). Only the test of
/// the bound needs it.
#[cfg(test)]
pub const fn whole_stop(api_grace: Duration, mongod_grace: Duration) -> Duration {
    crate::child::longest_stop(api_grace).saturating_add(crate::child::longest_stop(mongod_grace))
}

/// B44 W5: the same under the SCM (Windows): a child is ended at once after its grace, since the
/// service has no console to send its signal from (`child.rs#stop`), so each child's stop is the ask
/// and the grace.
#[cfg(test)]
pub const fn whole_stop_under_scm(api_grace: Duration, mongod_grace: Duration) -> Duration {
    crate::child::STOP_ASK.saturating_add(api_grace).saturating_add(crate::child::STOP_ASK).saturating_add(mongod_grace)
}

/// The first version whose helper confirms only a supervisor that runs the version watched (#1062).
/// A helper is the last known good version's binary, so a switch from an older one is still watched
/// the old way.
///
/// ⚠ Read on the release number alone, so it holds only while every 0.1.16 a machine runs was built
/// from a commit that carries #1062. Master has said 0.1.16 since #1073, which merged before #1062's
/// fix: a build of master from between the two calls itself 0.1.16 and has the old helper. No such
/// build is to be released or installed.
const WATCHES_ONLY_ITS_VERSION: &str = "0.1.16";

/// How long a supervisor of another version may go on answering before the watch says the version
/// watched waits for a restart (#1062). A switch's own restart leaves the old process answering for
/// a moment at most: on Linux it is `--no-block`, and systemd marks the unit deactivating as it
/// starts the job; on Windows it waits for the stop. A package that restarted nothing leaves it
/// answering for as long as nobody restarts the service.
const ANOTHER_VERSION_SECS: u64 = 30;

impl Watch {
    pub fn new(expected: &str) -> Self {
        Self {
            expected: expected.to_string(),
            born: None,
            last: None,
            last_auto: None,
            crash_seen: false,
            restarts: Vec::new(),
            api_exits: Vec::new(),
            api_seen: None,
            down_since: Some(0),
            elsewhere: None,
            stopped_secs: 0,
            stopping_since: None,
            stop_hint: None,
            at_least: 0,
            waits_there: false,
            deadline_from: 0,
            under_another: false,
            looked_at: 0,
            slept: 0,
        }
    }

    /// B47 mend (F2): confirmed no sooner than `secs` into the watch ([`back_numbers`]).
    pub fn at_least(mut self, secs: u64) -> Self {
        self.at_least = secs;
        self
    }

    /// B44 W5 (F7 of the review of #1367): whether the service's stop is still within the wait hint
    /// it reports (Windows): the hint counted from the time its checkpoint last moved, as the SCM
    /// reads it. A W5 service reports the time left to its own limit (`service::report_stop`), so a
    /// stop that deadlocks, ours or an operator's `Stop-Service`, holds the watch still only until
    /// that limit, never for [`LONGEST_STOP_SECS`]. A service that says no hint (Linux) is within it.
    ///
    /// B44 W6: keyed on the process that stops as well as on its checkpoint. Any look that is not a
    /// stop forgets the hint; but a start and a second stop can both fall between two looks, and
    /// that stop's checkpoint 1 is then not the first's: its own deadline, not the first's.
    fn within_hint(&mut self, now: u64, pid: Option<u32>, hint: Option<(u32, u64)>) -> bool {
        let Some((checkpoint, secs)) = hint else {
            self.stop_hint = None;
            return true;
        };
        let process = self.process(pid);
        match self.stop_hint {
            Some(((seen, at), _)) if at == checkpoint && same(seen, process) => {}
            _ => self.stop_hint = Some(((process, checkpoint), now.saturating_add(secs))),
        }
        self.stop_hint.is_some_and(|(_, until)| now < until)
    }

    /// The process a look names: its id, and when it began.
    fn process(&self, pid: Option<u32>) -> Option<Process> {
        pid.map(|pid| Process { pid, born: self.born })
    }

    /// B44: the watch's own clock, which stands still while the service is stopping, for
    /// [`LONGEST_STOP_SECS`] of each stop at most, and whether it stands still now. `now` is the
    /// caller's, seconds since the watch began.
    fn clock(&mut self, now: u64, stopping: bool) -> (u64, bool) {
        match (stopping, self.stopping_since) {
            (true, None) => self.stopping_since = Some(now),
            (false, Some(since)) => {
                self.stopped_secs += now.saturating_sub(since).min(LONGEST_STOP_SECS);
                self.stopping_since = None;
            }
            _ => {}
        }
        let this_stop = self.stopping_since.map_or(0, |since| now.saturating_sub(since).min(LONGEST_STOP_SECS));
        (now.saturating_sub(self.stopped_secs + this_stop), stopping && this_stop < LONGEST_STOP_SECS)
    }

    /// `now`: seconds since the watch began.
    ///
    /// B44: the watch counts nothing while the service is stopping (`Observed::stopping`), in the
    /// watch of an update and in the one after every way back: its minutes, the deadline's too, begin
    /// when the stop has ended. A stop that waits for a receipt (for each fiscal operation in flight
    /// since W4, up to 1710 s) is not a version that does not run. On Windows the helper waits for its own stop before the start; on Ubuntu its restart is
    /// one job it does not wait for, and the stop is seen here.
    ///
    /// The same while the supervisor of the version watched says it asked the API alone to stop
    /// (`restart api`, a reload) and pauses its count for it (`stopAskedSecs` under
    /// `stopAskedLimitSecs`, the fresh review of #1370, F8): that stop waits for each fiscal operation
    /// too, and a Z of 25 minutes must not run the 20 minutes' deadline out. Bounded as a service's
    /// stop is ([`LONGEST_STOP_SECS`]), and by the supervisor's own pause: a start that never serves
    /// after it, or a stop that hangs, still fails the version.
    ///
    /// FR-20.140: and a sleep of the machine under a version handed over to is no time of its own, as the supervisor's watch
    /// has it (`supervisor.rs#ApiWatch`): else its word, lost in the last look before and the first one after, is an hour lost.
    pub fn step(&mut self, now: u64, observed: pointer::Observed, health: Option<Health>, t: &Tuning) -> Verdict {
        let gap = now.saturating_sub(std::mem::replace(&mut self.looked_at, now));
        if self.under_another {
            self.slept += gap.saturating_sub(LONGEST_GAP);
        }
        let now = now - self.slept;
        if let Some(h) = &health {
            self.under_another = h.handed_over && h.version.as_deref() == Some(self.expected.as_str());
        }
        let api_stop_asked = observed.running
            && health
                .as_ref()
                .filter(|h| h.version.as_deref() == Some(self.expected.as_str()))
                .and_then(|h| h.api.as_ref())
                .and_then(|a| a.stop_asked)
                .is_some_and(|(secs, limit)| secs < limit);
        let within_hint = self.within_hint(now, observed.pid, observed.stop_hint);
        let service_stopping = observed.stopping && within_hint;
        let process = self.process(observed.pid);
        let (now, stopping) = self.clock(now, service_stopping || api_stop_asked);
        if stopping {
            // Whatever answers next is another process (#1062).
            self.elsewhere = None;
            return Verdict::Wait;
        }
        // ⚠ A crash loop counts crashes, never restarts: an administrator's, or needrestart's after
        // a library upgrade, is not one (`pointer::Observed`). An orderly restart still delays the
        // confirmation, which needs five clean minutes of one process.
        if let Some(n) = observed.auto_restarts {
            // Linux: systemd's own count. It only moves when systemd started the service again after
            // its main process ended; an explicit start resets it, which counts nothing.
            if let Some(prev) = self.last_auto {
                for _ in prev..n {
                    self.restarts.push(now);
                }
            }
            self.last_auto = Some(n);
        } else {
            // Windows: a new process is a restart after a crash only when the service was seen
            // stopped with an error since the last one, which the SCM's recovery holds for at least
            // 5 s. Seen so, it is a new one whatever its id (FR-20.156). A new process with nothing seen between was a fast stop and start that someone
            // asked for. A systemd too old to count says neither: every new process counts, as it
            // always did. (Only while it runs: on Linux the old process is still seen stopping right
            // after the switch, and that is not a crash.)
            if observed.crashed == Some(true) {
                self.crash_seen = true;
            }
            if observed.running {
                if let Some(pid) = process {
                    if self.crash_seen || !same(self.last, process) {
                        let crash = match observed.crashed {
                            Some(_) => self.crash_seen,
                            None => true,
                        };
                        if self.last.is_some() && crash {
                            self.restarts.push(now);
                        }
                        // Whatever ended the last one, this process starts with a clean slate.
                        self.crash_seen = false;
                        self.last = Some(pid);
                    }
                }
            }
        }
        self.restarts.retain(|&at| now.saturating_sub(at) < t.crash_window_secs);
        if self.restarts.len() as u32 >= t.crash_limit {
            return Verdict::Failed(format!("it restarted {} times within {}", self.restarts.len(), span(t.crash_window_secs)));
        }
        if observed.running {
            self.down_since = None;
            if let Some(h) = health {
                // #1062: only a supervisor that runs the version watched says anything about it. The
                // one before, still running after a package moved the pointer and restarted nothing,
                // has hours of clean uptime that are not this version's: neither a confirmation nor
                // a failure, and the deadline does not run against it.
                if h.version.as_deref() != Some(self.expected.as_str()) {
                    let since = match self.elsewhere {
                        Some((since, seen)) if same(seen, process) => since,
                        _ => {
                            self.elsewhere = Some((now, process));
                            now
                        }
                    };
                    if now.saturating_sub(since) >= ANOTHER_VERSION_SECS {
                        return Verdict::AwaitsRestart { runs: h.version.unwrap_or_else(|| "a version that does not say which".into()) };
                    }
                    return Verdict::Wait;
                }
                self.elsewhere = None;
                // ⚠ A supervisor that judges is taken at its word, by its clock (FR-20.140): the API's own `uptimeSecs` may
                // move with the machine's clock, and this watch's own counts would fail a version the supervisor does not.
                if let Some(judged) = h.api.as_ref().and_then(|a| a.judged.as_ref()).filter(|_| h.handed_over) {
                    self.waits_there = true;
                    return match judged {
                        Judged::Failed(why) => Verdict::Failed(why.clone()),
                        Judged::Clean => Verdict::LeftToTheSupervisor,
                        Judged::Watches => Verdict::Wait,
                    };
                }
                // B44: an API that exits again and again, or does not serve, under a supervisor that
                // runs fails the version by the same numbers as a service that does.
                if let Some(a) = &h.api {
                    if let Some(failed) = self.api_step(now, process, a, t) {
                        return failed;
                    }
                }
                // ⚠ Never confirmed under the supervisor of the version before: its own has not started yet.
                if h.handed_over {
                    self.waits_there |= h.api_serving_secs.is_some_and(|s| s >= t.clean_secs);
                } else {
                    if std::mem::take(&mut self.waits_there) {
                        self.deadline_from = now;
                    }
                    if ran_clean(t, h.uptime_secs, h.api_serving_secs) && now >= self.at_least {
                        return Verdict::Confirmed;
                    }
                }
            } else if std::mem::take(&mut self.waits_there) {
                // Nobody judges it while its supervisor says nothing: the deadline runs from here until it does again.
                self.deadline_from = now;
            }
        } else {
            // Whatever answers next is another process (#1062).
            self.elsewhere = None;
            // ⚠ A failure even when only another version was seen answering before it went down. An
            // operator's stop is read as one, and so is a version that exited at its first start
            // between two looks (a refusal systemd does not restart), and that one must be gone back
            // from: the two look the same from here.
            let since = *self.down_since.get_or_insert(now);
            if now.saturating_sub(since) >= t.down_secs {
                return Verdict::Failed(format!("it has not been running for {} seconds", now - since));
            }
        }
        if !self.waits_there && now.saturating_sub(self.deadline_from) >= t.deadline_secs {
            return Verdict::Failed(format!("it did not run cleanly for {} within {}", span(t.clean_secs), span(t.deadline_secs)));
        }
        Verdict::Wait
    }
}

impl Watch {
    /// One look, judged: what the service manager and the supervisor say, and when the process they name began.
    ///
    /// ⚠ The start is read before the supervisor is asked: one that then answers had not ended, so it is that one's start.
    fn judge(&mut self, now: &dyn Fn() -> u64, observed: Result<pointer::Observed>, says: &dyn Fn() -> Option<serde_json::Value>, born: &dyn Fn(u32) -> Option<u64>, t: &Tuning) -> Verdict {
        let start = |o: &pointer::Observed| o.pid.and_then(born);
        let before = observed.as_ref().ok().map(start);
        let (observed, health) = seen(observed, says);
        self.born = before.unwrap_or_else(|| start(&observed));
        self.step(now(), observed, health, t)
    }

    /// B44: count the API's exits the supervisor reports, each once, and judge them and its time not
    /// served by the watch's numbers. A new supervisor process, with the id of the last one too, counts from its first
    /// exit again; its exits before the watch began count by their age, within the window.
    fn api_step(&mut self, now: u64, process: Option<Process>, a: &ApiCounts, t: &Tuning) -> Option<Verdict> {
        let counted = match self.api_seen {
            Some((seen, n)) if same(seen, process) && n <= a.exits => n,
            _ => 0,
        };
        let new = (a.exits - counted) as usize;
        for age in a.exit_secs_ago.iter().rev().take(new) {
            if *age < t.crash_window_secs {
                self.api_exits.push(now as i64 - *age as i64);
            }
        }
        self.api_seen = Some((process, a.exits));
        self.api_exits.retain(|&at| (now as i64 - at) < t.crash_window_secs as i64);
        if self.api_exits.len() as u32 >= t.crash_limit {
            return Some(Verdict::Failed(format!("its API exited {} times within {}", self.api_exits.len(), span(t.crash_window_secs))));
        }
        match a.not_serving_secs {
            Some(secs) if secs >= t.down_secs => Some(Verdict::Failed(format!("its API has not served for {secs} seconds"))),
            _ => None,
        }
    }
}

/// Whether two looks named the same process, or both named none.
fn same(a: Option<Process>, b: Option<Process>) -> bool {
    a.zip(b).map_or(a.is_none() && b.is_none(), |(a, b)| a.is(&b))
}

/// FR-20.20: the watch's test of a confirmation: the supervisor has run `clean_secs` in one process,
/// and its API has served as long. B46-W3: `update settle` on a missing state asks the same of the
/// version that serves ([`settle_missing`]).
fn ran_clean(t: &Tuning, uptime_secs: u64, api_serving_secs: Option<u64>) -> bool {
    uptime_secs >= t.clean_secs && api_serving_secs.is_some_and(|s| s >= t.clean_secs)
}

/// Set by the OS's stop: the watch ends, the attempt stays marked, and the next start resumes it.
static STOP: AtomicBool = AtomicBool::new(false);

/// What the supervisor at `endpoint` says about itself, or `None` when it does not answer in time.
fn health(rt: &tokio::runtime::Runtime, endpoint: &str) -> Option<Health> {
    health_from(&status_at(rt, endpoint)?)
}

fn status_at(rt: &tokio::runtime::Runtime, endpoint: &str) -> Option<serde_json::Value> {
    // ⚠ The timeout is made inside the runtime: a tokio timer built outside one panics ("no reactor
    // running"), which is how the first upgrade lane found the helper dying at its first look.
    let answer = rt
        .block_on(async { tokio::time::timeout(Duration::from_secs(3), crate::ipc::request(endpoint, &crate::ipc::Request::Status)).await })
        .ok()?
        .ok()?;
    answer.status
}

/// The supervisor's status, read as health.
///
/// ⚠ The API's OWN account (`api`, its `/status` over its control socket), never only its process.
/// A process alive and not serving (waiting for a lock a stopped start left, or hung before it
/// listens) is no clean run: the helper of the first 0.1.4 rollback lane called the version it went
/// back to "running" while its API had served nothing for minutes. The control socket exists only
/// once the API serves, and its `uptimeSecs` counts from then. A stopping API says `ok: false`.
fn health_from(s: &serde_json::Value) -> Option<Health> {
    let api = &s["api"];
    let serving = (api["ok"] == true).then(|| api["uptimeSecs"].as_u64()).flatten();
    // B44: what the supervisor counted of its API, when it is one that counts.
    let w = &s["apiWatch"];
    let counts = w["exits"].as_u64().map(|exits| ApiCounts {
        exits: u32::try_from(exits).unwrap_or(u32::MAX),
        exit_secs_ago: w["exitSecsAgo"].as_array().into_iter().flatten().filter_map(|a| a.as_u64()).collect(),
        not_serving_secs: w["notServingSecs"].as_u64(),
        judged: w.get("failed").map(|f| match f.as_str() {
            Some(why) => Judged::Failed(why.into()),
            None if w["underWatch"] == false => Judged::Clean,
            None => Judged::Watches,
        }),
        stop_asked: w["stopAskedSecs"].as_u64().zip(w["stopAskedLimitSecs"].as_u64()),
    });
    let (api_version, home) = (s["apiVersion"].as_str(), s["homeVersion"].as_str());
    Some(Health { uptime_secs: s["uptimeSecs"].as_u64()?, api_serving_secs: serving, version: api_version.or(home).map(str::to_string), handed_over: api_version.is_some() && api_version != home, api: counts })
}

fn watch(t: &Tuning, expected: &str) -> Verdict {
    watch_at_least(t, expected, 0)
}

/// B47 mend (F2): the numbers of the watch of a way back a person asked, and how long it lasts at
/// least: the update's own (five clean minutes, three crashes in ten), never confirmed before the
/// crash window has passed, and with a deadline never shorter than that window. A version before
/// that serves its five minutes and then crashes three times within ten (the design's row 65) is
/// returned from, while the version left is still on disk.
fn back_numbers(t: &Tuning) -> (Tuning, u64) {
    (Tuning { deadline_secs: t.deadline_secs.max(t.crash_window_secs + 30), ..*t }, t.crash_window_secs)
}

/// [`watch`], confirmed no sooner than `at_least` seconds into it ([`Watch::at_least`]).
fn watch_at_least(t: &Tuning, expected: &str, at_least: u64) -> Verdict {
    watch_until(t, expected, at_least, &|| false)
}

/// And ended with no verdict once `left` says that nothing is watched any more.
fn watch_until(t: &Tuning, expected: &str, at_least: u64, left: &dyn Fn() -> bool) -> Verdict {
    let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => return Verdict::Failed(format!("no runtime to watch with: {e}")),
    };
    let started = Instant::now();
    let mut w = Watch::new(expected).at_least(at_least);
    loop {
        if STOP.load(Ordering::SeqCst) || left() {
            return Verdict::Wait;
        }
        let says = || status_at(&rt, &crate::ipc::default_endpoint());
        match w.judge(&|| started.elapsed().as_secs(), pointer::observe(), &says, &crate::birth::born, t) {
            Verdict::Wait => std::thread::sleep(Duration::from_secs(1)),
            v => return v,
        }
    }
}

/// One look of the watch: what the service manager says of the service, and what its supervisor says of itself.
///
/// ⚠ A service manager that cannot be asked says neither "stopped" nor "crashed": the supervisor's word goes, with its own
/// process, by which its API's exits are counted once. With no word either nothing is known, and the watch's deadline runs.
fn seen(observed: Result<pointer::Observed>, says: &dyn Fn() -> Option<serde_json::Value>) -> (pointer::Observed, Option<Health>) {
    let (says, observed) = match observed {
        Ok(o) => (if o.running { says() } else { None }, o),
        Err(_) => {
            let says = says();
            let pid = says.as_ref().and_then(|s| s["pid"].as_u64()).and_then(|p| u32::try_from(p).ok());
            (says, pointer::Observed { running: true, pid, crashed: Some(false), ..Default::default() })
        }
    };
    (observed, says.as_ref().and_then(health_from))
}

fn data_dir() -> Result<PathBuf> {
    Ok(crate::config::Paths::resolve()?.data)
}

/// B44: what the API says is in flight, asked through the supervisor before a way back by a restart
/// (`api` in the supervisor's status: the API's own `/status`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InFlight {
    /// Fiscal work (`fiscalInFlight`) or background tasks (`backgroundTasks`, the count the drain
    /// reads) are in flight: how many of each.
    Busy { fiscal: u64, tasks: u64 },
    /// Nothing is.
    Idle,
    /// No answer within [`IN_FLIGHT_ASK`]: the API is not running, is restarting or hangs. ⚠ Read as
    /// nothing in flight before a way back, where the gate of an update reads it as busy: an update can
    /// wait, a shop with no server cannot, and nothing that does not answer can be waited for.
    NoAnswer,
}

/// B44: how long the question before a way back waits for its answer.
pub const IN_FLIGHT_ASK: Duration = Duration::from_secs(5);
/// B44: how often it is asked while something is in flight.
pub const IN_FLIGHT_EVERY: Duration = Duration::from_secs(1);
/// B44: how long the helper's own way back, after a version failed its watch, waits for what is in
/// flight before it goes on: a version that fails must not stay.
pub const OWN_WAY_BACK_WAITS: Duration = Duration::from_secs(5 * 60);

/// B44: the supervisor's status read for what is in flight. `api` is the API's own `/status`, or an
/// error where the supervisor could not ask it within its 2 s: no answer. A status from an API that
/// counts no background tasks (one from before B44) says fiscal work alone.
pub fn in_flight_from(status: &serde_json::Value) -> InFlight {
    let api = &status["api"];
    let Some(fiscal) = api["fiscalInFlight"].as_u64() else { return InFlight::NoAnswer };
    let tasks = api["backgroundTasks"].as_u64().unwrap_or(0);
    if fiscal == 0 && tasks == 0 {
        InFlight::Idle
    } else {
        InFlight::Busy { fiscal, tasks }
    }
}

/// B44: ask the supervisor what its API has in flight ([`in_flight_from`]), as the gate of an update
/// asks it: over the supervisor's channel, which asks the API's control socket.
fn ask_in_flight(rt: &tokio::runtime::Runtime) -> InFlight {
    rt.block_on(in_flight_of(crate::ipc::request(&crate::ipc::default_endpoint(), &crate::ipc::Request::Status)))
}

/// B44: what a status request answers of what is in flight: [`in_flight_from`] the supervisor's
/// status, and no answer when it fails, says no status, or takes longer than [`IN_FLIGHT_ASK`].
async fn in_flight_of(request: impl std::future::Future<Output = std::io::Result<crate::ipc::Response>>) -> InFlight {
    match tokio::time::timeout(IN_FLIGHT_ASK, request).await {
        Ok(Ok(answer)) => answer.status.as_ref().map_or(InFlight::NoAnswer, in_flight_from),
        _ => InFlight::NoAnswer,
    }
}

/// B44: how a wait for what is in flight ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Quiet {
    /// Nothing is in flight.
    Idle,
    /// The API gave no answer: nothing to wait for, and the way back goes on at once.
    NoAnswer,
    /// Still in flight when the wait's limit came: the way back goes on.
    GaveUp { fiscal: u64, tasks: u64 },
    /// The helper is being stopped (`STOP`): the way back goes on as it did before B44.
    Stopped,
}

/// B44: a clock a wait can be tested on: the time since it began, and a sleep.
pub trait Clock {
    fn elapsed(&self) -> Duration;
    fn sleep(&mut self, d: Duration);
}

/// The real one.
pub(crate) struct Wall(pub Instant);

impl Clock for Wall {
    fn elapsed(&self) -> Duration {
        self.0.elapsed()
    }
    fn sleep(&mut self, d: Duration) {
        std::thread::sleep(d);
    }
}

/// B44: before a way back by a restart, wait until the API has no fiscal work and no background task
/// in flight, asking every [`IN_FLIGHT_EVERY`], for `limit` at most. An API that gives no answer has
/// nothing that can be waited for: the wait ends at once.
pub fn wait_for_quiet(ask: &mut dyn FnMut() -> InFlight, clock: &mut dyn Clock, limit: Duration, stop: &dyn Fn() -> bool) -> Quiet {
    loop {
        let asked_at = clock.elapsed();
        match ask() {
            InFlight::Idle => return Quiet::Idle,
            InFlight::NoAnswer => return Quiet::NoAnswer,
            InFlight::Busy { fiscal, tasks } => {
                if stop() {
                    return Quiet::Stopped;
                }
                if clock.elapsed() >= limit {
                    return Quiet::GaveUp { fiscal, tasks };
                }
                // Once a second from the ask before, an answer's own time included, never past the limit.
                let next = (asked_at + IN_FLIGHT_EVERY).min(limit);
                clock.sleep(next.saturating_sub(clock.elapsed()));
            }
        }
    }
}

/// B44: the helper's own wait before a way back by a restart, on this machine: the supervisor asked
/// on the wall clock, until the helper is stopped ([`own_way_back_wait`]).
fn quiet_before_a_restart() -> Quiet {
    match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => own_way_back_wait(&mut || ask_in_flight(&rt), &mut Wall(Instant::now()), &|| STOP.load(Ordering::SeqCst)),
        Err(_) => Quiet::NoAnswer,
    }
}

/// B44: the wait of the helper's own way back, after a version failed its watch: [`wait_for_quiet`]
/// for [`OWN_WAY_BACK_WAITS`] at most, and what it ended in, logged.
fn own_way_back_wait(ask: &mut dyn FnMut() -> InFlight, clock: &mut dyn Clock, stop: &dyn Fn() -> bool) -> Quiet {
    let limit = OWN_WAY_BACK_WAITS;
    let quiet = wait_for_quiet(ask, clock, limit, stop);
    match quiet {
        Quiet::Idle => tracing::info!("nothing fiscal and no background task in flight: the way back goes on"),
        Quiet::NoAnswer => tracing::info!("the API gives no answer, so nothing in flight can be waited for: the way back goes on at once"),
        // The API's stop waits for each fiscal operation in flight (`graceful-stop.ts`, up to 1710 s; 25 s under launchd).
        Quiet::GaveUp { fiscal, tasks } => tracing::warn!(fiscal, tasks, secs = limit.as_secs(), "still in flight after the wait's limit: the way back goes on, and the API's stop waits for each fiscal operation in flight, as long as this system lets it"),
        Quiet::Stopped => tracing::info!("the helper is being stopped: the way back goes on without waiting"),
    }
    quiet
}

/// What a switch asks of the machine and of the running server: the service manager's calls
/// (`pointer.rs`, one to one) and the three questions put to the supervisor. [`Live`] is the real
/// one. The tests' double records what it was asked, in order, so what a switch does to a machine,
/// and what a refusal leaves alone, is asserted with no service manager in reach.
trait World {
    /// The version the service is pointed at.
    fn service_version(&self, root: &Root) -> Option<String>;
    /// What the service manager says of the service; an error: it cannot be asked (systemd's bus away).
    fn observed(&self) -> Result<pointer::Observed>;
    /// One look at the service. A service manager that cannot be asked says nothing of the server: the server's own answer does.
    fn look(&self) -> Look {
        match self.observed() {
            Ok(o) if o.running => Look::Runs,
            Ok(o) if o.stopping => Look::Stops,
            Ok(_) => Look::Down,
            Err(_) if self.answering().is_some() => Look::Runs,
            Err(_) => Look::Unknown,
        }
    }
    /// Whether the server's service runs now.
    fn running(&self) -> bool {
        self.look() == Look::Runs
    }
    /// B47 mend 3 (F-A): the version the supervisor that answers says it runs (`homeVersion`), or
    /// None when none answers within 3 seconds.
    fn answering(&self) -> Option<String>;
    /// B47 mend 5 (F1): the run of the supervisor that runs now ([`supervisor_run`]), or None when the
    /// service does not run.
    fn supervisor(&self) -> Option<install::SupervisorRun>;
    /// B47 mend 5 (F2, F5): the service does not run, and neither comes up nor is being stopped within
    /// [`STAYS_DOWN`] (a start under way, systemd's `RestartSec` before its own restart, another's stop).
    /// [`Look::Down`] by answered looks alone, one after the other; [`Look::Unknown`] after as many with no answer.
    fn stays_down(&self) -> Look {
        let (mut down, mut unknown) = (0, 0);
        loop {
            match self.look() {
                Look::Runs | Look::Stops => return Look::Runs,
                Look::Down => down += 1,
                Look::Unknown => (down, unknown) = (0, unknown + 1),
            }
            if down > STAYS_DOWN {
                return Look::Down;
            }
            if unknown > STAYS_DOWN {
                return Look::Unknown;
            }
            self.pause(Duration::from_secs(1));
        }
    }
    fn stop_for_switch(&self) -> Result<()>;
    fn point_service(&self, root: &Root, version: &str, data: &Path, first: bool) -> Result<()>;
    /// FR-20.130: Windows' active hours for the maintenance window, by a package's install: a `first` one, or one
    /// on a machine whose server never set them. It never fails the install. Off Windows nothing.
    fn active_hours(&self, first: bool);
    fn point_helper(&self, root: &Root, version: &str) -> Result<()>;
    fn restart(&self) -> Result<()>;
    /// The helper's own restart after an abnormal end, on or off ([`keep_restart`]).
    fn keep_helper_restart(&self, on: bool) -> Result<bool>;
    /// #1414 (F2): the helper started for what a person's command marked, and seen to take it up
    /// ([`handed_over`]: a run holds its mark of a run, or `taken` says the mark was taken up), started
    /// once more if not. `Err`: its first start was refused.
    fn hand_over(&self, root: &Root, taken: &dyn Fn() -> bool) -> Result<HandedOver>;
    /// macOS: the service of an installed server starts with no helper beside it, as systemd's `Wants=`
    /// starts one. The MSI starts the helper itself. So a package's install starts it here, and it waits.
    fn starts_unwatched(&self) -> bool;
    /// macOS: launchd has the service loaded: it runs, or was tried.
    fn loaded(&self) -> bool;
    /// What a first install leaves when it is rolled back: no service, no helper, no firewall rule.
    fn unregister(&self) -> Result<()>;
    /// What the running server says its data is compatible with ([`data_compatibility`]).
    fn data_compatibility(&self) -> crate::fcv::Data;
    /// The supervisor's gate, asked again right before a switch: `Ok` when it is open, else why not. The restart's.
    fn gate(&self) -> std::result::Result<(), String>;
    /// FR-20.137: the handover's gate. Asked only under a supervisor that says it knows the restart that follows.
    fn handover_gate(&self) -> HandoverGate;
    /// FR-20.137: what the supervisor that runs says of itself, its status; null with no answer within 5 seconds.
    fn says(&self) -> serde_json::Value;
    /// FR-20.152: whether the ask of the server's page still stands ([`page_ask::take_up_at`]).
    fn take_up(&self, ask: &str) -> Option<bool>;
    /// FR-20.138: which version's API serves.
    fn api(&self) -> by_handover::Api;
    /// The API of `version` stands by beside it, proven; else why not.
    fn stand_by(&self, version: &str) -> std::result::Result<(), by_handover::Off>;
    /// The handover to it; None with no answer in the time one may take.
    fn hand_over_api(&self) -> Option<std::result::Result<(), by_handover::Off>>;
    fn pause(&self, d: Duration);
    /// A backup taken by the running server before a switch ([`backup_now`]).
    fn backup(&self) -> Result<()>;
    /// B44: before a way back by a restart of the service, the wait until the API has no fiscal work
    /// and no background task in flight, five minutes at most ([`quiet_before_a_restart`]).
    fn quiet(&self) -> Quiet;
    /// B47: the tills registered to the server and not revoked, with the desktop app each runs, by the
    /// API's own status (`updates::tills_from`); None when it gives no answer within 5 seconds.
    fn tills(&self) -> Option<Vec<crate::updates::Till>>;
    /// FR-20.150: for how many seconds each backup at work has run, a restore and an upload too. None: the server did not say, and one may
    /// be at work (#1883).
    fn backups_at_work(&self) -> Option<Vec<u64>>;
}

/// This machine: its service manager, and the supervisor that runs on it.
struct Live;

/// What a look at the service says ([`World::look`], [`World::stays_down`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Look {
    Runs,
    Stops,
    Down,
    /// The service manager cannot be asked, and the server gives no answer: neither "runs" nor "stopped" is known.
    Unknown,
}

/// Every stop of the service by the helper, and every start: that the start is owed is written first ([`install::StartOwed`]),
/// and the helper's own restart is on before it, so that one killed in between is started again and makes the start.
fn stop_for_switch(root: &Root, world: &dyn World) -> Result<()> {
    owes_a_start_from_here(root, world);
    world.stop_for_switch()
}
fn owes_a_start_from_here(root: &Root, world: &dyn World) {
    install::StartOwed::note(root);
    keep_restart(root, &mut |on| world.keep_helper_restart(on));
}
fn restart(root: &Root, world: &dyn World) -> Result<()> {
    owes_a_start_from_here(root, world);
    world.restart()?;
    install::StartOwed::made(root);
    Ok(())
}

impl World for Live {
    fn service_version(&self, root: &Root) -> Option<String> {
        pointer::service_version(root)
    }
    fn observed(&self) -> Result<pointer::Observed> {
        pointer::observe()
    }
    fn answering(&self) -> Option<String> {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().ok()?;
        health(&rt, &crate::ipc::default_endpoint())?.version
    }
    fn supervisor(&self) -> Option<install::SupervisorRun> {
        supervisor_run(&crate::ipc::default_endpoint(), install::now_secs())
    }
    fn stop_for_switch(&self) -> Result<()> {
        pointer::stop_for_switch()
    }
    fn point_service(&self, root: &Root, version: &str, data: &Path, first: bool) -> Result<()> {
        pointer::point_service(root, version, data, first)
    }
    fn active_hours(&self, first: bool) {
        #[cfg(windows)]
        crate::night_restart_windows::write_by_a_package(first);
        #[cfg(not(windows))]
        let _ = first;
    }
    fn point_helper(&self, root: &Root, version: &str) -> Result<()> {
        pointer::point_helper(root, version)
    }
    fn restart(&self) -> Result<()> {
        pointer::restart()
    }
    fn keep_helper_restart(&self, on: bool) -> Result<bool> {
        pointer::keep_helper_restart(on)
    }
    fn hand_over(&self, root: &Root, taken: &dyn Fn() -> bool) -> Result<HandedOver> {
        handed_over(&mut pointer::start_helper, &mut || Lock::helper_runs(root).unwrap_or(false), taken, &mut Wall(Instant::now()))
    }
    fn starts_unwatched(&self) -> bool {
        #[cfg(target_os = "macos")]
        return crate::launchd::live::starts_unwatched();
        #[cfg(not(target_os = "macos"))]
        false
    }
    fn loaded(&self) -> bool {
        #[cfg(target_os = "macos")]
        return crate::launchd::live::loaded();
        #[cfg(not(target_os = "macos"))]
        true
    }
    fn unregister(&self) -> Result<()> {
        let _ = crate::service::platform::uninstall();
        pointer::remove_helper()?;
        pointer::remove_firewall();
        Ok(())
    }
    fn data_compatibility(&self) -> crate::fcv::Data {
        data_compatibility()
    }
    fn gate(&self) -> std::result::Result<(), String> {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| format!("the supervisor could not be asked ({e})"))?;
        // #1069: the gate alone, which needs no network. A supervisor that does not answer it (one
        // from before it) is asked for its whole update context, a node token included, as before.
        if let Some(gate) = ask_gate(&rt) {
            return gate;
        }
        match ask_context(&rt) {
            Some(c) if c.open => Ok(()),
            other => Err(other.map(|c| c.reason).unwrap_or_default()),
        }
    }
    fn handover_gate(&self) -> HandoverGate {
        let answered = tokio::runtime::Builder::new_current_thread().enable_all().build().ok().and_then(|rt| gate_answer(&rt));
        HandoverGate::read(answered.unwrap_or_default().get("handover"))
    }
    fn says(&self) -> serde_json::Value {
        supervisor_status().unwrap_or_default()
    }
    fn take_up(&self, ask: &str) -> Option<bool> {
        page_ask::take_up_at(&crate::ipc::default_endpoint(), ask)
    }
    fn api(&self) -> by_handover::Api {
        by_handover::Api::read(supervisor_status().as_ref())
    }
    fn stand_by(&self, version: &str) -> std::result::Result<(), by_handover::Off> {
        by_handover::stand_by_at(&crate::ipc::default_endpoint(), version)
    }
    fn hand_over_api(&self) -> Option<std::result::Result<(), by_handover::Off>> {
        by_handover::hand_over_at(&crate::ipc::default_endpoint())
    }
    fn pause(&self, d: Duration) {
        std::thread::sleep(d);
    }
    fn backup(&self) -> Result<()> {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
        backup_now(&rt)
    }
    fn quiet(&self) -> Quiet {
        quiet_before_a_restart()
    }
    fn tills(&self) -> Option<Vec<crate::updates::Till>> {
        crate::updates::tills_from(&api_status()?)
    }
    fn backups_at_work(&self) -> Option<Vec<u64>> {
        api_status()?.get("backupsInWorkSecs").filter(|said| said.is_array()).map(crate::updates::secs_of)
    }
}

/// B47 mend 5 (F2, F5): for how many seconds the service is looked at before a watch takes it as down and starts
/// it ([`World::stays_down`]): past systemd's `RestartSec=5` and a start under way.
const STAYS_DOWN: u32 = 15;

/// B47 mend 5 (F1): the run of the supervisor at `endpoint`: its process and its start by its own
/// account (`pid`, `now` less `uptimeSecs`), asked within 3 s; with no answer, the process the service
/// manager names, with no start of its own; None when the service does not run.
fn supervisor_run(endpoint: &str, now: i64) -> Option<install::SupervisorRun> {
    let answered = (|| {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().ok()?;
        let answer = rt.block_on(async { tokio::time::timeout(Duration::from_secs(3), crate::ipc::request(endpoint, &crate::ipc::Request::Status)).await }).ok()?.ok()?;
        supervisor_run_from(&answer.status?, now)
    })();
    answered.or_else(|| {
        run_named(&pointer::observe().ok()?, &crate::birth::born)
    })
}

/// The run of the supervisor that the service manager names, which gave no answer itself: told by when its process began.
fn run_named(o: &pointer::Observed, born: &dyn Fn(u32) -> Option<u64>) -> Option<install::SupervisorRun> {
    let pid = o.pid.filter(|_| o.running)?;
    Some(install::SupervisorRun { pid, started: None, born: born(pid) })
}

/// [`supervisor_run`] from the supervisor's status.
fn supervisor_run_from(status: &serde_json::Value, now: i64) -> Option<install::SupervisorRun> {
    let pid = u32::try_from(status["pid"].as_u64()?).ok()?;
    let up = i64::try_from(status["uptimeSecs"].as_u64()?).ok()?;
    Some(install::SupervisorRun { pid, started: Some(now.saturating_sub(up)), born: crate::birth::born(pid) })
}

/// The supervisor's status, asked within 5 s, or `None` with no answer.
fn supervisor_status() -> Option<serde_json::Value> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().ok()?;
    rt.block_on(async { tokio::time::timeout(IN_FLIGHT_ASK, crate::ipc::request(&crate::ipc::default_endpoint(), &crate::ipc::Request::Status)).await }).ok()?.ok()?.status
}

/// B47: the API's own status as the supervisor relays it ([`supervisor_status`]).
fn api_status() -> Option<serde_json::Value> {
    Some(supervisor_status()?["api"].clone())
}

/// What [`reconcile`] did: whether it moved the service's pointer, and whether it restarted the
/// service, which it does only when the service ran (B47 mend 4, finding 1: a pointer moved while
/// nothing ran starts nothing).
#[derive(Debug, Clone, PartialEq, Eq)]
struct Reconciled {
    moved: bool,
    /// Restarted on the version the state names: the restart made AND the pointer moved.
    restarted: bool,
    /// B47 mend 5 (F2): what failed once the service was stopped (its pointing, its restart) or in
    /// the helper's pointer, said; the run goes on, and [`turn`] decides whether it ends.
    fault: Option<String>,
    /// B47 mend 6: what [`ensure_serving`] came to after its stop, when it made one.
    ensured: Option<Ensured>,
}

/// B47 mend 5 (F2): the service pointed at `version`, tried a second time when the first fails: after
/// a stop nothing may end the run before the service is started again.
fn point_twice(root: &Root, world: &dyn World, version: &str, data: &Path) -> Result<()> {
    world.point_service(root, version, data, false).or_else(|e| {
        tracing::warn!(%version, error = %format!("{e:#}"), "the service could not be pointed at the version: trying once more");
        world.point_service(root, version, data, false)
    })
}

/// B47 mend 6: what the caller of [`ensure_serving`] knows of what it did just before.
#[derive(Debug, Clone, Default)]
struct After {
    /// The caller stopped the service itself and waited for the stop (`World::stop_for_switch`): what
    /// runs is then known at once (`World::running`), since nothing starts a service after a stop it
    /// was asked for (systemd's `Restart=` and the SCM's failure actions act on a crash, not on a
    /// stop), and waiting [`STAYS_DOWN`] would only lengthen the outage. Otherwise
    /// [`World::stays_down`] is asked: systemd's own restart or a start under way is waited out.
    stopped: bool,
    /// The version that ran before the caller's stop, or that its watch saw running: what runs when
    /// the supervisor gives no answer.
    ran: Option<String>,
    /// The caller's pointing of the service at the state's version: None when it made none, else
    /// what came of it (`Err`: why it failed). B47 mend 7 (F3): a failure that left the pointer at the
    /// state's version (on Windows the firewall rule after it) is its rest
    /// ([`install::ServingFault::rest`]), never a pointing that failed.
    pointing: Option<std::result::Result<(), String>>,
    /// Another version that runs may be restarted: the caller owes it a restart (after its own stop
    /// and pointing, or a watch that saw another version still answering). False at the start of a
    /// watch, where a restart just asked may still be under way.
    restart_other: bool,
    /// The return (`return_watch`, by its `at`) the start is made for: counted on it before the
    /// restart, its wait between restarts kept while another version answers, and what runs said on
    /// it ([`install::Returned::seen`]).
    ret: Option<i64>,
    /// B47 mend 7 (F2): the caller found another version running with the service already pointed at
    /// the state's version, after a restart: that restart was lost, and is owed. Made only once the
    /// wait after the last one has passed ([`install::ServingFault::restarted`]), and counted.
    lost: bool,
}

/// B47 mend 6: what [`ensure_serving`] found, and did.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Ensured {
    /// The state's version runs: it ran already, or was started or restarted now (`started`).
    Serves { started: bool },
    /// Another version runs (`runs`), and is left running: the service does not name the state's
    /// version (its pointing failed), its restart is not owed or not yet due, or was refused
    /// (`refused`). `started`: nothing ran, and it was started now on the version the service names.
    Other { runs: String, started: bool, refused: Option<String> },
    /// Nothing runs, and its start was refused: tried again at `due` (unix seconds) by the run, which
    /// waits for it ([`wait_to_retry`]). Never a verdict on a version.
    Waits { due: i64, refused: String },
}

/// B47 mend 6 (the coordinator's ruling): THE step after every stop or restart of the helper's own,
/// under the update lock, which the caller holds: the version the update state names is made to serve,
/// and what is wrong is recorded on the state ([`UpdateState::serving`]) and said, never returned as
/// an error. Every path that stops or restarts the service calls it (`reconcile`, `turn`,
/// `switch_to_offered`, `restart_lost`, `go_back`, `back_watch` in every branch, `return_watch`), and
/// none handles "after the stop" on its own. B47 mend 7 (F1): a person's command never stops the
/// service; it marks, and the helper's `reconcile` makes the switch.
/// 1. What must run (`current`), what the service names (its pointer) and what runs: nothing, when it
///    stays down ([`After::stopped`], else [`World::stays_down`]); else the version its supervisor
///    answers with, or what the caller saw running, or what the pointer names.
/// 2. Nothing runs: started at once on what the pointer names. Refused: recorded with the count, and
///    [`Ensured::Waits`] until the next try (a minute, doubled, 16 minutes at most; a return's own
///    wait for a return), never an error: no supervisor runs to wake a later run. B47 mend 7 (N3):
///    nothing written before the start stops it: a state that cannot be read or saved is said loudly,
///    and the service is started all the same.
/// 3. Another version runs: restarted only when the pointer names `current` and the caller owes it;
///    with the pointer not moved NEVER (it would start that version again: an endless outage), the
///    pointing failures counted and said (`POINTING FAILED n time(s)`), tried again by `reconcile`
///    once their wait has passed, with no stop. A refused restart that left nothing running (the SCM's
///    restart is a stop, then a start) is case 2. B47 mend 7 (F2): a restart found lost
///    ([`After::lost`]) is owed, counted, and made again only once its wait has passed.
/// 4. A refused start judges no version: the watches never run on it.
/// 5. Nobody can say what runs ([`Look::Unknown`]): nothing is started, and it is looked at again as after a refused start.
fn ensure_serving(root: &Root, world: &dyn World, after: &After, now: &dyn Fn() -> i64) -> Result<Ensured> {
    // After the caller's own stop, what cannot be known is a stopped service: its start is owed.
    let looks = || match after.stopped {
        false => world.stays_down(),
        true if world.running() => Look::Runs,
        true => Look::Down,
    };
    let state = match UpdateState::load(root) {
        Ok(state) => state,
        // B47 mend 7 (N3): a state that cannot be read never keeps the service stopped: no supervisor
        // runs to wake a later run. Started on what the service names, said loudly; the run then ends.
        Err(e) => {
            if looks() == Look::Down {
                let started = restart(root, world).map_err(|e| format!("{e:#}"));
                tracing::error!(error = %format!("{e:#}"), ?started, "THE UPDATE STATE CANNOT BE READ after a stop of the update helper's own: the service is started on the version it names all the same");
            }
            return Err(e);
        }
    };
    let want = state.current.clone();
    let pointer = world.service_version(root);
    let pointed = pointer.as_deref() == Some(want.as_str());
    let before = state.serving.clone();
    let mut fault = before.clone().unwrap_or_default();
    match &after.pointing {
        // B47 mend 7 (F3): the pointer moved, and the rest of the pointing failed.
        Some(Err(e)) if pointed => {
            fault.rest = Some(install::Tries::again(fault.rest.as_ref(), e, now()));
            fault.pointing = None;
        }
        Some(Err(e)) => fault.pointing = Some(install::Tries::again(fault.pointing.as_ref(), e, now())),
        Some(Ok(())) => {
            fault.pointing = None;
            fault.rest = None;
        }
        None if pointed => fault.pointing = None,
        None => {}
    }
    let ret = after.ret.filter(|at| state.return_pending().is_some_and(|r| r.at == *at));
    // The return's own record: what runs, and the count saved BEFORE its restart (B47 mend 3, F-A).
    let seen_on_return = |seen: &str| -> Result<()> {
        if let Some(at) = ret {
            let s = UpdateState::load(root)?;
            if s.return_pending().is_some_and(|r| r.at == at && r.seen != seen) {
                s.return_seen(at, seen).save(root)?;
            }
        }
        Ok(())
    };
    let restarted_for_return = |seen: &str| -> Result<()> {
        if let Some(at) = ret {
            UpdateState::load(root)?.return_restarted(at, now(), seen).save(root)?;
        }
        Ok(())
    };
    // B47 mend 7 (N3): with nothing running, a record that cannot be written never stops the start.
    let said_unrecorded = |what: &str, r: Result<()>| {
        if let Err(e) = r {
            tracing::error!(error = %format!("{e:#}"), "{what} COULD NOT BE RECORDED in the update state: the service is started all the same");
        }
    };
    let return_due = || UpdateState::load(root).ok().and_then(|s| s.return_pending().filter(|r| Some(r.at) == ret).map(install::Returned::next_restart_at));
    let look = looks();
    let ensured = if look == Look::Unknown {
        // ⚠ Never started on a guess: refused while the service manager cannot be asked, and made with no gate once it can.
        let why = "the service manager cannot be asked, and the server gives no answer";
        fault.refused = Some(install::Tries::again(fault.refused.as_ref(), why, now()));
        fault.runs = String::new();
        let due = return_due().unwrap_or_else(|| fault.refused.as_ref().map_or(now(), install::Tries::next_at));
        tracing::warn!(wanted = %want, due, "{why}: nothing is started, and it is looked at again");
        Ensured::Waits { due, refused: why.into() }
    } else if look == Look::Down {
        let starts = pointer.clone().unwrap_or_else(|| want.clone());
        let seen = "no version runs".to_string();
        said_unrecorded("THE RETURN'S RESTART", restarted_for_return(&seen));
        tracing::warn!(version = %starts, wanted = %want, "nothing runs after a stop of the update helper's own: starting the service");
        match restart(root, world) {
            Ok(()) => {
                fault.refused = None;
                fault.restarted = None;
                fault.runs = if pointed { String::new() } else { starts.clone() };
                if pointed {
                    Ensured::Serves { started: true }
                } else {
                    Ensured::Other { runs: starts, started: true, refused: None }
                }
            }
            Err(e) => {
                let e = format!("{e:#}");
                fault.refused = Some(install::Tries::again(fault.refused.as_ref(), &e, now()));
                fault.runs = String::new();
                said_unrecorded("WHAT RUNS INSTEAD OF THE VERSION RETURNED TO", seen_on_return(&format!("{seen}, and the restart for it was refused ({e})")));
                let due = return_due().unwrap_or_else(|| fault.refused.as_ref().map_or(now(), install::Tries::next_at));
                tracing::error!(version = %starts, error = %e, due, "THE SERVICE DOES NOT RUN: its start was refused; it is tried again, 16 minutes apart at most");
                Ensured::Waits { due, refused: e }
            }
        }
    } else {
        // B47 mend 4 (finding 5): a service that runs while its control channel gives no answer is
        // taken as running what the caller saw, or what it is pointed at.
        let runs = world.answering().or_else(|| after.ran.clone()).or_else(|| pointer.clone()).unwrap_or_else(|| want.clone());
        if runs == want {
            fault.refused = None;
            fault.restarted = None;
            fault.runs = String::new();
            Ensured::Serves { started: false }
        } else {
            fault.runs = runs.clone();
            let seen = format!("{runs} runs instead");
            if !pointed {
                match fault.pointing.as_ref() {
                    Some(p) => tracing::error!(%runs, wanted = %want, times = p.times, error = %p.error, "POINTING FAILED: the service is not pointed at the version the update state names; it is not restarted, and keeps running the one it names"),
                    // B47 mend 7 (N2): nothing failed to point: the stop before the pointing failed.
                    None => tracing::warn!(%runs, wanted = %want, "the service is not pointed at the version the update state names yet (nothing was pointed): it is not restarted, and keeps running the one it names until a run points it"),
                }
                seen_on_return(&seen)?;
                Ensured::Other { runs, started: false, refused: None }
            } else if !after.restart_other {
                Ensured::Other { runs, started: false, refused: None }
            } else {
                // B47 mend 7 (F2): a restart owed after one found lost waits as long as a refused one.
                let owed = fault.restarted.as_ref().filter(|_| after.lost).map(install::Tries::next_at);
                let due = if ret.is_some() { return_due() } else { fault.refused.as_ref().map(install::Tries::next_at).max(owed) };
                if due.is_some_and(|d| now() < d) {
                    seen_on_return(&seen)?;
                    tracing::warn!(%runs, wanted = %want, "another version runs: the service is restarted for the version the update state names at a later run");
                    Ensured::Other { runs, started: false, refused: None }
                } else {
                    restarted_for_return(&seen)?;
                    tracing::warn!(%runs, wanted = %want, lost = after.lost, "another version runs than the update state names: restarting the service");
                    match restart(root, world) {
                        Ok(()) => {
                            fault.refused = None;
                            if after.lost {
                                // Kept on disk (`UpdateState::keep`) while it may still run.
                                fault.restarted = Some(install::Tries::again(fault.restarted.as_ref(), &format!("{runs} still ran after the restart before"), now()));
                            } else {
                                fault.runs = String::new();
                                fault.restarted = None;
                            }
                            Ensured::Serves { started: true }
                        }
                        Err(e) => {
                            let e = format!("{e:#}");
                            fault.refused = Some(install::Tries::again(fault.refused.as_ref(), &e, now()));
                            said_unrecorded("WHAT RUNS INSTEAD OF THE VERSION RETURNED TO", seen_on_return(&format!("{seen}, and the restart for it was refused ({e})")));
                            // B47 mend 6 (F2): the SCM's restart is a stop, then a start: refused, it
                            // may have left nothing running.
                            if world.running() {
                                tracing::error!(%runs, wanted = %want, error = %e, "the restart was refused: the service still runs the version before");
                                Ensured::Other { runs, started: false, refused: Some(e) }
                            } else {
                                fault.runs = String::new();
                                let due = if ret.is_some() { return_due() } else { None }.unwrap_or_else(|| fault.refused.as_ref().map_or(now(), install::Tries::next_at));
                                tracing::error!(wanted = %want, error = %e, due, "THE SERVICE DOES NOT RUN: its restart stopped it, and its start was refused; it is tried again");
                                Ensured::Waits { due, refused: e }
                            }
                        }
                    }
                }
            }
        }
    };
    // Something runs: no start is owed. ⚠ Not where its start was refused, which the next run makes.
    if !matches!(ensured, Ensured::Waits { .. }) && install::StartOwed::is_there(root) {
        install::StartOwed::made(root);
    }
    // Written only when it changed: a look that finds all well writes nothing.
    let fault = Some(fault).filter(install::ServingFault::stands);
    if fault != before {
        let mut s = UpdateState::load(root)?;
        s.serving = fault;
        s.save(root)?;
    }
    Ok(ensured)
}

/// B47 mend 6: what [`Ensured`] says went wrong, for [`Reconciled::fault`]; None when it serves.
fn ensured_fault(e: &Ensured) -> Option<String> {
    match e {
        Ensured::Serves { .. } => None,
        Ensured::Waits { refused, .. } => Some(format!("the service was stopped and its restart was refused ({refused})")),
        Ensured::Other { runs, refused: Some(r), .. } => Some(format!("the restart was refused ({r}), and {runs} runs on")),
        Ensured::Other { runs, .. } => Some(format!("{runs} runs, not the version the update state names")),
    }
}

/// B47 mend 6: a pointing of the service that failed (`Err`) or was made (`Ok`), recorded where no
/// start follows it ([`reconcile`] with nothing running). B47 mend 7 (F3): one that failed after it
/// moved the pointer to the state's version (`names`) is its rest, never a pointing that failed.
fn record_pointing(root: &Root, pointed: &Result<()>, names: bool, now: i64) -> Result<()> {
    let state = UpdateState::load(root)?;
    let before = state.serving.clone();
    let mut fault = before.clone().unwrap_or_default();
    match pointed {
        Ok(()) => {
            fault.pointing = None;
            fault.rest = None;
        }
        Err(e) if names => {
            fault.pointing = None;
            fault.rest = Some(install::Tries::again(fault.rest.as_ref(), &format!("{e:#}"), now));
        }
        Err(e) => fault.pointing = Some(install::Tries::again(fault.pointing.as_ref(), &format!("{e:#}"), now)),
    }
    let fault = Some(fault).filter(install::ServingFault::stands);
    if fault != before {
        UpdateState { serving: fault, ..state }.save(root)?;
    }
    Ok(())
}

/// Make the pointers say what the state says: a crash between saving the state and moving one
/// leaves them apart, and the state is what was decided. `moved` when it moved the service's pointer,
/// which finishes a switch or a way back that was marked and not made ([`resumed_watch`]), and
/// `restarted` only when it restarted the service too.
///
/// ⚠ Never judged against the data (`fcv.rs`): it decides nothing. A version is judged where the
/// state is about to name it, and this only moves the pointers to what the state names already.
///
/// B47 mend 5 (F2): once it has stopped the service, no error ends it before the service runs again:
/// the pointing is tried twice, and what runs is then made sure of by [`ensure_serving`] (B47 mend 6),
/// whose faults are said in `fault`, never returned as an error: a run that ended here would leave
/// nothing running and no supervisor to wake a later one (review 4's probe).
///
/// B47 mend 6 (F1): a pointing that failed before (recorded on the state) is tried again only once
/// its wait has passed, and then with NO stop: pointed while it runs (Windows adds the firewall rule
/// beside, #590), and restarted only once it names the state's version. Failing again stops nothing,
/// restarts nothing, and counts. On Windows a pointer moved whose firewall rule failed is pointed
/// again the same way, for the rule (its rest, B47 mend 7).
///
/// B47 mend 7 (F3): a pointing fault whose pointer already names the state's version is over (a
/// switch made outside the helper, `update apply` or a package, pointed it): dropped here, never
/// waited for and never a fault that ends the turn. Only the rest of a pointing (the firewall rule)
/// is tried again then, once its wait has passed, and its failing ends no turn either.
fn reconcile(root: &Root, state: &UpdateState, world: &dyn World) -> Result<Reconciled> {
    let mut made = Reconciled { moved: false, restarted: false, fault: None, ensured: None };
    if state.current.is_empty() || !root.version_dir(&state.current).is_dir() {
        return Ok(made);
    }
    let pointer = world.service_version(root);
    let moved = pointer.as_deref() != Some(state.current.as_str());
    made.moved = moved;
    let recorded = state.serving.clone().unwrap_or_default();
    if !moved && recorded.pointing.is_some() {
        tracing::info!(current = %state.current, "the service names the version the update state names: the pointing fault recorded before is over");
        let mut s = UpdateState::load(root)?;
        if let Some(f) = s.serving.as_mut() {
            f.pointing = None;
        }
        s.serving = s.serving.filter(install::ServingFault::stands);
        s.save(root)?;
    }
    let failed_before = recorded.pointing.clone().filter(|_| moved);
    let rest_due = !moved && recorded.rest.as_ref().is_some_and(|r| install::now_secs() >= r.next_at());
    let mut faults = vec![];
    if let Some(p) = failed_before.as_ref().filter(|p| install::now_secs() < p.next_at()) {
        faults.push(format!("POINTING FAILED {} time(s): {}; tried again once its wait has passed", p.times, p.error));
    } else if moved || rest_due {
        if moved {
            tracing::warn!(current = %state.current, "the service was not pointed where the update state says: pointing it there");
        }
        let data = data_dir()?;
        // #590: a running server is stopped before its pointer and firewall rule move. B44: and only
        // once nothing fiscal and no background task is in flight, five minutes at most: this
        // finishes a way back a crash interrupted after the state was marked, a way back by a restart.
        // B47 mend 6 (F1): a try after a pointing that failed is made with no stop.
        // FR-20.140: nor where the state's version serves already, its pointer all that is missing: a handover in reverse
        // whose run ended before it moved.
        let running = world.running();
        let stop = running && moved && failed_before.is_none() && !by_handover::runs_whole(&world.says(), &state.current);
        if stop {
            world.quiet();
        }
        let stopped = if stop {
            match stop_for_switch(root, world) {
                Ok(()) => Some(true),
                Err(e) => {
                    faults.push(format!("the service could not be stopped ({e:#})"));
                    None
                }
            }
        } else {
            Some(false)
        };
        match stopped {
            // The stop failed: nothing pointed, and what runs made sure of.
            None => {
                let e = ensure_serving(root, world, &After { ran: pointer.clone(), ..After::default() }, &install::now_secs)?;
                faults.extend(ensured_fault(&e));
                made.ensured = Some(e);
            }
            Some(stopped) => {
                let pointed = point_twice(root, world, &state.current, &data);
                // B47 mend 7 (F3): failed after the pointer moved: its rest, which ends no turn.
                let names = world.service_version(root).as_deref() == Some(state.current.as_str());
                if let Err(e) = &pointed {
                    if names {
                        tracing::warn!(current = %state.current, error = %format!("{e:#}"), "the service is pointed at the version the update state names, and the rest of its pointing failed: tried again once its wait has passed, with no stop");
                    } else {
                        faults.push(format!("the service could not be pointed at {} ({e:#})", state.current));
                    }
                }
                if running {
                    // B44: the restart a try after a failed pointing owes waits for what is in flight
                    // too, once the pointing has moved (a pointing that fails again restarts nothing).
                    if !stop && moved && names {
                        world.quiet();
                    }
                    let after = After { stopped, ran: pointer.clone(), pointing: Some(pointed.as_ref().map(|_| ()).map_err(|e| format!("{e:#}"))), restart_other: moved, ..After::default() };
                    let e = ensure_serving(root, world, &after, &install::now_secs)?;
                    made.restarted = moved && matches!(e, Ensured::Serves { started: true });
                    if names {
                        faults.extend(ensured_fault(&e));
                    }
                    made.ensured = Some(e);
                } else {
                    // B47 mend 4 (finding 1): nothing ran, and nothing is started here.
                    record_pointing(root, &pointed, names, install::now_secs())?;
                }
            }
        }
    }
    if !state.last_known_good.is_empty() && root.version_dir(&state.last_known_good).is_dir() {
        if let Err(e) = world.point_helper(root, &state.last_known_good) {
            tracing::warn!(version = %state.last_known_good, error = %format!("{e:#}"), "the helper could not be pointed at the version known good: pointed again by the next run");
            faults.push(format!("the helper could not be pointed at {} ({e:#})", state.last_known_good));
        }
    }
    made.fault = (!faults.is_empty()).then(|| faults.join("; "));
    Ok(made)
}

/// B44 W5: what a run of the helper watches, from the update state and what [`reconcile`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Resumed {
    /// The attempt the state marks: a switch not yet confirmed, whose watch a run ended inside (its
    /// unit's limit, a shutdown, a power cut) left marked. Watched by the update's numbers.
    Attempt(Attempt),
    /// The version a way back went to, made by `reconcile` from the state's mark: the run before was
    /// ended after it marked the way back and before it made it (in its wait for what is in flight,
    /// F4 of the review of #1367). Watched as after any way back (row 65: "takes the watch up again").
    WayBack(String),
    /// B47 (FR-20.126, row 21): a way back a person asked, whose mark stands: the version gone back to
    /// is watched, and the version left returned to once if it fails ([`back_watch`]).
    Back(install::GoingBack),
    /// B47 mend 3 (F-A): the return to the version a person left, saved and its start not yet judged:
    /// its restart refused or lost, or its watch ended before a verdict ([`return_watch`]).
    Return(install::Returned),
    /// Nothing to watch: an update, if one is due.
    Nothing,
}

/// B44 W5: [`Resumed`] for a run that found `state` and whose [`reconcile`] `moved` the service.
fn resumed_watch(state: &UpdateState, moved: bool) -> Resumed {
    match (&state.attempting, &state.going_back) {
        (Some(a), _) => Resumed::Attempt(a.clone()),
        (None, Some(m)) => Resumed::Back(m.clone()),
        (None, None) => match state.return_pending() {
            Some(r) => Resumed::Return(r.clone()),
            None if moved => Resumed::WayBack(state.current.clone()),
            None => Resumed::Nothing,
        },
    }
}

/// The watch after a way back: the version gone back to confirmed running, or said loudly: there is
/// nothing further to go back to.
fn watch_after_a_way_back(t: &Tuning, version: &str) {
    match watch(&Tuning { clean_secs: t.clean_secs.min(120), ..*t }, version) {
        Verdict::Confirmed => tracing::info!(version = %version, "switched back: the previous version runs"),
        Verdict::Failed(r) => tracing::error!(version = %version, reason = %r, "switched back, and the previous version does not run either"),
        Verdict::AwaitsRestart { runs } => tracing::error!(version = %version, %runs, "switched back, and the service still runs another version"),
        Verdict::Wait | Verdict::LeftToTheSupervisor => {}
    }
}

/// Remove what the state does not keep, and what an interrupted install left beside the versions.
fn prune(root: &Root, state: &UpdateState) {
    let here = install::this_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf));
    for v in install::to_prune(&root.installed(), state) {
        let dir = root.version_dir(&v);
        if here.as_deref() == Some(dir.as_path()) {
            continue;
        }
        match install::remove_tree(&dir) {
            Ok(()) => tracing::info!(version = %v, "removed a version nothing needs any more"),
            Err(e) => tracing::warn!(version = %v, error = %format!("{e:#}"), "a version could not be removed"),
        }
    }
    for e in std::fs::read_dir(root.versions()).into_iter().flatten().flatten() {
        if e.file_name().to_string_lossy().starts_with(".incoming-") {
            let _ = install::remove_tree(&e.path());
        }
    }
}

/// FR-20.20's order: a backup first, then migrations (the new version's start), then the health
/// check (the watch). The OLD version's API takes it, of the data the new one is about to migrate.
/// ⚠ No backup, no switch: the version is tried again at a later chance, and downloaded again for
/// it, because every version the state does not keep is removed (`drop_not_switched`, `prune`).
fn backup_now(rt: &tokio::runtime::Runtime) -> Result<()> {
    let answer = rt
        .block_on(async { tokio::time::timeout(Duration::from_secs(2 * 3600 + 60), crate::ipc::request(&crate::ipc::default_endpoint(), &crate::ipc::Request::BackupNow { by_hand: false })).await })
        .map_err(|_| anyhow::anyhow!("the backup did not finish within two hours"))?
        .context("the supervisor could not be asked for a backup")?;
    if !answer.ok {
        anyhow::bail!("no backup: {}", answer.error.unwrap_or_default());
    }
    let status = answer.status.unwrap_or_default();
    if status["ok"].as_bool() != Some(true) {
        anyhow::bail!("the backup did not complete: {}", why_no_backup(&status));
    }
    let runs = status["runs"].as_array().map(|r| r.len()).unwrap_or(0);
    tracing::info!(orgs = runs, "backed up before the switch");
    Ok(())
}

/// Each organisation whose backup failed and why, as a person reads it on the status page (#1790): the disk that has no room for it.
fn why_no_backup(status: &serde_json::Value) -> String {
    let runs = status["runs"].as_array().map(Vec::as_slice).unwrap_or_default();
    let whys: Vec<String> = runs
        .iter()
        .filter(|r| r["status"].as_str() != Some("completed"))
        .filter_map(|r| Some(format!("{}: {}", r["slug"].as_str().or(r["orgId"].as_str())?, r["reason"].as_str()?)))
        .collect();
    let why = if whys.is_empty() { status.to_string() } else { whys.join("; ") };
    if why.contains(install::FOLDER_SILENT) { format!("{why}. {WITHOUT_A_BACKUP}") } else { why }
}

/// How a version is installed that no backup can be taken before: said where the disk has no room.
const WITHOUT_A_BACKUP: &str = "Without a backup it is installed only by hand: `lgr-server update apply` with --no-backup";

/// #1799: is there room for a version whose bundle has `size` bytes, and for the backup before it? Asked
/// before the bundle is written anywhere. The version used to be unpacked first, on a disk whose backups had
/// settled at what stays free for the database: the backup then found no room, and so again at every try,
/// each with its download.
/// - The API answers for the data's disk (`ask`: what the version takes there at most, and what stays): it
///   knows what stays free for the database and which old backups may give way.
/// - None: a supervisor or an API from before the question, or one that cannot say. Then, and where the
///   versions lie on a disk of their own, only that there is room to unpack (`free`: on their disk).
fn room_for(size: u64, same_disk: bool, free: Option<u64>, ask: &mut dyn FnMut(u64, u64) -> Option<std::result::Result<(), String>>) -> Result<()> {
    let (peak, stays) = if same_disk { (size.saturating_mul(4), size.saturating_mul(3)) } else { (0, 0) };
    let asked = ask(peak, stays);
    if let Some(Err(reason)) = &asked {
        anyhow::bail!("no room for the update: {reason}. {WITHOUT_A_BACKUP}");
    }
    // The bundle, and what `install::install_bundle_checked` then wants free beside it.
    let needed = size.saturating_mul(5);
    if let Some(free) = free.filter(|&free| free < needed && !(same_disk && asked.is_some())) {
        anyhow::bail!("no room for the update: {} MB are free where the versions are kept, and it needs about {} MB: at least {} MB have to be freed", free / 1_000_000, needed.div_ceil(1_000_000), (needed - free).div_ceil(1_000_000));
    }
    Ok(())
}

/// [`room_for`] of this machine.
fn room_here(rt: &tokio::runtime::Runtime, root: &Root, size: u64) -> Result<()> {
    let same = data_dir().map_or(true, |data| install::same_disk(&root.versions(), &data));
    room_for(size, same, crate::preflight::free_disk(&root.versions()), &mut |peak, stays| {
        let asked = crate::ipc::Request::UpdateRoom { peak, stays };
        let answer = rt.block_on(async { tokio::time::timeout(Duration::from_secs(120), crate::ipc::request(&crate::ipc::default_endpoint(), &asked)).await }).ok()?.ok()?;
        room_from(&answer)
    })
}

/// An `update-room` answer: there is room, or why not. `None` for a refusal, which is what a supervisor or
/// an API from before the request gives, and for an answer that says neither.
fn room_from(answer: &crate::ipc::Response) -> Option<std::result::Result<(), String>> {
    let status = answer.status.as_ref().filter(|_| answer.ok)?;
    Some(if status["ok"].as_bool()? { Ok(()) } else { Err(status["reason"].as_str().unwrap_or("the disk is full").chars().take(1000).collect()) })
}

/// #1799: what was unpacked for an update that was then not made goes at once, not at the helper's next run:
/// until then it takes room that the nights' backups give way for. ⚠ Only what the state does not keep
/// ([`prune`]), so never the version before (B46), and only under the update lock: another install that holds
/// it may have unpacked a version its state does not name yet.
fn drop_not_switched(root: &Root) {
    match Lock::take_within(root, Duration::from_secs(5)).and_then(|lock| Ok((lock, UpdateState::load(root)?))) {
        Ok((Some(_lock), state)) => prune(root, &state),
        Ok((None, _)) => tracing::info!("another install holds the update lock: what was not switched to goes at the next run"),
        Err(e) => tracing::warn!(error = %format!("{e:#}"), "what was not switched to could not be removed: it goes at the next run"),
    }
}

/// The supervisor's answer to `update-context`. Untrusted, every field: the gate decides only WHEN,
/// and what is installed is decided by the bytes' signatures.
#[derive(Debug, Clone)]
struct UpdateContext {
    server: String,
    token: String,
    egress: (u16, String),
    open: bool,
    reason: String,
    /// FR-20.137: the handover's gate; None from a supervisor that has the restart's alone.
    handover: Option<HandoverGate>,
}

impl UpdateContext {
    /// Whether the look goes on, by the gate of the kind chosen for the version (`prepared`), at either while none is
    /// chosen: `updates.rs#wake_gate`'s rule. Else why not.
    fn goes_on(&self, prepared: Option<&install::Preparing>) -> std::result::Result<(), String> {
        match (&self.handover, prepared) {
            (Some(HandoverGate::Open), None) => Ok(()),
            (Some(HandoverGate::Open), Some(p)) if p.handover => Ok(()),
            (Some(HandoverGate::Closed(why)), Some(p)) if p.handover => Err(why.clone()),
            _ if self.open => Ok(()),
            _ => Err(self.reason.clone()),
        }
    }
}

/// FR-20.137: what the supervisor answers of the handover's gate.
#[derive(Debug, Clone, PartialEq, Eq)]
enum HandoverGate {
    Open,
    Closed(String),
    /// Too little memory for a second API: the version is switched to by a restart (row 4).
    TooLittleMemory(String),
}

impl HandoverGate {
    /// ⚠ An answer that is not there, or does not say, is a closed gate.
    fn read(said: Option<&serde_json::Value>) -> Self {
        let said = said.unwrap_or(&serde_json::Value::Null);
        let why = said["reason"].as_str().unwrap_or("the supervisor does not say whether a handover may be made now").to_string();
        match (said["open"].as_bool(), said["tooLittleMemory"].as_bool()) {
            (Some(true), _) => HandoverGate::Open,
            (_, Some(true)) => HandoverGate::TooLittleMemory(why),
            _ => HandoverGate::Closed(why),
        }
    }
}

fn ask_context(rt: &tokio::runtime::Runtime) -> Option<UpdateContext> {
    // A node token may take the supervisor a network round trip.
    let answer = rt
        .block_on(async { tokio::time::timeout(Duration::from_secs(60), crate::ipc::request(&crate::ipc::default_endpoint(), &crate::ipc::Request::UpdateContext)).await })
        .ok()?
        .ok()?;
    if !answer.ok {
        tracing::info!(reason = %answer.error.unwrap_or_default(), "the supervisor gives no update context");
        return None;
    }
    let s = answer.status?;
    let server = s["server"].as_str()?.to_string();
    // https only, and short: it is a base URL, never a place to read bytes from unchecked.
    if !server.starts_with("https://") || server.len() > 200 {
        return None;
    }
    Some(UpdateContext {
        server,
        token: s["token"].as_str().filter(|t| t.len() < 8192)?.to_string(),
        egress: (s["egress"]["port"].as_u64().and_then(|p| u16::try_from(p).ok())?, s["egress"]["secret"].as_str()?.to_string()),
        open: s["gate"]["open"].as_bool() == Some(true),
        reason: s["gate"]["reason"].as_str().unwrap_or_default().to_string(),
        handover: s.get("handover").map(|h| HandoverGate::read(Some(h))),
    })
}

/// The supervisor's update gate alone (`update-gate`, #1069): it fetches no node token, so it needs
/// no network. `None` when the supervisor gives no answer to it, as one from before it does not.
fn ask_gate(rt: &tokio::runtime::Runtime) -> Option<std::result::Result<(), String>> {
    let answer = rt
        .block_on(async { tokio::time::timeout(Duration::from_secs(10), crate::ipc::request(&crate::ipc::default_endpoint(), &crate::ipc::Request::UpdateGate)).await })
        .ok()?
        .ok()?;
    gate_from(&answer)
}

/// The whole answer to `update-gate`: both gates, where the supervisor has two.
fn gate_answer(rt: &tokio::runtime::Runtime) -> Option<serde_json::Value> {
    rt.block_on(async { tokio::time::timeout(Duration::from_secs(10), crate::ipc::request(&crate::ipc::default_endpoint(), &crate::ipc::Request::UpdateGate)).await }).ok()?.ok()?.status
}

/// An `update-gate` answer: open, or closed and why. `None` for a refusal, which is what a
/// supervisor from before the request answers ("not a request"): the caller then asks the old way.
fn gate_from(answer: &crate::ipc::Response) -> Option<std::result::Result<(), String>> {
    if !answer.ok {
        return None;
    }
    let gate = &answer.status.as_ref()?["gate"];
    Some(if gate["open"].as_bool() == Some(true) { Ok(()) } else { Err(gate["reason"].as_str().unwrap_or_default().to_string()) })
}

/// What lgrai.app offers this machine (`GET /api/node/v1/server-release`).
#[derive(Debug, Clone)]
struct Offer {
    version: String,
    name: String,
    size: u64,
    signature: String,
    platform: String,
    sha256: String,
}

/// The largest bundle a master downloads.
const MAX_BUNDLE: u64 = 2 << 30;

fn offer_from(v: &serde_json::Value) -> Option<Offer> {
    let t = &v["targets"][install::this_target()];
    let name = t["bundle"]["name"].as_str()?.to_string();
    let ok_name = (1..=200).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) && !name.starts_with('.');
    let size = t["bundle"]["size"].as_u64().filter(|&s| s > 0 && s <= MAX_BUNDLE)?;
    let sha256 = t["sha256"].as_str().filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))?.to_ascii_lowercase();
    let version = v["version"].as_str().filter(|x| crate::version::parse(x).is_some())?.to_string();
    ok_name.then(|| Offer { version, name, size, signature: t["signature"].as_str().unwrap_or_default().to_string(), platform: t["platform"].as_str().unwrap_or_default().to_string(), sha256 })
}

/// The offer in lgrai.app's answer; `None` when its release has no build for this machine (FR-20.149): nothing to try, so no
/// attempt that failed. The supervisor's status says it (`updates.rs#without_ours`).
fn offered(body: &serde_json::Value) -> Result<Option<Offer>> {
    if crate::updates::no_build(body, install::this_target()) {
        return Ok(None);
    }
    offer_from(body).context("global's offer for this machine is not one this helper takes").map(Some)
}

fn sha256_of(file: &Path) -> Result<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(file)?;
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
    }
    Ok(ctx.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect())
}

/// The CAs the helper trusts beside the OS store (#965): the one its own environment names, and the
/// one the server's service is configured with (`service_env.rs`). Its calls to global go out through
/// the supervisor's egress, so through any TLS-inspecting middlebox the supervisor's own calls cross,
/// and its unit is not the service's: an administrator names the middlebox's CA in the service's
/// environment, and until this the helper never had it. ⚠ Read from the OS's configuration of the
/// service, never from the supervisor, whose account must not choose what root trusts.
fn extra_cas(own: Option<crate::https::ExtraCa>, configured: Result<Option<crate::service_env::Setting>>) -> Vec<crate::https::ExtraCa> {
    let mut cas: Vec<_> = own.into_iter().collect();
    match configured {
        // Emptied by a later assignment: the service starts with no extra CA either.
        Ok(Some(s)) if !s.value.is_empty() => {
            let file = PathBuf::from(s.value);
            if !cas.iter().any(|c| c.file == file) {
                cas.push(crate::https::ExtraCa { file, named_by: s.named_by });
            }
        }
        Ok(_) => {}
        Err(e) => tracing::warn!(error = %format!("{e:#}"), "the server service's configuration could not be read: the helper trusts only a CA its own environment names, beside the OS store"),
    }
    cas
}

/// Look for an update, and switch to it if one is due and verifies: `true` when the state is to be
/// read again at once, because a switch is in flight now and is watched next: this one, or one that
/// another install made while this one's backup was taken (#1069). `tried` names the version once
/// there is one to try (#952: what the last attempt says it was about).
fn try_update(root: &Root, tried: &mut Option<String>) -> Result<bool> {
    // B46: no newer version while the way back is open, and so nothing asked of global for one.
    if let Some(why) = held_back(root)? {
        tracing::info!(reason = %why, "no update now");
        return Ok(false);
    }
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let Some(ctx) = ask_context(&rt) else { return Ok(false) };
    if let Err(reason) = ctx.goes_on(None) {
        tracing::info!(%reason, "no update now");
        return Ok(false);
    }
    use base64::Engine as _;
    let basic = base64::engine::general_purpose::STANDARD.encode(format!("lgr:{}", ctx.egress.1));
    let cas = extra_cas(crate::https::own_extra_ca(), crate::service_env::configured(crate::https::EXTRA_CA_ENV));
    let https = crate::https::Https::with_os_roots_and(std::sync::Arc::new(crate::egress::Rules::through("127.0.0.1", ctx.egress.0, Some(basic))), &cas)?;
    let (status, body) = rt.block_on(https.json("GET", &format!("{}/api/node/v1/server-release", ctx.server), Some(&ctx.token), None))?;
    if status == 204 {
        return Ok(false);
    }
    if status != 200 {
        anyhow::bail!("global answered {status} for the server release");
    }
    let Some(offer) = offered(&body)? else {
        tracing::info!(version = %body["version"].as_str().unwrap_or_default(), "no update now: that release has no build for this machine");
        return Ok(false);
    };
    let state = UpdateState::load(root)?;
    if !crate::version::is_upgrade(&state.current, &offer.version) || state.failed.iter().any(|f| f.version == offer.version) {
        return Ok(false);
    }
    // FR-20.137: the kind chosen for it at an earlier look has a gate of its own.
    if let Err(reason) = ctx.goes_on(state.prepared(&offer.version)) {
        tracing::info!(version = %offer.version, %reason, "no update now");
        return Ok(false);
    }
    // FR-20.50 (P3-8c): a SUPTO version waits for its declaration. What runs is the current home's
    // (this helper may be an older version's), or this build's when that home names none.
    let running_supto = install::HomeManifest::read(&root.version_dir(&state.current)).ok().and_then(|m| m.supto).unwrap_or_else(crate::supto::this_build);
    if let Some(waiting) = crate::supto::waits(&body, Some(&running_supto)) {
        tracing::info!(version = %offer.version, supto = %waiting, "not installed: its SUPTO version waits for its declaration");
        return Ok(false);
    }
    *tried = Some(offer.version.clone());
    // Installed and verified already? Only when this run's `prune` could not remove it: a version
    // that was not switched to is removed at the helper's next run, and downloaded again for it.
    if install::verify_home(&root.version_dir(&offer.version)).is_err() {
        let staging = root.staging();
        install::remove_tree(&staging)?;
        room_here(&rt, root, offer.size)?;
        std::fs::create_dir_all(&staging)?;
        let dest = staging.join(&offer.name);
        tracing::info!(version = %offer.version, bytes = offer.size, "downloading an update");
        let url = format!("{}/api/node/v1/server-release/{}/{}", ctx.server, offer.version, offer.name);
        // ⚠ With the node's token, as the offer: without it global answers 401 (`NodeAuth`).
        let got = rt.block_on(https.download(&url, Some(&ctx.token), &dest, offer.size, Duration::from_secs(2 * 3600))).inspect_err(|_| {
            let _ = install::remove_tree(&staging); // what came of it: up to the whole bundle (#1799)
        })?;
        let result = (|| -> Result<()> {
            if got != offer.size {
                anyhow::bail!("the bundle came as {got} bytes, not the {} offered", offer.size);
            }
            if sha256_of(&dest)? != offer.sha256 {
                anyhow::bail!("the bundle's sha256 is not the offer's");
            }
            // This binary's keys, and in a TEST build the ones its lane named under `update/`.
            let keys = crate::signatures::UpdateKeys::for_root(root);
            let verified = crate::signatures::verified(&dest, &offer.signature, &offer.platform, &keys)?;
            let _lock = Lock::take(root, Duration::from_secs(300))?;
            let installed = verified.install(root)?;
            // The version is the one inside the signed bytes, and it must be the one offered.
            if installed.version() != offer.version {
                anyhow::bail!("the bundle says it is {}, and the offer {}", installed.version(), offer.version);
            }
            // So is its SUPTO version: the offer only said which one it is.
            let bundled = install::HomeManifest::read(&root.version_dir(&offer.version))?.supto;
            crate::supto::bundle_is_offered(&body, bundled.as_deref())?;
            Ok(())
        })();
        let _ = install::remove_tree(&staging);
        if let Err(e) = result {
            tracing::error!(version = %offer.version, error = %format!("{e:#}"), "an update was refused");
            return Err(e);
        }
    }
    // The state read above only said whether the offer was worth its download. What is switched
    // to is decided again, under the lock.
    Ok(switch_to_offered(root, &offer.version, &Live)? != Switch::NotNow)
}

/// Whether the version the state names as current is whole on disk: a damaged install with nothing
/// to run plans as a first one (`install::plan`).
fn current_is_whole(root: &Root, state: &UpdateState) -> bool {
    !state.current.is_empty() && install::verify_home(&root.version_dir(&state.current)).is_ok()
}

/// What came of the automatic update's switch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Switch {
    /// Made: the version is in flight, and watched next.
    Made,
    /// Not made now, and nothing was changed. The version is removed ([`drop_not_switched`]), and a later
    /// chance downloads it again.
    NotNow,
    /// Not made: another install changed the update state while the backup was taken. What it left,
    /// its own switch most often, is watched next.
    Overtaken,
}

/// How long the automatic update waits for the update lock after its backup (#1069). Only `update
/// apply` holds the lock through a backup of its own, and that is not waited for.
const AFTER_THE_BACKUP: Duration = if cfg!(test) { Duration::from_secs(1) } else { Duration::from_secs(300) };

/// A switch decided under the update lock, before the backup that is taken with the lock let go:
/// the state it was decided on, and the plan made on that state.
struct Decided {
    state: UpdateState,
    plan: Plan,
}

/// What a decision taken before a backup meets under the lock after it (#1069).
#[derive(Debug, PartialEq, Eq)]
enum AfterBackup {
    /// The decision holds: the same state on disk, the same plan on it, and the version still whole.
    Holds,
    /// Another install changed the update state while the backup was taken.
    Overtaken,
    /// The state is the one decided on, and the decision does not hold any more: why.
    Lapsed(String),
}

/// Whether the switch to `version` decided before a backup still stands after it, read under the
/// lock again. ⚠ Never judged again against the data (`fcv.rs`): with the same state the same
/// version runs, and the data can only have been raised to that version's release, which the bundle
/// was judged to open as well (`fcv::judge`).
fn after_the_backup(root: &Root, version: &str, decided: &Decided) -> Result<AfterBackup> {
    let state = UpdateState::load(root)?;
    if state != decided.state {
        return Ok(AfterBackup::Overtaken);
    }
    if let Err(e) = install::verify_home(&root.version_dir(version)) {
        return Ok(AfterBackup::Lapsed(format!("{version} is not whole on disk any more ({e:#})")));
    }
    let plan = install::plan(&state, version, current_is_whole(root, &state));
    if plan != decided.plan {
        return Ok(AfterBackup::Lapsed(format!("the plan for {version} changed during the backup, to {plan:?}")));
    }
    Ok(AfterBackup::Holds)
}

/// FR-20 B52's ruling: how many tries by a handover may fail at one version before it is switched to by a restart.
const HANDOVER_TRIES: u32 = 3;

/// FR-20.137: the kind of switch to `version`, which is unpacked and verified, by what the supervisor `says` of itself
/// and by the lines in both releases' signed homes. `None`: a restart as ever, and nothing is written. ⚠ So it is under
/// every supervisor that does not say it knows the restart that follows (row 86), whatever was chosen before.
///
/// A restart, once chosen, stays the version's kind: the supervisor wakes for that gate alone.
fn choose(root: &Root, state: &UpdateState, version: &str, says: &serde_json::Value) -> Option<install::Preparing> {
    if says[crate::updates::RESTART_THAT_FOLLOWS] != true {
        return None;
    }
    let before = state.prepared(version).cloned().unwrap_or_else(|| install::Preparing { version: version.into(), handover: true, ..Default::default() });
    if !before.handover {
        return Some(before);
    }
    Some(match by_restart_only(root, state, version, says, &before) {
        Some(why) => install::Preparing { handover: false, why, ..before },
        None => before,
    })
}

/// Why `version` is switched to by a restart, or `None`: a handover may be made.
fn by_restart_only(root: &Root, state: &UpdateState, version: &str, says: &serde_json::Value, before: &install::Preparing) -> Option<String> {
    if before.tries >= HANDOVER_TRIES {
        return Some(format!("{} tries by a handover failed, the last: {}", before.tries, before.why));
    }
    // The supervisor that would hand over is the state's own version's: its lines are read from that home.
    let runs = says["homeVersion"].as_str().unwrap_or("none it names");
    if runs != state.current {
        return Some(format!("the server's supervisor is version {runs}, not {}", state.current));
    }
    let (from, to) = (root.version_dir(&state.current), root.version_dir(version));
    let lines = match install::ReleaseLines::read(&to) {
        Ok(lines) => lines,
        Err(e) => return Some(format!("its release's lines cannot be read ({e:#})")),
    };
    let unknown = || lines.unknown_to(&from, version).unwrap_or_else(|e| Some(format!("this server's own home cannot be read ({e:#})")));
    if let Some(why) = lines.no_standby(version).or_else(unknown) {
        return Some(why);
    }
    // Another database stops and starts, whatever its API can do.
    let mongod = |home: &Path| install::HomeManifest::read(home).ok().and_then(|m| m.mongod);
    match (mongod(&from), mongod(&to)) {
        (Some(a), Some(b)) if a == b => None,
        (a, b) => {
            let or = |v: Option<String>| v.unwrap_or("one it does not name".into());
            Some(format!("its database is mongod {}, and the one that runs {}", or(b), or(a)))
        }
    }
}

/// Writes the kind chosen into the update state, which the supervisor wakes by, unless it stands there already.
fn write_kind(root: &Root, state: &mut UpdateState, chosen: install::Preparing) -> Result<()> {
    if state.preparing.as_ref() != Some(&chosen) {
        tracing::info!(version = %chosen.version, by = if chosen.handover { "handover" } else { "restart" }, why = %chosen.why, "how the version is switched to");
        state.preparing = Some(chosen);
        state.save(root)?;
    }
    Ok(())
}

/// The gate of the kind `state` names for `version`, asked under the update lock. A handover refused for memory is
/// written as a restart (row 4), and the restart's gate is asked in its place.
fn gate_of_its_kind(root: &Root, state: &mut UpdateState, by_handover: &mut bool, world: &dyn World) -> Result<std::result::Result<(), String>> {
    if *by_handover {
        match world.handover_gate() {
            HandoverGate::Open => return Ok(Ok(())),
            HandoverGate::Closed(why) => return Ok(Err(why)),
            HandoverGate::TooLittleMemory(why) => {
                *by_handover = false;
                let chosen = state.preparing.clone().unwrap_or_default();
                write_kind(root, state, install::Preparing { handover: false, why, ..chosen })?;
            }
        }
    }
    Ok(world.gate())
}

/// The automatic update's switch to `version`, which is installed and verified.
///
/// ⚠ The update lock covers the decision and the switch, and never the backup between them (#1069).
/// A backup may take two hours, and a package installed by hand meanwhile waits for the lock ten
/// minutes at most: a package whose install gives up fails, and dpkg is left half-configured. So:
/// 1. **The decision, under the lock.** The state is read there, and the version is planned and
///    judged (FR-20 P1-2, `fcv.rs`) on that state: a package installed and confirmed during the
///    download has changed what runs, and what the data may have been raised to. Then the gate once
///    more.
///    - What does not plan as an attempt is not switched to, and nothing is asked: the version runs
///      already, failed before, is no upgrade any more, or the state names nothing that runs.
///    - A version whose database would not open this server's data is an error, so the last attempt
///      (#952) carries the reason to the status page. The gate is not asked, no backup is taken and
///      the state is not saved.
/// 2. **The backup, with the lock let go.** A package installed meanwhile takes the lock at once.
/// 3. **The switch, under the lock again, only on the same decision** ([`after_the_backup`]): the
///    same state on disk, the same plan, the version still whole, and the gate open once more.
///    Then the state, the stop, the pointers and the restart.
///    - Another install changed the state meanwhile: nothing is switched here ([`Switch::Overtaken`]),
///      whether or not the backup completed. That install's own switch, if it made one, is the only
///      one, and the helper watches it next. ⚠ `update apply`'s restart ends this backup as well:
///      read as no more than a failed backup, its switch would run with nothing watching it, since
///      its own start of the helper finds this run of it still going.
///    - No backup, and the state as decided: an error (#952), and the version is tried again at a
///      later chance.
///    - Another install still holds the lock five minutes after the backup: only `update apply`
///      holds it through a backup of its own. It is not waited for ([`Switch::NotNow`]): its switch
///      starts the helper again, and that run watches it.
///    - The gate is the one of the kind of switch chosen for the version (FR-20.137, [`choose`]), both
///      times, and the kind is written before the state is the one decided on.
///    - The gate is the supervisor's alone (`update-gate`): a network that fails after a two-hour
///      backup closes nothing.
fn switch_to_offered(root: &Root, version: &str, world: &dyn World) -> Result<Switch> {
    let mut by_handover;
    let decided = {
        let _lock = Lock::take(root, Duration::from_secs(300))?;
        let mut state = UpdateState::load(root)?;
        let plan = install::plan(&state, version, current_is_whole(root, &state));
        if !matches!(plan, Plan::Attempt { .. }) {
            tracing::info!(version, ?plan, "not switched to");
            return Ok(Switch::NotNow);
        }
        if let Some(why) = crate::fcv::refusal(root, &state.current, version, &|| world.data_compatibility()) {
            anyhow::bail!("not switched to: {why}");
        }
        let chosen = choose(root, &state, version, &world.says());
        by_handover = chosen.as_ref().is_some_and(|c| c.handover);
        if let Some(chosen) = chosen {
            write_kind(root, &mut state, chosen)?;
        }
        // The gate again: a till may have opened during the download.
        if let Err(reason) = gate_of_its_kind(root, &mut state, &mut by_handover, world)? {
            tracing::info!(version, %reason, "installed, and not switched to now: a later chance downloads it again");
            return Ok(Switch::NotNow);
        }
        Decided { state, plan }
    };
    // With the lock let go (#1069).
    let backed_up = world.backup();
    let Some(lock) = Lock::take_within(root, AFTER_THE_BACKUP)? else {
        tracing::info!(version, "another install has held the update lock since the backup: not switched to now, and its own switch is watched once it is made");
        return Ok(Switch::NotNow);
    };
    // Overtaken first, whatever the backup came to.
    let after = after_the_backup(root, version, &decided)?;
    if after == AfterBackup::Overtaken {
        tracing::info!(version, "another install changed the update state while the backup was taken: not switched to, and what it left is watched");
        return Ok(Switch::Overtaken);
    }
    // No backup: #952, an error, so the last attempt says so.
    backed_up.context("not switched to: no backup was taken first")?;
    if let AfterBackup::Lapsed(why) = after {
        anyhow::bail!("not switched to: {why}");
    }
    let Decided { mut state, plan } = decided;
    // The gate once more: a till may have opened during the backup.
    if let Err(reason) = gate_of_its_kind(root, &mut state, &mut by_handover, world)? {
        tracing::info!(version, %reason, "backed up, and not switched to now: a later chance downloads it again");
        return Ok(Switch::NotNow);
    }
    // B47: the fourth line, said before the switch.
    if let Plan::Attempt { from } = &plan {
        if let Some(word) = no_way_back_word(version, &install::ReleaseLines::read(&root.version_dir(version)).unwrap_or_default(), from) {
            tracing::warn!(version, "{word}");
        }
    }
    if by_handover {
        return by_handover::switch(root, state, &plan, version, world, lock);
    }
    let data = data_dir()?;
    let next = install::apply(&state, version, &plan, "helper");
    next.save(root)?;
    // B47 mend 6 (F4): the state as decided, written again when the switch is not made after all: the
    // version before runs, and the state says so (with what `ensure_serving` recorded).
    let not_made = |why: String| -> Result<Switch> {
        let serving = UpdateState::load(root)?.serving.and_then(install::ServingFault::decided_again);
        UpdateState { serving, ..state.clone() }.save(root)?;
        anyhow::bail!("not switched to: {why}")
    };
    // #590: stopped first, so every till sees its connections close before the firewall rule moves.
    // B47 mend 6 (F4): from the stop on, no error ends this before `ensure_serving`.
    if let Err(e) = stop_for_switch(root, world) {
        ensure_serving(root, world, &After { ran: Some(state.current.clone()), ..After::default() }, &install::now_secs)?;
        return not_made(format!("the service could not be stopped ({e:#})"));
    }
    let pointed = point_twice(root, world, &next.current, &data);
    if let Err(e) = world.point_helper(root, &next.last_known_good) {
        tracing::warn!(version = %next.last_known_good, error = %format!("{e:#}"), "the helper could not be pointed at the version known good: pointed again by the next run");
    }
    tracing::info!(version, "switching to an update");
    let after = After { stopped: true, ran: Some(state.current.clone()), pointing: Some(pointed.as_ref().map(|_| ()).map_err(|e| format!("{e:#}"))), restart_other: true, ..After::default() };
    let ensured = ensure_serving(root, world, &after, &install::now_secs)?;
    // The service does not name the version: nothing was switched (it runs the version before again,
    // or, its start refused, the next turn starts that), and a later chance tries again, at a gate.
    if world.service_version(root).as_deref() != Some(version) {
        let e = pointed.err().map_or_else(|| "it names another version".to_string(), |e| format!("{e:#}"));
        return not_made(format!("the service could not be pointed at {version} ({e}); {} runs on", state.current));
    }
    if let Ensured::Waits { .. } = ensured {
        tracing::error!(version, "switched to an update, and its start was refused: the next turn starts it, and nothing is watched before it runs");
    }
    Ok(Switch::Made)
}

/// #952: what the supervisor's status reads (`update/last-attempt.json`). A failure is recorded
/// whatever it was about (one before the offer was read names no version); a look that found
/// nothing to try writes nothing, so the last real attempt stays said.
///
/// ⚠ A record another install wrote while this attempt ran (`before` is the one it started with)
/// is kept (#1069): a package refused during the backup (`judged`) ends its install in 0, and the
/// status is the only place that says why. This attempt's outcome is the next attempt's to say.
fn record_attempt<T>(root: &Root, tried: Option<&str>, result: &Result<T>, before: Option<&install::LastAttempt>) {
    let attempt = match (result, tried) {
        (Err(e), v) => install::LastAttempt::failed(v.unwrap_or_default(), &format!("{e:#}")),
        (Ok(_), Some(v)) => install::LastAttempt::ok(v),
        (Ok(_), None) => return,
    };
    if install::LastAttempt::load(root).as_ref() != before {
        tracing::info!(version = %attempt.version, "another install recorded its own attempt while this one ran: that record is kept");
        return;
    }
    if let Err(e) = attempt.save(root) {
        tracing::warn!(error = %format!("{e:#}"), "the update attempt could not be recorded: the supervisor's status says nothing of it");
    }
}

/// Whether an attempt is marked now, after a look for an update that switched to nothing: a
/// package's install, which waits for the lock and not for the download, may have marked one
/// meanwhile (#1072's review). ⚠ A start of the service in that time merged into this run (the
/// unit is a oneshot, and its start job was running), so no other run of the helper watches what it
/// started: this one does, at once.
///
/// #1414 (F2): or a person's way back, marked while this run looked: the start `update back` asked
/// merged into this run too (systemd), or found it running (the SCM), and no other run comes for it.
fn marked_meanwhile(root: &Root) -> bool {
    UpdateState::load(root).is_ok_and(|s| s.attempting.is_some() || s.going_back.is_some())
}

/// #1414 (F1): whether the update state marks what a run of the helper must take up: a switch not yet
/// confirmed, a person's way back, a return not yet judged, or a start of the service owed while
/// nothing runs. While it does, a run that ends abnormally is started again by the helper's own
/// service manager ([`keep_restart`]), whatever supervisor runs: one before 0.1.17 never wakes it.
fn needs_a_run(s: &UpdateState) -> bool {
    s.attempting.is_some() || s.going_back.is_some() || s.return_pending().is_some() || s.serving.as_ref().is_some_and(|f| f.refused.is_some() && f.runs.is_empty())
}

/// #1414 (F1): the helper's own restart after an abnormal end (`keep`, [`pointer::keep_helper_restart`]:
/// systemd's `Restart=on-failure` in a drop-in, the SCM's failure actions) turned on while the state
/// [`needs_a_run`] or a start is owed ([`install::StartOwed`]), and off otherwise, before each stop, at each turn and at
/// the run's end. A state that cannot be read
/// changes nothing. Why this and not a timer: both service managers have it, it restarts the same
/// program the helper's pointer names (the version left's, kept known good during a way back), it
/// needs no unit or task of its own to keep in step, and it never acts on a person's stop.
/// - The locks are the OS's, released when the run dies: the run started again takes them at once.
/// - `update settle` is refused by the state's own mark (`UpdateState::settle`), so the minute
///   between the end and the restart lets no settle in.
/// - A oneshot unit may restart on failure from systemd 244 on (`pointer::SYSTEMD_ONESHOT_RESTART`;
///   never written below it, where the unit would not load); a start asked meanwhile starts it at once.
fn keep_restart(root: &Root, keep: &mut dyn FnMut(bool) -> Result<bool>) {
    let Ok(state) = UpdateState::load(root) else { return };
    let on = needs_a_run(&state) || install::StartOwed::is_owed(root);
    match keep(on) {
        Ok(true) if on => tracing::info!("the update state marks what a run must take up: a run of the update helper that ends abnormally is started again by its service manager a minute later"),
        Ok(true) => tracing::info!("nothing is marked: the update helper's own restart is off again"),
        Ok(false) => {}
        Err(e) => tracing::warn!(on, error = %format!("{e:#}"), "the update helper's own restart could not be set: a run that ends abnormally is taken up only by the supervisor's wake or the service's next start"),
    }
}

/// The start of each run of the helper ([`run`]): whether it goes on, having kept the unit's stop
/// limit (`keep`, [`keep_unit_stop_limit`]) first. A container with no init to ask (`systemd`
/// false): nothing here can see the service, so nothing is decided, and nothing is kept.
fn begin(systemd: bool, keep: &mut dyn FnMut()) -> bool {
    if !systemd {
        tracing::warn!("no systemd: the update helper cannot watch the service here");
        return false;
    }
    keep();
    true
}

/// B44 W5: the unit's limit of a whole stop, for a master whose unit an older package laid (an
/// update runs no package script), at the start of each run. Before anything is watched or
/// switched: a stop this run asks for is then judged by it. Linux only (no unit elsewhere).
fn keep_unit_stop_limit() {
    #[cfg(target_os = "linux")]
    match crate::service::keep_stop_limit(Path::new(crate::service::STOP_LIMIT_DROPIN), &mut || pointer::systemctl(&["daemon-reload"]).map(|_| ())) {
        Ok(true) => tracing::info!(file = crate::service::STOP_LIMIT_DROPIN, secs = crate::service::UNIT_STOP_LIMIT.as_secs(), files = crate::service::UNIT_OPEN_FILES, "the service's stop limit and limit of open descriptors were written beside its unit, and systemd read it again"),
        Ok(false) => {}
        Err(e) => tracing::warn!(error = %format!("{e:#}"), "the service's stop limit could not be written: a stop that waits for a fiscal operation may be cut at the unit's own limit"),
    }
}

/// FR-20.149: whether this run may bring the LaunchDaemons up to date: `mine`, its program, is the version that runs and is known
/// good, with no switch marked. ⚠ Never while another version is tried: its package wrote its own definitions already
/// (`service install --no-start`), and this helper, the version before's, would take them back.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn definitions_are_mine(state: &UpdateState, root: &Root, mine: &Path) -> bool {
    state.attempting.is_none() && state.going_back.is_none() && state.current == state.last_known_good && root.exe_of(&state.current) == mine
}

/// FR-20.149: both LaunchDaemons as this version writes them ([`crate::launchd::keep_definitions`]), at the start of each run:
/// an update runs no package's script. As `keep_unit_stop_limit` does on Linux.
#[cfg(target_os = "macos")]
fn keep_definitions(root: &Root) {
    use crate::launchd;
    let kept = (|| -> Result<Vec<&str>> {
        // Under the lock a package marks its version by: what it then writes comes after this.
        let Some(_lock) = Lock::take_within(root, RUN_MARK_PATIENCE)? else { return Ok(vec![]) };
        if !definitions_are_mine(&UpdateState::load(root)?, root, &install::this_exe()?) {
            return Ok(vec![]);
        }
        launchd::keep_definitions(root, Path::new(launchd::DAEMONS), &launchd::live::environment)
    })();
    match kept {
        Ok(written) if written.is_empty() => {}
        Ok(written) => tracing::info!(?written, "the server's LaunchDaemons were brought up to this version: they count from this Mac's next start, or after `sudo lgr-server service install`"),
        Err(e) => tracing::warn!(error = %format!("{e:#}"), "the server's LaunchDaemons could not be brought up to this version: `sudo lgr-server service install` writes them"),
    }
}

/// How long a run waits for its mark ([`hold_run`]): a settle's check holds it for an instant, a run
/// started by hand beside the OS's for its whole length.
const RUN_MARK_PATIENCE: Duration = Duration::from_secs(3);

/// B46-W3: [`install::Lock::helper_run`] for a run of the helper, kept by [`run`] to its end, taken
/// with [`RUN_MARK_PATIENCE`] so a settle's check of the mark in the instant the run starts does not
/// leave the run unmarked (B46-RV3 F1). None when another run holds it past that (a run started by hand
/// beside the OS's, which marks a run all the same), or when it cannot be taken: the run goes on, and
/// says so.
fn hold_run(root: &Root) -> Option<Lock> {
    match Lock::helper_run_within(root, RUN_MARK_PATIENCE) {
        Ok(Some(held)) => Some(held),
        Ok(None) => {
            tracing::info!("another run of the update helper holds the mark of a run: this run is marked by it while both go on");
            None
        }
        Err(e) => {
            tracing::warn!(error = %format!("{e:#}"), "the mark of a helper run could not be taken: `update settle` cannot see this run");
            None
        }
    }
}

/// How a turn of [`run`] begins ([`turn`]).
#[derive(Debug, PartialEq, Eq)]
enum Turn {
    /// A way back the run before marked was made, and the version gone back to watched: the run ends.
    Done,
    /// Nothing to watch: an update, if one is due.
    Nothing,
    /// The attempt to watch.
    Attempt(Attempt),
    /// B47: the way back a person asked, to watch ([`back_watch`]).
    Back(install::GoingBack),
    /// B47 mend 3 (F-A): the return not yet judged, and whether [`reconcile`] restarted the service for
    /// it now ([`return_watch`]). B47 mend 4 (finding 1): a restart really made, never a pointer moved
    /// while nothing ran, which starts nothing.
    Return(install::Returned, bool),
    /// B47 mend 6 (F4): nothing runs after a stop of the helper's own, and its start was refused: the
    /// run waits until the unix second given ([`wait_to_retry`]) and takes its turn again. Nothing is
    /// watched meanwhile: an attempt is never judged by a refused start.
    Waits(i64),
}

/// The start of each turn of [`run`], under the update lock: the state made true ([`reconcile`] on
/// `world`), then what is watched ([`resumed_watch`]). A way back made now (F4, B44 W5) is watched by
/// `after_way_back` with the version gone back to, outside the lock, and its leftovers pruned under
/// it; nothing to watch prunes too.
fn turn(root: &Root, world: &dyn World, after_way_back: &mut dyn FnMut(&str)) -> Result<Turn> {
    let lock = Lock::take(root, Duration::from_secs(300))?;
    let mut state = UpdateState::load(root)?;
    // FR-20.138 (rows 16 and 52): a handover this helper's last run did not see to its end. Before `reconcile`, which would
    // stop the service to point it.
    if by_handover::between(&state) {
        if let Err(e) = by_handover::settle_the_mark(root, &state, None, world) {
            tracing::warn!(error = %format!("{e:#}"), "a handover that was marked was not made: the update begins again at a later chance");
        }
        state = UpdateState::load(root)?;
        // ⚠ The state could not be written (FR-20.140). Taken as it stands, `reconcile` would stop the service under open
        // tills to point it at the version just called off. The supervisor wakes a run for the mark.
        if by_handover::between(&state) {
            anyhow::bail!("the mark of a handover could not be settled: nothing is stopped or pointed for it, and the next run settles it");
        }
    }
    // FR-20.140 (row 56): before `reconcile` too, which would make it by a stop nobody said yes to.
    if let Some(mark) = state.going_back.clone().filter(install::GoingBack::by_handover) {
        let made = by_handover::asked_back(root, &state, &mark, world)?;
        state = UpdateState::load(root)?;
        if made {
            prune(root, &state);
            return Ok(Turn::Done);
        }
    }
    // FR-20.146 (row 72): before anything restarts, so that whatever starts next is watched.
    if follows::mark_own_way_back(root, &state, world)? {
        state = UpdateState::load(root)?;
    }
    let mut made = reconcile(root, &state, world)?;
    let resumed = resumed_watch(&state, made.moved);
    let watches_itself = matches!(resumed, Resumed::Back(_) | Resumed::Return(_));
    // B47 mend 6 (F4): a start the helper owes after a stop of its own (its refusal recorded on the
    // state: an earlier run's stop, `go_back`, `switch_to_offered`, the helper's own run of a person's mark) is made now, before
    // anything is watched, unless `reconcile` has just looked. A way back and a return look first in
    // their own watch. Another version that runs is restarted here only when nothing is watched: an
    // attempt's lost restart is `restart_lost`'s, at an open gate.
    // FR-20.146: and one owed by a run that was killed between its stop and its start.
    // ⚠ Not one of a day ago: whoever started the server since may have stopped it on purpose.
    let start_owed = install::StartOwed::is_owed(root);
    if !start_owed && install::StartOwed::is_there(root) {
        tracing::warn!("a start of the service that was owed for longer than a day is not made any more");
        install::StartOwed::made(root);
    }
    if made.ensured.is_none() && !watches_itself && (start_owed || UpdateState::load(root)?.serving.as_ref().is_some_and(|f| f.refused.is_some())) {
        let after = After { restart_other: matches!(resumed, Resumed::Nothing | Resumed::WayBack(_)), ..After::default() };
        made.ensured = Some(ensure_serving(root, world, &after, &install::now_secs)?);
    }
    // B47 mend 7 (F2): a restart accepted and then lost (`systemctl --no-block restart` answers Ok,
    // and its job is lost, #1062) after `go_back`, `reconcile` or any restart of the helper's own:
    // another version answers while the service is pointed at the state's version, and no watch is
    // left to see it. Owed, it is made again here, once the wait after the last has passed, counted
    // on the state ([`install::ServingFault::restarted`]); the supervisor's wake waits for it too.
    if made.ensured.is_none() && matches!(resumed, Resumed::Nothing) {
        made.ensured = owed_restart(root, world, &install::now_secs)?;
    }
    if let Some(Ensured::Waits { due, refused }) = &made.ensured {
        if !watches_itself {
            tracing::error!(%refused, due, "nothing runs, and its start was refused: nothing is watched, and the start is tried again");
            return Ok(Turn::Waits(*due));
        }
    }
    // B47 mend 5 (F2): a way back a person asked and a return go on to their watch, which starts the
    // service when nothing runs and waits to try again when that is refused; any other turn ends on
    // it, as before, once something runs (B47 mend 6).
    if let Some(fault) = &made.fault {
        if !watches_itself {
            anyhow::bail!("{fault}");
        }
        tracing::error!(%fault, "the pointers were not all made: the watch goes on, and starts the service if nothing runs");
    }
    match resumed {
        Resumed::WayBack(version) => {
            drop(lock);
            tracing::warn!(%version, "a way back the run before marked was made now: watching the version gone back to");
            after_way_back(&version);
            let _lock = Lock::take(root, Duration::from_secs(300))?;
            prune(root, &UpdateState::load(root)?);
            Ok(Turn::Done)
        }
        Resumed::Nothing => {
            prune(root, &state);
            Ok(Turn::Nothing)
        }
        Resumed::Attempt(a) => Ok(Turn::Attempt(a)),
        Resumed::Back(m) => Ok(Turn::Back(m)),
        Resumed::Return(r) => Ok(Turn::Return(r, made.restarted)),
    }
}

/// B47 mend 7 (F2): the restart owed to the state's version when another answers while the service
/// is pointed at it, made through [`ensure_serving`] once the wait after the last one found lost has
/// passed (the first at once); its record ended once the state's version answers. None when nothing
/// was owed or due. Never while the service is not pointed at it (a pointing that failed, retried by
/// `reconcile`), while nothing answers (a person's stop is not undone), or after a return judged
/// failed (a person acts).
fn owed_restart(root: &Root, world: &dyn World, now: &dyn Fn() -> i64) -> Result<Option<Ensured>> {
    let s = UpdateState::load(root)?;
    let fault = s.serving.clone().unwrap_or_default();
    if s.current.is_empty() || fault.pointing.is_some() || world.service_version(root).as_deref() != Some(s.current.as_str()) || s.return_live().is_some_and(install::Returned::person_needed) {
        return Ok(None);
    }
    match world.answering() {
        Some(runs) if runs != s.current => {
            if let Some(due) = fault.restarted.as_ref().map(install::Tries::next_at).filter(|d| now() < *d) {
                tracing::info!(%runs, wanted = %s.current, due, "another version still runs after a restart owed to the version the update state names: restarted again once its wait has passed");
                return Ok(None);
            }
            tracing::warn!(%runs, wanted = %s.current, "another version runs while the service is pointed at the version the update state names: its restart was lost; restarting it");
            Ok(Some(ensure_serving(root, world, &After { ran: Some(runs), restart_other: true, lost: true, ..After::default() }, now)?))
        }
        Some(_) if fault.restarted.is_some() => Ok(Some(ensure_serving(root, world, &After::default(), now)?)),
        _ => Ok(None),
    }
}

/// macOS: a version a package installed and did not start is waited for, as long as it takes: until
/// launchd has the service loaded and the version before does not answer. `true`: it starts, or was
/// tried, and is watched by the update's numbers. `false`: the state changed meanwhile (another install, a
/// person's way back): the run takes its turn again.
/// ⚠ A service nobody has loaded is not one that is down: a person's `bootout` before the version ever
/// ran fails nothing.
fn wait_for_its_start(root: &Root, attempt: &Attempt, world: &dyn World, clock: &mut dyn Clock) -> Result<bool> {
    let marked = UpdateState::load(root)?;
    let mut said = false;
    loop {
        if marked.attempting.as_ref() != Some(attempt) || UpdateState::load(root)? != marked {
            return Ok(false);
        }
        // Stopped: the watch it goes on to ends at its first look.
        if STOP.load(Ordering::SeqCst) || (world.loaded() && world.answering().is_none_or(|v| v == attempt.version)) {
            return Ok(true);
        }
        if !said {
            said = true;
            tracing::info!(version = %attempt.version, "installed by a package, and not started yet: waiting for the service's next start");
        }
        // A second while a restart just asked for goes on; then a look that costs a shop's Mac nothing.
        clock.sleep(Duration::from_secs(if clock.elapsed() < Duration::from_secs(60) { 1 } else { 5 }));
    }
}

/// macOS: a package's version marked while a run ended on something else (the watch after a way back)
/// has no other run to come for it, since its start brings none: this run takes its turns (`again`) again.
fn again_for_a_package(root: &Root, world: &dyn World, mut ran: Result<()>, again: &mut dyn FnMut() -> Result<()>) -> Result<()> {
    while ran.is_ok() && !STOP.load(Ordering::SeqCst) && world.starts_unwatched() && UpdateState::load(root)?.attempting.is_some_and(|a| a.by == "package") {
        ran = again();
    }
    ran
}

/// The helper's work: watch the switch in flight, if there is one, to its end.
pub fn run(root: &Root) -> Result<()> {
    #[cfg(target_os = "linux")]
    let systemd = pointer::has_systemd();
    #[cfg(not(target_os = "linux"))]
    let systemd = true;
    if !begin(systemd, &mut keep_unit_stop_limit) {
        return Ok(());
    }
    // B46-W3: held to the run's end, its watch included: `update settle` refuses while it is.
    let _run = hold_run(root);
    #[cfg(target_os = "macos")]
    keep_definitions(root);
    let ran = turns(root);
    let ran = again_for_a_package(root, &Live, ran, &mut || turns(root));
    // #1414 (F1): kept on while the state still marks what a run must take up (an error ends this one,
    // and it is started again), off once nothing is.
    keep_restart(root, &mut pointer::keep_helper_restart);
    ran
}

/// [`run`]'s turns, to the run's end.
fn turns(root: &Root) -> Result<()> {
    let t = Tuning::load(root);
    // B47 mend 5 (F3): when this run is ended by its unit's limit (Linux), said while it waits.
    // #1414 (F1): none while its own restart is in force: systemd starts it again a minute after.
    let limit = pointer::helper_run_limit().map(|limit| install::now_secs().saturating_add(i64::try_from(limit.as_secs()).unwrap_or(i64::MAX)));
    let until = || limit.filter(|_| !pointer::helper_restart_in_force());
    // #1062: a switch's lost restart is tried once a run ([`restart_lost`]), and so is the one that follows a handover.
    let mut restart_tried = false;
    loop {
        // FR-20.152: an ask from the server's page, marked as `update back` marks its own; the turn below makes it.
        let ask_waits = page_ask::take(root, &Live);
        // #1414 (F1): the helper's own restart, on while the state marks what a run takes up.
        keep_restart(root, &mut pointer::keep_helper_restart);
        let attempt: Attempt = {
            match turn(root, &Live, &mut |version| watch_after_a_way_back(&t, version))? {
                // #1414 (F2): a way back a person marked while this one was watched: taken up now.
                Turn::Done if marked_meanwhile(root) => continue,
                Turn::Done => return Ok(()),
                // B47: the watch of a way back a person asked, taken up; this run looks for no update.
                Turn::Back(mark) => {
                    // B47 mend (F2): by the update's full numbers, through the whole crash window.
                    let (after, at_least) = back_numbers(&t);
                    let end = back_watch(root, &mark, &Live, &mut |version| watch_at_least(&after, version, at_least), &install::now_secs)?;
                    tracing::info!(?end, left = %mark.left, to = %mark.to, "the watch of a way back a person asked ended");
                    // B47 mend 4 (finding 3): nothing runs to wake a later run: this one tries again.
                    // B47 mend 5 (F2, F5): the way back's own start refused too. B47 mend 6 (F5): both
                    // say until when this run tries.
                    if end == BackEnd::Stands && follows::own_way_back_made(root, &mark, &mut restart_tried, &Live)? {
                        continue;
                    }
                    if let BackEnd::ReturnWaits(due) | BackEnd::StartRefused(due) = end {
                        note_retry_end(root, until());
                        if wait_to_retry(due, &install::now_secs, &|| Live.running(), &|| STOP.load(Ordering::SeqCst), &mut std::thread::sleep) {
                            continue;
                        }
                    }
                    return Ok(());
                }
                // B47 mend 3 (F-A): the return taken up: restarted when its version does not run, watched.
                // B47 mend 4 (finding 1): `restarted` only when `reconcile` really restarted the service.
                Turn::Return(r, restarted) => {
                    let (after, at_least) = back_numbers(&t);
                    let end = return_watch(root, &r, restarted, &Live, &mut |version| watch_at_least(&after, version, at_least), &install::now_secs)?;
                    tracing::info!(?end, version = %r.version, from = %r.from, "the run that took the return up ended");
                    // FR-20.140 (row 73): a version a package installed while the return was watched: switched to by this run.
                    if end == ReturnEnd::Replaced && UpdateState::load(root).is_ok_and(|s| s.attempting.is_some()) {
                        continue;
                    }
                    if let ReturnEnd::NothingRuns(due) = end {
                        note_retry_end(root, until());
                        if wait_to_retry(due, &install::now_secs, &|| Live.running(), &|| STOP.load(Ordering::SeqCst), &mut std::thread::sleep) {
                            continue;
                        }
                    }
                    return Ok(());
                }
                // B47 mend 6 (F4): nothing runs after a stop of the helper's own, its start refused.
                Turn::Waits(due) => {
                    note_retry_end(root, until());
                    if wait_to_retry(due, &install::now_secs, &|| Live.running(), &|| STOP.load(Ordering::SeqCst), &mut std::thread::sleep) {
                        continue;
                    }
                    return Ok(());
                }
                // FR-20.152: a person asked to go back, and something of the moment holds it: no newer version meanwhile.
                Turn::Nothing if ask_waits => return Ok(()),
                Turn::Nothing => {
                    // B47 mend 5 (F1): a return judged failed whose version a person started again after
                    // the verdict: watched by the full numbers, and its alarm ends only if it runs clean.
                    let (after, at_least) = back_numbers(&t);
                    if let Err(e) = return_started_again(root, &Live, &mut |version| watch_at_least(&after, version, at_least), &install::now_secs) {
                        tracing::warn!(error = %format!("{e:#}"), "the return's record could not be ended: tried at a later run");
                    }
                    let serving = serving_version().map(|s| s.version);
                    // B46: today, as a day the confirmed version ran on, before anything else.
                    if let Err(e) = count_today(root, serving.as_deref(), crate::updates::local_now().map(|(d, _)| d), install::now_secs()) {
                        tracing::warn!(error = %format!("{e:#}"), "today could not be counted as a day the version ran on: counted at a later run");
                    }
                    // Nothing to watch: an update, if one is due (P1-8c). A switch made here, one
                    // another install made during its backup, or an attempt a package marked while
                    // nothing was switched to ([`marked_meanwhile`]) is watched on the next turn of
                    // the loop.
                    let mut tried = None;
                    let before = install::LastAttempt::load(root);
                    let result = try_update(root, &mut tried);
                    record_attempt(root, tried.as_deref(), &result, before.as_ref());
                    if tried.is_some() && !matches!(result, Ok(true)) {
                        drop_not_switched(root);
                    }
                    match result {
                        Ok(true) => continue,
                        Ok(false) => {}
                        Err(e) => tracing::error!(error = %format!("{e:#}"), "no update was installed"),
                    }
                    // B47 mend 6 (F4): a switch whose start was refused after its stop: the next turn
                    // starts it, and waits to try again.
                    if marked_meanwhile(root) || owes_a_start(root) {
                        continue;
                    }
                    return Ok(());
                }
                Turn::Attempt(a) => a,
            }
        };
        // macOS: nothing starts this helper with the service, so it is here when the version starts.
        if attempt.by == "package" && Live.starts_unwatched() && !wait_for_its_start(root, &attempt, &Live, &mut Wall(Instant::now()))? {
            continue;
        }
        tracing::info!(version = %attempt.version, from = %attempt.from, by = %attempt.by, "watching an update");
        // FR-20.140 (row 56): a person may go back from a version handed over to while it is watched: this run makes it.
        let over = UpdateState::load(root).is_ok_and(|s| s.watched_after_a_handover() == Some(&attempt));
        let left = || over && UpdateState::load(root).is_ok_and(|s| s.attempting.as_ref() != Some(&attempt));
        let verdict = watch_until(&t, &attempt.version, 0, &left);
        let _lock = Lock::take(root, Duration::from_secs(300))?;
        let state = UpdateState::load(root)?;
        if state.attempting.as_ref() != Some(&attempt) {
            // Replaced while watched (a newer package): watch that one.
            continue;
        }
        match verdict {
            Verdict::LeftToTheSupervisor => {
                tracing::info!(version = %attempt.version, "handed over to, it ran cleanly: the supervisor watches it on, and wakes this helper when it fails; it is confirmed after the restart that follows");
                if follows::restart(root, &attempt.version, &state, _lock, &mut restart_tried, &Live)? {
                    continue;
                }
                return Ok(());
            }
            Verdict::Wait => {
                tracing::info!(version = %attempt.version, "stopped while watching: the next start resumes it");
                return Ok(());
            }
            // #1062: the version watched does not run, and the state stays as it is.
            // - A package's attempt: the package restarted nothing, on purpose. A start of the
            //   service from here on runs it and starts this helper (Wants=), which watches it then;
            //   one made while this run still watched merged into this run, and was watched by it
            //   (the time of another version is one process's).
            // - A switch of the helper's or an operator's restarted the service itself, so its
            //   restart was lost ([`restart_lost`]).
            Verdict::AwaitsRestart { runs } => {
                if attempt.by == "package" {
                    tracing::info!(version = %attempt.version, %runs, "installed by a package, and the server still runs the version before: it is watched from the service's next start");
                    return Ok(());
                }
                if restart_lost(root, &attempt, &runs, &state, _lock, &mut restart_tried, &Live)? {
                    continue;
                }
                return Ok(());
            }
            Verdict::Confirmed => {
                // B46: confirmed, not settled; the day of the confirmation is the first counted: its
                // API has just served five clean minutes.
                let next = confirmed_today(&state, &attempt, crate::updates::local_now().map(|(d, _)| d), install::now_secs());
                next.save(root)?;
                Live.point_helper(root, &next.last_known_good)?;
                tracing::info!(version = %attempt.version, "the update ran cleanly: it is the last known good version");
                prune(root, &next);
                return Ok(());
            }
            Verdict::Failed(reason) => {
                tracing::error!(version = %attempt.version, back_to = %attempt.from, %reason, "the update failed: switching back");
                let (next, ensured) = go_back(root, &state, &attempt, &reason, &Live)?;
                drop(_lock);
                match ensured {
                    // B47 mend 6 (F4): nothing runs, its start refused: the next turn starts it.
                    Ensured::Waits { due, .. } => {
                        note_retry_end(root, until());
                        if wait_to_retry(due, &install::now_secs, &|| Live.running(), &|| STOP.load(Ordering::SeqCst), &mut std::thread::sleep) {
                            continue;
                        }
                        return Ok(());
                    }
                    // The version that failed still runs (its pointer not moved, or its restart
                    // refused): recorded and said; a later run restarts it once it may.
                    Ensured::Other { runs, .. } => tracing::error!(version = %next.current, %runs, "switched back in the update state, and the server still runs the version that failed: see `lgr-server update status`"),
                    // Confirmed running again, or said loudly: there is nothing further to go back to.
                    Ensured::Serves { .. } => watch_after_a_way_back(&t, &next.current),
                }
                let _lock = Lock::take(root, Duration::from_secs(300))?;
                prune(root, &UpdateState::load(root)?);
                return Ok(());
            }
        }
    }
}

/// #1062: what a run does when the version a switch of the helper's or an operator's marked does not
/// run (`Verdict::AwaitsRestart`): `true` when the run watches again. Those switches
/// restart the service themselves, so the version before still answering means the restart was lost.
/// On Linux it is one `systemctl --no-block restart`, which systemd refuses while its bus is away
/// (its own re-exec, under unattended-upgrades). The pointers are already where the state says, so
/// `reconcile` restarts nothing, and every later run would find just this.
/// - The restart is the switch's, made late: at an open gate, after a backup of its own, and tried
///   once a run. ⚠ No backup, no switch ([`backup_now`]): the data has moved on since the switch's
///   backup, by a day of sales when the gate was shut until the next night.
/// - ⚠ The run watches again after the backup whatever it came to, unless another install holds
///   the update lock past it (below). The pointers name the new version already, so a start of the
///   service during the backup (an operator's, or systemd's after the version before exited) runs
///   it, its start of this helper merged into this run, and it ended that backup too, since it
///   stopped the API that took it. Ended there, the new version would run with nothing watching it.
///   With the version before still answering, the next look ends the run.
/// - The gate is the automatic update's, asked over `update-gate` (#1069), which a master that is not
///   registered answers too: there an operator's `update apply` whose restart was lost is finished at
///   the next open gate. Where automatic updates are off it never opens, and an operator's switch
///   waits for their own restart; `update apply` reports a restart that systemd refused.
/// - A package's attempt is never restarted for: the package restarts nothing, on purpose.
///
/// ⚠ The update lock covers the decision and the restart, never the backup between them (#1069),
/// as in [`switch_to_offered`]: `lock`, taken after the watch, is let go for the backup and taken
/// again after it, and the restart is made only on the state it was decided on (`decided`).
/// - Another install changed the state meanwhile: no restart here, and what it left is watched
///   next. A package's install leaves the backup be; `update apply`'s restart ends it, and its
///   switch is that one.
/// - Another install still holds the lock five minutes after the backup: `update apply`, in a backup
///   of its own. No restart, the run ends, and its switch starts the helper again. ⚠ A start of the
///   service during this backup, which ran the new version, is then watched only from that switch,
///   or from the helper's next start if `update apply` makes none: a narrow window, left open.
/// - No backup, or a gate that closed during it: no restart now, and the next open gate makes it.
///   The run watches once more all the same (above).
///
/// B47 mend 6: the restart through [`ensure_serving`] (`runs` is what the watch saw answering): made
/// only while the service names the attempt's version, and a refused one, which on Windows may leave
/// nothing running, recorded: the next turn starts it, and waits to try again.
fn restart_lost(root: &Root, attempt: &Attempt, runs: &str, decided: &UpdateState, lock: Lock, tried: &mut bool, world: &dyn World) -> Result<bool> {
    if !matches!(attempt.by.as_str(), "helper" | "operator") {
        return Ok(false);
    }
    if *tried {
        tracing::warn!(version = %attempt.version, by = %attempt.by, "the version before still answers after this run tried the switch's lost restart: it is made at the next open gate, or by a restart of the service");
        return Ok(false);
    }
    if let Err(reason) = world.gate() {
        tracing::info!(version = %attempt.version, by = %attempt.by, %reason, "the switch's restart was lost: it is made at the next open gate, or by a restart of the service");
        return Ok(false);
    }
    *tried = true;
    // With the lock let go (#1069): a package installed meanwhile takes it at once.
    drop(lock);
    let backed_up = world.backup();
    let Some(_lock) = Lock::take_within(root, AFTER_THE_BACKUP)? else {
        tracing::info!(version = %attempt.version, by = %attempt.by, "the switch's restart was lost, and another install has held the update lock since the backup: no restart now, and its own switch is watched once it is made");
        return Ok(false);
    };
    // Overtaken first, whatever the backup came to.
    if UpdateState::load(root)? != *decided {
        tracing::info!(version = %attempt.version, by = %attempt.by, "another install changed the update state while the backup was taken: no restart here, and what it left is watched");
        return Ok(true);
    }
    if let Err(e) = backed_up {
        tracing::warn!(version = %attempt.version, by = %attempt.by, error = %format!("{e:#}"), "the switch's restart was lost, and no backup was taken: no restart now, and the version is watched once more in case the service started meanwhile");
        return Ok(true);
    }
    // The gate once more: a till may have opened during the backup.
    if let Err(reason) = world.gate() {
        tracing::info!(version = %attempt.version, by = %attempt.by, %reason, "the switch's restart was lost, and the gate closed during the backup: no restart now, and the version is watched once more in case the service started meanwhile");
        return Ok(true);
    }
    tracing::warn!(version = %attempt.version, by = %attempt.by, "the switch's restart was lost: restarting the service now");
    match ensure_serving(root, world, &After { ran: Some(runs.to_string()), restart_other: true, ..After::default() }, &install::now_secs)? {
        Ensured::Serves { .. } | Ensured::Waits { .. } => Ok(true),
        Ensured::Other { runs, .. } => {
            tracing::warn!(version = %attempt.version, %runs, "the switch's restart was not made: the version before runs on, and it is said in `lgr-server update status`");
            Ok(false)
        }
    }
}

/// The switch back from an update that failed its watch, to the version it came from: the state
/// after it. The failure is recorded first, then the service is stopped, pointed and started.
///
/// ⚠ Never judged against the data (`fcv.rs`): the routine raises nothing while an update is
/// watched, so the data is still what the version gone back to opens.
///
/// B47 mend 6 (F4): from the stop on, no error ends it before [`ensure_serving`] has made sure of
/// what runs (the pointer tried twice; the helper's pointer left to the next run), which it returns:
/// on Linux a refused restart leaves the version that failed running, on Windows nothing; both are
/// recorded on the state, and a later run serves the state's version.
fn go_back(root: &Root, state: &UpdateState, attempt: &Attempt, reason: &str, world: &dyn World) -> Result<(UpdateState, Ensured)> {
    install::verify_home(&root.version_dir(&attempt.from)).with_context(|| format!("{} cannot be gone back to", attempt.from))?;
    let data = data_dir()?;
    // Marked before it is made: a crash from here on is finished by `reconcile`. ⚠ Before the wait
    // too (B44): a helper stopped during it (the unit's limit on Ubuntu, a shutdown, a SIGKILL, a
    // power cut) keeps its verdict; `reconcile`, which waits again, finishes the way back, and that
    // run watches the version gone back to (W5, `resumed_watch`).
    let next = install::rolled_back(state, attempt, reason);
    next.save(root)?;
    // FR-20.140: with nothing stopped, where the supervisor that runs is the version before's own.
    if let Ok(pointed) = by_handover::back(root, &next.current, &attempt.version, world) {
        let ensured = by_handover::handed_back(root, &attempt.version, pointed, world)?;
        if let Err(e) = world.point_helper(root, &next.last_known_good) {
            tracing::warn!(version = %next.last_known_good, error = %format!("{e:#}"), "the helper could not be pointed at the version known good: pointed again by the next run");
        }
        return Ok((next, ensured));
    }
    // B44: a way back by a restart waits for fiscal work and background tasks to end, five minutes at
    // most, and not at all when the API gives no answer. Asked right before the stop: a command that
    // begins after the question is the API's stop's to wait for.
    world.quiet();
    if let Err(e) = stop_for_switch(root, world) {
        ensure_serving(root, world, &After { ran: Some(attempt.version.clone()), ..After::default() }, &install::now_secs)?;
        return Err(e.context("the service could not be stopped to go back: the next run of the helper goes back"));
    }
    let pointed = point_twice(root, world, &next.current, &data);
    if let Err(e) = world.point_helper(root, &next.last_known_good) {
        tracing::warn!(version = %next.last_known_good, error = %format!("{e:#}"), "the helper could not be pointed at the version known good: pointed again by the next run");
    }
    let after = After { stopped: true, ran: Some(attempt.version.clone()), pointing: Some(pointed.as_ref().map(|_| ()).map_err(|e| format!("{e:#}"))), restart_other: true, ..After::default() };
    let ensured = ensure_serving(root, world, &after, &install::now_secs)?;
    Ok((next, ensured))
}

/// B47: how a watch of a way back a person asked ended ([`back_watch`]).
#[derive(Debug, Clone, PartialEq, Eq)]
enum BackEnd {
    /// The version gone back to passed the watch: the mark ended, and it is the known good one.
    Made,
    /// It failed the watch's numbers: the return to the version left was made, once, and the return's
    /// own watch came to this.
    Returned(Verdict),
    /// B47 mend 4 (finding 3): the return was saved and made, nothing runs, and its restart was
    /// refused: the run waits until the unix second given ([`wait_to_retry`]) and takes it up again.
    ReturnWaits(i64),
    /// B47 mend 5 (F2, F5): nothing ran when the watch began (the way back's own start refused after
    /// its stop, or the run that made it ended between the two), and its start now was refused too:
    /// the run waits until the unix second given ([`wait_to_retry`]) and takes the watch up again.
    StartRefused(i64),
    /// The run was stopped inside the watch, or the version gone back to never came to run: the mark
    /// stands, and the next run takes the watch up again (row 21).
    Stands,
    /// The mark that stands is another one, or none: nothing done.
    Replaced,
}

/// B47 (FR-20.126, rows 21, 65 and 73): the watch of the version a person went back to, by the watch's
/// numbers (`watch`), under the mark written before the way back was made, taken up by any run that
/// finds it.
/// - Passed: the mark ends ([`UpdateState::back_made`]), and the helper is the version's own.
/// - Failed: the return to the version left, once: the state first (the mark ends with it, the
///   version left off the failed list, its steps applied again at the first start after it), then
///   the wait for what is in flight, the stop, the pointers and the start, from disk. The return's own
///   start is watched too, and the status then says loudly that the way back failed; when the version
///   left does not run either, that both failed (row 73), and a person acts.
/// - The version left still answering after the restart (a lost restart): restarted once, under the
///   update lock and only while the mark still stands (B47 mend 3, F-G), then left to the next run.
/// - The return's restart lost, or its watch ended before a verdict: the return stands saved and not
///   judged, and every later run takes it up ([`return_watch`]). Its restart refused (B47 mend 4,
///   finding 3): taken up at once by [`return_watch`], which starts the service when nothing runs, and
///   when that is refused too the run waits and tries again ([`BackEnd::ReturnWaits`]).
/// - FR-20.140: all of it the same where the version left was not confirmed ([`install::Returned::unconfirmed`]).
fn back_watch(root: &Root, mark: &install::GoingBack, world: &dyn World, watch: &mut dyn FnMut(&str) -> Verdict, now: &dyn Fn() -> i64) -> Result<BackEnd> {
    tracing::info!(left = %mark.left, to = %mark.to, by = %mark.by, "watching the version a person went back to");
    // B47 mend 5 (F2, F5), mend 6: what runs is made sure of before the watch, under the lock while the
    // mark stands: nothing runs (the way back's start refused after its stop, by the run that made the mark or by
    // `reconcile`), and a watch of nothing would judge the version gone back to by a refused start.
    // Refused again, the run waits and takes the watch up again. The service not pointed at the
    // version gone back to (its pointing failed): nothing to watch until it is.
    {
        let _lock = Lock::take(root, Duration::from_secs(300))?;
        if UpdateState::load(root)?.going_back.as_ref() != Some(mark) {
            return Ok(BackEnd::Replaced);
        }
        match ensure_serving(root, world, &After::default(), now)? {
            Ensured::Waits { due, .. } => return Ok(BackEnd::StartRefused(due)),
            Ensured::Other { runs, .. } if world.service_version(root).as_deref() != Some(mark.to.as_str()) => {
                tracing::error!(left = %mark.left, to = %mark.to, %runs, "the service is not pointed at the version gone back to: nothing is watched until a run points it");
                return Ok(BackEnd::Stands);
            }
            _ => {}
        }
    }
    let mut verdict = watch(&mark.to);
    if let Verdict::AwaitsRestart { runs } = &verdict {
        // B47 mend 3 (F-G): the mark checked again under the lock, as `restart_lost` checks its state:
        // a return or another way back made meanwhile is not restarted away from.
        let lock = Lock::take(root, Duration::from_secs(300))?;
        if UpdateState::load(root)?.going_back.as_ref() != Some(mark) {
            return Ok(BackEnd::Replaced);
        }
        tracing::warn!(left = %mark.left, to = %mark.to, %runs, "another version still runs after the way back's restart: restarting the service once more");
        // B47 mend 6 (F2): through `ensure_serving`: a refused restart (on Windows a stop, then a
        // refused start) is never an error that ends the run with nothing running.
        match ensure_serving(root, world, &After { ran: Some(runs.clone()), restart_other: true, ..After::default() }, now)? {
            Ensured::Waits { due, .. } => return Ok(BackEnd::StartRefused(due)),
            Ensured::Other { .. } => return Ok(BackEnd::Stands),
            Ensured::Serves { .. } => {}
        }
        drop(lock);
        verdict = watch(&mark.to);
    }
    let lock = Lock::take(root, Duration::from_secs(300))?;
    let state = UpdateState::load(root)?;
    if state.going_back.as_ref() != Some(mark) {
        return Ok(BackEnd::Replaced);
    }
    match verdict {
        Verdict::Wait | Verdict::LeftToTheSupervisor | Verdict::AwaitsRestart { .. } => {
            tracing::warn!(left = %mark.left, to = %mark.to, "the watch of the way back did not end here: its mark stands, and the next run of the helper takes it up");
            Ok(BackEnd::Stands)
        }
        Verdict::Confirmed => {
            let next = state.back_made(mark, now());
            next.save(root)?;
            world.point_helper(root, &next.last_known_good)?;
            tracing::info!(version = %mark.to, left = %mark.left, "the way back a person asked is made: the version before runs, and is the known good one");
            prune(root, &next);
            Ok(BackEnd::Made)
        }
        Verdict::Failed(reason) => {
            tracing::error!(left = %mark.left, to = %mark.to, %reason, "THE WAY BACK FAILED: the version gone back to does not run; returning to the version left");
            // Marked before it is made, and made once: the mark ends in this save.
            let next = state.returned_to_left(mark, &reason, now());
            next.save(root)?;
            let data = data_dir()?;
            world.quiet();
            // B47 mend 5 (F2), mend 6: from the stop on, no error ends the run before `ensure_serving`.
            if let Err(e) = stop_for_switch(root, world) {
                ensure_serving(root, world, &After { ran: Some(mark.to.clone()), ..After::default() }, now)?;
                return Err(e.context("the service could not be stopped for the return: the next run of the helper makes it"));
            }
            let pointed = point_twice(root, world, &mark.left, &data);
            if let Err(e) = &pointed {
                tracing::error!(version = %mark.left, error = %format!("{e:#}"), "the service could not be pointed at the version left: started on the one it names, and pointed again by a later run");
            }
            if let Err(e) = world.point_helper(root, &next.last_known_good) {
                tracing::warn!(version = %next.last_known_good, error = %format!("{e:#}"), "the helper could not be pointed at the version known good: pointed again by the next run");
            }
            let after = After { stopped: true, ran: Some(mark.to.clone()), pointing: Some(pointed.as_ref().map(|_| ()).map_err(|e| format!("{e:#}"))), restart_other: true, ..After::default() };
            let restarted = matches!(ensure_serving(root, world, &after, now)?, Ensured::Serves { started: true });
            drop(lock);
            // B47 mend 4 (finding 3): a start refused takes the return up now, as any run would.
            let returned = next.returned.clone().unwrap_or_default();
            let end = return_watch(root, &returned, restarted, world, watch, now)?;
            Ok(match end {
                ReturnEnd::Judged(v) => BackEnd::Returned(v),
                ReturnEnd::NothingRuns(due) => BackEnd::ReturnWaits(due),
                _ => BackEnd::Returned(Verdict::Wait),
            })
        }
    }
}

/// B47 mend 3 (F-A): how a run that took the return up ended ([`return_watch`]).
#[derive(Debug, Clone, PartialEq, Eq)]
enum ReturnEnd {
    /// Its start was judged (`Confirmed` or `Failed`), and the verdict saved.
    Judged(Verdict),
    /// Not judged here: the run was stopped, another version still answers (its supervisor wakes a
    /// later run), or the next restart is not yet due. The return stands, and the next run takes it up.
    Stands,
    /// B47 mend 4 (finding 3): nothing runs, and the restart for the return was refused: no
    /// supervisor runs to wake a later run, so this one waits until the unix second given, or until a
    /// service runs, and takes the return up again ([`wait_to_retry`]).
    NothingRuns(i64),
    /// The return that stands is another, or none, or judged: nothing done.
    Replaced,
}

/// B47 mend 3 (F-A, F-F; rows 65 and 73): the return to the version a person left, from its save to
/// its verdict, taken up by every run that finds it not judged ([`UpdateState::return_pending`]).
/// - Unless this run has just restarted the service for it (`restarted`: the return's own restart,
///   or [`reconcile`]'s, which restarts only a service that ran; B47 mend 4, finding 1: never a
///   pointer moved while nothing ran), what runs is looked at first, under the lock:
///   - nothing runs (a start that failed, systemd that gave up, a stop made and its restart refused):
///     the service is started for it now, counted, since no supervisor runs to wake a later run;
///   - another version answers (the one gone back to, whose restart was refused while systemd's bus
///     was away or lost, #1062): restarted once the wait after the last restart has passed
///     ([`install::return_restart_wait`], 16 minutes at most), counted, the count saved before the
///     restart; until then left to a later run, which that version's supervisor wakes.
///   - B47 mend 4 (finding 5): a service that runs while its control channel gives no answer in 3 s
///     is taken as running it, and watched: the watch reads the version it serves once the channel
///     answers, and another version is `AwaitsRestart`, left to the next run, which restarts.
/// - B47 mend 4 (finding 3): a refused or lost restart says nothing of the version returned to, and
///   never judges it: it is tried again with no end, and the status says what runs meanwhile
///   ([`install::Returned::seen`]).
/// - Then its start is watched. Confirmed: the verdict saved, and only then its steps are not applied
///   again (`steps_again`). Failed (its own start, which then did not run or did not serve): the
///   verdict saved, the status says both failed and that a person must act, and `steps_again` stays,
///   so the first start that serves applies them (once, by the supervisor's record).
fn return_watch(root: &Root, r: &install::Returned, restarted: bool, world: &dyn World, watch: &mut dyn FnMut(&str) -> Verdict, now: &dyn Fn() -> i64) -> Result<ReturnEnd> {
    let standing = |state: &UpdateState| state.return_pending().is_some_and(|p| p.at == r.at);
    if !restarted {
        // B47 mend 6 (F6): what runs, through `ensure_serving` (`stays_down`, never a bare `running()`),
        // counted on the return and its wait kept.
        let _lock = Lock::take(root, Duration::from_secs(300))?;
        let state = UpdateState::load(root)?;
        let Some(cur) = state.return_pending().filter(|p| p.at == r.at).cloned() else {
            return Ok(ReturnEnd::Replaced);
        };
        match ensure_serving(root, world, &After { restart_other: true, ret: Some(cur.at), ..After::default() }, now)? {
            Ensured::Serves { .. } => {}
            Ensured::Other { runs, refused, .. } => {
                tracing::warn!(version = %cur.version, %runs, refused = refused.as_deref().unwrap_or(""), "the version returned to does not run: the service is restarted for it again at a later run");
                return Ok(ReturnEnd::Stands);
            }
            Ensured::Waits { due, .. } => return Ok(ReturnEnd::NothingRuns(due)),
        }
    }
    let after = watch(&r.version);
    let _lock = Lock::take(root, Duration::from_secs(300))?;
    let state = UpdateState::load(root)?;
    if !standing(&state) {
        return Ok(ReturnEnd::Replaced);
    }
    let end = match after {
        Verdict::Wait | Verdict::LeftToTheSupervisor => ReturnEnd::Stands,
        Verdict::AwaitsRestart { runs } => {
            state.return_seen(r.at, &format!("{runs} runs instead")).save(root)?;
            tracing::error!(version = %r.version, %runs, "THE WAY BACK FAILED, and the version returned to does not run yet: another still answers; the next run restarts the service for it");
            ReturnEnd::Stands
        }
        Verdict::Confirmed => {
            let next = state.return_judged(r.at, Ok(()), now());
            next.save(root)?;
            helper_of_the_confirmed(root, &state, &next, world);
            tracing::error!(version = %r.version, from = %r.from, "THE WAY BACK FAILED: the server returned to the version left, which runs again with the fault it was left for; a person decides");
            ReturnEnd::Judged(Verdict::Confirmed)
        }
        Verdict::Failed(why) => {
            // B47 mend 5 (F1): with the supervisor that ran it, which runs on (its API restarted with no
            // end): only a start after this one is woken for and watched again.
            let next = state.return_judged(r.at, Err(why.clone()), now()).return_judged_by(r.at, world.supervisor());
            next.save(root)?;
            tracing::error!(version = %r.version, from = %r.from, reason = %why, "THE WAY BACK AND THE RETURN BOTH FAILED: {}", next.returned.as_ref().map(install::Returned::said).unwrap_or_default());
            ReturnEnd::Judged(Verdict::Failed(why))
        }
    };
    prune(root, &UpdateState::load(root)?);
    Ok(end)
}

/// FR-20.140: `next` confirmed the version returned to, which was not known good: the helper that runs is its own from here on.
fn helper_of_the_confirmed(root: &Root, before: &UpdateState, next: &UpdateState, world: &dyn World) {
    if next.last_known_good != before.last_known_good {
        if let Err(e) = world.point_helper(root, &next.last_known_good) {
            tracing::warn!(version = %next.last_known_good, error = %format!("{e:#}"), "the helper could not be pointed at the version known good: pointed again by the next run");
        }
    }
}

/// B47 mend 4 (finding 3): a run whose return found nothing running and its restart refused
/// ([`ReturnEnd::NothingRuns`]) waits here, looking every 15 seconds, until `due` or until a service
/// runs (a person's start, systemd's): `true` when the return is to be taken up again, `false` when the
/// helper is being stopped.
fn wait_to_retry(due: i64, now: &dyn Fn() -> i64, running: &dyn Fn() -> bool, stopping: &dyn Fn() -> bool, sleep: &mut dyn FnMut(Duration)) -> bool {
    loop {
        if stopping() {
            return false;
        }
        if running() || now() >= due {
            return true;
        }
        sleep(Duration::from_secs(due.saturating_sub(now()).clamp(1, 15) as u64));
    }
}

/// B47: how long a person's way back waits for fiscal work and background tasks before it is called
/// off, saying which.
pub const PERSON_WAITS: Duration = Duration::from_secs(60);

/// B47: what a person's way back at the server reads, says and asks ([`back_with`]): who and why, the
/// person's yes to each question, the wait for what is in flight ([`PERSON_WAITS`], `Quiet::GaveUp`
/// calls it off), the clock, and how long it waits for another update or a helper's run to end.
struct BackAsked<'a> {
    by: &'a str,
    reason: &'a str,
    now: i64,
    yes: &'a mut dyn FnMut(&str) -> bool,
    wait: &'a mut dyn FnMut() -> Quiet,
    patience: Duration,
    /// #1414 (F1): whether the helper's own service manager starts a run of it again that ended
    /// abnormally ([`pointer::helper_can_restart`]): what the words before the yes promise.
    restarts: bool,
    /// FR-20.152: the ask from the server's page this answers. The helper's own run makes it then: it holds the run already, so
    /// only the update lock is waited for, and nothing is started or followed.
    ask: Option<&'a str>,
}

/// B47 (FR-20.126): `lgr-server update back`: a person at the server goes back to the version before,
/// after its confirmation and while its way back is open, by a restart, with the API, the LAN and the
/// internet down too.
///
/// B47 mend 7 (F1): this command never stops the service. It asks, marks, starts the helper (a
/// service of its own, never a child of this console), and then only follows what the helper does,
/// read only ([`follow`]): ended at any moment after the mark (Ctrl-C, a console closed, a session
/// dropped), it changes nothing.
pub fn back(yes: bool, reason: Option<String>) -> Result<i32> {
    a_switch_can_be_watched()?;
    let root = Root::here().context("this lgr-server is not part of an installed server")?;
    let by = settled_by();
    let reason = reason.unwrap_or_else(|| "asked at the server".into());
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let mut ask = || ask_in_flight(&rt);
    let mut wait = || wait_for_quiet(&mut ask, &mut Wall(Instant::now()), PERSON_WAITS, &|| false);
    let mut confirm = |text: &str| -> bool {
        println!("{text}");
        if yes {
            return true;
        }
        print!("Go back? Type yes: ");
        let _ = std::io::Write::flush(&mut std::io::stdout());
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).is_ok() && line.trim().eq_ignore_ascii_case("yes")
    };
    let now = install::now_secs();
    let asked = BackAsked { by: &by, reason: &reason, now, yes: &mut confirm, wait: &mut wait, patience: SETTLE_PATIENCE, restarts: pointer::helper_can_restart(), ask: None };
    let Some((said, handed, mark)) = back_with(&root, &Live, asked)? else {
        println!("Not gone back: nothing was changed.");
        return Ok(1);
    };
    println!("{said}");
    // #1414 (F2): nothing took the mark up: nothing to follow, and the words said how it is made.
    if handed != Some(HandedOver::TakenUp) {
        return Ok(NOT_TAKEN_UP);
    }
    let mut say = |line: &str| println!("{line}");
    follow_back(&mark, &mut || seen_here(&root), &mut Wall(Instant::now()), &mut say);
    // FR-20.140 (row 56): the person is told what held it, and offered the restart, with its gap said before the yes.
    let state = UpdateState::load(&root)?;
    let Some(not) = state.back_not_made.as_ref().filter(|n| n.asked_at == now) else { return Ok(0) };
    let asked = BackAsked { by: &by, reason: &reason, now, yes: &mut confirm, wait: &mut wait, patience: SETTLE_PATIENCE, restarts: false, ask: None };
    let (code, mark) = after_not_made(&root, &Live, asked, &state, not, yes, &mut say)?;
    if let Some(mark) = mark {
        follow_back(&mark, &mut || seen_here(&root), &mut Wall(Instant::now()), &mut say);
    }
    Ok(code)
}

/// A person's mark, followed to its end and its last words said. ⚠ By the mark that was written, never by the one that is found: on a
/// quick machine the helper has ended it before this command looks, and those words are all that says that it is made.
fn follow_back(mark: &install::GoingBack, look: &mut dyn FnMut() -> Seen, clock: &mut dyn Clock, say: &mut dyn FnMut(&str)) {
    let ended = |s: &UpdateState| back_ended(s, mark);
    let last = follow(&Followed { to: &mark.to, from: &mark.left, ended: &ended }, look, clock, FOLLOW_LIMIT, say);
    say(&last);
}

/// FR-20.140 (row 56): a person's way back by a handover was not made: what held it is said, and a restart is offered where
/// [`restart_offered`] says so; nothing is changed otherwise. The command's exit code, and the mark to follow once the helper has taken
/// it up. `unattended`: a yes given beforehand was to the
/// handover, and is none to a restart.
fn after_not_made(root: &Root, world: &dyn World, asked: BackAsked, state: &UpdateState, not: &install::BackNotMade, unattended: bool, say: &mut dyn FnMut(&str)) -> Result<(i32, Option<install::GoingBack>)> {
    say(&not_made_word(not, &state.current));
    if !restart_offered(not) {
        say(&no_restart_word(not, &state.current));
        return Ok((1, None));
    }
    let Some(attempt) = handed_back_from(state, world) else { return Ok((1, None)) };
    if unattended {
        say("It can be made by a restart of the service: ask again without --yes to be asked for that.");
        return Ok((1, None));
    }
    let Some((said, handed, mark)) = back_over_with(root, world, asked, state, attempt, true)? else {
        say("Not gone back: nothing was changed.");
        return Ok((1, None));
    };
    say(&said);
    Ok(if handed == Some(HandedOver::TakenUp) { (0, Some(mark)) } else { (NOT_TAKEN_UP, None) })
}

/// FR-20.140 (row 56): whether a restart onto the version before is offered once the handover to it was not made: only where the
/// version before stood beside the one that serves, proven, and what a restart waits for or may cut was all that held it.
///
/// ⚠ A list of what is offered, never of what is not: onto a version that did not start a minute ago, a restart leaves the
/// shop with no server. So a reason nobody thought of offers nothing, and neither does a move of an organization (its step is
/// not waited for by a restart) nor a contract step under way (the version before could not read what it leaves).
fn restart_offered(not: &install::BackNotMade) -> bool {
    not.proven && !not.held.is_empty() && not.held.iter().all(|h| matches!(h.what.as_str(), "fiscal" | "request" | "answer" | "run" | "task" | "timer" | "event" | "audit" | "control"))
}

/// And why none is, for the person who asked.
fn no_restart_word(not: &install::BackNotMade, serves: &str) -> String {
    if not.proven && !not.held.is_empty() {
        return "No restart is offered over that.".into();
    }
    if by_handover::for_memory(&not.why) {
        return format!(
            "So {to} was not tried beside {serves}, and whether it runs is not known: no restart onto it is offered now. There is a way: restart the service by hand ({}), with the tills closed. {serves} is confirmed after five clean minutes (`lgr-server update status` says when). Then ask `lgr-server update back` again: it goes back to {to} by a restart, and returns to {serves} by itself if {to} does not run.",
            install::RESTART_BY_HAND,
            to = not.to,
        );
    }
    format!("{} was not proven to run beside {serves}. A restart onto a version that does not run would leave the shop with no server, so none is offered.", not.to)
}

/// A person's way back, marked: what is said of it, whether a run of the helper took it up (None: its start was refused), and the mark.
type Marked = (String, Option<HandedOver>, install::GoingBack);

/// What a person reads before the yes: from which version to which, since when it is confirmed, that
/// nothing is restored and nothing written is lost, and what a till's open page meets (row 82).
///
/// #1414 (F1): what makes the return, truthfully. While `to` runs, its supervisor is the one that
/// runs: one before [`MARK_WAKE_SINCE`] never wakes the helper, so only the helper's own run makes the
/// return, kept alive by its service manager where it `restarts` ([`keep_restart`]): a run ended
/// abnormally is started again a minute later; one a person stops is not, on either platform.
fn back_word(state: &UpdateState, to: &str, now: i64, restarts: bool) -> String {
    let v = &state.current;
    let since = state.confirmation.as_ref().filter(|c| c.version == *v).map(|c| span(now.saturating_sub(c.at).max(0) as u64)).map_or_else(String::new, |s| format!(", confirmed {s} ago"));
    let stop = if cfg!(windows) { "`Stop-Service LGRServerUpdate`" } else if cfg!(target_os = "macos") { "`launchctl bootout system/ai.lgrai.server.update`" } else { "`systemctl stop lgr-server-update`" };
    let unwoken = match (wakes_for_a_mark(to), restarts) {
        (true, _) => String::new(),
        (false, true) => format!(
            "\n{to}'s supervisor does not wake the update helper (only {MARK_WAKE_SINCE} and later do), so only the helper's own run makes that return: a run ended abnormally inside the watch (killed, out of memory) is started again a minute later by its service manager and takes the watch up, but one a person stops ({stop}) is not, and then nothing returns to {v} until the helper is started again ({HELPER_BY_HAND}) or the service restarts."
        ),
        (false, false) => format!(
            "\n{to}'s supervisor does not wake the update helper (only {MARK_WAKE_SINCE} and later do), and this machine's service manager cannot start it again by itself (systemd before {}): if the helper's run ends inside the watch (killed, out of memory, stopped), nothing returns to {v} until it is started again ({HELPER_BY_HAND}) or the service restarts.",
            pointer::SYSTEMD_ONESHOT_RESTART
        ),
    };
    format!(
        "This goes back from {v}{since} to {to}, by a restart of the service: the server is away for that restart.\n\
         Nothing is restored, and nothing written since is lost: {to} starts on the data as {v} left it, and every sale, receipt and document stays.\n\
         {v} is not installed again by itself afterwards; the next newer release installs as any update.\n\
         A till's page that is open now is {v}'s, and meets {to}'s API until it reloads: where this server skipped a release on its way to {v}, that page is two releases or more ahead of it. Pay or empty open carts first.\n\
         If {to} does not run, the update helper returns to {v} by itself, and says that the way back failed.{unwoken}"
    )
}

/// What `update back` does, and what it says (`None`: the person said no, and nothing changed).
/// Refused, with the reason, and nothing written, in every case [`UpdateState::back_to`] names, while
/// the version before is not whole on disk, and while the release that runs says in its fourth line
/// that the version before cannot read what it wrote (rows 13, 14, 25), whether it is confirmed or not.
/// Then the person's yes, and the wait for what is in flight: called off after [`PERSON_WAITS`],
/// saying that a receipt is printing or how many background tasks run; with no answer from the API,
/// a second yes to going on, with no wait. Then, under the update lock and with no helper run in
/// progress, on the state read before the yes: the mark, and the helper started.
///
/// B47 mend 7 (F1, the coordinator's ruling): the CLI never stops the service. The stop on Windows
/// waits up to [`pointer::HELPER_STOP_WAIT`] (a Z report's fiscal work), and a person's console that
/// dies in it (Ctrl-C, closed, a session dropped) left the service stopped with nothing to start it:
/// no helper ran, and no supervisor to wake one. So the helper makes it, as it makes any mark it finds
/// (`reconcile`: the wait for what is in flight, the stop, the pointers, the restart, through
/// [`ensure_serving`]; then `back_watch`), started here as the service it is, and woken a minute
/// apart by the version left's supervisor while the mark stands. Killed before the mark, nothing
/// happened; after it, nothing depends on this process. The person's waits (in flight, the silent
/// API's second yes) are made here, BEFORE the mark; the helper's own wait (B44, five minutes, never
/// a refusal) only delays the stop for work begun since, and never calls the way back off.
///
/// #1414 (F2, F3): the helper's start is checked ([`World::hand_over`]): what is said, and whether a run
/// took the mark up (None: its start was refused). Started twice and not taken up, or refused, the
/// words say that nothing makes it yet and what will: the version left's supervisor while the service
/// runs it, else a person ([`not_taken_word`]).
///
/// FR-20.140 (row 56): from a version handed over to and not confirmed yet, [`back_over_with`].
fn back_with(root: &Root, world: &dyn World, asked: BackAsked) -> Result<Option<Marked>> {
    let state = UpdateState::load(root)?;
    if let Some(attempt) = handed_back_from(&state, world) {
        return back_over_with(root, world, asked, &state, attempt, false);
    }
    let to = state.back_to().map_err(|why| not_gone_back(why.code, why.said))?;
    install::verify_home(&root.version_dir(&to)).with_context(|| install::NotGoneBack::new("not_whole", format!("not gone back: {to}, the version before, is not whole on disk")))?;
    // B47 mend (N2): a HOME.json that cannot be read refuses, naming the file: its fourth line is unknown.
    let lines = install::ReleaseLines::read(&root.version_dir(&state.current)).map_err(|e| not_gone_back("not_known", format!("{e:#}, so whether {to} reads what {} wrote is not known", state.current)))?;
    if let Some(why) = lines.back_refused(&state.current, &to) {
        return Err(not_gone_back("cannot_read", why));
    }
    if !(asked.yes)(&back_word(&state, &to, asked.now, asked.restarts)) {
        return Ok(None);
    }
    match (asked.wait)() {
        Quiet::Idle => {}
        Quiet::NoAnswer => {
            if !(asked.yes)("The server's API does not answer: nothing in flight can be waited for, and a sale under way at a till is of unknown outcome (check it at the till after the way back).") {
                return Ok(None);
            }
        }
        Quiet::GaveUp { fiscal, tasks } => {
            // B47 mend 3 (F-G): both named when both are in flight (the API says how many tasks, not which).
            let what = match (fiscal > 0, tasks > 0) {
                (true, true) => format!("a receipt is printing (a fiscal command is in flight) and {tasks} background task(s) run"),
                (true, false) => "a receipt is printing (a fiscal command is in flight)".to_string(),
                _ => format!("{tasks} background task(s) run"),
            };
            return Err(not_gone_back("in_flight", format!("{what} after {} seconds of waiting; nothing was changed, ask again once it has ended", PERSON_WAITS.as_secs())));
        }
        Quiet::Stopped => return Ok(None),
    }
    let lock = match asked.ask {
        None => settle_lock(root, asked.patience).map_err(|e| anyhow::anyhow!("not gone back: {e:#}"))?,
        Some(_) => Lock::take_within(root, asked.patience)?.context("not gone back: another update is in progress")?,
    };
    if UpdateState::load(root)? != state {
        anyhow::bail!("not gone back: the update state changed while you were asked; nothing was changed, ask again");
    }
    if !page_ask::stands(world, asked.ask)? {
        return Ok(None);
    }
    let left = state.current.clone();
    let mark = install::GoingBack { left: left.clone(), to: to.clone(), at: asked.now, by: asked.by.to_string(), reason: asked.reason.to_string(), ask: asked.ask.map(str::to_string), over: None, by_restart: false };
    let mut next = state.going_back_marked(mark.clone());
    // B47 mend 7 (F3): what was recorded of the pointing at the version left is over with this mark.
    next.serving = next.serving.and_then(install::ServingFault::decided_again);
    next.save(root)?;
    drop(lock);
    tracing::warn!(%left, %to, by = %asked.by, reason = %asked.reason, "a person goes back to the version before: marked, and the update helper makes it");
    // Taken up: the helper changed the state (the mark ended, a return), or pointed the service at `to`.
    let marked = UpdateState::load(root).ok();
    let taken = || UpdateState::load(root).ok() != marked || world.service_version(root).as_deref() == Some(to.as_str());
    let handed = if asked.ask.is_some() { Ok(HandedOver::TakenUp) } else { world.hand_over(root, &taken) };
    let runs = world.running().then_some(left.as_str());
    let said = match &handed {
        Ok(HandedOver::TakenUp) => format!(
            "Going back from {left} to {to}: marked. The update helper makes it now, as a service of its own: it waits for what is in flight, stops the service, points it at {to}, restarts it and watches it ten minutes at least, and returns to {left} by itself if {to} does not run.\n\
             Nothing depends on this window from here on: closing it, Ctrl-C or a dropped session changes nothing. `lgr-server update status` says how it stands."
        ),
        Ok(HandedOver::NotTaken) => format!("Going back from {left} to {to}: marked.\n{}", not_taken_word("nothing makes the way back", None, runs)),
        Err(e) => format!("Going back from {left} to {to}: marked.\n{}", not_taken_word("nothing makes the way back", Some(e), runs)),
    };
    Ok(Some((said, handed.ok(), mark)))
}

/// A person's way back that is refused, by its code ([`install::NotGoneBack`]). An error without one is of the moment: another
/// run or a state that changed, after which the same ask may still be made.
fn not_gone_back(code: &'static str, why: String) -> anyhow::Error {
    install::NotGoneBack::new(code, format!("not gone back: {why}")).into()
}

/// FR-20.140 (row 56): the attempt a person's way back leaves by the handover in reverse: at a version handed over to, whose
/// API runs under the supervisor of the version before. After the restart that follows, the way back is a restart's.
fn handed_back_from(state: &UpdateState, world: &dyn World) -> Option<Attempt> {
    let attempt = state.watched_after_a_handover()?;
    let says = world.says();
    (says["homeVersion"] == attempt.from.as_str() && says["apiVersion"] == attempt.version.as_str()).then(|| attempt.clone())
}

/// FR-20.140 (row 56): a person's way back from a version handed over to and not confirmed yet. By the handover in reverse,
/// with nothing stopped; or, `by_restart`, once that was not made and the person was told what held it: a mark as [`back_with`]'s,
/// which the helper's next turn makes true by the stop and the start (`reconcile`), and watches ([`back_watch`]).
/// ⚠ The yes is to the one way that was said: a handover that is not made never becomes a restart by itself.
///
/// A run of the helper may be watching: only the update lock is waited for, and that run ends its watch for the mark.
fn back_over_with(root: &Root, world: &dyn World, asked: BackAsked, state: &UpdateState, attempt: Attempt, by_restart: bool) -> Result<Option<Marked>> {
    let (left, to) = (attempt.version.clone(), attempt.from.clone());
    install::verify_home(&root.version_dir(&to)).with_context(|| install::NotGoneBack::new("not_whole", format!("not gone back: {to}, the version before, is not whole on disk")))?;
    let lines = install::ReleaseLines::read(&root.version_dir(&left)).map_err(|e| not_gone_back("not_known", format!("{e:#}, so whether {to} reads what {left} wrote is not known")))?;
    if let Some(why) = lines.back_refused(&left, &to) {
        return Err(not_gone_back("cannot_read", why));
    }
    let how = if by_restart {
        format!("by a restart of the service: the server is away for that restart. If {to} does not run, the update helper returns to {left} by itself, once, by one more restart")
    } else {
        "by a handover: nothing is stopped, and what a till asks for meanwhile waits a few seconds".to_string()
    };
    let words = format!(
        "This goes back from {left}, which an update handed over to and which is not confirmed yet, to {to}, {how}.\n\
         Nothing is restored, and nothing written since is lost: {to} goes on with the data as {left} left it, and every sale, receipt and document stays.\n\
         {left} is not installed again by itself afterwards; the next newer release installs as any update."
    );
    if !(asked.yes)(&words) {
        return Ok(None);
    }
    let mut unsaid = String::new();
    if by_restart {
        // The helper waits for what is in flight, five minutes at most; a person's is called off sooner.
        let quiet = (asked.wait)();
        if quiet == Quiet::NoAnswer {
            // Row 57: no second question, since the yes was to a restart of a server that something holds.
            unsaid = format!("The server's API does not answer, so nothing was waited for: a sale under way at a till is of unknown outcome. Check it at the till once {to} serves.\n");
        }
        if let Quiet::GaveUp { .. } | Quiet::Stopped = quiet {
            anyhow::bail!("not gone back: a fiscal command or a background task is still in flight after {} seconds of waiting; nothing was changed, ask again once it has ended", PERSON_WAITS.as_secs());
        }
    }
    let lock = Lock::take_within(root, asked.patience)?.context("not gone back: another update is in progress; ask again once it has ended")?;
    if UpdateState::load(root)? != *state {
        anyhow::bail!("not gone back: the update state changed while you were asked; nothing was changed, ask again");
    }
    if !page_ask::stands(world, asked.ask)? {
        return Ok(None);
    }
    let mark = install::GoingBack { left: left.clone(), to: to.clone(), at: asked.now, by: asked.by.into(), reason: asked.reason.into(), ask: asked.ask.map(str::to_string), over: Some(attempt), by_restart };
    let marked = state.back_from_attempt_marked(mark.clone());
    marked.save(root)?;
    drop(lock);
    tracing::warn!(%left, %to, by = %asked.by, reason = %asked.reason, by_restart, "a person goes back from a version handed over to: marked, and the update helper makes it");
    let handed = match asked.ask {
        Some(_) => Ok(HandedOver::TakenUp),
        None => world.hand_over(root, &|| UpdateState::load(root).ok().as_ref() != Some(&marked) || (by_restart && world.service_version(root).as_deref() == Some(to.as_str()))),
    };
    let runs = world.running().then_some(to.as_str());
    let next = match &handed {
        Ok(HandedOver::TakenUp) => "The update helper makes it now, as a service of its own: closing this window changes nothing. `lgr-server update status` says how it stands.".to_string(),
        Ok(HandedOver::NotTaken) => not_taken_word("nothing makes the way back", None, runs),
        Err(e) => not_taken_word("nothing makes the way back", Some(e), runs),
    };
    Ok(Some((format!("Going back from {left} to {to}: marked.\n{unsaid}{next}"), handed.ok(), mark)))
}

/// FR-20.140 (row 56): why a person's way back by a handover was not made, for the person who asked.
fn not_made_word(n: &install::BackNotMade, serves: &str) -> String {
    let what = |h: &install::Held| match h.what.as_str() {
        "fiscal" => "a receipt is printing (a fiscal command is in flight)".to_string(),
        "run" | "timer" => format!("a scheduled run is at work ({})", h.name),
        "task" => format!("a background task is at work ({})", h.name),
        "request" => format!("a request is at work ({})", h.name),
        "answer" if h.name.starts_with(|c: char| c.is_ascii_digit()) => format!("the server still sends {}", h.name),
        "answer" => format!("the server's API did not say what is at work ({})", h.name),
        "migrations" => "the server's own data steps still run".to_string(),
        "move" => format!("an organization is moving to another server ({})", h.name),
        _ => format!("something is at work ({}: {})", h.what, h.name),
    };
    let (why, then) = if n.held.is_empty() {
        (n.why.trim_end_matches('.').to_string(), "")
    } else {
        (format!("after a minute of tries {}", n.held.iter().map(what).collect::<Vec<_>>().join(", and ")), " Wait until that has ended, and ask again.")
    };
    format!("Not gone back to {} by a handover: {why}. Nothing was stopped, and {serves} serves on.{then}", n.to)
}

/// B47 mend 7 (F1): what a person's command reads while the update helper makes what it marked:
/// the update state, what the service names, the version whose supervisor answers, and whether the
/// service is being stopped. Looks only: nothing is asked of the machine that changes it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Seen {
    state: Option<UpdateState>,
    pointer: Option<String>,
    answering: Option<String>,
    stopping: bool,
}

/// B47 mend 7 (F1): this machine's [`Seen`].
fn seen_here(root: &Root) -> Seen {
    Seen { state: UpdateState::load(root).ok(), pointer: pointer::service_version(root), answering: Live.answering(), stopping: pointer::observe().is_ok_and(|o| o.stopping) }
}

/// B47 mend 7 (F1): what a person's command follows: the version it marked to run (`to`), the one it
/// leaves (`from`), and the words once the helper has ended the mark (`ended`; None while it stands).
struct Followed<'a> {
    to: &'a str,
    from: &'a str,
    ended: &'a dyn Fn(&UpdateState) -> Option<String>,
}

/// B47 mend 7 (F1): how long a person's command follows the helper at most: past the longest stop the
/// helper waits for ([`pointer::HELPER_STOP_WAIT`]), then it says where to look.
const FOLLOW_LIMIT: Duration = Duration::from_secs(35 * 60);

/// B47 mend 7 (F1): a person's `update back` and `update apply` after their mark: what the helper does,
/// read only (`look`) and said as it comes (`say`), with a line a minute while it waits, until `to`
/// runs, a fault is recorded that the helper now retries (said as `update status` says it), the mark
/// ends, or `limit` passes. The last words, returned. Ending the command at any moment changes
/// nothing: the helper makes the switch with or without it.
fn follow(f: &Followed, look: &mut dyn FnMut() -> Seen, clock: &mut dyn Clock, limit: Duration, say: &mut dyn FnMut(&str)) -> String {
    let status = "`lgr-server update status` says how it stands.";
    let mut said_at = clock.elapsed();
    let (mut stopping_said, mut pointed_said) = (false, false);
    let mut faults_said: Vec<String> = vec![];
    loop {
        let seen = look();
        if let Some(state) = &seen.state {
            if let Some(words) = (f.ended)(state) {
                return words;
            }
            let fault = state.serving.clone().unwrap_or_default();
            for line in fault.said_at(&state.current, seen.pointer.as_deref(), START_BY_HAND) {
                if !faults_said.contains(&line) {
                    say(&line);
                    faults_said.push(line);
                    said_at = clock.elapsed();
                }
            }
            // What the helper now retries by itself: nothing more to follow.
            if fault.refused.is_some() || (fault.pointing.is_some() && seen.pointer.as_deref() != Some(state.current.as_str())) {
                return format!("The update helper goes on by itself, as said above, with or without this command. {status}");
            }
        }
        // By a handover the supervisor of `to` answers all along: only the mark's end says that it is made.
        let over = seen.state.as_ref().and_then(|s| s.going_back.as_ref()).is_some_and(install::GoingBack::by_handover);
        if !over && seen.answering.as_deref() == Some(f.to) && seen.pointer.as_deref() == Some(f.to) {
            return format!("{} runs. The update helper watches it, and goes back to {} by itself if it does not run. {status}", f.to, f.from);
        }
        if seen.stopping && !stopping_said {
            say("The service is stopping: its API first lets each fiscal operation in flight end (a Z report can take up to half an hour).");
            stopping_said = true;
            said_at = clock.elapsed();
        }
        if !over && seen.pointer.as_deref() == Some(f.to) && !pointed_said {
            say(&format!("The service is pointed at {}, and starts on it.", f.to));
            pointed_said = true;
            said_at = clock.elapsed();
        }
        let t = clock.elapsed();
        if t >= limit {
            return format!("{} does not run yet after {}: the update helper goes on with or without this command. {status}", f.to, span(t.as_secs()));
        }
        if t.saturating_sub(said_at) >= Duration::from_secs(60) {
            say(&format!("Still under way after {}: the update helper makes it; this window may be closed.", span(t.as_secs())));
            said_at = t;
        }
        clock.sleep(Duration::from_secs(1));
    }
}

/// B47 mend 7 (F1): the words once the helper has ended a person's mark (`mark`), or None while it
/// stands: made, or returned from.
fn back_ended(state: &UpdateState, mark: &install::GoingBack) -> Option<String> {
    if state.going_back.as_ref() == Some(mark) {
        return None;
    }
    if mark.by_handover() {
        let not = state.back_not_made.as_ref().filter(|n| n.asked_at == mark.at);
        return Some(not.map_or_else(|| format!("The way back is made: {} serves, and nothing was stopped.", mark.to), |_| format!("The way back to {} was not made by a handover.", mark.to)));
    }
    Some(match state.return_live() {
        Some(r) if r.from == mark.to => returned_line(r),
        _ if state.current == mark.to && state.last_known_good == mark.to => format!("The way back is made: {} ran its watch through, and is the known good version.", mark.to),
        _ => "The way back's mark has ended. `lgr-server update status` says how it stands.".to_string(),
    })
}

/// B47 mend 7 (N4): the words once the helper has ended `update apply`'s attempt of `version` (from
/// `from`), or None while it stands.
fn apply_ended(state: &UpdateState, version: &str, from: &str) -> Option<String> {
    if state.attempting.as_ref().is_some_and(|a| a.version == version) {
        return None;
    }
    Some(if state.last_known_good == version {
        format!("{version} ran its watch through: it is the known good version.")
    } else if state.failed.iter().any(|f| f.version == version) {
        format!("{version} failed its watch: the update helper went back to {from}. `lgr-server update status` says why.")
    } else {
        "The attempt has ended. `lgr-server update status` says how it stands.".to_string()
    })
}

/// B47 mend 5 (F5): how a person starts the service by hand, on this platform.
const START_BY_HAND: &str = if cfg!(windows) { "`Start-Service LGRServer` in an administrator's PowerShell" } else if cfg!(target_os = "macos") { "`sudo launchctl bootstrap system /Library/LaunchDaemons/ai.lgrai.server.plist`, or `sudo launchctl kickstart system/ai.lgrai.server` where it is loaded" } else { "`sudo systemctl start lgr-server`" };

/// B47 mend 5 (F5): how a person starts the update helper by hand, on this platform.
const HELPER_BY_HAND: &str = if cfg!(windows) { "`Start-Service LGRServerUpdate` in an administrator's PowerShell" } else if cfg!(target_os = "macos") { "`sudo launchctl bootstrap system /Library/LaunchDaemons/ai.lgrai.server.update.plist`, or `sudo launchctl kickstart system/ai.lgrai.server.update` where it is loaded" } else { "`sudo systemctl start lgr-server-update`" };

/// #1414 (F1): the first release whose supervisor wakes the update helper for a mark
/// (`updates.rs#spawn_wake`: a person's way back since B47, `update apply`'s switch since #1414, both
/// before 0.1.17 was cut). A version before it leaves a mark to the helper's own run.
const MARK_WAKE_SINCE: &str = "0.1.17";

/// #1414 (F1): whether `version`'s supervisor wakes the helper for a mark ([`MARK_WAKE_SINCE`]), by its
/// release number alone; a version that cannot be read is taken as one that does not.
fn wakes_for_a_mark(version: &str) -> bool {
    let release = |v: &str| crate::version::parse(v).map(|v| (v.major, v.minor, v.patch));
    matches!((release(version), release(MARK_WAKE_SINCE)), (Some(v), Some(since)) if v >= since)
}

/// #1414 (F2): the exit of `update back` and `update apply` when their mark stands and no run of the
/// helper took it up yet: not an error (the mark is made, and the helper's next run makes it), and
/// nothing to follow. `update install-bundle` ends in 0 all the same (a package's script must not fail).
pub const NOT_TAKEN_UP: i32 = 3;

/// #1414 (F2): what came of starting the helper for a mark ([`handed_over`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandedOver {
    /// A run took the mark up, or holds its mark of a run past [`HAND_OVER_HOLD`]: a run that is not
    /// ending, which reads the update state again before it ends (`marked_meanwhile`).
    TakenUp,
    /// Started twice, and no run took the mark up: the first start merged into a run that was ending
    /// (systemd's oneshot, the SCM's STOP_PENDING), or no run came. Nothing makes it yet.
    NotTaken,
}

/// #1414 (F2): how long a start of the helper has to become a run that holds its mark of a run
/// (`hold_run`, after `begin`'s reload of systemd).
const HAND_OVER_GRACE: Duration = Duration::from_secs(15);

/// #1414 (F2): how long a run holds its mark after the start before it is taken as one that is not
/// ending: a run past its last look at the state ends within a second.
const HAND_OVER_HOLD: Duration = Duration::from_secs(10);

/// #1414 (F2): the helper started (`start`), then looked at once a second: a run holds its mark of a
/// run (`runs`, [`Lock::helper_runs`]) or the mark was taken up (`taken`). A run seen and then gone
/// (one that was ending), or none within [`HAND_OVER_GRACE`]: started once more and looked at again.
/// `Err` only when the first start is refused; a refused second start is [`HandedOver::NotTaken`].
fn handed_over(start: &mut dyn FnMut() -> Result<()>, runs: &mut dyn FnMut() -> bool, taken: &dyn Fn() -> bool, clock: &mut dyn Clock) -> Result<HandedOver> {
    for second in [false, true] {
        if let Err(e) = start() {
            if !second {
                return Err(e);
            }
            tracing::warn!(error = %format!("{e:#}"), "the update helper's second start was refused");
            return Ok(HandedOver::NotTaken);
        }
        let began = clock.elapsed();
        let mut seen = false;
        loop {
            if taken() {
                return Ok(HandedOver::TakenUp);
            }
            let held = runs();
            let t = clock.elapsed().saturating_sub(began);
            if held {
                seen = true;
                if t >= HAND_OVER_HOLD {
                    return Ok(HandedOver::TakenUp);
                }
            } else if seen || t >= HAND_OVER_GRACE {
                break;
            }
            clock.sleep(Duration::from_secs(1));
        }
        tracing::warn!(second, "no run of the update helper took the mark up after its start: a run that was ending, or none came");
    }
    Ok(HandedOver::NotTaken)
}

/// #1414 (F2, F3): what a person's command says when the helper did not take its mark up (`refused`:
/// its start refused, why; None: started twice, and no run took it up): `nothing`, what is not made
/// yet, and that nothing was stopped. What wakes the helper: the supervisor of the version that runs
/// (`runs`, None: the service does not run), when it is one that wakes for a mark; else only a person,
/// or the service's next start.
fn not_taken_word(nothing: &str, refused: Option<&anyhow::Error>, runs: Option<&str>) -> String {
    let why = match refused {
        Some(e) => format!("The update helper could not be started ({e:#})"),
        None => "The update helper was started twice, and no run of it took the mark up (the first start came as a run of it was ending)".to_string(),
    };
    let then = match runs {
        Some(v) if wakes_for_a_mark(v) => format!("{v}'s supervisor wakes it within a minute while it is marked. To start it at once: {HELPER_BY_HAND}."),
        Some(v) => format!("{v}'s supervisor does not wake it (only {MARK_WAKE_SINCE} and later do): start it by hand, {HELPER_BY_HAND}; the server's next start starts it too."),
        None => format!("The service does not run, so no supervisor wakes it: start it by hand, {HELPER_BY_HAND}; the server's next start starts it too."),
    };
    format!("{why}: {nothing} yet, and nothing was stopped. {then}")
}

/// B46: the state once `attempt` is confirmed, with `today` counted as the first day it ran on.
fn confirmed_today(state: &UpdateState, attempt: &Attempt, today: Option<time::Date>, now: i64) -> UpdateState {
    let mut next = install::confirmed(state, attempt);
    if let Some(today) = today {
        next.count_day(&attempt.version, today, now);
    }
    next
}

/// B46: the version whose API serves now ([`serving_version`]), and for how long, by the supervisor's
/// own account: what [`ran_clean`] reads (B46-W3).
#[derive(Debug, Clone, PartialEq, Eq)]
struct Serving {
    version: String,
    /// The supervisor's process.
    uptime_secs: u64,
    /// Its API, since it last began to serve.
    api_serving_secs: u64,
    /// The supervisor is another version's (`homeVersion`): the restart that follows the handover has not come.
    under: Option<String>,
}

/// B46: the version whose API serves now, by the supervisor's own account (`apiVersion`, B52, which a
/// handover makes another than its `homeVersion`; that one from a supervisor from before it), beside an
/// API that answers ok, with its seconds. None when nothing answers, or the API does not serve.
fn serving_version() -> Option<Serving> {
    serving_version_at(&crate::ipc::default_endpoint())
}

/// [`serving_version`], asked of the supervisor at `endpoint`.
fn serving_version_at(endpoint: &str) -> Option<Serving> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().ok()?;
    let status = status_at(&rt, endpoint)?;
    let h = health_from(&status)?;
    Some(Serving { version: status["apiVersion"].as_str().map(str::to_string).or(h.version)?, uptime_secs: h.uptime_secs, api_serving_secs: h.api_serving_secs?, under: status["homeVersion"].as_str().filter(|_| h.handed_over).map(str::to_string) })
}

/// B46: why [`try_update`] asks global for nothing now: the way back from the version known good is
/// open. An error when the state cannot be read, or is missing on a root with versions on disk.
fn held_back(root: &Root) -> Result<Option<String>> {
    Ok(UpdateState::load(root)?.way_back_open())
}

/// B47 mend 6 (F4): whether a start the helper owes after a stop of its own is recorded as refused
/// while nothing runs: the run takes its turn again, which starts it or waits to.
fn owes_a_start(root: &Root) -> bool {
    UpdateState::load(root).is_ok_and(|s| s.serving.is_some_and(|f| f.refused.is_some() && f.runs.is_empty()))
}

/// B47 mend 5 (F3): the end of this run (`until`, None: none) noted on the return that waits for a
/// restart while nothing runs, so the status says until when it is retried and what comes after.
fn note_retry_end(root: &Root, until: Option<i64>) {
    let noted = (|| -> Result<()> {
        let _lock = Lock::take(root, Duration::from_secs(300))?;
        let before = UpdateState::load(root)?;
        let mut state = before.clone();
        if let Some(at) = state.return_pending().map(|r| r.at) {
            state = state.return_waits(at, until);
        }
        // B47 mend 6 (F5): and on the start refused while nothing runs, whatever is watched.
        if let Some(r) = state.serving.as_mut().filter(|f| f.runs.is_empty()).and_then(|f| f.refused.as_mut()) {
            r.until = until;
        }
        if state != before {
            state.save(root)?;
        }
        Ok(())
    })();
    if let Err(e) = noted {
        tracing::warn!(error = %format!("{e:#}"), "the end of the run's retries could not be noted in the update state");
    }
}

/// B47 mend 4 (finding 2): after a return judged failed, its record ends when its version runs again.
/// B47 mend 5 (F1): runs again means a start AFTER the verdict, told by its supervisor's run
/// ([`World::supervisor`]) from the one judged ([`install::Returned::started_after_verdict`]): never
/// that supervisor, which runs on with its API restarted forever, and between crashes serves. Such a
/// start is watched by the full numbers (`watch`: five clean minutes, three crashes in ten): clean,
/// the record ends; failed, the verdict names it, and it is woken for no more. What the watch came to,
/// or None when there was no such start.
fn return_started_again(root: &Root, world: &dyn World, watch: &mut dyn FnMut(&str) -> Verdict, now: &dyn Fn() -> i64) -> Result<Option<Verdict>> {
    let (r, run) = {
        let _lock = Lock::take(root, Duration::from_secs(300))?;
        let state = UpdateState::load(root)?;
        let Some(r) = state.return_live().filter(|r| r.person_needed() && r.version == state.current).cloned() else { return Ok(None) };
        let Some(run) = world.supervisor() else { return Ok(None) };
        if !r.started_after_verdict(&run) {
            tracing::info!(version = %r.version, pid = run.pid, "the supervisor that runs is the one the return was judged under: the alarm stands");
            return Ok(None);
        }
        (r, run)
    };
    tracing::warn!(version = %r.version, pid = run.pid, "the version returned to was started again after its return was judged failed: watching it by the full numbers");
    let verdict = watch(&r.version);
    let _lock = Lock::take(root, Duration::from_secs(300))?;
    let state = UpdateState::load(root)?;
    if state.return_live().is_none_or(|l| l.at != r.at || !l.person_needed()) {
        return Ok(Some(verdict));
    }
    match &verdict {
        Verdict::Confirmed => {
            if let Some(next) = state.return_served(&r.version, now()) {
                next.save(root)?;
                helper_of_the_confirmed(root, &state, &next, world);
                tracing::info!(version = %r.version, "the version returned to, started again, ran clean through its watch: the alarm ends");
            }
        }
        Verdict::Failed(why) => {
            state.return_failed_again(r.at, why, now(), world.supervisor().or(Some(run))).save(root)?;
            tracing::error!(version = %r.version, reason = %why, "the version returned to, started again, did not run either: a person must still act at the machine");
        }
        Verdict::Wait | Verdict::LeftToTheSupervisor | Verdict::AwaitsRestart { .. } => {}
    }
    Ok(Some(verdict))
}

/// B46: count `today` as a day the confirmed version ran on, when its API is the one that serves
/// (`serving`), once a date, and settle it on the last day ([`install::SETTLE_DAYS`]). Under the
/// update lock. The supervisor wakes the helper for each date not yet counted (`updates.rs`).
fn count_today(root: &Root, serving: Option<&str>, today: Option<time::Date>, now: i64) -> Result<install::Counted> {
    let _lock = Lock::take(root, Duration::from_secs(300))?;
    let mut state = UpdateState::load(root)?;
    let version = state.last_known_good.clone();
    if state.attempting.is_some() || !matches!(state.way_back(&version), install::WayBack::Open { .. }) {
        return Ok(install::Counted::Nothing);
    }
    // B47 mend 6 (F3): no day counts while a return's record says a person must act: a version that
    // crash-loops serves between its crashes, and a day counted then would settle it and close the
    // way back.
    if let Some(r) = state.return_live().filter(|r| r.person_needed()) {
        tracing::warn!(%version, from = %r.from, "today is not counted as a day the version ran on: the way back and the return both failed, and a person must act");
        return Ok(install::Counted::Nothing);
    }
    if serving != Some(version.as_str()) {
        tracing::info!(%version, serving = serving.unwrap_or("nothing"), "today is not counted as a day the version ran on: its API does not serve now");
        return Ok(install::Counted::Nothing);
    }
    let Some(today) = today else {
        tracing::warn!(%version, "the machine's local date cannot be read: today is not counted");
        return Ok(install::Counted::Nothing);
    };
    let counted = state.count_day(&version, today, now);
    match &counted {
        install::Counted::Day(n) => {
            state.save(root)?;
            tracing::info!(%version, day = %today, counted = n, of = install::SETTLE_DAYS, "a day the confirmed version ran on is counted: the way back stays open");
        }
        install::Counted::Settled => {
            state.save(root)?;
            tracing::info!(%version, day = %today, "the last day is counted: the version is settled, its contract steps run and the way back to the version before is closed");
        }
        install::Counted::Nothing | install::Counted::Already(_) => {}
    }
    Ok(counted)
}

/// `update settle`: the way back from the version that runs ends now, on a person's word. Refused,
/// with the reason, while it is not confirmed (B46, the design's row 66), and in every case
/// [`settle_with`] names.
pub fn settle() -> Result<i32> {
    let root = Root::here().context("this lgr-server is not part of an installed server")?;
    let by = settled_by();
    let asked = Asked { serving: &serving_version, pointed: &|| pointer::service_version(&root), tuning: Tuning::load(&root), by: &by, patience: SETTLE_PATIENCE };
    println!("{}", settle_with(&root, install::now_secs(), &asked)?);
    Ok(0)
}

/// B46-W3: who settles, for the record and the log: `person:` and the OS user who runs the command
/// ([`invoking_user`]).
fn settled_by() -> String {
    format!("person:{}", invoking_user())
}

/// B46-W3: the OS user who runs this command. On Linux the real uid and its name (`USER`), or, when
/// root runs it through sudo, the user sudo names (`SUDO_USER`, `SUDO_UID`); on Windows the account
/// (`USERDOMAIN\USERNAME`).
fn invoking_user() -> String {
    let var = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    #[cfg(unix)]
    {
        // SAFETY: getuid(2) cannot fail.
        let uid = unsafe { libc::getuid() };
        user_of(Some(uid), var("USER").or_else(|| var("LOGNAME")).as_deref(), var("SUDO_USER").zip(var("SUDO_UID")).as_ref().map(|(u, id)| (u.as_str(), id.as_str())))
    }
    #[cfg(not(unix))]
    {
        let account = match (var("USERDOMAIN"), var("USERNAME")) {
            (Some(domain), Some(user)) => Some(format!("{domain}\\{user}")),
            (None, user) => user,
            (Some(_), None) => None,
        };
        user_of(None, account.as_deref(), None)
    }
}

/// [`invoking_user`] from what it read: the real uid (none on Windows), the user's name, and the
/// user and uid sudo ran it for, if it did.
fn user_of(uid: Option<u32>, name: Option<&str>, sudo: Option<(&str, &str)>) -> String {
    match (uid, sudo) {
        (Some(0), Some((user, id))) => format!("{user} (uid {id}, through sudo)"),
        (Some(uid), _) => format!("{} (uid {uid})", name.unwrap_or("?")),
        (None, _) => name.unwrap_or("an account that does not say its name").to_string(),
    }
}

/// B46-W3: how long `update settle` waits for another update's lock or a helper's run to end before
/// it refuses: the end of the run that confirmed a version (its last save, pointer and prune) and an
/// hourly count of a day take seconds, a watch takes minutes.
const SETTLE_PATIENCE: Duration = Duration::from_secs(30);

/// What `update settle` reads of the machine, and who asks: the version whose API serves and for
/// how long ([`serving_version`]), the version the service is pointed at (`pointer::service_version`,
/// read only for a state that is missing), the watch's numbers, `person:<user>` ([`settled_by`]), and
/// how long it waits for another update or a helper's run to end ([`SETTLE_PATIENCE`]).
struct Asked<'a> {
    serving: &'a dyn Fn() -> Option<Serving>,
    pointed: &'a dyn Fn() -> Option<String>,
    tuning: Tuning,
    by: &'a str,
    patience: Duration,
}

/// B46-W3: the update lock, once neither another update holds it nor a helper's run is in progress
/// ([`Lock::helper_run`]), within `patience`; refused, with which of the two, after it. The run's
/// mark is looked at without the lock held between looks: a run that needs the lock to end is let
/// end.
fn settle_lock(root: &Root, patience: Duration) -> Result<Lock> {
    let until = Instant::now() + patience;
    loop {
        // The scrutinee's lock, when it is not returned, is let go at the end of this statement.
        let why = match Lock::take_within(root, Duration::ZERO)? {
            Some(lock) if !Lock::helper_runs(root)? => return Ok(lock),
            Some(_) => "the update helper is running (a watch, a day counted or an update): nothing is settled; settle once it has ended (`lgr-server update status` says what is watched)",
            None => "another update is in progress (the update lock is held): nothing is settled; settle once it has ended",
        };
        if Instant::now() >= until {
            anyhow::bail!("{why}");
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// What `update settle` does, and what it says. Refused, with the reason, and nothing written:
/// - B46-W3: while another update holds the update lock, or a run of the helper is in progress
///   (`Lock::helper_run`, which its watch outside the update lock holds too), past `patience`
///   ([`settle_lock`]);
/// - while the version that runs is not confirmed (`UpdateState::settle`);
/// - B46-W3 N1: while the version whose API serves is not the state's `current`;
/// - on a missing state, in every case [`settle_missing`] names.
fn settle_with(root: &Root, now: i64, asked: &Asked) -> Result<String> {
    let _lock = settle_lock(root, asked.patience)?;
    let mut state = match UpdateState::load(root) {
        Ok(state) => state,
        Err(e) if UpdateState::is_missing(&e) => return settle_missing(root, now, asked),
        Err(e) => return Err(e),
    };
    if matches!(state.way_back(&state.current), install::WayBack::Open { .. }) {
        let serving = (asked.serving)().map(|s| s.version);
        if serving.as_deref() != Some(state.current.as_str()) {
            anyhow::bail!(
                "{} is not settled: the update state names it as the version that runs, and {} now: settle it once {} serves (`lgr-server status` says what runs)",
                state.current,
                serving.map(|s| format!("the API that serves is {s}'s")).unwrap_or_else(|| "no API serves".into()),
                state.current
            );
        }
    }
    match state.settle(now, asked.by) {
        Err(why) => anyhow::bail!("{why}"),
        Ok(install::Settle::Already) => Ok(format!("{} is settled already: the way back to the version before is closed.", state.current)),
        Ok(install::Settle::Now) => {
            state.save(root)?;
            tracing::info!(version = %state.current, by = %asked.by, "settled by a person: the way back to the version before is closed");
            Ok(format!(
                "Settled {}. The way back to {} is closed: the server runs the contract steps it held within seconds, raises the database's compatibility version, and a newer version installs at the next open gate.",
                state.current,
                if state.previous.is_empty() { "the version before" } else { &state.previous }
            ))
        }
    }
}

/// B46-W2 F2: `update settle` on a root whose state is missing: a person's word that the version that
/// serves is known good and settled, written as a new state, and logged with who said it. No watch
/// confirmed it, so the record says `unproven` (B46-W3). Refused, under the update lock and with no
/// helper run in progress ([`settle_with`]), while anything says a switch may be in flight or the
/// version has not proven itself: no API serves; the service's pointer cannot be read; it names
/// another version than the one that serves; that one serves under another's supervisor; it is not whole on disk; or it
/// has not run clean by the watch's own test ([`ran_clean`]: its supervisor and its API, each the
/// watch's clean seconds).
fn settle_missing(root: &Root, now: i64, asked: &Asked) -> Result<String> {
    let Some(s) = (asked.serving)() else {
        anyhow::bail!("the update state is missing, and no API serves now: start the service, and settle the version that serves once its API has served {} seconds", asked.tuning.clean_secs);
    };
    let v = s.version.clone();
    let Some(p) = (asked.pointed)() else {
        anyhow::bail!("the update state is missing, and the version the service is pointed at cannot be read: a switch may be in flight; not settled");
    };
    if p != v {
        anyhow::bail!("the update state is missing, and the service is pointed at {p} while {v} serves: a switch may be in flight; restart the service, and settle the version that serves after that");
    }
    if let Some(home) = &s.under {
        anyhow::bail!("the update state is missing, and {v} serves under the supervisor of {home}: the restart that follows its handover has not come, so nothing has shown that the whole of {v} runs; not settled, restart the service at a quiet moment, and settle it after that");
    }
    install::verify_home(&root.version_dir(&v)).with_context(|| format!("the update state is missing, and {v}, the version that serves, is not whole on disk: not settled"))?;
    if !ran_clean(&asked.tuning, s.uptime_secs, Some(s.api_serving_secs)) {
        anyhow::bail!(
            "the update state is missing, and {v} has not yet run clean as long as the watch asks ({} seconds): its supervisor has run {} and its API served {}; not settled, settle it once both have",
            asked.tuning.clean_secs,
            s.uptime_secs,
            s.api_serving_secs
        );
    }
    let state = UpdateState {
        current: v.clone(),
        last_known_good: v.clone(),
        confirmation: Some(install::Confirmation { version: v.clone(), at: now, days: vec![], settled_at: Some(now), settled_by: Some(asked.by.to_string()), unproven: true }),
        ..Default::default()
    };
    state.save(root)?;
    tracing::warn!(version = %v, by = %asked.by, uptime_secs = s.uptime_secs, api_serving_secs = s.api_serving_secs, "the update state was missing: written on a person's word, the version that serves known good and settled, with no proven confirmation");
    Ok(format!(
        "The update state was missing: written now, {v}, the version that serves, known good and settled on the word of {}, with no proven confirmation (no watch confirmed it: its API had served {} seconds clean). The server runs the contract steps it held within seconds, and a newer version installs at the next open gate.",
        asked.by, s.api_serving_secs
    ))
}

/// FR-20 P1-2: what the running server says its data is compatible with, over its control channel.
/// Nothing said when no server answers, or one from before the routine does.
///
/// ⚠ Like every answer of the supervisor's, it only decides WHETHER a bundle that verified is
/// switched to now, never what is installed: a wrong answer costs an attempt that goes back, or an
/// update that waits.
fn data_compatibility() -> crate::fcv::Data {
    let status = || {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().ok()?;
        let answer = rt
            .block_on(async { tokio::time::timeout(Duration::from_secs(3), crate::ipc::request(&crate::ipc::default_endpoint(), &crate::ipc::Request::Status)).await })
            .ok()?
            .ok()?;
        answer.status
    };
    status().map_or(crate::fcv::Data::NotSaid, |s| compatibility_from(&s))
}

/// The three answers, read strictly off a supervisor's status: it supervises no database (the
/// operator's own, and no bundle is judged against that one), a version, or nothing said.
fn compatibility_from(status: &serde_json::Value) -> crate::fcv::Data {
    let database = &status["database"];
    if database["state"] == crate::fcv::EXTERNAL {
        return crate::fcv::Data::NotSupervised;
    }
    database["compatibility"].as_str().map_or(crate::fcv::Data::NotSaid, crate::fcv::Data::said)
}

/// FR-20 P1-2: the plan, or a refusal in its place when the version's database would not open this
/// server's data (`fcv.rs`). Asked before a backup is taken and before the state is saved: what
/// follows a refused plan is what follows a refused downgrade, and the server stays on the version
/// it runs. The reason is recorded as the last attempt (#952), as a refusal: the status page shows
/// it whether or not that version is on offer (`updates::refused_of`). A package's install ends
/// with 0 after a refusal, which is why the status has to say it.
fn judged(root: &Root, state: &UpdateState, version: &str, plan: Plan, data: &dyn Fn() -> crate::fcv::Data) -> Plan {
    if !matches!(plan, Plan::Attempt { .. }) {
        return plan;
    }
    match crate::fcv::refusal(root, &state.current, version, data) {
        None => plan,
        Some(why) => {
            if let Err(e) = install::LastAttempt::refused(version, &why).save(root) {
                tracing::warn!(error = %format!("{e:#}"), "the refusal could not be recorded: the supervisor's status says nothing of it");
            }
            Plan::Refused(why)
        }
    }
}

/// What a package's install undoes if Windows Installer rolls it back: the state before, and the
/// version directory it made. `update/undo.json`, written by `install-bundle --undoable`, removed by
/// `update commit`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Undo {
    before: UpdateState,
    made: Option<String>,
}

fn undo_file(root: &Root) -> PathBuf {
    root.update().join("undo.json")
}

/// FR-20.12: a switch is watched by the update helper, which systemd starts. With no systemd (a
/// container) nothing would watch it or go back, and an image is updated by its tag anyway: what is
/// applied inside a container is gone with it.
fn a_switch_can_be_watched() -> Result<()> {
    #[cfg(target_os = "linux")]
    if !pointer::has_systemd() {
        anyhow::bail!("{}", unwatched(std::env::var("LGR_SERVER_IMAGE").ok().as_deref()));
    }
    Ok(())
}

/// What an operator reads when nothing could watch a switch.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
fn unwatched(image: Option<&str>) -> String {
    match image.filter(|i| !i.is_empty()) {
        Some(image) => format!(
            "this server runs from the image {image}, which is updated by its tag: take a backup (`lgr-server backup now`), then run {image}:<version> (the release's compose or k8s file names it). A version installed inside the container would run with nothing to watch it, and be gone with the container"
        ),
        None => "no systemd runs this machine, so nothing would watch a new version run, or go back if it does not: it is not switched to".to_string(),
    }
}

/// `update install-bundle`: install a bundle (the package's own by default) and switch to it as the
/// rules allow. What the MSI's action and the .deb's postinst run.
pub fn install_bundle(root: Option<PathBuf>, bundle: Option<PathBuf>, start: bool, undoable: bool) -> Result<i32> {
    // The postinst's own install (no --start) lays a version out in an image build too.
    if start {
        a_switch_can_be_watched()?;
    }
    let root = root.map(Root).or_else(Root::here).context("this lgr-server is not part of an installed server: name its --root")?;
    let bundle = bundle.unwrap_or_else(|| root.installer().join(install::PACKAGE_BUNDLE));
    install_package(&root, &bundle, &data_dir()?, start, undoable, &Live)
}

/// How long a version that is installed and not switched to stays on disk: until the helper next
/// runs, which removes every version the state does not keep (`prune`), within seconds after an
/// MSI, which starts the helper. Nothing to add for a version the state keeps.
fn on_disk_until(state: &UpdateState, version: &str) -> &'static str {
    if state.keep().iter().any(|k| k == version) {
        ""
    } else {
        " until the update helper next runs"
    }
}

/// What `update install-bundle` does: the bundle installed, the plan judged, and what follows it
/// (`package_steps`), all under the update lock. It waits for the lock ten minutes at most, which
/// the automatic update's decision or switch never takes: it lets the lock go for its backup
/// (#1069). `update apply` holds the lock through a backup of its own (`switch_by_hand`), which a
/// package installed meanwhile waits for. A released helper (0.1.15 and before) takes the automatic
/// update's backup before it takes the lock at all; only master builds between #1059 and #1069 held
/// the lock through that backup.
///
/// #1414 (F5): with `--start` it never stops the service either (`package_steps`): while the service
/// runs, the switch is handed to the helper as `update apply` hands it (marked, the helper started
/// outside the lock, which stops, points, restarts through `ensure_serving` and watches); with nothing
/// running it is pointed and started here through [`ensure_serving`], whose refusal the helper retries.
/// A console killed at any moment leaves the version before running, or the switch made.
fn install_package(root: &Root, bundle: &Path, data: &Path, start: bool, undoable: bool, world: &dyn World) -> Result<i32> {
    let lock = Lock::take(root, Duration::from_secs(600))?;
    let installed = install::install_bundle(root, bundle)?;
    let v = installed.version().to_string();
    // B46: the package's own version, alone on disk, is a first install; a state missing beside any
    // other is refused as one that cannot be read (`UpdateState::load`). B46-W3: whether it was just
    // unpacked (`New`) or found whole (`Already`): a first install cut after its rename and before
    // its state was saved is installed again by the same package.
    let state = UpdateState::load_for_install(root, Some(v.as_str()))?;
    if undoable {
        let undo = Undo { before: state.clone(), made: matches!(installed, install::Installed::New(_)).then(|| v.clone()) };
        std::fs::write(undo_file(root), serde_json::to_string_pretty(&undo)?)?;
    }
    let plan = judged(root, &state, &v, install::plan(&state, &v, current_is_whole(root, &state)), &|| world.data_compatibility());
    let mut next = install::apply(&state, &v, &plan, "package");
    match &plan {
        Plan::Refused(why) => println!("{v} is on disk{}, and the server stays on {}: {why}.", on_disk_until(&state, &v), state.current),
        Plan::First => println!("Installed {v}."),
        Plan::Same => println!("{v} is installed and current."),
        Plan::Attempt { from } => {
            println!("Installed {v}: the server runs it from its next start, and goes back to {from} if it fails.");
            // B47: the fourth line, said before the version runs.
            if let Some(word) = no_way_back_word(&v, &install::ReleaseLines::read(&root.version_dir(&v)).unwrap_or_default(), from) {
                println!("{word}");
            }
        }
    }
    // #1062: the helper that watches this switch is the last known good version's, and one from
    // before the fix confirms on the uptime of the process still running. A package restarts
    // nothing, so the operator is told to. Linux only: the MSI stops the service before this and
    // starts it after, so the version installed is the one that runs.
    if cfg!(target_os = "linux") && restart_advised(&plan, start, &state.last_known_good) {
        println!(
            "Restart the service now (sudo systemctl restart lgr-server): the update helper that watches this switch is {}'s, which cannot tell {v} from the version still running, and could mark {v} good before it has run.",
            state.last_known_good
        );
    }
    // What follows the plan, in order (`package_steps`): after a refusal, nothing.
    let running = start && world.running();
    let steps = package_steps(&plan, start, running, world.starts_unwatched());
    // B47 mend 7 (F3): the service pointed by the package, or its switch handed to the helper: what the
    // helper recorded of an earlier pointing (and start) is over, and is never said again; a start
    // made here records its own (`ensure_serving`).
    if steps.iter().any(|s| matches!(s, Step::PointService { .. } | Step::HandOver)) {
        next.serving = next.serving.and_then(install::ServingFault::decided_again);
    }
    let mut lock = Some(lock);
    let attempt = matches!(plan, Plan::Attempt { .. });
    for step in &steps {
        match *step {
            Step::Save => next.save(root)?,
            Step::PointService { first } => {
                world.point_service(root, &next.current, data, first)?;
                // After the service: what is written is recorded beside it. The MSI runs this command and never `service install`.
                world.active_hours(first);
            }
            Step::PointHelper => world.point_helper(root, &next.last_known_good)?,
            Step::Start => {
                let after = After { stopped: true, pointing: Some(Ok(())), restart_other: true, ..After::default() };
                if let Ensured::Waits { refused, .. } = ensure_serving(root, world, &after, &install::now_secs)? {
                    println!("The service's start was refused ({refused}): the update helper starts it again, 16 minutes apart at most. To start it by hand: {START_BY_HAND}.");
                }
            }
            // #1414 (F5): outside the update lock, which the helper's run takes.
            Step::HandOver => {
                drop(lock.take());
                let marked = UpdateState::load(root).ok();
                // Nothing to take up but an attempt; one the helper switches to is taken up once it
                // changed the state or pointed the service, one started here only by a run.
                let taken = || !attempt || (running && (UpdateState::load(root).ok() != marked || world.service_version(root).as_deref() == Some(v.as_str())));
                let handed = world.hand_over(root, &taken);
                let runs = world.running().then(|| world.answering().unwrap_or_else(|| next.current.clone()));
                let nothing = if running { "nothing makes the switch" } else { "nothing watches the switch" };
                match handed {
                    Ok(HandedOver::TakenUp) if running && attempt => println!(
                        "The update helper switches to {v} now, as a service of its own: it waits for what is in flight, stops the service, points it at {v}, restarts it and watches it. Nothing depends on this window."
                    ),
                    Ok(HandedOver::TakenUp) => {}
                    Ok(HandedOver::NotTaken) => println!("{}", not_taken_word(nothing, None, runs.as_deref())),
                    Err(e) => println!("{}", not_taken_word(nothing, Some(&e), runs.as_deref())),
                }
            }
        }
    }
    // ⚠ 0 after a refusal too, on purpose. The package IS installed: its version is on disk until
    // the helper next runs, and only the switch was refused. A maintainer script that fails leaves
    // dpkg half-configured, and a failing action rolls a whole MSI back, for a version that is
    // merely not switched to. The release's install test runs its refused step under `set -e` as
    // well. `update apply` and the automatic update, which are asked to switch and nothing else, end
    // in an error instead.
    Ok(0)
}

/// #1062: whether a package's install tells the operator to restart now. Only for an attempt it does
/// not restart into itself, watched by a helper (the last known good version's) older than the fix.
/// Compared on the release number alone ([`WATCHES_ONLY_ITS_VERSION`] says what that assumes): a
/// prerelease or build suffix is not read.
fn restart_advised(plan: &Plan, start: bool, last_known_good: &str) -> bool {
    let release = |v: &str| crate::version::parse(v).map(|v| (v.major, v.minor, v.patch));
    let older = matches!((release(last_known_good), release(WATCHES_ONLY_ITS_VERSION)), (Some(lkg), Some(fixed)) if lkg < fixed);
    matches!(plan, Plan::Attempt { .. }) && !start && older
}

/// One thing `update install-bundle` does to the machine once its plan is known.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    /// The state, saved: an attempt is marked before the pointer moves.
    Save,
    PointService { first: bool },
    PointHelper,
    /// #1414 (F5): with nothing running, the service started on what it names, through
    /// [`ensure_serving`], whose refusal is recorded for the helper to retry.
    Start,
    /// #1414 (F5): the helper started, outside the update lock, and seen to take up what is marked
    /// ([`World::hand_over`]). While the service runs it makes the switch itself (`reconcile`: the
    /// wait for what is in flight, the stop, #590's pointing, the restart) and watches it.
    HandOver,
}

/// What `update install-bundle` does once its plan is known, in order.
///
/// ⚠ After a refusal, nothing, whatever refused it (a downgrade, a version that failed before, a
/// database that would not open this server's data), and with `--start` too. The state is not
/// saved, no pointer is written, and the server is neither stopped, restarted nor started.
/// - The pointers are not written again, because a package's upgrade does not touch them: it
///   replaces `installer/` (and on Linux the units, which name the `current` and `lkg` links). The
///   services' configuration on Windows and the two links on Linux are not the package's files, so
///   they name what they named. Written again under a running server, the service's would also add
///   a second firewall rule on Windows (`pointer::rule_change`). Pointers that are apart from the
///   state are the helper's to bring together (`reconcile`), at its every start.
/// - `--start` asks to restart the service on the version just installed, and after a refusal
///   there is none to restart on. The release's install test passes it only with a version it
///   switches to, and installs its refused one (the version that failed) without it: nothing needs
///   a refusal to start or stop anything, so it does neither.
/// - #1414 (F5): `--start` while the service runs (`running`) hands the switch to the helper, as
///   `update apply` does: the state saved and the helper pointed, never a stop here. The command's
///   own stop waited up to `pointer::HELPER_STOP_WAIT` on Windows, and a console killed in it left
///   nothing running and nothing to start it. With nothing running (a first install too) there is no
///   stop to wait for: pointed and started here ([`Step::Start`]), then the helper.
/// - macOS (`unwatched`, [`World::starts_unwatched`]): the helper is started without `--start` too, after
///   the pointer moved, and waits for the version's start ([`wait_for_its_start`]).
fn package_steps(plan: &Plan, start: bool, running: bool, unwatched: bool) -> Vec<Step> {
    if matches!(plan, Plan::Refused(_)) {
        return Vec::new();
    }
    if start && running && *plan != Plan::First {
        return vec![Step::Save, Step::PointHelper, Step::HandOver];
    }
    let mut steps = vec![Step::Save, Step::PointService { first: *plan == Plan::First }, Step::PointHelper];
    if start {
        steps.extend([Step::Start, Step::HandOver]);
    } else if unwatched && matches!(plan, Plan::Attempt { .. }) {
        steps.push(Step::HandOver);
    }
    steps
}

/// What a person says beside `update apply`.
#[derive(Debug, Clone, Copy, Default)]
pub struct ByHand {
    /// No backup is taken first.
    pub no_backup: bool,
    /// FR-20.150: a backup that is at work is not waited for.
    pub no_wait: bool,
}

/// FR-20.150: how long `update apply` waits for a backup that is at work, and how often it looks.
const A_BACKUP_MAY_TAKE: Duration = Duration::from_secs(30 * 60);
const LOOKS_EVERY: Duration = Duration::from_secs(5);
/// #1883: how many looks in a row a server that runs may leave without an answer.
const SILENT_LOOKS: u32 = 6;

/// FR-20.150: a restart cuts a backup, a restore and an upload, so a person who asks for one is told what is at work, and it is waited
/// for, or not where the person said so (`no_wait`). One that hangs is not waited for, by the gate's measure by day. ⚠ Only before a
/// switch to a new version: nothing that puts a version back asks it.
fn wait_for_the_backups(world: &dyn World, no_wait: bool, say: &mut dyn FnMut(String)) -> Result<()> {
    let (mut waited, mut said, mut silent) = (Duration::ZERO, false, 0);
    loop {
        let Some(at_work) = world.backups_at_work() else {
            // No answer is no "no backup". A server that does not run has none.
            if !world.running() {
                return Ok(());
            }
            silent += 1;
            if no_wait || silent >= SILENT_LOOKS {
                say("The server does not say whether a backup or a restore is at work. The update goes on: the restart cuts one that is.".into());
                return Ok(());
            }
            world.pause(LOOKS_EVERY);
            waited += LOOKS_EVERY;
            continue;
        };
        silent = 0;
        let (hang, run): (Vec<u64>, Vec<u64>) = at_work.into_iter().partition(|secs| crate::night_restart::held_a_window(*secs, 0));
        if let (Some(secs), false) = (hang.iter().max(), said) {
            say(format!("A backup has been running for {}: it hangs, and is not waited for. The restart ends it.", roughly(*secs)));
        }
        let Some(secs) = run.iter().max() else { return Ok(()) };
        let running = roughly(*secs);
        if no_wait {
            say(format!("A backup or a restore has been running for {running}. It is not waited for (--no-wait): the restart cuts it."));
            return Ok(());
        }
        if waited >= A_BACKUP_MAY_TAKE {
            anyhow::bail!("not switched: a backup or a restore is still running after {} of waiting. Nothing was changed: ask again once it has ended, or with --no-wait, which cuts it", roughly(A_BACKUP_MAY_TAKE.as_secs()));
        }
        if !said {
            say(format!("A backup or a restore has been running for {running}. The update waits until it has ended, {} at most. Not to wait: stop this command (Ctrl-C; nothing was changed) and give it --no-wait, which cuts the backup.", roughly(A_BACKUP_MAY_TAKE.as_secs())));
        }
        said = true;
        world.pause(LOOKS_EVERY);
        waited += LOOKS_EVERY;
    }
}

/// `update apply`: an update brought by hand (an air-gapped master, FR-20.20), with both of its
/// signatures: copied into `update/staging/` first, so what is checked is what is unpacked, checked
/// against the keys this binary carries (and a TEST build's named ones), installed, and switched to
/// now, watched like any other.
pub fn apply(bundle: PathBuf, sig: PathBuf, asc: Option<PathBuf>, asked: ByHand) -> Result<i32> {
    a_switch_can_be_watched()?;
    let root = Root::here().context("this lgr-server is not part of an installed server")?;
    let data = data_dir()?;
    let signature = std::fs::read_to_string(&sig).with_context(|| format!("reading {}", sig.display()))?;
    #[cfg(unix)]
    let asc = std::fs::read_to_string(asc.as_ref().context("an update of a Linux or a Mac needs its .asc (--asc)")?).context("reading the .asc")?;
    #[cfg(windows)]
    let (_, asc) = (asc, String::new());
    // #1414 (W2): let go by `switch_by_hand` once the attempt is saved, before the helper is started.
    let mut lock = Some(Lock::take(&root, Duration::from_secs(600))?);
    let staging = root.staging();
    install::remove_tree(&staging)?;
    // #1799: before anything is copied, as the automatic update asks before it downloads.
    if !asked.no_backup {
        let size = std::fs::metadata(&bundle).with_context(|| format!("reading {}", bundle.display()))?.len();
        room_here(&tokio::runtime::Builder::new_current_thread().enable_all().build()?, &root, size)?;
    }
    std::fs::create_dir_all(&staging)?;
    let name = bundle.file_name().context("the bundle has no file name")?;
    let copy = staging.join(name);
    std::fs::copy(&bundle, &copy).with_context(|| format!("copying {}", bundle.display()))?;
    let mut version = None;
    let result = (|| -> Result<i32> {
        let keys = crate::signatures::UpdateKeys::for_root(&root);
        let installed = crate::signatures::verified(&copy, &signature, &asc, &keys)?.install(&root)?;
        version = Some(installed.version().to_string());
        // Installed: the copy is needed no more, and is removed while the lock is held.
        let _ = install::remove_tree(&staging);
        switch_by_hand(&root, installed.version(), &data, asked, &Live, &mut lock)
    })();
    // Only under the lock: let go, the staging folder is the helper's (an automatic update's download).
    if lock.is_some() {
        let _ = install::remove_tree(&staging);
    }
    drop(lock);
    // B47 mend 7 (N4): the helper makes the switch marked; this command only follows it, read only.
    if let (Ok(0), Some(v)) = (&result, version) {
        if let Some(a) = UpdateState::load(&root).ok().and_then(|s| s.attempting).filter(|a| a.version == v && a.by == "operator") {
            let ended = |s: &UpdateState| apply_ended(s, &a.version, &a.from);
            let followed = Followed { to: &a.version, from: &a.from, ended: &ended };
            let last = follow(&followed, &mut || seen_here(&root), &mut Wall(Instant::now()), FOLLOW_LIMIT, &mut |line| println!("{line}"));
            println!("{last}");
        }
    }
    result
}

/// `update apply`'s switch to `version`, which is installed and verified, under the lock `apply`
/// holds: planned, judged (`judged`), backed up, and then the state and the helper started, which
/// makes the switch.
///
/// B47 mend 7 (N4, as `update back`, F1): the person's command never stops the service. Its stop on
/// Windows waits up to [`pointer::HELPER_STOP_WAIT`], and a console that died in it left nothing
/// running and nothing to start it. The attempt is marked, and the helper, a service of its own,
/// makes the switch as it makes any attempt marked and not made (`reconcile`: the wait for what is
/// in flight, the stop, the pointers, the restart through [`ensure_serving`]), then watches it.
/// Killed between the mark and the helper's start (an instant), or with that start refused, nothing
/// was stopped: the version before runs on, and the attempt is taken up by the helper's next run.
/// #1414 (F2): the version before's supervisor (0.1.17 and later) wakes it a minute apart while the
/// service still names the version before (`updates.rs#apply_wake_due`): the switch not yet made. Never
/// once the service names the attempt's version: a restart lost then would take `restart_lost`'s
/// backup at every wake. The helper's start is checked ([`World::hand_over`]), started once more if no
/// run took the mark up, and said truthfully if none did. With nothing running there is no stop to
/// wait for: the service is pointed and started here, through [`ensure_serving`], whose refusal the
/// helper retries.
///
/// ⚠ A refused version is an error, and nothing is asked of the machine: no backup is taken, the
/// state is not saved, no pointer is written and nothing is stopped or started.
///
/// ⚠ Unlike the automatic update (#1069), `update apply` holds the lock through its backup, as it
/// did before the routine: let go, it would let the helper's next run remove the version it has
/// just installed and not yet switched to (`prune`). It is an operator's command, and a package
/// installed by hand during it waits for it.
///
/// #1414 (W2): `lock` (the one `apply` holds; None in a test that holds none) is let go once the
/// attempt is saved (it names the version installed, which `prune` then keeps) and, with nothing
/// running, the service is started, BEFORE the helper is started, as `update back` lets its own go:
/// the helper's run takes the lock at its first turn, so held through the hand-over the run could
/// change nothing, and "taken up" rested on its mark of a run alone. Let go, the run takes the
/// attempt up at once, and the hand-over sees the state it changed or the service it pointed.
fn switch_by_hand(root: &Root, version: &str, data: &Path, asked: ByHand, world: &dyn World, lock: &mut Option<Lock>) -> Result<i32> {
    let state = UpdateState::load(root)?;
    let plan = judged(root, &state, version, install::plan(&state, version, current_is_whole(root, &state)), &|| world.data_compatibility());
    let Plan::Attempt { from } = &plan else {
        if let Plan::Refused(why) = &plan {
            anyhow::bail!("{version} is on disk{}, and not switched to: {why}", on_disk_until(&state, version));
        }
        println!("{version} is installed already, and current.");
        return Ok(0);
    };
    // B47 (FR-20.126, row 30): the fifth line, judged as the gate judges it, which `update apply` does
    // not ask. Before the backup and the state: a refusal changes nothing.
    // B47 mend (N2): a HOME.json that cannot be read refuses, naming the file: its lines are unknown.
    let lines = install::ReleaseLines::read(&root.version_dir(version)).map_err(|e| anyhow::anyhow!("{version} is on disk{}, and not switched to: {e:#}, so the desktop app it needs is not known", on_disk_until(&state, version)))?;
    match desktop_judged(version, &lines, &|| world.tills()) {
        Desktops::Refused(why) => anyhow::bail!("{version} is on disk{}, and not switched to: {why}", on_disk_until(&state, version)),
        Desktops::Unasked(word) => println!("{word}"),
        Desktops::Fine => {}
    }
    // B47: the fourth line: said before it installs, and never a refusal (a master that skipped a
    // release would be stranded).
    if let Some(word) = no_way_back_word(version, &lines, from) {
        println!("{word}");
    }
    // FR-20.150: under the lock, as the backup below.
    let wait = |no_wait: bool| wait_for_the_backups(world, no_wait, &mut |line| println!("{line}")).inspect_err(|_| prune(root, &state));
    wait(asked.no_wait)?;
    // A backup first (FR-20.20), unless the operator says there is no server running to take it.
    if asked.no_backup {
        println!("No backup is taken first (--no-backup).");
    } else {
        // #1799: with no backup the version is not kept on the disk either.
        world.backup().inspect_err(|_| prune(root, &state)).context("not switched: no backup was taken first (a server that is not running needs --no-backup)")?;
        // And one that began meanwhile: the night's.
        wait(asked.no_wait)?;
    }
    let mut next = install::apply(&state, version, &plan, "operator");
    // B47 mend 7 (F3): what was recorded of the pointing at the version before is over with this switch.
    next.serving = next.serving.and_then(install::ServingFault::decided_again);
    next.save(root)?;
    let running = world.running();
    let said = if running {
        format!(
            "Switched to {version} in the update state. The update helper makes it now, as a service of its own: it waits for what is in flight, stops the service, points it at {version}, restarts it and watches it, and goes back to {from} by itself if it does not run.\n\
             Nothing depends on this window from here on: closing it, Ctrl-C or a dropped session changes nothing. `lgr-server update status` says how it stands."
        )
    } else {
        // Nothing runs: no stop to wait for, so nothing a person's console can cut.
        let pointed = point_twice(root, world, &next.current, data);
        if let Err(e) = world.point_helper(root, &next.last_known_good) {
            tracing::warn!(version = %next.last_known_good, error = %format!("{e:#}"), "the helper could not be pointed at the version known good: pointed again by its next run");
        }
        let after = After { stopped: true, pointing: Some(pointed.as_ref().map(|_| ()).map_err(|e| format!("{e:#}"))), restart_other: true, ..After::default() };
        match ensure_serving(root, world, &after, &install::now_secs)? {
            Ensured::Serves { .. } => format!("Switched to {version}: the service starts on it. The update helper watches it run, and goes back to {from} if it does not."),
            Ensured::Waits { refused, .. } => format!("Switched to {version} in the update state, and the service's start was refused ({refused}): the update helper starts it again, 16 minutes apart at most, then watches it. To start it by hand: {START_BY_HAND}."),
            Ensured::Other { runs, .. } => format!("Switched to {version} in the update state; the service could not be pointed at it ({}), and starts on {runs}. The update helper points it again and restarts it once it may.", pointed.err().map_or_else(|| "it names another version".to_string(), |e| format!("{e:#}"))),
        }
    };
    // #1414 (F2): taken up when the helper changed the state, or pointed the service at `version`;
    // with nothing running the command pointed it itself, so only a run of the helper counts.
    // #1414 (W2): the state as marked, read under the update lock; the hand-over outside it, which the
    // helper's run takes.
    let marked = UpdateState::load(root).ok();
    drop(lock.take());
    let taken = || running && (UpdateState::load(root).ok() != marked || world.service_version(root).as_deref() == Some(version));
    let runs = world.running().then(|| world.answering().unwrap_or_else(|| if running { from.clone() } else { version.to_string() }));
    let what = if running { "nothing makes the switch" } else { "nothing watches the switch" };
    let (said, code) = match world.hand_over(root, &taken) {
        Ok(HandedOver::TakenUp) => (said, 0),
        Ok(HandedOver::NotTaken) => (format!("{said}\n{}", not_taken_word(what, None, runs.as_deref())), NOT_TAKEN_UP),
        Err(e) => (format!("{said}\n{}", not_taken_word(what, Some(&e), runs.as_deref())), NOT_TAKEN_UP),
    };
    println!("{said}");
    Ok(code)
}

/// B47: what `update apply` makes of the fifth line ([`desktop_judged`]).
#[derive(Debug, Clone, PartialEq, Eq)]
enum Desktops {
    /// No line, or no till below it.
    Fine,
    /// A till runs below it: refused, the till named.
    Refused(String),
    /// The API could not be asked: said, and switched all the same, since a shop with no server cannot
    /// wait.
    Unasked(String),
}

/// B47 (FR-20.126, row 30): `update apply`'s judgement of the release's fifth line, the oldest desktop
/// app it needs, against the tills registered to the server and not revoked (`tills`, asked only when
/// the release has the line; None: the API gave no answer).
fn desktop_judged(version: &str, lines: &install::ReleaseLines, tills: &dyn Fn() -> Option<Vec<crate::updates::Till>>) -> Desktops {
    let Some(need) = lines.oldest_desktop.as_deref() else { return Desktops::Fine };
    match tills() {
        None => Desktops::Unasked(format!(
            "The server's API could not be asked which desktop app each till runs: {version} needs desktop app {need} or newer, and is switched to all the same. A till below it may not sell until its desktop app is updated."
        )),
        Some(tills) => {
            let below = crate::updates::tills_below(&tills, need);
            if below.is_empty() {
                Desktops::Fine
            } else {
                Desktops::Refused(format!(
                    "it needs desktop app {need} or newer, and {} run(s) older: update the desktop app there, or revoke a till that is gone, then apply it again",
                    crate::updates::named(&below)
                ))
            }
        }
    }
}

/// B47 (FR-20.126): the update's line before it installs, from the release's fourth line: where the
/// version it comes `from` is older than the oldest version that reads what it writes, it cannot be
/// gone back from by a person once it serves. Never a refusal.
fn no_way_back_word(version: &str, lines: &install::ReleaseLines, from: &str) -> Option<String> {
    let oldest = lines.reads_back.as_deref()?;
    crate::version::is_upgrade(from, oldest).then(|| {
        format!("{version} cannot be gone back from once it serves: it writes what versions older than {oldest} cannot read, and this server comes from {from}. Only the watch's own way back, if {version} fails it, goes back to {from}.")
    })
}

/// `update undo`: Windows Installer is rolling the package back. The state and the pointers go back
/// to what they were, the version it made goes, and a first install leaves nothing behind it.
pub fn undo() -> Result<i32> {
    let root = Root::here().context("this lgr-server is not part of an installed server")?;
    let _lock = Lock::take(&root, Duration::from_secs(600))?;
    undo_package(&root, &Live)
}

/// What `update undo` does under its lock, from `update/undo.json`; nothing when there is none.
///
/// ⚠ Never judged against the data (`fcv.rs`): it goes back to the state the package's install
/// found, which is the version whose database ran on this data until then.
fn undo_package(root: &Root, world: &dyn World) -> Result<i32> {
    let Ok(text) = std::fs::read_to_string(undo_file(root)) else { return Ok(0) };
    let undo: Undo = serde_json::from_str(&text)?;
    if undo.before.current.is_empty() {
        world.unregister()?;
    } else {
        undo.before.save(root)?;
        world.point_service(root, &undo.before.current, &data_dir()?, false)?;
        world.point_helper(root, &undo.before.last_known_good)?;
    }
    if let Some(v) = undo.made.filter(|v| *v != undo.before.current && *v != undo.before.last_known_good) {
        install::remove_tree(&root.version_dir(&v))?;
    }
    if undo.before.current.is_empty() {
        let _ = install::remove_tree(&root.update());
        let _ = install::remove_tree(&root.versions());
    } else {
        let _ = std::fs::remove_file(undo_file(root));
    }
    Ok(0)
}

/// `update commit`: the package's install is final, so nothing is left to undo.
pub fn commit() -> Result<i32> {
    if let Some(root) = Root::here() {
        let _ = std::fs::remove_file(undo_file(&root));
    }
    Ok(0)
}

/// `update status`: the state, and where the pointers really are.
pub fn status(json: bool) -> Result<i32> {
    let root = Root::here().context("this lgr-server is not part of an installed server")?;
    let state = UpdateState::load(&root)?;
    let service = pointer::service_version(&root);
    if json {
        let mut v = serde_json::to_value(&state)?;
        v["serviceRuns"] = service.into();
        v["installed"] = root.installed().into();
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(0);
    }
    println!("current        {}", state.current);
    println!("known good     {}", state.last_known_good);
    if !state.previous.is_empty() {
        println!("previous       {}", state.previous);
    }
    if let Some(a) = &state.attempting {
        println!("attempt        {} (watched once the service runs it; goes back to {} if it fails)", a.version, a.from);
    }
    if let Some(line) = follows::line(&state, &Live.says()) {
        println!("last step      {line}");
    }
    for f in &state.failed {
        println!("failed         {} ({})", f.version, f.reason);
    }
    if let Some(p) = &state.preparing {
        println!("prepared       {}", prepared_line(p));
    }
    // B46: whether the way back from the version known good is still open.
    if let Some(line) = settled_line(&state) {
        println!("settled        {line}");
    }
    // B47: a way back a person asked, the return, said loudly, and what `update back` would do now.
    if let Some(m) = &state.going_back {
        println!("going back     {}", going_back_line(m));
    }
    // B47 mend 3 (F-F, row 73): the return's own verdict; both failed, said so, and that a person must act.
    // B47 mend 4 (finding 2): only a record that has not ended (a later version confirmed, or the
    // version returned to serving again after a failed verdict, ends it).
    if let Some(r) = state.return_live() {
        println!("{}", returned_line(r));
    }
    // B47 mend 6: what a stop of the helper's own left, loudly: a pointing that failed, a start or a
    // restart refused, and what runs meanwhile. B47 mend 7 (F3): by what the service names now.
    for line in state.serving.as_ref().map(|f| f.said_at(&state.current, service.as_deref(), START_BY_HAND)).unwrap_or_default() {
        println!("{line}");
    }
    if state.ways_back > 0 {
        println!("ways back       {}", state.ways_back);
    }
    // B47: after a way back, what the version that runs may read in its own older meaning.
    if !state.failed.is_empty() {
        if let Some(api) = api_status() {
            for line in crate::updates::misread_lines(&api) {
                println!("may misread    {line}");
            }
        }
    }
    println!("update back    {}", back_line(&root, &state, &Live));
    println!("pointed at     {} (what the service starts; `lgr-server status` says what runs)", service.as_deref().unwrap_or("?"));
    println!("on disk        {}", root.installed().join(", "));
    Ok(0)
}

/// FR-20.137: `update status`'s line for the version being prepared.
fn prepared_line(p: &install::Preparing) -> String {
    match (p.handover, p.why.as_str()) {
        (true, "") => format!("{}, by a handover: the tills sell on", p.version),
        (true, why) => format!("{}, by a handover: the tills sell on ({} of {HANDOVER_TRIES} tries failed, the last: {why})", p.version, p.tries),
        (false, why) => format!("{}, by a restart, with the tills closed ({why})", p.version),
    }
}

/// B47: `update status`'s line for a way back under way.
fn going_back_line(m: &install::GoingBack) -> String {
    let then = if m.by_handover() {
        format!("the helper makes it by a handover, with nothing stopped; {} serves on if it is not made", m.left)
    } else {
        format!("the helper watches {}, and returns to {} if it does not run", m.to, m.left)
    };
    format!("from {} to {}, asked by {} ({}): {then}", m.left, m.to, m.by, m.reason)
}

/// B47 mend 3 (F-F): `update status`'s line for the return: being made, made, or failed too.
fn returned_line(r: &install::Returned) -> String {
    if r.person_needed() {
        format!("WAY BACK AND RETURN FAILED  {}", r.said())
    } else {
        format!("WAY BACK FAILED  {}", r.said())
    }
}

/// B47: what `update back` would do now: the version it goes to, or why there is none.
///
/// FR-20.140: by a handover only as long as the command itself would ([`handed_back_from`]): not after the restart that follows.
fn back_line(root: &Root, state: &UpdateState, world: &dyn World) -> String {
    if let Some(a) = handed_back_from(state, world) {
        let not = state.back_not_made.as_ref().map(|n| format!(" ({})", not_made_word(n, &a.version))).unwrap_or_default();
        return match install::ReleaseLines::read(&root.version_dir(&a.version)).map(|l| l.back_refused(&a.version, &a.from)) {
            Err(e) => format!("refused: {e:#}"),
            Ok(Some(why)) => format!("refused: {why}"),
            Ok(None) => format!("to {}, by a handover until the restart that follows (`lgr-server update back`){not}", a.from),
        };
    }
    match state.back_to() {
        Err(why) => format!("no: {why}"),
        // B47 mend (N2): a HOME.json that cannot be read refuses, naming the file.
        Ok(to) => match install::ReleaseLines::read(&root.version_dir(&state.current)).map(|l| l.back_refused(&state.current, &to)) {
            Err(e) => format!("refused: {e:#}"),
            Ok(Some(why)) => format!("refused: {why}"),
            Ok(None) => format!("to {to}, by a restart (`lgr-server update back`)"),
        },
    }
}

/// B46: what `update status` says of the way back from the version known good: settled, by whom and
/// whether unproven (B46-W3), or the days counted and what ends it sooner. None while it is not
/// confirmed.
fn settled_line(state: &UpdateState) -> Option<String> {
    let c = state.confirmation.as_ref().filter(|c| c.version == state.last_known_good);
    match state.way_back(&state.last_known_good) {
        install::WayBack::Settled => Some(match c {
            Some(c) if c.unproven => format!(
                "yes, unproven: settled from a missing state by {}, with no watch that confirmed it",
                c.settled_by.as_deref().unwrap_or("a person")
            ),
            Some(install::Confirmation { settled_by: Some(by), .. }) => format!("yes ({by})"),
            _ => "yes".to_string(),
        }),
        install::WayBack::Open { days } => Some(format!(
            "no: {} of {} days counted (`lgr-server update settle` ends it sooner, while this version serves and no update runs)",
            days.len(),
            install::SETTLE_DAYS
        )),
        install::WayBack::NotConfirmed(_) => None,
    }
}

/// The helper's log: in `update/`, never in the data directory.
fn log_to(root: &Root) {
    crate::init_logging(Some((&root.update().join("helper.log"), crate::logs::Limits::default())));
}

/// `update-helper`: what the OS starts.
pub fn entry() -> Result<i32> {
    let root = Root::here().context("the helper runs from an installed server's versions/")?;
    #[cfg(windows)]
    {
        windows::run(root)
    }
    #[cfg(not(windows))]
    {
        log_to(&root);
        run(&root)?;
        // launchd starts the helper again while its mark is there, whatever the run ended with; systemd
        // only after an abnormal end. A run that ended well takes the mark away; the next one sets it.
        #[cfg(target_os = "macos")]
        pointer::keep_helper_restart(false)?;
        Ok(0)
    }
}

/// #1414 (W2): the exit code the helper's Windows service reports to the SCM when its run ends (`ran`,
/// None when it had no root to run on): 0 when it ended well, and 0 too whenever a stop was asked of
/// it (`stop_asked`: a person's `Stop-Service`, the MSI's, the machine's shutdown), whatever the run
/// then returned; 1 otherwise. The SCM's failure actions (`pointer::keep_helper_restart`, with the
/// non-crash flag on) restart a service that reports STOPPED with an error, so an error after a stop
/// (a lock wait that ran out, a save that failed as the run ended) must never read as one: a person's
/// stop is never followed by a restart, as `systemctl stop` never is under `Restart=on-failure`.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn service_exit(ran: Option<&Result<()>>, stop_asked: bool) -> u32 {
    match ran {
        Some(Ok(())) => 0,
        _ if stop_asked => 0,
        _ => 1,
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::ffi::OsString;
    use windows_service::service::{ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus, ServiceType};
    use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
    use windows_service::{define_windows_service, service_dispatcher};

    static ROOT: std::sync::OnceLock<Root> = std::sync::OnceLock::new();

    define_windows_service!(ffi_helper_main, helper_main);

    pub fn run(root: Root) -> Result<i32> {
        log_to(&root);
        let _ = ROOT.set(root.clone());
        match service_dispatcher::start(pointer::HELPER, ffi_helper_main) {
            Ok(()) => Ok(0),
            // ERROR_FAILED_SERVICE_CONTROLLER_CONNECT: run by a person, not the SCM.
            Err(windows_service::Error::Winapi(e)) if e.raw_os_error() == Some(1063) => {
                super::run(&root)?;
                Ok(0)
            }
            Err(e) => Err(e.into()),
        }
    }

    fn helper_main(_args: Vec<OsString>) {
        let handle = match service_control_handler::register(pointer::HELPER, |event| match event {
            ServiceControl::Stop | ServiceControl::Shutdown => {
                STOP.store(true, Ordering::SeqCst);
                ServiceControlHandlerResult::NoError
            }
            ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
            _ => ServiceControlHandlerResult::NotImplemented,
        }) {
            Ok(h) => h,
            Err(e) => {
                tracing::error!(error = %e, "the helper cannot talk to the service manager");
                return;
            }
        };
        let status = |state, code: u32| ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: state,
            controls_accepted: if state == ServiceState::Running { ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN } else { ServiceControlAccept::empty() },
            exit_code: if code == 0 { ServiceExitCode::Win32(0) } else { ServiceExitCode::ServiceSpecific(code) },
            checkpoint: 0,
            wait_hint: Duration::ZERO,
            process_id: None,
        };
        let _ = handle.set_service_status(status(ServiceState::Running, 0));
        let ran = ROOT.get().map(super::run);
        let stop_asked = STOP.load(Ordering::SeqCst);
        if let Some(Err(e)) = &ran {
            tracing::error!(error = %format!("{e:#}"), stop_asked, "the helper failed");
        }
        // #1414 (W2): a stop asked is never reported as a failure, which the SCM would restart.
        let code = service_exit(ran.as_ref(), stop_asked);
        let _ = handle.set_service_status(status(ServiceState::Stopped, code));
    }
}

#[cfg(test)]
mod tests {
    mod by_handover_return;
    mod by_handover_rows;
    mod follows_rows;
    mod page_ask_rows;
    // On macOS no second API starts: its memory is not read there.
    #[cfg(not(target_os = "macos"))]
    mod by_handover_pipe;

    use super::*;
    use crate::fcv::{Data, Series};
    use pointer::Observed;

    const T: Tuning = Tuning { clean_secs: 300, deadline_secs: 1200, down_secs: 180, crash_limit: 3, crash_window_secs: 600 };
    /// The version a test watches, and the one its supervisor runs unless the test says otherwise.
    const V: &str = "1.1.0";

    /// Running, from an OS that says nothing about why a process ended (a systemd older than 235):
    /// every new process counts.
    fn up(pid: u32) -> Observed {
        Observed { running: true, pid: Some(pid), auto_restarts: None, crashed: None, stopping: false, stop_hint: None }
    }
    /// Running, as systemd reports it: `NRestarts` beside the PID.
    fn up_linux(pid: u32, n_restarts: u32) -> Observed {
        Observed { running: true, pid: Some(pid), auto_restarts: Some(n_restarts), crashed: None, stopping: false, stop_hint: None }
    }
    /// Running, as the SCM reports it.
    fn up_win(pid: u32) -> Observed {
        Observed { running: true, pid: Some(pid), auto_restarts: None, crashed: Some(false), stopping: false, stop_hint: None }
    }
    const DOWN: Observed = Observed { running: false, pid: None, auto_restarts: None, crashed: None, stopping: false, stop_hint: None };
    /// Windows: STOPPED with an error, which the SCM's recovery holds for at least 5 s.
    const WIN_CRASHED: Observed = Observed { running: false, pid: None, auto_restarts: None, crashed: Some(true), stopping: false, stop_hint: None };
    /// Windows: STOP_PENDING, STOPPED with no error, START_PENDING: no crash.
    const WIN_BETWEEN: Observed = Observed { running: false, pid: None, auto_restarts: None, crashed: Some(false), stopping: false, stop_hint: None };
    fn healthy(secs: u64) -> Option<Health> {
        Some(Health { handed_over: false, uptime_secs: secs, api_serving_secs: Some(secs), version: Some(V.into()), api: None })
    }

    /// #1062: a package that moved the pointer and restarted nothing. The supervisor that answers is
    /// still the version before, with days of clean uptime, and that is no run of the version
    /// watched. It is neither a confirmation nor a failure, however long it lasts. Past a switch's
    /// own restart (a moment on Linux, where it is `--no-block`) the watch says the version waits for
    /// one. A supervisor that does not say its version is one from before #1062: never the one watched.
    #[test]
    fn a_switch_without_a_backup_says_whose_failed_and_why() {
        let status = serde_json::json!({ "ok": false, "runs": [
            { "orgId": "1", "slug": "one", "status": "completed" },
            { "orgId": "2", "slug": "two", "status": "failed", "reason": "this backup needs 80 MB, and 2.0 GB are free on this server's disk" },
            { "orgId": "3", "status": "not_run", "reason": "x" },
        ] });
        assert_eq!(why_no_backup(&status), "two: this backup needs 80 MB, and 2.0 GB are free on this server's disk; 3: x");
        // An answer that names nobody is shown as it came.
        assert_eq!(why_no_backup(&serde_json::json!({ "ok": false })), r#"{"ok":false}"#);
        // #1883: a folder that does not answer, and how a person goes on without it.
        let silent = serde_json::json!({ "ok": false, "runs": [{ "slug": "one", "status": "failed", "reason": "the backup folder does not answer: /mnt/nas. Turn it on" }] });
        assert_eq!(why_no_backup(&silent), format!("one: the backup folder does not answer: /mnt/nas. Turn it on. {WITHOUT_A_BACKUP}"));
    }

    /// #1883: no answer is no "no backup". Asked again for half a minute, then said, and gone on; at once with --no-wait. A server that
    /// does not run has no backup at work. And a backup that began during the update's own is said with --no-wait too.
    #[test]
    fn a_look_at_the_backups_that_was_not_answered_is_said() {
        let run = |looks: &[Option<u64>], no_wait: bool, runs: bool| {
            let (_dir, root) = installed(&HOMES, &super::tests::runs("1.0.0"));
            let world = Recorded { backups_at_work: std::cell::RefCell::new(looks.iter().map(|l| l.map(|secs| if secs == 0 { vec![] } else { vec![secs] })).collect()), running: runs, ..Recorded::on(&root) };
            let mut said = vec![];
            wait_for_the_backups(&world, no_wait, &mut |line| said.push(line)).unwrap();
            (said, world.paused.get().as_secs())
        };
        let silent = |said: &[String]| said.len() == 1 && said[0].starts_with("The server does not say whether a backup or a restore is at work");
        let (said, waited) = run(&[None], false, true);
        assert!(silent(&said) && waited == 25, "{said:?} {waited}");
        let (said, waited) = run(&[None], true, true);
        assert!(silent(&said) && waited == 0, "{said:?} {waited}");
        assert_eq!(run(&[None], false, false), (vec![], 0));
        assert_eq!(run(&[None, None, Some(0)], false, true), (vec![], 10), "one look with no answer is asked again");
        let (said, waited) = run(&[Some(60), None, Some(70), Some(0)], false, true);
        assert!(said.len() == 1 && said[0].contains("--no-wait") && waited == 15, "it does not end a wait: {said:?} {waited}");
    }

    /// #1799: the room is asked for before the bundle is written anywhere, for the disk the version goes to.
    #[test]
    fn an_update_asks_for_its_room_before_its_download() {
        const MB: u64 = 1_000_000;
        let ask = |size: u64, same: bool, free: Option<u64>, answer: Option<std::result::Result<(), String>>| {
            let mut asked = vec![];
            let made = room_for(size, same, free, &mut |peak, stays| {
                asked.push((peak / MB, stays / MB));
                answer.clone()
            });
            (made.map_err(|e| format!("{e:#}")), asked)
        };
        let no = || Some(Err("the new version and the backup before it need 871 MB: at least 300 MB have to be freed".to_string()));
        // The bundle and three times that unpacked, on the data's own disk; the server's answer holds, both ways.
        assert_eq!(ask(217 * MB, true, Some(0), Some(Ok(()))), (Ok(()), vec![(868, 651)]));
        let (why, _) = ask(217 * MB, true, Some(u64::MAX), no());
        assert_eq!(why.unwrap_err(), "no room for the update: the new version and the backup before it need 871 MB: at least 300 MB have to be freed. Without a backup it is installed only by hand: `lgr-server update apply` with --no-backup");
        // Versions on a disk of their own take none of the data's: the backup alone is asked for, and their own disk looked at.
        assert_eq!(ask(200 * MB, false, Some(1000 * MB), Some(Ok(()))), (Ok(()), vec![(0, 0)]));
        assert!(ask(200 * MB, false, Some(u64::MAX), no()).0.is_err());
        let (why, _) = ask(200 * MB, false, Some(999 * MB), Some(Ok(())));
        assert_eq!(why.unwrap_err(), "no room for the update: 999 MB are free where the versions are kept, and it needs about 1000 MB: at least 1 MB have to be freed");
        // A server from before the question: as before, but nothing is downloaded that cannot be unpacked.
        assert_eq!(ask(200 * MB, true, Some(1000 * MB), None).0, Ok(()));
        assert_eq!(ask(200 * MB, true, None, None).0, Ok(()));
        assert!(ask(200 * MB, true, Some(999 * MB), None).0.is_err());
    }

    #[test]
    fn an_answer_that_does_not_say_is_no_answer_about_the_room() {
        let said = |status: serde_json::Value| room_from(&crate::ipc::Response::status(status));
        assert_eq!(said(serde_json::json!({ "ok": true })), Some(Ok(())));
        assert_eq!(said(serde_json::json!({ "ok": false, "reason": "full" })), Some(Err("full".into())));
        assert_eq!(said(serde_json::json!({ "code": "not_found" })), None);
        // What a supervisor from before it says ("not a request"), and one whose API is.
        assert_eq!(room_from(&crate::ipc::Response::error("not a request")), None);
    }

    /// #1799: what was unpacked for an update that was not made goes at once. ⚠ Never the version that runs, the one
    /// before it (the way back, B46) or one under watch, and nothing while another install holds the update lock.
    #[test]
    fn what_was_not_switched_to_goes_and_the_version_before_stays() {
        let two = UpdateState { previous: "1.0.0".into(), ..runs("1.0.1") };
        let (_dir, root) = installed(&HOMES, &two);
        let there = |v: &str| root.version_dir(v).is_dir();
        std::fs::create_dir_all(root.versions().join(".incoming-1").join("lgr-server")).unwrap();
        let held = Lock::take(&root, Duration::ZERO).unwrap();
        drop_not_switched(&root);
        assert!(there("1.1.0"));
        drop(held);
        drop_not_switched(&root);
        assert!(there("1.0.1") && there("1.0.0") && !there("1.1.0") && !root.versions().join(".incoming-1").exists());
        // One that a package marked while the update was tried is watched next.
        let (_dir, root) = installed(&HOMES, &UpdateState { current: "1.1.0".into(), attempting: Some(Attempt { version: "1.1.0".into(), from: "1.0.1".into(), at: 1, by: "package".into() }), ..two });
        drop_not_switched(&root);
        assert!(["1.0.0", "1.0.1", "1.1.0"].iter().all(|v| root.version_dir(v).is_dir()) && !root.version_dir("1.2.0").exists());
        // A state that cannot be read keeps everything.
        std::fs::write(root.state_file(), "{").unwrap();
        drop_not_switched(&root);
        assert!(root.version_dir("1.0.0").is_dir());
    }

    #[test]
    fn the_version_before_still_answering_neither_confirms_nor_fails_the_one_watched() {
        let before = |now: u64, version: Option<&str>| Some(Health { handed_over: false, uptime_secs: 86_400 + now, api_serving_secs: Some(86_000 + now), version: version.map(str::to_string), api: None });
        for version in [Some("1.0.0"), None] {
            let mut w = Watch::new(V);
            for now in [0, 1, 10, 29] {
                assert_eq!(w.step(now, up_linux(10, 0), before(now, version), &T), Verdict::Wait, "{version:?} at {now}");
            }
            let runs = version.unwrap_or("a version that does not say which").to_string();
            assert_eq!(w.step(30, up_linux(10, 0), before(30, version), &T), Verdict::AwaitsRestart { runs });
        }
        // Never the deadline's failure while it answers, whatever the tuning.
        let short = Tuning { clean_secs: 10, deadline_secs: 20, ..T };
        let mut w = Watch::new(V);
        for now in [0, 19, 20, 25] {
            assert_eq!(w.step(now, up_linux(10, 0), before(now, Some("1.0.0")), &short), Verdict::Wait, "at {now}");
        }
        // A switch's restart: the old process answers for a moment, then the service is stopped and
        // started on the version watched, which is watched as any is, five clean minutes of its own.
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up_linux(10, 0), before(0, Some("1.0.0")), &T), Verdict::Wait);
        assert_eq!(w.step(3, DOWN, None, &T), Verdict::Wait);
        assert_eq!(w.step(8, up_linux(11, 0), healthy(2), &T), Verdict::Wait);
        assert_eq!(w.step(200, up_linux(11, 0), healthy(194), &T), Verdict::Wait);
        assert_eq!(w.step(310, up_linux(11, 0), healthy(304), &T), Verdict::Confirmed);
    }

    /// B47 mend (F2): a person's way back is watched by the update's full numbers and through the whole
    /// crash window: a version before that serves its five clean minutes and then crashes three times
    /// within ten is not confirmed and fails (the return, the version left still on disk); one that
    /// runs clean is confirmed at ten minutes, not at five.
    #[test]
    fn a_way_back_a_person_asked_is_watched_through_the_crash_window_by_the_full_numbers() {
        let (bt, at_least) = back_numbers(&T);
        assert_eq!((bt.clean_secs, bt.crash_limit, bt.crash_window_secs, at_least), (300, 3, 600, 600));
        // Crashes at 2 to 10 minutes: at 130 s, then five clean minutes (to 431 s), then at 500 s and 590 s.
        let mut w = Watch::new(V).at_least(at_least);
        assert_eq!(w.step(5, up(10), healthy(5), &bt), Verdict::Wait);
        assert_eq!(w.step(130, up(11), healthy(0), &bt), Verdict::Wait);
        assert_eq!(w.step(431, up(11), healthy(301), &bt), Verdict::Wait, "five clean minutes are not enough inside the window");
        assert_eq!(w.step(500, up(12), healthy(0), &bt), Verdict::Wait);
        assert!(matches!(w.step(590, up(13), healthy(0), &bt), Verdict::Failed(r) if r.contains("restarted 3 times")));
        // Clean all the way: confirmed at ten minutes, not before.
        let mut w = Watch::new(V).at_least(at_least);
        assert_eq!(w.step(310, up(10), healthy(310), &bt), Verdict::Wait);
        assert_eq!(w.step(599, up(10), healthy(599), &bt), Verdict::Wait);
        assert_eq!(w.step(600, up(10), healthy(600), &bt), Verdict::Confirmed);
        // A tuning whose deadline is shorter than its window still lets a clean run through.
        let (short, at) = back_numbers(&Tuning { deadline_secs: 400, crash_window_secs: 900, ..T });
        let mut w = Watch::new(V).at_least(at);
        assert_eq!(w.step(901, up(10), healthy(901), &short), Verdict::Confirmed);
    }

    /// #1062: the time another version answers is one process's. An operator who restarts the
    /// service inside it (what the status asks for) starts the version watched, in this run: that
    /// start of the helper merged into this one. Its first answer may come before it has said its
    /// version, and it is a new process, with a time of its own. A restart in place (the night
    /// restart) keeps the PID: the version before still, and its time runs on.
    #[test]
    fn the_time_another_version_answers_is_one_processs() {
        let before = |now: u64, version: Option<&str>| Some(Health { handed_over: false, uptime_secs: 86_400 + now, api_serving_secs: Some(86_000 + now), version: version.map(str::to_string), api: None });
        let fresh = |version: Option<&str>| Some(Health { handed_over: false, uptime_secs: 0, api_serving_secs: None, version: version.map(str::to_string), api: None });
        // Restarted at 10 s, down until 34 s, and the new process answers at 35 s before it says.
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up_linux(10, 0), before(0, Some("1.0.0")), &T), Verdict::Wait);
        assert_eq!(w.step(9, up_linux(10, 0), before(9, Some("1.0.0")), &T), Verdict::Wait);
        for now in [10, 20, 34] {
            assert_eq!(w.step(now, DOWN, None, &T), Verdict::Wait, "at {now}");
        }
        assert_eq!(w.step(35, up_linux(11, 0), fresh(None), &T), Verdict::Wait, "a new process, not 35 s of another version");
        assert_eq!(w.step(36, up_linux(11, 0), healthy(1), &T), Verdict::Wait);
        assert_eq!(w.step(340, up_linux(11, 0), healthy(305), &T), Verdict::Confirmed);
        // The same with no look seeing it down: a new PID is a new process.
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up_linux(10, 0), before(0, Some("1.0.0")), &T), Verdict::Wait);
        assert_eq!(w.step(29, up_linux(10, 0), before(29, Some("1.0.0")), &T), Verdict::Wait);
        assert_eq!(w.step(30, up_linux(11, 0), fresh(None), &T), Verdict::Wait);
        assert_eq!(w.step(31, up_linux(11, 0), healthy(1), &T), Verdict::Wait);
        // Re-executed in place: no answer for a moment, then the same version from the same PID.
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up_linux(10, 0), before(0, Some("1.0.0")), &T), Verdict::Wait);
        assert_eq!(w.step(20, up_linux(10, 0), None, &T), Verdict::Wait);
        assert_eq!(w.step(30, up_linux(10, 0), fresh(Some("1.0.0")), &T), Verdict::AwaitsRestart { runs: "1.0.0".into() });
        // ⚠ Down for good after only the version before answered: a failure, on purpose. A version
        // that exits at its first start between two looks (a refusal systemd does not restart) is
        // seen the same way, and that one must be gone back from.
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up_linux(10, 0), before(0, Some("1.0.0")), &T), Verdict::Wait);
        assert_eq!(w.step(5, DOWN, None, &T), Verdict::Wait);
        assert!(matches!(w.step(185, DOWN, None, &T), Verdict::Failed(r) if r.contains("not been running")));
    }

    /// #1062: a switch of the helper's or an operator's whose restart was lost (the version before
    /// still answers, and the pointers were already moved) is restarted at an open gate, after a
    /// backup of its own, tried once a run. A package's attempt waits for the service's next start,
    /// and a closed gate or a backup that fails makes no restart. After the backup the run watches
    /// again whatever it came to: a start of the service during it ran the new version. #1069: the
    /// backup is taken with the update lock let go, and the restart only on the state it was
    /// decided on.
    #[test]
    fn a_switchs_lost_restart_is_made_at_an_open_gate_after_a_backup_once_a_run() {
        let (_dir, root) = installed(&HOMES, &install::apply(&runs("1.0.0"), "1.1.0", &Plan::Attempt { from: "1.0.0".into() }, "helper"));
        // B47 mend 6: the service names the attempt's version, and 1.0.0 still answers.
        let on = |root: &Root| Recorded { service: Some("1.1.0".into()), ..Recorded::on(root) };
        let decided = UpdateState::load(&root).unwrap();
        let lock = || Lock::take(&root, LET_GO).unwrap();
        let attempt = |by: &str| Attempt { version: "1.1.0".into(), from: "1.0.0".into(), at: 1, by: by.into() };
        for by in ["helper", "operator"] {
            let world = on(&root);
            let mut tried = false;
            assert!(restart_lost(&root, &attempt(by), "1.0.0", &decided, lock(), &mut tried, &world).unwrap(), "{by}");
            assert_eq!(world.asked(), ["gate", "backup", "gate", "restart"], "{by}");
            assert_eq!(world.asked_without_the_lock(), ["backup"], "only the backup without the lock: {by}");
            // The version before still answers after it: the run ends.
            assert!(!restart_lost(&root, &attempt(by), "1.0.0", &decided, lock(), &mut tried, &world).unwrap(), "{by}");
            assert_eq!(world.asked(), ["gate", "backup", "gate", "restart"], "once a run: {by}");
        }
        // A package restarts nothing, on purpose.
        let world = on(&root);
        assert!(!restart_lost(&root, &attempt("package"), "1.0.0", &decided, lock(), &mut false, &world).unwrap());
        assert!(world.asked().is_empty(), "{:?}", world.asked());
        // A closed gate: no backup and no restart now, and the next open one makes it.
        let world = Recorded { gate: vec![Err("1 POS session(s) open".into())], ..on(&root) };
        let mut tried = false;
        assert!(!restart_lost(&root, &attempt("helper"), "1.0.0", &decided, lock(), &mut tried, &world).unwrap());
        assert_eq!(world.asked(), ["gate"]);
        assert!(!tried, "a closed gate tries nothing");
        // No backup, no switch, and a gate that closed during the backup makes no restart either.
        // The run still watches once more, then ends, with no second backup.
        let failed = Recorded { backup: Err("the disk is full".into()), ..on(&root) };
        let closed = on(&root).gate_says(&[Ok(()), Err("1 POS session(s) open")]);
        for (world, asked) in [(failed, vec!["gate", "backup"]), (closed, vec!["gate", "backup", "gate"])] {
            let mut tried = false;
            assert!(restart_lost(&root, &attempt("helper"), "1.0.0", &decided, lock(), &mut tried, &world).unwrap(), "watched once more: {asked:?}");
            assert_eq!(world.asked(), asked);
            assert!(!restart_lost(&root, &attempt("helper"), "1.0.0", &decided, lock(), &mut tried, &world).unwrap());
            assert_eq!(world.asked(), asked, "no second backup in the same run");
        }
        // Another install held the lock through the backup and past it (`update apply`, in a backup
        // of its own): no restart, the run ends, and its switch starts the helper again.
        let holder: std::rc::Rc<std::cell::RefCell<Option<Lock>>> = Default::default();
        let (r, h) = (root.clone(), holder.clone());
        let world = Recorded { during_backup: Box::new(move || *h.borrow_mut() = Some(Lock::take(&r, LET_GO).unwrap())), ..on(&root) };
        assert!(!restart_lost(&root, &attempt("helper"), "1.0.0", &decided, lock(), &mut false, &world).unwrap());
        assert_eq!(world.asked(), ["gate", "backup"]);
        drop(holder.borrow_mut().take());
        // Another install changed the state during the backup: no restart here, and what it left is
        // watched next. A package's install leaves the backup be; `update apply`'s restart ends it.
        for (by, backup) in [("package", Ok(())), ("operator", Err("the supervisor stopped".to_string()))] {
            decided.save(&root).unwrap();
            let applied = UpdateState { current: "1.0.1".into(), attempting: Some(Attempt { version: "1.0.1".into(), from: "1.0.0".into(), at: 2, by: by.into() }), ..runs("1.0.0") };
            let (r, a) = (root.clone(), applied.clone());
            let world = Recorded { backup, during_backup: Box::new(move || a.save(&r).unwrap()), ..on(&root) };
            assert!(restart_lost(&root, &attempt("helper"), "1.0.0", &decided, lock(), &mut false, &world).unwrap(), "{by}");
            assert_eq!(world.asked(), ["gate", "backup", "state: 1.0.1 watched, back to 1.0.0"], "{by}");
            assert_eq!(UpdateState::load(&root).unwrap(), applied, "{by}");
        }
    }

    /// #1062: a package's install tells the operator to restart now only when the helper that
    /// watches is older than the fix, and only for an attempt it does not restart into itself.
    #[test]
    fn the_install_says_restart_now_only_where_an_older_helper_watches() {
        let attempt = Plan::Attempt { from: "0.1.15".into() };
        assert!(restart_advised(&attempt, false, "0.1.15"));
        assert!(restart_advised(&attempt, false, "0.1.12"));
        assert!(restart_advised(&attempt, false, "0.1.15-rc.2"));
        assert!(!restart_advised(&attempt, false, "0.1.16"), "a helper with the fix waits for the start itself");
        assert!(!restart_advised(&attempt, false, "0.1.16-rc.1"), "the release number alone is read");
        assert!(!restart_advised(&attempt, false, "0.1.17"));
        assert!(!restart_advised(&attempt, false, "not a version"));
        assert!(!restart_advised(&attempt, true, "0.1.15"), "--start restarts into it");
        assert!(!restart_advised(&Plan::Same, false, "0.1.15"));
        assert!(!restart_advised(&Plan::First, false, ""));
    }

    #[test]
    fn five_clean_minutes_by_the_supervisors_own_account_confirm_it() {
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up(10), healthy(1), &T), Verdict::Wait);
        assert_eq!(w.step(200, up(10), healthy(200), &T), Verdict::Wait);
        // The supervisor up for 5 minutes and the API only just restarted: not clean yet.
        assert_eq!(w.step(310, up(10), Some(Health { handed_over: false, uptime_secs: 310, api_serving_secs: Some(20), version: Some(V.into()), api: None }), &T), Verdict::Wait);
        assert_eq!(w.step(320, up(10), Some(Health { handed_over: false, uptime_secs: 320, api_serving_secs: None, version: Some(V.into()), api: None }), &T), Verdict::Wait);
        assert_eq!(w.step(600, up(10), healthy(600), &T), Verdict::Confirmed);
    }

    #[test]
    fn three_restarts_in_ten_minutes_is_a_crash_loop() {
        let mut w = Watch::new(V);
        let mut pid = 100;
        assert_eq!(w.step(0, up(pid), None, &T), Verdict::Wait);
        for at in [60, 120] {
            pid += 1;
            assert_eq!(w.step(at, up(pid), None, &T), Verdict::Wait);
        }
        pid += 1;
        assert!(matches!(w.step(180, up(pid), None, &T), Verdict::Failed(r) if r.contains("restarted 3 times")));
    }

    #[test]
    fn restarts_spread_wider_than_the_window_are_not_a_loop() {
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up(1), None, &T), Verdict::Wait);
        assert_eq!(w.step(100, up(2), None, &T), Verdict::Wait);
        assert_eq!(w.step(500, up(3), None, &T), Verdict::Wait);
        assert_eq!(w.step(800, up(4), healthy(10), &T), Verdict::Wait, "the restart at 100 s is out of the window");
    }

    #[test]
    fn the_old_process_seen_stopping_after_the_switch_is_not_a_crash() {
        let mut w = Watch::new(V);
        // A systemd too old to count, right after `restart --no-block`: the old PID still there, not running.
        assert_eq!(w.step(0, Observed { running: false, pid: Some(41), auto_restarts: None, crashed: None, stopping: false, stop_hint: None }, None, &T), Verdict::Wait);
        assert_eq!(w.step(2, up(42), None, &T), Verdict::Wait);
        assert_eq!(w.restarts.len(), 0);
    }

    /// The first update lane (2026-10-29): unattended-upgrades ran on the fresh Ubuntu master,
    /// needrestart restarted the service after each library it upgraded, and the helper counted
    /// three new processes in a minute and a half as a crash loop. 0.1.3, which ran cleanly, was
    /// taken back and never switched to again on that machine.
    #[test]
    fn an_orderly_restart_is_not_a_crash_on_linux() {
        let mut w = Watch::new(V);
        // The old process seen first, before the switch's restart has run (`--no-block`).
        assert_eq!(w.step(0, up_linux(100, 0), None, &T), Verdict::Wait);
        // The switch, then needrestart three times: new processes, and systemd's count unmoved.
        for (at, pid) in [(2, 101), (20, 102), (25, 103), (70, 104)] {
            assert_eq!(w.step(at, up_linux(pid, 0), None, &T), Verdict::Wait, "at {at}");
        }
        assert_eq!(w.restarts.len(), 0);
        // Five clean minutes of the last one confirm it.
        assert_eq!(w.step(370, up_linux(104, 0), healthy(300), &T), Verdict::Confirmed);
    }

    #[test]
    fn systemd_s_own_restarts_are_the_crash_loop_on_linux() {
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up_linux(100, 0), None, &T), Verdict::Wait);
        // The process dies and systemd starts it again: `NRestarts` moves, between two looks too.
        assert_eq!(w.step(60, Observed { running: false, pid: None, auto_restarts: Some(1), crashed: None, stopping: false, stop_hint: None }, None, &T), Verdict::Wait);
        assert_eq!(w.step(66, up_linux(101, 1), None, &T), Verdict::Wait);
        // Two at once (a look missed one): both count.
        assert!(matches!(w.step(130, up_linux(103, 3), None, &T), Verdict::Failed(r) if r.contains("restarted 3 times")));
    }

    #[test]
    fn an_explicit_start_resets_systemd_s_count_and_counts_nothing() {
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up_linux(100, 2), None, &T), Verdict::Wait, "two from before the watch are not this switch's");
        assert_eq!(w.step(10, up_linux(101, 0), None, &T), Verdict::Wait, "a manual restart resets it");
        assert_eq!(w.step(20, up_linux(102, 1), None, &T), Verdict::Wait);
        assert_eq!(w.restarts.len(), 1);
    }

    #[test]
    fn on_windows_a_new_process_with_no_crash_seen_is_not_a_crash() {
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up_win(1), None, &T), Verdict::Wait);
        // An administrator's Restart-Service, three times: over within a look, or with only its
        // stop or its start seen in between. Never STOPPED with an error.
        assert_eq!(w.step(10, up_win(2), None, &T), Verdict::Wait);
        assert_eq!(w.step(20, WIN_BETWEEN, None, &T), Verdict::Wait);
        assert_eq!(w.step(21, up_win(3), None, &T), Verdict::Wait);
        assert_eq!(w.step(30, WIN_BETWEEN, None, &T), Verdict::Wait);
        assert_eq!(w.step(31, WIN_BETWEEN, None, &T), Verdict::Wait);
        assert_eq!(w.step(32, up_win(4), None, &T), Verdict::Wait);
        assert_eq!(w.restarts.len(), 0);
    }

    #[test]
    fn on_windows_a_kill_is_seen_stopped_with_an_error_and_counts() {
        // A kill: STOPPED with the SCM's 1067, for the 5, 30, then 60 s its recovery waits.
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up_win(1), None, &T), Verdict::Wait);
        for (at, wait, pid) in [(10, 5, 2), (50, 30, 3)] {
            for s in 0..wait {
                assert_eq!(w.step(at + s, WIN_CRASHED, None, &T), Verdict::Wait);
            }
            assert_eq!(w.step(at + wait, WIN_BETWEEN, None, &T), Verdict::Wait, "START_PENDING");
            assert_eq!(w.step(at + wait + 1, up_win(pid), None, &T), Verdict::Wait);
        }
        assert_eq!(w.step(150, WIN_CRASHED, None, &T), Verdict::Wait);
        assert!(matches!(w.step(211, up_win(4), None, &T), Verdict::Failed(r) if r.contains("restarted 3 times")));
    }

    #[test]
    fn a_crash_seen_before_the_first_process_is_not_held_against_the_next() {
        let mut w = Watch::new(V);
        // The helper starts while the service is still stopped with an error (before the switch).
        assert_eq!(w.step(0, WIN_CRASHED, None, &T), Verdict::Wait);
        assert_eq!(w.step(2, up_win(10), None, &T), Verdict::Wait);
        assert_eq!(w.step(30, up_win(11), None, &T), Verdict::Wait, "a restart with nothing seen between");
        assert_eq!(w.restarts.len(), 0);
        assert_eq!(w.step(40, WIN_CRASHED, None, &T), Verdict::Wait);
        assert_eq!(w.step(46, up_win(12), None, &T), Verdict::Wait);
        assert_eq!(w.restarts.len(), 1);
    }

    #[test]
    fn systemctl_show_is_read() {
        let show = "ActiveState=active\nSubState=running\nMainPID=4321\nNRestarts=2\n";
        assert_eq!(pointer::observed_from_show(show), Observed { running: true, pid: Some(4321), auto_restarts: Some(2), crashed: None, stopping: false, stop_hint: None });
        // A systemd older than 235 has no NRestarts; a stopped unit's MainPID is 0. And
        // `deactivating` is never "in order": systemd passes it clearing a crashed one's children. B44:
        // it is a stop, which the watch counts nothing for, and no crash either way.
        let old = "ActiveState=deactivating\nSubState=stop-sigterm\nMainPID=0\n";
        assert_eq!(pointer::observed_from_show(old), Observed { running: false, pid: None, auto_restarts: None, crashed: None, stopping: true, stop_hint: None });
        let restarting = "ActiveState=activating\nSubState=auto-restart\nMainPID=0\nNRestarts=1\n";
        assert_eq!(pointer::observed_from_show(restarting), Observed { running: false, pid: None, auto_restarts: Some(1), crashed: None, stopping: false, stop_hint: None }, "a start is no stop");
    }

    /// Stopping, as systemd (`deactivating`) and the SCM (STOP_PENDING) report it.
    const STOPPING: Observed = Observed { running: false, pid: None, auto_restarts: None, crashed: None, stopping: true, stop_hint: None };
    const WIN_STOPPING: Observed = Observed { running: false, pid: None, auto_restarts: None, crashed: Some(false), stopping: true, stop_hint: None };

    /// B44: the watch counts nothing while the service is stopping, in the watch of an update and in
    /// the shorter one after a way back. A stop of four minutes that waits for a receipt, then the
    /// start, fails no version: its minutes begin when the stop has ended.
    #[test]
    fn a_stop_of_four_minutes_then_the_start_fails_no_version() {
        let after_a_way_back = Tuning { clean_secs: 120, ..T };
        for t in [T, after_a_way_back] {
            let started_by_systemd: fn(u32) -> Observed = |pid| up_linux(pid, 0);
            for (stopping, up) in [(STOPPING, started_by_systemd), (WIN_STOPPING, up_win)] {
                // Ubuntu: the restart is one job the helper does not wait for, so the watch begins
                // inside the stop. Windows: a stop someone else asked for, seen the same way.
                let mut w = Watch::new(V);
                for at in 0..=240 {
                    assert_eq!(w.step(at, stopping, None, &t), Verdict::Wait, "stopping at {at} s, {t:?}");
                }
                // The start, then the clean minutes: confirmed, never failed on the way.
                let mut verdict = Verdict::Wait;
                for at in 241..=241 + t.clean_secs + 5 {
                    let started = at - 241;
                    verdict = w.step(at, up(9), healthy(started), &t);
                    assert!(!matches!(verdict, Verdict::Failed(_)), "{verdict:?} at {at} s, {t:?}");
                    if verdict == Verdict::Confirmed {
                        break;
                    }
                }
                assert_eq!(verdict, Verdict::Confirmed, "{t:?}");
            }
            // A stop in the middle of the watch: the deadline does not run through it either.
            let mut w = Watch::new(V);
            assert_eq!(w.step(0, up_linux(9, 0), healthy(0), &t), Verdict::Wait);
            for at in 1..=240 {
                assert_eq!(w.step(at, STOPPING, None, &t), Verdict::Wait, "stopping at {at} s");
            }
            for at in 241..=241 + 170 {
                assert_eq!(w.step(at, DOWN, None, &t), Verdict::Wait, "down for {} s after the stop", at - 241);
            }
            assert!(matches!(w.step(241 + 180, DOWN, None, &t), Verdict::Failed(r) if r.contains("not been running for 180")), "a service down after its stop is counted as before");
        }
        // A stop that hangs past every limit of a stop is counted as a service that does not run.
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, STOPPING, None, &T), Verdict::Wait);
        assert_eq!(w.step(LONGEST_STOP_SECS - 1, STOPPING, None, &T), Verdict::Wait);
        assert_eq!(w.step(LONGEST_STOP_SECS + 179, STOPPING, None, &T), Verdict::Wait);
        assert!(matches!(w.step(LONGEST_STOP_SECS + 180, STOPPING, None, &T), Verdict::Failed(r) if r.contains("not been running for 180")));
    }

    /// B44: a fake clock, shared with the question it times.
    #[derive(Clone, Default)]
    struct FakeClock(std::rc::Rc<std::cell::Cell<Duration>>);

    impl Clock for FakeClock {
        fn elapsed(&self) -> Duration {
            self.0.get()
        }
        fn sleep(&mut self, d: Duration) {
            self.0.set(self.0.get() + d);
        }
    }

    /// The seconds at which the API was asked, and how the wait ended, for answers given in turn
    /// (the last one stands for every ask after it), each taking `takes` to come.
    fn waited(answers: &[InFlight], takes: Duration, limit: Duration) -> (Vec<u64>, Quiet, Duration) {
        let clock = FakeClock::default();
        let mut asks = Vec::new();
        let mut ask = || {
            asks.push(clock.0.get().as_secs());
            let answer = answers[(asks.len() - 1).min(answers.len() - 1)];
            clock.0.set(clock.0.get() + takes);
            answer
        };
        let quiet = wait_for_quiet(&mut ask, &mut clock.clone(), limit, &|| false);
        (asks, quiet, clock.0.get())
    }

    /// B44, on a fake clock: before a way back by a restart the helper asks the API every second while
    /// fiscal work or a background task is in flight, and goes on when both have ended. Its own way
    /// back goes on at five minutes with them still in flight.
    #[test]
    fn a_way_back_asks_every_second_and_goes_on_at_five_minutes() {
        let busy = InFlight::Busy { fiscal: 1, tasks: 0 };
        let task = InFlight::Busy { fiscal: 0, tasks: 1 };
        // A receipt for 40 s, then an import for 20 more: asked each second, and on when both ended.
        let mut answers = vec![busy; 40];
        answers.extend(vec![task; 20]);
        answers.push(InFlight::Idle);
        let (asks, quiet, ended) = waited(&answers, Duration::from_millis(300), OWN_WAY_BACK_WAITS);
        assert_eq!(asks, (0..=60).collect::<Vec<_>>(), "once a second, an answer's own time included");
        assert_eq!((quiet, ended.as_secs()), (Quiet::Idle, 60));
        // Still in flight at five minutes: the helper's own way back goes on.
        let (asks, quiet, ended) = waited(&[InFlight::Busy { fiscal: 2, tasks: 3 }], Duration::from_millis(300), OWN_WAY_BACK_WAITS);
        assert_eq!(asks, (0..=300).collect::<Vec<_>>());
        assert_eq!(quiet, Quiet::GaveUp { fiscal: 2, tasks: 3 });
        assert_eq!(ended.as_secs(), 300, "five minutes, not more");
        assert_eq!(OWN_WAY_BACK_WAITS, Duration::from_secs(300));
        // Nothing in flight: on at once, asked once.
        assert_eq!(waited(&[InFlight::Idle], Duration::ZERO, OWN_WAY_BACK_WAITS).0, [0]);
        // The helper being stopped ends the wait.
        let clock = FakeClock::default();
        assert_eq!(wait_for_quiet(&mut || busy, &mut clock.clone(), OWN_WAY_BACK_WAITS, &|| true), Quiet::Stopped);
    }

    /// B44: an API that gives no answer within 5 s, because it is not running, is restarting or hangs,
    /// is read as nothing in flight before a way back, where the gate of an update reads it as busy:
    /// the way back goes on at once, and so it does when the API stops answering during the wait.
    #[test]
    fn no_answer_in_five_seconds_is_nothing_in_flight_and_the_way_back_goes_on_at_once() {
        assert_eq!(IN_FLIGHT_ASK, Duration::from_secs(5));
        let (asks, quiet, ended) = waited(&[InFlight::NoAnswer], IN_FLIGHT_ASK, OWN_WAY_BACK_WAITS);
        assert_eq!((asks, quiet, ended), (vec![0], Quiet::NoAnswer, IN_FLIGHT_ASK), "one question, and on");
        let (asks, quiet, _) = waited(&[InFlight::Busy { fiscal: 1, tasks: 0 }, InFlight::NoAnswer], Duration::ZERO, OWN_WAY_BACK_WAITS);
        assert_eq!((asks, quiet), (vec![0, 1], Quiet::NoAnswer));
        // What the supervisor's status says: the API's own account, or an error in its place.
        let status = |api: serde_json::Value| serde_json::json!({ "uptimeSecs": 9, "api": api });
        assert_eq!(in_flight_from(&status(serde_json::json!({ "ok": true, "fiscalInFlight": 0, "backgroundTasks": 0 }))), InFlight::Idle);
        assert_eq!(in_flight_from(&status(serde_json::json!({ "ok": false, "stopping": true, "fiscalInFlight": 1, "backgroundTasks": 0 }))), InFlight::Busy { fiscal: 1, tasks: 0 });
        assert_eq!(in_flight_from(&status(serde_json::json!({ "ok": true, "fiscalInFlight": 0, "backgroundTasks": 2 }))), InFlight::Busy { fiscal: 0, tasks: 2 });
        assert_eq!(in_flight_from(&status(serde_json::json!({ "ok": true, "fiscalInFlight": 0 }))), InFlight::Idle, "an API that counts no tasks says fiscal work alone");
        assert_eq!(in_flight_from(&status(serde_json::json!({ "error": "connection refused" }))), InFlight::NoAnswer);
        assert_eq!(in_flight_from(&serde_json::json!({ "uptimeSecs": 9 })), InFlight::NoAnswer, "no API started yet");
    }

    /// B44 (the fresh review's 5b): the ask the real helper makes ([`in_flight_of`], under
    /// `ask_in_flight`) waits 5 s for the supervisor and no more, and reads its status; and the wait
    /// its own way back makes ([`own_way_back_wait`], under `Live::quiet`) is the five minutes.
    #[tokio::test(start_paused = true)]
    async fn the_real_ask_waits_five_seconds_and_the_real_way_back_five_minutes() {
        let answer = |status: Option<serde_json::Value>| crate::ipc::Response { ok: true, status, error: None };
        let after = |secs: f64, r: std::io::Result<crate::ipc::Response>| async move {
            tokio::time::sleep(Duration::from_secs_f64(secs)).await;
            r
        };
        let busy = serde_json::json!({ "api": { "fiscalInFlight": 1, "backgroundTasks": 2 } });
        // An answer within the 5 s is read; one that comes later is no answer, at 5 s.
        assert_eq!(in_flight_of(after(4.9, Ok(answer(Some(busy.clone()))))).await, InFlight::Busy { fiscal: 1, tasks: 2 });
        let t0 = tokio::time::Instant::now();
        assert_eq!(in_flight_of(after(5.1, Ok(answer(Some(busy))))).await, InFlight::NoAnswer);
        assert_eq!(t0.elapsed(), IN_FLIGHT_ASK, "the ask gives up at 5 s");
        let t0 = tokio::time::Instant::now();
        assert_eq!(in_flight_of(std::future::pending()).await, InFlight::NoAnswer);
        assert_eq!(t0.elapsed(), Duration::from_secs(5));
        // A supervisor that says no status, or a channel that fails, is no answer.
        assert_eq!(in_flight_of(after(0.0, Ok(answer(None)))).await, InFlight::NoAnswer);
        assert_eq!(in_flight_of(after(0.0, Err(std::io::Error::other("refused")))).await, InFlight::NoAnswer);
        assert_eq!(in_flight_of(after(0.0, Ok(answer(Some(serde_json::json!({ "api": { "fiscalInFlight": 0, "backgroundTasks": 0 } })))))).await, InFlight::Idle);

        // The helper's own way back: still in flight, on at five minutes, asked each second.
        let clock = FakeClock::default();
        let mut asks = 0;
        let quiet = own_way_back_wait(&mut || { asks += 1; InFlight::Busy { fiscal: 1, tasks: 0 } }, &mut clock.clone(), &|| false);
        assert_eq!((quiet, clock.0.get(), asks), (Quiet::GaveUp { fiscal: 1, tasks: 0 }, Duration::from_secs(300), 301));
    }

    /// B44 (the fresh review's 2, W5): every limit of a whole stop clears the whole stop the
    /// supervisor makes with its long grace (`config::api_fiscal_grace`, kept while fiscal work is in
    /// flight), and the watch's pause for a stop, [`LONGEST_STOP_SECS`], clears every limit, in this
    /// order: the whole stop < the service manager's limit < the helper's own wait for a stop it
    /// asked (Windows; on Ubuntu it waits for none) < `LONGEST_STOP_SECS`. Each limit read from what
    /// the OS is given: the unit's text and the drop-in's, the constants the service reports and
    /// the helper waits by.
    #[test]
    fn the_longest_stop_is_above_every_limit_of_a_whole_stop() {
        let api = crate::config::api_fiscal_grace(crate::config::API_STOP_WAIT);
        assert_eq!(api, Duration::from_secs(1725), "the long grace: the fiscal wait and 15 s");
        let longest = Duration::from_secs(LONGEST_STOP_SECS);
        let limit_in = |text: &str| text.lines().find_map(|l| l.strip_prefix("TimeoutStopSec=")).and_then(|s| s.trim().parse::<u64>().ok()).map(Duration::from_secs);

        // Ubuntu: the stop, the unit's limit (as the package's unit and the helper's drop-in say it).
        let stop = whole_stop(api, crate::mongod::GRACE);
        assert_eq!(stop, Duration::from_secs((5 + 1725 + 1725) + (5 + 30 + 30)), "the whole stop on Ubuntu");
        let unit = crate::service::systemd_unit(Path::new("/opt/lgr-server/current/lgr-server"), "lgr", Path::new("/var/lib/lgr"));
        let unit_limit = limit_in(&unit).expect("the unit says its stop limit");
        assert_eq!(limit_in(&crate::service::stop_limit_dropin()), Some(unit_limit), "the drop-in says what the unit says");
        assert!(stop < unit_limit, "the unit's TimeoutStopSec ({unit_limit:?}) must stay above the whole stop ({stop:?})");
        assert!(unit_limit < longest, "LONGEST_STOP_SECS ({longest:?}) must stay above the unit's limit ({unit_limit:?})");

        // Windows: the stop under the SCM, the limit the service reports, the helper's own wait.
        let scm_stop = whole_stop_under_scm(api, crate::mongod::GRACE);
        assert_eq!(scm_stop, Duration::from_secs((5 + 1725) + (5 + 30)), "the whole stop under the SCM");
        let reported = crate::service::SCM_STOP_LIMIT;
        let helper_waits = pointer::HELPER_STOP_WAIT;
        assert!(scm_stop < reported, "the limit the service reports ({reported:?}) must stay above its whole stop ({scm_stop:?})");
        assert!(reported < helper_waits, "the helper's own wait ({helper_waits:?}) must stay above the limit the service reports ({reported:?})");
        assert!(helper_waits < longest, "LONGEST_STOP_SECS ({longest:?}) must stay above the helper's own wait ({helper_waits:?})");

        // The supervisor's own pause for an asked stop of the API, which the watch's pause follows (F8).
        let asked = crate::child::longest_stop(api) + Duration::from_secs(Tuning::default().down_secs);
        assert_eq!(asked, Duration::from_secs(3635));
        assert!(asked < longest, "LONGEST_STOP_SECS ({longest:?}) must stay above the supervisor's pause ({asked:?})");
        // B44 W6: with the default `downSecs` only; past 205 s of it the watch's pause ends first, as
        // `LONGEST_STOP_SECS`'s doc says.
        let tuned = |down: u64| crate::child::longest_stop(api) + Duration::from_secs(down) < longest;
        assert!(tuned(204) && !tuned(205), "the doc of LONGEST_STOP_SECS names 205 s");
    }

    /// B44 W5 (F7 of the review of #1367): a stop the SCM reports holds the watch still for as long as
    /// the service's own wait hint says, counted from its checkpoint's last move, never for
    /// [`LONGEST_STOP_SECS`]. A stop that deadlocks (an operator's `Stop-Service`, a version whose own
    /// stop hangs) fails its version at its own limit and the down rule; a long stop that ends inside
    /// its limit fails nothing.
    #[test]
    fn a_stop_past_the_limit_the_service_reports_fails_its_version() {
        let limit = crate::service::SCM_STOP_LIMIT.as_secs();
        let every = crate::service::STOP_REPORT_EVERY.as_secs();
        // What a W5 service reports `at` seconds into its stop: the checkpoint, the time left.
        let pending = |at: u64| {
            let reported = (at / every * every).min(limit - every);
            Observed { stop_hint: Some((1 + (reported / every) as u32, limit - reported)), ..WIN_STOPPING }
        };
        // A stop that never ends: still STOP_PENDING with its last checkpoint, past its limit.
        let mut w = Watch::new(V);
        let mut at = 0;
        let verdict = loop {
            match w.step(at, pending(at), None, &T) {
                Verdict::Wait if at < 10 * 3600 => at += 1,
                v => break v,
            }
        };
        assert!(matches!(&verdict, Verdict::Failed(r) if r == "it has not been running for 180 seconds"), "{verdict:?}");
        assert_eq!(at, limit + T.down_secs, "the stop's own limit, then the down rule");

        // A service from before W5: one checkpoint, 180 s, whatever its stop takes.
        let mut w = Watch::new(V);
        let old = Observed { stop_hint: Some((1, 180)), ..WIN_STOPPING };
        let at = (0..10 * 3600).find(|&at| w.step(at, old, None, &T) != Verdict::Wait);
        assert_eq!(at, Some(180 + T.down_secs));

        // A stop of 1700 s for a Z report, inside its limit, then the start: confirmed, never failed.
        let mut w = Watch::new(V);
        for at in 0..1700 {
            assert_eq!(w.step(at, pending(at), None, &T), Verdict::Wait, "stopping at {at} s");
        }
        let mut verdict = Verdict::Wait;
        for at in 1700..=1700 + T.clean_secs + 5 {
            verdict = w.step(at, up_win(9), healthy(at - 1700), &T);
            assert!(!matches!(verdict, Verdict::Failed(_)), "{verdict:?} at {at} s");
            if verdict == Verdict::Confirmed {
                break;
            }
        }
        assert_eq!(verdict, Verdict::Confirmed);
    }

    #[test]
    fn a_service_that_stays_down_goes_back() {
        let mut w = Watch::new(V);
        // Exit 7 on Linux: systemd does not restart it, so nothing ever runs.
        assert_eq!(w.step(0, DOWN, None, &T), Verdict::Wait);
        assert_eq!(w.step(100, DOWN, None, &T), Verdict::Wait);
        assert!(matches!(w.step(180, DOWN, None, &T), Verdict::Failed(r) if r.contains("not been running")));

        // Down for a while, then up: the clock restarts.
        let mut w = Watch::new(V);
        assert_eq!(w.step(170, DOWN, None, &T), Verdict::Wait);
        assert_eq!(w.step(171, up(5), None, &T), Verdict::Wait);
        assert_eq!(w.step(300, DOWN, None, &T), Verdict::Wait);
    }

    #[test]
    fn running_without_ever_being_clean_goes_back_at_the_deadline() {
        // The supervisor stays up and the API crashes over and over: the PID never changes.
        let mut w = Watch::new(V);
        for at in (0..1200).step_by(30) {
            assert_eq!(w.step(at, up(7), Some(Health { handed_over: false, uptime_secs: at, api_serving_secs: Some(3), version: Some(V.into()), api: None }), &T), Verdict::Wait, "at {at}");
        }
        assert!(matches!(w.step(1200, up(7), Some(Health { handed_over: false, uptime_secs: 1200, api_serving_secs: None, version: Some(V.into()), api: None }), &T), Verdict::Failed(r) if r == "it did not run cleanly for 5 minutes within 20 minutes"));
        // A tuned watch says seconds, never "0 minutes".
        let short = Tuning { clean_secs: 30, deadline_secs: 180, ..T };
        assert!(matches!(Watch::new(V).step(180, up(7), None, &short), Verdict::Failed(r) if r == "it did not run cleanly for 30 seconds within 3 minutes"));
    }

    /// B44: a supervisor that counts its API. `exits` at how many seconds ago, and the time not served.
    fn counted(at: u64, serving: Option<u64>, exits_at: &[u64], not_serving: Option<u64>) -> Option<Health> {
        Some(Health { handed_over: false,
            uptime_secs: at,
            api_serving_secs: serving,
            version: Some(V.into()),
            api: Some(ApiCounts { exits: exits_at.len() as u32, exit_secs_ago: exits_at.iter().map(|e| at - e).collect(), not_serving_secs: not_serving, stop_asked: None, judged: None }),
        })
    }

    /// B44: a supervisor whose API it asked to stop `asked_at`, with that pause's limit, the API not
    /// serving meanwhile.
    fn stop_asked(at: u64, asked_at: u64, limit: u64) -> Option<Health> {
        let mut h = counted(at, None, &[], None);
        if let Some(a) = h.as_mut().and_then(|h| h.api.as_mut()) {
            a.stop_asked = Some((at - asked_at, limit));
        }
        h
    }

    /// B44 (the fresh review of #1370, F8): an asked stop of the API alone that waits 25 minutes for
    /// a fiscal operation, under a supervisor that pauses for it, then a start that serves: the
    /// watch's deadline stands still for it as for a service's stop, and the version is confirmed.
    #[test]
    fn an_asked_api_stop_of_25_minutes_fails_no_version() {
        let mut w = Watch::new(V);
        for at in (0..60).step_by(10) {
            assert_eq!(w.step(at, up(7), counted(at, Some(at + 1), &[], None), &T), Verdict::Wait, "at {at}");
        }
        // Asked at 60; while it runs, the limit is the child's longest stop and the start's time.
        for at in (60..1560).step_by(10) {
            assert_eq!(w.step(at, up(7), stop_asked(at, 60, 5 + 1725 + 1725 + 180), &T), Verdict::Wait, "the stop at {at}");
        }
        // It ended at 1560: the limit is its real time and the start's; it serves at 1580.
        assert_eq!(w.step(1570, up(7), stop_asked(1570, 60, 1500 + 180), &T), Verdict::Wait);
        let mut at = 1580;
        loop {
            match w.step(at, up(7), counted(at, Some(at - 1580), &[], None), &T) {
                Verdict::Wait if at < 1580 + 300 => at += 10,
                v => {
                    assert_eq!((v, at), (Verdict::Confirmed, 1580 + 300), "five clean minutes after the start");
                    break;
                }
            }
        }
        // As the supervisor says it.
        let s = serde_json::json!({ "uptimeSecs": 99, "api": { "ok": false }, "apiWatch": { "exits": 0, "stopAskedSecs": 12, "stopAskedLimitSecs": 3635 } });
        assert_eq!(health_from(&s).and_then(|h| h.api).and_then(|a| a.stop_asked), Some((12, 3635)));
    }

    /// B44 (the fresh review of #1370, F8): the pause for an asked stop of the API is bounded. A start
    /// that never serves fails once the supervisor's pause ran out; a stop that hangs, past
    /// [`LONGEST_STOP_SECS`], fails at the deadline counted from there; and another version's
    /// supervisor stands nothing still.
    #[test]
    fn a_hung_asked_api_stop_still_fails_the_version() {
        // The stop ended at 100 (limit 40 + 180 s), and the start never serves: the supervisor's pause
        // runs out at 280 and the time not served counts from the ask.
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up(7), counted(0, Some(1), &[], None), &T), Verdict::Wait);
        for at in (60..280).step_by(10) {
            assert_eq!(w.step(at, up(7), stop_asked(at, 60, 220), &T), Verdict::Wait, "at {at}");
        }
        assert!(matches!(w.step(280, up(7), counted(280, None, &[], Some(220)), &T), Verdict::Failed(r) if r == "its API has not served for 220 seconds"));

        // A stop that never ends: the watch stands still for LONGEST_STOP_SECS of it, then counts on,
        // and the deadline (20 minutes of the watch's own time) fails it.
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up(7), counted(0, Some(1), &[], None), &T), Verdict::Wait);
        let fails = 60 + LONGEST_STOP_SECS + (T.deadline_secs - 60);
        let mut at = 60;
        let verdict = loop {
            // A limit past LONGEST_STOP_SECS (a supervisor's today is 3635 s at most, below it).
            match w.step(at, up(7), stop_asked(at, 60, LONGEST_STOP_SECS + 600), &T) {
                Verdict::Wait if at < 10 * 3600 => at += 10,
                v => break v,
            }
        };
        assert!(matches!(&verdict, Verdict::Failed(r) if r.starts_with("it did not run cleanly")), "{verdict:?}");
        assert_eq!(at, fails, "{LONGEST_STOP_SECS} s stood still, then the deadline");

        // Another version's supervisor stands nothing still: it is judged as one (#1062).
        let mut w = Watch::new(V);
        let other = |at: u64| {
            let mut h = stop_asked(at, 50, 3635);
            h.as_mut().unwrap().version = Some("9.9.9".into());
            h
        };
        assert_eq!(w.step(60, up(7), other(60), &T), Verdict::Wait);
        assert!(matches!(w.step(100, up(7), other(100), &T), Verdict::AwaitsRestart { .. }));
    }

    /// B44: the API exits three times within ten minutes under a supervisor that runs, whose process
    /// never changes: the version fails in minutes, by the numbers a service's crash loop fails by,
    /// and no longer at the twentieth minute.
    #[test]
    fn three_exits_of_the_api_in_ten_minutes_fail_it_under_a_supervisor_that_runs() {
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up(7), counted(0, None, &[], None), &T), Verdict::Wait);
        assert_eq!(w.step(30, up(7), counted(30, Some(10), &[], None), &T), Verdict::Wait);
        assert_eq!(w.step(60, up(7), counted(60, None, &[50], Some(10)), &T), Verdict::Wait);
        // Read again and again, an exit counts once.
        assert_eq!(w.step(61, up(7), counted(61, None, &[50], Some(11)), &T), Verdict::Wait);
        assert_eq!(w.step(120, up(7), counted(120, Some(5), &[50, 110], None), &T), Verdict::Wait);
        assert!(matches!(w.step(200, up(7), counted(200, None, &[50, 110, 190], Some(10)), &T), Verdict::Failed(r) if r == "its API exited 3 times within 10 minutes"));

        // Spread wider than the window, they are no loop.
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up(7), counted(0, None, &[], None), &T), Verdict::Wait);
        assert_eq!(w.step(100, up(7), counted(100, Some(1), &[90], None), &T), Verdict::Wait);
        assert_eq!(w.step(500, up(7), counted(500, Some(1), &[90, 490], None), &T), Verdict::Wait);
        assert_eq!(w.step(800, up(7), counted(800, Some(1), &[90, 490, 790], None), &T), Verdict::Wait, "the exit at 90 s is out of the window");

        // Two looks apart, two exits between them: both count.
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up(7), counted(0, None, &[], None), &T), Verdict::Wait);
        assert_eq!(w.step(40, up(7), counted(40, Some(1), &[10], None), &T), Verdict::Wait);
        assert!(matches!(w.step(90, up(7), counted(90, Some(1), &[10, 60, 80], None), &T), Verdict::Failed(r) if r.contains("exited 3 times")));
    }

    /// B44: a helper that begins to watch a supervisor already running (its own run ended inside the
    /// watch, and the next takes it up) counts the exits before it by their age, inside the window
    /// only. A new supervisor process counts from its own first exit.
    #[test]
    fn exits_before_the_watch_count_by_their_age_and_a_new_supervisor_starts_its_own() {
        let mut w = Watch::new(V);
        let h = Some(Health { handed_over: false, uptime_secs: 900, api_serving_secs: Some(5), version: Some(V.into()), api: Some(ApiCounts { exits: 4, exit_secs_ago: vec![800, 700, 300, 20], not_serving_secs: None, stop_asked: None, judged: None }) });
        assert_eq!(w.step(0, up(7), h, &T), Verdict::Wait, "800 and 700 s ago are out of the window: two in it");
        let h = Some(Health { handed_over: false, uptime_secs: 910, api_serving_secs: Some(1), version: Some(V.into()), api: Some(ApiCounts { exits: 5, exit_secs_ago: vec![810, 710, 310, 30, 3], not_serving_secs: None, stop_asked: None, judged: None }) });
        assert!(matches!(w.step(10, up(7), h, &T), Verdict::Failed(r) if r.contains("exited 3 times")), "the next exit makes three within the window");

        // Another PID: the service restarted, a new supervisor whose count starts at 0. Its two exits
        // and the one before count in the window, and none twice.
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up(7), counted(0, None, &[], None), &T), Verdict::Wait);
        assert_eq!(w.step(20, up(7), counted(20, Some(1), &[10], None), &T), Verdict::Wait);
        assert_eq!(w.step(40, up(8), counted(5, None, &[], None), &T), Verdict::Wait);
        assert_eq!(w.step(60, up(8), counted(25, None, &[20], None), &T), Verdict::Wait);
        assert!(matches!(w.step(70, up(8), counted(35, None, &[20, 30], None), &T), Verdict::Failed(r) if r.contains("exited 3 times")));
    }

    /// B44: three minutes with no API that serves, under a supervisor that runs, fail the version, as
    /// three minutes with the service not running do.
    #[test]
    fn three_minutes_with_no_api_that_serves_fail_it() {
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up(7), counted(0, Some(1), &[], None), &T), Verdict::Wait);
        assert_eq!(w.step(100, up(7), counted(100, None, &[], Some(1)), &T), Verdict::Wait);
        assert_eq!(w.step(278, up(7), counted(278, None, &[], Some(179)), &T), Verdict::Wait);
        assert!(matches!(w.step(279, up(7), counted(279, None, &[], Some(180)), &T), Verdict::Failed(r) if r == "its API has not served for 180 seconds"));
    }

    /// B44: the supervisor runs fine and its API never serves. Uptime alone confirms nothing: an API
    /// that exits again and again is gone back from at its third exit; one alive and never serving
    /// (its first start may run the migrations of every release skipped) at the deadline, as before.
    #[test]
    fn a_supervisor_that_runs_fine_with_an_api_that_never_serves_is_never_confirmed() {
        let mut w = Watch::new(V);
        let mut exits = vec![];
        let mut verdict = Verdict::Wait;
        for at in (0..1200).step_by(5) {
            if at % 40 == 35 {
                exits.push(at);
            }
            verdict = w.step(at, up(7), counted(at, None, &exits, None), &T);
            if verdict != Verdict::Wait {
                assert_eq!(at, 115, "the third exit, at {at} s");
                break;
            }
        }
        assert!(matches!(verdict, Verdict::Failed(r) if r.contains("exited 3 times")));

        let mut w = Watch::new(V);
        for at in (0..1200).step_by(30) {
            assert_eq!(w.step(at, up(7), counted(at, None, &[], None), &T), Verdict::Wait, "at {at}");
        }
        assert!(matches!(w.step(1200, up(7), counted(1200, None, &[], None), &T), Verdict::Failed(r) if r.contains("did not run cleanly")));
    }

    /// B44: the counts of a supervisor of another version are not the watched one's, and the counts
    /// of a supervisor that says nothing of them (from before B44) leave the watch as it was.
    #[test]
    fn the_counts_of_another_version_or_none_change_nothing() {
        let mut w = Watch::new(V);
        let other = Some(Health { handed_over: false, uptime_secs: 900, api_serving_secs: None, version: Some("1.0.0".into()), api: Some(ApiCounts { exits: 9, exit_secs_ago: vec![1, 2, 3], not_serving_secs: Some(900), stop_asked: None, judged: None }) });
        assert_eq!(w.step(0, up(7), other, &T), Verdict::Wait);
        let mut w = Watch::new(V);
        assert_eq!(w.step(0, up(7), healthy(1), &T), Verdict::Wait);
        assert_eq!(w.step(600, up(7), healthy(600), &T), Verdict::Confirmed);
    }

    /// B44: the status read as health carries the counts, and the word the tills' turn reads is
    /// unknown from a supervisor that does not say it, never clean.
    #[test]
    fn the_counts_and_the_word_are_read_from_the_status() {
        let s = serde_json::json!({
            "uptimeSecs": 400, "homeVersion": V, "api": { "ok": true, "uptimeSecs": 100 },
            "apiWatch": { "exits": 2, "exitSecsAgo": [300, 120], "served": true, "notServingSecs": null, "underWatch": true, "cleanSecs": 300 },
        });
        assert_eq!(health_from(&s).and_then(|h| h.api), Some(ApiCounts { exits: 2, exit_secs_ago: vec![300, 120], not_serving_secs: None, stop_asked: None, judged: None }));
        assert_eq!(under_watch(&s), Some(true));
        let clean = serde_json::json!({ "apiWatch": { "exits": 0, "exitSecsAgo": [], "notServingSecs": 4, "underWatch": false } });
        assert_eq!(health_from(&serde_json::json!({ "uptimeSecs": 1, "apiWatch": clean["apiWatch"] })).and_then(|h| h.api).and_then(|a| a.not_serving_secs), Some(4));
        assert_eq!(under_watch(&clean), Some(false));
        let before = serde_json::json!({ "uptimeSecs": 400, "homeVersion": V, "api": { "ok": true, "uptimeSecs": 100 } });
        assert_eq!(health_from(&before).and_then(|h| h.api), None);
        assert_eq!(under_watch(&before), None, "unknown, never clean");
        assert_eq!(under_watch(&serde_json::json!({ "apiWatch": null })), None);
    }

    #[test]
    fn a_supervisor_that_does_not_answer_is_no_health_and_no_panic() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let nowhere = if cfg!(windows) { r"\\.\pipe\lgr-server-nobody-here".to_string() } else { std::env::temp_dir().join("lgr-server-nobody-here.sock").display().to_string() };
        assert_eq!(health(&rt, &nowhere), None);
    }

    /// A real supervisor channel: the status a running supervisor gives, read as health.
    #[test]
    fn a_supervisors_status_is_read_as_health() {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
        let endpoint = if cfg!(windows) {
            format!(r"\\.\pipe\lgr-server-helper-test-{}", std::process::id())
        } else {
            std::env::temp_dir().join(format!("lgr-server-helper-test-{}.sock", std::process::id())).display().to_string()
        };
        let (tx, mut rx) = tokio::sync::mpsc::channel::<crate::ipc::Call>(4);
        let serve_at = endpoint.clone();
        rt.spawn(async move {
            let _ = crate::ipc::serve(&serve_at, tx).await;
        });
        rt.spawn(async move {
            while let Some((_, answer)) = rx.recv().await {
                let _ = answer.send(crate::ipc::Response::status(serde_json::json!({
                    "uptimeSecs": 400,
                    "homeVersion": "1.1.0",
                    "children": [{ "name": "mongod", "state": "running", "sinceSecs": 400 }, { "name": "api", "state": "running", "sinceSecs": 395 }],
                    "api": { "ok": true, "uptimeSecs": 390 },
                })));
            }
        });
        let mut got = None;
        for _ in 0..50 {
            got = health(&rt, &endpoint);
            if got.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(got, Some(Health { handed_over: false, uptime_secs: 400, api_serving_secs: Some(390), version: Some("1.1.0".into()), api: None }));
    }

    /// The first 0.1.4 rollback lane: the API's process ran, its control socket never answered (it
    /// waited for the migration lock a stopped start had left), and the helper called it running.
    #[test]
    fn an_api_alive_and_not_serving_is_no_clean_run() {
        let alive_only = serde_json::json!({
            "uptimeSecs": 400,
            "children": [{ "name": "api", "state": "running", "sinceSecs": 395 }],
            "api": { "error": "connecting to /var/lib/lgr/run/api.sock: Connection refused" },
        });
        assert_eq!(health_from(&alive_only), Some(Health { handed_over: false, uptime_secs: 400, api_serving_secs: None, version: None, api: None }));
        let stopping = serde_json::json!({ "uptimeSecs": 400, "api": { "ok": false, "stopping": true, "uptimeSecs": 380 } });
        assert_eq!(health_from(&stopping), Some(Health { handed_over: false, uptime_secs: 400, api_serving_secs: None, version: None, api: None }));
        let serving = serde_json::json!({ "uptimeSecs": 400, "api": { "ok": true, "uptimeSecs": 380 } });
        assert_eq!(health_from(&serving), Some(Health { handed_over: false, uptime_secs: 400, api_serving_secs: Some(380), version: None, api: None }));
        // And a watch never confirms the first, however long its process runs.
        let mut w = Watch::new(V);
        for at in (0..1200).step_by(60) {
            assert_eq!(w.step(at, up(7), health_from(&serde_json::json!({ "uptimeSecs": at, "homeVersion": V, "api": { "error": "refused" } })), &T), Verdict::Wait, "at {at}");
        }
        assert!(matches!(w.step(1200, up(7), None, &T), Verdict::Failed(r) if r.contains("did not run cleanly")));
    }

    fn offer(target: serde_json::Value) -> serde_json::Value {
        serde_json::json!({ "version": "0.2.0", "minVersion": "", "targets": { install::this_target(): target } })
    }
    fn target() -> serde_json::Value {
        serde_json::json!({ "bundle": { "name": "lgr-server-0.2.0-x86_64.zip", "size": 1234 }, "signature": "c2ln", "platform": "-----BEGIN PGP SIGNATURE-----", "sha256": "AB".repeat(32) })
    }

    #[test]
    fn an_offer_is_taken_only_whole_and_sane() {
        let o = offer_from(&offer(target())).unwrap();
        assert_eq!((o.version.as_str(), o.name.as_str(), o.size), ("0.2.0", "lgr-server-0.2.0-x86_64.zip", 1234));
        assert_eq!(o.sha256, "ab".repeat(32), "compared lower-case");
        // A name that is a path, or hidden; no size, or too large; no sha256; another machine's.
        for name in ["../lgr-server.zip", "a/b.zip", ".hidden.zip", "a\\b.zip", ""] {
            let mut t = target();
            t["bundle"]["name"] = name.into();
            assert!(offer_from(&offer(t)).is_none(), "{name:?}");
        }
        for size in [serde_json::json!(0), serde_json::json!(MAX_BUNDLE + 1), serde_json::json!("12")] {
            let mut t = target();
            t["bundle"]["size"] = size.clone();
            assert!(offer_from(&offer(t)).is_none(), "{size}");
        }
        let mut t = target();
        t["sha256"] = "not-a-hash".into();
        assert!(offer_from(&offer(t)).is_none());
        assert!(offer_from(&serde_json::json!({ "version": "0.2.0", "targets": { "some-other-target": target() } })).is_none());
        let mut o = offer(target());
        o["version"] = "latest".into();
        assert!(offer_from(&o).is_none());
    }

    /// FR-20.149: a release with no build for this machine is a look that found nothing to try, and no failed attempt; an
    /// answer that is none stays one.
    #[test]
    fn a_release_with_no_build_for_this_machine_is_no_failed_attempt() {
        for targets in [serde_json::json!({}), serde_json::json!({ "some-other-target": target() })] {
            assert!(offered(&serde_json::json!({ "version": "0.2.0", "targets": targets })).unwrap().is_none());
        }
        assert_eq!(offered(&offer(target())).unwrap().unwrap().version, "0.2.0");
        let mut broken = target();
        broken["sha256"] = "not-a-hash".into();
        for answer in [offer(broken), serde_json::json!({}), serde_json::json!({ "version": "0.2.0" }), serde_json::json!({ "targets": {} })] {
            assert!(offered(&answer).is_err(), "{answer}");
        }
        // The look returns `Ok(false)` for it before it names a version tried: nothing is recorded.
        let code = include_str!("helper.rs").replace("\r\n", "\n");
        let look = &code[code.find("\nfn try_update(").unwrap()..];
        let (nothing, tried) = (look.find("let Some(offer) = offered(&body)? else {").expect("asked"), look.find("*tried = Some(").unwrap());
        assert!(nothing < tried && look[nothing..tried].contains("return Ok(false);"));
    }

    #[test]
    fn tuning_cannot_make_a_watch_that_sees_nothing() {
        let t = tempfile::tempdir().unwrap();
        let root = Root(t.path().to_path_buf());
        std::fs::create_dir_all(root.update()).unwrap();
        std::fs::write(root.update().join("helper.json"), r#"{"cleanSecs":0,"deadlineSecs":1,"crashLimit":0}"#).unwrap();
        let tuned = Tuning::load(&root);
        assert!(tuned.clean_secs >= 10 && tuned.deadline_secs > tuned.clean_secs && tuned.crash_limit >= 2);
        std::fs::write(root.update().join("helper.json"), "not json").unwrap();
        assert_eq!(Tuning::load(&root), Tuning::default());
    }

    /// FR-20.12: in a container `update apply` says how an image is updated, instead of switching to a
    /// version nothing would watch, and that the container's next recreation would throw away.
    #[test]
    fn a_container_is_told_it_updates_by_its_tag() {
        let m = unwatched(Some("ghcr.io/roomler/lgr-server"));
        assert!(m.starts_with("this server runs from the image ghcr.io/roomler/lgr-server"), "{m}");
        assert!(m.contains("then run ghcr.io/roomler/lgr-server:<version>"), "{m}");
        assert!(unwatched(None).contains("no systemd"));
        assert_eq!(unwatched(Some("")), unwatched(None));
    }

    #[test]
    fn the_helper_trusts_its_own_ca_and_the_one_the_service_is_configured_with() {
        use crate::https::ExtraCa;
        use crate::service_env::Setting;
        let own = |f: &str| Some(ExtraCa { file: PathBuf::from(f), named_by: "LGR_SERVER_EXTRA_CA".into() });
        let unit = |v: &str| Ok(Some(Setting { value: v.into(), named_by: "lgr-server.service's Environment=".into() }));
        // #965: an administrator named it on the service only, as the docs say.
        assert_eq!(extra_cas(None, unit("/etc/ssl/corp-ca.pem")), [ExtraCa { file: PathBuf::from("/etc/ssl/corp-ca.pem"), named_by: "lgr-server.service's Environment=".into() }]);
        // On both, the same file: trusted once. Two files: both.
        assert_eq!(extra_cas(own("/etc/ssl/corp-ca.pem"), unit("/etc/ssl/corp-ca.pem")), own("/etc/ssl/corp-ca.pem").into_iter().collect::<Vec<_>>());
        assert_eq!(extra_cas(own("/etc/a.pem"), unit("/etc/b.pem")).iter().map(|c| c.file.to_string_lossy().into_owned()).collect::<Vec<_>>(), ["/etc/a.pem", "/etc/b.pem"]);
        // Named by neither, emptied, or the configuration unreadable: the helper's own, if any.
        assert!(extra_cas(None, Ok(None)).is_empty());
        assert!(extra_cas(None, unit("")).is_empty());
        assert_eq!(extra_cas(own("/etc/a.pem"), Err(anyhow::anyhow!("systemctl: no bus"))), own("/etc/a.pem").into_iter().collect::<Vec<_>>());
    }

    /// FR-20 P1-2: what a package's install does once its plan is known. ⚠ After a refusal, nothing:
    /// a refused bundle that stops, restarts or starts a server, saves the state or writes a pointer
    /// fails here, with `--start` and without it.
    #[test]
    fn a_refused_plan_is_followed_by_nothing_and_every_other_plan_keeps_its_order() {
        use Step::*;
        for refused in [Plan::Refused("its database is mongod 9.0.1, which opens data compatible with 8.0 and 9.0".into()), Plan::Refused("1.0.0 is not newer than 1.1.0: an update is never a downgrade".into())] {
            for start in [false, true] {
                assert_eq!(package_steps(&refused, start, start, false), Vec::<Step>::new(), "{refused:?}, --start: {start}");
            }
        }
        // A package's own install (no --start): the attempt is marked before the pointer moves, and
        // nothing is stopped or started.
        let attempt = Plan::Attempt { from: "1.0.0".into() };
        assert_eq!(package_steps(&attempt, false, false, false), vec![Save, PointService { first: false }, PointHelper]);
        // #1414 (F5): with --start while the service runs, never a stop here: marked, the helper
        // pointed, and the switch handed to it (it stops, points and restarts the service).
        assert_eq!(package_steps(&attempt, true, true, false), vec![Save, PointHelper, HandOver]);
        // With nothing running: pointed and started here, then the helper.
        assert_eq!(package_steps(&attempt, true, false, false), vec![Save, PointService { first: false }, PointHelper, Start, HandOver]);
        // macOS: no helper comes with the service's start, so the package starts it, once the pointer moved;
        // and only for a version that is to be watched.
        assert_eq!(package_steps(&attempt, false, false, true), vec![Save, PointService { first: false }, PointHelper, HandOver]);
        assert_eq!(package_steps(&attempt, true, true, true), package_steps(&attempt, true, true, false));
        for plan in [Plan::Same, Plan::First, Plan::Refused("older".into())] {
            assert_eq!(package_steps(&plan, false, false, true), package_steps(&plan, false, false, false));
        }
        // The same version again is pointed at again (a repair), and a first install is the one
        // that sets up the data directory with the service.
        assert_eq!(package_steps(&Plan::Same, false, false, false), vec![Save, PointService { first: false }, PointHelper]);
        assert_eq!(package_steps(&Plan::First, false, false, false), vec![Save, PointService { first: true }, PointHelper]);
        assert_eq!(package_steps(&Plan::First, true, false, false), vec![Save, PointService { first: true }, PointHelper, Start, HandOver]);
        // While the service runs, --start never points it here: the helper does, after its own stop.
        for plan in [attempt, Plan::Same] {
            let steps = package_steps(&plan, true, true, false);
            assert!(steps.ends_with(&[HandOver]) && !steps.iter().any(|s| matches!(s, PointService { .. } | Start)), "{plan:?}: {steps:?}");
        }
    }

    /// FR-20 P1-2: a bundle whose database would not open this server's data is refused where a
    /// downgrade is, and the refusal changes nothing but the last attempt, which says why.
    #[test]
    fn a_bundle_whose_database_does_not_open_the_data_is_refused_and_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        let lay = |version: &str, mongod: &str, opens: &[&str]| {
            let d = root.version_dir(version);
            std::fs::create_dir_all(&d).unwrap();
            let home = serde_json::json!({ "name": "lgr-server", "version": version, "target": install::this_target(), "mongod": mongod, "mongodOpens": opens, "files": 1, "bytes": 0 });
            std::fs::write(d.join(install::MANIFEST), home.to_string()).unwrap();
        };
        lay("1.0.0", "7.0.30", &["6.0", "7.0"]);
        lay("1.0.1", "7.0.30", &["6.0", "7.0"]);
        lay("1.2.0", "9.0.1", &["8.0", "9.0"]);
        std::fs::create_dir_all(root.update()).unwrap();
        let state = UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() };
        state.save(&root).unwrap();
        let on_disk = || std::fs::read(root.state_file()).unwrap();
        let before = on_disk();
        let attempt = |v: &str| install::plan(&state, v, true);
        let data = || Data::said("7.0");

        // The same release: the plan stands, the data's version is not even asked, nothing is recorded.
        let plan = judged(&root, &state, "1.0.1", attempt("1.0.1"), &|| panic!("not asked"));
        assert_eq!(plan, Plan::Attempt { from: "1.0.0".into() });
        assert_eq!(install::LastAttempt::load(&root), None);
        // A server that supervises no database (the operator's own): the plan stands for a bundle
        // two releases ahead too, whose mongod is never started there, and nothing is recorded.
        assert_eq!(judged(&root, &state, "1.2.0", attempt("1.2.0"), &|| Data::NotSupervised), Plan::Attempt { from: "1.0.0".into() });
        assert_eq!(install::LastAttempt::load(&root), None);

        // Two releases ahead of the data: refused, as a downgrade is.
        let plan = judged(&root, &state, "1.2.0", attempt("1.2.0"), &data);
        let Plan::Refused(why) = &plan else { panic!("{plan:?}") };
        assert!(why.contains("mongod 9.0.1") && why.contains("more than one release ahead"), "{why}");
        // ⚠ Nothing changed: what a refused plan applies is the state as it was, and its file is untouched.
        assert_eq!(install::apply(&state, "1.2.0", &plan, "package"), state);
        assert_eq!(on_disk(), before);
        // The reason is the last attempt's, which the status shows for the version global offers ...
        let last = install::LastAttempt::load(&root).unwrap();
        assert_eq!((last.version.as_str(), last.error.as_deref()), ("1.2.0", Some(why.as_str())));
        assert!(crate::updates::failure_for("1.2.0", Some(&last), None).is_some());
        // ... and, recorded as a refusal, with no offer at all, for as long as an older version runs.
        assert!(last.refused);
        assert_eq!(crate::updates::refused_of("1.0.0", Some(&last))["reason"], why.as_str());
        assert!(crate::updates::refused_of("1.2.0", Some(&last)).is_null());

        // A server that does not say what its data is compatible with: refused, never guessed.
        assert!(matches!(judged(&root, &state, "1.2.0", attempt("1.2.0"), &|| Data::NotSaid), Plan::Refused(why) if why.contains("did not say")));
        // What is not an attempt is not judged: a first install, the same version, a refusal already.
        // For a first install this is today's behaviour, over data that exists too: it is on the
        // list of what another release of the database has to bring, at the tripwire in `mongod.rs`
        // (`the_packaged_mongod_is_the_release_the_routine_was_proven_on`).
        for plan in [Plan::First, Plan::Same, Plan::Refused("an update is never a downgrade".into())] {
            assert_eq!(judged(&root, &state, "1.2.0", plan.clone(), &|| panic!("not asked")), plan);
        }
    }

    /// FR-20 P1-2: the three answers a running server gives for its data, read strictly off its
    /// status: a version, nothing said, and no supervised database.
    #[test]
    fn a_servers_status_says_a_version_nothing_or_that_it_supervises_no_database() {
        // A version: what the routine wrote from the database's own answer.
        assert_eq!(compatibility_from(&serde_json::json!({ "database": { "compatibility": "7.0" } })), Data::Says(Series(7, 0)));
        assert_eq!(compatibility_from(&serde_json::json!({ "database": { "version": "8.0.4", "compatibility": "7.0", "binaries": "8.0", "state": "waiting" } })), Data::Says(Series(7, 0)));
        // No supervised database: the supervisor's own words for it, whatever else the object holds.
        assert_eq!(compatibility_from(&serde_json::json!({ "database": crate::fcv::status_external() })), Data::NotSupervised);
        assert_eq!(compatibility_from(&serde_json::json!({ "database": { "state": "external", "compatibility": "7.0" } })), Data::NotSupervised);
        // Nothing said: no status, a server from before the routine, a database that has not
        // answered, a version that is not one, and a state that only resembles the word.
        for none in [
            serde_json::json!({}),
            serde_json::json!({ "database": null }),
            serde_json::json!({ "database": { "compatibility": null } }),
            serde_json::json!({ "database": { "compatibility": null, "state": "unknown" } }),
            serde_json::json!({ "database": { "compatibility": "7.0.30" } }),
            serde_json::json!({ "database": { "state": "External" } }),
            serde_json::json!({ "database": "external" }),
            serde_json::json!({ "state": "external" }),
        ] {
            assert_eq!(compatibility_from(&none), Data::NotSaid, "{none}");
        }
    }

    // ── What a switch asks of the machine ──────────────────────────────────────────────────────

    /// How long a test gives a lock that was just let go to become free. ⚠ On Linux a process
    /// another test starts at that moment holds a copy of every file then open until its `exec`,
    /// the lock's file among them, and the lock stays held until then. A take with no wait right
    /// after a release failed this way in CI (#1071).
    const LET_GO: Duration = Duration::from_secs(10);

    /// The tests' machine. ⚠ It reaches nothing: no service manager, no supervisor. It answers
    /// what a test told it to and records what it was asked, in order, each with whether the update
    /// lock was held at that moment. A change of the update state on disk is recorded where it
    /// happened, in a few words.
    /// #1414 (W2): what a scripted run of the helper does to the tests' machine once started.
    type HelperRun = Box<dyn Fn(&Recorded)>;

    struct Recorded {
        root: Root,
        /// The version the service is pointed at, and whether it runs.
        service: Option<String>,
        running: bool,
        /// What the running server says of its data. ⚠ Unless a test says otherwise it panics: a
        /// path that is never judged never asks.
        data: Box<dyn Fn() -> crate::fcv::Data>,
        /// The gate's answers in turn: the last one stands for every question after it.
        gate: Vec<std::result::Result<(), String>>,
        gates_asked: std::cell::Cell<usize>,
        /// FR-20.137: the handover's gate, its answers in turn likewise; and the supervisor's status.
        handover_gate: Vec<HandoverGate>,
        handover_gates_asked: std::cell::Cell<usize>,
        /// FR-20.150: the backups at work at each look, the last for good.
        backups_at_work: std::cell::RefCell<Vec<Option<Vec<u64>>>>,
        says: serde_json::Value,
        /// FR-20.152: the API's word on the ask that is about to be marked; None: no answer.
        stands_still: Option<bool>,
        /// And its status once the update lock is held, where it is another by then.
        says_under_the_lock: Option<serde_json::Value>,
        /// FR-20.138: the standby's answer, the handover's, and who serves, in turn, the last one standing.
        stands: std::result::Result<(), by_handover::Off>,
        handed: Option<std::result::Result<(), by_handover::Off>>,
        serves: Vec<by_handover::Api>,
        looks: std::cell::Cell<usize>,
        paused: std::cell::Cell<Duration>,
        /// FR-20.140: a real supervisor's endpoint, asked for all that a handover asks of it.
        pipe: Option<String>,
        backup: std::result::Result<(), String>,
        /// What the backup does before it answers: nothing, or what a test holds it on, the way a
        /// long backup holds the automatic update.
        during_backup: Box<dyn Fn()>,
        /// FR-20.146: from the backup on, the supervisor's status and the version the service names.
        after_backup: Option<(serde_json::Value, String)>,
        /// And from the restart on: what it says while it stops, for how many seconds, and then.
        after_restart: Option<(serde_json::Value, u64, serde_json::Value)>,
        /// The helper is killed here: after the stop of a switch, or inside a restart that stops first.
        killed: Option<&'static str>,
        asked: std::cell::RefCell<Vec<(String, bool)>>,
        /// FR-20.130: each time a package's install set Windows' active hours, and whether as a first one.
        hours: std::cell::RefCell<Vec<bool>>,
        state: std::cell::RefCell<Option<Vec<u8>>>,
        /// B47: the tills the API names, or None for an API that gives no answer.
        tills: Option<Vec<crate::updates::Till>>,
        /// B47 mend (F1): the stop for a switch fails, as a service that does not stop does.
        fail_stop: bool,
        /// B47 mend 3 (F-A): the version the supervisor that answers runs; None: none answers.
        answers: Option<String>,
        /// B47 mend 3 (F-A): the restart fails, as `systemctl` does while systemd's bus is away.
        fail_restart: bool,
        /// B47 mend 5 (F2): whether the service runs since a stop or a restart this world made: a stop
        /// that worked leaves nothing running, a restart that worked runs it; None: `running` holds.
        ran: std::cell::Cell<Option<bool>>,
        /// B47 mend 5 (F2): how many of the next pointings of the service fail.
        fail_point: std::cell::Cell<u32>,
        /// B47 mend 5 (F1): the run of the supervisor that runs, as `supervisor()` answers it.
        supervisor: Option<install::SupervisorRun>,
        /// B47 mend 6: the version a pointing this world made moved the service to; None: `service`.
        pointed: std::cell::RefCell<Option<String>>,
        /// B47 mend 6: Linux's service manager: `stop_for_switch` stops nothing, and a refused
        /// `systemctl restart` leaves what ran running (the default is Windows's SCM, which stops first).
        linux: bool,
        /// B47 mend 6 (F5): how many of the next pointings move the service and then fail on the
        /// firewall rule (Windows: `install_at` done, `netsh` refused).
        fail_rule: std::cell::Cell<u32>,
        /// B47 mend 6 (F2): a refused restart stops the service first (the SCM's restart: a stop, then
        /// a start that is refused), leaving nothing running.
        restart_stops: bool,
        /// B47 mend 6 (F6): the service does not run yet and is coming up (a start under way,
        /// systemd's `RestartSec`): `running()` says no, `stays_down()` says no too.
        coming_up: bool,
        /// The service manager cannot be asked, as while systemd's bus is away: always, or in these seconds of its pauses.
        bus_away: bool,
        away_at: std::ops::Range<u64>,
        /// The helper's own restart, each time it was set.
        kept: std::cell::RefCell<Vec<bool>>,
        /// B47 mend 7 (F1): the helper's start is refused.
        fail_helper: bool,
        /// #1414 (F2): the helper is started, and no run of it takes the mark up.
        not_taken: bool,
        /// #1414 (W2): what a run of the helper does once started, before the caller's `taken` is asked
        /// (scripted by a test): set, the hand-over is taken up exactly when `taken` says so, as
        /// [`handed_over`] takes it; None, `not_taken` answers.
        helper_run: Option<HelperRun>,
        /// #1414 (W2): what the caller's `taken` answered at each hand-over, in order. It is asked at
        /// every hand-over the helper's start was not refused at.
        taken: std::cell::RefCell<Vec<bool>>,
        /// macOS: `starts_unwatched`, and `loaded` when it is asked.
        unwatched: bool,
        loaded: Box<dyn Fn() -> bool>,
    }

    impl Recorded {
        fn on(root: &Root) -> Self {
            Self {
                root: root.clone(),
                service: None,
                running: true,
                data: Box::new(|| panic!("the data's compatibility version was asked, on a path that is never judged")),
                gate: vec![Ok(())],
                gates_asked: Default::default(),
                handover_gate: vec![HandoverGate::Open],
                handover_gates_asked: Default::default(),
                backups_at_work: Default::default(),
                says: serde_json::Value::Null,
                backup: Ok(()),
                during_backup: Box::new(|| {}),
                after_backup: None,
                after_restart: None,
                killed: None,
                asked: Default::default(),
                hours: Default::default(),
                state: std::cell::RefCell::new(std::fs::read(root.state_file()).ok()),
                tills: Some(vec![]),
                fail_stop: false,
                answers: None,
                fail_restart: false,
                ran: Default::default(),
                fail_point: Default::default(),
                supervisor: None,
                pointed: Default::default(),
                linux: false,
                fail_rule: Default::default(),
                restart_stops: false,
                coming_up: false,
                bus_away: false,
                away_at: 0..0,
                kept: Default::default(),
                stands: Ok(()),
                handed: Some(Ok(())),
                serves: vec![by_handover::Api::NoAnswer],
                looks: Default::default(),
                paused: Default::default(),
                pipe: None,
                fail_helper: false,
                not_taken: false,
                stands_still: Some(true),
                says_under_the_lock: None,
                helper_run: None,
                taken: Default::default(),
                unwatched: false,
                loaded: Box::new(|| true),
            }
        }

        /// #1414 (W2): what the caller's `taken` answered at each hand-over, in order.
        fn taken(&self) -> Vec<bool> {
            self.taken.borrow().clone()
        }

        fn since_the_backup(&self) -> Option<&(serde_json::Value, String)> {
            self.after_backup.as_ref().filter(|_| self.asked.borrow().iter().any(|(what, _)| what == "backup"))
        }

        /// The gate's answers, in turn.
        fn gate_says(mut self, answers: &[std::result::Result<(), &str>]) -> Self {
            self.gate = answers.iter().map(|a| a.map_err(str::to_string)).collect();
            self
        }

        /// What the running server answers when it is asked what its data is compatible with.
        fn saying(mut self, data: crate::fcv::Data) -> Self {
            self.data = Box::new(move || data);
            self
        }

        /// Whether the update lock is held now. It leaves nothing behind: a lock nobody ever took
        /// has no file, and is not made here. A lock just let go can look held for a moment
        /// ([`LET_GO`]), so the one call made without the lock, the backup, gives it that long.
        /// Every other call is made under the lock, and a lock that only looks held reads the same.
        fn held(&self, patience: Duration) -> bool {
            self.root.update().join("lock").exists() && Lock::take(&self.root, patience).is_err()
        }

        fn note(&self, what: impl Into<String>) {
            self.noted(what, Duration::ZERO);
        }

        /// [`Recorded::note`], giving a lock just let go `patience` to become free.
        fn noted(&self, what: impl Into<String>, patience: Duration) {
            self.see_the_state();
            self.asked.borrow_mut().push((what.into(), self.held(patience)));
        }

        fn see_the_state(&self) {
            let now = std::fs::read(self.root.state_file()).ok();
            if *self.state.borrow() == now {
                return;
            }
            let said = match now.as_deref().and_then(|b| serde_json::from_slice::<UpdateState>(b).ok()) {
                None => "state: none".to_string(),
                Some(UpdateState { attempting: Some(a), .. }) => format!("state: {} watched, back to {}", a.version, a.from),
                Some(s) => format!("state: {} runs", s.current),
            };
            self.asked.borrow_mut().push((said, self.held(Duration::ZERO)));
            *self.state.borrow_mut() = now;
        }

        /// What it was asked and what the state became, in order.
        fn asked(&self) -> Vec<String> {
            self.see_the_state();
            self.asked.borrow().iter().map(|(what, _)| what.clone()).collect()
        }

        fn all_under_the_lock(&self) -> bool {
            self.asked.borrow().iter().all(|(_, held)| *held)
        }

        /// What it was asked while nobody held the update lock. The state's changes, which it only
        /// saw, are left out.
        fn asked_without_the_lock(&self) -> Vec<String> {
            self.asked.borrow().iter().filter(|(what, held)| !held && !what.starts_with("state: ")).map(|(what, _)| what.clone()).collect()
        }
    }

    fn asks(endpoint: &str) -> Option<serde_json::Value> {
        status_at(&tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap(), endpoint)
    }

    impl World for Recorded {
        fn active_hours(&self, first: bool) {
            self.hours.borrow_mut().push(first);
        }
        fn service_version(&self, _root: &Root) -> Option<String> {
            self.pointed.borrow().clone().or_else(|| self.since_the_backup().map(|(_, names)| names.clone())).or_else(|| self.service.clone())
        }
        fn observed(&self) -> Result<Observed> {
            if self.bus_away || self.away_at.contains(&self.paused.get().as_secs()) {
                anyhow::bail!("Failed to connect to bus");
            }
            let running = self.ran.get().unwrap_or(self.running);
            Ok(Observed { running, stopping: !running && self.coming_up, ..Default::default() })
        }
        fn answering(&self) -> Option<String> {
            self.pipe.as_ref().map_or_else(|| self.answers.clone(), |at| asks(at)?["apiVersion"].as_str().map(str::to_string))
        }
        fn supervisor(&self) -> Option<install::SupervisorRun> {
            self.supervisor.clone()
        }
        fn stop_for_switch(&self) -> Result<()> {
            self.note("stop");
            assert!(install::StartOwed::is_there(&self.root), "a stop with nothing written of the start it owes");
            if self.fail_stop {
                anyhow::bail!("the service did not stop");
            }
            if !self.linux {
                self.ran.set(Some(false));
            }
            assert_ne!(self.killed, Some("stop"), "killed");
            Ok(())
        }
        fn point_service(&self, _root: &Root, version: &str, _data: &Path, first: bool) -> Result<()> {
            self.note(format!("point-service {version}{}", if first { " (first)" } else { "" }));
            if self.fail_point.get() > 0 {
                self.fail_point.set(self.fail_point.get() - 1);
                anyhow::bail!("Access is denied. (os error 5)");
            }
            *self.pointed.borrow_mut() = Some(version.to_string());
            if self.fail_rule.get() > 0 {
                self.fail_rule.set(self.fail_rule.get() - 1);
                anyhow::bail!("netsh could not add the firewall rule: The requested operation requires elevation.");
            }
            Ok(())
        }
        fn point_helper(&self, _root: &Root, version: &str) -> Result<()> {
            self.note(format!("point-helper {version}"));
            Ok(())
        }
        fn keep_helper_restart(&self, on: bool) -> Result<bool> {
            self.kept.borrow_mut().push(on);
            Ok(true)
        }
        fn restart(&self) -> Result<()> {
            self.note("restart");
            assert!(install::StartOwed::is_there(&self.root), "a restart with nothing written of the start it owes");
            if self.killed == Some("restart") {
                self.ran.set(Some(false));
                panic!("killed");
            }
            if self.fail_restart {
                if self.restart_stops {
                    self.ran.set(Some(false));
                }
                anyhow::bail!("Failed to restart lgr-server.service: Transport endpoint is not connected");
            }
            self.ran.set(Some(true));
            Ok(())
        }
        fn hand_over(&self, _root: &Root, taken: &dyn Fn() -> bool) -> Result<HandedOver> {
            self.note("start-helper");
            if self.fail_helper {
                anyhow::bail!("Access is denied. (os error 5)");
            }
            if let Some(run) = &self.helper_run {
                run(self);
            }
            let seen = taken();
            self.taken.borrow_mut().push(seen);
            Ok(match (&self.helper_run, seen) {
                (Some(_), true) => HandedOver::TakenUp,
                (Some(_), false) => HandedOver::NotTaken,
                (None, _) if self.not_taken => HandedOver::NotTaken,
                (None, _) => HandedOver::TakenUp,
            })
        }
        fn starts_unwatched(&self) -> bool {
            self.unwatched
        }
        fn loaded(&self) -> bool {
            (self.loaded)()
        }
        fn unregister(&self) -> Result<()> {
            self.note("unregister");
            Ok(())
        }
        fn data_compatibility(&self) -> crate::fcv::Data {
            self.note("data-compatibility");
            (self.data)()
        }
        fn gate(&self) -> std::result::Result<(), String> {
            self.note("gate");
            let n = self.gates_asked.replace(self.gates_asked.get() + 1);
            self.gate[n.min(self.gate.len() - 1)].clone()
        }
        fn handover_gate(&self) -> HandoverGate {
            self.note("handover-gate");
            let n = self.handover_gates_asked.replace(self.handover_gates_asked.get() + 1);
            self.handover_gate[n.min(self.handover_gate.len() - 1)].clone()
        }
        fn says(&self) -> serde_json::Value {
            if let Some(says) = self.says_under_the_lock.as_ref().filter(|_| Lock::take_within(&self.root, Duration::ZERO).unwrap().is_none()) {
                return says.clone();
            }
            if let Some((stops, secs, then)) = self.after_restart.as_ref().filter(|_| self.asked.borrow().iter().any(|(what, _)| what == "restart")) {
                return if self.paused.get().as_secs() < *secs { stops } else { then }.clone();
            }
            self.pipe.as_ref().map_or_else(|| self.since_the_backup().map_or(&self.says, |(says, _)| says).clone(), |at| asks(at).unwrap_or_default())
        }
        fn take_up(&self, _ask: &str) -> Option<bool> {
            assert!(Lock::take_within(&self.root, Duration::ZERO).unwrap().is_none(), "asked under the update lock");
            self.note("take-up");
            self.stands_still
        }
        fn api(&self) -> by_handover::Api {
            if let Some(at) = &self.pipe {
                return by_handover::Api::read(asks(at).as_ref());
            }
            let n = self.looks.replace(self.looks.get() + 1);
            self.serves[n.min(self.serves.len() - 1)].clone()
        }
        fn stand_by(&self, version: &str) -> std::result::Result<(), by_handover::Off> {
            // A person's way back is made by a turn, which holds the lock.
            let turns = UpdateState::load(&self.root).is_ok_and(|s| s.going_back.is_some());
            self.noted(format!("stand-by {version}"), if turns { Duration::ZERO } else { LET_GO });
            if let Some(at) = &self.pipe {
                return by_handover::stand_by_at(at, version);
            }
            self.stands.clone()
        }
        fn hand_over_api(&self) -> Option<std::result::Result<(), by_handover::Off>> {
            self.note("hand-over");
            if let Some(at) = &self.pipe {
                return by_handover::hand_over_at(at);
            }
            self.handed.clone()
        }
        fn pause(&self, d: Duration) {
            self.paused.set(self.paused.get() + d);
            if self.pipe.is_some() {
                // Long enough for a standby called off to have ended before the next try asks: with less, a loaded computer
                // finds it there and the tries end.
                std::thread::sleep(d.min(Duration::from_secs(3)));
            }
        }
        fn backup(&self) -> Result<()> {
            self.noted("backup", LET_GO);
            (self.during_backup)();
            self.backup.clone().map_err(|e| anyhow::anyhow!(e))
        }
        fn quiet(&self) -> Quiet {
            self.note("quiet");
            Quiet::Idle
        }
        fn tills(&self) -> Option<Vec<crate::updates::Till>> {
            self.note("tills");
            self.tills.clone()
        }
        fn backups_at_work(&self) -> Option<Vec<u64>> {
            let mut looks = self.backups_at_work.borrow_mut();
            if looks.len() > 1 { looks.remove(0) } else { looks.first().cloned().unwrap_or(Some(vec![])) }
        }
    }

    /// B44 W5 (F4 of the review of #1367, row 65; the helper's own unit): a run ended inside an
    /// update's watch, or after it marked a way back and before it made it (in the wait for what is
    /// in flight, by its unit's limit, a SIGKILL or a power cut), is followed by a run that takes the
    /// watch up again: the attempt still marked, or the way back `reconcile` makes, then watched.
    #[test]
    fn a_run_ended_inside_its_watch_or_before_its_way_back_is_taken_up_by_the_next() {
        let homes = [HOMES[0], HOMES[3]];
        let attempt = Attempt { version: "1.2.0".into(), from: "1.0.0".into(), at: 1, by: "helper".into() };
        let watched = UpdateState { current: "1.2.0".into(), last_known_good: "1.0.0".into(), attempting: Some(attempt.clone()), ..Default::default() };

        // Ended inside the update's watch: the attempt is still marked, and the next run watches it.
        let (_dir, root) = installed(&homes, &watched);
        let world = Recorded { service: Some("1.2.0".into()), ..Recorded::on(&root) };
        let moved = reconcile(&root, &watched, &world).unwrap().moved;
        assert_eq!(resumed_watch(&watched, moved), Resumed::Attempt(attempt.clone()));

        // Ended in the wait before the way back: the verdict marked, the service still on 1.2.0. The
        // next run makes the way back, the wait first, and watches the version gone back to.
        let marked = install::rolled_back(&watched, &attempt, "its API exited 3 times within 10 minutes");
        let (_dir, root) = installed(&homes, &marked);
        let world = Recorded { service: Some("1.2.0".into()), ..Recorded::on(&root) };
        let moved = reconcile(&root, &marked, &world).unwrap().moved;
        assert_eq!(world.asked(), ["quiet", "stop", "point-service 1.0.0", "restart", "point-helper 1.0.0"]);
        assert_eq!(resumed_watch(&marked, moved), Resumed::WayBack("1.0.0".into()));
        // A power cut that left the service stopped: pointed, not started, and watched all the same.
        let world = Recorded { service: Some("1.2.0".into()), running: false, ..Recorded::on(&root) };
        let moved = reconcile(&root, &marked, &world).unwrap().moved;
        assert_eq!(resumed_watch(&marked, moved), Resumed::WayBack("1.0.0".into()));

        // A way back already made, or nothing marked: nothing to take up.
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        let moved = reconcile(&root, &marked, &world).unwrap().moved;
        assert_eq!(resumed_watch(&marked, moved), Resumed::Nothing);
    }

    /// B44 W6: the turn of `run` that finds a way back marked and not made makes it, watches the
    /// version gone back to (once, outside the lock: the watch can take the lock's holder's time) and
    /// ends the run; one that finds the attempt still marked watches it; one with nothing marked
    /// watches nothing.
    #[test]
    fn a_turn_makes_the_way_back_marked_and_watches_the_version_gone_back_to() {
        let homes = [HOMES[0], HOMES[3]];
        let attempt = Attempt { version: "1.2.0".into(), from: "1.0.0".into(), at: 1, by: "helper".into() };
        let watched = UpdateState { current: "1.2.0".into(), last_known_good: "1.0.0".into(), attempting: Some(attempt.clone()), ..Default::default() };
        let marked = install::rolled_back(&watched, &attempt, "its API exited 3 times within 10 minutes");

        let (_dir, root) = installed(&homes, &marked);
        let world = Recorded { service: Some("1.2.0".into()), ..Recorded::on(&root) };
        let mut after = Vec::new();
        let ended = turn(&root, &world, &mut |v| {
            // Outside the lock: another install may take it meanwhile.
            assert!(Lock::take(&root, Duration::from_secs(1)).is_ok(), "the watch runs outside the update lock");
            after.push(v.to_string());
        });
        assert_eq!(ended.unwrap(), Turn::Done);
        assert_eq!(after, ["1.0.0"]);
        assert_eq!(world.asked(), ["quiet", "stop", "point-service 1.0.0", "restart", "point-helper 1.0.0"]);

        // The way back made: nothing to watch.
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        let mut after = Vec::new();
        assert_eq!(turn(&root, &world, &mut |v| after.push(v.to_string())).unwrap(), Turn::Nothing);
        assert!(after.is_empty());

        // The attempt still marked: watched.
        let (_dir, root) = installed(&homes, &watched);
        let world = Recorded { service: Some("1.2.0".into()), ..Recorded::on(&root) };
        let mut after = Vec::new();
        assert_eq!(turn(&root, &world, &mut |v| after.push(v.to_string())).unwrap(), Turn::Attempt(attempt));
        assert!(after.is_empty());
    }

    /// B44 W5/W6: each run of the helper keeps the unit's stop limit first, before anything is
    /// watched or switched, wherever it can see the service (`run` gives `begin` the real keep,
    /// `keep_unit_stop_limit`, which calls `service::keep_stop_limit` on Linux); a run with no
    /// systemd to ask keeps nothing and ends.
    #[test]
    fn each_run_keeps_the_stop_limit_before_anything_else() {
        let mut kept = 0;
        assert!(begin(true, &mut || kept += 1));
        assert_eq!(kept, 1);
        assert!(!begin(false, &mut || kept += 1));
        assert_eq!(kept, 1);
        // The seam: `run` begins with the real keep, and that keep is the drop-in's on Linux.
        let source = include_str!("helper.rs").replace("\r\n", "\n");
        let run = &source[source.find("\npub fn run(root: &Root) -> Result<()> {\n").expect("run")..];
        let run = &run[..run.find("\n    let t = Tuning::load(root);").expect("its start")];
        assert!(run.contains("if !begin(systemd, &mut keep_unit_stop_limit) {"), "{run}");
        // B46-W3: the run's mark is taken before anything is watched, and kept to the run's end (a
        // named binding: `let _ =` would drop it at once).
        assert!(run.contains("\n    let _run = hold_run(root);"), "{run}");
        let keep = &source[source.find("\nfn keep_unit_stop_limit() {\n").expect("the keep")..];
        let keep = &keep[..keep.find("\n}\n").unwrap()];
        assert!(keep.contains("#[cfg(target_os = \"linux\")]\n    match crate::service::keep_stop_limit(Path::new(crate::service::STOP_LIMIT_DROPIN)"), "{keep}");
    }

    /// B44 W6: a start and a second stop between two looks of the watch: that stop's checkpoint 1 has
    /// its own hint, not the first stop's (keyed on the process that stops); the same process at the
    /// same checkpoint keeps the hint from when it was first seen.
    #[test]
    fn a_second_stop_seen_with_no_start_between_has_its_own_hint() {
        let mut w = Watch::new(V);
        assert!(w.within_hint(0, Some(41), Some((1, 180))));
        assert!(w.within_hint(170, Some(41), Some((1, 180))));
        // Missed: 41 stopped, 42 started, ran, and is stopping at its own checkpoint 1.
        assert!(w.within_hint(200, Some(42), Some((1, 180))), "the second stop's own hint");
        assert!(w.within_hint(379, Some(42), Some((1, 180))));
        assert!(!w.within_hint(380, Some(42), Some((1, 180))), "and its own end");
        // A look that is no stop forgets it; a stop after it begins again.
        assert!(w.within_hint(400, Some(43), None));
        assert!(w.within_hint(500, Some(43), Some((1, 180))));
        assert!(!w.within_hint(680, Some(43), Some((1, 180))));
    }

    /// One look of the watch at the process 41 that began at `born`, `says` its supervisor's status.
    fn look_at_41(w: &mut Watch, now: u64, o: Result<Observed>, born: Option<u64>, says: Option<serde_json::Value>) -> Verdict {
        w.judge(&|| now, o, &|| says.clone(), &|pid| born.filter(|_| pid == 41), &T)
    }

    /// FR-20.156 (#1911): a crashed service whose next process is given the id of the last one is started again all the same. With no
    /// start to tell them by, on Windows the crash that was seen tells; elsewhere nothing does, as before.
    #[test]
    fn a_crash_is_counted_though_the_next_process_has_the_same_id() {
        for born in [None, Some(1)] {
            let mut w = Watch::new(V);
            for n in 0..3 {
                assert_eq!(look_at_41(&mut w, 20 * n, Ok(up_win(41)), born.map(|b| b + n), None), Verdict::Wait);
                assert_eq!(look_at_41(&mut w, 20 * n + 10, Ok(WIN_CRASHED), None, None), Verdict::Wait);
            }
            assert!(matches!(look_at_41(&mut w, 60, Ok(up_win(41)), born.map(|b| b + 3), None), Verdict::Failed(why) if why.contains("restarted 3 times")), "{born:?}");
        }
        // A systemd that keeps no count, and nothing seen between: the start alone tells.
        for (born, failed) in [(Some(1), true), (None, false)] {
            let mut w = Watch::new(V);
            let last = (0..4).map(|n| look_at_41(&mut w, n, Ok(up(41)), born.map(|b| b + n), None)).last().unwrap();
            assert_eq!(matches!(last, Verdict::Failed(_)), failed, "{last:?}");
        }
        // One process looked at again and again was started once.
        let mut w = Watch::new(V);
        assert!((0..9).all(|n| look_at_41(&mut w, n, Ok(up(41)), Some(1), None) == Verdict::Wait));
    }

    /// FR-20.156 (#1911): the exits of the API under a supervisor that was started again with the id of the last one are counted from its
    /// first, and those of one supervisor once, whoever names it.
    #[test]
    fn the_apis_exits_under_a_new_supervisor_with_the_same_id_are_counted() {
        let says = |ago: &[u64]| Some(serde_json::json!({ "pid": 41, "uptimeSecs": 30, "homeVersion": V, "apiWatch": { "exits": ago.len(), "exitSecsAgo": ago } }));
        let mut w = Watch::new(V);
        assert_eq!(look_at_41(&mut w, 40, Ok(up_win(41)), Some(1), says(&[20, 10])), Verdict::Wait);
        assert_eq!(look_at_41(&mut w, 41, Err(anyhow::anyhow!("the service manager is away")), Some(1), says(&[21, 11])), Verdict::Wait, "each once");
        let last = look_at_41(&mut w, 80, Ok(up_win(41)), Some(2), says(&[8, 4]));
        assert!(matches!(&last, Verdict::Failed(why) if why.contains("its API exited 4 times")), "{last:?}");
        // With no start: by the id alone.
        let mut w = Watch::new(V);
        assert_eq!(look_at_41(&mut w, 40, Ok(up_win(41)), None, says(&[20, 10])), Verdict::Wait);
        assert_eq!(look_at_41(&mut w, 80, Ok(up_win(41)), None, says(&[8, 4])), Verdict::Wait);
    }

    /// FR-20.156 (#1911): a stop of another process with the same id, at the same checkpoint, has its own hint.
    #[test]
    fn a_second_stop_under_the_same_process_id_has_its_own_hint() {
        let mut w = Watch::new(V);
        w.born = Some(1);
        assert!(w.within_hint(0, Some(41), Some((1, 180))));
        assert!(!w.within_hint(200, Some(41), Some((1, 180))), "the same stop, past its hint");
        w.born = Some(2);
        assert!(w.within_hint(200, Some(41), Some((1, 180))), "the second one's own");
        assert!(!w.within_hint(380, Some(41), Some((1, 180))), "and its own end");
    }

    /// FR-20.156 (#1911): the run of a supervisor is told from the one judged by when its process began: a person's start after a failed return
    /// is seen whatever id it was given, with no answer of it and soon after too. With no start read, or one recorded by a helper from
    /// before it, the id tells as it did.
    #[test]
    fn a_new_run_with_the_id_of_the_one_judged_is_not_that_one() {
        let named = |born: Option<u64>| run_named(&up_win(41), &move |_| born).unwrap();
        let answered = |started: i64, born: Option<u64>| install::SupervisorRun { pid: 41, started: Some(started), born };
        let after = |judged: &install::SupervisorRun, run: &install::SupervisorRun| {
            // As the state keeps it.
            let judged = serde_json::from_str(&serde_json::to_string(judged).unwrap()).unwrap();
            install::Returned { verdict: Some(install::ReturnVerdict { judged: Some(judged), ..Default::default() }), ..Default::default() }.started_after_verdict(run)
        };
        for judged in [named(Some(1)), answered(1_000, Some(1))] {
            assert!(after(&judged, &named(Some(2))) && after(&judged, &answered(1_100, Some(2))), "started by a person since: {judged:?}");
            assert!(!after(&judged, &named(Some(1))) && !after(&judged, &answered(1_001, Some(1))), "that one: {judged:?}");
            assert!(!after(&judged, &named(None)) && !after(&judged, &answered(1_001, None)), "{judged:?}");
        }
        assert!(!after(&named(None), &named(Some(2))));
        // The night's start in its own process (Linux) is a later run by its own account, and by the service manager's word alone the same.
        assert!(after(&answered(1_000, Some(1)), &answered(9_000, Some(1))) && !after(&answered(9_000, Some(1)), &named(Some(1))));
        assert_eq!(run_named(&DOWN, &|_| Some(1)), None);
        // A state from before says nothing of it, and an older helper reads past it.
        assert_eq!(serde_json::to_value(answered(5, None)).unwrap(), serde_json::json!({ "pid": 41, "started": 5 }));
    }

    /// A version, the mongod its home carries, and the compatibility versions that mongod opens.
    type Home = (&'static str, &'static str, &'static [&'static str]);

    /// Each of 1.0.0, 1.1.0 and 1.2.0 carries the next release of the database, and 1.0.1 the one
    /// 1.0.0 does. What 1.2.0 carries does not open what 1.0.0 leaves.
    const HOMES: [Home; 4] = [("1.0.0", "7.0.30", &["6.0", "7.0"]), ("1.0.1", "7.0.30", &["6.0", "7.0"]), ("1.1.0", "8.0.4", &["7.0", "8.0"]), ("1.2.0", "9.0.1", &["8.0", "9.0"])];

    /// FR-20.149: only the known good version's own helper writes the LaunchDaemons, and with nothing on trial.
    #[test]
    fn the_definitions_are_the_known_good_versions_and_no_helper_takes_back_a_newer_packages() {
        let root = Root(PathBuf::from("/opt/lgr-server"));
        let mine = |s: &UpdateState, v: &str| definitions_are_mine(s, &root, &root.exe_of(v));
        assert!(mine(&runs("1.0.1"), "1.0.1"));
        assert!(!mine(&runs("1.0.1"), "1.0.0"), "confirmed a moment ago: this run is still the version before's");
        for by in ["package", "helper", "operator"] {
            let trial = UpdateState { current: "1.0.1".into(), attempting: Some(Attempt { version: "1.0.1".into(), from: "1.0.0".into(), at: 1, by: by.into() }), ..runs("1.0.0") };
            assert!(!mine(&trial, "1.0.0") && !mine(&trial, "1.0.1"), "{by}");
        }
        let run = include_str!("helper.rs").replace("\r\n", "\n");
        assert!(run.contains("\n    #[cfg(target_os = \"macos\")]\n    keep_definitions(root);\n    let ran = turns(root);"), "at the start of each run");
    }

    /// An installed server under a temporary root: complete homes, and its update state.
    fn installed(homes: &[Home], state: &UpdateState) -> (tempfile::TempDir, Root) {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        for (version, mongod, opens) in homes {
            let d = root.version_dir(version);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join(install::exe_name()), b"").unwrap();
            let home = serde_json::json!({ "name": "lgr-server", "version": version, "target": install::this_target(), "mongod": mongod, "mongodOpens": opens, "files": 2, "bytes": 0 });
            std::fs::write(d.join(install::MANIFEST), home.to_string()).unwrap();
            install::verify_home(&d).unwrap();
        }
        state.save(&root).unwrap();
        (dir, root)
    }

    /// A state in which `version` runs and is known good.
    fn runs(version: &str) -> UpdateState {
        UpdateState { current: version.into(), last_known_good: version.into(), ..Default::default() }
    }

    /// Two releases of one database that know each other, and the supervisor of the first, which says the word of B54.
    const PAIR: [Home; 2] = [HOMES[0], HOMES[1]];
    fn says_the_word() -> serde_json::Value {
        serde_json::json!({ "homeVersion": "1.0.0", crate::updates::RESTART_THAT_FOLLOWS: true })
    }
    /// Sets one line of a home's `HOME.json`; `null` takes it out.
    fn line(root: &Root, version: &str, key: &str, value: serde_json::Value) {
        let file = root.version_dir(version).join(install::MANIFEST);
        let mut home: serde_json::Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        home[key] = value;
        std::fs::write(file, home.to_string()).unwrap();
    }
    fn a_pair() -> (tempfile::TempDir, Root) {
        let (dir, root) = installed(&PAIR, &runs("1.0.0"));
        for (version, _, _) in PAIR {
            line(&root, version, "apiKnowsStandby", true.into());
            line(&root, version, "oldestSupervisor", "1.0.0".into());
            line(&root, version, "oldestApi", "1.0.0".into());
        }
        (dir, root)
    }
    fn prepared(root: &Root) -> Option<install::Preparing> {
        UpdateState::load(root).unwrap().preparing
    }

    /// FR-20.137 (row 86): a handover only when the supervisor says the word and every line of both releases allows it.
    #[test]
    fn a_handover_is_chosen_only_where_the_supervisor_and_both_releases_allow_it() {
        let (_dir, root) = a_pair();
        let kind = |state: &UpdateState, says: serde_json::Value| choose(&root, state, "1.0.1", &says);
        let handover = install::Preparing { version: "1.0.1".into(), handover: true, ..Default::default() };
        assert_eq!(kind(&runs("1.0.0"), says_the_word()), Some(handover.clone()));

        // The supervisor: no answer, one from before the word, or a word that is not `true`: nothing is chosen, whatever was before.
        let was = UpdateState { preparing: Some(handover.clone()), ..runs("1.0.0") };
        for says in [serde_json::Value::Null, serde_json::json!({ "homeVersion": "1.0.0", "nightRestart": null }), serde_json::json!({ "homeVersion": "1.0.0", "restartThatFollows": "yes" })] {
            assert_eq!((kind(&runs("1.0.0"), says.clone()), kind(&was, says)), (None, None));
        }

        // What was chosen for another version is not this one's; three tries that failed make it a restart; a restart stays one.
        let tried = |tries| install::Preparing { tries, why: "a till printed".into(), ..handover.clone() };
        let after = |p: install::Preparing| kind(&UpdateState { preparing: Some(p), ..runs("1.0.0") }, says_the_word()).unwrap();
        assert_eq!(after(install::Preparing { version: "1.1.0".into(), tries: 3, ..handover.clone() }), handover);
        assert_eq!(after(tried(2)), tried(2));
        assert_eq!(after(tried(3)), install::Preparing { handover: false, why: "3 tries by a handover failed, the last: a till printed".into(), ..tried(3) });
        let restart = install::Preparing { handover: false, why: "too little memory".into(), ..handover.clone() };
        assert_eq!(after(restart.clone()), restart);

        // Each line, one at a time.
        let other = serde_json::json!({ "homeVersion": "1.0.1", crate::updates::RESTART_THAT_FOLLOWS: true });
        assert!(kind(&runs("1.0.0"), other).is_some_and(|p| !p.handover && p.why == "the server's supervisor is version 1.0.1, not 1.0.0"));
        for (version, key, value, why) in [
            ("1.0.1", "apiKnowsStandby", serde_json::json!(false), "does not know how to stand by"),
            ("1.0.1", "apiKnowsStandby", serde_json::Value::Null, "does not know how to stand by"),
            ("1.0.1", "oldestSupervisor", serde_json::json!("1.0.1"), "runs under a supervisor of 1.0.1 at the oldest"),
            ("1.0.1", "oldestSupervisor", serde_json::Value::Null, "runs under a supervisor of none it names"),
            ("1.0.0", "oldestApi", serde_json::json!("1.0.2"), "starts an API of 1.0.2 at the oldest"),
            ("1.0.0", "oldestApi", serde_json::Value::Null, "starts an API of none it names"),
            ("1.0.1", "mongod", serde_json::json!("7.0.31"), "its database is mongod 7.0.31, and the one that runs 7.0.30"),
            ("1.0.1", "mongod", serde_json::Value::Null, "its database is mongod one it does not name"),
            ("1.0.1", "oldestApi", serde_json::json!(7), "its release's lines cannot be read"),
        ] {
            let (_dir, root) = a_pair();
            line(&root, version, key, value);
            let chosen = choose(&root, &runs("1.0.0"), "1.0.1", &says_the_word()).unwrap();
            assert!(!chosen.handover && chosen.why.contains(why), "{version} {key}: {chosen:?}");
        }
    }

    /// FR-20.137: under every supervisor that does not say the word the switch is a restart as before it: the same calls in the same order,
    /// and the same bytes in the update state, though both releases' lines allow a handover.
    #[test]
    fn under_a_supervisor_of_today_the_switch_is_the_restart_it_was() {
        let older = || serde_json::json!({ "homeVersion": "1.0.0", "nightRestart": null });
        for (says, left) in [(serde_json::Value::Null, false), (older(), false), (older(), true)] {
            let (_dir, root) = a_pair();
            if left {
                // A handover chosen under a newer supervisor, which a person's way back left (row 86).
                UpdateState { preparing: Some(install::Preparing { version: "1.0.1".into(), handover: true, ..Default::default() }), ..runs("1.0.0") }.save(&root).unwrap();
            }
            let world = Recorded { says, ..Recorded::on(&root) };
            assert_eq!(switch_to_offered(&root, "1.0.1", &world).unwrap(), Switch::Made);
            assert_eq!(world.asked(), ["gate", "backup", "gate", "state: 1.0.1 watched, back to 1.0.0", "stop", "point-service 1.0.1", "point-helper 1.0.0", "restart"]);
            let text = std::fs::read_to_string(root.state_file()).unwrap();
            assert!(!text.contains("preparing"), "{text}");
        }
    }

    /// FR-20.137 (rows 4 and 95): the kind is written before a gate is asked, only its own gate is asked, and a switch by a
    /// handover stops nothing. A restart is never made at the handover's gate.
    #[test]
    fn each_kind_of_switch_asks_its_own_gate_alone() {
        let closed = |why: &str| HandoverGate::Closed(why.into());
        let small = || HandoverGate::TooLittleMemory("too little memory for a second API".into());
        let at = |root: &Root, handover: Vec<HandoverGate>, gate: &[std::result::Result<(), &str>]| Recorded { says: says_the_word(), handover_gate: handover, ..Recorded::on(root).gate_says(gate) };
        let restarted = ["state: 1.0.1 watched, back to 1.0.0", "stop", "point-service 1.0.1", "point-helper 1.0.0", "restart"];
        let till = [Err("1 POS session(s) open")];

        // A till is open, which shuts the restart's gate. The handover's is asked, and its three tries fail here.
        let (_dir, root) = a_pair();
        for tries in 1..=3 {
            let world = Recorded { stands: Err(by_handover::Off { why: "it exited".into(), ..Default::default() }), ..at(&root, vec![HandoverGate::Open], &till) };
            assert!(switch_to_offered(&root, "1.0.1", &world).is_err());
            assert_eq!(world.asked().into_iter().filter(|a| !a.starts_with("state:")).collect::<Vec<_>>(), ["handover-gate", "backup", "handover-gate", "stand-by 1.0.1"]);
            assert_eq!(prepared(&root).map(|p| (p.handover, p.tries)), Some((true, tries)));
        }
        // The fourth look: a restart, at the restart's gate, which the till keeps shut; then open.
        let world = at(&root, vec![HandoverGate::Open], &till);
        assert_eq!(switch_to_offered(&root, "1.0.1", &world).unwrap(), Switch::NotNow);
        assert_eq!(world.asked(), ["state: 1.0.0 runs", "gate"], "written first, then its own gate");
        assert!(prepared(&root).is_some_and(|p| !p.handover && p.why.starts_with("3 tries")));
        let world = at(&root, vec![HandoverGate::Open], &[Ok(())]);
        assert_eq!(switch_to_offered(&root, "1.0.1", &world).unwrap(), Switch::Made);
        assert_eq!(world.asked()[..3], ["gate", "backup", "gate"]);
        assert_eq!(world.asked()[3..], restarted);
        assert_eq!(prepared(&root), None, "switched to: nothing is prepared any more");

        // The handover's gate shut: not now, and it stays a handover.
        let (_dir, root) = a_pair();
        let world = at(&root, vec![closed("a fiscal command is in flight")], &[Ok(())]);
        assert_eq!(switch_to_offered(&root, "1.0.1", &world).unwrap(), Switch::NotNow);
        assert_eq!(world.asked(), ["state: 1.0.0 runs", "handover-gate"]);
        assert_eq!(prepared(&root).map(|p| p.handover), Some(true));

        // Refused for memory: written as a restart, and the restart's gate decides, before the backup and after it.
        for (answers, gate, made, asked) in [
            (vec![small()], vec![Err("1 POS session(s) open")], Switch::NotNow, vec!["handover-gate", "gate"]),
            (vec![small()], vec![Ok(())], Switch::Made, vec!["handover-gate", "gate", "backup", "gate"]),
            (vec![HandoverGate::Open, small()], vec![Err("1 POS session(s) open")], Switch::NotNow, vec!["handover-gate", "backup", "handover-gate", "gate"]),
            (vec![HandoverGate::Open, small()], vec![Ok(())], Switch::Made, vec!["handover-gate", "backup", "handover-gate", "gate"]),
        ] {
            let (_dir, root) = a_pair();
            let world = at(&root, answers, &gate);
            assert_eq!(switch_to_offered(&root, "1.0.1", &world).unwrap(), made);
            assert_eq!(world.asked().into_iter().filter(|a| a.ends_with("gate") || a == "backup").collect::<Vec<_>>(), asked);
            assert_eq!(world.asked().iter().any(|a| a == "stop"), made == Switch::Made);
            if made == Switch::NotNow {
                assert_eq!(prepared(&root), Some(install::Preparing { version: "1.0.1".into(), handover: false, why: "too little memory for a second API".into(), ..Default::default() }));
            }
        }
    }

    /// FR-20.137 (row 95): the helper's look goes on at the gate of the kind chosen, at either before one is.
    #[test]
    fn a_look_goes_on_at_the_gate_of_the_kind_chosen() {
        let handover = |by| install::Preparing { version: "1.0.1".into(), handover: by, ..Default::default() };
        let on = |open: bool, gate: Option<HandoverGate>, prepared: Option<&install::Preparing>| {
            UpdateContext { server: String::new(), token: String::new(), egress: (0, String::new()), open, reason: "a till".into(), handover: gate }.goes_on(prepared).is_ok()
        };
        let (by_handover, by_restart) = (handover(true), handover(false));
        let gates = |json: serde_json::Value| Some(HandoverGate::read(Some(&json)));
        let open = || gates(serde_json::json!({ "open": true }));
        let shut = || gates(serde_json::json!({ "open": false, "reason": "printing" }));
        let small = || gates(serde_json::json!({ "open": false, "reason": "too little", "tooLittleMemory": true }));
        for (restart, gate, none, chosen_handover, chosen_restart) in [
            // One gate alone, as every supervisor of today has: it is the only one there is.
            (true, None, true, true, true), (false, None, false, false, false),
            (false, open(), true, true, false), (true, open(), true, true, true),
            (true, shut(), true, false, true), (false, shut(), false, false, false),
            // Too little memory: the restart's gate, where the handover is then written as one.
            (true, small(), true, true, true), (false, small(), false, false, false),
        ] {
            let said = [on(restart, gate.clone(), None), on(restart, gate.clone(), Some(&by_handover)), on(restart, gate.clone(), Some(&by_restart))];
            assert_eq!(said, [none, chosen_handover, chosen_restart], "restart's {restart}, handover's {gate:?}");
        }
        assert_eq!(HandoverGate::read(None), HandoverGate::Closed("the supervisor does not say whether a handover may be made now".into()));
        assert!(matches!(HandoverGate::read(Some(&serde_json::json!({ "open": "yes" }))), HandoverGate::Closed(_)));
    }

    /// FR-20 P1-2 and #1069: the automatic update decides under the update lock (the plan, the
    /// judgement, the gate), takes its backup with the lock let go, and only then, under the lock
    /// again and on the same decision, asks the gate once more and changes the state and the machine.
    ///
    /// ⚠ A version whose database would not open this server's data is refused before the gate is
    /// asked, before a backup is taken and before the state is saved. The refusal moved below any
    /// of the three, or dropped, fails here.
    #[test]
    fn the_automatic_update_refuses_before_the_gate_the_backup_and_the_state() {
        let start = || installed(&HOMES, &runs("1.0.0"));
        // Two releases ahead of the data, or a server that does not say what its data is: an error
        // that carries the reason, and nothing happened.
        for said in [Data::said("7.0"), Data::NotSaid] {
            let (_dir, root) = start();
            let before = std::fs::read(root.state_file()).unwrap();
            let world = Recorded::on(&root).saying(said);
            let result = switch_to_offered(&root, "1.2.0", &world);
            let why = format!("{:#}", result.as_ref().unwrap_err());
            assert!(why.starts_with("not switched to: its database is mongod 9.0.1"), "{why}");
            assert_eq!(world.asked(), ["data-compatibility"], "{said:?}");
            assert!(world.all_under_the_lock());
            assert_eq!(std::fs::read(root.state_file()).unwrap(), before);
            // The lock is released, and the reason is the last attempt's (#952). An automatic update
            // has an offer by definition, and the status shows the reason as that offer's failure,
            // for as long as the version is offered: it is not recorded as a refusal, which the
            // status would go on saying once the offer is gone.
            assert!(Lock::take(&root, LET_GO).is_ok());
            record_attempt(&root, Some("1.2.0"), &result, None);
            let last = install::LastAttempt::load(&root).unwrap();
            assert_eq!(last.error.as_deref(), Some(why.as_str()));
            assert!(crate::updates::failure_for("1.2.0", Some(&last), None).is_some());
            assert!(!last.refused && crate::updates::refused_of("1.0.0", Some(&last)).is_null());
        }

        // The next release, which opens the data: judged, the gate, the backup with the lock let go,
        // the gate once more, and then the switch, with the attempt marked before the server is
        // stopped (FR-20.20).
        let (_dir, root) = start();
        let world = Recorded::on(&root).saying(Data::said("7.0"));
        assert_eq!(switch_to_offered(&root, "1.1.0", &world).unwrap(), Switch::Made);
        assert_eq!(world.asked(), ["data-compatibility", "gate", "backup", "gate", "state: 1.1.0 watched, back to 1.0.0", "stop", "point-service 1.1.0", "point-helper 1.0.0", "restart"]);
        assert_eq!(world.asked_without_the_lock(), ["backup"]);
        assert_eq!(UpdateState::load(&root).unwrap().attempting.map(|a| a.by), Some("helper".to_string()));

        // The same release of the database: the data's version is not even asked.
        let (_dir, root) = start();
        let world = Recorded::on(&root);
        assert_eq!(switch_to_offered(&root, "1.0.1", &world).unwrap(), Switch::Made);
        assert_eq!(world.asked(), ["gate", "backup", "gate", "state: 1.0.1 watched, back to 1.0.0", "stop", "point-service 1.0.1", "point-helper 1.0.0", "restart"]);

        // A gate that closed during the download: installed, and switched to at a later chance. One
        // that closed during the backup (a till opened): backed up, and switched to at a later
        // chance too.
        let closed = [(vec![Err("a till is open")], vec!["data-compatibility", "gate"]), (vec![Ok(()), Err("a till opened")], vec!["data-compatibility", "gate", "backup", "gate"])];
        let (_dir, root) = start();
        let before = std::fs::read(root.state_file()).unwrap();
        for (gate, asked) in closed {
            let world = Recorded::on(&root).saying(Data::said("7.0")).gate_says(&gate);
            assert_eq!(switch_to_offered(&root, "1.1.0", &world).unwrap(), Switch::NotNow);
            assert_eq!(world.asked(), asked);
            assert_eq!(std::fs::read(root.state_file()).unwrap(), before);
        }

        // No backup, no switch: an error, and the state is as it was.
        let (_dir, root) = start();
        let world = Recorded { backup: Err("no backup: the disk is full".into()), ..Recorded::on(&root).saying(Data::said("7.0")) };
        let why = format!("{:#}", switch_to_offered(&root, "1.1.0", &world).unwrap_err());
        assert!(why.starts_with("not switched to: no backup was taken first"), "{why}");
        assert_eq!(world.asked(), ["data-compatibility", "gate", "backup"]);
        assert_eq!(std::fs::read(root.state_file()).unwrap(), before);

        // #1069: `update apply` during the backup. Its restart ends the backup too, and its switch,
        // which changed the state, is the one watched next: overtaken, never a failed backup.
        let (_dir, root) = start();
        let applied = UpdateState { current: "1.0.1".into(), attempting: Some(Attempt { version: "1.0.1".into(), from: "1.0.0".into(), at: 1, by: "operator".into() }), ..runs("1.0.0") };
        let (r, a) = (root.clone(), applied.clone());
        let world = Recorded { backup: Err("the supervisor stopped".into()), during_backup: Box::new(move || a.save(&r).unwrap()), ..Recorded::on(&root).saying(Data::said("7.0")) };
        assert_eq!(switch_to_offered(&root, "1.1.0", &world).unwrap(), Switch::Overtaken);
        assert_eq!(world.asked(), ["data-compatibility", "gate", "backup", "state: 1.0.1 watched, back to 1.0.0"]);
        assert_eq!(UpdateState::load(&root).unwrap(), applied);

        // ... and one still in a backup of its own, holding the lock, is not waited for: not switched
        // now, no error, and the state as it was. Its switch starts the helper again.
        let (_dir, root) = start();
        let holder: std::rc::Rc<std::cell::RefCell<Option<Lock>>> = Default::default();
        let (r, h) = (root.clone(), holder.clone());
        let world = Recorded { during_backup: Box::new(move || *h.borrow_mut() = Some(Lock::take(&r, LET_GO).unwrap())), ..Recorded::on(&root).saying(Data::said("7.0")) };
        assert_eq!(switch_to_offered(&root, "1.1.0", &world).unwrap(), Switch::NotNow);
        assert_eq!(world.asked(), ["data-compatibility", "gate", "backup"]);
        assert_eq!(std::fs::read(root.state_file()).unwrap(), before);
        assert!(holder.borrow().is_some(), "the lock was held until the end");

        // The version is no longer whole on disk once the backup is taken: an error, nothing is
        // switched, and the state is as it was.
        let (_dir, root) = start();
        let exe = root.exe_of("1.1.0");
        let world = Recorded { during_backup: Box::new(move || std::fs::remove_file(&exe).unwrap()), ..Recorded::on(&root).saying(Data::said("7.0")) };
        let why = format!("{:#}", switch_to_offered(&root, "1.1.0", &world).unwrap_err());
        assert!(why.starts_with("not switched to: 1.1.0 is not whole on disk any more"), "{why}");
        assert_eq!(world.asked(), ["data-compatibility", "gate", "backup"]);
        assert_eq!(std::fs::read(root.state_file()).unwrap(), before);

        // What does not plan as an attempt is not switched to, and nothing is asked: the version
        // that runs, one that failed before, one that is no upgrade.
        let failed = UpdateState { failed: vec![install::Failure { version: "1.2.0".into(), at: 1, reason: "it never ran cleanly".into() }], ..runs("1.1.0") };
        for (state, version) in [(runs("1.1.0"), "1.1.0"), (failed, "1.2.0"), (runs("1.1.0"), "1.0.1")] {
            let (_dir, root) = installed(&HOMES, &state);
            let world = Recorded::on(&root);
            assert_eq!(switch_to_offered(&root, version, &world).unwrap(), Switch::NotNow, "{version}");
            assert_eq!(world.asked(), Vec::<String>::new(), "{version}");
            assert_eq!(UpdateState::load(&root).unwrap(), state);
        }
    }

    /// FR-20 P1-2: the state the automatic update plans and judges on is the one it reads under the
    /// lock. A package installed and confirmed while a bundle was downloaded has changed what runs:
    /// here to 1.1.0, whose database has taken the data over. The offered version carries the
    /// release that ran when its offer was read, which no longer opens that data.
    ///
    /// ⚠ Judged on a state read before the lock, it would be switched to with nothing asked: its
    /// database is the release of the version that ran then.
    #[test]
    fn the_automatic_update_judges_the_state_it_reads_under_the_lock() {
        let homes: [Home; 3] = [HOMES[0], HOMES[2], ("1.3.0", "7.0.31", &["6.0", "7.0"])];
        let (_dir, root) = installed(&homes, &runs("1.0.0"));
        let held = Lock::take(&root, Duration::ZERO).unwrap();
        let (started, has_started) = std::sync::mpsc::channel();
        let helper = std::thread::spawn({
            let root = root.clone();
            move || {
                // The server answers for its data as it is when it is asked.
                let world = Recorded::on(&root).saying(Data::said("8.0"));
                started.send(()).unwrap();
                let result = switch_to_offered(&root, "1.3.0", &world);
                (result.map_err(|e| format!("{e:#}")), world.asked(), world.all_under_the_lock())
            }
        });
        has_started.recv().unwrap();
        // The helper waits for the lock, which a package's install holds: it leaves 1.1.0 running
        // and known good.
        std::thread::sleep(Duration::from_millis(300));
        let packaged = UpdateState { previous: "1.0.0".into(), ..runs("1.1.0") };
        packaged.save(&root).unwrap();
        drop(held);
        let (result, asked, under_the_lock) = helper.join().unwrap();
        let why = result.unwrap_err();
        assert!(why.contains("mongod 7.0.31") && why.contains("a database never opens data that a newer one has taken over"), "{why}");
        // The package's state was on disk before the one question, and nothing followed it.
        assert_eq!(asked, ["state: 1.1.0 runs", "data-compatibility"]);
        assert!(under_the_lock);
        assert_eq!(UpdateState::load(&root).unwrap(), packaged);
    }

    /// A server bundle of `version`, made with the OS's tar as the release makes it, its home
    /// carrying `mongod`: what a package's install unpacks.
    fn bundle(dir: &Path, version: &str, mongod: &str, opens: &[&str]) -> PathBuf {
        let top = format!("lgr-server-{version}-test");
        let stage = dir.join(format!("stage-{version}"));
        let home = stage.join(&top);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join(install::exe_name()), b"").unwrap();
        let manifest = serde_json::json!({ "name": "lgr-server", "version": version, "target": install::this_target(), "mongod": mongod, "mongodOpens": opens, "files": 2, "bytes": 0 });
        std::fs::write(home.join(install::MANIFEST), manifest.to_string()).unwrap();
        let file = dir.join(format!("{top}.{}", if cfg!(windows) { "zip" } else { "tar.gz" }));
        let mut tar = std::process::Command::new(install::system_tar().unwrap());
        tar.arg(if cfg!(windows) { "-a" } else { "-z" });
        assert!(tar.arg("-c").arg("-f").arg(&file).arg("-C").arg(&stage).arg(&top).status().unwrap().success());
        file
    }

    /// #1069: the update lock covers the automatic update's decision and its switch, never the
    /// backup between them. A package installed while that backup runs (the .deb's postinst, which
    /// passes no `--start`) takes the lock at once and ends in 0 within seconds, and exactly one
    /// switch is made:
    /// - the package's, when it plans one: the automatic update then finds the state changed after
    ///   its backup, and switches nothing;
    /// - the automatic update's, when the package is refused (a downgrade): it changed nothing.
    ///
    /// ⚠ With the lock held through the backup, the package's install waits for it, ten minutes at
    /// most, and then fails under the postinst's `set -e`: dpkg is left half-configured.
    #[test]
    fn a_package_installed_during_the_automatic_updates_backup_does_not_wait_for_it() {
        type Case = (&'static str, Switch, &'static [&'static str], &'static [&'static str], (&'static str, &'static str));
        // The package's version; what comes of the automatic update to 1.1.0; what the package and
        // the automatic update ask of the machine; the attempt the state ends with, and by whom.
        let cases: [Case; 2] = [
            (
                "1.0.2",
                Switch::Overtaken,
                &["state: 1.0.2 watched, back to 1.0.0", "point-service 1.0.2", "point-helper 1.0.0"],
                &["data-compatibility", "gate", "backup", "state: 1.0.2 watched, back to 1.0.0"],
                ("1.0.2", "package"),
            ),
            (
                "0.9.0",
                Switch::Made,
                &[],
                &["data-compatibility", "gate", "backup", "gate", "state: 1.1.0 watched, back to 1.0.0", "stop", "point-service 1.1.0", "point-helper 1.0.0", "restart"],
                ("1.1.0", "helper"),
            ),
        ];
        for (packaged, switched, package_asks, update_asks, (attempting, by)) in cases {
            let (dir, root) = installed(&HOMES, &runs("1.0.0"));
            let deb = bundle(dir.path(), packaged, "7.0.30", &["6.0", "7.0"]);
            let (in_backup, backup_runs) = std::sync::mpsc::channel();
            let (release, released) = std::sync::mpsc::channel::<()>();
            let update = std::thread::spawn({
                let root = root.clone();
                move || {
                    // A backup that runs until the test lets it end.
                    let during_backup = Box::new(move || {
                        in_backup.send(()).unwrap();
                        released.recv().unwrap();
                    });
                    let world = Recorded { during_backup, ..Recorded::on(&root).saying(Data::said("7.0")) };
                    let switched = switch_to_offered(&root, "1.1.0", &world).map_err(|e| format!("{e:#}"));
                    (switched, world.asked(), world.asked_without_the_lock())
                }
            });
            backup_runs.recv().unwrap();
            let (done, package_done) = std::sync::mpsc::channel();
            std::thread::spawn({
                let root = root.clone();
                move || {
                    let world = Recorded::on(&root);
                    let began = Instant::now();
                    let code = install_package(&root, &deb, Path::new("data"), false, false, &world).map_err(|e| format!("{e:#}"));
                    let _ = done.send((code, began.elapsed(), world.asked(), world.all_under_the_lock()));
                }
            });
            let package = package_done.recv_timeout(Duration::from_secs(30));
            release.send(()).unwrap();
            let (update_switched, update_asked, update_without_the_lock) = update.join().unwrap();
            let (code, took, package_asked, package_under_the_lock) = package.unwrap_or_else(|_| panic!("{packaged}: the package's install waited for the automatic update's backup"));

            assert_eq!(code, Ok(0), "{packaged}");
            assert!(took < Duration::from_secs(10), "{packaged}: the package's install took {took:?}");
            assert_eq!(package_asked, package_asks, "{packaged}");
            assert!(package_under_the_lock, "{packaged}");
            assert_eq!(update_switched, Ok(switched), "{packaged}");
            assert_eq!(update_asked, update_asks, "{packaged}");
            assert_eq!(update_without_the_lock, ["backup"], "{packaged}");
            // Exactly one switch: one service pointed elsewhere, by one of the two.
            let switches = package_asked.iter().chain(&update_asked).filter(|a| a.starts_with("point-service")).count();
            assert_eq!(switches, 1, "{packaged}");
            let a = UpdateState::load(&root).unwrap().attempting.expect("an attempt in flight");
            assert_eq!((a.version.as_str(), a.by.as_str()), (attempting, by), "{packaged}");
        }
    }

    /// #1069: the gate the helper asks right before a switch is the supervisor's alone, read strictly.
    /// A refusal is what a supervisor from before the request answers, and the helper then asks the
    /// old way (`update-context`) rather than read it as a closed gate.
    #[test]
    fn the_gate_alone_is_read_strictly_and_an_older_supervisor_is_asked_the_old_way() {
        use crate::ipc::Response;
        assert_eq!(gate_from(&Response::status(serde_json::json!({ "gate": { "open": true } }))), Some(Ok(())));
        let closed = Response::status(serde_json::json!({ "gate": { "open": false, "reason": "1 POS session(s) open" } }));
        assert_eq!(gate_from(&closed), Some(Err("1 POS session(s) open".to_string())));
        // Anything but `open: true` is closed.
        for status in [serde_json::json!({ "gate": { "open": "yes" } }), serde_json::json!({}), serde_json::json!({ "gate": null })] {
            assert_eq!(gate_from(&Response::status(status.clone())), Some(Err(String::new())), "{status}");
        }
        assert_eq!(gate_from(&Response::error("not a request: unknown variant `update-gate`")), None);
        assert_eq!(gate_from(&Response::ok()), None);
    }

    /// #1069: an attempt a package marked while the automatic update downloaded is found at once, so
    /// the run that a start of the service merged into watches it.
    #[test]
    fn an_attempt_a_package_marked_during_the_download_is_watched_in_the_same_run() {
        let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
        assert!(!marked_meanwhile(&root), "nothing marked: the run ends");
        // The package's install of 1.1.0 while the helper downloaded it: marked, by the package.
        let mut s = UpdateState::load(&root).unwrap();
        s.current = "1.1.0".into();
        s.attempting = Some(install::Attempt { version: "1.1.0".into(), from: "1.0.0".into(), at: 1, by: "package".into() });
        s.save(&root).unwrap();
        assert!(marked_meanwhile(&root), "watched now: the service's start meanwhile merged into this run");
    }

    /// #1069: a record another install wrote while the automatic update ran (a package refused during
    /// its backup, whose install ended in 0) is kept: the status is the only place that says why.
    #[test]
    fn a_record_another_install_wrote_during_the_attempt_is_kept() {
        let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
        install::LastAttempt::failed("1.1.0", "global answered 503").save(&root).unwrap();
        let before = install::LastAttempt::load(&root);
        let refusal = install::LastAttempt::refused("1.2.0", "its database is mongod 9.0.1, and does not open this server's data");
        refusal.save(&root).unwrap();
        record_attempt(&root, Some("1.1.0"), &Ok::<_, anyhow::Error>(true), before.as_ref());
        assert_eq!(install::LastAttempt::load(&root).as_ref(), Some(&refusal));
        record_attempt(&root, Some("1.1.0"), &Err::<bool, _>(anyhow::anyhow!("not switched to: no backup was taken first")), before.as_ref());
        assert_eq!(install::LastAttempt::load(&root).as_ref(), Some(&refusal));
        // Nobody else wrote one: the attempt's own outcome is recorded, as always.
        let before = install::LastAttempt::load(&root);
        record_attempt(&root, Some("1.1.0"), &Ok::<_, anyhow::Error>(true), before.as_ref());
        let last = install::LastAttempt::load(&root).unwrap();
        assert_eq!((last.version.as_str(), last.error, last.refused), ("1.1.0", None, false));
        // And with no record before it either.
        let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
        record_attempt(&root, Some("1.1.0"), &Err::<bool, _>(anyhow::anyhow!("global answered 503")), None);
        assert_eq!(install::LastAttempt::load(&root).unwrap().error.as_deref(), Some("global answered 503"));
    }

    /// FR-20.150: `update apply` while a backup is at work: it is waited for, before the update's own and after it, for half an hour at most;
    /// not where the person said so, nor one that hangs. And a version that failed is gone back from without asking.
    #[test]
    fn update_apply_waits_for_a_backup_and_a_way_back_does_not() {
        let at_work = |looks: &[&[u64]]| Recorded { backups_at_work: std::cell::RefCell::new(looks.iter().map(|l| Some(l.to_vec())).collect()), ..Recorded::on(&installed(&HOMES, &runs("1.0.0")).1) };
        let apply = |looks: &[&[u64]], asked: ByHand| {
            let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
            let world = Recorded { backups_at_work: at_work(looks).backups_at_work, ..Recorded::on(&root).saying(Data::said("7.0")) };
            let made = switch_by_hand(&root, "1.1.0", Path::new("data"), asked, &world, &mut None).map_err(|e| format!("{e:#}"));
            let backed_up = world.asked().iter().any(|a| a == "backup");
            let left = world.backups_at_work.borrow().len();
            (made, backed_up, left, UpdateState::load(&root).unwrap().current)
        };
        let made = |left| (Ok(0), true, left, "1.1.0".to_string());
        assert_eq!(apply(&[&[60], &[65], &[]], ByHand::default()), made(1), "until it ended");
        assert_eq!(apply(&[&[], &[2], &[]], ByHand::default()), made(1), "one that began during the update's own");
        assert_eq!(apply(&[&[90_000]], ByHand::default()), made(1), "one that hangs");
        assert_eq!(apply(&[&[60]], ByHand { no_wait: true, ..ByHand::default() }), made(1), "the person goes on");
        let (refused, backed_up, _, current) = apply(&[&[60]], ByHand::default());
        assert!(refused.as_ref().unwrap_err().starts_with("not switched: a backup or a restore is still running after 30 minutes"), "{refused:?}");
        assert_eq!((backed_up, current.as_str()), (false, "1.0.0"));
        // #1883: nor does the version stay on the disk.
        let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
        assert!(root.version_dir("1.1.0").is_dir());
        switch_by_hand(&root, "1.1.0", Path::new("data"), ByHand::default(), &Recorded { backups_at_work: at_work(&[&[60]]).backups_at_work, ..Recorded::on(&root).saying(Data::said("7.0")) }, &mut None).unwrap_err();
        assert!(!root.version_dir("1.1.0").exists() && root.version_dir("1.0.0").is_dir());
        // And with --no-wait what began during the update's own is looked at too, to be said.
        assert_eq!(apply(&[&[], &[60], &[7]], ByHand { no_wait: true, ..ByHand::default() }), made(1));
        // What is said: once, with the way not to wait.
        let mut said = vec![];
        wait_for_the_backups(&at_work(&[&[90_000, 600], &[90_005, 605], &[90_010]]), false, &mut |line| said.push(line)).unwrap();
        assert!(said.len() == 2 && said[0].contains("for 25 hours: it hangs") && said[1].contains("for 10 minutes") && said[1].contains("--no-wait"), "{said:?}");

        let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
        let state = install::apply(&runs("1.0.0"), "1.1.0", &Plan::Attempt { from: "1.0.0".into() }, "helper");
        let attempt = state.attempting.clone().unwrap();
        let world = Recorded { backups_at_work: std::cell::RefCell::new(vec![Some(vec![60]), Some(vec![60])]), service: Some("1.1.0".into()), ..Recorded::on(&root).gate_says(&[Err("a backup is running")]) };
        go_back(&root, &state, &attempt, "it failed", &world).unwrap();
        assert_eq!(world.backups_at_work.borrow().len(), 2, "nobody asked for them");
        assert!(world.asked().iter().any(|a| a == "stop") && !world.asked().iter().any(|a| a == "gate"), "{:?}", world.asked());
    }

    /// FR-20 P1-2: `update apply` once its bundle is installed. ⚠ A refused version is an error, and
    /// nothing is asked of the machine: no backup, no state, no pointer, no stop and no start.
    #[test]
    fn update_apply_refuses_with_an_error_and_asks_nothing_of_the_machine() {
        let start = || installed(&HOMES, &runs("1.0.0"));
        let data = Path::new("data");
        let (_dir, root) = start();
        let before = std::fs::read(root.state_file()).unwrap();
        let world = Recorded::on(&root).saying(Data::said("7.0"));
        let why = format!("{:#}", switch_by_hand(&root, "1.2.0", data, ByHand::default(), &world, &mut None).unwrap_err());
        assert!(why.starts_with("1.2.0 is on disk until the update helper next runs, and not switched to: its database is mongod 9.0.1"), "{why}");
        assert_eq!(world.asked(), ["data-compatibility"]);
        assert_eq!(std::fs::read(root.state_file()).unwrap(), before);
        // The reason is recorded as the last attempt's, as a refusal: the status says it with no offer.
        let last = install::LastAttempt::load(&root).unwrap();
        assert!(last.version == "1.2.0" && last.refused && why.ends_with(last.error.as_deref().unwrap()), "{last:?}");
        // A downgrade is refused the same way, and the data's version is not asked for it.
        let world = Recorded::on(&root);
        let why = format!("{:#}", switch_by_hand(&root, "0.9.0", data, ByHand::default(), &world, &mut None).unwrap_err());
        assert!(why.contains("an update is never a downgrade"), "{why}");
        assert_eq!(world.asked(), Vec::<String>::new());

        // A version that opens the data: the backup, the attempt marked, the switch, and the helper
        // started to watch it.
        let world = Recorded::on(&root).saying(Data::said("7.0"));
        assert_eq!(switch_by_hand(&root, "1.1.0", data, ByHand::default(), &world, &mut None).unwrap(), 0);
        assert_eq!(world.asked(), ["data-compatibility", "backup", "state: 1.1.0 watched, back to 1.0.0", "start-helper"]);
        assert_eq!(UpdateState::load(&root).unwrap().attempting.map(|a| a.by), Some("operator".to_string()));

        // --no-backup: none is asked for. A backup that fails: an error, and nothing changed.
        let (_dir, root) = start();
        let world = Recorded::on(&root).saying(Data::said("7.0"));
        assert_eq!(switch_by_hand(&root, "1.1.0", data, NO_BACKUP, &world, &mut None).unwrap(), 0);
        assert_eq!(world.asked(), ["data-compatibility", "state: 1.1.0 watched, back to 1.0.0", "start-helper"]);
        let (_dir, root) = start();
        let world = Recorded { backup: Err("no backup: no server answers".into()), ..Recorded::on(&root).saying(Data::said("7.0")) };
        let why = format!("{:#}", switch_by_hand(&root, "1.1.0", data, ByHand::default(), &world, &mut None).unwrap_err());
        assert!(why.starts_with("not switched: no backup was taken first"), "{why}");
        assert_eq!(world.asked(), ["data-compatibility", "backup"]);
        assert_eq!(std::fs::read(root.state_file()).unwrap(), before);
        // #1799: nor does it stay on the disk.
        assert!(!root.version_dir("1.1.0").exists() && root.version_dir("1.0.0").is_dir());

        // The version that runs already: nothing to do, and nothing asked.
        let world = Recorded::on(&root);
        assert_eq!(switch_by_hand(&root, "1.0.0", data, ByHand::default(), &world, &mut None).unwrap(), 0);
        assert_eq!(world.asked(), Vec::<String>::new());
    }

    /// FR-20 P1-2: a server that supervises no database (the operator's own) is not judged, because
    /// no version's mongod is ever started there. A bundle two releases of the database ahead is
    /// switched to like any other, by the automatic update and by `update apply`.
    #[test]
    fn a_server_that_supervises_no_database_switches_to_any_release() {
        let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
        let world = Recorded::on(&root).saying(Data::NotSupervised);
        assert_eq!(switch_to_offered(&root, "1.2.0", &world).unwrap(), Switch::Made);
        assert_eq!(world.asked(), ["data-compatibility", "gate", "backup", "gate", "state: 1.2.0 watched, back to 1.0.0", "stop", "point-service 1.2.0", "point-helper 1.0.0", "restart"]);

        let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
        let world = Recorded::on(&root).saying(Data::NotSupervised);
        assert_eq!(switch_by_hand(&root, "1.2.0", Path::new("data"), ByHand::default(), &world, &mut None).unwrap(), 0);
        assert_eq!(world.asked(), ["data-compatibility", "backup", "state: 1.2.0 watched, back to 1.0.0", "start-helper"]);
        assert_eq!(install::LastAttempt::load(&root), None);
    }

    /// FR-20 P1-2: the three ways back are never judged against the data. The homes are two
    /// releases of the database apart, so a judgement in either direction would ask what the data
    /// is compatible with, and this machine panics when it is asked.
    #[test]
    fn going_back_reconciling_and_undoing_are_never_judged() {
        let homes = [HOMES[0], HOMES[3]];
        let attempt = Attempt { version: "1.2.0".into(), from: "1.0.0".into(), at: 1, by: "helper".into() };
        let watched = UpdateState { current: "1.2.0".into(), last_known_good: "1.0.0".into(), attempting: Some(attempt.clone()), ..Default::default() };

        // The switch back from an update that failed its watch: the failure recorded first.
        let (_dir, root) = installed(&homes, &watched);
        let world = Recorded::on(&root);
        let (next, ensured) = go_back(&root, &watched, &attempt, "it never ran cleanly", &world).unwrap();
        assert_eq!(ensured, Ensured::Serves { started: true });
        // B44: the verdict marked first, then the wait for fiscal work and background tasks, before
        // the service is touched: a helper stopped during the wait keeps the verdict.
        assert_eq!(world.asked(), ["state: 1.0.0 runs", "quiet", "stop", "point-service 1.0.0", "point-helper 1.0.0", "restart"]);
        assert!(next.current == "1.0.0" && next.attempting.is_none() && next.has_failed("1.2.0"), "{next:?}");
        assert_eq!(UpdateState::load(&root).unwrap(), next);
        // A version that is not whole on disk is not gone back to, and nothing is touched.
        let (_dir, root) = installed(&homes, &watched);
        std::fs::remove_file(root.exe_of("1.0.0")).unwrap();
        let world = Recorded::on(&root);
        let why = format!("{:#}", go_back(&root, &watched, &attempt, "it never ran cleanly", &world).unwrap_err());
        assert!(why.starts_with("1.0.0 cannot be gone back to"), "{why}");
        assert_eq!(world.asked(), Vec::<String>::new());
        assert_eq!(UpdateState::load(&root).unwrap(), watched);

        // The pointers brought to what the state says: a running server is stopped first (#590) ...
        let (_dir, root) = installed(&homes, &watched);
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        reconcile(&root, &watched, &world).unwrap();
        assert_eq!(world.asked(), ["quiet", "stop", "point-service 1.2.0", "restart", "point-helper 1.0.0"]);
        // ... one that is stopped is not started, and a service pointed there already is left alone.
        let world = Recorded { service: Some("1.0.0".into()), running: false, ..Recorded::on(&root) };
        reconcile(&root, &watched, &world).unwrap();
        assert_eq!(world.asked(), ["point-service 1.2.0", "point-helper 1.0.0"]);
        let world = Recorded { service: Some("1.2.0".into()), ..Recorded::on(&root) };
        reconcile(&root, &watched, &world).unwrap();
        assert_eq!(world.asked(), ["point-helper 1.0.0"]);
        // A state that names no version, or one that is not on disk, moves nothing.
        for state in [UpdateState::default(), runs("3.0.0")] {
            let world = Recorded::on(&root);
            reconcile(&root, &state, &world).unwrap();
            assert_eq!(world.asked(), Vec::<String>::new(), "{state:?}");
        }

        // A package's install rolled back by its installer: the state and the pointers as they
        // were, and the version it made gone.
        let (_dir, root) = installed(&homes, &watched);
        let before = runs("1.0.0");
        std::fs::write(undo_file(&root), serde_json::to_string(&Undo { before: before.clone(), made: Some("1.2.0".into()) }).unwrap()).unwrap();
        let world = Recorded::on(&root);
        assert_eq!(undo_package(&root, &world).unwrap(), 0);
        assert_eq!(world.asked(), ["state: 1.0.0 runs", "point-service 1.0.0", "point-helper 1.0.0"]);
        assert_eq!(UpdateState::load(&root).unwrap(), before);
        assert!(!root.version_dir("1.2.0").exists() && root.version_dir("1.0.0").is_dir() && !undo_file(&root).exists());
        // With nothing to undo it does nothing.
        let world = Recorded::on(&root);
        assert_eq!(undo_package(&root, &world).unwrap(), 0);
        assert_eq!(world.asked(), Vec::<String>::new());
        // A first install rolled back leaves no service, no helper, no version and no state.
        let (_dir, root) = installed(&[HOMES[3]], &runs("1.2.0"));
        std::fs::write(undo_file(&root), serde_json::to_string(&Undo { before: UpdateState::default(), made: Some("1.2.0".into()) }).unwrap()).unwrap();
        let world = Recorded::on(&root);
        assert_eq!(undo_package(&root, &world).unwrap(), 0);
        assert_eq!(world.asked(), ["unregister", "state: none"]);
        assert!(!root.versions().exists() && !root.update().exists());
    }

    /// B46: a day of the fake clock, in December 2026.
    fn dec(day: u8) -> time::Date {
        time::Date::from_calendar_date(2026, time::Month::December, day).unwrap()
    }

    /// B46: 1.1.0 confirmed over 1.0.0 by this helper, on disk.
    fn confirmed_on_disk(root: &Root, today: Option<time::Date>) -> UpdateState {
        let good = runs("1.0.0");
        let applied = install::apply(&good, "1.1.0", &Plan::Attempt { from: "1.0.0".into() }, "helper");
        let s = confirmed_today(&applied, applied.attempting.as_ref().unwrap(), today, 5);
        s.save(root).unwrap();
        s
    }

    #[test]
    fn the_confirmation_opens_the_way_back_and_counts_its_own_day() {
        let t = tempfile::tempdir().unwrap();
        let root = Root(t.path().to_path_buf());
        let s = confirmed_on_disk(&root, Some(dec(1)));
        assert_eq!(s.last_known_good, "1.1.0");
        assert_eq!(s.way_back("1.1.0"), install::WayBack::Open { days: vec!["2026-12-01".into()] });
        // No local date: confirmed all the same, with no day counted.
        let s = confirmed_on_disk(&root, None);
        assert_eq!(s.way_back("1.1.0"), install::WayBack::Open { days: vec![] });
    }

    #[test]
    fn a_day_counts_only_for_the_version_whose_api_serves_and_the_last_settles() {
        let t = tempfile::tempdir().unwrap();
        let root = Root(t.path().to_path_buf());
        confirmed_on_disk(&root, Some(dec(1)));
        // Nothing serves, or another version's API does: not counted.
        assert_eq!(count_today(&root, None, Some(dec(2)), 10).unwrap(), install::Counted::Nothing);
        assert_eq!(count_today(&root, Some("1.0.0"), Some(dec(2)), 10).unwrap(), install::Counted::Nothing);
        // No local date: not counted.
        assert_eq!(count_today(&root, Some("1.1.0"), None, 10).unwrap(), install::Counted::Nothing);
        // Its API serves: counted, once a date, and saved.
        assert_eq!(count_today(&root, Some("1.1.0"), Some(dec(2)), 10).unwrap(), install::Counted::Day(2));
        assert_eq!(count_today(&root, Some("1.1.0"), Some(dec(2)), 11).unwrap(), install::Counted::Already(2));
        for day in 3..=6 {
            count_today(&root, Some("1.1.0"), Some(dec(day)), 10).unwrap();
        }
        // The day before the last: open still, by the state on disk.
        assert!(matches!(UpdateState::load(&root).unwrap().way_back("1.1.0"), install::WayBack::Open { days } if days.len() == 6));
        assert_eq!(count_today(&root, Some("1.1.0"), Some(dec(7)), 12).unwrap(), install::Counted::Settled);
        assert_eq!(UpdateState::load(&root).unwrap().way_back("1.1.0"), install::WayBack::Settled);
        // A state from before B46 is never touched.
        runs("1.1.0").save(&root).unwrap();
        assert_eq!(count_today(&root, Some("1.1.0"), Some(dec(8)), 13).unwrap(), install::Counted::Nothing);
        assert_eq!(UpdateState::load(&root).unwrap(), runs("1.1.0"));
    }

    /// B46-W3 F2: a first install cut after its version was renamed into place and before its state
    /// was saved is installed again by the same package: that version alone on disk, found whole
    /// (`Installed::Already`), is a first install, as it is when just unpacked (`New`). A master that
    /// did update keeps `previous` on disk: its missing state still reads `StateMissing`, and the
    /// same package is refused.
    #[test]
    fn a_first_install_cut_before_its_state_was_saved_is_installed_again() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        let deb = bundle(dir.path(), "1.0.0", "7.0.30", &["6.0", "7.0"]);
        // The cut: the version renamed into place, no state saved.
        assert_eq!(install::install_bundle(&root, &deb).unwrap(), install::Installed::New("1.0.0".into()));
        assert!(!root.state_file().exists());
        // The same package again: whole on disk already, and a first install all the same.
        assert_eq!(install::install_bundle(&root, &deb).unwrap(), install::Installed::Already("1.0.0".into()));
        let world = Recorded::on(&root);
        assert_eq!(install_package(&root, &deb, Path::new("data"), false, false, &world).map_err(|e| format!("{e:#}")), Ok(0));
        let s = UpdateState::load(&root).unwrap();
        assert_eq!((s.current.as_str(), s.last_known_good.as_str(), s.attempting.is_none()), ("1.0.0", "1.0.0", true));
        assert_eq!(s.way_back("1.0.0"), install::WayBack::Settled);
        assert_eq!(*world.hours.borrow(), [true], "a first install sets Windows' active hours");
        // A master that updated from 1.0.0 to 1.1.0, its state lost: 1.1.0's package is refused.
        let updated = UpdateState { previous: "1.0.0".into(), ..runs("1.1.0") };
        let (dir, root) = installed(&[HOMES[0], HOMES[2]], &updated);
        std::fs::remove_file(root.state_file()).unwrap();
        let deb = bundle(dir.path(), "1.1.0", "8.0.4", &["7.0", "8.0"]);
        let e = install_package(&root, &deb, Path::new("data"), false, false, &Recorded::on(&root)).unwrap_err();
        assert!(UpdateState::is_missing(&e), "{e:#}");
        assert!(!root.state_file().exists());
    }

    /// B46-W3: who settles in the tests.
    const BY: &str = "person:goran (uid 1000)";
    const NO_BACKUP: ByHand = ByHand { no_backup: true, no_wait: false };

    /// B46-W3: `update settle` as [`settle`] runs it, with what it reads of the machine given: the
    /// version that serves and its seconds (the supervisor's and its API's), and the version the
    /// service is pointed at.
    fn settle_as(root: &Root, now: i64, serving: Option<(&str, u64, u64)>, pointed: Option<&str>) -> Result<String> {
        let serving = serving.map(|(v, up, api)| Serving { version: v.into(), uptime_secs: up, api_serving_secs: api, under: None });
        let pointed = pointed.map(str::to_string);
        settle_with(root, now, &Asked { serving: &|| serving.clone(), pointed: &|| pointed.clone(), tuning: Tuning::default(), by: BY, patience: Duration::ZERO })
    }

    #[test]
    fn update_settle_is_refused_before_the_confirmation_and_settles_after_it() {
        let t = tempfile::tempdir().unwrap();
        let root = Root(t.path().to_path_buf());
        // Watched: refused with the reason, and the state on disk is as it was.
        let watched = install::apply(&runs("1.0.0"), "1.1.0", &Plan::Attempt { from: "1.0.0".into() }, "helper");
        watched.save(&root).unwrap();
        let refused = settle_as(&root, 10, Some(("1.1.0", 400, 400)), None).unwrap_err().to_string();
        assert!(refused.contains("1.1.0 is not confirmed yet"), "{refused}");
        assert_eq!(UpdateState::load(&root).unwrap(), watched);
        // Confirmed: settled, said so, and who settled it recorded (B46-W3).
        confirmed_on_disk(&root, Some(dec(1)));
        let said = settle_as(&root, 20, Some(("1.1.0", 400, 400)), None).unwrap();
        assert!(said.starts_with("Settled 1.1.0. The way back to 1.0.0 is closed"), "{said}");
        let s = UpdateState::load(&root).unwrap();
        let c = s.confirmation.clone().unwrap();
        assert_eq!((c.settled_at, c.settled_by.as_deref(), c.unproven), (Some(20), Some(BY), false));
        assert_eq!(settled_line(&s).unwrap(), format!("yes ({BY})"));
        assert!(settle_as(&root, 30, Some(("1.1.0", 400, 400)), None).unwrap().contains("settled already"));
    }

    /// B46-W3 N1: the normal `settle` refuses while the version whose API serves is not the state's
    /// `current` (or none serves), with a sentence that names both, and writes nothing.
    #[test]
    fn update_settle_is_refused_while_another_version_serves() {
        let t = tempfile::tempdir().unwrap();
        let root = Root(t.path().to_path_buf());
        let confirmed = confirmed_on_disk(&root, Some(dec(1)));
        let refused = settle_as(&root, 20, Some(("1.0.0", 400, 400)), None).unwrap_err().to_string();
        assert!(refused.contains("names it as the version that runs") && refused.contains("1.1.0 is not settled") && refused.contains("the API that serves is 1.0.0's"), "{refused}");
        let refused = settle_as(&root, 20, None, None).unwrap_err().to_string();
        assert!(refused.contains("1.1.0 is not settled") && refused.contains("no API serves"), "{refused}");
        assert_eq!(UpdateState::load(&root).unwrap(), confirmed);
        assert!(settle_as(&root, 20, Some(("1.1.0", 400, 400)), None).unwrap().starts_with("Settled 1.1.0."));
    }

    /// B46-W2 F2 and B46-W3: `update settle` on a root whose state is missing writes a settled record
    /// for the version that serves, as a person's act, marked unproven; refused while no API serves,
    /// while the service's pointer cannot be read (N2) or names another version (a switch in flight),
    /// when the version that serves is not whole, and before it has run clean by the watch's own test.
    #[test]
    fn update_settle_writes_a_missing_state_for_the_version_that_serves() {
        let (_dir, root) = installed(&HOMES[..3], &runs("1.1.0"));
        std::fs::remove_file(root.state_file()).unwrap();
        assert!(UpdateState::is_missing(&UpdateState::load(&root).unwrap_err()));
        let clean = Some(("1.1.0", 300, 300));
        let refused = settle_as(&root, 10, None, Some("1.1.0")).unwrap_err().to_string();
        assert!(refused.contains("no API serves now"), "{refused}");
        let refused = settle_as(&root, 10, clean, Some("1.0.0")).unwrap_err().to_string();
        assert!(refused.contains("pointed at 1.0.0 while 1.1.0 serves"), "{refused}");
        // B46-W3 N2: a pointer that cannot be read is a refusal, never "no switch in flight".
        let refused = settle_as(&root, 10, clean, None).unwrap_err().to_string();
        assert!(refused.contains("cannot be read"), "{refused}");
        let refused = format!("{:#}", settle_as(&root, 10, Some(("1.2.0", 300, 300)), Some("1.2.0")).unwrap_err());
        assert!(refused.contains("not whole on disk"), "{refused}");
        // B46-W3 F1: not before the watch's clean seconds, of the supervisor and of its API each.
        for (up, api) in [(299, 300), (300, 299), (5000, 10)] {
            let refused = settle_as(&root, 10, Some(("1.1.0", up, api)), Some("1.1.0")).unwrap_err().to_string();
            assert!(refused.contains("has not yet run clean as long as the watch asks (300 seconds)"), "{up}/{api}: {refused}");
        }
        // Nothing was written by a refusal.
        assert!(!root.state_file().exists());
        let said = settle_as(&root, 20, clean, Some("1.1.0")).unwrap();
        assert!(said.starts_with("The update state was missing: written now, 1.1.0") && said.contains(BY) && said.contains("no proven confirmation"), "{said}");
        let s = UpdateState::load(&root).unwrap();
        assert_eq!((s.current.as_str(), s.last_known_good.as_str(), s.attempting.is_none()), ("1.1.0", "1.1.0", true));
        assert_eq!(s.way_back("1.1.0"), install::WayBack::Settled);
        let c = s.confirmation.clone().unwrap();
        assert_eq!((c.version.as_str(), c.settled_at, c.settled_by.as_deref(), c.unproven), ("1.1.0", Some(20), Some(BY), true));
        // Its record says so, on disk and in the status.
        assert!(std::fs::read_to_string(root.state_file()).unwrap().contains("\"unproven\": true"));
        assert!(settled_line(&s).unwrap().starts_with(&format!("yes, unproven: settled from a missing state by {BY}")));
        assert_eq!(crate::updates::way_back_of(Some(&s), "1.1.0", None)["unproven"], true);
    }

    /// B46-W3 F1: `update settle` refuses while another update holds the update lock, and while a
    /// run of the helper is in progress, its watch (outside the update lock) included: on a missing
    /// state, where nothing else would say a watch runs, and on one that is read.
    #[test]
    fn update_settle_is_refused_while_a_helper_run_or_another_update_is_in_progress() {
        let (_dir, root) = installed(&HOMES[..3], &runs("1.1.0"));
        std::fs::remove_file(root.state_file()).unwrap();
        let clean = Some(("1.1.0", 300, 300));
        let run = hold_run(&root).expect("the mark of a run");
        assert!(Lock::helper_runs(&root).unwrap());
        let refused = settle_as(&root, 10, clean, Some("1.1.0")).unwrap_err().to_string();
        assert!(refused.contains("the update helper is running"), "{refused}");
        drop(run);
        assert!(!Lock::helper_runs(&root).unwrap());
        let held = Lock::take(&root, LET_GO).unwrap();
        let refused = settle_as(&root, 10, clean, Some("1.1.0")).unwrap_err().to_string();
        assert!(refused.contains("another update is in progress"), "{refused}");
        drop(held);
        assert!(!root.state_file().exists());
        // A state that is read: refused the same while a run is in progress.
        let confirmed = confirmed_on_disk(&root, Some(dec(1)));
        let run = hold_run(&root).unwrap();
        assert!(settle_as(&root, 20, clean, None).unwrap_err().to_string().contains("the update helper is running"));
        assert_eq!(UpdateState::load(&root).unwrap(), confirmed);
        drop(run);
        // A run that ends within the patience is waited for, and the missing state is settled.
        std::fs::remove_file(root.state_file()).unwrap();
        let run = hold_run(&root).unwrap();
        let ends = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(600));
            drop(run);
        });
        let serving = Some(Serving { version: "1.1.0".into(), uptime_secs: 300, api_serving_secs: 300, under: None });
        let asked = Asked { serving: &|| serving.clone(), pointed: &|| Some("1.1.0".into()), tuning: Tuning::default(), by: BY, patience: LET_GO };
        let began = Instant::now();
        assert!(settle_with(&root, 30, &asked).is_ok());
        assert!(began.elapsed() >= Duration::from_millis(500), "{:?}", began.elapsed());
        ends.join().unwrap();
    }

    /// B46-RV3 F1: a run that starts while a settle checks the mark (holding it for an instant) still
    /// takes it, and holds it: the mark is not lost to the check.
    #[test]
    fn a_run_that_starts_while_a_settle_checks_the_mark_still_takes_it() {
        let (_dir, root) = installed(&HOMES[..3], &runs("1.1.0"));
        let check = Lock::helper_run(&root).unwrap().expect("the check holds the mark for an instant");
        let lets_go = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(check);
        });
        let run = hold_run(&root);
        lets_go.join().unwrap();
        assert!(run.is_some(), "the run went unmarked");
        assert!(Lock::helper_runs(&root).unwrap());
        drop(run);
        assert!(!Lock::helper_runs(&root).unwrap());
    }

    /// B46-W3: who settles is the OS user who runs `update settle`: on Linux the uid and its name,
    /// or sudo's user; on Windows the account. The record reads `person:<user>`.
    #[test]
    fn who_settles_is_the_os_user_that_runs_the_command() {
        assert_eq!(user_of(Some(1000), Some("goran"), None), "goran (uid 1000)");
        assert_eq!(user_of(Some(0), Some("root"), Some(("goran", "1000"))), "goran (uid 1000, through sudo)");
        assert_eq!(user_of(Some(0), Some("root"), None), "root (uid 0)");
        // Not root: sudo's word is not taken (`sudo -u ops` names the caller in SUDO_USER; ops runs it).
        assert_eq!(user_of(Some(1001), Some("ops"), Some(("goran", "1000"))), "ops (uid 1001)");
        assert_eq!(user_of(None, Some(r"ROX\goran"), None), r"ROX\goran");
        let by = settled_by();
        assert!(by.starts_with("person:") && by.len() > "person:".len() && !by.contains("does not say"), "{by}");
    }

    /// B46-W2 F5: `try_update` returns before any network call while the way back is open
    /// ([`held_back`]); settled, it goes on; a state missing on a versioned root is an error, never
    /// a go.
    #[test]
    fn the_automatic_update_asks_global_for_nothing_while_the_way_back_is_open() {
        let t = tempfile::tempdir().unwrap();
        let root = Root(t.path().to_path_buf());
        confirmed_on_disk(&root, Some(dec(1)));
        assert!(held_back(&root).unwrap().is_some_and(|why| why.contains("way back from 1.1.0 to 1.0.0 stays open")));
        // `try_update` itself: false at once, and nothing tried.
        let mut tried = None;
        assert!(!try_update(&root, &mut tried).unwrap());
        assert_eq!(tried, None);
        settle_as(&root, 20, Some(("1.1.0", 400, 400)), None).unwrap();
        assert_eq!(held_back(&root).unwrap(), None);
        std::fs::remove_file(root.state_file()).unwrap();
        std::fs::create_dir_all(root.version_dir("1.1.0")).unwrap();
        assert!(UpdateState::is_missing(&held_back(&root).unwrap_err()));
    }

    /// B46-W2 F5: the version whose API serves, by a real supervisor channel: its `homeVersion` beside
    /// an API that answers ok; nothing while the API does not serve, or nothing answers. B52: its `apiVersion` where it
    /// says one: after a handover no day is counted, and nothing is settled, for the version before.
    #[test]
    fn the_version_that_serves_is_the_supervisors_while_its_api_answers() {
        let nowhere = if cfg!(windows) { r"\\.\pipe\lgr-server-nobody-serves".to_string() } else { std::env::temp_dir().join("lgr-server-nobody-serves.sock").display().to_string() };
        assert_eq!(serving_version_at(&nowhere), None);
        // B46-W3: with its seconds, the supervisor's and its API's, which `update settle` reads.
        let serving = Serving { version: "1.1.0".into(), uptime_secs: 400, api_serving_secs: 390, under: None };
        let handed_over = Serving { version: "1.2.0".into(), under: Some("1.1.0".into()), ..serving.clone() };
        for (i, (api_ok, api_version, want)) in [(true, None, Some(serving)), (true, Some("1.2.0"), Some(handed_over)), (false, Some("1.2.0"), None)].into_iter().enumerate() {
            let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
            let endpoint = if cfg!(windows) {
                format!(r"\\.\pipe\lgr-server-serving-test-{}-{i}", std::process::id())
            } else {
                std::env::temp_dir().join(format!("lgr-server-serving-test-{}-{i}.sock", std::process::id())).display().to_string()
            };
            let (tx, mut rx) = tokio::sync::mpsc::channel::<crate::ipc::Call>(4);
            let serve_at = endpoint.clone();
            rt.spawn(async move {
                let _ = crate::ipc::serve(&serve_at, tx).await;
            });
            rt.spawn(async move {
                while let Some((_, answer)) = rx.recv().await {
                    let _ = answer.send(crate::ipc::Response::status(serde_json::json!({ "uptimeSecs": 400, "homeVersion": "1.1.0", "apiVersion": api_version, "api": { "ok": api_ok, "uptimeSecs": 390 } })));
                }
            });
            // Asked until the channel answers: an API that does not serve answers too, with nothing.
            let mut got = None;
            for _ in 0..50 {
                if health(&rt, &endpoint).is_some() {
                    got = serving_version_at(&endpoint);
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            assert_eq!(got, want, "api ok: {api_ok}");
        }
    }

    /// B47: the release lines `extra` written into `version`'s HOME.json on disk (the manifest's own
    /// bytes are not counted, so the home stays whole).
    fn with_lines(root: &Root, version: &str, extra: serde_json::Value) {
        let file = root.version_dir(version).join(install::MANIFEST);
        let mut home: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        for (k, v) in extra.as_object().unwrap() {
            home[k] = v.clone();
        }
        std::fs::write(&file, home.to_string()).unwrap();
        install::verify_home(&root.version_dir(version)).unwrap();
    }

    /// B47 mend 5 (F1): a supervisor's run, where the test does not turn on which.
    const ANY_RUN: install::SupervisorRun = install::SupervisorRun { pid: 1, started: None, born: None };

    /// B47: 1.1.0 confirmed over 1.0.0, its way back open, both whole on disk.
    fn back_open() -> (tempfile::TempDir, Root, UpdateState) {
        let applied = install::apply(&runs("1.0.0"), "1.1.0", &Plan::Attempt { from: "1.0.0".into() }, "helper");
        let open = confirmed_today(&applied, applied.attempting.as_ref().unwrap(), Some(dec(1)), 5);
        let (dir, root) = installed(&[HOMES[0], HOMES[2]], &open);
        (dir, root, open)
    }

    /// B47: `update back` as [`back`] runs it, with the person's answers and the wait's end given.
    fn back_as(root: &Root, world: &Recorded, answers: &[bool], quiet: Quiet) -> (Result<Option<String>>, Vec<String>) {
        let mut asked = Vec::new();
        let mut answers = answers.iter().copied();
        let mut yes = |text: &str| {
            asked.push(text.to_string());
            answers.next().unwrap_or(false)
        };
        let mut wait = || quiet;
        let result = back_with(root, world, BackAsked { by: BY, reason: "a wrong total on every receipt", now: 65, yes: &mut yes, wait: &mut wait, patience: Duration::ZERO, restarts: true, ask: None });
        (result.map(|said| said.map(|(said, ..)| said)), asked)
    }

    /// B47 (FR-20.126): `update back` after the confirmation, its way back open: what it says before
    /// the yes, then the mark written BEFORE the way back is made (the version left on the failed list,
    /// still the known good one, kept on disk), and the helper started, which makes it: the wait for
    /// what is in flight, the stop, the service pointed at the version before, the start, the helper
    /// left the version left's, then the watch (B47 mend 7, F1: the person's command stops nothing).
    #[test]
    fn update_back_marks_the_way_back_before_it_makes_it_and_keeps_the_version_left() {
        let (_dir, root, open) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        let (said, words) = back_as(&root, &world, &[true], Quiet::Idle);
        let said = said.unwrap().unwrap();
        assert!(said.starts_with("Going back from 1.1.0 to 1.0.0: marked. The update helper makes it now"), "{said}");
        assert!(said.contains("closing it, Ctrl-C or a dropped session changes nothing"), "{said}");
        assert!(words[0].starts_with("This goes back from 1.1.0, confirmed ") && words[0].contains(" ago to 1.0.0, by a restart of the service"), "{}", words[0]);
        assert!(words[0].contains("nothing written since is lost") && words[0].contains("Pay or empty open carts first"), "{}", words[0]);
        assert_eq!(world.asked(), ["state: 1.0.0 runs", "start-helper"]);
        // The mark under the lock; the helper started after it is let go, so its run takes it at once.
        assert_eq!(world.asked_without_the_lock(), ["start-helper"]);
        // The helper's run makes it.
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let helper = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &helper, &mut |_| panic!("not a way back of the helper's own")).unwrap(), Turn::Back(mark));
        assert_eq!(helper.asked(), ["quiet", "stop", "point-service 1.0.0", "restart", "point-helper 1.1.0"]);
        assert!(helper.all_under_the_lock());
        let s = UpdateState::load(&root).unwrap();
        let mark = s.going_back.clone().unwrap();
        assert_eq!((mark.left.as_str(), mark.to.as_str(), mark.by.as_str(), mark.at), ("1.1.0", "1.0.0", BY, 65));
        assert_eq!((s.current.as_str(), s.last_known_good.as_str(), s.ways_back), ("1.0.0", "1.1.0", 1));
        assert!(s.has_failed("1.1.0"));
        // The version left stays on disk while the mark stands; the contract steps stay held.
        assert!(install::to_prune(&["1.0.0".into(), "1.1.0".into()], &s).is_empty());
        assert!(crate::migration_hold::decide(&Ok(s.clone()), "1.0.0").hold);
        // While it stands: no other way back, no settle, and no newer version.
        assert!(s.back_to().unwrap_err().said.contains("a way back from 1.1.0 to 1.0.0 is under way"));
        assert!(s.clone().settle(70, BY).unwrap_err().contains("is watched"));
        assert!(matches!(install::plan(&s, "1.2.0", true), Plan::Refused(why) if why.contains("is watched")));
        // Nothing marked before: the state on disk before the way back was the open one.
        assert_ne!(s, open);
    }

    /// B47: `update back` refused, with the reason, and nothing written or asked of the machine: before
    /// the confirmation, once settled, where the release's fourth line says the version before cannot
    /// read what it wrote, when the person says no, and when a receipt prints or a task runs past the
    /// 60 seconds of waiting. With no answer from the API it says so and goes on after a second yes.
    #[test]
    fn update_back_is_refused_where_it_cannot_be_made_and_called_off_while_work_is_in_flight() {
        let refused = |state: &UpdateState, lines: Option<serde_json::Value>, answers: &[bool], quiet: Quiet| {
            let (_dir, root) = installed(&[HOMES[0], HOMES[2]], state);
            if let Some(l) = lines {
                with_lines(&root, "1.1.0", l);
            }
            let before = std::fs::read(root.state_file()).unwrap();
            let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
            let (result, words) = back_as(&root, &world, answers, quiet);
            assert_eq!(world.asked(), Vec::<String>::new(), "nothing asked of the machine");
            assert_eq!(std::fs::read(root.state_file()).unwrap(), before, "nothing written");
            (result.map_err(|e| format!("{e:#}")), words)
        };
        let (_d, _r, open) = back_open();
        // Watched still: the watch goes back by itself.
        let watched = install::apply(&runs("1.0.0"), "1.1.0", &Plan::Attempt { from: "1.0.0".into() }, "helper");
        let (r, words) = refused(&watched, None, &[true], Quiet::Idle);
        assert!(r.unwrap_err().contains("1.1.0 is still watched"));
        assert!(words.is_empty(), "refused before any question");
        // Not confirmed: the state names another version as known good (no watch confirmed 1.1.0).
        let unconfirmed = UpdateState { last_known_good: "1.0.0".into(), ..open.clone() };
        assert!(refused(&unconfirmed, None, &[true], Quiet::Idle).0.unwrap_err().contains("no way back from 1.1.0: the update state does not name 1.1.0 as the version known good"));
        // Settled.
        let mut settled = open.clone();
        settled.settle(9, BY).unwrap();
        assert!(refused(&settled, None, &[true], Quiet::Idle).0.unwrap_err().contains("1.1.0 is settled"));
        // The fourth line: 1.1.0 writes what versions older than 1.0.1 cannot read. Refused before the
        // yes; with a line that names 1.0.0 or none, the question is asked.
        let (r, words) = refused(&open, Some(serde_json::json!({ "readsBack": "1.0.1" })), &[true], Quiet::Idle);
        assert!(r.unwrap_err().contains("1.1.0 writes what versions older than 1.0.1 cannot read, and 1.0.0 is older"));
        assert!(words.is_empty());
        // The person says no.
        let (r, words) = refused(&open, Some(serde_json::json!({ "readsBack": "1.0.0" })), &[false], Quiet::Idle);
        assert_eq!((r.unwrap(), words.len()), (None, 1));
        // A receipt prints for the whole minute: called off, saying so; a task, saying so.
        let (r, _) = refused(&open, None, &[true], Quiet::GaveUp { fiscal: 1, tasks: 0 });
        assert!(r.unwrap_err().contains("a receipt is printing (a fiscal command is in flight) after 60 seconds of waiting"));
        // B47 mend 3 (F-G): both in flight, both named.
        let (r, _) = refused(&open, None, &[true], Quiet::GaveUp { fiscal: 1, tasks: 2 });
        assert!(r.unwrap_err().contains("a receipt is printing (a fiscal command is in flight) and 2 background task(s) run after 60 seconds of waiting"));
        let (r, _) = refused(&open, None, &[true], Quiet::GaveUp { fiscal: 0, tasks: 2 });
        assert!(r.unwrap_err().contains("2 background task(s) run after 60 seconds of waiting"));
        // No answer from the API: said, and a second yes asked; no is no.
        let (r, words) = refused(&open, None, &[true, false], Quiet::NoAnswer);
        assert_eq!(r.unwrap(), None);
        assert!(words[1].starts_with("The server's API does not answer") && words[1].contains("unknown outcome"), "{words:?}");
        // ... and with that yes, it is made with no wait.
        let (_dir, root) = installed(&[HOMES[0], HOMES[2]], &open);
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        let (r, words) = back_as(&root, &world, &[true, true], Quiet::NoAnswer);
        assert!(r.unwrap().is_some() && words.len() == 2);
        assert_eq!(world.asked(), ["state: 1.0.0 runs", "start-helper"]);
    }

    /// B47 (rows 21, 65, 73): the watch of a way back a person asked is taken up by every run while
    /// its mark stands; a run ended inside it leaves the mark, the next takes it up; when the version
    /// gone back to fails the watch's numbers the helper returns to the version left, once: the state
    /// first (the mark ended, the version left off the failed list, its steps to apply again), then the
    /// wait, the stop, the pointers and the start, and the return's own start watched. A later run finds
    /// nothing to take up, and never returns or goes back again by itself.
    #[test]
    fn a_way_back_whose_version_does_not_run_returns_to_the_version_left_once_and_a_later_run_takes_it_up() {
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();

        // A run that finds the mark watches it ...
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("not a way back made now")).unwrap(), Turn::Back(mark.clone()));
        assert_eq!(world.asked(), ["point-helper 1.1.0"], "the helper stays the version left's");
        // ... and is ended inside its watch: the mark stands.
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        assert_eq!(back_watch(&root, &mark, &world, &mut |_| Verdict::Wait, &|| 70).unwrap(), BackEnd::Stands);
        assert_eq!(world.asked(), Vec::<String>::new());
        assert_eq!(UpdateState::load(&root).unwrap().going_back.as_ref(), Some(&mark));

        // The next run takes it up: 1.0.0 fails its watch, and the helper returns to 1.1.0.
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("not a way back made now")).unwrap(), Turn::Back(mark.clone()));
        let mut watched = Vec::new();
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        let end = back_watch(
            &root,
            &mark,
            &world,
            &mut |v| {
                watched.push(v.to_string());
                if v == "1.0.0" {
                    Verdict::Failed("its API exited 3 times within 10 minutes".into())
                } else {
                    // The return's own start: its steps are applied again at it.
                    let s = UpdateState::load(&root).unwrap();
                    assert_eq!(crate::migration_hold::decide(&Ok(s), "1.1.0").failed, ["1.1.0"]);
                    Verdict::Confirmed
                }
            },
            &|| 80,
        )
        .unwrap();
        assert_eq!(end, BackEnd::Returned(Verdict::Confirmed));
        assert_eq!(watched, ["1.0.0", "1.1.0"]);
        // The state first (the return marked, the mark ended), then the machine; then the return's own start
        // watched, after which its steps are not applied again.
        assert_eq!(world.asked(), ["state: 1.1.0 runs", "quiet", "stop", "point-service 1.1.0", "point-helper 1.1.0", "restart", "state: 1.1.0 runs"]);
        let s = UpdateState::load(&root).unwrap();
        assert_eq!((s.current.as_str(), s.last_known_good.as_str(), s.going_back.as_ref()), ("1.1.0", "1.1.0", None));
        assert!(!s.has_failed("1.1.0"), "the version left is off the failed list");
        let r = s.returned.clone().unwrap();
        assert_eq!((r.version.as_str(), r.from.as_str(), r.steps_again), ("1.1.0", "1.0.0", false));
        // Its watch ended: the start after it applies nothing again.
        assert!(crate::migration_hold::decide(&Ok(s.clone()), "1.1.0").failed.is_empty());
        // The way back stays open, and the person decides.
        assert!(matches!(s.way_back("1.1.0"), install::WayBack::Open { .. }));

        // The return is made once: a later run finds no mark, and the old mark changes nothing.
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("nothing to make")).unwrap(), Turn::Nothing);
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert_eq!(back_watch(&root, &mark, &world, &mut |_| Verdict::Failed("again".into()), &|| 90).unwrap(), BackEnd::Replaced);
        assert_eq!(world.asked(), Vec::<String>::new());
    }

    /// B47 mend (F1): the start after a return, as the supervisor decides it, with its record
    /// (`migration_hold::AgainDone`) in `data`. Named: whether the steps of `version` are applied again.
    fn named_again(root: &Root, data: &Path, version: &str) -> bool {
        let done = crate::migration_hold::AgainDone::load(&crate::migration_hold::again_file(data));
        crate::migration_hold::decide_after(&UpdateState::load(root), version, done.as_ref()).failed.iter().any(|v| v == version)
    }

    /// B47 mend (F1): what the supervisor does at that start: the record it owes, written once its API
    /// answers that it applied the steps again and serves.
    fn served(root: &Root, data: &Path, version: &str) {
        let env: std::collections::BTreeMap<String, String> = [("LGR_SERVER_VERSION", version), (crate::migration_hold::FAILED_ENV, version)].iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        let done = crate::migration_hold::again_given(&env, &UpdateState::load(root)).expect("a start after a return owes its record");
        let body = format!(r#"{{"ok":true,"migrations":{{"failedVersions":["{version}"]}}}}"#);
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(crate::migration_hold::record_when_served(&crate::migration_hold::again_file(data), &done, Duration::from_millis(1), || {
            let body = body.clone();
            async move { Ok(Some((200, body))) }
        }));
    }

    /// B47 mend (F1): a return whose watch never ends leaves `steps_again` in the state, and no later run
    /// of the helper finds a mark to clear it by: the return's start stopped inside its watch (a restart
    /// of the machine, an OS stop, the helper ended), or the return saved and then cut by a failure of
    /// its stop. The first start of the version returned to applies its steps again; once its API has
    /// served, the supervisor's record stands, and no start after it applies them again.
    #[test]
    fn a_return_whose_watch_never_ends_applies_the_steps_again_at_one_start_only() {
        // A stop inside the return's watch.
        let (_dir, root, _) = back_open();
        let data = tempfile::tempdir().unwrap();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        let end = back_watch(&root, &mark, &world, &mut |v| if v == "1.0.0" { Verdict::Failed("its API exited 3 times within 10 minutes".into()) } else { Verdict::Wait }, &|| 80).unwrap();
        assert_eq!(end, BackEnd::Returned(Verdict::Wait));
        let r = UpdateState::load(&root).unwrap().returned.unwrap();
        assert!(r.steps_again, "no watch ended: the state still names it");
        // B47 mend 3 (F-A): not judged, so a later run takes the return up (and judges it, below in
        // `a_return_whose_restart_is_refused_…`); here none ever ends its watch.
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("nothing to make")).unwrap(), Turn::Return(r, false), "a later run takes the return up");
        assert!(named_again(&root, data.path(), "1.1.0"), "the first start applies them again");
        served(&root, data.path(), "1.1.0");
        for start in 2..5 {
            assert!(!named_again(&root, data.path(), "1.1.0"), "start {start} applies nothing again");
        }

        // A failure after the return was saved: its stop.
        let (_dir, root, _) = back_open();
        let data = tempfile::tempdir().unwrap();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let world = Recorded { service: Some("1.0.0".into()), fail_stop: true, ..Recorded::on(&root) };
        assert!(back_watch(&root, &mark, &world, &mut |_| Verdict::Failed("its API exited 3 times within 10 minutes".into()), &|| 80).is_err());
        let s = UpdateState::load(&root).unwrap();
        assert!(s.going_back.is_none() && s.returned.as_ref().unwrap().steps_again, "saved, and not made");
        // The next run makes the return from the state (`reconcile`: the stop, the pointer, the restart),
        // then takes the return up to watch it (B47 mend 3, F-A), and is ended there.
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        let r = UpdateState::load(&root).unwrap().returned.unwrap();
        assert_eq!(turn(&root, &world, &mut |_| panic!("watched as the return, not as a way back")).unwrap(), Turn::Return(r, true));
        assert_eq!(world.asked(), ["quiet", "stop", "point-service 1.1.0", "restart", "point-helper 1.1.0"]);
        assert!(UpdateState::load(&root).unwrap().returned.unwrap().steps_again);
        assert!(named_again(&root, data.path(), "1.1.0"));
        served(&root, data.path(), "1.1.0");
        assert!(!named_again(&root, data.path(), "1.1.0"), "the start after it applies nothing again");
    }

    /// B47 mend 4 (finding 1; the third review's probe): the return saved, its pointer not moved (the
    /// helper ended between the save and `point_service`), and nothing running when the next run's
    /// `reconcile` points the service: that moves the pointer and starts nothing, so the run does not
    /// take it as restarted. It starts the version returned to at once, counted (no supervisor runs to
    /// wake a later run), and judges it only by that start's watch.
    #[test]
    fn a_return_pointed_while_nothing_runs_is_started_and_judged_by_its_own_start() {
        for (watched, ran) in [(Verdict::Failed("it has not been running for 180 seconds".into()), false), (Verdict::Confirmed, true)] {
            let (_dir, root, _) = back_open();
            let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
            back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
            let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
            // The helper ends between the return's save and its pointer (a stop that fails stands in for it).
            let world = Recorded { service: Some("1.0.0".into()), fail_stop: true, ..Recorded::on(&root) };
            assert!(back_watch(&root, &mark, &world, &mut |_| Verdict::Failed("it has not been running for 180 seconds".into()), &|| 80).is_err());
            assert!(UpdateState::load(&root).unwrap().returned.unwrap().verdict.is_none());
            // The next run: the pointer still names 1.0.0, which exited at its start; nothing runs.
            let world = Recorded { service: Some("1.0.0".into()), running: false, ..Recorded::on(&root) };
            let t = turn(&root, &world, &mut |_| panic!("not a way back")).unwrap();
            assert_eq!(world.asked(), ["point-service 1.1.0", "point-helper 1.1.0"], "pointed, and nothing started");
            let Turn::Return(r, restarted) = t else { panic!("{t:?}") };
            assert!(!restarted, "a pointer moved while nothing ran is no restart");
            let world = Recorded { service: Some("1.1.0".into()), running: false, ..Recorded::on(&root) };
            let mut looked = vec![];
            let end = return_watch(
                &root,
                &r,
                restarted,
                &world,
                &mut |v| {
                    looked.push(v.to_string());
                    watched.clone()
                },
                &|| 90,
            )
            .unwrap();
            assert_eq!(world.asked().iter().filter(|a| *a == "restart").count(), 1, "started at once, with no wait");
            assert_eq!(looked, ["1.1.0"]);
            assert_eq!(end, ReturnEnd::Judged(watched.clone()));
            let r = UpdateState::load(&root).unwrap().returned.unwrap();
            assert_eq!((r.restarts, r.restarted_at, r.verdict.as_ref().map(|v| v.ran)), (1, 90, Some(ran)));
            assert_eq!(r.person_needed(), !ran);
        }
    }

    /// B47 mend 4 (finding 3): a restart refused (systemd's bus away, #1062) says nothing of the
    /// version returned to, and never judges it. After the stop, with nothing running, the return's
    /// run starts it again at once and, refused again, waits to try once more ([`wait_to_retry`]): no
    /// supervisor wakes a later run. While the version gone back to answers, the runs its supervisor
    /// wakes try again, 16 minutes apart at most, with no end, and the status says what runs. Only
    /// the version's own start is judged.
    #[test]
    fn a_return_whose_restart_is_refused_is_tried_again_with_no_end_and_judged_only_by_its_own_start() {
        let (_dir, root, _) = back_open();
        let data = tempfile::tempdir().unwrap();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        // Stopped, pointed, and the restart refused: nothing runs (B47 mend 5: 1.0.0 ran until the stop).
        let world = Recorded { service: Some("1.0.0".into()), fail_restart: true, ..Recorded::on(&root) };
        let end = back_watch(
            &root,
            &mark,
            &world,
            &mut |v| {
                assert_eq!(v, "1.0.0", "the version returned to is never watched: it was never started");
                Verdict::Failed("its API exited 3 times within 10 minutes".into())
            },
            &|| 80,
        )
        .unwrap();
        assert_eq!(end, BackEnd::ReturnWaits(80 + install::return_restart_wait(1)));
        assert_eq!(world.asked().iter().filter(|a| *a == "restart").count(), 2, "the return's own, then one more at once");
        let r = UpdateState::load(&root).unwrap().return_pending().cloned().expect("not judged");
        assert_eq!((r.restarts, r.restarted_at), (1, 80));
        assert!(r.seen.starts_with("no version runs, and the restart for it was refused"), "{}", r.seen);
        // 1.0.0 runs again, and the restart is still refused: tried again by the runs its supervisor
        // wakes, each due a longer wait after the last, 16 minutes at most, with no end.
        let mut now = 80;
        for n in 1..9 {
            let s = UpdateState::load(&root).unwrap();
            let r = s.return_pending().cloned().expect("never judged by a refused restart");
            assert_eq!((r.restarts, r.restarted_at), (n, now));
            assert!(crate::updates::mark_wake_due(Some(&s), "1.0.0", &ANY_RUN, None));
            let due = now + install::return_restart_wait(n);
            let world = Recorded { service: Some("1.1.0".into()), answers: Some("1.0.0".into()), fail_restart: true, ..Recorded::on(&root) };
            assert_eq!(return_watch(&root, &r, false, &world, &mut |_| panic!("not yet"), &|| due - 1).unwrap(), ReturnEnd::Stands);
            assert!(!world.asked().contains(&"restart".to_string()));
            let world = Recorded { service: Some("1.1.0".into()), answers: Some("1.0.0".into()), fail_restart: true, ..Recorded::on(&root) };
            assert_eq!(return_watch(&root, &r, false, &world, &mut |_| panic!("never watched: its restart was refused"), &|| due).unwrap(), ReturnEnd::Stands);
            assert!(world.asked().contains(&"restart".to_string()));
            now = due;
        }
        assert_eq!(install::return_restart_wait(8), 960, "16 minutes at most");
        let s = UpdateState::load(&root).unwrap();
        let r = s.returned.clone().unwrap();
        assert!(!r.person_needed() && r.verdict.is_none());
        let line = returned_line(&r);
        assert!(line.contains("does not run it yet: 1.0.0 runs instead, and the restart for it was refused") && line.contains("(9 restart(s) so far)"), "{line}");
        assert!(!line.contains("no version serves"), "{line}");
        assert_eq!(crate::updates::way_back_of(Some(&s), "1.0.0", None)["returned"]["personNeeded"], false);
        // The bus back: restarted, watched, confirmed; only that ends `steps_again`.
        let r = s.return_pending().cloned().unwrap();
        let due = r.next_restart_at();
        let world = Recorded { service: Some("1.1.0".into()), answers: Some("1.0.0".into()), ..Recorded::on(&root) };
        let end = return_watch(
            &root,
            &r,
            false,
            &world,
            &mut |v| {
                assert_eq!(v, "1.1.0");
                assert!(named_again(&root, data.path(), "1.1.0"), "its start applies them again");
                Verdict::Confirmed
            },
            &|| due,
        )
        .unwrap();
        assert_eq!(end, ReturnEnd::Judged(Verdict::Confirmed));
        let s = UpdateState::load(&root).unwrap();
        let r = s.returned.clone().unwrap();
        assert_eq!((r.steps_again, r.verdict.as_ref().map(|v| v.ran)), (false, Some(true)));
        assert!(returned_line(&r).starts_with("WAY BACK FAILED  1.0.0 did not run (its API exited 3 times within 10 minutes): the server returned to 1.1.0"));
        // Judged: no run takes it up again, and the supervisor wakes none.
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("nothing to make")).unwrap(), Turn::Nothing);
        assert!(!crate::updates::mark_wake_due(Some(&s), "1.1.0", &ANY_RUN, None));
    }

    /// B47 mend 4 (finding 3): the run that found nothing running and its restart refused waits until
    /// the next restart is due, looking every 15 seconds, and goes on at once when a service runs;
    /// never while the helper is being stopped.
    #[test]
    fn a_run_that_found_nothing_running_and_its_restart_refused_waits_and_tries_again() {
        let clock = std::cell::Cell::new(100i64);
        let mut slept = vec![];
        let go = wait_to_retry(
            160,
            &|| clock.get(),
            &|| false,
            &|| false,
            &mut |d| {
                slept.push(d.as_secs());
                clock.set(clock.get() + d.as_secs() as i64);
            },
        );
        assert!(go);
        assert_eq!(slept, [15, 15, 15, 15]);
        assert!(wait_to_retry(10_000, &|| 100, &|| true, &|| false, &mut |_| panic!("a service runs: at once")));
        assert!(!wait_to_retry(10_000, &|| 100, &|| false, &|| true, &mut |_| panic!("stopping: no wait")));
    }

    /// B47 mend 4 (findings 3 and 2): a return whose restart is lost (the version gone back to still
    /// answers after it) is restarted again by later runs, 16 minutes apart at most, with no end, and
    /// never judged failed for it. It is judged failed only when its own start fails its watch; then a
    /// person must act, the helper is woken no more for it, and `steps_again` stays for the first start
    /// that serves. A person restarts it: the supervisor wakes the helper, which watches that start by the
    /// full numbers and, clean, ends the record (kept as history) and its alarm (B47 mend 5, F1).
    #[test]
    fn a_return_whose_restart_is_lost_is_retried_with_no_end_judged_by_its_own_start_and_ended_when_it_serves() {
        let (_dir, root, _) = back_open();
        let data = tempfile::tempdir().unwrap();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        let lost = |v: &str| if v == "1.0.0" { Verdict::Failed("its API exited 3 times within 10 minutes".into()) } else { Verdict::AwaitsRestart { runs: "1.0.0".into() } };
        assert_eq!(back_watch(&root, &mark, &world, &mut lost.clone(), &|| 80).unwrap(), BackEnd::Returned(Verdict::Wait));
        assert_eq!(UpdateState::load(&root).unwrap().returned.unwrap().seen, "1.0.0 runs instead");
        let mut now = 80;
        for n in 0..8 {
            let r = UpdateState::load(&root).unwrap().return_pending().cloned().expect("never judged by a lost restart");
            assert_eq!((r.restarts, r.restarted_at), (n, now));
            let due = now + install::return_restart_wait(n);
            let world = Recorded { service: Some("1.1.0".into()), answers: Some("1.0.0".into()), ..Recorded::on(&root) };
            assert_eq!(return_watch(&root, &r, false, &world, &mut |_| panic!("not yet"), &|| due - 1).unwrap(), ReturnEnd::Stands);
            let world = Recorded { service: Some("1.1.0".into()), answers: Some("1.0.0".into()), ..Recorded::on(&root) };
            assert_eq!(return_watch(&root, &r, false, &world, &mut lost.clone(), &|| due).unwrap(), ReturnEnd::Stands);
            assert!(world.asked().contains(&"restart".to_string()));
            now = due;
        }
        let s = UpdateState::load(&root).unwrap();
        let r = s.returned.clone().unwrap();
        assert!(!r.person_needed() && r.verdict.is_none());
        assert!(returned_line(&r).contains("does not run it yet: 1.0.0 runs instead"), "{}", returned_line(&r));
        assert!(crate::updates::mark_wake_due(Some(&s), "1.0.0", &ANY_RUN, None));
        // Its own start fails its watch: judged failed, and a person must act.
        let r = s.return_pending().cloned().unwrap();
        let due = r.next_restart_at();
        let world = Recorded { service: Some("1.1.0".into()), answers: Some("1.0.0".into()), ..Recorded::on(&root) };
        let end = return_watch(&root, &r, false, &world, &mut |_| Verdict::Failed("it has not been running for 180 seconds".into()), &|| due).unwrap();
        assert_eq!(end, ReturnEnd::Judged(Verdict::Failed("it has not been running for 180 seconds".into())));
        assert!(world.asked().contains(&"restart".to_string()), "judged only after its own start");
        let s = UpdateState::load(&root).unwrap();
        let r = s.returned.clone().unwrap();
        assert!(r.person_needed() && r.steps_again, "a person must act, and the steps wait for the first start that serves");
        let line = returned_line(&r);
        assert!(line.starts_with("WAY BACK AND RETURN FAILED  1.0.0 did not run") && line.ends_with("a person must act at the machine"), "{line}");
        assert_eq!(crate::updates::way_back_of(Some(&s), "1.0.0", None)["returned"]["personNeeded"], true);
        assert!(!crate::updates::mark_wake_due(Some(&s), "1.0.0", &ANY_RUN, None), "nothing for a run to do");
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("nothing to make")).unwrap(), Turn::Nothing);
        // Nothing ran at the verdict (`judged` none). A person starts the service: its supervisor is a
        // start after the verdict, and wakes the helper; the first start that serves applies the steps
        // again, once.
        assert_eq!(r.verdict.as_ref().unwrap().judged, None);
        let person = install::SupervisorRun { pid: 5100, started: Some(due + 50), born: None };
        assert!(crate::updates::mark_wake_due(Some(&s), "1.1.0", &person, None), "woken to watch it");
        assert!(named_again(&root, data.path(), "1.1.0"));
        served(&root, data.path(), "1.1.0");
        assert!(!named_again(&root, data.path(), "1.1.0"));
        // Nothing runs: nothing watched, nothing ended.
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert_eq!(return_started_again(&root, &world, &mut |_| panic!("nothing runs"), &|| due + 60).unwrap(), None);
        // B47 mend 5 (F1): that start watched by the full numbers; clean, the record ends, kept as
        // history, and the alarm with it.
        let world = Recorded { service: Some("1.1.0".into()), supervisor: Some(person.clone()), ..Recorded::on(&root) };
        let mut watched = vec![];
        let end = return_started_again(
            &root,
            &world,
            &mut |v| {
                watched.push(v.to_string());
                Verdict::Confirmed
            },
            &|| due + 700,
        )
        .unwrap();
        assert_eq!((end, watched), (Some(Verdict::Confirmed), vec!["1.1.0".to_string()]));
        let s = UpdateState::load(&root).unwrap();
        assert!(s.return_live().is_none());
        let r = s.returned.clone().unwrap();
        assert!(!r.person_needed() && r.ended.as_ref().is_some_and(|e| e.at == due + 700 && e.why.contains("started again") && e.why.contains("ran clean")), "{r:?}");
        assert!(crate::updates::way_back_of(Some(&s), "1.1.0", None)["returned"].is_null());
        assert!(!crate::updates::mark_wake_due(Some(&s), "1.1.0", &person, None));
        assert_eq!(return_started_again(&root, &world, &mut |_| panic!("ended once"), &|| due + 800).unwrap(), None);
    }

    /// B47 mend 5 (F1; review 4): a return judged failed while the supervisor of the version returned to
    /// runs on (its API exited three times in ten minutes; `backoff.rs` and `Restart=always` start it
    /// again with no end). That run is recorded with the verdict, and is never woken for nor watched:
    /// an API that never serves wakes nobody every minute (a), and one that serves between its crashes
    /// never ends the alarm (b). Only a start after the verdict is watched by the full numbers: one
    /// that crash-loops too is named by the verdict and woken for no more; one that runs clean ends it.
    #[test]
    fn a_return_judged_failed_under_a_supervisor_that_runs_on_is_ended_only_by_a_later_start_that_runs_clean() {
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let judged = install::SupervisorRun { pid: 4200, started: Some(75), born: None };
        let world = Recorded { service: Some("1.0.0".into()), supervisor: Some(judged.clone()), ..Recorded::on(&root) };
        let crashes = || Verdict::Failed("its API exited 3 times within 10 minutes".into());
        assert_eq!(back_watch(&root, &mark, &world, &mut |_| crashes(), &|| 80).unwrap(), BackEnd::Returned(crashes()));
        let s = UpdateState::load(&root).unwrap();
        let r = s.return_live().cloned().unwrap();
        assert!(r.person_needed());
        assert_eq!(r.verdict.as_ref().unwrap().judged.as_ref(), Some(&judged), "the supervisor that ran it, recorded with the verdict");
        // (a) and (b): the supervisor judged wakes nobody, now or ever, and a run that finds it (the
        // service's next start of the helper, a run another wake made) neither watches nor ends.
        for since in [None, Some(crate::updates::MARK_WAKE_EVERY), Some(Duration::from_secs(86_400))] {
            assert!(!crate::updates::mark_wake_due(Some(&s), "1.1.0", &judged, since));
        }
        let crash_loop = Recorded { service: Some("1.1.0".into()), supervisor: Some(judged.clone()), ..Recorded::on(&root) };
        for at in [200, 900, 86_400] {
            assert_eq!(return_started_again(&root, &crash_loop, &mut |_| panic!("the run judged is never watched"), &|| at).unwrap(), None);
        }
        assert!(UpdateState::load(&root).unwrap().return_live().is_some_and(install::Returned::person_needed), "the alarm stands");
        // A person starts it again, and it crash-loops too: watched, failed, named by the verdict.
        let again = install::SupervisorRun { pid: 4300, started: Some(1_000), born: None };
        assert!(crate::updates::mark_wake_due(Some(&s), "1.1.0", &again, None));
        let world = Recorded { service: Some("1.1.0".into()), supervisor: Some(again.clone()), ..Recorded::on(&root) };
        assert_eq!(return_started_again(&root, &world, &mut |_| crashes(), &|| 1_700).unwrap(), Some(crashes()));
        let s = UpdateState::load(&root).unwrap();
        let r = s.return_live().cloned().unwrap();
        let v = r.verdict.clone().unwrap();
        assert!(r.person_needed() && !v.ran && v.at == 1_700 && v.judged.as_ref() == Some(&again), "{r:?}");
        assert!(!crate::updates::mark_wake_due(Some(&s), "1.1.0", &again, None), "woken no more for it");
        assert_eq!(return_started_again(&root, &world, &mut |_| panic!("watched once"), &|| 1_800).unwrap(), None);
        // A start that runs clean by the full numbers ends it.
        let fixed = install::SupervisorRun { pid: 4400, started: Some(2_000), born: None };
        assert!(crate::updates::mark_wake_due(Some(&s), "1.1.0", &fixed, None));
        let world = Recorded { service: Some("1.1.0".into()), supervisor: Some(fixed.clone()), ..Recorded::on(&root) };
        assert_eq!(return_started_again(&root, &world, &mut |_| Verdict::Confirmed, &|| 2_700).unwrap(), Some(Verdict::Confirmed));
        let s = UpdateState::load(&root).unwrap();
        assert!(s.return_live().is_none() && s.returned.as_ref().unwrap().ended.is_some());
        assert!(!crate::updates::mark_wake_due(Some(&s), "1.1.0", &fixed, None));
    }

    /// B47 mend 5 (F2; review 4's probe): the return saved, the helper ended before its stop, and the
    /// version gone back to's supervisor still running, so the next run's `reconcile` stops it and
    /// points the service, and its restart is refused (#1062). That leaves nothing running and no
    /// supervisor to wake a later run, so the run does not end on it: the return's watch takes it up,
    /// starts it at once and, refused again, the run waits to try again. A pointer that will not move
    /// after the stop never leaves the service stopped: tried twice, then the restart starts what it
    /// still names, and a later run points it again.
    #[test]
    fn a_refused_restart_or_a_pointer_not_moved_after_reconciles_stop_leaves_the_return_to_its_watch() {
        let saved = || {
            let (dir, root, _) = back_open();
            let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
            back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
            let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
            let world = Recorded { service: Some("1.0.0".into()), fail_stop: true, ..Recorded::on(&root) };
            assert!(back_watch(&root, &mark, &world, &mut |_| Verdict::Failed("its API exited 3 times within 10 minutes".into()), &|| 80).is_err());
            (dir, root)
        };
        // The restart refused.
        let (_dir, root) = saved();
        let world = Recorded { service: Some("1.0.0".into()), running: true, fail_restart: true, ..Recorded::on(&root) };
        let t = turn(&root, &world, &mut |_| panic!("not a way back")).unwrap();
        let r = UpdateState::load(&root).unwrap().return_pending().cloned().expect("not judged");
        assert_eq!(t, Turn::Return(r.clone(), false), "not restarted: the return's watch takes it up");
        assert_eq!(world.asked(), ["quiet", "stop", "point-service 1.1.0", "restart", "state: 1.1.0 runs", "point-helper 1.1.0"], "the refusal recorded on the state");
        assert!(!world.running(), "nothing runs");
        let end = return_watch(&root, &r, false, &world, &mut |_| panic!("never watched: never started"), &|| 90).unwrap();
        assert_eq!(end, ReturnEnd::NothingRuns(90 + install::return_restart_wait(1)), "the run waits and tries again");
        let r = UpdateState::load(&root).unwrap().return_pending().cloned().unwrap();
        assert!(r.seen.starts_with("no version runs, and the restart for it was refused") && r.verdict.is_none(), "{r:?}");
        // The next turn of that run, the restart allowed: started, and judged by its own start.
        let world = Recorded { service: Some("1.1.0".into()), running: false, ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("not a way back")).unwrap(), Turn::Return(r.clone(), false));
        assert_eq!(return_watch(&root, &r, false, &world, &mut |_| Verdict::Confirmed, &|| 200).unwrap(), ReturnEnd::Judged(Verdict::Confirmed));

        // The pointer not moved at the first try: moved at the second, and restarted on it.
        let (_dir, root) = saved();
        let world = Recorded { service: Some("1.0.0".into()), fail_point: std::cell::Cell::new(1), ..Recorded::on(&root) };
        let t = turn(&root, &world, &mut |_| panic!("not a way back")).unwrap();
        assert!(matches!(t, Turn::Return(_, true)), "{t:?}");
        assert_eq!(world.asked(), ["quiet", "stop", "point-service 1.1.0", "point-service 1.1.0", "restart", "point-helper 1.1.0"]);
        // Not at the second either: restarted on what it still names, never left stopped.
        let (_dir, root) = saved();
        let world = Recorded { service: Some("1.0.0".into()), fail_point: std::cell::Cell::new(2), answers: Some("1.0.0".into()), ..Recorded::on(&root) };
        let t = turn(&root, &world, &mut |_| panic!("not a way back")).unwrap();
        let Turn::Return(r, restarted) = t else { panic!("{t:?}") };
        assert!(!restarted && world.running(), "restarted on 1.0.0, and not taken as the return's restart");
        assert_eq!(world.asked(), ["quiet", "stop", "point-service 1.1.0", "point-service 1.1.0", "restart", "state: 1.1.0 runs", "point-helper 1.1.0"], "the pointing failure recorded");
        assert_eq!(return_watch(&root, &r, false, &world, &mut |_| panic!("not yet"), &|| 90).unwrap(), ReturnEnd::Stands);
        assert_eq!(UpdateState::load(&root).unwrap().return_pending().unwrap().seen, "1.0.0 runs instead");

        // The same in the return's own stop (`back_watch`): the pointer not moved, restarted on 1.0.0.
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let world = Recorded { service: Some("1.0.0".into()), fail_point: std::cell::Cell::new(2), answers: Some("1.0.0".into()), ..Recorded::on(&root) };
        let end = back_watch(&root, &mark, &world, &mut |v| if v == "1.0.0" { Verdict::Failed("its API exited 3 times within 10 minutes".into()) } else { panic!("not watched: 1.0.0 answers") }, &|| 80).unwrap();
        assert_eq!(end, BackEnd::Returned(Verdict::Wait));
        assert_eq!(world.asked(), ["state: 1.1.0 runs", "quiet", "stop", "point-service 1.1.0", "point-service 1.1.0", "point-helper 1.1.0", "restart", "state: 1.1.0 runs"]);
        assert!(world.running());
        // Any other turn ends on it, as before: an attempt whose reconcile's restart was refused.
        let attempt = install::apply(&runs("1.0.0"), "1.1.0", &Plan::Attempt { from: "1.0.0".into() }, "helper");
        let (_dir, root) = installed(&[HOMES[0], HOMES[2]], &attempt);
        // B47 mend 6 (F4): no longer an error that ends the run with nothing running: the run waits,
        // and tries the start again; the attempt is never watched meanwhile.
        let world = Recorded { service: Some("1.0.0".into()), fail_restart: true, ..Recorded::on(&root) };
        let t = turn(&root, &world, &mut |_| panic!("not a way back")).unwrap();
        assert!(matches!(t, Turn::Waits(_)) && !world.running(), "{t:?}");
        assert!(UpdateState::load(&root).unwrap().serving.is_some_and(|f| f.refused.is_some_and(|r| r.error.contains("Transport endpoint is not connected")) && f.runs.is_empty()));
    }

    /// B47 mend 7 (F1): what the person's `update back` says while it follows the helper, read only
    /// ([`follow`]), on `world` as it stands: the lines, then the last words.
    fn followed(root: &Root, world: &Recorded, mark: &install::GoingBack) -> Vec<String> {
        let ended = |s: &UpdateState| back_ended(s, mark);
        let f = Followed { to: &mark.to, from: &mark.left, ended: &ended };
        let mut lines = vec![];
        let seen = || Seen { state: UpdateState::load(root).ok(), pointer: world.service_version(root), answering: world.answers.clone(), stopping: false };
        let last = follow(&f, &mut || seen(), &mut FakeClock::default(), Duration::from_secs(3), &mut |l| lines.push(l.to_string()));
        lines.push(last);
        lines
    }

    /// B47 mend 5 (F5), mend 7 (F1): `update back` whose start is refused after the helper's stop: the
    /// helper records it, never as an error, and the person's command, following read only, says
    /// plainly that the service does not run, that the helper starts it again, and how to start it by
    /// hand. The helper's watch starts the service before it watches anything, and waits to try again
    /// while that is refused. A pointer that will not move: started again on the version left, said
    /// so, and the helper's run points it.
    #[test]
    fn update_back_whose_start_is_refused_says_the_service_is_stopped_and_the_helper_starts_it() {
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.expect("the mark stands");
        // The helper's run: its stop, the pointing, the start refused: recorded, and its watch goes on.
        let helper = Recorded { service: Some("1.1.0".into()), fail_restart: true, ..Recorded::on(&root) };
        assert_eq!(turn(&root, &helper, &mut |_| panic!("not a way back")).unwrap(), Turn::Back(mark.clone()));
        assert_eq!(helper.asked(), ["quiet", "stop", "point-service 1.0.0", "restart", "state: 1.0.0 runs", "point-helper 1.1.0"], "the refusal recorded");
        // B47 mend 6: recorded on the state, said by `update status` and by the person's command.
        let f = UpdateState::load(&root).unwrap().serving.expect("the refusal recorded");
        assert_eq!((f.refused.as_ref().map(|r| r.times), f.runs.as_str()), (Some(1), ""));
        let said = followed(&root, &helper, &mark);
        assert!(said[0].starts_with("THE SERVICE DOES NOT RUN: its start was refused 1 time(s) (Failed to restart lgr-server.service") && said[0].contains(&format!("To start it by hand: {START_BY_HAND}")), "{said:?}");
        assert!(said[1].starts_with("The update helper goes on by itself"), "{said:?}");
        // The helper's watch: nothing runs, so the service is started before any watch; refused, it waits.
        let world = Recorded { service: Some("1.0.0".into()), running: false, fail_restart: true, ..Recorded::on(&root) };
        assert_eq!(back_watch(&root, &mark, &world, &mut |_| panic!("never watched: nothing was started"), &|| 100).unwrap(), BackEnd::StartRefused(100 + install::return_restart_wait(1)), "the second refusal: two minutes");
        assert_eq!(UpdateState::load(&root).unwrap().going_back.as_ref(), Some(&mark), "never judged by a refused start");
        // Allowed: started, then watched and judged by its own start.
        let world = Recorded { service: Some("1.0.0".into()), running: false, ..Recorded::on(&root) };
        assert_eq!(back_watch(&root, &mark, &world, &mut |_| Verdict::Confirmed, &|| 200).unwrap(), BackEnd::Made);
        assert_eq!(world.asked()[0], "restart");
        assert_eq!(followed(&root, &world, &mark), ["The way back is made: 1.0.0 ran its watch through, and is the known good version."]);

        // The pointer not moved: started again on 1.1.0, said so; the helper's run points it.
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let helper = Recorded { service: Some("1.1.0".into()), fail_point: std::cell::Cell::new(2), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &helper, &mut |_| panic!("not a way back")).unwrap(), Turn::Back(mark.clone()));
        assert_eq!(helper.asked(), ["quiet", "stop", "point-service 1.0.0", "point-service 1.0.0", "restart", "state: 1.0.0 runs", "point-helper 1.1.0"]);
        let said = followed(&root, &helper, &mark);
        assert!(said[0].starts_with("POINTING FAILED 1 time(s): Access is denied") && said[0].contains("the server keeps running 1.1.0, not 1.0.0"), "{said:?}");
        // B47 mend 6 (F1): its wait passed, the helper's run points it again with no stop, and restarts
        // only once it names 1.0.0; the record then ends.
        let mut s = UpdateState::load(&root).unwrap();
        s.serving.as_mut().unwrap().pointing.as_mut().unwrap().at = 0;
        s.save(&root).unwrap();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("not a way back")).unwrap(), Turn::Back(mark));
        assert_eq!(world.asked(), ["point-service 1.0.0", "quiet", "restart", "state: 1.0.0 runs", "point-helper 1.1.0"]);
        assert_eq!(UpdateState::load(&root).unwrap().serving, None);
    }

    /// B47 mend 6 (F1): a pointing of the service that keeps failing never restarts the version the
    /// service still names: on Linux nothing is stopped and nothing restarted; on Windows the first
    /// try's stop is followed by one start on that version, and no try after it stops anything. The
    /// failures are counted on the state and said (`POINTING FAILED n time(s)`), tried again only once
    /// their wait has passed (with no stop), and the supervisor does not wake the helper for that version
    /// before then. Once the pointing works: one restart, and the record ends.
    #[test]
    fn a_pointing_that_keeps_failing_restarts_nothing_and_is_counted_said_and_tried_again_with_no_stop() {
        let homes = [HOMES[0], HOMES[3]];
        let attempt = Attempt { version: "1.2.0".into(), from: "1.0.0".into(), at: 1, by: "helper".into() };
        let watched = UpdateState { current: "1.2.0".into(), last_known_good: "1.0.0".into(), attempting: Some(attempt.clone()), ..Default::default() };
        // The night update failed: the state names 1.0.0, and the service still names 1.2.0, which runs.
        let gone_back = install::rolled_back(&watched, &attempt, "its API exited 3 times within 10 minutes");
        // The wait passed: the last try long ago.
        let backdate = |root: &Root| {
            let mut s = UpdateState::load(root).unwrap();
            s.serving.as_mut().unwrap().pointing.as_mut().unwrap().at = 0;
            s.save(root).unwrap();
        };
        let restarts = |w: &Recorded| w.asked().iter().filter(|a| *a == "restart").count();
        for linux in [true, false] {
            let (_dir, root) = installed(&homes, &gone_back);
            let world = Recorded { service: Some("1.2.0".into()), answers: Some("1.2.0".into()), linux, fail_point: std::cell::Cell::new(100), ..Recorded::on(&root) };
            let made = reconcile(&root, &gone_back, &world).unwrap();
            // Linux: nothing stopped, nothing restarted. Windows: its stop, then one start on 1.2.0.
            assert_eq!(restarts(&world), if linux { 0 } else { 1 }, "linux {linux}: {:?}", world.asked());
            assert!(world.running() && !made.restarted, "linux {linux}");
            assert!(made.fault.as_deref().is_some_and(|f| f.contains("could not be pointed at 1.0.0 (Access is denied")), "{made:?}");
            let s = UpdateState::load(&root).unwrap();
            let f = s.serving.clone().expect("recorded");
            assert_eq!((f.pointing.as_ref().map(|p| p.times), f.runs.as_str()), (Some(1), "1.2.0"));
            let said = f.said(&s.current, START_BY_HAND);
            assert!(said[0].starts_with("POINTING FAILED 1 time(s): Access is denied") && said[0].contains("the server keeps running 1.2.0, not 1.0.0"), "{said:?}");
            assert!(s.keep().contains(&"1.2.0".to_string()), "the version that runs stays on disk");
            // Before its wait has passed: no run points again, none stops or restarts, and the
            // supervisor does not wake the helper for it.
            let p = f.pointing.clone().unwrap();
            assert!(!crate::updates::mark_wake_due_at(Some(&s), "1.2.0", &ANY_RUN, None, p.next_at() - 1));
            for _ in 0..5 {
                let world = Recorded { service: Some("1.2.0".into()), answers: Some("1.2.0".into()), linux, fail_point: std::cell::Cell::new(100), ..Recorded::on(&root) };
                let made = reconcile(&root, &s, &world).unwrap();
                assert_eq!(world.asked(), ["point-helper 1.0.0"], "linux {linux}");
                assert!(made.fault.as_deref().is_some_and(|f| f.starts_with("POINTING FAILED 1 time(s)")), "{made:?}");
            }
            // Once it has: woken, pointed again with no stop, failed again: counted, nothing restarted.
            assert!(crate::updates::mark_wake_due_at(Some(&s), "1.2.0", &ANY_RUN, None, p.next_at()));
            backdate(&root);
            let s = UpdateState::load(&root).unwrap();
            let world = Recorded { service: Some("1.2.0".into()), answers: Some("1.2.0".into()), linux, fail_point: std::cell::Cell::new(100), ..Recorded::on(&root) };
            reconcile(&root, &s, &world).unwrap();
            assert_eq!(world.asked(), ["point-service 1.0.0", "point-service 1.0.0", "state: 1.0.0 runs", "point-helper 1.0.0"], "linux {linux}");
            let p = UpdateState::load(&root).unwrap().serving.unwrap().pointing.unwrap();
            assert_eq!((p.times, p.next_at() - p.at), (2, install::return_restart_wait(1)), "counted, and a longer wait");
            // The pointing works: one restart onto 1.0.0, and the record ends.
            backdate(&root);
            let s = UpdateState::load(&root).unwrap();
            let world = Recorded { service: Some("1.2.0".into()), answers: Some("1.2.0".into()), linux, ..Recorded::on(&root) };
            let made = reconcile(&root, &s, &world).unwrap();
            assert_eq!(world.asked(), ["point-service 1.0.0", "quiet", "restart", "state: 1.0.0 runs", "point-helper 1.0.0"], "linux {linux}");
            assert!(made.restarted && made.fault.is_none(), "{made:?}");
            assert_eq!(UpdateState::load(&root).unwrap().serving, None);
        }
    }

    /// B47 mend 6 (F2, F1): the way back's lost restart through `ensure_serving`. On Windows the SCM's
    /// restart is a stop, then a start: refused, nothing runs, and that is no error that ends the run
    /// (`world.restart()?` was): the run waits and starts it, and the way back is judged by its own
    /// start. A service not pointed at the version gone back to is neither watched nor restarted.
    #[test]
    fn the_way_backs_lost_restart_refused_on_windows_never_ends_the_run_with_nothing_running() {
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        // 1.1.0 still answers after the way back's restart; the restart once more stops it, and its
        // start is refused.
        let world = Recorded { service: Some("1.0.0".into()), answers: Some("1.1.0".into()), fail_restart: true, restart_stops: true, ..Recorded::on(&root) };
        let end = back_watch(&root, &mark, &world, &mut |_| Verdict::AwaitsRestart { runs: "1.1.0".into() }, &|| 75).unwrap();
        assert_eq!(end, BackEnd::StartRefused(75 + install::return_restart_wait(0)));
        assert!(!world.running());
        let s = UpdateState::load(&root).unwrap();
        assert_eq!(s.going_back.as_ref(), Some(&mark), "never judged by a refused start");
        assert!(s.serving.as_ref().is_some_and(|f| f.refused.is_some() && f.runs.is_empty()), "{:?}", s.serving);
        // The run waits, and takes the watch up again: started, watched, made.
        let world = Recorded { service: Some("1.0.0".into()), running: false, ..Recorded::on(&root) };
        assert_eq!(back_watch(&root, &mark, &world, &mut |_| Verdict::Confirmed, &|| 200).unwrap(), BackEnd::Made);
        assert_eq!(world.asked()[0], "restart");
        assert_eq!(UpdateState::load(&root).unwrap().serving, None);

        // The service not pointed at 1.0.0 (Linux, its pointing failed): no restart, no watch, the
        // mark stands.
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let world = Recorded { service: Some("1.1.0".into()), linux: true, answers: Some("1.1.0".into()), fail_point: std::cell::Cell::new(2), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("not a way back")).unwrap(), Turn::Back(mark.clone()));
        assert!(!world.asked().contains(&"restart".to_string()), "{:?}", world.asked());
        let said = followed(&root, &world, &mark);
        assert!(said[0].starts_with("POINTING FAILED 1 time(s)") && said[0].contains("the server keeps running 1.1.0, not 1.0.0"), "{said:?}");
        let world = Recorded { service: Some("1.1.0".into()), linux: true, answers: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert_eq!(back_watch(&root, &mark, &world, &mut |_| panic!("nothing to watch: 1.0.0 is not pointed at"), &|| 80).unwrap(), BackEnd::Stands);
        assert!(!world.asked().contains(&"restart".to_string()));
    }

    /// B47 mend 6 (F3): no day is counted toward settling while a return's record says a person must
    /// act: the version returned to crash-loops and serves between its crashes, and a day counted then
    /// would settle it and close the way back. Counted again once the record has ended.
    #[test]
    fn no_day_is_counted_while_a_return_says_a_person_must_act() {
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        let crashes = || Verdict::Failed("its API exited 3 times within 10 minutes".into());
        assert_eq!(back_watch(&root, &mark, &world, &mut |_| crashes(), &|| 80).unwrap(), BackEnd::Returned(crashes()));
        let s = UpdateState::load(&root).unwrap();
        assert!(s.return_live().is_some_and(install::Returned::person_needed));
        assert!(matches!(s.way_back("1.1.0"), install::WayBack::Open { .. }));
        for day in 2..=8u8 {
            assert_eq!(count_today(&root, Some("1.1.0"), Some(dec(day)), 100 + i64::from(day)).unwrap(), install::Counted::Nothing, "day {day}");
        }
        assert!(matches!(UpdateState::load(&root).unwrap().way_back("1.1.0"), install::WayBack::Open { .. }), "never settled");
        // The record ended (a later start ran clean): counted again.
        UpdateState::load(&root).unwrap().return_served("1.1.0", 900).unwrap().save(&root).unwrap();
        assert!(matches!(count_today(&root, Some("1.1.0"), Some(dec(9)), 950).unwrap(), install::Counted::Day(_)));
    }

    /// B47 mend 6 (F4): the night update fails and `go_back`'s restart is refused. On Linux the version
    /// that failed keeps running (a refused `systemctl` stops nothing); on Windows nothing runs (the
    /// stop was made). Neither ends the run in an error with that left: it is recorded and said, and a
    /// later run serves the state's version.
    #[test]
    fn a_failed_updates_way_back_whose_restart_is_refused_is_served_by_a_later_run() {
        let homes = [HOMES[0], HOMES[3]];
        let attempt = Attempt { version: "1.2.0".into(), from: "1.0.0".into(), at: 1, by: "helper".into() };
        let watched = UpdateState { current: "1.2.0".into(), last_known_good: "1.0.0".into(), attempting: Some(attempt.clone()), ..Default::default() };
        // Linux.
        let (_dir, root) = installed(&homes, &watched);
        let world = Recorded { service: Some("1.2.0".into()), answers: Some("1.2.0".into()), linux: true, fail_restart: true, ..Recorded::on(&root) };
        let (next, ensured) = go_back(&root, &watched, &attempt, "it never ran cleanly", &world).unwrap();
        assert!(matches!(&ensured, Ensured::Other { runs, refused: Some(_), .. } if runs == "1.2.0"), "{ensured:?}");
        assert!(world.running());
        let s = UpdateState::load(&root).unwrap();
        assert_eq!(s.current, next.current);
        let said = s.serving.as_ref().unwrap().said(&s.current, START_BY_HAND);
        assert!(said[0].starts_with("RESTART REFUSED 1 time(s) (Failed to restart") && said[0].contains("the server still runs 1.2.0, not 1.0.0"), "{said:?}");
        assert!(crate::updates::mark_wake_due(Some(&s), "1.2.0", &ANY_RUN, None), "woken: the state names another version");
        // A later run, the restart's wait passed: restarted onto 1.0.0, and nothing is left to say.
        let mut s = UpdateState::load(&root).unwrap();
        s.serving.as_mut().unwrap().refused.as_mut().unwrap().at = 0;
        s.save(&root).unwrap();
        let world = Recorded { service: Some("1.0.0".into()), answers: Some("1.2.0".into()), linux: true, ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("not a way back made now")).unwrap(), Turn::Nothing);
        assert!(world.asked().contains(&"restart".to_string()), "{:?}", world.asked());
        assert_eq!(UpdateState::load(&root).unwrap().serving, None);

        // Windows: stopped, and its start refused: the run waits.
        let (_dir, root) = installed(&homes, &watched);
        let world = Recorded { service: Some("1.2.0".into()), fail_restart: true, ..Recorded::on(&root) };
        let (_, ensured) = go_back(&root, &watched, &attempt, "it never ran cleanly", &world).unwrap();
        assert!(matches!(ensured, Ensured::Waits { .. }) && !world.running(), "{ensured:?}");
        let s = UpdateState::load(&root).unwrap();
        assert!(s.serving.as_ref().unwrap().said(&s.current, START_BY_HAND)[0].starts_with("THE SERVICE DOES NOT RUN"));
        assert!(owes_a_start(&root));
        // The run's next turn, still refused: it waits again, and watches nothing.
        let world = Recorded { service: Some("1.0.0".into()), running: false, fail_restart: true, ..Recorded::on(&root) };
        assert!(matches!(turn(&root, &world, &mut |_| panic!("nothing watched")).unwrap(), Turn::Waits(_)));
        // Allowed: started, and the state's version serves.
        let world = Recorded { service: Some("1.0.0".into()), running: false, ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("not a way back made now")).unwrap(), Turn::Nothing);
        assert!(world.running());
        assert_eq!(UpdateState::load(&root).unwrap().serving, None);
        assert!(!owes_a_start(&root));
    }

    /// B47 mend 6 (F4): the automatic update's switch whose pointing fails after its stop is not made:
    /// the state as it was decided on, the version before running (on Windows started again on it),
    /// and an error the last attempt says; never another version left running while the state names
    /// the one switched to.
    #[test]
    fn a_switch_whose_pointing_fails_is_not_made_and_the_version_before_runs() {
        for linux in [true, false] {
            let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
            let before = UpdateState::load(&root).unwrap();
            let world = Recorded { service: Some("1.0.0".into()), linux, fail_point: std::cell::Cell::new(2), ..Recorded::on(&root) }.saying(Data::said("7.0"));
            let why = format!("{:#}", switch_to_offered(&root, "1.0.1", &world).unwrap_err());
            assert!(why.contains("not switched to: the service could not be pointed at 1.0.1 (Access is denied") && why.contains("1.0.0 runs on"), "{why}");
            assert_eq!(UpdateState::load(&root).unwrap(), before, "linux {linux}");
            assert!(world.running());
            assert_eq!(world.asked().iter().filter(|a| *a == "restart").count(), if linux { 0 } else { 1 }, "linux {linux}");
        }
    }

    /// B47 mend 6 (F5): `update back` says what runs. On Linux a refused `systemctl restart` stops
    /// nothing: never "THE SERVICE IS STOPPED", but that it still runs the version left. On Windows a
    /// firewall rule that fails after `install_at` pointed the service leaves it on the version gone
    /// back to: said so, recorded, and the rule set again by the helper's run once its wait has passed,
    /// with no stop and no restart.
    #[test]
    fn update_back_says_what_runs_when_its_restart_is_refused_on_linux_or_its_firewall_rule_fails_on_windows() {
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let helper = Recorded { service: Some("1.1.0".into()), answers: Some("1.1.0".into()), linux: true, fail_restart: true, ..Recorded::on(&root) };
        assert_eq!(turn(&root, &helper, &mut |_| panic!("not a way back")).unwrap(), Turn::Back(mark.clone()));
        assert!(helper.running());
        let said = followed(&root, &helper, &mark);
        assert!(said[0].starts_with("RESTART REFUSED 1 time(s) (Failed to restart") && said[0].contains("the server still runs 1.1.0, not 1.0.0"), "{said:?}");
        assert!(!said.iter().any(|l| l.contains("STOPPED") || l.contains("DOES NOT RUN")), "{said:?}");

        // Windows: pointed, the firewall rule refused: the rest of the pointing (B47 mend 7, F3), never
        // a pointing that failed; the service runs 1.0.0.
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let helper = Recorded { service: Some("1.1.0".into()), fail_rule: std::cell::Cell::new(2), answers: Some("1.0.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &helper, &mut |_| panic!("not a way back")).unwrap(), Turn::Back(mark.clone()));
        assert_eq!(helper.service_version(&root).as_deref(), Some("1.0.0"));
        assert!(helper.asked().contains(&"restart".to_string()), "{:?}", helper.asked());
        let mut s = UpdateState::load(&root).unwrap();
        assert!(s.serving.as_ref().is_some_and(|f| f.rest.is_some() && f.pointing.is_none() && f.refused.is_none()), "{:?}", s.serving);
        let said = followed(&root, &helper, &mark);
        assert!(said[0].starts_with("POINTING NOT FINISHED 1 time(s): netsh could not add the firewall rule") && said[0].contains("the service is pointed at 1.0.0"), "{said:?}");
        assert!(said[1].starts_with("1.0.0 runs. The update helper watches it"), "{said:?}");
        assert!(!said.iter().any(|l| l.contains("not 1.0.0")), "{said:?}");
        // Its wait passed: the helper's run points it again with no stop and no restart: the rule set.
        s.serving.as_mut().unwrap().rest.as_mut().unwrap().at = 0;
        s.save(&root).unwrap();
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("not a way back")).unwrap(), Turn::Back(mark));
        assert_eq!(world.asked(), ["point-service 1.0.0", "state: 1.0.0 runs", "point-helper 1.1.0"]);
        assert_eq!(UpdateState::load(&root).unwrap().serving, None);
    }

    /// B47 mend 6 (F5): every wait of a run with nothing running notes until when it tries
    /// (`note_retry_end`): the way back's own start refused (`StartRefused`) as well as a return's, and
    /// a refused start after any other stop; the status then says it.
    #[test]
    fn a_run_that_waits_with_nothing_running_says_until_when() {
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let helper = Recorded { service: Some("1.1.0".into()), fail_restart: true, ..Recorded::on(&root) };
        turn(&root, &helper, &mut |_| panic!("not a way back")).unwrap();
        note_retry_end(&root, Some(1_800_000_000));
        let s = UpdateState::load(&root).unwrap();
        let f = s.serving.clone().unwrap();
        assert_eq!(f.refused.as_ref().unwrap().until, Some(1_800_000_000));
        let said = f.said(&s.current, START_BY_HAND);
        assert!(said[0].contains("until 2027-01-15T08:00:00Z (the end of its run)"), "{said:?}");
        // The run: each wait with nothing running notes it.
        let source = include_str!("helper.rs").replace("\r\n", "\n");
        let run = &source[source.find("\nfn turns(root: &Root) -> Result<()> {\n").unwrap()..];
        let run = &run[..run.find("\n}\n").unwrap()];
        for wait in [
            "if let BackEnd::ReturnWaits(due) | BackEnd::StartRefused(due) = end {\n                        note_retry_end(root, until());",
            "Turn::Waits(due) => {\n                    note_retry_end(root, until());",
            "if let ReturnEnd::NothingRuns(due) = end {\n                        note_retry_end(root, until());",
            "Ensured::Waits { due, .. } => {\n                        note_retry_end(root, until());",
        ] {
            assert!(run.contains(wait), "{wait}");
        }
    }

    /// B47 mend 6 (F6): the return's look at what runs, when it did not restart the service itself, is
    /// `ensure_serving`'s: a service coming up (a start under way, systemd's own restart) is not "nothing
    /// runs", and is not restarted again: it is watched.
    #[test]
    fn a_return_whose_service_is_coming_up_is_not_restarted_again_but_watched() {
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        let fails = |v: &str| if v == "1.0.0" { Verdict::Failed("its API exited 3 times within 10 minutes".into()) } else { Verdict::Wait };
        assert_eq!(back_watch(&root, &mark, &world, &mut |v| fails(v), &|| 80).unwrap(), BackEnd::Returned(Verdict::Wait));
        let r = UpdateState::load(&root).unwrap().return_pending().cloned().unwrap();
        let world = Recorded { service: Some("1.1.0".into()), running: false, coming_up: true, ..Recorded::on(&root) };
        let mut looked = vec![];
        let end = return_watch(
            &root,
            &r,
            false,
            &world,
            &mut |v| {
                looked.push(v.to_string());
                Verdict::Confirmed
            },
            &|| 90,
        )
        .unwrap();
        assert_eq!(end, ReturnEnd::Judged(Verdict::Confirmed));
        assert!(!world.asked().contains(&"restart".to_string()), "{:?}", world.asked());
        assert_eq!((looked, UpdateState::load(&root).unwrap().returned.unwrap().restarts), (vec!["1.1.0".to_string()], 0));
    }

    /// B47 mend 3 (F-G): the way back's lost restart is made only while the mark still stands, under the
    /// lock: a return or another way back made meanwhile is not restarted away from.
    #[test]
    fn the_way_backs_lost_restart_is_made_only_while_its_mark_stands() {
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        let ended = UpdateState::load(&root).unwrap().back_made(&mark, 70);
        let end = back_watch(
            &root,
            &mark,
            &world,
            &mut |_| {
                // Another run ended the mark while this one watched.
                ended.save(&root).unwrap();
                Verdict::AwaitsRestart { runs: "1.1.0".into() }
            },
            &|| 75,
        )
        .unwrap();
        assert_eq!(end, BackEnd::Replaced);
        assert!(!world.asked().contains(&"restart".to_string()), "{:?}", world.asked());
        // While it stands: restarted once.
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        let mut looks = 0;
        let end = back_watch(
            &root,
            &mark,
            &world,
            &mut |_| {
                looks += 1;
                if looks == 1 {
                    Verdict::AwaitsRestart { runs: "1.1.0".into() }
                } else {
                    Verdict::Wait
                }
            },
            &|| 75,
        )
        .unwrap();
        assert_eq!((end, world.asked()), (BackEnd::Stands, vec!["restart".to_string()]));
        assert!(world.all_under_the_lock());
    }

    /// B47: a way back whose version before passes the watch: the mark ends, it is the known good
    /// version again, settled as it was, and its helper runs; the version left, failed, is pruned.
    #[test]
    fn a_way_back_that_passes_its_watch_ends_its_mark() {
        let (_dir, root, _) = back_open();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        back_as(&root, &world, &[true], Quiet::Idle).0.unwrap().unwrap();
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        assert_eq!(back_watch(&root, &mark, &world, &mut |_| Verdict::Confirmed, &|| 70).unwrap(), BackEnd::Made);
        assert_eq!(world.asked(), ["state: 1.0.0 runs", "point-helper 1.0.0"]);
        let s = UpdateState::load(&root).unwrap();
        assert_eq!((s.current.as_str(), s.last_known_good.as_str(), s.going_back.as_ref(), s.ways_back), ("1.0.0", "1.0.0", None, 1));
        assert_eq!(s.way_back("1.0.0"), install::WayBack::Settled);
        assert!(s.has_failed("1.1.0") && !root.version_dir("1.1.0").exists());
        assert!(crate::migration_hold::decide(&Ok(s), "1.0.0").failed == ["1.1.0"]);
    }

    /// B47 (FR-20.126, row 30): `update apply` judges the release's fifth line, the oldest desktop app
    /// it needs: a till registered to the server and not revoked below it (or whose version is not
    /// known) refuses the switch, named, before the backup and the state; with no API to ask it says
    /// so and switches. A release with no fifth line asks nothing.
    #[test]
    fn update_apply_refuses_a_version_a_till_runs_below_naming_the_till_and_switches_with_no_api_to_ask() {
        use crate::updates::Till;
        let data = Path::new("data");
        let till = |name: &str, v: Option<&str>| Till { name: name.into(), version: v.map(str::to_string) };
        let start = || {
            let (dir, root) = installed(&HOMES, &runs("1.0.0"));
            with_lines(&root, "1.1.0", serde_json::json!({ "oldestDesktop": "0.2.0", "readsBack": "1.0.0" }));
            (dir, root)
        };
        let (_dir, root) = start();
        let before = std::fs::read(root.state_file()).unwrap();
        let world = Recorded { tills: Some(vec![till("Каса 1", Some("0.2.1")), till("Каса 2", Some("0.1.9"))]), ..Recorded::on(&root).saying(Data::said("7.0")) };
        let why = format!("{:#}", switch_by_hand(&root, "1.1.0", data, ByHand::default(), &world, &mut None).unwrap_err());
        assert!(why.contains("it needs desktop app 0.2.0 or newer, and the till Каса 2 (desktop app 0.1.9) run(s) older"), "{why}");
        assert_eq!(world.asked(), ["data-compatibility", "tills"]);
        assert_eq!(std::fs::read(root.state_file()).unwrap(), before);
        // A till whose desktop app is not known counts.
        let world = Recorded { tills: Some(vec![till("Каса 3", None)]), ..Recorded::on(&root).saying(Data::said("7.0")) };
        assert!(format!("{:#}", switch_by_hand(&root, "1.1.0", data, ByHand::default(), &world, &mut None).unwrap_err()).contains("Каса 3 (desktop app not known)"));
        // No API to ask: switched.
        let world = Recorded { tills: None, ..Recorded::on(&root).saying(Data::said("7.0")) };
        assert_eq!(switch_by_hand(&root, "1.1.0", data, ByHand::default(), &world, &mut None).unwrap(), 0);
        assert_eq!(world.asked(), ["data-compatibility", "tills", "backup", "state: 1.1.0 watched, back to 1.0.0", "start-helper"]);
        // Every till at or above it: switched.
        let (_dir, root) = start();
        let world = Recorded { tills: Some(vec![till("Каса 1", Some("0.2.0"))]), ..Recorded::on(&root).saying(Data::said("7.0")) };
        assert_eq!(switch_by_hand(&root, "1.1.0", data, ByHand::default(), &world, &mut None).unwrap(), 0);
        // The judgement alone, and the update's line from the fourth.
        let lines = install::ReleaseLines { oldest_desktop: Some("0.2.0".into()), reads_back: Some("1.0.1".into()), ..Default::default() };
        assert!(matches!(desktop_judged("1.1.0", &lines, &|| None), Desktops::Unasked(w) if w.contains("could not be asked") && w.contains("switched to all the same")));
        assert_eq!(desktop_judged("1.1.0", &install::ReleaseLines::default(), &|| panic!("not asked with no line")), Desktops::Fine);
        assert!(no_way_back_word("1.1.0", &lines, "1.0.0").unwrap().starts_with("1.1.0 cannot be gone back from once it serves"));
        assert_eq!(no_way_back_word("1.1.0", &lines, "1.0.1"), None);
        assert_eq!(no_way_back_word("1.1.0", &install::ReleaseLines::default(), "0.1.0"), None);
    }

    /// B47 mend (N2): a HOME.json whose lines cannot be read is never read as a release that says
    /// nothing: the way back, `update apply` and `update status`'s answer for `update back` refuse,
    /// naming the file, and nothing is written.
    #[test]
    fn an_unreadable_home_refuses_the_way_back_the_apply_and_the_judgement_naming_the_file() {
        let damage = |root: &Root, version: &str| {
            let file = root.version_dir(version).join(install::MANIFEST);
            let mut home: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
            home["readsBack"] = serde_json::json!(5);
            std::fs::write(&file, home.to_string()).unwrap();
        };
        let (_dir, root, open) = back_open();
        damage(&root, "1.1.0");
        let before = std::fs::read(root.state_file()).unwrap();
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        let (r, words) = back_as(&root, &world, &[true], Quiet::Idle);
        let why = format!("{:#}", r.unwrap_err());
        assert!(why.starts_with("not gone back: ") && why.contains("HOME.json"), "{why}");
        assert!(words.is_empty(), "refused before the question");
        assert_eq!(world.asked(), Vec::<String>::new());
        assert_eq!(std::fs::read(root.state_file()).unwrap(), before);
        let line = back_line(&root, &open, &Recorded::on(&root));
        assert!(line.starts_with("refused: ") && line.contains("HOME.json"), "{line}");

        let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
        damage(&root, "1.1.0");
        let before = std::fs::read(root.state_file()).unwrap();
        let world = Recorded { tills: Some(vec![]), ..Recorded::on(&root).saying(Data::said("7.0")) };
        let why = format!("{:#}", switch_by_hand(&root, "1.1.0", Path::new("data"), ByHand::default(), &world, &mut None).unwrap_err());
        assert!(why.contains("not switched to") && why.contains("HOME.json"), "{why}");
        assert!(!world.asked().iter().any(|a| a == "backup" || a == "stop"), "nothing is done");
        assert_eq!(std::fs::read(root.state_file()).unwrap(), before);
    }

    /// B47 mend 7 (F1, the coordinator's ruling): a person's `update back` never stops the service: it
    /// asks, marks, starts the helper and then only follows, read only. Killed at any moment after the
    /// mark (before it started the helper, or while it followed the helper's stop), it changes nothing:
    /// the version left runs on and its supervisor wakes the helper for the mark, and that run makes
    /// the switch (the wait, the stop, the pointers, the restart) and ends with a version serving, on
    /// Windows and on Linux. The helper's start refused: said, with the wake that makes up for it.
    #[test]
    fn a_persons_way_back_killed_after_its_mark_is_made_by_a_later_helper_run_and_ends_serving() {
        for linux in [false, true] {
            let (_dir, root, _) = back_open();
            // The command up to its start of the helper; killed there, nothing after it runs.
            let cli = Recorded { service: Some("1.1.0".into()), linux, ..Recorded::on(&root) };
            back_as(&root, &cli, &[true], Quiet::Idle).0.unwrap().unwrap();
            assert!(!cli.asked().iter().any(|a| a == "stop" || a == "restart" || a.starts_with("point-")), "the command stops and points nothing: {:?}", cli.asked());
            let s = UpdateState::load(&root).unwrap();
            let mark = s.going_back.clone().unwrap();
            // The version left still runs, and its supervisor wakes the helper while the mark stands.
            assert!(crate::updates::mark_wake_due_at(Some(&s), "1.1.0", &ANY_RUN, None, install::now_secs()));
            // Killed while following the helper's stop: it read, said, and wrote nothing.
            let ended = |st: &UpdateState| back_ended(st, &mark);
            let f = Followed { to: "1.0.0", from: "1.1.0", ended: &ended };
            let mut lines = vec![];
            let stopping = || Seen { state: UpdateState::load(&root).ok(), pointer: Some("1.1.0".into()), answering: None, stopping: true };
            let last = follow(&f, &mut || stopping(), &mut FakeClock::default(), Duration::from_secs(90), &mut |l| lines.push(l.to_string()));
            assert!(lines[0].starts_with("The service is stopping") && lines.iter().any(|l| l.starts_with("Still under way after 60 seconds")), "{lines:?}");
            assert!(last.contains("the update helper goes on with or without this command"), "{last}");
            assert_eq!(UpdateState::load(&root).unwrap(), s, "following writes nothing");
            // The helper's run, woken: the wait for what is in flight, the stop, the pointers, the
            // restart, through `ensure_serving`; then the watch of the version gone back to.
            let helper = Recorded { service: Some("1.1.0".into()), answers: Some("1.1.0".into()), linux, ..Recorded::on(&root) };
            assert_eq!(turn(&root, &helper, &mut |_| panic!("not a way back of the helper's own")).unwrap(), Turn::Back(mark.clone()));
            assert_eq!(helper.asked(), ["quiet", "stop", "point-service 1.0.0", "restart", "point-helper 1.1.0"], "linux {linux}");
            assert!(helper.running() && helper.service_version(&root).as_deref() == Some("1.0.0"), "linux {linux}");
            let world = Recorded { service: Some("1.0.0".into()), answers: Some("1.0.0".into()), linux, ..Recorded::on(&root) };
            assert_eq!(followed(&root, &world, &mark).last().unwrap(), "1.0.0 runs. The update helper watches it, and goes back to 1.1.0 by itself if it does not run. `lgr-server update status` says how it stands.");
            assert_eq!(back_watch(&root, &mark, &world, &mut |_| Verdict::Confirmed, &|| 700).unwrap(), BackEnd::Made);
            let s = UpdateState::load(&root).unwrap();
            assert_eq!((s.current.as_str(), s.last_known_good.as_str(), s.going_back.is_none(), s.serving.is_none()), ("1.0.0", "1.0.0", true, true), "linux {linux}");
        }
        // The helper's start refused: the mark stands, said with the wake and the start by hand.
        let (_dir, root, _) = back_open();
        let cli = Recorded { service: Some("1.1.0".into()), fail_helper: true, ..Recorded::on(&root) };
        let said = back_as(&root, &cli, &[true], Quiet::Idle).0.unwrap().unwrap();
        assert!(said.contains("The update helper could not be started (Access is denied") && said.contains("1.1.0's supervisor wakes it within a minute") && said.contains(HELPER_BY_HAND), "{said}");
        assert!(UpdateState::load(&root).unwrap().going_back.is_some());
    }

    /// B47 mend 7 (N4): `update apply` hands its switch to the helper as `update back` does: the
    /// attempt marked and the helper started, nothing stopped by the person's command; the helper's
    /// run makes it (the wait, the stop, the pointers, the restart) and watches it. With nothing
    /// running there is no stop to wait for: pointed and started by the command, through
    /// `ensure_serving`, whose refusal is recorded for the helper to retry.
    #[test]
    fn update_apply_marks_and_hands_its_switch_to_the_helper_and_starts_a_stopped_service_itself() {
        let data = Path::new("data");
        let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
        let cli = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root).saying(Data::said("7.0")) };
        assert_eq!(switch_by_hand(&root, "1.1.0", data, ByHand::default(), &cli, &mut None).unwrap(), 0);
        assert_eq!(cli.asked(), ["data-compatibility", "backup", "state: 1.1.0 watched, back to 1.0.0", "start-helper"]);
        let a = UpdateState::load(&root).unwrap().attempting.unwrap();
        let helper = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &helper, &mut |_| panic!("not a way back")).unwrap(), Turn::Attempt(a.clone()));
        assert_eq!(helper.asked(), ["quiet", "stop", "point-service 1.1.0", "restart", "point-helper 1.0.0"]);
        // What the command says while it follows, and once the watch has ended it.
        let ended = |s: &UpdateState| apply_ended(s, &a.version, &a.from);
        let f = Followed { to: "1.1.0", from: "1.0.0", ended: &ended };
        let seen = || Seen { state: UpdateState::load(&root).ok(), pointer: Some("1.1.0".into()), answering: Some("1.1.0".into()), stopping: false };
        let mut lines = vec![];
        assert!(follow(&f, &mut || seen(), &mut FakeClock::default(), FOLLOW_LIMIT, &mut |l| lines.push(l.to_string())).starts_with("1.1.0 runs. The update helper watches it"));
        let confirmed = install::confirmed(&UpdateState::load(&root).unwrap(), &a);
        assert_eq!(apply_ended(&confirmed, "1.1.0", "1.0.0").unwrap(), "1.1.0 ran its watch through: it is the known good version.");

        // Nothing runs: pointed and started here, then the helper.
        let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
        let cli = Recorded { service: Some("1.0.0".into()), running: false, ..Recorded::on(&root).saying(Data::said("7.0")) };
        assert_eq!(switch_by_hand(&root, "1.1.0", data, NO_BACKUP, &cli, &mut None).unwrap(), 0);
        assert_eq!(cli.asked(), ["data-compatibility", "state: 1.1.0 watched, back to 1.0.0", "point-service 1.1.0", "point-helper 1.0.0", "restart", "start-helper"]);
        // Its start refused: recorded, never an error; the helper's run starts it.
        let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
        let cli = Recorded { service: Some("1.0.0".into()), running: false, fail_restart: true, ..Recorded::on(&root).saying(Data::said("7.0")) };
        assert_eq!(switch_by_hand(&root, "1.1.0", data, NO_BACKUP, &cli, &mut None).unwrap(), 0);
        assert!(owes_a_start(&root));
    }

    /// B47 mend 7 (F2): a restart accepted and then lost after the helper's own way back (`go_back`:
    /// `systemctl --no-block restart` answered Ok, its job lost, #1062) is owed. A later turn that
    /// finds the failed version answering while the service names the state's version restarts it
    /// again, counted and said, a minute, doubled, 16 minutes apart at most; the supervisor's wake waits
    /// for it, never every minute; the record ends once the state's version answers. Nothing answering
    /// (a person's stop) restarts nothing.
    #[test]
    fn a_lost_restart_is_owed_and_made_again_by_a_later_turn_with_its_wait_counted_and_said() {
        let homes = [HOMES[0], HOMES[3]];
        let attempt = Attempt { version: "1.2.0".into(), from: "1.0.0".into(), at: 1, by: "helper".into() };
        let watched = UpdateState { current: "1.2.0".into(), last_known_good: "1.0.0".into(), attempting: Some(attempt.clone()), ..Default::default() };
        let gone_back = install::rolled_back(&watched, &attempt, "its API exited 3 times within 10 minutes");
        let (_dir, root) = installed(&homes, &gone_back);
        // go_back's restart was lost: 1.2.0 still answers, and the service names 1.0.0.
        let lost = || Recorded { service: Some("1.0.0".into()), answers: Some("1.2.0".into()), linux: true, ..Recorded::on(&root) };
        let restarts = |w: &Recorded| w.asked().iter().filter(|a| *a == "restart").count();
        let world = lost();
        assert_eq!(turn(&root, &world, &mut |_| panic!("not a way back")).unwrap(), Turn::Nothing);
        assert_eq!(restarts(&world), 1, "{:?}", world.asked());
        let s = UpdateState::load(&root).unwrap();
        let f = s.serving.clone().expect("the restart owed is recorded");
        let r = f.restarted.clone().unwrap();
        assert_eq!(r.times, 1);
        let said = f.said_at(&s.current, Some("1.0.0"), START_BY_HAND);
        assert!(said[0].starts_with("RESTART LOST 1 time(s): 1.2.0 still ran after the restart before, though the service is pointed at 1.0.0"), "{said:?}");
        assert!(s.keep().contains(&"1.2.0".to_string()), "the version that may still run stays on disk");
        // The wake waits for it: never every minute.
        assert!(!crate::updates::mark_wake_due_at(Some(&s), "1.2.0", &ANY_RUN, None, r.next_at() - 1));
        assert!(crate::updates::mark_wake_due_at(Some(&s), "1.2.0", &ANY_RUN, None, r.next_at()));
        // A turn inside the wait restarts nothing.
        let world = lost();
        turn(&root, &world, &mut |_| panic!("not a way back")).unwrap();
        assert_eq!(restarts(&world), 0, "{:?}", world.asked());
        // Once it has passed: restarted again, counted, with a doubled wait.
        let mut s = UpdateState::load(&root).unwrap();
        s.serving.as_mut().unwrap().restarted.as_mut().unwrap().at = 0;
        s.save(&root).unwrap();
        let world = lost();
        turn(&root, &world, &mut |_| panic!("not a way back")).unwrap();
        assert_eq!(restarts(&world), 1);
        let r = UpdateState::load(&root).unwrap().serving.unwrap().restarted.unwrap();
        assert_eq!((r.times, r.next_at() - r.at), (2, install::return_restart_wait(1)));
        // 1.0.0 answers: no restart, and the record ends.
        let world = Recorded { service: Some("1.0.0".into()), answers: Some("1.0.0".into()), linux: true, ..Recorded::on(&root) };
        turn(&root, &world, &mut |_| panic!("not a way back")).unwrap();
        assert_eq!((restarts(&world), UpdateState::load(&root).unwrap().serving), (0, None));
        // Nothing answers (a person's stop): nothing is restarted.
        let world = Recorded { service: Some("1.0.0".into()), running: false, linux: true, ..Recorded::on(&root) };
        turn(&root, &world, &mut |_| panic!("not a way back")).unwrap();
        assert_eq!(restarts(&world), 0);
    }

    /// B47 mend 7 (F3): a pointing fault outlives no cause. Recorded at the version before, it is over
    /// once the service names the state's version: `reconcile` drops it at once (no wait, no fault that
    /// ends the turn), so an attempt marked by a switch made outside the helper is watched at once;
    /// `update status` never says "POINTING FAILED … not <current>" while the pointer names it; a
    /// package's switch and `update apply`'s mark clear it themselves.
    #[test]
    fn a_pointing_fault_is_over_once_the_service_names_the_states_version_and_never_holds_an_attempt() {
        let stale = || install::ServingFault { runs: "1.0.0".into(), pointing: Some(install::Tries { times: 1, error: "Access is denied. (os error 5)".into(), at: install::now_secs(), until: None }), ..Default::default() };
        // A package switched to 1.1.0 by itself, its pointing made, the old record left (before mend 7).
        let a = Attempt { version: "1.1.0".into(), from: "1.0.0".into(), at: 1, by: "package".into() };
        let state = UpdateState { current: "1.1.0".into(), last_known_good: "1.0.0".into(), attempting: Some(a.clone()), serving: Some(stale()), ..Default::default() };
        let (_dir, root) = installed(&HOMES, &state);
        let said = stale().said_at("1.1.0", Some("1.1.0"), START_BY_HAND);
        assert!(!said.iter().any(|l| l.contains("POINTING FAILED")), "{said:?}");
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &world, &mut |_| panic!("not a way back")).unwrap(), Turn::Attempt(a), "watched at once, never held for the stale fault");
        assert_eq!(world.asked(), ["state: 1.1.0 watched, back to 1.0.0", "point-helper 1.0.0"]);
        assert_eq!(UpdateState::load(&root).unwrap().serving, None, "dropped");
        // A pointer that names another version keeps its fault, and its wait (mend 6).
        let state = UpdateState { serving: Some(stale()), ..runs("1.0.0") };
        let (_dir, root) = installed(&HOMES, &state);
        let world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert!(reconcile(&root, &state, &world).unwrap().fault.is_some_and(|f| f.starts_with("POINTING FAILED 1 time(s)")));

        // `update apply`'s mark clears it.
        let (_dir, root) = installed(&HOMES, &UpdateState { serving: Some(stale()), ..runs("1.0.0") });
        let cli = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root).saying(Data::said("7.0")) };
        assert_eq!(switch_by_hand(&root, "1.1.0", Path::new("data"), NO_BACKUP, &cli, &mut None).unwrap(), 0);
        assert_eq!(UpdateState::load(&root).unwrap().serving, None);
        // A package's switch clears it too.
        let (dir, root) = installed(&HOMES, &UpdateState { serving: Some(stale()), ..runs("1.0.0") });
        let deb = bundle(dir.path(), "1.3.0", "7.0.30", &["6.0", "7.0"]);
        let world = Recorded::on(&root).saying(Data::said("7.0"));
        assert_eq!(install_package(&root, &deb, Path::new("data"), false, false, &world).map_err(|e| format!("{e:#}")), Ok(0));
        let s = UpdateState::load(&root).unwrap();
        assert_eq!((s.current.as_str(), s.serving), ("1.3.0", None));
        assert_eq!(*world.hours.borrow(), [false], "a later one says so, for a server from before the hours");
    }

    /// macOS: a package's version is watched from its first start, whenever that is. Its install starts the
    /// helper, once the pointer moved, and the helper waits: while the version before answers, and while
    /// nobody has the service loaded. A version that crashes before it can answer is thus gone back from.
    #[test]
    fn a_version_a_package_did_not_start_has_a_helper_waiting_for_it() {
        struct Fake<'a>(Duration, &'a dyn Fn(u64));
        impl Clock for Fake<'_> {
            fn elapsed(&self) -> Duration {
                self.0
            }
            fn sleep(&mut self, d: Duration) {
                self.0 += d;
                (self.1)(self.0.as_secs());
            }
        }
        let (dir, root) = installed(&HOMES, &UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() });
        let deb = bundle(dir.path(), "1.3.0", "7.0.30", &["6.0", "7.0"]);
        let on = || Recorded { unwatched: true, ..Recorded::on(&root).saying(Data::said("7.0")) };
        let world = on();
        assert_eq!(install_package(&root, &deb, Path::new("data"), false, false, &world).map_err(|e| format!("{e:#}")), Ok(0));
        let asked = world.asked();
        assert!(asked.ends_with(&["point-service 1.3.0".into(), "point-helper 1.0.0".into(), "start-helper".into()]), "{asked:?}");
        assert_eq!(world.asked_without_the_lock(), ["start-helper"], "the helper's run takes the lock");
        let marked = UpdateState::load(&root).unwrap();
        let attempt = marked.attempting.clone().unwrap();

        let waits = |world: &Recorded, then: &dyn Fn(u64)| {
            let mut clock = Fake(Duration::ZERO, then);
            (wait_for_its_start(&root, &attempt, world, &mut clock).unwrap(), clock.0.as_secs())
        };
        // Marked while a run ended on something else: that run takes its turn again; elsewhere it ends.
        for (world, turns) in [(on(), 1), (Recorded { unwatched: false, ..on() }, 0)] {
            let mut again = 0;
            again_for_a_package(&root, &world, Ok(()), &mut || {
                again += 1;
                UpdateState { attempting: None, ..marked.clone() }.save(&root)
            })
            .unwrap();
            assert_eq!(again, turns);
            marked.save(&root).unwrap();
        }
        // Started, or tried: nothing answers yet, or the version itself does.
        assert_eq!(waits(&on(), &|_| {}), (true, 0));
        assert_eq!(waits(&Recorded { answers: Some("1.3.0".into()), ..on() }, &|_| {}), (true, 0));
        // Taken out by a person, and loaded again two hours later.
        let now = std::rc::Rc::new(std::cell::Cell::new(0));
        let at = now.clone();
        let away = Recorded { loaded: Box::new(move || at.get() >= 7200), ..on() };
        assert_eq!(waits(&away, &|t| now.set(t)), (true, 7200));
        // The version before goes on answering: waited for, until the state says otherwise.
        let before = Recorded { answers: Some("1.0.0".into()), ..on() };
        let another = |t: u64| {
            if t >= 7200 {
                UpdateState { attempting: None, ..marked.clone() }.save(&root).unwrap();
            }
        };
        assert_eq!(waits(&before, &another), (false, 7200));
        assert_eq!(waits(&on(), &|_| {}), (false, 0), "an attempt the state no longer marks");
    }

    /// B47 mend 7 (N3): a state that cannot be read after a stop of the helper's own never keeps the
    /// service stopped: started on what it names, said loudly, and the error returned.
    #[test]
    fn a_state_that_cannot_be_read_after_a_stop_never_keeps_the_service_stopped() {
        let (_dir, root, _) = back_open();
        std::fs::write(root.state_file(), "{ not json").unwrap();
        let world = Recorded { service: Some("1.0.0".into()), running: false, ..Recorded::on(&root) };
        assert!(ensure_serving(&root, &world, &After { stopped: true, ..After::default() }, &|| 70).is_err());
        assert_eq!(world.asked(), ["restart"]);
        assert!(world.running());
        // Something runs: nothing is started.
        let world = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        assert!(ensure_serving(&root, &world, &After::default(), &|| 70).is_err());
        assert_eq!(world.asked(), Vec::<String>::new());
    }

    /// B47 mend 7 (F1): what a person's command says while it follows: each step once as it comes,
    /// a line a minute while it waits, what the helper retries by itself (and then it ends), and the
    /// limit's words.
    #[test]
    fn a_persons_command_follows_the_helper_read_only_and_says_each_step_once() {
        let mark = install::GoingBack { left: "1.1.0".into(), to: "1.0.0".into(), at: 65, by: BY.into(), reason: "x".into(), ask: None, over: None, by_restart: false };
        let state = UpdateState { current: "1.0.0".into(), last_known_good: "1.1.0".into(), going_back: Some(mark.clone()), ..Default::default() };
        let ended = |s: &UpdateState| back_ended(s, &mark);
        let f = Followed { to: "1.0.0", from: "1.1.0", ended: &ended };
        // Stopping for 70 s, then pointed, then 1.0.0 answers.
        let clock = FakeClock::default();
        let at = clock.0.clone();
        let look = || {
            let t = at.get().as_secs();
            Seen { state: Some(state.clone()), pointer: Some(if t < 70 { "1.1.0" } else { "1.0.0" }.into()), answering: (t >= 75).then(|| "1.0.0".into()), stopping: t < 70 }
        };
        let mut lines = vec![];
        let last = follow(&f, &mut || look(), &mut FakeClock(clock.0.clone()), FOLLOW_LIMIT, &mut |l| lines.push(l.to_string()));
        assert_eq!(lines.len(), 3, "{lines:?}");
        assert!(lines[0].starts_with("The service is stopping") && lines[1].starts_with("Still under way after 60 seconds") && lines[2] == "The service is pointed at 1.0.0, and starts on it.", "{lines:?}");
        assert!(last.starts_with("1.0.0 runs."), "{last}");
        // A refused start the helper retries: said as `update status` says it, and the command ends.
        let refused = UpdateState { serving: Some(install::ServingFault { refused: Some(install::Tries { times: 1, error: "denied".into(), at: 70, until: None }), ..Default::default() }), ..state.clone() };
        let mut lines = vec![];
        let last = follow(&f, &mut || Seen { state: Some(refused.clone()), ..Seen::default() }, &mut FakeClock::default(), FOLLOW_LIMIT, &mut |l| lines.push(l.to_string()));
        assert!(lines[0].starts_with("THE SERVICE DOES NOT RUN: its start was refused 1 time(s) (denied)") && last.starts_with("The update helper goes on by itself"), "{lines:?} {last}");
        // The limit.
        let last = follow(&f, &mut || Seen { state: Some(state.clone()), ..Seen::default() }, &mut FakeClock::default(), Duration::from_secs(120), &mut |_| {});
        assert!(last.starts_with("1.0.0 does not run yet after 2 minutes"), "{last}");
        // The mark ended by a return: the return's line.
        let back = install::Returned { version: "1.1.0".into(), from: "1.0.0".into(), at: 80, reason: "its API exited 3 times within 10 minutes".into(), ..Default::default() };
        let returned = UpdateState { going_back: None, returned: Some(back.clone()), current: "1.1.0".into(), ..state.clone() };
        assert!(back_ended(&returned, &mark).unwrap().starts_with("WAY BACK FAILED"), "{:?}", back_ended(&returned, &mark));
    }

    /// #1414 (F1): the helper's own restart after an abnormal end is on exactly while the update state
    /// marks what a run must take up: a person's way back, a return not judged, an attempt, a start
    /// owed while nothing runs; off when nothing is, and after a return judged failed (a person acts).
    /// A state that cannot be read changes nothing.
    #[test]
    fn the_helpers_own_restart_is_on_while_a_mark_stands_and_off_otherwise() {
        let kept = |root: &Root| {
            let mut asked = vec![];
            keep_restart(root, &mut |on| {
                asked.push(on);
                Ok(true)
            });
            asked
        };
        let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
        assert_eq!(kept(&root), [false], "nothing marked");
        // A person's way back, marked.
        let (_dir, root, _) = back_open();
        back_as(&root, &Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) }, &[true], Quiet::Idle).0.unwrap().unwrap();
        assert_eq!(kept(&root), [true], "a way back's mark");
        // The return, saved and not judged; then judged failed: a person acts, and no run is kept.
        let mark = UpdateState::load(&root).unwrap().going_back.unwrap();
        let returned = UpdateState::load(&root).unwrap().returned_to_left(&mark, "its API exited 3 times within 10 minutes", 80);
        returned.save(&root).unwrap();
        assert_eq!(kept(&root), [true], "a return not judged");
        returned.return_judged(80, Err("it did not run either".into()), 90).save(&root).unwrap();
        assert_eq!(kept(&root), [false], "a return judged failed");
        // An attempt; a start refused while nothing runs; one refused while another version runs.
        let attempt = install::apply(&runs("1.0.0"), "1.1.0", &Plan::Attempt { from: "1.0.0".into() }, "operator");
        attempt.save(&root).unwrap();
        assert_eq!(kept(&root), [true], "an attempt");
        let refused = |runs: &str| install::ServingFault { runs: runs.into(), refused: Some(install::Tries { times: 1, error: "denied".into(), at: 1, until: None }), ..Default::default() };
        UpdateState { serving: Some(refused("")), ..runs("1.0.0") }.save(&root).unwrap();
        assert_eq!(kept(&root), [true], "a start owed with nothing running");
        UpdateState { serving: Some(refused("1.0.1")), ..runs("1.0.0") }.save(&root).unwrap();
        assert_eq!(kept(&root), [false], "something runs");
        // Unreadable: nothing changed.
        std::fs::write(root.state_file(), "{ not json").unwrap();
        assert_eq!(kept(&root), Vec::<bool>::new());
        // The seam: the run keeps it at each turn and at its end, with the real keep.
        let source = include_str!("helper.rs").replace("\r\n", "\n");
        let run = &source[source.find("\npub fn run(root: &Root) -> Result<()> {\n").unwrap()..];
        let run = &run[..run.find("\n}\n").unwrap()];
        assert!(run.contains("let ran = turns(root);\n") && run.contains("keep_restart(root, &mut pointer::keep_helper_restart);\n    ran"), "{run}");
        let turns = &source[source.find("\nfn turns(root: &Root) -> Result<()> {\n").unwrap()..];
        assert!(turns.contains("    loop {\n        // FR-20.152: an ask from the server's page, marked as `update back` marks its own; the turn below makes it.\n        let ask_waits = page_ask::take(root, &Live);\n        // #1414 (F1): the helper's own restart, on while the state marks what a run takes up.\n        keep_restart(root, &mut pointer::keep_helper_restart);\n"), "at the top of each turn");
        // FR-20.152: while an ask stands, the run that could not take it looks for no newer version.
        assert!(turns.contains("Turn::Nothing if ask_waits => return Ok(()),\n                Turn::Nothing => {"));
        // ⚠ No end said while it is in force: systemd starts the run again after its limit.
        assert!(turns.contains("let until = || limit.filter(|_| !pointer::helper_restart_in_force());"));
    }

    /// #1414 (F1): what a person reads before the yes says truthfully what makes the return. Going back
    /// to a version whose supervisor wakes the helper (0.1.17 and later), nothing more. To one before it,
    /// that only the helper's own run makes it: started again after an abnormal end where its service
    /// manager can, never after a person's stop; and where it cannot (systemd before 244), that nothing
    /// returns until the helper is started again.
    #[test]
    fn the_words_before_a_way_back_say_what_makes_the_return_to_a_version_with_no_wake() {
        let (_dir, _root, open) = back_open();
        let woken = back_word(&open, "1.0.0", 65, true);
        assert!(woken.ends_with("If 1.0.0 does not run, the update helper returns to 1.1.0 by itself, and says that the way back failed."), "{woken}");
        let mut field = open.clone();
        field.current = "0.1.17".into();
        let kept = back_word(&field, "0.1.14", 65, true);
        assert!(kept.contains("0.1.14's supervisor does not wake the update helper (only 0.1.17 and later do), so only the helper's own run makes that return"), "{kept}");
        assert!(kept.contains("is started again a minute later by its service manager and takes the watch up") && kept.contains("but one a person stops") && kept.contains(HELPER_BY_HAND), "{kept}");
        let unkept = back_word(&field, "0.1.14", 65, false);
        assert!(unkept.contains("cannot start it again by itself (systemd before 244)") && unkept.contains("nothing returns to 0.1.17 until it is started again"), "{unkept}");
        assert!(!unkept.contains("a minute later"), "{unkept}");
        // 0.1.17 itself wakes; a version that cannot be read is taken as one that does not.
        assert!(wakes_for_a_mark("0.1.17") && wakes_for_a_mark("0.2.0") && !wakes_for_a_mark("0.1.16") && !wakes_for_a_mark("not a version"));
    }

    /// #1414 (F2): a start of the helper is seen taken up (a run holds its mark of a run past the hold,
    /// or the mark is taken up), and made once more when the run seen ends at once (it was ending: the
    /// start merged into it) or none comes; said as not taken up after the second.
    #[test]
    fn a_start_of_the_helper_is_seen_taken_up_or_made_once_more() {
        type Starts = std::rc::Rc<std::cell::Cell<u32>>;
        let starting = |starts: &Starts, refused_at: u32| {
            let starts = starts.clone();
            move || -> Result<()> {
                starts.set(starts.get() + 1);
                if starts.get() == refused_at {
                    anyhow::bail!("Access is denied. (os error 5)");
                }
                Ok(())
            }
        };
        // A run holds its mark through the hold: taken up, started once.
        let (clock, starts) = (FakeClock::default(), Starts::default());
        assert_eq!(handed_over(&mut starting(&starts, 0), &mut || true, &|| false, &mut FakeClock(clock.0.clone())).unwrap(), HandedOver::TakenUp);
        assert_eq!((starts.get(), clock.0.get()), (1, HAND_OVER_HOLD));
        // The mark taken up: at once.
        let (clock, starts) = (FakeClock::default(), Starts::default());
        assert_eq!(handed_over(&mut starting(&starts, 0), &mut || false, &|| true, &mut FakeClock(clock.0.clone())).unwrap(), HandedOver::TakenUp);
        assert_eq!((starts.get(), clock.0.get()), (1, Duration::ZERO));
        // A run that was ending: seen, gone two seconds later; started again, and that run holds.
        let (clock, starts) = (FakeClock::default(), Starts::default());
        let (now, seen) = (clock.0.clone(), starts.clone());
        let mut runs = || seen.get() == 2 || now.get() < Duration::from_secs(2);
        assert_eq!(handed_over(&mut starting(&starts, 0), &mut runs, &|| false, &mut FakeClock(clock.0.clone())).unwrap(), HandedOver::TakenUp);
        assert_eq!(starts.get(), 2);
        // No run comes: started twice, then said.
        let (clock, starts) = (FakeClock::default(), Starts::default());
        assert_eq!(handed_over(&mut starting(&starts, 0), &mut || false, &|| false, &mut FakeClock(clock.0.clone())).unwrap(), HandedOver::NotTaken);
        assert_eq!((starts.get(), clock.0.get()), (2, HAND_OVER_GRACE * 2));
        // The first start refused: the error; the second refused: not taken up.
        let starts = Starts::default();
        assert!(handed_over(&mut starting(&starts, 1), &mut || false, &|| false, &mut FakeClock::default()).is_err());
        let starts = Starts::default();
        assert_eq!(handed_over(&mut starting(&starts, 2), &mut || false, &|| false, &mut FakeClock::default()).unwrap(), HandedOver::NotTaken);
        // A run that looked for an update while a person marked a way back takes it up before it ends.
        let (_dir, root, open) = back_open();
        assert!(!marked_meanwhile(&root));
        let mark = install::GoingBack { left: "1.1.0".into(), to: "1.0.0".into(), at: 65, by: BY.into(), reason: "x".into(), ask: None, over: None, by_restart: false };
        open.going_back_marked(mark).save(&root).unwrap();
        assert!(marked_meanwhile(&root));
        let source = include_str!("helper.rs").replace("\r\n", "\n");
        assert!(source.contains("                Turn::Done if marked_meanwhile(root) => continue,\n                Turn::Done => return Ok(()),"));
    }

    /// #1414 (F2, F3): a person's `update back` whose helper takes nothing up, or whose start is
    /// refused, says that nothing makes the way back yet, and what will: the version left's supervisor
    /// while the service runs it; with the service not running no supervisor runs, and only a person or
    /// the service's next start does (never "the supervisor starts it within a minute"). The mark stands.
    #[test]
    fn a_way_back_nothing_takes_up_says_so_and_what_will() {
        let ask = |world: &Recorded, root: &Root| {
            let mut yes = |_: &str| true;
            let mut wait = || Quiet::Idle;
            back_with(root, world, BackAsked { by: BY, reason: "x", now: 65, yes: &mut yes, wait: &mut wait, patience: Duration::ZERO, restarts: true, ask: None }).unwrap().unwrap()
        };
        let (_dir, root, _) = back_open();
        let (said, handed, _) = ask(&Recorded { service: Some("1.1.0".into()), not_taken: true, ..Recorded::on(&root) }, &root);
        assert_eq!(handed, Some(HandedOver::NotTaken));
        assert!(said.starts_with("Going back from 1.1.0 to 1.0.0: marked.\nThe update helper was started twice, and no run of it took the mark up"), "{said}");
        assert!(said.contains("nothing makes the way back yet, and nothing was stopped. 1.1.0's supervisor wakes it within a minute while it is marked"), "{said}");
        assert!(UpdateState::load(&root).unwrap().going_back.is_some());
        // F3: refused, and the service does not run.
        let (_dir, root, _) = back_open();
        let (said, handed, _) = ask(&Recorded { service: Some("1.1.0".into()), running: false, fail_helper: true, ..Recorded::on(&root) }, &root);
        assert_eq!(handed, None);
        assert!(said.contains("The update helper could not be started (Access is denied") && said.contains("The service does not run, so no supervisor wakes it: start it by hand"), "{said}");
        assert!(!said.contains("wakes it within a minute") && !said.contains("makes it now"), "{said}");
        // Taken up: the words as before.
        let (_dir, root, _) = back_open();
        let (said, handed, _) = ask(&Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) }, &root);
        assert_eq!((handed, said.contains("The update helper makes it now")), (Some(HandedOver::TakenUp), true));
        // A version left that does not wake (before 0.1.17): only a person, or the next start.
        assert!(not_taken_word("nothing makes the way back", None, Some("0.1.16")).contains("0.1.16's supervisor does not wake it (only 0.1.17 and later do): start it by hand"));
    }

    /// #1414 (F2): `update apply` whose helper takes nothing up ends in [`NOT_TAKEN_UP`], not followed;
    /// its mark stands, nothing stopped. The version before's supervisor wakes the helper for it only
    /// while the service still names that version (the switch not made).
    #[test]
    fn update_apply_that_nothing_takes_up_ends_apart_and_is_woken_for_until_it_is_made() {
        let data = Path::new("data");
        for (not_taken, fail_helper) in [(true, false), (false, true)] {
            let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
            let cli = Recorded { service: Some("1.0.0".into()), not_taken, fail_helper, ..Recorded::on(&root).saying(Data::said("7.0")) };
            assert_eq!(switch_by_hand(&root, "1.1.0", data, NO_BACKUP, &cli, &mut None).unwrap(), NOT_TAKEN_UP);
            assert!(!cli.asked().iter().any(|a| a == "stop" || a == "restart" || a.starts_with("point-")), "{:?}", cli.asked());
            let s = UpdateState::load(&root).unwrap();
            assert_eq!(s.attempting.as_ref().map(|a| a.by.as_str()), Some("operator"));
            assert!(crate::updates::apply_wake_due(Some(&s), "1.0.0", &|| Some("1.0.0".into()), None), "the switch not made: woken for");
            assert!(!crate::updates::apply_wake_due(Some(&s), "1.0.0", &|| Some("1.1.0".into()), None), "made, its restart lost: never woken for");
        }
    }

    /// #1414 (F5): `update install-bundle --start` never stops the service. While it runs, the switch
    /// is marked, the helper pointed and started outside the update lock, and the helper's run makes it
    /// (the wait, the stop, the pointing, the restart) and watches it: a console killed after the
    /// command's last step left the version before running. With nothing running it is pointed and
    /// started here through `ensure_serving`, whose refusal is recorded for the helper to retry.
    #[test]
    fn a_packages_start_hands_its_switch_to_the_helper_and_never_stops_the_service() {
        let (dir, root) = installed(&HOMES, &runs("1.0.0"));
        let deb = bundle(dir.path(), "1.3.0", "7.0.30", &["6.0", "7.0"]);
        let cli = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root).saying(Data::said("7.0")) };
        assert_eq!(install_package(&root, &deb, Path::new("data"), true, false, &cli).map_err(|e| format!("{e:#}")), Ok(0));
        assert_eq!(cli.asked(), ["state: 1.3.0 watched, back to 1.0.0", "point-helper 1.0.0", "start-helper"]);
        assert_eq!(cli.asked_without_the_lock(), ["start-helper"], "the helper is started once the lock is let go");
        let a = UpdateState::load(&root).unwrap().attempting.unwrap();
        assert_eq!((a.version.as_str(), a.from.as_str(), a.by.as_str()), ("1.3.0", "1.0.0", "package"));
        // The helper's run makes it.
        let helper = Recorded { service: Some("1.0.0".into()), ..Recorded::on(&root) };
        assert_eq!(turn(&root, &helper, &mut |_| panic!("not a way back")).unwrap(), Turn::Attempt(a));
        assert_eq!(helper.asked(), ["quiet", "stop", "point-service 1.3.0", "restart", "point-helper 1.0.0"]);
        // Nothing runs: pointed and started here, then the helper; a refused start is recorded.
        for fail_restart in [false, true] {
            let (dir, root) = installed(&HOMES, &runs("1.0.0"));
            let deb = bundle(dir.path(), "1.3.0", "7.0.30", &["6.0", "7.0"]);
            let cli = Recorded { service: Some("1.0.0".into()), running: false, fail_restart, ..Recorded::on(&root).saying(Data::said("7.0")) };
            assert_eq!(install_package(&root, &deb, Path::new("data"), true, false, &cli).map_err(|e| format!("{e:#}")), Ok(0));
            let asked: Vec<String> = cli.asked().into_iter().filter(|a| !a.starts_with("state: ")).collect();
            assert_eq!(asked, ["point-service 1.3.0", "point-helper 1.0.0", "restart", "start-helper"], "refused: {fail_restart}");
            assert_eq!(cli.asked()[0], "state: 1.3.0 watched, back to 1.0.0", "marked before the pointer moves");
            assert_eq!(owes_a_start(&root), fail_restart);
        }
    }

    /// #1414 (W2): `update back`'s hand-over is taken up only by what a run of the helper did, read
    /// from the machine by `back_with`'s own `taken`: the state changed (the mark ended), or the
    /// service pointed at the version gone back to. A run that did neither is not taken up, and the
    /// words say that nothing makes the way back yet.
    #[test]
    fn a_way_backs_hand_over_is_taken_up_only_by_what_the_helpers_run_did() {
        let ask = |run: HelperRun| {
            let (_dir, root, _) = back_open();
            let mut world = Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) };
            world.helper_run = Some(run);
            let mut yes = |_: &str| true;
            let mut wait = || Quiet::Idle;
            let (said, handed, _) = back_with(&root, &world, BackAsked { by: BY, reason: "x", now: 65, yes: &mut yes, wait: &mut wait, patience: Duration::ZERO, restarts: true, ask: None }).unwrap().unwrap();
            (world.taken(), handed, said)
        };
        let (taken, handed, said) = ask(Box::new(|_: &Recorded| {}));
        assert_eq!((taken, handed), (vec![false], Some(HandedOver::NotTaken)), "a run that did nothing");
        assert!(said.contains("nothing makes the way back yet"), "{said}");
        let ended = |w: &Recorded| {
            let mut s = UpdateState::load(&w.root).unwrap();
            s.going_back = None;
            s.save(&w.root).unwrap();
        };
        let (taken, handed, said) = ask(Box::new(ended));
        assert_eq!((taken, handed), (vec![true], Some(HandedOver::TakenUp)), "the mark ended by the run");
        assert!(said.contains("The update helper makes it now"), "{said}");
        let (taken, handed, _) = ask(Box::new(|w: &Recorded| *w.pointed.borrow_mut() = Some("1.0.0".into())));
        assert_eq!((taken, handed), (vec![true], Some(HandedOver::TakenUp)), "the service pointed at 1.0.0 by the run");
        // Pointed at the version left again: nothing taken up.
        let (taken, handed, _) = ask(Box::new(|w: &Recorded| *w.pointed.borrow_mut() = Some("1.1.0".into())));
        assert_eq!((taken, handed), (vec![false], Some(HandedOver::NotTaken)));
    }

    /// #1414 (W2): `update apply`'s hand-over is taken up only by what a run of the helper did, read by
    /// `switch_by_hand`'s own `taken`: the state changed (the attempt confirmed) or the service pointed
    /// at the attempt's version, while the service ran. With nothing running the command pointed and
    /// started it itself, so only a run's mark counts, never what the machine names. The update lock is
    /// let go before the helper is started, so its run can take the attempt up at once.
    #[test]
    fn update_applys_hand_over_is_taken_up_only_by_what_the_helpers_run_did() {
        let apply = |run: HelperRun, running: bool| {
            let (_dir, root) = installed(&HOMES, &runs("1.0.0"));
            let mut cli = Recorded { service: Some("1.0.0".into()), running, ..Recorded::on(&root).saying(Data::said("7.0")) };
            cli.helper_run = Some(run);
            let mut lock = Some(Lock::take(&root, LET_GO).unwrap());
            let code = switch_by_hand(&root, "1.1.0", Path::new("data"), NO_BACKUP, &cli, &mut lock).unwrap();
            assert!(lock.is_none(), "let go");
            assert_eq!(cli.asked_without_the_lock(), ["start-helper"], "the helper started once the lock is let go: {:?}", cli.asked());
            (code, cli.taken())
        };
        assert_eq!(apply(Box::new(|_: &Recorded| {}), true), (NOT_TAKEN_UP, vec![false]), "a run that did nothing");
        assert_eq!(apply(Box::new(|w: &Recorded| *w.pointed.borrow_mut() = Some("1.1.0".into())), true), (0, vec![true]), "the service pointed at 1.1.0 by the run");
        let confirmed = |w: &Recorded| {
            let s = UpdateState::load(&w.root).unwrap();
            install::confirmed(&s, s.attempting.as_ref().unwrap()).save(&w.root).unwrap();
        };
        assert_eq!(apply(Box::new(confirmed), true), (0, vec![true]), "the attempt confirmed by the run");
        // Nothing running: the command pointed the service at 1.1.0 itself, which is no run's doing.
        assert_eq!(apply(Box::new(|_: &Recorded| {}), false), (NOT_TAKEN_UP, vec![false]), "nothing running");
        assert_eq!(apply(Box::new(confirmed), false), (NOT_TAKEN_UP, vec![false]), "nothing running, the state changed");
    }

    /// #1414 (W2): `install-bundle --start`'s hand-over (`Step::HandOver`) is taken up only by what a
    /// run of the helper did, read by `install_package`'s own `taken`: for an attempt while the
    /// service ran, the state changed or the service pointed at the version installed; with nothing
    /// running, the command pointed it itself, so only a run's mark counts. Not an attempt: nothing
    /// to take up, taken at once.
    #[test]
    fn a_packages_hand_over_is_taken_up_only_by_what_the_helpers_run_did() {
        let install = |version: &str, run: HelperRun, running: bool| {
            let (dir, root) = installed(&HOMES, &runs("1.0.0"));
            let deb = bundle(dir.path(), version, "7.0.30", &["6.0", "7.0"]);
            let mut cli = Recorded { service: Some("1.0.0".into()), running, ..Recorded::on(&root).saying(Data::said("7.0")) };
            cli.helper_run = Some(run);
            assert_eq!(install_package(&root, &deb, Path::new("data"), true, false, &cli).map_err(|e| format!("{e:#}")), Ok(0));
            assert_eq!(cli.asked().iter().filter(|a| *a == "start-helper").count(), 1, "{:?}", cli.asked());
            cli.taken()
        };
        assert_eq!(install("1.3.0", Box::new(|_: &Recorded| {}), true), [false], "a run that did nothing");
        assert_eq!(install("1.3.0", Box::new(|w: &Recorded| *w.pointed.borrow_mut() = Some("1.3.0".into())), true), [true], "the service pointed at 1.3.0 by the run");
        let confirmed = |w: &Recorded| {
            let s = UpdateState::load(&w.root).unwrap();
            install::confirmed(&s, s.attempting.as_ref().unwrap()).save(&w.root).unwrap();
        };
        assert_eq!(install("1.3.0", Box::new(confirmed), true), [true], "the attempt confirmed by the run");
        // Nothing running: pointed and started here, which is no run's doing.
        assert_eq!(install("1.3.0", Box::new(|_: &Recorded| {}), false), [false], "nothing running");
        assert_eq!(install("1.3.0", Box::new(confirmed), false), [false], "nothing running, the state changed");
        // The version that runs, again: no attempt, nothing to take up.
        assert_eq!(install("1.0.0", Box::new(|_: &Recorded| {}), true), [true], "not an attempt");
    }

    /// #1414 (W2): a stop asked of the helper's Windows service (a person's `Stop-Service`, the MSI's,
    /// a shutdown) is reported with exit code 0, whatever its run then returned: the SCM's failure
    /// actions, on with the non-crash flag while a mark stands, would restart one reported with an
    /// error a minute later. An error with no stop asked is a failure, and is restarted.
    #[test]
    fn a_stop_asked_of_the_helpers_service_is_never_reported_as_a_failure() {
        let failed: Result<()> = Err(anyhow::anyhow!("the update lock was not taken within 300 s"));
        assert_eq!(service_exit(Some(&Ok(())), false), 0);
        assert_eq!(service_exit(Some(&failed), false), 1, "an error, no stop asked: a failure");
        assert_eq!(service_exit(None, false), 1, "no root: a failure");
        assert_eq!(service_exit(Some(&failed), true), 0, "an error after a stop asked: never a failure");
        assert_eq!(service_exit(None, true), 0);
        assert_eq!(service_exit(Some(&Ok(())), true), 0);
        // The seam: the service reports it, with the stop flag its control handler sets.
        let source = include_str!("helper.rs").replace("\r\n", "\n");
        let main = &source[source.find("    fn helper_main(_args: Vec<OsString>) {\n").unwrap()..];
        let main = &main[..main.find("\n    }\n").unwrap()];
        assert!(main.contains("ServiceControl::Stop | ServiceControl::Shutdown => {\n                STOP.store(true, Ordering::SeqCst);"), "{main}");
        assert!(main.contains("let stop_asked = STOP.load(Ordering::SeqCst);") && main.contains("let code = service_exit(ran.as_ref(), stop_asked);"), "{main}");
        assert!(main.contains("handle.set_service_status(status(ServiceState::Stopped, code))"), "{main}");
    }
}
