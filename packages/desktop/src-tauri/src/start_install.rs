//! FR-20.131 (B58, #1289): a version that is fetched and waits installs at the shell's start, before the
//! till's window and before any fiscal bridge opens.
//!
//! Every decision is here, on `Till` and `Hub`, so the whole start is tested on doubles; `main.rs` only
//! opens the till once `run` is over. The order: is there anything to install (`due`), is it what it was
//! signed as (`Till::prove`), the hub's turn within `ASK`, the notice, `installing` acknowledged within
//! `ACK`, then the installer. At every other end the till opens, and a turn it was given is given back.
//!
//! ⚠ No second question, and no refusal of a command: no bridge is open, so nothing prints here.
//! ⚠ One attempt per version (`TurnState::start_tried`, on disk before the installer): a till whose
//! installer does not take, however often it starts, is left to the update loop, which counts and gives up.

use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use crate::update::{self, HeldTurn, InstallRequest, Question, TurnAnswer, TurnState, TurnWord, UpdateState, WordAck};

/// The longest a start waits for each step. The proof is the machine's own (its hash and Windows' own
/// signature check) and asks no server; a server that is away costs `ask`, a slow one `ask` + `ack`.
#[derive(Debug, Clone, Copy)]
pub struct Waits {
    pub prove: Duration,
    pub ask: Duration,
    pub ack: Duration,
}

pub const WAITS: Waits = Waits { prove: Duration::from_secs(10), ask: Duration::from_secs(2), ack: Duration::from_secs(2) };

/// What the start knows before it asks anybody.
pub struct Facts<'a> {
    pub running: &'a str,
    pub registered: bool,
    /// This build installs by itself and has a way back: the per-user Windows build alone.
    pub can_here: bool,
    pub auto_update: bool,
    pub state: &'a UpdateState,
    pub turn: &'a TurnState,
    pub request: Option<&'a InstallRequest>,
    /// The versions of the kept installers: the one fetched, and the way back.
    pub candidate: Option<&'a str>,
    pub last_good: Option<&'a str>,
    pub now: i64,
}

/// The version to install at this start, or why none is.
pub fn due(f: &Facts) -> Result<String, &'static str> {
    if !f.can_here || !f.registered {
        return Err("not_here");
    }
    let v = f.candidate.filter(|v| update::is_upgrade(f.running, v)).ok_or("nothing_fetched")?;
    // A turn kept has its word to say first, whatever its step: no new one is asked (section 6).
    if f.turn.held.is_some() {
        return Err("turn_kept");
    }
    // A person's, an administrator's or a failed check's, none of them made yet.
    if !f.turn.backs.is_empty() {
        return Err("way_back_asked");
    }
    // ⚠ Proven, by its own last start: a version on trial has its check to pass, and its way back.
    if f.state.on_trial(f.running) || !update::same_version(&f.state.last_known_good, f.running) {
        return Err("not_proven");
    }
    if f.state.refuses(v) {
        return Err(update::REFUSED_AFTER_CRASH_LOOP);
    }
    if tried(f.turn, v) {
        return Err("tried_at_a_start");
    }
    if !f.last_good.is_some_and(|k| update::same_version(k, f.running)) {
        return Err("no_way_back");
    }
    let asked = f.request.filter(|r| update::same_version(&r.version, v));
    if asked.is_some_and(InstallRequest::did_not_take) {
        return Err("did_not_take");
    }
    // Whose word it is: the switch's, or a person's press that still counts.
    if !f.auto_update && !asked.is_some_and(|r| r.of_a_person(f.now)) {
        return Err("automatic_updates_off");
    }
    Ok(v.to_string())
}

/// Whether a start has handed `version` to its installer already.
pub fn tried(t: &TurnState, version: &str) -> bool {
    t.start_tried.as_deref().is_some_and(|v| update::same_version(v, version))
}

/// What a till says of itself with every ask that is not made at a start (`startInstall`): it takes the
/// version at its next one. ⚠ Only where it will: the cloud then gives it no other moment.
pub fn installs_at_start(can_here: bool, way_back: bool, t: &TurnState, version: &str) -> bool {
    can_here && way_back && !tried(t, version)
}

/// Whether `version`, promised to a till in use, is fetched now. `failed`: the last fetch that failed, and when.
/// ⚠ Never while the running version is on trial: the installer kept as fetched is its own until it is proven.
pub fn fetches(version: &str, running: &str, kept: Option<&str>, state: &UpdateState, failed: Option<&(String, i64)>, now: i64) -> bool {
    let waits = failed.is_some_and(|(v, at)| v == version && (0..update::RETRY_AFTER_FAILURE_SECS).contains(&(now - at)));
    let have = kept.is_some_and(|k| update::same_version(k, version));
    !have && !waits && !state.on_trial(running) && !state.refuses(version) && update::is_upgrade(running, version)
}

/// The hub at a start. Each call is made on a thread of its own and may outlive its wait.
pub trait Hub: Send + Sync {
    fn ask(&self, q: &Question) -> Result<TurnAnswer, String>;
    fn installing(&self, word: &TurnWord) -> Result<Option<WordAck>, String>;
}

