//! What the hub has heard of this till, and whether a report is due because that is no longer so (#1740).
//!
//! A report says the same few things each time: the till's window, the fetched version that waits, until when the
//! till is in use, the version it can go back to. Each was told where somebody thought of it, and the wait and the
//! way back only as the presence socket authenticated. So nobody says "this changed, report" any more: every report
//! is made here (`compose`), which notes what it said, and says whether the hub has it (`ends`), and the reporter
//! compares that with the till as it is (`due`). ⚠ A new thing a report says, that can change while the socket is up, goes in `Said`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use crate::update::{self, ReportExtras, UpdateWait, WindowWord};

/// A report that failed is sent again after this long, while the hub's socket is up. While they go on failing, after
/// as long again as they have failed (#1745), and never later than `AGAIN_AT_MOST_SECS`.
pub const AGAIN_SECS: i64 = 30;
pub const AGAIN_AT_MOST_SECS: i64 = 300;
/// The first report is the connection's own. This long without one, the reporter makes it.
pub const FIRST_SECS: i64 = 30;
/// A report with no end after this long counts as failed: two credentials and the report, twice, take less.
const NO_END_SECS: i64 = 150;

/// What a report says of the till that can change with no new connection.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Said {
    window: Option<WindowWord>,
    /// ⚠ Without its `busy_secs`, which is another number at every look (`busy_until` is what moves).
    wait: Option<UpdateWait>,
    busy_until: Option<i64>,
    way_back_to: Option<String>,
}

impl Said {
    pub fn of(e: &ReportExtras, now: i64) -> Self {
        Self {
            window: e.window.clone(),
            busy_until: e.update_wait.as_ref().and_then(|w| w.busy_secs).map(|s| now + s),
            wait: e.update_wait.clone().map(|w| UpdateWait { busy_secs: None, ..w }),
            way_back_to: e.way_back_to.clone(),
        }
    }

    /// For the till's log.
    pub fn in_words(&self) -> String {
        let window = if self.window.as_ref().is_some_and(|w| w.open) { "open" } else { "closed" };
        let waits = self.wait.as_ref().map_or("nothing waits".into(), |w| {
            format!("{} waits{}{}", w.version, if w.start_install { " for the next start" } else { "" }, if self.busy_until.is_some() { ", the till in use" } else { "" })
        });
        format!("window {window}, {waits}, way back {}", self.way_back_to.as_deref().unwrap_or("none"))
    }
}

#[derive(Default)]
struct Last {
    /// The latest report's own number here. ⚠ Not its `seq`, which begins again with its file.
    n: u64,
    said: Option<Said>,
    /// From when it is sent again. `None`: the hub has it.
    again_at: Option<i64>,
    /// Since when no report was had. `None`: the last one was, or a new connection begins anew.
    fails_since: Option<i64>,
}

pub struct Told {
    last: Mutex<Last>,
    /// Held while a report looks at the till (`compose`).
    composed: Mutex<()>,
    out: AtomicBool,
}

pub static HERE: Told = Told::new();

impl Told {
    pub const fn new() -> Self {
        Self { last: Mutex::new(Last { n: 0, said: None, again_at: None, fails_since: None }), composed: Mutex::new(()), out: AtomicBool::new(false) }
    }

    fn last(&self) -> std::sync::MutexGuard<'_, Last> {
        self.last.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The one way a report is made: `make` draws its `seq` and looks at the till. With it its number here, for `ends`.
    /// ⚠ One at a time, whoever reports: of two made at once the one with the higher `seq` looked last and is the one
    /// noted, so the hub, which keeps the higher `seq`, and this till keep the same one (#1740, #1745).
    pub fn compose(&self, now: impl FnOnce() -> i64, make: impl FnOnce() -> ReportExtras) -> (ReportExtras, u64) {
        let _one = self.composed.lock().unwrap_or_else(|p| p.into_inner());
        let extras = make();
        let now = now();
        let n = self.begins(Said::of(&extras, now), now);
        (extras, n)
    }

    /// A report that says `said` goes out: what the hub knows once it is there. Its number, for `ends`.
    fn begins(&self, said: Said, now: i64) -> u64 {
        let mut l = self.last();
        *l = Last { n: l.n + 1, said: Some(said), again_at: Some(now + NO_END_SECS), fails_since: l.fails_since };
        l.n
    }

    /// The hub has that report, or it failed. ⚠ A failed one may have reached the hub all the same, so it is sent
    /// again even when the till is again as it was before it. An older report's end says nothing of a newer one.
    pub fn ends(&self, n: u64, had: bool, now: i64) {
        let mut l = self.last();
        if l.n != n {
            return;
        }
        l.fails_since = if had { None } else { l.fails_since.or(Some(now)) };
        l.again_at = l.fails_since.map(|since| now + (now - since).clamp(AGAIN_SECS, AGAIN_AT_MOST_SECS));
    }

    /// Its presence socket has just authenticated: what failed before says nothing of this connection.
    pub fn connects(&self) {
        self.last().fails_since = None;
    }

    /// Is a report due, the till being as `is`? `connected`: its presence socket is up. `in_hand`: a turn is asked
    /// for or an install begins, whose own words say that nothing waits.
    pub fn due(&self, is: &Said, connected: bool, in_hand: bool, now: i64) -> bool {
        let mut l = self.last();
        let again = l.again_at.is_some_and(|at| now >= at);
        let Some(said) = &l.said else {
            l.again_at = l.again_at.or(Some(now + FIRST_SECS));
            return again;
        };
        let moved = said.wait != is.wait || said.way_back_to != is.way_back_to;
        said.window != is.window || update::busy_moved(said.busy_until, is.busy_until) || (!in_hand && (moved || (again && connected)))
    }

    /// The one report of a change that is under way. `None`: one is, and the next look comes in a second.
    pub fn take(&self) -> Option<Out<'_>> {
        (!self.out.swap(true, Ordering::SeqCst)).then_some(Out(self))
    }
}

/// `Told::take`, for as long as it lives.
pub struct Out<'a>(&'a Told);

impl Drop for Out<'_> {
    fn drop(&mut self) {
        self.0.out.store(false, Ordering::SeqCst);
    }
}

/// Seconds since the shell first asked. ⚠ Never the till's clock, which a correction moves.
pub fn now() -> i64 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    START.get_or_init(std::time::Instant::now).elapsed().as_secs() as i64
}

#[cfg(test)]
#[path = "told_tests.rs"]
mod tests;
