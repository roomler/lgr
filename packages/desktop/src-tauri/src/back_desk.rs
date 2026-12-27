//! What the shell does with a way back, and with the turn it keeps, at each tick, press, message and answered
//! report (FR-20.128). ⚠ Every decision is here, on doubles of the server, the clock, the disk and the
//! installer (`Desk`); `main.rs` only calls. The rules of one go are `way_back.rs`'s.

use crate::bridge::BridgeState;
use crate::check::CheckState;
use crate::update::{self, HeldStep, HeldTurn, Next, ReportExtras, TillState, TurnHub, TurnState, WayBack};
use crate::way_back::{self, AskedBack, Asked, BackBy, BackTill, BackView, Process};

/// The shell around a way back.
pub trait Desk {
    /// `turn-state.json`.
    fn path(&self) -> Result<std::path::PathBuf, String>;
    fn process(&self) -> &Process;
    fn bridge(&self) -> &BridgeState;
    fn running(&self) -> String;
    /// Unix seconds.
    fn now(&self) -> i64;
    /// The version the till can go back to, or why there is none.
    fn offered(&self) -> Result<String, String>;
    /// `UpdateState::last_known_good` and `refused`.
    fn versions(&self) -> (String, String);
    /// Change the state of the check after an update.
    fn check(&self, change: &mut dyn FnMut(&mut CheckState));
    /// Section 6: it KNOWS that no installer of the turn kept runs or can still start.
    fn no_installer(&self, h: &HeldTurn) -> bool;
    /// `f` with the server and the till for a way back from `version` to `back_to`, the turn in hand
    /// (`TURN_IN_HAND`) for as long as it runs.
    fn go(&self, version: &str, back_to: &str, f: &mut dyn FnMut(&dyn TurnHub, &dyn BackTill));
    fn turn_in_hand(&self) -> bool;
    /// The LGR window's state, as every word and question says it. True: it changed.
    fn set_window(&self, open: bool) -> bool;
    /// Load the till's page again.
    fn reload_page(&self);
    /// The way back changed: the shell's page looks again.
    fn changed(&self);
    /// Keep the running version's installer as the way back from the next one, once it is proven.
    fn settle_kept(&self);
    fn note(&self, bad: bool, msg: &str);
}

/// Change the turn's state, and whether that is on disk.
fn turn<R>(d: &dyn Desk, change: impl FnOnce(&mut TurnState) -> R) -> (R, Result<(), String>) {
    match d.path() {
        Ok(path) => update::change_turn_at(&path, change),
        Err(e) => (change(&mut TurnState::default()), Err(e)),
    }
}

/// `turn`, for a change whose saving nothing rests on.
fn change<R>(d: &dyn Desk, change: impl FnOnce(&mut TurnState) -> R) -> R {
    turn(d, change).0
}

// ── The page's buttons ───────────────────────────────────────────────────────────────────────────

pub fn page(d: &dyn Desk, ask: bool) -> BackView {
    let (running, offered, now) = (d.running(), d.offered().ok(), d.now());
    change(d, |t| way_back::view(t, d.process(), &running, offered, ask, now))
}

/// "Go back to X", after the yes to what it costs. ⚠ `to` is the version the person read.
pub fn press(d: &dyn Desk, to: &str) -> Result<(), String> {
    let running = d.running();
    let taken = d.offered().and_then(|x| if x == to { Ok(x) } else { Err("no_rollback_kept".into()) }).and_then(|x| {
        turn(d, |t| {
            t.back_failed = None;
            // A press that a full disk kept after it was called off is not this one.
            t.backs.retain(|b| !d.process().is_off(&b.id));
            t.ask_back(AskedBack::new(&crate::check::new_id(), BackBy::Person, &running, &x));
        })
        .1
        .map_err(|_| update::TURN_NOT_KEPT.to_string())
    });
    d.process().set_failed(taken.as_ref().err().map(String::as_str));
    if taken.is_ok() {
        d.note(false, &format!("a person at the till asks to go back from {running} to {to}"));
        update::back_now();
    }
    taken
}

/// Row 88: the second yes, to going without an order of the server. False: it answered meanwhile, and rules.
pub fn press_alone(d: &dyn Desk) -> bool {
    let now = d.now();
    let (taken, saved) = turn(d, |t| t.press_alone(now));
    if let (true, Err(_)) = (taken, &saved) {
        d.process().set_failed(Some(update::TURN_NOT_KEPT));
    }
    let taken = taken && saved.is_ok();
    if taken {
        d.note(true, "a person at the till goes back alone: the server is asked once more first");
        update::back_now();
    }
    taken
}

