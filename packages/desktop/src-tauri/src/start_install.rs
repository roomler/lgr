//! FR-20.131 (B58, #1289): a version that is fetched and waits installs at the shell's start, before the
//! till's window and before any fiscal bridge opens.
//!
//! Every decision is here, on `Till` and `Hub`, so the whole start is tested on doubles; `main.rs` only
//! opens the till once `run` is over. The order: is there anything to install (`due`), is it what it was
//! signed as (`Till::prove`), the hub's turn within `ASK`, the notice, `installing` acknowledged within
//! `ACK`, then the installer. At every other end the till opens, and a turn it was given is given back.
//!
//! ⚠ No second question, and no refusal of a command: no bridge is open, so nothing prints here.
//! ⚠ The till and the installer never both have the machine: whichever comes first is written in `First`.
//! ⚠ One attempt per version (`TurnState::start_tried`, on disk before the installer): a till whose
//! installer does not take, however often it starts, is left to the update loop, which counts and gives up.

use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;

use crate::update::{self, HeldTurn, InstallRequest, Question, TurnAnswer, TurnState, TurnWord, UpdateState, WordAck};

/// The longest a start waits for each step. The proof is the machine's own (its hash and Windows' own
/// signature check) and asks no server; a server that is away costs `ask`, a slow one `ask` + `ack`. `all` holds
/// every step together, the writes to the disk and the installer's own start with them, and `before_open` what is
/// written before the till opens: a slow disk, or an antivirus that holds the new file, costs no more.
#[derive(Debug, Clone, Copy)]
pub struct Waits {
    pub prove: Duration,
    pub ask: Duration,
    pub ack: Duration,
    pub all: Duration,
    pub before_open: Duration,
}

pub const WAITS: Waits = Waits { prove: Duration::from_secs(10), ask: Duration::from_secs(2), ack: Duration::from_secs(2), all: Duration::from_secs(20), before_open: Duration::from_secs(2) };

/// From so many starts that missed `version`, the till says that it does not install at its start: the cloud then
/// lets it install as built, once it is free. ⚠ Else one that misses at every start never gets an update.
pub const STARTS_MISSED_MAX: u32 = 3;

/// The starts that could not ask for `version`, counted on disk.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StartsMissed {
    pub version: String,
    pub starts: u32,
    /// Those that this machine made too slow: they cost every start their whole wait.
    pub slow: u32,
}

/// Why a start missed. ⚠ Nobody's word is one: a hub that said no (a sale, another till's turn, a stop), a way back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Miss {
    /// This machine took too long: its proof, its disk, the installer's own start.
    Slow,
    /// No answer (no network yet, a server away or slow), no proof, nothing on disk, or a fault.
    Other,
}

impl TurnState {
    /// A start missed `version`.
    pub fn start_misses(&mut self, version: &str, miss: Miss) {
        let mut m = self.start_missed.take().filter(|m| update::same_version(&m.version, version)).unwrap_or_default();
        m.version = version.to_string();
        m.starts = m.starts.saturating_add(1);
        m.slow = m.slow.saturating_add(u32::from(miss == Miss::Slow));
        self.start_missed = Some(m);
    }

    fn missed(&self, version: &str) -> (u32, u32) {
        self.start_missed.as_ref().filter(|m| update::same_version(&m.version, version)).map_or((0, 0), |m| (m.starts, m.slow))
    }
}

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
    // Each more of them would cost its start the whole wait again. One that had no answer asks on: it may have one.
    if f.turn.missed(v).1 >= STARTS_MISSED_MAX {
        return Err("too_slow_at_its_starts");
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
    can_here && way_back && starts_take(t, version)
}

/// Whether a start may still take `version`: none has, and not `STARTS_MISSED_MAX` of them missed it.
pub fn starts_take(t: &TurnState, version: &str) -> bool {
    !tried(t, version) && t.missed(version).0 < STARTS_MISSED_MAX
}

/// The promise the last run left, at this start: one that waited hours for a start (`cloud_at_start`) asks as soon
/// as it may, once no start takes it: its answer is another one now.
pub fn asks_again(mut req: InstallRequest, t: &TurnState) -> InstallRequest {
    if !starts_take(t, &req.version) {
        req.ask_after = None;
    }
    req
}

