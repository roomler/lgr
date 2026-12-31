//! FR-20.140 (rows 65 and 69): what the helper does after a restart back from a version handed over to, once the version before
//! did not run and it returned: a return whose restart is not made is taken up, and one that fails too is the end of it.

use super::by_handover_rows::{asks_back, handed_over, serves, shop, state, turns_to, watched, BEFORE, NEW};
use super::*;

const NEXT: &str = "1.0.2";
const DEAD: &str = "its API exited 3 times within 10 minutes";

fn fails(_: &str) -> Verdict {
    Verdict::Failed(DEAD.into())
}
fn never(v: &str) -> Verdict {
    panic!("{v} is not watched")
}
fn run_of(pid: u32) -> install::SupervisorRun {
    install::SupervisorRun { pid, started: Some(i64::from(pid) * 1000), born: None }
}
/// The server with the whole of `v` running.
fn whole(root: &Root, v: &str) -> Recorded {
    let says = serde_json::json!({ "homeVersion": v, "apiVersion": v });
    Recorded { says, service: Some(v.into()), answers: Some(v.into()), supervisor: Some(run_of(1)), ..shop(root, &[serves(v)]) }
}
/// Whether the supervisor of `runs`, its run `own`, wakes the helper while the service names `pointer`.
fn wakes(root: &Root, runs: &str, own: u32, pointer: &str) -> bool {
    let (s, p) = (state(root), || Some(pointer.to_string()));
    crate::updates::mark_wake_due_at(Some(&s), runs, &run_of(own), None, 1_000_000) || crate::updates::handover_wake_due(Some(&s), runs, &p, None) || crate::updates::apply_wake_due(Some(&s), runs, &p, None)
}
/// A person's restart back is made, and the version before runs.
fn gone_back(root: &Root) -> install::GoingBack {
    watched(root);
    let w = Recorded { says: handed_over(), service: Some(NEW.into()), answers: Some(BEFORE.into()), ..shop(root, &[serves(NEW)]) };
    asks_back(root, &w, true, Quiet::Idle).0.unwrap();
    let mark = state(root).going_back.unwrap();
    assert_eq!(turns_to(root, &w), Turn::Back(mark.clone()));
    mark
}
/// One run of the helper at `now`, that finds a return to take up.
fn takes_up(root: &Root, w: &Recorded, watch: &mut dyn FnMut(&str) -> Verdict, now: i64) -> ReturnEnd {
    let t = turns_to(root, w);
    let Turn::Return(r, restarted) = t else { panic!("{t:?}") };
    return_watch(root, &r, restarted, w, watch, &|| now).unwrap()
}
fn restarts(w: &Recorded) -> usize {
    w.asked().iter().filter(|a| *a == "restart").count()
}
/// The version before failed, and the version left was returned to and failed too, under the supervisor run 1.
fn both_failed(root: &Root) {
    let mark = gone_back(root);
    let end = back_watch(root, &mark, &whole(root, BEFORE), &mut fails, &|| 80).unwrap();
    assert_eq!(end, BackEnd::Returned(Verdict::Failed(DEAD.into())));
}

