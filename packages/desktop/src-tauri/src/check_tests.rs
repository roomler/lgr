//! The table of the design page ("The check after an update"), cell by cell, on doubles.

use super::*;

const T0: i64 = 1_800_000_000;
const UP: i64 = 50_000;

fn at(secs: i64) -> Moment {
    Moment { at: T0 + secs, uptime: Some(UP + secs) }
}

/// X as it should be: the page came, the window was open, one device registered that answered.
fn good() -> Snapshot {
    Snapshot {
        from: "1.0.0".into(),
        to: "1.1.0".into(),
        turn: Some("T1".into()),
        taken: at(0),
        server_build: Some("b1".into()),
        page: true,
        window: true,
        devices: vec![DeviceBefore { id: "d1".into(), registered: true, port_shown: true, answered_secs_ago: Some(60) }],
    }
}

fn page() -> PageLook {
    PageLook { direct: true, through: true, build: Some("b1".into()), window: Window::Loaded }
}

fn device() -> DeviceLook {
    DeviceLook { id: "d1".into(), port: true, port_shown: true, registered: true, answered: true, ..Default::default() }
}

fn looks(page: PageLook, devices: &[DeviceLook]) -> Looks {
    Looks { page, devices: Some(devices.to_vec()), unread: None }
}

/// A till in its trial of 1.1.0, its page up 30 seconds after X's snapshot.
struct Till {
    c: CheckState,
    w: Watch,
    t: i64,
    /// The wall clock's own step.
    clock: i64,
    /// The machine's last boot, if it booted in the trial.
    boot: Option<i64>,
}

impl Till {
    fn after(snapshot: Option<Snapshot>) -> Self {
        let mut c = CheckState { snapshot, ..Default::default() };
        c.begin("1.1.0", "1.0.0", None, at(30));
        Self { c, w: Watch::default(), t: 30, clock: 0, boot: None }
    }

    fn now(&self) -> Moment {
        Moment { at: T0 + self.t + self.clock, uptime: Some(self.boot.map_or(UP + self.t, |b| 40 + self.t - b)) }
    }

    fn look(&mut self, l: &Looks) -> Judged {
        let now = self.now();
        judge(self.c.trial.as_mut().unwrap(), &mut self.w, l, now, self.t)
    }

    /// Looks every 3 seconds for `secs`: the first new verdict, and when it came (since the start).
    fn run(&mut self, l: &Looks, secs: i64) -> Option<(Outcome, i64)> {
        let until = self.t + secs;
        while self.t < until {
            let j = self.look(l);
            if let Some(o) = self.c.take(&j, None, format!("id{}", self.t), "now".into()) {
                return Some((o, self.t - 30));
            }
            self.t += 3;
        }
        None
    }

    /// The shell starts again on this machine; `boot`: the machine did.
    fn restart(&mut self, boot: bool) {
        let kept = serde_json::to_string(&self.c).unwrap();
        self.c = serde_json::from_str(&kept).unwrap();
        self.w = Watch::default();
        if boot {
            self.boot = Some(self.t);
        }
        let now = self.now();
        self.c.begin("1.1.0", "1.0.0", None, now);
    }
}

fn said(c: &Checked) -> (Said, Option<&str>) {
    (c.result, c.reason.as_deref())
}

const HOUR: i64 = 60 * 60;

#[test]
fn everything_that_worked_works_and_the_version_is_proven_at_once() {
    let mut t = Till::after(Some(good()));
    assert_eq!(t.run(&looks(page(), &[device()]), HOUR), Some((Outcome::Proven, 0)));
    let r = t.c.report.unwrap();
    assert_eq!((r.version.as_str(), r.from.as_deref(), r.turn.as_deref()), ("1.1.0", Some("1.0.0"), Some("T1")));
    assert_eq!((said(&r.checks.page), said(&r.checks.bridge), said(&r.checks.printer)), ((Said::Passed, None), (Said::Passed, None), (Said::Passed, None)));
}

/// The page's row of the table.
#[test]
fn the_page_cell_by_cell() {
    let through = |through, window| PageLook { through, window, ..page() };
    let away = PageLook { window: Window::Loading, ..Default::default() };
    let changed = PageLook { build: Some("b2".into()), ..page() };
    let not = |s: Snapshot, l: PageLook| {
        let mut t = Till::after(Some(s));
        let j = t.look(&looks(l.clone(), &[device()]));
        (j.checks.page.reason, t.run(&looks(l, &[device()]), HOUR))
    };
    let no_window = Snapshot { window: false, ..good() };
    // Passed, with the window open and loaded, or not open as under X.
    assert_eq!(not(no_window.clone(), through(true, Window::Absent)).1, Some((Outcome::Proven, 0)));
    // Failed: the server answers, and the page did not come for the whole window; or the window's
    // own page, open under X, did not finish loading.
    assert_eq!(not(good(), through(false, Window::Absent)).1, Some((Outcome::Back, 180)));
    assert_eq!(not(good(), through(true, Window::Loading)).1, Some((Outcome::Back, 180)));
    // The window that was open under X could not be made.
    assert_eq!(not(good(), through(true, Window::NotMade)).1, Some((Outcome::Back, 180)));
    // Not made, and never failed: held 15 minutes from the install (870 s after its page).
    let held = Some((Outcome::Held, 870));
    assert_eq!(not(good(), away), (Some("server_away".into()), held));
    assert_eq!(not(good(), changed), (Some("server_changed".into()), held));
    assert_eq!(not(Snapshot { page: false, ..good() }, through(false, Window::Absent)), (Some("not_before".into()), held));
    for w in [Window::Loading, Window::NotMade] {
        assert_eq!(not(no_window.clone(), through(true, w)), (Some("not_before".into()), held));
    }
    // Closed by a person: asked again, never failed, and passed once it is open again.
    assert_eq!(not(good(), through(true, Window::Absent)), (Some("window_closed".into()), held));
    let mut t = Till::after(Some(good()));
    assert_eq!(t.run(&looks(through(true, Window::Absent), &[device()]), 5 * HOUR).map(|(o, _)| o), Some(Outcome::Held));
    assert_eq!(t.run(&looks(through(true, Window::Absent), &[device()]), 5 * HOUR), None, "it has still shown no page");
    assert_eq!(t.run(&looks(page(), &[device()]), 60).map(|(o, _)| o), Some(Outcome::Proven));
}

