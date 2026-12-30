//! FR-20.152 (B48): an ask from the server's status page, taken by a run of the helper (`page_ask.rs`).

use super::by_handover_rows::{handed_over, serves, shop, state, turns_to, watched, BEFORE, NEW};
use super::*;

const ASK: &str = "0b8f6c1e-ask-one";

/// The supervisor's status of a server that runs `runs`, whose API says the ask `ask` to go back from `from`.
fn asks(runs: &str, ask: &str, from: &str) -> serde_json::Value {
    serde_json::json!({ "homeVersion": runs, "apiVersion": runs, "api": {
        "fiscalInFlight": 0, "backgroundTasks": 0, "tillTurn": { "held": false, "installSecsAgo": null },
        "wayBackAsk": { "ask": ask, "from": from, "by": "ivan", "reason": "a wrong total\non every receipt" },
    } })
}

fn took(root: &Root, w: &Recorded, quiet: Quiet) -> bool {
    page_ask::take_with(root, w, &mut || quiet, 65).unwrap()
}

/// The same mark as the command's, with the ask's name, and made by the same turn: asked before the stop, watched, returned from.
#[test]
fn an_ask_of_the_page_is_marked_and_made_as_update_back_is() {
    let (_dir, root, open) = back_open();
    let at_the_server = {
        let (_dir, root, _) = back_open();
        // The same state for both, its times too: two made one after the other may fall into two seconds.
        open.save(&root).unwrap();
        back_as(&root, &Recorded { service: Some("1.1.0".into()), ..Recorded::on(&root) }, &[true], Quiet::Idle).0.unwrap();
        state(&root)
    };
    let w = Recorded { says: asks("1.1.0", ASK, "1.1.0"), service: Some("1.1.0".into()), ..Recorded::on(&root) };
    // The run holds its own lock, and starts no other.
    let _run = Lock::helper_run(&root).unwrap();
    assert!(!took(&root, &w, Quiet::Idle));
    assert!(!w.asked().contains(&"start-helper".to_string()), "{:?}", w.asked());
    let s = state(&root);
    let mark = s.going_back.clone().unwrap();
    assert_eq!((mark.by.as_str(), mark.reason.as_str(), mark.ask.as_deref()), ("page:ivan", "a wrong total on every receipt", Some(ASK)));
    assert_eq!((s.asks_taken.clone(), s.last_ask.clone().unwrap().code), (vec![ASK.to_string()], install::ASK_MARKED.to_string()));
    // Nothing else tells the two doors apart.
    let of = |s: &UpdateState| {
        let mut s = s.clone();
        let m = s.going_back.as_mut().unwrap();
        (m.by, m.reason, m.ask) = Default::default();
        (s.asks_taken, s.last_ask) = Default::default();
        // The failed version's time is the second in which it was marked, by the clock.
        for f in &mut s.failed {
            f.reason.clear();
            assert!(std::mem::take(&mut f.at) >= open.confirmation.as_ref().unwrap().at);
        }
        serde_json::to_value(&s).unwrap()
    };
    assert_eq!(of(&s), of(&at_the_server));
    assert_eq!(turn(&root, &w, &mut |_| panic!("not a way back of the helper's own")).unwrap(), Turn::Back(mark));
}

/// Row 91: a copy, while the way back is watched and after the return to the version left, which then runs again.
#[test]
fn a_copy_of_an_ask_taken_changes_nothing() {
    let (_dir, root, _) = back_open();
    let w = Recorded { says: asks("1.1.0", ASK, "1.1.0"), service: Some("1.1.0".into()), ..Recorded::on(&root) };
    assert!(!took(&root, &w, Quiet::Idle));
    let marked = state(&root);
    assert!(!took(&root, &w, Quiet::Idle));
    assert_eq!(state(&root), marked);
    let returned = marked.returned_to_left(marked.going_back.as_ref().unwrap(), "it does not run", 70);
    returned.save(&root).unwrap();
    assert_eq!(returned.current, "1.1.0");
    assert!(!took(&root, &w, Quiet::Idle));
    assert_eq!(state(&root), returned);
}