/// Row 65, Linux: the return's own restart is refused while systemd's bus is away, or accepted and lost. The version before,
/// which does not serve, stays up: its supervisor wakes a run, which restarts the service, with no gate asked (the API that
/// would answer does not run) and no backup.
#[test]
fn a_return_whose_restart_is_not_made_is_made_by_a_later_run() {
    for refused in [true, false] {
        let (_dir, root) = a_pair();
        let mark = gone_back(&root);
        let w = Recorded { linux: true, fail_restart: refused, ..whole(&root, BEFORE) };
        let mut lost = |v: &str| {
            assert!(!refused && v == NEW || v == BEFORE);
            if v == BEFORE { fails(v) } else { Verdict::AwaitsRestart { runs: BEFORE.into() } }
        };
        assert_eq!(back_watch(&root, &mark, &w, &mut lost, &|| 80).unwrap(), BackEnd::Returned(Verdict::Wait));
        assert!(wakes(&root, BEFORE, 1, NEW), "refused: {refused}");
        let said = state(&root).return_live().unwrap().said();
        assert!(said.contains("does not run it yet: 1.0.0 runs instead"), "{said}");

        // Not again at once; a minute after the last.
        let w = Recorded { linux: true, service: Some(NEW.into()), ..whole(&root, BEFORE) }.gate_says(&[Err("the API cannot say whether a till is open")]);
        assert_eq!((takes_up(&root, &w, &mut never, 100), restarts(&w)), (ReturnEnd::Stands, 0));
        let mut clean = |v: &str| {
            assert_eq!(v, NEW);
            Verdict::Confirmed
        };
        assert_eq!((takes_up(&root, &w, &mut clean, 141), restarts(&w)), (ReturnEnd::Judged(Verdict::Confirmed), 1));
        assert!(!w.asked().iter().any(|a| a == "gate" || a == "backup" || a == "stop"), "{:?}", w.asked());
        assert_eq!((state(&root).current.as_str(), state(&root).last_known_good.as_str()), (NEW, NEW));
    }
}

/// Row 65, Windows: the return's stop fails, or the run ends between the return's save and its stop. The next run stops the
/// service, points it and starts it; a start that is refused is tried again by that run.
#[test]
fn a_return_whose_stop_failed_is_made_by_a_later_run() {
    for stop_fails in [true, false] {
        let (_dir, root) = a_pair();
        let mark = gone_back(&root);
        if stop_fails {
            let w = Recorded { fail_stop: true, ..whole(&root, BEFORE) };
            back_watch(&root, &mark, &w, &mut fails, &|| 80).unwrap_err();
            assert!(w.running() && needs_a_run(&state(&root)));
        } else {
            state(&root).returned_to_left(&mark, DEAD, 80).save(&root).unwrap();
        }
        assert!(wakes(&root, BEFORE, 1, BEFORE), "the stop failed: {stop_fails}");

        let w = Recorded { fail_restart: true, ..whole(&root, BEFORE) };
        assert_eq!(takes_up(&root, &w, &mut never, 90), ReturnEnd::NothingRuns(90 + install::return_restart_wait(1)));
        assert_eq!(w.service_version(&root).as_deref(), Some(NEW));
        let w = Recorded { running: false, answers: None, ..whole(&root, NEW) };
        assert_eq!((takes_up(&root, &w, &mut |_| Verdict::Confirmed, 220), restarts(&w)), (ReturnEnd::Judged(Verdict::Confirmed), 1));
    }
}

/// Row 65: the version returned to was not confirmed when the person left it. Its clean run confirms it, as an update's does:
/// its helper runs from then on, the way back stays open and its contract steps held.
#[test]
fn a_return_that_runs_clean_confirms_the_version_left() {
    let (_dir, root) = a_pair();
    let mark = gone_back(&root);
    let mut then_runs = |v: &str| if v == BEFORE { fails(v) } else { Verdict::Confirmed };
    let w = whole(&root, BEFORE);
    assert_eq!(back_watch(&root, &mark, &w, &mut then_runs, &|| 80).unwrap(), BackEnd::Returned(Verdict::Confirmed));
    let s = state(&root);
    assert_eq!((s.current.as_str(), s.last_known_good.as_str(), s.previous.as_str(), s.attempting.is_none(), s.has_failed(NEW)), (NEW, NEW, BEFORE, true, false));
    assert_eq!(w.asked().last().map(String::as_str), Some("point-helper 1.0.1"));
    assert!(matches!(s.way_back(NEW), install::WayBack::Open { .. }) && s.back_to().as_deref() == Ok(BEFORE));
    assert!(crate::migration_hold::decide(&Ok(s.clone()), NEW).hold && s.keep() == [BEFORE, NEW]);
    assert!(returned_line(s.return_live().unwrap()).starts_with("WAY BACK FAILED  "), "said until a later version is confirmed");
    assert_eq!(root.installed().len(), 2);
}