/// The bridge's row, and what each reason does to the verdict.
#[test]
fn the_bridge_cell_by_cell() {
    let off = DeviceLook { registered: false, answered: false, ..device() };
    let run = |s: Snapshot, p: PageLook, d: Vec<DeviceLook>| {
        let mut t = Till::after(Some(s));
        let l = looks(p, &d);
        let j = t.look(&l);
        (j.checks.bridge.reason, t.run(&l, HOUR))
    };
    // Failed: the port is there, the hub answers, and it did not register for the whole window.
    assert_eq!(run(good(), page(), vec![off.clone()]).1, Some((Outcome::Back, 180)));
    // For good: no hindrance.
    assert_eq!(run(good(), page(), vec![]), (Some("no_device".into()), Some((Outcome::Proven, 0))));
    assert_eq!(run(good(), page(), vec![DeviceLook { unassigned: true, ..off.clone() }]), (Some("no_device".into()), Some((Outcome::Proven, 0))));
    assert_eq!(run(good(), page(), vec![DeviceLook { port: false, port_shown: false, ..off.clone() }]), (Some("no_port".into()), Some((Outcome::Proven, 0))));
    // Asked again until the verdict is held.
    let held = Some((Outcome::Held, 870));
    assert_eq!(run(good(), page(), vec![DeviceLook { elsewhere: true, ..off.clone() }]), (Some("held_elsewhere".into()), held));
    let mut never = good();
    never.devices[0].registered = false;
    assert_eq!(run(never, page(), vec![off.clone()]), (Some("not_before".into()), held));
    assert_eq!(run(good(), PageLook::default(), vec![off.clone()]), (Some("server_away".into()), held));
    // The hub's own refusals (rule 11): never watched as failing, however long they stand.
    for why in ["registration_failed", "org_home_elsewhere", "device_taken_off"] {
        let refused = DeviceLook { refused: Some(why), ..off.clone() };
        assert_eq!(run(good(), page(), vec![refused.clone()]), (Some(why.into()), held));
        let mut t = Till::after(Some(good()));
        assert_eq!(t.run(&looks(page(), &[refused]), 400), None);
        assert_eq!(t.run(&looks(page(), &[device()]), 60).map(|(o, _)| o), Some(Outcome::Proven), "{why}");
    }
    // Unplugged: proven but for the printer, once the window gave the port its time.
    assert_eq!(run(good(), page(), vec![DeviceLook { port_shown: false, ..off.clone() }]), (Some("port_gone".into()), Some((Outcome::PrinterOwed, 180))));
    // A port that worked under X without being listed is no port gone.
    let mut by_link = good();
    by_link.devices[0].port_shown = false;
    assert_eq!(run(by_link, page(), vec![DeviceLook { port_shown: false, ..off }]).1, Some((Outcome::Back, 180)));
}

/// The printer's row.
#[test]
fn the_printer_cell_by_cell() {
    // `n` asks of a person's, or of the hub alone.
    let silent = |n| DeviceLook { answered: false, silent: n, asks: n, ..device() };
    let probed = |n| DeviceLook { asks: 0, ..silent(n) };
    let run = |s: Snapshot, d: DeviceLook| {
        let mut t = Till::after(Some(s));
        let l = looks(page(), &[d]);
        let j = t.look(&l);
        (j.checks.printer.reason, t.run(&l, HOUR))
    };
    assert_eq!(run(good(), silent(3)).1, Some((Outcome::Back, 180)));
    assert_eq!(run(good(), silent(2)).1, Some((Outcome::PrinterOwed, 870)), "a person asks: the turn waits for the third");
    assert_eq!(run(good(), probed(500)), (Some("unanswered".into()), Some((Outcome::PrinterOwed, 180))), "the hub's own asks count for nothing");
    // Its port gone since it registered (USB): the cable, whatever was asked. Not where X never saw it listed.
    let gone = DeviceLook { port_shown: false, ..silent(3) };
    assert_eq!(run(good(), gone.clone()), (Some("port_gone".into()), Some((Outcome::PrinterOwed, 180))));
    let mut by_link = good();
    by_link.devices[0].port_shown = false;
    assert_eq!(run(by_link, gone).1, Some((Outcome::Back, 180)));
    assert_eq!(run(good(), silent(0)), (Some("not_asked".into()), Some((Outcome::PrinterOwed, 180))), "nobody asked it: its silence says nothing");
    let ago = |s| {
        let mut g = good();
        g.devices[0].answered_secs_ago = s;
        g
    };
    let owed = (Some("silent_before".into()), Some((Outcome::PrinterOwed, 180)));
    assert_eq!(run(ago(None), silent(30)), owed);
    assert_eq!(run(ago(Some(ANSWERED_SECS)), silent(30)), owed);
    assert_eq!(run(ago(Some(ANSWERED_SECS - 1)), silent(30)).1, Some((Outcome::Back, 180)));
    // The bridge's check was not made: neither is the printer's.
    let mut t = Till::after(Some(good()));
    let j = t.look(&looks(page(), &[DeviceLook { registered: false, elsewhere: true, answered: false, ..device() }]));
    assert_eq!(said(&j.checks.printer), (Said::NotMade, Some("held_elsewhere")));
}

#[test]
fn a_failure_is_watched_without_a_break() {
    let off = looks(page(), &[DeviceLook { registered: false, answered: false, ..device() }]);
    let away = looks(PageLook::default(), &[DeviceLook { registered: false, answered: false, ..device() }]);
    // The server went away in between: the bridge has its whole window again once it answers.
    let mut t = Till::after(Some(good()));
    assert_eq!(t.run(&off, 170), None);
    assert_eq!(t.run(&away, 60), None);
    let back = t.t;
    assert_eq!(t.run(&off, 400).map(|(o, _)| o), Some(Outcome::Back));
    assert!(t.t - back >= WINDOW_SECS, "{}", t.t - back);
    // The machine slept for two hours: what it saw before is no whole window.
    let mut t = Till::after(Some(good()));
    assert_eq!(t.run(&off, 170), None);
    t.t += 2 * HOUR;
    assert_eq!(t.look(&off).outcome, None);
}

#[test]
fn a_shell_from_before_leaves_nothing_to_fail_against() {
    let broken = looks(PageLook { through: false, ..page() }, &[DeviceLook { registered: false, answered: false, silent: 9, ..device() }]);
    let other = Snapshot { to: "1.0.9".into(), ..good() };
    let old = Snapshot { taken: Moment { at: T0 - HOUR, uptime: Some(UP - HOUR) }, ..good() };
    for s in [None, Some(other), Some(old)] {
        let mut t = Till::after(s);
        assert!(t.c.trial.as_ref().unwrap().before.is_none());
        assert_eq!(t.run(&broken, 2 * HOUR), Some((Outcome::Held, 900)));
        let r = t.c.report.clone().unwrap();
        assert!([&r.checks.page, &r.checks.bridge, &r.checks.printer].iter().all(|c| c.result == Said::NotMade));
        // What works is still seen to work.
        assert_eq!(t.run(&looks(page(), &[device()]), 60).map(|(o, _)| o), Some(Outcome::Proven));
    }
    // And a silent printer is owed, not held.
    let mut t = Till::after(None);
    assert_eq!(t.run(&looks(page(), &[DeviceLook { answered: false, silent: 9, ..device() }]), HOUR), Some((Outcome::PrinterOwed, 180)));
}

#[test]
fn held_never_fails_and_ends_at_the_first_look_that_passes() {
    let mut t = Till::after(Some(good()));
    let away = looks(PageLook::default(), &[DeviceLook { registered: false, answered: false, ..device() }]);
    let first = t.run(&away, HOUR);
    assert_eq!(first, Some((Outcome::Held, 870)));
    let held = t.c.report.clone().unwrap().id;
    let broken = looks(page(), &[DeviceLook { registered: false, answered: false, ..device() }]);
    assert_eq!(t.run(&broken, 2 * HOUR), None, "past the 15 minutes nothing worked minutes ago");
    assert_eq!(t.run(&looks(page(), &[device()]), 60).map(|(o, _)| o), Some(Outcome::Proven));
    assert_ne!(t.c.report.unwrap().id, held, "a changed verdict has an id of its own");
}

