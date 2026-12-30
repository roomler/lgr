//! A way back that is ASKED (FR-20.128, B57 step 3): a person at the till, an administrator on the Desktops
//! page, or the check of a version whose turn was given back, sends the till from the version it runs (`Y`)
//! to the one it keeps (`X`). The wire: `docs/architecture/the-turn-protocol.md`, "A way back that is asked".
//!
//! ⚠ Two things start X's installer here, and nothing else: the hub's yes to the second question, or, where the
//! server cannot give one, a person's second yes (`alone`, row 88). And never for an ask that is open no more
//! (`BackTill::stands`): looked at again after each answer, after the notice, and right before the installer.

use crate::update::{now_unix, same_version, Heard, HeldStep, HeldTurn, Question, TurnAnswer, TurnHub, TurnState, TurnTill, TurnWord, WordAck, WordStep, NO_ANSWER_ASK_SECS, SAY_AGAIN_SECS, TURN_NOT_KEPT};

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
    /// Since when every answer said only that the server cannot tell (`untold`): Unix seconds.
    #[serde(default)]
    pub untold_since: Option<i64>,
    /// The till's page was loaded again for it: the server had not heard that page.
    #[serde(default)]
    pub reloaded: bool,
    /// Alone, X's installer starts now: called off no more.
    #[serde(default)]
    pub going: bool,
}

impl AskedBack {
    pub fn new(id: &str, by: BackBy, from: &str, to: &str) -> Self {
        Self { id: id.into(), by, from: from.into(), to: to.into(), alone: false, after: None, waits: None, untold_since: None, reloaded: false, going: false }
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
    Withdrawn,
}

/// The last ask of an administrator, and whether the hub has its answer.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct KeptAnswer {
    pub said: BackAnswer,
    #[serde(default)]
    pub heard: bool,
}

/// No connection, a time-out, or a gateway with no server behind it (502, 503, 504).
pub const NO_ANSWER: &str = "no_answer";
/// The server answered as one from before this block: nobody orders a way back there.
pub const CANNOT_ORDER: &str = "cannot_order";
/// It answered, and nothing this shell can use: a 500, a word it cannot read.
pub const SERVER_ERROR: &str = "server_error";
/// It does not take this desktop's credential.
pub const REFUSED: &str = "credential_refused";
/// For `UNTOLD_SECS` it could not tell whether the till may go (`untold`).
pub const CANNOT_TELL: &str = "cannot_tell";
pub const BACK_BELOW_MIN: &str = "back_below_min";
/// What `verdict: back` says after a way back made alone.
pub const BACK_PERSON: &str = "back_person";
/// Nobody asks for it any more. As a reason of `back_not_made`: after the hub's yes.
pub const CALLED_OFF: &str = "called_off";
pub const INVALID_INSTALLER: &str = "kept_installer_invalid";
/// The installer ran and has ended, and the version it should have replaced still runs.
pub const INSTALLER_ENDED: &str = "installer_ended";
/// `sells`, by what it is made of: the cloud counts a till as selling while its window is open.
pub const WINDOW_OPEN: &str = "cloud_window_open";
pub const PAGE_UNHEARD: &str = "page_unheard";
pub const SELLS_UNTOLD: &str = "sells_unknown";
/// *Not now* on the notice of a way back nobody at the till asked for: as a busy till's install.
pub const NOT_NOW_SECS: u64 = crate::update::RETRY_AFTER_DEFER_SECS;
/// Section 8: a person may go alone once the server could not tell for so long.
pub const UNTOLD_SECS: i64 = 10 * 60;

/// So long the page of the LGR window has for its own question before "Close it all the same" is offered.
pub const PAGE_ANSWER_SECS: i64 = 5;

/// Section 9: why a question got no answer, by the code of what failed.
pub fn unanswered(e: &str) -> &'static str {
    match e {
        "server_unreachable" | "server_timeout" | "server_away" => NO_ANSWER,
        "not_registered" | "no_secure_storage" | "no_key" | "bad_key" | "bad_assertion" | "turn_refused" => REFUSED,
        e if e.starts_with("desktop_") => REFUSED,
        _ => SERVER_ERROR,
    }
}

/// What a `no` waits for. `sells` is said by what it is made of: first what a person can see and end.
pub fn wait_word(reason: &str, why: &[String]) -> String {
    if reason != "sells" {
        return reason.to_string();
    }
    let known = ["receipt_open", "sale_in_hand", "storno_in_hand", WINDOW_OPEN, PAGE_UNHEARD];
    known.into_iter().find(|k| why.iter().any(|w| w == k)).unwrap_or(SELLS_UNTOLD).to_string()
}

/// The server answered, and cannot tell whether the till may go: nobody at the till can end that.
fn untold(waits: &str) -> bool {
    matches!(waits, "home_elsewhere" | "server_on_trial" | PAGE_UNHEARD | SELLS_UNTOLD)
}

/// A wait of this till's own: it says nothing of the server.
fn own_wait(waits: &str) -> bool {
    matches!(waits, "command_runs" | "installer_runs" | "stopping" | "turn_kept" | TURN_NOT_KEPT)
}

