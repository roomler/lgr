//! FR-20.128, step 3: the way back that is asked, on doubles of the hub and the till.
use super::*;
use crate::rollback::{Kept, Role};
use crate::update::{read_turn, turn_path, change_turn_at, Next, UpdateState, WayBack, WindowWord, WordAck, WordStep};
use std::cell::RefCell;
use std::collections::VecDeque;

const Y: &str = "1.4.0";
const X: &str = "1.3.9";
const T0: i64 = 1_800_000_000;

type Answer = Result<TurnAnswer, String>;

struct Hub {
    asks: RefCell<VecDeque<Answer>>,
    confirms: RefCell<VecDeque<Answer>>,
    log: std::rc::Rc<RefCell<Vec<String>>>,
    questions: RefCell<Vec<Question>>,
}

impl TurnHub for Hub {
    fn ask(&self, q: &Question) -> Answer {
        self.log.borrow_mut().push("ask".into());
        self.questions.borrow_mut().push(q.clone());
        self.asks.borrow_mut().pop_front().unwrap_or(Err("server_unreachable".into()))
    }
    fn confirm(&self, q: &Question) -> Answer {
        self.log.borrow_mut().push("confirm".into());
        self.questions.borrow_mut().push(q.clone());
        self.confirms.borrow_mut().pop_front().unwrap_or(Err("server_unreachable".into()))
    }
    fn say(&self, _: &crate::update::TurnWord, _: std::time::Duration) -> Result<Option<WordAck>, String> {
        unreachable!("a way back says no word itself")
    }
}

struct Till {
    held: RefCell<Option<HeldTurn>>,
    log: std::rc::Rc<RefCell<Vec<String>>>,
    valid: bool,
    go: bool,
    idle: bool,
    saves: bool,
    starts: bool,
    no_installer: bool,
    refusing: RefCell<bool>,
    pressed: bool,
    stands: std::cell::Cell<u32>,

}

impl Till {
    fn note(&self, e: impl Into<String>) {
        self.log.borrow_mut().push(e.into());
    }
    fn log(&self) -> Vec<String> {
        self.log.borrow().clone()
    }
    fn change(&self, change: impl FnOnce(&mut HeldTurn)) {
        if let Some(h) = self.held.borrow_mut().as_mut() {
            change(h);
        }
    }
}

impl TurnTill for Till {
    fn held(&self) -> Option<HeldTurn> {
        self.held.borrow().clone()
    }
    fn runs(&self) -> String {
        Y.into()
    }
    fn window(&self) -> Option<WindowWord> {
        None
    }
    fn way_back(&self) -> bool {
        true
    }
    fn notice(&self, v: &str) -> bool {
        self.note(format!("notice {v}"));
        self.go
    }
    fn hold_when_idle(&self) -> bool {
        self.note("hold");
        if self.idle {
            *self.refusing.borrow_mut() = true;
        }
        self.idle
    }
    fn keep_turn(&self, held: HeldTurn) -> Result<(), String> {
        if !self.saves {
            return Err("disk".into());
        }
        self.note(format!("kept {:?} sent={}", held.step, held.confirm_sent));
        *self.held.borrow_mut() = Some(held);
        Ok(())
    }
    fn forget_asked(&self) {
        let mut s = TurnState { held: self.held(), ..Default::default() };
        s.forget_asked();
        *self.held.borrow_mut() = s.held;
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
        self.log.borrow().len() < 30
    }
    fn can_go_back(&self, _: &str) -> bool {
        self.valid
    }
    fn going_back(&self, _: &str, ok: bool) -> Result<(), String> {
        self.note("going_back");
        self.change(|h| (h.step, h.not_made_ok) = (HeldStep::GoingBack, ok));
        Ok(())
    }
    fn not_made(&self, turn: &str, why: &str) -> Result<(), String> {
        self.note(format!("not made {why}"));
        let mut s = TurnState { held: self.held(), ..Default::default() };
        assert!(s.not_made(turn, why));
        *self.held.borrow_mut() = s.held;
        self.release();
        Ok(())
    }
    fn go_back(&self, turn: &str, to: &str) -> Result<(), String> {
        assert!(*self.refusing.borrow(), "new commands are refused before X starts");
        self.note(format!("X starts {turn} {to}"));
        if self.starts { Ok(()) } else { Err("spawn".into()) }
    }
    fn hub_ended(&self, _: &str) {
        self.note("hub ended");
        self.change(|h| h.hub_ended = true);
    }
    fn way_back_later(&self, _: &str, secs: u64) {
        self.note(format!("later {secs}"));
    }
    fn way_back_stuck(&self, _: &str, _: &str, _: bool) {
        self.change(|h| h.way_back_stuck = true);
    }
    fn is_stuck(&self, h: &HeldTurn) -> bool {
        h.way_back_stuck
    }
    fn person_waits(&self) -> bool {
        self.pressed
    }
    fn learn_due(&self, _: &str) -> bool {
        true
    }
}