#[test]
fn a_printer_owed_answers_or_leaves_three_asks_unanswered_within_the_hour() {
    let gone = DeviceLook { registered: false, port_shown: false, answered: false, ..device() };
    let owed = || {
        let mut t = Till::after(Some(good()));
        assert_eq!(t.run(&looks(page(), std::slice::from_ref(&gone)), HOUR), Some((Outcome::PrinterOwed, 180)));
        t
    };
    let mut t = owed();
    assert_eq!(t.run(&looks(page(), &[device()]), 60).map(|(o, _)| o), Some(Outcome::Proven));
    // Plugged in again: two asks unanswered are not enough, three over a whole window are.
    let silent = |n| looks(page(), &[DeviceLook { answered: false, silent: n, asks: n, ..device() }]);
    let mut t = owed();
    assert_eq!(t.run(&silent(2), 600), None);
    assert_eq!(t.run(&silent(3), 600).map(|(o, _)| o), Some(Outcome::Back));
    // The hour from the install is over: it stays owed until it answers.
    for (at, want) in [(ANSWERED_SECS - 300, Some(Outcome::Back)), (ANSWERED_SECS - 100, None), (10 * HOUR, None)] {
        let mut t = owed();
        t.t = at;
        assert_eq!(t.run(&silent(3), 2 * HOUR).map(|(o, _)| o), want, "{at}");
        if want.is_none() {
            assert_eq!(t.run(&looks(page(), &[device()]), 60).map(|(o, _)| o), Some(Outcome::Proven));
        }
    }
    // Across a boot the hour is the wall clock's.
    for (off_for, want) in [(600, Some(Outcome::Back)), (10 * HOUR, None)] {
        let mut t = owed();
        t.t += off_for;
        t.restart(true);
        assert_eq!(t.run(&silent(3), 600).map(|(o, _)| o), want, "{off_for}");
    }
    // Off since before the update: the hub's own status reads never send it back.
    let mut s = good();
    s.devices[0].answered_secs_ago = None;
    let mut t = Till::after(Some(s));
    assert_eq!(t.run(&silent(50), HOUR), Some((Outcome::PrinterOwed, 180)));
    assert_eq!(t.run(&silent(500), 5 * HOUR), None);
}

#[test]
fn the_clock_moved_changes_no_verdict() {
    let off = looks(page(), &[DeviceLook { registered: false, answered: false, ..device() }]);
    let away = looks(PageLook::default(), &[device()]);
    for step in [-10 * HOUR, 10 * HOUR] {
        let mut t = Till::after(Some(good()));
        t.clock = step;
        assert_eq!(t.run(&off, HOUR), Some((Outcome::Back, 180)), "{step}");
        let mut t = Till::after(Some(good()));
        t.clock = step;
        assert_eq!(t.run(&away, HOUR), Some((Outcome::Held, 870)), "{step}");
    }
    // Across a boot the wall clock counts, and one set back proves nothing.
    let then = at(0);
    assert_eq!(elapsed(then, Moment { at: T0 + 500, uptime: Some(40) }, true), 500);
    assert_eq!(elapsed(then, Moment { at: T0 - 9000, uptime: Some(40) }, true), 40);
    let minutes_ago = |now| within(HOLD_SECS, then, now, true);
    assert!(minutes_ago(Moment { at: T0 + 500, uptime: Some(40) }));
    assert!(!minutes_ago(Moment { at: T0 - 9000, uptime: Some(40) }));
    assert!(!minutes_ago(Moment { at: T0 + 9000, uptime: Some(UP + 9) }), "an uptime grown past the kept one");
}

#[test]
fn a_start_again_goes_on_with_the_trial() {
    let off = looks(page(), &[DeviceLook { registered: false, answered: false, ..device() }]);
    // In the window: the failure is watched again from this start.
    let mut t = Till::after(Some(good()));
    assert_eq!(t.run(&off, 100), None);
    t.restart(false);
    assert_eq!(t.run(&off, HOUR), Some((Outcome::Back, 102 + 180)));
    // Decided already: never taken a second time.
    t.restart(false);
    assert_eq!(t.c.trial.as_ref().unwrap().outcome, Some(Outcome::Back));
    assert_eq!(t.run(&looks(page(), &[device()]), HOUR), None);
    // What passed stays passed: the printer switched off after it answered fails nothing.
    let mut t = Till::after(Some(good()));
    t.look(&looks(PageLook::default(), &[device()]));
    t.restart(true);
    assert!(t.c.trial.as_ref().unwrap().booted);
    let silent = looks(page(), &[DeviceLook { registered: false, port_shown: false, answered: false, ..device() }]);
    assert_eq!(t.run(&silent, 60).map(|(o, _)| o), Some(Outcome::Proven));
    // Off with the till overnight: the morning's silence is no failure under Y.
    let mut t = Till::after(Some(good()));
    t.look(&looks(PageLook::default(), &[DeviceLook { registered: false, answered: false, ..device() }]));
    t.t += 10 * HOUR;
    t.restart(true);
    assert_eq!(t.run(&looks(page(), &[DeviceLook { answered: false, silent: 90, asks: 30, ..device() }]), HOUR).map(|(o, _)| o), Some(Outcome::PrinterOwed));
    // `held` waits for this start's own window, however long the night was.
    let mut t = Till::after(Some(good()));
    t.t += 10 * HOUR;
    let began = t.t;
    assert_eq!(t.run(&off, HOUR).map(|(o, _)| o), Some(Outcome::Held));
    assert!(t.t - began >= WINDOW_SECS);
}

#[test]
fn a_newer_version_installed_in_a_trial_begins_its_own() {
    let mut t = Till::after(Some(good()));
    t.look(&looks(page(), &[]));
    t.c.snapshot = Some(Snapshot { from: "1.1.0".into(), to: "1.2.0".into(), taken: at(60), ..good() });
    // It did not take: 1.1.0 starts again, and its trial goes on.
    assert!(t.c.begin("1.1.0", "1.0.0", None, at(70)).page);
    let next = t.c.begin("1.2.0", "1.0.0", Some("T2"), at(80)).clone();
    assert_eq!((next.version.as_str(), next.from.as_str(), next.turn.as_deref(), next.page), ("1.2.0", "1.0.0", Some("T2"), false));
    assert!(next.before.is_some());
}

#[test]
fn devices_weigh_together_and_go_at_most_sixteen_on_the_report() {
    let two = |b: DeviceLook| {
        let mut s = good();
        s.devices.push(DeviceBefore { id: "d2".into(), ..s.devices[0].clone() });
        let mut t = Till::after(Some(s));
        t.run(&looks(page(), &[device(), DeviceLook { id: "d2".into(), ..b }]), HOUR)
    };
    assert_eq!(two(DeviceLook { registered: false, answered: false, ..device() }), Some((Outcome::Back, 180)));
    assert_eq!(two(DeviceLook { port: false, registered: false, answered: false, ..device() }), Some((Outcome::Proven, 0)));
    // One printer answered and one is owed: the check of the two is not made, for the owed one's reason.
    let mut s = good();
    s.devices.push(DeviceBefore { id: "d2".into(), ..s.devices[0].clone() });
    let mut t = Till::after(Some(s));
    let owed = DeviceLook { id: "d2".into(), answered: false, silent: 3, ..device() };
    assert_eq!(t.run(&looks(page(), &[device(), owed]), HOUR), Some((Outcome::PrinterOwed, 180)));
    let r = t.c.report.clone().unwrap();
    assert_eq!(said(&r.checks.printer), (Said::NotMade, Some("unanswered")));
    assert_eq!((said(&r.devices[0].printer), said(&r.devices[1].printer)), ((Said::Passed, None), (Said::NotMade, Some("unanswered"))));
    let many: Vec<DeviceLook> = (0..20).map(|i| DeviceLook { id: format!("m{i}"), ..device() }).collect();
    let mut t = Till::after(Some(good()));
    assert_eq!(t.run(&looks(page(), &many), 60), Some((Outcome::Proven, 0)));
    assert_eq!(t.c.report.unwrap().devices.len(), 16);
}

