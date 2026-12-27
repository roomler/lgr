//! #1671: a person closes the LGR window (its X, Alt+F4, the taskbar), the shell's own (which takes the LGR window
//! with it) or the app (the tray's Quit). The page in the LGR window is asked to leave first, as a browser asks one:
//! a cart in hand brings the page's own question, a form keeps its edits, and a page with nothing in hand is gone at
//! once. A page that does not answer never keeps a person: after 5 seconds the shell asks by itself.
//!
//! ⚠ Only for a person. An update or a way back that has its turn, a re-point's restart, a signal and the end of the
//! Windows session end the process where they stand, and come through nothing here: nobody would read the question.
//!
//! Every decision is here, on doubles of the window and the clock (`Shell`); `web.rs#TillWindow` is the window itself.

use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long a page may stay silent before the shell asks by itself.
pub const ANSWER: Duration = Duration::from_secs(5);
/// A page that leaves says so well within this after its script came back; one that has not by then stays.
pub const SETTLES: Duration = Duration::from_secs(1);
/// The LGR window comes to the front only for a page that did not go at once, or it would flash up as it closes.
const FRONT_AFTER: Duration = Duration::from_millis(300);

/// What the person closes. ⚠ In this order: a wider wish made while a question stands takes the place of the first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum What {
    /// The LGR window.
    Lgr,
    /// The shell's own window: it hides to the tray, and the LGR window goes with it.
    Main,
    /// The app.
    Quit,
}

/// How the page's asking stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Look {
    /// No answer of it, and no question on the screen.
    Silent,
    /// Its question stands on the screen, for as long as the person needs.
    Asks,
    /// It lived, and says nothing since: its question, or a page that hangs. Only where the screen cannot tell.
    Unsure,
    /// Its script came back a moment ago: it leaves, or the person stays.
    Settling,
    /// The person answered its question: they stay.
    Stays,
    /// It asked nothing, and did not leave either (an error page of the webview).
    NoLeave,
}

// ── The page's side ──────────────────────────────────────────────────────────────────────────────

/// Does the page live? ⚠ Asked before `LEAVE`, or a page that hangs would bring its question up later, once the
/// shell's own was answered. A page whose process is gone answers too, with nothing in it.
pub const LIVES: &str = "1+1";
const LIVES_SAYS: &str = "2";

/// ⚠ A navigation, never `destroy` or a close of the window: only a page that is left runs `beforeunload`, where the
/// till asks about its cart and a form keeps its edits. It goes nowhere: `web.rs#handle_navigation` takes it. It comes
/// back once the person answered; its answer: whether the page asked. The listener is the last one, so it sees what
/// the page's own said.
pub const LEAVE: &str = "(() => { let asked = false; const see = (e) => { asked = e.defaultPrevented || !!e.returnValue }; \
window.addEventListener('beforeunload', see); window.location.href = 'lgr-shell://close'; \
window.removeEventListener('beforeunload', see); return asked })()";

#[derive(Debug, Default)]
struct Ask {
    /// The asking these answers are of: one that comes late, of an earlier asking, is nobody's.
    id: u64,
    stands: bool,
    /// It was left, or closed from here: its window goes in a moment.
    going: bool,
    left_sent: bool,
    back: Option<(Instant, bool)>,
}

/// One asking of the page at a time, whoever began it: a person here, or a way back (`back_desk::close_window`).
#[derive(Debug, Default)]
pub struct PageAsk(Mutex<Ask>);

