use super::*;
use crate::bridge::BridgeState;
use crate::update::{HeldStep, Next, Origin, WordStep};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Instant;

const X: &str = "1.0.0";
const Y: &str = "1.1.0";
const T0: i64 = 1_800_000_000;
const MS: fn(u64) -> Duration = Duration::from_millis;
/// The waits of these tests: long enough for a busy PC, far from the double's own delays.
const SHORT: Waits = Waits { prove: Duration::from_millis(400), ask: Duration::from_millis(400), ack: Duration::from_millis(400) };

fn proven() -> UpdateState {
    // As `begin_attempt` leaves a proven X that waits with Y fetched.
    UpdateState { last_known_good: X.into(), attempting: Y.into(), ..Default::default() }
}

struct Start {
    registered: bool,
    can_here: bool,
    auto_update: bool,
    state: UpdateState,
    turn: TurnState,
    request: Option<InstallRequest>,
    candidate: Option<&'static str>,
    last_good: Option<&'static str>,
}

/// `due` of a start with everything right, but for what `change` makes of it.
fn due_with(change: impl FnOnce(&mut Start)) -> Result<String, &'static str> {
    let mut s = Start { registered: true, can_here: true, auto_update: true, state: proven(), turn: TurnState::default(), request: None, candidate: Some(Y), last_good: Some(X) };
    change(&mut s);
    due(&Facts { running: X, registered: s.registered, can_here: s.can_here, auto_update: s.auto_update, state: &s.state, turn: &s.turn, request: s.request.as_ref(), candidate: s.candidate, last_good: s.last_good, now: T0 })
}

fn request(origin: Origin, at: i64) -> InstallRequest {
    InstallRequest::new(Y, origin, at)
}

#[test]
fn a_fetched_version_that_waits_is_due_at_the_start() {
    assert_eq!(due_with(|_| {}), Ok(Y.into()));
    let waits = request(Origin::Auto, T0 - 60);
    assert_eq!(due_with(|f| f.request = Some(waits.clone())), Ok(Y.into()));
    // Off since Saturday: the switch is still on, whatever the promise's day.
    let old = request(Origin::Auto, T0 - 3 * 24 * 3600);
    assert_eq!(due_with(|f| f.request = Some(old.clone())), Ok(Y.into()));
}

#[test]
fn a_start_installs_nothing_it_must_not() {
    assert_eq!(due_with(|f| f.can_here = false), Err("not_here"), "per-machine, macOS, Linux");
    assert_eq!(due_with(|f| f.registered = false), Err("not_here"));
    for c in [None, Some(X), Some("0.9.0")] {
        assert_eq!(due_with(|f| f.candidate = c), Err("nothing_fetched"), "{c:?}");
    }
    for back in [None, Some("0.9.0")] {
        assert_eq!(due_with(|f| f.last_good = back), Err("no_way_back"), "{back:?}");
    }
    // The start guard's and B57's states: X on trial (a crash loop, a check not made or failed), Y refused.
    let trial = UpdateState { last_known_good: "0.9.0".into(), attempting: X.into(), consecutive_failed_starts: 2, ..Default::default() };
    assert_eq!(due_with(|f| f.state = trial.clone()), Err("not_proven"));
    let again = UpdateState { attempting: X.into(), ..proven() };
    assert_eq!(due_with(|f| f.state = again.clone()), Err("not_proven"), "handed to its installer again, and not proven since");
    let by_hand = UpdateState { last_known_good: "2.0.0".into(), ..Default::default() };
    assert_eq!(due_with(|f| f.state = by_hand.clone()), Err("not_proven"), "a version put back by hand");
    let refused = UpdateState { refused: Y.into(), ..proven() };
    assert_eq!(due_with(|f| f.state = refused.clone()), Err(update::REFUSED_AFTER_CRASH_LOOP), "crash-looped here, or gone back from");
    let tried = TurnState { start_tried: Some(Y.into()), ..Default::default() };
    assert_eq!(due_with(|f| f.turn = tried.clone()), Err("tried_at_a_start"));
    let older_tried = TurnState { start_tried: Some("1.0.5".into()), ..Default::default() };
    assert_eq!(due_with(|f| f.turn = older_tried.clone()), Ok(Y.into()), "a newer one is another matter");
}

