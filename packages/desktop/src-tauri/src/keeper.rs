//! lgr#1752: LGR Desktop opened again while its installer runs.
//!
//! The installer closes the app, then copies over its file. A shell that starts in between runs from that very
//! file: the copy fails, and the installer asks "Abort, Retry, Ignore", which nobody answers. So a shell that finds
//! its installer at work leaves at once (`leaves`), and what stays is the keeper: a copy of the shell's program under
//! another name, which the installer neither closes nor replaces. It tells the person that an update is made, presses
//! the installer's Retry, and does not end before a till runs. Where it cannot open one it says what to do, and tries on.
//!
//! ⚠ An installer that is at work after `LIMIT` is ended, half way through too: the app is one file, and the keeper
//! is a whole copy of the one before (`mend`).
//! ⚠ The keeper opens no bridge, no window of the till and no socket: it never sells.
//! ⚠ Nothing here runs for an installer a person started by hand: only one of the files this shell keeps
//! (`rollback::Kept`) is its own. By hand, the installer's own guard holds (`windows/installer-hooks.nsh`).

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::install::procs;
use crate::logs::Logger;
use crate::rollback::APP_IDENTIFIER;

pub const FLAG: &str = "--update-keeper";
/// The same, begun by the shell before the installer it is for (`begin_ahead`).
pub const FLAG_AHEAD: &str = "--update-keeper-ahead";
/// ⚠ Never the app's own name, by which the installer closes it.
const EXE: &str = "lgr-desktop-updating.exe";
/// How long the installer of a keeper begun ahead may take to be there, with the shell that starts it still open: a virus
/// scan reads its 42 MB first.
const COMES: Duration = Duration::from_secs(60);
/// The longest an installer may be at work, from when the keeper first saw it: one begun ahead may see it a minute later.
const LIMIT: Duration = Duration::from_secs(120);
/// How long after its end the till it starts may take to be there.
const TILL_WAIT: Duration = Duration::from_secs(10);
/// How long after the keeper's own start of it.
const STARTED_WAIT: Duration = Duration::from_secs(30);
/// How long an installer that was ended may take to be gone.
const ENDED_WAIT: Duration = Duration::from_secs(5);
/// How long it tries to put the file right and start a till before the person is told, and how often; and how often
/// after that. ⚠ Another program (a virus scan, a backup) may hold the file for seconds, or for an hour.
const TRIES: Duration = Duration::from_secs(30);
const AGAIN: Duration = Duration::from_secs(1);
const AGAIN_LATER: Duration = Duration::from_secs(10);

/// A name that the shells and the keeper of this app share on a machine. ⚠ A test has its own, or it would meet the LGR
/// Desktop that is open where it runs.
fn named(what: &str) -> String {
    let app = if cfg!(test) { format!("com.lgr.test-{}", std::process::id()) } else { APP_IDENTIFIER.to_string() };
    format!("{app}-{what}")
}

/// What the keeper does next.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Act {
    Wait,
    /// Nobody answers it: end it.
    EndInstaller,
    /// None runs and none comes: put the file right, and start the till.
    StartTill,
    /// The person is told what to do, once. The keeper goes on.
    Say,
    /// A till runs.
    Done,
}

/// What the keeper has seen and done, by its own clock.
#[derive(Debug, Default)]
pub struct Watch {
    /// Begun ahead of its installer, which was not seen yet: the till that is open is the shell that starts it.
    awaits: bool,
    /// When the installer was first seen.
    seen: Option<Duration>,
    gone: Option<Duration>,
    ended: Option<Duration>,
    started: Option<Duration>,
    /// The first try that failed, and the last.
    failed: Option<(Duration, Duration)>,
    said: bool,
}

impl Watch {
    /// `ahead`: the keeper was begun before its installer.
    pub fn begun(ahead: bool) -> Self {
        Watch { awaits: ahead, ..Watch::default() }
    }

    /// Whether the person is told of an update. ⚠ Not before the installer is there: the shell may still call this keeper off.
    pub fn tells(&self, installer: bool) -> bool {
        installer || !self.awaits
    }

