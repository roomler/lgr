//! What the per-machine installer and a shell that runs say to each other (FR-20 B59, #1290), compiled into both: the
//! installer's DLL (`msi.rs`) and the shell. Two objects in the machine's GLOBAL namespace, since a management tool's
//! installer is SYSTEM in session 0, which sees nothing of the user's session:
//!
//! - **the shell's**, held while its till sells ([`Hold`]). The installer looks for it before it changes anything.
//! - **the installer's**, raised after that look: a page of memory with Y's version and one word ([`State`]).
//!
//! ⚠ One word, changed only by compare-and-swap, so that each end always knows what the other decided: a shell that
//! says "go on" to an installer that has just given up is told so, and gives the hub's yes back.
//!
//! The decisions are plain code on a clock that is handed in; `windows` below is the objects themselves.
#![allow(dead_code)]

use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

/// No shell acknowledged: none runs, or one from before this block, and the installer goes on as built.
pub const NO_SHELL: Duration = Duration::from_secs(5);
/// Longer than everything the shell may take: 50 + 10 + 50.
pub const NO_WORD: Duration = Duration::from_secs(140);
/// The shell's own bounds, each from the end of the one before.
pub const QUESTION: Duration = Duration::from_secs(50);
pub const COMMAND: Duration = Duration::from_secs(10);
pub const INSTALLING: Duration = Duration::from_secs(50);
/// How often the shell looks for the installer's object.
pub const LOOK_EVERY: Duration = Duration::from_secs(1);
/// The shell's own limit for a link that says nothing (`presence.rs`, `SILENT_AFTER`).
pub const AFTER_COMMAND: Duration = Duration::from_secs(75);