impl BackTill for Till {
    fn no_installer(&self, _: &HeldTurn) -> bool {
        self.no_installer
    }
    fn stands(&self, _: &AskedBack) -> bool {
        let left = self.stands.get();
        self.stands.set(left.saturating_sub(1));
        left > 0
    }
    fn go_in(&self, turn: &str, b: &AskedBack, confirm_sent: bool) -> Result<bool, String> {
        let mut s = TurnState { held: self.held(), ..Default::default() };
        let own = s.go_in(turn, b, confirm_sent);
        self.keep_turn(s.held.unwrap()).map(|()| own)
    }
    fn second_refused(&self, turn: &str, stale: bool) {
        self.note(if stale { "stale" } else { "refused" });
        let mut s = TurnState { held: self.held(), ..Default::default() };
        s.second_refused(turn, stale);
        *self.held.borrow_mut() = s.held;
    }
    fn starts(&self, b: &AskedBack) -> bool {
        self.stands(b)
    }
    fn heard(&self, said: &TurnWord, ack: &WordAck) {
        let mut s = TurnState { held: self.held(), ..Default::default() };
        s.heard(said, ack);
        *self.held.borrow_mut() = s.held;
    }
    fn release(&self) {
        *self.refusing.borrow_mut() = false;
    }
    fn go_alone(&self, turn: Option<&str>, to: &str) -> Result<(), String> {
        assert!(*self.refusing.borrow(), "new commands are refused before X starts");
        self.note(format!("alone {turn:?} {to}"));
        if self.starts { Ok(()) } else { Err("spawn".into()) }
    }
}

fn till() -> Till {
    Till { held: RefCell::default(), log: Default::default(), valid: true, go: true, idle: true, saves: true, starts: true, no_installer: true, refusing: RefCell::new(false), pressed: false, stands: std::cell::Cell::new(u32::MAX) }
}

fn hub(t: &Till, asks: Vec<Answer>, confirms: Vec<Answer>) -> Hub {
    Hub { asks: RefCell::new(asks.into()), confirms: RefCell::new(confirms.into()), log: t.log.clone(), questions: RefCell::default() }
}

fn yes() -> Answer {
    Ok(TurnAnswer::Yes { turn: "T1".into(), not_made: true })
}

fn no(reason: &str, secs: u64) -> Answer {
    Ok(TurnAnswer::No { reason: reason.into(), retry_after_secs: secs, why: vec![] })
}

fn away() -> Answer {
    Err("server_timeout".into())
}

fn asked(by: BackBy) -> AskedBack {
    AskedBack::new("id1", by, Y, X)
}

fn started(t: &Till) -> bool {
    t.log().iter().any(|l| l.starts_with("X starts") || l.starts_with("alone"))
}

/// A turn of Y kept at `step`, as an update left it.
fn mine(step: HeldStep) -> HeldTurn {
    HeldTurn { step, ..HeldTurn::confirmed("T1", Y, T0) }
}