pub fn call_off(d: &dyn Desk) -> bool {
    let (off, _) = turn(d, |t| {
        let id = t.backs.iter().find(|b| b.by == BackBy::Person).map(|b| b.id.clone());
        id.filter(|_| t.call_off())
    });
    if let Some(id) = &off {
        // ⚠ In this process too: a disk that takes nothing would else bring the press back.
        d.process().call_off(id);
        d.note(false, "the way back is called off at the till");
        update::say_now();
        update::back_now();
    }
    off.is_some()
}

/// The LGR window, as a way back closes it.
pub trait LgrWindow {
    fn open(&self) -> bool;
    /// Bring it to the front, and have its page left by the way a browser leaves one: a page with something
    /// unfinished asks its own question first, and a form keeps its edits.
    fn ask(&self);
    fn front(&self);
    /// The person answered that question: they stay.
    fn stays(&self) -> bool;
    /// With no question, whatever is in it.
    fn destroy(&self);
    /// A moment between two looks. False: the shell stops.
    fn pause(&self) -> bool;
}

/// "Close the LGR window", pressed by a person: returns once it is closed or they stay. ⚠ `anyway`, "Close it all the
/// same", loses what is unfinished in it: only where its page did not answer in time, which the page says before it.
pub fn close_window(d: &dyn Desk, w: &dyn LgrWindow, anyway: bool) {
    let process = d.process();
    if process.window_asked().is_some() {
        // (the first press waits for it still)
        if anyway && process.window_says(d.now()) == Some("no_answer") {
            d.note(true, "the LGR window did not answer, and a person closes it all the same");
            w.destroy();
        } else {
            w.front();
        }
        return;
    }
    process.set_window_asked(Some(d.now()));
    d.note(false, "the LGR window is asked to close, for a way back");
    w.ask();
    d.changed();
    while w.open() && !w.stays() && w.pause() {}
    process.set_window_asked(None);
    d.changed();
}

/// The LGR window is open, or not, as just looked at. Closed: what waited for that asks at once. ⚠ Its state first: a
/// question that still says "open" is answered as before. True: it changed.
pub fn window_is(d: &dyn Desk, open: bool) -> bool {
    let moved = d.set_window(open);
    if moved && !open {
        change(d, |t| t.backs.iter_mut().filter(|b| b.waits.as_deref() == Some(way_back::WINDOW_OPEN)).for_each(|b| b.after = None));
        update::back_now();
    }
    moved
}

// ── The administrator's ask (row 92) ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdminSays {
    GoBack { id: String, from: String },
    /// Section 8: withdrawn before its turn was given.
    Withdrawn { id: String },
}

/// ⚠ On disk before any report answers it; not kept, not said, and the hub says it again on the next socket.
pub fn admin_says(d: &dyn Desk, word: &AdminSays) {
    let (running, offered) = (d.running(), d.offered());
    let (said, saved) = turn(d, |t| {
        match word {
            AdminSays::GoBack { id, from } => t.admin_asks(id, from, &running, offered),
            AdminSays::Withdrawn { id } => t.admin_withdraws(id),
        }
        t.back_answer_to_say()
    });
    if let AdminSays::Withdrawn { id } = word {
        d.process().call_off(id);
    }
    match saved {
        Ok(()) => d.note(false, &format!("an administrator says {word:?}: {said:?}")),
        Err(e) => d.note(true, &format!("an administrator says {word:?}: not kept ({e})")),
    }
    d.changed();
    update::say_now();
    update::back_now();
}

// ── The update loop's tick ───────────────────────────────────────────────────────────────────────

/// No install begins while a way back is asked by a person or an administrator, or is in hand.
pub fn waits(d: &dyn Desk) -> bool {
    d.process().in_hand() || change(d, |t| t.back_waits())
}

/// The ways back that are due. `woken`: the turn came free. True: installs may go on in this tick.
pub fn tick(d: &dyn Desk, woken: bool) -> bool {
    if woken {
        change(d, |t| t.wake_backs());
    }
    not_made(d);
    asked(d);
    failed(d);
    let free = !waits(d);
    if free {
        // (a way back asked keeps X's installer, whatever the check said meanwhile)
        d.settle_kept();
    }
    free
}

