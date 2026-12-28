//! FR-20.138 (B53, its step 2): the switch by a handover on a double of the machine, each case by its row in the table of
//! failures of `docs/architecture/updates-without-a-gap.md`.

use super::*;
use by_handover::{Api, Off};

const BEFORE: &str = "1.0.0";
const NEW: &str = "1.0.1";

fn serves(v: &str) -> Api {
    Api::Serves(v.into())
}
fn off(why: &str) -> Off {
    Off { why: why.into(), ..Default::default() }
}
/// The server of [`a_pair`], both gates open, its supervisor saying B54's word, whose API is as `api` says in turn.
fn shop(root: &Root, api: &[Api]) -> Recorded {
    Recorded { says: says_the_word(), serves: api.to_vec(), handover_gate: vec![HandoverGate::Open], service: Some(BEFORE.into()), ..Recorded::on(root).gate_says(&[Ok(())]) }
}
fn state(root: &Root) -> UpdateState {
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
fn turns_to(root: &Root, w: &Recorded) -> Turn {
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
    w.step(1, up(7), h(true, 1, 0), &t);
    assert!(matches!(w.step(1200, up(7), h(true, 20, 0), &t), Verdict::Failed(_)));
}

/// The supervisor of the version before, whose API is the new one's: nothing restarted since the handover.
fn handed_over() -> serde_json::Value {
    serde_json::json!({ "homeVersion": BEFORE, "apiVersion": NEW, crate::updates::RESTART_THAT_FOLLOWS: true })
}
/// The new version is handed over to, named by the service, and watched.
fn watched(root: &Root) -> Attempt {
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
    let h = |handed_over, secs, judged: Option<Option<&str>>| {
        let judged = judged.map(|j| j.map(str::to_string));
        Some(Health { uptime_secs: 9000, api_serving_secs: Some(secs), version: Some(NEW.into()), handed_over, api: Some(ApiCounts { exits: 0, exit_secs_ago: vec![], not_serving_secs: None, stop_asked: None, judged }) })
    };
    let mut w = Watch::new(NEW);
    assert_eq!(w.step(1, up(7), h(true, 1, Some(None)), &t), Verdict::Wait);
    assert_eq!(w.step(300, up(7), h(true, 300, Some(None)), &t), Verdict::LeftToTheSupervisor);
    assert_eq!(Watch::new(NEW).step(0, up(7), h(true, 9000, None), &t), Verdict::Wait, "one that does not judge");
    assert_eq!(Watch::new(NEW).step(0, up(7), h(true, 5, Some(Some("its API exited 3 times"))), &t), Verdict::Failed("its API exited 3 times".into()));
    // Its own supervisor runs: the watch as built, whatever is said.
    assert_eq!(Watch::new(NEW).step(0, up(7), h(false, 9000, Some(Some("of another"))), &t), Verdict::Confirmed);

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