/// The till at a start.
pub trait Till: Send + Sync {
    fn runs(&self) -> String;
    /// The installer of `version` is what it was signed as, and so is the way back. ⚠ From here until the
    /// installer has started nothing can replace that file.
    fn prove(&self, version: &str) -> Result<(), String>;
    /// `held` on disk, or `Err`.
    fn keep(&self, held: HeldTurn) -> Result<(), String>;
    fn notice(&self, version: &str);
    /// Why the till must not install after all: it is told to stop, or asked to go back.
    fn called_off(&self) -> Option<&'static str>;
    /// `installing` was acknowledged: that step and the attempt on disk, in one write, or `Err`.
    fn begins(&self, turn: &str, version: &str) -> Result<(), String>;
    /// Start the installer. On a real till a success never returns.
    fn install(&self, turn: &str, version: &str) -> Result<(), String>;
    /// It could not be started: none runs, and none can.
    fn not_started(&self, turn: &str);
    fn log(&self, msg: &str);
}

/// What a start came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum End {
    Installing,
    /// Put off, and why: the till opens.
    Opens(String),
}

/// `f`'s answer within `wait`. One that comes later goes to `late`. ⚠ A rendezvous: an answer is had here or
/// is late, never neither.
pub fn within<T: Send + 'static>(wait: Duration, f: impl FnOnce() -> T + Send + 'static, late: impl FnOnce(T) + Send + 'static) -> Option<T> {
    let (tx, rx) = mpsc::sync_channel::<T>(0);
    std::thread::spawn(move || {
        if let Err(mpsc::SendError(t)) = tx.send(f()) {
            late(t);
        }
    });
    rx.recv_timeout(wait).ok()
}

/// The install of `version` at this start.
pub fn run(hub: Arc<dyn Hub>, till: Arc<dyn Till>, waits: Waits, version: &str) -> End {
    let opens = |why: &str| End::Opens(why.to_string());
    let proof = {
        let (t, v) = (till.clone(), version.to_string());
        within(waits.prove, move || t.prove(&v), |_| {})
    };
    match proof {
        Some(Ok(())) => {}
        Some(Err(e)) => return End::Opens(format!("not_proven_here: {e}")),
        None => return opens("proof_took_too_long"),
    }
    let answer = {
        let (h, q) = (hub.clone(), Question::at_start(version, &till.runs(), crate::presence::window_word()));
        let (t, v) = (till.clone(), version.to_string());
        // ⚠ A yes that comes late is kept, so that its word (`give_back`) is said: the till has opened.
        within(waits.ask, move || h.ask(&q), move |late| {
            if let Ok(TurnAnswer::Yes { turn, .. }) = late {
                let _ = t.keep(HeldTurn::asked(&turn, &v, update::now_unix()));
                t.log(&format!("the hub's yes ({turn}) came after the till had opened: it is given back"));
            }
        })
    };
    let turn = match answer {
        None => return opens("no_answer"),
        Some(Err(e)) => return End::Opens(format!("no_answer: {e}")),
        Some(Ok(TurnAnswer::Yes { turn, .. })) => turn,
        Some(Ok(TurnAnswer::No { reason, .. })) => return End::Opens(reason),
        // A hub from before the turn, or one that gives none here: as built, once the till runs and is free.
        Some(Ok(TurnAnswer::NoTurn)) => return opens("no_turn"),
        Some(Ok(TurnAnswer::OwnTurn { turn, version: of, step, legacy, back_to })) => {
            let _ = till.keep(HeldTurn::own_turn(&turn, &of, step, legacy, back_to, update::now_unix()));
            return opens("own_turn");
        }
        Some(Ok(TurnAnswer::TurnEnded { turn, version: of, .. })) => {
            let _ = till.keep(HeldTurn::ended_unknown(&turn, &of, update::now_unix()));
            return opens("turn_ended");
        }
    };
    // ⚠ On disk before anything is said under it: cut off anywhere from here, its word is `give_back`. Not on
    // disk: nothing is said, and the hub takes the turn back after its 2 minutes.
    if let Err(e) = till.keep(HeldTurn::asked(&turn, version, update::now_unix())) {
        return End::Opens(format!("{}: {e}", update::TURN_NOT_KEPT));
    }
    if let Some(why) = till.called_off() {
        return opens(why);
    }
    till.notice(version);
    let word = TurnWord::installing(&turn, version);
    let acked = {
        let (h, w) = (hub.clone(), word.clone());
        within(waits.ack, move || h.installing(&w), |_| {})
    };
    if !matches!(acked, Some(Ok(Some(ack))) if word.acknowledged_by(&ack)) {
        return opens("installing_not_acknowledged");
    }
    if let Some(why) = till.called_off() {
        return opens(why);
    }
    if let Err(e) = till.begins(&turn, version) {
        return End::Opens(format!("{}: {e}", update::TURN_NOT_KEPT));
    }
    match till.install(&turn, version) {
        Ok(()) => End::Installing,
        Err(e) => {
            till.not_started(&turn);
            End::Opens(e)
        }
    }
}

