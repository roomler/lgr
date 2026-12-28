use super::*;
use crate::update::TurnState;

/// The hub, as `takeReport` takes a report: by its number, an older one acknowledged and not acted on.
#[derive(Default)]
struct Hub {
    seq: u64,
    wait: Option<UpdateWait>,
    way_back_to: Option<String>,
    reports: usize,
}

impl Hub {
    fn hears(&mut self, e: &ReportExtras) {
        self.reports += 1;
        if e.seq > self.seq {
            self.seq = e.seq;
            self.wait = e.update_wait.clone();
            self.way_back_to = e.way_back_to.clone();
        }
    }
}

/// A till with its reporter, one look each second, and nothing of the app.
struct Till {
    told: Told,
    turn: TurnState,
    promised: Option<String>,
    start_install: bool,
    busy_secs: Option<i64>,
    window: Option<WindowWord>,
    way_back_to: Option<String>,
    connected: bool,
    in_hand: bool,
    now: i64,
}

fn window(open: bool, since: &str) -> Option<WindowWord> {
    Some(WindowWord { open, since: since.into() })
}

impl Till {
    /// Its socket has just authenticated, and the connection's own report is had.
    fn connected(hub: &mut Hub) -> Self {
        let mut t = Till {
            told: Told::new(),
            turn: TurnState::default(),
            promised: None,
            start_install: false,
            busy_secs: None,
            window: window(true, "A"),
            way_back_to: None,
            connected: true,
            in_hand: false,
            now: 1_000,
        };
        t.reports(hub, true);
        assert_eq!(hub.reports, 1);
        t
    }

    fn extras(&mut self) -> ReportExtras {
        let mut e = self.turn.report(self.window.clone(), self.promised.as_deref());
        let (busy_secs, start_install) = (self.busy_secs, self.start_install);
        e.update_wait = e.update_wait.map(|w| UpdateWait { busy_secs, start_install, ..w });
        e.way_back_to = self.way_back_to.clone();
        e
    }

    fn reports(&mut self, hub: &mut Hub, answered: bool) {
        let e = self.extras();
        let n = self.told.begins(Said::of(&e, self.now), self.now);
        if answered {
            hub.hears(&e);
        }
        self.told.ends(n, answered, self.now);
    }

    fn due(&mut self) -> bool {
        let e = ReportExtras { seq: 0, ..TurnState { seq: 0, ..self.turn.clone() }.report(self.window.clone(), self.promised.as_deref()) };
        let (busy_secs, start_install) = (self.busy_secs, self.start_install);
        let e = ReportExtras { update_wait: e.update_wait.map(|w| UpdateWait { busy_secs, start_install, ..w }), way_back_to: self.way_back_to.clone(), ..e };
        self.told.due(&Said::of(&e, self.now), self.connected, self.in_hand, self.now)
    }

    /// `secs` pass. How many reports it made.
    fn passes(&mut self, secs: i64, hub: &mut Hub, answered: bool) -> usize {
        let mut made = 0;
        for _ in 0..secs {
            self.now += 1;
            self.busy_secs = self.busy_secs.map(|s| s - 1).filter(|s| *s > 0);
            if self.due() {
                made += 1;
                self.reports(hub, answered);
            }
        }
        made
    }

    fn waits(&mut self, version: &str) {
        self.promised = Some(version.into());
        self.turn.waiting(version, &format!("since {version}"));
    }
}

#[test]
fn a_wait_that_begins_moves_or_ends_is_said_once_with_no_new_connection() {
    let mut hub = Hub::default();
    let mut t = Till::connected(&mut hub);
    assert_eq!(t.passes(600, &mut hub, true), 0, "nothing changed");

    // The lab's row: told `cloud_at_start` five minutes after it connected.
    t.waits("1.2.3");
    assert_eq!(t.passes(60, &mut hub, true), 1);
    assert_eq!(hub.wait.as_ref().map(|w| (w.version.as_str(), w.start_install)), Some(("1.2.3", false)));
    // Its installer is kept: the next start installs it.
    t.start_install = true;
    assert_eq!(t.passes(60, &mut hub, true), 1);
    assert_eq!(hub.wait.as_ref().map(|w| w.start_install), Some(true));
    // Asked again every four hours: nothing new.
    for _ in 0..3 {
        t.waits("1.2.3");
        assert_eq!(t.passes(4 * 3600, &mut hub, true), 0);
    }
    t.waits("1.2.4");
    assert_eq!(t.passes(60, &mut hub, true), 1);
    assert_eq!(hub.wait.as_ref().map(|w| w.version.as_str()), Some("1.2.4"));
    t.promised = None;
    assert_eq!(t.passes(60, &mut hub, true), 1);
    assert_eq!(hub.wait, None);
}