/// Row 69: the version returned to fails its own watch too. The one before failed minutes ago, so nothing goes to it: the
/// server stays as it is, both versions stay on disk, no run is woken for it, and the words say what a person does.
#[test]
fn a_return_that_fails_too_stays_where_it_is_and_is_no_loop() {
    let (_dir, root) = a_pair();
    let mark = gone_back(&root);
    // Judged first by the watch of the run that returned.
    let w = whole(&root, BEFORE);
    back_watch(&root, &mark, &w, &mut fails, &|| 80).unwrap();
    assert_eq!((w.service_version(&root).as_deref(), restarts(&w)), (Some(NEW), 1), "the return's own, and none after it");
    let s = state(&root);
    assert_eq!((s.current.as_str(), s.last_known_good.as_str(), s.attempting.is_none(), s.going_back.is_none(), s.has_failed(NEW), s.has_failed(BEFORE)), (NEW, BEFORE, true, true, false, false));

    // Every later run finds nothing to do, and the supervisor judged wakes none.
    let w = whole(&root, NEW);
    for _ in 0..3 {
        assert!(!wakes(&root, NEW, 1, NEW) && !needs_a_run(&s));
        assert_eq!(turns_to(&root, &w), Turn::Nothing);
        assert_eq!(return_started_again(&root, &w, &mut never, &|| 90_000).unwrap(), None);
    }
    assert_eq!(w.asked().iter().filter(|a| !a.starts_with("point-helper")).count(), 0, "{:?}", w.asked());
    assert_eq!((root.installed().len(), state(&root)), (2, s.clone()), "neither is pruned");

    let line = returned_line(s.return_live().unwrap());
    for word in ["WAY BACK AND RETURN FAILED", "stays on 1.0.1", "goes to neither by itself", "restart the service", "`lgr-server update apply`"] {
        assert!(line.contains(word), "{word}: {line}");
    }
    assert!(!line.contains("no version serves"), "{line}");
    let back = back_line(&root, &s, &w);
    assert!(back.starts_with("no: ") && back.contains("1.0.0 did not run"), "{back}");
    let mut settles = s.clone();
    assert!(settles.settle(100, "person:x").unwrap_err().contains("is not settled") && settles == s);
    // Not confirmed: its contract steps stay held, and the database's version is not raised.
    assert!(crate::migration_hold::decide(&Ok(s.clone()), NEW).hold);
    assert!(matches!(crate::fcv::standing(&Ok(s), NEW), crate::fcv::Standing::Unconfirmed(_)));
}