    pub fn step(&mut self, installer: bool, till: bool, at: Duration) -> Act {
        if installer {
            self.awaits = false;
            self.gone = None;
            let seen = *self.seen.get_or_insert(at);
            return match self.ended {
                None if at - seen >= LIMIT => {
                    self.ended = Some(at);
                    Act::EndInstaller
                }
                Some(t) if at - t >= ENDED_WAIT => self.say(),
                _ => Act::Wait,
            };
        }
        if till {
            // (where none was there for a moment, this is another one than the shell that was to start the installer)
            return if self.awaits && self.gone.is_none() && at < COMES { Act::Wait } else { Act::Done };
        }
        let gone = *self.gone.get_or_insert(at);
        match (self.started, self.failed) {
            (Some(t), _) if at - t >= STARTED_WAIT => self.say(),
            (Some(_), _) => Act::Wait,
            (None, Some((first, _))) if !self.said && at - first >= TRIES => self.say(),
            (None, Some((_, last))) if at - last >= if self.said { AGAIN_LATER } else { AGAIN } => Act::StartTill,
            // One that was ended starts nothing any more.
            (None, None) if self.ended.is_some() || at - gone >= TILL_WAIT => Act::StartTill,
            _ => Act::Wait,
        }
    }

    fn say(&mut self) -> Act {
        if std::mem::replace(&mut self.said, true) {
            Act::Wait
        } else {
            Act::Say
        }
    }

    /// What `Act::StartTill` came to.
    pub fn tried(&mut self, started: bool, at: Duration) {
        if started {
            self.started = Some(at);
        } else {
            self.failed = Some((self.failed.map_or(at, |(first, _)| first), at));
        }
    }
}

/// What the app's file came to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Put {
    /// The version before, untouched.
    Before,
    /// The new one, whole.
    New,
    /// Neither: the version before was put back.
    Back,
}

/// The app's file as a till can start from it. `mine` is the program of before; `whole` proves another one.
pub fn mend(app: &Path, mine: &Path, whole: impl Fn(&Path) -> bool) -> Result<Put, String> {
    if same(app, mine) {
        return Ok(Put::Before);
    }
    if app.is_file() && whole(app) {
        return Ok(Put::New);
    }
    replace(mine, app).map(|()| Put::Back)
}

fn same(a: &Path, b: &Path) -> bool {
    let size = |p: &Path| std::fs::metadata(p).map(|m| m.len()).ok();
    size(a).is_some_and(|n| size(b) == Some(n)) && matches!((std::fs::read(a), std::fs::read(b)), (Ok(x), Ok(y)) if x == y)
}

/// Whether nothing keeps `file` from being replaced. ⚠ Asked before the copy, which would write a whole program at
/// every try.
fn free(file: &Path) -> std::io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE};
    match std::fs::OpenOptions::new().access_mode(DELETE).share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE).open(file) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// `to` is `from`, whole or not at all.
fn replace(from: &Path, to: &Path) -> Result<(), String> {
    let part = to.with_extension("exe.part");
    let done = free(to).and_then(|()| std::fs::copy(from, &part)).and_then(|_| std::fs::rename(&part, to));
    done.map_err(|e| {
        let _ = std::fs::remove_file(&part);
        format!("{}: {e}", to.display())
    })
}

/// The keeper's program in `dir`: a copy of this one. ⚠ Made before the installer starts, which guards the file.
pub fn prepare(dir: &Path) -> Result<PathBuf, String> {
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let keeper = dir.join(EXE);
    if !same(&me, &keeper) {
        replace(&me, &keeper)?;
    }
    Ok(keeper)
}

/// Start `keeper`: for this program, in `dir`, with the arguments a till is started with again.
fn start(flag: &str, keeper: &Path, dir: &Path) -> Result<std::process::Child, String> {
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let own = std::env::args_os().skip(1);
    let child = std::process::Command::new(keeper).arg(flag).arg(me).arg(dir).args(own).current_dir(dir).spawn();
    child.map_err(|e| format!("the keeper did not start: {e}"))
}