#[test]
fn the_verdict_is_said_until_its_own_id_is_acknowledged() {
    let mut t = Till::after(Some(good()));
    t.run(&looks(page(), &[device()]), 60);
    let mut c = t.c;
    let r = c.report.clone().unwrap();
    // Not before its turn's `started` is heard; of another turn it does not wait.
    assert_eq!(c.to_say(Some("T1")), None);
    assert_eq!(c.to_say(Some("T0")).as_ref(), Some(&r));
    assert_eq!(c.heard(&r, Some("another")), None);
    assert_eq!(c.to_say(None).as_ref(), Some(&r));
    assert!(c.due(None) && !c.due(Some(5)) && c.due(Some(15)));
    c.unheard = 2 * OLD_HUB_REPORTS;
    assert!(!c.due(Some(15)) && c.due(Some(SLOW_AGAIN_SECS)), "a hub that never takes it is not asked every 15 seconds for good");
    assert_eq!(c.heard(&r, Some(&r.id)), Some(r.clone()));
    assert!(c.report.is_none() && !c.due(None));
    // Late, for a verdict that has changed since: the new one stays.
    c.report = Some(UpdateCheck { id: "new".into(), ..r.clone() });
    assert_eq!(c.heard(&r, Some(&r.id)), None);
    assert!(c.report.is_some());
}

#[test]
fn an_older_hub_hears_passed_of_a_printer_owed_and_nothing_of_held() {
    let state = |outcome| {
        let mut t = Till::after(Some(good()));
        t.run(&looks(page(), &[device()]), 60);
        t.c.report.as_mut().unwrap().outcome = outcome;
        t.c
    };
    let mut c = state(Outcome::PrinterOwed);
    let r = c.report.clone().unwrap();
    for _ in 0..OLD_HUB_REPORTS {
        assert_eq!(c.passes_on_old_hub(), None);
        c.heard(&r, None);
    }
    assert_eq!(c.passes_on_old_hub().as_deref(), Some("T1"));
    // A verdict that changes is a new saying: that hub, updated since, has it before anything is concluded.
    c.trial.as_mut().unwrap().outcome = Some(Outcome::Held);
    let now = judge(c.trial.as_mut().unwrap(), &mut Watch::default(), &looks(page(), &[device()]), at(60), 60);
    assert_eq!(c.take(&now, None, "next".into(), "now".into()), Some(Outcome::Proven));
    assert_eq!((c.unheard, c.report.as_ref().unwrap().id.as_str()), (0, "next"));
    for o in [Outcome::Held, Outcome::Back, Outcome::Proven] {
        let mut c = state(o);
        c.unheard = 99;
        assert_eq!(c.passes_on_old_hub(), None, "{o:?}");
    }
}

/// The contract's shape, word for word.
#[test]
fn the_report_is_the_contracts() {
    let mut t = Till::after(Some(good()));
    t.run(&looks(page(), &[DeviceLook { registered: false, port_shown: false, answered: false, ..device() }]), HOUR);
    let v = serde_json::json!(t.c.report.unwrap());
    let gone = serde_json::json!({ "result": "not_made", "reason": "port_gone" });
    assert_eq!(
        v,
        serde_json::json!({
            "id": "id210", "version": "1.1.0", "from": "1.0.0", "turn": "T1", "at": "now", "outcome": "printer_owed",
            "checks": { "page": { "result": "passed" }, "bridge": gone, "printer": gone },
            "devices": [{ "id": "d1", "bridge": gone, "printer": gone }],
        })
    );
    assert_eq!(serde_json::json!([Outcome::Proven, Outcome::Back, Outcome::Held]), serde_json::json!(["proven", "back", "held"]));
    assert!(new_id().len() <= 64 && new_id() != new_id());
}