/// And a third version installs over it, by the night's offer, a package or a person. It goes back to the version the server
/// stayed on, never to the one that did not run; and once it is confirmed, the record ends.
#[test]
fn a_third_version_installs_after_a_return_that_failed() {
    let (_dir, root) = a_pair();
    both_failed(&root);
    let stayed = state(&root);
    let from_new = Plan::Attempt { from: NEW.into() };
    assert_eq!(install::plan(&stayed, NEXT, true), from_new);
    let (from, to) = (root.version_dir(NEW), root.version_dir(NEXT));
    std::fs::create_dir_all(&to).unwrap();
    for file in [install::exe_name(), install::MANIFEST] {
        std::fs::copy(from.join(file), to.join(file)).unwrap();
    }
    line(&root, NEXT, "version", NEXT.into());
    // No supervisor says the word of B54, so it is a restart.
    let w = Recorded { says: serde_json::Value::Null, ..whole(&root, NEW) };
    assert_eq!(switch_to_offered(&root, NEXT, &w).unwrap(), Switch::Made);
    let s = state(&root);
    let attempt = s.attempting.clone().unwrap();
    assert_eq!((attempt.version.as_str(), attempt.from.as_str()), (NEXT, NEW));
    assert_eq!(s.keep(), [BEFORE, NEW, NEXT]);
    assert_eq!(install::plan(&s, "1.0.3", true), from_new, "over one that is still watched too");
    assert!(crate::migration_hold::decide(&Ok(s.clone()), NEW).hold, "a start of the version left meanwhile");

    // A clean run of the version stayed on, judged only now, says nothing of the one that took its place.
    assert_eq!(s.return_served(NEW, 100), None);

    // A person goes back from it the same way, to the version stayed on, which does not run either: the one of the two that
    // is left stays, and all three are kept until one is confirmed.
    let mark = install::GoingBack { left: NEXT.into(), to: NEW.into(), at: 90, over: Some(attempt.clone()), by_restart: true, ..Default::default() };
    let again = s.back_from_attempt_marked(mark.clone()).returned_to_left(&mark, DEAD, 95).return_judged(95, Err(DEAD.into()), 99);
    assert_eq!((again.current.as_str(), again.last_known_good.as_str(), again.keep()), (NEXT, BEFORE, vec![BEFORE.to_string(), NEW.into(), NEXT.into()]));
    assert_eq!(install::plan(&again, "1.0.3", true), Plan::Attempt { from: NEXT.into() });

    let failed = install::rolled_back(&s, &attempt, "it exited");
    assert_eq!((failed.current.as_str(), failed.keep()), (NEW, vec![BEFORE.to_string(), NEW.into()]));
    assert!(failed.return_live().is_some_and(install::Returned::person_needed));
    let runs = install::confirmed(&s, &attempt);
    assert_eq!((runs.last_known_good.as_str(), runs.previous.as_str(), runs.return_live()), (NEXT, NEW, None));
    assert_eq!(runs.keep(), [NEW, NEXT]);
    assert!(crate::updates::way_back_of(Some(&runs), NEXT, None)["returned"].is_null());
    // The version stayed on is damaged on disk, and one is installed as the first: what the next goes back to is that one.
    let first = install::apply(&stayed, NEXT, &install::plan(&stayed, NEXT, false), "package");
    assert_eq!(install::plan(&first, "1.0.3", true), Plan::Refused("1.0.3 is not switched to while the way back from 1.0.2 to the version before stays open for 7 more day(s) on which it runs (0 of 7 counted): `lgr-server update settle` ends it sooner".into()));
    assert_eq!((first.return_live(), first.keep()), (None, vec![NEXT.to_string()]));
}

/// A person mends it and restarts the service: that start is watched, once, and confirms the version when it runs clean.
#[test]
fn a_start_after_a_return_that_failed_confirms_the_version_when_it_runs_clean() {
    let (_dir, root) = a_pair();
    both_failed(&root);
    for (own, verdict) in [(2, fails(NEW)), (3, Verdict::Confirmed)] {
        assert!(wakes(&root, NEW, own, NEW), "{own}");
        let w = Recorded { supervisor: Some(run_of(own)), ..whole(&root, NEW) };
        assert_eq!(turns_to(&root, &w), Turn::Nothing);
        assert_eq!(return_started_again(&root, &w, &mut |_| verdict.clone(), &|| 2_000).unwrap(), Some(verdict.clone()));
        assert!(!wakes(&root, NEW, own, NEW), "woken no more for {own}");
        let s = state(&root);
        let clean = verdict == Verdict::Confirmed;
        assert_eq!((s.current.as_str(), s.last_known_good.as_str(), s.return_live().is_none()), (NEW, if clean { NEW } else { BEFORE }, clean));
        assert_eq!(w.asked().iter().any(|a| a == "point-helper 1.0.1"), clean);
        assert_eq!(s.keep(), [BEFORE, NEW]);
    }
    assert_eq!(state(&root).confirmation.as_ref().map(|c| (c.version.as_str(), c.at, c.settled_at)), Some((NEW, 2_000, None)));
}

