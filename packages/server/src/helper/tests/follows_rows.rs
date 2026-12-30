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
    assert!(!install::StartOwed::is_there(&root), "made: a person's stop after it is not undone");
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

/// A stop that is at work after the restart was asked (a Z report of half an hour) is waited for past the minute of one that is lost.
#[test]
fn a_stop_at_work_is_waited_for_past_the_minute_of_a_lost_one() {
    let (_dir, root) = a_pair();
    let mut stops = clean();
    stops["api"]["ok"] = false.into();
    let w = Recorded { after_restart: Some((stops, 75, serde_json::Value::Null)), ..waits(&root) };
    assert_eq!(asks_once(&root, &w), (true, true));
    assert_eq!((w.paused.get().as_secs(), error(&root)), (75, None));
}

/// The helper is killed between the stop and the start of the restart (Windows). Its next run starts the service, and watches it:
/// a version that ran well is not failed by a stop nobody ended.
#[test]
fn a_helper_killed_between_its_stop_and_its_start_leaves_a_start_that_the_next_run_makes() {
    let (_dir, root) = a_pair();
    let w = Recorded { killed: Some("restart"), ..waits(&root) };
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| asks_once(&root, &w))).is_err());
    assert!(!w.running() && install::StartOwed::is_there(&root));
    let next = Recorded { says: serde_json::Value::Null, running: false, service: Some(NEW.into()), ..shop(&root, &[]) };
    assert!(matches!(turns_to(&root, &next), Turn::Attempt(a) if a.version == NEW));
    assert_eq!((next.asked(), next.running()), (vec!["point-helper 1.0.0".to_string(), "restart".to_string()], true));
    assert!(!state(&root).has_failed(NEW) && !install::StartOwed::is_there(&root));
    // Refused: it stays owed, and the run waits to try again.
    install::StartOwed::note(&root);
    let refused = Recorded { fail_restart: true, says: serde_json::Value::Null, running: false, service: Some(NEW.into()), ..shop(&root, &[]) };
    assert!(matches!(turns_to(&root, &refused), Turn::Waits(_)));
    assert!(install::StartOwed::is_there(&root));
    // A server that runs is owed nothing, and is not restarted; and one that a person stopped is not started for no reason.
    let runs = Recorded { service: Some(NEW.into()), answers: Some(NEW.into()), ..waits(&root) };
    assert!(matches!(turns_to(&root, &runs), Turn::Attempt(_)));
    never_stopped(&runs);
    assert!(!install::StartOwed::is_there(&root));
    let stopped = Recorded { says: serde_json::Value::Null, running: false, service: Some(NEW.into()), ..shop(&root, &[]) };
    turns_to(&root, &stopped);
    never_stopped(&stopped);
}

/// The same of the switches that stop first and then point: killed at the stop or at the start, the next run ends with the version
/// the state names started, whichever pointer was moved.
#[test]
fn a_helper_killed_inside_any_switch_leaves_a_start_that_the_next_run_makes() {
    for killed in ["stop", "restart"] {
        for back in [false, true] {
            let (_dir, root) = a_pair();
            let was = UpdateState::load(&root).unwrap();
            let w = Recorded { killed: Some(killed), ..Recorded::on(&root) };
            let ends = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                if back {
                    let attempt = watched(&root);
                    go_back(&root, &state(&root), &attempt, "it restarted 3 times", &w).map(|_| ())
                } else {
                    switch_to_offered(&root, NEW, &w).map(|_| ())
                }
            }));
            assert!(ends.is_err() && !w.running(), "{killed} {back}");
            assert_ne!(state(&root), was);
            let names = w.service_version(&root);
            let next = Recorded { says: serde_json::Value::Null, running: false, service: names, ..shop(&root, &[]) };
            turn(&root, &next, &mut |_| {}).unwrap();
            assert!(next.running() && !install::StartOwed::is_there(&root), "{killed} {back}: {:?}", next.asked());
            assert_eq!(next.service_version(&root), Some(state(&root).current), "{killed} {back}");
            assert_eq!(state(&root).current, if back { BEFORE } else { NEW });
        }
    }
}

