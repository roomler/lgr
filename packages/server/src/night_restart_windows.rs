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

// The Windows reader of the night restart and the installer will call this rule.
#![allow(dead_code)]

use crate::night_restart::Settings;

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
/// wrapping past midnight) is a free hour of `window`. An hour above 23, or a `start` equal to its
/// `end`, is no setting this rule understands: false.
pub fn keeps_window(hours: Hours, window: (u32, u32)) -> bool {
    if hours.start > 23 || hours.end > 23 {
        return false;
    }
    if hours.start == hours.end {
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
}
