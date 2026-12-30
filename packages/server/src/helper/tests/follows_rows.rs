//! FR-20.146 (B54): the restart that follows a handover, on a double of the machine: rows 16, 18, 62, 72 and 84 of the table
//! of failures of `docs/architecture/updates-without-a-gap.md`.

use super::by_handover_rows::{handed_over, shop, state, turns_to, watched, BEFORE, NEW};
use super::*;
use crate::restart_that_follows::OWN;

const WATCHED: &str = "state: 1.0.1 watched, back to 1.0.0";

/// `v` with the supervisor's word on the version it handed over to.
fn said(mut v: serde_json::Value, failed: Option<&str>) -> serde_json::Value {
    v["uptimeSecs"] = 9_000.into();
    v["api"] = serde_json::json!({ "ok": true, "uptimeSecs": 400 });
    v["apiWatch"] = serde_json::json!({ "exits": 0, "exitSecsAgo": [], "underWatch": false, "failed": failed });
    v
}
fn clean() -> serde_json::Value {
    said(handed_over(), None)
}
/// The new version serves its clean minutes under the supervisor before, and is named by the service.
fn waits(root: &Root) -> Recorded {
    watched(root);
    let w = Recorded { says: clean(), service: Some(NEW.into()), answers: Some(NEW.into()), ..shop(root, &[]) };
    w.see_the_state();
    w.asked.borrow_mut().clear();
    w
}
/// One ask of a run, with what it came to, and whether it was its try.
fn asks_once(root: &Root, w: &Recorded) -> (bool, bool) {
    let mut tried = false;
    let lock = Lock::take(root, LET_GO).unwrap();
    let again = follows::restart(root, NEW, &state(root), lock, &mut tried, w).unwrap();
    (again, tried)
}
fn error(root: &Root) -> Option<String> {
    install::LastAttempt::load(root).and_then(|a| a.error)
}
fn never_stopped(w: &Recorded) {
    assert!(!w.asked().iter().any(|a| a == "stop" || a == "restart"), "{:?}", w.asked());
}

/// The order: the gate, the backup with the lock let go, the gate again, the restart; the state stays as it is, so whatever
/// starts is watched, and confirms it.
#[test]
fn the_restart_that_follows_comes_at_the_gate_after_a_backup_and_confirms_nothing_itself() {
    let (_dir, root) = a_pair();
    let w = waits(&root);
    let before = state(&root);
    assert_eq!(asks_once(&root, &w), (true, true));
    assert_eq!(w.asked(), ["gate", "backup", "gate", "restart"]);
    assert_eq!(w.asked_without_the_lock(), ["backup"]);
    assert_eq!((state(&root), state(&root).last_known_good.as_str()), (before, BEFORE));
    // The double's supervisor never changes: a restart asked for and lost, said after a minute, and tried once a run.
    assert_eq!(w.paused.get().as_secs(), 60);
    assert!(error(&root).unwrap().contains("did not come"));
    let mut tried = true;
    assert!(!follows::restart(&root, NEW, &state(&root), Lock::take(&root, LET_GO).unwrap(), &mut tried, &w).unwrap());
}

/// Row 84: the gate, which asks for a till in its turn, before the backup and after it: shut, nothing is stopped.
#[test]
fn a_shut_gate_before_the_backup_or_after_it_stops_nothing() {
    let turn = "a till is updating in its turn";
    for (gate, asked) in [(vec![Err(turn)], vec!["gate"]), (vec![Ok(()), Err(turn)], vec!["gate", "backup", "gate"])] {
        let (_dir, root) = a_pair();
        let w = waits(&root).gate_says(&gate);
        let again = asks_once(&root, &w).0;
        assert_eq!((w.asked(), again), (asked.iter().map(|a| a.to_string()).collect(), asked.len() > 1));
        never_stopped(&w);
        assert_eq!(error(&root), None, "the status says the gate's reason itself");
    }
}

