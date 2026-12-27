//! FR-20.128, step 3: the whole way from a press to X's first report, on doubles of the server (as the hub of
//! this block answers), the clock, the disk and the installer; the state is the real file, the printer's gate
//! the real one.
use super::*;
use crate::bridge::BridgeState;
use crate::check::{Outcome, UpdateCheck};
use crate::enroll::SelfReported;
use crate::update::{Question, TurnAnswer, TurnTill, TurnWord, WindowWord, WordAck, WordStep};
use crate::way_back::{Stuck, INSTALLER_ENDED, NO_ANSWER, PAGE_UNHEARD, UNTOLD_SECS, WINDOW_OPEN};
use std::cell::{Cell, RefCell};

const Y: &str = "1.4.0";
const X: &str = "1.3.9";

// ── The hub ──────────────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq)]
enum At {
    Asked,
    Started,
    Failed,
    GoingBack,
}

/// The till's turn there. `press`: at `failed` by a press alone. `ask`: whose way back it is (`back.id`).
#[derive(Debug, Clone, PartialEq)]
struct Turn {
    id: String,
    at: At,
    press: bool,
    ask: String,
}

#[derive(Default)]
struct Server {
    turn: Option<Turn>,
    given: u32,
    /// Rounds a turn stands at `asked`: two minutes, and it ends.
    waited: u32,
    away: bool,
    /// It hears a word, and its answer is lost.
    deaf: bool,
    /// From before section 7.
    no_not_made: bool,
    /// A sale begins between its two questions.
    sells: bool,
    /// What it answers instead, while there is any.
    says: Vec<Result<TurnAnswer, String>>,
    admin_asks: Vec<String>,
    asked: Vec<Question>,
    words: Vec<TurnWord>,
}

fn away() -> Result<TurnAnswer, String> {
    Err("server_timeout".into())
}
fn no(reason: &str, why: &[&str]) -> Result<TurnAnswer, String> {
    Ok(TurnAnswer::No { reason: reason.into(), retry_after_secs: 60, why: why.iter().map(|w| w.to_string()).collect() })
}

impl Server {
    /// *Release again*: every open ask of an administrator ends, and the turn it was given with it, or that goes on
    /// with its check (`till-turn-left.ts#releasedAsks`).
    fn release(&mut self) {
        let asks = std::mem::take(&mut self.admin_asks);
        self.turn = self.turn.take().and_then(|t| match t.at {
            At::Asked if asks.contains(&t.ask) => None,
            At::Failed if asks.contains(&t.ask) && t.press => Some(Turn { at: At::Started, press: false, ..t }),
            _ => Some(t),
        });
    }
    fn refuses(&self) -> bool {
        self.turn.as_ref().is_some_and(|t| t.at == At::GoingBack)
    }
    fn ask(&mut self, q: &Question) -> Result<TurnAnswer, String> {
        if self.away {
            return away();
        }
        self.asked.push(q.clone());
        if q.window.as_ref().is_some_and(|w| w.open) {
            return no("sells", &[WINDOW_OPEN]);
        }
        if !self.says.is_empty() {
            return self.says.remove(0);
        }
        let back = q.back.as_ref().expect("only ways back are asked here");
        if back.by == BackBy::Admin && !self.admin_asks.contains(&back.id) {
            return no("back_not_due", &[]);
        }
        match &mut self.turn {
            Some(t) if t.at == At::GoingBack => return Ok(TurnAnswer::OwnTurn { turn: t.id.clone(), version: Y.into(), step: HeldStep::GoingBack, legacy: false, back_to: Some(X.into()) }),
            Some(t) if t.at != At::Asked => {
                t.press |= t.at == At::Started;
                t.at = At::Failed;
                t.ask = back.id.clone();
            }
            _ => {
                self.given += 1;
                self.waited = 0;
                self.turn = Some(Turn { id: format!("B{}", self.given), at: At::Asked, press: false, ask: back.id.clone() });
            }
        }
        Ok(TurnAnswer::Yes { turn: self.turn.as_ref().unwrap().id.clone(), not_made: false })
    }
    fn confirm(&mut self, q: &Question) -> Result<TurnAnswer, String> {
        if self.away {
            return away();
        }
        self.asked.push(q.clone());
        if !self.says.is_empty() {
            let own = self.turn.as_ref().is_some_and(|t| t.at == At::Failed);
            if !own {
                self.turn = None;
            }
            return self.says.remove(0);
        }
        if self.sells {
            return no("sells", &["sale_in_hand"]);
        }
        match self.turn.as_mut().filter(|t| Some(&t.id) == q.turn.as_ref() && t.at != At::Started) {
            Some(t) => {
                t.at = At::GoingBack;
                Ok(TurnAnswer::Yes { turn: t.id.clone(), not_made: !self.no_not_made })
            }
            None => no("stale", &[]),
        }
    }
    fn hear(&mut self, w: &TurnWord) -> Result<WordAck, String> {
        if self.away {
            return Err("server_timeout".into());
        }
        self.words.push(w.clone());
        let mine = self.turn.clone().filter(|t| t.id == w.turn);
        let after = mine.as_ref().and_then(|t| match (w.step, t.at) {
            (WordStep::GiveBack, At::Asked) | (WordStep::BackNotMade, At::GoingBack) => Some(None),
            (WordStep::GiveBack, At::Failed) if t.press => Some(Some(Turn { at: At::Started, press: false, ..t.clone() })),
            (WordStep::Started, _) if w.version.as_deref() == Some(X) => Some(None),
            (WordStep::Verdict, _) if w.verdict.as_deref() == Some("failed") => Some(Some(Turn { at: At::Failed, press: false, ..t.clone() })),
            (WordStep::Verdict, At::Asked) | (WordStep::Verdict, At::Started) | (WordStep::Verdict, At::Failed) | (WordStep::Verdict, At::GoingBack) => Some(None),
            _ => None,
        });
        if let Some(turn) = after.clone() {
            self.turn = turn;
        }
        if std::mem::take(&mut self.deaf) {
            return Err("server_timeout".into());
        }
        Ok(WordAck { step: w.step, turn: w.turn.clone(), ack: true, acted: after.is_some() })
    }
}

// ── The till ─────────────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq)]
enum Installer {
    Takes,
    DoesNotStart,
    /// It runs, ends, and Y is still there.
    EndsWithoutX,
}

/// The LGR window. Its page asks before it is left where something is unfinished in it.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Page {
    Closed,
    Clean,
    Unfinished,
    /// It runs nothing: no question comes.
    Hangs,
    /// Its question was answered: it stays.
    Stays,
}

/// What goes wrong at the walk's `at`th step.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Fault {
    None,
    CalledOff,
    ServerGone,
    Restart,
    DiskFull,
    /// X's installer proves itself no more.
    Damaged,
    /// The hub ends its turn.
    TurnEnds,
    /// *Release again* on the Desktops page.
    Released,
    /// The check of Y comes to its verdict.
    Proven,
    CheckFails,
    /// The hub hears the question or the word, and its answer is lost.
    AnswerLost,
}

struct World {
    dir: std::path::PathBuf,
    now: Cell<i64>,
    hub: RefCell<Server>,
    check: RefCell<CheckState>,
    installer: Cell<Installer>,
    /// The versions an installer started for.
    spawned: Cell<u32>,
    /// So many more looks find an installer that runs.
    runs: Cell<u32>,
    valid: Cell<bool>,
    not_now: Cell<bool>,
    notices: Cell<u32>,
    reloads: Cell<u32>,
    settled: Cell<u32>,
    fault: Cell<Fault>,
    steps: Cell<u32>,
    fault_at: Cell<u32>,
    /// The call off was taken before any installer began.
    off: Cell<bool>,
    /// The next answer of the hub is lost.
    lose: Cell<bool>,
    /// The LGR window, and what the shell last said of it.
    window: Cell<Page>,
    said_open: Cell<Option<bool>>,
    /// Seconds its page was waited for; at `answers` a person answers its question so.
    waited: Cell<i64>,
    answers: Cell<Option<(i64, Page)>>,
    /// It was asked, brought to the front, destroyed.
    window_log: RefCell<Vec<&'static str>>,
    /// Looked at while a question is on its way.
    in_question: RefCell<Vec<bool>>,
}

/// One run of the shell.
struct Run<'a> {
    w: &'a World,
    version: &'static str,
    process: Process,
    bridge: BridgeState,
    in_hand: Cell<bool>,
}

/// The process ends here (no panic is printed).
struct Ends;

