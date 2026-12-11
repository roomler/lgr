//! The active hours Windows should hold for the maintenance window, and whether the hours it holds
//! still keep it.
//!
//! On Windows a replaced system file takes effect only when the machine restarts, and Windows
//! restarts the machine by itself only outside its active hours: two whole hours 0 to 23, the active
//! time running from `start` up to `end`, wrapping past midnight, [`MAX_ACTIVE_HOURS`] at most. The
//! server restarts nothing there. The installer writes the user setting so that the hours Windows
//! may restart in lie inside `UPDATE_WINDOW`, never when a policy sets them; the server reads what
//! Windows holds and says whose hours they are and whether they keep the window.
//! - **Free hours:** a whole hour (`h:00` up to `h+1:00`) is free when all of it lies inside the
//!   window. They follow one another, from the first whole hour at or after the window's start.
//! - **Wanted:** with six free hours or more, every other hour is active. With fewer, the rest would
//!   be more than Windows takes, so the active hours are the 18 that end where the free hours begin,
//!   and the hours after the free ones that Windows may then restart in are `exposed`.
//!
//! A look says in words what waits and why Windows may or may not restart the machine inside the
//! window ([`waiting`]), counts the nights the window was open while a restart waited ([`Waited`]),
//! and puts both into the status object, with the fields the Linux loop writes and the active hours
//! Windows holds ([`status`]).

// The Windows reader of the night restart and the installer will call this rule.
#![allow(dead_code)]

use crate::night_restart::{window_text, Settings, ALARM_NIGHTS};

/// Windows' limit: it takes 18 active hours at most, so it may restart the machine in six hours a
/// day at least.
pub const MAX_ACTIVE_HOURS: u32 = 18;

/// Whole hours of the day from `start` up to `end`, wrapping past midnight: the active hours Windows
/// holds, or the hours [`Wanted::exposed`] names. Read from Windows, either may be any number.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hours {
    pub start: u32,
    pub end: u32,
}

/// The active hours Windows should hold for a maintenance window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Wanted {
    pub hours: Hours,
    /// The hours Windows may still restart the machine in outside the window, when the window frees
    /// fewer than six whole hours. `None` when every hour it may restart in is free.
    pub exposed: Option<Hours>,
}

/// The active hours Windows should hold for `window` (`UPDATE_WINDOW`: minutes since local midnight,
/// from `start` up to `end`, wrapping when `end <= start`, the two different).
pub fn wanted(window: (u32, u32)) -> Wanted {
    let free = Free::of(window);
    if free.count >= MIN_RESTART_HOURS {
        return Wanted { hours: Hours { start: (free.first + free.count) % 24, end: free.first }, exposed: None };
    }
    let restart_end = (free.first + MIN_RESTART_HOURS) % 24;
    Wanted {
        hours: Hours { start: restart_end, end: free.first },
        exposed: Some(Hours { start: (free.first + free.count) % 24, end: restart_end }),
    }
}

/// Whether every hour Windows may restart the machine in under `hours` (from `end` up to `start`,
/// wrapping past midnight) is a free hour of `window`. An hour above 23, a `start` equal to its `end`,
/// or more than [`MAX_ACTIVE_HOURS`] active hours, which Windows does not take, is no setting this
/// rule understands: false.
pub fn keeps_window(hours: Hours, window: (u32, u32)) -> bool {
    if hours.start > 23 || hours.end > 23 {
        return false;
    }
    if hours.start == hours.end {
        return false;
    }
    if (hours.end + 24 - hours.start) % 24 > MAX_ACTIVE_HOURS {
        return false;
    }
    let free = Free::of(window);
    let restart = (hours.start + 24 - hours.end) % 24;
    (0..restart).all(|i| free.holds((hours.end + i) % 24))
}

/// Whose active hours Windows holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    /// A policy of the machine: Windows uses its hours whatever the user setting says.
    Policy,
    /// The user setting, as the installer recorded that it wrote it.
    Server,
    /// The user setting, other than what the installer recorded.
    User,
}

/// What the machine shows of its active hours.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Seen {
    /// The policy's hours, when a policy sets them.
    pub policy: Option<Hours>,
    /// The user setting.
    pub user: Option<Hours>,
    /// Windows moves the user setting by use (its smart adjustment is on).
    pub smart: bool,
    /// What the installer recorded that it wrote.
    pub wrote: Option<Hours>,
}