/// The version stayed on never served since the return: what the version before wrote is brought to its shape by the third
/// version's start, once that API serves, and by no start after it.
#[test]
fn a_third_version_applies_the_steps_of_the_version_stayed_on_again_until_it_has_served() {
    use crate::migration_hold::{again_given, decide_after, FAILED_ENV};
    let (_dir, root) = a_pair();
    both_failed(&root);
    let s = state(&root);
    let third = install::apply(&s, NEXT, &install::plan(&s, NEXT, true), "operator");
    let runs = install::confirmed(&third, &third.attempting.clone().unwrap());
    for s in [third, runs] {
        let s = Ok(s);
        let failed = decide_after(&s, NEXT, None).failed;
        assert_eq!(failed, [NEW]);
        let env = |v: &str| std::collections::BTreeMap::from([("LGR_SERVER_VERSION".to_string(), v.to_string()), (FAILED_ENV.to_string(), failed.join(","))]);
        let done = again_given(&env(NEXT), &s).expect("owed by the start that applied them");
        assert_eq!(done.version, NEW);
        assert_eq!(again_given(&env(BEFORE), &s), None, "the version before has no such step");
        for later in [NEXT, "1.0.3"] {
            assert!(decide_after(&s, later, Some(&done)).failed.is_empty(), "{later}: applied once");
        }
    }
    assert!(decide_after(&Ok(s), BEFORE, None).failed.iter().all(|v| v != NEW));
}

/// A confirmed version whose return failed too may never serve again, and `update settle` asks an API that serves: a newer
/// one is installed all the same. While the return is not judged, or once it ran clean, the way back is kept.
#[test]
fn a_newer_version_is_installed_once_the_way_back_and_the_return_both_failed() {
    let open = UpdateState { current: NEW.into(), last_known_good: NEW.into(), previous: BEFORE.into(), confirmation: Some(install::Confirmation { version: NEW.into(), at: 1, ..Default::default() }), ..Default::default() };
    let mark = install::GoingBack { left: NEW.into(), to: BEFORE.into(), at: 2, ..Default::default() };
    let returned = open.going_back_marked(mark.clone()).returned_to_left(&mark, DEAD, 80);
    let refused = |s: &UpdateState| matches!(install::plan(s, NEXT, true), Plan::Refused(why) if why.contains("update settle"));
    assert!(refused(&returned), "not judged yet");
    assert!(refused(&returned.return_judged(80, Ok(()), 90)), "it ran");
    let failed = returned.return_judged(80, Err(DEAD.into()), 90);
    assert_eq!(install::plan(&failed, NEXT, true), Plan::Attempt { from: NEW.into() });
    assert!(matches!(install::plan(&failed, BEFORE, true), Plan::Refused(_)), "never an older one");
}

/// A package installs a third version while the return is watched, over a service that runs: no start of it wakes a run, so
/// the run that watched goes on with it.
#[test]
fn a_version_installed_while_the_return_is_watched_is_switched_to_by_that_run() {
    let (_dir, root) = a_pair();
    let mark = gone_back(&root);
    state(&root).returned_to_left(&mark, DEAD, 80).save(&root).unwrap();
    let r = state(&root).return_pending().cloned().unwrap();
    let mut installs = |_: &str| {
        let s = state(&root);
        install::apply(&s, NEXT, &install::plan(&s, NEXT, true), "package").save(&root).unwrap();
        Verdict::Confirmed
    };
    assert_eq!(return_watch(&root, &r, true, &whole(&root, NEW), &mut installs, &|| 90).unwrap(), ReturnEnd::Replaced);
    assert_eq!(state(&root).attempting.map(|a| a.version), Some(NEXT.to_string()));
    let source = include_str!("../../helper.rs").replace("\r\n", "\n");
    assert!(source.contains("if end == ReturnEnd::Replaced && UpdateState::load(root).is_ok_and(|s| s.attempting.is_some()) {\n                        continue;"));
}