/// A `no` to the second question of the till's own turn: a press alone leaves it where its check had it.
#[test]
fn a_turn_that_is_stale_goes_on_with_its_check_where_a_press_alone_had_it() {
    let pressed = || HeldTurn { pressed: Some(asked(BackBy::Person)), confirm_sent: true, ui: true, ..mine(HeldStep::Failed) };
    let after = |h: HeldTurn, stale: bool| {
        let mut s = TurnState { held: Some(h), ..Default::default() };
        s.second_refused("T0", stale);
        assert!(s.held.as_ref().unwrap().confirm_sent, "another turn's");
        s.second_refused("T1", stale);
        let h = s.held.unwrap();
        assert!(!h.confirm_sent && h.ui, "its verdict stands");
        (h.step, h.pressed.is_some(), h.hub_ended)
    };
    assert_eq!(after(pressed(), true), (HeldStep::Started, false, false));
    assert_eq!(after(pressed(), false), (HeldStep::Failed, true, false));
    // Its check failed, or the hub gave the turn back with the check's verdict: it is over.
    assert_eq!(after(HeldTurn { check_failed: true, ..pressed() }, true), (HeldStep::Failed, true, true));
    assert_eq!(after(HeldTurn { check_over: true, ..pressed() }, true), (HeldStep::Failed, true, true));
}

#[test]
fn a_way_back_that_is_asked_goes_by_the_question_the_notice_and_the_hubs_second_yes() {
    let t = till();
    let h = hub(&t, vec![yes()], vec![yes()]);
    assert_eq!(take_asked_back(&h, &t, &asked(BackBy::Person)), Asked::Gone);
    assert_eq!(t.log(), ["ask", "kept Asked sent=false", "notice 1.3.9", "kept Asked sent=true", "confirm", "going_back", "hold", "X starts T1 1.3.9"]);
    let q = h.questions.borrow();
    assert_eq!(
        serde_json::to_value(&q[0]).unwrap(),
        serde_json::json!({ "step": "ask", "version": Y, "runs": Y, "back": { "id": "id1", "by": "person", "to": X } }),
        "never wayBack, atStart or startInstall beside it"
    );
    assert_eq!(serde_json::to_value(&q[1]).unwrap(), serde_json::json!({ "step": "confirm", "version": Y, "turn": "T1" }));
    assert_eq!(t.held().unwrap().back_to.as_deref(), Some(X), "a restart at going_back knows where to");
}

#[test]
fn no_answer_but_a_yes_starts_the_version_before() {
    for (answer, want) in [
        (no("turn_held", 60), waits("turn_held", 60)),
        (no("sells", 60), waits(SELLS_UNTOLD, 60)),
        (no("server_on_trial", 60), waits("server_on_trial", 60)),
        (no("busy", 0), waits("busy", 0)),
        (no("home_elsewhere", 60), waits("home_elsewhere", 60)),
        (no("stale", 60), waits("stale", 60)),
        (no("a_word_of_tomorrow", 60), waits("a_word_of_tomorrow", 60)),
        (no("back_not_due", 60), Asked::NotDue),
        (no(BACK_BELOW_MIN, 60), Asked::Cannot(BACK_BELOW_MIN.into())),
        // A hub from before: never a yes.
        (no("runs_version", 60), Asked::Nobody(CANNOT_ORDER)),
        (no("not_offered", 60), Asked::Nobody(CANNOT_ORDER)),
        (Ok(TurnAnswer::NoTurn), Asked::Nobody(CANNOT_ORDER)),
        (away(), Asked::Nobody(NO_ANSWER)),
    ] {
        for by in [BackBy::Person, BackBy::Admin, BackBy::Check] {
            let t = till();
            assert_eq!(take_asked_back(&hub(&t, vec![answer.clone()], vec![yes()]), &t, &asked(by)), want, "{answer:?}");
            assert_eq!((t.log(), t.held()), (vec!["ask".to_string()], None), "{answer:?}: no notice, nothing kept");
        }
    }
}

#[test]
fn not_now_gives_the_turn_back_and_ends_only_a_persons_press() {
    let t = Till { go: false, ..till() };
    let b = asked(BackBy::Admin);
    let out = take_asked_back(&hub(&t, vec![yes()], vec![yes()]), &t, &b);
    assert_eq!((&out, started(&t)), (&Asked::NotNow, false));
    let word = t.held().unwrap().next(Y, "", |_| true);
    assert!(matches!(word, Next::Say(w) if w.step == WordStep::GiveBack && w.turn == "T1"));
    let mut s = TurnState { backs: vec![b.clone(), asked(BackBy::Person)], ..Default::default() };
    settle(&mut s, &b, &out, T0);
    assert_eq!((s.backs.len(), s.back_due(Y, T0 + NOT_NOW_SECS as i64 - 1), s.back_due(Y, T0 + NOT_NOW_SECS as i64).is_some()), (2, None, true));
    s.wake_backs();
    assert_eq!(s.back_due(Y, T0), None, "the turn that comes free does not undo Not now");
    let mut s = TurnState { backs: vec![asked(BackBy::Person)], ..Default::default() };
    settle(&mut s, &asked(BackBy::Person), &Asked::NotNow, T0);
    assert!(s.backs.is_empty());
}