/// Nothing is stopped without a backup, after the state changed, for a version the service does not name, or for one that is
/// not clean, has failed, or runs whole.
#[test]
fn nothing_is_stopped_where_anything_is_not_as_it_was() {
    let (_dir, root) = a_pair();
    let w = Recorded { backup: Err("the disk is full".into()), ..waits(&root) };
    assert_eq!(asks_once(&root, &w), (true, true));
    never_stopped(&w);
    assert_eq!(error(&root).as_deref(), Some("no backup: the disk is full"));

    let (_dir, root) = a_pair();
    let at = root.clone();
    let w = Recorded { during_backup: Box::new(move || UpdateState { attempting: Some(Attempt { version: "1.0.2".into(), from: NEW.into(), at: 2, by: "package".into() }), current: "1.0.2".into(), ..state(&at) }.save(&at).unwrap()), ..waits(&root) };
    assert_eq!(asks_once(&root, &w), (true, true));
    never_stopped(&w);

    let (_dir, root) = a_pair();
    let w = Recorded { service: Some(BEFORE.into()), ..waits(&root) };
    assert_eq!(asks_once(&root, &w), (false, false));
    assert!(w.asked().iter().all(|a| a == "gate"), "no backup is taken for it: {:?}", w.asked());
    assert!(error(&root).unwrap().contains("does not name"));

    // What came during the backup: the version failed, the service started whole, or names the version before.
    let whole = said(serde_json::json!({ "homeVersion": NEW, "apiVersion": NEW }), None);
    for (says, names) in [(said(handed_over(), Some("its API exited 3 times")), NEW), (whole.clone(), NEW), (clean(), BEFORE)] {
        let (_dir, root) = a_pair();
        let w = Recorded { after_backup: Some((says, names.into())), ..waits(&root) };
        assert_eq!(asks_once(&root, &w), (true, true));
        never_stopped(&w);
        assert_eq!(error(&root).is_some(), names == BEFORE);
    }

    let mut young = clean();
    young["apiWatch"]["underWatch"] = true.into();
    // A supervisor from before FR-20.140 judges nothing: never taken as clean.
    let mut older = clean();
    older["apiWatch"].as_object_mut().unwrap().remove("failed");
    for says in [young, said(handed_over(), Some("its API exited 3 times")), whole, older, serde_json::Value::Null] {
        let (_dir, root) = a_pair();
        let w = Recorded { says, ..waits(&root) };
        assert_eq!(asks_once(&root, &w), (false, false));
        assert_eq!(w.asked(), Vec::<String>::new());
    }
}

/// A try that failed is not made again by the next run within half an hour, whatever woke it: a day to count or a mark may, each
/// minute, and each try is a backup. An older failure, another version's, and one of a clock set back since hold nothing.
#[test]
fn a_try_that_failed_is_not_made_again_by_the_next_run() {
    let (now, half) = (install::now_secs(), 30 * 60);
    for (version, at, again) in [(NEW, now - 60, false), (NEW, now - half - 1, true), ("1.0.2", now - 60, true), (NEW, now + 3 * half, true)] {
        let (_dir, root) = a_pair();
        let w = waits(&root);
        install::LastAttempt { at, ..install::LastAttempt::failed(version, "no backup: the disk is full") }.save(&root).unwrap();
        assert_eq!(asks_once(&root, &w).0, again, "{version} {}", at - now);
        assert_eq!(w.asked().contains(&"backup".to_string()), again);
    }
}

/// A restart that is refused: what ran runs on, and is said; where it stopped first (Windows), the version is started again, and
/// a start refused too is the state's to say and the run's to try again.
#[test]
fn a_restart_that_is_refused_leaves_nothing_stopped_that_is_not_started_again() {
    let (_dir, root) = a_pair();
    let w = Recorded { fail_restart: true, ..waits(&root) };
    assert_eq!(asks_once(&root, &w), (true, true));
    assert_eq!(w.asked(), ["gate", "backup", "gate", "restart"]);
    assert!(error(&root).unwrap().starts_with("the restart was refused"));
    assert!(state(&root).serving.is_none());

    let (_dir, root) = a_pair();
    let w = Recorded { fail_restart: true, restart_stops: true, ..waits(&root) };
    assert_eq!(asks_once(&root, &w), (true, true));
    assert_eq!(w.asked()[..5], ["gate", "backup", "gate", "restart", "restart"]);
    assert!(state(&root).serving.is_some_and(|f| f.refused.is_some()));
    assert!(matches!(turns_to(&root, &w), Turn::Waits(_)), "the run waits and starts it again");
    assert_eq!(state(&root).attempting.map(|a| a.version).as_deref(), Some(NEW), "no version is judged by a refused start");
}

/// Row 16: the power goes at any step. The start is the restart that follows: nothing is stopped for it again, and the
/// version is watched whole and confirmed by its own supervisor alone.
#[test]
fn a_power_cut_at_any_step_leaves_a_version_that_is_watched_whole() {
    let (_dir, root) = a_pair();
    drop(waits(&root));
    let whole = Recorded { says: said(serde_json::json!({ "homeVersion": NEW, "apiVersion": NEW }), None), service: Some(NEW.into()), answers: Some(NEW.into()), ..shop(&root, &[]) };
    assert!(matches!(turns_to(&root, &whole), Turn::Attempt(a) if a.version == NEW));
    never_stopped(&whole);
    // Under the supervisor before, however long: left to it, never confirmed. Under its own: confirmed after the clean minutes.
    let t = Tuning::default();
    let mut w = Watch::new(NEW);
    assert_eq!(w.step(1, up(7), health_from(&clean()), &t), Verdict::LeftToTheSupervisor);
    let mut w = Watch::new(NEW);
    assert_eq!(w.step(1, up(8), health_from(&whole.says), &t), Verdict::Confirmed);
    let mut young = whole.says.clone();
    young["uptimeSecs"] = 20.into();
    let mut w = Watch::new(NEW);
    assert_eq!(w.step(1, up(8), health_from(&young), &t), Verdict::Wait);
    // Row 18: it fails there, and the way back is the one of a restart, as built.
    let gone = Recorded { says: whole.says.clone(), service: Some(NEW.into()), ..shop(&root, &[]) };
    let attempt = state(&root).attempting.unwrap();
    let (next, _) = go_back(&root, &state(&root), &attempt, "it restarted 3 times", &gone).unwrap();
    assert_eq!((next.current.as_str(), next.has_failed(NEW)), (BEFORE, true));
    let asked = gone.asked();
    assert_eq!(asked[asked.len() - 5..], ["quiet", "stop", "point-service 1.0.0", "point-helper 1.0.0", "restart"]);
}