fn world(fault: Fault, at: u32) -> World {
    let dir = std::env::temp_dir().join(format!("lgr-desk-{}", crate::check::new_id()));
    std::fs::create_dir_all(&dir).unwrap();
    World {
        dir,
        now: Cell::new(update::now_unix()),
        hub: Default::default(),
        check: Default::default(),
        installer: Cell::new(Installer::Takes),
        spawned: Cell::new(0),
        runs: Cell::new(0),
        valid: Cell::new(true),
        not_now: Cell::new(false),
        notices: Cell::new(0),
        reloads: Cell::new(0),
        settled: Cell::new(0),
        fault: Cell::new(fault),
        steps: Cell::new(0),
        fault_at: Cell::new(at),
        off: Cell::new(false),
        lose: Cell::new(false),
        window: Cell::new(Page::Closed),
        said_open: Cell::new(None),
        waited: Cell::new(0),
        answers: Cell::new(None),
        window_log: Default::default(),
        in_question: Default::default(),
    }
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl World {
    fn run(&self, version: &'static str) -> Run<'_> {
        let r = Run { w: self, version, process: Process::new(), bridge: BridgeState::default(), in_hand: Cell::new(false) };
        // As `main.rs#setup`.
        change(&r, |t| t.at_start(version));
        if change(&r, |t| t.refuses()) {
            r.bridge.hold_now();
        }
        r
    }
    fn disk(&self, full: bool) {
        // The file is written beside its place first: a folder there takes nothing.
        let tmp = update::turn_path(&self.dir).with_extension("json.tmp");
        let _ = if full { std::fs::create_dir(tmp) } else { std::fs::remove_dir(tmp) };
    }
    fn state(&self) -> TurnState {
        update::read_turn(&update::turn_path(&self.dir))
    }
    fn own_turn(&self) {
        self.hub.borrow_mut().turn = Some(Turn { id: "T1".into(), at: At::Started, press: false, ask: String::new() });
        let held = HeldTurn { step: HeldStep::Started, installers: vec![update::InstallerRun { pid: 7, start: "old".into() }], ..HeldTurn::confirmed("T1", Y, 0) };
        update::change_turn_at(&update::turn_path(&self.dir), |t| t.held = Some(held)).1.unwrap();
    }
}

impl Run<'_> {
    /// A step of the way: the fault comes at its number.
    fn step(&self) {
        let w = self.w;
        w.steps.set(w.steps.get() + 1);
        if w.steps.get() != w.fault_at.get() + 1 {
            return;
        }
        match w.fault.get() {
            Fault::None => {}
            Fault::CalledOff => w.off.set(call_off(self) && w.spawned.get() == 0),
            Fault::ServerGone => w.hub.borrow_mut().away = true,
            Fault::DiskFull => w.disk(true),
            Fault::TurnEnds => w.hub.borrow_mut().turn = None,
            Fault::Released => w.hub.borrow_mut().release(),
            Fault::Proven => change(self, |t| t.proven(Y, true)),
            Fault::CheckFails => {
                change(self, |t| t.check_failed(Y, X));
                // (it hears the check on a report of its own)
                if let Some(t) = w.hub.borrow_mut().turn.as_mut() {
                    t.press = false;
                }
            }
            Fault::AnswerLost => w.lose.set(true),
            Fault::Damaged => w.valid.set(false),
            Fault::Restart => std::panic::resume_unwind(Box::new(Ends)),
        }
    }
    /// A server gone while its answer was on its way.
    fn lost<T>(&self, a: Result<T, String>) -> Result<T, String> {
        if self.w.lose.take() || self.w.hub.borrow().away { Err("server_timeout".into()) } else { a }
    }
    fn path(&self) -> std::path::PathBuf {
        update::turn_path(&self.w.dir)
    }
    fn view(&self) -> BackView {
        page(self, false)
    }
    /// The reporter: the word that is due, and its answer.
    fn report(&self) {
        let _ = decide(self);
        let mut said = change(self, |t| t.report(None, None));
        on_report(self, &mut said);
        let Some(word) = said.turn.clone() else { return };
        let ack = self.w.hub.borrow_mut().hear(&word);
        self.step();
        if let Ok(ack) = self.lost(ack) {
            heard(self, &said, &SelfReported { turn: Some(ack), ..Default::default() });
        }
    }
    fn round(&self) {
        self.w.now.set(self.w.now.get() + 61);
        // The reporter's look at the LGR window.
        if self.w.said_open.get().is_some() {
            window_is(self, self.open());
        }
        tick(self, false);
        self.report();
        let mut hub = self.w.hub.borrow_mut();
        hub.waited += 1;
        if hub.waited > 2 && hub.turn.as_ref().is_some_and(|t| t.at == At::Asked) {
            hub.turn = None;
        }
    }
    fn sells(&self) -> bool {
        self.bridge.command_runs() && !self.w.hub.borrow().refuses()
    }
}

struct Ear<'a, 'b>(&'a Run<'b>);

impl TurnHub for Ear<'_, '_> {
    fn ask(&self, q: &Question) -> Result<TurnAnswer, String> {
        self.0.w.in_question.borrow_mut().push(waits(self.0));
        let a = self.0.w.hub.borrow_mut().ask(q);
        self.0.step();
        self.0.lost(a)
    }
    fn confirm(&self, q: &Question) -> Result<TurnAnswer, String> {
        self.0.step();
        let kept = self.0.w.state().held;
        assert!(kept.is_some_and(|h| h.confirm_sent || h.check_failed || h.step == HeldStep::GoingBack), "kept as sent before its second question");
        let a = self.0.w.hub.borrow_mut().confirm(q);
        self.0.step();
        self.0.lost(a)
    }
    fn say(&self, w: &TurnWord, _: std::time::Duration) -> Result<Option<WordAck>, String> {
        let a = self.0.w.hub.borrow_mut().hear(w);
        self.0.step();
        self.0.lost(a).map(Some)
    }
}

impl TurnTill for Run<'_> {
    fn held(&self) -> Option<HeldTurn> {
        change(self, |t| t.held.clone())
    }
    fn runs(&self) -> String {
        self.version.into()
    }
    fn window(&self) -> Option<WindowWord> {
        self.w.said_open.get().map(|open| WindowWord { open, since: String::new() })
    }
    fn way_back(&self) -> bool {
        true
    }
    fn notice(&self, _: &str) -> bool {
        self.w.notices.set(self.w.notices.get() + 1);
        self.step();
        !self.w.not_now.get()
    }
    fn hold_when_idle(&self) -> bool {
        self.step();
        self.bridge.hold_when_idle(std::time::Duration::ZERO)
    }
    fn keep_turn(&self, held: HeldTurn) -> Result<(), String> {
        self.step();
        turn(self, |t| t.keep(held, &self.bridge)).1
    }
    fn forget_asked(&self) {
        change(self, TurnState::forget_asked);
    }
    fn acknowledged(&self, _: &str) -> Result<(), String> {
        unreachable!()
    }
    fn install(&self, _: &str) -> Result<(), String> {
        unreachable!("never an install")
    }
    fn install_not_started(&self, _: &str) {
        unreachable!()
    }
    fn pause(&self, _: u64) -> bool {
        false
    }
    fn can_go_back(&self, _: &str) -> bool {
        self.w.valid.get()
    }
    fn going_back(&self, id: &str, ok: bool) -> Result<(), String> {
        self.step();
        update::change_held_at(&self.path(), id, |h| {
            h.step = HeldStep::GoingBack;
            h.not_made_ok = ok;
            h.back_spawned = false;
        })
    }
    fn not_made(&self, id: &str, why: &str) -> Result<(), String> {
        way_back::not_made_at(&self.path(), &self.bridge, &self.process, id, why)
    }
    fn go_back(&self, id: &str, _: &str) -> Result<(), String> {
        self.start(Some(id))
    }
    fn hub_ended(&self, id: &str) {
        let _ = update::change_held_at(&self.path(), id, |h| h.hub_ended = true);
    }
    fn way_back_later(&self, id: &str, secs: u64) {
        let at = self.w.now.get() + secs as i64;
        let _ = update::change_held_at(&self.path(), id, |h| h.way_back_after = Some(at));
    }
    fn way_back_stuck(&self, id: &str, why: &str, not_made: bool) {
        self.process.set_stuck(Some(Stuck { turn: id.into(), why: why.into(), not_made }));
        if !not_made {
            let _ = update::change_held_at(&self.path(), id, |h| h.way_back_stuck = true);
        }
    }
    fn is_stuck(&self, h: &HeldTurn) -> bool {
        h.way_back_stuck || self.process.is_stuck(&h.turn)
    }
    fn learn_due(&self, _: &str) -> bool {
        false
    }
    fn person_waits(&self) -> bool {
        change(self, |t| t.person_waits())
    }
}