#[test]
fn the_version_it_can_go_back_to_is_said_as_it_changes() {
    let mut hub = Hub::default();
    let mut t = Till::connected(&mut hub);
    t.way_back_to = Some("1.2.2".into());
    assert_eq!(t.passes(60, &mut hub, true), 1);
    assert_eq!(hub.way_back_to.as_deref(), Some("1.2.2"));
    // Its kept installer failed its proof: offered no more.
    t.way_back_to = None;
    assert_eq!(t.passes(60, &mut hub, true), 1);
    assert_eq!(hub.way_back_to, None);
}

#[test]
fn a_report_that_fails_is_sent_again_within_a_minute_and_not_every_second() {
    let mut hub = Hub::default();
    let mut t = Till::connected(&mut hub);
    t.waits("1.2.3");
    assert_eq!(t.passes(1, &mut hub, false), 1);
    assert_eq!(t.passes(AGAIN_SECS - 1, &mut hub, false), 0);
    assert_eq!(t.passes(1, &mut hub, true), 1);
    assert!(hub.wait.is_some());
    assert_eq!(t.passes(4 * 3600, &mut hub, true), 0, "had: said no more");

    // The window too, which was said once and then lost.
    t.window = window(false, "B");
    assert_eq!(t.passes(1, &mut hub, false), 1);
    assert_eq!(t.passes(60, &mut hub, true), 1);

    // A hub that is away is not asked over and over: its next connection says it.
    t.connected = false;
    t.waits("1.2.4");
    assert_eq!(t.passes(4 * 3600, &mut hub, false), 1);
    t.connected = true;
    t.reports(&mut hub, true);
    assert_eq!(hub.wait.as_ref().map(|w| w.version.as_str()), Some("1.2.4"));
    assert_eq!(t.passes(3600, &mut hub, true), 0);
}

/// #1745: a hub that keeps the socket and refuses the report, for a day: it was sent 2880 times, a line in the log each.
#[test]
fn a_report_that_goes_on_failing_waits_longer_from_try_to_try() {
    let mut hub = Hub::default();
    let mut t = Till::connected(&mut hub);
    t.waits("1.2.3");
    let began = t.now + 1;
    let mut tries = vec![];
    while t.now < began + 1_200 {
        if t.passes(1, &mut hub, false) == 1 {
            tries.push(t.now - began);
        }
    }
    assert_eq!(tries, [0, 30, 60, 120, 240, 480, 780, 1_080]);
    assert!(t.passes(24 * 3600, &mut hub, false) <= 24 * 3600 / AGAIN_AT_MOST_SECS as usize);
    // Something new is said at once all the same, and it is no first failure.
    t.window = window(false, "B");
    assert_eq!(t.passes(1, &mut hub, false), 1);
    assert_eq!(t.passes(AGAIN_AT_MOST_SECS - 1, &mut hub, false), 0);
    // The hub takes them again: had within that time, and the next failure is a first one.
    assert_eq!(t.passes(1, &mut hub, true), 1);
    assert!(hub.wait.is_some());
    t.waits("1.2.4");
    assert_eq!(t.passes(1, &mut hub, false), 1);
    assert_eq!(t.passes(AGAIN_SECS, &mut hub, true), 1);

    // And so is the first one of a new connection.
    t.waits("1.2.5");
    t.passes(3_600, &mut hub, false);
    t.told.connects();
    t.reports(&mut hub, false);
    assert_eq!(t.passes(AGAIN_SECS, &mut hub, true), 1);
    assert_eq!(hub.wait.as_ref().map(|w| w.version.as_str()), Some("1.2.5"));
}

