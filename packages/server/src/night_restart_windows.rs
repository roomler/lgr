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

//!
//! FR-20.130 (#1103): what a look reads, and what the installer writes, is the registry's ([`Registry`]):
//! - **A restart waits** while one of [`MARKERS`]' keys exists. ⚠ A key that cannot be read is said
//!   (`unread`, and the words of `waiting`), never taken for "nothing waits".
//! - **An install alone writes the active hours** ([`keep_hours`]), elevated, and never over a policy: not
//!   when one sets them, and not when it cannot tell. `service install` always does, the MSI's own when
//!   [`package_sets`] says so. It records what it wrote beside the service ([`RECORD`]), where the service's
//!   own account cannot change it.
//! - ⚠ **Two settings of the hours may stand side by side** ([`CHOICE_START`]). Where they differ, the hours
//!   are never said to keep the window.
//! - **The restart that was taken** is recorded in `state/night-restart.json` ([`Kept`]): a start of the
//!   server that finds the machine started since a restart was seen waiting says when, and whether that was
//!   in the window (`last`).

#![cfg_attr(not(windows), allow(dead_code))]

use std::path::PathBuf;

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
    /// The hours of [`CHOICE_START`] and [`CHOICE_END`], where they are other than the user setting's.
    pub choice: Option<Hours>,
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
    /// The hours of a second setting beside `hours`: which of the two Windows follows is not certain.
    pub other: Option<Hours>,
    /// Windows may move the user setting by use: the hours it holds now may not be tonight's.
    pub moved: bool,
}

/// Whose active hours Windows holds and whether they keep `window`: a policy's when a policy sets
/// them, otherwise the user setting's, in doubt while a second one differs. `None` when it holds none.
pub fn held(seen: &Seen, window: (u32, u32)) -> Option<Held> {
    if let Some(hours) = seen.policy {
        return Some(Held { hours, by: By::Policy, keeps_window: keeps_window(hours, window), other: None, moved: false });
    }
    let other = seen.choice;
    let hours = seen.user.or(other)?;
    let by = if seen.wrote == Some(hours) { By::Server } else { By::User };
    let moved = seen.smart;
    Some(Held { hours, by, keeps_window: !moved && other.is_none() && keeps_window(hours, window), other, moved })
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
    let want = wanted(look.settings.window);
    // ⚠ The hours to set, never a command: `service install` on a server that is set up sets the rights of its
    // whole data directory again.
    let set = format!("set Windows' active hours to {}", hours_text(want.hours));
    let Some(held) = look.held else {
        return Some(format!(
            "{WAITS}; Windows shows no active hours, so it may restart outside the maintenance window, {window}: {set}"
        ));
    };
    let hours = hours_text(held.hours);
    Some(if held.by == By::Policy && !held.keeps_window {
        format!(
            "{WAITS}; the machine's policy sets active hours {hours}, so it may restart outside the \
             maintenance window, {window}"
        )
    } else if let Some(other) = held.other {
        let doubt = if other == held.hours { format!("that Windows follows its active hours {hours}") } else { format!("which active hours Windows follows, {hours} or {}", hours_text(other)) };
        format!("{WAITS}; it is not certain {doubt}, so it may restart outside the maintenance window, {window}: {set}")
    } else if held.moved {
        format!(
            "{WAITS}; Windows moves its active hours by use (now {hours}), so it may restart outside the \
             maintenance window, {window}: {set}"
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
             restart outside it, {window}: {set}"
        )
    } else {
        format!(
            "{WAITS}; its active hours {hours} were set on the machine, so it may restart outside the \
             maintenance window, {window}: {set}"
        )
    })
}

/// The words every text of a waiting restart begins with.
const WAITS: &str = "waits for Windows to restart the machine";

/// The nights the maintenance window was open while a restart of the machine waited: the Windows
/// counterpart of [`crate::night_restart::Blocked`]. A count and the last night only: bounded however
/// long it goes on. Kept with the wait they are of ([`Waiting`]). ⚠ Only a night the server ran in is counted: a
/// computer that is off all through the window counts none, and the page says since when a restart waits.
#[derive(Debug, Default, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(default)]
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
            "other": held.other.map(|h| serde_json::json!({ "start": h.start, "end": h.end })),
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

/// What is asked of the registry's `HKEY_LOCAL_MACHINE`. An `Err` says in words what failed.
pub trait Registry {
    fn has_key(&self, key: &str) -> Result<bool, String>;
    /// A number, or `None` when the key or the value is not there.
    fn number(&self, key: &str, value: &str) -> Result<Option<u32>, String>;
    /// Write a number, its key made if it is missing.
    fn write(&mut self, key: &str, value: &str, number: u32) -> Result<(), String>;
}

/// The keys that exist while a restart of the machine waits, with the name each is said by.
///
/// ⚠ A convention every management tool reads, not a documented contract. A Windows 11 guest made the second when a
/// feature that needs a restart was turned on; the first takes a real update, and was not seen yet. The first is Windows Update's, the second the servicing stack's. Never
/// `PendingFileRenameOperations`: installers leave entries there, and it would wait for ever.
pub const MARKERS: [(&str, &str); 2] = [
    ("RebootRequired", r"SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired"),
    ("RebootPending", r"SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending"),
];
/// The active hours a person sets, or this installer. ⚠ Any account of the machine may write them (`Users` may set
/// values of this key), the Settings page without an administrator's rights, and the service's own account too.
const USER_HOURS: &str = r"SOFTWARE\Microsoft\WindowsUpdate\UX\Settings";
/// The machine's policy, in force while `SetActiveHours` is 1.
const POLICY: &str = r"SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate";
/// The policy of a device management service (MDM), in force while it names the hours.
const DEVICE_POLICY: &str = r"SOFTWARE\Microsoft\PolicyManager\current\device\Update";
/// What the installer wrote: beside the service, whose key only an administrator changes, and which goes
/// with the service.
pub const RECORD: &str = r"SYSTEM\CurrentControlSet\Services\LGRServer\Parameters";
const START: &str = "ActiveHoursStart";
const END: &str = "ActiveHoursEnd";
/// Hours beside those, which Windows 11's own update handler (`MusUpdateHandlers1.dll`) names too. The
/// Settings page writes both, always the same, and shows the first where the second is missing. ⚠ Which of the two
/// Windows follows where they differ was not shown, so the status says then that it is not certain, and the
/// installer leaves these alone.
const CHOICE_START: &str = "UserChoiceActiveHoursStart";
const CHOICE_END: &str = "UserChoiceActiveHoursEnd";
/// Whether Windows moves the active hours by use.
const SMART: &str = "SmartActiveHoursState";
/// [`SMART`] as Windows 11's Settings page writes it (build 26200): 0 for *Manually*, 1 for *Automatically*. It shows a 2
/// as *Manually* too.
const SMART_OFF: u32 = 0;
const SMART_ON: u32 = 1;