/// Row 72: the supervisor's own way back is marked before anything restarts, by a run that stops nothing; made at the gate;
/// watched as a person's, confirmed only by the whole of the version, and returned from once.
#[test]
fn the_supervisors_own_way_back_is_marked_first_made_at_the_gate_and_watched() {
    let own = || said(serde_json::json!({ "homeVersion": NEW, "apiVersion": BEFORE }), None);
    let back = |root: &Root| {
        let mut s = runs(BEFORE);
        s.record_failure(NEW, "gone back from by person:ann: slow");
        s.save(root).unwrap();
        Recorded { says: own(), service: Some(BEFORE.into()), answers: Some(BEFORE.into()), ..shop(root, &[]) }
    };
    let (_dir, root) = a_pair();
    let w = back(&root);
    let Turn::Back(mark) = turns_to(&root, &w) else { panic!("{:?}", state(&root)) };
    assert_eq!((mark.by.as_str(), mark.left.as_str(), mark.to.as_str()), (OWN, NEW, BEFORE));
    assert_eq!(state(&root).going_back.as_ref(), Some(&mark));
    never_stopped(&w);
    assert!(matches!(turns_to(&root, &w), Turn::Back(again) if again == mark), "marked once");
    // Under the supervisor of the version left its watch ends nothing.
    let end = back_watch(&root, &mark, &w, &mut |_| Verdict::LeftToTheSupervisor, &install::now_secs).unwrap();
    assert_eq!((end, state(&root).going_back.as_ref()), (BackEnd::Stands, Some(&mark)));
    never_stopped(&w);
    let shut = Recorded { ..back_says(&root, own()) }.gate_says(&[Err("a till is updating in its turn")]);
    assert!(!follows::own_way_back_made(&root, &mark, &mut false, &shut).unwrap());
    never_stopped(&shut);
    let w = back_says(&root, own());
    assert!(follows::own_way_back_made(&root, &mark, &mut false, &w).unwrap());
    assert_eq!(w.asked(), ["gate", "backup", "gate", "restart"]);
    assert_eq!(state(&root).going_back.as_ref(), Some(&mark), "it stands until the watch ends it");
    assert_eq!(back_watch(&root, &mark, &w, &mut |_| Verdict::Confirmed, &install::now_secs).unwrap(), BackEnd::Made);
    assert_eq!((state(&root).going_back, state(&root).last_known_good.as_str()), (None, BEFORE));

    // It does not run: back to the version left, once.
    let (_dir, root) = a_pair();
    let w = back(&root);
    let Turn::Back(mark) = turns_to(&root, &w) else { panic!() };
    let mut verdicts = vec![Verdict::Confirmed, Verdict::Failed("it restarted 3 times".into())];
    assert_eq!(back_watch(&root, &mark, &w, &mut |_| verdicts.pop().unwrap(), &install::now_secs).unwrap(), BackEnd::Returned(Verdict::Confirmed));
    assert_eq!((state(&root).current.as_str(), state(&root).has_failed(NEW)), (NEW, false));

    // A person's mark is never made by this path.
    let person = install::GoingBack { by: "person:ann".into(), ..mark };
    let (_dir, root) = a_pair();
    runs(NEW).going_back_marked(person.clone()).save(&root).unwrap();
    let w = back_says(&root, own());
    assert!(!follows::own_way_back_made(&root, &person, &mut false, &w).unwrap());
    never_stopped(&w);
}
fn back_says(root: &Root, says: serde_json::Value) -> Recorded {
    Recorded { says, service: Some(BEFORE.into()), answers: Some(BEFORE.into()), ..shop(root, &[]) }
}

/// Under the released supervisors, which do not say the word, the kind, the gate and the state are as they were.
#[test]
fn under_a_supervisor_of_0_1_17_or_0_1_18_the_switch_is_the_restart_it_was() {
    for version in ["0.1.17", "0.1.18"] {
        let (_dir, root) = a_pair();
        let says = serde_json::json!({ "version": version, "homeVersion": BEFORE, "uptimeSecs": 9_000, "api": { "ok": true, "uptimeSecs": 9_000 }, "nightRestart": null, "update": null });
        let w = Recorded { says, ..Recorded::on(&root) };
        assert_eq!(switch_to_offered(&root, NEW, &w).unwrap(), Switch::Made);
        assert_eq!(w.asked(), ["gate", "backup", "gate", WATCHED, "stop", "point-service 1.0.1", "point-helper 1.0.0", "restart"]);
        let text = std::fs::read_to_string(root.state_file()).unwrap();
        assert!(!text.contains("preparing"), "{text}");
        assert_eq!(follows::line(&state(&root), &w.says), None);
    }
}