/// The active hours Windows holds, whose they are, and whether they keep the window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Held {
    pub hours: Hours,
    pub by: By,
    /// Every hour Windows may restart the machine in is a free hour of the window. Never while
    /// Windows may move the hours.
    pub keeps_window: bool,
    /// Windows may move the user setting by use: the hours it holds now may not be tonight's.
    pub moved: bool,
}

/// Whose active hours Windows holds and whether they keep `window`: a policy's when a policy sets
/// them, otherwise the user setting's. `None` when it holds neither.
pub fn held(seen: &Seen, window: (u32, u32)) -> Option<Held> {
    if let Some(hours) = seen.policy {
        return Some(Held { hours, by: By::Policy, keeps_window: keeps_window(hours, window), moved: false });
    }
    let hours = seen.user?;
    let by = if seen.wrote == Some(hours) { By::Server } else { By::User };
    let moved = seen.smart;
    Some(Held { hours, by, keeps_window: !moved && keeps_window(hours, window), moved })
}

/// What the installer does with the active hours.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Plan {
    /// `NIGHT_RESTART=off`: it writes nothing.
    Off,
    /// A policy sets the active hours (these): it writes nothing, as a policy is never overwritten.
    Policy(Hours),
    /// It writes these hours as the user setting, and records what it wrote.
    Write(Wanted),
}

/// What the installer does, from the night restart's settings and the policy's active hours when a
/// policy sets them.
pub fn plan(settings: Settings, policy: Option<Hours>) -> Plan {
    if !settings.enabled {
        return Plan::Off;
    }
    if let Some(hours) = policy {
        return Plan::Policy(hours);
    }
    Plan::Write(wanted(settings.window))
}

/// `06:00-22:00`: active hours in the form [`window_text`] gives a window.
pub fn hours_text(hours: Hours) -> String {
    format!("{:02}:00-{:02}:00", hours.start, hours.end)
}

/// What one look on Windows sees.
#[derive(Debug, Clone, Copy)]
pub struct Look<'a> {
    pub settings: Settings,
    /// The names of what Windows keeps to say that a restart of the machine waits: empty when none
    /// does.
    pub markers: &'a [String],
    /// The active hours Windows holds ([`held`]).
    pub held: Option<Held>,
    /// The night it is while the maintenance window is open (the date the window began), `None`
    /// while it is closed.
    pub tonight: Option<&'a str>,
}

/// What waits and why Windows may or may not restart the machine inside the maintenance window:
/// `None` when no marker says that a restart waits.
pub fn waiting(look: &Look) -> Option<String> {
    if look.markers.is_empty() {
        return None;
    }
    if !look.settings.enabled {
        return Some("NIGHT_RESTART=off: Windows restarts the machine by its own active hours".to_string());
    }
    let window = window_text(look.settings.window);
    let Some(held) = look.held else {
        return Some(format!(
            "{WAITS}; Windows shows no active hours, so it may restart outside the maintenance window, {window}"
        ));
    };
    let hours = hours_text(held.hours);
    let want = wanted(look.settings.window);
    Some(if held.by == By::Policy && !held.keeps_window {
        format!(
            "{WAITS}; the machine's policy sets active hours {hours}, so it may restart outside the \
             maintenance window, {window}"
        )
    } else if held.moved {
        format!(
            "{WAITS}; Windows moves its active hours by use (now {hours}), so it may restart outside the \
             maintenance window, {window}: {INSTALL_AGAIN}"
        )
    } else if held.keeps_window {
        format!("{WAITS} in the maintenance window, {window} (active hours {hours})")
    } else if let Some(exposed) = want.exposed.filter(|_| held.hours == want.hours) {
        format!(
            "{WAITS}; the maintenance window, {window}, frees fewer than the {MIN_RESTART_HOURS} whole hours \
             Windows needs, so it may also restart in {}",
            hours_text(exposed)
        )
    } else if held.by == By::Server {
        format!(
            "{WAITS}; the maintenance window changed since active hours {hours} were written, so it may \
             restart outside it, {window}: {INSTALL_AGAIN}"
        )
    } else {
        format!(
            "{WAITS}; its active hours {hours} were set on the machine, so it may restart outside the \
             maintenance window, {window}: {INSTALL_AGAIN}"
        )
    })
}