pub trait Clock {
    /// Since any fixed moment. Never the wall clock.
    fn now(&self) -> Duration;
    fn sleep(&self, d: Duration);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum State {
    /// The installer asks.
    Asked = 1,
    /// A shell runs and has it. From here the installer never goes on by itself.
    Acknowledged = 2,
    /// The shell's word, both ways.
    GoOn = 3,
    TryLater = 4,
    /// The installer went on with no shell.
    Alone = 5,
    /// The installer gave up waiting.
    GaveUp = 6,
    /// The installer changes files from here, whoever let it go on. No till sells before its object is gone.
    Changing = 7,
    /// A shell took the word back before anything was changed: the installer ends, and changes nothing.
    TakenBack = 8,
}

impl State {
    fn of(n: u32) -> Option<State> {
        [State::Asked, State::Acknowledged, State::GoOn, State::TryLater, State::Alone, State::GaveUp, State::Changing, State::TakenBack].into_iter().find(|s| *s as u32 == n)
    }
}

/// `from` to `to`, or what stands there instead. A word that cannot be read is told as [`State::GaveUp`]: nobody goes
/// on by it.
pub fn change(word: &AtomicU32, from: State, to: State) -> Result<(), State> {
    word.compare_exchange(from as u32, to as u32, Ordering::SeqCst, Ordering::SeqCst).map(|_| ()).map_err(|n| State::of(n).unwrap_or(State::GaveUp))
}

// --- the installer's end ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Installer {
    /// The shell said so, or no shell runs.
    GoesOn { shell: bool },
    TriesLater(&'static str),
}

/// The installer's wait, from the moment its object is up.
pub fn wait(word: &AtomicU32, clock: &dyn Clock) -> Installer {
    let raised = clock.now();
    let mut acknowledged = None;
    loop {
        match State::of(word.load(Ordering::SeqCst)) {
            Some(State::Asked) if clock.now() - raised >= NO_SHELL => {
                // Lost to an acknowledgement of this very moment: then it is one.
                if change(word, State::Asked, State::Alone).is_ok() {
                    return Installer::GoesOn { shell: false };
                }
                continue;
            }
            Some(State::Asked) => {}
            Some(State::Acknowledged) => {
                let since = *acknowledged.get_or_insert_with(|| clock.now());
                if clock.now() - since >= NO_WORD {
                    if change(word, State::Acknowledged, State::GaveUp).is_ok() {
                        return Installer::TriesLater("LGR Desktop did not answer");
                    }
                    continue;
                }
            }
            Some(State::GoOn) => return Installer::GoesOn { shell: true },
            Some(State::TryLater) => return Installer::TriesLater("the till is not free"),
            Some(State::Alone | State::GaveUp | State::Changing | State::TakenBack) | None => return Installer::TriesLater("its question to LGR Desktop was changed by another program"),
        }
        clock.sleep(Duration::from_millis(200));
    }
}

/// The words when its object could not be made. ⚠ An action of this kind has the rights of whoever started the installer,
/// and Windows asks for more only later: a double click never has them, not an administrator's either.
pub fn could_not_ask(error: &str) -> String {
    if error.ends_with("error 5") {
        return format!(
            "LGR Desktop runs or may run here, and this installer has not the rights to ask it ({error}). A double click is not enough: open a command prompt with \"Run as administrator\" and start it there (msiexec /i and the name of this file), or install it with your management tool"
        );
    }
    format!("LGR Desktop could not be asked, as another installer or program is in the way ({error}). Try again later")
}

/// Right before the installer's first change. ⚠ An error: a shell took its word back, or the word cannot be read, and
/// nothing may be changed. It decides against [`take_back`] in one step: files are changed, or the till sells.
pub fn begins(word: &AtomicU32) -> Result<(), State> {
    change(word, State::GoOn, State::Changing).or_else(|_| change(word, State::Alone, State::Changing))
}

// --- the shell's end -------------------------------------------------------------------------------------------------

/// The hub's side of the shell's answer. Each call is bounded by `within` and says false for anything but a clear yes.
pub trait Hub {
    /// The second question of a till with no turn. `question` is its name, on every word about it.
    fn may_install(&self, version: &str, question: &str, within: Duration) -> bool;
    /// `installing`, acknowledged.
    fn installing(&self, version: &str, question: &str, within: Duration) -> bool;
    /// Gives the yes back, and keeps that word until the hub has acknowledged it. Returns at once.
    fn give_back(&self, question: &str);
}

pub trait Till {
    /// The built wait for a command in flight. ⚠ From a true answer the shell refuses every new command for its
    /// devices, until [`Till::carry_on`] or the end of the shell.
    fn stops_commands(&self, within: Duration) -> bool;
    fn carry_on(&self);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answered {
    /// The installer goes on. The till carries nothing until the shell has started again.
    GoOn,
    TryLater(&'static str),
    /// The installer had gone on, or given up, before the acknowledgement.
    Missed(State),
}

/// The shell's answer to an installer. ⚠ The acknowledgement comes first, before anything that may take time.
pub fn answer(word: &AtomicU32, version: &str, question: &str, hub: &dyn Hub, till: &dyn Till, clock: &dyn Clock) -> Answered {
    if let Err(stands) = change(word, State::Asked, State::Acknowledged) {
        return Answered::Missed(stands);
    }
    // An answer after its time is no answer, whatever it says.
    let within = |limit: Duration, ask: &dyn Fn() -> bool| {
        let from = clock.now();
        ask() && clock.now() - from <= limit
    };
    let mut stopped = false;
    let no = if !within(QUESTION, &|| hub.may_install(version, question, QUESTION)) {
        Some("the hub gave no yes")
    } else if !{
        stopped = true;
        within(COMMAND, &|| till.stops_commands(COMMAND))
    } {
        Some("a command still runs")
    } else if !within(INSTALLING, &|| hub.installing(version, question, INSTALLING)) {
        Some("the hub did not acknowledge the install")
    } else if change(word, State::Acknowledged, State::GoOn).is_err() {
        Some("the installer had given up")
    } else {
        None
    };
    let Some(why) = no else { return Answered::GoOn };
    if stopped {
        till.carry_on();
    }
    // Also with no yes: one whose answer was lost stands at the hub.
    hub.give_back(question);
    let _ = change(word, State::Acknowledged, State::TryLater);
    Answered::TryLater(why)
}

/// How long an installer that was let on may take to its first change. ⚠ Then the word is taken back: too short costs an
/// install that is tried again, too long a till that stays shut behind a window of the installer nobody answers.
/// Measured (`test-installers.ps1`, "on a slow PC"): see the rule file.
pub const BEGINS: Duration = Duration::from_secs(120);
/// How long its changes may take before the person at the till is told. ⚠ Only told: the till stays shut, since an
/// installer that stands still may go on at any moment.
pub const CHANGES: Duration = Duration::from_secs(600);

/// A shell takes back what let the installer go on. An error: files are changed already, or it is over anyway.
pub fn take_back(word: &AtomicU32) -> Result<(), State> {
    change(word, State::GoOn, State::TakenBack).or_else(|_| change(word, State::Alone, State::TakenBack))
}

/// What the shell that let an installer go on does at one look. `state`: the word now, `None` when it cannot be read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Look {
    Waits,
    /// The person at the till is told to restart the PC, once.
    Tells,
    /// Nothing was changed and nothing will be: the till sells again.
    TakenBack,
}

/// That shell's wait. The installer's end is the caller's to see (`Ask::there`).
#[derive(Default)]
pub struct Waiting {
    since: Option<Duration>,
    changing: Option<Duration>,
    told: bool,
}

impl Waiting {
    pub fn look(&mut self, word: Option<&AtomicU32>, now: Duration) -> Look {
        let since = *self.since.get_or_insert(now);
        // ⚠ What cannot be read is read as "it changes files".
        let state = word.and_then(|w| State::of(w.load(Ordering::SeqCst))).unwrap_or(State::Changing);
        match state {
            State::TakenBack => return Look::TakenBack,
            State::GoOn | State::Alone => {
                if now - since >= BEGINS && word.is_some_and(|w| take_back(w).is_ok()) {
                    return Look::TakenBack;
                }
                return Look::Waits;
            }
            _ => {}
        }
        let changing = *self.changing.get_or_insert(now);
        if now - changing >= CHANGES && !std::mem::replace(&mut self.told, true) {
            return Look::Tells;
        }
        Look::Waits
    }
}

/// What a shell does that gave this installer no word: it started too late, or another user's shell answered. `true`: the
/// till may sell. ⚠ It takes back at once what has changed nothing yet, so that no file is changed while this till sells.
pub fn sells_beside(word: Option<&AtomicU32>) -> bool {
    let Some(word) = word else { return false };
    take_back(word).is_ok() || !matches!(State::of(word.load(Ordering::SeqCst)), Some(State::Changing) | None)
}

// --- the shell's object while the till sells ---------------------------------------------------------------------------

/// Whether the shell holds its object: the hub's last word says that the till sells, or a fiscal command is in flight,
/// or one ended less than 75 seconds ago. With no word of a hub, the commands alone.
#[derive(Default)]
pub struct Hold {
    until: Option<Duration>,
}

impl Hold {
    /// One look, many a second. `since_command`: since the last one that ended, seen here even when it began and ended
    /// between two looks. ⚠ Kept as an end of its own: a device registered again forgets its last command.
    pub fn look(&mut self, now: Duration, hub_says_sells: bool, in_flight: bool, since_command: Option<Duration>) -> bool {
        let since = if in_flight { Some(Duration::ZERO) } else { since_command };
        if let Some(until) = since.and_then(|s| AFTER_COMMAND.checked_sub(s)).map(|left| now + left) {
            self.until = self.until.max(Some(until));
        }
        hub_says_sells || self.until.is_some_and(|until| now < until)
    }
}

#[cfg(windows)]
pub mod windows {
    //! The objects. ⚠ `Global\` on both, and neither depends on who made it: any answer but "there is no such object"
    //! counts as "there is one".
    use super::{AtomicU32, State};
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, LocalFree, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, ERROR_INVALID_HANDLE, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::System::Memory::{
        CreateFileMappingW, MapViewOfFile, OpenFileMappingW, UnmapViewOfFile, FILE_MAP_READ, FILE_MAP_WRITE, MEMORY_MAPPED_VIEW_ADDRESS, PAGE_READWRITE,
    };
    use windows_sys::Win32::System::Threading::{CreateEventW, OpenEventW, SYNCHRONIZATION_SYNCHRONIZE};