/// What is refused is acknowledged with its code, and nothing is gone back from.
#[test]
fn an_ask_that_is_refused_is_acknowledged_with_why() {
    let gone = |root: &Root| std::fs::remove_file(root.exe_of("1.0.0")).unwrap();
    let line = |root: &Root| with_lines(root, "1.1.0", serde_json::json!({ "readsBack": "1.0.5" }));
    let settled = |root: &Root| {
        let mut s = state(root);
        s.settle(60, "a person").unwrap();
        s.save(root).unwrap();
    };
    let nothing = |_: &Root| {};
    type Before<'a> = &'a dyn Fn(&Root);
    let cases: [(&str, &str, Quiet, Before); 5] = [
        ("other_version", "1.0.0", Quiet::Idle, &nothing),
        ("in_flight", "1.1.0", Quiet::GaveUp { fiscal: 1, tasks: 0 }, &nothing),
        ("not_whole", "1.1.0", Quiet::Idle, &gone),
        ("cannot_read", "1.1.0", Quiet::Idle, &line),
        ("settled", "1.1.0", Quiet::Idle, &settled),
    ];
    for (code, from, quiet, before) in cases {
        let (_dir, root, _) = back_open();
        before(&root);
        let was = state(&root);
        let w = Recorded { says: asks("1.1.0", ASK, from), service: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert!(!took(&root, &w, quiet), "{code}");
        let s = state(&root);
        let last = s.last_ask.clone().unwrap();
        assert_eq!((last.ask.as_str(), last.at, last.code.as_str(), last.said.is_empty()), (ASK, 65, code, false));
        assert_eq!(s.asks_taken, [ASK]);
        assert_eq!(UpdateState { asks_taken: vec![], last_ask: None, ..s }, was, "{code}");
    }
}

/// What is of the moment leaves the ask standing: an API that fell silent, a till in its turn, a switch that is watched.
#[test]
fn an_ask_that_something_of_the_moment_holds_stands() {
    let (_dir, root, open) = back_open();
    let world = |says| Recorded { says, service: Some("1.1.0".into()), ..Recorded::on(&root) };
    assert!(took(&root, &world(asks("1.1.0", ASK, "1.1.0")), Quiet::NoAnswer), "nobody answers the second question");
    let mut in_turn = asks("1.1.0", ASK, "1.1.0");
    in_turn["api"]["tillTurn"] = serde_json::json!({ "held": true, "installSecsAgo": 30 });
    assert!(took(&root, &world(in_turn), Quiet::Idle));
    assert_eq!(state(&root), open);
    let watched = install::apply(&open, "1.2.0", &Plan::Attempt { from: "1.1.0".into() }, "helper");
    watched.save(&root).unwrap();
    assert!(took(&root, &world(asks("1.1.0", ASK, "1.1.0")), Quiet::Idle), "an update is on");
    assert_eq!(state(&root), watched);
}

/// Taken back, or ended by its hour, since the run read it, through either way it is marked: nothing is marked, nor taken. With
/// no answer nothing is marked either, and it is tried again.
#[test]
fn an_ask_that_ended_since_it_was_read_is_never_marked() {
    for stands_still in [Some(false), None] {
        let (_dir, root, open) = back_open();
        let w = Recorded { says: asks("1.1.0", ASK, "1.1.0"), service: Some("1.1.0".into()), stands_still, ..Recorded::on(&root) };
        match page_ask::take_with(&root, &w, &mut || Quiet::Idle, 65) {
            Ok(waits) => assert!(waits && stands_still.is_some()),
            Err(e) => assert!(stands_still.is_none() && e.downcast_ref::<install::NotGoneBack>().is_none(), "of the moment: {e:#}"),
        }
        assert_eq!((state(&root), w.asked().contains(&"take-up".to_string())), (open, true));

        let (_dir, root) = a_pair();
        watched(&root);
        let was = state(&root);
        let mut says = handed_over();
        says["api"] = asks(NEW, ASK, NEW)["api"].clone();
        let w = Recorded { says, service: Some(NEW.into()), answers: Some(BEFORE.into()), stands_still, ..shop(&root, &[serves(NEW), serves(BEFORE)]) };
        let _ = page_ask::take_with(&root, &w, &mut || Quiet::Idle, 65);
        assert_eq!((state(&root), w.asked().contains(&"take-up".to_string())), (was, true));
    }
}

/// A till that took its turn while the run waited for a receipt: nothing is marked, and the ask is not taken up, so that a person
/// can still take it back.
#[test]
fn a_till_that_took_its_turn_meanwhile_holds_the_ask() {
    let in_turn = |mut says: serde_json::Value| {
        says["api"]["tillTurn"] = serde_json::json!({ "held": true, "installSecsAgo": null });
        Some(says)
    };
    let (_dir, root, open) = back_open();
    let says = asks("1.1.0", ASK, "1.1.0");
    let w = Recorded { says_under_the_lock: in_turn(says.clone()), says, service: Some("1.1.0".into()), ..Recorded::on(&root) };
    assert!(took(&root, &w, Quiet::Idle), "it stands");
    assert_eq!((state(&root), w.asked().contains(&"take-up".to_string())), (open, false));

    let (_dir, root) = a_pair();
    watched(&root);
    let was = state(&root);
    let mut says = handed_over();
    says["api"] = asks(NEW, ASK, NEW)["api"].clone();
    let w = Recorded { says_under_the_lock: in_turn(says.clone()), says, service: Some(NEW.into()), answers: Some(BEFORE.into()), ..shop(&root, &[serves(NEW), serves(BEFORE)]) };
    assert!(took(&root, &w, Quiet::Idle), "it stands");
    assert_eq!((state(&root), w.asked().contains(&"take-up".to_string())), (was, false));
}

/// The command at the server asks nobody: its person is there.
#[test]
fn the_command_takes_no_ask_up() {
    let (_dir, root, _) = back_open();
    let w = Recorded { service: Some("1.1.0".into()), stands_still: None, ..Recorded::on(&root) };
    back_as(&root, &w, &[true], Quiet::Idle).0.unwrap();
    assert!(state(&root).going_back.is_some() && !w.asked().contains(&"take-up".to_string()));
}

/// Inside the watch of a handover it is the handover in reverse, as at the server, with nothing stopped.
#[test]
fn an_ask_inside_the_watch_of_a_handover_goes_back_by_one() {
    let (_dir, root) = a_pair();
    watched(&root);
    let mut says = handed_over();
    says["api"] = asks(NEW, ASK, NEW)["api"].clone();
    let w = Recorded { says, service: Some(NEW.into()), answers: Some(BEFORE.into()), ..shop(&root, &[serves(NEW), serves(BEFORE)]) };
    assert!(!took(&root, &w, Quiet::Idle));
    assert!(state(&root).going_back.unwrap().by_handover());
    assert_eq!(turns_to(&root, &w), Turn::Done);
    assert_eq!((state(&root).current.as_str(), state(&root).going_back), (BEFORE, None));
}

/// The service's own account writes the API's status: what is no ask is never kept in the update state.
#[test]
fn what_is_no_ask_is_not_read_as_one() {
    let of = |ask: &str, from: &str| page_ask::PageAsk::of(&asks("1.1.0", ask, from)["api"]);
    assert!(of(ASK, "1.1.0").is_some());
    for (ask, from) in [("", "1.1.0"), ("short", "1.1.0"), (&*"a".repeat(65), "1.1.0"), ("an ask\nof two lines", "1.1.0"), (ASK, ""), (ASK, "../../x")] {
        assert_eq!(of(ask, from), None, "{ask:?} {from:?}");
    }
    assert_eq!(page_ask::PageAsk::of(&serde_json::Value::Null), None);
}

/// The supervisor's status of a server that runs `runs`, whose API says a settle of `version` asked on lgrai.app.
fn settles(runs: &str, version: &str, ways_back: u64) -> serde_json::Value {
    serde_json::json!({ "homeVersion": runs, "apiVersion": runs, "api": { "settleAsk": { "ask": ASK, "version": version, "waysBack": ways_back, "by": "ivan" } } })
}

/// FR-20.153: the settle of lgrai.app's page ends the days as the command's does, once; and every refusal of it is acknowledged
/// and changes nothing else.
#[test]
fn a_settle_from_the_cloud_ends_the_days_or_says_why_not() {
    let settle = |root: &Root, says: serde_json::Value| {
        let w = Recorded { says, ..Recorded::on(root) };
        let _run = Lock::helper_run(root).unwrap();
        assert!(!page_ask::settle_with(root, &w, Duration::ZERO, 70).unwrap());
        (state(root), w.asked())
    };
    let (_dir, root, _) = back_open();
    let before = state(&root);
    let (s, asked) = settle(&root, settles("1.1.0", "1.1.0", 0));
    assert_eq!((s.way_back("1.1.0"), s.last_ask.clone().unwrap().code.as_str(), s.asks_taken.clone()), (install::WayBack::Settled, install::ASK_SETTLED, vec![ASK.to_string()]));
    assert_eq!(s.confirmation.as_ref().unwrap().settled_by.as_deref(), Some("cloud:ivan"));
    assert!(asked.contains(&"take-up".to_string()) && before.asks_taken.is_empty(), "{asked:?}");
    // A copy of it writes nothing.
    assert_eq!(settle(&root, settles("1.1.0", "1.1.0", 0)).0, s);

    let refused = |change: &dyn Fn(&mut UpdateState), says: serde_json::Value| {
        let (_dir, root, _) = back_open();
        let mut s = state(&root);
        change(&mut s);
        s.save(&root).unwrap();
        let (after, asked) = settle(&root, says);
        assert!(!asked.contains(&"take-up".to_string()), "{asked:?}");
        let code = after.last_ask.clone().unwrap().code;
        assert_eq!(UpdateState { asks_taken: s.asks_taken.clone(), last_ask: s.last_ask.clone(), ..after }, s, "nothing but the acknowledgement");
        code
    };
    let same: &dyn Fn(&mut UpdateState) = &|_| {};
    assert_eq!(refused(same, settles("1.1.0", "1.0.0", 0)), "other_version");
    assert_eq!(refused(same, settles("1.0.0", "1.1.0", 0)), "other_version", "another version's API serves");
    // Row 91: asked before a way back, and let through after the return to the version left, which runs again.
    assert_eq!(refused(&|s| s.ways_back = 1, settles("1.1.0", "1.1.0", 0)), "went_back_since");
    // Row 66: before the confirmation.
    assert_eq!(refused(&|s| s.confirmation = None, settles("1.1.0", "1.1.0", 0)), "settled", "a state from before the days were counted");
    assert_eq!(refused(&|s| s.attempting = Some(install::Attempt { version: "1.1.0".into(), from: "1.0.0".into(), at: 1, by: "package".into() }), settles("1.1.0", "1.1.0", 0)), "not_confirmed");
}

/// A missing state is a person's at the machine alone, and an API that does not say whether the settle stands settles nothing.
#[test]
fn a_settle_from_the_cloud_never_makes_a_state_nor_acts_unheard() {
    let (_dir, root, _) = back_open();
    let before = state(&root);
    let w = Recorded { says: settles("1.1.0", "1.1.0", 0), stands_still: Some(false), ..Recorded::on(&root) };
    assert!(!page_ask::settle_with(&root, &w, Duration::ZERO, 70).unwrap());
    assert_eq!(state(&root), before, "it was taken back since this run read it");
    std::fs::remove_file(root.state_file()).unwrap();
    assert!(!page_ask::settle_with(&root, &Recorded { says: settles("1.1.0", "1.1.0", 0), ..Recorded::on(&root) }, Duration::ZERO, 70).unwrap());
    assert!(!root.state_file().exists());
}

#[test]
fn a_way_back_asked_on_the_cloud_is_marked_as_such() {
    let (_dir, root, _) = back_open();
    let mut says = asks("1.1.0", ASK, "1.1.0");
    says["api"]["wayBackAsk"]["cloud"] = true.into();
    assert!(!took(&root, &Recorded { says, service: Some("1.1.0".into()), ..Recorded::on(&root) }, Quiet::Idle));
    assert_eq!(state(&root).going_back.unwrap().by, "cloud:ivan");
}

/// Row 91: a way back asked before one that was made and returned from, whose version runs again. One that names no count, of an API
/// from before it did, is judged by its name and version alone.
#[test]
fn an_ask_from_before_a_way_back_that_was_returned_from_is_not_made() {
    for (told, code, ways) in [(Some(0), "went_back_since", 1), (Some(1), install::ASK_MARKED, 2), (None, install::ASK_MARKED, 2)] {
        let (_dir, root, _) = back_open();
        let page = Recorded { says: asks("1.1.0", ASK, "1.1.0"), service: Some("1.1.0".into()), ..Recorded::on(&root) };
        assert!(!took(&root, &page, Quiet::Idle));
        let marked = state(&root);
        marked.returned_to_left(marked.going_back.as_ref().unwrap(), "it does not run", 70).return_judged(70, Ok(()), 80).save(&root).unwrap();

        let mut says = asks("1.1.0", "an-ask-from-before", "1.1.0");
        if let Some(told) = told {
            says["api"]["wayBackAsk"]["waysBack"] = told.into();
        }
        assert!(!took(&root, &Recorded { says, service: Some("1.1.0".into()), ..Recorded::on(&root) }, Quiet::Idle));
        let s = state(&root);
        assert_eq!((s.last_ask.unwrap().code.as_str(), s.ways_back, s.going_back.is_some()), (code, ways, ways == 2), "{told:?}");
    }
}