/// The words every text of a waiting restart begins with.
const WAITS: &str = "waits for Windows to restart the machine";

/// What the operator runs so that the installer writes the active hours again.
const INSTALL_AGAIN: &str = "run lgr-server service install again";

/// The nights the maintenance window was open while a restart of the machine waited: the Windows
/// counterpart of [`crate::night_restart::Blocked`]. A count and the last night only: bounded however
/// long it goes on.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Waited {
    nights: usize,
    last: Option<String>,
}

impl Waited {
    /// What one look saw. True on the night that raises the alarm. No marker any more clears it;
    /// `NIGHT_RESTART=off` and a closed window count nothing.
    pub fn note(&mut self, look: &Look) -> bool {
        if look.markers.is_empty() {
            *self = Self::default();
            return false;
        }
        match look.tonight {
            Some(night) if look.settings.enabled && self.last.as_deref() != Some(night) => {
                self.nights += 1;
                self.last = Some(night.to_string());
                self.nights == ALARM_NIGHTS
            }
            _ => false,
        }
    }

    pub fn nights(&self) -> usize {
        self.nights
    }

    /// From [`ALARM_NIGHTS`] nights on.
    pub fn alarm(&self) -> bool {
        self.nights >= ALARM_NIGHTS
    }
}

/// What the log says on the night [`Waited::note`] raises the alarm.
pub fn alarm_text() -> String {
    format!(
        "Windows has not restarted this machine in {ALARM_NIGHTS} nights of the maintenance window \
         although a restart waits: restart it at a quiet hour"
    )
}

/// The status object of a look: the fields the Linux loop writes, `libraries` the markers and
/// `processes` empty, and `activeHours`, the active hours Windows holds (null when it holds none).
pub fn status(
    look: &Look,
    waited: &Waited,
    since: Option<&str>,
    last: serde_json::Value,
    checked_at: &str,
) -> serde_json::Value {
    let active_hours = look.held.map(|held| {
        serde_json::json!({
            "start": held.hours.start,
            "end": held.hours.end,
            "by": match held.by {
                By::Policy => "policy",
                By::Server => "server",
                By::User => "user",
            },
            "keepsWindow": held.keeps_window,
            "moved": held.moved,
        })
    });
    serde_json::json!({
        "enabled": look.settings.enabled,
        "window": window_text(look.settings.window),
        "pending": !look.markers.is_empty(),
        "libraries": look.markers,
        "processes": [],
        "since": since,
        "waiting": waiting(look),
        "blockedNights": waited.nights(),
        "alarm": waited.alarm(),
        "last": last,
        "checkedAt": checked_at,
        "activeHours": active_hours,
    })
}

/// The fewest hours a day Windows may restart the machine in: the day less the most it takes active.
const MIN_RESTART_HOURS: u32 = 24 - MAX_ACTIVE_HOURS;

const MINUTES_PER_DAY: u32 = 24 * 60;

/// The free hours of a window: `count` whole hours from `first`, the first whole hour at or after its
/// start, wrapping past midnight. A window is never the whole day, so there are 23 at most.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Free {
    first: u32,
    count: u32,
}

impl Free {
    fn of((start, end): (u32, u32)) -> Self {
        let minutes = (end + MINUTES_PER_DAY - start) % MINUTES_PER_DAY;
        let to_first = (60 - start % 60) % 60;
        Self { first: start.div_ceil(60) % 24, count: minutes.saturating_sub(to_first) / 60 }
    }

