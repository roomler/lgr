//! A way back that is ASKED (FR-20.128, B57 step 3): a person at the till, an administrator on the Desktops
//! page, or the check of a version whose turn was given back, sends the till from the version it runs (`Y`)
//! to the one it keeps (`X`). The wire: `docs/architecture/the-turn-protocol.md`, "A way back that is asked".
//!
//! ⚠ Three things start X's installer here, and nothing else: the hub's yes to the second question, or,
//! where the server gives no answer at all, a person's second yes (`alone`, row 88). A `no` is an answer.

use crate::update::{now_unix, same_version, HeldStep, HeldTurn, Question, TurnAnswer, TurnHub, TurnState, TurnTill, NO_ANSWER_ASK_SECS, SAY_AGAIN_SECS, TURN_NOT_KEPT};

/// Who asks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackBy {
    Person,
    Admin,
    Check,
}

/// `back` of the first question.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct BackWord {
    pub id: String,
    pub by: BackBy,
    pub to: String,
}

/// A way back asked and not made yet, kept in `turn-state.json`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct AskedBack {
    /// A press's own, the administrator's ask's, or the failed check's: the same over every repeat.
    pub id: String,
    pub by: BackBy,
    pub from: String,
    pub to: String,
    /// The second yes of a person whose server does not answer. ⚠ Void at any answer (`answered`).
    #[serde(default)]
    pub alone: bool,
    /// Not asked before this (Unix seconds).
    #[serde(default)]
    pub after: Option<i64>,
    /// What it last waited for, for the shell's page.
    #[serde(default)]
    pub waits: Option<String>,
}

impl AskedBack {
    pub fn new(id: &str, by: BackBy, from: &str, to: &str) -> Self {
        Self { id: id.into(), by, from: from.into(), to: to.into(), alone: false, after: None, waits: None }
    }

    pub fn word(&self) -> BackWord {
        BackWord { id: self.id.clone(), by: self.by, to: self.to.clone() }
    }
}

/// `wayBackAsk` on a report: what the shell answers an administrator's ask.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct BackAnswer {
    pub id: String,
    pub answer: BackTaken,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackTaken {
    Taken,
    OtherVersion,
    Cannot,
}

/// The last ask of an administrator, and whether the hub has its answer.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct KeptAnswer {
    pub said: BackAnswer,
    #[serde(default)]
    pub heard: bool,
}

/// The server gave no answer within 10 seconds.
pub const NO_ANSWER: &str = "no_answer";
/// The server answered as one from before this block: nobody orders a way back there.
pub const CANNOT_ORDER: &str = "cannot_order";
pub const BACK_BELOW_MIN: &str = "back_below_min";
/// What `verdict: back` says after a way back made alone.
pub const BACK_PERSON: &str = "back_person";
/// *Not now* on the notice of a way back nobody at the till asked for: as a busy till's install.
pub const NOT_NOW_SECS: u64 = crate::update::RETRY_AFTER_DEFER_SECS;

/// Whether a person may go alone after `waits`: only where no answer that this build trusts was had.
pub fn alone_may_follow(waits: Option<&str>) -> bool {
    matches!(waits, Some(NO_ANSWER | CANNOT_ORDER))
}

impl TurnState {
    /// The way back to make now: a person's first, then an administrator's, then a check's.
    pub fn back_due(&self, running: &str, now: i64) -> Option<AskedBack> {
        // ⚠ A second question with no answer is asked again first, whoever still asks (a restart too).
        let open = self.held.as_ref().filter(|h| h.asks_again()).and_then(|h| h.asked_back.clone());
        let of = |by: BackBy| self.backs.iter().find(|b| b.by == by && same_version(&b.from, running));
        if let Some(open) = open {
            let now_of = self.backs.iter().find(|b| b.id == open.id).cloned().unwrap_or(open);
            return Some(now_of).filter(|b| b.alone || b.after.is_none_or(|at| now >= at));
        }
        let due = |b: &&AskedBack| b.alone || b.after.is_none_or(|at| now >= at);
        [BackBy::Person, BackBy::Admin, BackBy::Check].into_iter().find_map(|by| of(by).filter(due)).cloned()
    }

    /// A person or an administrator waits for a way back: no install begins meanwhile.
    pub fn back_waits(&self) -> bool {
        self.backs.iter().any(|b| b.by != BackBy::Check) || self.held.as_ref().is_some_and(|h| h.asked_back.is_some())
    }

