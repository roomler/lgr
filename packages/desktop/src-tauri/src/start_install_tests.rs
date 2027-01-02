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
const SHORT: Waits = Waits { prove: Duration::from_millis(400), ask: Duration::from_millis(400), ack: Duration::from_millis(400), all: Duration::from_secs(5), before_open: Duration::from_millis(400) };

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
    assert!(fetches(Y, X, false, &s, None, T0));
    assert!(!fetches(Y, X, true, &s, None, T0), "kept already");
    let trial = UpdateState { last_known_good: "0.9.0".into(), attempting: X.into(), ..Default::default() };
    assert!(!fetches(Y, X, false, &trial, None, T0), "X's own installer is the one kept as fetched");
    assert!(!fetches(Y, X, false, &UpdateState { refused: Y.into(), ..proven() }, None, T0));
}

#[test]
fn a_version_that_cannot_be_kept_is_fetched_again_later_and_later() {
    let s = proven();
    let mut last: Option<Fetches> = None;
    let (mut now, mut began) = (T0, vec![]);
    // A day of the loop's ticks, each 15 seconds, on a till that never keeps it.
    while now < T0 + 24 * 3600 {
        if fetches(Y, X, false, &s, last.as_ref(), now) {
            last = Some(Fetches::and(last.as_ref(), Y, now));
            began.push(now - T0);
        }
        now += 15;
    }
    let hour = 3600;
    assert_eq!(began[..5], [0, hour / 4, hour / 4 + hour, hour / 4 + 5 * hour, hour / 4 + 9 * hour]);
    assert_eq!(began.len(), 8);
    // Another version is another matter, and a clock set back holds none for good.
    assert!(fetches("1.2.0", X, false, &s, last.as_ref(), last.as_ref().unwrap().at + 1));
    assert_eq!(Fetches::and(last.as_ref(), "1.2.0", now).times, 1);
    assert!(fetches(Y, X, false, &s, last.as_ref(), T0 - 1));
}

#[test]
fn a_version_is_kept_whole_only_as_found_on_the_disk() {
    use crate::rollback::{Kept, Role};
    let dir = scratch("whole");
    let kept = Kept::new(dir.clone(), TAIL);
    assert_eq!(kept_whole(&kept, Y, X), Err("installer_not_kept".into()));
    kept.store(Role::Candidate, Y, b"y", "sig").unwrap();
    assert_eq!(kept_whole(&kept, Y, X), Err("no_way_back".into()));
    kept.store(Role::LastGood, X, b"x", "sig").unwrap();
    assert_eq!(kept_whole(&kept, Y, X), Ok(()));
    // An antivirus takes the file away.
    std::fs::remove_file(kept.find(Role::Candidate).unwrap().installer).unwrap();
    assert_eq!(kept_whole(&kept, Y, X), Err("installer_not_kept".into()));
    let _ = std::fs::remove_dir_all(&dir);
}