/// The restart markers: the names of those that exist, and why one could not be read.
pub fn read_markers(registry: &dyn Registry) -> (Vec<String>, Option<String>) {
    let (mut found, mut unread) = (vec![], None);
    for (name, key) in MARKERS {
        match registry.has_key(key) {
            Ok(true) => found.push(name.to_string()),
            Ok(false) => {}
            Err(e) => unread = Some(e),
        }
    }
    (found, unread)
}

fn hours_at(registry: &dyn Registry, key: &str) -> Result<Option<Hours>, String> {
    Ok(registry.number(key, START)?.zip(registry.number(key, END)?).map(|(start, end)| Hours { start, end }))
}

/// The active hours a policy sets, when one does. An `Err` too when it says that it sets them and not
/// which, or names one of the two: they are not the server's to write then.
pub fn read_policy(registry: &dyn Registry) -> Result<Option<Hours>, String> {
    if registry.number(POLICY, "SetActiveHours")? == Some(1) {
        return policy_hours(registry, POLICY)?.map(Some).ok_or_else(|| "the machine's policy sets active hours and does not say which".to_string());
    }
    policy_hours(registry, DEVICE_POLICY)
}

fn policy_hours(registry: &dyn Registry, key: &str) -> Result<Option<Hours>, String> {
    match (registry.number(key, START)?, registry.number(key, END)?) {
        (None, None) => Ok(None),
        (Some(start), Some(end)) => Ok(Some(Hours { start, end })),
        _ => Err("the machine's policy names one of its two active hours".to_string()),
    }
}

/// The second setting of the hours ([`CHOICE_START`]), where it is other than `user`, the one beside it. An hour
/// it does not name is the other's.
pub fn read_choice(registry: &dyn Registry, user: Option<Hours>) -> Result<Option<Hours>, String> {
    let (start, end) = (registry.number(USER_HOURS, CHOICE_START)?, registry.number(USER_HOURS, CHOICE_END)?);
    if start.is_none() && end.is_none() {
        return Ok(None);
    }
    let choice = start.or(user.map(|h| h.start)).zip(end.or(user.map(|h| h.end))).map(|(start, end)| Hours { start, end });
    Ok(choice.filter(|c| Some(*c) != user))
}

/// What the machine shows of its active hours.
pub fn read_hours(registry: &dyn Registry) -> Result<Seen, String> {
    let user = hours_at(registry, USER_HOURS)?;
    Ok(Seen {
        policy: read_policy(registry)?,
        user,
        choice: read_choice(registry, user)?,
        // ⚠ A Windows that holds none is shown as *Automatically*: hours without it may be moved.
        smart: registry.number(USER_HOURS, SMART)?.is_none_or(|n| n == SMART_ON),
        wrote: hours_at(registry, RECORD)?,
    })
}

/// What the installer does: [`plan`], from what the registry says of a policy, written and recorded.
/// The record last: hours half written are never taken for the server's.
pub fn keep_hours(registry: &mut dyn Registry, settings: Settings) -> Result<Plan, String> {
    // Nothing is even asked of a machine whose operator turned it off.
    let policy = if settings.enabled { read_policy(registry)? } else { None };
    let plan = plan(settings, policy);
    if let Plan::Write(Wanted { hours, .. }) = plan {
        registry.write(USER_HOURS, SMART, SMART_OFF)?;
        for key in [USER_HOURS, RECORD] {
            registry.write(key, START, hours.start)?;
            registry.write(key, END, hours.end)?;
        }
    }
    Ok(plan)
}

/// Whether a package's install sets the hours: a first one does, one on a machine whose server never recorded any
/// (its version was from before this), and one after `UPDATE_WINDOW` was changed, while the hours are still the
/// ones the server wrote. ⚠ Never where somebody changed anything of them since: theirs stay, and the
/// status page says whose they are. What cannot be read is no reason to write.
pub fn package_sets(registry: &dyn Registry, settings: Settings, first: bool) -> bool {
    if first {
        return true;
    }
    match hours_at(registry, RECORD) {
        Err(_) => false,
        Ok(None) => true,
        Ok(Some(wrote)) => {
            let untouched = |held: Held| held.by == By::Server && !held.moved && held.other.is_none();
            wrote != wanted(settings.window).hours && read_hours(registry).is_ok_and(|seen| held(&seen, settings.window).is_some_and(untouched))
        }
    }
}

/// What an install says it did. `other`: the second setting of the hours, where the machine holds one.
pub fn plan_text(plan: &Plan, settings: Settings, other: Option<Hours>) -> String {
    let window = window_text(settings.window);
    match plan {
        Plan::Off => "NIGHT_RESTART=off: Windows' active hours are left as they are".to_string(),
        Plan::Policy(hours) => format!("The machine's policy sets Windows' active hours, {}: they are left as they are", hours_text(*hours)),
        Plan::Write(Wanted { hours, .. }) if other.is_some_and(|o| o != *hours) => format!(
            "Windows' active hours are now {now}, and the machine holds a second setting of them, {}: it is not certain which Windows follows. \
             Set Windows' active hours to {now} in its own settings",
            hours_text(other.unwrap_or(*hours)),
            now = hours_text(*hours)
        ),
        Plan::Write(Wanted { hours, exposed: None }) => format!("Windows' active hours are now {}, so it restarts the machine in the maintenance window, {window}", hours_text(*hours)),
        Plan::Write(Wanted { hours, exposed: Some(exposed) }) => format!(
            "Windows' active hours are now {}. The maintenance window, {window}, frees fewer than the {MIN_RESTART_HOURS} whole hours Windows needs, so it may also restart the machine in {}",
            hours_text(*hours),
            hours_text(*exposed)
        ),
    }
}

