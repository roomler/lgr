//! FR-20.146 (B54, `docs/architecture/updates-without-a-gap.md`, "The restart that follows", rows 18, 62, 72, 84 and 86): after a
//! handover the API that serves is of another version than the supervisor that runs. The service's next start runs the whole
//! of the version the update state names, and this is what the supervisor knows of that start: whether it is owed, when the
//! update helper is woken to make it (`helper/follows.rs`), and what is said while it waits.
//!
//! ⚠ The supervisor makes no restart itself, and never one in place: that would start its own home's API over the new one's.
//! ⚠ A server that waits for it is healthy. Nothing here stops it.

use std::time::Duration;

use crate::install::{GoingBack, LastAttempt, UpdateState};
use crate::updates::{alarm_words, By, Cause, Deferrals, Gate, ALARM_WINDOWS};

/// The helper is woken for it no sooner than this after the last time, as for an update.
const WAKE_EVERY: Duration = Duration::from_secs(60 * 60);

/// Who marks the supervisor's own way back ([`GoingBack::by`]), where a person is `person:<user>`.
pub const OWN: &str = "helper";

/// A restart that the service owes: the API of `serves` runs under the supervisor of `home`, and the update state names `serves`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Owed {
    pub serves: String,
    pub home: String,
    /// Row 72: not of an update handed over to, but after a way back by the handover in reverse: the supervisor's own way back.
    pub way_back: bool,
    /// When the attempt was marked (0 for a way back): a version handed over to again is counted anew ([`counted_as`]).
    pub since: i64,
}

/// What is owed, by the update state, the version of the supervisor that runs and that of the API that serves. ⚠ Whether it
/// may be made yet is another question ([`crate::supervisor::ApiWatch::watches_alone`]): a version serves its clean minutes first.
///
/// None where the state names another version than the one that serves: a package's that waits for the next start, or a way
/// back not made yet. Those have rules of their own.
pub fn owed(state: Option<&UpdateState>, home: &str, serves: &str) -> Option<Owed> {
    let s = state.filter(|s| !home.is_empty() && !serves.is_empty() && home != serves && s.current == serves)?;
    let handed_over_to = s.watched_after_a_handover().is_some_and(|a| a.version == serves);
    let way_back = s.attempting.is_none() && s.return_pending().is_none() && s.going_back.as_ref().is_none_or(|m| own_way_back(m, home, serves));
    let since = s.attempting.as_ref().map_or(0, |a| a.at);
    (handed_over_to || way_back).then(|| Owed { serves: serves.into(), home: home.into(), way_back, since })
}

/// `mark` is the supervisor's own way back from `home` to `serves`, whose restart has not come.
pub fn own_way_back(mark: &GoingBack, home: &str, serves: &str) -> bool {
    mark.by == OWN && mark.left == home && mark.to == serves
}

/// Row 72: whether a run of the helper is wanted for the own way back before its gate opens: to write its mark, so that any
/// start from here on is watched, a power cut's too. Marked, it is left to the supervisor that judges it alone (`alone`).
pub fn mark_wanted(owed: Option<&Owed>, state: Option<&UpdateState>) -> bool {
    owed.is_some_and(|o| o.way_back) && state.is_some_and(|s| s.going_back.is_none())
}
pub fn mark_left_alone(owed: Option<&Owed>, state: Option<&UpdateState>, alone: bool) -> bool {
    alone && owed.is_some_and(|o| o.way_back) && state.is_some_and(|s| s.going_back.is_some() && s.serving.is_none())
}

/// What one look does.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Step {
    pub wake: bool,
    /// This window has not brought it: it counts toward the alarm. ⚠ Whatever kept it, and not a till alone: this restart is the
    /// last step of an update that is not confirmed without it, and no newer one installs before.
    pub count: bool,
}