/// The keeper of an installer that this shell is about to start.
///
/// ⚠ Before the installer, never after it: an installer with our guard closes this shell within 0.4 s of its own start, and
/// with the keeper begun after it there was none in one of two runs (1 January 2027): nobody was told, and an
/// installer that hung would have had nobody to end it. Without one the installer runs all the same.
pub struct Ahead {
    dir: PathBuf,
    /// Its program and its process.
    keeper: Result<(PathBuf, std::process::Child), String>,
}

pub fn begin_ahead(dir: &Path) -> Ahead {
    Ahead::begin(prepare(dir), dir)
}

impl Ahead {
    fn begin(program: Result<PathBuf, String>, dir: &Path) -> Self {
        Ahead { dir: dir.to_path_buf(), keeper: program.and_then(|k| start(FLAG_AHEAD, &k, dir).map(|child| (k, child))) }
    }

    /// Why there is none.
    pub fn missing(&self) -> Option<&str> {
        self.keeper.as_ref().err().map(String::as_str)
    }

    /// Right after the installer's spawn: `runs` says whether it is at work.
    pub fn settle(mut self, runs: bool) {
        if runs {
            self.stays();
        } else {
            self.call_off();
        }
    }

    /// The spawn took longer than the keeper waits for an installer (`COMES`), so it has left: another one is begun.
    /// ⚠ Ahead too: this shell may still be open. ⚠ Never two: one that finds another at work leaves (`only_keeper`).
    fn stays(&mut self) {
        let Ok((program, child)) = &mut self.keeper else { return };
        if !matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        let log = Logger::new(self.dir.join("logs"));
        match start(FLAG_AHEAD, program, &self.dir) {
            Ok(c) => {
                log.info(&format!("keeper: the one begun ahead had left before the installer came; another is begun (pid {})", c.id()));
                *child = c;
            }
            Err(e) => log.warn(&format!("keeper: the one begun ahead had left before the installer came, and no other was begun ({e})")),
        }
    }

    /// No installer runs after all, and this till stays open: nobody is told of an update.
    fn call_off(&mut self) {
        let Ok((_, child)) = &mut self.keeper else { return };
        let log = Logger::new(self.dir.join("logs"));
        // (ended so, it says nothing itself, and its last word was that an update is made)
        match child.kill() {
            Ok(()) => log.info("keeper: called off, no installer runs"),
            Err(e) => log.warn(&format!("keeper: no installer runs, and it could not be called off ({e}): it leaves by itself")),
        }
    }
}

/// The version an installer of ours installs, by its file's name (`rollback::Kept`).
pub fn installs(name: &str) -> Option<&str> {
    let tail = crate::install::rollback_tail()?;
    let v = ["candidate_", "last-good_"].iter().find_map(|role| name.strip_prefix(role))?.strip_suffix(tail)?;
    crate::update::parse_version(v).map(|_| v)
}

/// Our installers at work: each one's process, and the version it installs.
fn at_work(dir: &Path) -> Vec<(u32, String)> {
    procs::in_folder(dir).into_iter().filter_map(|(pid, name)| installs(&name).map(|v| (pid, v.to_string()))).collect()
}

/// Whether this start leaves: an installer of another version is at work. The keeper has the person then; one is
/// started where none runs. ⚠ Before anything of this shell opens, and before it counts as a start of its version.
/// ⚠ The version it installs stays: its file is in place, and the installer itself starts it.
/// ⚠ `installs_here`: this build installs by itself (`install::can_install_at_start`). A machine-wide one has no installer
/// of its own; started as administrator, it must start no program from a folder that the user's other programs can write.
pub fn leaves(dir: &Path, running: &str, installs_here: bool, log: &Logger) -> bool {
    if !installs_here {
        return false;
    }
    let others: Vec<_> = at_work(dir).into_iter().filter(|(_, v)| !crate::update::same_version(v, running)).collect();
    let Some((pid, v)) = others.first() else { return false };
    if win::show_again() {
        log.info(&format!("opened again while the installer of {v} runs (pid {pid}): this start leaves, the till opens after it"));
        return true;
    }
    let e = match prepare(dir).and_then(|k| start(FLAG, &k, dir)) {
        Ok(keeper) => {
            let keeper = keeper.id();
            log.info(&format!("opened again while the installer of {v} runs (pid {pid}): this start leaves, and its keeper (pid {keeper}) waits"));
            return true;
        }
        Err(e) => e,
    };
    // With no keeper to end one that hangs, this start does it, or no till would ever open.
    let hangs = others.iter().any(|(pid, _)| procs::age(*pid).is_some_and(|a| a >= LIMIT));
    log.warn(&format!("opened again while the installer of {v} runs (pid {pid}), with no keeper ({e}): {}", if hangs { "it hangs and is ended" } else { "this start leaves" }));
    if hangs {
        others.iter().for_each(|(pid, _)| procs::end(*pid));
        std::thread::sleep(Duration::from_millis(500));
        return at_work(dir).iter().any(|(_, v)| !crate::update::same_version(v, running));
    }
    true
}