#[test]
fn a_no_to_the_second_question_ends_the_turn_and_the_first_is_asked_again() {
    for reason in ["sells", "server_on_trial", "receipt_open", "taken_back", "stale"] {
        let t = till();
        let secs = if reason == "stale" { 0 } else { 60 };
        assert_eq!(take_asked_back(&hub(&t, vec![yes()], vec![no(reason, 60)]), &t, &asked(BackBy::Person)), waits(&wait_word(reason, &[]), secs));
        assert_eq!((t.held(), started(&t), *t.refusing.borrow()), (None, false, false), "{reason}");
    }
    // Its own turn at `failed` is not ended by it.
    let t = till();
    *t.held.borrow_mut() = Some(mine(HeldStep::Started));
    assert_eq!(take_asked_back(&hub(&t, vec![yes()], vec![no("sells", 60)]), &t, &asked(BackBy::Person)), waits(SELLS_UNTOLD, 60));
    assert_eq!(t.held().map(|h| (h.step, h.asked_back)), Some((HeldStep::Failed, None)));
}

#[test]
fn a_second_question_with_no_answer_is_asked_again_first_and_over_a_restart() {
    let t = till();
    assert_eq!(take_asked_back(&hub(&t, vec![yes()], vec![away()]), &t, &asked(BackBy::Person)), Asked::Nobody(NO_ANSWER));
    assert!(!started(&t));
    let kept = t.held().unwrap();
    assert!(kept.asks_again() && !kept.refuses());
    // ⚠ Never `give_back`: a sealed yes is not ended by it, and the hub would refuse this till for good.
    assert_eq!(kept.next(Y, "", |_| true), Next::WayBack);
    let mut s = TurnState { held: Some(kept), backs: vec![asked(BackBy::Person)], ..Default::default() };
    s.at_start(Y);
    let b = s.back_due(Y, T0).expect("the open question, with no press left");
    t.log.borrow_mut().clear();
    assert_eq!(take_asked_back(&hub(&t, vec![], vec![no("busy", 0), yes()]), &t, &b), Asked::Gone);
    assert_eq!(t.log(), ["confirm", "confirm", "going_back", "hold", "X starts T1 1.3.9"], "no notice twice");
    // X runs, by hand: its word frees the till whatever the hub sealed.
    let word = s.held.unwrap().next(X, "", |_| true);
    assert!(matches!(word, Next::Say(w) if w.verdict.as_deref() == Some("back")));
}

#[test]
fn alone_only_by_a_persons_second_yes_where_the_server_said_nothing() {
    // The yes to go alone, and an answer that came since: void.
    let mut s = TurnState { backs: vec![asked(BackBy::Person)], ..Default::default() };
    assert!(!s.press_alone(T0), "nothing asked yet");
    s.back_answered("id1", "sells", T0, 0);
    assert!(!s.press_alone(T0), "the server answered");
    s.back_answered("id1", NO_ANSWER, T0, 0);
    assert!(s.press_alone(T0));
    assert!(s.back_due(Y, T0).is_some_and(|b| b.alone), "at once");
    s.back_answered("id1", "turn_held", T0, 0);
    assert!(!s.backs[0].alone, "an answer takes it back");
    s.backs = vec![AskedBack { waits: Some(NO_ANSWER.into()), ..asked(BackBy::Admin) }];
    assert!(!s.press_alone(T0), "nobody at the till asked");
    // Nobody else's ask goes alone, whatever its record says.
    let t = till();
    let b = AskedBack { alone: true, ..asked(BackBy::Admin) };
    assert_eq!((take_asked_back(&hub(&t, vec![away()], vec![]), &t, &b), started(&t)), (Asked::Nobody(NO_ANSWER), false));

    let t = till();
    let b = AskedBack { alone: true, ..asked(BackBy::Person) };
    assert_eq!(take_asked_back(&hub(&t, vec![], vec![]), &t, &b), Asked::Gone);
    assert_eq!(t.log(), ["ask", "hold", "alone None 1.3.9"], "the server once more, the built wait, then X");
}