const TAIL: &str = "_x64-setup.exe";

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("lgr-b58-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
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

fn missed(why: &str) -> End {
    End::Missed(Miss::Other, why.into())
}

fn too_slow(why: &str) -> End {
    End::Missed(Miss::Slow, why.into())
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
fn the_longest_start_is_22_seconds_and_a_server_costs_four_of_them() {
    let secs = Duration::from_secs;
    assert_eq!((WAITS.prove, WAITS.ask, WAITS.ack, WAITS.all, WAITS.before_open), (secs(10), secs(2), secs(2), secs(20), secs(2)));
    // Each wait is held by the clock, whatever the other side does.
    let slow = |ask, ack, proof| start(hub((ask, yes()), (ack, true)), FakeTill { slow_proof: proof, ..FakeTill::new(&format!("slow{ask}{ack}{proof}")) });
    for (ask, ack, proof, why) in [(3000, 0, 0, missed("no_answer")), (0, 3000, 0, missed("installing_no_answer")), (0, 0, 3000, too_slow("proof_took_too_long"))] {
        let (end, t, took) = slow(ask, ack, proof);
        assert_eq!(end, why);
        assert!(took < MS(1500), "{why:?}: {took:?}");
        assert_eq!(t.installs(), 0);
    }
}

#[test]
fn nothing_is_asked_for_a_version_that_does_not_prove_what_it_is() {
    let h = Arc::new(hub((0, yes()), (0, true)));
    let t = Arc::new(FakeTill { bad_proof: true, ..FakeTill::new("proof") });
    assert_eq!(run(h.clone(), t.clone(), SHORT, Y), missed("not_proven_here: signature_invalid"));
    assert!(h.asked.lock().unwrap().is_empty());
    assert_eq!(t.all(), "prove");
}

#[test]
fn a_yes_that_comes_after_the_till_opened_is_kept_and_given_back() {
    let (end, t, _) = start(hub((700, yes()), (0, true)), FakeTill::new("late"));
    assert_eq!(end, missed("no_answer"));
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
    for (answer, why) in [(no("sells"), opens("sells")), (no("turn_held"), opens("turn_held")), (no("stopped"), opens("stopped")), (Ok(TurnAnswer::NoTurn), opens("no_turn")), (Err("server_unreachable".into()), missed("no_answer: server_unreachable"))] {
        let (end, t, _) = start(hub((0, answer), (0, true)), FakeTill::new("no"));
        assert_eq!((end, t.all().as_str()), (why, "prove"));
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
    let whys = [opens("installing_not_acknowledged"), missed("installing_no_answer"), opens("way_back_asked"), opens("way_back_asked"), opens("installer_not_started: 5")];
    for (i, ((end, t, _), why)) in ends.into_iter().zip(whys).enumerate() {
        assert_eq!(end, why);
        assert_eq!(t.word(X), (Some(WordStep::GiveBack), true), "{why:?}");
        assert_eq!(t.installs(), usize::from(i == 4), "{why:?}");
    }
    // Its installer did not start, and that is known here: the word waits for no look at the machine's processes.
    let (_, t, _) = start(hub((0, yes()), (0, true)), FakeTill { no_spawn: true, ..FakeTill::new("known") });
    assert_eq!(t.state().held.map(|h| h.step), Some(HeldStep::Confirmed));
    // Not on disk: nothing is said under it, and nothing installed.
    let (end, t, _) = start(hub((0, yes()), (0, true)), FakeTill { disk_full: true, ..FakeTill::new("disk") });
    assert_eq!((end, t.all().as_str()), (missed("turn_not_kept: disk"), "prove keep:Asked"));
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

// ── What a start that misses costs, and the bound of a start (the review's F1, F5) ───────────────

#[test]
fn a_version_that_three_starts_missed_waits_for_no_start_any_more() {
    // The network is not up yet at each logon.
    let t = FakeTill::new("misses");
    for n in 1..=5u32 {
        let one = Arc::new(FakeTill { path: t.path.clone(), ..Default::default() });
        let end = run(Arc::new(hub((0, Err("dns".into())), (0, true))), one, SHORT, Y);
        let (count, saved) = update::change_turn_at(&t.path, |s| {
            // Nobody's word counts: a sale, another till's turn, a way back asked meanwhile, or the installer itself.
            for word in [opens("sells"), opens("turn_held"), opens("way_back_asked"), End::Installing] {
                counted(s, Y, &word);
            }
            counted(s, Y, &end)
        });
        assert_eq!((count, saved), ((n, 0), Ok(())));
        let s = t.state();
        assert_eq!(installs_at_start(true, true, &s, Y), n < STARTS_MISSED_MAX, "after {n}: the cloud lets it install once it is free");
        assert_eq!(due_with(|f| f.turn = s.clone()), Ok(Y.into()), "after {n}: a start with the network up still takes it");
    }
    assert!(installs_at_start(true, true, &t.state(), "1.2.0"), "a newer version begins afresh");
    update::change_turn_at(&t.path, |s| s.start_misses("1.2.0", Miss::Other)).1.unwrap();
    assert_eq!(t.state().start_missed, Some(StartsMissed { version: "1.2.0".into(), starts: 1, slow: 0 }));
}

#[test]
fn a_till_too_slow_to_prove_it_three_times_pays_for_it_no_more() {
    let mut s = TurnState::default();
    s.start_misses(Y, Miss::Other);
    for n in 1..=3u32 {
        assert_eq!(due_with(|f| f.turn = s.clone()), Ok(Y.into()), "after {}", n - 1);
        s.start_misses(Y, Miss::Slow);
    }
    assert_eq!(due_with(|f| f.turn = s.clone()), Err("too_slow_at_its_starts"));
}

#[test]
fn a_promise_that_waited_for_a_start_asks_again_once_no_start_takes_it() {
    let waits = InstallRequest { ask_after: Some(T0 + 4 * 3600), ..request(Origin::Auto, T0) };
    let mut s = TurnState::default();
    assert_eq!(asks_again(waits.clone(), &s).ask_after, waits.ask_after);
    (0..3).for_each(|_| s.start_misses(Y, Miss::Other));
    assert_eq!(asks_again(waits.clone(), &s).ask_after, None);
    let tried = TurnState { start_tried: Some(Y.into()), ..Default::default() };
    assert_eq!(asks_again(waits, &tried).ask_after, None);
}

/// What `conclude` did, in order.
fn concluded(first: Arc<First>, waits: Waits, start: impl FnOnce() -> End + Send + 'static, before: impl FnOnce(&End) + Send + 'static) -> (String, Duration) {
    let did = Arc::new(Mutex::new(Vec::<String>::new()));
    let note = |what: &'static str| {
        let d = did.clone();
        move || d.lock().unwrap().push(what.into())
    };
    let (late, leave, open, saying, began) = (note("late"), note("leave"), note("open"), did.clone(), Instant::now());
    let said = move |e: &End| {
        saying.lock().unwrap().push(format!("{e:?}"));
        before(e);
    };
    conclude(&first, waits, start, move |_| late(), leave, said, open);
    let took = began.elapsed();
    let all = did.lock().unwrap().join(" ");
    (all, took)
}

#[test]
fn the_till_opens_after_every_end_of_a_start_but_the_installers() {
    let new = || Arc::new(First::default());
    let of = |end: End| concluded(new(), SHORT, move || end, |_| {}).0;
    assert_eq!(of(opens("sells")), "Opens(\"sells\") open");
    assert_eq!(of(missed("no_answer")), "Missed(Other, \"no_answer\") open");
    assert_eq!(concluded(new(), SHORT, || panic!("a fault"), |_| {}).0, "Missed(Other, \"a panic: a fault\") open");
    // What is written before it opens fails, or hangs: it opens.
    assert_eq!(concluded(new(), SHORT, || opens("sells"), |_| panic!("disk")).0, "Opens(\"sells\") open");
    let (did, took) = concluded(new(), SHORT, || opens("sells"), |_| std::thread::sleep(MS(3000)));
    assert!(did.ends_with(" open") && took < MS(2000), "{did} {took:?}");
    // Its installer runs: this shell ends for it, and the till does not open.
    assert_eq!(of(End::Installing), "leave");
}

#[test]
fn a_start_that_hangs_anywhere_opens_the_till_and_its_installer_never_runs_beside_it() {
    let first = Arc::new(First::default());
    let brief = Waits { all: MS(300), ..SHORT };
    let mine = first.clone();
    let (tx, rx) = mpsc::channel();
    // An antivirus holds the new file at its start for longer than the whole start may take.
    let (did, took) = concluded(first.clone(), brief, move || {
        std::thread::sleep(MS(900));
        tx.send(mine.is(Side::Installer)).unwrap();
        opens("installer_too_late")
    }, |_| {});
    assert_eq!(did, "Missed(Slow, \"took_too_long\") open");
    assert!(took < MS(850), "{took:?}");
    assert!(first.till_opened());
    assert!(!rx.recv_timeout(Duration::from_secs(5)).unwrap(), "the installer that started late may not run: it is ended");
}

#[test]
fn an_installer_that_runs_has_the_machine_whatever_hangs_or_fails_after_it() {
    let brief = Waits { all: MS(300), ..SHORT };
    let first = Arc::new(First::default());
    let mine = first.clone();
    let hangs = move || {
        assert!(mine.is(Side::Installer));
        std::thread::sleep(MS(900));
        End::Installing
    };
    assert_eq!(concluded(first.clone(), brief, hangs, |_| {}).0, "leave");
    let first = Arc::new(First::default());
    let mine = first.clone();
    let fails = move || {
        assert!(mine.is(Side::Installer));
        panic!("the disk")
    };
    assert_eq!(concluded(first, brief, fails, |_| {}).0, "leave");
}

/// With the installer's own way to start (`install.rs`), wired as `StartTill::install` has it.
#[test]
fn an_installer_that_cannot_be_started_opens_the_till() {
    let none = std::env::temp_dir().join(format!("lgr-1752-none-{}", std::process::id()));
    let first = Arc::new(First::default());
    let mine = first.clone();
    let start = move || match crate::install::spawn_installer_if(&none, None, std::path::Path::new("lgr-no-such-installer.exe"), &|_| {}, Some(&mine)) {
        Ok(_) => End::Installing,
        Err(e) => End::Opens(e.split(':').next().unwrap().into()),
    };
    assert_eq!(concluded(first, SHORT, start, |_| {}).0, "Opens(\"installer_not_started\") open");
}

/// ⚠ It has the machine from its own start on: a till that opened beside it would be closed by it, or be a second one.
#[test]
fn an_installer_that_was_started_keeps_the_till_shut_whatever_comes_after() {
    let first = Arc::new(First::default());
    let mine = first.clone();
    let start = move || {
        let spawn = || std::process::Command::new(std::env::current_exe()?).arg("--list").stdout(std::process::Stdio::null()).spawn();
        crate::install::spawn_for(Some(&mine), spawn).unwrap().wait().unwrap();
        panic!("the disk")
    };
    assert_eq!(concluded(first, SHORT, start, |_| {}).0, "leave");
}

/// A virus scan holds the installer's file, so that its start comes back only after the whole start's bound.
#[test]
fn an_installer_whose_own_start_outlasts_the_bound_opens_the_till_and_is_ended() {
    let (let_go, held) = mpsc::channel::<()>();
    let (tx, came) = mpsc::channel();
    let first = Arc::new(First::default());
    let mine = first.clone();
    let start = move || {
        let spawn = || {
            held.recv().unwrap();
            std::process::Command::new(std::env::current_exe()?).arg("--list").stdout(std::process::Stdio::null()).spawn()
        };
        tx.send(crate::install::spawn_for(Some(&mine), spawn).map(drop)).unwrap();
        End::Installing
    };
    assert_eq!(concluded(first, Waits { all: MS(300), ..SHORT }, start, |_| {}).0, "Missed(Slow, \"took_too_long\") open");
    let_go.send(()).unwrap();
    assert_eq!(came.recv_timeout(Duration::from_secs(20)).unwrap(), Err("installer_too_late".into()), "it started beside the open till");
}

// ── The shell opened again while the installer of its last start runs (F2) ───────────────────────

#[test]
fn the_installer_a_start_began_is_known_until_its_word() {
    let (end, t, _) = start(hub((0, yes()), (0, true)), FakeTill::new("second"));
    assert_eq!(end, End::Installing);
    let s = t.state();
    assert_eq!(awaited(&s, X).map(|h| h.version.as_str()), Some(Y));
    assert!(awaited(&s, Y).is_none(), "the new version opens at once");
    assert!(awaited(&TurnState::default(), X).is_none());
    // Every other install, and every other step of this one, is as built.
    assert!(awaited(&TurnState { start_tried: None, ..s.clone() }, X).is_none());
    for step in [HeldStep::Asked, HeldStep::Confirmed, HeldStep::Started, HeldStep::Failed, HeldStep::GoingBack, HeldStep::Unknown] {
        let mut o = s.clone();
        o.held.as_mut().unwrap().step = step;
        assert!(awaited(&o, X).is_none(), "{step:?}");
    }
    // Its word is decided: no installer of it runs, and that was seen.
    assert_eq!(t.word(X), (Some(WordStep::GiveBack), true));
    assert!(awaited(&{ let mut d = s; d.decide(X, "", |_| true, T0); d }, X).is_none());
}

#[test]
fn a_window_asked_for_meanwhile_opens_with_the_till() {
    for (window, asked, opens) in [(false, false, false), (true, false, true), (false, true, true), (true, true, true)] {
        let g = Gate::default();
        g.shut();
        if asked {
            assert!(g.window_waits());
        }
        let mut with = None;
        g.opens(window, |w| with = Some((w, g.is_shut())));
        assert_eq!(with, Some((opens, false)), "{window} {asked}");
    }
}

/// What `begin` and the till's own part of it do with the pieces tested above.
#[test]
fn a_start_counts_its_end_before_the_till_opens_and_shares_one_first_with_its_installer() {
    let src = include_str!("start_install.rs").replace("\r\n", "\n");
    let begin = &src[src.find("\npub fn begin(").unwrap()..];
    assert!(begin.find("counted(t, &version, end)").unwrap() < begin.find("before();").unwrap());
    assert!(begin.contains("proven: Mutex::new(None), first };") && begin.contains("conclude(&first, WAITS, start, late, leave, said, opens);"));
    let install = include_str!("install.rs").replace("\r\n", "\n");
    assert!(install.contains("match spawn_installer_if(&self.dir, Some(turn), &installer, &|m| self.log(m), Some(&self.first)) {"));
    assert_eq!(install.matches("self.first.till_opened()").count(), 3, "before the notice and `installing`, before the installer, and when it could not be ended");
}

/// What the start that waits does around the pieces tested above. ⚠ Whole lines: a call commented out or only named is none.
#[test]
fn the_window_is_shut_before_a_start_waits_and_the_till_opens_before_its_line_in_the_log() {
    let src = include_str!("start_install.rs").replace("\r\n", "\n");
    let begin: Vec<&str> = src[src.find("\npub fn begin(").unwrap()..src.find("\n#[cfg(test)]").unwrap()].lines().map(str::trim).collect();
    let once = |body: &[&str], line: &str| {
        let at: Vec<usize> = body.iter().enumerate().filter(|(_, l)| **l == line).map(|(i, _)| i).collect();
        assert_eq!(at.len(), 1, "{line}");
        at[0]
    };
    assert!(once(&begin, "GATE.shut();") < once(&begin, "std::thread::spawn(move || {"), "else the tray opens the window beside the installer");
    // `begin`: what is written before the till opens, in its wait; then the closure that opens it.
    let (said, opens, leave) = (once(&begin, "let said = {"), once(&begin, "let opens = {"), once(&begin, "let leave = {"));
    assert!((said..opens).contains(&once(&begin, "before();")));
    // ⚠ A line in the log is a write to the disk, under the logger's lock: one that hangs must not hold the till shut.
    let opened = once(&begin, "open();");
    assert!((opens..leave).contains(&opened));
    assert!(!begin[opens..opened].iter().any(|l| l.contains("log_to(")), "the till opens, then the log says so");
}

/// A fetch ahead is one of the installs that go one at a time, and is counted before it begins.
#[test]
fn a_fetch_ahead_is_counted_before_it_begins_and_never_beside_a_pressed_install() {
    let src = include_str!("main.rs").replace("\r\n", "\n");
    let body = &src[src.find("\nfn fetch_ahead(").unwrap()..];
    let body = &body[..body.find("\n}\n").unwrap()];
    let at = |what: &str| body.find(what).expect(what);
    assert!(at("pending.while_installing(") < at("*last() = Some(this)"));
    assert!(at("*last() = Some(this)") < at("install::fetch_ahead("));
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
    let window = &src[src.find("fn open_lgr_blocking(").unwrap()..];
    let look = window.find("    if start_install::GATE.window_waits() {\n        return Ok(());").unwrap();
    assert!(look < window.find("web::open(").unwrap(), "a person who opens the window meanwhile");
    let services = &src[src.find("fn start_registered_services(").unwrap()..];
    let shut = services.find("GATE.is_shut()").unwrap();
    assert!(shut < services.find("start_bridges(app)").unwrap(), "an enrolment meanwhile opens no bridge either");
}

/// An installer that comes after the till was opened is ended, and not only reported as ended (lgr#1752).
#[test]
#[cfg(windows)]
fn an_installer_that_came_too_late_runs_no_more() {
    let (first, pid) = (First::default(), std::cell::Cell::new(0));
    let spawn = || {
        assert!(first.is(Side::Till));
        let c = std::process::Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn()?;
        pid.set(c.id());
        Ok(c)
    };
    assert_eq!(crate::install::spawn_for(Some(&first), spawn).map(drop), Err("installer_too_late".into()));
    let runs = crate::install::procs::start_of(pid.get());
    crate::install::procs::end(pid.get());
    assert!(pid.get() != 0 && !matches!(runs, Ok(Some(_))), "{runs:?}");
}

/// Once its installer is started, a start opens no till beside it (lgr#1752).
#[test]
fn the_installer_of_a_start_has_the_machine() {
    let none = std::env::temp_dir().join(format!("lgr-1752-none-{}", std::process::id()));
    let first = First::default();
    crate::install::spawn_installer_if(&none, None, std::path::Path::new("whoami"), &|_| {}, Some(&first)).unwrap();
    assert!(!first.is(Side::Till), "the till opens beside it");
}