/// `installing` is acknowledged, and `version` is handed to its installer by this start: both on disk in one
/// write, before it starts.
pub fn begins_at(path: &std::path::Path, turn: &str, version: &str, now: i64, uptime: Option<i64>) -> Result<(), String> {
    let (kept, saved) = update::change_turn_at(path, |t| {
        let Some(h) = t.held.as_mut().filter(|h| h.turn == turn) else { return false };
        h.step = update::HeldStep::Installing;
        h.since = now;
        h.uptime = uptime;
        t.start_tried = Some(version.to_string());
        true
    });
    if !kept {
        return Err(format!("turn {turn} is not kept"));
    }
    saved
}

/// The till is not open yet: what a person or a pairing asks for meanwhile waits for the end of the start.
#[derive(Default)]
pub struct Gate(Mutex<Shut>);

#[derive(Default)]
struct Shut {
    shut: bool,
    window_asked: bool,
}

pub static GATE: Gate = Gate(Mutex::new(Shut { shut: false, window_asked: false }));

impl Gate {
    pub fn shut(&self) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = Shut { shut: true, window_asked: false };
    }

    /// Whether the till is not open yet.
    pub fn is_shut(&self) -> bool {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).shut
    }

    /// Somebody opens the till's window: true when it waits for the end of the start, which opens it then.
    pub fn window_waits(&self) -> bool {
        let mut s = self.0.lock().unwrap_or_else(|p| p.into_inner());
        s.window_asked |= s.shut;
        s.shut
    }

    /// The till opens. Whether its window was asked for meanwhile.
    pub fn open(&self) -> bool {
        std::mem::take(&mut *self.0.lock().unwrap_or_else(|p| p.into_inner())).window_asked
    }
}

/// The version to install at this start on this machine, or why none is.
pub fn due_here(app: &tauri::AppHandle, registered: bool) -> Result<String, &'static str> {
    use crate::rollback::{Kept, Role};
    if !crate::install::can_install_at_start() {
        return Err("not_here");
    }
    let (Some(tail), Ok(dir)) = (crate::install::rollback_tail(), crate::paths::local_dir(app)) else { return Err("not_here") };
    let kept = Kept::new(dir.clone(), tail);
    let version = |role| kept.find(role).map(|k| k.version);
    let (candidate, last_good) = (version(Role::Candidate), version(Role::LastGood));
    let request = update::request_file(app).ok().and_then(|f| update::load_request(&f));
    due(&Facts {
        running: &app.package_info().version.to_string(),
        registered,
        can_here: true,
        auto_update: crate::settings::load(app).auto_update,
        state: &update::load_state(app),
        turn: &update::read_turn(&update::turn_path(&dir)),
        request: request.as_ref(),
        candidate: candidate.as_deref(),
        last_good: last_good.as_deref(),
        now: update::now_unix(),
    })
}

/// Install `version` at this start, on a thread of its own, and `open` the till however it ends but by the
/// installer. ⚠ `open` runs after a panic too: a till that does not open is worse than one not updated.
pub fn begin(app: &tauri::AppHandle, version: String, opens_window: bool, open: impl FnOnce() + Send + 'static) {
    use tauri::{Emitter, Manager};
    GATE.shut();
    // The hub is told in the question itself that this till's window is closed, whatever it last heard.
    crate::presence::set_window(false);
    let app = app.clone();
    std::thread::spawn(move || {
        let began = std::time::Instant::now();
        let log = |bad: bool, m: String| {
            let l = &app.state::<crate::AppState>().logger;
            if bad { l.error(&m) } else { l.info(&m) }
        };
        log(false, format!("update at the start: {version} is fetched and waits; the till opens after it"));
        let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> Result<End, String> {
            let dir = crate::paths::local_dir(&app)?;
            let hub = crate::install::StartHub {
                server_url: crate::settings::load(&app).server_url,
                version: app.package_info().version.to_string(),
                dir: dir.clone(),
                token: Mutex::new(None),
            };
            let till = crate::install::StartTill { app: app.clone(), dir, opens_window, proven: Mutex::new(None) };
            Ok(run(Arc::new(hub), Arc::new(till), WAITS, &version))
        }));
        let secs = began.elapsed().as_secs_f32();
        match ran {
            Ok(Ok(End::Installing)) => return,
            Ok(Ok(End::Opens(why))) | Ok(Err(why)) => log(false, format!("update at the start: {version} is put off after {secs:.1} s ({why}); the till opens")),
            Err(p) => log(true, format!("update at the start: a panic after {secs:.1} s: {}; the till opens", update::panic_words(p.as_ref()))),
        }
        if update::NOTICE.shown().is_some() {
            update::NOTICE.at_start_over();
            let _ = app.emit_to("main", "shell:update-notice-end", false);
        }
        open();
    });
}

#[cfg(test)]
#[path = "start_install_tests.rs"]
mod tests;