    pub const SELLS: &str = r"Global\LgrDesktopSells";
    pub const INSTALLER: &str = r"Global\LgrDesktopInstaller";
    /// SYSTEM and administrators everything. Whoever is signed in at the machine may read it and answer it, and may
    /// neither delete it nor change who may.
    const OPEN_TO_THE_TILL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;IU)";
    const SIZE: usize = 64;
    /// The word is the first four bytes; the version follows, padded with zeros.
    const VERSION_AT: usize = 4;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    struct Handle(HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }
    // A handle is the process's, not the thread's.
    unsafe impl Send for Handle {}
    unsafe impl Sync for Handle {}

    /// Held while it lives; Windows lets it go with the process.
    pub struct Selling(#[allow(dead_code)] Handle);
    impl Selling {
        pub fn hold() -> Result<Self, String> {
            let handle = unsafe { CreateEventW(std::ptr::null(), 1, 0, wide(SELLS).as_ptr()) };
            if handle.is_null() {
                return Err(format!("{SELLS}: error {}", unsafe { GetLastError() }));
            }
            Ok(Self(Handle(handle)))
        }
    }
    pub fn sells() -> bool {
        let handle = unsafe { OpenEventW(SYNCHRONIZATION_SYNCHRONIZE, 0, wide(SELLS).as_ptr()) };
        if handle.is_null() {
            return unsafe { GetLastError() } != ERROR_FILE_NOT_FOUND;
        }
        drop(Handle(handle));
        true
    }

    /// The installer's object, for as long as this lives.
    pub struct Ask {
        view: MEMORY_MAPPED_VIEW_ADDRESS,
        _handle: Handle,
    }
    unsafe impl Send for Ask {}
    unsafe impl Sync for Ask {}
    impl Drop for Ask {
        fn drop(&mut self) {
            unsafe { UnmapViewOfFile(self.view) };
        }
    }
    impl Ask {
        /// The installer raises it. ⚠ One that is there already is another installer's, or was put there by somebody:
        /// never taken over.
        pub fn raise(version: &str) -> Result<Self, String> {
            if version.len() >= SIZE - VERSION_AT {
                return Err(format!("the version {version} is too long"));
            }
            unsafe {
                let mut sd = std::ptr::null_mut();
                if ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(OPEN_TO_THE_TILL).as_ptr(), SDDL_REVISION_1, &mut sd, std::ptr::null_mut()) == 0 {
                    return Err(format!("its access list: error {}", GetLastError()));
                }
                let access = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: sd, bInheritHandle: 0 };
                let handle = CreateFileMappingW(INVALID_HANDLE_VALUE, &access, PAGE_READWRITE, 0, SIZE as u32, wide(INSTALLER).as_ptr());
                let error = GetLastError();
                LocalFree(sd);
                if handle.is_null() {
                    return Err(format!("{INSTALLER}: error {error}"));
                }
                let handle = Handle(handle);
                if error == ERROR_ALREADY_EXISTS {
                    return Err(format!("{INSTALLER} is there already"));
                }
                let ask = Self::map(handle)?;
                std::ptr::copy_nonoverlapping(version.as_ptr(), (ask.view.Value as *mut u8).add(VERSION_AT), version.len());
                // Last: until then a shell reads no question.
                ask.word().store(State::Asked as u32, super::Ordering::SeqCst);
                Ok(ask)
            }
        }

