//! An install of the per-machine build that somebody else runs (FR-20 B59, #1290): this shell's answer to its installer
//! (`ask.rs`), and what the till does until that installer is over.
//!
//! The question is kept as a turn is, in `turn-state.json` (`HeldTurn::outside`), on disk before it is sent: so the hold
//! of the devices, its own end when no install begins, the word that ends it and the start after it are the turn's.
//!
//! | what dies | what the till does |
//! |---|---|
//! | the installer, before "go on" | carries commands at once, gives the yes back |
//! | the installer, after it | the object is gone: what is on the disk is started, or, with nothing new there, this shell carries on |
//! | nothing: it stands still before its first change | after `ask::BEGINS` the word is taken back, the till sells, and the installer may change nothing any more |
//! | nothing: it stands still while it changes files | the till stays shut, and after `ask::CHANGES` says that the PC is to be started again |
//! | the shell | its next start waits for the installer, starts what is on the disk, and says how it ended |
//! | the hub | no yes or no acknowledgement: "try later"; after "go on" the word is said until it is heard |
//! | the PC | the object is gone with it: as the shell. With no program on the disk, the next sign-in starts the kept one (`installer/src/net.rs`) |
//!
//! ⚠ SYSTEM's install does not end this program, so this shell starts the new one itself, and leaves only once that one
//! runs: it waits for this one's end (`AFTER`) before it opens anything.
#![cfg_attr(not(windows), allow(dead_code, unused_imports))]

use crate::bridge::BridgeState;
use crate::till_object::ask::{self, Answered};
use crate::update::{self, HeldStep, HeldTurn, Question, TurnAnswer, TurnHub, TurnWord, WindowWord};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// What the installer left is looked at, and nothing is to be started: the kept question's word may be decided.
/// ⚠ False at every start: a start may still have to start the version on the disk.
static SETTLED: AtomicBool = AtomicBool::new(false);

/// An installer changes files for longer than one should: the Overview says what a person does.
static STANDS_STILL: AtomicBool = AtomicBool::new(false);

pub fn stands_still() -> bool {
    STANDS_STILL.load(Ordering::SeqCst)
}

/// Whether the installer of a question kept here is over, for the word that ends it (`install::no_installer_of`).
pub fn over() -> bool {
    !there() && (SETTLED.load(Ordering::SeqCst) || !crate::till_object::wanted())
}

fn there() -> bool {
    #[cfg(windows)]
    return ask::windows::Ask::there();
    #[cfg(not(windows))]
    false
}

/// The shell's two ends of the answer: the hub's yes, kept as a turn's, and the bridge.
pub struct Desk<'a> {
    pub path: PathBuf,
    pub bridge: &'a BridgeState,
    pub hub: &'a dyn TurnHub,
    /// Not registered: no hub knows this PC, it carries no device, and the installer needs nobody's yes.
    pub registered: bool,
    pub window: Option<WindowWord>,
    pub uptime: fn() -> Option<i64>,
    pub warn: &'a dyn Fn(&str),
}

impl Desk<'_> {
    fn keep(&self, held: HeldTurn, may: impl FnOnce(&update::TurnState) -> bool) -> bool {
        let held = HeldTurn { uptime: (self.uptime)(), ..held };
        let (may, saved) = update::change_turn_at(&self.path, |t| {
            let may = may(t);
            if may {
                t.keep(held, self.bridge);
            }
            may
        });
        if let Err(e) = &saved {
            (self.warn)(&format!("an installer's question is not kept ({e}): it is told to try later"));
        }
        may && saved.is_ok()
    }
}

impl ask::Hub for Desk<'_> {
    fn may_install(&self, version: &str, question: &str, _: Duration) -> bool {
        if !self.registered {
            return true;
        }
        // ⚠ One kept already is owed to the hub, or a way back is under way: its word goes first.
        if !self.keep(HeldTurn::outside(question, version, HeldStep::Asked, update::now_unix()), |t| t.held.is_none() && t.backs.is_empty()) {
            return false;
        }
        match self.hub.confirm(&Question::outside(version, question, self.window.clone())) {
            Ok(TurnAnswer::Yes { turn, .. }) if turn == question => {}
            other => {
                (self.warn)(&format!("the hub gave the installer of {version} no yes: {other:?}"));
                return false;
            }
        }
        self.keep(HeldTurn::outside(question, version, HeldStep::Confirmed, update::now_unix()), |t| t.held.as_ref().is_some_and(|h| h.turn == question))
    }

    fn installing(&self, version: &str, question: &str, within: Duration) -> bool {
        if !self.registered {
            return true;
        }
        let word = TurnWord::installing(question, version);
        // ⚠ The hub's acknowledgement on disk, or none was had.
        matches!(self.hub.say(&word, within), Ok(Some(ack)) if word.acknowledged_by(&ack))
            && update::acknowledge_at(&self.path, self.bridge, question, update::now_unix(), (self.uptime)()).inspect_err(|e| (self.warn)(&format!("the installer is told to try later: {e}"))).is_ok()
    }

    fn give_back(&self, question: &str) {
        call_off(&self.path, Some(question));
    }
}