impl AskedBack {
    /// Why a person may go alone now: no answer that orders it was had, or for ten minutes none that tells.
    pub fn alone_for(&self, now: i64) -> Option<&str> {
        let waits = self.waits.as_deref().filter(|_| self.by == BackBy::Person)?;
        if matches!(waits, NO_ANSWER | CANNOT_ORDER | SERVER_ERROR | REFUSED) {
            return Some(waits);
        }
        self.untold_since.is_some_and(|at| now - at >= UNTOLD_SECS).then_some(CANNOT_TELL)
    }
}

impl TurnState {
    /// The way back to make now: a person's first, then an administrator's, then a check's.
    pub fn back_due(&self, running: &str, now: i64) -> Option<AskedBack> {
        // ⚠ A second question with no answer is asked again first, whoever still asks (a restart too).
        let open = self.held.as_ref().filter(|h| h.asks_again()).and_then(|h| h.back_ask().cloned());
        let of = |by: BackBy| self.backs.iter().find(|b| b.by == by && same_version(&b.from, running));
        if let Some(open) = open {
            // ⚠ For the person where one waits: what comes of it is their answer, or none lets them go alone.
            let now_of = of(BackBy::Person).or_else(|| self.backs.iter().find(|b| b.id == open.id)).cloned().unwrap_or(open);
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

    /// The person's second yes. False: the server answered meanwhile, or nothing is asked. ⚠ The server is
    /// asked once more before it counts (`take_asked_back`).
    pub fn press_alone(&mut self, now: i64) -> bool {
        let b = self.backs.iter_mut().find(|b| b.alone_for(now).is_some());
        b.map(|b| b.alone = true).is_some()
    }

    /// The person called it off, at any moment until X's installer starts. ⚠ Not after a yes of a hub that does
    /// not know `back_not_made`: nothing would end it there.
    pub fn call_off(&mut self) -> bool {
        if !self.person_waits() || self.back_goes() {
            return false;
        }
        self.backs.retain(|b| b.by != BackBy::Person);
        self.unasked();
        true
    }

    /// Its way back can be stopped no more: its installer may run, or its yes cannot be answered with a no.
    fn back_goes(&self) -> bool {
        self.backs.iter().any(|b| b.going) || self.held.as_ref().is_some_and(|h| h.step == HeldStep::GoingBack && h.not_made.is_none() && (h.back_spawned || !h.not_made_ok))
    }

    /// Whether `id` is still asked for: open here, or a FAILED check stands behind the turn kept.
    pub fn stands(&self, id: &str) -> bool {
        self.backs.iter().any(|b| b.id == id) || self.held.as_ref().is_some_and(|h| h.check_failed)
    }

    /// `stands`, and not called off in this process where the disk did not take that.
    pub fn stands_here(&self, process: &Process, id: &str) -> bool {
        self.stands(id) && (!process.is_off(id) || self.held.as_ref().is_some_and(|h| h.check_failed))
    }

    /// `stands_here`, right before X's installer starts with no yes of the hub: from here it is not called off.
    pub fn starts_here(&mut self, process: &Process, id: &str) -> bool {
        let stands = self.stands_here(process, id);
        for b in self.backs.iter_mut().filter(|b| b.id == id && stands) {
            b.going = true;
        }
        stands
    }

    /// The way back of the turn kept had its yes, and nobody asks for it any more. ⚠ Only for a hub that knows
    /// `back_not_made`: for another its yes cannot be answered with a no.
    pub fn nobody_asks(&self) -> bool {
        let asked = self.held.as_ref().filter(|h| h.not_made_ok && h.alone.is_none() && !h.check_failed).and_then(HeldTurn::back_ask);
        asked.is_some_and(|a| !self.backs.iter().any(|b| b.id == a.id || b.by == BackBy::Person))
    }

    /// The till's own turn that a press brought to `failed`, with that press gone and no failed check: back at
    /// `started`, said to the hub by `give_back`, and its check goes on. ⚠ Not while its second question is
    /// open: its yes may stand, which `give_back` does not end.
    pub fn unasked(&mut self) {
        let Some(h) = self.held.as_ref().filter(|h| h.step == HeldStep::Failed && !h.confirm_sent) else { return };
        if h.pressed.as_ref().is_some_and(|p| !self.backs.iter().any(|b| b.id == p.id)) {
            self.press_given_back();
        }
    }

    fn press_given_back(&mut self) {
        let Some(h) = self.held.as_mut().filter(|h| h.step == HeldStep::Failed && h.pressed.is_some()) else { return };
        if h.check_failed || h.hub_ended || h.word.is_some() || h.not_made.is_some() {
            return;
        }
        h.step = HeldStep::Started;
        h.pressed = None;
        h.confirm_sent = false;
        h.way_back_after = None;
        h.word = Some(TurnWord::give_back(&h.turn));
        h.word_since = Some(now_unix());
    }

    /// The turn kept as it goes back for `b`, made of what is kept NOW: a verdict of its check may have landed since
    /// the question went out, and no older copy may undo it. True: the till's own turn, where a `no` ends nothing.
    pub fn go_in(&mut self, turn: &str, b: &AskedBack, confirm_sent: bool) -> bool {
        let own = self.held.take().filter(|h| h.turn == turn && h.step != HeldStep::Asked);
        let is_own = own.is_some();
        self.held = Some(match own {
            None => HeldTurn::asked_back(turn, b, confirm_sent, now_unix()),
            // At `failed`: by the press alone, unless its check failed: with the press gone it is at `started` again
            // (`unasked`). ⚠ Given again by the hub, so ended no more: a lost yes to it is asked for again.
            Some(h) => {
                let pressed = if h.check_failed { h.pressed.clone() } else { Some(b.clone()) };
                HeldTurn { step: HeldStep::Failed, word: None, word_since: None, back_to: Some(b.to.clone()), pressed, confirm_sent, hub_ended: false, not_made: None, ..h }
            }
        });
        is_own
    }

    /// A `no` to the second question of the till's own turn `turn`. `stale`: that turn is at `failed` there no more.
    /// ⚠ By a press alone it is at `started` again (*Release again*), or over: its check goes on, and its verdict is
    /// said. Nobody else would say it, and the next till would wait for it.
    pub fn second_refused(&mut self, turn: &str, stale: bool) {
        let Some(h) = self.held.as_mut().filter(|h| h.turn == turn) else { return };
        h.confirm_sent = false;
        if stale && h.pressed.is_some() && !h.check_failed && !h.check_over {
            h.step = HeldStep::Started;
            h.pressed = None;
            h.way_back_after = None;
        } else if stale {
            h.hub_ended = true;
        }
    }

    /// `TurnState::heard`, of a till that runs `running`. ⚠ A word that gives a way back's turn back, or says that it
    /// goes on, and changed nothing there (`acted: false`): the hub may stand at a sealed `going_back`, whose yes nobody
    /// heard, and refuse this till. So that way back is said not to be made, which ends that yes and nothing else.
    pub fn word_heard(&mut self, said: &TurnWord, ack: &WordAck, running: &str) -> Heard {
        let nothing_done = |h: &&mut HeldTurn| !ack.acted && said.acknowledged_by(ack) && h.word_now().as_ref() == Some(said) && same_version(running, &h.version);
        if let Some(h) = self.held.as_mut().filter(nothing_done) {
            match said.step {
                WordStep::GiveBack if (h.press_off() && !h.check_over) || h.asked_back.is_some() => {}
                WordStep::Started if h.pressed.is_some() => {}
                // No yes stood there: the check of the till's own turn goes on.
                WordStep::BackNotMade if h.step == HeldStep::Started && !h.hub_ended && !h.check_over => {
                    h.not_made = None;
                    return Heard::Started;
                }
                _ => return self.heard(said, ack),
            }
            h.not_made = Some(CALLED_OFF.to_string());
            h.word = None;
            h.word_since = None;
            return Heard::Started;
        }
        self.heard(said, ack)
    }

    /// #1671: the hub does not know the word `said`, a server that went back to a version from before it. It is said no
    /// more: over as if the hub had it and had nothing to do. ⚠ No other word is made from that, or it would go on.
    pub fn word_unknown(&mut self, said: &TurnWord, running: &str) -> Heard {
        let ack = WordAck { step: said.step, turn: said.turn.clone(), ack: true, acted: false };
        match said.step {
            WordStep::BackNotMade => self.word_heard(said, &ack, running),
            _ => self.heard(said, &ack),
        }
    }

    /// Section 7: the way back of `turn` was not made and will not be, `why`. The ask or the check it was for
    /// does not try again by itself: it would fail the same way. False: that turn is not kept.
    pub fn not_made(&mut self, turn: &str, why: &str) -> bool {
        let Some(h) = self.held.as_mut().filter(|h| h.turn == turn) else { return false };
        // A failure's code, without what the machine said after it.
        let why: String = why.split(':').next().unwrap_or_default().trim().chars().take(40).collect();
        h.step = HeldStep::GoingBack;
        h.not_made = Some(why.clone());
        h.alone = None;
        h.word = None;
        h.word_since = None;
        let ask = h.back_ask().cloned();
        let (check, version) = (h.check_failed || ask.as_ref().is_some_and(|a| a.by == BackBy::Check), h.version.clone());
        if why == CALLED_OFF {
            if let Some(a) = ask {
                self.back_over(&a.id);
            }
            return true;
        }
        self.end_backs(&why, check.then_some(version));
        true
    }

    /// Every way back asked ends for `why`; `check_of`: the version its failed check sends back no more.
    fn end_backs(&mut self, why: &str, check_of: Option<String>) {
        for b in std::mem::take(&mut self.backs) {
            match b.by {
                BackBy::Admin => self.admin_cannot(&b.id, why),
                BackBy::Check => self.stay_on = Some(b.from),
                BackBy::Person => {}
            }
        }
        if check_of.is_some() {
            self.stay_on = check_of;
        }
        self.back_failed = Some(why.to_string());
    }

    /// `back_not_due` to a failed check (section 8): its verdict is said once more, then asked again; a second
    /// one, and the till stays where it is until a person decides. True: say it again.
    pub fn check_not_due(&mut self, b: &AskedBack) -> bool {
        if self.not_due.as_deref() == Some(b.id.as_str()) {
            self.stay_on = Some(b.from.clone());
            return false;
        }
        self.not_due = Some(b.id.clone());
        true
    }

    /// What `id` waits for, and until when. ⚠ An answer of the server takes the yes to go alone back.
    pub fn back_answered(&mut self, id: &str, waits: &str, now: i64, secs: u64) {
        let Some(b) = self.backs.iter_mut().find(|b| b.id == id) else { return };
        b.after = Some(now + secs as i64);
        if own_wait(waits) {
            // ("alone" stands over the till's own waits)
            if !b.alone {
                b.waits = Some(waits.to_string());
            }
            return;
        }
        if untold(waits) {
            b.untold_since = Some(b.untold_since.filter(|at| *at <= now).unwrap_or(now));
        } else if !matches!(waits, NO_ANSWER | CANNOT_ORDER | SERVER_ERROR | REFUSED) {
            b.untold_since = None;
        }
        b.waits = Some(waits.to_string());
        b.alone = b.alone && b.alone_for(now).is_some();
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

    /// Section 8: the administrator withdrew the ask `id`: dropped, and answered. ⚠ Beside the answer to another
    /// ask, which may come with it: each is answered by its own id (section 10).
    pub fn admin_withdraws(&mut self, id: &str) {
        self.back_over(id);
        self.unasked();
        let said = BackAnswer { id: id.to_string(), answer: BackTaken::Withdrawn, reason: None };
        if let Some(k) = self.back_answer.as_mut().filter(|k| k.said.id == id) {
            // The same ask said again is answered so too, and not taken.
            *k = KeptAnswer { said, heard: true };
        }
        if !self.withdrawn.iter().any(|w| w == id) {
            self.withdrawn.push(id.to_string());
        }
    }

    /// An ask that was taken cannot be made: said so to the hub.
    pub fn admin_cannot(&mut self, id: &str, reason: &str) {
        self.back_over(id);
        let said = BackAnswer { id: id.to_string(), answer: BackTaken::Cannot, reason: Some(reason.chars().take(40).collect()) };
        self.back_answer = Some(KeptAnswer { said, heard: false });
    }

    pub fn back_answer_to_say(&self) -> Option<BackAnswer> {
        let withdrawn = self.withdrawn.first().map(|id| BackAnswer { id: id.clone(), answer: BackTaken::Withdrawn, reason: None });
        withdrawn.or_else(|| self.back_answer.as_ref().filter(|k| !k.heard).map(|k| k.said.clone()))
    }

    /// The hub has `sent`. ⚠ Only that very answer: `taken` acknowledged is not `cannot` acknowledged.
    pub fn back_answer_heard(&mut self, sent: &BackAnswer, id: &str) {
        if sent.id != id {
            return;
        }
        if sent.answer == BackTaken::Withdrawn {
            self.withdrawn.retain(|w| w != id);
        }
        if let Some(k) = self.back_answer.as_mut().filter(|k| k.said == *sent) {
            k.heard = true;
        }
    }

    /// At a start: a person's press ends with the shell it was made in, and every ask with the version it names.
    pub fn backs_at_start(&mut self, running: &str) {
        self.backs.retain(|b| b.by != BackBy::Person && same_version(&b.from, running));
        self.unasked();
    }
}

/// What came of one go.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Asked {
    /// Handed to X's installer.
    Gone,
    /// Asked again after `secs`; the till sells on.
    Waits { reason: String, secs: u64 },
    /// No order from the server, and why (`unanswered`, `CANNOT_ORDER`): a person may go alone.
    Nobody(&'static str),
    NotNow,
    /// X cannot be used. Nothing was taken.
    Cannot(String),
    /// The hub knows no such ask.
    NotDue,
    /// Nobody asks any more: called off, withdrawn, or a press that ended with its shell.
    Off,
    /// The hub's yes, and nothing was made of it: kept so, the till sells, and the hub is told.
    NotMade(String),
    /// The hub's yes, and the way back did not start: the hub refuses this till until somebody acts.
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
    /// Whether `b` is still asked for, now (`TurnState::stands`).
    fn stands(&self, b: &AskedBack) -> bool;
    /// The same, right before X's installer starts alone: from here it cannot be called off.
    fn starts(&self, b: &AskedBack) -> bool;
    /// `TurnState::go_in`, on disk or an error.
    fn go_in(&self, turn: &str, b: &AskedBack, confirm_sent: bool) -> Result<bool, String>;
    /// `TurnState::second_refused`.
    fn second_refused(&self, turn: &str, stale: bool);
    /// The hub answered a word said here.
    fn heard(&self, said: &TurnWord, ack: &WordAck);
}

/// The word that ends a way back goes before a new question: the credential's own time, then 10 seconds.
const WORD_SECS: u64 = 50;

/// One go at the way back `b`: the first question, the notice, the second question, the built wait, X's
/// installer. Never waits for a server longer than its questions do.
pub fn take_asked_back(hub: &dyn TurnHub, till: &dyn BackTill, b: &AskedBack) -> Asked {
    let mut held = till.held();
    // Its second question went out and had no answer: that one first, with no notice again, whoever still asks
    // and whatever became of X: a yes may stand on the hub, and nothing else ends it.
    if let Some(h) = held.as_ref().filter(|h| h.asks_again()) {
        return second(hub, till, b, &h.turn, h.pressed.is_some());
    }
    if !till.stands(b) {
        return Asked::Off;
    }
    if !till.can_go_back(&b.to) {
        // ⚠ Before any question, so no turn, no refusal and no notice for a way back that cannot be made.
        return Asked::Cannot(INVALID_INSTALLER.into());
    }
    if let Some(word) = held.as_ref().and_then(HeldTurn::owes_back_off) {
        match hub.say(&word, std::time::Duration::from_secs(WORD_SECS)) {
            Ok(Some(ack)) if word.acknowledged_by(&ack) => till.heard(&word, &ack),
            Ok(_) => return waits("turn_kept", SAY_AGAIN_SECS),
            Err(e) => return nobody(till, b, unanswered(&e)),
        }
        held = till.held();
    }
    let turn = match hub.ask(&Question::back(&till.runs(), b.word(), till.window())) {
        Ok(TurnAnswer::Yes { turn, .. }) => turn,
        // Said by a server from before this block alone: a yes of it would be an install's.
        Ok(TurnAnswer::NoTurn) => return nobody(till, b, CANNOT_ORDER),
        Ok(TurnAnswer::No { reason, .. }) if reason == "runs_version" || reason == "not_offered" => return nobody(till, b, CANNOT_ORDER),
        Ok(TurnAnswer::No { reason, .. }) if reason == "back_not_due" => return Asked::NotDue,
        Ok(TurnAnswer::No { reason, .. }) if reason == BACK_BELOW_MIN => return Asked::Cannot(BACK_BELOW_MIN.into()),
        Ok(TurnAnswer::No { reason, retry_after_secs, why }) => return refused(till, b, &wait_word(&reason, &why), retry_after_secs),
        Ok(TurnAnswer::OwnTurn { turn, version, step, legacy, back_to }) => {
            if held.is_none() {
                let _ = till.keep_turn(HeldTurn::own_turn(&turn, &version, step, legacy, back_to, now_unix()));
            }
            // A server of this block says yes to these: one from before cannot order it.
            if !legacy && same_version(&version, &b.from) && matches!(step, HeldStep::Started | HeldStep::Failed) {
                return nobody(till, b, CANNOT_ORDER);
            }
            if step == HeldStep::GoingBack && !legacy && same_version(&version, &b.from) {
                if let Some(h) = held.as_ref().filter(|h| h.turn == turn) {
                    return yes_unheard(hub, till, b, h);
                }
            }
            return waits("own_turn", SAY_AGAIN_SECS);
        }
        Ok(TurnAnswer::TurnEnded { turn, version, retry_after_secs }) => return ended(till, held.as_ref(), &turn, &version, retry_after_secs),
        Err(e) => return nobody(till, b, unanswered(&e)),
    };
    // ⚠ On disk before the notice: its word, if nobody asks any more, is `give_back`.
    let Ok(own) = till.go_in(&turn, b, false) else { return waits(TURN_NOT_KEPT, NO_ANSWER_ASK_SECS) };
    if !till.stands(b) {
        return Asked::Off;
    }
    if !till.notice(&b.to) {
        // (after a failed check it is asked again by itself: not before this)
        if own {
            till.way_back_later(&turn, NOT_NOW_SECS);
        }
        return Asked::NotNow;
    }
    if !till.stands(b) {
        return Asked::Off;
    }
    // Section 8: X is proven before the second question, never after its yes.
    if !till.can_go_back(&b.to) {
        return Asked::Cannot(INVALID_INSTALLER.into());
    }
    // ⚠ On disk before the question, or a yes lost with a restart leaves the hub refusing this till.
    let Ok(own) = till.go_in(&turn, b, true) else { return waits(TURN_NOT_KEPT, NO_ANSWER_ASK_SECS) };
    second(hub, till, b, &turn, own)
}

/// The hub has the turn kept, `h`, at `going_back`, and this till never heard that yes: its second question
/// again at once (a sealed yes asked again is answered `yes`), with no notice again.
/// ⚠ Not where the till had the yes itself: that one goes on by its own step, and its installer may run.
fn yes_unheard(hub: &dyn TurnHub, till: &dyn BackTill, b: &AskedBack, h: &HeldTurn) -> Asked {
    let own = matches!(h.step, HeldStep::Started | HeldStep::Failed);
    if h.legacy || !(own || (h.step == HeldStep::Asked && h.asked_back.is_some())) {
        return waits("own_turn", SAY_AGAIN_SECS);
    }
    // ⚠ Looked for by name too, as for a turn the hub told: no second installer beside one.
    if !till.no_installer(&HeldTurn::own_turn(&h.turn, &b.from, HeldStep::GoingBack, false, Some(b.to.clone()), now_unix())) {
        return waits("installer_runs", 1);
    }
    let Ok(own) = till.go_in(&h.turn, b, true) else { return waits(TURN_NOT_KEPT, NO_ANSWER_ASK_SECS) };
    second(hub, till, b, &h.turn, own)
}

/// No order from the server, for `why`: a person who said yes to going without it goes.
fn nobody(till: &dyn BackTill, b: &AskedBack, why: &'static str) -> Asked {
    if b.alone && b.by == BackBy::Person {
        return go_alone(till, b);
    }
    Asked::Nobody(why)
}

/// A `no` that waits. ⚠ It takes a yes to go alone back, but where that yes was to this very answer: that the
/// server cannot tell (section 8).
fn refused(till: &dyn BackTill, b: &AskedBack, reason: &str, secs: u64) -> Asked {
    if b.alone && b.by == BackBy::Person && b.untold_since.is_some() && untold(reason) {
        return go_alone(till, b);
    }
    waits(reason, secs)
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
    let not_made = loop {
        // ⚠ Nothing is refused for the question (#1540).
        match hub.confirm(&Question::confirm(&b.from, turn, till.window())) {
            Ok(TurnAnswer::Yes { turn: named, not_made }) if named == turn => break not_made,
            Ok(TurnAnswer::TurnEnded { turn: of, version, retry_after_secs }) => return ended(till, till.held().as_ref(), &of, &version, retry_after_secs),
            // Its seal may have landed: the same question at once.
            Ok(TurnAnswer::No { ref reason, retry_after_secs: 0, .. }) if reason == "busy" => {
                if !again {
                    return waits("busy", 0);
                }
                again = false;
            }
            Ok(TurnAnswer::No { reason, retry_after_secs, why }) => {
                match own {
                    // Its own turn stays at `failed`, its question answered, or goes on with its check.
                    true => till.second_refused(turn, reason == "stale"),
                    // It ended the turn: from the first question again.
                    false => till.forget_asked(),
                }
                return refused(till, b, &wait_word(&reason, &why), if reason == "stale" { 0 } else { retry_after_secs });
            }
            Ok(_) => return nobody(till, b, SERVER_ERROR),
            Err(e) => return nobody(till, b, unanswered(&e)),
        }
    };
    // The yes: kept before it starts, and never given back. ⚠ Looked at again until X's installer starts.
    let valid = till.can_go_back(&b.to);
    let off = || match (till.stands(b), valid) {
        (false, _) => Some(CALLED_OFF.to_string()),
        (true, false) => Some(INVALID_INSTALLER.to_string()),
        _ => None,
    };
    use crate::update::WayBack;
    match crate::update::go_back_under_yes(till, turn, own, &b.to, not_made, &off) {
        WayBack::Gone => Asked::Gone,
        WayBack::Later => waits("stopping", 0),
        WayBack::NotMade(e) if e == CALLED_OFF => Asked::Off,
        WayBack::NotMade(e) => Asked::NotMade(e),
        WayBack::NotKept(e) | WayBack::Failed(e) => Asked::Stuck(e),
        other => Asked::Stuck(format!("{other:?}")),
    }
}

/// Row 88: no order from the server, asked just now, and a person's second yes. The built wait first; the turn
/// kept, if one is, says `verdict: back` under X.
fn go_alone(till: &dyn BackTill, b: &AskedBack) -> Asked {
    let held = till.held();
    if !till.can_go_back(&b.to) {
        return Asked::Cannot(INVALID_INSTALLER.into());
    }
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
    if !till.starts(b) {
        open();
        return Asked::Off;
    }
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

/// What the shell does beside the state, after a go.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Then {
    /// The server never heard the till's page: load it again, once for each ask.
    pub reload: bool,
    /// Say the verdict of the failed check once more.
    pub say_check: bool,
}

/// What a go did to the asks kept.
pub fn settle(t: &mut TurnState, b: &AskedBack, out: &Asked, now: i64) -> Then {
    let mut then = Then::default();
    match out {
        Asked::Gone => {}
        Asked::Waits { reason, .. } if reason == PAGE_UNHEARD && t.backs.iter().any(|x| x.id == b.id && !x.reloaded) => {
            t.back_answered(&b.id, reason, now, SAY_AGAIN_SECS);
            for x in t.backs.iter_mut().filter(|x| x.id == b.id) {
                x.reloaded = true;
                x.untold_since = None;
            }
            then.reload = true;
        }
        Asked::Waits { reason, secs } => t.back_answered(&b.id, reason, now, *secs),
        Asked::Nobody(why) => t.back_answered(&b.id, why, now, if *why == NO_ANSWER { NO_ANSWER_ASK_SECS } else { crate::update::ASK_AGAIN_SECS }),
        // A person's own *Not now* calls the press off; nobody else's ask ends by it.
        Asked::NotNow => {
            if b.by == BackBy::Person {
                t.back_over(&b.id);
            }
            for x in &mut t.backs {
                x.waits = Some("not_now".into());
                x.after = Some(now + NOT_NOW_SECS as i64);
            }
            t.press_given_back();
        }
        Asked::NotDue => {
            t.back_over(&b.id);
            then.say_check = b.by == BackBy::Check && t.check_not_due(b);
        }
        Asked::Off => t.back_over(&b.id),
        // Kept with the turn, in the write that ended its refusal (`TurnState::not_made`).
        Asked::NotMade(_) => {}
        Asked::Cannot(reason) if b.by == BackBy::Check => t.back_answered(&b.id, reason, now, crate::update::ASK_AGAIN_SECS),
        Asked::Cannot(reason) | Asked::Stuck(reason) | Asked::Failed(reason) => match b.by {
            BackBy::Admin => t.admin_cannot(&b.id, reason),
            _ => {
                t.back_over(&b.id);
                t.back_failed = Some(reason.clone());
            }
        },
    }
    t.unasked();
    then
}

/// What this run of the shell knows beside the disk. ⚠ A disk that takes nothing must not undo it.
#[derive(Debug, Default)]
pub struct Process {
    /// The turn whose way back had its yes and could not run.
    stuck: std::sync::Mutex<Option<Stuck>>,
    /// An ask called off, whatever the disk says.
    off: std::sync::Mutex<Option<String>>,
    /// Why the last press was not taken at all.
    failed: std::sync::Mutex<Option<String>>,
    /// The ask the till's page was loaded again for.
    reloaded: std::sync::Mutex<Option<String>>,
    /// Since when the LGR window is asked to close, until it is closed or its person stays: Unix seconds.
    window_asked: std::sync::Mutex<Option<i64>>,
    /// A way back that is asked is in hand (its questions, its notice): no install asks for a turn beside it.
    in_hand: std::sync::atomic::AtomicBool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stuck {
    pub turn: String,
    pub why: String,
    /// The hub knows `back_not_made`.
    pub not_made: bool,
}

fn lock<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Process {
    pub const fn new() -> Self {
        use std::sync::Mutex;
        Self { stuck: Mutex::new(None), off: Mutex::new(None), failed: Mutex::new(None), reloaded: Mutex::new(None), window_asked: Mutex::new(None), in_hand: std::sync::atomic::AtomicBool::new(false) }
    }
    pub fn stuck(&self) -> Option<Stuck> {
        lock(&self.stuck).clone()
    }
    pub fn set_stuck(&self, s: Option<Stuck>) {
        *lock(&self.stuck) = s;
    }
    pub fn is_stuck(&self, turn: &str) -> bool {
        self.stuck().is_some_and(|s| s.turn == turn)
    }
    pub fn call_off(&self, id: &str) {
        *lock(&self.off) = Some(id.to_string());
    }
    pub fn is_off(&self, id: &str) -> bool {
        lock(&self.off).as_deref() == Some(id)
    }
    /// Once for each ask, whatever the disk says.
    pub fn first_reload(&self, id: &str) -> bool {
        lock(&self.reloaded).replace(id.to_string()).as_deref() != Some(id)
    }
    pub fn failed(&self) -> Option<String> {
        lock(&self.failed).clone()
    }
    pub fn set_failed(&self, why: Option<&str>) {
        *lock(&self.failed) = why.map(str::to_string);
    }
    pub fn window_asked(&self) -> Option<i64> {
        *lock(&self.window_asked)
    }
    pub fn set_window_asked(&self, at: Option<i64>) {
        *lock(&self.window_asked) = at;
    }
    /// `asking`, or `no_answer`: its page may be unable to ask, and closing it all the same is the person's to say.
    pub fn window_says(&self, now: i64) -> Option<&'static str> {
        self.window_asked().map(|at| if (0..PAGE_ANSWER_SECS).contains(&(now - at)) { "asking" } else { "no_answer" })
    }
    pub fn in_hand(&self) -> bool {
        self.in_hand.load(std::sync::atomic::Ordering::SeqCst)
    }
    /// In hand while the answer lives, a panic's unwinding included.
    pub fn take(&self) -> InHand<'_> {
        self.in_hand.store(true, std::sync::atomic::Ordering::SeqCst);
        InHand(self)
    }
}

pub struct InHand<'a>(&'a Process);

impl Drop for InHand<'_> {
    fn drop(&mut self) {
        self.0.in_hand.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

/// This process's own.
pub static HERE: Process = Process::new();

/// Section 7: why the way back of the turn kept was not made, once that is certain: its yes was had and its
/// installer never began in this run, or one was about to start, none runs, and Y still does. ⚠ Only for a hub
/// that knows the word: else as built, an administrator ends the turn. Two holes are left open, both unlikely: an
/// installer's grandchild still at work once both its parents ended, and a child of one whose process id was not kept.
pub fn not_made_due(h: &HeldTurn, running: &str, stuck: Option<&Stuck>, no_installer: impl Fn(&HeldTurn) -> bool) -> Option<String> {
    if h.not_made.is_some() || h.hub_ended || h.word.is_some() || h.alone.is_some() || !same_version(running, &h.version) {
        return None;
    }
    if let Some(s) = stuck.filter(|s| s.turn == h.turn) {
        return s.not_made.then(|| s.why.clone());
    }
    (h.step == HeldStep::GoingBack && h.not_made_ok && h.back_spawned && no_installer(h)).then(|| INSTALLER_ENDED.to_string())
}

/// `TurnState::not_made` in the file at `path`, and only once it is there the printer opens (`TurnTill::not_made`).
pub fn not_made_at(path: &std::path::Path, bridge: &crate::bridge::BridgeState, process: &Process, turn: &str, why: &str) -> Result<(), String> {
    let ((found, refuses), saved) = crate::update::change_turn_at(path, |t| (t.not_made(turn, why), t.refuses()));
    if !found {
        return Err(TURN_NOT_KEPT.into());
    }
    saved?;
    if !refuses {
        bridge.release_hold();
    }
    process.set_stuck(None);
    crate::update::say_now();
    Ok(())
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
    if invalid(&x) {
        return Err("kept_installer_invalid".into());
    }
    Ok(x)
}

/// `offered` on this machine, by the files in `dir`.
pub fn offered_in(dir: &std::path::Path, running: &str) -> Result<String, String> {
    let tail = crate::install::rollback_tail().ok_or("no_rollback_kept")?;
    let state = crate::update::read_state(&crate::update::state_path(dir));
    #[cfg(windows)]
    if let Some(kept) = crate::beside::here() {
        let x = crate::beside::offered(&state, running, crate::rollback::file_version(&kept).as_deref()).ok_or("no_rollback_kept")?;
        return if invalid(&x) { Err("kept_installer_invalid".into()) } else { Ok(x) };
    }
    offered(&crate::rollback::Kept::new(dir.to_path_buf(), tail), &state, running, crate::update::detect_install_kind_here().may_self_install())
}

/// The kept version whose installer failed its proof in this process: offered no more.
static INVALID: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn invalid(version: &str) -> bool {
    INVALID.lock().unwrap_or_else(|p| p.into_inner()).as_deref() == Some(version)
}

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
    /// `none`, `offered`, `asking`, `waits`, `alone`, `going`, `stuck`, `ordered`, `failed`.
    pub state: &'static str,
    pub reason: Option<String>,
    pub may_call_off: bool,
    /// Why the last press came to nothing.
    pub failed: Option<String>,
    /// The LGR window was asked to close (`Process::window_says`).
    pub window: Option<&'static str>,
    /// The page for a server it cannot reach asked for the question.
    pub ask: bool,
}

pub fn view(t: &TurnState, process: &Process, running: &str, offered: Option<String>, ask: bool, now: i64) -> BackView {
    let open = |b: &&AskedBack| !process.is_off(&b.id);
    let person = t.backs.iter().filter(open).find(|b| b.by == BackBy::Person);
    let admin = t.backs.iter().filter(open).find(|b| b.by == BackBy::Admin);
    let held = t.held.as_ref().filter(|h| h.step == HeldStep::GoingBack && h.not_made.is_none());
    let stuck = process.stuck().filter(|s| t.held.as_ref().is_some_and(|h| h.turn == s.turn));
    let failed = process.failed().or_else(|| t.back_failed.clone());
    // ⚠ A till that refuses says so first, whoever pressed beside it.
    let (state, reason) = match (stuck, held, person, admin) {
        (Some(s), ..) => ("stuck", Some(s.why)),
        (_, Some(h), ..) if h.way_back_stuck => ("stuck", None),
        (_, Some(_), ..) => ("going", None),
        (_, _, Some(b), _) if b.alone => ("going", None),
        (_, _, Some(b), _) => match b.alone_for(now) {
            Some(why) => ("alone", Some(why.to_string())),
            None => (if b.waits.is_some() { "waits" } else { "asking" }, b.waits.clone()),
        },
        (_, _, _, Some(b)) => ("ordered", b.waits.clone()),
        // A question of a press that ended with its shell: its yes may stand, and the hub refuse this till.
        _ if t.held.as_ref().is_some_and(HeldTurn::asks_again) => ("asking", None),
        _ if offered.is_some() => ("offered", None),
        _ => (if failed.is_some() { "failed" } else { "none" }, None),
    };
    let to = person.or(admin).map(|b| b.to.clone()).or_else(|| held.and_then(|h| h.back_to.clone())).or(offered);
    let may_call_off = person.is_some() && !t.back_goes();
    BackView { from: running.to_string(), to, state, reason, may_call_off, failed, window: process.window_says(now), ask }
}

#[cfg(test)]
#[path = "way_back_tests.rs"]
mod tests;