/// The fetches of one version while the till works: how many, and when the last began. ⚠ Every one, whatever it
/// came to: a file that is stored and gone again (an antivirus) is a failure too.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fetches {
    pub version: String,
    pub times: u32,
    pub at: i64,
}

impl Fetches {
    /// One more of `version`, begun at `now`.
    pub fn and(last: Option<&Fetches>, version: &str, now: i64) -> Self {
        let times = last.filter(|l| l.version == version).map_or(0, |l| l.times);
        Self { version: version.to_string(), times: times.saturating_add(1), at: now }
    }

    /// How long after the last the next may begin: 15 minutes, an hour, then 4 hours.
    pub fn wait(&self) -> i64 {
        match self.times {
            0 | 1 => update::RETRY_AFTER_FAILURE_SECS,
            2 => 60 * 60,
            _ => update::CHECK_INTERVAL_SECS as i64,
        }
    }
}

/// Whether `version`, promised to a till in use, is fetched now. `whole`: its installer and the way back are kept
/// both. ⚠ Never while the running version is on trial: the installer kept as fetched is its own until it is proven.
pub fn fetches(version: &str, running: &str, whole: bool, state: &UpdateState, last: Option<&Fetches>, now: i64) -> bool {
    let waits = last.is_some_and(|l| l.version == version && (0..l.wait()).contains(&(now - l.at)));
    !whole && !waits && !state.on_trial(running) && !state.refuses(version) && update::is_upgrade(running, version)
}

/// `version`'s installer is kept, and `running`'s to go back to.
pub fn kept_whole(kept: &crate::rollback::Kept, version: &str, running: &str) -> Result<(), String> {
    use crate::rollback::Role;
    let has = |role, v: &str| kept.find(role).is_some_and(|k| update::same_version(&k.version, v));
    if !has(Role::Candidate, version) {
        return Err("installer_not_kept".into());
    }
    if has(Role::LastGood, running) { Ok(()) } else { Err("no_way_back".into()) }
}

/// The installer the last start began, while it may still run: this start came before it was done.
/// ⚠ Not once the new version runs: its files are in place, and nothing closes it any more.
pub fn awaited<'a>(t: &'a TurnState, running: &str) -> Option<&'a HeldTurn> {
    t.held.as_ref().filter(|h| h.step == update::HeldStep::Installing && h.word.is_none() && tried(t, &h.version) && !update::same_version(running, &h.version))
}

/// The longest a start waits for the installer of the one before it, from that one's own start.
pub const INSTALLER_WAIT_SECS: i64 = 120;

/// What is left of it at `now`. ⚠ A clock that was set meanwhile never makes it longer.
pub fn installer_wait(began: i64, now: i64) -> Duration {
    Duration::from_secs((INSTALLER_WAIT_SECS - (now - began)).clamp(0, INSTALLER_WAIT_SECS) as u64)
}

/// Wait until `gone`, `left` at most. `runs` is called once, when it is not gone at the first look. False: it still runs.
pub fn installer_ends(gone: impl Fn() -> bool + Send + Sync + 'static, runs: impl FnOnce(), left: Duration, every: Duration) -> bool {
    let gone = Arc::new(gone);
    let look = |wait: Duration, once: bool| {
        let g = gone.clone();
        let until = std::time::Instant::now() + wait;
        within(wait, move || loop {
            if g() {
                return true;
            }
            if once || std::time::Instant::now() >= until {
                return false;
            }
            std::thread::sleep(every);
        }, |_| {}) == Some(true)
    };
    // ⚠ The first look has a wait of its own: with nothing left of the 2 minutes it still tells an ended one.
    if look(Duration::from_secs(2), true) {
        return true;
    }
    runs();
    look(left, false)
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
    /// Start the installer, which has the machine from then on (`First`).
    fn install(&self, turn: &str, version: &str) -> Result<(), String>;
    /// It could not be started: none runs, and none can.
    fn not_started(&self, turn: &str);
    fn log(&self, msg: &str);
}

/// What a start came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum End {
    Installing,
    /// Put off by somebody's word, and why: the till opens.
    Opens(String),
    /// It could not be done at this start, which counts (`StartsMissed`): the till opens.
    Missed(Miss, String),
}

/// Who has the machine at this start, once: the installer that runs, or the till that opens. ⚠ The till never opens
/// beside an installer (it would close the shell on a receipt), and an installer that starts too late is ended at once.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Installer,
    Till,
}