#[test]
fn a_start_with_a_turn_kept_at_any_step_asks_for_none() {
    use HeldStep::*;
    for step in [Asked, Confirmed, Installing, Started, Failed, GoingBack, Unknown] {
        for version in [X, Y, "0.9.0"] {
            let t = TurnState { held: Some(HeldTurn::own_turn("T", version, step, false, None, T0)), ..Default::default() };
            assert_eq!(due_with(|f| f.turn = t.clone()), Err("turn_kept"), "{step:?} of {version}");
        }
    }
}

#[test]
fn a_start_with_a_way_back_asked_installs_nothing_whoever_asks() {
    use crate::way_back::{AskedBack, BackBy};
    for by in [BackBy::Person, BackBy::Admin, BackBy::Check] {
        let t = TurnState { backs: vec![AskedBack::new("a", by, X, "0.9.0")], ..Default::default() };
        assert_eq!(due_with(|f| f.turn = t.clone()), Err("way_back_asked"), "{by:?}");
    }
}

#[test]
fn a_start_acts_on_the_switch_or_on_a_press_that_counts() {
    let press = request(Origin::Button, T0 - 60);
    let old = request(Origin::Button, T0 - update::REQUEST_TTL_SECS);
    let loops = request(Origin::Auto, T0 - 60);
    let off = |r: Option<&InstallRequest>| due_with(|f| (f.auto_update, f.request) = (false, r.cloned()));
    assert_eq!(off(Some(&press)), Ok(Y.into()));
    for r in [None, Some(&old), Some(&loops)] {
        assert_eq!(off(r), Err("automatic_updates_off"), "{r:?}");
    }
    // An installer that did not take is the loop's to count, and an attempt cut off may have been one.
    let handed = InstallRequest { handed_over: true, ..loops.clone() };
    assert_eq!(due_with(|f| f.request = Some(handed.clone())), Err("did_not_take"));
    for (e, due) in [("install_did_not_take", false), ("installer_not_started: 5", false), ("update_check_failed: away", true), ("fiscal_command_in_flight", true)] {
        let r = InstallRequest { last_error: Some(e.into()), ..loops.clone() };
        assert_eq!(due_with(|f| f.request = Some(r.clone())).is_ok(), due, "{e}");
    }
}

#[test]
fn a_till_says_that_it_installs_at_its_start_only_where_it_will() {
    let (new, tried) = (TurnState::default(), TurnState { start_tried: Some(Y.into()), ..Default::default() });
    assert!(installs_at_start(true, true, &new, Y));
    assert!(!installs_at_start(false, true, &new, Y) && !installs_at_start(true, false, &new, Y) && !installs_at_start(true, true, &tried, Y));
}

#[test]
fn a_version_is_fetched_ahead_once_and_never_under_a_trial() {
    let s = proven();
    assert!(fetches(Y, X, None, &s, None, T0) && fetches(Y, X, Some(X), &s, None, T0));
    assert!(!fetches(Y, X, Some(Y), &s, None, T0), "kept already");
    let failed = (Y.to_string(), T0);
    assert!(!fetches(Y, X, None, &s, Some(&failed), T0 + 60));
    assert!(fetches(Y, X, None, &s, Some(&failed), T0 + update::RETRY_AFTER_FAILURE_SECS));
    let trial = UpdateState { last_known_good: "0.9.0".into(), attempting: X.into(), ..Default::default() };
    assert!(!fetches(Y, X, None, &trial, None, T0), "X's own installer is the one kept as fetched");
    assert!(!fetches(Y, X, None, &UpdateState { refused: Y.into(), ..proven() }, None, T0));
}

// ── The start, on doubles ────────────────────────────────────────────────────────────────────────

/// A hub that answers each question after a delay.
struct FakeHub {
    ask: (u64, Result<TurnAnswer, String>),
    ack: (u64, bool),
    /// The one turn of the shop, for two tills.
    taken: Option<Arc<Mutex<Option<String>>>>,
    asked: Mutex<Vec<Question>>,
}

fn yes() -> Result<TurnAnswer, String> {
    Ok(TurnAnswer::Yes { turn: "T1".into(), not_made: false })
}

fn hub(ask: (u64, Result<TurnAnswer, String>), ack: (u64, bool)) -> FakeHub {
    FakeHub { ask, ack, taken: None, asked: Mutex::new(Vec::new()) }
}