#[test]
fn the_state_is_kept_whole_and_an_unreadable_one_is_empty() {
    let dir = std::env::temp_dir().join(format!("lgr-check-{}", new_id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = path_in(&dir);
    assert_eq!(read(&path), CheckState::default());
    let mut t = Till::after(Some(good()));
    t.run(&looks(page(), &[device()]), 60);
    t.c.snapshot = Some(good());
    save(&path, &t.c).unwrap();
    assert_eq!(read(&path), t.c);
    // A field of a later version is passed over; a missing one is empty.
    std::fs::write(&path, r#"{"trial":{"version":"1.1.0","later":1},"another":true}"#).unwrap();
    assert_eq!(read(&path).trial.unwrap().version, "1.1.0");
    std::fs::write(&path, "{").unwrap();
    assert_eq!(read(&path), CheckState::default());
    std::fs::remove_dir_all(&dir).unwrap();
}

// ── The updater's and the turn's side (`update.rs`) ─────────────────────────────────────────────

use crate::update::{Guard, HeldStep, HeldTurn, Heard, Next, StartEnv, TurnState, TurnWord, UpdateState, WordAck, WordStep, CRASH_LOOP_LIMIT};

fn ack(step: WordStep) -> WordAck {
    WordAck { step, turn: "T1".into(), ack: true, acted: true }
}

fn started() -> TurnState {
    TurnState { held: Some(HeldTurn { step: HeldStep::Started, ..HeldTurn::confirmed("T1", "1.1.0", T0) }), ..Default::default() }
}

/// ⚠ The rule B57 changes: X stays the way back past the page, through a second start and through a
/// newer version that was fetched and waits, until the verdict.
#[test]
fn the_version_before_stays_the_way_back_until_the_verdict() {
    let env = StartEnv { may_self_install: true, can_roll_back: true, beside: false };
    let mut s = UpdateState { last_known_good: "1.0.0".into(), ..Default::default() };
    s.begin_attempt("1.0.0", "1.1.0");
    s.on_start("1.1.0", env, |_| Ok(()), T0);
    s.reached_ui();
    assert_eq!((s.last_known_good.as_str(), s.consecutive_failed_starts), ("1.0.0", 0));
    assert!(s.on_trial("1.1.0"));
    // 1.2.0 is offered in the middle of the trial, waits for its turn, and is tried again.
    for _ in 0..3 {
        s.begin_attempt("1.1.0", "1.2.0");
        assert_eq!(s.last_known_good, "1.0.0", "an unproven version is never the way back");
    }
    // A start again is on trial still, and three without the page go back to 1.0.0.
    let mut to = None;
    for _ in 0..CRASH_LOOP_LIMIT {
        s.on_start("1.1.0", env, |v| { to = Some(v.to_string()); Ok(()) }, T0);
    }
    assert_eq!(to.as_deref(), Some("1.0.0"));
    // Proven: the trial is over.
    s.mark_started("1.1.0");
    assert!(!s.on_trial("1.1.0") && s.last_known_good == "1.1.0");
    // A first install is no trial, nor is the version gone back to, which refuses the one it left.
    assert!(!UpdateState::default().on_trial("1.0.0"));
    let mut x = UpdateState { last_known_good: "1.0.0".into(), attempting: "1.1.0".into(), refused: "1.1.0".into(), ..Default::default() };
    assert!(!x.on_trial("1.0.0"));
    x.mark_started("1.0.0");
    assert!(x.refuses("1.1.0") && !x.refuses("1.1.1"));
}

#[test]
fn the_turn_says_the_checks_verdict_and_not_the_pages() {
    let next = |s: &TurnState| s.held.as_ref().unwrap().next("1.1.0", "", |_| true);
    let mut s = started();
    assert_eq!(next(&s), Next::Nothing, "no verdict before the check");
    s.proven("1.1.0", true);
    let word = TurnWord::passed("T1", "1.1.0", true);
    assert_eq!(next(&s), Next::Say(word.clone()));
    assert_eq!(serde_json::json!(word)["printerAnswered"], true);
    assert!(serde_json::json!(TurnWord::passed("T1", "1.1.0", false)).get("printerAnswered").is_none());

    // A failed check: `failed`, the turn kept at it, and the way back.
    let mut s = started();
    assert!(s.check_failed("1.1.0", "1.0.0"));
    let Next::Say(word) = s.decide("1.1.0", "", |_| true, T0) else { panic!("no word") };
    assert_eq!((word.verdict.as_deref(), word.back_to.as_deref(), word.turn.as_str()), (Some("failed"), Some("1.0.0"), "T1"));
    assert_eq!(s.heard(&word, &ack(WordStep::Verdict)), Heard::Failed);
    assert_eq!(s.held.as_ref().unwrap().step, HeldStep::Failed);
    assert!(!s.refuses(), "it sells until its way back's yes");
    assert_eq!(next(&s), Next::WayBack);
    // Unless the hub ended the turn meanwhile: nothing to go back under, and the word was its last.
    let mut ended = started();
    assert!(ended.check_failed("1.1.0", "1.0.0"));
    let Next::Say(late) = ended.decide("1.1.0", "", |_| true, T0) else { panic!("no word") };
    ended.held.as_mut().unwrap().hub_ended = true;
    assert_eq!((ended.heard(&late, &ack(WordStep::Verdict)), ended.held), (Heard::Done, None));
    // Under X again: `started` of X ends it.
    assert_eq!(s.held.as_ref().unwrap().next("1.0.0", "1.1.0", |_| true), Next::Say(TurnWord::started_back("T1", "1.0.0")));

    // No turn, another version's, or one the hub ended: nothing to go back under.
    assert!(!TurnState::default().check_failed("1.1.0", "1.0.0"));
    assert!(!started().check_failed("1.2.0", "1.0.0"));
    let mut ended = started();
    ended.held.as_mut().unwrap().hub_ended = true;
    assert!(!ended.check_failed("1.1.0", "1.0.0"));
}

#[test]
fn a_verdict_with_no_word_ends_the_turn_once_the_hub_has_it() {
    let mut t = Till::after(Some(good()));
    t.run(&looks(page(), &[device()]), 60);
    let of = |outcome, turn: &str| UpdateCheck { outcome, turn: Some(turn.into()), ..t.c.report.clone().unwrap() };
    for o in [Outcome::Held, Outcome::PrinterOwed] {
        let mut s = started();
        assert!(!s.check_heard(&of(o, "T0")) && s.held.is_some());
        assert!(s.check_heard(&of(o, "T1")) && s.held.is_none());
    }
    for o in [Outcome::Proven, Outcome::Back] {
        assert!(!started().check_heard(&of(o, "T1")), "{o:?} has its word");
    }
    // Its `started` is not heard yet: the verdict waits for it.
    let early = TurnState { held: Some(HeldTurn::confirmed("T1", "1.1.0", T0)), ..Default::default() };
    assert_eq!(early.before_started().as_deref(), Some("T1"));
    assert_eq!(started().before_started(), None);
}

/// A till that goes back runs a shell from before B57: it reads the files this one leaves.
#[test]
fn the_shell_before_reads_what_this_one_leaves() {
    /// 0.1.18's own fields, all it cannot do without.
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Before {
        turn: String,
        version: String,
        step: String,
        #[serde(default)]
        back_to: Option<String>,
        since: i64,
        ui: bool,
    }
    let mut s = started();
    s.check_failed("1.1.0", "1.0.0");
    s.held.as_mut().unwrap().step = HeldStep::GoingBack;
    let v = serde_json::json!(s);
    let h: Before = serde_json::from_value(v["held"].clone()).unwrap();
    assert_eq!((h.turn.as_str(), h.version.as_str(), h.step.as_str(), h.back_to.as_deref(), h.since, h.ui), ("T1", "1.1.0", "going_back", Some("1.0.0"), T0, false));
    // And this one reads what that shell left: no verdict of a check it never made.
    let mut old = v["held"].clone();
    for added in ["printerAnswered", "checkFailed"] {
        assert!(old.as_object_mut().unwrap().remove(added).is_some(), "{added}");
    }
    let h: HeldTurn = serde_json::from_value(old).unwrap();
    assert!(!h.check_failed && !h.printer_answered);
    // `update-state.json` has the very fields it had.
    let v = serde_json::json!(UpdateState::default());
    let mut names: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
    names.sort_unstable();
    assert_eq!(names, ["attempting", "consecutiveFailedStarts", "lastKnownGood", "refused", "rollbackHandedOver", "rollbackReported"]);
}

/// The wiring no double reaches: what `main.rs` and `install.rs` do around the verdict.
#[test]
fn the_glue_keeps_the_way_back_until_the_verdict() {
    let main = include_str!("main.rs").replace("\r\n", "\n");
    let install = include_str!("install.rs").replace("\r\n", "\n");
    let body = |src: &str, name: &str| {
        let i = src.find(&format!("fn {name}(")).unwrap_or_else(|| panic!("{name}"));
        src[i..i + src[i..].find("\n}\n").unwrap()].to_string()
    };
    let ready = body(&main, "shell_ready");
    assert!(ready.contains("if !trial {\n        settle_kept(&app);\n    }"), "X's installer outlives shell_ready");
    assert!(ready.find("change_state(").unwrap() < ready.find("UI_UP.store(").unwrap(), "the check begins at UI_UP, on the state as it is then");
    let taken = body(&main, "verdict_taken");
    assert_eq!(taken.matches("settle_kept(").count(), 1);
    assert!(taken.find("mark_started(").unwrap() < taken.find("settle_kept(").unwrap());
    assert!(taken.find("t.proven(").unwrap() < taken.find("mark_started(").unwrap());
    assert!(taken.find("Outcome::Back =>").unwrap() > taken.find("settle_kept(").unwrap(), "only `proven` settles");
    let over = body(&install, "hand_over");
    assert!(over.find("keep_snapshot(").unwrap() < over.find("start_installer(").unwrap());
    let back = &install[install.find("    fn go(&self").unwrap()..install.find("    fn warn(&self").unwrap()];
    assert!(back.find("s.refused = from").unwrap() < back.find("spawn_installer(").unwrap(), "refused before its way back's installer");
    assert!(!back.contains("check::change("), "its trial stands until the version before is here: that installer may not take");
    // An installer that did not start leaves this process here, and its check goes on.
    let check = body(&main, "start_update_check");
    assert!(check.contains("while !st.stop.load(SeqCst) {\n            if RESTARTING.load(SeqCst) {\n                std::thread::sleep(std::time::Duration::from_secs(1));\n                continue;\n            }\n"));
    assert_eq!(check.matches("RESTARTING.load(").count(), 1);
    // S3: the newer version's trial begins at its installer, and is taken back where that did not start.
    let start = over.find("start_installer(").unwrap();
    assert!(over.find("s.handed_over(").unwrap() < start && over.find("s.not_handed_over(was)").unwrap() > start);
    let update = include_str!("update.rs").replace("\r\n", "\n");
    let attempt = body(&update, "attempt");
    let gate = attempt.find("if crate::check::holds_an_update(crate::page_is_up(), crate::on_trial_undecided(app).is_some()) {").unwrap();
    assert!(gate < attempt.find("s.begin_attempt(").unwrap() && gate < attempt.find("match decide(").unwrap(), "waiting for the check is no deferral");
    // The start guard: an earlier trial's end is read before this start writes the state.
    let guard = body(&main, "start_guard_inner");
    assert!(guard.find("let anew = update::read_state(&state_path).attempting.is_empty();").unwrap() < guard.find("s.on_start(").unwrap());
    assert!(guard.contains("if anew {\n        if let Err(e) = check::begins_anew(&dir) {"));
    // Every report under a version on trial says it: the crash report and the word before an installer too.
    assert!(body(&main, "report_early").contains("let trial = check::trial_word_in(dir, running,"));
    assert!(install.contains("trial: crate::check::trial_word_in(&self.dir, self.version,"));
}

/// The contract's rule 6: on every report from the first under Y until the verdict, then absent.
#[test]
fn a_report_says_the_trial_until_its_verdict() {
    let say = |c: &CheckState| {
        let extras = crate::update::ReportExtras { trial: c.trial_word("1.1.0", None, T0 + 25), ..Default::default() };
        let mut body = serde_json::json!({});
        extras.apply(&mut body);
        body.get("updateTrial").cloned()
    };
    let word = |since: i64, turn: Option<&str>| {
        let since = chrono::DateTime::from_timestamp(since, 0).unwrap().to_rfc3339();
        let mut v = serde_json::json!({ "version": "1.1.0", "since": since });
        if let Some(t) = turn {
            v["turn"] = serde_json::json!(t);
        }
        Some(v)
    };
    // Before its page came up: by X's snapshot, or by this start where X kept none.
    assert_eq!(say(&CheckState { snapshot: Some(good()), ..Default::default() }), word(T0, Some("T1")));
    assert_eq!(say(&CheckState::default()), word(T0 + 25, None));
    assert_eq!(say(&CheckState { snapshot: Some(Snapshot { to: "1.0.9".into(), ..good() }), ..Default::default() }), word(T0 + 25, None));
    // In its trial, and never after the verdict, whichever it is.
    assert_eq!(say(&Till::after(None).c), word(T0 + 30, None));
    for o in [Outcome::Proven, Outcome::Back, Outcome::PrinterOwed, Outcome::Held] {
        let mut t = Till::after(Some(good()));
        assert_eq!(say(&t.c), word(T0, Some("T1")));
        t.c.trial.as_mut().unwrap().outcome = Some(o);
        assert_eq!(say(&t.c), None, "{o:?}");
    }
}

#[test]
fn the_hubs_turn_for_a_way_back_is_asked_only_once_it_has_the_verdict() {
    let mut t = Till::after(Some(good()));
    assert!(t.c.asks_for_the_way_back("1.1.0", false).is_none(), "an ask on trial passes the version it runs");
    t.run(&looks(page(), &[DeviceLook { registered: false, answered: false, ..device() }]), HOUR);
    assert!(t.c.asks_for_the_way_back("1.1.0", false).is_none(), "the hub has not the verdict yet");
    let r = t.c.report.clone().unwrap();
    t.c.heard(&r, Some(&r.id));
    assert_eq!(t.c.asks_for_the_way_back("1.1.0", false), Some(r.id.clone()), "by the id the hub has");
    // `back_not_due`: said again, and nothing asked until the hub has it again.
    let mut again = t.c.clone();
    again.say_again();
    assert_eq!((again.to_say(None), again.asks_for_the_way_back("1.1.0", false)), (Some(r.clone()), None));
    assert!(t.c.asks_for_the_way_back("1.1.0", true).is_none() && t.c.asks_for_the_way_back("1.0.0", false).is_none());
    t.c.trial.as_mut().unwrap().outcome = Some(Outcome::Held);
    assert!(t.c.asks_for_the_way_back("1.1.0", false).is_none());
}

// ── The mend of B57's review ────────────────────────────────────────────────────────────────────

/// A shop's till with the shell's own bridge state and the hub's own frames, in seconds from the last
/// receipt under X. `answers`: the printer is on.
struct Shop {
    till: Till,
    bridge: crate::bridge::BridgeState,
    base: std::time::Instant,
    /// The install's second.
    installed: i64,
}

const PROBE: &str = r#"{"type":"fiscal:command","commandId":"c","frame":"AQ==","probe":true}"#;
const ASKED: &str = r#"{"type":"fiscal:command","commandId":"c","frame":"AQ=="}"#;
const REGISTERED: &str = r#"{"type":"fiscal:bridge:registered"}"#;

impl Shop {
    /// The installer ran `installed` s after the last answer under X; Y's page and bridge are up 30 s later.
    fn updated(installed: i64) -> Self {
        let mut s = good();
        s.devices[0].answered_secs_ago = Some(installed);
        let d: crate::bridge::AssignedDevice = serde_json::from_str(r#"{"id":"d1","deviceNumber":"N1","port":"COM4"}"#).unwrap();
        let shop = Self { till: Till::after(Some(s)), bridge: crate::bridge::BridgeState::with_device(&d), base: std::time::Instant::now(), installed };
        shop.frame(REGISTERED, 0, true);
        shop
    }

    /// A frame of the hub's, `took` seconds in hand.
    fn frame(&self, text: &str, took: u64, answers: bool) {
        let begun = self.base + std::time::Duration::from_secs(self.till.t as u64);
        self.bridge.frame("d1", text, begun, begun + std::time::Duration::from_secs(took), answers);
    }

    /// One status read of the hub's own: three commands (`rv5-silent`: an Eltrade that is off).
    fn hub_reads(&self, answers: bool) {
        for _ in 0..3 {
            self.frame(PROBE, 5, answers);
        }
    }

    /// A sale: its status, then its receipt where the status was answered.
    fn sale(&self, answers: bool) {
        for _ in 0..3 {
            self.frame(ASKED, 5, answers);
        }
    }

    /// Looks for `secs`: the new verdicts, in order.
    fn look_for(&mut self, secs: i64) -> Vec<Outcome> {
        let until = self.till.t + secs;
        let mut out = Vec::new();
        while self.till.t < until {
            let devices: Vec<DeviceLook> = self.bridge.looks(&["COM4".to_string()]).unwrap().into_iter().map(|(l, _)| l).collect();
            out.extend(self.till.run(&looks(page(), &devices), 3).map(|(o, _)| o));
        }
        out
    }
}

/// S1: the evening of a shop whose version is good, from the last receipt to the next day's first sale.
#[test]
fn a_shops_evening_and_the_morning_after_send_no_good_version_back() {
    // The last receipt, the evening report, the printer off; the till is free 10 minutes later and installs.
    let mut s = Shop::updated(11 * 60);
    // The hub's reads after the registration: after 3, 6, 12 s and so on, within 3 minutes.
    let mut seen = Vec::new();
    for wait in [3, 6, 12, 24, 48, 96] {
        s.hub_reads(false);
        seen.extend(s.look_for(wait));
    }
    seen.extend(s.look_for(HOUR));
    assert_eq!(seen, [Outcome::PrinterOwed]);
    let r = s.till.c.report.clone().unwrap();
    assert_eq!(said(&r.checks.printer), (Said::NotMade, Some("unanswered")));
    // The night, the hub's clocks among it, the till on or asleep; and a link that came back.
    for _ in 0..12 {
        s.hub_reads(false);
        assert_eq!(s.look_for(HOUR), []);
        s.frame(REGISTERED, 0, true);
    }
    // 8:00, and somebody rings up before the printer is on, three times and more.
    for _ in 0..4 {
        s.sale(false);
        assert_eq!(s.look_for(240), [], "the hour is over");
    }
    // The printer on, the first sale: proven, and no way back.
    s.sale(true);
    assert_eq!(s.look_for(60), [Outcome::Proven]);
    assert!(s.installed < ANSWERED_SECS, "it had answered in the hour before the install");
}

/// S1, the other way: the printer is on, and the version cannot reach it.
#[test]
fn three_sales_unanswered_within_the_hour_send_a_bad_version_back() {
    let mut s = Shop::updated(11 * 60);
    s.hub_reads(false);
    assert_eq!(s.look_for(200), [Outcome::PrinterOwed]);
    for n in 1..=3 {
        s.sale(false);
        let seen = s.look_for(240);
        assert_eq!(seen, if n == 3 { vec![Outcome::Back] } else { vec![] }, "sale {n}");
    }
    assert_eq!(s.till.c.report.as_ref().unwrap().checks.printer.result, Said::Failed);
    // An answered read of the hub's own proves the printer as any answer does.
    let mut s = Shop::updated(11 * 60);
    s.hub_reads(true);
    assert_eq!(s.look_for(60), [Outcome::Proven]);
    // On a hub that marks nothing no unanswered command is known to be a person's.
    let mut s = Shop::updated(11 * 60);
    for _ in 0..6 {
        s.sale(false);
        s.look_for(120);
    }
    assert_eq!(s.till.c.trial.as_ref().unwrap().outcome, Some(Outcome::PrinterOwed));
}

/// S3: a version that never reaches its page keeps the count of its own starts, whatever is offered.
#[test]
fn a_version_without_its_page_goes_back_at_its_third_start_with_a_newer_one_waiting() {
    let env = StartEnv { may_self_install: true, can_roll_back: true, beside: false };
    let tried = || {
        let mut s = UpdateState { last_known_good: "1.0.0".into(), ..Default::default() };
        s.begin_attempt("1.0.0", "1.1.0");
        s
    };
    let mut s = tried();
    for n in 1..CRASH_LOOP_LIMIT {
        assert_eq!(s.on_start("1.1.0", env, |_| Ok(()), T0), Guard::Trial(n));
        // 1.2.0 is offered, and waits for its turn, at every start and every minute of it.
        for _ in 0..3 {
            s.begin_attempt("1.1.0", "1.2.0");
        }
    }
    assert!(matches!(s.on_start("1.1.0", env, |_| Ok(()), T0), Guard::RollBack { fallback, .. } if fallback == "1.0.0"));
    // Its turn comes before that: 1.2.0 goes to its installer, held against 1.0.0, and 1.1.0 waits for nothing.
    assert!(!holds_an_update(false, true), "no page, no check to wait for");
    assert!(holds_an_update(true, true) && !holds_an_update(true, false));
    let mut s = tried();
    s.on_start("1.1.0", env, |_| Ok(()), T0);
    s.on_start("1.1.0", env, |_| Ok(()), T0);
    let kept = s.clone();
    let was = s.handed_over("1.1.0", "1.2.0");
    assert_eq!((s.attempting.as_str(), s.last_known_good.as_str(), s.consecutive_failed_starts), ("1.2.0", "1.0.0", 0));
    // Its installer did not start: 1.1.0's count goes on, and a report made meanwhile stays.
    let report = crate::update::RecoveryReport::no_rollback_kept("1.2.0", "1.0.0", "x", T0);
    s.report = Some(report.clone());
    s.not_handed_over(was);
    assert_eq!(s, UpdateState { report: Some(report), ..kept });
    assert!(matches!(s.on_start("1.1.0", env, |_| Ok(()), T0), Guard::RollBack { .. }));
}

/// S4: gone back from, and installed again by hand later: checked as a new version.
#[test]
fn a_version_installed_again_after_a_way_back_is_checked_anew() {
    let bad = looks(page(), &[DeviceLook { registered: false, answered: false, ..device() }]);
    let again = |mut t: Till| {
        t.t += 24 * HOUR;
        t.restart(true);
        assert!(t.c.asks_for_the_way_back("1.1.0", false).is_none());
        t.run(&looks(page(), &[device()]), HOUR).map(|(o, _)| o)
    };
    let gone_back = || {
        let mut t = Till::after(Some(good()));
        assert_eq!(t.run(&bad, HOUR).map(|(o, _)| o), Some(Outcome::Back));
        let r = t.c.report.clone().unwrap();
        t.c.heard(&r, Some(&r.id));
        t
    };
    // The version before started, and is not on trial (`start_update_check`).
    let mut t = gone_back();
    assert_eq!(t.c.over().and_then(|t| t.outcome), Some(Outcome::Back));
    assert_eq!(again(t), Some(Outcome::Proven));
    // A person put the version before back by hand: the start guard sees that it was proven here since.
    let dir = std::env::temp_dir().join(format!("lgr-anew-{}", new_id()));
    std::fs::create_dir_all(&dir).unwrap();
    begins_anew(&dir).unwrap();
    assert!(!path_in(&dir).exists(), "nothing kept, nothing written");
    let mut t = gone_back();
    t.c.report = Some(UpdateCheck { id: "owed".into(), ..{ let mut o = Till::after(None); o.run(&looks(page(), &[]), 60); o.c.report.unwrap() } });
    save(&path_in(&dir), &t.c).unwrap();
    begins_anew(&dir).unwrap();
    t.c = read(&path_in(&dir));
    assert!(t.c.trial.is_none() && t.c.report.as_ref().is_some_and(|r| r.id == "owed"), "what the hub is owed stays");
    t.c.report = None;
    assert_eq!(again(t), Some(Outcome::Proven));
    std::fs::remove_dir_all(&dir).unwrap();
}

/// B57-RV7, finding 4: the way back's installer started and did not take. The version is never proven by
/// what works now, so the installer of the version before stays, and the way back is asked for again.
#[test]
fn a_way_back_that_did_not_take_proves_nothing() {
    let env = StartEnv { may_self_install: true, can_roll_back: true, beside: false };
    let mut u = UpdateState { last_known_good: "1.0.0".into(), ..Default::default() };
    u.begin_attempt("1.0.0", "1.1.0");
    assert_eq!(u.on_start("1.1.0", env, |_| Ok(()), T0), Guard::Trial(1));
    u.reached_ui();
    let mut t = Till::after(Some(good()));
    let bad = looks(page(), &[DeviceLook { registered: false, answered: false, ..device() }]);
    assert_eq!(t.run(&bad, HOUR).map(|(o, _)| o), Some(Outcome::Back));
    let mut s = started();
    assert!(s.check_failed("1.1.0", "1.0.0"));
    s.held.as_mut().unwrap().step = HeldStep::GoingBack;
    u.refused = "1.1.0".into();
    // `go_back` ended the process for an installer that then changed nothing.
    for _ in 0..3 {
        assert!(!u.attempting.is_empty(), "no other version was proven here: the trial is not begun anew");
        assert_eq!(u.on_start("1.1.0", env, |_| Ok(()), T0), Guard::Trial(1));
        assert!(u.on_trial("1.1.0") && u.refuses("1.1.0"));
        u.reached_ui();
        t.restart(false);
        assert_eq!(t.c.trial.as_ref().unwrap().outcome, Some(Outcome::Back), "said again at the start (`verdict_taken`)");
        assert_eq!(t.run(&looks(page(), &[device()]), HOUR), None);
        assert!(s.check_failed("1.1.0", "1.0.0"));
        assert_eq!(s.held.as_ref().unwrap().next("1.1.0", "1.1.0", |_| true), crate::update::Next::WayBack);
    }
}

/// B57-RV7, finding 1: the hub answers its health and its database is away, or it refuses for another
/// reason of its own. The bridge is not up for 4 minutes, and a good version does not go back.
#[test]
fn what_the_hub_refuses_by_itself_sends_no_version_back() {
    let refused = |code: &str| {
        let s = Shop::updated(11 * 60);
        s.bridge.set_assigned(&[]);
        let d: crate::bridge::AssignedDevice = serde_json::from_str(r#"{"id":"d1","deviceNumber":"N1","port":"COM4"}"#).unwrap();
        let mut s = Shop { bridge: crate::bridge::BridgeState::with_device(&d), ..s };
        s.frame(&format!(r#"{{"type":"fiscal:bridge:error","code":"{code}"}}"#), 0, false);
        let mut seen = s.look_for(240);
        if seen.is_empty() {
            s.frame(REGISTERED, 0, true);
            s.sale(true);
            seen.extend(s.look_for(60));
        }
        seen
    };
    for code in ["desktop_check_unavailable", "org_moved", "registration_failed", "org_home_elsewhere", "device_taken_off", "key_rotated", "a_code_of_a_newer_hub"] {
        assert_eq!(refused(code), [Outcome::Proven], "{code}");
    }
    for code in ["unauthenticated", "org_mismatch", "error"] {
        assert_eq!(refused(code), [Outcome::Back], "{code}");
    }
}

/// And before the hub has said which devices are this till's: that question is refused too.
#[test]
fn an_assignment_the_hub_cannot_read_sends_no_version_back() {
    let unread = |err: &str| {
        let bridge = crate::bridge::BridgeState::default();
        bridge.assignment_unread(err);
        let l = Looks { page: page(), devices: bridge.looks(&[]).map(|_| vec![]), unread: bridge.unread() };
        let mut t = Till::after(Some(good()));
        let j = t.look(&l);
        (j.checks.bridge.reason, t.run(&l, HOUR).map(|(o, _)| o))
    };
    let held = |why: &str| (Some(why.to_string()), Some(Outcome::Held));
    assert_eq!(unread("assignment_refused_503"), held("desktop_check_unavailable"));
    assert_eq!(unread("assignment_refused_500"), held("desktop_check_unavailable"));
    assert_eq!(unread("token_failed"), held("token_failed"));
    assert_eq!(unread("server_timeout"), held("server_away"));
    for own in ["assignment_refused_401", "assignment_refused_404", "bad_response", "bad_assertion"] {
        assert_eq!(unread(own), (None, Some(Outcome::Back)), "{own}");
    }
    // The last answer counts.
    let bridge = crate::bridge::BridgeState::default();
    bridge.assignment_unread("assignment_refused_503");
    bridge.assignment_unread("bad_response");
    assert_eq!(bridge.unread(), None);
    let main = include_str!("main.rs").replace("\r\n", "\n");
    assert_eq!(main.matches("bridge_state.assignment_unread(").count(), 2, "each try that failed, and one that no other follows");
    assert!(main.contains("unread: st.bridge.unread()"));
}

/// B57-RV7, finding 2: a port that is listed and does not open (its adapter hangs) is the printer's.
#[test]
fn a_port_that_does_not_open_leaves_the_printer_owed() {
    let closed = DeviceLook { registered: false, answered: false, refused: Some(reason::NOT_ASKED), ..device() };
    let mut t = Till::after(Some(good()));
    assert_eq!(t.run(&looks(page(), std::slice::from_ref(&closed)), 5 * HOUR), Some((Outcome::PrinterOwed, 180)));
    let c = t.c.report.clone().unwrap().checks;
    assert_eq!((said(&c.bridge), said(&c.printer)), ((Said::NotMade, Some("not_asked")), (Said::NotMade, Some("not_asked"))));
    assert_eq!(t.run(&looks(page(), &[closed]), 5 * HOUR), None);
    assert_eq!(t.run(&looks(page(), &[device()]), 60).map(|(o, _)| o), Some(Outcome::Proven));
}

/// `updateTrial` on the reports made without the app, from the files.
#[test]
fn a_report_made_without_the_app_says_the_trial_too() {
    let dir = std::env::temp_dir().join(format!("lgr-trial-word-{}", new_id()));
    std::fs::create_dir_all(&dir).unwrap();
    let say = |running: &str| trial_word_in(&dir, running, T0 + 9);
    assert_eq!(say("1.1.0"), None, "not on trial");
    crate::update::change_state_at(&crate::update::state_path(&dir), |s| {
        s.begin_attempt("1.0.0", "1.1.0");
    });
    let at = |secs| chrono::DateTime::from_timestamp(secs, 0).unwrap().to_rfc3339();
    let word = |secs, turn: Option<&str>| Some(UpdateTrial { version: "1.1.0".into(), since: at(secs), turn: turn.map(str::to_string) });
    assert_eq!((say("1.1.0"), say("1.0.0")), (word(T0 + 9, None), None));
    save(&path_in(&dir), &CheckState { snapshot: Some(Snapshot { turn: None, ..good() }), ..Default::default() }).unwrap();
    let (_, saved) = crate::update::change_turn_at(&crate::update::turn_path(&dir), |t| t.held = started().held);
    saved.unwrap();
    assert_eq!(say("1.1.0"), word(T0, Some("T1")));
    // Its verdict taken: never after.
    let mut t = Till::after(Some(good()));
    t.run(&looks(page(), &[]), 60);
    save(&path_in(&dir), &t.c).unwrap();
    assert_eq!(say("1.1.0"), None);
    std::fs::remove_dir_all(&dir).unwrap();
}