/// What the server keeps of the machine's restarts, in `state/night-restart.json`.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Kept {
    /// A restart that was seen waiting.
    pub waiting: Option<Waiting>,
    /// The last restart of the machine that one waited for.
    pub last: Option<Restarted>,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Waiting {
    /// RFC 3339, UTC: first seen.
    pub since: String,
    pub libraries: Vec<String>,
    /// The nights counted since then. It ends with the wait: a restart of the machine that was taken ends both.
    pub waited: Waited,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Restarted {
    /// The night of the maintenance window it fell in, empty outside it.
    pub night: String,
    /// RFC 3339, UTC: when the machine started.
    pub at: String,
    pub in_window: bool,
    pub libraries: Vec<String>,
}

/// The clock of a look: now, when the machine started, and the local date and minutes since midnight.
#[derive(Debug, Clone, Copy)]
pub struct Moment {
    pub now: time::OffsetDateTime,
    pub started: time::OffsetDateTime,
    pub local: Option<(time::Date, u32)>,
}

impl Moment {
    /// The night of `window` the machine started in, by the zone's offset of now.
    fn night_started(&self, window: (u32, u32)) -> Option<time::Date> {
        let (date, minutes) = self.local?;
        let local = time::PrimitiveDateTime::new(date, time::Time::from_hms(u8::try_from(minutes / 60).ok()?, u8::try_from(minutes % 60).ok()?, 0).ok()?);
        let then = local - (self.now - self.started);
        crate::updates::window_day(then.date(), u32::from(then.hour()) * 60 + u32::from(then.minute()), window)
    }
}

fn rfc3339(at: time::OffsetDateTime) -> String {
    at.format(&time::format_description::well_known::Rfc3339).unwrap_or_default()
}

/// The looks of one start of the server.
pub struct Nights {
    settings: Settings,
    file: PathBuf,
    kept: Kept,
    waited: Waited,
    /// Only a start of the server can follow one of the machine.
    first: bool,
    told: Option<String>,
}

impl Nights {
    pub fn new(settings: Settings, file: PathBuf) -> Self {
        let kept = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Kept>(&t).ok()).unwrap_or_default();
        let waited = kept.waiting.as_ref().map(|w| w.waited.clone()).unwrap_or_default();
        Self { settings, file, kept, waited, first: true, told: None }
    }

    /// One look at the registry, and the status after it.
    pub fn look(&mut self, registry: &dyn Registry, moment: &Moment) -> serde_json::Value {
        let (markers, mut unread) = read_markers(registry);
        // A marker found is a restart that waits, whatever became of the other. None found and one unread
        // is no answer: nothing is concluded, counted or forgotten.
        let unknown = if markers.is_empty() { unread.clone() } else { None };
        let (held, hours_unread) = match read_hours(registry) {
            Ok(seen) => (held(&seen, self.settings.window), None),
            Err(e) => (None, Some(e)),
        };
        let before = self.kept.clone();
        if std::mem::take(&mut self.first) {
            self.restarted_since(moment);
        }
        let tonight = moment.local.and_then(|(date, minutes)| crate::updates::window_day(date, minutes, self.settings.window)).map(|d| d.to_string());
        let look = Look { settings: self.settings, markers: &markers, held, tonight: tonight.as_deref() };
        if unknown.is_none() {
            if markers.is_empty() {
                self.kept.waiting = None;
            } else {
                let waiting = self.kept.waiting.get_or_insert_with(|| {
                    tracing::warn!(markers = ?markers, window = %window_text(self.settings.window), "a restart of this machine waits: Windows takes it, never the server");
                    Waiting { since: rfc3339(moment.now), ..Waiting::default() }
                });
                waiting.libraries = markers.clone();
            }
            if self.waited.note(&look) {
                tracing::warn!("{}", alarm_text());
            }
            if let Some(waiting) = &mut self.kept.waiting {
                waiting.waited = self.waited.clone();
            }
        }
        if self.kept != before {
            let written = serde_json::to_vec_pretty(&self.kept).map_err(anyhow::Error::from).and_then(|bytes| crate::config::write_durable(&self.file, &bytes, 0o644));
            if let Err(e) = written {
                tracing::error!(error = %format!("{e:#}"), file = %self.file.display(), "what this server knows of the machine's restarts could not be recorded");
            }
        }
        let since = self.kept.waiting.as_ref().map(|w| w.since.clone());
        let last = serde_json::to_value(&self.kept.last).unwrap_or_default();
        let mut said = status(&look, &self.waited, since.as_deref(), last, &rfc3339(moment.now));
        if let Some(why) = &unknown {
            // ⚠ `pending`, though it is not known: the health frame and the status page say nothing of a
            // restart that is not, and an unread look must not pass for a quiet one. `unread` tells them apart.
            said["pending"] = true.into();
            said["waiting"] = format!("this server cannot tell whether Windows waits to restart the machine: {why}").into();
        } else if let Some(why) = hours_unread.as_ref().filter(|_| !markers.is_empty() && self.settings.enabled) {
            said["waiting"] = format!("{WAITS}; its active hours cannot be read, so it may restart outside the maintenance window, {}: {why}", window_text(self.settings.window)).into();
        }
        if let Some(why) = hours_unread {
            unread = Some(unread.map_or(why.clone(), |u| format!("{u}; {why}")));
        }
        said["unread"] = unread.clone().into();
        if self.told != unread {
            match &unread {
                Some(why) => tracing::warn!("{why}: what this server says of a restart of the machine is not certain"),
                None => tracing::info!("what Windows says of a restart of the machine is read again"),
            }
            self.told = unread;
        }
        said
    }

    /// The machine started since a restart was seen waiting: that restart was taken, whoever took it. ⚠ By the clock: one
    /// put forward by more than the time from that start to the sighting, and a start of the server then, read as one.
    fn restarted_since(&mut self, moment: &Moment) {
        let Some(waiting) = &self.kept.waiting else { return };
        let since = time::OffsetDateTime::parse(&waiting.since, &time::format_description::well_known::Rfc3339);
        if !since.is_ok_and(|since| moment.started > since) {
            return;
        }
        let night = moment.night_started(self.settings.window);
        let last = Restarted { night: night.map(|d| d.to_string()).unwrap_or_default(), at: rfc3339(moment.started), in_window: night.is_some(), libraries: waiting.libraries.clone() };
        tracing::info!(at = %last.at, in_window = last.in_window, "the machine restarted since a restart waited");
        self.kept = Kept { waiting: None, last: Some(last) };
        self.waited = Waited::default();
    }
}