    pub fn person_waits(&self) -> bool {
        self.backs.iter().any(|b| b.by == BackBy::Person)
    }

    /// Ask for a way back; one of each asker at most (a second press is the first one's).
    pub fn ask_back(&mut self, b: AskedBack) {
        if b.by == BackBy::Person && self.person_waits() {
            return;
        }
        self.backs.retain(|x| x.by != b.by);
        self.backs.push(b);
    }

    /// The person's second yes. False: the server answered meanwhile, or nothing is asked.
    pub fn press_alone(&mut self) -> bool {
        let b = self.backs.iter_mut().find(|b| b.by == BackBy::Person && alone_may_follow(b.waits.as_deref()));
        b.map(|b| b.alone = true).is_some()
    }

    /// The person called it off. ⚠ Not once the second question went out: its yes may stand on the hub.
    pub fn call_off(&mut self) -> bool {
        if self.held.as_ref().is_some_and(HeldTurn::asks_again) {
            return false;
        }
        let had = self.person_waits();
        self.backs.retain(|b| b.by != BackBy::Person);
        had
    }

    /// What `id` waits for, and until when. ⚠ An answer of the server takes the yes to go alone back.
    pub fn back_answered(&mut self, id: &str, waits: &str, after: i64) {
        if let Some(b) = self.backs.iter_mut().find(|b| b.id == id) {
            b.alone = b.alone && alone_may_follow(Some(waits));
            b.waits = Some(waits.to_string());
            b.after = Some(after);
        }
    }

    pub fn back_over(&mut self, id: &str) {
        self.backs.retain(|b| b.id != id);
    }

    /// `desktop:update` by `turn`: what waits asks at once.
    pub fn wake_backs(&mut self) {
        for b in self.backs.iter_mut().filter(|b| b.waits.as_deref() != Some("not_now")) {
            b.after = None;
        }
    }

    /// The administrator's ask (row 92), taken once by its `id`. `offered`: the version the till can go back to,
    /// or why there is none.
    pub fn admin_asks(&mut self, id: &str, from: &str, running: &str, offered: Result<String, String>) {
        let answer = |answer, reason| BackAnswer { id: id.to_string(), answer, reason };
        let said = if !same_version(from, running) {
            answer(BackTaken::OtherVersion, None)
        } else if let Some(k) = self.back_answer.as_mut().filter(|k| k.said.id == id) {
            // Its answer was lost: the same answer, and nothing else.
            k.heard = false;
            return;
        } else {
            match offered {
                Ok(to) => {
                    self.ask_back(AskedBack::new(id, BackBy::Admin, running, &to));
                    answer(BackTaken::Taken, None)
                }
                Err(reason) => answer(BackTaken::Cannot, Some(reason)),
            }
        };
        self.back_answer = Some(KeptAnswer { said, heard: false });
    }

    /// An ask that was taken cannot be made: said so to the hub.
    pub fn admin_cannot(&mut self, id: &str, reason: &str) {
        self.back_over(id);
        let said = BackAnswer { id: id.to_string(), answer: BackTaken::Cannot, reason: Some(reason.chars().take(40).collect()) };
        self.back_answer = Some(KeptAnswer { said, heard: false });
    }

    pub fn back_answer_to_say(&self) -> Option<BackAnswer> {
        self.back_answer.as_ref().filter(|k| !k.heard).map(|k| k.said.clone())
    }

    /// The hub has `sent`. ⚠ Only that very answer: `taken` acknowledged is not `cannot` acknowledged.
    pub fn back_answer_heard(&mut self, sent: &BackAnswer, id: &str) {
        if let Some(k) = self.back_answer.as_mut().filter(|k| k.said == *sent && k.said.id == id) {
            k.heard = true;
        }
    }

    /// At a start: a person's press ends with the shell it was made in, and every ask with the version it names.
    pub fn backs_at_start(&mut self, running: &str) {
        self.backs.retain(|b| b.by != BackBy::Person && same_version(&b.from, running));
    }
}

/// What came of one go.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Asked {
    /// Handed to X's installer.
    Gone,
    /// Asked again after `secs`; the till sells on.
    Waits { reason: String, secs: u64 },
    /// No answer, or a server that cannot order it: a person may go alone.
    Nobody(&'static str),
    NotNow,
    /// X cannot be used. Nothing was taken.
    Cannot(String),
    /// The hub knows no such ask.
    NotDue,
    /// The hub's yes, and the way back did not start: its turn is kept at `going_back`.
    Stuck(String),
    /// Alone, and it did not start: the till sells again on Y.
    Failed(String),
}