impl ask::Till for Desk<'_> {
    fn stops_commands(&self, within: Duration) -> bool {
        self.bridge.hold_when_idle(within)
    }
    fn carry_on(&self) {
        self.bridge.release_hold();
    }
}

/// The yes is given back: its word is the turn's reporter's from here (`HeldTurn::next`), said until the hub has it.
/// ⚠ After `installing` only where no installer went on and none will (`ask::take_back`).
pub fn call_off(path: &Path, question: Option<&str>) {
    let _ = update::change_turn_at(path, |t| {
        if let Some(h) = t.held.as_mut().filter(|h| h.outside && h.step == HeldStep::Installing && question.is_none_or(|q| q == h.turn)) {
            h.step = HeldStep::Confirmed;
        }
    });
}

/// What the installer left, looked at once it is over.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Left {
    /// Another version is on the disk: it is started, and this shell leaves.
    Start,
    CarriesOn(&'static str),
}

/// ⚠ A file's version has no `-rc.1`.
pub fn core(v: &str) -> &str {
    v.split(['-', '+']).next().unwrap_or_default()
}

/// `on_disk`: the version of the installed program, `None` when it is not there or cannot be read. `refused`: the one this
/// till went back from. `started`: this question's program was started once already. ⚠ Never twice, or a program whose
/// version reads otherwise than it says itself is started for ever.
pub fn left(running: &str, on_disk: Option<&str>, refused: &str, started: bool) -> Left {
    match on_disk {
        None => Left::CarriesOn("no program that can be read is installed"),
        Some(v) if core(v) == core(running) => Left::CarriesOn("the installed version is the one that runs"),
        Some(v) if !refused.is_empty() && core(v) == core(refused) => Left::CarriesOn("the installed version is the one this till went back from"),
        Some(_) if started => Left::CarriesOn("the installed version was started once already"),
        Some(_) => Left::Start,
    }
}

/// The installed program, for a shell that runs from it or, gone back, from `previous\` beside it.
pub fn installed(here: &Path) -> PathBuf {
    let dir = here.parent().filter(|d| d.file_name().is_some_and(|n| n.eq_ignore_ascii_case("previous"))).and_then(Path::parent);
    match (dir, here.file_name()) {
        (Some(dir), Some(name)) => dir.join(name),
        _ => here.to_path_buf(),
    }
}

/// `--after=<pid>`: started by the shell of that process, which leaves for it.
pub const AFTER: &str = "--after=";