/// systemd's bus is away at the restart: refused, and asked for once. The server that answers is not taken for stopped by the next
/// turn, which would ask again with no gate; it is watched on, and the restart waits for its gate.
#[test]
fn a_restart_refused_while_the_bus_is_away_is_asked_for_once() {
    let restarts = |w: &Recorded| w.asked().iter().filter(|a| *a == "restart").count();
    let (_dir, root) = a_pair();
    let away = Recorded { fail_restart: true, bus_away: true, linux: true, ..waits(&root) };
    assert_eq!(asks_once(&root, &away), (true, true));
    for _ in 0..3 {
        assert!(matches!(turns_to(&root, &away), Turn::Attempt(a) if a.version == NEW));
    }
    assert_eq!((restarts(&away), state(&root).serving), (1, None), "{:?}", away.asked());
    assert!(!install::StartOwed::is_there(&root));

    // The server gives no answer either: nothing is known, so nothing is asked, and the run waits to look again.
    let (_dir, root) = a_pair();
    let silent = Recorded { fail_restart: true, bus_away: true, linux: true, answers: None, ..waits(&root) };
    assert_eq!(asks_once(&root, &silent), (true, true));
    for _ in 0..3 {
        assert!(matches!(turns_to(&root, &silent), Turn::Waits(_)));
    }
    assert_eq!((restarts(&silent), state(&root).has_failed(NEW)), (1, false), "{:?}", silent.asked());
    // It answers again: watched, and owed nothing.
    let answers = Recorded { bus_away: true, ..again(&root) };
    assert!(matches!(turns_to(&root, &answers), Turn::Attempt(_)));
    never_stopped(&answers);
    assert_eq!((state(&root).serving, install::StartOwed::is_there(&root)), (None, false));
    // Or the bus is back, and says that it is down: the start that is owed is made.
    install::StartOwed::note(&root);
    let down = Recorded { running: false, answers: None, ..again(&root) };
    assert!(matches!(turns_to(&root, &down), Turn::Attempt(_)));
    assert_eq!(restarts(&down), 1);
}
/// The machine of [`waits`] at a later turn, the state as it is.
fn again(root: &Root) -> Recorded {
    Recorded { says: clean(), service: Some(NEW.into()), answers: Some(NEW.into()), ..shop(root, &[]) }
}

/// The bus goes and comes within the looks at one service: only looks that were answered say that it stays down.
#[test]
fn a_service_is_down_only_by_looks_that_were_answered() {
    let (_dir, root) = a_pair();
    let looks = |away: std::ops::Range<u64>| {
        let w = Recorded { running: false, away_at: away, ..Recorded::on(&root) };
        (w.stays_down(), w.paused.get().as_secs())
    };
    assert_eq!(looks(0..0), (Look::Down, 15));
    assert_eq!(looks(0..100), (Look::Unknown, 15));
    // Back in the last second: systemd's own restart may be under way, so it is looked at for as long again.
    assert_eq!(looks(0..14), (Look::Down, 29));
    // Down before it too: what was seen before the bus went counts no more.
    assert_eq!(looks(5..8), (Look::Down, 23));
}