impl PageAsk {
    pub const fn new() -> Self {
        Self(Mutex::new(Ask { id: 0, stands: false, going: false, left_sent: false, back: None }))
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, Ask> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }
    /// The page is to be asked `LIVES`, under this id. None: an asking stands already.
    pub fn begin(&self) -> Option<u64> {
        let mut a = self.lock();
        if a.stands {
            return None;
        }
        *a = Ask { id: a.id + 1, stands: true, going: false, left_sent: false, back: None };
        Some(a.id)
    }
    /// The answer to `LIVES`. True: `LEAVE` goes to the page now.
    pub fn lives(&self, id: u64, said: &str) -> bool {
        let mut a = self.lock();
        let goes = a.stands && a.id == id && said == LIVES_SAYS;
        a.left_sent |= goes;
        goes
    }
    /// The answer to `LEAVE`.
    pub fn came_back(&self, id: u64, said: &str, now: Instant) {
        let mut a = self.lock();
        if a.stands && a.id == id {
            a.back = Some((now, said == "true"));
        }
    }
    /// The page is being left. ⚠ True only while the shell asks for it: any page can bring that navigation.
    pub fn leaves(&self) -> bool {
        let mut a = self.lock();
        let ours = a.stands && a.left_sent;
        if ours {
            (a.stands, a.going) = (false, true);
        }
        ours
    }
    /// The window is being closed. ⚠ It is there for a moment more, and no close may take that for a person who stays.
    pub fn going(&self) {
        let mut a = self.lock();
        (a.stands, a.going) = (false, true);
    }
    /// The asking is over, and the window stays.
    pub fn over(&self) {
        let mut a = self.lock();
        (a.stands, a.going) = (false, false);
    }
    /// `question`: whether a question of the page stands on the screen, None where nobody can tell.
    pub fn look(&self, now: Instant, question: Option<bool>) -> Look {
        let a = self.lock();
        match a.back {
            _ if a.going => Look::Settling,
            _ if !a.stands => Look::Stays,
            None if a.left_sent => match question {
                Some(true) => Look::Asks,
                Some(false) => Look::Silent,
                None => Look::Unsure,
            },
            None => Look::Silent,
            Some((at, _)) if now.saturating_duration_since(at) < SETTLES => Look::Settling,
            Some((_, true)) => Look::Stays,
            Some((_, false)) => Look::NoLeave,
        }
    }
}

// ── The person's side ────────────────────────────────────────────────────────────────────────────

/// The shell around a close.
pub trait Shell {
    /// The LGR window is there.
    fn open(&self) -> bool;
    /// Ask its page to leave, unless an asking stands. It is not brought to the front.
    fn ask(&self);
    fn look(&self) -> Look;
    fn front(&self);
    /// The asking is over: a page that wakes up later asks nothing.
    fn forget(&self);
    /// With no question, whatever is in it.
    fn destroy(&self);
    /// The shell's own question, answered by the person. True: close it all the same.
    fn close_anyway(&self) -> bool;
    /// The LGR window is gone: hide the shell's window, or quit.
    fn finish(&self, what: What);
    fn now(&self) -> Instant;
    /// A moment between two looks. False: the shell stops.
    fn pause(&self) -> bool;
    fn note(&self, msg: &str);
}

/// The one close that is under way.
#[derive(Debug, Default)]
pub struct Closing(Mutex<Option<Wish>>);

#[derive(Debug, Clone, Copy)]
struct Wish {
    what: What,
    /// Pressed again, not looked at yet.
    again: bool,
}

/// ⚠ Whatever ends a close, a fault in it too, the next press begins another: else no X would work any more.
struct Under<'a>(&'a Closing);
impl Under<'_> {
    /// It is over, and what it was for by then.
    fn ends(self) -> What {
        let what = self.0.lock().take().map_or(What::Lgr, |w| w.what);
        std::mem::forget(self);
        what
    }
}
impl Drop for Under<'_> {
    fn drop(&mut self) {
        *self.0.lock() = None;
    }
}

impl Closing {
    pub const fn new() -> Self {
        Self(Mutex::new(None))
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Wish>> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }
    /// None: one is under way, and has this press.
    fn begin(&self, what: What) -> Option<Under<'_>> {
        let mut now = self.lock();
        if let Some(w) = now.as_mut() {
            *w = Wish { what: w.what.max(what), again: true };
            return None;
        }
        *now = Some(Wish { what, again: false });
        Some(Under(self))
    }
    fn pressed_again(&self) -> bool {
        self.lock().as_mut().is_some_and(|w| std::mem::take(&mut w.again))
    }
}

enum Round {
    Gone,
    Stays,
    /// They stayed, and pressed again since.
    Again,
    Stops,
}