/// At the restart's gate. `in_window`: the maintenance window is open. `last_wake`: how long ago the helper was woken for it.
///
/// ⚠ A window is counted at the first look that finds the gate shut in it: where the gate opens later that night and the
/// restart comes, the count goes with it.
pub fn step(gate: &Gate, in_window: bool, last_wake: Option<Duration>) -> Step {
    let again = last_wake.is_some_and(|ago| ago >= WAKE_EVERY);
    let open = *gate == Gate::Open;
    Step { wake: open && (last_wake.is_none() || again), count: in_window && (!open || again) }
}

/// The name its windows are counted under ([`Deferrals`]): never the version's own, whose windows before the handover would run
/// on, nor that of an earlier handover to it, gone back from since.
pub fn counted_as(owed: &Owed) -> String {
    format!("{} restart {}", owed.serves, owed.since)
}

/// How the helper says that a try failed for want of a backup (`helper/follows.rs`), and what follows is why.
pub const NO_BACKUP: &str = "no backup: ";

/// The last try of the helper, where it was for this restart, failed, and was made since `since` (Unix seconds; None: whenever).
pub fn failed_try(owed: &Owed, last: Option<&LastAttempt>, since: Option<i64>) -> Option<Cause> {
    let a = last.filter(|a| a.version == owed.serves && since.is_none_or(|t| a.at >= t))?;
    let why = a.error.as_deref()?;
    let by = if why.contains(crate::install::FOLDER_SILENT) { By::BackupFolder } else if why.starts_with(NO_BACKUP) { By::Backup } else { By::Other };
    Some(Cause::failed(by, why))
}

/// What one look found, for the status.
pub struct Look<'a> {
    pub owed: &'a Owed,
    /// It served its clean minutes.
    pub clean: bool,
    /// Why it failed its watch: the helper goes back from it.
    pub failed: Option<&'a str>,
    pub auto: bool,
    pub gate: &'a Gate,
    pub deferrals: &'a Deferrals,
    pub last: Option<&'a LastAttempt>,
    pub supto: &'a str,
    pub checked_at: &'a str,
}

/// Said to the owner where automatic updates are off: nothing makes the restart then.
const OFF: &str = "automatic updates are off (UPDATE_AUTO=off), so it does not come by itself: restart the server at a quiet moment, or turn them on";

/// The update status while it is owed, in the words every reader knows (lgrai.app keeps no `state` it does not know). ⚠ Never
/// `installing`, which holds the night's restart (`updates.rs#holds_night_restart`). `lastStep` says which wait it is.
/// ⚠ lgrai.app keeps 160 characters of `reason`.
pub fn status_of(l: &Look) -> serde_json::Value {
    let name = counted_as(l.owed);
    let tried = l.deferrals.in_the_way.as_ref().filter(|_| l.deferrals.version == name).filter(|w| w.was_tried() && l.deferrals.windows.len() < ALARM_WINDOWS);
    let reason = match l.gate {
        _ if l.failed.is_some() => format!("it failed ({}): the server goes back to the version before", l.failed.unwrap_or_default()),
        _ if !l.auto => OFF.to_string(),
        _ if !l.clean => "it serves its first five minutes".into(),
        // By day too: the clock says nothing of the try that failed in the night. The alarm says it itself.
        Gate::Closed { reason, .. } => tried.map_or_else(|| reason.clone(), |w| format!("{reason}; the last try: {}", w.why)),
        Gate::Open => failed_try(l.owed, l.last, None).map_or_else(|| "it is made now".into(), |c| format!("the last try: {}", c.why)),
    };
    let mut said = serde_json::json!({
        "state": "deferred",
        "running": l.owed.serves,
        "supto": l.supto,
        "available": l.owed.serves,
        "lastStep": true,
        "reason": reason,
        "checkedAt": l.checked_at,
    });
    l.deferrals.say(&name, &mut said);
    said
}