/// Section 7: the way back that was not made is kept so, the printer opens, and the reporter says it.
fn not_made(d: &dyn Desk) {
    if d.turn_in_hand() {
        return;
    }
    let Some(h) = change(d, |t| t.held.clone()) else { return };
    let Some(why) = way_back::not_made_due(&h, &d.running(), d.process().stuck().as_ref(), |h| d.no_installer(h)) else { return };
    let kept = d.path().and_then(|p| way_back::not_made_at(&p, d.bridge(), d.process(), &h.turn, &why));
    match kept {
        Ok(()) => d.note(true, &format!("the way back of turn {} was not made ({why}): the till carries fiscal commands again", h.turn)),
        Err(e) => d.note(true, &format!("the way back of turn {} was not made ({why}), and that is not kept ({e}): the till stays refused", h.turn)),
    }
    d.changed();
}

/// Step 3: the way back that is asked and due: a person's, an administrator's, or the one a failed check
/// starts whose turn was given back (row 38) or never was (the cloud).
fn asked(d: &dyn Desk) {
    if d.turn_in_hand() {
        return;
    }
    let (running, now, process) = (d.running(), d.now(), d.process());
    let has_turn = change(d, |t| t.held.is_some());
    let mut checked = None;
    d.check(&mut |c| checked = c.asks_for_the_way_back(&running, has_turn));
    if let (Some(id), Ok(to)) = (checked, d.offered()) {
        change(d, |t| {
            let stays = t.stay_on.as_ref().is_some_and(|v| update::same_version(v, &running));
            if !stays && !t.backs.iter().any(|b| b.id == id) {
                t.ask_back(AskedBack::new(&id, BackBy::Check, &running, &to));
            }
        });
    }
    let due = change(d, |t| {
        t.backs.retain(|b| !process.is_off(&b.id));
        t.unasked();
        // A word owed goes first, but for a person's: with no server it is never heard. (Its own turn at `started`
        // or `failed` with nothing to say is gone back in.)
        let own = |h: &HeldTurn| !h.legacy && !h.hub_ended && h.word_now().is_none() && matches!(h.step, HeldStep::Started | HeldStep::Failed);
        let owed = t.held.as_ref().is_some_and(|h| !h.asks_again() && !own(h));
        t.back_due(&running, now).filter(|b| !owed || b.by == BackBy::Person)
    });
    let Some(b) = due else { return };
    // ⚠ A yes that could not be kept is not asked for again: `not_made` waits for the disk.
    if change(d, |t| t.held.as_ref().is_some_and(|h| process.is_stuck(&h.turn))) {
        return;
    }
    // Nobody stands at the till: only once it is free, as after a failed check.
    if b.by != BackBy::Person && d.bridge().till_state() != TillState::Idle {
        return;
    }
    if !b.alone && d.bridge().is_busy() {
        change(d, |t| t.back_answered(&b.id, "command_runs", now, 1));
        return;
    }
    let _in_hand = process.take();
    let mut out = Asked::Off;
    d.go(&running, &b.to, &mut |hub, till| out = way_back::take_asked_back(hub, till, &b));
    static SAID: update::Once = update::Once::new();
    if SAID.first(&format!("{} {out:?}", b.id)) {
        d.note(false, &format!("the way back to {} asked by {:?}: {out:?}", b.to, b.by));
    }
    let now = d.now();
    let then = change(d, |t| way_back::settle(t, &b, &out, now));
    if then.say_check {
        d.check(&mut |c| c.say_again());
    }
    if then.reload && process.first_reload(&b.id) {
        d.note(true, "the server has not heard the till's page: it is loaded again");
        d.reload_page();
    }
    d.changed();
    update::say_now();
}