    /// Is the hour `h` (0 to 23) one of them?
    fn holds(self, h: u32) -> bool {
        (h + 24 - self.first) % 24 < self.count
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::night_restart::window_text;
    use crate::updates::in_window;

    fn hm(h: u32, m: u32) -> u32 {
        h * 60 + m
    }

    fn span(start: u32, end: u32) -> Hours {
        Hours { start, end }
    }

    #[test]
    fn the_hours_windows_should_hold() {
        // (window, active hours, exposed hours)
        let cases = [
            ((hm(22, 0), hm(6, 0)), (6, 22), None),
            ((hm(23, 0), hm(4, 59)), (5, 23), Some((4, 5))),
            ((hm(22, 30), hm(5, 30)), (5, 23), None),
            ((hm(22, 30), hm(5, 0)), (5, 23), None),
            ((hm(0, 0), hm(6, 0)), (6, 0), None),
            ((hm(23, 0), hm(5, 0)), (5, 23), None),
            ((hm(23, 1), hm(5, 0)), (6, 0), Some((5, 6))),
            ((hm(1, 0), hm(5, 0)), (7, 1), Some((5, 7))),
            ((hm(22, 10), hm(22, 50)), (5, 23), Some((23, 5))),
            ((hm(6, 0), hm(5, 0)), (5, 6), None),
            ((hm(12, 0), hm(11, 59)), (11, 12), None),
            ((hm(22, 0), hm(5, 0)), (5, 22), None),
        ];
        for (window, (start, end), exposed) in cases {
            let want = Wanted { hours: span(start, end), exposed: exposed.map(|(s, e)| span(s, e)) };
            assert_eq!(wanted(window), want, "{}", window_text(window));
        }
    }

    #[test]
    fn whether_a_setting_keeps_the_window() {
        let default = (hm(22, 0), hm(6, 0));
        let late = (hm(22, 30), hm(5, 30));
        // (window, active hours, keeps the window)
        let cases = [
            (default, (6, 22), true),
            (default, (5, 22), true),
            (default, (7, 22), false),
            (default, (6, 21), false),
            (default, (8, 17), false),
            (default, (22, 6), false),
            (default, (6, 6), false),
            (default, (24, 6), false),
            (default, (30, 22), false),
            // 19 active hours, their five restart hours all free: more than Windows takes.
            (default, (4, 23), false),
            // 18, the most it takes.
            (late, (5, 23), true),
            (late, (5, 22), false),
        ];
        for (window, (start, end), keeps) in cases {
            let name = format!("{start:02} to {end:02} in {}", window_text(window));
            assert_eq!(keeps_window(span(start, end), window), keeps, "{name}");
        }
    }

    #[test]
    fn whose_hours_windows_holds() {
        let window = (hm(22, 0), hm(6, 0));
        let (ours, theirs) = (span(6, 22), span(8, 17));
        let seen = |policy, user, smart, wrote| Seen { policy, user, smart, wrote };
        let found = |hours, by, keeps_window, moved| Some(Held { hours, by, keeps_window, moved });
        let cases = [
            ("a policy over a user setting and smart", seen(Some(theirs), Some(ours), true, Some(ours)), found(theirs, By::Policy, false, false)),
            ("a policy that keeps the window", seen(Some(ours), Some(theirs), true, None), found(ours, By::Policy, true, false)),
            ("the user setting the server wrote", seen(None, Some(ours), false, Some(ours)), found(ours, By::Server, true, false)),
            ("another user setting", seen(None, Some(theirs), false, Some(ours)), found(theirs, By::User, false, false)),
            ("a user setting with nothing written", seen(None, Some(ours), false, None), found(ours, By::User, true, false)),
            ("smart on, the wanted hours", seen(None, Some(ours), true, Some(ours)), found(ours, By::Server, false, true)),
            ("neither", seen(None, None, true, Some(ours)), None),
        ];
        for (name, seen, want) in cases {
            assert_eq!(held(&seen, window), want, "{name}");
        }
    }

    #[test]
    fn what_the_installer_writes() {
        let default = Settings { enabled: true, window: (hm(22, 0), hm(6, 0)) };
        let off = Settings { enabled: false, ..default };
        let short = Settings { enabled: true, window: (hm(1, 0), hm(5, 0)) };
        let policy = span(8, 17);
        assert_eq!(plan(off, None), Plan::Off, "off");
        assert_eq!(plan(off, Some(policy)), Plan::Off, "off, with a policy");
        assert_eq!(plan(default, Some(policy)), Plan::Policy(policy), "a policy");
        assert_eq!(plan(default, None), Plan::Write(Wanted { hours: span(6, 22), exposed: None }), "the default window");
        let short_wanted = Wanted { hours: span(7, 1), exposed: Some(span(5, 7)) };
        assert_eq!(plan(short, None), Plan::Write(short_wanted), "a short window");
    }

    /// Every window on a 10-minute grid, judged from the definition of a free hour, minute by minute.
    #[test]
    fn every_window_of_a_sweep() {
        for start in (0..MINUTES_PER_DAY).step_by(10) {
            for end in (0..MINUTES_PER_DAY).step_by(10).filter(|&end| end != start) {
                let window = (start, end);
                let name = window_text(window);
                let free: [bool; 24] = std::array::from_fn(|h| {
                    let h = h as u32;
                    (h * 60..h * 60 + 60).all(|m| in_window(m, window))
                });
                let want = wanted(window);
                // An hour in a span of hours: the window's own half-open, wrapping rule.
                let active = |h: u32| in_window(h, (want.hours.start, want.hours.end));
                let exposed = |h: u32| want.exposed.is_some_and(|e| in_window(h, (e.start, e.end)));
                assert!(want.hours.start < 24 && want.hours.end < 24, "{name}: {want:?}");
                let count = (0..24).filter(|&h| active(h)).count();
                assert!((1..=18).contains(&count), "{name}: {count} active hours");
                assert_eq!(keeps_window(want.hours, window), want.exposed.is_none(), "{name}");
                for h in 0..24 {
                    let is_free = free[h as usize];
                    if exposed(h) {
                        assert!(!is_free && !active(h), "{name}: exposed {h} is free or active");
                    } else if !active(h) {
                        assert!(is_free, "{name}: {h} is neither active, exposed nor free");
                    }
                    assert!(!(is_free && active(h)), "{name}: free {h} is active");
                }
            }
        }
    }

    fn names(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    /// What the machine shows: the policy's hours, the user setting, smart adjustment, what was written.
    fn seen(policy: Option<(u32, u32)>, user: Option<(u32, u32)>, smart: bool, wrote: Option<(u32, u32)>) -> Seen {
        let hours = |h: Option<(u32, u32)>| h.map(|(start, end)| span(start, end));
        Seen { policy: hours(policy), user: hours(user), smart, wrote: hours(wrote) }
    }

    /// A look with the night restart on or off, on `window`, through what `held` makes of `shown`.
    fn look<'a>(on: bool, window: (u32, u32), markers: &'a [String], shown: &Seen, tonight: Option<&'a str>) -> Look<'a> {
        Look { settings: Settings { enabled: on, window }, markers, held: held(shown, window), tonight }
    }

    #[test]
    fn what_a_waiting_restart_says() {
        let default = (hm(22, 0), hm(6, 0));
        let short = (hm(23, 0), hm(4, 59));
        let marked = names(&["PendingFileRenameOperations"]);
        let off = "NIGHT_RESTART=off: Windows restarts the machine by its own active hours";
        // (case, window, what the machine shows, the words with a marker and the night restart on)
        let cases = [
            ("no active hours", default, seen(None, None, true, Some((6, 22))),
             "waits for Windows to restart the machine; Windows shows no active hours, so it may restart outside the maintenance window, 22:00-06:00"),
            ("a policy that does not keep the window", default, seen(Some((8, 17)), Some((6, 22)), false, Some((6, 22))),
             "waits for Windows to restart the machine; the machine's policy sets active hours 08:00-17:00, so it may restart outside the maintenance window, 22:00-06:00"),
            ("a policy, smart adjustment on", default, seen(Some((8, 17)), Some((6, 22)), true, Some((6, 22))),
             "waits for Windows to restart the machine; the machine's policy sets active hours 08:00-17:00, so it may restart outside the maintenance window, 22:00-06:00"),
            ("a policy that keeps the window, smart adjustment on", default, seen(Some((5, 22)), None, true, None),
             "waits for Windows to restart the machine in the maintenance window, 22:00-06:00 (active hours 05:00-22:00)"),
            ("hours Windows moves", default, seen(None, Some((6, 22)), true, Some((6, 22))),
             "waits for Windows to restart the machine; Windows moves its active hours by use (now 06:00-22:00), so it may restart outside the maintenance window, 22:00-06:00: run lgr-server service install again"),
            ("the wanted hours, moved", short, seen(None, Some((5, 23)), true, Some((5, 23))),
             "waits for Windows to restart the machine; Windows moves its active hours by use (now 05:00-23:00), so it may restart outside the maintenance window, 23:00-04:59: run lgr-server service install again"),
            ("the server's hours that keep the window", default, seen(None, Some((6, 22)), false, Some((6, 22))),
             "waits for Windows to restart the machine in the maintenance window, 22:00-06:00 (active hours 06:00-22:00)"),
            ("the user's hours that keep the window", default, seen(None, Some((5, 22)), false, None),
             "waits for Windows to restart the machine in the maintenance window, 22:00-06:00 (active hours 05:00-22:00)"),
            ("fewer than six free hours, the server's", short, seen(None, Some((5, 23)), false, Some((5, 23))),
             "waits for Windows to restart the machine; the maintenance window, 23:00-04:59, frees fewer than the 6 whole hours Windows needs, so it may also restart in 04:00-05:00"),
            ("fewer than six free hours, the user's", short, seen(None, Some((5, 23)), false, None),
             "waits for Windows to restart the machine; the maintenance window, 23:00-04:59, frees fewer than the 6 whole hours Windows needs, so it may also restart in 04:00-05:00"),
            ("the server's hours for another window", default, seen(None, Some((8, 2)), false, Some((8, 2))),
             "waits for Windows to restart the machine; the maintenance window changed since active hours 08:00-02:00 were written, so it may restart outside it, 22:00-06:00: run lgr-server service install again"),
            ("the same hours not recorded as written", default, seen(None, Some((8, 2)), false, Some((6, 22))),
             "waits for Windows to restart the machine; its active hours 08:00-02:00 were set on the machine, so it may restart outside the maintenance window, 22:00-06:00: run lgr-server service install again"),
            ("the user's hours in a short window", short, seen(None, Some((8, 2)), false, None),
             "waits for Windows to restart the machine; its active hours 08:00-02:00 were set on the machine, so it may restart outside the maintenance window, 23:00-04:59: run lgr-server service install again"),
        ];
        for (case, window, shown, words) in cases {
            assert_eq!(waiting(&look(true, window, &marked, &shown, None)).as_deref(), Some(words), "{case}");
            assert_eq!(waiting(&look(false, window, &marked, &shown, None)).as_deref(), Some(off), "{case}, off");
            assert_eq!(waiting(&look(true, window, &[], &shown, None)), None, "{case}, no marker");
            assert_eq!(waiting(&look(false, window, &[], &shown, None)), None, "{case}, off, no marker");
        }
    }

    #[test]
    fn seven_nights_raise_the_alarm_once() {
        let window = (hm(22, 0), hm(6, 0));
        let marked = names(&["RebootRequired"]);
        let shown = seen(None, Some((6, 22)), false, Some((6, 22)));
        let nights: Vec<String> = (1..=ALARM_NIGHTS + 2).map(|day| format!("2026-12-{day:02}")).collect();
        let mut waited = Waited::default();
        for (i, night) in nights.iter().enumerate() {
            let count = i + 1;
            let raised = waited.note(&look(true, window, &marked, &shown, Some(night)));
            assert_eq!(raised, count == ALARM_NIGHTS, "night {count} raises the alarm");
            assert_eq!(waited.nights(), count, "night {count} counted");
            assert_eq!(waited.alarm(), count >= ALARM_NIGHTS, "night {count} alarms");
        }
        assert_eq!(
            alarm_text(),
            "Windows has not restarted this machine in 7 nights of the maintenance window although a restart \
             waits: restart it at a quiet hour"
        );
    }

    #[test]
    fn what_counts_a_night() {
        let window = (hm(22, 0), hm(6, 0));
        let marked = names(&["RebootRequired"]);
        let shown = seen(None, Some((6, 22)), false, Some((6, 22)));
        let night = |on: bool, markers: &[String], tonight: Option<&str>, waited: &mut Waited| {
            waited.note(&look(on, window, markers, &shown, tonight))
        };
        let mut waited = Waited::default();
        for _ in 0..3 {
            night(true, &marked, Some("2026-12-01"), &mut waited);
        }
        assert_eq!(waited.nights(), 1, "the same night three times");
        assert!(!night(true, &marked, None, &mut waited), "a closed window");
        assert_eq!(waited.nights(), 1, "a closed window");
        night(true, &marked, Some("2026-12-01"), &mut waited);
        assert_eq!(waited.nights(), 1, "the night before the closed window");
        night(true, &marked, Some("2026-12-02"), &mut waited);
        assert_eq!(waited.nights(), 2, "the night after the closed window");
        assert!(!night(false, &marked, Some("2026-12-03"), &mut waited), "off");
        assert_eq!(waited.nights(), 2, "off");
        assert!(!night(true, &[], Some("2026-12-03"), &mut waited), "no marker");
        assert_eq!(waited, Waited::default(), "no marker");
        night(true, &marked, Some("2026-12-02"), &mut waited);
        assert_eq!(waited.nights(), 1, "the last night again after no marker");
    }

    #[test]
    fn the_status_of_a_look() {
        let window = (hm(22, 0), hm(6, 0));
        let marked = names(&["PendingFileRenameOperations", "RebootRequired"]);
        let server = seen(None, Some((6, 22)), false, Some((6, 22)));
        let mut waited = Waited::default();
        for night in ["2026-12-01", "2026-12-02"] {
            waited.note(&look(true, window, &marked, &server, Some(night)));
        }
        let at = "2026-12-03T07:00:00Z";
        let last = serde_json::json!({ "at": "2026-11-30T02:00:00Z", "ok": true });
        assert_eq!(
            status(&look(true, window, &marked, &server, None), &waited, Some("2026-12-01T22:10:00Z"), last, at),
            serde_json::json!({
                "enabled": true,
                "window": "22:00-06:00",
                "pending": true,
                "libraries": ["PendingFileRenameOperations", "RebootRequired"],
                "processes": [],
                "since": "2026-12-01T22:10:00Z",
                "waiting": "waits for Windows to restart the machine in the maintenance window, 22:00-06:00 (active hours 06:00-22:00)",
                "blockedNights": 2,
                "alarm": false,
                "last": { "at": "2026-11-30T02:00:00Z", "ok": true },
                "checkedAt": "2026-12-03T07:00:00Z",
                "activeHours": { "start": 6, "end": 22, "by": "server", "keepsWindow": true, "moved": false },
            }),
            "a waiting look"
        );
        assert_eq!(
            status(&look(true, window, &[], &server, None), &Waited::default(), None, serde_json::Value::Null, at),
            serde_json::json!({
                "enabled": true,
                "window": "22:00-06:00",
                "pending": false,
                "libraries": [],
                "processes": [],
                "since": null,
                "waiting": null,
                "blockedNights": 0,
                "alarm": false,
                "last": null,
                "checkedAt": "2026-12-03T07:00:00Z",
                "activeHours": { "start": 6, "end": 22, "by": "server", "keepsWindow": true, "moved": false },
            }),
            "a quiet look"
        );
        let none = seen(None, None, false, None);
        let of = |shown: &Seen, waited: &Waited| {
            status(&look(true, window, &marked, shown, None), waited, None, serde_json::Value::Null, at)
        };
        assert_eq!(of(&none, &waited)["activeHours"], serde_json::Value::Null, "no active hours");
        assert_eq!(of(&none, &waited)["processes"], serde_json::json!([]), "no active hours");
        // (case, what the machine shows, the active hours in the status)
        let cases = [
            ("a policy", seen(Some((8, 17)), Some((6, 22)), true, None), (8, 17, "policy", false, false)),
            ("the user's", seen(None, Some((5, 22)), false, Some((6, 22))), (5, 22, "user", true, false)),
            ("moved", seen(None, Some((6, 22)), true, Some((6, 22))), (6, 22, "server", false, true)),
        ];
        for (case, shown, (start, end, by, keeps, moved)) in cases {
            assert_eq!(
                of(&shown, &waited)["activeHours"],
                serde_json::json!({ "start": start, "end": end, "by": by, "keepsWindow": keeps, "moved": moved }),
                "{case}"
            );
        }
        for night in ["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"] {
            waited.note(&look(true, window, &marked, &server, Some(night)));
        }
        let alarmed = of(&server, &waited);
        assert_eq!((&alarmed["blockedNights"], &alarmed["alarm"]), (&serde_json::json!(7), &serde_json::json!(true)), "seven nights");
    }
}
