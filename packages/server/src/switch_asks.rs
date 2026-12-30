//! FR-20.138 (B53): what the update helper asks of the supervisor for a switch by a handover, over the pipe: the standby,
//! then the handover (`standby.rs`, `handover.rs`). Each runs in a task of its own, off the supervisor's loop: a handover
//! takes up to a minute, and the status is asked meanwhile.
//!
//! ⚠ No ask names a version. The update state does, which only the helper writes: the service's own account may write to the
//! pipe, and must not choose what runs beside the shop's API.

use crate::config::Paths;
use crate::handover::CalledOff;
use crate::install::{Root, UpdateState};
use crate::ipc::Response;
use crate::standby::{Plan, StepsFor};
use crate::supervisor::Supervisor;
use std::path::PathBuf;
use std::sync::Weak;
use std::time::Duration;

/// What a standby is started from, said once at the start of a round.
#[derive(Clone)]
pub struct Beside {
    pub sup: Weak<Supervisor>,
    pub root: Root,
    pub data: PathBuf,
    /// This supervisor's own home, whose lines its release says what it starts by.
    pub supervisor: PathBuf,
    pub mongo_uri: Option<String>,
    pub window: (u32, u32),
}

impl Beside {
    /// FR-20.150: how old what held the whole window before is by now, at least; None outside the window.
    pub fn a_window_ago(&self) -> Option<Duration> {
        let (date, minutes) = crate::updates::local_now()?;
        crate::night_restart::night_of(date, minutes, self.window).map(|(_, open)| Duration::from_secs(open + 24 * 3600))
    }

    /// #1883: how old a backup is that the gate goes past though it held no whole window (`updates.rs#Deferrals::past_a_backup`).
    pub fn past_a_backup(&self) -> Option<Duration> {
        let (date, minutes) = crate::updates::local_now()?;
        crate::updates::Deferrals::load(&self.data).past_a_backup(crate::updates::window_day(date, minutes, self.window)).map(Duration::from_secs)
    }

    pub fn window_now(&self) -> Option<String> {
        let (date, minutes) = crate::updates::local_now()?;
        crate::updates::window_day(date, minutes, self.window).map(|day| day.to_string())
    }
}

/// What is left of the update window, minutes past midnight each: the marked steps' time (row 5).
fn left(now: Option<u32>, (start, end): (u32, u32)) -> Duration {
    let minutes = now.filter(|m| crate::updates::in_window(*m, (start, end))).map_or(0, |m| (end + 24 * 60 - m) % (24 * 60));
    Duration::from_secs(u64::from(minutes) * 60)
}

/// The version the state asks for while the API of `serving` serves, and whether that is a way back (FR-20.140): the version
/// the state names, when it went back from the one that serves; else the one it prepares for a handover, with no attempt marked.
fn wanted(root: &Root, serving: &str) -> Result<(String, bool), CalledOff> {
    let state = UpdateState::load(root).map_err(|e| CalledOff::attempt(format!("the update state cannot be read: {e:#}")))?;
    if state.went_back_from(serving) {
        return Ok((state.current, true));
    }
    match state.preparing {
        Some(p) if p.handover && state.attempting.is_none() => Ok((p.version, false)),
        _ => Err(CalledOff::attempt("the update state prepares no version for a handover")),
    }
}

async fn stand_by(b: &Beside, sup: &Supervisor) -> Result<(), CalledOff> {
    let api = sup.serving().api().ok_or_else(|| CalledOff::attempt("no API serves"))?;
    let (version, back) = wanted(&b.root, &api.version)?;
    let paths = Paths::of_version(&b.root.version_dir(&version), &b.data, &version).map_err(|e| CalledOff::attempt(format!("{e:#}")))?;
    let steps = if back { StepsFor::WayBack } else { StepsFor::Window(left(crate::updates::local_now().map(|(_, m)| m), b.window)) };
    sup.stand_by(&Plan { paths, version: version.clone(), supervisor: b.supervisor.clone(), mongo_uri: b.mongo_uri.clone(), serving: api.front, steps }).await.map_err(|off| {
        // The status keeps whose fault a refusal is; the answer of the start only says why.
        let said = &sup.status()["standby"];
        match said["version"] == version.as_str() && said["state"] == "refused" && said["fault"] == "restart" {
            true => CalledOff { fault: crate::standby::Fault::Restart, ..off },
            false => off,
        }
    })
}