/// B56 (the protocol's section 3): a turn kept at `failed` by its check, or at `going_back` once no earlier
/// installer of its way back runs, asks the way back's second question when the till is free.
fn failed(d: &dyn Desk) {
    if d.turn_in_hand() {
        return;
    }
    // A person's press is asked first (`asked`), and waits for no server. ⚠ A yes that was had goes on beside it.
    let Some(h) = change(d, |t| t.held.clone().filter(|h| h.step == HeldStep::GoingBack || !t.person_waits())) else { return };
    let by_itself = h.step == HeldStep::GoingBack || (h.step == HeldStep::Failed && !h.asks_again() && (h.check_failed || h.pressed.is_none()));
    if h.word_now().is_some() || h.hub_ended || !by_itself || h.way_back_after.is_some_and(|at| d.now() < at) {
        return;
    }
    // ⚠ Its installer began: once it has ended, `not_made` says so. Never a second one, though it may have ended
    // since `not_made` looked in this very tick.
    if h.step == HeldStep::GoingBack && h.not_made_ok && h.back_spawned {
        return;
    }
    // A yes the disk did not take, of a hub that knows the word: `not_made` says it, once it is kept.
    if d.process().stuck().is_some_and(|s| s.turn == h.turn && s.not_made) {
        return;
    }
    // Free: no sale or storno in hand, as the shell can see one (its devices' commands).
    if d.bridge().till_state() != TillState::Idle || d.bridge().is_busy() || decide(d) != Next::WayBack {
        return;
    }
    let back_to = h.back_to.clone().unwrap_or_else(|| d.versions().0);
    let mut out = WayBack::NotYet;
    d.go(&h.version, &back_to, &mut |hub, till| out = update::take_way_back(hub, till, &h, &back_to));
    static FAILED: update::Once = update::Once::new();
    static HELD: update::Once = update::Once::new();
    let every = update::LEARN_SECS;
    match out {
        // Once (#1418 mend 2, ruling 1): its second question is never asked again for this turn.
        WayBack::Failed(e) if FAILED.first(&h.turn) => d.note(true, &format!("the way back of turn {} to {back_to} did not start ({e}); the till stays refused until a person acts (End); the first question learns the turn's state every {every}s", h.turn)),
        // The first question, every `LEARN_SECS`, while the hub still holds the turn: said once.
        WayBack::StillHeld if HELD.first(&h.turn) => d.note(true, &format!("the way back of turn {} to {back_to} cannot run, and the hub still holds the turn; the till stays as it is until a person acts (End), learned every {every}s", h.turn)),
        WayBack::Failed(_) | WayBack::StillHeld | WayBack::NotYet | WayBack::NotKnown => {}
        other => d.note(false, &format!("the way back of turn {} to {back_to}: {other:?}", h.turn)),
    }
    d.changed();
}

// ── The turn's reporter ──────────────────────────────────────────────────────────────────────────

/// #1540: the word decided for the turn kept, and its printer opened by it, in one step that ends before
/// the turn's file is written: a slow disk never keeps the printer shut (`change_turn_at` saves after).
pub fn decide_and_open(t: &mut TurnState, bridge: &BridgeState, running: &str, refused: &str, no_installer: impl Fn(&HeldTurn) -> bool, now: i64) -> Next {
    let refused_before = t.refuses();
    let next = t.decide(running, refused, no_installer, now);
    // Row 88: a way back made alone did not take, and refuses no more (`TurnState::decide`).
    if refused_before && !t.refuses() {
        bridge.release_hold();
    }
    if let Next::Say(word) = &next {
        bridge.word_decided((word.step == update::WordStep::GiveBack).then(|| word.turn.clone()), t.refuses());
    }
    next
}

/// B56 (the protocol's section 6): what the shell does now for the turn it keeps, by its step, the
/// version it runs, and whether it KNOWS that no installer of the turn runs or can still start.
pub fn decide(d: &dyn Desk) -> Next {
    let (running, refused, now) = (d.running(), d.versions().1, d.now());
    change(d, |t| decide_and_open(t, d.bridge(), &running, &refused, |h| d.no_installer(h), now))
}

/// What every report says of a way back.
pub fn on_report(d: &dyn Desk, extras: &mut ReportExtras) {
    extras.way_back_to = d.offered().ok();
    extras.back_answer = change(d, |t| t.back_answer_to_say());
}

/// Row 92: is the answer to an administrator's ask due on a report, `secs` after the last that carried it?
pub fn answer_due(d: &dyn Desk, now: bool, secs: Option<u64>) -> bool {
    change(d, |t| t.back_answer_to_say().is_some()) && (now || update::say_due(secs))
}

/// The hub answered the report that carried `said`: its word, its verdict, its answer to an administrator.
pub fn heard(d: &dyn Desk, said: &ReportExtras, answer: &crate::enroll::SelfReported) {
    if let (Some(word), Some(ack)) = (&said.turn, &answer.turn) {
        heard_word(d, word, ack);
    }
    if let Some(sent) = &said.check {
        heard_check(d, sent, answer.check.as_deref());
    }
    if let (Some(sent), Some(id)) = (&said.back_answer, &answer.back) {
        let more = change(d, |t| {
            t.back_answer_heard(sent, id);
            t.back_answer_to_say().is_some_and(|next| next != *sent)
        });
        if more {
            // Another ask's: a report carries one.
            update::say_now();
        }
    }
}