impl Run<'_> {
    fn none_runs(&self) -> bool {
        let n = self.w.runs.get();
        self.w.runs.set(n.saturating_sub(1));
        n == 0
    }
    fn start(&self, id: Option<&str>) -> Result<(), String> {
        self.step();
        assert!(!self.bridge.command_runs(), "new commands are refused before X starts");
        if let Some(id) = id {
            crate::install::keep_installer_path(&self.path(), id, "x-setup.exe").map_err(|e| if e == way_back::CALLED_OFF { e } else { format!("installer_not_started: {e}") })?;
        }
        if self.w.installer.get() == Installer::DoesNotStart {
            return Err("installer_not_started: os error 5".into());
        }
        self.w.spawned.set(self.w.spawned.get() + 1);
        std::panic::resume_unwind(Box::new(Ends))
    }
}

impl BackTill for Run<'_> {
    fn no_installer(&self, _: &HeldTurn) -> bool {
        self.none_runs()
    }
    fn release(&self) {
        self.bridge.release_hold();
    }
    fn go_alone(&self, id: Option<&str>, _: &str) -> Result<(), String> {
        self.start(id)
    }
    fn stands(&self, b: &AskedBack) -> bool {
        change(self, |t| t.stands_here(&self.process, &b.id))
    }
    fn go_in(&self, id: &str, b: &AskedBack, confirm_sent: bool) -> Result<bool, String> {
        self.step();
        let (own, saved) = turn(self, |t| t.go_in(id, b, confirm_sent));
        saved.map(|()| own)
    }
    fn second_refused(&self, id: &str, stale: bool) {
        change(self, |t| t.second_refused(id, stale));
    }
    fn starts(&self, b: &AskedBack) -> bool {
        change(self, |t| t.starts_here(&self.process, &b.id))
    }
    fn heard(&self, said: &TurnWord, ack: &WordAck) {
        heard_word(self, said, ack);
    }
}

impl Desk for Run<'_> {
    fn path(&self) -> Result<std::path::PathBuf, String> {
        Ok(Run::path(self))
    }
    fn process(&self) -> &Process {
        &self.process
    }
    fn bridge(&self) -> &BridgeState {
        &self.bridge
    }
    fn running(&self) -> String {
        self.version.into()
    }
    fn now(&self) -> i64 {
        self.w.now.get()
    }
    fn offered(&self) -> Result<String, String> {
        if self.version == Y && self.w.valid.get() { Ok(X.into()) } else { Err("no_rollback_kept".into()) }
    }
    fn versions(&self) -> (String, String) {
        (X.into(), String::new())
    }
    fn check(&self, change: &mut dyn FnMut(&mut CheckState)) {
        change(&mut self.w.check.borrow_mut());
    }
    fn no_installer(&self, _: &HeldTurn) -> bool {
        self.none_runs()
    }
    fn go(&self, _: &str, _: &str, f: &mut dyn FnMut(&dyn TurnHub, &dyn BackTill)) {
        self.in_hand.set(true);
        f(&Ear(self), self);
        self.in_hand.set(false);
    }
    fn turn_in_hand(&self) -> bool {
        self.in_hand.get()
    }
    fn set_window(&self, open: bool) -> bool {
        // ⚠ The loop that asks runs beside this one: nothing is woken before the state it says.
        let woken = change(self, |t| t.backs.iter().any(|b| b.waits.as_deref() == Some(WINDOW_OPEN) && b.after.is_none()));
        assert!(!woken, "asked again before its window is said to be closed");
        self.w.said_open.replace(Some(open)) != Some(open)
    }
    fn reload_page(&self) {
        self.w.reloads.set(self.w.reloads.get() + 1);
    }
    fn changed(&self) {}
    fn settle_kept(&self) {
        self.w.settled.set(self.w.settled.get() + 1);
    }
    fn note(&self, _: bool, _: &str) {}
}

impl LgrWindow for Run<'_> {
    fn open(&self) -> bool {
        self.w.window.get() != Page::Closed
    }
    fn ask(&self) {
        self.w.window_log.borrow_mut().push("ask");
        if self.w.window.get() == Page::Clean {
            self.w.window.set(Page::Closed);
        }
    }
    fn front(&self) {
        self.w.window_log.borrow_mut().push("front");
    }
    fn stays(&self) -> bool {
        self.w.window.get() == Page::Stays
    }
    fn destroy(&self) {
        self.w.window_log.borrow_mut().push("destroy");
        self.w.window.set(Page::Closed);
    }
    /// A second passes. What the page of the shell does meanwhile is looked at here.
    fn pause(&self) -> bool {
        let n = self.w.waited.get() + 1;
        self.w.waited.set(n);
        self.w.now.set(self.w.now.get() + 1);
        if let Some((_, how)) = self.w.answers.get().filter(|(at, _)| *at == n) {
            self.w.window.set(how);
        }
        // "Close it all the same", pressed at every moment: it counts only once the page did not answer.
        let v = self.view().window;
        assert_eq!(v, Some(if n >= way_back::PAGE_ANSWER_SECS { "no_answer" } else { "asking" }), "after {n}");
        if self.w.window.get() == Page::Hangs {
            close_window(self, self, true);
        }
        n < 60
    }
}

/// `act` in this run, and in the next ones as each ends: the version that runs then, after `rounds` more.
fn lives<'a>(w: &'a World, mut r: Run<'a>, act: impl Fn(&Run), rounds: u32) -> Run<'a> {
    let mut first = true;
    let mut left = rounds;
    while left > 0 {
        let go = || if first { act(&r) } else { r.round() };
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(go)) {
            Ok(()) => {}
            Err(e) if e.is::<Ends>() => {
                // An installer that took leaves X here; every other end, Y.
                let x = w.spawned.get() > 0 && w.installer.get() == Installer::Takes;
                r = w.run(if x { X } else { Y });
            }
            Err(e) => std::panic::resume_unwind(e),
        }
        first = false;
        left -= 1;
        fine(&r);
    }
    r
}

/// ⚠ Never a fourth: the till sells on Y, or runs X, or says why it waits.
fn fine(r: &Run) {
    let v = r.view();
    let says = matches!(v.state, "waits" | "alone" | "going" | "stuck" | "asking" | "ordered");
    assert!(r.version == X || r.sells() || says, "{v:?} held={:?} hub={:?}", r.w.state().held, r.w.hub.borrow().turn);
    // Its page never says that it sells while it refuses.
    assert!(r.version == X || r.bridge.command_runs() || matches!(v.state, "going" | "stuck"), "{v:?}");
}

/// Press, at a till whose turn of Y is over (`own` false) or still in its check, with `fault` at step `at`.
/// `None`: the way has no such step.
fn walk(own: bool, fault: Fault, at: u32) -> Option<World> {
    let w = world(fault, at);
    if own {
        w.own_turn();
    }
    let what = format!("own={own} {fault:?} at {at}");
    let r = lives(&w, w.run(Y), |r| press(r, X).unwrap(), 14);
    if fault != Fault::None && w.steps.get() <= at {
        return None;
    }
    let held = || w.state().held;
    match fault {
        Fault::None => assert_eq!(r.version, X, "{what}"),
        Fault::CalledOff if w.off.get() => {
            assert_eq!((r.version, w.spawned.get(), r.sells()), (Y, 0, true), "{what}: {:?}", held());
            // Until its second question is out nothing is asked for it, and no yes has to be undone.
            let hub = w.hub.borrow();
            assert!(at > 2 || (hub.asked.iter().all(|q| q.step == "ask") && hub.words.iter().all(|x| x.step == WordStep::GiveBack)), "{what}: {:?}", hub.words);
        }
        Fault::CalledOff => assert_eq!(r.version, X, "{what}"),
        // Its press ended with its shell, but for a yes that was kept.
        Fault::Restart => assert!(r.version == X || (w.spawned.get() == 0 && r.sells()), "{what}: {:?} {:?}", held(), w.hub.borrow().turn),
        Fault::ServerGone if r.version == Y => {
            assert_eq!((r.view().state, r.view().reason.as_deref(), r.bridge.command_runs()), ("alone", Some(NO_ANSWER), true), "{what}");
            // Alone, by the second yes.
            let mut r = lives(&w, r, |r| assert!(press_alone(r)), 4);
            assert_eq!(r.version, X, "{what}");
            w.hub.borrow_mut().away = false;
            r = lives(&w, r, |r| r.round(), 3);
            assert_eq!((r.version, held()), (X, None), "{what}");
        }
        Fault::DiskFull => {
            assert!(r.version == X || !w.hub.borrow().refuses() || r.view().state == "stuck", "{what}: {:?}", r.view());
            // Room again: it goes, or it sells, and the hub refuses nothing.
            w.disk(false);
            let r = lives(&w, r, |r| r.round(), 6);
            assert!(r.version == X || r.sells(), "{what}: {:?}", held());
            assert!(r.version == Y || held().is_none(), "{what}");
        }
        _ => {}
    }
    if fault != Fault::ServerGone && !(own && w.spawned.get() == 0) {
        assert_eq!(w.hub.borrow().turn, None, "{what}: the next till goes");
        assert_eq!(held(), None, "{what}");
    } else if fault != Fault::ServerGone && fault != Fault::DiskFull && held().is_some() {
        // Its own turn again: its check goes on, on both sides.
        // (its shell ended before it kept the answer: the hub has it at `failed` by a press, and takes its check's verdict as at `started`)
        let hub = w.hub.borrow().turn.clone().unwrap();
        assert_eq!(held().unwrap().step, HeldStep::Started, "{what}");
        assert!(hub.at == At::Started || (fault == Fault::Restart && at <= 1 && hub.press), "{what}: {hub:?}");
    }
    Some(w)
}