fn answer(done: Result<(), CalledOff>) -> Response {
    match done {
        Ok(()) => Response::ok(),
        Err(off) => Response {
            ok: false,
            status: Some(serde_json::json!({ "fault": off.fault, "kind": off.kind, "reason": off.reason, "held": off.held })),
            error: Some(off.reason),
        },
    }
}

/// `StandBy` (`hands_over` false) or `HandOver`, answered when it is done.
pub fn asked(beside: Option<Beside>, hands_over: bool, reply: tokio::sync::oneshot::Sender<Response>) {
    let Some((b, sup)) = beside.and_then(|b| b.sup.upgrade().map(|sup| (b, sup))) else {
        let _ = reply.send(answer(Err(CalledOff::attempt("this server is no versioned install, or it has not started yet"))));
        return;
    };
    tokio::spawn(async move {
        let done = if hands_over { sup.hand_over(Default::default()).await } else { stand_by(&b, &sup).await };
        let _ = reply.send(answer(done));
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::install::{Attempt, Preparing};

    #[test]
    fn the_marked_steps_get_what_is_left_of_the_window() {
        let night = (22 * 60, 6 * 60);
        let at = |h: u32, m: u32| left(Some(h * 60 + m), night).as_secs() / 60;
        assert_eq!((at(22, 0), at(23, 30), at(5, 59), at(6, 0), at(12, 0)), (480, 390, 1, 0, 0));
        assert_eq!(left(None, night), Duration::ZERO);
    }

    /// ⚠ The pipe never chooses what runs: only a version the state prepares for a handover, before its mark, stands by.
    #[test]
    fn only_the_version_the_state_prepares_for_a_handover_stands_by() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().into());
        let runs = UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() };
        let p = Preparing { version: "1.0.1".into(), handover: true, ..Default::default() };
        let mark = Attempt { version: "1.0.1".into(), from: "1.0.0".into(), at: 1, by: "helper".into() };
        for (state, version) in [
            (runs.clone(), None),
            (UpdateState { preparing: Some(Preparing { handover: false, ..p.clone() }), ..runs.clone() }, None),
            (UpdateState { preparing: Some(p.clone()), attempting: Some(mark), ..runs.clone() }, None),
            (UpdateState { preparing: Some(p), ..runs }, Some("1.0.1")),
        ] {
            state.save(&root).unwrap();
            assert_eq!(wanted(&root, "1.0.0").ok(), version.map(|v: &str| (v.to_string(), false)));
        }
        for line in [r#"{"cmd":"stand-by"}"#, r#"{"cmd":"hand-over"}"#] {
            assert_eq!(serde_json::to_string(&serde_json::from_str::<crate::ipc::Request>(line).unwrap()).unwrap(), line);
        }
    }

    /// FR-20.140: the version before stands by only where the state went back to it from the one that serves.
    #[test]
    fn the_version_gone_back_to_stands_by_beside_the_one_it_was_gone_back_from() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().into());
        let mark = Attempt { version: "1.0.1".into(), from: "1.0.0".into(), at: 1, by: "helper".into() };
        let watched = UpdateState { current: "1.0.1".into(), last_known_good: "1.0.0".into(), attempting: Some(mark.clone()), ..Default::default() };
        let back = crate::install::rolled_back(&watched, &mark, "it exited");
        for (state, serving, asks) in [(&watched, "1.0.1", None), (&back, "1.0.1", Some(("1.0.0".to_string(), true))), (&back, "1.0.0", None), (&back, "", None)] {
            state.save(&root).unwrap();
            assert_eq!(wanted(&root, serving).ok(), asks, "{serving}");
        }
    }

    #[test]
    fn a_handover_called_off_is_answered_with_what_held_it() {
        let off = CalledOff { held: vec![serde_json::json!({ "what": "run", "name": "backup", "ms": 5000 })], ..CalledOff::attempt("a backup runs") };
        let a = answer(Err(off));
        assert_eq!((a.ok, a.status.unwrap()), (false, serde_json::json!({ "fault": "attempt", "kind": null, "reason": "a backup runs", "held": [{ "what": "run", "name": "backup", "ms": 5000 }] })));
    }
}