#[cfg(windows)]
pub use windows::{run, write_at_install, write_by_a_package};

#[cfg(windows)]
mod windows {
    use super::*;
    use std::sync::Arc;
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{RegCloseKey, RegCreateKeyExW, RegGetValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_DWORD, REG_OPTION_NON_VOLATILE, RRF_RT_REG_DWORD};

    /// As on Linux: the first look once the children have started, then every ten minutes.
    const FIRST_LOOK: Duration = Duration::from_secs(2 * 60);
    const EVERY: Duration = Duration::from_secs(10 * 60);

    /// The registry under `root`.
    pub struct Under(pub HKEY);

    // SAFETY: a predefined key, or a test's, which any thread may use.
    unsafe impl Send for Under {}

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    impl Registry for Under {
        fn has_key(&self, key: &str) -> Result<bool, String> {
            let mut opened: HKEY = std::ptr::null_mut();
            // SAFETY: the name is NUL-terminated and outlives the call; what it opens is closed at once.
            match unsafe { RegOpenKeyExW(self.0, wide(key).as_ptr(), 0, KEY_QUERY_VALUE, &mut opened) } {
                ERROR_SUCCESS => {
                    // SAFETY: opened above, and not used after.
                    unsafe { RegCloseKey(opened) };
                    Ok(true)
                }
                // A key on the way to it is missing too: the same answer.
                ERROR_FILE_NOT_FOUND => Ok(false),
                rc => Err(format!(r"the registry's {key} cannot be read (error {rc})")),
            }
        }

        fn number(&self, key: &str, value: &str) -> Result<Option<u32>, String> {
            let (mut number, mut size) = (0u32, 4u32);
            // SAFETY: both names are NUL-terminated and outlive the call, and `size` is the number's own.
            match unsafe { RegGetValueW(self.0, wide(key).as_ptr(), wide(value).as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut number as *mut u32).cast(), &mut size) } {
                ERROR_SUCCESS => Ok(Some(number)),
                ERROR_FILE_NOT_FOUND => Ok(None),
                rc => Err(format!(r"the registry's {key}\{value} cannot be read (error {rc})")),
            }
        }