#[test]
fn from_a_press_to_the_first_report_of_x_whatever_fails_at_whatever_step() {
    for own in [false, true] {
        for fault in [Fault::None, Fault::CalledOff, Fault::ServerGone, Fault::Restart, Fault::DiskFull] {
            let mut at = 0;
            while walk(own, fault, at).is_some() && fault != Fault::None {
                at += 1;
            }
            assert!(fault == Fault::None || at > 7, "{fault:?}: only {at} steps");
        }
    }
}

/// What the hub or the check does in the middle: `by` asks at a till in its check (`own`) or past it. Whatever comes of
/// it, one installer at most, and at the end nothing of the turn is left on either side: the next till goes.
fn middle(by: BackBy, own: bool, not_now: bool, fault: Fault, at: u32) -> bool {
    let w = world(fault, at);
    if own {
        w.own_turn();
    }
    w.not_now.set(not_now);
    w.hub.borrow_mut().admin_asks.push("a1".into());
    let what = format!("{by:?} own={own} not_now={not_now} {fault:?} at {at}");
    let asks = |r: &Run| if by == BackBy::Person { press(r, X).unwrap() } else { admin_says(r, &admin("a1")) };
    let mut r = lives(&w, w.run(Y), asks, 12);
    if w.steps.get() <= at {
        return false;
    }
    assert!(w.spawned.get() <= 1, "{what}");
    let left = || format!("{what}: {:?} {:?}", w.state().held, w.hub.borrow().turn);
    match fault {
        Fault::CheckFails if own => {
            // Put off by *Not now*, and by nothing else.
            w.not_now.set(false);
            w.now.set(w.now.get() + 3600);
            r = lives(&w, r, |r| r.round(), 4);
            assert_eq!(r.version, X, "{}", left());
        }
        Fault::Proven => {}
        // Still in its check, on both sides: its verdict is said, and the turn is over.
        _ if r.version == Y && own => {
            assert!(r.sells(), "{}", left());
            assert_eq!(w.state().held.map(|h| h.step), w.hub.borrow().turn.as_ref().map(|_| HeldStep::Started), "{}", left());
            r = lives(&w, r, |r| change(r, |t| t.proven(Y, true)), 4);
        }
        _ => {}
    }
    assert!(r.version == X || r.sells(), "{}", left());
    assert_eq!((w.state().held, w.hub.borrow().turn.clone()), (None, None), "{what}: the next till goes");
    true
}

#[test]
fn whatever_the_hub_or_the_check_does_in_the_middle_the_next_till_goes() {
    for fault in [Fault::Released, Fault::Proven, Fault::CheckFails, Fault::AnswerLost] {
        for (by, not_now) in [(BackBy::Person, false), (BackBy::Person, true), (BackBy::Admin, false)] {
            for own in [false, true] {
                if !own && matches!(fault, Fault::Proven | Fault::CheckFails) {
                    continue;
                }
                let mut at = 0;
                while middle(by, own, not_now, fault, at) {
                    at += 1;
                }
                assert!(at >= if not_now { 3 } else { 6 }, "{by:?} {fault:?}: only {at} steps");
            }
        }
    }
}

/// The check's verdict lands at any moment between the first question and the answer to the second, which is a `no`, and
/// the press is called off: the verdict stands, and is said or acted on. An older copy of the turn would undo it.
#[test]
fn a_verdict_that_lands_between_the_two_questions_is_not_undone() {
    for fault in [Fault::Proven, Fault::CheckFails] {
        for at in 0..6 {
            let w = world(fault, at);
            w.own_turn();
            w.hub.borrow_mut().sells = true;
            let r = w.run(Y);
            press(&r, X).unwrap();
            tick(&r, false);
            assert!(w.steps.get() > at, "no step {at}");
            let held = w.state().held.unwrap();
            assert_eq!((held.ui, held.check_failed), (fault == Fault::Proven, fault == Fault::CheckFails), "at {at}");
            assert!(call_off(&r));
            w.hub.borrow_mut().sells = false;
            w.now.set(w.now.get() + 3600);
            let r = lives(&w, r, |r| r.report(), 5);
            assert_eq!(r.version, if fault == Fault::Proven { Y } else { X }, "at {at}");
            assert_eq!((w.state().held, w.hub.borrow().turn.clone()), (None, None), "{fault:?} at {at}: the next till goes");
        }
    }
}

/// `acted: false` at a sealed `going_back`: the till says that its turn is given back, or ended, and the hub refuses it
/// for a yes that nobody heard. Said not to be made, that yes ends; at any other step the word does nothing.
#[test]
fn a_word_that_did_nothing_may_be_of_a_yes_nobody_heard() {
    let b = || AskedBack::new("p1", BackBy::Person, Y, X);
    let off = HeldTurn { step: HeldStep::Started, word: Some(TurnWord::give_back("T1")), ..HeldTurn::confirmed("T1", Y, 0) };
    let ended = HeldTurn { step: HeldStep::Failed, pressed: Some(b()), hub_ended: true, ..HeldTurn::confirmed("T1", Y, 0) };
    for held in [off.clone(), HeldTurn::asked_back("T1", &b(), false, 0), ended.clone()] {
        let w = world(Fault::None, 0);
        w.own_turn();
        w.hub.borrow_mut().turn.as_mut().unwrap().at = At::GoingBack;
        update::change_turn_at(&update::turn_path(&w.dir), |t| t.held = Some(held.clone())).1.unwrap();
        let r = w.run(Y);
        (0..3).for_each(|_| r.round());
        assert_eq!((r.sells(), w.hub.borrow().turn.clone(), w.state().held), (true, None, None), "{held:?}");
        assert_eq!(w.hub.borrow().words.last().unwrap(), &TurnWord::back_not_made("T1", Y, way_back::CALLED_OFF));
    }
    // Its answer was lost, no more: the check goes on, on both sides.
    let w = world(Fault::None, 0);
    w.own_turn();
    update::change_turn_at(&update::turn_path(&w.dir), |t| t.held = Some(off)).1.unwrap();
    let r = lives(&w, w.run(Y), |r| r.round(), 4);
    let held = w.state().held.unwrap();
    assert_eq!((held.step, held.word_now(), held.not_made, w.hub.borrow().words.len()), (HeldStep::Started, None, None, 2));
    lives(&w, r, |r| change(r, |t| t.proven(Y, true)), 3);
    assert_eq!((w.hub.borrow().turn.clone(), w.state().held), (None, None));
    // Under another version the word is not said of a version that runs no more.
    let w = world(Fault::None, 0);
    update::change_turn_at(&update::turn_path(&w.dir), |t| t.held = Some(HeldTurn::asked_back("T1", &b(), false, 0))).1.unwrap();
    let r = lives(&w, w.run(X), |r| r.report(), 2);
    assert_eq!((r.version, w.state().held, w.hub.borrow().words.len()), (X, None, 1));
    // The hub gives a turn again that it had ended: it is ended here no more, and its lost yes is asked for again.
    let w = world(Fault::AnswerLost, 5);
    w.own_turn();
    update::change_turn_at(&update::turn_path(&w.dir), |t| t.held = Some(HeldTurn { step: HeldStep::Started, pressed: None, ..ended })).1.unwrap();
    let r = lives(&w, w.run(Y), |r| press(r, X).unwrap(), 2);
    assert!(w.steps.get() > 5 && w.hub.borrow().refuses(), "its yes stands: {:?}", w.hub.borrow().turn);
    let held = w.state().held.unwrap();
    assert!(!held.hub_ended && held.asks_again(), "{held:?}");
    assert_eq!(lives(&w, r, |r| r.round(), 3).version, X);
}