/// A watch during which systemd cannot be asked for longer than a service may be down goes by what the supervisor says of itself.
#[test]
fn a_watch_while_the_bus_is_away_fails_no_version_that_serves() {
    let t = Tuning::default();
    let away = || Err(anyhow::anyhow!("Failed to connect to bus"));
    let status = |under: &str, pid: u32, up: u64, exits: u32| {
        let api_watch = serde_json::json!({ "exits": exits, "exitSecsAgo": vec![up; exits as usize] });
        Some(serde_json::json!({ "homeVersion": under, "apiVersion": NEW, "pid": pid, "uptimeSecs": up, "api": { "ok": true, "uptimeSecs": up }, "apiWatch": api_watch }))
    };
    let look = |w: &mut Watch, at: u64, observed: Result<Observed>, says: Option<serde_json::Value>| {
        let (o, h) = seen(observed, &|| says.clone());
        w.step(at, o, h, &t)
    };
    // The whole of it, from its start to its confirmation, and the version handed over to.
    let mut w = Watch::new(NEW);
    for at in 0..t.clean_secs {
        assert_eq!(look(&mut w, at, away(), status(NEW, 7, at, 0)), Verdict::Wait, "{at}");
    }
    assert_eq!(look(&mut w, t.clean_secs, away(), status(NEW, 7, t.clean_secs, 0)), Verdict::Confirmed);
    assert_eq!(look(&mut Watch::new(NEW), 1, away(), Some(clean())), Verdict::LeftToTheSupervisor);

    // Its API exited twice, and the bus goes and comes: each exit counts once, as under one supervisor process.
    let mut w = Watch::new(NEW);
    for at in 0..40 {
        let observed = if at % 2 == 0 { Ok(up_linux(7, 0)) } else { away() };
        assert_eq!(look(&mut w, at, observed, status(NEW, 7, at, t.crash_limit - 1)), Verdict::Wait, "{at}");
    }
    // The supervisor started again meanwhile, which systemd counts once it can be asked.
    let mut w = Watch::new(NEW);
    for at in 0..20 {
        let (pid, observed) = if at < 3 { (7, Ok(up_linux(7, 0))) } else { (8 + at as u32 / 6, away()) };
        assert_eq!(look(&mut w, at, observed, status(NEW, pid, 1, 0)), Verdict::Wait, "{at}");
    }
    assert!(matches!(look(&mut w, 21, Ok(up_linux(12, t.crash_limit)), status(NEW, 12, 1, 0)), Verdict::Failed(why) if why.contains("restarted")));

    // Nothing says anything: no verdict within the time a service may be down, and the watch's deadline holds.
    let mut w = Watch::new(NEW);
    for at in 0..t.deadline_secs {
        assert_eq!(look(&mut w, at, away(), None), Verdict::Wait, "{at}");
    }
    assert!(matches!(look(&mut w, t.deadline_secs, away(), None), Verdict::Failed(_)));
    // Down by its word, as before.
    let mut w = Watch::new(NEW);
    look(&mut w, 0, Ok(DOWN), None);
    assert!(matches!(look(&mut w, t.down_secs, Ok(DOWN), None), Verdict::Failed(why) if why.contains("not been running")));
}

/// A note of a start owed that nobody took away for a day: the server that is down since was stopped by a person.
#[test]
fn a_start_owed_for_longer_than_a_day_is_not_made() {
    let day = 24 * 3600;
    for (age, starts) in [(60, true), (day - 60, true), (day + 60, false), (30 * day, false), (-60, true), (-2 * day, false)] {
        let (_dir, root) = a_pair();
        std::fs::create_dir_all(root.update()).unwrap();
        std::fs::write(root.update().join("start-owed"), (install::now_secs() - age).to_string()).unwrap();
        let down = Recorded { running: false, answers: None, says: serde_json::Value::Null, service: Some(BEFORE.into()), ..shop(&root, &[]) };
        assert_eq!(turns_to(&root, &down), Turn::Nothing);
        assert_eq!((down.running(), install::StartOwed::is_there(&root)), (starts, false), "{age}");
    }
    // Cut short by the power: as old as its file.
    let (_dir, root) = a_pair();
    std::fs::create_dir_all(root.update()).unwrap();
    std::fs::write(root.update().join("start-owed"), "").unwrap();
    let down = Recorded { running: false, answers: None, says: serde_json::Value::Null, service: Some(BEFORE.into()), ..shop(&root, &[]) };
    turns_to(&root, &down);
    assert!(down.running());
}