fn waits(reason: &str, secs: u64) -> Asked {
    Asked::Waits { reason: reason.to_string(), secs }
}

/// The till, as a way back that is asked uses it beside the turn.
pub trait BackTill: TurnTill {
    /// It KNOWS that no installer of the turn kept runs or can still start (section 6).
    fn no_installer(&self, h: &HeldTurn) -> bool;
    /// The refusal of new commands ends.
    fn release(&self);
    /// `go_back` with no yes of the hub, and maybe no turn.
    fn go_alone(&self, turn: Option<&str>, to: &str) -> Result<(), String>;
}

/// One go at the way back `b`: the first question, the notice, the second question, the built wait, X's
/// installer. Never waits for a server longer than its questions do.
pub fn take_asked_back(hub: &dyn TurnHub, till: &dyn BackTill, b: &AskedBack) -> Asked {
    if !till.can_go_back(&b.to) {
        // ⚠ Before any question, so no turn, no refusal and no notice for a way back that cannot be made.
        return Asked::Cannot("kept_installer_invalid".into());
    }
    let held = till.held();
    if b.alone && b.by == BackBy::Person {
        return go_alone(till, b, held);
    }
    // Its second question went out and had no answer: that one first, with no notice again.
    if let Some(h) = held.as_ref().filter(|h| h.asks_again()) {
        return second(hub, till, b, &h.turn, false);
    }
    let turn = match hub.ask(&Question::back(&till.runs(), b.word(), till.window())) {
        Ok(TurnAnswer::Yes { turn }) => turn,
        // Said by a server from before this block alone: a yes of it would be an install's.
        Ok(TurnAnswer::NoTurn) => return Asked::Nobody(CANNOT_ORDER),
        Ok(TurnAnswer::No { reason, .. }) if reason == "runs_version" || reason == "not_offered" => return Asked::Nobody(CANNOT_ORDER),
        Ok(TurnAnswer::No { reason, .. }) if reason == "back_not_due" => return Asked::NotDue,
        Ok(TurnAnswer::No { reason, .. }) if reason == BACK_BELOW_MIN => return Asked::Cannot(BACK_BELOW_MIN.into()),
        Ok(TurnAnswer::No { reason, retry_after_secs }) => return waits(&reason, retry_after_secs),
        Ok(TurnAnswer::OwnTurn { turn, version, step, legacy, back_to }) => {
            if held.is_none() {
                let _ = till.keep_turn(HeldTurn::own_turn(&turn, &version, step, legacy, back_to, now_unix()));
            }
            return waits("own_turn", SAY_AGAIN_SECS);
        }
        Ok(TurnAnswer::TurnEnded { turn, version, retry_after_secs }) => return ended(till, held.as_ref(), &turn, &version, retry_after_secs),
        Err(_) => return Asked::Nobody(NO_ANSWER),
    };
    // Its own turn of Y, at `failed` on the hub: gone back in that one, where a `no` ends nothing.
    let own = held.filter(|h| h.turn == turn);
    if let Some(h) = &own {
        let failed = HeldTurn { step: HeldStep::Failed, word: None, word_since: None, back_to: Some(b.to.clone()), ..h.clone() };
        if till.keep_turn(failed).is_err() {
            return waits(TURN_NOT_KEPT, NO_ANSWER_ASK_SECS);
        }
    }
    if !till.notice(&b.to) {
        match &own {
            Some(_) => till.way_back_later(&turn, NOT_NOW_SECS),
            // Its word is `give_back`.
            None => drop(till.keep_turn(HeldTurn::asked_back(&turn, b, false, now_unix()))),
        }
        return Asked::NotNow;
    }
    // ⚠ On disk before the question, or a yes lost with a restart leaves the hub refusing this till.
    if own.is_none() && till.keep_turn(HeldTurn::asked_back(&turn, b, true, now_unix())).is_err() {
        return waits(TURN_NOT_KEPT, NO_ANSWER_ASK_SECS);
    }
    second(hub, till, b, &turn, own.is_some())
}