/// What `lgr-server status` prints for it, in the place of the update's line; None when the status is another's.
pub fn status_line(update: &serde_json::Value) -> Option<String> {
    if update["lastStep"] != true {
        return None;
    }
    let version = update["available"].as_str().unwrap_or("?");
    let reason = update["reason"].as_str().unwrap_or("?");
    Some(format!("  update   {version} serves; the last step of its update, a restart of the server, waits ({reason}){}", alarm_words(update)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::install::{Attempt, Preparing};

    const A: &str = "1.0.0";
    const B: &str = "1.0.1";

    fn handed() -> UpdateState {
        UpdateState {
            current: B.into(),
            last_known_good: A.into(),
            attempting: Some(Attempt { version: B.into(), from: A.into(), at: 1, by: "helper".into() }),
            preparing: Some(Preparing { version: B.into(), handover: true, switched: true, ..Default::default() }),
            ..Default::default()
        }
    }
    fn busy() -> Gate {
        Gate::Closed { reason: "1 POS session(s) open".into(), busy: true, by: By::Tills }
    }

    /// Owed only while the API that serves is the state's and not this supervisor's. A version a package installed over it, a
    /// handover not settled, a person's way back and a return have rules of their own.
    #[test]
    fn it_is_owed_while_the_version_the_state_names_serves_under_another_supervisor() {
        let s = handed();
        assert_eq!(owed(Some(&s), A, B), Some(Owed { serves: B.into(), home: A.into(), way_back: false, since: 1 }));
        for (home, serves) in [(B, B), (A, A), ("", B), (A, ""), (A, "1.0.2")] {
            assert_eq!(owed(Some(&s), home, serves), None, "{home} {serves}");
        }
        assert_eq!(owed(None, A, B), None);
        let unsettled = UpdateState { preparing: Some(Preparing { version: B.into(), handover: true, ..Default::default() }), ..s.clone() };
        assert_eq!(owed(Some(&unsettled), A, B), None);
        let package = UpdateState { current: "1.0.2".into(), attempting: Some(Attempt { version: "1.0.2".into(), from: B.into(), at: 2, by: "package".into() }), ..s.clone() };
        assert_eq!(owed(Some(&package), A, B), None);
        let person = s.back_from_attempt_marked(GoingBack { left: B.into(), to: A.into(), by: "person:ann".into(), ..Default::default() });
        assert_eq!(owed(Some(&person), A, B), None);
    }

    /// Row 72: with nothing attempted, the state's version under the supervisor of the one it went back from; its mark changes
    /// nothing, and a person's mark is not it.
    #[test]
    fn the_supervisors_own_way_back_is_owed_with_its_mark_and_without() {
        let s = UpdateState { current: A.into(), last_known_good: A.into(), ..Default::default() };
        let own = Some(Owed { serves: A.into(), home: B.into(), way_back: true, since: 0 });
        assert_eq!(owed(Some(&s), B, A), own);
        assert!(mark_wanted(own.as_ref(), Some(&s)) && !mark_left_alone(own.as_ref(), Some(&s), true));
        let mark = GoingBack { left: B.into(), to: A.into(), by: OWN.into(), ..Default::default() };
        let marked = s.going_back_marked(mark.clone());
        assert_eq!(owed(Some(&marked), B, A), own);
        assert!(!mark_wanted(own.as_ref(), Some(&marked)));
        assert!(mark_left_alone(own.as_ref(), Some(&marked), true));
        assert!(!mark_left_alone(own.as_ref(), Some(&marked), false), "it failed, or is not clean yet: a run judges it");
        assert_eq!(owed(Some(&s.going_back_marked(GoingBack { by: "person:ann".into(), ..mark })), B, A), None);
        assert!(!mark_wanted(owed(Some(&handed()), A, B).as_ref(), Some(&handed())), "an update has a mark of its own");
    }

    /// Woken at the open gate, an hour apart; a window that did not bring it counts, whatever shut the gate, and so does a wake
    /// an hour old that brought nothing.
    #[test]
    fn it_is_woken_for_at_the_gate_hourly_and_each_window_it_did_not_come_in_counts() {
        let hour = Duration::from_secs(3600);
        let off = Gate::Closed { reason: "automatic updates are off (UPDATE_AUTO=off)".into(), busy: false, by: By::Off };
        for (gate, in_window, last, wake, count) in [
            (Gate::Open, true, None, true, false),
            (Gate::Open, true, Some(hour - Duration::from_secs(1)), false, false),
            (Gate::Open, true, Some(hour), true, true),
            (busy(), true, None, false, true),
            (off.clone(), true, None, false, true),
            (off, false, None, false, false),
            (busy(), false, Some(hour), false, false),
        ] {
            assert_eq!(step(&gate, in_window, last), Step { wake, count }, "{gate:?} {in_window} {last:?}");
        }
    }

    fn said(clean: bool, auto: bool, gate: Gate, windows: usize, error: Option<&str>) -> serde_json::Value {
        let o = owed(Some(&handed()), A, B).unwrap();
        let mut deferrals = Deferrals::default();
        for d in 1..=windows {
            deferrals.record(&counted_as(&o), time::Date::from_calendar_date(2026, time::Month::December, d as u8).unwrap());
        }
        let last = error.map(|e| LastAttempt::failed(B, e));
        status_of(&Look { owed: &o, clean, auto, gate: &gate, failed: None, deferrals: &deferrals, last: last.as_ref(), supto: "1", checked_at: "now" })
    }

    /// The status says that the last step waits and why, and raises the alarm after seven windows; `UPDATE_AUTO=off` says what
    /// the owner can do. The windows the version's own offer waited are not counted on.
    #[test]
    fn the_status_says_that_the_last_step_waits_why_and_the_alarm_after_seven_windows() {
        let v = said(true, true, busy(), 6, None);
        assert_eq!((v["state"].as_str(), v["available"].as_str(), v["running"].as_str(), v["lastStep"].as_bool()), (Some("deferred"), Some(B), Some(B), Some(true)));
        assert_eq!((v["reason"].as_str(), v["blockedWindows"].as_u64(), v["alarm"].as_bool()), (Some("1 POS session(s) open"), Some(6), Some(false)));
        assert!(!crate::updates::holds_night_restart(&v));
        assert_eq!(said(true, true, busy(), 7, None)["alarm"], true);
        assert_eq!(said(true, true, Gate::Open, 1, Some("no backup: the disk is full"))["reason"], "the last try: no backup: the disk is full");
        assert!(said(false, true, Gate::Open, 0, None)["reason"].as_str().unwrap().contains("first five minutes"));
        let off = said(true, false, Gate::Closed { reason: "x".into(), busy: false, by: By::Off }, 7, None);
        let why = off["reason"].as_str().unwrap();
        assert!(why.contains("UPDATE_AUTO=off") && why.contains("restart the server") && why.chars().count() <= 160, "{why}");
        assert_eq!(status_line(&off).unwrap(), format!("  update   {B} serves; the last step of its update, a restart of the server, waits ({OFF})  ALARM: for 7 windows"));
        assert_eq!(status_line(&serde_json::json!({ "state": "deferred", "available": B })), None);
        let o = owed(Some(&handed()), A, B).unwrap();
        assert_ne!(counted_as(&o), B);
        // Handed over to again, after a way back: none of the windows of before.
        let again = UpdateState { attempting: Some(Attempt { at: 2, ..handed().attempting.unwrap() }), ..handed() };
        assert_ne!(counted_as(&owed(Some(&again), A, B).unwrap()), counted_as(&o));
        // One that failed its watch is not said to serve its first minutes.
        let (gate, deferrals) = (Gate::Open, Deferrals::default());
        let failed = status_of(&Look { owed: &o, clean: false, failed: Some("its API exited 3 times"), auto: true, gate: &gate, deferrals: &deferrals, last: None, supto: "1", checked_at: "now" });
        assert_eq!(failed["reason"], "it failed (its API exited 3 times): the server goes back to the version before");
    }
}