/// #1745: the window's report has drawn its number and looked at the till, and `installing` is made before it is noted.
/// The hub keeps the higher number, "nothing waits"; the till must not believe that the wait was heard.
#[test]
fn a_report_made_beside_another_is_noted_in_the_order_of_their_numbers() {
    let told = Told::new();
    let seq = std::sync::atomic::AtomicU64::new(0);
    let hub = Mutex::new(Hub::default());
    let next = || seq.fetch_add(1, Ordering::SeqCst) + 1;
    let wait = || Some(UpdateWait { version: "1.2.3".into(), since: "since".into(), busy_secs: None, start_install: false });
    let (looked, has_looked) = std::sync::mpsc::channel();
    let (made, is_made) = std::sync::mpsc::channel();
    let sends = |(extras, n): (ReportExtras, u64)| {
        hub.lock().unwrap().hears(&extras);
        told.ends(n, true, 1);
    };
    std::thread::scope(|s| {
        s.spawn(|| {
            sends(told.compose(|| 1, move || {
                let extras = ReportExtras { seq: next(), update_wait: wait(), ..Default::default() };
                looked.send(()).unwrap();
                // As long as the other one may need to overtake it.
                let _ = is_made.recv_timeout(std::time::Duration::from_millis(500));
                extras
            }));
        });
        has_looked.recv().unwrap();
        sends(told.compose(|| 1, || ReportExtras { seq: next(), ..Default::default() }));
        let _ = made.send(());
    });
    assert_eq!(hub.lock().unwrap().wait, None);
    // Put off after all: the wait is due again.
    assert!(told.due(&Said::of(&ReportExtras { update_wait: wait(), ..Default::default() }, 1), true, false, 2));
}

/// The answer was lost and the hub has the report: the till, again as it was before it, still says so.
#[test]
fn a_report_that_failed_is_not_taken_for_one_the_hub_never_had() {
    let mut hub = Hub::default();
    let mut t = Till::connected(&mut hub);
    t.waits("1.2.3");
    let e = t.extras();
    let n = t.told.begins(Said::of(&e, t.now), t.now);
    hub.hears(&e);
    t.promised = None;
    t.told.ends(n, false, t.now);
    assert_eq!(t.passes(60, &mut hub, true), 1);
    assert_eq!(hub.wait, None);
}

#[test]
fn two_reports_at_once_leave_the_hub_and_the_till_with_the_newer() {
    for older_ends_last in [true, false] {
        let mut hub = Hub::default();
        let mut t = Till::connected(&mut hub);
        let a = t.extras();
        let first = t.told.begins(Said::of(&a, t.now), t.now);
        assert!(!t.due(), "one is on its way that says it");
        t.waits("1.2.3");
        assert!(t.due(), "one on its way that says otherwise holds nothing back");
        let b = t.extras();
        let second = t.told.begins(Said::of(&b, t.now), t.now);
        // The older one comes last, and fails or not: it says nothing of the newer.
        hub.hears(&b);
        hub.hears(&a);
        if older_ends_last {
            t.told.ends(second, true, t.now);
            t.told.ends(first, false, t.now);
        } else {
            t.told.ends(first, true, t.now);
            t.told.ends(second, true, t.now);
        }
        assert_eq!(hub.wait.as_ref().map(|w| w.version.as_str()), Some("1.2.3"));
        assert_eq!(t.passes(3600, &mut hub, true), 0);

        // The newer one fails while the older is had: it is the newer that is sent again.
        let a = t.extras();
        let first = t.told.begins(Said::of(&a, t.now), t.now);
        t.promised = None;
        let b = t.extras();
        let second = t.told.begins(Said::of(&b, t.now), t.now);
        t.told.ends(second, false, t.now);
        hub.hears(&a);
        t.told.ends(first, true, t.now);
        assert_eq!(t.passes(60, &mut hub, true), 1);
        assert_eq!(hub.wait, None);
    }
}