/// The hub ended a turn of this till, whose word comes first.
fn ended(till: &dyn BackTill, held: Option<&HeldTurn>, turn: &str, version: &str, secs: u64) -> Asked {
    match held {
        Some(h) if h.turn == turn => till.hub_ended(turn),
        Some(h) if !h.asks_again() => {}
        _ => drop(till.keep_turn(HeldTurn::ended_unknown(turn, version, now_unix()))),
    }
    waits("turn_ended", secs)
}

/// The second question. `own`: the till's own turn at `failed`, which a `no` does not end.
fn second(hub: &dyn TurnHub, till: &dyn BackTill, b: &AskedBack, turn: &str, own: bool) -> Asked {
    let mut again = true;
    loop {
        // ⚠ Nothing is refused for the question (#1540).
        match hub.confirm(&Question::confirm(&b.from, turn, till.window())) {
            Ok(TurnAnswer::Yes { turn: named }) if named == turn => break,
            Ok(TurnAnswer::TurnEnded { turn: of, version, retry_after_secs }) => return ended(till, till.held().as_ref(), &of, &version, retry_after_secs),
            // Its seal may have landed: the same question at once.
            Ok(TurnAnswer::No { ref reason, retry_after_secs: 0 }) if reason == "busy" => {
                if !again {
                    return waits("busy", 0);
                }
                again = false;
            }
            Ok(TurnAnswer::No { reason, retry_after_secs }) => {
                match (own, reason.as_str()) {
                    (true, "stale") => till.hub_ended(turn),
                    (true, _) => till.way_back_later(turn, retry_after_secs),
                    // It ended the turn: from the first question again.
                    (false, _) => till.forget_asked(),
                }
                return waits(&reason, if reason == "stale" { 0 } else { retry_after_secs });
            }
            _ => return Asked::Nobody(NO_ANSWER),
        }
    }
    // The yes: kept before it starts, and never given back.
    match crate::update::go_back_under_yes(till, turn, own, &b.to) {
        crate::update::WayBack::Gone => Asked::Gone,
        crate::update::WayBack::Later => waits("stopping", 0),
        crate::update::WayBack::NotKept(e) | crate::update::WayBack::Failed(e) => Asked::Stuck(e),
        other => Asked::Stuck(format!("{other:?}")),
    }
}

/// Row 88: no server to ask, and a person's second yes. The built wait first; the turn kept, if one is, says
/// `verdict: back` under X.
fn go_alone(till: &dyn BackTill, b: &AskedBack, held: Option<HeldTurn>) -> Asked {
    // ⚠ Never a second installer beside one that may still run.
    if held.as_ref().is_some_and(|h| !till.no_installer(h)) {
        return waits("installer_runs", 1);
    }
    let refused = held.as_ref().is_some_and(HeldTurn::refuses);
    if !till.hold_when_idle() {
        return waits("command_runs", 1);
    }
    let open = || {
        if !refused {
            till.release();
        }
    };
    if let Some(h) = &held {
        if till.keep_turn(h.gone_alone(&b.to)).is_err() {
            open();
            return waits(TURN_NOT_KEPT, NO_ANSWER_ASK_SECS);
        }
    }
    match till.go_alone(held.as_ref().map(|h| h.turn.as_str()), &b.to) {
        Ok(()) => Asked::Gone,
        Err(e) => {
            // ⚠ No installer runs: the till is as it was, and sells.
            if let Some(h) = held {
                let _ = till.keep_turn(h);
            }
            open();
            Asked::Failed(e)
        }
    }
}

/// What a go did to the asks kept. `None`: gone, nothing to change.
pub fn settle(t: &mut TurnState, b: &AskedBack, out: &Asked, now: i64) {
    let person = b.by == BackBy::Person;
    match out {
        Asked::Gone => {}
        // ⚠ "alone" stands over its own waits (a command in flight), and over nothing the server said.
        Asked::Waits { reason, secs } if b.alone && matches!(reason.as_str(), "command_runs" | "installer_runs" | TURN_NOT_KEPT) => {
            if let Some(x) = t.backs.iter_mut().find(|x| x.id == b.id) {
                x.after = Some(now + *secs as i64);
            }
        }
        Asked::Waits { reason, secs } => t.back_answered(&b.id, reason, now + *secs as i64),
        Asked::Nobody(why) => t.back_answered(&b.id, why, now + if *why == NO_ANSWER { NO_ANSWER_ASK_SECS } else { crate::update::ASK_AGAIN_SECS } as i64),
        // A person's own *Not now* calls the press off; nobody else's ask ends by it.
        Asked::NotNow => {
            if person {
                t.back_over(&b.id);
            }
            for x in &mut t.backs {
                x.waits = Some("not_now".into());
                x.after = Some(now + NOT_NOW_SECS as i64);
            }
        }
        Asked::Cannot(reason) if b.by == BackBy::Admin => t.admin_cannot(&b.id, reason),
        Asked::Cannot(reason) if b.by == BackBy::Check => t.back_answered(&b.id, reason, now + crate::update::ASK_AGAIN_SECS as i64),
        // The hub's yes is the turn's now (`going_back`): nothing asks again.
        Asked::Cannot(_) | Asked::NotDue | Asked::Stuck(_) | Asked::Failed(_) => t.back_over(&b.id),
    }
}