/// The keeper: `args` after its flag, and whether that was `FLAG_AHEAD`. Its exit code.
pub fn run(args: &[std::ffi::OsString], ahead: bool) -> i32 {
    let [app, dir, own @ ..] = args else { return 2 };
    let (app, dir) = (PathBuf::from(app), PathBuf::from(dir));
    let log = Logger::new(dir.join("logs"));
    // ⚠ One at a time: the one that runs shows itself again.
    if !win::only_keeper() {
        win::show_again();
        return 0;
    }
    let locale = std::fs::read(dir.join("settings.json")).ok().and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok()).and_then(|s| s["locale"].as_str().map(str::to_string));
    let open = || win::Ui::open(words(locale.as_deref().unwrap_or_default(), &crate::closing::system_language()));
    let mut ui = None;
    let (began, mut watch, mut pressed) = (Instant::now(), Watch::begun(ahead), Instant::now());
    let mut failure = String::new();
    log.info(&format!("keeper: an update is made; waiting for its installer {:?}", at_work(&dir)));
    loop {
        let work = at_work(&dir);
        if ui.is_none() && watch.tells(!work.is_empty()) {
            ui = Some(open());
        }
        let act = watch.step(!work.is_empty(), win::till_comes(), began.elapsed());
        match act {
            Act::Wait => {
                // The file was in use as it was to be copied. ⚠ Only ever Retry: Ignore leaves the old file and says it is installed.
                if pressed.elapsed() >= Duration::from_secs(1) {
                    pressed = Instant::now();
                    for (pid, _) in &work {
                        if win::press_retry(*pid) {
                            log.warn("keeper: the installer could not write a file; pressed its Retry");
                        }
                    }
                }
            }
            Act::EndInstaller => {
                log.error(&format!("keeper: the installer is at work after {} s; it is ended", LIMIT.as_secs()));
                work.iter().for_each(|(pid, _)| procs::end(*pid));
            }
            Act::StartTill => {
                let mine = std::env::current_exe().unwrap_or_default();
                let put = mend(&app, &mine, |p| crate::install::authenticode(p).is_ok_and(|a| a.trusted()));
                let started = put.and_then(|put| std::process::Command::new(&app).args(own).spawn().map(|c| (put, c.id())).map_err(|e| e.to_string()));
                watch.tried(started.is_ok(), began.elapsed());
                match started {
                    Ok((put, pid)) => log.warn(&format!("keeper: no till came after the installer; started one (pid {pid}, its file: {put:?})")),
                    // Each reason once, not each try.
                    Err(e) if e != failure => {
                        log.error(&format!("keeper: no till came after the installer, and none could be started, it is tried again: {e}"));
                        failure = e;
                    }
                    Err(_) => {}
                }
            }
            Act::Say => {
                log.error("keeper: no till opens; the person is told what to do, and the keeper goes on");
                ui.get_or_insert_with(open).say();
            }
            Act::Done => {
                log.info(&format!("keeper: a till runs, {:.1} s after the keeper began", began.elapsed().as_secs_f32()));
                if let Some(ui) = ui {
                    ui.close();
                }
                return 0;
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// What the keeper says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Words {
    pub title: String,
    pub text: String,
    pub stuck: String,
}

/// In the language of the shell's page (`shell.updating`), as `closing::words`.
pub fn words(chosen: &str, system: &str) -> Words {
    let all = crate::closing::catalogue(chosen, system);
    let word = |key: &str| all["shell"]["updating"][key].as_str().unwrap_or(key).to_string();
    Words { title: word("title"), text: word("text"), stuck: word("stuck") }
}

/// One start at a time gets past here, 10 s at most: true when this one waited. ⚠ The single-instance plugin lets
/// two through when the second comes before the first has made its window: two tills on one printer.
pub fn alone() -> bool {
    let began = Instant::now();
    while !win::take(&named("one")) {
        // There is a window to hand over to: the plugin does it.
        if win::instance_window() || began.elapsed() >= Duration::from_secs(10) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    began.elapsed() >= Duration::from_millis(20)
}

mod win {
    use super::{named, Words, EXE};
    use std::sync::atomic::{AtomicU8, Ordering};
    use std::sync::Arc;
    use windows_sys::Win32::Foundation::BOOL;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, HWND, LPARAM, WAIT_OBJECT_0, WPARAM};
    use windows_sys::Win32::System::Threading::{CreateEventW, CreateMutexW, OpenEventW, SetEvent, WaitForSingleObject, EVENT_MODIFY_STATE};
    use windows_sys::Win32::UI::Controls::{TaskDialogIndirect, TASKDIALOGCONFIG, TDCBF_OK_BUTTON, TDF_CALLBACK_TIMER, TDF_SHOW_MARQUEE_PROGRESS_BAR, TDM_CLICK_BUTTON, TDM_SET_PROGRESS_BAR_MARQUEE, TDN_CREATED, TDN_TIMER};
    use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, FindWindowW, GetDlgItem, GetWindowThreadProcessId, PostMessageW, SetWindowPos, HWND_TOPMOST, IDIGNORE, IDOK, IDRETRY, SWP_NOMOVE, SWP_NOSIZE, WM_COMMAND};

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Take the name `name` for as long as this process lives. False: another has it.
    pub fn take(name: &str) -> bool {
        let n = wide(name);
        // SAFETY: `n` is NUL-terminated and outlives the call. The handle is kept open on purpose.
        unsafe {
            let h = CreateMutexW(std::ptr::null(), 0, n.as_ptr());
            if h.is_null() || GetLastError() != ERROR_ALREADY_EXISTS {
                // (a name that cannot be made keeps nobody out)
                return true;
            }
            CloseHandle(h);
            false
        }
    }

    pub fn only_keeper() -> bool {
        take(&named("keeper"))
    }

    fn event() -> Vec<u16> {
        wide(&named("keeper-show"))
    }

    /// The keeper that runs shows itself again. False: none runs.
    pub fn show_again() -> bool {
        // SAFETY: a NUL-terminated name; the handle is closed.
        unsafe {
            let h = OpenEventW(EVENT_MODIFY_STATE, 0, event().as_ptr());
            if h.is_null() {
                return false;
            }
            let said = SetEvent(h) != 0;
            CloseHandle(h);
            said
        }
    }

    /// A till runs, or one is starting.
    pub fn till_comes() -> bool {
        ["sim", "one"].iter().any(|n| crate::rollback::named_mutex_exists(&named(n)))
    }

    /// The running shell's window that takes a second start (tauri-plugin-single-instance).
    pub fn instance_window() -> bool {
        let (class, name) = (wide(&named("sic")), wide(&named("siw")));
        // SAFETY: both are NUL-terminated and outlive the call.
        !unsafe { FindWindowW(class.as_ptr(), name.as_ptr()) }.is_null()
    }

    struct Asked {
        pid: u32,
        pressed: bool,
    }

    unsafe extern "system" fn each(hwnd: HWND, to: LPARAM) -> BOOL {
        let a = &mut *(to as *mut Asked);
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        // Its "Abort, Retry, Ignore" alone has both buttons.
        if pid == a.pid && !GetDlgItem(hwnd, IDRETRY).is_null() && !GetDlgItem(hwnd, IDIGNORE).is_null() {
            a.pressed |= PostMessageW(hwnd, WM_COMMAND, IDRETRY as WPARAM, 0) != 0;
        }
        1
    }

    /// Press Retry in the question of the installer `pid`, if it asks one.
    pub fn press_retry(pid: u32) -> bool {
        let mut a = Asked { pid, pressed: false };
        // SAFETY: `a` outlives the call, which calls `each` on this thread only.
        unsafe { EnumWindows(Some(each), &mut a as *mut Asked as LPARAM) };
        a.pressed
    }

    const UPDATING: u8 = 0;
    const STUCK: u8 = 1;
    const OVER: u8 = 2;

    /// The keeper's window, on a thread of its own: what it watches goes on without it.
    pub struct Ui {
        state: Arc<AtomicU8>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl Ui {
        pub fn open(words: Words) -> Self {
            let state = Arc::new(AtomicU8::new(UPDATING));
            let s = state.clone();
            // SAFETY: a NUL-terminated name; auto-reset, kept open while this process lives.
            let again = unsafe { CreateEventW(std::ptr::null(), 0, 0, event().as_ptr()) } as usize;
            let thread = std::thread::spawn(move || loop {
                let shown = s.load(Ordering::SeqCst);
                if shown == OVER {
                    return;
                }
                dialog(&words, shown, &s);
                // Put away by the person: it comes back when LGR Desktop is opened again, or with another word.
                while s.load(Ordering::SeqCst) == shown {
                    // SAFETY: the event's handle is never closed.
                    if unsafe { WaitForSingleObject(again as HANDLE, 200) } == WAIT_OBJECT_0 {
                        break;
                    }
                }
            });
            Ui { state, thread: Some(thread) }
        }

        /// The other text, until a till runs.
        pub fn say(&self) {
            self.state.store(STUCK, Ordering::SeqCst);
        }

        pub fn close(mut self) {
            self.state.store(OVER, Ordering::SeqCst);
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }

    struct Shown<'a> {
        what: u8,
        state: &'a AtomicU8,
    }

    unsafe extern "system" fn callback(hwnd: HWND, msg: i32, _: WPARAM, _: LPARAM, data: isize) -> i32 {
        let shown = &*(data as *const Shown);
        match msg {
            TDN_CREATED => {
                if shown.what == UPDATING {
                    PostMessageW(hwnd, TDM_SET_PROGRESS_BAR_MARQUEE as u32, 1, 0);
                }
                // Over the installer's own window.
                SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
            }
            TDN_TIMER if shown.state.load(Ordering::SeqCst) != shown.what => {
                PostMessageW(hwnd, TDM_CLICK_BUTTON as u32, IDOK as WPARAM, 0);
            }
            _ => {}
        }
        0
    }

    fn dialog(words: &Words, what: u8, state: &AtomicU8) {
        // (no window of a test on anybody's screen)
        while cfg!(test) && state.load(Ordering::SeqCst) == what {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if cfg!(test) {
            return;
        }
        let (caption, title) = (wide("LGR Desktop"), wide(&words.title));
        let text = wide(if what == STUCK { &words.stuck } else { &words.text });
        let shown = Shown { what, state };
        // SAFETY: a zeroed TASKDIALOGCONFIG is valid with its size set; all it points to outlives the call.
        unsafe {
            let mut c: TASKDIALOGCONFIG = std::mem::zeroed();
            c.cbSize = std::mem::size_of::<TASKDIALOGCONFIG>() as u32;
            c.dwFlags = TDF_CALLBACK_TIMER | if what == UPDATING { TDF_SHOW_MARQUEE_PROGRESS_BAR } else { 0 };
            c.dwCommonButtons = TDCBF_OK_BUTTON;
            c.pszWindowTitle = caption.as_ptr();
            if what == UPDATING {
                c.pszMainInstruction = title.as_ptr();
            }
            c.pszContent = text.as_ptr();
            c.pfCallback = Some(callback);
            c.lpCallbackData = &shown as *const Shown as isize;
            TaskDialogIndirect(&c, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut());
        }
    }

    // (named here so that the file's name is checked against the app's)
    #[allow(dead_code)]
    pub const NAME: &str = EXE;
}

#[cfg(test)]
#[path = "keeper_tests.rs"]
mod tests;
#[cfg(test)]
pub use tests::remove_soon;