#[test]
fn alone_waits_for_a_command_in_flight_and_for_an_installer_that_may_run() {
    let b = AskedBack { alone: true, waits: Some(NO_ANSWER.into()), ..asked(BackBy::Person) };
    let t = Till { idle: false, ..till() };
    let out = take_asked_back(&hub(&t, vec![], vec![]), &t, &b);
    assert_eq!((&out, started(&t)), (&waits("command_runs", 1), false));
    let mut s = TurnState { backs: vec![b.clone()], ..Default::default() };
    settle(&mut s, &b, &out, T0);
    assert!(s.backs[0].alone, "its yes stands");
    let t = Till { no_installer: false, held: RefCell::new(Some(mine(HeldStep::Installing))), ..till() };
    assert_eq!((take_asked_back(&hub(&t, vec![], vec![]), &t, &b), started(&t)), (waits("installer_runs", 1), false));
}

#[test]
fn alone_the_kept_turn_says_verdict_back_under_x_and_a_way_back_not_made_sells_again() {
    let b = AskedBack { alone: true, ..asked(BackBy::Person) };
    let before = HeldTurn { word: Some(crate::update::TurnWord::started("T1", Y)), ..mine(HeldStep::Installing) };
    let t = Till { held: RefCell::new(Some(before.clone())), ..till() };
    assert_eq!(take_asked_back(&hub(&t, vec![], vec![]), &t, &b), Asked::Gone);
    let mut s = TurnState { held: t.held(), ..Default::default() };
    assert_eq!(s.held.as_ref().unwrap().step, HeldStep::GoingBack, "a step the version before knows");
    assert_eq!(s.decide(X, Y, |_| false, T0), Next::Nothing, "its installer may still run");
    let Next::Say(w) = s.decide(X, Y, |_| true, T0) else { panic!("no word") };
    assert_eq!(
        serde_json::to_value(&w).unwrap(),
        serde_json::json!({ "step": "verdict", "turn": "T1", "version": Y, "verdict": "back", "reason": "back_person", "backTo": X })
    );
    // Its installer did not take: refused until none runs, then the turn is as it was.
    let mut s = TurnState { held: t.held(), ..Default::default() };
    assert_eq!((s.decide(Y, Y, |_| false, T0), s.refuses()), (Next::Nothing, true));
    assert!(matches!(s.decide(Y, Y, |_| true, T0), Next::Say(w) if w.step == WordStep::Started));
    assert!(!s.refuses());
    // Or it did not start at all.
    let t = Till { starts: false, held: RefCell::new(Some(before.clone())), ..till() };
    assert_eq!(take_asked_back(&hub(&t, vec![], vec![]), &t, &b), Asked::Failed("spawn".into()));
    assert_eq!((t.held(), *t.refusing.borrow()), (Some(before), false));
}

#[test]
fn a_kept_installer_that_fails_its_proof_asks_nothing_and_refuses_nothing() {
    for alone in [false, true] {
        let t = Till { valid: false, ..till() };
        let out = take_asked_back(&hub(&t, vec![yes()], vec![yes()]), &t, &AskedBack { alone, ..asked(BackBy::Person) });
        assert_eq!((out, t.log().is_empty(), *t.refusing.borrow()), (Asked::Cannot(INVALID_INSTALLER.into()), true, false));
    }
    // A question that is not on disk is not asked.
    let t = Till { saves: false, ..till() };
    assert_eq!(take_asked_back(&hub(&t, vec![yes()], vec![yes()]), &t, &asked(BackBy::Person)), waits(TURN_NOT_KEPT, NO_ANSWER_ASK_SECS));
    assert!(!t.log().contains(&"confirm".into()));
}

