//! FR-20.138 (B53, its step 2): the switch by a handover on a double of the machine, each case by its row in the table of
//! failures of `docs/architecture/updates-without-a-gap.md`.

use super::*;
use by_handover::{Api, Off};

pub(super) const BEFORE: &str = "1.0.0";
pub(super) const NEW: &str = "1.0.1";

pub(super) fn serves(v: &str) -> Api {
    Api::Serves(v.into())
}
fn off(why: &str) -> Off {
    Off { why: why.into(), ..Default::default() }
}
/// The server of [`a_pair`], both gates open, its supervisor saying B54's word, whose API is as `api` says in turn.
pub(super) fn shop(root: &Root, api: &[Api]) -> Recorded {
    Recorded { says: says_the_word(), serves: api.to_vec(), handover_gate: vec![HandoverGate::Open], service: Some(BEFORE.into()), ..Recorded::on(root).gate_says(&[Ok(())]) }
}
pub(super) fn state(root: &Root) -> UpdateState {
    UpdateState::load(root).unwrap()
}
fn mark(root: &Root) -> Option<String> {
    state(root).attempting.map(|a| a.version)
}
/// The state as a run that ended between the mark and the pointer left it.
fn marked(root: &Root) {
    let preparing = Some(install::Preparing { version: NEW.into(), handover: true, ..Default::default() });
    let attempting = Some(Attempt { version: NEW.into(), from: BEFORE.into(), at: 1, by: "helper".into() });
    UpdateState { current: NEW.into(), attempting, preparing, ..runs(BEFORE) }.save(root).unwrap();
}
/// Nothing was stopped and nothing started: the shop sees no gap.
fn no_gap(w: &Recorded) {
    let asked = w.asked();
    assert!(!asked.iter().any(|a| a == "stop" || a == "restart"), "{asked:?}");
}
pub(super) fn turns_to(root: &Root, w: &Recorded) -> Turn {
    turn(root, w, &mut |_| panic!("no way back is watched")).unwrap()
}

#[test]
fn the_order_the_lock_let_go_for_the_standby_the_mark_the_handover_and_the_pointer() {
    let (_dir, root) = a_pair();
    let w = shop(&root, &[serves(NEW)]);
    assert_eq!(switch_to_offered(&root, NEW, &w).unwrap(), Switch::Made);
    let order = ["state: 1.0.0 runs", "handover-gate", "backup", "handover-gate", "stand-by 1.0.1", "handover-gate", "state: 1.0.1 watched, back to 1.0.0", "hand-over", "point-service 1.0.1", "state: 1.0.1 watched, back to 1.0.0"];
    assert_eq!(w.asked(), order);
    assert_eq!(w.asked_without_the_lock(), ["backup", "stand-by 1.0.1"], "a package installed meanwhile takes the lock (row 22)");
    assert_eq!((state(&root).current.as_str(), state(&root).last_known_good.as_str(), mark(&root).as_deref()), (NEW, BEFORE, Some(NEW)));
    // The next turn finds it as it is, stops nothing, and watches it.
    assert!(matches!(turns_to(&root, &w), Turn::Attempt(a) if a.version == NEW));
    no_gap(&w);
}

/// Row 8: what was at work is written down, and since when it runs; the version stays a handover's, however often. Row 5:
/// three tries that failed with nothing at work make it a restart's.
#[test]
fn a_handover_called_off_leaves_its_record_and_no_mark() {
    let (_dir, root) = a_pair();
    let now = install::now_secs();
    let backup = install::Held { what: "run".into(), name: "backup".into(), since: Some(now - 60) };
    for _ in 0..5 {
        let w = Recorded { handed: Some(Err(Off { held: vec![backup.clone()], ..off("a backup runs") })), ..shop(&root, &[serves(BEFORE)]) };
        let e = switch_to_offered(&root, NEW, &w).unwrap_err().to_string();
        assert!(e.ends_with("a backup runs"), "{e}");
        no_gap(&w);
        let p = prepared(&root).unwrap();
        assert_eq!((p.handover, p.tries, p.why.as_str(), &p.held[0]), (true, 0, "a backup runs", &backup));
        assert_eq!((state(&root).current.as_str(), mark(&root)), (BEFORE, None));
        assert!(state(&root).keep().contains(&NEW.to_string()), "tried again with no download");
    }
    for n in 1..=3 {
        let w = Recorded { stands: Err(off("it exited")), ..shop(&root, &[serves(BEFORE)]) };
        switch_to_offered(&root, NEW, &w).unwrap_err();
        assert!(!w.asked().iter().any(|a| a == "hand-over" || a.contains("watched")), "never marked");
        assert_eq!(prepared(&root).map(|p| (p.handover, p.tries)), Some((true, n)));
    }
    let w = Recorded { gate: vec![Err("a till is open".into())], ..shop(&root, &[serves(BEFORE)]) };
    assert_eq!(switch_to_offered(&root, NEW, &w).unwrap(), Switch::NotNow);
    assert_eq!(prepared(&root).map(|p| p.handover), Some(false));
}

/// Row 7: a step that is not marked, as the new API says standing by.
#[test]
fn a_standby_that_asks_for_a_restart_makes_the_version_one() {
    let (_dir, root) = a_pair();
    let w = Recorded { stands: Err(Off { restart: true, ..off("a step waits that is not marked") }), ..shop(&root, &[serves(BEFORE)]) };
    switch_to_offered(&root, NEW, &w).unwrap_err();
    assert_eq!(prepared(&root).map(|p| (p.handover, p.why)), Some((false, "a step waits that is not marked".into())));
}

/// Row 10: told to serve, it failed twice: never tried again.
#[test]
fn a_version_that_fails_twice_once_told_to_serve_is_on_the_failed_list() {
    let (_dir, root) = a_pair();
    for n in 1..=2 {
        assert!(!state(&root).has_failed(NEW), "{n}");
        let w = Recorded { handed: Some(Err(Off { failed_to_serve: true, ..off("it exited") })), ..shop(&root, &[Api::Starts(Some(BEFORE.into())), serves(BEFORE)]) };
        switch_to_offered(&root, NEW, &w).unwrap_err();
        no_gap(&w);
    }
    assert!(state(&root).has_failed(NEW) && prepared(&root).is_none() && mark(&root).is_none());
}

/// The gate's last question is of memory for a second API, which is there by now: it takes the room it asks for.
#[test]
fn the_last_gate_asks_for_no_memory_and_hears_a_till() {
    for (last, made) in [(HandoverGate::TooLittleMemory("too little".into()), Switch::Made), (HandoverGate::Closed("a fiscal command is in flight".into()), Switch::NotNow)] {
        let (_dir, root) = a_pair();
        let w = Recorded { handover_gate: vec![HandoverGate::Open, HandoverGate::Open, last], ..shop(&root, &[serves(NEW)]) };
        assert_eq!(switch_to_offered(&root, NEW, &w).unwrap(), made);
        assert_eq!((prepared(&root).map(|p| (p.handover, p.tries)), mark(&root).is_some()), (Some((true, 0)), made == Switch::Made));
        no_gap(&w);
    }
}

/// Row 68, and ruling 20: with no answer, or a wrong one, who serves decides; never while the handover is still at work.
#[test]
fn who_serves_decides_and_not_the_answer() {
    let between = || vec![Api::Between; 60];
    for (answer, then, made) in [(None, NEW, true), (Some(Err(off("lost"))), NEW, true), (None, BEFORE, false), (Some(Ok(())), BEFORE, false)] {
        let (_dir, root) = a_pair();
        let w = Recorded { handed: answer.clone(), ..shop(&root, &[between(), vec![Api::Starts(None), serves(then)]].concat()) };
        assert_eq!(switch_to_offered(&root, NEW, &w).is_ok(), made, "{answer:?}, then {then}");
        assert_eq!((mark(&root).is_some(), w.asked().iter().any(|a| a.starts_with("point-service"))), (made, made));
        assert_eq!(w.paused.get(), Duration::from_secs(61), "waited for");
        no_gap(&w);
    }
}