/// At the top of `main`: that shell is waited for, 30 s at most, so there are never two on one port.
pub fn after(args: &[String], runs: impl Fn(u32) -> bool) {
    let Some(pid) = args.iter().find_map(|a| a.strip_prefix(AFTER)).and_then(|p| p.parse().ok()) else { return };
    for _ in 0..300 {
        if !runs(pid) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The arguments the new shell starts with: a link or a page asked for was this one's.
pub fn arguments(own: impl Iterator<Item = String>, pid: u32) -> Vec<String> {
    own.filter(|a| !["lgr:", "--view=", AFTER].iter().any(|p| a.starts_with(p))).chain([format!("{AFTER}{pid}")]).collect()
}

/// Looks for an installer each second, from this shell's start to its end. ⚠ Started before a bridge opens.
#[cfg(windows)]
pub fn watch(app: &tauri::AppHandle) {
    if !crate::till_object::wanted() {
        return;
    }
    // ⚠ Here, before a bridge opens: one that changes files already finds a till with no receipt open.
    let mut at_start = there();
    if at_start {
        tauri::Manager::state::<crate::AppState>(app).bridge.hold_now();
    }
    let app = app.clone();
    std::thread::spawn(move || {
        // A question kept by the shell before: its installer may still be at work, or be over.
        let kept = update::change_turn(&app, |t| t.held.as_ref().is_some_and(|h| h.outside && h.step == HeldStep::Installing));
        if kept {
            here::finish(&app);
        }
        SETTLED.store(true, Ordering::SeqCst);
        let mut looks = 0u32;
        while !here::stops(&app) {
            if looks.is_multiple_of(60) {
                here::says_which_runs(&app);
            }
            looks = looks.wrapping_add(1);
            if let Some(asking) = ask::windows::Ask::open() {
                here::answer(&app, asking);
            } else if at_start && !there() {
                here::carries_on(&app);
            } else {
                std::thread::sleep(ask::LOOK_EVERY);
                continue;
            }
            at_start = false;
            std::thread::sleep(ask::LOOK_EVERY);
        }
    });
}
#[cfg(not(windows))]
pub fn watch(_: &tauri::AppHandle) {}

#[cfg(windows)]
mod here {
    use super::*;
    use tauri::Manager;

    struct Steady(std::time::Instant);
    impl ask::Clock for Steady {
        fn now(&self) -> Duration {
            self.0.elapsed()
        }
        fn sleep(&self, d: Duration) {
            std::thread::sleep(d);
        }
    }

    pub fn stops(app: &tauri::AppHandle) -> bool {
        app.state::<crate::AppState>().stop.load(Ordering::SeqCst)
    }

    pub fn answer(app: &tauri::AppHandle, asking: ask::windows::Ask) {
        let state = app.state::<crate::AppState>();
        let warn = |m: &str| state.logger.warn(&format!("update: {m}"));
        let (version, question) = (asking.version(), format!("{:032x}", rand::random::<u128>()));
        let running = app.package_info().version.to_string();
        // ⚠ Until this is over the reporter decides no word of it.
        let _in_hand = update::InHand::take();
        // Without its folder nothing can be kept, and the hub is not asked.
        let dir = crate::paths::local_dir(app).unwrap_or_default();
        let url = crate::settings::load(app).server_url;
        let desk = Desk {
            path: update::turn_path(&dir),
            bridge: &state.bridge,
            hub: &crate::install::HubHere { server_url: &url, version: &running, dir: dir.clone() },
            // ⚠ A record that cannot be read now is no "not registered" on a till whose bridges are up.
            registered: crate::stored_registered() || state.started.load(Ordering::SeqCst),
            window: crate::presence::window_word(),
            uptime: crate::install::procs::uptime,
            warn: &warn,
        };
        let answered = ask::answer(asking.word(), &version, &question, &desk, &desk, &Steady(std::time::Instant::now()));
        // ⚠ At once: while this shell has it open it is there.
        drop(asking);
        warn(&format!("an installer of {version} asked (question {question}): {answered:?}"));
        match answered {
            Answered::GoOn => {
                SETTLED.store(false, Ordering::SeqCst);
                let taken_back = finish(app);
                // Of a till no hub knows, nothing else lifts it.
                if !desk.registered {
                    state.bridge.release_hold();
                }
                SETTLED.store(true, Ordering::SeqCst);
                if taken_back {
                    drop(_in_hand);
                    beside(app);
                }
            }
            // ⚠ This till may sell meanwhile, so it is never started again for that installer.
            Answered::Missed(_) | Answered::TryLater(_) => {
                drop(_in_hand);
                beside(app);
            }
        }
    }

    /// The installer keeps the version that works (`in_use.rs`): said while this shell runs from `previous\`, and over
    /// once an installed version is proven. ⚠ Not at its start alone: it is proven minutes later.
    pub fn says_which_runs(app: &tauri::AppHandle) {
        use crate::till_object::in_use;
        let (Some(data), Ok(program)) = (in_use::program_data(), std::env::current_exe()) else { return };
        let running = app.package_info().version.to_string();
        let state = update::load_state(app);
        let on_disk = installed(&program);
        let done = if on_disk != program {
            if in_use::says(&data, &program, &on_disk) { Ok(()) } else { in_use::say(&data, &program, &on_disk) }
        } else if update::same_version(&state.last_known_good, &running) && !state.on_trial(&running) {
            in_use::over(&data)
        } else {
            Ok(())
        };
        static SAID: update::Once = update::Once::new();
        if let Err(e) = done {
            if SAID.first(&e.to_string()) {
                app.state::<crate::AppState>().logger.warn(&format!("update: the next installer cannot be told which version works here: {e}"));
            }
        }
    }

    /// The till carries commands, unless a turn it keeps refuses them.
    pub fn carries_on(app: &tauri::AppHandle) {
        if !update::change_turn(app, |t| t.refuses()) {
            app.state::<crate::AppState>().bridge.release_hold();
        }
    }

    /// Until an installer is over that this shell did not let on, or that it took its word back from. ⚠ The till is shut
    /// while that one changes files, but never between two commands of a receipt: `sells_beside` says why none is open then.
    fn beside(app: &tauri::AppHandle) {
        let state = app.state::<crate::AppState>();
        // ⚠ As it stands: a till that only looked too late is not shut yet.
        let mut shut = state.bridge.held();
        while there() && !stops(app) {
            let asking = ask::windows::Ask::open();
            let sells = ask::sells_beside(asking.as_ref().map(|a| a.word()));
            drop(asking);
            if sells && std::mem::replace(&mut shut, false) {
                carries_on(app);
            } else if !sells && !shut && crate::till_object::quiet(&state.bridge) && state.bridge.hold_when_idle(Duration::ZERO) {
                shut = true;
                state.logger.warn("update: an installer this shell did not let on changes files: the till is shut until it is over");
            }
            std::thread::sleep(ask::LOOK_EVERY);
        }
        carries_on(app);
    }

    /// The installer this shell let on. `true`: it stood still before it changed anything, and the word is taken back.
    fn wait(app: &tauri::AppHandle) -> bool {
        let log = &app.state::<crate::AppState>().logger;
        let (began, mut waiting) = (std::time::Instant::now(), ask::Waiting::default());
        let taken_back = loop {
            if !there() || stops(app) {
                break false;
            }
            let asking = ask::windows::Ask::open();
            let look = waiting.look(asking.as_ref().map(|a| a.word()), began.elapsed());
            // ⚠ At once: while this shell has it open it is there.
            drop(asking);
            match look {
                ask::Look::Waits => {}
                ask::Look::TakenBack => break true,
                ask::Look::Tells => {
                    log.error("update: the installer changes files for longer than one should. The till stays shut: this PC is to be started again");
                    STANDS_STILL.store(true, Ordering::SeqCst);
                    crate::show_main(app, Some("overview"));
                }
            }
            std::thread::sleep(Duration::from_millis(500));
        };
        STANDS_STILL.store(false, Ordering::SeqCst);
        taken_back
    }

    /// The installer is waited for, then what it left is started. Returns when this shell carries on: `true` when it
    /// took its word back.
    pub fn finish(app: &tauri::AppHandle) -> bool {
        let log = &app.state::<crate::AppState>().logger;
        if wait(app) {
            log.warn("update: the installer did not begin in its time: it may change nothing any more, and the till sells");
            if let Ok(dir) = crate::paths::local_dir(app) {
                call_off(&update::turn_path(&dir), None);
            }
            carries_on(app);
            return true;
        }
        if stops(app) {
            return false;
        }
        let program = std::env::current_exe().map(|p| installed(&p)).unwrap_or_default();
        let on_disk = crate::rollback::file_version(&program);
        let started = update::change_turn(app, |t| t.held.as_ref().is_some_and(|h| h.outside && h.outside_started));
        let running = app.package_info().version.to_string();
        match left(&running, on_disk.as_deref(), &update::load_state(app).refused, started) {
            Left::CarriesOn(why) => log.warn(&format!("update: the installer is over, {} is installed: {running} carries on, {why}", on_disk.as_deref().unwrap_or("nothing"))),
            Left::Start => {
                log.info(&format!("update: the installer is over: starting {} and leaving for it", on_disk.unwrap_or_default()));
                if let Err(e) = start(app, &program) {
                    log.error(&format!("update: {} could not be started ({e}): {running} carries on", program.display()));
                }
            }
        }
        false
    }

    /// ⚠ Returns only when the new one does not run: this shell is the till then.
    fn start(app: &tauri::AppHandle, program: &Path) -> Result<(), String> {
        let (_, saved) = update::change_turn_at(&update::turn_path(&crate::paths::local_dir(app)?), |t| {
            if let Some(h) = t.held.as_mut().filter(|h| h.outside) {
                h.outside_started = true;
            }
        });
        saved?;
        match leave_for(app, program)? {}
    }

    /// `program` is started and waits for this shell, which leaves. ⚠ Returns only an error: this shell is the till then.
    pub fn leave_for(app: &tauri::AppHandle, program: &Path) -> Result<std::convert::Infallible, String> {
        let args = arguments(std::env::args().skip(1), std::process::id());
        let mut child = std::process::Command::new(program).args(args).spawn().map_err(|e| e.to_string())?;
        // It waits for this one's end, so one that has ended by now never began.
        std::thread::sleep(Duration::from_secs(2));
        if let Ok(Some(ended)) = child.try_wait() {
            return Err(format!("it ended at once: {ended}"));
        }
        crate::RESTARTING.store(true, Ordering::SeqCst);
        crate::prepare_exit(app);
        std::process::exit(0);
    }
}

/// This very program again, and this shell leaves for it.
#[cfg(windows)]
pub fn start_again(app: &tauri::AppHandle) -> Result<std::convert::Infallible, String> {
    here::leave_for(app, &std::env::current_exe().map_err(|e| e.to_string())?)
}
#[cfg(not(windows))]
pub fn start_again(_: &tauri::AppHandle) -> Result<std::convert::Infallible, String> {
    Err("no_way_back_here".into())
}

#[cfg(test)]
#[path = "outside_tests.rs"]
mod tests;