        fn write(&mut self, key: &str, value: &str, number: u32) -> Result<(), String> {
            let mut opened: HKEY = std::ptr::null_mut();
            // SAFETY: the name is NUL-terminated and outlives the call; no class, no attributes.
            let rc = unsafe { RegCreateKeyExW(self.0, wide(key).as_ptr(), 0, std::ptr::null(), REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, std::ptr::null(), &mut opened, std::ptr::null_mut()) };
            if rc != ERROR_SUCCESS {
                return Err(format!(r"the registry's {key} cannot be written (error {rc})"));
            }
            // SAFETY: the key opened above, closed after; the data is the number's four bytes.
            let rc = unsafe {
                let rc = RegSetValueExW(opened, wide(value).as_ptr(), 0, REG_DWORD, (&number as *const u32).cast(), 4);
                RegCloseKey(opened);
                rc
            };
            if rc != ERROR_SUCCESS {
                return Err(format!(r"the registry's {key}\{value} cannot be written (error {rc})"));
            }
            Ok(())
        }
    }

    /// This server's settings, for an install. Wrong ones are said, and nothing is written.
    fn settings() -> Option<Settings> {
        let settings = crate::config::Paths::resolve().and_then(|paths| crate::config::operator_env(&paths)).and_then(|operator| Settings::from_operator(&operator));
        settings.inspect_err(|e| println!("Windows' active hours are left as they are: the settings of the night restart are wrong ({e:#}).")).ok()
    }

    /// Windows' active hours for this server's window. An install never fails for it: what could not be done is
    /// said, and the status page says what holds.
    fn write(settings: Settings) {
        let mut registry = Under(HKEY_LOCAL_MACHINE);
        let done = keep_hours(&mut registry, settings).and_then(|plan| match &plan {
            Plan::Write(wanted) => read_choice(&registry, Some(wanted.hours)).map(|other| (plan, other)),
            _ => Ok((plan, None)),
        });
        match done {
            Ok((plan, other)) => println!("{}.", plan_text(&plan, settings, other)),
            Err(e) => println!("Windows' active hours could not be set for certain for the maintenance window, {}: {e}.", window_text(settings.window)),
        }
    }

    /// `lgr-server service install`, elevated.
    pub fn write_at_install() {
        if let Some(settings) = settings() {
            write(settings);
        }
    }

    /// The same by a package's install (the MSI's action, as the system): only where [`package_sets`] says so.
    pub fn write_by_a_package(first: bool) {
        if let Some(settings) = settings().filter(|s| package_sets(&Under(HKEY_LOCAL_MACHINE), *s, first)) {
            write(settings);
        }
    }

    /// Look every ten minutes for as long as the supervisor runs, and keep the status current. It restarts
    /// nothing: neither the server nor the machine.
    pub async fn run(sup: Arc<crate::supervisor::Supervisor>, settings: Settings, _root: Option<crate::install::Root>, file: PathBuf) {
        let status = sup.night_restart_status();
        let mut nights = Nights::new(settings, file);
        tokio::time::sleep(FIRST_LOOK).await;
        loop {
            let moment = Moment { now: time::OffsetDateTime::now_utc(), started: crate::arp_windows::boot_time().into(), local: crate::updates::local_now() };
            let said = nights.look(&Under(HKEY_LOCAL_MACHINE), &moment);
            *status.lock().unwrap_or_else(|p| p.into_inner()) = said;
            tokio::time::sleep(EVERY).await;
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use windows_sys::Win32::System::Registry::{RegDeleteTreeW, HKEY_CURRENT_USER};

        /// The real calls on what every Windows has, and on what none has. They read only.
        #[test]
        fn the_registry_is_read() {
            let reg = Under(HKEY_LOCAL_MACHINE);
            assert_eq!(reg.has_key(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion"), Ok(true));
            assert_eq!(reg.has_key(r"SOFTWARE\lgr-no-such-key\at-all"), Ok(false));
            assert_eq!(reg.number(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion", "CurrentMajorVersionNumber"), Ok(Some(10)));
            assert_eq!(reg.number(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion", "lgr-no-such-value"), Ok(None));
            assert_eq!(reg.number(r"SOFTWARE\lgr-no-such-key", "x"), Ok(None));
            // Not a number: said, never "not there".
            assert!(reg.number(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion", "ProductName").is_err());
        }

        /// ⚠ It writes, under the user's own key, so on a CI runner alone: never on a person's machine.
        #[test]
        fn the_registry_is_written() {
            if std::env::var("GITHUB_ACTIONS").as_deref() != Ok("true") {
                return eprintln!("not a CI runner: nothing is written to this machine's registry");
            }
            let scratch = format!(r"Software\lgr-server-test-{}", std::process::id());
            let mut reg = Under(HKEY_CURRENT_USER);
            let key = format!(r"{scratch}\a\b");
            for n in [7, 22] {
                reg.write(&key, START, n).unwrap();
                assert_eq!(reg.number(&key, START), Ok(Some(n)));
            }
            // SAFETY: this test's own key, by a NUL-terminated name.
            unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, wide(&scratch).as_ptr()) };
            assert_eq!(reg.has_key(&scratch), Ok(false));
        }
    }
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
        let seen = |policy, user, smart, wrote| Seen { policy, user, choice: None, smart, wrote };
        let found = |hours, by, keeps_window, moved| Some(Held { hours, by, keeps_window, other: None, moved });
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
        // A second setting beside them: never "keeps the window", whichever of the two would. A policy is over both.
        for (user, choice) in [(Some(ours), theirs), (Some(theirs), ours), (None, ours)] {
            let shown = Seen { choice: Some(choice), ..seen(None, user, false, user) };
            let by = if user.is_some() { By::Server } else { By::User };
            assert_eq!(held(&shown, window), Some(Held { hours: user.unwrap_or(choice), by, keeps_window: false, other: Some(choice), moved: false }), "{user:?} beside {choice:?}");
            assert_eq!(held(&Seen { policy: Some(ours), ..shown }, window), found(ours, By::Policy, true, false), "a policy over both");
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
        Seen { policy: hours(policy), user: hours(user), choice: None, smart, wrote: hours(wrote) }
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
             "waits for Windows to restart the machine; Windows shows no active hours, so it may restart outside the maintenance window, 22:00-06:00: set Windows' active hours to 06:00-22:00"),
            ("no active hours, a short window", short, seen(None, None, true, None),
             "waits for Windows to restart the machine; Windows shows no active hours, so it may restart outside the maintenance window, 23:00-04:59: set Windows' active hours to 05:00-23:00"),
            ("a policy that does not keep the window", default, seen(Some((8, 17)), Some((6, 22)), false, Some((6, 22))),
             "waits for Windows to restart the machine; the machine's policy sets active hours 08:00-17:00, so it may restart outside the maintenance window, 22:00-06:00"),
            ("a policy, smart adjustment on", default, seen(Some((8, 17)), Some((6, 22)), true, Some((6, 22))),
             "waits for Windows to restart the machine; the machine's policy sets active hours 08:00-17:00, so it may restart outside the maintenance window, 22:00-06:00"),
            ("a policy that keeps the window, smart adjustment on", default, seen(Some((5, 22)), None, true, None),
             "waits for Windows to restart the machine in the maintenance window, 22:00-06:00 (active hours 05:00-22:00)"),
            ("hours Windows moves", default, seen(None, Some((6, 22)), true, Some((6, 22))),
             "waits for Windows to restart the machine; Windows moves its active hours by use (now 06:00-22:00), so it may restart outside the maintenance window, 22:00-06:00: set Windows' active hours to 06:00-22:00"),
            ("the wanted hours, moved", short, seen(None, Some((5, 23)), true, Some((5, 23))),
             "waits for Windows to restart the machine; Windows moves its active hours by use (now 05:00-23:00), so it may restart outside the maintenance window, 23:00-04:59: set Windows' active hours to 05:00-23:00"),
            ("the server's hours that keep the window", default, seen(None, Some((6, 22)), false, Some((6, 22))),
             "waits for Windows to restart the machine in the maintenance window, 22:00-06:00 (active hours 06:00-22:00)"),
            ("the user's hours that keep the window", default, seen(None, Some((5, 22)), false, None),
             "waits for Windows to restart the machine in the maintenance window, 22:00-06:00 (active hours 05:00-22:00)"),
            ("fewer than six free hours, the server's", short, seen(None, Some((5, 23)), false, Some((5, 23))),
             "waits for Windows to restart the machine; the maintenance window, 23:00-04:59, frees fewer than the 6 whole hours Windows needs, so it may also restart in 04:00-05:00"),
            ("fewer than six free hours, the user's", short, seen(None, Some((5, 23)), false, None),
             "waits for Windows to restart the machine; the maintenance window, 23:00-04:59, frees fewer than the 6 whole hours Windows needs, so it may also restart in 04:00-05:00"),
            ("the server's hours for another window", default, seen(None, Some((8, 2)), false, Some((8, 2))),
             "waits for Windows to restart the machine; the maintenance window changed since active hours 08:00-02:00 were written, so it may restart outside it, 22:00-06:00: set Windows' active hours to 06:00-22:00"),
            ("the same hours not recorded as written", default, seen(None, Some((8, 2)), false, Some((6, 22))),
             "waits for Windows to restart the machine; its active hours 08:00-02:00 were set on the machine, so it may restart outside the maintenance window, 22:00-06:00: set Windows' active hours to 06:00-22:00"),
            ("a second setting beside the server's", default, Seen { choice: Some(span(8, 17)), ..seen(None, Some((6, 22)), false, Some((6, 22))) },
             "waits for Windows to restart the machine; it is not certain which active hours Windows follows, 06:00-22:00 or 08:00-17:00, so it may restart outside the maintenance window, 22:00-06:00: set Windows' active hours to 06:00-22:00"),
            ("a second setting alone", default, Seen { choice: Some(span(6, 22)), ..seen(None, None, false, None) },
             "waits for Windows to restart the machine; it is not certain that Windows follows its active hours 06:00-22:00, so it may restart outside the maintenance window, 22:00-06:00: set Windows' active hours to 06:00-22:00"),
            ("the user's hours in a short window", short, seen(None, Some((8, 2)), false, None),
             "waits for Windows to restart the machine; its active hours 08:00-02:00 were set on the machine, so it may restart outside the maintenance window, 23:00-04:59: set Windows' active hours to 05:00-23:00"),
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
                "activeHours": { "start": 6, "end": 22, "by": "server", "keepsWindow": true, "other": null, "moved": false },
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
                "activeHours": { "start": 6, "end": 22, "by": "server", "keepsWindow": true, "other": null, "moved": false },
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
                serde_json::json!({ "start": start, "end": end, "by": by, "keepsWindow": keeps, "other": null, "moved": moved }),
                "{case}"
            );
        }
        let doubt = of(&Seen { choice: Some(span(8, 17)), ..server }, &waited);
        assert_eq!(doubt["activeHours"], serde_json::json!({ "start": 6, "end": 22, "by": "server", "keepsWindow": false, "other": { "start": 8, "end": 17 }, "moved": false }), "a second setting");
        for night in ["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"] {
            waited.note(&look(true, window, &marked, &server, Some(night)));
        }
        let alarmed = of(&server, &waited);
        assert_eq!((&alarmed["blockedNights"], &alarmed["alarm"]), (&serde_json::json!(7), &serde_json::json!(true)), "seven nights");
    }

    /// A registry in memory. What `shut` names cannot be read, and nothing in it written.
    #[derive(Default)]
    struct Hive {
        keys: Vec<String>,
        numbers: std::collections::BTreeMap<(String, String), u32>,
        shut: Vec<&'static str>,
        writes: Vec<String>,
    }

    impl Hive {
        fn with(numbers: &[(&str, &str, u32)]) -> Self {
            Self { numbers: numbers.iter().map(|(k, v, n)| ((k.to_string(), v.to_string()), *n)).collect(), ..Self::default() }
        }
        fn open(&self, key: &str) -> Result<(), String> {
            if self.shut.contains(&key) { Err(format!("{key} is shut")) } else { Ok(()) }
        }
    }

    impl Registry for Hive {
        fn has_key(&self, key: &str) -> Result<bool, String> {
            self.open(key).map(|()| self.keys.iter().any(|k| k == key))
        }
        fn number(&self, key: &str, value: &str) -> Result<Option<u32>, String> {
            self.open(key).map(|()| self.numbers.get(&(key.to_string(), value.to_string())).copied())
        }
        fn write(&mut self, key: &str, value: &str, number: u32) -> Result<(), String> {
            self.open(key)?;
            self.writes.push(format!("{} {value}={number}", if key == RECORD { "record" } else { "user" }));
            self.numbers.insert((key.to_string(), value.to_string()), number);
            Ok(())
        }
    }

    const UPDATE: &str = MARKERS[0].1;
    const SERVICING: &str = MARKERS[1].1;
    const ON: Settings = Settings { enabled: true, window: (22 * 60, 6 * 60) };

    #[test]
    fn the_installer_writes_the_hours_and_records_them_last() {
        let mut hive = Hive::with(&[(USER_HOURS, START, 8), (USER_HOURS, END, 17), (USER_HOURS, SMART, 1)]);
        let plan = keep_hours(&mut hive, ON).unwrap();
        assert_eq!(plan, Plan::Write(Wanted { hours: span(6, 22), exposed: None }));
        assert_eq!(hive.writes, ["user SmartActiveHoursState=0", "user ActiveHoursStart=6", "user ActiveHoursEnd=22", "record ActiveHoursStart=6", "record ActiveHoursEnd=22"]);
        // What it wrote reads back as the server's, and keeps the window.
        let seen = read_hours(&hive).unwrap();
        assert_eq!(held(&seen, ON.window), Some(Held { hours: span(6, 22), by: By::Server, keeps_window: true, other: None, moved: false }));
        assert_eq!(plan_text(&plan, ON, None), "Windows' active hours are now 06:00-22:00, so it restarts the machine in the maintenance window, 22:00-06:00");
        assert_eq!(
            plan_text(&plan, ON, Some(span(8, 17))),
            "Windows' active hours are now 06:00-22:00, and the machine holds a second setting of them, 08:00-17:00: it is not certain which Windows follows. \
             Set Windows' active hours to 06:00-22:00 in its own settings"
        );
    }

    /// The second setting is read, and said where it differs from the one beside it, by either of its hours.
    #[test]
    fn a_second_setting_of_the_hours_is_read() {
        let cases = [
            ("none", vec![], None),
            ("the same", vec![(CHOICE_START, 6), (CHOICE_END, 22)], None),
            ("another", vec![(CHOICE_START, 8), (CHOICE_END, 17)], Some(span(8, 17))),
            ("another start alone", vec![(CHOICE_START, 8)], Some(span(8, 22))),
            ("another end alone", vec![(CHOICE_END, 17)], Some(span(6, 17))),
        ];
        for (case, choice, other) in cases {
            let mut hive = Hive::default();
            keep_hours(&mut hive, ON).unwrap();
            for (value, n) in &choice {
                hive.numbers.insert((USER_HOURS.into(), value.to_string()), *n);
            }
            let held = held(&read_hours(&hive).unwrap(), ON.window).unwrap();
            assert_eq!((held.hours, held.other, held.keeps_window), (span(6, 22), other, other.is_none()), "{case}");
        }
        let hive = Hive::with(&[(USER_HOURS, CHOICE_START, 6), (USER_HOURS, CHOICE_END, 22)]);
        assert_eq!(read_hours(&hive).unwrap().choice, Some(span(6, 22)), "alone");
    }

    /// The MSI never runs `service install`: its own install sets the hours, a later one writes them anew when the window
    /// changed since, and neither touches what somebody changed.
    #[test]
    fn a_package_sets_the_hours_and_follows_the_window() {
        const EARLY: Settings = Settings { enabled: true, window: (60, 7 * 60) };
        let mut hive = Hive::default();
        assert!(package_sets(&hive, ON, true), "a first install");
        assert!(package_sets(&hive, ON, false), "an update of a server from before this");
        keep_hours(&mut hive, ON).unwrap();
        assert!(!package_sets(&hive, ON, false), "set before, and the window is the same");
        assert!(package_sets(&hive, EARLY, false), "the window changed since");
        keep_hours(&mut hive, EARLY).unwrap();
        assert_eq!(read_hours(&hive).unwrap().user, Some(span(7, 1)));
        assert!(!package_sets(&hive, EARLY, false), "written anew");
        // What somebody changed since stays, whatever the window wants.
        for (case, value, n) in [("the hours", START, 9), ("Windows moves them", SMART, 1), ("a second setting", CHOICE_START, 9)] {
            let mut hive = Hive::default();
            keep_hours(&mut hive, ON).unwrap();
            hive.numbers.insert((USER_HOURS.to_string(), value.to_string()), n);
            assert!(!package_sets(&hive, EARLY, false), "{case}, changed since");
            assert!(package_sets(&hive, EARLY, true), "{case}: installed anew");
        }
        let mut policy = Hive::default();
        keep_hours(&mut policy, ON).unwrap();
        policy.numbers.extend([((DEVICE_POLICY.into(), START.into()), 8), ((DEVICE_POLICY.into(), END.into()), 17)]);
        assert!(!package_sets(&policy, EARLY, false), "a policy sets them now");
        assert!(!package_sets(&Hive { shut: vec![RECORD], ..Hive::default() }, ON, false), "a record that cannot be read");
        hive.shut = vec![USER_HOURS];
        assert!(!package_sets(&hive, ON, false), "hours that cannot be read");
    }

    /// Never over a policy, and never where it cannot be told whether there is one.
    #[test]
    fn the_installer_never_writes_over_a_policy() {
        let set = (POLICY, "SetActiveHours", 1);
        let cases: [(&str, Hive, Result<Plan, ()>); 9] = [
            ("the machine's policy", Hive::with(&[set, (POLICY, START, 8), (POLICY, END, 17)]), Ok(Plan::Policy(span(8, 17)))),
            ("a device management policy", Hive::with(&[(DEVICE_POLICY, START, 7), (DEVICE_POLICY, END, 19)]), Ok(Plan::Policy(span(7, 19)))),
            ("a policy that names no hours", Hive::with(&[set]), Err(())),
            ("a policy that names its start alone", Hive::with(&[set, (POLICY, START, 8)]), Err(())),
            ("a policy that names its end alone", Hive::with(&[set, (POLICY, END, 17)]), Err(())),
            ("a device policy that names its start alone", Hive::with(&[(DEVICE_POLICY, START, 7)]), Err(())),
            ("a device policy that names its end alone", Hive::with(&[(DEVICE_POLICY, END, 19)]), Err(())),
            ("a policy that cannot be read", Hive { shut: vec![POLICY], ..Hive::default() }, Err(())),
            ("a device policy that cannot be read", Hive { shut: vec![DEVICE_POLICY], ..Hive::default() }, Err(())),
        ];
        for (case, mut hive, want) in cases {
            assert_eq!(keep_hours(&mut hive, ON).map_err(|_| ()), want, "{case}");
            assert!(hive.writes.is_empty(), "{case}: {:?}", hive.writes);
        }
        // A policy switched off sets nothing, whatever hours it still names.
        let mut hive = Hive::with(&[(POLICY, "SetActiveHours", 0), (POLICY, START, 8), (POLICY, END, 17)]);
        assert!(matches!(keep_hours(&mut hive, ON), Ok(Plan::Write(_))));
        let mut hive = Hive::default();
        assert_eq!(keep_hours(&mut hive, Settings { enabled: false, ..ON }), Ok(Plan::Off));
        assert!(hive.writes.is_empty(), "off");
        // Hours that could not be written are not recorded as the server's.
        let mut hive = Hive { shut: vec![USER_HOURS], ..Hive::default() };
        assert!(keep_hours(&mut hive, ON).is_err());
        assert!(hive.writes.is_empty());
    }

    /// As Windows 11's own page writes and reads them: 0 for *Manually*, 1 for *Automatically*, a 2 shown as
    /// *Manually*, and a Windows that holds none as *Automatically*.
    #[test]
    fn hours_windows_may_move_are_said_to_move() {
        for (smart, moved) in [(None, true), (Some(0), false), (Some(1), true), (Some(2), false)] {
            let mut hive = Hive::with(&[(USER_HOURS, START, 6), (USER_HOURS, END, 22)]);
            if let Some(n) = smart {
                hive.numbers.insert((USER_HOURS.into(), SMART.into()), n);
            }
            assert_eq!(read_hours(&hive).unwrap().smart, moved, "{smart:?}");
        }
    }

    /// 2027-01-14 23:00 UTC, on a machine two hours ahead of it, `hours` later; started `up` minutes before.
    fn moment(hours: i64, up: i64) -> Moment {
        let now = time::OffsetDateTime::from_unix_timestamp(1_799_971_200 - 3600 + hours * 3600).unwrap();
        let local = now + time::Duration::hours(2);
        Moment { now, started: now - time::Duration::minutes(up), local: Some((local.date(), u32::from(local.hour()) * 60 + u32::from(local.minute()))) }
    }

    fn nights(dir: &tempfile::TempDir) -> Nights {
        Nights::new(ON, dir.path().join("state").join("night-restart.json"))
    }

    #[test]
    fn a_waiting_restart_is_said_by_either_marker_until_it_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let mut n = nights(&dir);
        let mut hive = Hive::default();
        keep_hours(&mut hive, ON).unwrap();
        let quiet = n.look(&hive, &moment(0, 600));
        assert_eq!((&quiet["pending"], &quiet["waiting"], &quiet["unread"], &quiet["last"]), (&false.into(), &serde_json::Value::Null, &serde_json::Value::Null, &serde_json::Value::Null));
        assert!(!n.file.exists(), "nothing to keep");
        for (key, name) in [(UPDATE, "RebootRequired"), (SERVICING, "RebootPending")] {
            hive.keys = vec![key.into()];
            let said = n.look(&hive, &moment(1, 660));
            assert_eq!((&said["pending"], &said["libraries"], &said["since"]), (&true.into(), &serde_json::json!([name]), &"2027-01-15T00:00:00Z".into()));
            assert_eq!(said["waiting"], "waits for Windows to restart the machine in the maintenance window, 22:00-06:00 (active hours 06:00-22:00)");
            assert_eq!(said["blockedNights"], 1);
        }
        hive.keys.clear();
        let gone = n.look(&hive, &moment(2, 720));
        assert_eq!((&gone["pending"], &gone["since"], &gone["last"]), (&false.into(), &serde_json::Value::Null, &serde_json::Value::Null), "gone without a restart of the machine");
    }

    /// The nights counted are kept beside since when it waits: an update of the server every few days, or a computer
    /// switched off and on (Windows' Fast Startup goes on with the same start of it), begins no count anew.
    #[test]
    fn the_nights_outlive_a_start_of_the_server() {
        let marked = Hive { keys: vec![SERVICING.into()], ..Hive::default() };
        let dir = tempfile::tempdir().unwrap();
        // 01:00 local, in the window; the machine runs since before the first of them.
        let night = |n: &mut Nights, day: i64| n.look(&marked, &moment(24 * day, 600 + 24 * 60 * day));
        for day in 0..10 {
            // A new start of the server each night, and one more later in the same night.
            for _ in 0..2 {
                let said = night(&mut nights(&dir), day);
                assert_eq!((said["blockedNights"].as_i64(), said["alarm"].as_bool()), (Some(day + 1), Some(day + 1 >= ALARM_NIGHTS as i64)), "night {day}");
                assert_eq!(said["since"], "2027-01-14T23:00:00Z");
            }
        }
        // The machine restarted: that wait is over, and its nights with it, though one waits again.
        let said = nights(&dir).look(&marked, &moment(240, 10));
        assert_eq!((&said["since"], &said["blockedNights"], &said["alarm"]), (&"2027-01-24T23:00:00Z".into(), &1.into(), &false.into()));
        // Nothing waits any more: the next one begins at none.
        let mut n = nights(&dir);
        assert_eq!(n.look(&Hive::default(), &moment(241, 70))["blockedNights"], 0);
        assert_eq!(night(&mut nights(&dir), 11)["blockedNights"], 1);
    }

    /// A record from before the nights were kept: since when stays, and the count begins as it did then.
    #[test]
    fn a_record_without_the_nights_reads_as_before() {
        let dir = tempfile::tempdir().unwrap();
        let mut n = nights(&dir);
        std::fs::create_dir_all(n.file.parent().unwrap()).unwrap();
        std::fs::write(&n.file, r#"{ "waiting": { "since": "2027-01-10T00:00:00Z", "libraries": ["RebootPending"] }, "last": null }"#).unwrap();
        n = nights(&dir);
        let marked = Hive { keys: vec![SERVICING.into()], ..Hive::default() };
        let said = n.look(&marked, &moment(12, 60 * 24 * 30));
        assert_eq!((&said["since"], &said["blockedNights"], &said["last"]), (&"2027-01-10T00:00:00Z".into(), &0.into(), &serde_json::Value::Null));
        assert_eq!(n.look(&marked, &moment(24, 60 * 24 * 31))["blockedNights"], 1);
    }

    /// A key that cannot be read is said, never "nothing waits", and nothing is counted or forgotten by it.
    #[test]
    fn a_marker_that_cannot_be_read_is_said() {
        let dir = tempfile::tempdir().unwrap();
        let mut n = nights(&dir);
        let mut hive = Hive { keys: vec![UPDATE.into()], ..Hive::default() };
        n.look(&hive, &moment(0, 600));
        let kept = n.kept.clone();
        for shut in [UPDATE, SERVICING] {
            hive.keys.clear();
            hive.shut = vec![shut];
            let said = n.look(&hive, &moment(24, 2040));
            assert_eq!((&said["pending"], &said["libraries"], &said["blockedNights"]), (&true.into(), &serde_json::json!([]), &1.into()), "{shut}");
            assert_eq!(said["waiting"], format!("this server cannot tell whether Windows waits to restart the machine: {shut} is shut"));
            assert_eq!(said["unread"], format!("{shut} is shut"));
            assert_eq!(n.kept, kept, "{shut}: the wait it knew of is not forgotten");
        }
        // The other marker says enough.
        hive.keys = vec![UPDATE.into()];
        let said = n.look(&hive, &moment(25, 2100));
        assert_eq!((&said["libraries"], &said["blockedNights"]), (&serde_json::json!(["RebootRequired"]), &2.into()));
        assert!(said["waiting"].as_str().unwrap().starts_with("waits for Windows") && said["unread"].is_string());
    }

    #[test]
    fn active_hours_that_cannot_be_read_are_said() {
        let dir = tempfile::tempdir().unwrap();
        let hive = Hive { keys: vec![UPDATE.into()], shut: vec![USER_HOURS], ..Hive::default() };
        let said = nights(&dir).look(&hive, &moment(0, 600));
        assert!(said["activeHours"].is_null());
        assert_eq!(said["waiting"], format!("waits for Windows to restart the machine; its active hours cannot be read, so it may restart outside the maintenance window, 22:00-06:00: {USER_HOURS} is shut"));
        assert_eq!(said["unread"], format!("{USER_HOURS} is shut"));
    }

    /// The machine started after a restart was seen waiting: when, and whether that was in the window.
    #[test]
    fn a_restart_that_was_taken_is_recorded() {
        let marked = Hive { keys: vec![SERVICING.into()], ..Hive::default() };
        // (case, the next start's look and its uptime in minutes, the night, in the window). 01:00 local at 0.
        let cases = [
            ("at 03:58 local", (3, 2), "2027-01-14", true),
            ("at 12:50 local", (12, 10), "", false),
            ("at 22:30 local, looked at 30 minutes later", (22, 30), "2027-01-15", true),
            ("at 05:50 local, looked at once the window closed", (6, 70), "2027-01-14", true),
            ("at 21:50 local, looked at once the window opened", (22, 70), "", false),
        ];
        for (case, (hours, up), night, in_window) in cases {
            let dir = tempfile::tempdir().unwrap();
            nights(&dir).look(&marked, &moment(0, 600));
            let at = moment(hours, up);
            let mut next = nights(&dir);
            let said = next.look(&Hive::default(), &at);
            assert_eq!(said["last"], serde_json::json!({ "night": night, "at": rfc3339(at.started), "inWindow": in_window, "libraries": ["RebootPending"] }), "{case}");
            assert_eq!((&said["pending"], &said["since"]), (&false.into(), &serde_json::Value::Null), "{case}");
            assert_eq!(nights(&dir).look(&Hive::default(), &moment(hours + 1, up + 60))["last"], said["last"], "{case}: kept");
        }
        // The server alone started again: the restart still waits, since when it did.
        let dir = tempfile::tempdir().unwrap();
        nights(&dir).look(&marked, &moment(0, 600));
        let said = nights(&dir).look(&marked, &moment(5, 900));
        assert_eq!((&said["last"], &said["since"]), (&serde_json::Value::Null, &"2027-01-14T23:00:00Z".into()));
        // The machine restarted, and one waits again: a new wait.
        let said = nights(&dir).look(&marked, &moment(6, 10));
        assert_eq!((said["last"]["inWindow"].as_bool(), said["since"].as_str()), (Some(false), Some("2027-01-15T05:00:00Z")));
    }
}