#[derive(Default)]
pub struct First(OnceLock<Side>);

impl First {
    /// Whether it is `side`: nobody was before it.
    pub fn is(&self, side: Side) -> bool {
        *self.0.get_or_init(|| side) == side
    }

    pub fn till_opened(&self) -> bool {
        self.0.get() == Some(&Side::Till)
    }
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
    let missed = |why: String| End::Missed(Miss::Other, why);
    let proof = {
        let (t, v) = (till.clone(), version.to_string());
        within(waits.prove, move || t.prove(&v), |_| {})
    };
    match proof {
        Some(Ok(())) => {}
        Some(Err(e)) => return missed(format!("not_proven_here: {e}")),
        None => return End::Missed(Miss::Slow, "proof_took_too_long".into()),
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
        None => return missed("no_answer".into()),
        Some(Err(e)) => return missed(format!("no_answer: {e}")),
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
        return missed(format!("{}: {e}", update::TURN_NOT_KEPT));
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
    match acked {
        Some(Ok(Some(ack))) if word.acknowledged_by(&ack) => {}
        Some(Ok(_)) => return opens("installing_not_acknowledged"),
        Some(Err(e)) => return missed(format!("installing_no_answer: {e}")),
        None => return missed("installing_no_answer".into()),
    }
    if let Some(why) = till.called_off() {
        return opens(why);
    }
    if let Err(e) = till.begins(&turn, version) {
        return missed(format!("{}: {e}", update::TURN_NOT_KEPT));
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

    /// The till opens, by `open`: with its window (`window`), or because somebody asked for it meanwhile.
    pub fn opens(&self, window: bool, open: impl FnOnce(bool)) {
        // ⚠ Open first: `open` goes through the doors that look at it.
        let asked = self.open();
        open(window || asked);
    }

    fn open(&self) -> bool {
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

/// `start`, on a thread of its own and within `all`, with a panic of it caught. Once this returns the machine is the
/// installer's (`End::Installing`), or the till's for good.
fn settle(first: &First, all: Duration, start: impl FnOnce() -> End + Send + 'static, late: impl FnOnce(End) + Send + 'static) -> End {
    use std::panic::{catch_unwind, AssertUnwindSafe};
    let fault = |p: Box<dyn std::any::Any + Send>| End::Missed(Miss::Other, format!("a panic: {}", update::panic_words(p.as_ref())));
    let caught = move || catch_unwind(AssertUnwindSafe(start)).unwrap_or_else(fault);
    let end = catch_unwind(AssertUnwindSafe(|| within(all, caught, late))).unwrap_or_else(|p| Some(fault(p)));
    match end.unwrap_or_else(|| End::Missed(Miss::Slow, "took_too_long".into())) {
        End::Installing => End::Installing,
        // ⚠ Its installer runs, and only what comes after it hangs: this shell ends for it all the same.
        _ if !first.is(Side::Till) => End::Installing,
        end => end,
    }
}

/// A start, whatever it comes to: `leave` for its installer, or `before` and then `open`. ⚠ `open` runs after every end
/// but the installer's, a panic of any part before it too: a till that does not open is worse than one not updated.
pub fn conclude(first: &First, waits: Waits, start: impl FnOnce() -> End + Send + 'static, late: impl FnOnce(End) + Send + 'static, leave: impl FnOnce(), before: impl FnOnce(&End) + Send + 'static, open: impl FnOnce()) {
    let end = settle(first, waits.all, start, late);
    if end == End::Installing {
        return leave();
    }
    before_it_opens(waits.before_open, move || before(&end));
    open();
}

/// The starts that missed `version`, and those too slow, with this one's `end` counted.
fn counted(t: &mut TurnState, version: &str, end: &End) -> (u32, u32) {
    if let End::Missed(miss, _) = end {
        t.start_misses(version, *miss);
    }
    t.missed(version)
}

/// `f` within `wait`, and with its panic caught: the till opens after it, whatever becomes of it.
fn before_it_opens(wait: Duration, f: impl FnOnce() + Send + 'static) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| within(wait, f, |_| {})));
}

fn log_to(app: &tauri::AppHandle, bad: bool, m: String) {
    use tauri::Manager;
    let l = &app.state::<crate::AppState>().logger;
    if bad { l.error(&m) } else { l.info(&m) }
}

/// The notice of this start goes, and the shell's own page reads again what it says.
fn notice_over(app: &tauri::AppHandle) {
    use tauri::Emitter;
    if update::NOTICE.shown().is_some() {
        update::NOTICE.at_start_over();
        let _ = app.emit_to("main", "shell:update-notice-end", false);
        let _ = app.emit_to("main", "shell:update-check", ());
    }
}

/// Install `version` at this start, on a thread of its own, and open the till however it ends but by the installer:
/// `before` (its turn's refusal) within its wait, then `open`.
pub fn begin(app: &tauri::AppHandle, version: String, opens_window: bool, before: impl FnOnce() + Send + 'static, open: impl FnOnce() + Send + 'static) {
    GATE.shut();
    // The hub is told in the question itself that this till's window is closed, whatever it last heard.
    crate::presence::set_window(false);
    let app = app.clone();
    std::thread::spawn(move || {
        let began = std::time::Instant::now();
        let first = Arc::new(First::default());
        let start = {
            let (app, version, first) = (app.clone(), version.clone(), first.clone());
            move || {
                log_to(&app, false, format!("update at the start: {version} is fetched and waits; the till opens after it"));
                let dir = match crate::paths::local_dir(&app) {
                    Ok(dir) => dir,
                    Err(e) => return End::Missed(Miss::Other, e),
                };
                let hub = crate::install::StartHub {
                    server_url: crate::settings::load(&app).server_url,
                    version: app.package_info().version.to_string(),
                    dir: dir.clone(),
                    token: Mutex::new(None),
                };
                let till = crate::install::StartTill { app, dir, opens_window, proven: Mutex::new(None), first };
                run(Arc::new(hub), Arc::new(till), WAITS, &version)
            }
        };
        let late = {
            let app = app.clone();
            move |end| {
                // Its notice may have gone up as the till opened.
                notice_over(&app);
                log_to(&app, false, format!("update at the start: it ended after the till had opened ({end:?})"));
            }
        };
        let said = {
            let (app, version) = (app.clone(), version.clone());
            move |end: &End| {
                let (starts, slow) = update::change_turn(&app, |t| counted(t, &version, end));
                log_to(&app, false, format!("update at the start: {end:?}; {starts} starts missed {version}, {slow} of them too slow here"));
                before();
            }
        };
        let opens = {
            let (app, version) = (app.clone(), version.clone());
            move || {
                notice_over(&app);
                let took = began.elapsed().as_secs_f32();
                open();
                // ⚠ After it: a disk that hangs in this line would hold the till shut.
                log_to(&app, false, format!("update at the start: {version} is put off after {took:.1} s; the till opens"));
            }
        };
        let leave = {
            let app = app.clone();
            move || {
                log_to(&app, false, format!("update at the start: exiting for the installer of {version}"));
                std::process::exit(0)
            }
        };
        conclude(&first, WAITS, start, late, leave, said, opens);
    });
}

/// The installer of the start before this one may still run: nothing opens until it has ended, or its 2 minutes
/// are over. The shell's own page then says why nothing prints (`awaited`).
pub fn await_installer(app: &tauri::AppHandle, held: HeldTurn, before: impl FnOnce() + Send + 'static, open: impl FnOnce() + Send + 'static) {
    GATE.shut();
    crate::presence::set_window(false);
    let app = app.clone();
    std::thread::spawn(move || {
        let (h, a, v) = (held.clone(), app.clone(), held.version.clone());
        let runs = move || {
            log_to(&a, false, format!("update at the start: the installer of {v} still runs; the till opens after it"));
            crate::install::start_notice(&a, &v);
        };
        let left = installer_wait(held.since, update::now_unix());
        let ends = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| installer_ends(move || crate::install::no_installer_of(&h), runs, left, Duration::from_millis(500))));
        before_it_opens(WAITS.before_open, before);
        notice_over(&app);
        open();
        // ⚠ After it, as in `begin`.
        let (v, ended) = (&held.version, ends.unwrap_or(false));
        log_to(&app, !ended, format!("update at the start: {}; the till opens", if ended { format!("the installer of {v} has ended, and this version still runs") } else { format!("the installer of {v} runs after {INSTALLER_WAIT_SECS} s: nothing prints until it ends") }));
    });
}

#[cfg(test)]
#[path = "start_install_tests.rs"]
mod tests;