/// Row 68: neither is answered: a stop and a start, with the version before, and no mark.
#[test]
fn a_supervisor_that_says_nothing_is_stopped_and_started_as_the_version_before() {
    let (_dir, root) = a_pair();
    let w = Recorded { handed: None, ..shop(&root, &[Api::NoAnswer]) };
    switch_to_offered(&root, NEW, &w).unwrap_err();
    assert_eq!(w.asked()[8..], ["state: 1.0.0 runs", "quiet", "stop", "point-service 1.0.0", "restart"]);
    assert!(w.all_under_the_lock() || w.asked_without_the_lock() == ["backup", "stand-by 1.0.1"]);
}

/// Rows 16 and 52: a run that begins between the mark and the pointer.
#[test]
fn a_run_that_begins_between_the_mark_and_the_pointer_asks_who_serves() {
    // The new one: the pointer moves with nothing stopped, and it is watched.
    let (_dir, root) = a_pair();
    marked(&root);
    let w = shop(&root, &[Api::NoAnswer, Api::Starts(None), serves(NEW)]);
    assert!(matches!(turns_to(&root, &w), Turn::Attempt(a) if a.version == NEW));
    assert!(w.asked().contains(&"point-service 1.0.1".to_string()));
    no_gap(&w);

    // The one before: no mark, and nothing is moved.
    marked(&root);
    let w = shop(&root, &[Api::Starts(Some(BEFORE.into())), serves(BEFORE)]);
    assert!(matches!(turns_to(&root, &w), Turn::Nothing));
    assert_eq!((state(&root).current.as_str(), mark(&root), prepared(&root).map(|p| p.tries)), (BEFORE, None, Some(1)));
    assert!(!w.asked().iter().any(|a| a.starts_with("point-service")));
    no_gap(&w);

    // Nothing runs: no mark, and nobody starts what a person may have stopped.
    marked(&root);
    let w = Recorded { running: false, ..shop(&root, &[Api::NoAnswer]) };
    assert!(matches!(turns_to(&root, &w), Turn::Nothing));
    assert_eq!((state(&root).current.as_str(), mark(&root)), (BEFORE, None));
    no_gap(&w);

    // Ended after the pointer moved and before that was written down.
    marked(&root);
    let w = Recorded { service: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
    assert!(matches!(turns_to(&root, &w), Turn::Attempt(_)));
    assert!(prepared(&root).unwrap().switched && !w.asked().iter().any(|a| a.starts_with("point-service")));
    no_gap(&w);
}

/// Row 52: every 10 s for 60 s; then the version before, by a restart until the handover in reverse is built.
#[test]
fn a_pointer_that_cannot_be_moved_is_tried_for_a_minute_then_gone_back_from() {
    for (fails, made) in [(6, true), (7, false)] {
        let (_dir, root) = a_pair();
        let w = Recorded { fail_point: std::cell::Cell::new(fails), ..shop(&root, &[serves(NEW)]) };
        assert_eq!(switch_to_offered(&root, NEW, &w).is_ok(), made);
        assert_eq!((w.paused.get(), mark(&root).is_some(), w.service_version(&root).as_deref()), (Duration::from_secs(60), made, Some(if made { NEW } else { BEFORE })));
        assert_eq!(state(&root).current, if made { NEW } else { BEFORE });
        assert!(!state(&root).has_failed(NEW), "a fault of the machine");
        assert_eq!(w.asked().iter().any(|a| a == "stop"), !made);
    }
}

/// Another install during the standby: its state stands, and nothing is handed over to.
#[test]
fn a_state_changed_during_the_standby_is_left_as_it_is() {
    let (_dir, root) = a_pair();
    let decided = state(&root);
    runs(NEW).save(&root).unwrap();
    let w = shop(&root, &[serves(BEFORE)]);
    let lock = Lock::take(&root, Duration::from_secs(1)).unwrap();
    let plan = Plan::Attempt { from: BEFORE.into() };
    assert_eq!(by_handover::switch(&root, decided, &plan, NEW, &w, lock).unwrap(), Switch::Overtaken);
    assert_eq!(state(&root), runs(NEW));
    assert!(!w.asked().contains(&"hand-over".to_string()));
}

#[test]
fn the_supervisors_status_says_who_serves() {
    let s = |handover: serde_json::Value, version: Option<&str>, ok: bool| Api::read(Some(&serde_json::json!({ "homeVersion": BEFORE, "apiVersion": version, "api": { "ok": ok }, "handover": handover })));
    let at = |state: &str| serde_json::json!({ "state": state });
    assert_eq!((Api::read(None), s(at("done"), Some(NEW), true), s(serde_json::Value::Null, Some(BEFORE), true)), (Api::NoAnswer, serves(NEW), serves(BEFORE)));
    assert_eq!((s(at("calledOff"), Some(BEFORE), false), s(serde_json::Value::Null, None, false)), (Api::Starts(Some(BEFORE.into())), Api::Starts(None)));
    for state in ["begins", "pausing", "draining", "stopping", "serving", "switching"] {
        assert_eq!(s(at(state), Some(BEFORE), true), Api::Between, "{state}");
    }
    let said = |state: &str| by_handover::stands(&serde_json::json!({ "version": NEW, "state": state, "fault": "restart", "reason": "why" }), NEW);
    assert_eq!((said("starting"), said("steps"), said("proven")), (None, None, Some(Ok(()))));
    assert_eq!(said("ended"), Some(Err(Off { restart: true, ..off("why") })));
}

/// Row 80: watched by its API's exits past the clean minutes and the deadline, and never confirmed under the supervisor of
/// the version before; confirmed once the whole of it has run clean.
#[test]
fn a_version_handed_over_to_is_watched_on_and_never_confirmed_under_the_supervisor_before() {
    let t = Tuning::default();
    let h = |handed_over, secs, exits: u32| Some(Health { uptime_secs: secs, api_serving_secs: Some(secs), version: Some(NEW.into()), handed_over, api: Some(ApiCounts { exits, exit_secs_ago: vec![1; exits as usize], not_serving_secs: None, stop_asked: None, judged: None }) });
    let days = 3 * 86_400;
    let clean = || {
        let mut w = Watch::new(NEW);
        for at in [1, 400, 1300, days] {
            assert_eq!(w.step(at, up(7), h(true, at, 0), &t), Verdict::Wait, "at {at}");
        }
        w
    };
    assert!(matches!(clean().step(days + 1, up(7), h(true, 5, 3), &t), Verdict::Failed(_)), "row 80");
    let mut w = clean();
    assert_eq!(w.step(days + 5, up(8), h(false, 5, 0), &t), Verdict::Wait, "the whole of it runs, with a deadline of its own");
    assert_eq!(w.step(days + 400, up(8), h(false, 400, 0), &t), Verdict::Confirmed);
    // Row 12: nothing clean by twenty minutes.
    let mut w = Watch::new(NEW);
    assert_eq!((1..).find(|at| w.step(*at, up(7), h(true, 20, 0), &t) != Verdict::Wait), Some(1200));
}

/// The supervisor of the version before, whose API is the new one's: nothing restarted since the handover.
pub(super) fn handed_over() -> serde_json::Value {
    serde_json::json!({ "homeVersion": BEFORE, "apiVersion": NEW, crate::updates::RESTART_THAT_FOLLOWS: true })
}
/// The new version is handed over to, named by the service, and watched.
pub(super) fn watched(root: &Root) -> Attempt {
    marked(root);
    let mut s = state(root);
    s.preparing.as_mut().unwrap().switched = true;
    s.save(root).unwrap();
    s.attempting.unwrap()
}

/// Rows 11, 12 and 80: the way back of the watch's verdict is the handover in reverse, the failure recorded first.
#[test]
fn a_version_handed_over_to_that_failed_is_handed_back_from_with_nothing_stopped() {
    let (_dir, root) = a_pair();
    let attempt = watched(&root);
    let w = Recorded { says: handed_over(), service: Some(NEW.into()), answers: Some(BEFORE.into()), ..shop(&root, &[Api::Between, Api::Starts(Some(BEFORE.into()))]) };
    let (next, ensured) = go_back(&root, &state(&root), &attempt, "its API exited 3 times", &w).unwrap();
    assert_eq!(w.asked(), ["state: 1.0.0 runs", "stand-by 1.0.0", "hand-over", "point-service 1.0.0", "point-helper 1.0.0"]);
    assert_eq!((next.current.as_str(), next.has_failed(NEW), ensured), (BEFORE, true, Ensured::Serves { started: false }));
    assert_eq!(state(&root), next);
}

/// Else it is the way back as built: after 60 s of tries that something at work held, at once for any other failure, and
/// under any other supervisor than the version before's own.
#[test]
fn a_handover_in_reverse_that_is_not_made_is_followed_by_the_restart() {
    let busy = Off { held: vec![install::Held { what: "fiscal".into(), name: "fiscal".into(), since: None }], ..off("a receipt prints") };
    let own = serde_json::json!({ "homeVersion": NEW, "apiVersion": NEW });
    for (says, stands, handed, tries, waited) in [
        (handed_over(), Ok(()), Some(Err(busy)), 7, 60),
        (handed_over(), Ok(()), Some(Err(off("it exited"))), 1, 0),
        (handed_over(), Ok(()), None, 1, 0),
        (handed_over(), Err(off("too little memory")), None, 1, 0),
        (own, Ok(()), Some(Ok(())), 0, 0),
        (serde_json::Value::Null, Ok(()), Some(Ok(())), 0, 0),
    ] {
        let (_dir, root) = a_pair();
        let attempt = watched(&root);
        let w = Recorded { says, stands, handed, service: Some(NEW.into()), ..shop(&root, &[Api::Starts(Some(NEW.into()))]) };
        let (_, ensured) = go_back(&root, &state(&root), &attempt, "it failed", &w).unwrap();
        let asked = w.asked();
        assert_eq!((asked.iter().filter(|a| a.starts_with("stand-by")).count(), w.paused.get().as_secs()), (tries, waited), "{asked:?}");
        assert_eq!(asked[asked.len() - 5..], ["quiet", "stop", "point-service 1.0.0", "point-helper 1.0.0", "restart"]);
        assert_eq!(ensured, Ensured::Serves { started: true });
    }
}

/// Handed back, and the pointer does not move: nothing is restarted for it, and a later run moves it with no stop.
#[test]
fn a_pointer_that_does_not_move_after_the_way_back_is_moved_by_a_later_run() {
    let (_dir, root) = a_pair();
    let attempt = watched(&root);
    let w = Recorded { says: handed_over(), service: Some(NEW.into()), answers: Some(BEFORE.into()), fail_point: std::cell::Cell::new(7), ..shop(&root, &[serves(BEFORE)]) };
    go_back(&root, &state(&root), &attempt, "it failed", &w).unwrap();
    assert!(state(&root).serving.is_some_and(|f| f.pointing.is_some()));
    no_gap(&w);
}

/// A run ended after the way back was made and before its pointer: the state's version serves, so nothing is stopped.
#[test]
fn a_run_that_ended_before_the_way_backs_pointer_moves_it_with_nothing_stopped() {
    let (_dir, root) = a_pair();
    install::rolled_back(&{ watched(&root); state(&root) }, &state(&root).attempting.unwrap(), "it failed").save(&root).unwrap();
    let w = Recorded { service: Some(NEW.into()), answers: Some(BEFORE.into()), says: serde_json::json!({ "homeVersion": BEFORE, "apiVersion": BEFORE }), ..shop(&root, &[serves(BEFORE)]) };
    turn(&root, &w, &mut |v| assert_eq!(v, BEFORE)).unwrap();
    assert_eq!(w.service_version(&root).as_deref(), Some(BEFORE));
    no_gap(&w);
}

/// Row 52: the pointer cannot be moved after the handover: handed back, and the version is tried again at a later chance.
#[test]
fn a_pointer_that_cannot_be_moved_is_handed_back_from() {
    let (_dir, root) = a_pair();
    let w = Recorded { says: handed_over(), answers: Some(BEFORE.into()), fail_point: std::cell::Cell::new(7), ..shop(&root, &[serves(NEW), serves(BEFORE)]) };
    marked(&root);
    by_handover::settle_the_mark(&root, &state(&root), None, &w).unwrap_err();
    assert_eq!((mark(&root), state(&root).has_failed(NEW), prepared(&root).map(|p| p.handover)), (None, false, Some(true)));
    assert_eq!(w.asked()[8..], ["state: 1.0.0 runs", "stand-by 1.0.0", "hand-over", "point-service 1.0.0"]);
    no_gap(&w);
}

/// Past its clean minutes a run leaves the version to a supervisor that judges it, which wakes no run until it failed; the
/// run it wakes then takes its word.
#[test]
fn a_version_that_ran_clean_is_left_to_the_supervisor_until_it_fails() {
    let t = Tuning::default();
    let h = |handed_over, secs, judged: Option<Judged>| {
        Some(Health { uptime_secs: 9000, api_serving_secs: Some(secs), version: Some(NEW.into()), handed_over, api: Some(ApiCounts { exits: 0, exit_secs_ago: vec![], not_serving_secs: None, stop_asked: None, judged }) })
    };
    let mut w = Watch::new(NEW);
    assert_eq!(w.step(1, up(7), h(true, 1, Some(Judged::Watches)), &t), Verdict::Wait);
    assert_eq!(w.step(300, up(7), h(true, 300, Some(Judged::Clean)), &t), Verdict::LeftToTheSupervisor);
    assert_eq!(Watch::new(NEW).step(0, up(7), h(true, 9000, None), &t), Verdict::Wait, "one that does not judge");
    assert_eq!(Watch::new(NEW).step(0, up(7), h(true, 5, Some(Judged::Failed("its API exited 3 times".into()))), &t), Verdict::Failed("its API exited 3 times".into()));
    // Its own supervisor runs: the watch as built, whatever is said.
    assert_eq!(Watch::new(NEW).step(0, up(7), h(false, 9000, Some(Judged::Failed("of another".into()))), &t), Verdict::Confirmed);

    let (_dir, root) = a_pair();
    watched(&root);
    let s = state(&root);
    let left = |s: &UpdateState, alone| crate::updates::left_to_the_supervisor(Some(s), NEW, alone);
    assert!(left(&s, true) && !left(&s, false), "woken until it is clean, and once it failed");
    assert!(!crate::updates::left_to_the_supervisor(Some(&s), BEFORE, true) && !crate::updates::left_to_the_supervisor(None, NEW, true));
    let not_named = UpdateState { preparing: s.preparing.clone().map(|p| install::Preparing { switched: false, ..p }), ..s.clone() };
    assert!(!left(&not_named, true), "the pointer is a run's to move");
    assert!(!left(&UpdateState { serving: Some(Default::default()), ..s }, true));
}

/// Row 60: the record of what held a window's last try, and from when on it is passed over: in the next window, in each of
/// its tries, and never in its own.
#[test]
fn what_held_a_window_is_passed_over_in_the_next() {
    let (_dir, root) = a_pair();
    let run = install::Held { what: "run".into(), name: "backup".into(), since: Some(1) };
    let a_try = |day: &str, off: Off| {
        let says = serde_json::json!({ "homeVersion": BEFORE, "updateWindow": day, crate::updates::RESTART_THAT_FOLLOWS: true });
        switch_to_offered(&root, NEW, &Recorded { says, handed: Some(Err(off)), ..shop(&root, &[serves(BEFORE)]) }).unwrap_err();
        prepared(&root).unwrap()
    };
    let held = || Off { held: vec![run.clone()], ..off("a backup runs") };
    let now = install::now_secs();
    for _ in 0..2 {
        let p = a_try("2027-01-15", held());
        assert!(p.held_in == "2027-01-15" && p.held_at.is_some_and(|at| at >= now) && p.passes.is_none());
    }
    // One that failed otherwise keeps the record.
    let p = a_try("2027-01-15", off("it exited"));
    let at = p.held_at;
    assert!(at.is_some() && p.held.is_empty());
    for _ in 0..2 {
        let p = a_try("2027-01-16", held());
        assert_eq!((p.passes, p.held_in.as_str()), (at, "2027-01-16"));
    }
}

/// FR-20.140 (the review's P9): the machine's clock is set back an hour a minute after the handover, and the API's own
/// `uptimeSecs` with it. The supervisor's word and its clock decide, for a good version and for a bad one.
#[test]
fn the_supervisors_word_is_taken_whatever_the_apis_clock_says() {
    let status = |uptime: i64, watch: serde_json::Value| health_from(&serde_json::json!({ "uptimeSecs": 9000, "homeVersion": BEFORE, "apiVersion": NEW, "api": { "ok": true, "uptimeSecs": uptime }, "apiWatch": watch }));
    let ends = |bad: bool| {
        let mut sup = crate::supervisor::ApiWatch::new();
        sup.handed_over(0, true);
        let mut w = Watch::new(NEW);
        (1..=1300u64).find_map(|at| {
            sup.looked(at, !bad || at % 4 != 0);
            sup.judge(at);
            let v = w.step(at, up(7), status(if at < 60 { at as i64 } else { at as i64 - 3600 }, sup.json(at)), &T);
            (v != Verdict::Wait).then_some((at, v))
        })
    };
    assert_eq!(ends(false), Some((300, Verdict::LeftToTheSupervisor)));
    assert!(matches!(ends(true), Some((1200, Verdict::Failed(why))) if why.contains("cleanly")));
    // An API that says it has served for a day is not clean by its own word, nor does this watch's own deadline fail it.
    let watches = || status(86_400, serde_json::json!({ "exits": 0, "exitSecsAgo": [], "notServingSecs": 500, "underWatch": true, "failed": null }));
    let mut w = Watch::new(NEW);
    assert_eq!([1, 1300, 5000].map(|at| w.step(at, up(7), watches(), &T)), [Verdict::Wait, Verdict::Wait, Verdict::Wait]);
    // Its supervisor says nothing any more: twenty minutes from then, whatever this clock did before.
    assert_eq!((9000..).find(|at| w.step(*at, up(7), None, &T) != Verdict::Wait), Some(10_200));
    assert_eq!(w.step(10_201, up(7), watches(), &T), Verdict::Wait);
}

/// FR-20.140 (the review's P3): the version before serves after a handover not made, and the state cannot be written. Nothing
/// is stopped and no gate is needed: the run ends with the mark standing, the supervisor wakes another, and that one settles it.
#[test]
fn a_mark_that_cannot_be_taken_back_ends_the_run_with_nothing_stopped() {
    let (_dir, root) = a_pair();
    marked(&root);
    let mut tmp = root.state_file().into_os_string();
    tmp.push(".tmp");
    let tmp = std::path::PathBuf::from(tmp);
    std::fs::create_dir(&tmp).unwrap();
    std::fs::write(tmp.join("x"), "").unwrap();
    for api in [BEFORE, NEW] {
        let w = shop(&root, &[serves(api)]);
        let e = turn(&root, &w, &mut |_| panic!("no way back is watched")).unwrap_err().to_string();
        assert!(e.contains("could not be settled"), "{e}");
        assert!(!w.asked().iter().any(|a| ["quiet", "stop", "restart", "point-service 1.0.0"].contains(&a.as_str())), "{:?}", w.asked());
        assert_eq!((mark(&root).as_deref(), w.gates_asked.get()), (Some(NEW), 0));
    }
    let due = |running, since| crate::updates::handover_wake_due(Some(&state(&root)), running, &|| panic!("the mark alone says it"), since);
    assert!(due(BEFORE, None) && !due(BEFORE, Some(Duration::from_secs(59))) && due(BEFORE, Some(Duration::from_secs(60))));
    assert!(!due(NEW, None), "that one is the attempt's own wake");

    std::fs::remove_file(tmp.join("x")).unwrap();
    std::fs::remove_dir(&tmp).unwrap();
    let w = shop(&root, &[serves(BEFORE)]);
    assert!(matches!(turns_to(&root, &w), Turn::Nothing));
    assert_eq!((state(&root).current.as_str(), mark(&root)), (BEFORE, None));
    no_gap(&w);
    assert!(!crate::updates::handover_wake_due(Some(&state(&root)), BEFORE, &|| Some(BEFORE.into()), None));
}

/// FR-20.140 (row 21, the review's P5): the run ends after the way back's handover and before its pointer. The supervisor wakes
/// another, or the next start of the machine would start the version that failed.
#[test]
fn a_way_back_whose_pointer_was_not_moved_wakes_a_run() {
    let (_dir, root) = a_pair();
    let attempt = watched(&root);
    let failed = install::rolled_back(&state(&root), &attempt, "it failed");
    let p = install::Preparing { version: NEW.into(), handover: true, ..Default::default() };
    let left = UpdateState { preparing: Some(p), ..runs(BEFORE) };
    let due = |s: &UpdateState, running, names: Option<&str>, since| crate::updates::handover_wake_due(Some(s), running, &|| names.map(str::to_string), since);
    for s in [&failed, &left] {
        assert!(due(s, BEFORE, Some(NEW), None) && due(s, BEFORE, Some(NEW), Some(Duration::from_secs(60))));
        assert!(!due(s, BEFORE, Some(NEW), Some(Duration::from_secs(59))) && !due(s, BEFORE, Some(BEFORE), None) && !due(s, BEFORE, None, None));
        // One that nobody went back from is another install's to answer for.
        assert!(!due(s, BEFORE, Some("3.0.0"), None));
    }
    let faulty = UpdateState { serving: Some(install::ServingFault { pointing: Some(Default::default()), ..Default::default() }), ..failed };
    assert!(!due(&faulty, BEFORE, Some(NEW), None), "a pointing that failed has a wait of its own");
    // Nothing was gone back from: the service is not even asked what it names.
    assert!(!crate::updates::handover_wake_due(Some(&runs(BEFORE)), BEFORE, &|| panic!("asked"), None));
    assert!(!crate::updates::handover_wake_due(None, BEFORE, &|| panic!("asked"), None));
}

/// FR-20.140 (the review's P6): a version that served, or may have, and was gone back from through no fault of its own has its
/// steps applied again at its next start, by a handover or by a restart: the version before has written since.
#[test]
fn a_version_that_served_and_was_left_has_its_steps_applied_again() {
    let told = |root: &Root, v: &str| crate::migration_hold::decide(&Ok(state(root)), v).failed;
    let none = Vec::<String>::new();
    // It served, and its pointer did not move.
    let (_dir, root) = a_pair();
    marked(&root);
    let w = Recorded { says: handed_over(), answers: Some(BEFORE.into()), fail_point: std::cell::Cell::new(7), ..shop(&root, &[serves(NEW), serves(BEFORE)]) };
    by_handover::settle_the_mark(&root, &state(&root), None, &w).unwrap_err();
    assert!(!state(&root).has_failed(NEW));
    assert_eq!((told(&root, NEW), told(&root, "3.0.0")), (vec![NEW.to_string()], vec![NEW.to_string()]), "a later release knows its steps too");
    // By a restart it is told until it is confirmed.
    let (plan, before) = (Plan::Attempt { from: BEFORE.into() }, state(&root));
    let restarted = install::apply(&before, NEW, &plan, "helper");
    restarted.save(&root).unwrap();
    assert_eq!(told(&root, NEW), [NEW]);
    install::confirmed(&restarted, restarted.attempting.as_ref().unwrap()).save(&root).unwrap();
    assert_eq!(told(&root, NEW), none);
    // By a handover, until the service names it.
    before.save(&root).unwrap();
    assert_eq!(switch_to_offered(&root, NEW, &shop(&root, &[serves(NEW)])).unwrap(), Switch::Made);
    assert_eq!(told(&root, NEW), none);

    // Whether it may have served: not known after a power cut or with no answer, nor once it was told to; never when the
    // supervisor says that it was not.
    let told_to = Off { failed_to_serve: true, ..off("it exited") };
    for (answer, again) in [(None, true), (Some(Err(told_to)), true), (Some(Err(off("a backup runs"))), false)] {
        let (_dir, root) = a_pair();
        let w = Recorded { handed: answer.clone(), ..shop(&root, &[serves(BEFORE)]) };
        switch_to_offered(&root, NEW, &w).unwrap_err();
        assert_eq!(told(&root, NEW), if again { vec![NEW.to_string()] } else { vec![] }, "{answer:?}");
    }
    let (_dir, root) = a_pair();
    switch_to_offered(&root, NEW, &Recorded { stands: Err(off("it exited")), ..shop(&root, &[serves(BEFORE)]) }).unwrap_err();
    assert_eq!(told(&root, NEW), none, "it only stood by");
    let text = std::fs::read_to_string(root.state_file()).unwrap();
    assert!(!text.contains("servedAndLeft"), "{text}");
}

/// FR-20.140 (row 16, the review's P7): after a power cut in a handover the database opens for longer than three minutes. Its own
/// supervisor answers and will start its own API: nothing is stopped. One of another version, or a handover without an end, is.
#[test]
fn a_start_that_takes_longer_than_three_minutes_is_not_begun_again() {
    let opens = || vec![Api::Starts(None); 240];
    let another = serde_json::json!({ "homeVersion": NEW, crate::updates::RESTART_THAT_FOLLOWS: true });
    let hangs = || vec![Api::Between; LONGEST_STOP_SECS as usize + 1];
    for (says, looks, stops) in [(says_the_word(), opens(), false), (another, opens(), true), (serde_json::Value::Null, opens(), true), (says_the_word(), hangs(), true)] {
        let (_dir, root) = a_pair();
        marked(&root);
        let w = Recorded { says, gate: vec![Err("a till is open".into())], ..shop(&root, &looks) };
        by_handover::settle_the_mark(&root, &state(&root), None, &w).unwrap_err();
        assert_eq!((state(&root).current.as_str(), mark(&root)), (BEFORE, None));
        assert_eq!(w.asked().iter().any(|a| a == "stop"), stops, "{:?}", w.asked());
    }
}

/// FR-20.140 (the second review's point 4): the supervisor's word, lost in the last look before the machine slept an hour and in
/// the first after it, fails no version. One that says nothing for twenty minutes awake is failed all the same.
#[test]
fn a_word_lost_on_both_sides_of_a_sleep_fails_no_version() {
    let watches = || Some(Health { uptime_secs: 9000, api_serving_secs: Some(5), version: Some(NEW.into()), handed_over: true, api: Some(ApiCounts { exits: 0, exit_secs_ago: vec![], not_serving_secs: None, stop_asked: None, judged: Some(Judged::Watches) }) });
    let slept = |running: bool| {
        let mut w = Watch::new(NEW);
        for at in 1..=120 {
            w.step(at, up(7), watches(), &T);
        }
        w.step(121, up(7), None, &T);
        let seen = if running { up(7) } else { Observed::default() };
        assert_eq!(w.step(3722, seen, None, &T), Verdict::Wait);
        w
    };
    slept(false);
    let mut w = slept(true);
    assert_eq!(w.step(3723, up(7), watches(), &T), Verdict::Wait);
    let mut w = slept(true);
    // From the last word on, the hour as 15 s of it.
    let failed = (3723..6000).find(|at| w.step(*at, up(7), None, &T) != Verdict::Wait);
    assert_eq!(failed, Some(121 + 1200 + 3601 - 15));
    // The service's own supervisor: the machine's clock, as it was.
    let mut w = Watch::new(NEW);
    w.step(1, up(7), Some(Health { handed_over: false, ..watches().unwrap() }), &T);
    assert!(matches!(w.step(3700, up(7), None, &T), Verdict::Failed(_)));
}

pub(super) type Said = Result<Option<Marked>>;

/// Row 56: a person asks at the server while the version handed over to is watched, with `says` as the supervisor's status.
pub(super) fn asks_back(root: &Root, w: &Recorded, by_restart: bool, quiet: Quiet) -> (Said, String) {
    let (mut words, mut waited) = (String::new(), false);
    let mut yes = |text: &str| {
        words = text.into();
        true
    };
    let mut wait = || {
        waited = true;
        quiet
    };
    let asked = BackAsked { by: "person:goran", reason: "a wrong total", now: 65, yes: &mut yes, wait: &mut wait, patience: Duration::ZERO, restarts: true, ask: None };
    let state = state(root);
    let said = if by_restart { back_over_with(root, w, asked, &state, handed_back_from(&state, w).unwrap(), true) } else { back_with(root, w, asked) };
    assert_eq!(waited, by_restart, "a handover's own drain waits");
    (said, words)
}

/// Row 56: a person's way back inside the watch of a handover is the handover in reverse, by the helper, with nothing stopped.
#[test]
fn a_person_goes_back_from_a_version_handed_over_to_with_nothing_stopped() {
    let (_dir, root) = a_pair();
    let attempt = watched(&root);
    let w = Recorded { says: handed_over(), service: Some(NEW.into()), answers: Some(BEFORE.into()), ..shop(&root, &[serves(NEW), serves(BEFORE)]) };
    // A run of the helper that watches does not keep the person out.
    let _watches = Lock::helper_run(&root).unwrap();
    let (said, words) = asks_back(&root, &w, false, Quiet::Idle);
    assert!(said.unwrap().unwrap().0.starts_with("Going back from 1.0.1 to 1.0.0: marked."));
    assert!(words.contains("by a handover: nothing is stopped") && words.contains("not confirmed yet") && !words.contains("restart"), "{words}");
    let s = state(&root);
    assert!(s.went_back_from(NEW) && s.has_failed(NEW), "what the supervisor and the version before read");
    assert_eq!((s.going_back.as_ref().unwrap().over.as_ref(), s.back_to().is_err()), (Some(&attempt), true));
    assert_eq!(back_ended(&s, s.going_back.as_ref().unwrap()), None);

    assert_eq!(turns_to(&root, &w), Turn::Done);
    let made = state(&root);
    assert_eq!((made.current.as_str(), made.last_known_good.as_str(), mark(&root), made.going_back.is_none(), made.ways_back), (BEFORE, BEFORE, None, true, 1));
    assert!(made.has_failed(NEW) && made.failed.iter().any(|f| f.reason.contains("person:goran: a wrong total")));
    assert_eq!(w.service_version(&root).as_deref(), Some(BEFORE));
    no_gap(&w);
    assert!(back_ended(&made, s.going_back.as_ref().unwrap()).unwrap().contains("nothing was stopped"));
}

/// Row 56: what is at work holds it for a minute of tries; the version serves on and is watched as before, the person is told
/// what held it, and a restart is made only on a yes that was told of its gap.
#[test]
fn a_persons_way_back_that_is_held_is_taken_back_and_a_restart_is_asked_for() {
    let (_dir, root) = a_pair();
    let attempt = watched(&root);
    let before = state(&root);
    let held = Off { held: vec![install::Held { what: "run".into(), name: "backup".into(), since: Some(1) }], ..off("a backup runs") };
    let w = Recorded { says: handed_over(), service: Some(NEW.into()), handed: Some(Err(held)), ..shop(&root, &[serves(NEW)]) };
    asks_back(&root, &w, false, Quiet::Idle).0.unwrap();
    let asked = state(&root).going_back.unwrap();
    assert_eq!(turns_to(&root, &w), Turn::Attempt(attempt.clone()), "watched on");
    assert_eq!(w.paused.get(), Duration::from_secs(60));
    let s = state(&root);
    let not = s.back_not_made.clone().unwrap();
    assert_eq!(UpdateState { back_not_made: None, ..s.clone() }, before, "as before the ask");
    assert_eq!((not.asked_at, not.to.as_str()), (65, BEFORE));
    let word = not_made_word(&not, NEW);
    assert!(word.contains("a scheduled run is at work (backup)") && word.contains("Nothing was stopped, and 1.0.1 serves on"), "{word}");
    assert!(back_line(&root, &s, &w).contains("a scheduled run is at work (backup)") && back_ended(&s, &asked).unwrap().contains("not made"));
    no_gap(&w);

    // A receipt that prints for the whole minute: nothing changed.
    let (said, words) = asks_back(&root, &w, true, Quiet::GaveUp { fiscal: 1, tasks: 0 });
    assert!(said.unwrap_err().to_string().contains("nothing was changed") && state(&root) == s);
    assert!(words.contains("the server is away for that restart") && words.contains("returns to 1.0.1 by itself, once"), "{words}");
    let w = Recorded { says: handed_over(), service: Some(NEW.into()), answers: Some(BEFORE.into()), ..shop(&root, &[serves(NEW)]) };
    asks_back(&root, &w, true, Quiet::Idle).0.unwrap();
    let asked = state(&root).going_back.unwrap();
    assert_eq!((mark(&root), state(&root).has_failed(NEW), state(&root).ways_back, asked.by_handover(), asked.over.as_ref()), (None, true, 1, false, Some(&attempt)));
    assert_eq!(turns_to(&root, &w), Turn::Back(asked.clone()), "watched, as any person's way back by a restart");
    let calls = w.asked();
    assert!(calls.iter().any(|a| a == "stop") && !calls.iter().any(|a| a.starts_with("stand-by")), "{calls:?}");
    // It runs: the version before is the known good one, and the version left is not installed again.
    assert_eq!(back_watch(&root, &asked, &w, &mut |_| Verdict::Confirmed, &|| 80).unwrap(), BackEnd::Made);
    let s = state(&root);
    assert_eq!((s.current.as_str(), s.last_known_good.as_str(), mark(&root), s.going_back.is_none(), s.has_failed(NEW)), (BEFORE, BEFORE, None, true, true));
    assert!(back_ended(&s, &asked).unwrap().contains("The way back is made"));
}

/// Row 65: the version before was proven beside the one that serves, and does not run after the restart: the helper returns to
/// the version left by itself, once. What comes of that return: `by_handover_return.rs`.
#[test]
fn a_restart_onto_a_version_before_that_does_not_run_returns_once() {
    let (_dir, root) = a_pair();
    watched(&root);
    let w = Recorded { says: handed_over(), service: Some(NEW.into()), answers: Some(BEFORE.into()), ..shop(&root, &[serves(NEW)]) };
    asks_back(&root, &w, true, Quiet::Idle).0.unwrap();
    let asked = state(&root).going_back.unwrap();
    turns_to(&root, &w);
    // The run is stopped inside the return's own watch.
    let mut fails = |v: &str| if v == BEFORE { Verdict::Failed("its API exited 3 times within 10 minutes".into()) } else { Verdict::Wait };
    assert_eq!(back_watch(&root, &asked, &w, &mut fails, &|| 80).unwrap(), BackEnd::Returned(Verdict::Wait));
    let s = state(&root);
    assert_eq!((s.current.as_str(), s.last_known_good.as_str(), mark(&root), s.has_failed(NEW), s.going_back.is_none()), (NEW, BEFORE, None, false, true));
    assert_eq!(w.service_version(&root).as_deref(), Some(NEW));
    assert_eq!(root.installed().len(), 2, "both stay on disk");
    // What the version before wrote is read in the version left's meaning, and its contract steps are held still.
    let d = crate::migration_hold::decide(&Ok(s.clone()), NEW);
    assert!(d.hold && d.failed == [NEW], "{d:?}");
    assert!(back_ended(&s, &asked).unwrap().starts_with("WAY BACK FAILED"));

    // The next run goes on with it, with nothing stopped, and nobody goes back meanwhile.
    let w = Recorded { says: serde_json::json!({ "homeVersion": NEW, "apiVersion": NEW }), service: Some(NEW.into()), answers: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
    assert!(matches!(turns_to(&root, &w), Turn::Return(r, false) if r.version == NEW));
    no_gap(&w);
    assert!(s.watched_after_a_handover().is_none() && handed_back_from(&s, &w).is_none() && s.back_to().is_err());
}

/// Row 56: a run that ended between the handover and its record; and the restart that follows, after which nothing is handed back.
#[test]
fn a_persons_way_back_is_settled_by_who_serves() {
    let marked = || {
        let (dir, root) = a_pair();
        let attempt = watched(&root);
        let w = Recorded { says: handed_over(), service: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
        asks_back(&root, &w, false, Quiet::Idle).0.unwrap();
        (dir, root, attempt)
    };
    let (_dir, root, _) = marked();
    let says = serde_json::json!({ "homeVersion": BEFORE, "apiVersion": BEFORE });
    let w = Recorded { says, service: Some(NEW.into()), answers: Some(BEFORE.into()), ..shop(&root, &[serves(BEFORE)]) };
    assert_eq!(turns_to(&root, &w), Turn::Done);
    assert_eq!((mark(&root), w.service_version(&root).as_deref()), (None, Some(BEFORE)));
    assert!(!w.asked().iter().any(|a| a.starts_with("stand-by")));
    no_gap(&w);

    let (_dir, root, attempt) = marked();
    let whole = || serde_json::json!({ "homeVersion": NEW, "apiVersion": NEW });
    let w = Recorded { says: whole(), service: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
    assert_eq!(turns_to(&root, &w), Turn::Attempt(attempt));
    assert!(state(&root).back_not_made.is_some_and(|n| n.why.contains("not 1.0.0's own")));
    no_gap(&w);
    // And asked then: as built, once it is confirmed.
    let mut no = |_: &str| -> bool { panic!("nothing is asked") };
    let mut wait = || Quiet::Idle;
    let asked = BackAsked { by: "x", reason: "x", now: 70, yes: &mut no, wait: &mut wait, patience: Duration::ZERO, restarts: true, ask: None };
    assert!(back_with(&root, &w, asked).unwrap_err().to_string().contains("asked once it is confirmed"));
    // The watch of a run ends for the mark, with no verdict.
    assert_eq!(watch_until(&Tuning { down_secs: 0, ..T }, NEW, 0, &|| true), Verdict::Wait);
}

/// Row 25: refused inside the watch too, where the release says that the version before cannot read what it writes.
#[test]
fn a_persons_way_back_by_a_handover_is_refused_by_the_releases_own_line() {
    let (_dir, root) = a_pair();
    watched(&root);
    line(&root, NEW, "readsBack", NEW.into());
    let w = Recorded { says: handed_over(), service: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
    let before = state(&root);
    let mut no = |_: &str| -> bool { panic!("nothing is asked") };
    let mut wait = || Quiet::Idle;
    let asked = BackAsked { by: "x", reason: "x", now: 70, yes: &mut no, wait: &mut wait, patience: Duration::ZERO, restarts: true, ask: None };
    assert!(back_with(&root, &w, asked).unwrap_err().to_string().starts_with("not gone back: "));
    assert!(state(&root) == before && back_line(&root, &before, &w).starts_with("refused: "));
}

/// What a try of a person's way back ended with, and whether a restart is then offered: each reason a handover in reverse is not
/// made for (`handover.rs`, `standby.rs`, `by_handover.rs#back`), as the supervisor says it.
#[test]
fn a_restart_is_offered_only_over_what_was_at_work_and_onto_a_version_that_was_proven() {
    let says = |what: &str| Off { held: vec![install::Held { what: what.into(), name: "x".into(), since: None }], ..off("something was still at work") };
    let told = |why: &str| Off { failed_to_serve: true, ..off(why) };
    let of_restart = |why: &str| Off { restart: true, ..off(why) };
    // The standby's answer, the handover's, and the version whose supervisor runs.
    let stands = |off: Off| (Err(off), None, BEFORE);
    let handed = |off: Option<Off>| (Ok(()), off.map(Err), BEFORE);
    let cases = [
        // At work, beside a version before that was proven a moment ago.
        (handed(Some(says("fiscal"))), true),
        (handed(Some(says("request"))), true),
        (handed(Some(says("run"))), true),
        (handed(Some(says("task"))), true),
        (handed(Some(says("answer"))), true),
        (handed(Some(says("audit"))), true),
        (handed(Some(says("event"))), true),
        (handed(Some(says("timer"))), true),
        (handed(Some(says("control"))), true),
        // At work too, and not a restart's to wait for, or not known here.
        (handed(Some(says("move"))), false),
        (handed(Some(says("migrations"))), false),
        (handed(Some(says("something new"))), false),
        (handed(Some(Off { held: [says("run").held, says("something new").held].concat(), ..off("two") })), false),
        // The version before did not start, or was never proven.
        (stands(off("it could not be started: The system cannot find the file specified.")), false),
        (stands(off("it exited with 1")), false),
        (stands(off("it was not proven within 180 s: its database does not answer")), false),
        (stands(of_restart("its marked migration steps still ran when their time ended")), false),
        (stands(off("the supervisor gave no answer to the ask for a standby")), false),
        (stands(off("the update helper was stopped")), false),
        // Before it was started: something is at work, and the version before is not proven.
        (stands(says("move")), false),
        (stands(says("run")), false),
        // Told to serve, and it did not.
        (handed(Some(told("told to serve, version 1.0.0 exited with 1"))), false),
        (handed(Some(told("version 1.0.0 did not say that it serves within 30 s"))), false),
        (handed(Some(Off { failed_to_serve: true, ..says("run") })), false),
        (handed(Some(off("version 1.0.0 has exited"))), false),
        (handed(Some(of_restart("the API that runs cannot say whether a move is in work"))), false),
        (handed(Some(off("the update state does not mark an attempt at version 1.0.0"))), false),
        // No answer, and a supervisor of the version left.
        (handed(None), false),
        ((Ok(()), None, NEW), false),
    ];
    for (n, ((stands, handed, home), offered)) in cases.into_iter().enumerate() {
        let (_dir, root) = a_pair();
        watched(&root);
        let mut says = handed_over();
        says["homeVersion"] = home.into();
        let w = Recorded { says, stands, handed, service: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
        let ask = Recorded { says: handed_over(), service: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
        asks_back(&root, &ask, false, Quiet::Idle).0.unwrap();
        turns_to(&root, &w);
        let s = state(&root);
        let not = s.back_not_made.clone().unwrap();
        assert_eq!(restart_offered(&not), offered, "case {n}: {not:?}");
        // What the person reads and is asked, on the machine as it stands; a yes to every question.
        let (mut said, mut questions) = (vec![], 0);
        let mut yes = |_: &str| {
            questions += 1;
            true
        };
        let mut wait = || Quiet::Idle;
        let asked = BackAsked { by: "person:goran", reason: "x", now: 65, yes: &mut yes, wait: &mut wait, patience: Duration::ZERO, restarts: false, ask: None };
        let code = after_not_made(&root, &ask, asked, &s, &not, false, &mut |line| said.push(line.to_string())).unwrap();
        assert_eq!((code, questions), if offered { ((0, state(&root).going_back), 1) } else { ((1, None), 0) }, "case {n}: {said:?}");
        assert_eq!(state(&root) == s, !offered, "case {n}");
        if !offered {
            assert!(said[0].contains("Nothing was stopped, and 1.0.1 serves on"), "case {n}: {said:?}");
            assert_eq!(said[1].contains("would leave the shop with no server"), !(not.proven && !not.held.is_empty()), "case {n}: {said:?}");
        }
    }
}

/// Row 56: a machine with no room for a second API says nothing of the version before. No restart is offered, and the person
/// reads the way there is: a restart by hand, the confirmation after it, and the ask again, which that restart's watch opens.
#[test]
fn want_of_memory_offers_no_restart_and_says_the_way_there_is() {
    const MB: u64 = 1024 * 1024;
    for (free, api) in [(Some(599 * MB), Some(400 * MB)), (None, Some(400 * MB))] {
        let (_dir, root) = a_pair();
        let attempt = watched(&root);
        let why = crate::standby::enough_memory(free, api).unwrap_err();
        let w = Recorded { says: handed_over(), stands: Err(off(&why)), service: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
        asks_back(&root, &w, false, Quiet::Idle).0.unwrap();
        turns_to(&root, &w);
        let not = state(&root).back_not_made.unwrap();
        assert!(!restart_offered(&not) && not_made_word(&not, NEW).contains(&why), "{not:?}");
        let word = no_restart_word(&not, NEW);
        for part in ["was not tried", install::RESTART_BY_HAND, "five clean minutes", "with the tills closed", "`lgr-server update back`"] {
            assert!(word.contains(part), "{part}: {word}");
        }
        assert!(!word.contains("not proven"), "{word}");
        // What the words promise: confirmed after that restart, the ask goes back by a restart.
        assert_eq!(install::confirmed(&state(&root), &attempt).back_to().as_deref(), Ok(BEFORE));
    }
    let other = install::BackNotMade { to: BEFORE.into(), why: "it exited with 1".into(), ..Default::default() };
    assert!(no_restart_word(&other, NEW).contains("was not proven to run beside 1.0.1") && !no_restart_word(&other, NEW).contains("by hand"));
}

/// A yes given beforehand (`--yes`) is to the handover, never to the restart; and a restart that is offered may be refused.
#[test]
fn a_restart_is_never_made_without_a_yes_of_its_own() {
    let (_dir, root) = a_pair();
    watched(&root);
    let held = Off { held: vec![install::Held { what: "task".into(), name: "import".into(), since: None }], ..off("an import runs") };
    let w = Recorded { says: handed_over(), service: Some(NEW.into()), handed: Some(Err(held)), ..shop(&root, &[serves(NEW)]) };
    asks_back(&root, &w, false, Quiet::Idle).0.unwrap();
    turns_to(&root, &w);
    let s = state(&root);
    for unattended in [true, false] {
        let mut said = vec![];
        let mut yes = |_: &str| -> bool {
            assert!(!unattended, "nothing is asked");
            false
        };
        let mut wait = || -> Quiet { panic!("nothing is waited for") };
        let asked = BackAsked { by: "x", reason: "x", now: 65, yes: &mut yes, wait: &mut wait, patience: Duration::ZERO, restarts: false, ask: None };
        assert_eq!(after_not_made(&root, &w, asked, &s, s.back_not_made.as_ref().unwrap(), unattended, &mut |line| said.push(line.to_string())).unwrap(), (1, None));
        assert!(state(&root) == s && said.len() == 2, "{said:?}");
    }
    no_gap(&w);
}

/// Row 87, under a person's mark: the machine starts again before the way back is made, and the service still names the version
/// left. The version before may run on this data in a minute, so its contract steps stay held, as they were before the ask.
#[test]
fn a_start_of_the_version_left_under_a_persons_mark_holds_its_contract_steps() {
    for by_restart in [false, true] {
        let (_dir, root) = a_pair();
        let attempt = watched(&root);
        let decided = |v: &str| crate::migration_hold::decide(&Ok(state(&root)), v);
        assert!(decided(NEW).hold);
        let w = Recorded { says: handed_over(), service: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
        asks_back(&root, &w, by_restart, Quiet::Idle).0.unwrap();
        assert!(decided(NEW).hold, "by a restart: {by_restart}");
        assert!(!decided(BEFORE).hold, "the version gone back to is settled");
        if !by_restart {
            // Put back by the run after that start, and held on.
            let w = Recorded { says: serde_json::json!({ "homeVersion": NEW, "apiVersion": NEW }), service: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
            assert_eq!(turns_to(&root, &w), Turn::Attempt(attempt));
            assert!(decided(NEW).hold);
        }
    }
}

/// What the person reads of each thing at work, and what to do about it.
#[test]
fn what_held_a_way_back_is_said_in_words() {
    let said = |held: &[(&str, &str)]| {
        let held = held.iter().map(|(what, name)| install::Held { what: (*what).into(), name: (*name).into(), since: None }).collect();
        not_made_word(&install::BackNotMade { asked_at: 1, to: BEFORE.into(), why: "it exited with 1.".into(), held, proven: true }, NEW)
    };
    for (what, name, word) in [
        ("fiscal", "fiscal", "a receipt is printing (a fiscal command is in flight)"),
        ("request", "POST /api/x", "a request is at work (POST /api/x)"),
        ("run", "backup", "a scheduled run is at work (backup)"),
        ("task", "import", "a background task is at work (import)"),
        ("answer", "2 answers", "the server still sends 2 answers"),
        ("answer", "the API that runs did not answer", "the server's API did not say what is at work (the API that runs did not answer)"),
        ("migrations", "release", "the server's own data steps still run"),
        ("move", "frozen", "an organization is moving to another server (frozen)"),
        ("event", "x", "something is at work (event: x)"),
    ] {
        assert_eq!(said(&[(what, name)]), format!("Not gone back to 1.0.0 by a handover: after a minute of tries {word}. Nothing was stopped, and 1.0.1 serves on. Wait until that has ended, and ask again."));
    }
    assert!(said(&[("fiscal", "fiscal"), ("request", "x")]).contains("in flight), and a request is at work (x). "));
    assert_eq!(said(&[]), "Not gone back to 1.0.0 by a handover: it exited with 1. Nothing was stopped, and 1.0.1 serves on.");
}

/// On a quick machine the helper has made it before the command looks: the last words say so all the same. And while it is under
/// way the status says what is made, not what a restart would do.
#[test]
fn a_way_back_made_before_the_command_looks_is_said_to_be_made() {
    let (_dir, root) = a_pair();
    watched(&root);
    fn run(w: &Recorded) {
        let line = going_back_line(state(&w.root).going_back.as_ref().unwrap());
        assert!(line.contains("by a handover, with nothing stopped; 1.0.1 serves on if it is not made") && !line.contains("returns to"), "{line}");
        turn(&w.root, w, &mut |_| {}).unwrap();
    }
    let w = Recorded { says: handed_over(), service: Some(NEW.into()), answers: Some(BEFORE.into()), helper_run: Some(Box::new(run)), ..shop(&root, &[serves(NEW), serves(BEFORE)]) };
    let (_, handed, mark) = asks_back(&root, &w, false, Quiet::Idle).0.unwrap().unwrap();
    assert!(handed == Some(HandedOver::TakenUp) && state(&root).going_back.is_none());
    let mut said = vec![];
    let mut look = || Seen { state: Some(state(&root)), ..Seen::default() };
    follow_back(&mark, &mut look, &mut Wall(Instant::now()), &mut |line| said.push(line.to_string()));
    assert_eq!(said, ["The way back is made: 1.0.0 serves, and nothing was stopped."]);
}

/// Row 57: the restart goes on over an API that says nothing, and the person is told what that leaves unknown.
#[test]
fn a_restart_over_an_api_that_does_not_answer_says_what_is_not_known() {
    for (quiet, says) in [(Quiet::NoAnswer, true), (Quiet::Idle, false)] {
        let (_dir, root) = a_pair();
        watched(&root);
        let w = Recorded { says: handed_over(), service: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
        let said = asks_back(&root, &w, true, quiet).0.unwrap().unwrap().0;
        assert_eq!(said.contains("does not answer") && said.contains("of unknown outcome"), says, "{said}");
    }
}

/// The version before served for a moment, or may have, and the version left serves on: its marked steps are applied again to
/// what was written between, at its next start. Not where the version before was never told to serve.
#[test]
fn the_version_left_reads_what_the_version_before_wrote_in_a_way_back_that_was_not_made() {
    let run = || Off { held: vec![install::Held { what: "run".into(), name: "backup".into(), since: None }], ..off("a backup runs") };
    let own = |v: &str| serde_json::json!({ "homeVersion": v, "apiVersion": NEW });
    let cases = [
        ("told to serve, and exited", own(BEFORE), Some(Err(Off { failed_to_serve: true, ..off("told to serve, version 1.0.0 exited with 1") })), true),
        ("the answer was lost", own(BEFORE), None, true),
        ("the machine started again under the mark", own(NEW), Some(Ok(())), true),
        ("held", own(BEFORE), Some(Err(run())), false),
        ("it never came to the word", own(BEFORE), Some(Err(off("version 1.0.0 has exited"))), false),
    ];
    for (what, says, handed, served) in cases {
        let (_dir, root) = a_pair();
        watched(&root);
        let ask = Recorded { says: handed_over(), service: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
        asks_back(&root, &ask, false, Quiet::Idle).0.unwrap();
        let w = Recorded { says, handed, service: Some(NEW.into()), ..shop(&root, &[serves(NEW)]) };
        assert!(matches!(turns_to(&root, &w), Turn::Attempt(_)), "{what}");
        let again = crate::migration_hold::decide(&Ok(state(&root)), NEW).failed;
        assert_eq!(again == [NEW], served, "{what}: {again:?}");
        assert_eq!(state(&root).served_and_left.is_empty(), !served, "{what}");
    }
}

/// `update status` offers what the command would do: after the restart that follows, and before the confirmation, nothing yet.
#[test]
fn the_status_offers_a_way_back_by_a_handover_only_while_the_command_would_make_it() {
    let (_dir, root) = a_pair();
    watched(&root);
    let line = |says| back_line(&root, &state(&root), &Recorded { says, ..shop(&root, &[serves(NEW)]) });
    assert!(line(handed_over()).starts_with("to 1.0.0, by a handover until the restart that follows"));
    let after = line(serde_json::json!({ "homeVersion": NEW, "apiVersion": NEW }));
    assert!(after.starts_with("no: ") && after.contains("asked once it is confirmed"), "{after}");
}

/// The restart a person said yes to is followed as one: it runs once the service names the version before and that one answers.
/// The same look says nothing of a way back by a handover, whose end is the mark's.
#[test]
fn a_restart_after_a_handover_is_followed_as_a_restart() {
    for by_restart in [true, false] {
        let (_dir, root) = a_pair();
        watched(&root);
        // A pointing that failed at the version left is over with the restart's mark.
        let mut s = state(&root);
        s.serving = Some(install::ServingFault { runs: NEW.into(), pointing: Some(install::Tries { times: 1, error: "denied".into(), at: 1, until: None }), ..Default::default() });
        s.save(&root).unwrap();
        // The run pointed the service, and wrote nothing yet.
        fn points(w: &Recorded) {
            w.point_service(&w.root, BEFORE, Path::new("data"), false).unwrap();
        }
        let w = Recorded { says: handed_over(), service: Some(NEW.into()), helper_run: Some(Box::new(points)), ..shop(&root, &[serves(NEW)]) };
        let (_, handed, mark) = asks_back(&root, &w, by_restart, Quiet::Idle).0.unwrap().unwrap();
        assert_eq!(handed == Some(HandedOver::TakenUp), by_restart);
        assert_eq!(state(&root).serving.is_none(), by_restart);
        let marked = UpdateState { serving: None, ..state(&root) };
        let mut look = || Seen { state: Some(marked.clone()), pointer: Some(BEFORE.into()), answering: Some(BEFORE.into()), stopping: false };
        let mut said = vec![];
        follow_back(&mark, &mut look, &mut FakeClock::default(), &mut |line| said.push(line.to_string()));
        assert_eq!(said[0].starts_with("1.0.0 runs. The update helper watches it, and goes back to 1.0.1 by itself"), by_restart, "{}", said[0]);
        assert!(!said.iter().any(|line| line.contains("The service is pointed at")), "{said:?}");
    }
}