#[test]
fn a_way_back_that_was_not_made_opens_the_printer_says_so_and_never_starts_again() {
    for own in [false, true] {
        for (installer, why, spawned) in [(Installer::DoesNotStart, "installer_not_started", 0), (Installer::EndsWithoutX, INSTALLER_ENDED, 1)] {
            for deaf in [false, true] {
                let w = world(Fault::None, 0);
                if own {
                    w.own_turn();
                }
                w.installer.set(installer);
                let r = lives(&w, w.run(Y), |r| press(r, X).unwrap(), 2);
                w.hub.borrow_mut().deaf = deaf;
                let r = lives(&w, r, |r| r.round(), 6);
                let v = r.view();
                assert_eq!((r.version, r.sells(), w.spawned.get(), v.state, v.failed.as_deref()), (Y, true, spawned, "offered", Some(why)), "{installer:?}");
                let said = w.hub.borrow().words.iter().rfind(|x| x.step == WordStep::BackNotMade).cloned().unwrap();
                assert_eq!(said, TurnWord::back_not_made(&said.turn, Y, why));
                assert_eq!((w.hub.borrow().turn.clone(), w.state().held), (None, None));
                // A person may press again.
                w.installer.set(Installer::Takes);
                assert_eq!(lives(&w, r, |r| press(r, X).unwrap(), 4).version, X);
            }
        }
    }
}

/// ⚠ The hub may hear it and its answer be lost (#1540): the till's own refusal does not wait for that.
#[test]
fn the_printer_opens_once_it_is_on_disk_and_before_the_hub_hears() {
    let w = world(Fault::None, 0);
    w.installer.set(Installer::DoesNotStart);
    let r = w.run(Y);
    press(&r, X).unwrap();
    // The disk takes nothing from right after its `going_back`.
    w.fault.set(Fault::DiskFull);
    w.fault_at.set(8);
    w.now.set(w.now.get() + 61);
    tick(&r, false);
    assert!(w.steps.get() > 8 && w.state().held.unwrap().not_made.is_none());
    assert!(!r.bridge.command_runs(), "not on disk: refused");
    assert_eq!(r.view().state, "stuck");
    r.round();
    assert!(!r.bridge.command_runs());
    w.disk(false);
    tick(&r, false);
    assert!(r.bridge.command_runs() && w.hub.borrow().refuses(), "its own refusal ends first");
    assert!(w.state().held.unwrap().not_made.is_some());
    assert_eq!(way_back::not_made_due(&w.state().held.unwrap(), Y, None, |_| true), None, "once");
    // Said, and never kept as a word: the version before would read no state at all.
    assert!(matches!(decide(&r), Next::Say(x) if x.step == WordStep::BackNotMade) && w.state().held.unwrap().word.is_none());
    r.report();
    assert!(r.sells());
}

/// A hub from before section 7 is never sent the word: as built, an administrator ends the turn.
#[test]
fn a_hub_that_does_not_know_the_word_is_not_sent_it() {
    let w = world(Fault::None, 0);
    w.hub.borrow_mut().no_not_made = true;
    w.installer.set(Installer::DoesNotStart);
    let r = lives(&w, w.run(Y), |r| press(r, X).unwrap(), 5);
    assert_eq!((r.view().state, r.view().may_call_off, r.bridge.command_runs()), ("stuck", false, false));
    // A press beside it does not make the page say that the till sells.
    press(&r, X).unwrap();
    r.round();
    assert_eq!((r.view().state, call_off(&r)), ("stuck", false));
    assert!(w.hub.borrow().words.iter().all(|x| x.step != WordStep::BackNotMade));
    // Nor does its yes start anything once the press is called off.
    let w = world(Fault::CalledOff, 5);
    w.hub.borrow_mut().no_not_made = true;
    let r = lives(&w, w.run(Y), |r| press(r, X).unwrap(), 5);
    assert_eq!((w.off.get(), w.spawned.get(), r.version, r.view().state), (true, 0, Y, "stuck"));
}

fn admin(id: &str) -> AdminSays {
    AdminSays::GoBack { id: id.into(), from: Y.into() }
}

fn answer(r: &Run) -> Option<String> {
    let mut said = ReportExtras::default();
    on_report(r, &mut said);
    assert_eq!(said.way_back_to.as_deref(), Some(X));
    said.back_answer.map(|a| serde_json::to_value(a.answer).unwrap().as_str().unwrap().to_string())
}

#[test]
fn an_administrators_ask_is_answered_goes_and_is_not_tried_twice() {
    let w = world(Fault::None, 0);
    w.hub.borrow_mut().admin_asks.push("a1".into());
    w.installer.set(Installer::DoesNotStart);
    let r = w.run(Y);
    admin_says(&r, &admin("a1"));
    assert_eq!((answer(&r).as_deref(), answer_due(&r, false, None), answer_due(&r, false, Some(3)), answer_due(&r, true, Some(3))), (Some("taken"), true, false, true));
    // Heard by its very name, and said no more.
    let mut said = ReportExtras::default();
    on_report(&r, &mut said);
    heard(&r, &said, &SelfReported { back: Some("zz".into()), ..Default::default() });
    assert!(answer(&r).is_some());
    heard(&r, &said, &SelfReported { back: Some("a1".into()), ..Default::default() });
    assert_eq!((answer(&r), answer_due(&r, true, None)), (None, false));
    let r = lives(&w, r, |r| r.round(), 5);
    assert_eq!((answer(&r).as_deref(), w.state().backs.len(), w.notices.get()), (Some("cannot"), 0, 1));
}

/// A withdrawal and the next ask come together, in either order: each is answered by its own id.
#[test]
fn a_withdrawal_and_a_new_ask_are_both_answered() {
    for withdrawn_first in [true, false] {
        let w = world(Fault::None, 0);
        let r = w.run(Y);
        admin_says(&r, &admin("a1"));
        let mut said = [AdminSays::Withdrawn { id: "a1".into() }, admin("a2")];
        if !withdrawn_first {
            said.reverse();
        }
        said.iter().for_each(|x| admin_says(&r, x));
        assert_eq!(w.state().backs.iter().map(|b| b.id.as_str()).collect::<Vec<_>>(), ["a2"]);
        let mut answers = vec![];
        for _ in 0..3 {
            let mut report = ReportExtras::default();
            on_report(&r, &mut report);
            let Some(a) = report.back_answer.clone() else { break };
            heard(&r, &report, &SelfReported { back: Some(a.id.clone()), ..Default::default() });
            answers.push((a.id, serde_json::to_value(a.answer).unwrap().as_str().unwrap().to_string()));
        }
        assert_eq!(answers, [("a1".to_string(), "withdrawn".to_string()), ("a2".into(), "taken".into())]);
    }
    // The withdrawn ask said again, late, is not taken.
    let w = world(Fault::None, 0);
    let r = w.run(Y);
    for x in [admin("a1"), AdminSays::Withdrawn { id: "a1".into() }, admin("a1")] {
        admin_says(&r, &x);
    }
    assert_eq!((w.state().backs.len(), answer(&r).as_deref()), (0, Some("withdrawn")));
    // Whatever is said of it from here on is never `taken`, and it ends.
    for _ in 0..3 {
        let mut report = ReportExtras::default();
        on_report(&r, &mut report);
        let Some(a) = report.back_answer.clone() else { break };
        assert_eq!(a.answer, crate::way_back::BackTaken::Withdrawn);
        heard(&r, &report, &SelfReported { back: Some(a.id), ..Default::default() });
    }
    assert_eq!(w.state().back_answer_to_say(), None);
}

/// Section 10: at `going_back` the hub acknowledges no verdict but `back`: it is no hub from before the check.
#[test]
fn a_verdict_not_acknowledged_beside_a_way_back_is_said_again_and_counts_for_nothing() {
    let unheard = |step: HeldStep| {
        let w = world(Fault::None, 0);
        check_failed(&w);
        let r = w.run(Y);
        change(&r, |t| t.held = Some(HeldTurn { step, ..HeldTurn::confirmed("T1", Y, 0) }));
        let sent = w.check.borrow().report.clone();
        for _ in 0..9 {
            heard(&r, &ReportExtras { check: sent.clone(), ..Default::default() }, &SelfReported::default());
        }
        let (n, owed) = (w.check.borrow().unheard, w.check.borrow().report.is_some());
        (n, owed)
    };
    assert_eq!((unheard(HeldStep::GoingBack), unheard(HeldStep::Started)), ((0, true), (9, true)));
}