#[test]
fn an_administrators_ask_is_kept_taken_once_and_answered_until_heard() {
    let dir = std::env::temp_dir().join(format!("lgr-back-{}", crate::check::new_id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = turn_path(&dir);
    let ask = |id: &str, from: &str, running: &str, offered: Result<String, String>| {
        change_turn_at(&path, |t| t.admin_asks(id, from, running, offered)).1.unwrap();
        read_turn(&path)
    };
    let ok = || Ok(X.to_string());
    let said = |s: &TurnState| s.back_answer_to_say().map(|a| serde_json::to_value(a).unwrap());

    let s = ask("a1", Y, Y, ok());
    assert_eq!(said(&s), Some(serde_json::json!({ "id": "a1", "answer": "taken" })));
    let b = s.back_due(Y, T0).unwrap();
    assert_eq!((b.id.as_str(), b.by, b.to.as_str()), ("a1", BackBy::Admin, X));
    // Another id acknowledged is not this one; this one is, once.
    let taken = s.back_answer_to_say().unwrap();
    change_turn_at(&path, |t| t.back_answer_heard(&taken, "zz")).1.unwrap();
    assert!(said(&read_turn(&path)).is_some());
    change_turn_at(&path, |t| {
        t.back_answer_heard(&taken, "a1");
        t.back_over("a1");
    }).1.unwrap();
    assert!(said(&read_turn(&path)).is_none());
    // The same id again: the same answer, and nothing done again.
    let s = ask("a1", Y, Y, ok());
    assert_eq!((said(&s), s.backs.len()), (Some(serde_json::json!({ "id": "a1", "answer": "taken" })), 0));
    // Row 92: the till moved on.
    let s = ask("a1", Y, X, ok());
    assert_eq!((said(&s), s.backs.len()), (Some(serde_json::json!({ "id": "a1", "answer": "other_version" })), 0));
    let s = ask("a2", Y, Y, Err("no_rollback_kept".into()));
    assert_eq!((said(&s), s.backs.len()), (Some(serde_json::json!({ "id": "a2", "answer": "cannot", "reason": "no_rollback_kept" })), 0));
    // `cannot` may follow a `taken`, and an acknowledgement of `taken` is not one of it.
    let mut s = ask("a3", Y, Y, ok());
    let (b, taken) = (s.back_due(Y, T0).unwrap(), s.back_answer_to_say().unwrap());
    settle(&mut s, &b, &Asked::Cannot(BACK_BELOW_MIN.into()), T0);
    s.back_answer_heard(&taken, "a3");
    assert_eq!((said(&s), s.backs.len()), (Some(serde_json::json!({ "id": "a3", "answer": "cannot", "reason": "back_below_min" })), 0));
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Every ask would fail the same way, whoever's turn it was; called off, only that ask ends.
#[test]
fn a_way_back_not_made_ends_every_ask_and_a_call_off_only_its_own() {
    let all = || vec![asked(BackBy::Person), AskedBack { id: "a".into(), ..asked(BackBy::Admin) }, AskedBack { id: "c".into(), ..asked(BackBy::Check) }];
    let state = || TurnState { held: Some(HeldTurn::asked_back("T1", &asked(BackBy::Person), true, T0)), backs: all(), ..Default::default() };
    let mut s = state();
    assert!(!s.not_made("T9", "x") && s.not_made("T1", "installer_not_started: os error 5"));
    assert_eq!((s.backs.len(), s.stay_on.as_deref(), s.back_failed.as_deref()), (0, Some(Y), Some("installer_not_started")));
    assert_eq!(s.back_answer_to_say().unwrap().answer, BackTaken::Cannot);
    let mut s = state();
    assert!(s.not_made("T1", CALLED_OFF));
    assert_eq!((s.backs, s.stay_on, s.back_failed), (all()[1..].to_vec(), None, None));
}

#[test]
fn a_start_keeps_the_administrators_ask_ends_a_press_and_every_ask_of_another_version() {
    let all = vec![asked(BackBy::Person), AskedBack { id: "a".into(), ..asked(BackBy::Admin) }];
    let mut s = TurnState { backs: all.clone(), ..Default::default() };
    s.at_start(Y);
    assert_eq!(s.backs, all[1..]);
    s.at_start(X);
    assert!(s.backs.is_empty());
}

#[test]
fn a_state_from_before_reads_and_a_report_always_says_way_back_to() {
    let s: TurnState = serde_json::from_str(r#"{"seq":7,"held":{"turn":"T1","version":"1.4.0","step":"started","since":1}}"#).unwrap();
    assert_eq!((s.seq, s.backs.len(), s.held.unwrap().alone), (7, 0, None));
    let mut body = serde_json::json!({});
    crate::update::ReportExtras::default().apply(&mut body);
    assert_eq!((body.get("wayBackTo"), body.get("wayBackAsk")), (Some(&serde_json::Value::Null), None));
    let mut s = TurnState::default();
    s.admin_asks("a1", Y, Y, Ok(X.into()));
    crate::update::ReportExtras { way_back_to: Some(X.into()), ..s.report(None, None) }.apply(&mut body);
    assert_eq!((&body["wayBackTo"], &body["wayBackAsk"]), (&serde_json::json!(X), &serde_json::json!({ "id": "a1", "answer": "taken" })));
}

#[test]
fn a_turn_asked_for_a_way_back_is_never_taken_for_the_turn_that_brought_the_version() {
    let mut s = TurnState { held: Some(HeldTurn::asked_back("T9", &asked(BackBy::Person), true, T0)), ..Default::default() };
    assert_eq!((s.turn_of(Y), s.check_failed(Y, X)), (None, false));
    s.proven(Y, true);
    assert!(!s.held.as_ref().unwrap().ui && s.back_waits());
}

#[test]
fn only_an_older_kept_version_that_is_not_refused_is_offered() {
    let dir = std::env::temp_dir().join(format!("lgr-offer-{}", crate::check::new_id()));
    let kept = Kept::new(dir.clone(), "_x64-setup.exe");
    let state = |good: &str, refused: &str| UpdateState { last_known_good: good.into(), refused: refused.into(), ..Default::default() };
    assert_eq!(offered(&kept, &state(X, ""), Y, true), Err("no_rollback_kept".into()));
    kept.store(Role::LastGood, X, b"x", "sig").unwrap();
    assert_eq!(offered(&kept, &state(X, ""), Y, true), Ok(X.into()));
    // The per-machine build runs no installer itself.
    assert!(offered(&kept, &state(X, ""), Y, false).is_err());
    assert!(offered(&kept, &state(X, X), Y, true).is_err(), "refused");
    assert!(offered(&kept, &state("1.3.8", ""), Y, true).is_err(), "not the version it would go back to");
    assert!(offered(&kept, &state(X, ""), X, true).is_err(), "the one that runs");
    found_invalid(X);
    assert_eq!(offered(&kept, &state(X, ""), Y, true), Err("kept_installer_invalid".into()));
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn the_page_offers_waits_and_asks_for_the_second_yes() {
    let see = |s: &TurnState| view(s, &Process::new(), Y, Some(X.into()), false, T0);
    let mut s = TurnState::default();
    assert_eq!((see(&s).state, view(&s, &Process::new(), Y, None, false, T0).state), ("offered", "none"));
    s.ask_back(asked(BackBy::Person));
    s.ask_back(AskedBack { id: "again".into(), ..asked(BackBy::Person) });
    assert_eq!((s.backs.len(), s.backs[0].id.as_str(), see(&s).state, see(&s).may_call_off), (1, "id1", "asking", true));
    s.back_answered("id1", "turn_held", T0, 0);
    assert_eq!((see(&s).state, see(&s).reason.as_deref()), ("waits", Some("turn_held")));
    s.back_answered("id1", CANNOT_ORDER, T0, 0);
    assert_eq!(see(&s).state, "alone");
    s.press_alone(T0);
    assert_eq!((see(&s).state, see(&s).may_call_off), ("going", true));
    s.backs.clear();
    s.held = Some(HeldTurn { way_back_stuck: true, ..mine(HeldStep::GoingBack) });
    assert_eq!(see(&s).state, "stuck");
}

#[test]
fn a_way_back_after_a_failed_check_leaves_the_loop_to_a_person_who_presses() {
    // Its loop would else wait for a server that is away, and nobody could go alone.
    let run = |pressed: bool| {
        let t = Till { pressed, ..till() };
        let h = mine(HeldStep::GoingBack);
        *t.held.borrow_mut() = Some(h.clone());
        crate::update::take_way_back(&hub(&t, vec![], vec![away(), away(), yes()]), &t, &h, X)
    };
    assert_eq!((run(true), run(false)), (WayBack::Later, WayBack::Gone));
}