impl Hub for FakeHub {
    fn ask(&self, q: &Question) -> Result<TurnAnswer, String> {
        self.asked.lock().unwrap().push(q.clone());
        std::thread::sleep(MS(self.ask.0));
        if let Some(t) = &self.taken {
            let mut t = t.lock().unwrap();
            if t.is_some() {
                return Ok(TurnAnswer::No { reason: "turn_held".into(), retry_after_secs: 60, why: vec![] });
            }
            *t = Some("T1".into());
        }
        self.ask.1.clone()
    }
    fn installing(&self, word: &TurnWord) -> Result<Option<WordAck>, String> {
        std::thread::sleep(MS(self.ack.0));
        Ok(Some(serde_json::from_value(serde_json::json!({ "step": word.step, "turn": word.turn, "ack": self.ack.1, "acted": self.ack.1 })).unwrap()))
    }
}

/// A till whose turn is on disk, as a real one's.
#[derive(Default)]
struct FakeTill {
    path: PathBuf,
    did: Mutex<Vec<String>>,
    bad_proof: bool,
    slow_proof: u64,
    /// Said by `called_off` from its nth call on.
    off_from: Option<u32>,
    looks: AtomicU32,
    disk_full: bool,
    no_spawn: bool,
}

impl FakeTill {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("lgr-b58-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = update::turn_path(&dir);
        let _ = std::fs::remove_file(&path);
        Self { path, ..Default::default() }
    }
    fn did(&self, what: impl Into<String>) {
        self.did.lock().unwrap().push(what.into());
    }
    fn all(&self) -> String {
        self.did.lock().unwrap().join(" ")
    }
    fn state(&self) -> TurnState {
        update::read_turn(&self.path)
    }
    /// The word the next look decides, by the shell of `running`, and whether its printer is open then.
    fn word(&self, running: &str) -> (Option<WordStep>, bool) {
        let (mut t, bridge) = (self.state(), BridgeState::default());
        if t.refuses() {
            bridge.hold_now();
        }
        let next = crate::back_desk::decide_and_open(&mut t, &bridge, running, "", |_| true, T0);
        (match next { Next::Say(w) => Some(w.step), _ => None }, !bridge.held())
    }
    fn installs(&self) -> usize {
        self.did.lock().unwrap().iter().filter(|d| *d == "install").count()
    }
}

impl Till for FakeTill {
    fn runs(&self) -> String {
        X.into()
    }
    fn prove(&self, _: &str) -> Result<(), String> {
        self.did("prove");
        std::thread::sleep(MS(self.slow_proof));
        if self.bad_proof { Err("signature_invalid".into()) } else { Ok(()) }
    }
    fn keep(&self, held: HeldTurn) -> Result<(), String> {
        self.did(format!("keep:{:?}", held.step));
        if self.disk_full {
            return Err("disk".into());
        }
        update::change_turn_at(&self.path, |t| t.held = Some(held)).1
    }
    fn notice(&self, _: &str) {
        self.did("notice");
    }
    fn called_off(&self) -> Option<&'static str> {
        let n = self.looks.fetch_add(1, Ordering::SeqCst) + 1;
        self.off_from.filter(|at| n >= *at).map(|_| "way_back_asked")
    }
    fn begins(&self, turn: &str, version: &str) -> Result<(), String> {
        self.did("begins");
        begins_at(&self.path, turn, version, T0, Some(1))
    }
    fn install(&self, _: &str, _: &str) -> Result<(), String> {
        self.did("install");
        if self.no_spawn { Err("installer_not_started: 5".into()) } else { Ok(()) }
    }
    fn not_started(&self, turn: &str) {
        update::change_held_at(&self.path, turn, |h| h.step = HeldStep::Confirmed).unwrap();
    }
    fn log(&self, msg: &str) {
        self.did(format!("log:{msg}"));
    }
}

fn start(h: FakeHub, t: FakeTill) -> (End, Arc<FakeTill>, Duration) {
    let (t, began) = (Arc::new(t), Instant::now());
    let end = run(Arc::new(h), t.clone(), SHORT, Y);
    (end, t, began.elapsed())
}

fn opens(why: &str) -> End {
    End::Opens(why.into())
}

#[test]
fn a_start_installs_in_one_order_with_one_question_that_says_it_is_made_at_the_start() {
    let t = Arc::new(FakeTill::new("order"));
    let h = Arc::new(hub((0, yes()), (0, true)));
    assert_eq!(run(h.clone(), t.clone(), SHORT, Y), End::Installing);
    assert_eq!(t.all(), "prove keep:Asked notice begins install");
    let asked = h.asked.lock().unwrap();
    assert_eq!(asked.len(), 1);
    let q = &asked[0];
    assert_eq!((q.step, q.version.as_str(), q.runs.as_deref(), q.at_start, q.start_install, q.way_back), ("ask", Y, Some(X), Some(true), Some(true), Some(true)));
    // On disk before the installer: the step, and that this start tried it.
    let s = t.state();
    assert_eq!((s.held.as_ref().map(|h| h.step), s.start_tried.as_deref()), (Some(HeldStep::Installing), Some(Y)));
}