/// `own_turn` at `going_back`, of a turn whose yes this till never heard: its second question again at once.
#[test]
fn a_yes_the_till_never_heard_is_asked_for_again_at_once() {
    let steps = |w: &World| w.hub.borrow().asked.iter().map(|q| q.step).collect::<Vec<_>>();
    // (one the shell took to be ended is given again too: the hub names it as its own)
    let kept = [(HeldStep::Started, false), (HeldStep::Started, true), (HeldStep::Failed, false), (HeldStep::Failed, true), (HeldStep::Asked, false)];
    for (step, ended) in kept {
        let unheard = |fault, at| {
            let w = world(fault, at);
            w.own_turn();
            w.hub.borrow_mut().turn.as_mut().unwrap().at = At::GoingBack;
            let b = AskedBack::new("p1", BackBy::Person, Y, X);
            let mut held = w.state().held.unwrap();
            (held.step, held.hub_ended) = (step, ended);
            if step == HeldStep::Asked {
                held = HeldTurn::asked_back("T1", &b, false, 0);
            }
            update::change_turn_at(&update::turn_path(&w.dir), |t| t.held = Some(held)).1.unwrap();
            w
        };
        let asks = |r: &Run| {
            change(r, |t| t.backs = vec![AskedBack::new("p1", BackBy::Person, Y, X)]);
            tick(r, false);
            r.report();
        };
        let w = unheard(Fault::None, 0);
        let r = lives(&w, w.run(Y), asks, 1);
        assert_eq!((r.version, steps(&w), w.notices.get(), w.spawned.get()), (X, vec!["ask", "confirm"], 0, 1), "{step:?}");
        // Called off while that question is out: its yes is answered, and the hub refuses nothing.
        let w = unheard(Fault::CalledOff, 1);
        let r = lives(&w, w.run(Y), asks, 3);
        assert_eq!((w.off.get(), w.spawned.get(), r.sells(), w.hub.borrow().turn.clone()), (true, 0, true, None), "{step:?}");
        assert!(w.hub.borrow().words.iter().any(|x| x.step == WordStep::BackNotMade), "{step:?}");
        // An installer that runs is waited for, never doubled.
        let w = unheard(Fault::None, 0);
        w.runs.set(9);
        let r = lives(&w, w.run(Y), asks, 1);
        assert_eq!((steps(&w), w.spawned.get(), r.view().reason.as_deref()), (vec!["ask"], 0, Some("installer_runs")), "{step:?}");
    }
}

/// ⚠ An installer that ends between two looks of one tick: never a second one for the same yes.
#[test]
fn an_installer_that_ends_within_a_tick_is_not_started_again() {
    let w = world(Fault::None, 0);
    w.own_turn();
    w.installer.set(Installer::EndsWithoutX);
    let r = lives(&w, w.run(Y), |r| press(r, X).unwrap(), 2);
    assert_eq!(w.spawned.get(), 1);
    let asked = w.hub.borrow().asked.len();
    w.runs.set(1);
    tick(&r, false);
    assert_eq!((w.runs.get(), w.spawned.get(), w.hub.borrow().asked.len()), (0, 1, asked));
    // The next tick knows that it ended.
    r.round();
    assert_eq!((w.spawned.get(), r.sells(), r.view().failed.as_deref()), (1, true, Some(INSTALLER_ENDED)));
}

/// `stale`: the hub ended its turn (its check passed, *Release again*). The press that still stands asks anew.
#[test]
fn a_stale_second_question_starts_from_the_first_again() {
    for own in [false, true] {
        let w = world(Fault::None, 0);
        if own {
            w.own_turn();
        }
        w.hub.borrow_mut().admin_asks.push("a1".into());
        let r = w.run(Y);
        press(&r, X).unwrap();
        // Its first question is answered, and the turn is gone before the second.
        w.fault.set(Fault::TurnEnds);
        w.fault_at.set(4);
        let r = lives(&w, r, |r| r.round(), 1);
        assert_eq!((r.version, w.spawned.get(), r.sells()), (Y, 0, true));
        let r = lives(&w, r, |r| r.round(), 5);
        assert_eq!((r.version, w.state().held, w.hub.borrow().turn.clone()), (X, None, None), "own={own}");
    }
}

#[test]
fn a_withdrawn_ask_goes_nowhere_and_says_so() {
    // Before it is due, and while its first question is on its way.
    for own in [false, true] {
        let w = world(Fault::None, 0);
        if own {
            w.own_turn();
        }
        w.hub.borrow_mut().admin_asks.push("a1".into());
        let r = w.run(Y);
        admin_says(&r, &admin("a1"));
        w.hub.borrow_mut().says = if own { vec![] } else { vec![no("sells", &["sale_in_hand"])] };
        w.not_now.set(true);
        r.round();
        if own {
            // *Not now* puts it off, and its own turn is at `started` meanwhile.
            assert_eq!((w.notices.get(), w.state().backs.len(), w.state().held.unwrap().step), (1, 1, HeldStep::Started));
            assert_eq!(w.hub.borrow().turn.as_ref().unwrap().at, At::Started);
        }
        admin_says(&r, &AdminSays::Withdrawn { id: "a1".into() });
        assert_eq!(answer(&r).as_deref(), Some("withdrawn"));
        w.not_now.set(false);
        let r = lives(&w, r, |r| r.round(), 14);
        assert_eq!((r.version, r.sells(), w.state().backs.len()), (Y, true, 0));
    }
    // The hub knows it no more: dropped.
    let w = world(Fault::None, 0);
    let r = w.run(Y);
    admin_says(&r, &admin("a2"));
    r.round();
    assert_eq!((w.state().backs.len(), w.state().held), (0, None));
}

fn checks() -> crate::check::Checks {
    let c = || crate::check::Checked { result: crate::check::Said::Failed, reason: None };
    crate::check::Checks { page: c(), bridge: c(), printer: c() }
}

/// The verdict `back` of Y's check, heard by the hub, whose turn was given back.
fn check_failed(w: &World) {
    let report = UpdateCheck { id: "c1".into(), version: Y.into(), from: Some(X.into()), turn: None, at: String::new(), outcome: Outcome::Back, checks: checks(), devices: vec![] };
    let trial = crate::check::Trial { version: Y.into(), from: X.into(), outcome: Some(Outcome::Back), ..Default::default() };
    *w.check.borrow_mut() = CheckState { trial: Some(trial), report: Some(report), ..Default::default() };
}

fn hub_hears_the_check(r: &Run) {
    let said = ReportExtras { check: r.w.check.borrow().report.clone(), ..Default::default() };
    heard(r, &said, &SelfReported { check: Some("c1".into()), ..Default::default() });
}

#[test]
fn a_failed_check_with_no_turn_goes_back_by_itself_once() {
    let w = world(Fault::None, 0);
    check_failed(&w);
    let r = w.run(Y);
    r.round();
    assert!(w.hub.borrow().asked.is_empty(), "not before the hub has it");
    hub_hears_the_check(&r);
    let r = lives(&w, r, |r| r.round(), 3);
    assert_eq!((r.version, w.hub.borrow().asked[0].back.as_ref().map(|b| (b.by, b.id.clone()))), (X, Some((BackBy::Check, "c1".into()))));
    assert_eq!(w.in_question.borrow().as_slice(), [true], "no install asks for a turn beside its question");

    // Not made: not again by itself, over a restart too.
    let w = world(Fault::None, 0);
    check_failed(&w);
    w.installer.set(Installer::DoesNotStart);
    let r = w.run(Y);
    hub_hears_the_check(&r);
    let _ = lives(&w, r, |r| r.round(), 4);
    let r = lives(&w, w.run(Y), |r| r.round(), 4);
    assert_eq!((w.notices.get(), r.sells(), r.view().state), (1, true, "offered"));

    // `back_not_due`: its verdict once more, one more question, and then a person decides.
    let w = world(Fault::None, 0);
    check_failed(&w);
    w.hub.borrow_mut().says = vec![no("back_not_due", &[]), no("back_not_due", &[]), no("back_not_due", &[])];
    let r = w.run(Y);
    for _ in 0..5 {
        if w.check.borrow().report.is_some() {
            hub_hears_the_check(&r);
        }
        r.round();
    }
    assert_eq!((w.hub.borrow().asked.len(), r.view().state, r.sells()), (2, "offered", true));
}

#[test]
fn a_press_is_a_first_yes_and_never_goes_alone_by_itself() {
    let w = world(Fault::None, 0);
    w.hub.borrow_mut().away = true;
    let r = w.run(Y);
    assert!(press(&r, "1.2.0").is_err(), "not the version the person read");
    assert_eq!(r.view().failed.as_deref(), Some("no_rollback_kept"));
    press(&r, X).unwrap();
    let r = lives(&w, r, |r| r.round(), 12);
    assert_eq!((r.version, w.spawned.get(), r.view().state), (Y, 0, "alone"));
    // The second yes asks the server once more: it answers, and rules.
    w.hub.borrow_mut().away = false;
    w.hub.borrow_mut().says = vec![no("turn_held", &[])];
    assert!(press_alone(&r));
    r.round();
    assert_eq!((r.view().state, r.view().reason.as_deref(), press_alone(&r)), ("waits", Some("turn_held"), false));
    // A full disk takes no press, and says so.
    call_off(&r);
    w.disk(true);
    assert!(press(&r, X).is_err());
    assert_eq!(r.view().failed.as_deref(), Some(update::TURN_NOT_KEPT));
}