/// A report of an install says that nothing waits. Put off all the same, the wait is said again, once it is over.
#[test]
fn a_wait_the_install_took_back_is_said_again_once_nothing_is_in_hand() {
    let mut hub = Hub::default();
    let mut t = Till::connected(&mut hub);
    t.waits("1.2.3");
    assert_eq!(t.passes(10, &mut hub, true), 1);
    t.in_hand = true;
    let installing = ReportExtras { seq: t.turn.next_seq(), window: t.window.clone(), ..Default::default() };
    let n = t.told.begins(Said::of(&installing, t.now), t.now);
    hub.hears(&installing);
    t.told.ends(n, true, t.now);
    assert_eq!(hub.wait, None);
    assert_eq!(t.passes(120, &mut hub, true), 0, "nothing beside an install");
    // The till's window is said then as well: the install rests on it.
    t.window = window(false, "B");
    assert_eq!(t.passes(1, &mut hub, true), 1);
    t.promised = Some("1.2.3".into());
    t.in_hand = false;
    t.passes(60, &mut hub, true);
    assert_eq!(hub.wait.as_ref().map(|w| w.version.as_str()), Some("1.2.3"));
}

#[test]
fn a_till_in_use_is_said_as_before() {
    let mut hub = Hub::default();
    let mut t = Till::connected(&mut hub);
    t.waits("1.2.3");
    t.busy_secs = Some(600);
    assert_eq!(t.passes(120, &mut hub, true), 1, "the wait and the use begin in one report");
    assert_eq!(hub.wait.as_ref().and_then(|w| w.busy_secs), Some(599));
    t.busy_secs = Some(510);
    assert_eq!(t.passes(1, &mut hub, true), 0, "30 seconds more");
    t.busy_secs = Some(600);
    assert_eq!(t.passes(1, &mut hub, true), 1, "a minute more");
    assert_eq!(t.passes(1_000, &mut hub, true), 1, "it ends");
}

#[test]
fn the_first_report_is_the_connections_and_comes_all_the_same_without_one() {
    let mut hub = Hub::default();
    let mut t = Till::connected(&mut hub);
    t.told = Told::new();
    assert_eq!(t.passes(FIRST_SECS, &mut hub, true), 0, "the connection's own is on its way");
    assert_eq!(t.passes(FIRST_SECS, &mut hub, true), 1);
    assert_eq!(t.passes(3600, &mut hub, true), 0);
}

/// A report that never ends (a panic in it) is no report.
#[test]
fn a_report_with_no_end_is_sent_again() {
    let mut hub = Hub::default();
    let mut t = Till::connected(&mut hub);
    t.waits("1.2.3");
    let e = t.extras();
    t.told.begins(Said::of(&e, t.now), t.now);
    assert_eq!(t.passes(NO_END_SECS - 1, &mut hub, true), 0);
    assert_eq!(t.passes(2, &mut hub, true), 1);
}

#[test]
fn one_report_of_a_change_at_a_time() {
    let told = Told::new();
    let out = told.take();
    assert!(out.is_some() && told.take().is_none());
    drop(out);
    assert!(told.take().is_some());
}

/// What `main.rs` and `install.rs` do with it: there is one way to report, off the reporter's own thread for a
/// change, and every report is noted.
#[test]
fn every_report_is_noted_and_a_change_holds_nothing() {
    let main = include_str!("main.rs").replace("\r\n", "\n");
    let body = |name: &str| {
        let i = main.find(&format!("\nfn {name}(")).unwrap_or_else(|| panic!("{name}"));
        main[i..i + main[i..].find("\n}\n").unwrap()].to_string()
    };
    assert_eq!(main.matches("send_report(").count(), 2, "its one caller is `report_to_hub`");
    assert_eq!(main.matches("report_to_hub(").count(), 4);
    assert!(body("start_presence").contains("std::thread::spawn(move || report_to_hub(&reporter, Because::Connected));"));
    let reporter = body("start_turn_reporter");
    assert!(reporter.contains("std::thread::spawn(move || {\n                        let _out = out;\n                        report_to_hub(&reporter, Because::Changed);"));
    assert_eq!(main.matches("report_extras(").count(), 2);
    assert!(body("report_to_hub").contains("told::HERE.compose(told::now, || report_extras(app))"));
    assert!(body("report_to_hub").contains("told::HERE.ends("));
    assert!(body("report_to_hub").contains("if because == Because::Connected {\n        told::HERE.connects();"));
    let install = include_str!("install.rs").replace("\r\n", "\n");
    let made = install.matches("crate::update::ReportExtras {").count();
    let composed = install.matches("told::HERE.compose(crate::told::now, || crate::update::ReportExtras {").count();
    assert_eq!((made, composed, install.matches("told::HERE.ends(").count()), (2, 2, 2));
}