#[test]
fn the_longest_start_is_fourteen_seconds_and_a_server_costs_four_of_them() {
    assert_eq!((WAITS.prove, WAITS.ask, WAITS.ack), (Duration::from_secs(10), Duration::from_secs(2), Duration::from_secs(2)));
    // Each wait is held by the clock, whatever the other side does.
    let slow = |ask, ack, proof| start(hub((ask, yes()), (ack, true)), FakeTill { slow_proof: proof, ..FakeTill::new(&format!("slow{ask}{ack}{proof}")) });
    for (ask, ack, proof, why) in [(3000, 0, 0, "no_answer"), (0, 3000, 0, "installing_not_acknowledged"), (0, 0, 3000, "proof_took_too_long")] {
        let (end, t, took) = slow(ask, ack, proof);
        assert_eq!(end, opens(why));
        assert!(took < MS(1500), "{why}: {took:?}");
        assert_eq!(t.installs(), 0);
    }
}

#[test]
fn nothing_is_asked_for_a_version_that_does_not_prove_what_it_is() {
    let h = Arc::new(hub((0, yes()), (0, true)));
    let t = Arc::new(FakeTill { bad_proof: true, ..FakeTill::new("proof") });
    assert_eq!(run(h.clone(), t.clone(), SHORT, Y), opens("not_proven_here: signature_invalid"));
    assert!(h.asked.lock().unwrap().is_empty());
    assert_eq!(t.all(), "prove");
}

#[test]
fn a_yes_that_comes_after_the_till_opened_is_kept_and_given_back() {
    let (end, t, _) = start(hub((700, yes()), (0, true)), FakeTill::new("late"));
    assert_eq!(end, opens("no_answer"));
    assert!(t.state().held.is_none());
    let until = Instant::now() + Duration::from_secs(5);
    while t.state().held.is_none() && Instant::now() < until {
        std::thread::sleep(MS(20));
    }
    assert_eq!(t.word(X), (Some(WordStep::GiveBack), true));
    assert_eq!(t.installs(), 0);
}

#[test]
fn every_other_answer_opens_the_till_and_installs_nothing() {
    let no = |r: &str| Ok(TurnAnswer::No { reason: r.into(), retry_after_secs: 60, why: vec![] });
    // A sale, a storno or an open receipt of before the restart (`sells`), a stop, a server away or older.
    for (answer, why) in [(no("sells"), "sells"), (no("turn_held"), "turn_held"), (no("stopped"), "stopped"), (Ok(TurnAnswer::NoTurn), "no_turn"), (Err("server_unreachable".into()), "no_answer: server_unreachable")] {
        let (end, t, _) = start(hub((0, answer), (0, true)), FakeTill::new("no"));
        assert_eq!((end, t.all().as_str()), (opens(why), "prove"));
        assert!(t.state().held.is_none());
    }
    // Its own turn, of a till that lost its disk state: kept as told, and its printer stays shut until its word.
    let own = TurnAnswer::OwnTurn { turn: "T0".into(), version: Y.into(), step: HeldStep::Installing, legacy: false, back_to: None };
    let (end, t, _) = start(hub((0, Ok(own)), (0, true)), FakeTill::new("own"));
    assert_eq!((end, t.installs(), t.state().refuses()), (opens("own_turn"), 0, true));
    let ended = TurnAnswer::TurnEnded { turn: "T0".into(), version: Y.into(), retry_after_secs: 10 };
    let (end, t, _) = start(hub((0, Ok(ended)), (0, true)), FakeTill::new("ended"));
    assert_eq!((end, t.installs(), t.state().held.map(|h| h.step)), (opens("turn_ended"), 0, Some(HeldStep::Unknown)));
}