#[test]
fn a_word_owed_goes_before_an_ask_but_not_before_a_person() {
    let owed = |by: BackBy| {
        let w = world(Fault::None, 0);
        let r = w.run(Y);
        change(&r, |t| {
            t.held = Some(HeldTurn { word: Some(TurnWord::started("T9", Y)), ..HeldTurn::confirmed("T9", Y, 0) });
            t.ask_back(AskedBack::new("a1", by, Y, X));
        });
        w.hub.borrow_mut().away = true;
        w.in_question.borrow_mut().clear();
        tick(&r, false);
        let n = w.in_question.borrow().len();
        n
    };
    assert_eq!((owed(BackBy::Admin), owed(BackBy::Person)), (0, 1));
}

#[test]
fn a_command_in_flight_is_named_and_nothing_is_asked_through_it() {
    let w = world(Fault::None, 0);
    let r = w.run(Y);
    press(&r, X).unwrap();
    r.bridge.hold_command();
    r.round();
    assert_eq!((w.hub.borrow().asked.len(), r.view().state, r.view().reason.as_deref()), (0, "waits", Some("command_runs")));
}

/// Its loop would else wait for a server that is away with the notice up, beside the person's own.
#[test]
fn after_a_failed_check_a_person_who_presses_is_asked_for_alone() {
    let w = world(Fault::None, 0);
    w.own_turn();
    let r = w.run(Y);
    change(&r, |t| assert!(t.check_failed(Y, X)));
    r.report();
    assert_eq!(w.hub.borrow().turn.as_ref().unwrap().at, At::Failed);
    w.hub.borrow_mut().away = true;
    press(&r, X).unwrap();
    r.round();
    assert_eq!((w.notices.get(), r.view().state), (0, "alone"));
    // Called off, its check failed all the same: it goes by itself.
    assert!(call_off(&r));
    w.hub.borrow_mut().away = false;
    let r = lives(&w, r, |r| r.round(), 4);
    assert_eq!((r.version, w.state().held), (X, None));
}

#[test]
fn a_check_that_passes_beside_a_press_keeps_x_until_the_press_is_over() {
    let w = world(Fault::None, 0);
    w.own_turn();
    w.hub.borrow_mut().says = vec![no("turn_held", &[])];
    let r = w.run(Y);
    press(&r, X).unwrap();
    r.round();
    change(&r, |t| t.proven(Y, true));
    assert_eq!((w.settled.get(), waits(&r)), (0, true));
    assert!(call_off(&r));
    assert!(tick(&r, false));
    assert_eq!(w.settled.get(), 1);
    r.report();
    r.report();
    assert_eq!((w.hub.borrow().turn.clone(), w.state().held), (None, None), "proven, and its turn is over");
}

#[test]
fn what_sells_is_named_and_a_server_that_cannot_tell_leaves_it_to_the_person() {
    let see = |says: Vec<Result<TurnAnswer, String>>| {
        let w = world(Fault::None, 0);
        w.hub.borrow_mut().says = says.clone();
        let r = w.run(Y);
        press(&r, X).unwrap();
        for _ in &says {
            r.round();
        }
        let v = r.view();
        (v.state, v.reason.unwrap_or_default(), w.reloads.get())
    };
    for why in ["receipt_open", "sale_in_hand", "storno_in_hand", WINDOW_OPEN] {
        assert_eq!(see(vec![no("sells", &["page_unheard", why]); 12]), ("waits", why.into(), 0), "a cause a person can end is no blindness");
    }
    // The page is loaded again, once; and ten minutes after that nobody can tell.
    assert_eq!(see(vec![no("sells", &[PAGE_UNHEARD])]), ("waits", PAGE_UNHEARD.into(), 1));
    assert_eq!(see(vec![no("sells", &[PAGE_UNHEARD]); 13]), ("alone", "cannot_tell".into(), 1));
    let minutes = (UNTOLD_SECS / 61) as usize;
    assert_eq!(see(vec![no("home_elsewhere", &[]); minutes]).0, "waits");
    assert_eq!(see(vec![no("sells", &["unknown"]); minutes + 2]).0, "alone", "a hub that could not read it");
    assert_eq!(see(vec![no("home_elsewhere", &[]); minutes + 2]).0, "alone");
    assert_eq!(see(vec![no("turn_held", &[]); minutes + 2]).0, "waits", "another till installs");
    let mut broken = vec![no("server_on_trial", &[]); minutes + 2];
    broken[minutes - 1] = no("sells", &["sale_in_hand"]);
    assert_eq!(see(broken).0, "waits");
    // The second yes was to that very answer.
    let w = world(Fault::None, 0);
    w.hub.borrow_mut().says = vec![no("home_elsewhere", &[]); minutes + 4];
    let r = lives(&w, w.run(Y), |r| press(r, X).unwrap(), minutes as u32 + 3);
    assert_eq!(lives(&w, r, |r| assert!(press_alone(r)), 2).version, X);
}

/// "Close the LGR window": what is not finished in it is lost only by a second press, told of it.
#[test]
fn the_lgr_window_closes_through_the_question_of_its_own_page() {
    let press = |page: Page, answers: Option<(i64, Page)>| {
        let w = world(Fault::None, 0);
        w.window.set(page);
        w.answers.set(answers);
        let r = w.run(Y);
        close_window(&r, &r, false);
        assert_eq!(r.view().window, None, "{page:?}: over");
        let log = w.window_log.borrow().clone();
        (w.window.get(), log, w.waited.get())
    };
    assert_eq!(press(Page::Clean, None), (Page::Closed, vec!["ask"], 0));
    // The person reads its question for as long as they like, and leaves, or stays.
    assert_eq!(press(Page::Unfinished, Some((40, Page::Closed))), (Page::Closed, vec!["ask"], 40));
    assert_eq!(press(Page::Unfinished, Some((3, Page::Stays))), (Page::Stays, vec!["ask"], 3));
    // No question comes: destroyed by the second press, once the page had its time, and not before.
    let (page, log, secs) = press(Page::Hangs, None);
    assert_eq!((page, log.last(), secs), (Page::Closed, Some(&"destroy"), way_back::PAGE_ANSWER_SECS));
    assert_eq!(log.iter().filter(|x| **x == "ask").count(), 1, "one question at a time");
    // "All the same" with nothing asked before it asks.
    let w = world(Fault::None, 0);
    w.window.set(Page::Stays);
    let r = w.run(Y);
    close_window(&r, &r, true);
    assert_eq!(*w.window_log.borrow(), ["ask"]);
}

/// The hub is asked again at once when the window closes, whoever closed it, and is told that it is closed. ⚠ Said
/// open still, the answer is the same `no`, and a minute more.
#[test]
fn a_window_that_closed_is_said_so_in_the_very_next_question() {
    let w = world(Fault::None, 0);
    w.window.set(Page::Clean);
    let r = w.run(Y);
    assert!(window_is(&r, true) && !window_is(&r, true));
    press(&r, X).unwrap();
    tick(&r, false);
    assert_eq!(r.view().reason.as_deref(), Some(WINDOW_OPEN));
    close_window(&r, &r, false);
    assert!(change(&r, |t| t.back_due(Y, w.now.get())).is_none(), "not before its state is said");
    assert!(window_is(&r, r.open()), "a report is due");
    assert!(change(&r, |t| t.back_due(Y, w.now.get())).is_some());
    assert_eq!(lives(&w, r, |r| assert!(tick(r, false)), 1).version, X);
    assert_eq!(w.hub.borrow().asked[1].window.as_ref().map(|x| x.open), Some(false));
}

#[test]
fn an_administrators_ask_never_closes_the_window_by_itself() {
    let w = world(Fault::None, 0);
    w.window.set(Page::Clean);
    w.hub.borrow_mut().admin_asks.push("a1".into());
    let r = w.run(Y);
    window_is(&r, true);
    admin_says(&r, &admin("a1"));
    let r = lives(&w, r, |r| r.round(), 30);
    assert_eq!((r.version, r.view().state, r.view().reason.as_deref()), (Y, "ordered", Some(WINDOW_OPEN)));
    assert!(w.window_log.borrow().is_empty() && w.window.get() == Page::Clean && w.reloads.get() == 0);
}

#[test]
fn what_is_no_answer_is_said_as_what_it_is() {
    for (code, reason) in [("server_timeout", NO_ANSWER), ("server_away", NO_ANSWER), ("turn_failed", way_back::SERVER_ERROR), ("turn_refused", way_back::REFUSED), ("desktop_revoked", way_back::REFUSED)] {
        let w = world(Fault::None, 0);
        w.hub.borrow_mut().says = vec![Err(code.into())];
        let r = w.run(Y);
        press(&r, X).unwrap();
        r.round();
        assert_eq!((r.view().state, r.view().reason.as_deref()), ("alone", Some(reason)), "{code}");
    }
    // A hub with the turn and from before this: its own turn at `started`, never a yes.
    let w = world(Fault::None, 0);
    w.own_turn();
    w.hub.borrow_mut().says = vec![Ok(TurnAnswer::OwnTurn { turn: "T1".into(), version: Y.into(), step: HeldStep::Started, legacy: false, back_to: None })];
    let r = w.run(Y);
    press(&r, X).unwrap();
    r.round();
    assert_eq!((r.view().state, r.view().reason.as_deref()), ("alone", Some(way_back::CANNOT_ORDER)));
}