/// A person closes `what`. Returns once it is closed, or they stay. ⚠ Never on the main thread: the page's question
/// and the window itself need that one.
pub fn person_closes(c: &Closing, s: &dyn Shell, what: What) {
    let Some(under) = c.begin(what) else {
        // One question at a time: the press shows the one that stands.
        s.front();
        return;
    };
    let ended = loop {
        match round(c, s) {
            Round::Again => {}
            ended => break ended,
        }
    };
    let what = under.ends();
    match ended {
        Round::Gone => s.finish(what),
        Round::Stays | Round::Again => s.note("a person keeps the LGR window open"),
        Round::Stops => {}
    }
}

fn round(c: &Closing, s: &dyn Shell) -> Round {
    let begun = s.now();
    // Since when the page is silent: a question that stood takes nothing off its time.
    let mut silent_since = begun;
    let (mut shown, mut again) = (false, false);
    if s.open() {
        s.ask();
    }
    loop {
        if !s.open() {
            s.forget();
            return Round::Gone;
        }
        let now = s.now();
        let look = s.look();
        if !matches!(look, Look::Silent | Look::Unsure) {
            silent_since = now;
        }
        let late = now.saturating_duration_since(silent_since) >= ANSWER;
        let pressed = c.pressed_again();
        again |= pressed && look == Look::Settling;
        let shell_asks = match look {
            Look::Stays => {
                s.forget();
                return if again { Round::Again } else { Round::Stays };
            }
            Look::Silent => late,
            // (whoever presses once more, after the page had its time)
            Look::Unsure => pressed && late,
            Look::Asks | Look::Settling => false,
            Look::NoLeave => true,
        };
        if shell_asks {
            if look != Look::Unsure {
                s.forget();
            }
            s.note(&format!("the page in the LGR window does not leave ({look:?}): the shell asks"));
            if s.close_anyway() {
                s.note("a person closes the LGR window all the same");
                s.destroy();
                return Round::Gone;
            }
            c.pressed_again();
            if look != Look::Unsure {
                return if s.open() { Round::Stays } else { Round::Gone };
            }
        } else if !shown && now.saturating_duration_since(begun) >= FRONT_AFTER {
            shown = true;
            s.front();
        }
        if !s.pause() {
            return Round::Stops;
        }
    }
}

// ── The words of the shell's own question ────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Words {
    pub title: String,
    pub text: String,
    pub yes: String,
    pub no: String,
}

/// In the language of the shell's page, from its own catalogue (`shell.closing`). `chosen`: the setting, empty for
/// the system's own, `system`.
pub fn words(chosen: &str, system: &str) -> Words {
    let of = |tag: &str| match tag.split(['-', '_']).next().unwrap_or_default().to_ascii_lowercase().as_str() {
        "bg" => Some(include_str!("../../../desktop-ui/src/locales/bg.json")),
        "de" => Some(include_str!("../../../desktop-ui/src/locales/de.json")),
        "mk" => Some(include_str!("../../../desktop-ui/src/locales/mk.json")),
        "en" => Some(include_str!("../../../desktop-ui/src/locales/en.json")),
        _ => None,
    };
    let text = of(chosen).or_else(|| of(system)).unwrap_or(include_str!("../../../desktop-ui/src/locales/en.json"));
    let all: serde_json::Value = serde_json::from_str(text).unwrap_or_default();
    let word = |key: &str| all["shell"]["closing"][key].as_str().unwrap_or(key).to_string();
    Words { title: word("title"), text: word("text"), yes: word("yes"), no: word("no") }
}

/// The language of the system's own words.
#[cfg(windows)]
pub fn system_language() -> String {
    // (the primary language of a LANGID is its low 10 bits)
    match unsafe { windows_sys::Win32::Globalization::GetUserDefaultUILanguage() } & 0x3ff {
        0x02 => "bg",
        0x07 => "de",
        0x2f => "mk",
        _ => "en",
    }
    .into()
}
#[cfg(not(windows))]
pub fn system_language() -> String {
    ["LC_ALL", "LC_MESSAGES", "LANG"].iter().find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty())).unwrap_or_default()
}

#[cfg(test)]
#[path = "closing_tests.rs"]
mod tests;