/// B56: the hub's answer to the word a report carried. A word is forgotten only when the hub
/// acknowledges that very word; until then it is said again every 15 seconds. Its acknowledgement
/// lifts the shell's own refusal (the protocol's section 4) and, once the turn's last word is had,
/// lets the till ask for a turn again (section 6).
pub fn heard_word(d: &dyn Desk, word: &update::TurnWord, ack: &update::WordAck) {
    let running = d.running();
    let (heard, refuses) = change(d, |t| (t.word_heard(word, ack, &running), t.refuses()));
    match heard {
        update::Heard::Not => {
            d.note(true, &format!("the hub did not acknowledge {:?} of turn {}; it is said again", word.step, word.turn));
            return;
        }
        // #1471 item 3: both reports carried the word, and the first answer was had already.
        update::Heard::Already => {
            d.note(false, &format!("the hub has {:?} of turn {} again: already had, nothing more to do", word.step, word.turn));
            return;
        }
        update::Heard::Started | update::Heard::Failed | update::Heard::Done => {}
    }
    d.note(false, &format!("the hub has {:?} of turn {} (acted: {})", word.step, word.turn, ack.acted));
    word_over(d, word, heard, refuses);
}

/// The hub refused the report that carried `said`, for `why`. True: for its word, which it does not know (#1671: a
/// server that went back to a version from before it). That word is dropped, or no report would get through again.
pub fn refused(d: &dyn Desk, said: &ReportExtras, why: &str) -> bool {
    let Some(word) = said.turn.as_ref().filter(|_| why == crate::enroll::WORD_UNKNOWN) else { return false };
    let running = d.running();
    let (heard, refuses) = change(d, |t| (t.word_unknown(word, &running), t.refuses()));
    if heard != update::Heard::Already {
        d.note(true, &format!("the hub does not know the word {:?} of turn {}: it is dropped, and not said again", word.step, word.turn));
        word_over(d, word, heard, refuses);
    }
    true
}

/// What follows once the word is said no more.
fn word_over(d: &dyn Desk, word: &update::TurnWord, heard: update::Heard, refuses: bool) {
    if !refuses {
        d.bridge().release_hold();
    }
    if word.step == update::WordStep::GiveBack || heard == update::Heard::Done {
        d.bridge().gives_back(None);
    }
    if heard == update::Heard::Done {
        d.note(false, &format!("turn {} is over here; the till may ask for a turn again", word.turn));
        update::check_now(update::UpdateBy::Turn);
    } else {
        update::say_now();
    }
}

/// B57: the answer to a report that carried the verdict `sent` (`ack`: the id the hub stored).
fn heard_check(d: &dyn Desk, sent: &crate::check::UpdateCheck, ack: Option<&str>) {
    // Section 10: from the yes of a way back until that is over the hub acknowledges no verdict but `back`. It is
    // no hub from before the check for that: the verdict is said again, and nothing is counted.
    let goes_back = |h: &HeldTurn| h.step == HeldStep::GoingBack || h.asks_again();
    if ack.is_none() && change(d, |t| t.held.as_ref().is_some_and(goes_back)) {
        return;
    }
    let (mut had, mut passes) = (None, None);
    d.check(&mut |c| {
        had = c.heard(sent, ack);
        passes = c.passes_on_old_hub().filter(|_| had.is_none());
    });
    if let Some(had) = had {
        d.note(false, &format!("the hub has the check of {}: {:?}", had.version, had.outcome));
        // `printer_owed` and `held` have no word: the hub gave the turn back as it stored the verdict.
        if change(d, |t| t.check_heard(&had)) {
            d.note(false, "its turn is over here; the till may ask for a turn again");
            update::check_now(update::UpdateBy::Turn);
        }
        return;
    }
    // The contract's rule 5: a hub from before B57 takes `passed` with no word of the printer.
    let Some(of) = passes else { return };
    let running = d.running();
    let said = change(d, |t| {
        let due = t.held.as_ref().is_some_and(|h| h.turn == of && !h.ui && !h.check_failed);
        if due {
            t.proven(&running, false);
        }
        due
    });
    if said {
        d.note(false, &format!("the hub knows no check of an update; turn {of} passes with no word of the printer"));
        update::say_now();
    }
}

#[cfg(test)]
#[path = "back_desk_tests.rs"]
mod tests;