#[test]
fn a_turn_not_installed_under_is_given_back_with_the_printer_open() {
    let ends: Vec<(End, Arc<FakeTill>, Duration)> = vec![
        start(hub((0, yes()), (0, false)), FakeTill::new("nack")),
        start(hub((0, yes()), (3000, true)), FakeTill::new("lateack")),
        start(hub((0, yes()), (0, true)), FakeTill { off_from: Some(1), ..FakeTill::new("off1") }),
        start(hub((0, yes()), (0, true)), FakeTill { off_from: Some(2), ..FakeTill::new("off2") }),
        start(hub((0, yes()), (0, true)), FakeTill { no_spawn: true, ..FakeTill::new("nospawn") }),
    ];
    let whys = ["installing_not_acknowledged", "installing_not_acknowledged", "way_back_asked", "way_back_asked", "installer_not_started: 5"];
    for ((end, t, _), why) in ends.into_iter().zip(whys) {
        assert_eq!(end, opens(why));
        assert_eq!(t.word(X), (Some(WordStep::GiveBack), true), "{why}");
        assert_eq!(t.installs(), usize::from(why.starts_with("installer")), "{why}");
    }
    // Its installer did not start, and that is known here: the word waits for no look at the machine's processes.
    let (_, t, _) = start(hub((0, yes()), (0, true)), FakeTill { no_spawn: true, ..FakeTill::new("known") });
    assert_eq!(t.state().held.map(|h| h.step), Some(HeldStep::Confirmed));
    // Not on disk: nothing is said under it, and nothing installed.
    let (end, t, _) = start(hub((0, yes()), (0, true)), FakeTill { disk_full: true, ..FakeTill::new("disk") });
    assert_eq!((end, t.all().as_str()), (opens("turn_not_kept: disk"), "prove keep:Asked"));
}

#[test]
fn a_till_whose_installer_never_takes_tries_it_once_however_often_it_starts() {
    let (end, t, _) = start(hub((0, yes()), (0, true)), FakeTill::new("again"));
    assert_eq!((end, t.installs()), (End::Installing, 1));
    // X runs again, with the installer gone: first its turn's word, given back, then nothing at any start.
    let s = t.state();
    assert_eq!(due_with(|f| f.turn = s.clone()), Err("turn_kept"));
    assert_eq!(t.word(X), (Some(WordStep::GiveBack), true));
    let over = TurnState { held: None, ..s };
    assert_eq!(due_with(|f| f.turn = over.clone()), Err("tried_at_a_start"));
    // Y runs: its word is `started`, whatever this start kept.
    assert_eq!(t.word(Y), (Some(WordStep::Started), true));
}

#[test]
fn two_tills_that_start_in_the_same_second_take_one_turn() {
    let shop = Arc::new(Mutex::new(None));
    let till = |n: &str| {
        let (mut h, t) = (hub((50, yes()), (0, true)), Arc::new(FakeTill::new(n)));
        h.taken = Some(shop.clone());
        let mine = t.clone();
        (std::thread::spawn(move || run(Arc::new(h), mine, SHORT, Y)), t)
    };
    let (a, b) = (till("two-a"), till("two-b"));
    let ends = [a.0.join().unwrap(), b.0.join().unwrap()];
    assert_eq!(ends.iter().filter(|e| **e == End::Installing).count(), 1, "{ends:?}");
    assert!(ends.contains(&opens("turn_held")));
    assert_eq!(a.1.installs() + b.1.installs(), 1);
}

#[test]
fn an_attempt_that_is_not_on_disk_starts_no_installer() {
    let t = FakeTill::new("begins");
    assert!(begins_at(&t.path, "T1", Y, T0, Some(1)).is_err(), "no turn is kept");
    assert_eq!(t.state(), TurnState::default());
}

#[test]
fn what_is_asked_before_the_till_opens_waits_for_it() {
    let g = Gate::default();
    assert!(!g.is_shut() && !g.window_waits(), "an ordinary start is never shut");
    g.shut();
    assert!(g.is_shut() && !g.open(), "nobody asked for the window");
    g.shut();
    assert!(g.window_waits());
    assert!(g.open() && !g.is_shut() && !g.window_waits());
}

/// `setup` opens nothing by itself: the window and the bridges come from `open_the_till` alone.
#[test]
fn the_window_and_the_bridges_open_in_one_place_at_a_start() {
    let src = include_str!("main.rs").replace("\r\n", "\n");
    let setup = &src[src.find(".setup(move |app| {").unwrap()..src.find(".on_window_event(").unwrap()];
    for opener in ["open_lgr_blocking(", "web::open(", "start_registered_services(", "start_bridges(", "start_auto_update("] {
        assert!(!setup.contains(opener), "{opener} in setup");
    }
    assert_eq!(setup.matches("open_the_till(").count(), 2, "after an install put off, or at once");
    let services = &src[src.find("fn start_registered_services(").unwrap()..];
    let shut = services.find("GATE.is_shut()").unwrap();
    assert!(shut < services.find("start_bridges(app)").unwrap(), "an enrolment meanwhile opens no bridge either");
}