#[test]
fn a_person_beside_an_administrators_open_question_may_go_alone() {
    let w = world(Fault::ServerGone, 5);
    w.hub.borrow_mut().admin_asks.push("a1".into());
    let r = w.run(Y);
    admin_says(&r, &admin("a1"));
    r.round();
    assert!(w.state().held.unwrap().asks_again() && w.hub.borrow().away);
    press(&r, X).unwrap();
    r.round();
    assert_eq!((r.view().state, r.view().may_call_off), ("alone", true));
    assert_eq!(lives(&w, r, |r| assert!(press_alone(r)), 2).version, X);
}

#[test]
fn a_damaged_installer_asks_nothing_and_its_words_are_shown() {
    let w = world(Fault::None, 0);
    let r = w.run(Y);
    press(&r, X).unwrap();
    w.valid.set(false);
    r.round();
    let v = r.view();
    assert_eq!((v.state, v.failed.as_deref(), w.hub.borrow().asked.len()), ("failed", Some(way_back::INVALID_INSTALLER), 0));
    // Damaged while the notice is up: its second question is never asked, and the turn is given back.
    let w = world(Fault::Damaged, 2);
    let r = lives(&w, w.run(Y), |r| press(r, X).unwrap(), 4);
    assert!(w.notices.get() == 1 && w.hub.borrow().asked.iter().all(|q| q.step == "ask"));
    assert_eq!((r.sells(), r.view().state, w.hub.borrow().turn.clone()), (true, "failed", None));
    // Damaged once its question is out: that question is answered, and nothing starts.
    let w = world(Fault::ServerGone, 5);
    let r = w.run(Y);
    press(&r, X).unwrap();
    r.round();
    assert!(w.state().held.unwrap().asks_again());
    w.hub.borrow_mut().away = false;
    w.valid.set(false);
    let r = lives(&w, r, |r| r.round(), 4);
    assert_eq!((r.version, w.spawned.get(), r.sells(), w.state().held), (Y, 0, true, None));
}

/// A press at `failed` when the hub has the check's `held`: the turn is over there, and here with the press.
#[test]
fn a_turn_the_check_gave_back_is_over_when_its_press_is() {
    let w = world(Fault::None, 0);
    w.own_turn();
    w.hub.borrow_mut().says = vec![];
    w.not_now.set(true);
    let r = w.run(Y);
    press(&r, X).unwrap();
    w.now.set(w.now.get() + 61);
    tick(&r, false);
    let had = UpdateCheck { id: "c2".into(), version: Y.into(), from: None, turn: Some("T1".into()), at: String::new(), outcome: Outcome::Held, checks: checks(), devices: vec![] };
    assert!(!change(&r, |t| t.check_heard(&had)));
    w.hub.borrow_mut().turn = None;
    r.report();
    assert_eq!(w.state().held, None);
}

#[test]
fn a_way_back_alone_that_did_not_take_opens_the_printer() {
    let bridge = BridgeState::default();
    bridge.hold_now();
    let held = HeldTurn { step: HeldStep::Started, ..HeldTurn::confirmed("T1", Y, 0) }.gone_alone(X);
    let mut t = TurnState { held: Some(held), ..Default::default() };
    assert_eq!((decide_and_open(&mut t, &bridge, Y, "", |_| false, 1), bridge.command_runs()), (Next::Nothing, false));
    decide_and_open(&mut t, &bridge, Y, "", |_| true, 1);
    assert!(bridge.command_runs());
}

/// #1671: the shop's server went back to a version from before `back_not_made`, and refuses the report that says it.
#[test]
fn a_word_the_hub_does_not_know_is_dropped_and_not_said_again() {
    let unknown = crate::enroll::WORD_UNKNOWN;
    let says = |r: &Run| ReportExtras { turn: change(r, |t| t.report(None, None)).turn, ..Default::default() };
    // A way back called off while its yes was lost, on the till's own turn: that turn's check goes on.
    let w = world(Fault::None, 0);
    let own = HeldTurn { step: HeldStep::Started, not_made: Some(way_back::CALLED_OFF.into()), ..HeldTurn::confirmed("T1", Y, 0) };
    let keep = |h: &HeldTurn| update::change_turn_at(&update::turn_path(&w.dir), |t| t.held = Some(h.clone())).1.unwrap();
    keep(&own);
    let r = w.run(Y);
    let said = says(&r);
    assert_eq!(said.turn.as_ref().map(|t| t.step), Some(WordStep::BackNotMade));
    // Refused for another reason: said again, as before.
    for why in ["report_failed", "server_timeout", "turn_failed", ""] {
        assert!(!refused(&r, &said, why), "{why}");
        assert_eq!(says(&r).turn, said.turn);
    }
    assert!(refused(&r, &said, unknown));
    let held = w.state().held.unwrap();
    assert_eq!((held.step, held.not_made, says(&r).turn), (HeldStep::Started, None, None));
    // The other report carried it too: nothing more happens.
    assert!(refused(&r, &said, unknown) && w.state().held.is_some());
    assert!(!refused(&r, &ReportExtras::default(), unknown), "a report with no word");

    // One whose installer ended: the turn is over here, its printer open, and the till may ask for one again.
    keep(&HeldTurn { step: HeldStep::GoingBack, not_made: Some("installer_ended".into()), ..own.clone() });
    let r = w.run(Y);
    r.bridge.hold_now();
    assert!(refused(&r, &says(&r), unknown));
    assert_eq!((w.state().held, r.bridge.command_runs(), says(&r).turn), (None, true, None));

    // No word is made of another's end: a turn given back is not followed by one more word.
    let mut asked = HeldTurn::asked_back("T2", &AskedBack::new("a1", BackBy::Person, Y, X), true, 0);
    asked.word = Some(TurnWord::give_back("T2"));
    keep(&asked);
    let r = w.run(Y);
    assert!(refused(&r, &says(&r), unknown));
    assert_eq!((w.state().held, says(&r).turn), (None, None));
}

/// What is left in `main.rs`: one call for each, and nothing decided there.
#[test]
fn the_app_only_calls() {
    let main = include_str!("main.rs").replace("\r\n", "\n");
    let once = |call: &str, times: usize| assert_eq!(main.matches(call).count(), times, "{call}");
    once("presence::Event::Admin(word) => back_desk::admin_says(&Here(&handle), &word),", 1);
    once("if !back_desk::tick(&Here(&handle), asked.is_some()) {\n                    return;\n                }", 1);
    once("back_desk::on_report(&Here(app), &mut extras);", 1);
    once("back_desk::heard(&Here(&handle), &extras, &reported);", 1);
    once("back_desk::heard(&Here(&reporter), &extras, &reported);", 1);
    once("back_desk::answer_due(&Here(&handle), now,", 1);
    // #1671: both reports go through `send_report`, which sends one refused for its word again without it.
    once("match send_report(", 2);
    once("back_desk::refused(&Here(app), extras, &e.0)) {\n        return answer;\n    }\n    extras.turn = None;\n    enroll::report_self_with(", 1);
    once("enroll::report_self_with(", 2);
    once("let window_moved = back_desk::window_is(&Here(&handle), open);", 1);
    once("set_window(", 2);
    // The LGR window closes for a way back by a person's press alone, and only as `close_window` says.
    once("back_desk::close_window(&Here(&app), &web::TillWindow(&app), anyway)", 1);
    once("web::TillWindow", 1);
    once("back_desk::press(&Here(&app), &to)", 1);
    once("back_desk::press_alone(&Here(&app))", 1);
    once("back_desk::call_off(&Here(&app))", 1);
    once("if back_desk::waits(&Here(app)) {\n        return Err(\"way_back_asked\"", 1);
    once("if back_desk::waits(&Here(app)) {\n        return;\n    }\n    let running", 1);
    // Row 88: the page for a server it cannot reach offers it only while the check is not made, and only asks.
    assert!(!main[..main.find("async fn go_back_close_window(").unwrap()].contains("web::close(app)"), "never destroyed beside it");
    let body = |name: &str| {
        let i = main.find(&format!("fn {name}(")).unwrap_or_else(|| panic!("{name}"));
        main[i..i + main[i..].find("\n}\n").unwrap()].to_string()
    };
    assert!(body("back_while_unchecked").contains("if !update::load_state(app).on_trial(&running) {\n        return None;"));
    assert!(!body("ask_to_go_back").contains("back_desk::"));
    let auto = body("start_auto_update");
    assert!(auto.find("back_desk::tick(").unwrap() < auto.find("keep_promise(").unwrap());
}