/// The next run of a killed helper comes by itself: its own restart is on before the service is stopped, and stays on until the
/// start is made. Windows' service manager starts nothing else.
#[test]
fn a_helper_killed_after_its_stop_is_started_again_by_its_service_manager() {
    for back in [false, true] {
        for killed in ["stop", "restart"] {
            let (_dir, root) = a_pair();
            let attempt = if back { Some(watched(&root)) } else { None };
            let w = Recorded { killed: Some(killed), ..Recorded::on(&root) };
            let ends = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match &attempt {
                Some(a) => go_back(&root, &state(&root), a, "it restarted 3 times", &w).map(|_| ()),
                None => switch_to_offered(&root, NEW, &w).map(|_| ()),
            }));
            assert!(ends.is_err() && !w.running());
            assert_eq!(w.kept.borrow().last(), Some(&true), "{killed} {back}: on when it was killed");
            // The run that comes keeps it on until it made the start.
            let kept = |root: &Root| {
                let mut on = None;
                keep_restart(root, &mut |o| {
                    on = Some(o);
                    Ok(true)
                });
                on
            };
            assert_eq!(kept(&root), Some(true), "{killed} {back}: the next run");
            let next = Recorded { says: serde_json::Value::Null, running: false, service: w.service_version(&root), ..shop(&root, &[]) };
            turn(&root, &next, &mut |_| {}).unwrap();
            assert!(next.running());
            assert_eq!(kept(&root), Some(!back), "{killed} {back}: an attempt is watched, a way back is made");
        }
    }
}

/// A start that is owed while the version before serves on (killed before a restart that never came): it is another version's,
/// under tills that are open. Never restarted by the note, which knows no gate; the watch says that its restart was lost.
#[test]
fn a_start_owed_restarts_no_other_version_that_serves_while_an_attempt_is_watched() {
    let (_dir, root) = a_pair();
    watched(&root);
    install::StartOwed::note(&root);
    let w = Recorded { linux: true, service: Some(NEW.into()), answers: Some(BEFORE.into()), ..shop(&root, &[]) };
    assert!(matches!(turns_to(&root, &w), Turn::Attempt(a) if a.version == NEW));
    never_stopped(&w);
    assert!(!install::StartOwed::is_there(&root));
}

/// A state that is lost while the restart is owed: nobody's word settles a version whose supervisor has not run.
#[test]
fn a_lost_state_is_not_settled_while_the_restart_is_owed() {
    let (_dir, root) = a_pair();
    std::fs::remove_file(root.state_file()).unwrap();
    let settles = |under: Option<&str>| {
        let serving = || Some(Serving { version: NEW.into(), uptime_secs: 9_000, api_serving_secs: 400, under: under.map(str::to_string) });
        settle_missing(&root, 5, &Asked { by: "person:ann", serving: &serving, pointed: &|| Some(NEW.into()), tuning: Tuning::default(), patience: Duration::ZERO })
    };
    let why = settles(Some(BEFORE)).unwrap_err().to_string();
    assert!(why.contains(BEFORE) && why.contains("restart the service"), "{why}");
    assert!(!root.state_file().exists());
    // What stands in the way after that is the bundle's own check, as before.
    assert!(!settles(None).is_err_and(|e| e.to_string().contains("supervisor of")));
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

    // Another mark than the one that was watched, of the supervisor's own too: not made by the run that watched the one before.
    let (_dir, root) = a_pair();
    let w = back(&root);
    let Turn::Back(mark) = turns_to(&root, &w) else { panic!() };
    let w = back_says(&root, own());
    assert!(!follows::own_way_back_made(&root, &install::GoingBack { at: mark.at + 1, ..mark.clone() }, &mut false, &w).unwrap());
    assert_eq!(w.asked(), Vec::<String>::new());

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