/// The version the till can go back to: X, kept, verified as it was kept, not refused, and older than the one
/// that runs. The reason else. ⚠ Only where the shell can run an installer itself: no button that does nothing.
pub fn offered(kept: &crate::rollback::Kept, state: &crate::update::UpdateState, running: &str, may_self_install: bool) -> Result<String, String> {
    if !may_self_install {
        return Err("no_rollback_kept".into());
    }
    let x = kept.find(crate::rollback::Role::LastGood).ok_or("no_rollback_kept")?.version;
    let is_x = same_version(&x, &state.last_known_good) && crate::update::is_upgrade(&x, running) && !same_version(&x, &state.refused);
    if !is_x {
        return Err("no_rollback_kept".into());
    }
    if INVALID.lock().unwrap_or_else(|p| p.into_inner()).as_deref() == Some(x.as_str()) {
        return Err("kept_installer_invalid".into());
    }
    Ok(x)
}

/// `offered` on this machine, by the files in `dir`.
pub fn offered_in(dir: &std::path::Path, running: &str) -> Result<String, String> {
    let tail = crate::install::rollback_tail().ok_or("no_rollback_kept")?;
    let state = crate::update::read_state(&crate::update::state_path(dir));
    offered(&crate::rollback::Kept::new(dir.to_path_buf(), tail), &state, running, crate::update::detect_install_kind_here().may_self_install())
}

/// The kept version whose installer failed its proof in this process: offered no more.
static INVALID: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

pub fn found_invalid(version: &str) {
    *INVALID.lock().unwrap_or_else(|p| p.into_inner()) = Some(version.to_string());
}

/// What the shell's page shows of a way back.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackView {
    pub from: String,
    /// The version "Go back to" names; none, and no button is shown.
    pub to: Option<String>,
    /// `none`, `offered`, `asking`, `waits`, `alone`, `going`, `stuck`, `ordered`.
    pub state: &'static str,
    pub reason: Option<String>,
    pub may_call_off: bool,
    /// Why the last press came to nothing.
    pub failed: Option<String>,
    /// The page for a server it cannot reach asked for the question.
    pub ask: bool,
}

pub fn view(t: &TurnState, running: &str, offered: Option<String>, failed: Option<String>, ask: bool) -> BackView {
    let person = t.backs.iter().find(|b| b.by == BackBy::Person);
    let other = t.backs.iter().find(|b| b.by != BackBy::Person);
    let held = t.held.as_ref().filter(|h| h.step == HeldStep::GoingBack);
    let (state, reason) = match (person, held, other) {
        (Some(b), ..) if b.alone => ("going", None),
        (Some(b), ..) if alone_may_follow(b.waits.as_deref()) => ("alone", b.waits.clone()),
        (Some(b), ..) => (if b.waits.is_some() { "waits" } else { "asking" }, b.waits.clone()),
        (None, Some(h), _) => (if h.way_back_stuck { "stuck" } else { "going" }, None),
        (None, None, Some(b)) if b.by == BackBy::Admin => ("ordered", b.waits.clone()),
        _ => (if offered.is_some() { "offered" } else { "none" }, None),
    };
    let to = person.or(other).map(|b| b.to.clone()).or_else(|| held.and_then(|h| h.back_to.clone())).or(offered);
    let may_call_off = person.is_some_and(|b| !b.alone) && !t.held.as_ref().is_some_and(HeldTurn::asks_again);
    BackView { from: running.to_string(), to, state, reason, may_call_off, failed, ask }
}

#[cfg(test)]
#[path = "way_back_tests.rs"]
mod tests;