        /// The shell opens it. `None`: no installer asks. ⚠ Never kept beyond one answer: while the shell has it open it
        /// is there, and the shell could not see that the installer is over.
        pub fn open() -> Option<Self> {
            let handle = unsafe { OpenFileMappingW(FILE_MAP_READ | FILE_MAP_WRITE, 0, wide(INSTALLER).as_ptr()) };
            if handle.is_null() {
                return None;
            }
            Self::map(Handle(handle)).ok()
        }

        /// Whether one is there. ⚠ Any error but "not found" is one that is there, or the name is another kind of
        /// object's: no installer goes on beside that one, as it cannot make its own.
        pub fn there() -> bool {
            let handle = unsafe { OpenFileMappingW(FILE_MAP_READ, 0, wide(INSTALLER).as_ptr()) };
            if handle.is_null() {
                return !matches!(unsafe { GetLastError() }, ERROR_FILE_NOT_FOUND | ERROR_INVALID_HANDLE);
            }
            drop(Handle(handle));
            true
        }

        fn map(handle: Handle) -> Result<Self, String> {
            let view = unsafe { MapViewOfFile(handle.0, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, SIZE) };
            if view.Value.is_null() {
                return Err(format!("{INSTALLER} cannot be read: error {}", unsafe { GetLastError() }));
            }
            Ok(Self { view, _handle: handle })
        }

        pub fn word(&self) -> &AtomicU32 {
            // The view is page aligned and lives as long as self.
            unsafe { &*(self.view.Value as *const AtomicU32) }
        }

        pub fn version(&self) -> String {
            let bytes: Vec<u8> = (VERSION_AT..SIZE).map(|i| unsafe { std::ptr::read_volatile((self.view.Value as *const u8).add(i)) }).take_while(|b| *b != 0).collect();
            String::from_utf8_lossy(&bytes).into_owned()
        }
    }
}

#[cfg(test)]
#[path = "ask_tests.rs"]
mod tests;
