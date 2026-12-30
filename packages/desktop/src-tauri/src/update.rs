//! C13 — the updater's rules (FR-14.28, FR-14.29).
//!
//! ⚠ This module is the DECISION layer: which version is newer, whether now is a safe moment,
//! and what to roll back to. It performs no download and runs no installer — `install.rs` does,
//! gated on signatures pinned in the binary (the minisign key in `updater.pub` and roomler's
//! Authenticode publisher).
//!
//! ⚠ **An updater that accepts an artifact it should not is worse than no updater — it is remote
//! code execution on every machine in the fleet.** So every rule here fails closed, and the
//! tests are written as the attack rather than as the happy path.
//!
//! ⚠ The version comparison mirrors `services/src/biz/desktop/version.ts` exactly. The hub
//! decides whether a desktop is below `DESKTOP_MIN_VERSION`; the desktop decides whether a
//! manifest is an upgrade. If the two disagree, a fleet either updates in a loop or never
//! updates at all.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::Mutex;

/// How many times an update may be deferred for a busy till before it is forced through.
///
/// ⚠ A compromise with a sharp edge (C13's trap): a till that is never idle would otherwise
/// never update. What keeps it safe is that forcing through still refuses **mid-receipt** — and
/// that is the bridge's own state, never a timer.
pub const MAX_DEFERRALS: u32 = 7;

/// How recently a fiscal command counts as "the till is in use".
///
/// Read by `BridgeState::till_state` (C18) — the native bridge is what knows when a fiscal command
/// last ran, and this is the window it measures against. It lives here, with `TillState`, so the
/// bridge reports into one decided policy rather than inventing its own rule.
pub const BUSY_WINDOW_SECS: i64 = 10 * 60;

/// FR-14.28 — the background check's period when automatic updates are on.
pub const CHECK_INTERVAL_SECS: u64 = 4 * 60 * 60;

/// FR-14.28 — "checked at start (5-min cooldown)". The first automatic check waits this long after
/// launch, so a till that is crash-looping or being restarted repeatedly does not hit the hub on
/// every start, and the start itself (Open LGR, the bridge opening its port) has the machine first.
pub const START_COOLDOWN_SECS: u64 = 5 * 60;

/// After a deferral, try again once the busy window could have closed — not in four hours. A
/// promise retried at the full interval would take 28 h to reach `MAX_DEFERRALS`.
pub const RETRY_AFTER_DEFER_SECS: u64 = BUSY_WINDOW_SECS as u64;
// A retry slower than the normal period would make deferring pointless — checked at compile time.
const _: () = assert!(RETRY_AFTER_DEFER_SECS < CHECK_INTERVAL_SECS);

/// Is an automatic check due?
///
/// `secs_since_start` is the process's age; `secs_since_last` is `None` until the background loop
/// has checked once.
///
/// ⚠ `enabled` is read from the settings file on EVERY tick, not captured when the loop starts:
/// switching automatic updates off has to stop the next attempt, not the next restart's.
///
/// ⚠ A deferral does not bring the next CHECK forward any more (lgr#976). The install it put off
/// is an `InstallRequest`, which the loop carries out on the till's own clock (`request_step`),
/// whoever deferred it. A check is only ever about finding something new.
pub fn auto_check_due(enabled: bool, secs_since_start: u64, secs_since_last: Option<u64>) -> bool {
    if !enabled {
        return false;
    }
    match secs_since_last {
        None => secs_since_start >= START_COOLDOWN_SECS,
        Some(s) => s >= CHECK_INTERVAL_SECS,
    }
}

/// lgr#976 — how long the shell keeps an install it promised. A press of Install is consent to
/// that moment's offer; a day later it would be a surprise, and pressing again is cheap.
pub const REQUEST_TTL_SECS: i64 = 24 * 60 * 60;

/// lgr#976 — after a FAILED attempt, the next one. A failure is retried on its own clock, whatever
/// the till does: a hub that cannot be reached does not come back because the till went idle.
pub const RETRY_AFTER_FAILURE_SECS: i64 = 15 * 60;

/// lgr#976 — failed attempts in a row, a handover that did not take included, before a promise is
/// withdrawn. It bounds a till whose installer fails every time to three tries, not one per start
/// for a whole day.
pub const MAX_REQUEST_FAILURES: u32 = 3;

/// Unix seconds now: what an `InstallRequest` is dated by, because it outlives the process.
pub fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Who asked for an install (lgr#976). It decides the log's words, and whether switching automatic
/// updates off withdraws the install.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Origin {
    /// Someone pressed Install. ⚠ Their consent stands whatever the automatic-updates switch says:
    /// "Updates install only when you press Install" is what the Overview says with it off.
    Button,
    /// The background loop's own attempt, with automatic updates on.
    Auto,
}

impl Origin {
    /// The log's prefix. ⚠ `auto-update:` on a person's install read as the loop's work on a till
    /// whose loop was off (lgr#976). lgr-deploy's till lane accepts both prefixes.
    pub fn log_prefix(self) -> &'static str {
        match self {
            Origin::Button => "update",
            Origin::Auto => "auto-update",
        }
    }
}

/// lgr#976 — an install the shell has said it will carry out: a press of Install, or the loop's
/// own attempt, that a till in use deferred.
///
/// ⚠ A deferral TELLS the person the update will install once the till is free, and before this
/// nothing kept that promise. With automatic updates off nothing tried again; with them on, the
/// loop waited out its 4-hour period, because only its own deferral brought the next try forward.
/// The request is what the loop acts on now, whoever deferred, and it is saved, so a restart keeps
/// the promise too.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallRequest {
    pub version: String,
    pub origin: Origin,
    /// Unix seconds of the first deferral. ⚠ Later deferrals do not move it: `REQUEST_TTL_SECS`
    /// counts from the consent, not from the last time the till was busy.
    pub requested_at: i64,
    /// Unix seconds of the last attempt, deferred or failed.
    pub last_attempt_at: i64,
    /// Why the last attempt failed; `None` when it deferred.
    #[serde(default)]
    pub last_error: Option<String>,
    /// Failed attempts in a row. A deferral is not a failure.
    #[serde(default)]
    pub failures: u32,
    /// Handed to the installer since the last start. ⚠ Set BEFORE the handover: on Windows a
    /// successful one never returns, so only the next start can tell whether it took.
    #[serde(default)]
    pub handed_over: bool,
    /// B56 (#1287): the hub said "not now" to the turn, and when to ask again (Unix seconds).
    /// ⚠ Neither a deferral nor a failure: it counts toward neither (`Pending::waits`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask_after: Option<i64>,
}

impl InstallRequest {
    pub fn new(version: &str, origin: Origin, now: i64) -> Self {
        Self {
            version: version.to_string(),
            origin,
            requested_at: now,
            last_attempt_at: now,
            last_error: None,
            failures: 0,
            handed_over: false,
            ask_after: None,
        }
    }

    /// The till was in use again. Not a failure: the deferral count is what forces it through.
    pub fn deferred(&mut self, now: i64) {
        self.last_attempt_at = now;
        self.last_error = None;
        self.failures = 0;
        self.ask_after = None;
    }

    /// An attempt failed with `err`. Returns whether the promise still stands.
    pub fn failed(&mut self, now: i64, err: &str) -> bool {
        self.last_attempt_at = now;
        self.last_error = Some(err.to_string());
        self.failures += 1;
        // A known failure supersedes a handover nobody heard back from.
        self.handed_over = false;
        !is_final_error(err) && self.failures < MAX_REQUEST_FAILURES
    }

    /// Its installer began and this is still the version before, or it could not be started: the loop's to
    /// try again, on its own clock and count, never a start's (`start_install.rs`). ⚠ An attempt that
    /// failed before any installer (its server away, the till in use) is not one.
    pub fn did_not_take(&self) -> bool {
        let code = self.last_error.as_deref().map(|e| e.split(':').next().unwrap_or(e));
        self.handed_over || matches!(code, Some("install_did_not_take" | "installer_not_started" | "install_failed" | INSTALL_PANICKED))
    }

    /// A person's press that still counts at `now`.
    pub fn of_a_person(&self, now: i64) -> bool {
        self.origin == Origin::Button && (0..REQUEST_TTL_SECS).contains(&(now - self.requested_at))
    }
}

/// lgr#976 — answers that end a promise at once: trying again would only repeat them.
///
/// ⚠ Matched as a whole code, or a code followed by `:`, never as a bare prefix. A prefix match is
/// how a new error code would silently become final.
const FINAL_ERRORS: &[&str] = &[
    // The till already runs it, or something newer.
    "not_an_upgrade",
    // A per-machine install never installs itself.
    "managed",
    // The hub stopped offering it.
    "no_update_offered",
    // The hub moved on; the next check decides on the new offer.
    "offer_changed",
    // B56 (section 2, check 7): the hub says the till runs that version; never asked again for it.
    "runs_version",
    "updater_not_configured",
    "updater_unsupported_platform",
    // lgr#999: it crash-looped here and was rolled back from. Only a newer version ends that.
    REFUSED_AFTER_CRASH_LOOP,
];

/// lgr#999 — the answer of an attempt at the version a crash loop rolled back from (`refuses`).
pub const REFUSED_AFTER_CRASH_LOOP: &str = "refused_after_crash_loop";

pub fn is_final_error(err: &str) -> bool {
    FINAL_ERRORS
        .iter()
        .any(|code| err.strip_prefix(code).is_some_and(|rest| rest.is_empty() || rest.starts_with(':')))
}

/// The answer of an attempt made while another one is installing. It touches no promise: the
/// install it would have made is already under way.
pub const INSTALL_IN_PROGRESS: &str = "install_in_progress";

/// lgr#1000 — the answer of an install whose bridge still carried a fiscal command when the
/// installer was about to replace the app, past the bounded wait. ⚠ Not final: a promise retries it.
pub const FISCAL_COMMAND_IN_FLIGHT: &str = "fiscal_command_in_flight";

/// FR-20.131: an installer that is not what was signed: a kept one is thrown away and fetched once more.
pub const INSTALLER_DAMAGED: &str = "installer_damaged";

/// What the loop does with a promise on this tick (lgr#976).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestStep {
    Wait,
    /// Try now. With the till free this installs. Still in use at the retry time, it counts a
    /// deferral, which is what lets `MAX_DEFERRALS` force it through on a till that is never free.
    Attempt,
    /// Forget it, and say why.
    Withdraw(&'static str),
}

/// The promise's policy, pure so it is tested without a till: `now` in Unix seconds,
/// `secs_since_start` the process's age, `in_flight` whether a fiscal command is running right now
/// (`BridgeState::is_busy`).
///
/// ⚠ **Never during a command in flight.** A promise can force an install about
/// `MAX_DEFERRALS × RETRY_AFTER_DEFER_SECS` after one press, with nobody at the button, so it must
/// never land on a running command. `Busy` cannot say "in flight" from "recently", so the caller
/// says it; the next tick after the command ends is soon enough.
pub fn request_step(
    req: &InstallRequest,
    now: i64,
    secs_since_start: u64,
    till: TillState,
    in_flight: bool,
    auto_enabled: bool,
    turn_kept: bool,
) -> RequestStep {
    // ⚠ A request dated in the future is withdrawn, not waited for: a clock moved back by days would
    // otherwise keep it alive for days. Pressing Install again is cheap; a surprise install is not.
    let age = now - req.requested_at;
    if !(0..REQUEST_TTL_SECS).contains(&age) {
        return RequestStep::Withdraw("expired");
    }
    if req.origin == Origin::Auto && !auto_enabled {
        return RequestStep::Withdraw("automatic_updates_off");
    }
    if req.failures >= MAX_REQUEST_FAILURES {
        return RequestStep::Withdraw("failed");
    }
    // The start has the machine first, as for the loop's own first check.
    if secs_since_start < START_COOLDOWN_SECS || in_flight {
        return RequestStep::Wait;
    }
    // B56 (#1287): a turn kept, and the hub's own "ask again after". ⚠ No new turn is asked while one
    // is kept, ended or not: only once its last word is acknowledged (the protocol's section 6).
    if turn_kept || req.ask_after.is_some_and(|at| now < at) {
        return RequestStep::Wait;
    }
    let since = now - req.last_attempt_at;
    if req.last_error.is_some() {
        return if since >= RETRY_AFTER_FAILURE_SECS { RequestStep::Attempt } else { RequestStep::Wait };
    }
    match till {
        TillState::Idle => RequestStep::Attempt,
        TillState::MidReceipt => RequestStep::Wait,
        TillState::Busy if since >= RETRY_AFTER_DEFER_SECS as i64 => RequestStep::Attempt,
        TillState::Busy => RequestStep::Wait,
    }
}

/// What a promise the previous run left means at this start (lgr#976): kept, or why not.
pub fn reconcile_at_start(mut req: InstallRequest, running: &str, now: i64) -> Result<InstallRequest, &'static str> {
    if !is_upgrade(running, &req.version) {
        // This run IS that version, or a newer one: the promise was kept.
        return Err("installed");
    }
    if req.handed_over && !req.failed(now, "install_did_not_take") {
        // ⚠ Handed to the installer, and this is still the old version. Counted as a failure, so a
        // till whose installer always fails stops trying after `MAX_REQUEST_FAILURES` starts.
        return Err("failed");
    }
    Ok(req)
}

/// A promise withdrawn in this process, and why, for the Overview.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Withdrawn {
    pub version: String,
    pub reason: String,
    pub at: i64,
}

/// #1470: `Pending::installing` held for as long as this lives, and cleared on every way out, a
/// panic's unwinding included: a till never answers `install_in_progress` until its shell restarts.
struct Installing<'a>(&'a AtomicBool);

impl Drop for Installing<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// lgr#976 — the update the shell is waiting to install, shared by the Install button and the
/// background loop: how often it was put off, the install it promised, and whether an install is
/// under way.
#[derive(Default)]
pub struct Pending {
    pub deferrals: Deferrals,
    request: Mutex<Option<InstallRequest>>,
    /// Where `request` is saved. `None` keeps it in memory only (tests, and before `attach`).
    file: Mutex<Option<PathBuf>>,
    /// ⚠ One install at a time: the button and the loop can both decide to install at once.
    installing: AtomicBool,
    withdrawn: Mutex<Option<Withdrawn>>,
}

impl Pending {
    /// Save the promise in `file` from now on, and load what the previous run left there.
    pub fn attach(&self, file: PathBuf) -> Option<InstallRequest> {
        let loaded = load_request(&file);
        *self.file.lock().unwrap_or_else(|p| p.into_inner()) = Some(file);
        *self.request.lock().unwrap_or_else(|p| p.into_inner()) = loaded.clone();
        loaded
    }

    pub fn request(&self) -> Option<InstallRequest> {
        self.request.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    pub fn withdrawn(&self) -> Option<Withdrawn> {
        self.withdrawn.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Change the promise and save it, in one hold of the lock: the button and the loop both write.
    fn update<R>(&self, change: impl FnOnce(&mut Option<InstallRequest>) -> R) -> R {
        let mut guard = self.request.lock().unwrap_or_else(|p| p.into_inner());
        let out = change(&mut guard);
        let file = self.file.lock().unwrap_or_else(|p| p.into_inner()).clone();
        if let Some(path) = file {
            save_request(&path, guard.as_ref());
        }
        out
    }

    /// Replace the promise outright (`None` clears it).
    pub fn set(&self, req: Option<InstallRequest>) {
        self.update(|r| *r = req);
    }

    /// A deferral of `version`: the shell now owes this install.
    pub fn promise(&self, version: &str, origin: Origin, now: i64) {
        self.update(|r| match r {
            Some(req) if req.version == version => {
                // A person's press outranks the loop's own attempt: it survives automatic updates
                // being switched off.
                if origin == Origin::Button {
                    req.origin = Origin::Button;
                }
                req.deferred(now);
            }
            _ => *r = Some(InstallRequest::new(version, origin, now)),
        });
    }

    /// An attempt at `version` failed. Keeps the promise or withdraws it; true while it stands.
    pub fn failed(&self, version: &str, err: &str, now: i64) -> bool {
        let withdrawn = self.update(|r| {
            let req = r.as_mut().filter(|req| req.version == version)?;
            if req.failed(now, err) {
                return None;
            }
            *r = None;
            Some(if is_final_error(err) { err.to_string() } else { "failed".to_string() })
        });
        match withdrawn {
            Some(reason) => {
                self.note_withdrawn(version, &reason, now);
                false
            }
            None => self.request().is_some_and(|req| req.version == version),
        }
    }

    /// FR-20.131: `version` could not be fetched while the till works, for the Overview (`None`: it is now).
    /// ⚠ No attempt and no failure of the promise: its count and its clock stay as they are.
    pub fn fetch_said(&self, version: &str, err: Option<&str>) {
        self.update(|r| {
            if let Some(req) = r.as_mut().filter(|req| req.version == version) {
                let was = req.last_error.as_deref().is_some_and(|e| e.starts_with(INSTALLER_DAMAGED));
                if err.is_some() || was {
                    req.last_error = err.map(str::to_string);
                }
            }
        });
    }

    /// Forget the promise, and remember why for the Overview.
    pub fn withdraw(&self, version: &str, reason: &str, now: i64) {
        self.set(None);
        self.note_withdrawn(version, reason, now);
    }

    fn note_withdrawn(&self, version: &str, reason: &str, now: i64) {
        *self.withdrawn.lock().unwrap_or_else(|p| p.into_inner()) =
            Some(Withdrawn { version: version.to_string(), reason: reason.to_string(), at: now });
    }

    /// B56 (#1287): the hub gave no turn now. The install waits for it, asked again after
    /// `retry_after_secs`, or at once on the hub's `desktop:update` (`ask_now`). ⚠ Neither a
    /// deferral nor a failure: the counts are left as they are.
    pub fn waits(&self, version: &str, origin: Origin, now: i64, retry_after_secs: u64) {
        let at = now + retry_after_secs as i64;
        self.update(|r| match r {
            Some(req) if req.version == version => {
                if origin == Origin::Button {
                    req.origin = Origin::Button;
                }
                req.last_attempt_at = now;
                req.handed_over = false;
                req.ask_after = Some(at);
            }
            _ => {
                let mut req = InstallRequest::new(version, origin, now);
                req.ask_after = Some(at);
                *r = Some(req);
            }
        });
    }

    /// B56: the hub's `desktop:update`: a waiting promise asks at once. ⚠ An admin's request (`by:
    /// admin`) is a press of Install made from the Desktops page: the promise becomes the person's, so
    /// automatic updates switched off do not withdraw it (#1416, ruling 6).
    pub fn ask_now(&self, by: UpdateBy) {
        self.update(|r| {
            if let Some(req) = r.as_mut() {
                req.ask_after = None;
                if by == UpdateBy::Admin {
                    req.origin = Origin::Button;
                }
            }
        });
    }

    /// B56: nothing was handed to the installer after all (the turn said no, or was given back).
    fn not_handed_over(&self, version: &str) {
        self.update(|r| {
            if let Some(req) = r.as_mut().filter(|req| req.version == version) {
                req.handed_over = false;
            }
        });
    }

    /// Mark the promise for `version` handed over, BEFORE the handover.
    fn handing_over(&self, version: &str) {
        self.update(|r| {
            if let Some(req) = r.as_mut().filter(|req| req.version == version) {
                req.handed_over = true;
            }
        });
    }

    /// One install at a time: `install` runs with `installing` set, and `None` when another holds it.
    pub fn while_installing<R>(&self, install: impl FnOnce() -> R) -> Option<R> {
        if self.installing.swap(true, Ordering::SeqCst) {
            return None;
        }
        let held = Installing(&self.installing);
        let out = install();
        drop(held);
        Some(out)
    }
}

/// lgr#976 — where the promise is saved, beside the crash-loop state but in its own file, so the two
/// never overwrite each other's read-modify-write.
pub fn request_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(crate::paths::local_dir(app)?.join("update-request.json"))
}

/// ⚠ An unreadable file is no promise: fail closed, never a surprise install.
pub fn load_request(path: &Path) -> Option<InstallRequest> {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok())
}

/// `Pending::handing_over` for the installer of a start, which runs before the promise is loaded.
pub fn hand_over_request(path: &Path, version: &str) {
    if let Some(mut req) = load_request(path).filter(|r| same_version(&r.version, version)) {
        req.handed_over = true;
        save_request(path, Some(&req));
    }
}

/// Write it whole, or remove it. Through a temporary file, so a torn write leaves the old promise or
/// none, never half of one.
pub fn save_request(path: &Path, req: Option<&InstallRequest>) {
    let Some(req) = req else {
        let _ = std::fs::remove_file(path);
        return;
    };
    let Ok(text) = serde_json::to_string_pretty(req) else { return };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() && std::fs::rename(&tmp, path).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
}

/// Parse `1.2.3` / `v1.2.3` / `1.2.3-beta.1` / `1.2.3+build`.
///
/// ⚠ Strict: `1.2` and `1.2.3.4` are refused rather than coerced. A build tagged `v1.2` would
/// otherwise compare as `1.2.0` and could ship as an "upgrade" over `1.2.9`.
///
/// The prerelease is returned separately so precedence can follow semver §11.
pub fn parse_version(raw: &str) -> Option<(SemVer, String)> {
    let s = raw.trim();
    let s = s.strip_prefix('v').unwrap_or(s);
    // Drop build metadata: it takes no part in precedence.
    let s = s.split('+').next()?;
    let (core, pre) = match s.split_once('-') {
        Some((c, p)) => (c, p.to_string()),
        None => (s, String::new()),
    };
    if !pre.is_empty() && !pre.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
        return None;
    }

    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((SemVer { major, minor, patch }, pre))
}

fn cmp_prerelease(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    if a == b {
        return Ordering::Equal;
    }
    // ⚠ A release outranks any prerelease of the same version (semver §11.3). Backwards, and a
    // beta looks like an upgrade over the stable build it precedes.
    if a.is_empty() {
        return Ordering::Greater;
    }
    if b.is_empty() {
        return Ordering::Less;
    }
    let mut ai = a.split('.');
    let mut bi = b.split('.');
    loop {
        match (ai.next(), bi.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(x), Some(y)) => {
                let xn = x.parse::<u64>().ok();
                let yn = y.parse::<u64>().ok();
                let ord = match (xn, yn) {
                    (Some(p), Some(q)) => p.cmp(&q),
                    // Numeric identifiers rank below alphanumeric ones (semver §11.4.3).
                    (Some(_), None) => Ordering::Less,
                    (None, Some(_)) => Ordering::Greater,
                    (None, None) => x.cmp(y),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
}

pub fn compare(a: &(SemVer, String), b: &(SemVer, String)) -> std::cmp::Ordering {
    a.0.major
        .cmp(&b.0.major)
        .then(a.0.minor.cmp(&b.0.minor))
        .then(a.0.patch.cmp(&b.0.patch))
        .then_with(|| cmp_prerelease(&a.1, &b.1))
}

/// Is `candidate` strictly newer than `current`?
///
/// ⚠ **No downgrade, ever**, equality is not an upgrade (reinstalling the running version is how
/// an updater loops), and an unparseable version on EITHER side is refused. A tag typo must not
/// look like a newer release, and installing over a version nobody can read is how a rollback
/// becomes an upgrade.
pub fn is_upgrade(current: &str, candidate: &str) -> bool {
    let (Some(cur), Some(next)) = (parse_version(current), parse_version(candidate)) else {
        return false;
    };
    compare(&next, &cur) == std::cmp::Ordering::Greater
}

/// Does this build satisfy the hub's floor (FR-14.29)?
///
/// Mirrors the server's `meetsMinimum`, including its fail-closed directions: an empty or
/// unparseable minimum means none is set, and an unparseable current version satisfies nothing.
pub fn meets_minimum(current: &str, minimum: &str) -> bool {
    let Some(min) = parse_version(minimum) else { return true };
    let Some(cur) = parse_version(current) else { return false };
    compare(&cur, &min) != std::cmp::Ordering::Less
}

/// What the bridge says about the till right now.
///
/// `Idle` and `Busy` are constructed by `BridgeState::till_state` (C18).
///
/// ⚠ **`MidReceipt` is still never constructed, and that is a known gap, not an oversight.**
/// Recognising an OPEN fiscal receipt means reading the command stream, and the native bridge
/// deliberately does not interpret frames — the drivers on the hub do (C18: "the shell only moves
/// bytes"). A transport that started parsing commands to guess at receipt state would be the one
/// place in the system with a second, divergent opinion of the protocol.
///
/// What this costs is bounded and worth stating: for the first `MAX_DEFERRALS` attempts `Busy`
/// defers exactly as `MidReceipt` would, so the difference appears only at the force-through
/// limit — a till that has deferred seven times AND is mid-receipt at that moment, between two of
/// the receipt's commands (a command in flight is never forced through, lgr#1000). Closing it
/// needs the hub to TELL the shell a receipt is open, which is a protocol addition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TillState {
    Idle,
    /// A fiscal command ran within `BUSY_WINDOW_SECS`, or one is in flight. ⚠ Which of the two is
    /// not said here: `decide` and `request_step` take `in_flight` beside it (lgr#1000).
    Busy,
    /// A receipt is open. ⚠ The one state that is never overridden, however many deferrals.
    ///
    /// ⚠ Not yet reachable in production — see the type's note. The rule that acts on it is
    /// tested, so the day the hub can report it, the policy is already decided.
    #[allow(dead_code)]
    MidReceipt,
}

/// Whether to install now (FR-14.28's deferral rule).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateAction {
    Install,
    Defer,
    /// B56 (#1287): waits for its turn. ⚠ Neither a deferral nor a failure; `decide` never says it.
    Wait,
    /// FR-20.131: it installs at the shell's next start, the one moment the cloud gives it its turn.
    WaitForStart,
}

/// ⚠ The force-through counts deferrals, but `MidReceipt` is absolute. A till that has deferred
/// twenty times and is halfway through a customer's receipt still does not get interrupted —
/// "never mid-receipt" is what makes the force-through safe at all.
///
/// ⚠ **So is a command in flight** (lgr#1000). The force-through may override "a command ran
/// recently", never "a command is running". `Busy` cannot tell the two apart, so the caller says
/// it, from the predicate `request_step` takes too (`BridgeState::is_busy`). Before, the Install
/// button and the loop's own check passed `Busy` alone, and their eighth attempt could restart a
/// till in the middle of a fiscal command.
pub fn decide(state: TillState, in_flight: bool, deferrals: u32) -> UpdateAction {
    match state {
        TillState::MidReceipt => UpdateAction::Defer,
        _ if in_flight => UpdateAction::Defer,
        TillState::Idle => UpdateAction::Install,
        TillState::Busy if deferrals >= MAX_DEFERRALS => UpdateAction::Install,
        TillState::Busy => UpdateAction::Defer,
    }
}

/// How many times the current pending update has been put off, and for which version.
#[derive(Default)]
pub struct Deferrals {
    count: AtomicU32,
    /// The candidate the count belongs to.
    candidate: std::sync::Mutex<String>,
}

impl Deferrals {
    pub fn count(&self) -> u32 {
        self.count.load(Ordering::SeqCst)
    }

    pub fn record(&self) -> u32 {
        self.count.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// Point the counter at `candidate`, resetting it if that is a different version.
    ///
    /// ⚠ The count belongs to ONE pending update, not to the machine. Carried over, seven
    /// deferrals of last month's release would force an unrelated one through the moment it
    /// appeared — on a till that had never been offered it.
    pub fn target(&self, candidate: &str) {
        let Ok(mut current) = self.candidate.lock() else { return };
        if *current != candidate {
            *current = candidate.to_string();
            self.count.store(0, Ordering::SeqCst);
        }
    }
}

/// Are `a` and `b` the same version? Both must parse: an unreadable version is no version at all.
pub fn same_version(a: &str, b: &str) -> bool {
    match (parse_version(a), parse_version(b)) {
        (Some(x), Some(y)) => compare(&x, &y) == std::cmp::Ordering::Equal,
        _ => false,
    }
}

/// lgr#999 — what the hub is told, once, when an update went wrong.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryKind {
    /// The crash-looping version was replaced by the last known good one, with its kept installer.
    RolledBack,
    /// It crash-looped and nothing on this machine could put the last good version back: whoever
    /// manages it reinstalls (`reason` says why).
    CrashLoop,
    /// An update went ahead without the last good version's installer kept beside it, so a crash
    /// loop of it would have nothing to go back to. ⚠ Never worse than before #999: the update
    /// still installs.
    NoRollbackKept,
}

/// lgr#999 — the report itself, as `PUT /api/desktop/v1/self` carries it (`updateRecovery`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryReport {
    pub kind: RecoveryKind,
    /// The version that crash-looped, or, for `NoRollbackKept`, the one installed without a net.
    pub version: String,
    /// The last known good version: what it went back to, or would have.
    #[serde(default)]
    pub fallback: String,
    /// Starts in a row that did not reach the UI, the one that acted included.
    #[serde(default)]
    pub failed_starts: u32,
    /// Why there was no rollback (`recovery_reason`); empty for `RolledBack`.
    #[serde(default)]
    pub reason: String,
    /// Unix seconds, by this machine's clock.
    #[serde(default)]
    pub at: i64,
}

impl RecoveryReport {
    /// lgr#999 — `version` is being installed without the installer of `fallback` kept beside it,
    /// for `reason` (`rollback::not_kept`).
    pub fn no_rollback_kept(version: &str, fallback: &str, reason: &str, now: i64) -> Self {
        Self {
            kind: RecoveryKind::NoRollbackKept,
            version: version.to_string(),
            fallback: fallback.to_string(),
            failed_starts: 0,
            reason: reason.to_string(),
            at: now,
        }
    }
}

/// lgr#999 — the reasons a report gives, as the Desktops page translates them.
pub mod recovery_reason {
    /// A per-machine install (the MSI, or a Mac app this user cannot write): it never installs
    /// anything itself, so it only reports.
    pub const MANAGED: &str = "managed";
    /// No installer of the last good version was kept here.
    pub const NO_ROLLBACK_KEPT: &str = "no_rollback_kept";
    /// The kept installer failed its re-verification, so it was never run.
    pub const KEPT_INSTALLER_INVALID: &str = "kept_installer_invalid";
    /// The kept installer was handed over, and the refused build started again; or it could not
    /// even be started. Not tried a second time.
    pub const ROLLBACK_FAILED: &str = "rollback_failed";
    /// Only the Windows per-user installer can be re-run; elsewhere a crash loop is reported.
    pub const UNSUPPORTED_PLATFORM: &str = "unsupported_platform";
}

/// Crash-loop state (FR-14.28, lgr#999), in `update-state.json`.
///
/// ⚠ `last_known_good` is written **before** the attempt. Writing it after a successful start
/// sounds tidier and leaves a crash loop with nothing to roll back to — which is the entire
/// failure this exists for.
///
/// ⚠ **Backward compatible, field by field** (`#[serde(default)]` on the struct): a till on 0.1.15
/// updates into this with a file that has only the first four fields, and every new one starts
/// empty. Nothing may be renamed.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UpdateState {
    pub last_known_good: String,
    /// The version on trial: handed to its installer by this shell, or found running newer than
    /// `last_known_good` without it (`on_start`). Cleared when it reaches the UI.
    pub attempting: String,
    /// Starts of `attempting` in a row that did not reach the UI. ⚠ Counted at the TOP of
    /// `main()`, before the start, so a build that dies in setup or in a plugin's init counts too.
    pub consecutive_failed_starts: u32,
    /// lgr#999 — the crash loop of `attempting` has been dealt with: rolled back or reported. It
    /// goes to the hub once (`report`), and nothing acts on it again for this trial.
    pub rollback_reported: bool,
    /// lgr#999 — a version that crash-looped here and was rolled back from. The loop never offers
    /// or installs it again until a version newer than it appears (`refuses`).
    pub refused: String,
    /// lgr#999 — the rollback was handed to the kept installer. ⚠ Set BEFORE the handover: if the
    /// refused build starts again, the installer did not take, and it is not run a second time.
    pub rollback_handed_over: bool,
    /// lgr#999 — the report the hub has not acknowledged yet. Kept until it has, so a till that is
    /// offline for a week still says so when it comes back.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<RecoveryReport>,
}

/// How many starts in a row without reaching the UI before the last known good version is put back.
pub const CRASH_LOOP_LIMIT: u32 = 3;

/// What the start guard found (lgr#999), for `main()` to act on and to log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Guard {
    /// Not on trial: a proven version, or one this shell is not trying.
    Proven,
    /// On trial: this is start `n` in a row that has not reached the UI yet, this one included.
    Trial(u32),
    /// The kept installer put this version back in place of `from`, which crash-looped.
    RolledBack { from: String },
    /// The crash loop's limit: run the kept installer of `fallback`, and exit.
    RollBack { fallback: String, starts: u32 },
    /// The crash loop's limit, and nothing here can put the last good version back: start as
    /// usual (it may well fail again) and report it.
    ReportOnly { reason: &'static str, starts: u32 },
    /// FR-20 B59: the version kept beside this one is started, and this one leaves. `first`: this start went back from
    /// it; every later one only passes through.
    Beside { fallback: String, starts: u32, first: bool },
}

/// What the start guard may do on this machine (lgr#999).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StartEnv {
    /// A per-user install (`InstallKind::may_self_install`). A per-machine one only reports.
    pub may_self_install: bool,
    /// This platform's installer can be re-run with no question, per user: Windows' NSIS only.
    pub can_roll_back: bool,
    /// The version before is kept beside the installed one, and is started (`beside.rs`): Windows, per machine.
    pub beside: bool,
}

/// Why a kept installer cannot be run (lgr#999).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeptError {
    /// None was kept for that version.
    Missing,
    /// One was, and it failed a check an update makes: never run.
    Invalid(String),
}

impl UpdateState {
    /// Call before trying to install `candidate`: it may still wait for its turn, or fail to come.
    ///
    /// ⚠ B57: nothing of a running version on trial ends here. A version that never reaches its page still
    /// finds a newer one, and each try would start the count of its own starts over: it never went back.
    /// Its installer ends it (`handed_over`).
    pub fn begin_attempt(&mut self, running: &str, candidate: &str) {
        if !self.on_trial(running) {
            self.handed_over(running, candidate);
        }
    }

    /// `candidate` goes to its installer now: from here the trial is its. What was, for `not_handed_over`.
    pub fn handed_over(&mut self, running: &str, candidate: &str) -> Self {
        let was = self.clone();
        // Only record a GOOD version: one that reached the UI. Recording the candidate would make
        // the thing we are rolling back from the thing we roll back to.
        //
        // ⚠ lgr#999: nor the running version while it is itself on trial. A build whose UI never
        // comes up still runs its update loop, and could otherwise install a newer one and name
        // ITSELF the version to go back to.
        //
        // ⚠ B57: asked of `on_trial`, never of `attempting` alone: a newer version that waited for its
        // turn took that name, and at its next try the unproven one would become the way back.
        if parse_version(running).is_some() && !self.on_trial(running) {
            self.last_known_good = running.to_string();
        }
        self.attempting = candidate.to_string();
        self.consecutive_failed_starts = 0;
        self.rollback_reported = false;
        self.rollback_handed_over = false;
        // A version newer than the refused one is what ends the refusal.
        if is_upgrade(&self.refused, candidate) {
            self.refused.clear();
        }
        was
    }

    /// The installer of `handed_over` did not start: the trial is again whose it was. The report owed to
    /// the hub is not this one's to put back.
    pub fn not_handed_over(&mut self, was: Self) {
        *self = Self { report: self.report.take(), ..was };
    }

    /// The running version is good: its UI reported ready (C08's `shell_ready`) and, on trial, its check
    /// after the update proved it (B57).
    pub fn mark_started(&mut self, running: &str) {
        self.consecutive_failed_starts = 0;
        self.attempting = String::new();
        self.rollback_handed_over = false;
        if parse_version(running).is_some() {
            self.last_known_good = running.to_string();
            // The refused build (or a newer one) runs here after all, put back by hand: whatever
            // the refusal protected against is not this machine's problem any more.
            if !self.refused.is_empty() && !is_upgrade(running, &self.refused) {
                self.refused.clear();
            }
        }
    }

    /// B57: `running` is not proven here: handed to its installer by this shell, or newer than the last
    /// good version (`on_start`'s own rule). Its trial ends at the check's verdict (`check.rs`).
    pub fn on_trial(&self, running: &str) -> bool {
        same_version(&self.attempting, running) || (!self.last_known_good.is_empty() && is_upgrade(&self.last_known_good, running))
    }

    /// B57: `running` reached its UI on trial. The count of starts without the page ends here; the trial
    /// does not, so `last_known_good` stays the version before, and so does its kept installer.
    pub fn reached_ui(&mut self) {
        self.consecutive_failed_starts = 0;
        self.rollback_handed_over = false;
    }

    /// lgr#999 — is `offered` the build a crash loop rolled back from? Never offered or installed
    /// again: a version newer than it is a different build, and the refusal ends with it.
    pub fn refuses(&self, offered: &str) -> bool {
        same_version(&self.refused, offered)
    }

    /// lgr#999 — the start guard, at the top of `main()`: count this start when `running` is on
    /// trial, and at `CRASH_LOOP_LIMIT` decide what to do. Pure: `kept` re-verifies the kept
    /// installer of the version it is given, and is asked only when a rollback is possible at all.
    ///
    /// ⚠ **Counted only while the running version is the one on trial.** The last good version
    /// starting again (after a rollback, or because the installer never took) is not a failed start
    /// of the update.
    ///
    /// ⚠ The limit is counted in STARTS, at the start: the third start in a row that has not
    /// reached the UI is the rollback, so a crash-looping build gets two starts to come up.
    ///
    /// A version found running newer than `last_known_good` without this shell having handed it to
    /// an installer (IT's MSI, a person running a newer installer by hand) is put on trial too.
    /// Without that, a per-machine install, which never installs anything itself, could never see
    /// its crash loop at all.
    pub fn on_start(
        &mut self,
        running: &str,
        env: StartEnv,
        kept: impl FnOnce(&str) -> Result<(), KeptError>,
        now: i64,
    ) -> Guard {
        // ⚠ Before anything is counted: a version gone back from is no start on trial, however often it is opened.
        if env.beside && self.refuses(running) && is_upgrade(&self.last_known_good, running) {
            return self.goes_beside(running, kept, now);
        }
        if !same_version(&self.attempting, running) {
            if self.rollback_handed_over && same_version(&self.last_known_good, running) {
                // The kept installer put the last good version back. It counts nothing: it is proven.
                self.rollback_handed_over = false;
                return Guard::RolledBack { from: self.attempting.clone() };
            }
            if self.last_known_good.is_empty() || !is_upgrade(&self.last_known_good, running) {
                return Guard::Proven;
            }
            self.attempting = running.to_string();
            self.consecutive_failed_starts = 0;
            self.rollback_reported = false;
            self.rollback_handed_over = false;
        }
        self.consecutive_failed_starts = self.consecutive_failed_starts.saturating_add(1);
        let starts = self.consecutive_failed_starts;

        if self.rollback_handed_over {
            // ⚠ The rollback was handed over and this is the refused build again: it did not take.
            // Said once, never retried: an installer that fails every time must not run on every
            // start.
            self.rollback_handed_over = false;
            return self.report_only(running, recovery_reason::ROLLBACK_FAILED, starts, now);
        }
        if starts < CRASH_LOOP_LIMIT || self.rollback_reported {
            return Guard::Trial(starts);
        }
        self.rollback_reported = true;

        if env.beside {
            self.rollback_reported = false;
            return self.goes_beside(running, kept, now);
        }
        if !env.may_self_install {
            // ⚠ Never elevate: a per-machine install reports, and whoever manages it reinstalls.
            return self.report_only(running, recovery_reason::MANAGED, starts, now);
        }
        if !env.can_roll_back {
            return self.report_only(running, recovery_reason::UNSUPPORTED_PLATFORM, starts, now);
        }
        let fallback = self.last_known_good.clone();
        match kept(&fallback) {
            Ok(()) => {
                self.refused = running.to_string();
                self.rollback_handed_over = true;
                self.report = Some(RecoveryReport {
                    kind: RecoveryKind::RolledBack,
                    version: running.to_string(),
                    fallback: fallback.clone(),
                    failed_starts: starts,
                    reason: String::new(),
                    at: now,
                });
                Guard::RollBack { fallback, starts }
            }
            Err(KeptError::Missing) => self.report_only(running, recovery_reason::NO_ROLLBACK_KEPT, starts, now),
            Err(KeptError::Invalid(_)) => {
                self.report_only(running, recovery_reason::KEPT_INSTALLER_INVALID, starts, now)
            }
        }
    }

    /// The version beside this one, when it is the last good one and proven; else this one starts, and the hub is told
    /// why once. ⚠ Looked at again at every start: a check that only took too long is no answer for good.
    fn goes_beside(&mut self, running: &str, kept: impl FnOnce(&str) -> Result<(), KeptError>, now: i64) -> Guard {
        let (fallback, starts) = (self.last_known_good.clone(), self.consecutive_failed_starts);
        let reason = match kept(&fallback) {
            Ok(()) => {
                let first = !self.refuses(running);
                if first {
                    self.refused = running.to_string();
                    self.rollback_handed_over = true;
                    self.report = Some(RecoveryReport {
                        kind: RecoveryKind::RolledBack,
                        version: running.to_string(),
                        fallback: fallback.clone(),
                        failed_starts: starts,
                        reason: String::new(),
                        at: now,
                    });
                }
                return Guard::Beside { fallback, starts, first };
            }
            Err(KeptError::Missing) => recovery_reason::NO_ROLLBACK_KEPT,
            Err(KeptError::Invalid(_)) => recovery_reason::KEPT_INSTALLER_INVALID,
        };
        self.rollback_handed_over = false;
        if !same_version(&self.attempting, running) {
            self.attempting = running.to_string();
            self.consecutive_failed_starts = 0;
            self.rollback_reported = false;
        }
        if std::mem::replace(&mut self.rollback_reported, true) {
            return Guard::Trial(starts);
        }
        self.report_only(running, reason, starts, now)
    }

    fn report_only(&mut self, running: &str, reason: &'static str, starts: u32, now: i64) -> Guard {
        self.report = Some(RecoveryReport {
            kind: RecoveryKind::CrashLoop,
            version: running.to_string(),
            fallback: self.last_known_good.clone(),
            failed_starts: starts,
            reason: reason.to_string(),
            at: now,
        });
        Guard::ReportOnly { reason, starts }
    }

    /// lgr#999 — the kept installer could not even be started (`RollBack` was decided, the
    /// process was not created): report the crash loop instead, and never try it again.
    ///
    /// The refusal stands: the build did crash-loop here, and a person who puts the last good
    /// version back by hand must not have the loop reinstall it.
    pub fn rollback_not_started(&mut self, running: &str, now: i64) {
        self.rollback_handed_over = false;
        let starts = self.consecutive_failed_starts;
        self.report_only(running, recovery_reason::ROLLBACK_FAILED, starts, now);
    }

    /// lgr#999 — a report the RUNNING build should send before it starts: it is the one crash-
    /// looping, and may never get as far as the presence socket that carries every other report.
    ///
    /// ⚠ Only while it is still on trial. Once it has reached the UI, presence delivers the report,
    /// and a start must not wait on the hub: a till starting offline would pay for it every time.
    pub fn report_due_at_start(&self, running: &str) -> Option<RecoveryReport> {
        if !same_version(&self.attempting, running) {
            return None;
        }
        self.report
            .as_ref()
            .filter(|r| r.kind == RecoveryKind::CrashLoop && same_version(&r.version, running))
            .cloned()
    }

    /// lgr#999 — the hub acknowledged `sent`. Only that report is forgotten: one made since stays.
    pub fn report_delivered(&mut self, sent: &RecoveryReport) {
        if self.report.as_ref() == Some(sent) {
            self.report = None;
        }
    }
}

/// How the app was installed, which decides whether it may update itself (FR-14.28 §5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallKind {
    /// NSIS per-user on Windows, or any install the running account owns.
    PerUser,
    /// MSI per-machine. ⚠ **Managed**: check, notify, report — never self-install, never elevate.
    PerMachine,
}

impl InstallKind {
    pub fn as_str(self) -> &'static str {
        match self {
            InstallKind::PerUser => "per_user",
            InstallKind::PerMachine => "per_machine",
        }
    }

    pub fn may_self_install(self) -> bool {
        self == InstallKind::PerUser
    }
}

/// Decide from the executable's own location.
///
/// ⚠ **Never elevate** (C13's trap). A standard user cannot elevate `msiexec`, and trying
/// produces a UAC prompt on a till nobody will answer — so a per-machine install reports
/// `managed` and stops. Decided 2026-09-29: no elevated service, ever.
pub fn detect_install_kind(exe_path: &str) -> InstallKind {
    let p = exe_path.to_ascii_lowercase();
    if cfg!(windows) {
        // A per-user NSIS install lands under the user's own profile; an MSI lands in
        // Program Files, which a standard account cannot write.
        if p.contains("\\appdata\\local\\") || p.contains("\\users\\") && !p.contains("\\program files") {
            return InstallKind::PerUser;
        }
        return InstallKind::PerMachine;
    }
    // Linux `/usr` and `/opt` are machine-wide (and macOS `/Applications`, for callers that only
    // have a path; the running app asks `detect_install_kind_here`, which looks at permissions).
    if p.starts_with("/applications/") || p.starts_with("/usr/") || p.starts_with("/opt/") {
        InstallKind::PerMachine
    } else {
        InstallKind::PerUser
    }
}

/// The running app's install kind — what `try_install` and `install` act on.
///
/// ⚠ **macOS decides by PERMISSION, not by path.** Almost every Mac install is a drag into
/// `/Applications`, which an admin account can write without elevating — so "anything under
/// `/Applications` is managed" would mean no Mac ever updates itself. What actually matters is
/// whether the plugin can move the bundle without asking: when it cannot, its answer is an
/// administrator password prompt (AppleScript `with administrator privileges`), the one thing the
/// shell never does. So a Mac self-installs exactly when this user can write BOTH the folder the
/// `.app` sits in and the `.app` itself (moving a directory needs both), and is `managed`
/// otherwise — a standard account under an admin-installed app, or an app on a read-only volume.
pub fn detect_install_kind_here() -> InstallKind {
    let exe = std::env::current_exe().unwrap_or_default();
    if cfg!(target_os = "macos") {
        let Some(app) = exe.ancestors().find(|p| p.extension().is_some_and(|e| e == "app")) else {
            // Not running from a bundle (a dev build): nothing an updater should replace.
            return InstallKind::PerMachine;
        };
        let writable = app.parent().is_some_and(dir_writable) && dir_writable(app);
        return if writable { InstallKind::PerUser } else { InstallKind::PerMachine };
    }
    detect_install_kind(&exe.to_string_lossy())
}

/// Can this user create a file in `dir`? Asked by trying, because permission bits do not tell the
/// whole story (ACLs, a read-only volume, an app translocated by Gatekeeper).
fn dir_writable(dir: &std::path::Path) -> bool {
    let probe = dir.join(format!(".lgr-write-probe-{}", std::process::id()));
    match std::fs::File::create(&probe) {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// What a check found.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    /// A strictly newer version the hub is offering, if any.
    pub available: Option<String>,
    /// The hub refuses this build (FR-14.29).
    pub required: bool,
    /// `per_user` | `per_machine` — a per-machine install never self-installs.
    pub install_kind: &'static str,
    /// True when this machine must be updated by whoever manages it.
    pub managed: bool,
}

/// Where the rollback state lives.
///
/// ⚠ NOT in the keystore directory. This carries no credential, and putting it beside the key
/// would widen what a machine's secret directory holds for no reason.
pub fn state_file(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(state_path(&crate::paths::local_dir(app)?))
}

/// `update-state.json` in `dir`: what the start guard uses, before there is an app to ask.
pub fn state_path(dir: &Path) -> PathBuf {
    dir.join("update-state.json")
}

pub fn load_state(app: &tauri::AppHandle) -> UpdateState {
    state_file(app).map(|p| read_state(&p)).unwrap_or_default()
}

/// ⚠ An unreadable file is a fresh state: a torn write must not stop a till from starting.
pub fn read_state(path: &Path) -> UpdateState {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// Whole, through a temporary file, as the promise is saved (`save_request`): a torn write leaves
/// the old state, never half of one.
fn write_state(path: &Path, state: &UpdateState) {
    let Ok(text) = serde_json::to_string_pretty(state) else { return };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() && std::fs::rename(&tmp, path).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// One read-modify-write of the state at a time in this process.
///
/// ⚠ lgr#999: the state has more than one writer now (the start guard, `shell_ready`, an install,
/// and the presence thread acknowledging a report), and a write that started from an older read
/// would drop the others' changes: a refusal or a report lost to a race.
static STATE_LOCK: Mutex<()> = Mutex::new(());

/// Change the state at `path` and save it, written only if it changed.
pub fn change_state_at<R>(path: &Path, change: impl FnOnce(&mut UpdateState) -> R) -> R {
    let _hold = STATE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let before = read_state(path);
    let mut state = before.clone();
    let out = change(&mut state);
    if state != before {
        write_state(path, &state);
    }
    out
}

/// `change_state_at` on this app's file. Without one (no local directory) the change is made on
/// a fresh state and kept nowhere, as a load would have read it.
pub fn change_state<R>(app: &tauri::AppHandle, change: impl FnOnce(&mut UpdateState) -> R) -> R {
    match state_file(app) {
        Ok(path) => change_state_at(&path, change),
        Err(_) => change(&mut UpdateState::default()),
    }
}

/// Hand the artifact to the installer: `install.rs`, which runs nothing until the minisign key
/// pinned in `updater.pub` AND the platform signature (Authenticode `G ROX LTD`, or Developer ID
/// team `4TG7586MY5` + notarisation) both accept the bytes.
///
/// ⚠ While `updater.pub` is empty this is still `updater_not_configured` — the honest answer
/// until the one-time key generation has happened.
fn hand_to_installer(app: &tauri::AppHandle, version: &str, origin: Origin) -> Result<TurnOutcome, String> {
    let server = crate::settings::load(app).server_url;
    crate::install::install(app, &server, version, origin)
}

/// The install decision and, if it is time, the attempt (FR-14.28), for the button and the loop
/// alike.
///
/// ⚠ The promise's bookkeeping is HERE, once (lgr#976): a deferral promises the install, a failure
/// keeps or withdraws the promise, and an install already under way leaves it alone. A caller that
/// did its own would be a second, divergent opinion of what the shell has promised.
pub fn try_install(
    app: &tauri::AppHandle,
    running: &str,
    candidate: &str,
    till: TillState,
    in_flight: bool,
    pending: &Pending,
    origin: Origin,
) -> Result<UpdateAction, String> {
    attempt_settled(pending, candidate, origin, || attempt(app, running, candidate, till, in_flight, pending, origin), now_unix)
}

/// #1470: the answer of an attempt that panicked. ⚠ Not final: it goes through the promise's failure
/// path (`Pending::failed`: counted, backed off, withdrawn after `MAX_REQUEST_FAILURES`).
pub const INSTALL_PANICKED: &str = "install_panicked";

/// A panic's message, as `panic!` gave it.
pub fn panic_words(panic: &(dyn std::any::Any + Send)) -> String {
    panic
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| panic.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "a panic with no message".into())
}

/// `attempt`, and the promise's bookkeeping of its outcome.
///
/// ⚠ #1470: a panic in the attempt is caught HERE and answered `install_panicked: <message>`, which
/// goes through the failure path like any failed install: `failures`, `last_attempt_at` and so the
/// retry's backoff, and `handed_over` cleared, so the next start does not count an
/// `install_did_not_take` that never was. `installing` and the turn's `InHand` are guards, cleared
/// on the way out.
fn attempt_settled(
    pending: &Pending,
    candidate: &str,
    origin: Origin,
    attempt: impl FnOnce() -> Result<UpdateAction, String>,
    now: impl Fn() -> i64,
) -> Result<UpdateAction, String> {
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(attempt)).unwrap_or_else(|panic| {
        pending.not_handed_over(candidate);
        Err(format!("{INSTALL_PANICKED}: {}", panic_words(panic.as_ref())))
    });
    let now = now();
    match &outcome {
        Ok(UpdateAction::Defer) => pending.promise(candidate, origin, now),
        // B56: the promise was told when to ask again (`Pending::waits`) in `attempt`.
        Ok(UpdateAction::Wait | UpdateAction::WaitForStart) => {}
        Ok(UpdateAction::Install) => {}
        Err(e) if e == INSTALL_IN_PROGRESS => {}
        Err(e) => {
            pending.failed(candidate, e, now);
        }
    }
    outcome
}

fn attempt(
    app: &tauri::AppHandle,
    running: &str,
    candidate: &str,
    till: TillState,
    in_flight: bool,
    pending: &Pending,
    origin: Origin,
) -> Result<UpdateAction, String> {
    if !is_upgrade(running, candidate) {
        // Covers downgrades, equality and unparseable tags in one place.
        return Err("not_an_upgrade".into());
    }
    // lgr#999 — the check filters the offer too (`run_update_check`); this is the backstop for a
    // promise or a press of Install made before the crash loop.
    if load_state(app).refuses(candidate) {
        return Err(REFUSED_AFTER_CRASH_LOOP.into());
    }

    // A different candidate starts its own deferral count.
    pending.deferrals.target(candidate);

    let kind = detect_install_kind_here();
    if !kind.may_self_install() {
        // ⚠ Managed. Check, notify, report — never elevate (decided 2026-09-29).
        return Err("managed".into());
    }

    // B57: not while the running version's own check is under way, before anything of the attempt.
    if crate::check::holds_an_update(crate::page_is_up(), crate::on_trial_undecided(app).is_some()) {
        pending.waits(candidate, origin, now_unix(), ASK_AGAIN_SECS);
        change_turn(app, |t| t.waiting(candidate, &now_iso()));
        log_info(app, &format!("{}: {candidate} waits for the check of {running}; tried again in {ASK_AGAIN_SECS} s", origin.log_prefix()));
        return Ok(UpdateAction::Wait);
    }

    match decide(till, in_flight, pending.deferrals.count()) {
        UpdateAction::Defer | UpdateAction::Wait | UpdateAction::WaitForStart => {
            pending.deferrals.record();
            change_turn(app, |t| t.waiting(candidate, &now_iso()));
            Ok(UpdateAction::Defer)
        }
        UpdateAction::Install => {
            // `installing` is clear again once this returns: reached on a failure, or with no turn,
            // since a successful install exits (Windows) or restarts (macOS) inside it.
            let Some(handed) = pending.while_installing(|| {
                // ⚠ BEFORE the attempt. Written afterwards, a crash loop has nothing to roll back to.
                change_state(app, |s| s.begin_attempt(running, candidate));
                pending.handing_over(candidate);
                hand_to_installer(app, candidate, origin)
            }) else {
                return Err(INSTALL_IN_PROGRESS.into());
            };
            match handed {
                Ok(TurnOutcome::Installed) | Ok(TurnOutcome::NoTurn) => Ok(UpdateAction::Install),
                // *Not now* puts the install off as a busy till does.
                Ok(TurnOutcome::NotNow) => {
                    pending.not_handed_over(candidate);
                    pending.deferrals.record();
                    change_turn(app, |t| t.waiting(candidate, &now_iso()));
                    Ok(UpdateAction::Defer)
                }
                // "Waits for its turn": neither a deferral nor a failure.
                Ok(TurnOutcome::Waits { reason, retry_after_secs }) => {
                    pending.not_handed_over(candidate);
                    pending.waits(candidate, origin, now_unix(), retry_after_secs);
                    change_turn(app, |t| t.waiting(candidate, &now_iso()));
                    log_info(app, &format!("{}: {candidate} waits for its turn ({reason}); asked again in {retry_after_secs} s", origin.log_prefix()));
                    Ok(waits_as(&reason))
                }
                Err(e) => {
                    pending.not_handed_over(candidate);
                    Err(e)
                }
            }
        }
    }
}

fn log_info(app: &tauri::AppHandle, msg: &str) {
    use tauri::Manager;
    app.state::<crate::AppState>().logger.info(msg);
}

// ── The turn (FR-20 B56, #1287) ─────────────────────────────────────────────────────────────────
//
// The tills of a shop install one at a time, and never on a till that sells. The protocol is ONE
// page, `docs/architecture/the-turn-protocol.md` (#1434): where this code and the page disagree, the
// page wins. "Section N" below is that page's section.

/// The notice's seconds before the second question (section 3).
pub const NOTICE_SECS: u64 = 10;
/// Section 4: `installing` acknowledged within this, or nothing is installed and the turn is given back.
pub const INSTALLING_ACK_SECS: u64 = 50;
/// #1540: with no install begun the till opens its printer by itself this long after its second question
/// was SENT (`opens_at`): the hub's 2 minutes (`TAKE_BACK_MS`) run from that question's arrival, never
/// before it, and 15 seconds are left for a slow disk (a hub from before #1540 sells again at the 2 minutes).
pub const YES_OPEN_SECS: i64 = 120 - 15;

/// #1540: the uptime at which the hold of `turn`'s yes ends by itself. `kept`: the turn as it was on disk
/// before the yes, at `asked`, stamped right before its second question was sent; `now` when it has no
/// stamp. `None` (no uptime can be read): no such end.
pub fn opens_at(kept: Option<&HeldTurn>, turn: &str, now: Option<i64>) -> Option<i64> {
    let sent = kept.filter(|h| h.turn == turn && h.step == HeldStep::Asked).and_then(|h| h.uptime);
    sent.or(now).map(|at| at + YES_OPEN_SECS)
}
/// Section 4: a kept word is said on every report, every this often, until it is acknowledged.
pub const SAY_AGAIN_SECS: u64 = 15;
/// Section 9: a refusal that names no `retryAfterSec` waits this.
pub const ASK_AGAIN_SECS: u64 = 60;
/// Section 3 and the waits table: a first question that got no answer is asked again after this.
pub const NO_ANSWER_ASK_SECS: u64 = 10;
/// The waits table: the shell's wait for an answer to a question.
pub const QUESTION_SECS: u64 = 10;
/// A second question with no answer asks again; after this many rounds in one go the yes in hand is
/// given back and the turn is asked for later.
const ROUNDS_MAX: u32 = 3;
/// What a refused command is answered with while the till is updating (section 8).
pub const TILL_UPDATING: &str = "till_updating";

/// A step of the holder's words (`PUT /api/desktop/v1/self`, field `turn`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WordStep {
    Installing,
    Started,
    Verdict,
    GiveBack,
    /// Section 7 of a way back: its yes was had, and no installer of it runs or will. ⚠ Never kept in
    /// `HeldTurn::word`: the version before does not know it, and would read no state at all.
    BackNotMade,
}

/// One word of the holder of a turn. ⚠ Every word names its turn, and every word but `give_back` the
/// version it is of (row 90): a copy that arrives late, in the till's next turn, acts on nothing.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnWord {
    pub step: WordStep,
    pub turn: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub printer_answered: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub back_to: Option<String>,
}

impl TurnWord {
    fn of(step: WordStep, turn: &str, version: Option<&str>) -> Self {
        Self {
            step,
            turn: turn.to_string(),
            version: version.map(str::to_string),
            verdict: None,
            reason: None,
            printer_answered: None,
            back_to: None,
        }
    }

    pub fn installing(turn: &str, version: &str) -> Self {
        Self::of(WordStep::Installing, turn, Some(version))
    }

    /// `started` with `version`, the version that runs.
    pub fn started(turn: &str, version: &str) -> Self {
        Self::of(WordStep::Started, turn, Some(version))
    }

    /// `started` of the version a till went back to (section 4: "after a way back, by the version it
    /// went back to"): `version` and `backTo` both name the one it runs.
    pub fn started_back(turn: &str, running: &str) -> Self {
        Self { back_to: Some(running.to_string()), ..Self::of(WordStep::Started, turn, Some(running)) }
    }

    /// The version passed its check here (B57). `printer_answered`: on every device the till carries;
    /// not said otherwise, and the hub then holds the next till with a device (`printer_unproven`).
    pub fn passed(turn: &str, version: &str, printer_answered: bool) -> Self {
        Self {
            verdict: Some("passed".into()),
            printer_answered: printer_answered.then_some(true),
            ..Self::of(WordStep::Verdict, turn, Some(version))
        }
    }

    /// B57: a check of it failed here; the way back to `back_to` follows, on the hub's yes.
    pub fn failed(turn: &str, version: &str, back_to: Option<&str>) -> Self {
        Self {
            verdict: Some("failed".into()),
            reason: Some("check_failed".into()),
            back_to: back_to.map(str::to_string),
            ..Self::of(WordStep::Verdict, turn, Some(version))
        }
    }

    /// The till went back by itself from `version` and runs `back_to` (lgr#999's crash-loop rollback).
    pub fn went_back(turn: &str, version: &str, back_to: &str, reason: &str) -> Self {
        Self {
            verdict: Some("back".into()),
            reason: Some(reason.chars().take(64).collect()),
            back_to: Some(back_to.to_string()),
            ..Self::of(WordStep::Verdict, turn, Some(version))
        }
    }

    /// It will not install now: it installed nothing (section 4).
    pub fn give_back(turn: &str) -> Self {
        Self::of(WordStep::GiveBack, turn, None)
    }

    /// The way back's yes was had, and it was not made: `why`, in at most 40 characters.
    pub fn back_not_made(turn: &str, version: &str, why: &str) -> Self {
        Self { reason: Some(why.chars().take(40).collect()), ..Self::of(WordStep::BackNotMade, turn, Some(version)) }
    }

    /// Whether `ack` acknowledges THIS word: its step and its turn, and `ack: true`.
    pub fn acknowledged_by(&self, ack: &WordAck) -> bool {
        ack.ack && ack.step == self.step && ack.turn == self.turn
    }
}

/// The hub's answer to a word, on the report's answer (`turn`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct WordAck {
    pub step: WordStep,
    pub turn: String,
    #[serde(default)]
    pub ack: bool,
    #[serde(default)]
    pub acted: bool,
}

/// Whether the till's window (`lgr-web`) is open, and since when by the till's clock (row 40).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct WindowWord {
    pub open: bool,
    pub since: String,
}

/// Since when a fetched version waits for a free moment (`updateWait` on the report, section 8).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct UpdateWait {
    pub version: String,
    pub since: String,
    /// #1526: for how many seconds more the last fiscal command keeps the till in use. ⚠ Seconds, not
    /// a time: the till's clock may be hours off. Set on a report only, never kept.
    #[serde(default, rename = "busySecs", skip_serializing_if = "Option::is_none")]
    pub busy_secs: Option<i64>,
    /// FR-20.131: it is kept here, and the till's next start installs it. ⚠ Set on a report only, never kept.
    #[serde(default, rename = "startInstall", skip_serializing_if = "std::ops::Not::not")]
    pub start_install: bool,
}

/// #1526: what is left of `BUSY_WINDOW_SECS`, `since` seconds after the last fiscal command.
pub fn busy_left(since: i64) -> Option<i64> {
    (since < BUSY_WINDOW_SECS).then_some(BUSY_WINDOW_SECS - since)
}

/// #1526: whether the hub is told again until when the till is in use (Unix seconds): when that
/// begins, ends, or moved by a minute or more, never at each command of a receipt.
pub fn busy_moved(told: Option<i64>, now: Option<i64>) -> bool {
    match (told, now) {
        (Some(t), Some(n)) => (n - t).abs() >= 60,
        (t, n) => t.is_some() != n.is_some(),
    }
}

/// What every report carries for the turn: its number, the window, the word to say, and the wait.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReportExtras {
    /// Row 93: the shell's report counter, kept across its starts.
    pub seq: u64,
    pub window: Option<WindowWord>,
    pub turn: Option<TurnWord>,
    /// `None` says that nothing waits (sent as `null`).
    pub update_wait: Option<UpdateWait>,
    /// B57: the verdict of the check after an update, until the hub has it.
    pub check: Option<crate::check::UpdateCheck>,
    /// B57: the version that runs is on trial, with no verdict yet.
    pub trial: Option<crate::check::UpdateTrial>,
    /// B57: the version the till can go back to (`null` said too: none).
    pub way_back_to: Option<String>,
    /// B57, row 92: the answer to an administrator's ask, until the hub has it.
    pub back_answer: Option<crate::way_back::BackAnswer>,
}

impl ReportExtras {
    /// Put these on a report's body.
    pub fn apply(&self, body: &mut serde_json::Value) {
        body["seq"] = serde_json::json!(self.seq);
        if let Some(w) = &self.window {
            body["window"] = serde_json::json!(w);
        }
        if let Some(t) = &self.turn {
            body["turn"] = serde_json::json!(t);
        }
        body["updateWait"] = serde_json::json!(self.update_wait);
        if let Some(c) = &self.check {
            body["updateCheck"] = serde_json::json!(c);
        }
        if let Some(t) = &self.trial {
            body["updateTrial"] = serde_json::json!(t);
        }
        body["wayBackTo"] = serde_json::json!(self.way_back_to);
        if let Some(a) = &self.back_answer {
            body["wayBackAsk"] = serde_json::json!(a);
        }
    }
}

/// The step a turn the shell keeps has reached (section 6), on disk across a restart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HeldStep {
    /// A first question's yes put off by *Not now*: its word is `give_back`, at once.
    Asked,
    /// The second question's yes, kept before `installing` is said (section 3).
    Confirmed,
    /// `installing` acknowledged, kept before the installer starts (section 4).
    Installing,
    /// `started` acknowledged under the turn's version: its verdict follows.
    Started,
    /// Its verdict `failed`: the way back asks its own second question (section 3).
    Failed,
    /// The way back's yes, kept before the way back starts.
    GoingBack,
    /// Learned only from `turn_ended`, by a shell that lost its disk state (section 6, #1434 mend 5).
    Unknown,
}

impl HeldStep {
    /// The step `own_turn` names. ⚠ One this build does not know is read as `installing`: the step
    /// whose word waits until it knows that no installer of the turn runs, the one that never frees a
    /// till too early.
    pub fn of_hub(step: &str) -> Self {
        match step {
            "started" => HeldStep::Started,
            "failed" => HeldStep::Failed,
            "going_back" => HeldStep::GoingBack,
            _ => HeldStep::Installing,
        }
    }
}

/// An installer the shell started for a turn: its process id and the process's start time, as the
/// platform says it (`install::procs`). ⚠ Both: an id alone may be reused.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct InstallerRun {
    pub pid: u32,
    pub start: String,
}

/// A turn the shell keeps on disk (section 6): from the second question's yes, or as the hub told it
/// (`own_turn`, `turn_ended`), until its last word is acknowledged.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldTurn {
    pub turn: String,
    pub version: String,
    pub step: HeldStep,
    /// At `failed` and `going_back`: the version it goes back to.
    #[serde(default)]
    pub back_to: Option<String>,
    /// A hold of a shell from before the turn (`own_turn` with `legacy: true`).
    #[serde(default)]
    pub legacy: bool,
    /// The hub ended it (`turn_ended`, or `stale` to its second question): never installed or gone
    /// back under, its word still said (section 6, "A kept turn the hub has ended").
    #[serde(default)]
    pub hub_ended: bool,
    /// Told by the hub (`own_turn`, `turn_ended`) rather than heard by this shell: no kept
    /// acknowledgement to count a boot from, and never `installing` (section 4).
    #[serde(default)]
    pub told: bool,
    /// When it was last stamped (Unix seconds): its step kept, or the file of an installer of it
    /// kept before a spawn. ⚠ The wall clock: a boot since is read by `uptime`, never by this.
    pub since: i64,
    /// The machine's uptime at that stamp, in seconds (`Procs::uptime`: monotonic since boot, never
    /// read off the wall clock): an uptime now below it is a boot since (#1418 mend 2, ruling 2).
    /// `None`: not read, and then no boot is proven by it.
    #[serde(default)]
    pub uptime: Option<i64>,
    /// The installers this shell started for it (an install's, a way back's), kept right after each
    /// spawn.
    #[serde(default)]
    pub installers: Vec<InstallerRun>,
    /// The files those installers run from, kept BEFORE each spawn: the window before its id is kept.
    #[serde(default)]
    pub installer_paths: Vec<String>,
    /// The turn's version is proven here: its verdict is due once `started` is acknowledged. ⚠ By its
    /// check (B57); at its UI only where it was no more on trial.
    #[serde(default)]
    pub ui: bool,
    /// B57: its printer answered, on every device the till carries.
    #[serde(default)]
    pub printer_answered: bool,
    /// B57: a check of it failed: its verdict is `failed`, and its way back follows.
    #[serde(default)]
    pub check_failed: bool,
    /// The word decided for it, said on every report until it is acknowledged.
    #[serde(default)]
    pub word: Option<TurnWord>,
    /// Since when that word is said.
    #[serde(default)]
    pub word_since: Option<i64>,
    /// A way back's second question refused: asked again not before this (Unix seconds).
    #[serde(default)]
    pub way_back_after: Option<i64>,
    /// The way back had its yes and then could not run (its installer cannot be made, did not
    /// start, or its `going_back` was not kept): its second question is never asked again for this
    /// turn; the first question, slowly, learns the turn's state (#1418 mend 2, ruling 1).
    #[serde(default)]
    pub way_back_stuck: bool,
    /// B57 step 3: a turn given for a way back that was asked, and by whom. ⚠ It brought no version here.
    #[serde(default)]
    pub asked_back: Option<crate::way_back::AskedBack>,
    /// Its second question went out: a yes may stand on the hub, which no `give_back` ends.
    #[serde(default)]
    pub confirm_sent: bool,
    /// Row 88: gone back alone by a person's yes, from this step. ⚠ The step itself is `going_back` then, never
    /// one of its own: the version before may not know it, and would read no state at all.
    #[serde(default)]
    pub alone: Option<HeldStep>,
    /// The till's OWN turn, brought to `failed` by this press or ask and by no failed check: with it gone, the
    /// turn goes back to `started` (`TurnState::unasked`).
    #[serde(default)]
    pub pressed: Option<crate::way_back::AskedBack>,
    /// The hub's yes to go back said `notMade`: it knows the word `back_not_made`.
    #[serde(default)]
    pub not_made_ok: bool,
    /// Why its way back was not made. ⚠ On disk before the printer opens: no installer starts for it again.
    #[serde(default)]
    pub not_made: Option<String>,
    /// An installer of its way back was about to start (`install::keep_installer_path`).
    #[serde(default)]
    pub back_spawned: bool,
    /// The hub ended the turn with the check's verdict while a press held it: given back, it is over.
    #[serde(default)]
    pub check_over: bool,
    /// FR-20 B59: the question of an installer that somebody else runs (`outside.rs`), `turn` its name. ⚠ No installer of
    /// this shell's: whether it is over is `outside::over`, and `started` is its last word.
    #[serde(default)]
    pub outside: bool,
    /// The program that installer left was started once.
    #[serde(default)]
    pub outside_started: bool,
}

impl HeldTurn {
    fn new(turn: &str, version: &str, step: HeldStep, now: i64) -> Self {
        Self {
            turn: turn.to_string(),
            version: version.to_string(),
            step,
            back_to: None,
            legacy: false,
            hub_ended: false,
            told: false,
            since: now,
            uptime: None,
            installers: Vec::new(),
            installer_paths: Vec::new(),
            ui: false,
            printer_answered: false,
            check_failed: false,
            word: None,
            word_since: None,
            way_back_after: None,
            way_back_stuck: false,
            asked_back: None,
            confirm_sent: false,
            alone: None,
            pressed: None,
            not_made_ok: false,
            not_made: None,
            back_spawned: false,
            check_over: false,
            outside: false,
            outside_started: false,
        }
    }

    /// FR-20 B59: the question of an installer that somebody else runs.
    pub fn outside(question: &str, version: &str, step: HeldStep, now: i64) -> Self {
        Self { outside: true, ..Self::new(question, version, step, now) }
    }

    /// B57 step 3: the first question's yes to a way back; `confirm_sent` right before its second question.
    pub fn asked_back(turn: &str, b: &crate::way_back::AskedBack, confirm_sent: bool, now: i64) -> Self {
        Self { back_to: Some(b.to.clone()), asked_back: Some(b.clone()), confirm_sent, ..Self::new(turn, &b.from, HeldStep::Asked, now) }
    }

    /// A way back's second question had no answer: that very question again.
    pub fn asks_again(&self) -> bool {
        let of_an_ask = (self.step == HeldStep::Asked && self.asked_back.is_some()) || (self.step == HeldStep::Failed && self.pressed.is_some());
        of_an_ask && self.confirm_sent && !self.hub_ended && self.word.is_none() && self.not_made.is_none()
    }

    /// The press or the ask it goes back for.
    pub fn back_ask(&self) -> Option<&crate::way_back::AskedBack> {
        self.asked_back.as_ref().or(self.pressed.as_ref())
    }

    /// The word it says now: the one decided, or that its way back was not made.
    pub fn word_now(&self) -> Option<TurnWord> {
        let not_made = || self.not_made.as_ref().filter(|_| self.alone.is_none()).map(|why| TurnWord::back_not_made(&self.turn, &self.version, why));
        self.word.clone().or_else(not_made)
    }

    /// Its word is only that a way back is off: said before anything new is asked.
    pub fn owes_back_off(&self) -> Option<TurnWord> {
        self.word_now().filter(|w| w.step == WordStep::BackNotMade || self.press_off())
    }

    /// Its own turn, given back by a press that was called off: at `started` again, its check going on.
    pub fn press_off(&self) -> bool {
        !self.legacy && self.step == HeldStep::Started && self.word.as_ref().is_some_and(|w| w.step == WordStep::GiveBack)
    }

    /// Row 88: as it goes back alone.
    pub fn gone_alone(&self, to: &str) -> Self {
        let from = self.alone.unwrap_or(self.step);
        Self { step: HeldStep::GoingBack, alone: Some(from), back_to: Some(to.to_string()), word: None, word_since: None, ..self.clone() }
    }

    /// A first question's yes: put off (*Not now*), or about to ask its second question (#1540). Kept so,
    /// a yes to that question the shell never heard is given back, by a shell started again too.
    pub fn asked(turn: &str, version: &str, now: i64) -> Self {
        Self::new(turn, version, HeldStep::Asked, now)
    }

    /// The second question's yes (section 3: kept before `installing`).
    pub fn confirmed(turn: &str, version: &str, now: i64) -> Self {
        Self::new(turn, version, HeldStep::Confirmed, now)
    }

    /// Its own turn, as `own_turn` named it (section 2, check 1 and 2).
    pub fn own_turn(turn: &str, version: &str, step: HeldStep, legacy: bool, back_to: Option<String>, now: i64) -> Self {
        Self { told: true, legacy, back_to, ..Self::new(turn, version, step, now) }
    }

    /// A turn of its own that the hub ended, learned from `turn_ended` with nothing kept (#1434 mend 5).
    pub fn ended_unknown(turn: &str, version: &str, now: i64) -> Self {
        Self { told: true, hub_ended: true, ..Self::new(turn, version, HeldStep::Unknown, now) }
    }

    /// Whether the shell refuses its till's commands for it (section 4, "The shell's own refusal"):
    /// from a kept `confirmed`, `installing` or `going_back`, and a turn the hub ended while it refused.
    /// ⚠ Never from `failed` (the till sells there), `started`, a put-off yes or a legacy hold.
    /// #1540: nor once its word is decided, which it is only when no installer of it runs or can still
    /// start: the printer opens BEFORE the word is said, so a hub that heard it never sells on a till
    /// whose shell still waits for the answer. The hub refuses until it hears.
    pub fn refuses(&self) -> bool {
        let off = self.not_made.is_some() && self.alone.is_none();
        !off && !self.legacy && self.word.is_none() && matches!(self.step, HeldStep::Confirmed | HeldStep::Installing | HeldStep::GoingBack | HeldStep::Unknown)
    }

    /// Section 6's table: by the step and the version the shell runs, what it does now.
    /// `no_installer`: whether it KNOWS that no installer of the turn (or of its way back) runs or can
    /// still start; asked only where the table needs it.
    pub fn next(&self, running: &str, refused: &str, no_installer: impl Fn(&HeldTurn) -> bool) -> Next {
        use Next::{Nothing, Say, WayBack};
        // Looked at once, and only where a row needs it (a look reads the machine's processes).
        let looked = std::cell::OnceCell::new();
        let no_installer = |h: &HeldTurn| *looked.get_or_init(|| no_installer(h));
        let (t, v) = (self.turn.as_str(), self.version.as_str());
        let mine = same_version(running, v);
        if self.legacy {
            // (never `mine`: an ask whose `runs` is the hold's version ends it on the hub)
            return if no_installer(self) { Say(TurnWord::give_back(t)) } else { Nothing };
        }
        // B57, row 88: alone. (Still `mine` with no installer left: it did not take, `TurnState::decide`.)
        if self.alone.is_some() {
            return if mine || !no_installer(self) { Nothing } else { Say(TurnWord::went_back(t, v, running, crate::way_back::BACK_PERSON)) };
        }
        if let Some(why) = self.not_made.as_ref().filter(|_| mine) {
            return Say(TurnWord::back_not_made(t, v, why));
        }
        if self.asks_again() {
            // Another version runs: it went back by hand, maybe under a yes nobody heard.
            return match mine {
                true => WayBack,
                false if no_installer(self) => Say(TurnWord::went_back(t, v, running, "rolled_back")),
                false => Nothing,
            };
        }
        // ⚠ A `confirmed` with an installer's file or process kept on it (one that did not start, the
        // start guard's) is read as `installing`: its word waits for the look (#1418 mend 1, ruling 1).
        let step = match self.step {
            HeldStep::Confirmed if !self.installers.is_empty() || !self.installer_paths.is_empty() => HeldStep::Installing,
            s => s,
        };
        match step {
            HeldStep::Asked => Say(TurnWord::give_back(t)),
            // No installer reached a kept `confirmed`: it starts one only once `installing`'s
            // acknowledgement is kept. At once.
            HeldStep::Confirmed if mine => Say(TurnWord::started(t, v)),
            HeldStep::Confirmed => Say(TurnWord::give_back(t)),
            HeldStep::Unknown | HeldStep::Installing if !no_installer(self) => Nothing,
            HeldStep::Unknown | HeldStep::Installing if mine => Say(TurnWord::started(t, v)),
            // It ran here and the shell went back by itself (the start guard's way back, `refused`).
            HeldStep::Installing if same_version(refused, v) => Say(TurnWord::went_back(t, v, running, "rolled_back")),
            // Row 42: the turn's version never ran here.
            HeldStep::Unknown | HeldStep::Installing => Say(TurnWord::give_back(t)),
            // Its check (B57), then the verdict.
            HeldStep::Started if mine => {
                if self.check_failed {
                    Say(TurnWord::failed(t, v, self.back_to.as_deref()))
                } else if self.ui {
                    Say(TurnWord::passed(t, v, self.printer_answered))
                } else {
                    Nothing
                }
            }
            HeldStep::Started if no_installer(self) => Say(TurnWord::went_back(t, v, running, "rolled_back")),
            HeldStep::Started => Nothing,
            // An ended turn is never gone back under: its word, `started` of the version it runs.
            HeldStep::Failed if mine && self.hub_ended => Say(TurnWord::started(t, v)),
            HeldStep::Failed if mine => WayBack,
            HeldStep::Failed | HeldStep::GoingBack if !no_installer(self) => Nothing,
            HeldStep::Failed | HeldStep::GoingBack if !mine => Say(TurnWord::started_back(t, running)),
            HeldStep::GoingBack if self.hub_ended => Say(TurnWord::started(t, v)),
            // No earlier installer of the way back runs: ask its second question again (#1434 mend 3).
            HeldStep::GoingBack => WayBack,
            HeldStep::Failed => Nothing,
        }
    }
}

/// What the shell does now for a turn it keeps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Next {
    /// Say this word, naming the turn, on every report until it is acknowledged.
    Say(TurnWord),
    /// Say nothing yet: look again at the next report (section 6).
    Nothing,
    /// The way back's second question, when the till is free (section 3).
    WayBack,
}

impl Next {
    fn word(&self) -> Option<&TurnWord> {
        match self {
            Next::Say(w) => Some(w),
            _ => None,
        }
    }
}

/// What section 6 looks at to KNOW that no installer of a turn runs or can still start. A trait so the
/// rule is tested without processes; the platform's is `install::procs::Here`.
pub trait Procs {
    /// The start time of process `pid` while it runs; `Ok(None)` when none runs; `Err` when it cannot
    /// be told.
    fn start_of(&self, pid: u32) -> Result<Option<String>, String>;
    /// Whether a process `run` started, or one they started, still runs (a shell aside: it is the one
    /// instance once the old one has exited).
    fn children_run(&self, run: &InstallerRun) -> Result<bool, String>;
    /// How long the machine has been up, in seconds, by a counter monotonic since its boot (never
    /// the wall clock, which a step moves): `install::procs::uptime`.
    fn uptime(&self) -> Option<i64>;
    /// Whether a process runs from one of `paths`, or from a file whose name ends with one of
    /// `suffixes`. `Err` when the processes' paths cannot be read.
    fn runs_from(&self, paths: &[String], suffixes: &[String]) -> Result<bool, String>;
}

/// Whether the machine booted since `h` was last stamped: every process of before is gone, and the
/// shell starts an installer of a turn only right after a stamp, so none of it runs or can still
/// start (section 6).
///
/// ⚠ By the uptime alone (#1418 mend 2, ruling 2): an uptime now BELOW the one kept at the stamp. The
/// counter only grows while the machine is up (sleep and hibernation included), so it falls only by
/// a boot; a step of the wall clock moves neither. No wall-clock rule beside it (dropped, not an
/// AND): `now − uptime` moved with every step. A boot whose new uptime has already grown past the
/// kept one is not seen: the side that never frees a till too early (the other looks decide). No
/// uptime kept: no boot proven.
pub fn booted_since(h: &HeldTurn, uptime_now: i64) -> bool {
    h.uptime.is_some_and(|kept| uptime_now < kept)
}

/// The names a told turn's installers run from, as `install::procs::name_matches` reads them
/// (`tail` the platform's `install::artifact_tail`): `_<version><tail>` of its version, and at
/// `failed` or `going_back` its way back's too (`last-good_<X>…`), which a shell that lost its disk
/// state may have started (#1418 mend 1, ruling 5). ⚠ A turn whose way back it cannot name (step
/// `unknown`, learned from `turn_ended`; or `failed`/`going_back` told without `backTo`): ANY kept
/// installer, `last-good_*<tail>` and `candidate_*<tail>` (#1418 mend 2, ruling 3).
pub fn installer_suffixes(h: &HeldTurn, tail: Option<&str>) -> Vec<String> {
    let Some(tail) = tail else { return Vec::new() };
    let way_back = matches!(h.step, HeldStep::Failed | HeldStep::GoingBack);
    let back = h.back_to.as_deref().filter(|_| way_back);
    let mut names: Vec<String> = std::iter::once(h.version.as_str()).chain(back).map(|v| format!("_{v}{tail}")).collect();
    if h.step == HeldStep::Unknown || (way_back && h.back_to.is_none()) {
        // `rollback::Kept`'s names (`Role::prefix`, not B56's file): a test holds them to its files.
        names.extend(["last-good", "candidate"].map(|role| format!("{role}_*{tail}")));
    }
    names
}

/// Section 6, "No installer of that turn runs or can still start".
///
/// - The machine booted since the turn was last stamped (`booted_since`, by its uptime): on every OS,
///   a told turn's too (#1418 mend 1, ruling 4), and when a kept process cannot be read.
/// - With an installer's process kept: each has ended (gone, or its id now another process's), and
///   so has every process it started.
/// - Before one was kept: no process runs from the installer's file nor from the app's uninstaller
///   (`uninstaller`). A turn the hub told (no file kept) looks for any process whose file is named as
///   one of its installers (`suffixes`, `installer_suffixes`; a `*` in one stands for any part).
/// - Anything it cannot read counts as not known: it says nothing (the way out is the admin's End).
pub fn no_installer_runs(h: &HeldTurn, procs: &dyn Procs, uninstaller: Option<&str>, suffixes: &[String]) -> bool {
    if procs.uptime().is_some_and(|up| booted_since(h, up)) {
        return true;
    }
    if !h.installers.is_empty() {
        return h.installers.iter().all(|run| {
            let gone = match procs.start_of(run.pid) {
                Ok(None) => true,
                // Its id runs as another process (reused) only when its own start time was read.
                Ok(Some(start)) => !run.start.is_empty() && start != run.start,
                Err(_) => false,
            };
            gone && procs.children_run(run) == Ok(false)
        });
    }
    let paths: Vec<String> = h.installer_paths.iter().cloned().chain(uninstaller.map(str::to_string)).collect();
    let suffixes: Vec<String> = if h.told { suffixes.to_vec() } else { Vec::new() };
    procs.runs_from(&paths, &suffixes) == Ok(false)
}

/// The hub's answer to a question of the turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnAnswer {
    /// `not_made`: the hub knows the word `back_not_made` (`notMade`, on a yes to go back alone).
    Yes { turn: String, not_made: bool },
    /// `why`: what `sells` is made of (`TillSellsReason`).
    No { reason: String, retry_after_secs: u64, why: Vec<String> },
    /// Section 2, check 1 and 2: its OWN turn, past its yes, or its own legacy hold.
    OwnTurn { turn: String, version: String, step: HeldStep, legacy: bool, back_to: Option<String> },
    /// Section 2, check 3, and section 3: a turn of its own the hub ended while it refused its printing.
    TurnEnded { turn: String, version: String, retry_after_secs: u64 },
    /// No turn here (the cloud asked not at its start, or a hub from before the turn): install as built.
    NoTurn,
}

/// Read an answer of `POST /turn`. `None` is an answer this build cannot read: no answer (section 3).
pub fn parse_turn_answer(v: &serde_json::Value) -> Option<TurnAnswer> {
    let text = |k: &str, max: usize| v.get(k).and_then(|x| x.as_str()).filter(|s| !s.is_empty() && s.len() <= max).map(str::to_string);
    // Section 9: 0 is a real answer (`busy` 0, `own_turn` 0); a week is not.
    let retry = |default: u64| v.get("retryAfterSec").and_then(|r| r.as_u64()).unwrap_or(default).min(3600);
    match v.get("answer")?.as_str()? {
        "yes" => Some(TurnAnswer::Yes { turn: text("turn", 64)?, not_made: v.get("notMade").and_then(|n| n.as_bool()).unwrap_or(false) }),
        "no" => {
            let reason: String = v.get("reason").and_then(|r| r.as_str()).unwrap_or("busy").chars().take(64).collect();
            Some(match reason.as_str() {
                "own_turn" => TurnAnswer::OwnTurn {
                    turn: text("turn", 64)?,
                    version: text("version", 40)?,
                    step: HeldStep::of_hub(v.get("step").and_then(|s| s.as_str()).unwrap_or_default()),
                    legacy: v.get("legacy").and_then(|l| l.as_bool()).unwrap_or(false),
                    back_to: text("backTo", 40),
                },
                "turn_ended" => TurnAnswer::TurnEnded {
                    turn: text("turn", 64)?,
                    version: text("version", 40)?,
                    retry_after_secs: retry(NO_ANSWER_ASK_SECS),
                },
                _ => TurnAnswer::No {
                    reason,
                    retry_after_secs: retry(ASK_AGAIN_SECS),
                    why: v.get("why").and_then(|w| w.as_array()).map(|w| w.iter().take(16).filter_map(|x| x.as_str()).map(|x| x.chars().take(40).collect()).collect()).unwrap_or_default(),
                },
            })
        }
        "no_turn" => Some(TurnAnswer::NoTurn),
        _ => None,
    }
}

/// A question of the turn, as `POST /api/desktop/v1/turn` reads it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub step: &'static str,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn: Option<String>,
    /// Section 2: the version the shell runs now, on every ask (#1427).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runs: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub way_back: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_start: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_install: Option<bool>,
    /// #1540: the question's number, of the reports' own counter, stamped as it is sent (`HubHere`): a hub
    /// that kept a yes ignores a copy of an earlier first question that comes after it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<WindowWord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub back: Option<crate::way_back::BackWord>,
    /// FR-20 B59: the name of a second question with no turn.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
}

impl Question {
    /// FR-20 B59: the second question of a till that somebody else installs. It names itself, and has no turn.
    pub fn outside(version: &str, question: &str, window: Option<WindowWord>) -> Self {
        Self { turn: None, question: Some(question.to_string()), ..Self::confirm(version, question, window) }
    }

    /// The first question, of a till that is open (`at_start`: before it is). ⚠ `startInstall` is the
    /// till's to say (`TurnTill::installs_at_start`), and false is what a till that does not install at its
    /// start says: the cloud then lets it install under the rules as built.
    pub fn ask(version: &str, runs: &str, way_back: bool, window: Option<WindowWord>) -> Self {
        Self {
            step: "ask",
            version: version.to_string(),
            turn: None,
            runs: Some(runs.to_string()),
            way_back: Some(way_back),
            at_start: Some(false),
            start_install: Some(false),
            seq: None,
            window,
            back: None,
            question: None,
        }
    }

    /// FR-20.131: the first question at the shell's start, before its window and its bridges open.
    pub fn at_start(version: &str, runs: &str, window: Option<WindowWord>) -> Self {
        Self { at_start: Some(true), start_install: Some(true), ..Self::ask(version, runs, true, window) }
    }

    /// B57 step 3: the first question of a way back that is asked. ⚠ Never `wayBack`, `atStart` or
    /// `startInstall` with it, and `version` is the one that runs: no hub from before reads a yes in it.
    pub fn back(runs: &str, back: crate::way_back::BackWord, window: Option<WindowWord>) -> Self {
        Self { way_back: None, at_start: None, start_install: None, back: Some(back), ..Self::ask(runs, runs, false, window) }
    }

    /// The second question: an install's, after the notice, or a way back's (section 3).
    pub fn confirm(version: &str, turn: &str, window: Option<WindowWord>) -> Self {
        Self {
            step: "confirm",
            version: version.to_string(),
            turn: Some(turn.to_string()),
            runs: None,
            way_back: None,
            at_start: None,
            start_install: None,
            seq: None,
            window,
            back: None,
            question: None,
        }
    }
}

/// The hub, as the turn asks it. A trait so the turn is tested on doubles of the hub.
pub trait TurnHub {
    /// `Err`: no answer (unreachable, past `QUESTION_SECS`, any answer but 200, unreadable).
    fn ask(&self, q: &Question) -> Result<TurnAnswer, String>;
    fn confirm(&self, q: &Question) -> Result<TurnAnswer, String>;
    /// Say `word` on a report within `within`; the hub's answer to it, if it gave one.
    fn say(&self, word: &TurnWord, within: std::time::Duration) -> Result<Option<WordAck>, String>;
}

/// The till, as the turn uses it.
pub trait TurnTill {
    /// The turn kept on disk, if one is: no new turn is asked while one is (section 6).
    fn held(&self) -> Option<HeldTurn>;
    /// The version the shell runs (the ask's `runs`).
    fn runs(&self) -> String;
    fn window(&self) -> Option<WindowWord>;
    /// The version before is kept on disk to go back to.
    fn way_back(&self) -> bool;
    /// FR-20.131: `version` installs at this till's next start, if it does not now.
    fn installs_at_start(&self, _version: &str) -> bool {
        false
    }
    /// The notice, `NOTICE_SECS` long, with *Not now*. `false` when *Not now* was pressed.
    fn notice(&self, version: &str) -> bool;
    /// Section 4: the built wait for a command in flight, as a look that holds: from its true answer
    /// every new command for the till's devices is refused (`till_updating`, section 8).
    fn hold_when_idle(&self) -> bool;
    /// Keep `held` on disk, replacing what was kept. `Err` when it is not on disk (`change_turn_at`).
    fn keep_turn(&self, held: HeldTurn) -> Result<(), String>;
    /// The turn kept at `asked` is over on the hub (its answer said so): no longer kept, nothing to say.
    fn forget_asked(&self);
    /// Section 4: `installing` was acknowledged. Kept on disk BEFORE the installer starts; `Err` when
    /// it is not, and then no installer starts (#1418 mend 1, ruling 1).
    fn acknowledged(&self, turn: &str) -> Result<(), String>;
    /// Start the installer (section 6: spawned by the shell, its process id and start time kept right
    /// after). On Windows a success never returns.
    fn install(&self, turn: &str) -> Result<(), String>;
    /// The installer could not be started: none runs, and none can (back to `confirmed`).
    fn install_not_started(&self, turn: &str);
    /// Wait `secs` before asking again. `false` when the shell is stopping.
    fn pause(&self, secs: u64) -> bool;
    /// The way back can be made: the kept installer of `back_to` proves what it is (row 44).
    fn can_go_back(&self, back_to: &str) -> bool;
    /// Section 3: the way back's yes, `going_back` kept on disk before the way back starts. `Err` when
    /// it is not, and then the way back does not start.
    /// `not_made`: the yes said that the hub knows the word `back_not_made`.
    fn going_back(&self, turn: &str, not_made: bool) -> Result<(), String>;
    /// Section 7 of a way back: no installer of `turn`'s way back runs or will, `why`. On disk FIRST, then the
    /// till carries fiscal commands again. `Err`: not on disk, and nothing changed.
    fn not_made(&self, turn: &str, why: &str) -> Result<(), String>;
    /// Start the way back's installer, as `install`. On Windows a success never returns.
    fn go_back(&self, turn: &str, back_to: &str) -> Result<(), String>;
    /// The hub ended the turn kept (section 6, "A kept turn the hub has ended").
    fn hub_ended(&self, turn: &str);
    /// A way back's second question refused: asked again when the till is next free, not before.
    fn way_back_later(&self, turn: &str, secs: u64);
    /// The way back had its yes and could not run, `why` (#1418 mend 2, ruling 1): its second question is
    /// never asked again for `turn`. Kept on the turn (`way_back_stuck`) AND in this process, so a
    /// disk that refuses the write still stops it.
    /// `not_made`: the hub knows that word, so it is said as soon as the disk takes it (`way_back::not_made_due`).
    fn way_back_stuck(&self, turn: &str, why: &str, not_made: bool);
    /// Whether `h`'s way back is stuck so (on the turn, or in this process).
    fn is_stuck(&self, h: &HeldTurn) -> bool;
    /// Whether the first question may be asked now to learn `turn`'s state, at most once every
    /// `LEARN_SECS` (process-local); when it may, the next is counted from now.
    fn learn_due(&self, turn: &str) -> bool;
    /// B57 step 3: a way back is asked here, so no install begins.
    fn back_waits(&self) -> bool {
        false
    }
    /// A person at the till pressed "Go back": a question that gets no answer leaves the loop to them.
    fn person_waits(&self) -> bool {
        false
    }
}

/// What came of the turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnOutcome {
    /// Handed to the installer.
    Installed,
    /// No turn on this hub: the caller installs as built.
    NoTurn,
    /// *Not now*: put off as a busy till's install is.
    NotNow,
    /// Waits for its turn: neither a deferral nor a failure.
    Waits { reason: String, retry_after_secs: u64 },
}

/// What a wait of the turn is, for whoever pressed Install.
fn waits_as(reason: &str) -> UpdateAction {
    if reason == CLOUD_AT_START { UpdateAction::WaitForStart } else { UpdateAction::Wait }
}

fn waits(reason: &str, retry_after_secs: u64) -> TurnOutcome {
    TurnOutcome::Waits { reason: reason.to_string(), retry_after_secs }
}

/// `runs_version` (section 2, check 7): the till runs that version; never asked again for it.
pub const RUNS_VERSION: &str = "runs_version";
/// The cloud gives a till that installs at its start its turn there alone (section 2, check 4).
pub const CLOUD_AT_START: &str = "cloud_at_start";
/// A step of the turn that could not be put on disk (`change_turn_at`): nothing acted on it.
pub const TURN_NOT_KEPT: &str = "turn_not_kept";

/// The turn, from the first question to the installer (sections 2 to 4).
///
/// ⚠ No turn is asked while one is kept (section 6). The installer starts ONLY on the hub's
/// acknowledgement of `installing`, within `INSTALLING_ACK_SECS`, kept on disk first (row 89).
///
/// ⚠ Nothing is refused while the second question is asked (#1540): a receipt is a dozen commands, and one
/// begun in the notice is the hub's `sells`, so a refusal here would cut it off. From its own yes the hub
/// starts no document; this shell refuses from `hold_when_idle`, after that yes is kept. The turn is on
/// disk at `asked` before that question is sent, and at `confirmed` from its yes: whatever stops the
/// install, a restart too, leaves a turn whose word is `give_back` (section 6), said by the reporter.
pub fn take_turn(hub: &dyn TurnHub, till: &dyn TurnTill, version: &str) -> Result<TurnOutcome, String> {
    if till.held().is_some() {
        return Ok(waits("turn_kept", SAY_AGAIN_SECS));
    }
    if till.back_waits() {
        return Ok(waits("way_back_asked", SAY_AGAIN_SECS));
    }
    let runs = till.runs();
    // Set once a second question went unanswered (or `busy` 0): the turn stays kept at `asked` until the
    // first question is answered, which ends a yes the hub may have sealed.
    let mut unanswered = false;
    // A yes was had in this go: from here a 404 to the first question is no answer, never "no turn"
    // (#1418 mend 1, ruling 3), as at the second question (`TurnHub::confirm`).
    let mut had_yes = false;
    let mut rounds = 0;
    loop {
        rounds += 1;
        let ask = Question { start_install: Some(till.installs_at_start(version)), ..Question::ask(version, &runs, till.way_back(), till.window()) };
        let answer = match hub.ask(&ask) {
            Ok(TurnAnswer::NoTurn) if had_yes => Err("turn_route_gone".to_string()),
            answer => answer,
        };
        if answer.is_err() && unanswered {
            if till.pause(NO_ANSWER_ASK_SECS) {
                continue;
            }
            return Ok(waits("no_answer", NO_ANSWER_ASK_SECS));
        }
        let turn = match answer {
            Ok(TurnAnswer::Yes { turn, .. }) => turn,
            other => {
                // Answered, and not `busy` (which may have ended nothing): that yes is over on the hub.
                if matches!(&other, Ok(TurnAnswer::No { reason, .. }) if reason != "busy") {
                    till.forget_asked();
                }
                return not_given(till, other);
            }
        };
        had_yes = true;
        // ⚠ Counts every first question of this go, answered or not (#1418 mend 1, ruling 8).
        if rounds > ROUNDS_MAX {
            // Given back by the reporter; not kept, the next ask ends that yes by its name.
            let _ = till.keep_turn(HeldTurn::asked(&turn, version, now_unix()));
            return Ok(waits("no_answer", NO_ANSWER_ASK_SECS));
        }
        if !till.notice(version) {
            let _ = till.keep_turn(HeldTurn::asked(&turn, version, now_unix()));
            return Ok(TurnOutcome::NotNow);
        }
        // ⚠ On disk, and its uptime stamped (`opens_at`), right before the question is sent. Not on disk:
        // not asked, since a yes lost with a restart would leave the hub refusing this till for good.
        if till.keep_turn(HeldTurn::asked(&turn, version, now_unix())).is_err() {
            return Ok(waits(TURN_NOT_KEPT, NO_ANSWER_ASK_SECS));
        }
        unanswered = true;
        match hub.confirm(&Question::confirm(version, &turn, till.window())) {
            Ok(TurnAnswer::Yes { turn: named, .. }) if named == turn => {
                // Section 3: the turn's name and version on disk now, before `installing`. ⚠ Fail
                // closed (#1418 mend 1, ruling 1): a yes not on disk is a yes not heard. Nothing is
                // said, and the first question is asked again (it ends that yes by its name) after the
                // wait of a question with no answer.
                if till.keep_turn(HeldTurn::confirmed(&turn, version, now_unix())).is_err() {
                    if till.pause(NO_ANSWER_ASK_SECS) {
                        continue;
                    }
                    return Ok(waits(TURN_NOT_KEPT, NO_ANSWER_ASK_SECS));
                }
                return install_under(hub, till, &turn, version);
            }
            // Its seal may have landed: the first question, at once, ends that yes by its name.
            Ok(TurnAnswer::No { ref reason, retry_after_secs: 0, .. }) if reason == "busy" => {}
            // Every other no ends the turn on the hub (`stale` ends nothing, and names no turn of
            // ours): never confirmed again, the first question after `retryAfterSec`.
            Ok(TurnAnswer::No { reason, retry_after_secs, .. }) => {
                till.forget_asked();
                return Ok(waits(&reason, retry_after_secs));
            }
            Ok(TurnAnswer::TurnEnded { turn: ended, version: of, retry_after_secs }) => {
                // The hub refuses the till's devices for it; not kept, the next ask learns it again.
                let _ = till.keep_turn(HeldTurn::ended_unknown(&ended, &of, now_unix()));
                return Ok(waits("turn_ended", retry_after_secs));
            }
            // A yes of another name, an answer a second question never has, no answer, any other
            // HTTP answer: no answer. The first question at once (section 3).
            _ => {},
        }
    }
}

/// Every answer to the first question but a yes (section 2).
fn not_given(till: &dyn TurnTill, answer: Result<TurnAnswer, String>) -> Result<TurnOutcome, String> {
    match answer {
        Ok(TurnAnswer::Yes { .. }) => unreachable!("a yes is taken by the caller"),
        Ok(TurnAnswer::No { reason, .. }) if reason == RUNS_VERSION => Err(RUNS_VERSION.into()),
        // FR-20.131: only its next start changes this answer, or a newer version.
        Ok(TurnAnswer::No { reason, .. }) if reason == CLOUD_AT_START => Ok(waits(&reason, CHECK_INTERVAL_SECS)),
        Ok(TurnAnswer::No { reason, retry_after_secs, .. }) => Ok(waits(&reason, retry_after_secs)),
        // Not kept: the next ask is answered the same, and keeps it then.
        Ok(TurnAnswer::OwnTurn { turn, version: of, step, legacy, back_to }) => {
            let _ = till.keep_turn(HeldTurn::own_turn(&turn, &of, step, legacy, back_to, now_unix()));
            Ok(waits("own_turn", SAY_AGAIN_SECS))
        }
        Ok(TurnAnswer::TurnEnded { turn, version: of, retry_after_secs }) => {
            let _ = till.keep_turn(HeldTurn::ended_unknown(&turn, &of, now_unix()));
            Ok(waits("turn_ended", retry_after_secs))
        }
        Ok(TurnAnswer::NoTurn) => Ok(TurnOutcome::NoTurn),
        Err(_) => Ok(waits("no_answer", NO_ANSWER_ASK_SECS)),
    }
}

/// From the second question's yes: the built wait, `installing`, its acknowledgement kept, the installer.
fn install_under(hub: &dyn TurnHub, till: &dyn TurnTill, turn: &str, version: &str) -> Result<TurnOutcome, String> {
    if !till.hold_when_idle() {
        // A command in flight: no install (row 78). The turn stays at `confirmed`: `give_back`.
        return Err(FISCAL_COMMAND_IN_FLIGHT.into());
    }
    // ⚠ Said once per turn, here, by the shell that heard its yes, in that run (#1434 mend 1).
    let word = TurnWord::installing(turn, version);
    let within = std::time::Duration::from_secs(INSTALLING_ACK_SECS);
    let said_at = std::time::Instant::now();
    let acked = matches!(hub.say(&word, within), Ok(Some(ack)) if word.acknowledged_by(&ack)) && said_at.elapsed() <= within;
    if !acked {
        return Ok(waits("installing_not_acknowledged", SAY_AGAIN_SECS));
    }
    // ⚠ Fail closed (#1418 mend 1, ruling 1): NO installer unless `installing` is on disk. Not on
    // disk: nothing more is said here, the refusal holds (the kept `confirmed` refuses), and the
    // turn's reporter looks again at its next tick (`confirmed`'s word, `give_back`: none started).
    if till.acknowledged(turn).is_err() {
        return Ok(waits(TURN_NOT_KEPT, SAY_AGAIN_SECS));
    }
    match till.install(turn) {
        Ok(()) => Ok(TurnOutcome::Installed),
        Err(e) => {
            till.install_not_started(turn);
            Err(e)
        }
    }
}

/// What came of a way back's second question, or of the first question that learns the state of a
/// turn whose way back cannot run (`learn_turn`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WayBack {
    /// Handed to the way back's installer.
    Gone,
    /// The yes, and `going_back` could not be put on disk: nothing installed, the hub's refusal holds, and
    /// the second question is never asked again for this turn (stuck, ruling 1).
    NotKept(String),
    /// The way back cannot run, and the first question says the hub still holds the turn
    /// (`own_turn` naming it): nothing said, the till as it was (refused at `going_back`).
    StillHeld,
    /// The way back cannot run, and the first question had no answer this build reads as the turn's
    /// state: nothing changed, asked again after `LEARN_SECS`.
    NotKnown,
    /// The way back cannot run, and the first question was asked less than `LEARN_SECS` ago.
    NotYet,
    /// *Not now*.
    NotNow,
    /// The hub ended the turn: never gone back under.
    Ended,
    /// Refused: asked again when the till is next free.
    Later,
    /// The yes, and the way back's installer did not start: the till stays refused until a person acts.
    Failed(String),
    /// The yes, and no installer of it runs or will: kept so, the till sells, and the hub is told.
    NotMade(String),
}

/// The way back's second question (section 3), for a turn kept at `failed` (after the notice) or at
/// `going_back` (asked again, section 6), when the till is free.
///
/// ⚠ A way back that cannot run NEVER asks its second question (#1418 mend 2, ruling 1): the hub's
/// repeated yes moves the turn's `lastWordAt`, so the admin's End would never be allowed
/// (`turn_not_quiet`). Cannot run: its kept installer cannot be made (row 44: at `failed` before any
/// yes, no notice either; at `going_back`, after it), or its yes was had and then did not start
/// (`Failed`) or was not kept (`NotKept`), which marks the turn stuck (`TurnTill::way_back_stuck`).
/// Such a turn learns its state from the FIRST question instead (`learn_turn`), which moves nothing.
pub fn take_way_back(hub: &dyn TurnHub, till: &dyn TurnTill, h: &HeldTurn, back_to: &str) -> WayBack {
    let can = till.can_go_back(back_to);
    if !can || h.way_back_stuck || till.is_stuck(h) {
        return learn_turn(hub, till, h);
    }
    if h.step == HeldStep::Failed && !till.notice(&h.version) {
        // *Not now*: asked again when the till is next free, not before this.
        till.way_back_later(&h.turn, ASK_AGAIN_SECS);
        return WayBack::NotNow;
    }
    let mut first = true;
    let not_made = loop {
        // ⚠ Nothing is refused for the question (#1540), as in `take_turn`; at `going_back` the kept turn
        // refuses on.
        match hub.confirm(&Question::confirm(&h.version, &h.turn, till.window())) {
            Ok(TurnAnswer::Yes { turn, not_made }) if turn == h.turn => break not_made,
            Ok(TurnAnswer::TurnEnded { .. }) => {
                till.hub_ended(&h.turn);
                return WayBack::Ended;
            }
            Ok(TurnAnswer::No { ref reason, .. }) if reason == "stale" => {
                till.hub_ended(&h.turn);
                return WayBack::Ended;
            }
            Ok(TurnAnswer::No { ref reason, retry_after_secs, .. }) if !(reason == "busy" && retry_after_secs == 0) => {
                // A `no` ends nothing: the turn stays at `failed`, its printing not refused.
                till.way_back_later(&h.turn, retry_after_secs);
                return WayBack::Later;
            }
            // `busy` 0, no answer, any other answer: the second question again at once (a sealed yes
            // asked again is answered `yes`).
            _ => {
                if till.person_waits() || !till.pause(if first { 0 } else { NO_ANSWER_ASK_SECS }) {
                    return WayBack::Later;
                }
                first = false;
            }
        }
    };
    go_back_under_yes(till, &h.turn, h.step == HeldStep::Failed, back_to, not_made, &|| None)
}

/// From the way back's yes to X's installer. `failed`: the turn was at `failed` when it was asked. `not_made`:
/// the hub knows the word `back_not_made`. `off`: why it must not start after all, asked until it does.
pub fn go_back_under_yes<T: TurnTill + ?Sized>(till: &T, turn: &str, failed: bool, back_to: &str, not_made: bool, off: &dyn Fn() -> Option<String>) -> WayBack {
    // ⚠ Its yes is never given back. A hub that knows the word is told that nothing was made of it; for one
    // that does not, the turn is stuck (#1418 mend 2, ruling 1): refused, until an administrator ends it.
    let ends = |why: &str| -> bool {
        if not_made && till.not_made(turn, why).is_ok() {
            return true;
        }
        till.way_back_stuck(turn, why, not_made);
        false
    };
    let called_off = |why: String| if ends(&why) { WayBack::NotMade(why) } else { WayBack::NotKept(why) };
    // The way back's yes: kept before it starts. From here the till refuses for it (section 4), and a
    // command in flight puts it off but never gives it back: the hub's yes lets no new document begin.
    // ⚠ Fail closed (mend 1, ruling 1): not on disk, no way back; the hub's refusal holds. Mend 2: a yes
    // that cannot act is never asked for again (stuck, ruling 1); at `failed` the notice waits too
    // (`way_back_after`, ruling 5), though the second question is not asked after it either.
    if let Err(e) = till.going_back(turn, not_made) {
        till.way_back_stuck(turn, TURN_NOT_KEPT, not_made);
        if failed {
            till.way_back_later(turn, ASK_AGAIN_SECS);
        }
        return WayBack::NotKept(e);
    }
    loop {
        if let Some(why) = off() {
            return called_off(why);
        }
        if till.hold_when_idle() {
            break;
        }
        if !till.pause(1) {
            // Stopping: nothing failed; the next start asks again at `going_back`.
            return WayBack::Later;
        }
    }
    if let Some(why) = off() {
        return called_off(why);
    }
    match till.go_back(turn, back_to) {
        Ok(()) => WayBack::Gone,
        Err(e) => match ends(&e) {
            true => WayBack::NotMade(e),
            false => WayBack::Failed(e),
        },
    }
}

/// How often the first question is asked to learn the state of a turn whose way back cannot run
/// (#1418 mend 2, ruling 1). The ask moves neither the turn's `lastWordAt` nor anything else.
pub const LEARN_SECS: u64 = 60;

/// The first question, for a turn whose way back cannot run (`take_way_back`), only to learn the
/// turn's state, at most once every `LEARN_SECS`, and never a sale refused for it (at `failed` the
/// till sells; at `going_back` its own refusal stands as it was).
///
/// Asked with `version` = `runs` = the version it runs: the hub answers a till's own turn
/// (`own_turn`) and a turn of its own it ended (`turn_ended`) before it reads the version, and with
/// the version it runs it can never answer a yes (a second turn). So:
/// - `own_turn` naming this turn: still held. Nothing said, keep refusing (`StillHeld`).
/// - `turn_ended` naming it: dropped through `hub_ended` (its word once no installer runs, the
///   refusal lifted on its acknowledgement), as the second question's `turn_ended`.
/// - `runs_version`, `not_offered`, `no_turn` (or a 404): answered past those two checks, so the hub holds neither: ended
///   here the same way (an admin's Release after End, or the turn gone some other way).
/// - Anything else (no answer, `home_elsewhere`, a turn of another name): not known, asked
///   again after `LEARN_SECS`.
pub fn learn_turn(hub: &dyn TurnHub, till: &dyn TurnTill, h: &HeldTurn) -> WayBack {
    if !till.learn_due(&h.turn) {
        return WayBack::NotYet;
    }
    let runs = till.runs();
    match hub.ask(&Question::ask(&runs, &runs, false, till.window())) {
        Ok(TurnAnswer::OwnTurn { turn, .. }) if turn == h.turn => WayBack::StillHeld,
        Ok(TurnAnswer::TurnEnded { turn, .. }) if turn == h.turn => {
            till.hub_ended(&h.turn);
            WayBack::Ended
        }
        // #1418 review 3, finding 1: `no_turn` too (the cloud's answer past its own-turn and ended-turn
        // checks; a 404 from a hub before the turn reads the same) — safe, as the word still waits for
        // no installer to run, and a hub that still holds the turn acts on that word.
        Ok(TurnAnswer::No { reason, .. }) if reason == RUNS_VERSION || reason == "not_offered" => {
            till.hub_ended(&h.turn);
            WayBack::Ended
        }
        Ok(TurnAnswer::NoTurn) => {
            till.hub_ended(&h.turn);
            WayBack::Ended
        }
        _ => WayBack::NotKnown,
    }
}

/// The turn's state on this machine, in `turn-state.json` beside `update-state.json`: it outlives the
/// process, as the report counter and a turn kept must.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnState {
    /// Row 93: the last report number used. ⚠ Kept across starts: a report of this start is never
    /// placed before one of the last.
    #[serde(default)]
    pub seq: u64,
    /// The turn kept, until its last word is acknowledged (section 6).
    #[serde(default)]
    pub held: Option<HeldTurn>,
    /// Since when a fetched version waits for a free moment.
    #[serde(default)]
    pub wait: Option<UpdateWait>,
    /// B57 step 3: the ways back asked and not made yet (`way_back.rs`).
    #[serde(default)]
    pub backs: Vec<crate::way_back::AskedBack>,
    /// Row 92: the answer to the administrator's last ask, kept before it is said.
    #[serde(default)]
    pub back_answer: Option<crate::way_back::KeptAnswer>,
    /// Withdrawals of an administrator the hub does not know to be answered yet, by id.
    #[serde(default)]
    pub withdrawn: Vec<String>,
    /// The version a failed check sends back no more by itself: its way back was not made, or the hub does not
    /// know its verdict. A person decides.
    #[serde(default)]
    pub stay_on: Option<String>,
    /// The failed check (its id) the hub answered `back_not_due` to once.
    #[serde(default)]
    pub not_due: Option<String>,
    /// FR-20.131: the version a start has handed to its installer: never again at a start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_tried: Option<String>,
    /// FR-20.131: the starts that could not ask for a version, so that it does not wait for a start for good.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_missed: Option<crate::start_install::StartsMissed>,
    /// Why the last way back was not made, for the shell's page, until the next press.
    #[serde(default)]
    pub back_failed: Option<String>,
}

/// What an acknowledgement did to the turn kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Heard {
    /// Not acknowledged (another step, another turn, or `ack: false`): said again.
    Not,
    /// The word acknowledged, but the turn kept no longer says it: an earlier answer to it was had
    /// (#1471 item 3: the presence socket's report and the self report both carry it, and the first
    /// answer moves the turn on), or the turn is no longer kept. Nothing to do, and nothing said again.
    Already,
    /// `started` of the turn's version: kept at `started`, its verdict to follow.
    Started,
    /// B57: `failed`: kept at `failed`, its way back to follow.
    Failed,
    /// Its last word: the turn is no longer kept.
    Done,
}

impl TurnState {
    /// The next report's number.
    pub fn next_seq(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    /// The turn kept at `asked`, over on the hub: dropped, unless its word is decided already.
    pub fn forget_asked(&mut self) {
        if self.held.as_ref().is_some_and(|h| h.step == HeldStep::Asked && h.word.is_none()) {
            self.held = None;
        }
    }

    /// The word every report carries now: the one decided for the turn kept.
    pub fn word_to_say(&self) -> Option<TurnWord> {
        self.held.as_ref().and_then(HeldTurn::word_now)
    }

    /// Section 6, once a report is due: the word decided before, or the table's word now. A word,
    /// once decided, stays decided: what it rests on ("no installer runs or can still start") does not
    /// come undone.
    pub fn decide(&mut self, running: &str, refused: &str, no_installer: impl Fn(&HeldTurn) -> bool, now: i64) -> Next {
        self.unasked();
        let Some(h) = self.held.as_mut() else { return Next::Nothing };
        // Its press was called off, and another version runs now: it went back by hand, which is its word.
        if h.press_off() && !same_version(running, &h.version) {
            h.word = None;
        }
        if let Some(w) = &h.word {
            return Next::Say(w.clone());
        }
        // Row 88: X's installer did not take, and none runs: the turn is as it was before.
        if let Some(before) = h.alone.filter(|_| same_version(running, &h.version)) {
            if !no_installer(h) {
                return Next::Nothing;
            }
            h.step = before;
            h.alone = None;
        }
        let next = h.next(running, refused, no_installer);
        // (`back_not_made` is said by `not_made`, never kept as a word)
        if let Some(w) = next.word().filter(|w| w.step != WordStep::BackNotMade) {
            h.word = Some(w.clone());
            h.word_since = Some(now);
        }
        next
    }

    /// The hub's answer to the word `said`. ⚠ `acted` is not read: a word of a turn the hub ended or
    /// passed on is acknowledged `acted: false`, and it is that acknowledgement which frees the till's
    /// devices (section 6); waiting for `acted: true` would keep the turn, and every later one, away.
    pub fn heard(&mut self, said: &TurnWord, ack: &WordAck) -> Heard {
        if !said.acknowledged_by(ack) {
            return Heard::Not;
        }
        // Acknowledged, but no longer the word kept: an answer to it was had before (#1471 item 3).
        let Some(h) = self.held.as_mut().filter(|h| h.turn == said.turn && h.word_now().as_ref() == Some(said)) else {
            return Heard::Already;
        };
        let goes_on = said.step == WordStep::Started
            && !h.hub_ended
            && !h.outside
            && matches!(h.step, HeldStep::Confirmed | HeldStep::Installing)
            && said.version.as_deref().is_some_and(|v| same_version(v, &h.version));
        // A press on the till's own turn, called off: the hub has it at `started` again, and its check goes on.
        let press_off = h.press_off() && !h.hub_ended && !h.check_over;
        if goes_on || press_off {
            h.step = HeldStep::Started;
            h.word = None;
            h.word_since = None;
            Heard::Started
        } else if said.verdict.as_deref() == Some("failed") && !h.hub_ended {
            // B57: the turn stays the till's until its way back is made (the protocol's section 3).
            h.step = HeldStep::Failed;
            h.word = None;
            h.word_since = None;
            Heard::Failed
        } else {
            self.held = None;
            Heard::Done
        }
    }

    /// What the next report carries for the turn. ⚠ The word kept, however old it is (#1540): the hub
    /// refuses the till's devices until it hears it, so a word is dropped only by its acknowledgement
    /// (`heard`), never by age. A PC off from Saturday to Monday says it at its first report.
    pub fn report(&mut self, window: Option<WindowWord>, promised: Option<&str>) -> ReportExtras {
        ReportExtras { seq: self.next_seq(), window, turn: self.word_to_say(), update_wait: self.wait_now(promised), check: None, trial: None, way_back_to: None, back_answer: self.back_answer_to_say() }
    }

    /// `held` in the place of the turn kept. #1540: at a yes, `bridge` is told when it opens its printer by
    /// itself with no install begun: set before the hold begins (`hold_when_idle`), and before the disk.
    pub fn keep(&mut self, held: HeldTurn, bridge: &crate::bridge::BridgeState) {
        if held.step == HeldStep::Confirmed {
            bridge.open_at(opens_at(self.held.as_ref(), &held.turn, held.uptime));
        }
        self.held = Some(held);
    }

    /// Whether the shell refuses its till's commands for the turn kept (section 4).
    pub fn refuses(&self) -> bool {
        self.held.as_ref().is_some_and(HeldTurn::refuses)
    }

    /// At the shell's start, running `running`: a version that waited is no longer waiting once it runs.
    pub fn at_start(&mut self, running: &str) {
        if self.wait.as_ref().is_some_and(|w| !is_upgrade(running, &w.version)) {
            self.wait = None;
        }
        self.backs_at_start(running);
        let gone = |v: &Option<String>| v.as_ref().is_some_and(|v| !same_version(v, running));
        if gone(&self.stay_on) {
            self.stay_on = None;
        }
        if let Some(h) = self.held.as_mut().filter(|h| !same_version(running, &h.version)) {
            // Another version runs: what it says of the turn is that, never that Y did not go back.
            h.not_made = None;
            self.back_failed = None;
        }
    }

    /// The running version is proven: the verdict `passed` of its turn is due. By its check (B57), or at
    /// its UI where it was on trial no more; `printer` as `TurnWord::passed` says it.
    pub fn proven(&mut self, running: &str, printer: bool) {
        if let Some(h) = self.held.as_mut().filter(|h| same_version(running, &h.version) && h.asked_back.is_none()) {
            h.ui = true;
            h.printer_answered |= printer;
        }
    }

    /// B57: a check of the running version failed: the verdict `failed` of its turn is due, and then the
    /// way back to `back_to`. False: no turn is kept to go back under.
    pub fn check_failed(&mut self, running: &str, back_to: &str) -> bool {
        let Some(h) = self.held.as_mut().filter(|h| same_version(running, &h.version) && !h.hub_ended && !h.legacy && h.asked_back.is_none()) else { return false };
        h.check_failed = true;
        h.back_to = Some(back_to.to_string());
        true
    }

    /// The turn that brought `running`, while it is kept.
    pub fn turn_of(&self, running: &str) -> Option<String> {
        self.held.as_ref().filter(|h| same_version(running, &h.version) && h.asked_back.is_none()).map(|h| h.turn.clone())
    }

    /// The turn kept whose `started` the hub has not acknowledged: no verdict of it goes before that.
    pub fn before_started(&self) -> Option<String> {
        let early = |h: &&HeldTurn| matches!(h.step, HeldStep::Asked | HeldStep::Confirmed | HeldStep::Installing);
        self.held.as_ref().filter(early).map(|h| h.turn.clone())
    }

    /// B57: the hub stored `check`, a verdict with no word of its own (`printer_owed`, `held`), and gave
    /// its turn back in the same write: the turn is kept no longer. True: it was, and is over.
    pub fn check_heard(&mut self, check: &crate::check::UpdateCheck) -> bool {
        use crate::check::Outcome::{Held, PrinterOwed};
        let over = matches!(check.outcome, Held | PrinterOwed)
            && self.held.as_ref().is_some_and(|h| h.step == HeldStep::Started && h.word.is_none() && check.turn.as_deref() == Some(h.turn.as_str()));
        if over {
            self.held = None;
        } else if let Some(h) = self.held.as_mut().filter(|h| matches!(check.outcome, Held | PrinterOwed) && check.turn.as_deref() == Some(h.turn.as_str())) {
            // A press holds it: over once that press is.
            h.check_over = h.pressed.is_some() || h.owes_back_off().is_some();
        }
        over
    }

    /// `version` waits for a free moment; since when stays the first moment it did.
    pub fn waiting(&mut self, version: &str, now_iso: &str) {
        if !self.wait.as_ref().is_some_and(|w| w.version == version) {
            self.wait = Some(UpdateWait { version: version.to_string(), since: now_iso.to_string(), busy_secs: None, start_install: false });
        }
    }

    /// The wait to report: only while a promise of that version stands.
    pub fn wait_now(&self, promised: Option<&str>) -> Option<UpdateWait> {
        self.wait.clone().filter(|w| promised.is_some_and(|p| p == w.version))
    }
}

/// Is a kept word due to be said again?
pub fn say_due(secs_since_said: Option<u64>) -> bool {
    secs_since_said.is_none_or(|s| s >= SAY_AGAIN_SECS)
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339()
}

/// `turn-state.json` in `dir`.
pub fn turn_path(dir: &Path) -> PathBuf {
    dir.join("turn-state.json")
}

/// ⚠ An unreadable file is a fresh state, as `read_state`'s is.
pub fn read_turn(path: &Path) -> TurnState {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

static TURN_LOCK: Mutex<()> = Mutex::new(());

/// Change the turn's state at `path` and save it whole, one change at a time in this process.
///
/// Returns what `change` returned, and whether the state is now on disk as changed (`Ok`; a change
/// that changed nothing is): written to a temporary file, flushed to the disk (`sync_all`), renamed
/// over the file, and read back equal. ⚠ A step the turn rests on (`confirmed`, `installing`,
/// `going_back`, an installer's file) is acted on only once it is `Ok` (#1418 mend 1, ruling 1).
pub fn change_turn_at<R>(path: &Path, change: impl FnOnce(&mut TurnState) -> R) -> (R, Result<(), String>) {
    let _hold = TURN_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let before = read_turn(path);
    let mut state = before.clone();
    let out = change(&mut state);
    let saved = if state == before { Ok(()) } else { save_turn(path, &state) };
    (out, saved)
}

fn save_turn(path: &Path, state: &TurnState) -> Result<(), String> {
    use std::io::Write;
    let text = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let written = std::fs::File::create(&tmp).and_then(|mut f| {
        f.write_all(text.as_bytes())?;
        f.sync_all()
    });
    if let Err(e) = written.and_then(|()| std::fs::rename(&tmp, path)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("turn state not saved: {e}"));
    }
    if &read_turn(path) != state {
        return Err("turn state not saved: it reads back otherwise".into());
    }
    Ok(())
}

/// `change_turn_at` on this app's file, for a change whose saving nothing rests on (a look, the
/// counter); without a local folder, on a fresh state kept nowhere.
pub fn change_turn<R>(app: &tauri::AppHandle, change: impl FnOnce(&mut TurnState) -> R) -> R {
    match crate::paths::local_dir(app) {
        Ok(dir) => change_turn_at(&turn_path(&dir), change).0,
        Err(_) => change(&mut TurnState::default()),
    }
}

/// A change of the turn `turn`, if it is the one kept, on disk at `path` or an error.
pub fn change_held_at(path: &Path, turn: &str, change: impl FnOnce(&mut HeldTurn)) -> Result<(), String> {
    let (found, saved) = change_turn_at(path, |t| t.held.as_mut().filter(|h| h.turn == turn).map(change).is_some());
    if !found {
        return Err(format!("{TURN_NOT_KEPT}: turn {turn} is not kept"));
    }
    saved
}

/// The hub acknowledged `installing`: kept, and the printer's own opening is off. An error: no installer may
/// start. ⚠ #1540: never on a till that opened its printer at the yes's own end, which sells again.
pub fn acknowledge_at(path: &Path, bridge: &crate::bridge::BridgeState, turn: &str, now: i64, uptime: Option<i64>) -> Result<(), String> {
    if !bridge.install_begins(uptime) {
        return Err("the_yes_ran_out".into());
    }
    change_held_at(path, turn, |h| {
        h.step = HeldStep::Installing;
        h.since = now;
        h.uptime = uptime;
    })
}

/// The next report number, kept in `dir` (the start guard's report, before there is an app).
pub fn next_seq_at(dir: &Path) -> u64 {
    change_turn_at(&turn_path(dir), TurnState::next_seq).0
}

/// Says `true` once for each new key in this process: a line that would otherwise be logged at
/// every tick (the way back that cannot be made, ruling 2).
pub struct Once(Mutex<Option<String>>);

impl Once {
    pub const fn new() -> Self {
        Once(Mutex::new(None))
    }

    pub fn first(&self, key: &str) -> bool {
        let mut last = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if last.as_deref() == Some(key) {
            return false;
        }
        *last = Some(key.to_string());
        true
    }
}

impl Default for Once {
    fn default() -> Self {
        Self::new()
    }
}

/// Set while the turn is in hand in this process (a question, the notice, `installing`, the
/// installer): the turn's reporter decides no word meanwhile, so a kept `confirmed` is not given back
/// between its yes and `installing`. Process-local on purpose: a start finds it clear.
pub static TURN_IN_HAND: AtomicBool = AtomicBool::new(false);

/// `TURN_IN_HAND` for as long as it lives.
pub struct InHand;

impl InHand {
    pub fn take() -> Self {
        TURN_IN_HAND.store(true, Ordering::SeqCst);
        InHand
    }
}

impl Drop for InHand {
    fn drop(&mut self) {
        TURN_IN_HAND.store(false, Ordering::SeqCst);
        // #1540: a turn called off is given back at once, and the printer opened.
        say_now();
    }
}

/// Who sent the hub's `desktop:update` (#1416 mend 2, ruling 6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum UpdateBy {
    /// The turn is free: a till that waits for its turn asks again at once.
    Turn = 1,
    /// An admin's *Update now* or *Update all*: check now, and install even with automatic updates
    /// off, still asking for the turn and waiting for it.
    Admin = 2,
}

impl UpdateBy {
    /// The message's `by`. ⚠ A message without it comes from a hub from before mend 2, whose only
    /// `desktop:update` was an admin's (FR-14.22): read as `admin`, and so is a word this build does not
    /// know, the way that installs as built rather than one that silently does nothing.
    pub fn of_message(v: &serde_json::Value) -> Self {
        match v.get("by").and_then(|b| b.as_str()) {
            Some("turn") => UpdateBy::Turn,
            _ => UpdateBy::Admin,
        }
    }
}

/// Whether the hub's `desktop:update` makes the loop check now. ⚠ Only an admin's: the turn's notice
/// wakes a till that waits for its turn, which always holds a promise (`Pending::waits`, `ask_now`),
/// and otherwise does nothing (#1416 mend 2), so a turn come free does not make every till check.
pub fn checks_now(asked: Option<UpdateBy>) -> bool {
    asked == Some(UpdateBy::Admin)
}

/// What the update loop does once the hub's `desktop:update` (or its own period) has made it check,
/// with no promise open: install what it finds as `Some(origin)`, or only check (`None`).
///
/// ⚠ `admin` installs even with automatic updates off, as a press of Install (`Origin::Button`, whose
/// promise the switch does not withdraw). `turn` follows the switch, as the loop's own check does.
pub fn on_check(asked: Option<UpdateBy>, auto_enabled: bool) -> Option<Origin> {
    match asked {
        Some(UpdateBy::Admin) => Some(Origin::Button),
        _ if auto_enabled => Some(Origin::Auto),
        _ => None,
    }
}

/// The hub's `desktop:update` not yet taken by the update loop: 0 none, else an `UpdateBy`.
static CHECK_NOW: AtomicU8 = AtomicU8::new(0);

/// ⚠ The stronger request stays: a turn's notice never replaces an admin's request not yet taken.
pub fn check_now(by: UpdateBy) {
    CHECK_NOW.fetch_max(by as u8, Ordering::SeqCst);
}

/// The request made since the last call, if one was.
pub fn take_check_now() -> Option<UpdateBy> {
    match CHECK_NOW.swap(0, Ordering::SeqCst) {
        1 => Some(UpdateBy::Turn),
        0 => None,
        _ => Some(UpdateBy::Admin),
    }
}

/// B57 step 3: a person asked for a way back: the update loop's next tick is now.
static BACK_NOW: AtomicBool = AtomicBool::new(false);

pub fn back_now() {
    BACK_NOW.store(true, Ordering::SeqCst);
}

pub fn take_back_now() -> bool {
    BACK_NOW.swap(false, Ordering::SeqCst)
}

/// A word was kept just now: the turn's reporter says it at once, not at its next 15 seconds.
static SAY_NOW: AtomicBool = AtomicBool::new(false);

pub fn say_now() {
    SAY_NOW.store(true, Ordering::SeqCst);
}

pub fn take_say_now() -> bool {
    SAY_NOW.swap(false, Ordering::SeqCst)
}

/// What the notice says: the version, and whether the till goes back to it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct NoticeUp {
    pub version: String,
    pub back: bool,
    /// FR-20.131: at the shell's start, where nothing is counted down and nothing can be put off.
    pub start: bool,
}

/// The notice on the shell's own window, and its *Not now*.
pub struct Notice {
    shown: Mutex<Option<NoticeUp>>,
    not_now: AtomicBool,
}

pub static NOTICE: Notice = Notice { shown: Mutex::new(None), not_now: AtomicBool::new(false) };

impl Notice {
    pub fn show(&self, version: &str, back: bool) {
        self.not_now.store(false, Ordering::SeqCst);
        *self.shown.lock().unwrap_or_else(|p| p.into_inner()) = Some(NoticeUp { version: version.to_string(), back, start: false });
    }

    /// The notice of a start, up until the installer closes the shell or `at_start_over`.
    pub fn at_start(&self, version: &str) {
        *self.shown.lock().unwrap_or_else(|p| p.into_inner()) = Some(NoticeUp { version: version.to_string(), back: false, start: true });
    }

    pub fn at_start_over(&self) {
        *self.shown.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    /// The version the notice is up for, if it is.
    pub fn shown(&self) -> Option<NoticeUp> {
        self.shown.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// *Not now* pressed: true when a notice was up for it.
    pub fn press_not_now(&self) -> bool {
        let up = self.shown().is_some();
        if up {
            self.not_now.store(true, Ordering::SeqCst);
        }
        up
    }

    /// Wait out the notice: `false` as soon as *Not now* is pressed.
    pub fn wait(&self, secs: u64) -> bool {
        let until = std::time::Instant::now() + std::time::Duration::from_secs(secs);
        let go = loop {
            if self.not_now.load(Ordering::SeqCst) {
                break false;
            }
            if std::time::Instant::now() >= until {
                break true;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        };
        *self.shown.lock().unwrap_or_else(|p| p.into_inner()) = None;
        go
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_parse_the_shapes_a_release_actually_tags() {
        assert!(parse_version("1.2.3").is_some());
        assert!(parse_version("v1.2.3").is_some());
        assert!(parse_version("1.2.3-beta.1").is_some());
        assert!(parse_version("1.2.3+20260930").is_some());
    }

    #[test]
    fn an_unparseable_version_is_refused_rather_than_coerced() {
        // ⚠ C13's trap: a tag typo must not look like a newer release.
        for bad in ["", "1.2", "1.2.3.4", "latest", "v", "1.2.x", "nightly"] {
            assert!(parse_version(bad).is_none(), "{bad} should not parse");
            assert!(!is_upgrade("1.0.0", bad), "{bad} must not be an upgrade");
        }
    }

    #[test]
    fn no_downgrade_ever() {
        assert!(is_upgrade("1.0.0", "1.0.1"));
        assert!(is_upgrade("1.0.0", "1.1.0"));
        assert!(is_upgrade("1.0.0", "2.0.0"));
        assert!(!is_upgrade("2.0.0", "1.9.9"));
        assert!(!is_upgrade("1.0.1", "1.0.0"));
    }

    #[test]
    fn the_same_version_is_not_an_upgrade() {
        // Reinstalling the running version is how an updater loops.
        assert!(!is_upgrade("1.2.3", "1.2.3"));
        assert!(!is_upgrade("1.2.3", "v1.2.3"));
    }

    #[test]
    fn a_prerelease_sorts_before_its_release() {
        // ⚠ Backwards, and a beta looks like an upgrade over the stable build it precedes.
        assert!(is_upgrade("1.2.3-beta.1", "1.2.3"));
        assert!(!is_upgrade("1.2.3", "1.2.3-beta.1"));
        assert!(is_upgrade("1.2.3-beta.1", "1.2.3-beta.2"));
        assert!(is_upgrade("1.2.3-alpha", "1.2.3-beta"));
    }

    #[test]
    fn numeric_prerelease_identifiers_rank_below_alphanumeric_ones() {
        // semver §11.4.3 — and `beta.10` must beat `beta.2`, not lose to it alphabetically.
        assert!(is_upgrade("1.0.0-beta.2", "1.0.0-beta.10"));
        assert!(is_upgrade("1.0.0-1", "1.0.0-alpha"));
    }

    #[test]
    fn an_unparseable_current_version_installs_nothing() {
        // Installing over a version nobody can read is how a rollback becomes an upgrade.
        assert!(!is_upgrade("", "9.9.9"));
        assert!(!is_upgrade("garbage", "9.9.9"));
    }

    #[test]
    fn the_minimum_matches_the_servers_rule() {
        assert!(meets_minimum("1.2.3", "1.2.3"));
        assert!(meets_minimum("1.2.4", "1.2.3"));
        assert!(!meets_minimum("1.2.2", "1.2.3"));
        // No minimum configured is the one case that passes on an unreadable input.
        assert!(meets_minimum("anything", ""));
        assert!(meets_minimum("anything", "not-a-version"));
        // ⚠ But a desktop that cannot state a version does NOT satisfy a configured floor.
        assert!(!meets_minimum("", "1.0.0"));
        assert!(!meets_minimum("0.1.x", "1.0.0"));
    }

    #[test]
    fn a_prototype_cannot_meet_the_first_release() {
        // FR-14.29's stated purpose: a v0.1.x prototype never talks to the new endpoints.
        assert!(!meets_minimum("0.1.3", "1.0.0"));
    }

    #[test]
    fn automatic_updates_off_never_checks() {
        for last in [None, Some(0), Some(CHECK_INTERVAL_SECS * 10)] {
            assert!(!auto_check_due(false, u64::MAX, last), "{last:?}");
        }
    }

    #[test]
    fn the_first_automatic_check_waits_out_the_start_cooldown() {
        assert!(!auto_check_due(true, 0, None));
        assert!(!auto_check_due(true, START_COOLDOWN_SECS - 1, None));
        assert!(auto_check_due(true, START_COOLDOWN_SECS, None));
    }

    #[test]
    fn later_checks_run_every_interval() {
        assert!(!auto_check_due(true, u64::MAX, Some(CHECK_INTERVAL_SECS - 1)));
        assert!(auto_check_due(true, u64::MAX, Some(CHECK_INTERVAL_SECS)));
    }

    // ---- lgr#976: a deferred install is a promise the loop keeps ----

    /// A process old enough to be past the start cooldown.
    const RUNNING: u64 = START_COOLDOWN_SECS + 1;
    const T0: i64 = 1_800_000_000;

    fn req(origin: Origin) -> InstallRequest {
        InstallRequest::new("0.1.15", origin, T0)
    }

    #[test]
    fn a_deferred_press_installs_once_the_till_is_free_with_automatic_updates_off() {
        // ⚠ The bug: "the update will install shortly", and with automatic updates off nothing did.
        let r = req(Origin::Button);
        assert_eq!(request_step(&r, T0 + 60, RUNNING, TillState::Busy, false, false, false), RequestStep::Wait);
        assert_eq!(request_step(&r, T0 + 60, RUNNING, TillState::Idle, false, false, false), RequestStep::Attempt);
    }

    #[test]
    fn a_busy_till_is_tried_again_after_the_busy_window_not_the_check_interval() {
        // With automatic updates ON the old loop waited out its 4-hour period after a button's deferral.
        let r = req(Origin::Button);
        let retry = RETRY_AFTER_DEFER_SECS as i64;
        for auto in [false, true] {
            assert_eq!(request_step(&r, T0 + retry - 1, RUNNING, TillState::Busy, false, auto, false), RequestStep::Wait);
            assert_eq!(request_step(&r, T0 + retry, RUNNING, TillState::Busy, false, auto, false), RequestStep::Attempt);
        }
    }

    #[test]
    fn a_till_that_is_never_free_is_still_forced_through_at_the_eighth_attempt() {
        // The deferral limit is what makes a busy till update at all; the promise must not undo it by
        // retrying every tick (seven deferrals in two minutes) or never (no force-through).
        let d = Deferrals::default();
        d.target("0.1.15");
        let mut r = req(Origin::Button);
        assert_eq!(decide(TillState::Busy, false, d.count()), UpdateAction::Defer); // the press itself
        d.record();
        let mut now = T0;
        let mut attempts = 1;
        loop {
            now += 15; // the loop's tick
            assert!(now - T0 < REQUEST_TTL_SECS, "never forced through");
            if request_step(&r, now, RUNNING, TillState::Busy, false, false, false) != RequestStep::Attempt {
                continue;
            }
            attempts += 1;
            match decide(TillState::Busy, false, d.count()) {
                UpdateAction::Defer => {
                    d.record();
                    r.deferred(now);
                }
                UpdateAction::Install => break,
                UpdateAction::Wait | UpdateAction::WaitForStart => unreachable!("decide never says Wait"),
            }
        }
        assert_eq!(attempts, MAX_DEFERRALS + 1);
        let waited = now - T0;
        assert!(waited >= (MAX_DEFERRALS as i64) * RETRY_AFTER_DEFER_SECS as i64, "{waited} s");
        assert!(waited < (MAX_DEFERRALS as i64 + 1) * RETRY_AFTER_DEFER_SECS as i64, "{waited} s");
    }

    #[test]
    fn a_promise_never_lands_on_a_command_in_flight() {
        // ⚠ It can force an install with nobody at the button, so not even the forced attempt runs
        // while a fiscal command does — whatever the count, the till state or the clock say.
        let mut r = req(Origin::Button);
        for till in [TillState::Idle, TillState::Busy] {
            assert_eq!(request_step(&r, T0 + 3600, RUNNING, till, true, true, false), RequestStep::Wait, "{till:?}");
        }
        assert!(r.failed(T0, "download_failed: x"));
        assert_eq!(request_step(&r, T0 + 3600, RUNNING, TillState::Busy, true, true, false), RequestStep::Wait);
        // The command over, the very next tick tries.
        assert_eq!(request_step(&r, T0 + 3600, RUNNING, TillState::Busy, false, true, false), RequestStep::Attempt);
    }

    #[test]
    fn mid_receipt_waits_even_when_the_retry_is_due() {
        let r = req(Origin::Button);
        assert_eq!(request_step(&r, T0 + 3600, RUNNING, TillState::MidReceipt, false, true, false), RequestStep::Wait);
    }

    #[test]
    fn a_promise_waits_out_the_start_cooldown() {
        // A promise kept over a restart does not install while the start still has the machine.
        let r = req(Origin::Button);
        assert_eq!(request_step(&r, T0 + 3600, START_COOLDOWN_SECS - 1, TillState::Idle, false, true, false), RequestStep::Wait);
        assert_eq!(request_step(&r, T0 + 3600, START_COOLDOWN_SECS, TillState::Idle, false, true, false), RequestStep::Attempt);
    }

    #[test]
    fn a_failure_is_retried_on_its_own_clock_whatever_the_till_does() {
        let mut r = req(Origin::Button);
        assert!(r.failed(T0, "download_failed: timed out"));
        // Idle does not hammer an unreachable hub every tick.
        assert_eq!(request_step(&r, T0 + 60, RUNNING, TillState::Idle, false, true, false), RequestStep::Wait);
        assert_eq!(
            request_step(&r, T0 + RETRY_AFTER_FAILURE_SECS, RUNNING, TillState::Idle, false, true, false),
            RequestStep::Attempt
        );
    }

    #[test]
    fn a_promise_expires_after_a_day_and_one_from_the_future_is_withdrawn() {
        let r = req(Origin::Button);
        assert_eq!(
            request_step(&r, T0 + REQUEST_TTL_SECS, RUNNING, TillState::Idle, false, true, false),
            RequestStep::Withdraw("expired")
        );
        // ⚠ A clock moved back by days must not keep a stale consent alive for days.
        assert_eq!(request_step(&r, T0 - 1, RUNNING, TillState::Idle, false, true, false), RequestStep::Withdraw("expired"));
    }

    #[test]
    fn switching_automatic_updates_off_withdraws_only_the_loops_own_promise() {
        assert_eq!(
            request_step(&req(Origin::Auto), T0 + 60, RUNNING, TillState::Idle, false, false, false),
            RequestStep::Withdraw("automatic_updates_off")
        );
        // A person's press stands: it is the consent "updates install only when you press Install" asks for.
        assert_eq!(request_step(&req(Origin::Button), T0 + 60, RUNNING, TillState::Idle, false, false, false), RequestStep::Attempt);
    }

    #[test]
    fn three_failures_in_a_row_withdraw_a_promise_and_a_deferral_forgives_them() {
        let mut r = req(Origin::Button);
        assert!(r.failed(T0, "download_failed: x"));
        r.deferred(T0 + 1);
        assert_eq!(r.failures, 0, "a deferral is not a failure, and ends a run of them");
        assert!(r.failed(T0 + 2, "download_failed: x"));
        assert!(r.failed(T0 + 3, "install_failed: x"));
        assert!(!r.failed(T0 + 4, "download_failed: x"), "the third failure in a row withdraws it");
        assert_eq!(
            request_step(&r, T0 + 5, RUNNING, TillState::Idle, false, true, false),
            RequestStep::Withdraw("failed")
        );
    }

    #[test]
    fn a_final_error_withdraws_at_once_and_is_matched_as_a_whole_code() {
        for err in ["not_an_upgrade", "managed", "no_update_offered", "offer_changed: decided 0.1.15, hub now offers 0.1.16"] {
            assert!(is_final_error(err), "{err}");
            assert!(!req(Origin::Button).failed(T0, err), "{err}");
        }
        // ⚠ Never a bare prefix: a new code that starts like a final one is retried, not dropped.
        for err in ["managed_elsewhere", "offer_changedx", "download_failed: managed", "install_failed: no_update_offered"] {
            assert!(!is_final_error(err), "{err}");
        }
        // lgr#1000: an install that met a command in flight at the last moment is tried again.
        assert!(!is_final_error(FISCAL_COMMAND_IN_FLIGHT));
        assert!(req(Origin::Button).failed(T0, FISCAL_COMMAND_IN_FLIGHT));
    }

    #[test]
    fn a_second_press_keeps_the_first_consent_and_outranks_the_loop() {
        let p = Pending::default();
        p.promise("0.1.15", Origin::Auto, T0);
        p.promise("0.1.15", Origin::Button, T0 + 600);
        let r = p.request().unwrap();
        assert_eq!(r.origin, Origin::Button, "a person's press survives automatic updates being switched off");
        assert_eq!(r.requested_at, T0, "the day counts from the first consent");
        assert_eq!(r.last_attempt_at, T0 + 600);

        // The loop deferring the same version later does not demote it.
        p.promise("0.1.15", Origin::Auto, T0 + 1200);
        assert_eq!(p.request().unwrap().origin, Origin::Button);

        // A different version is a different consent.
        p.promise("0.1.16", Origin::Auto, T0 + 1800);
        let r = p.request().unwrap();
        assert_eq!((r.version.as_str(), r.origin, r.requested_at), ("0.1.16", Origin::Auto, T0 + 1800));
    }

    /// #1470: a panic in the install goes through the failure path: counted, backed off (the promise
    /// waits, it does not attempt again at once), and no longer `handed_over`.
    #[test]
    fn a_panic_in_the_install_is_a_failure_of_the_promise() {
        let p = Pending::default();
        p.promise("0.1.15", Origin::Button, T0);
        let answer = attempt_settled(
            &p,
            "0.1.15",
            Origin::Button,
            || {
                p.handing_over("0.1.15");
                panic!("Cannot start a runtime from within a runtime")
            },
            || T0 + 60,
        );
        assert_eq!(answer, Err("install_panicked: Cannot start a runtime from within a runtime".to_string()));
        assert!(!is_final_error(INSTALL_PANICKED));
        let r = p.request().expect("the promise still stands");
        assert_eq!((r.failures, r.last_attempt_at, r.handed_over), (1, T0 + 60, false));
        assert_eq!(r.last_error.as_deref(), Some("install_panicked: Cannot start a runtime from within a runtime"));
        assert_eq!(request_step(&r, T0 + 61, RUNNING, TillState::Idle, false, false, false), RequestStep::Wait);
        assert_eq!(request_step(&r, T0 + 60 + RETRY_AFTER_FAILURE_SECS, RUNNING, TillState::Idle, false, false, false), RequestStep::Attempt);
        // The next start does not count a handover that never was.
        assert_eq!(reconcile_at_start(r, "0.1.14", T0 + 120).map(|r| r.failures), Ok(1));
    }

    /// #1470: one install at a time, and `installing` clear on every way out of it. 0.1.18's Install
    /// button panicked inside the install, the flag stayed set, and every later press (and the IPC's
    /// own retry) answered `install_in_progress` until the shell restarted.
    #[test]
    fn a_panic_in_the_install_leaves_installing_clear() {
        let p = Pending::default();
        assert_eq!(p.while_installing(|| p.while_installing(|| ())), Some(None), "a second install waits for the first");
        assert_eq!(p.while_installing(|| 1), Some(1), "and the flag is clear after it");

        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            p.while_installing(|| panic!("Cannot start a runtime from within a runtime"))
        }));
        assert!(panicked.is_err(), "the panic goes on to the caller");
        assert!(!p.installing.load(Ordering::SeqCst), "a panic in the install path left `installing` set");
        assert_eq!(p.while_installing(|| 2), Some(2), "the next press installs");
    }

    #[test]
    fn a_failure_of_another_version_leaves_the_promise_alone() {
        let p = Pending::default();
        p.promise("0.1.15", Origin::Button, T0);
        assert!(!p.failed("0.1.16", "managed", T0 + 1));
        assert_eq!(p.request().unwrap().version, "0.1.15");
        assert!(p.withdrawn().is_none());
    }

    #[test]
    fn a_withdrawn_promise_says_why() {
        let p = Pending::default();
        p.promise("0.1.15", Origin::Button, T0);
        assert!(!p.failed("0.1.15", "offer_changed: decided 0.1.15, hub now offers 0.1.16", T0 + 1));
        assert!(p.request().is_none());
        let w = p.withdrawn().unwrap();
        assert_eq!((w.version.as_str(), w.reason.as_str()), ("0.1.15", "offer_changed: decided 0.1.15, hub now offers 0.1.16"));

        p.promise("0.1.16", Origin::Button, T0 + 2);
        for _ in 0..MAX_REQUEST_FAILURES {
            p.failed("0.1.16", "download_failed: x", T0 + 3);
        }
        assert!(p.request().is_none());
        assert_eq!(p.withdrawn().unwrap().reason, "failed", "a transient error is summarised, not quoted as final");
    }

    #[test]
    fn at_start_a_kept_promise_is_closed_and_one_that_did_not_take_counts_as_a_failure() {
        let mut r = req(Origin::Button);
        assert_eq!(reconcile_at_start(r.clone(), "0.1.15", T0), Err("installed"));
        assert_eq!(reconcile_at_start(r.clone(), "0.1.16", T0), Err("installed"));

        // Never handed over (the till was in use until the restart): kept as it was.
        assert_eq!(reconcile_at_start(r.clone(), "0.1.14", T0 + 5), Ok(r.clone()));

        // ⚠ Handed over, and still the old version: the installer failed after this process exited.
        r.handed_over = true;
        let kept = reconcile_at_start(r.clone(), "0.1.14", T0 + 5).unwrap();
        assert_eq!(kept.failures, 1);
        assert!(!kept.handed_over, "counted once, not again at every later start");
        assert_eq!(kept.last_error.as_deref(), Some("install_did_not_take"));

        // An installer that never takes stops being retried.
        let mut r = kept;
        for _ in 1..MAX_REQUEST_FAILURES - 1 {
            r.handed_over = true;
            r = reconcile_at_start(r, "0.1.14", T0 + 6).unwrap();
        }
        r.handed_over = true;
        assert_eq!(reconcile_at_start(r, "0.1.14", T0 + 7), Err("failed"));
    }

    #[test]
    fn a_promise_survives_a_restart_through_its_file() {
        let dir = std::env::temp_dir().join(format!("lgr-976-{}-{}", std::process::id(), now_unix()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("update-request.json");

        let p = Pending::default();
        assert_eq!(p.attach(file.clone()), None, "no file is no promise");
        p.promise("0.1.15", Origin::Button, T0);

        let after_restart = Pending::default();
        assert_eq!(after_restart.attach(file.clone()), p.request());

        // ⚠ A torn or foreign file is no promise: fail closed, never a surprise install.
        std::fs::write(&file, "{\"version\":").unwrap();
        assert_eq!(load_request(&file), None);

        p.set(None);
        assert!(!file.exists(), "a withdrawn promise leaves no file behind");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_log_says_who_asked() {
        assert_eq!(Origin::Button.log_prefix(), "update");
        assert_eq!(Origin::Auto.log_prefix(), "auto-update");
    }

    #[test]
    fn an_idle_till_updates_immediately() {
        assert_eq!(decide(TillState::Idle, false, 0), UpdateAction::Install);
    }

    #[test]
    fn a_busy_till_defers_until_the_limit() {
        for n in 0..MAX_DEFERRALS {
            assert_eq!(decide(TillState::Busy, false, n), UpdateAction::Defer, "at {n}");
        }
        assert_eq!(decide(TillState::Busy, false, MAX_DEFERRALS), UpdateAction::Install);
        assert_eq!(decide(TillState::Busy, false, MAX_DEFERRALS + 50), UpdateAction::Install);
    }

    #[test]
    fn mid_receipt_is_never_forced_through() {
        // ⚠ The rule that makes the force-through safe. However many deferrals have piled up, a
        // customer's receipt is not interrupted.
        for n in [0, MAX_DEFERRALS, MAX_DEFERRALS + 1000] {
            for in_flight in [false, true] {
                assert_eq!(decide(TillState::MidReceipt, in_flight, n), UpdateAction::Defer, "at {n}");
            }
        }
    }

    #[test]
    fn a_command_in_flight_is_never_forced_through() {
        // ⚠ lgr#1000: the Install button and the loop's check passed `Busy` alone, and at the eighth
        // attempt `decide` installed it, a fiscal command running or not. The force-through overrides
        // "a command ran recently", never "a command is running".
        for n in [0, MAX_DEFERRALS - 1, MAX_DEFERRALS, MAX_DEFERRALS + 1000] {
            for till in [TillState::Idle, TillState::Busy] {
                assert_eq!(decide(till, true, n), UpdateAction::Defer, "{till:?} at {n}");
            }
        }
        // The command over, the same count forces it through again.
        assert_eq!(decide(TillState::Busy, false, MAX_DEFERRALS), UpdateAction::Install);
    }

    #[test]
    fn the_force_through_of_every_path_waits_out_a_command_in_flight() {
        // The button, the loop's check and the promise all reach `decide` through `try_install`.
        // A deferral that lands on a command in flight at the limit is a promise, and the promise
        // installs once the command is over, not on it.
        let d = Deferrals::default();
        d.target("0.1.15");
        for _ in 0..MAX_DEFERRALS {
            d.record();
        }
        let mut r = req(Origin::Auto);
        // The 8th attempt meets a command in flight: deferred, counted, promised.
        assert_eq!(decide(TillState::Busy, true, d.count()), UpdateAction::Defer);
        d.record();
        r.deferred(T0);
        let retry = T0 + RETRY_AFTER_DEFER_SECS as i64;
        assert_eq!(request_step(&r, retry, RUNNING, TillState::Busy, true, true, false), RequestStep::Wait);
        assert_eq!(request_step(&r, retry, RUNNING, TillState::Busy, false, true, false), RequestStep::Attempt);
        assert_eq!(decide(TillState::Busy, false, d.count()), UpdateAction::Install);
    }

    #[test]
    fn deferrals_count_per_candidate_not_per_machine() {
        let d = Deferrals::default();
        d.target("1.1.0");
        assert_eq!(d.record(), 1);
        assert_eq!(d.record(), 2);

        // The same candidate keeps its count across checks.
        d.target("1.1.0");
        assert_eq!(d.count(), 2, "re-checking the same version must not forgive deferrals");

        // ⚠ A DIFFERENT candidate starts over. Otherwise seven deferrals of last month's release
        // would force an unrelated one through on a till that had never been offered it.
        d.target("1.2.0");
        assert_eq!(d.count(), 0);
    }

    #[test]
    fn last_known_good_is_recorded_before_the_attempt() {
        // ⚠ The trap: written after a successful start, a crash loop has nothing to roll back to.
        let mut s = UpdateState::default();
        s.begin_attempt("1.0.0", "1.1.0");
        assert_eq!(s.last_known_good, "1.0.0");
        assert_eq!(s.attempting, "1.1.0");
    }

    // ---- lgr#999: a crash-looping build goes back to its last known good ----

    /// A per-user Windows install: the one place the kept installer is re-run.
    const PER_USER: StartEnv = StartEnv { may_self_install: true, can_roll_back: true, beside: false };
    const MANAGED: StartEnv = StartEnv { may_self_install: false, can_roll_back: true, beside: false };

    fn kept_ok(_: &str) -> Result<(), KeptError> {
        Ok(())
    }

    fn never_asked(v: &str) -> Result<(), KeptError> {
        panic!("the kept installer of {v} must not be looked at here")
    }

    /// The state right after 1.0.0 handed 1.1.0 to its installer.
    fn trying_1_1_0() -> UpdateState {
        let mut s = UpdateState::default();
        s.begin_attempt("1.0.0", "1.1.0");
        s
    }

    #[test]
    fn a_start_counts_only_while_the_running_version_is_the_one_on_trial() {
        let mut s = trying_1_1_0();
        // The installer never took: 1.0.0 starts again, and that is not a failed start of 1.1.0.
        for _ in 0..5 {
            assert_eq!(s.on_start("1.0.0", PER_USER, never_asked, T0), Guard::Proven);
        }
        assert_eq!(s.consecutive_failed_starts, 0);
        assert_eq!(s.on_start("1.1.0", PER_USER, never_asked, T0), Guard::Trial(1));
        // `v` is the same version, however the hub spelt it.
        assert_eq!(s.on_start("v1.1.0", PER_USER, never_asked, T0), Guard::Trial(2));
    }

    #[test]
    fn the_third_start_without_the_ui_rolls_back_with_the_kept_installer() {
        let mut s = trying_1_1_0();
        assert_eq!(s.on_start("1.1.0", PER_USER, never_asked, T0), Guard::Trial(1));
        assert_eq!(s.on_start("1.1.0", PER_USER, never_asked, T0 + 1), Guard::Trial(2));
        let mut asked = None;
        let g = s.on_start(
            "1.1.0",
            PER_USER,
            |v| {
                asked = Some(v.to_string());
                Ok(())
            },
            T0 + 2,
        );
        assert_eq!(g, Guard::RollBack { fallback: "1.0.0".into(), starts: 3 });
        assert_eq!(asked.as_deref(), Some("1.0.0"), "the LAST GOOD version's installer is the one re-verified");
        // ⚠ Remembered BEFORE the handover: on success this process never runs again.
        assert_eq!(s.refused, "1.1.0");
        assert!(s.rollback_handed_over);
        assert_eq!(
            s.report,
            Some(RecoveryReport {
                kind: RecoveryKind::RolledBack,
                version: "1.1.0".into(),
                fallback: "1.0.0".into(),
                failed_starts: 3,
                reason: String::new(),
                at: T0 + 2,
            })
        );
    }

    #[test]
    fn a_successful_start_clears_the_count() {
        let mut s = trying_1_1_0();
        assert_eq!(s.on_start("1.1.0", PER_USER, never_asked, T0), Guard::Trial(1));
        assert_eq!(s.on_start("1.1.0", PER_USER, never_asked, T0), Guard::Trial(2));
        s.mark_started("1.1.0");
        assert_eq!(s.consecutive_failed_starts, 0);
        assert_eq!(s.last_known_good, "1.1.0", "the new version is now the good one");
        assert!(s.attempting.is_empty());
        // Proven now: its later starts count nothing, crash or not.
        for _ in 0..5 {
            assert_eq!(s.on_start("1.1.0", PER_USER, never_asked, T0), Guard::Proven);
        }
    }

    #[test]
    fn the_version_put_back_starts_proven_and_says_so() {
        let mut s = trying_1_1_0();
        for _ in 0..3 {
            s.on_start("1.1.0", PER_USER, kept_ok, T0);
        }
        // The installer replaced 1.1.0 with 1.0.0 and started it.
        assert_eq!(s.on_start("1.0.0", PER_USER, never_asked, T0 + 9), Guard::RolledBack { from: "1.1.0".into() });
        assert!(!s.rollback_handed_over);
        assert_eq!(s.on_start("1.0.0", PER_USER, never_asked, T0 + 10), Guard::Proven);
        s.mark_started("1.0.0");
        assert_eq!(s.last_known_good, "1.0.0");
        assert_eq!(s.refused, "1.1.0", "reaching the UI does not forgive the build that crash-looped");
        assert_eq!(s.report.as_ref().map(|r| r.kind), Some(RecoveryKind::RolledBack), "still owed to the hub");
    }

    #[test]
    fn a_refused_version_is_never_offered_again_until_a_newer_one_appears() {
        let mut s = trying_1_1_0();
        for _ in 0..3 {
            s.on_start("1.1.0", PER_USER, kept_ok, T0);
        }
        s.mark_started("1.0.0");
        assert!(s.refuses("1.1.0"));
        assert!(s.refuses("v1.1.0"));
        assert!(!s.refuses("1.1.1"), "a newer version is a different build");
        assert!(!s.refuses("1.0.5"), "so is an older one, which is still an upgrade over 1.0.0");
        assert!(!s.refuses(""));

        // Its install ends the refusal.
        s.begin_attempt("1.0.0", "1.1.1");
        assert!(s.refused.is_empty());
        assert!(!s.refuses("1.1.0"));
    }

    #[test]
    fn an_older_install_does_not_end_the_refusal() {
        let mut s = trying_1_1_0();
        for _ in 0..3 {
            s.on_start("1.1.0", PER_USER, kept_ok, T0);
        }
        s.mark_started("1.0.0");
        s.begin_attempt("1.0.0", "1.0.5");
        assert_eq!(s.refused, "1.1.0");
        s.mark_started("1.0.5");
        assert!(s.refuses("1.1.0"), "1.0.5 running proves nothing about 1.1.0");
        // Put back by hand and working: the refusal has nothing left to protect.
        s.mark_started("1.1.0");
        assert!(s.refused.is_empty());
    }

    #[test]
    fn a_missing_kept_installer_reports_the_crash_loop_instead() {
        let mut s = trying_1_1_0();
        s.on_start("1.1.0", PER_USER, never_asked, T0);
        s.on_start("1.1.0", PER_USER, never_asked, T0);
        let g = s.on_start("1.1.0", PER_USER, |_| Err(KeptError::Missing), T0 + 5);
        assert_eq!(g, Guard::ReportOnly { reason: recovery_reason::NO_ROLLBACK_KEPT, starts: 3 });
        assert!(!s.rollback_handed_over);
        assert!(s.refused.is_empty(), "nothing was rolled back from");
        let r = s.report.clone().unwrap();
        assert_eq!((r.kind, r.version.as_str(), r.fallback.as_str()), (RecoveryKind::CrashLoop, "1.1.0", "1.0.0"));
        assert_eq!((r.failed_starts, r.reason.as_str(), r.at), (3, "no_rollback_kept", T0 + 5));
    }

    #[test]
    fn a_kept_installer_that_fails_its_checks_is_never_run() {
        let mut s = trying_1_1_0();
        s.on_start("1.1.0", PER_USER, never_asked, T0);
        s.on_start("1.1.0", PER_USER, never_asked, T0);
        let g = s.on_start("1.1.0", PER_USER, |_| Err(KeptError::Invalid("minisign_invalid".into())), T0);
        assert_eq!(g, Guard::ReportOnly { reason: recovery_reason::KEPT_INSTALLER_INVALID, starts: 3 });
        assert!(!s.rollback_handed_over);
    }

    #[test]
    fn a_per_machine_install_only_reports_its_crash_loop() {
        // ⚠ Never elevate: the MSI never installs anything itself, so not a rollback either. And its
        // kept installer is never even looked at.
        let mut s = trying_1_1_0();
        s.on_start("1.1.0", MANAGED, never_asked, T0);
        s.on_start("1.1.0", MANAGED, never_asked, T0);
        let g = s.on_start("1.1.0", MANAGED, never_asked, T0);
        assert_eq!(g, Guard::ReportOnly { reason: recovery_reason::MANAGED, starts: 3 });
        assert_eq!(s.report.as_ref().map(|r| r.reason.as_str()), Some("managed"));
    }

    const BESIDE: StartEnv = StartEnv { may_self_install: false, can_roll_back: true, beside: true };

    #[test]
    fn a_per_machine_build_goes_to_the_version_beside_it_at_the_limit_and_at_every_later_start() {
        let kept = |v: &str| {
            assert_eq!(v, "1.0.0");
            Ok(())
        };
        let mut s = trying_1_1_0();
        assert_eq!(s.on_start("1.1.0", BESIDE, never_asked, T0), Guard::Trial(1));
        assert_eq!(s.on_start("1.1.0", BESIDE, never_asked, T0), Guard::Trial(2));
        assert_eq!(s.on_start("1.1.0", BESIDE, kept, T0), Guard::Beside { fallback: "1.0.0".into(), starts: 3, first: true });
        assert!(s.refuses("1.1.0"));
        assert_eq!(s.report.as_ref().map(|r| r.kind), Some(RecoveryKind::RolledBack));
        // The version before says so once, and is proven.
        assert_eq!(s.on_start("1.0.0", MANAGED, never_asked, T0), Guard::RolledBack { from: "1.1.0".into() });
        s.mark_started("1.0.0");
        s.report = None;
        // ⚠ Passing through is no failed way back, and nothing the hub is told of.
        for _ in 0..5 {
            assert_eq!(s.on_start("1.1.0", BESIDE, kept, T0), Guard::Beside { fallback: "1.0.0".into(), starts: 0, first: false });
            assert_eq!(s.on_start("1.0.0", MANAGED, never_asked, T0), Guard::Proven);
            assert_eq!(s.report, None);
        }
        // A newer one is a trial of its own.
        assert_eq!(s.on_start("1.2.0", BESIDE, never_asked, T0), Guard::Trial(1));
        s.mark_started("1.2.0");
        assert!(s.refused.is_empty());
    }

    #[test]
    fn with_no_proven_version_beside_it_a_refused_one_starts_and_says_why_once() {
        for (e, reason) in [(KeptError::Missing, recovery_reason::NO_ROLLBACK_KEPT), (KeptError::Invalid("x".into()), recovery_reason::KEPT_INSTALLER_INVALID)] {
            let mut s = trying_1_1_0();
            s.on_start("1.1.0", BESIDE, never_asked, T0);
            s.on_start("1.1.0", BESIDE, never_asked, T0);
            assert_eq!(s.on_start("1.1.0", BESIDE, |_| Err(e.clone()), T0), Guard::ReportOnly { reason, starts: 3 });
            assert!(!s.refuses("1.1.0"), "it did not go back from it");
            // Gone back once, then the kept version is gone from the disk.
            let mut s = UpdateState { last_known_good: "1.0.0".into(), refused: "1.1.0".into(), ..Default::default() };
            assert!(matches!(s.on_start("1.1.0", BESIDE, |_| Err(e.clone()), T0), Guard::ReportOnly { reason: r, .. } if r == reason));
            assert!(matches!(s.on_start("1.1.0", BESIDE, |_| Err(e.clone()), T0), Guard::Trial(_)));
            // ⚠ And back again: one that only took too long is asked again.
            assert!(matches!(s.on_start("1.1.0", BESIDE, |_| Ok(()), T0), Guard::Beside { first: false, .. }));
        }
    }

    #[test]
    fn a_platform_with_nothing_to_rerun_only_reports() {
        let mut s = trying_1_1_0();
        let mac = StartEnv { may_self_install: true, can_roll_back: false, beside: false };
        s.on_start("1.1.0", mac, never_asked, T0);
        s.on_start("1.1.0", mac, never_asked, T0);
        assert_eq!(
            s.on_start("1.1.0", mac, never_asked, T0),
            Guard::ReportOnly { reason: recovery_reason::UNSUPPORTED_PLATFORM, starts: 3 }
        );
    }

    #[test]
    fn a_version_installed_by_someone_else_is_on_trial_too() {
        // IT pushed 1.1.0's MSI over 1.0.0: this shell never handed it to an installer, so
        // `attempting` was never set, and without this its crash loop would never be seen.
        let mut s = UpdateState::default();
        s.mark_started("1.0.0");
        assert_eq!(s.on_start("1.1.0", MANAGED, never_asked, T0), Guard::Trial(1));
        assert_eq!(s.attempting, "1.1.0");
        assert_eq!(s.last_known_good, "1.0.0");
        s.on_start("1.1.0", MANAGED, never_asked, T0);
        assert_eq!(
            s.on_start("1.1.0", MANAGED, never_asked, T0),
            Guard::ReportOnly { reason: recovery_reason::MANAGED, starts: 3 }
        );
        // An older version put on by hand is no trial: it is what this machine goes back to.
        let mut s = UpdateState::default();
        s.mark_started("1.1.0");
        assert_eq!(s.on_start("1.0.0", PER_USER, never_asked, T0), Guard::Proven);
    }

    #[test]
    fn nothing_to_roll_back_to_is_not_a_rollback_to_nothing() {
        // A first install has no last good version: none of its starts is a trial.
        let mut s = UpdateState::default();
        for _ in 0..10 {
            assert_eq!(s.on_start("1.1.0", PER_USER, never_asked, T0), Guard::Proven);
        }
        assert!(s.report.is_none());
    }

    #[test]
    fn the_crash_loop_is_dealt_with_once() {
        let mut s = trying_1_1_0();
        for _ in 0..2 {
            s.on_start("1.1.0", MANAGED, never_asked, T0);
        }
        assert!(matches!(s.on_start("1.1.0", MANAGED, never_asked, T0), Guard::ReportOnly { .. }));
        let sent = s.report.clone().unwrap();
        // It goes on failing: counted, never reported twice.
        assert_eq!(s.on_start("1.1.0", MANAGED, never_asked, T0 + 60), Guard::Trial(4));
        assert_eq!(s.report.as_ref(), Some(&sent), "the pending report is not replaced");
        s.report_delivered(&sent);
        assert!(s.report.is_none());
        assert_eq!(s.on_start("1.1.0", MANAGED, never_asked, T0 + 120), Guard::Trial(5));
        assert!(s.report.is_none(), "acknowledged once is reported once");
    }

    #[test]
    fn a_rollback_that_did_not_take_is_reported_and_not_tried_again() {
        let mut s = trying_1_1_0();
        for _ in 0..3 {
            s.on_start("1.1.0", PER_USER, kept_ok, T0);
        }
        // The kept installer ran, yet 1.1.0 is what started again.
        let g = s.on_start("1.1.0", PER_USER, never_asked, T0 + 30);
        assert_eq!(g, Guard::ReportOnly { reason: recovery_reason::ROLLBACK_FAILED, starts: 4 });
        let r = s.report.clone().unwrap();
        assert_eq!((r.kind, r.reason.as_str()), (RecoveryKind::CrashLoop, "rollback_failed"));
        assert_eq!(s.on_start("1.1.0", PER_USER, never_asked, T0 + 60), Guard::Trial(5));

        // An installer that could not even be started is the same story.
        let mut s = trying_1_1_0();
        for _ in 0..3 {
            s.on_start("1.1.0", PER_USER, kept_ok, T0);
        }
        s.rollback_not_started("1.1.0", T0 + 1);
        assert!(!s.rollback_handed_over);
        assert_eq!(s.report.as_ref().map(|r| r.reason.as_str()), Some("rollback_failed"));
        assert_eq!(s.on_start("1.1.0", PER_USER, never_asked, T0 + 2), Guard::Trial(4));
    }

    #[test]
    fn only_a_crash_loop_of_the_running_build_is_sent_before_it_starts() {
        let mut s = trying_1_1_0();
        for _ in 0..3 {
            s.on_start("1.1.0", MANAGED, never_asked, T0);
        }
        assert_eq!(s.report_due_at_start("1.1.0").map(|r| r.kind), Some(RecoveryKind::CrashLoop));
        assert!(s.report_due_at_start("1.0.0").is_none());
        // Once it reaches the UI, presence carries it: no start waits on the hub for it again.
        s.mark_started("1.1.0");
        assert!(s.report.is_some(), "still owed");
        assert!(s.report_due_at_start("1.1.0").is_none());

        // A rollback is reported by the version put back, once its presence socket is up.
        let mut s = trying_1_1_0();
        for _ in 0..3 {
            s.on_start("1.1.0", PER_USER, kept_ok, T0);
        }
        assert!(s.report_due_at_start("1.1.0").is_none());
        assert!(s.report_due_at_start("1.0.0").is_none());
    }

    #[test]
    fn an_acknowledgement_forgets_only_the_report_it_was_for() {
        let mut s = trying_1_1_0();
        for _ in 0..3 {
            s.on_start("1.1.0", MANAGED, never_asked, T0);
        }
        let older = s.report.clone().unwrap();
        let newer = RecoveryReport { at: T0 + 1, ..older.clone() };
        s.report = Some(newer.clone());
        s.report_delivered(&older);
        assert_eq!(s.report, Some(newer));
    }

    #[test]
    fn a_build_still_on_trial_never_becomes_the_version_to_go_back_to() {
        // Its UI never came up, but its update loop runs and finds 1.2.0.
        let mut s = trying_1_1_0();
        s.on_start("1.1.0", PER_USER, never_asked, T0);
        s.begin_attempt("1.1.0", "1.2.0");
        assert_eq!((s.last_known_good.as_str(), s.attempting.as_str()), ("1.0.0", "1.1.0"), "it may still wait: 1.1.0's trial goes on");
        s.handed_over("1.1.0", "1.2.0");
        assert_eq!((s.last_known_good.as_str(), s.attempting.as_str()), ("1.0.0", "1.2.0"));
    }

    #[test]
    fn a_state_file_from_before_999_still_loads() {
        // What 0.1.15 writes just before handing 0.1.16 to its installer.
        let old = r#"{"lastKnownGood":"0.1.15","attempting":"0.1.16","consecutiveFailedStarts":0,"rollbackReported":false}"#;
        let s: UpdateState = serde_json::from_str(old).unwrap();
        assert_eq!((s.last_known_good.as_str(), s.attempting.as_str()), ("0.1.15", "0.1.16"));
        assert!(s.refused.is_empty() && !s.rollback_handed_over && s.report.is_none());
        // ⚠ And a file 0.1.15 reads back after a rollback still has the fields it knows.
        let mut s = s;
        s.refused = "0.1.16".into();
        let text = serde_json::to_string(&s).unwrap();
        assert!(text.contains("\"lastKnownGood\":\"0.1.15\"") && text.contains("\"refused\":\"0.1.16\""));
    }

    #[test]
    fn the_state_file_is_written_whole_and_only_when_it_changed() {
        let dir = std::env::temp_dir().join(format!("lgr-999-state-{}-{}", std::process::id(), now_unix()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = state_path(&dir);

        assert_eq!(read_state(&path), UpdateState::default(), "no file is a fresh state");
        change_state_at(&path, |s| s.begin_attempt("1.0.0", "1.1.0"));
        assert_eq!(read_state(&path).attempting, "1.1.0");
        assert!(!path.with_extension("json.tmp").exists(), "no temporary file is left behind");

        // Nothing changed, nothing written.
        let stamp = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        change_state_at(&path, |_| ());
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), stamp);

        // ⚠ A torn or foreign file is a fresh state, never a reason not to start.
        std::fs::write(&path, "{\"lastKnownGood\":").unwrap();
        assert_eq!(read_state(&path), UpdateState::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_refused_version_is_a_final_answer() {
        assert!(is_final_error(REFUSED_AFTER_CRASH_LOOP));
        assert!(!req(Origin::Button).failed(T0, REFUSED_AFTER_CRASH_LOOP));
    }

    #[test]
    fn a_per_machine_install_never_self_installs() {
        // ⚠ Never elevate: a standard user cannot elevate msiexec, and the UAC prompt lands on a
        // till nobody will answer.
        assert!(!InstallKind::PerMachine.may_self_install());
        assert!(InstallKind::PerUser.may_self_install());
        assert_eq!(InstallKind::PerMachine.as_str(), "per_machine");
    }

    #[cfg(windows)]
    #[test]
    fn windows_install_kinds_are_told_apart_by_location() {
        assert_eq!(
            detect_install_kind(r"C:\Users\ana\AppData\Local\LGR Desktop\lgr-desktop.exe"),
            InstallKind::PerUser
        );
        assert_eq!(
            detect_install_kind(r"C:\Program Files\LGR Desktop\lgr-desktop.exe"),
            InstallKind::PerMachine
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn unix_install_kinds_are_told_apart_by_location() {
        assert_eq!(detect_install_kind("/usr/bin/lgr-desktop"), InstallKind::PerMachine);
        assert_eq!(detect_install_kind("/Applications/LGR.app/Contents/MacOS/lgr"), InstallKind::PerMachine);
        assert_eq!(detect_install_kind("/home/ana/.local/bin/lgr-desktop"), InstallKind::PerUser);
    }
}

/// B56 (#1287): the turn, on doubles of the hub and the till, section by section of
/// `docs/architecture/the-turn-protocol.md`.
#[cfg(test)]
mod turn_tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::time::Duration;

    const T0: i64 = 1_800_000_000;
    const RUNNING: u64 = START_COOLDOWN_SECS + 1;

    /// A hub that answers from scripts (the last answer repeats), and records every question and word.
    struct Hub {
        asks: RefCell<VecDeque<Result<TurnAnswer, String>>>,
        confirms: RefCell<VecDeque<Result<TurnAnswer, String>>>,
        /// The answer to `installing`: `None` none at all, `Some(ack)` that acknowledgement.
        installing: Option<bool>,
        questions: RefCell<Vec<Question>>,
        words: RefCell<Vec<TurnWord>>,
        /// The till's log, to order the hub's moments among the till's.
        log: Option<std::rc::Rc<RefCell<Vec<String>>>>,
    }

    fn hub(ask: Result<TurnAnswer, String>, confirm: Result<TurnAnswer, String>, installing: Option<bool>) -> Hub {
        scripted(vec![ask], vec![confirm], installing)
    }

    fn scripted(asks: Vec<Result<TurnAnswer, String>>, confirms: Vec<Result<TurnAnswer, String>>, installing: Option<bool>) -> Hub {
        Hub {
            asks: RefCell::new(asks.into()),
            confirms: RefCell::new(confirms.into()),
            installing,
            questions: RefCell::default(),
            words: RefCell::default(),
            log: None,
        }
    }

    fn next(q: &RefCell<VecDeque<Result<TurnAnswer, String>>>) -> Result<TurnAnswer, String> {
        let mut q = q.borrow_mut();
        if q.len() > 1 {
            q.pop_front().unwrap()
        } else {
            q.front().cloned().unwrap_or(Err("none".into()))
        }
    }

    fn yes() -> Result<TurnAnswer, String> {
        Ok(TurnAnswer::Yes { turn: "T1".into(), not_made: false })
    }

    fn no(reason: &str, retry: u64) -> Result<TurnAnswer, String> {
        Ok(TurnAnswer::No { reason: reason.into(), retry_after_secs: retry, why: vec![] })
    }

    impl Hub {
        fn note(&self, e: String) {
            if let Some(l) = &self.log {
                l.borrow_mut().push(e);
            }
        }
        fn count(&self, step: &str) -> usize {
            self.questions.borrow().iter().filter(|q| q.step == step).count()
        }
    }

    impl TurnHub for Hub {
        fn ask(&self, q: &Question) -> Result<TurnAnswer, String> {
            self.questions.borrow_mut().push(q.clone());
            self.note("asked".into());
            next(&self.asks)
        }
        fn confirm(&self, q: &Question) -> Result<TurnAnswer, String> {
            self.questions.borrow_mut().push(q.clone());
            self.note("confirmed".into());
            next(&self.confirms)
        }
        fn say(&self, word: &TurnWord, _within: Duration) -> Result<Option<WordAck>, String> {
            self.words.borrow_mut().push(word.clone());
            self.note(format!("said {}", serde_json::json!(word.step).as_str().unwrap_or_default()));
            match self.installing {
                None => Err("server_timeout".into()),
                Some(ack) => Ok(Some(WordAck { step: word.step, turn: word.turn.clone(), ack, acted: ack })),
            }
        }
    }

    /// A till that records what the turn did with it: its kept turn, whether it refuses new commands,
    /// and every moment, in order.
    struct Till {
        go: bool,
        idle: bool,
        installs: Result<(), String>,
        way_back_valid: bool,
        /// Whether the disk takes a kept turn (`keep_turn`), and its steps (`acknowledged`,
        /// `going_back`): `change_turn_at`'s `Ok`.
        saves: bool,
        saves_steps: bool,
        /// The way back's installer does not start (`go_back`'s `Err`).
        go_back_fails: bool,
        held: RefCell<Option<HeldTurn>>,
        /// `way_back_stuck` in this process (as `install::WAY_BACK_STUCK`).
        stuck: RefCell<Option<String>>,
        /// Whether the first question may learn the turn's state now (`learn_due`).
        learn: RefCell<bool>,
        /// New commands refused: the second question's refusal or the shell's own.
        /// The till's own printer gate, the real one.
        bridge: crate::bridge::BridgeState,
        /// The write that keeps the yes (`confirmed`) lands.
        saves_yes: bool,
        /// The shell is stopping: no wait runs out.
        stops: bool,
        log: std::rc::Rc<RefCell<Vec<String>>>,
    }

    fn till() -> Till {
        Till {
            go: true,
            idle: true,
            installs: Ok(()),
            way_back_valid: true,
            saves: true,
            saves_steps: true,
            saves_yes: true,
            stops: false,
            go_back_fails: false,
            held: RefCell::default(),
            stuck: RefCell::default(),
            learn: RefCell::new(true),
            bridge: crate::bridge::BridgeState::default(),
            log: std::rc::Rc::default(),
        }
    }

    impl Till {
        fn note(&self, e: impl Into<String>) {
            self.log.borrow_mut().push(e.into());
        }
        fn did(&self, e: &str) -> bool {
            self.log.borrow().iter().any(|x| x == e)
        }
        fn at(&self, e: &str) -> usize {
            self.log.borrow().iter().position(|x| x == e).unwrap_or_else(|| panic!("{e}: {:?}", self.log.borrow()))
        }
        fn step(&self) -> Option<HeldStep> {
            self.held.borrow().as_ref().map(|h| h.step)
        }
        fn with_hub(&self, mut h: Hub) -> Hub {
            h.log = Some(self.log.clone());
            h
        }
    }

    impl TurnTill for Till {
        fn held(&self) -> Option<HeldTurn> {
            self.held.borrow().clone()
        }
        fn runs(&self) -> String {
            "1.2.2".into()
        }
        fn window(&self) -> Option<WindowWord> {
            Some(WindowWord { open: true, since: "2026-12-20T10:00:00Z".into() })
        }
        fn way_back(&self) -> bool {
            true
        }
        fn installs_at_start(&self, version: &str) -> bool {
            version == "1.3.0"
        }
        fn notice(&self, _: &str) -> bool {
            self.note("notice");
            self.go
        }
        fn forget_asked(&self) {
            let mut s = TurnState { held: self.held(), ..Default::default() };
            s.forget_asked();
            *self.held.borrow_mut() = s.held;
        }
        fn hold_when_idle(&self) -> bool {
            if self.idle {
                assert!(self.bridge.hold_when_idle(Duration::ZERO));
                self.note("held");
            }
            self.idle
        }
        fn keep_turn(&self, held: HeldTurn) -> Result<(), String> {
            if !self.saves || (held.step == HeldStep::Confirmed && !self.saves_yes) {
                self.note(format!("not kept {:?} {}", held.step, held.turn));
                return Err(TURN_NOT_KEPT.into());
            }
            self.note(format!("kept {:?} {}", held.step, held.turn));
            *self.held.borrow_mut() = Some(held);
            Ok(())
        }
        fn acknowledged(&self, turn: &str) -> Result<(), String> {
            if !self.saves_steps {
                self.note(format!("not kept installing {turn}"));
                return Err(TURN_NOT_KEPT.into());
            }
            self.note(format!("acknowledged {turn}"));
            if let Some(h) = self.held.borrow_mut().as_mut() {
                h.step = HeldStep::Installing;
            }
            Ok(())
        }
        fn install(&self, turn: &str) -> Result<(), String> {
            self.note(format!("installer {turn}"));
            self.installs.clone()
        }
        fn install_not_started(&self, turn: &str) {
            self.note(format!("not started {turn}"));
            if let Some(h) = self.held.borrow_mut().as_mut() {
                h.step = HeldStep::Confirmed;
            }
        }
        fn pause(&self, secs: u64) -> bool {
            self.note(format!("pause {secs}"));
            !self.stops && self.log.borrow().iter().filter(|e| e.starts_with("pause")).count() < 8
        }
        fn can_go_back(&self, _: &str) -> bool {
            self.way_back_valid
        }
        fn not_made(&self, _: &str, _: &str) -> Result<(), String> {
            unreachable!("this hub does not know the word")
        }
        fn going_back(&self, turn: &str, _: bool) -> Result<(), String> {
            if !self.saves_steps {
                self.note(format!("not kept going_back {turn}"));
                return Err(TURN_NOT_KEPT.into());
            }
            self.note(format!("going_back {turn}"));
            if let Some(h) = self.held.borrow_mut().as_mut() {
                h.step = HeldStep::GoingBack;
            }
            Ok(())
        }
        fn go_back(&self, turn: &str, back_to: &str) -> Result<(), String> {
            self.note(format!("way back {turn} {back_to}"));
            if self.go_back_fails {
                return Err("installer_not_started: x".into());
            }
            Ok(())
        }
        fn hub_ended(&self, turn: &str) {
            self.note(format!("hub ended {turn}"));
            if let Some(h) = self.held.borrow_mut().as_mut() {
                h.hub_ended = true;
            }
        }
        fn way_back_later(&self, _: &str, secs: u64) {
            self.note(format!("later {secs}"));
            if self.saves_steps {
                if let Some(h) = self.held.borrow_mut().as_mut() {
                    h.way_back_after = Some(T0 + secs as i64);
                }
            }
        }
        fn way_back_stuck(&self, turn: &str, _: &str, _: bool) {
            self.note(format!("stuck {turn}"));
            *self.stuck.borrow_mut() = Some(turn.to_string());
            if self.saves_steps {
                if let Some(h) = self.held.borrow_mut().as_mut() {
                    h.way_back_stuck = true;
                }
            }
        }
        fn is_stuck(&self, h: &HeldTurn) -> bool {
            h.way_back_stuck || self.stuck.borrow().as_deref() == Some(h.turn.as_str())
        }
        fn learn_due(&self, _: &str) -> bool {
            *self.learn.borrow()
        }
    }

    fn held(step: HeldStep) -> HeldTurn {
        HeldTurn { since: T0, ..HeldTurn::confirmed("T1", "1.2.3", T0) }.with_step(step)
    }

    impl HeldTurn {
        pub(crate) fn with_step(mut self, step: HeldStep) -> Self {
            self.step = step;
            self
        }
    }

    // ── Section 2: the first question ───────────────────────────────────────────────────────────

    #[test]
    fn the_ask_carries_runs_and_the_window() {
        let t = till();
        let h = hub(no("turn_held", 60), yes(), Some(true));
        assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: "turn_held".into(), retry_after_secs: 60 }));
        let q = serde_json::json!(h.questions.borrow()[0]);
        assert_eq!(q["step"], "ask");
        assert_eq!(q["version"], "1.2.3");
        assert_eq!(q["runs"], "1.2.2", "runs on every ask (#1427)");
        assert_eq!((q["wayBack"].as_bool(), q["atStart"].as_bool(), q["startInstall"].as_bool()), (Some(true), Some(false), Some(false)));
        assert_eq!(q["window"]["open"], true);
        assert!(t.log.borrow().is_empty(), "no notice, nothing kept, nothing refused");
        // The second question carries no `runs`.
        let c = serde_json::json!(Question::confirm("1.2.3", "T1", None));
        assert!(c.get("runs").is_none() && c["turn"] == "T1");
    }

    #[test]
    fn runs_version_is_never_asked_again_for_that_version() {
        let t = till();
        assert_eq!(take_turn(&hub(no("runs_version", 60), yes(), Some(true)), &t, "1.2.3"), Err(RUNS_VERSION.into()));
        assert!(is_final_error(RUNS_VERSION), "the promise of that version is withdrawn");
    }

    #[test]
    fn own_turn_is_kept_as_the_hub_named_it_and_never_says_installing() {
        for (step, back_to, legacy) in [("installing", None, false), ("started", None, false), ("failed", Some("1.2.1"), false), ("going_back", Some("1.2.1"), false), ("installing", None, true)] {
            let answer = parse_turn_answer(&serde_json::json!({
                "answer": "no", "reason": "own_turn", "turn": "T9", "version": "1.2.3", "step": step,
                "legacy": legacy, "backTo": back_to, "retryAfterSec": 0
            }));
            let t = till();
            let h = hub(Ok(answer.expect("read")), yes(), Some(true));
            assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: "own_turn".into(), retry_after_secs: SAY_AGAIN_SECS }));
            let kept = t.held().expect("kept");
            assert_eq!((kept.turn.as_str(), kept.version.as_str(), kept.step, kept.legacy, kept.back_to.as_deref()), ("T9", "1.2.3", HeldStep::of_hub(step), legacy, back_to));
            assert!(kept.told && !kept.hub_ended);
            assert!(h.words.borrow().is_empty() && h.count("confirm") == 0, "{step}: never `installing` for a turn told by own_turn");
            // And, kept, no turn is asked: its word comes first (section 6).
            assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: "turn_kept".into(), retry_after_secs: SAY_AGAIN_SECS }));
            assert_eq!(h.count("ask"), 1);
        }
        // A step this build does not know is read as `installing`, which waits for the installer.
        assert_eq!(HeldStep::of_hub("asked"), HeldStep::Installing);
    }

    #[test]
    fn turn_ended_keeps_that_turn_and_no_new_turn_is_asked_while_it_is_held() {
        // Section 2, check 3: a shell that lost its disk state learns the turn from `turn_ended`.
        let t = till();
        let ended = Ok(TurnAnswer::TurnEnded { turn: "T7".into(), version: "1.2.3".into(), retry_after_secs: 10 });
        let h = hub(ended, yes(), Some(true));
        assert_eq!(take_turn(&h, &t, "1.2.4"), Ok(TurnOutcome::Waits { reason: "turn_ended".into(), retry_after_secs: 10 }));
        let kept = t.held().unwrap();
        assert_eq!((kept.turn.as_str(), kept.version.as_str(), kept.step, kept.hub_ended, kept.told), ("T7", "1.2.3", HeldStep::Unknown, true, true));
        assert!(kept.refuses(), "its refusal is the hub's too: the shell keeps refusing until its word is acknowledged");
        // ⚠ No new turn while it is held, however often the shell is asked to install.
        for _ in 0..3 {
            assert!(matches!(take_turn(&h, &t, "1.2.4"), Ok(TurnOutcome::Waits { ref reason, .. }) if reason == "turn_kept"));
        }
        assert_eq!(h.count("ask"), 1, "asked once: no new turn while an ended one is held");
        let r = InstallRequest::new("1.2.4", Origin::Auto, T0);
        assert_eq!(request_step(&r, T0 + 1, RUNNING, TillState::Idle, false, true, true), RequestStep::Wait);
        // Its word, once no installer runs, frees it; only then the turn is asked again.
        let mut s = TurnState { held: Some(kept), ..Default::default() };
        assert_eq!(s.decide("1.2.2", "", |_| false, T0), Next::Nothing, "until it knows: nothing");
        assert_eq!(s.decide("1.2.2", "", |_| true, T0), Next::Say(TurnWord::give_back("T7")));
        let said = s.word_to_say().unwrap();
        assert_eq!(s.heard(&said, &WordAck { step: WordStep::GiveBack, turn: "T7".into(), ack: true, acted: false }), Heard::Done);
        assert!(s.held.is_none() && !s.refuses());
        assert_eq!(request_step(&r, T0 + 1, RUNNING, TillState::Idle, false, true, s.held.is_some()), RequestStep::Attempt);
    }

    #[test]
    fn the_hubs_answers_are_read_as_the_protocol_says() {
        let p = |s: &str| parse_turn_answer(&serde_json::from_str(s).unwrap());
        assert_eq!(p(r#"{"answer":"yes","turn":"u-1","version":"1.2.3"}"#), Some(TurnAnswer::Yes { turn: "u-1".into(), not_made: false }));
        assert_eq!(p(r#"{"answer":"no","reason":"first_till","retryAfterSec":60}"#), Some(TurnAnswer::No { reason: "first_till".into(), retry_after_secs: 60, why: vec![] }));
        assert_eq!(p(r#"{"answer":"no","reason":"busy","retryAfterSec":0}"#), Some(TurnAnswer::No { reason: "busy".into(), retry_after_secs: 0, why: vec![] }), "0 is an answer");
        assert_eq!(p(r#"{"answer":"no"}"#), Some(TurnAnswer::No { reason: "busy".into(), retry_after_secs: ASK_AGAIN_SECS, why: vec![] }));
        assert_eq!(
            p(r#"{"answer":"no","reason":"own_turn","turn":"u-1","version":"1.2.3","step":"going_back","backTo":"1.2.2","retryAfterSec":0}"#),
            Some(TurnAnswer::OwnTurn { turn: "u-1".into(), version: "1.2.3".into(), step: HeldStep::GoingBack, legacy: false, back_to: Some("1.2.2".into()) })
        );
        assert_eq!(
            p(r#"{"answer":"no","reason":"turn_ended","turn":"u-1","version":"1.2.3","retryAfterSec":10}"#),
            Some(TurnAnswer::TurnEnded { turn: "u-1".into(), version: "1.2.3".into(), retry_after_secs: 10 })
        );
        assert_eq!(p(r#"{"answer":"no","reason":"own_turn","retryAfterSec":0}"#), None, "an own turn that names none is no answer");
        assert_eq!(p(r#"{"answer":"no_turn"}"#), Some(TurnAnswer::NoTurn));
        assert_eq!(p(r#"{"answer":"yes"}"#), None, "a yes that names no turn is no answer");
        assert_eq!(p(r#"{"answer":"maybe"}"#), None);
        let ack: WordAck = serde_json::from_str(r#"{"step":"installing","turn":"u-1","ack":true,"acted":true}"#).unwrap();
        assert!(TurnWord::installing("u-1", "1.2.3").acknowledged_by(&ack));
        assert!(!TurnWord::installing("u-2", "1.2.3").acknowledged_by(&ack));
    }

    #[test]
    fn no_turn_and_no_answer_to_the_first_question() {
        let t = till();
        assert_eq!(take_turn(&hub(Ok(TurnAnswer::NoTurn), yes(), Some(true)), &t, "1.2.3"), Ok(TurnOutcome::NoTurn));
        // Section 3: no answer to the first question: asked again after 10 seconds, never confirmed.
        let h = hub(Err("turn_failed".into()), yes(), Some(true));
        assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: "no_answer".into(), retry_after_secs: NO_ANSWER_ASK_SECS }));
        assert_eq!((h.count("confirm"), NO_ANSWER_ASK_SECS), (0, 10));
        assert!(t.held().is_none() && t.log.borrow().is_empty());
    }

    // ── Section 3: the second question ──────────────────────────────────────────────────────────

    #[test]
    fn a_receipt_in_progress_when_the_second_question_is_asked_prints_whole() {
        // #1540: a receipt is a dozen commands. One begun in the notice is the hub's `sells`; the shell
        // lets every command of it through while the question is asked, and refuses from the yes on.
        struct Printing<'a>(Hub, &'a Till, RefCell<Vec<bool>>);
        impl TurnHub for Printing<'_> {
            fn ask(&self, q: &Question) -> Result<TurnAnswer, String> {
                self.0.ask(q)
            }
            fn confirm(&self, q: &Question) -> Result<TurnAnswer, String> {
                self.2.borrow_mut().extend((0..14).map(|_| self.1.bridge.command_runs()));
                self.0.confirm(q)
            }
            fn say(&self, w: &TurnWord, d: Duration) -> Result<Option<WordAck>, String> {
                self.0.say(w, d)
            }
        }
        for (confirm, open_after) in [(no("sells", 60), true), (no("taken_back", 60), true), (Err("lost".into()), true), (no("busy", 0), true), (yes(), false)] {
            let t = till();
            let h = Printing(scripted(vec![yes(), no("sells", 60)], vec![confirm.clone()], Some(true)), &t, RefCell::default());
            let _ = take_turn(&h, &t, "1.2.3");
            assert_eq!(h.2.borrow().as_slice(), [true; 14], "{confirm:?}: the receipt prints whole");
            assert_eq!(t.bridge.command_runs(), open_after, "{confirm:?}");
            // The way back's question too.
            let failed = HeldTurn::own_turn("T1", "1.2.3", HeldStep::Failed, false, Some("1.2.2".into()), T0);
            let t = till();
            *t.held.borrow_mut() = Some(failed.clone());
            let h = Printing(scripted(vec![], vec![confirm.clone(), no("sells", 60)], Some(true)), &t, RefCell::default());
            let _ = take_way_back(&h, &t, &failed, "1.2.2");
            assert!(h.2.borrow().iter().all(|ran| *ran) && h.2.borrow().len() >= 14, "{confirm:?}: a way back's");
            assert_eq!(t.bridge.command_runs(), open_after, "{confirm:?}: a way back's");
        }
    }

    /// #1540: the turn is on disk at `asked` before its second question is sent, so a yes the shell never
    /// heard is given back after a restart, with automatic updates off too. A `no` leaves nothing kept.
    #[test]
    fn a_yes_never_heard_is_given_back_after_a_restart() {
        // The question's answer lost, and the shell stops before the first question is answered.
        let mut t = till();
        t.stops = true;
        let h = t.with_hub(scripted(vec![yes(), Err("x".into())], vec![Err("lost".into())], Some(true)));
        assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: "no_answer".into(), retry_after_secs: NO_ANSWER_ASK_SECS }));
        assert!(t.at("notice") < t.at("kept Asked T1") && t.at("kept Asked T1") < t.at("confirmed"), "{:?}", t.log.borrow());
        let mut s = TurnState { held: t.held(), ..Default::default() };
        assert!(!s.refuses(), "a turn at `asked` shuts no printer");
        assert_eq!(s.decide("1.2.2", "", |_| panic!("no look: no installer reached it"), T0), Next::Say(TurnWord::give_back("T1")));
        // `busy` to the first question may have ended nothing: still kept, so still given back.
        let t = till();
        let h = scripted(vec![yes(), no("busy", 10)], vec![Err("lost".into())], Some(true));
        let _ = take_turn(&h, &t, "1.2.3");
        assert_eq!(t.step(), Some(HeldStep::Asked));
        // Not on disk: the second question is not asked.
        let mut t = till();
        t.saves = false;
        let h = hub(yes(), yes(), Some(true));
        assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: TURN_NOT_KEPT.into(), retry_after_secs: NO_ANSWER_ASK_SECS }));
        assert_eq!(h.count("confirm"), 0);
        // A word decided is never dropped by a late answer.
        let mut s = TurnState { held: Some(HeldTurn::asked("T1", "1.2.3", T0)), ..Default::default() };
        s.decide("1.2.2", "", |_| true, T0);
        s.forget_asked();
        assert!(s.held.is_some());
        s.held = Some(held(HeldStep::Confirmed));
        s.forget_asked();
        assert!(s.held.is_some(), "only a turn at `asked`");
    }

    #[test]
    fn a_yes_ends_by_itself_counted_from_when_its_question_was_sent() {
        let asked = HeldTurn { uptime: Some(500), ..HeldTurn::asked("T1", "1.2.3", T0) };
        assert_eq!(opens_at(Some(&asked), "T1", Some(509)), Some(500 + YES_OPEN_SECS), "from the question, not from its answer");
        assert_eq!(opens_at(Some(&asked), "T2", Some(509)), Some(509 + YES_OPEN_SECS), "another turn's stamp is not its own");
        assert_eq!(opens_at(Some(&HeldTurn { uptime: None, ..asked.clone() }), "T1", Some(509)), Some(509 + YES_OPEN_SECS));
        assert_eq!(opens_at(None, "T1", None), None);
        assert_eq!(120 - YES_OPEN_SECS, 15, "what is left of the hub's 2 minutes for a slow disk");
    }

    #[test]
    fn a_second_question_with_no_answer_or_busy_0_asks_the_first_again_at_once() {
        for lost in [Err("timeout".to_string()), Err("turn_failed".to_string()), no("busy", 0), Ok(TurnAnswer::Yes { turn: "T0".into(), not_made: false })] {
            // The first question again at once: this time a refusal.
            let t = till();
            let h = t.with_hub(scripted(vec![yes(), no("turn_held", 60)], vec![lost.clone()], Some(true)));
            assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: "turn_held".into(), retry_after_secs: 60 }), "{lost:?}");
            assert_eq!((h.count("ask"), h.count("confirm")), (2, 1), "{lost:?}: the first question again, never the second");
            let log = t.log.borrow().clone();
            assert!(t.bridge.command_runs(), "{lost:?}");
            assert!(!log.iter().any(|e| e.starts_with("pause")), "{lost:?}: at once");
            assert!(t.held().is_none());
        }
        // The first question asked again gets no answer either: asked again after 10 s.
        let t = till();
        let h = t.with_hub(scripted(vec![yes(), Err("x".into()), Err("x".into()), no("turn_held", 60)], vec![Err("x".into())], Some(true)));
        let _ = take_turn(&h, &t, "1.2.3");
        let log = t.log.borrow().clone();
        assert_eq!(log.iter().filter(|e| *e == "pause 10").count(), 2, "{log:?}");
        assert!(!t.did("held") && t.bridge.command_runs(), "nothing refused through the unanswered asks (#1540): {log:?}");
        // A yes again: the notice, the second question with a new name, never the old one.
        let t = till();
        let h = scripted(vec![yes(), Ok(TurnAnswer::Yes { turn: "T2".into(), not_made: false })], vec![Err("x".into()), Ok(TurnAnswer::Yes { turn: "T2".into(), not_made: false })], Some(true));
        assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Installed));
        let names: Vec<_> = h.questions.borrow().iter().filter(|q| q.step == "confirm").map(|q| q.turn.clone().unwrap()).collect();
        assert_eq!(names, ["T1", "T2"]);
        assert_eq!(h.words.borrow().as_slice(), [TurnWord::installing("T2", "1.2.3")], "never installs under the old name");
    }

    #[test]
    fn every_other_no_at_an_install_ends_it_and_is_never_confirmed_again() {
        for reason in ["sells", "server_on_trial", "receipt_open", "stale", "taken_back", "stopped", "home_elsewhere"] {
            let (h, t) = (hub(yes(), no(reason, 60), Some(true)), till());
            assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: reason.into(), retry_after_secs: 60 }));
            assert!(!t.did("held") && !t.did("installer T1") && t.held().is_none(), "{reason}");
            assert_eq!(h.count("confirm"), 1, "{reason}: never confirmed again");
            assert!(t.bridge.command_runs(), "{reason}: nothing refused, from the question on");
        }
        // `busy` 10: a no like the others.
        let (h, t) = (hub(yes(), no("busy", 10), Some(true)), till());
        assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: "busy".into(), retry_after_secs: 10 }));
        assert_eq!(h.count("ask"), 1);
        // `turn_ended` at the second question: that turn kept, its refusal kept, no turn of its own.
        let ended = Ok(TurnAnswer::TurnEnded { turn: "T5".into(), version: "1.2.2".into(), retry_after_secs: 10 });
        let (h, t) = (hub(yes(), ended, Some(true)), till());
        assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: "turn_ended".into(), retry_after_secs: 10 }));
        assert_eq!(t.step(), Some(HeldStep::Unknown));
        assert!(t.held().unwrap().refuses(), "a start restores its refusal; until then the hub's holds");
    }

    #[test]
    fn not_now_gives_the_turn_back_and_asks_no_second_question() {
        let (h, mut t) = (hub(yes(), yes(), Some(true)), till());
        t.go = false;
        assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::NotNow));
        assert_eq!(h.count("confirm"), 0);
        let mut s = TurnState { held: t.held(), ..Default::default() };
        assert_eq!(s.decide("1.2.2", "", |_| false, T0), Next::Say(TurnWord::give_back("T1")), "at once");
        assert!(!s.refuses(), "nothing refused for a yes put off");
    }

    // ── Section 4: `installing`, its acknowledgement, the shell's own refusal ───────────────────

    #[test]
    fn installing_is_said_once_and_its_acknowledgement_is_kept_before_the_installer_starts() {
        let t = till();
        let h = t.with_hub(hub(yes(), yes(), Some(true)));
        assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Installed));
        assert_eq!(h.words.borrow().as_slice(), [TurnWord::installing("T1", "1.2.3")]);
        // Section 3: the name kept before `installing`; section 4: the acknowledgement kept before the
        // installer; the built wait's hold before both.
        assert!(t.at("kept Confirmed T1") < t.at("held") && t.at("held") < t.at("said installing"));
        assert!(t.at("said installing") < t.at("acknowledged T1") && t.at("acknowledged T1") < t.at("installer T1"));
        assert_eq!(t.step(), Some(HeldStep::Installing));
    }

    #[test]
    fn installing_is_never_said_twice_for_a_turn_nor_by_a_start_nor_for_a_told_turn() {
        // Not acknowledged, or no answer within 50 s: no installer, the turn stays `confirmed`, and its
        // word is `give_back`, never `installing` again.
        for answer in [Some(false), None] {
            let t = till();
            let h = t.with_hub(hub(yes(), yes(), answer));
            assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: "installing_not_acknowledged".into(), retry_after_secs: SAY_AGAIN_SECS }));
            assert!(!t.did("installer T1"), "{answer:?}");
            assert_eq!(h.words.borrow().len(), 1, "{answer:?}: said once");
            assert_eq!(t.step(), Some(HeldStep::Confirmed));
            // The shell again (a promise retried, an admin's request): the kept turn first, no question.
            let _ = take_turn(&h, &t, "1.2.3");
            assert_eq!((h.words.borrow().len(), h.count("ask")), (1, 1), "{answer:?}");
            let mut s = TurnState { held: t.held(), ..Default::default() };
            assert_eq!(s.decide("1.2.2", "", |_| true, T0), Next::Say(TurnWord::give_back("T1")));
        }
        // Section 6's table names no `installing` for any kept or told step, whatever runs.
        for step in [HeldStep::Asked, HeldStep::Confirmed, HeldStep::Installing, HeldStep::Started, HeldStep::Failed, HeldStep::GoingBack, HeldStep::Unknown] {
            for running in ["1.2.2", "1.2.3"] {
                for gone in [true, false] {
                    let mut h = held(step);
                    h.ui = true;
                    if let Next::Say(w) = h.next(running, "", |_| gone) {
                        assert_ne!(w.step, WordStep::Installing, "{step:?} {running}");
                    }
                }
            }
        }
    }

    #[test]
    fn a_command_in_flight_at_the_built_wait_installs_nothing_and_gives_the_turn_back() {
        let (h, mut t) = (hub(yes(), yes(), Some(true)), till());
        t.idle = false;
        assert_eq!(take_turn(&h, &t, "1.2.3"), Err(FISCAL_COMMAND_IN_FLIGHT.into()));
        assert!(h.words.borrow().is_empty() && !t.did("installer T1"), "installing is never said");
        let mut s = TurnState { held: t.held(), ..Default::default() };
        assert_eq!(s.decide("1.2.2", "", |_| false, T0), Next::Say(TurnWord::give_back("T1")));
    }

    #[test]
    fn an_installer_that_cannot_start_gives_the_turn_back() {
        let (h, mut t) = (hub(yes(), yes(), Some(true)), till());
        t.installs = Err("installer_not_started: x".into());
        assert_eq!(take_turn(&h, &t, "1.2.3"), Err("installer_not_started: x".into()));
        assert!(t.at("installer T1") < t.at("not started T1"));
        assert_eq!(t.step(), Some(HeldStep::Confirmed), "no installer runs: `give_back` at once");
    }

    #[test]
    fn the_shells_own_refusal_is_restored_from_confirmed_installing_and_going_back_never_from_failed() {
        let refuses = |step| held(step).refuses();
        assert!(refuses(HeldStep::Confirmed) && refuses(HeldStep::Installing) && refuses(HeldStep::GoingBack) && refuses(HeldStep::Unknown));
        assert!(!refuses(HeldStep::Failed), "the till sells at `failed`");
        assert!(!refuses(HeldStep::Started) && !refuses(HeldStep::Asked));
        assert!(!HeldTurn { legacy: true, ..held(HeldStep::Installing) }.refuses());
        // ⚠ An ended turn refuses as its step did, until its word is decided.
        assert!(HeldTurn { hub_ended: true, ..held(HeldStep::Installing) }.refuses());
    }

    #[test]
    fn the_own_refusal_is_lifted_only_once_the_installer_is_known_ended_and_before_its_word_is_said() {
        let mut s = TurnState { held: Some(HeldTurn { hub_ended: true, ..held(HeldStep::Installing) }), ..Default::default() };
        // The installer may still run: nothing said, still refused, look after look.
        for _ in 0..3 {
            assert_eq!(s.decide("1.2.2", "", |_| false, T0), Next::Nothing);
            assert!(s.refuses() && s.word_to_say().is_none());
        }
        // Known: the word, and the printer opens before the hub can hear it (#1540).
        assert_eq!(s.decide("1.2.2", "", |_| true, T0), Next::Say(TurnWord::give_back("T1")));
        assert!(!s.refuses());
        let w = s.word_to_say().unwrap();
        assert_eq!(s.heard(&w, &WordAck { step: WordStep::GiveBack, turn: "T1".into(), ack: false, acted: false }), Heard::Not);
        assert!(!s.refuses() && s.word_to_say().is_some(), "not acknowledged: said again, the printer open");
        assert_eq!(s.heard(&w, &WordAck { step: WordStep::GiveBack, turn: "T1".into(), ack: true, acted: false }), Heard::Done);
        assert!(!s.refuses());
    }

    #[test]
    fn started_then_the_verdict_are_said_until_acknowledged() {
        let mut s = TurnState { held: Some(held(HeldStep::Installing)), ..Default::default() };
        s.proven("1.2.3", false);
        assert_eq!(s.decide("1.2.3", "", |_| true, T0), Next::Say(TurnWord::started("T1", "1.2.3")));
        let w = s.word_to_say().unwrap();
        // Not acknowledged, of another turn, of another step: said again.
        for ack in [
            WordAck { step: WordStep::Started, turn: "T1".into(), ack: false, acted: false },
            WordAck { step: WordStep::Started, turn: "T0".into(), ack: true, acted: true },
            WordAck { step: WordStep::GiveBack, turn: "T1".into(), ack: true, acted: true },
        ] {
            assert_eq!(s.heard(&w, &ack), Heard::Not);
            assert_eq!(s.word_to_say(), Some(w.clone()));
        }
        assert_eq!(s.heard(&w, &WordAck { step: WordStep::Started, turn: "T1".into(), ack: true, acted: true }), Heard::Started);
        assert!(!s.refuses(), "`started`: the refusal ends");
        // #1471 item 3: the other report carried `started` too, and its answer comes second: already
        // had, never "not acknowledged", and the turn stays at `started`.
        let kept = s.clone();
        assert_eq!(s.heard(&w, &WordAck { step: WordStep::Started, turn: "T1".into(), ack: true, acted: true }), Heard::Already);
        assert_eq!(s, kept, "a second answer to `started` changes nothing");
        assert_eq!(s.decide("1.2.3", "", |_| false, T0), Next::Say(TurnWord::passed("T1", "1.2.3", false)));
        let started = w;
        let w = s.word_to_say().unwrap();
        // `started` answered while the verdict is said: already had; the verdict is still said.
        assert_eq!(s.heard(&started, &WordAck { step: WordStep::Started, turn: "T1".into(), ack: true, acted: true }), Heard::Already);
        assert_eq!(s.word_to_say(), Some(w.clone()));
        assert_eq!(s.heard(&w, &WordAck { step: WordStep::Verdict, turn: "T1".into(), ack: true, acted: false }), Heard::Done);
        assert!(s.held.is_none());
        // The verdict answered a second time, the turn no longer kept: already had.
        assert_eq!(s.heard(&w, &WordAck { step: WordStep::Verdict, turn: "T1".into(), ack: true, acted: false }), Heard::Already);
        // Not acknowledged with nothing kept stays `Not`.
        assert_eq!(s.heard(&w, &WordAck { step: WordStep::Verdict, turn: "T1".into(), ack: false, acted: false }), Heard::Not);
        assert!(s.held.is_none());
        assert!(say_due(None) && !say_due(Some(14)) && say_due(Some(15)));
    }

    #[test]
    fn a_word_decided_before_the_weekend_is_said_at_the_first_report_and_until_it_is_acknowledged() {
        let dir = std::env::temp_dir().join(format!("lgr-1540-word-{}-{}", std::process::id(), now_unix()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = turn_path(&dir);
        // Saturday: the yes is kept, no install came of it, its word is decided; the PC goes off unheard.
        change_turn_at(&path, |t| t.held = Some(held(HeldStep::Confirmed))).1.unwrap();
        change_turn_at(&path, |t| t.decide("1.2.2", "", |_| true, now_unix() - 2 * 24 * 3600)).1.unwrap();
        // Monday, a new process: the look at its start, then its first report, and every one after it.
        let monday = now_unix();
        assert_eq!(change_turn_at(&path, |t| t.decide("1.2.2", "", |_| true, monday)).0, Next::Say(TurnWord::give_back("T1")));
        for _ in 0..3 {
            assert_eq!(change_turn_at(&path, |t| t.report(None, None)).0.turn, Some(TurnWord::give_back("T1")));
        }
        let ack = WordAck { step: WordStep::GiveBack, turn: "T1".into(), ack: true, acted: true };
        assert_eq!(change_turn_at(&path, |t| t.heard(&TurnWord::give_back("T1"), &ack)).0, Heard::Done);
        assert_eq!(change_turn_at(&path, |t| t.report(None, None)).0.turn, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #1540: the three wires of the shell that only a running app had.
    #[test]
    fn a_yes_kept_opens_the_printer_by_itself_and_an_acknowledgement_after_it_begins_no_install() {
        let dir = std::env::temp_dir().join(format!("lgr-1540-yes-{}-{}", std::process::id(), now_unix()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = turn_path(&dir);
        let kept = |step| HeldTurn { uptime: Some(1_000), ..held(step) };
        let yes = |bridge: &crate::bridge::BridgeState| {
            change_turn_at(&path, |t| t.held = Some(kept(HeldStep::Asked))).1.unwrap();
            change_turn_at(&path, |t| t.keep(HeldTurn { uptime: Some(1_004), ..kept(HeldStep::Confirmed) }, bridge)).1.unwrap();
            assert!(bridge.hold_when_idle(std::time::Duration::ZERO));
        };
        // The acknowledgement comes after the printer opened: no installer, and the turn stays for its word.
        let late = crate::bridge::BridgeState::default();
        yes(&late);
        assert_eq!(acknowledge_at(&path, &late, "T1", T0, Some(1_000 + YES_OPEN_SECS)), Err("the_yes_ran_out".into()));
        assert_eq!(read_turn(&path).held.unwrap().step, HeldStep::Confirmed);
        assert!(!late.held(), "the till sells again");
        // In time: the install begins, on disk, and nothing opens the printer under it.
        let in_time = crate::bridge::BridgeState::default();
        yes(&in_time);
        assert_eq!(acknowledge_at(&path, &in_time, "T1", T0, Some(1_000 + YES_OPEN_SECS - 1)), Ok(()));
        assert_eq!(read_turn(&path).held.unwrap().step, HeldStep::Installing);
        assert!(in_time.install_begins(Some(1_000_000)) && in_time.held(), "nothing opens the printer under an install");
        assert!(acknowledge_at(&path, &in_time, "another", T0, Some(1_001)).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_turn_let_go_has_its_word_said_at_once() {
        let in_hand = InHand::take();
        take_say_now();
        drop(in_hand);
        assert!(take_say_now());
        assert!(!TURN_IN_HAND.load(Ordering::SeqCst));
    }

    // ── Section 6: one rule, at the start and on `own_turn` ─────────────────────────────────────

    #[test]
    fn the_start_rule_every_row_by_the_version_that_runs() {
        use Next::{Nothing, Say, WayBack};
        let (t, v, x) = ("T1", "1.2.3", "1.2.2");
        let row = |h: HeldTurn, running: &str, refused: &str, gone: bool| h.next(running, refused, |_| gone);
        // `confirmed`: at once, whatever the installer (none was reached).
        assert_eq!(row(held(HeldStep::Confirmed), v, "", false), Say(TurnWord::started(t, v)));
        assert_eq!(row(held(HeldStep::Confirmed), x, "", false), Say(TurnWord::give_back(t)));
        // `installing`: only once it knows no installer of the turn runs or can still start.
        assert_eq!(row(held(HeldStep::Installing), v, "", false), Nothing);
        assert_eq!(row(held(HeldStep::Installing), x, "", false), Nothing);
        assert_eq!(row(held(HeldStep::Installing), v, "", true), Say(TurnWord::started(t, v)));
        assert_eq!(row(held(HeldStep::Installing), x, "", true), Say(TurnWord::give_back(t)), "row 42: it never ran here");
        assert_eq!(row(held(HeldStep::Installing), x, v, true), Say(TurnWord::went_back(t, v, x, "rolled_back")), "it ran, and went back by itself");
        // `started`: the check, then the verdict; another version: `back` once the way back's installer ended.
        assert_eq!(row(held(HeldStep::Started), v, "", true), Nothing, "before its check");
        assert_eq!(row(HeldTurn { ui: true, ..held(HeldStep::Started) }, v, "", false), Say(TurnWord::passed(t, v, false)));
        assert_eq!(row(held(HeldStep::Started), x, v, false), Nothing);
        assert_eq!(row(held(HeldStep::Started), x, v, true), Say(TurnWord::went_back(t, v, x, "rolled_back")));
        // `failed`: its way back when the till is free; another version: `started` once known.
        assert_eq!(row(held(HeldStep::Failed), v, "", false), WayBack);
        assert_eq!(row(held(HeldStep::Failed), x, "", false), Nothing);
        assert_eq!(row(held(HeldStep::Failed), x, "", true), Say(TurnWord::started_back(t, x)));
        // `going_back`: first the earlier installer, then the second question again; another: `started`.
        assert_eq!(row(held(HeldStep::GoingBack), v, "", false), Nothing);
        assert_eq!(row(held(HeldStep::GoingBack), v, "", true), WayBack);
        assert_eq!(row(held(HeldStep::GoingBack), x, "", false), Nothing);
        assert_eq!(row(held(HeldStep::GoingBack), x, "", true), Say(TurnWord::started_back(t, x)));
        // `legacy: true`: `give_back`, once no installer of that version runs.
        let legacy = HeldTurn::own_turn(t, v, HeldStep::Installing, true, None, T0);
        assert_eq!(row(legacy.clone(), x, "", false), Nothing);
        assert_eq!(row(legacy, x, "", true), Say(TurnWord::give_back(t)));
        // A turn told by `own_turn` follows the same rule, and the same words.
        let told = HeldTurn::own_turn(t, v, HeldStep::Installing, false, None, T0);
        assert_eq!(row(told.clone(), v, "", false), Nothing);
        assert_eq!(row(told, v, "", true), Say(TurnWord::started(t, v)));
    }

    #[test]
    fn a_kept_turn_the_hub_ended_says_its_word_once_known_and_never_goes_back_under_it() {
        use Next::{Nothing, Say};
        let (t, v, x) = ("T1", "1.2.3", "1.2.2");
        let ended = |step| HeldTurn { hub_ended: true, ..held(step) };
        assert_eq!(ended(HeldStep::Confirmed).next(x, "", |_| false), Say(TurnWord::give_back(t)), "at a kept `confirmed`: at once");
        assert_eq!(ended(HeldStep::Installing).next(x, "", |_| false), Nothing);
        assert_eq!(ended(HeldStep::Installing).next(x, "", |_| true), Say(TurnWord::give_back(t)));
        assert_eq!(ended(HeldStep::Installing).next(v, "", |_| true), Say(TurnWord::started(t, v)));
        // Never a way back under an ended turn: its word instead.
        assert_eq!(ended(HeldStep::GoingBack).next(v, "", |_| false), Nothing);
        assert_eq!(ended(HeldStep::GoingBack).next(v, "", |_| true), Say(TurnWord::started(t, v)));
        assert_eq!(ended(HeldStep::Failed).next(v, "", |_| true), Say(TurnWord::started(t, v)));
        // A shell that lost its disk state: `started` when it runs the turn's version, `give_back`
        // when another, only once it knows.
        let lost = HeldTurn::ended_unknown(t, v, T0);
        assert_eq!(lost.next(v, "", |_| false), Nothing);
        assert_eq!(lost.next(v, "", |_| true), Say(TurnWord::started(t, v)));
        assert_eq!(lost.next(x, "", |_| true), Say(TurnWord::give_back(t)));
        // Its `started` is its last word: acknowledged `acted: false`, the turn is dropped.
        let mut s = TurnState { held: Some(lost), ..Default::default() };
        let _ = s.decide(v, "", |_| true, T0);
        let w = s.word_to_say().unwrap();
        assert_eq!(s.heard(&w, &WordAck { step: WordStep::Started, turn: t.into(), ack: true, acted: false }), Heard::Done);
    }

    /// Processes as scripted.
    struct Procs1 {
        running: Vec<(u32, String)>,
        children: bool,
        /// `Procs::uptime`.
        boot: Option<i64>,
        from: Result<bool, String>,
        looked_from: RefCell<Vec<(Vec<String>, Vec<String>)>>,
    }

    impl Default for Procs1 {
        fn default() -> Self {
            Self { running: Vec::new(), children: false, boot: None, from: Ok(false), looked_from: RefCell::default() }
        }
    }

    impl Procs for Procs1 {
        fn start_of(&self, pid: u32) -> Result<Option<String>, String> {
            if pid == 666 {
                return Err("denied".into());
            }
            Ok(self.running.iter().find(|(p, _)| *p == pid).map(|(_, s)| s.clone()))
        }
        fn children_run(&self, _: &InstallerRun) -> Result<bool, String> {
            Ok(self.children)
        }
        fn uptime(&self) -> Option<i64> {
            self.boot
        }
        fn runs_from(&self, paths: &[String], suffixes: &[String]) -> Result<bool, String> {
            self.looked_from.borrow_mut().push((paths.to_vec(), suffixes.to_vec()));
            self.from.clone()
        }
    }

    #[test]
    fn no_installer_runs_by_its_kept_process_by_a_boot_or_by_its_paths() {
        let run = InstallerRun { pid: 42, start: "100".into() };
        let with_run = HeldTurn { installers: vec![run.clone()], ..held(HeldStep::Installing) };
        let p = |running: Vec<(u32, String)>, children: bool| Procs1 { running, children, from: Ok(true), ..Default::default() };
        // Its kept process: by id AND start time (an id alone may be reused), and the processes it started.
        assert!(!no_installer_runs(&with_run, &p(vec![(42, "100".into())], false), None, &[]), "it runs");
        assert!(no_installer_runs(&with_run, &p(vec![], false), None, &[]), "gone");
        assert!(no_installer_runs(&with_run, &p(vec![(42, "999".into())], false), None, &[]), "its id is another process's now");
        assert!(!no_installer_runs(&with_run, &p(vec![], true), None, &[]), "a process it started still runs");
        let denied = HeldTurn { installers: vec![InstallerRun { pid: 666, start: "1".into() }], ..held(HeldStep::Installing) };
        assert!(!no_installer_runs(&denied, &p(vec![], false), None, &[]), "cannot tell: not known");
        let unread = HeldTurn { installers: vec![InstallerRun { pid: 42, start: String::new() }], ..held(HeldStep::Installing) };
        assert!(!no_installer_runs(&unread, &p(vec![(42, "100".into())], false), None, &[]), "its start never read: an id that runs is not known ended");
        assert!(no_installer_runs(&unread, &p(vec![], false), None, &[]));
        // Before the id was kept: a boot since the acknowledgement was kept (an uptime below the kept one)…
        let window = HeldTurn { installer_paths: vec!["C:\\k\\candidate_1.2.3_x64-setup.exe".into()], uptime: Some(5_000), ..held(HeldStep::Installing) };
        let booted = Procs1 { boot: Some(10), from: Ok(true), ..Default::default() };
        assert!(no_installer_runs(&window, &booted, None, &[]));
        let not_booted = Procs1 { boot: Some(9_000), from: Ok(true), ..Default::default() };
        assert!(!no_installer_runs(&window, &not_booted, None, &[]), "a process from its path runs");
        // …or no process from the installer's path nor the app's uninstaller.
        let none = Procs1 { boot: Some(9_000), from: Ok(false), ..Default::default() };
        assert!(no_installer_runs(&window, &none, Some("C:\\app\\uninstall.exe"), &[]));
        assert_eq!(none.looked_from.borrow()[0].0, ["C:\\k\\candidate_1.2.3_x64-setup.exe", "C:\\app\\uninstall.exe"]);
        let blind = Procs1 { boot: Some(9_000), from: Err("cannot read".into()), ..Default::default() };
        assert!(!no_installer_runs(&window, &blind, None, &[]), "cannot read the paths: not known");
        // A turn the hub told: the version's installer by name, wherever it lies.
        let told = HeldTurn { uptime: Some(5_000), ..HeldTurn::ended_unknown("T1", "1.2.3", T0 - 10) };
        let sfx = vec!["_1.2.3_x64-setup.exe".to_string()];
        assert!(!no_installer_runs(&told, &not_booted, Some("u"), &sfx), "a process of that name runs");
        assert_eq!(not_booted.looked_from.borrow().last().cloned(), Some((vec!["u".to_string()], sfx.clone())));
        // ⚠ A process it cannot read falls back to the boot rule (#1418 mend 1, ruling 6).
        let denied_booted = Procs1 { boot: Some(10), ..Default::default() };
        assert!(!no_installer_runs(&HeldTurn { uptime: Some(5_000), ..denied.clone() }, &p(vec![], false), None, &[]), "not booted: not known");
        assert!(no_installer_runs(&HeldTurn { uptime: Some(5_000), ..denied }, &denied_booted, None, &[]), "booted since: none of it runs");
    }

    /// #1418 mend 1, ruling 4: a turn learned from the hub (`own_turn`, `turn_ended`) may use the boot
    /// rule too: a boot after it was kept proves no installer of it runs, on every OS (where the
    /// processes' paths are not read, `runs_from` is `Err`, the boot alone decides).
    #[test]
    fn a_told_turn_is_proven_ended_by_a_boot_since_on_every_os() {
        let blind = |uptime| Procs1 { boot: Some(uptime), from: Err("process paths are not read here".into()), ..Default::default() };
        let sfx = vec!["_1.2.3_aarch64.app.tar.gz".to_string()];
        for told in [
            HeldTurn { uptime: Some(5_000), ..HeldTurn::ended_unknown("T1", "1.2.3", T0) },
            HeldTurn { uptime: Some(5_000), ..HeldTurn::own_turn("T1", "1.2.3", HeldStep::Installing, false, None, T0) },
        ] {
            assert!(!no_installer_runs(&told, &blind(5_030), None, &sfx), "the same boot: not known");
            assert!(no_installer_runs(&told, &blind(40), None, &sfx), "a boot since it was kept");
            // Its word follows, on the table's row.
            assert_eq!(told.next("1.2.2", "", |h| no_installer_runs(h, &blind(40), None, &sfx)), Next::Say(TurnWord::give_back("T1")));
        }
    }

    /// #1418 mend 2, ruling 2: a boot since is read by the uptime kept at the stamp, never by the wall
    /// clock. A clock stepped an hour forward (or back) while the uptime grows is no boot; only an
    /// uptime below the kept one is.
    #[test]
    fn a_clock_step_is_no_boot_only_a_lower_uptime_is() {
        // Stamped with the machine up 5000 s; a minute on, the wall clock stepped an hour forward, so
        // the wall says 3660 s since the stamp while the uptime grew by 60 s. No boot.
        let h = HeldTurn { uptime: Some(5_000), since: now_unix() - 3_660, ..held(HeldStep::Installing) };
        let stepped = Procs1 { boot: Some(5_060), from: Ok(true), ..Default::default() };
        assert!(!booted_since(&h, 5_060));
        assert!(!no_installer_runs(&h, &stepped, None, &[]), "the clock moved, the machine did not boot: its installer may run");
        assert_eq!(h.next("1.2.2", "", |x| no_installer_runs(x, &stepped, None, &[])), Next::Nothing, "nothing said");
        // The same uptime, read again: no boot either.
        assert!(!booted_since(&h, 5_000));
        // A reboot: the uptime starts again below the kept one, whatever the clock says.
        let rebooted = Procs1 { boot: Some(90), from: Ok(true), ..Default::default() };
        assert!(booted_since(&h, 90) && no_installer_runs(&h, &rebooted, None, &[]));
        // No uptime kept (not read at the stamp): no boot proven.
        assert!(!booted_since(&held(HeldStep::Installing), 0));
        // Kept on disk with the turn, and a file without it still loads.
        let back: HeldTurn = serde_json::from_value(serde_json::json!(h)).unwrap();
        assert_eq!(back.uptime, Some(5_000));
        let before: HeldTurn = serde_json::from_value(serde_json::json!({ "turn": "T1", "version": "1.2.3", "step": "installing", "since": T0, "boot": T0 - 60 })).unwrap();
        assert_eq!(before.uptime, None, "mend 1's wall-clock boot is not read");
    }

    /// #1418 mend 1, ruling 5: a told turn at `failed` or `going_back` (a shell that lost its disk
    /// state) also looks for its way back's installer, the kept `last-good_<X>…`.
    #[test]
    fn a_told_way_back_also_looks_for_the_installer_of_the_version_it_goes_back_to() {
        let tail = Some("_x64-setup.exe");
        for step in [HeldStep::Failed, HeldStep::GoingBack] {
            let told = HeldTurn::own_turn("T1", "1.2.3", step, false, Some("1.2.2".into()), T0);
            let sfx = installer_suffixes(&told, tail);
            assert_eq!(sfx, ["_1.2.3_x64-setup.exe", "_1.2.2_x64-setup.exe"], "{step:?}");
            assert!("last-good_1.2.2_x64-setup.exe".ends_with(&sfx[1]));
            // Its way back's installer runs: not known ended, nothing said.
            let runs_x = Procs1 { from: Ok(true), ..Default::default() };
            assert!(!no_installer_runs(&told, &runs_x, None, &sfx));
            assert_eq!(runs_x.looked_from.borrow()[0].1, sfx);
            assert_eq!(told.next("1.2.2", "", |h| no_installer_runs(h, &runs_x, None, &sfx)), Next::Nothing);
        }
        // At another step, its own version's only; no tail (no installer on this platform), none.
        let installing = HeldTurn::own_turn("T1", "1.2.3", HeldStep::Installing, false, Some("1.2.2".into()), T0);
        assert_eq!(installer_suffixes(&installing, tail), ["_1.2.3_x64-setup.exe"]);
        assert!(installer_suffixes(&installing, None).is_empty());
    }

    // ── Section 3: the way back's second question ───────────────────────────────────────────────

    #[test]
    fn the_way_back_asks_its_second_question_and_keeps_going_back_before_it_goes() {
        let failed = HeldTurn { back_to: Some("1.2.2".into()), ..HeldTurn::own_turn("T1", "1.2.3", HeldStep::Failed, false, Some("1.2.2".into()), T0) };
        let t = till();
        *t.held.borrow_mut() = Some(failed.clone());
        let h = t.with_hub(hub(no("turn_held", 60), yes(), Some(true)));
        assert_eq!(take_way_back(&h, &t, &failed, "1.2.2"), WayBack::Gone);
        let q = &h.questions.borrow()[0];
        assert_eq!((q.step, q.turn.as_deref(), q.version.as_str()), ("confirm", Some("T1"), "1.2.3"), "the same second question, never the first");
        assert!(t.at("notice") < t.at("confirmed") && t.at("confirmed") < t.at("going_back T1") && t.at("going_back T1") < t.at("held") && t.at("held") < t.at("way back T1 1.2.2"));
        assert!(h.words.borrow().is_empty(), "a way back says no `installing`");
        // A `no` ends nothing: asked again when the till is next free, not before `retryAfterSec`.
        let t = till();
        *t.held.borrow_mut() = Some(failed.clone());
        assert_eq!(take_way_back(&hub(yes(), no("sells", 60), Some(true)), &t, &failed, "1.2.2"), WayBack::Later);
        assert!(t.did("later 60") && !t.did("held") && t.bridge.command_runs() && t.step() == Some(HeldStep::Failed));
        // No answer, `busy` 0: the second question again at once, nothing refused meanwhile.
        let t = till();
        *t.held.borrow_mut() = Some(failed.clone());
        let h = scripted(vec![yes()], vec![Err("x".into()), no("busy", 0), yes()], Some(true));
        assert_eq!(take_way_back(&h, &t, &failed, "1.2.2"), WayBack::Gone);
        assert_eq!((h.count("confirm"), h.count("ask")), (3, 0));
        assert!(!t.bridge.command_runs(), "refused from the yes");
        // `turn_ended`, `stale`: never gone back under it.
        for ended in [Ok(TurnAnswer::TurnEnded { turn: "T1".into(), version: "1.2.3".into(), retry_after_secs: 10 }), no("stale", 60)] {
            let t = till();
            *t.held.borrow_mut() = Some(failed.clone());
            assert_eq!(take_way_back(&hub(yes(), ended.clone(), Some(true)), &t, &failed, "1.2.2"), WayBack::Ended, "{ended:?}");
            assert!(t.did("hub ended T1") && !t.did("way back T1 1.2.2"));
            let mut s = TurnState { held: t.held(), ..Default::default() };
            assert_eq!(s.decide("1.2.3", "", |_| true, T0), Next::Say(TurnWord::started("T1", "1.2.3")));
        }
        // *Not now*: not asked, and not again before `retryAfterSec`'s default (#1418 mend 1, ruling 2).
        let mut t2 = till();
        t2.go = false;
        let h = hub(yes(), yes(), Some(true));
        assert_eq!(take_way_back(&h, &t2, &failed, "1.2.2"), WayBack::NotNow);
        assert_eq!(h.count("confirm"), 0);
        assert!(t2.did(&format!("later {ASK_AGAIN_SECS}")), "Not now sets way_back_after");
        // At `going_back` (asked again after a restart): no notice.
        let t = till();
        let going = HeldTurn { step: HeldStep::GoingBack, ..failed };
        assert_eq!(take_way_back(&hub(yes(), yes(), Some(true)), &t, &going, "1.2.2"), WayBack::Gone);
        assert!(!t.did("notice"));
    }

    fn ended_t1() -> Result<TurnAnswer, String> {
        Ok(TurnAnswer::TurnEnded { turn: "T1".into(), version: "1.2.3".into(), retry_after_secs: 10 })
    }

    fn own_t1(step: HeldStep) -> Result<TurnAnswer, String> {
        Ok(TurnAnswer::OwnTurn { turn: "T1".into(), version: "1.2.3".into(), step, legacy: false, back_to: Some("1.2.2".into()) })
    }

    /// #1418 mend 2, ruling 1: a way back that cannot be made (row 44) NEVER asks its second question:
    /// at `failed` (before any yes) no notice either, at `going_back` (after it) no repeat. The FIRST
    /// question, asked with the version it runs (never a yes), learns the turn's state, slowly.
    #[test]
    fn a_way_back_that_cannot_run_never_asks_its_second_question_and_learns_from_the_first() {
        let failed = HeldTurn::own_turn("T1", "1.2.3", HeldStep::Failed, false, Some("1.2.2".into()), T0);
        let going = HeldTurn { step: HeldStep::GoingBack, ..failed.clone() };
        let cannot = |h: &HeldTurn| {
            let mut t = till();
            t.way_back_valid = false;
            *t.held.borrow_mut() = Some(h.clone());
            t
        };
        for h in [&failed, &going] {
            // Still held: nothing said, nothing changed, no sale refused for it.
            let t = cannot(h);
            let hub = t.with_hub(scripted(vec![own_t1(h.step)], vec![yes()], Some(true)));
            assert_eq!(take_way_back(&hub, &t, h, "1.2.2"), WayBack::StillHeld, "{:?}", h.step);
            assert_eq!((hub.count("confirm"), hub.count("ask")), (0, 1), "{:?}: the first question only", h.step);
            let q = &hub.questions.borrow()[0];
            assert_eq!((q.version.as_str(), q.runs.as_deref(), q.turn.as_deref()), ("1.2.2", Some("1.2.2"), None), "{:?}: asked with the version it runs: never a yes", h.step);
            assert!(!t.did("notice") && !t.did("going_back T1") && !t.did("way back T1 1.2.2"), "{:?}: {:?}", h.step, t.log.borrow());
            assert!(hub.words.borrow().is_empty() && t.held() == Some(h.clone()));
            // Not yet due: not asked.
            *t.learn.borrow_mut() = false;
            assert_eq!(take_way_back(&hub, &t, h, "1.2.2"), WayBack::NotYet);
            assert_eq!(hub.count("ask"), 1);
            // `turn_ended` naming it, or an answer given past the hub's own-turn and ended-turn checks
            // (`runs_version`, `not_offered`): ended here, its word once no installer runs.
            for ended in [ended_t1(), no(RUNS_VERSION, 60), no("not_offered", 60), Ok(TurnAnswer::NoTurn)] {
                let t = cannot(h);
                assert_eq!(take_way_back(&hub_of(ended.clone()), &t, h, "1.2.2"), WayBack::Ended, "{:?} {ended:?}", h.step);
                assert!(t.did("hub ended T1"));
                let mut s = TurnState { held: t.held(), ..Default::default() };
                assert_eq!(s.decide("1.2.3", "", |_| true, T0), Next::Say(TurnWord::started("T1", "1.2.3")));
            }
            // No answer, a turn of another name, `home_elsewhere`: not known, nothing changed.
            for unknown in [Err("x".to_string()), no("home_elsewhere", 60), Ok(TurnAnswer::OwnTurn { turn: "T9".into(), version: "1.2.4".into(), step: HeldStep::Installing, legacy: false, back_to: None })] {
                let t = cannot(h);
                assert_eq!(take_way_back(&hub_of(unknown.clone()), &t, h, "1.2.2"), WayBack::NotKnown, "{unknown:?}");
                assert!(!t.did("hub ended T1") && t.held() == Some(h.clone()));
            }
        }
    }

    fn hub_of(ask: Result<TurnAnswer, String>) -> Hub {
        hub(ask, yes(), Some(true))
    }

    /// #1418 mend 2, ruling 1: a way back whose yes then cannot run (it did not start, or `going_back`
    /// was not kept) is stuck: its second question is never asked again for that turn, even when the
    /// disk refused the mark; at `failed` the notice waits too (ruling 5).
    #[test]
    fn a_way_back_whose_yes_cannot_act_is_never_asked_again() {
        let failed = HeldTurn::own_turn("T1", "1.2.3", HeldStep::Failed, false, Some("1.2.2".into()), T0);
        // The installer did not start.
        let mut t = till();
        t.go_back_fails = true;
        *t.held.borrow_mut() = Some(failed.clone());
        let hub = t.with_hub(scripted(vec![own_t1(HeldStep::GoingBack)], vec![yes()], Some(true)));
        assert!(matches!(take_way_back(&hub, &t, &failed, "1.2.2"), WayBack::Failed(_)));
        assert!(t.did("stuck T1") && t.held().unwrap().way_back_stuck);
        let going = t.held().unwrap();
        assert_eq!(take_way_back(&hub, &t, &going, "1.2.2"), WayBack::StillHeld);
        assert_eq!((hub.count("confirm"), hub.count("ask")), (1, 1), "one yes, never asked for again");
        // `going_back` not kept: stuck in this process (the disk refused the mark too), the notice
        // not shown again at `failed` (`way_back_after`, ruling 5), and no second question.
        let mut t = till();
        t.saves_steps = false;
        *t.held.borrow_mut() = Some(failed.clone());
        let hub = t.with_hub(scripted(vec![own_t1(HeldStep::GoingBack)], vec![yes()], Some(true)));
        assert!(matches!(take_way_back(&hub, &t, &failed, "1.2.2"), WayBack::NotKept(_)));
        assert!(t.did("stuck T1") && t.did(&format!("later {ASK_AGAIN_SECS}")));
        assert!(!t.held().unwrap().way_back_stuck, "not on disk");
        let notices = t.log.borrow().iter().filter(|e| *e == "notice").count();
        assert_eq!(take_way_back(&hub, &t, &failed, "1.2.2"), WayBack::StillHeld);
        assert_eq!(t.log.borrow().iter().filter(|e| *e == "notice").count(), notices, "no notice again");
        assert_eq!(hub.count("confirm"), 1, "no second question again");
        // Logged once, not at every tick.
        let once = Once::new();
        assert!(once.first("T1") && !once.first("T1") && once.first("T2"));
    }

    /// A hub that keeps the turn by ITS rule (`till-turn-confirm.service.ts`, `till-turn-page.service.ts`):
    /// a way back's yes, said again, moves `lastWordAt`; the ask moves nothing; End is allowed only 15
    /// minutes after `lastWordAt`, and then the ask and the second question answer `turn_ended`.
    struct RuleHub {
        now: std::rc::Rc<std::cell::Cell<i64>>,
        last_word_at: std::cell::Cell<i64>,
        ended: std::cell::Cell<bool>,
        yeses: std::cell::Cell<usize>,
        asks: std::cell::Cell<usize>,
    }

    const END_AFTER_SECS: i64 = 15 * 60;

    impl RuleHub {
        fn end(&self) -> bool {
            if !self.ended.get() && self.now.get() - self.last_word_at.get() >= END_AFTER_SECS {
                self.ended.set(true);
            }
            self.ended.get()
        }
    }

    impl TurnHub for RuleHub {
        fn ask(&self, _: &Question) -> Result<TurnAnswer, String> {
            self.asks.set(self.asks.get() + 1);
            if self.ended.get() {
                return ended_t1();
            }
            own_t1(if self.yeses.get() > 0 { HeldStep::GoingBack } else { HeldStep::Failed })
        }
        fn confirm(&self, _: &Question) -> Result<TurnAnswer, String> {
            if self.ended.get() {
                return ended_t1();
            }
            self.yeses.set(self.yeses.get() + 1);
            self.last_word_at.set(self.now.get());
            yes()
        }
        fn say(&self, word: &TurnWord, _: Duration) -> Result<Option<WordAck>, String> {
            Ok(Some(WordAck { step: word.step, turn: word.turn.clone(), ack: true, acted: false }))
        }
    }

    /// #1418 mend 2, ruling 1, end to end against the hub's own rule: a way back that cannot run (its
    /// installer cannot be made; or its yes had and then not started) lets the admin's End through in
    /// about 15 minutes, learns `turn_ended` from the first question, says its word, and the till is
    /// free again. The shell's tick every 15 s, the admin trying End every minute.
    #[test]
    fn after_end_a_way_back_that_cannot_run_learns_the_end_and_drops_the_turn() {
        for (can, fails) in [(false, false), (true, true)] {
            let now = std::rc::Rc::new(std::cell::Cell::new(T0));
            let hub = RuleHub { now: now.clone(), last_word_at: std::cell::Cell::new(T0), ended: Default::default(), yeses: Default::default(), asks: Default::default() };
            let mut t = till();
            t.way_back_valid = can;
            t.go_back_fails = fails;
            *t.held.borrow_mut() = Some(HeldTurn::own_turn("T1", "1.2.3", HeldStep::Failed, false, Some("1.2.2".into()), T0));
            let mut next_learn = T0;
            let mut ended_at = None;
            let mut dropped_at = None;
            while now.get() < T0 + 3600 && dropped_at.is_none() {
                now.set(now.get() + SAY_AGAIN_SECS as i64);
                if (now.get() - T0) % 60 == 0 && ended_at.is_none() && hub.end() {
                    ended_at = Some(now.get());
                }
                // `main.rs#way_back_tick`, then the reporter.
                let mut s = TurnState { held: t.held(), ..Default::default() };
                let next = s.decide("1.2.3", "", |_| true, now.get());
                *t.held.borrow_mut() = s.held.clone();
                let h = t.held().unwrap();
                if next == Next::WayBack && h.way_back_after.is_none_or(|at| now.get() >= at) {
                    *t.learn.borrow_mut() = now.get() >= next_learn;
                    if *t.learn.borrow() {
                        next_learn = now.get() + LEARN_SECS as i64;
                    }
                    take_way_back(&hub, &t, &h, "1.2.2");
                }
                let mut s = TurnState { held: t.held(), ..Default::default() };
                if let Next::Say(w) = s.decide("1.2.3", "", |_| true, now.get()) {
                    let ack = hub.say(&w, Duration::from_secs(1)).unwrap().unwrap();
                    if s.heard(&w, &ack) == Heard::Done {
                        dropped_at = Some(now.get());
                    }
                }
                *t.held.borrow_mut() = s.held.clone();
            }
            let ended_at = ended_at.unwrap_or_else(|| panic!("can {can}: End never allowed ({} yeses)", hub.yeses.get()));
            assert!(ended_at <= T0 + END_AFTER_SECS + 120, "can {can}: End allowed at +{}s", ended_at - T0);
            assert_eq!(hub.yeses.get(), usize::from(can), "can {can}: at most the one yes");
            let dropped_at = dropped_at.unwrap_or_else(|| panic!("can {can}: the turn never dropped"));
            assert!(dropped_at <= ended_at + LEARN_SECS as i64 + 30, "can {can}: dropped at +{}s after End", dropped_at - ended_at);
            assert!(t.held().is_none() && hub.asks.get() <= 20, "can {can}: {} asks", hub.asks.get());
        }
    }

    /// #1418 mend 1, ruling 1: fail closed on the disk. No installer starts unless the step it rests on
    /// is on disk; a yes not kept is a yes not heard.
    #[test]
    fn a_step_not_on_disk_starts_no_installer() {
        // `confirmed` not kept: nothing said, nothing refused, the first question again after 10 s.
        let mut t = till();
        t.saves_yes = false;
        let h = t.with_hub(scripted(vec![yes(), no("turn_held", 60)], vec![yes()], Some(true)));
        assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: "turn_held".into(), retry_after_secs: 60 }));
        assert!(h.words.borrow().is_empty() && !t.did("held") && !t.did("installer T1"), "{:?}", t.log.borrow());
        assert!(t.at("not kept Confirmed T1") < t.at(&format!("pause {NO_ANSWER_ASK_SECS}")));
        assert!(t.bridge.command_runs() && t.held().is_none());
        // `installing` acknowledged and not kept: no installer, nothing more said, still refused; the
        // kept `confirmed` gives the turn back at the reporter's next tick.
        let mut t = till();
        t.saves_steps = false;
        let h = t.with_hub(hub(yes(), yes(), Some(true)));
        assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: TURN_NOT_KEPT.into(), retry_after_secs: SAY_AGAIN_SECS }));
        assert!(t.did("not kept installing T1") && !t.did("installer T1"));
        assert_eq!(h.words.borrow().as_slice(), [TurnWord::installing("T1", "1.2.3")]);
        assert!(!t.bridge.command_runs(), "still refusing");
        assert_eq!(t.step(), Some(HeldStep::Confirmed));
        let mut s = TurnState { held: t.held(), ..Default::default() };
        assert!(s.refuses());
        assert_eq!(s.decide("1.2.2", "", |_| false, T0), Next::Say(TurnWord::give_back("T1")));
        assert!(!s.refuses(), "#1540: its word decided, the printer opens before the hub hears it");
        // The way back's `going_back` not kept: no way back, and the hub's refusal holds.
        let failed = HeldTurn::own_turn("T1", "1.2.3", HeldStep::Failed, false, Some("1.2.2".into()), T0);
        let mut t = till();
        t.saves_steps = false;
        *t.held.borrow_mut() = Some(failed.clone());
        assert_eq!(take_way_back(&hub(yes(), yes(), Some(true)), &t, &failed, "1.2.2"), WayBack::NotKept(TURN_NOT_KEPT.into()));
        assert!(!t.did("way back T1 1.2.2") && !t.did("held") && t.did("stuck T1"));
        // The disk itself: a write that fails says so, and nothing reads as kept.
        let gone = std::env::temp_dir().join(format!("lgr-b56-nodir-{}-{}", std::process::id(), now_unix())).join("turn-state.json");
        let (_, saved) = change_turn_at(&gone, |s| s.held = Some(held(HeldStep::Confirmed)));
        assert!(saved.is_err(), "{saved:?}");
        assert!(read_turn(&gone).held.is_none());
    }

    /// #1418 mend 1, ruling 1: a `confirmed` with an installer kept on it is read as `installing`: no
    /// `give_back` while that installer runs.
    #[test]
    fn a_confirmed_turn_with_a_kept_installer_says_nothing_while_it_runs() {
        let run = InstallerRun { pid: 42, start: "100".into() };
        let with_run = HeldTurn { installers: vec![run], ..held(HeldStep::Confirmed) };
        let runs = Procs1 { running: vec![(42, "100".into())], ..Default::default() };
        let look = |h: &HeldTurn| no_installer_runs(h, &runs, None, &[]);
        assert_eq!(with_run.next("1.2.2", "", look), Next::Nothing, "its installer runs: no give_back");
        assert_eq!(with_run.next("1.2.3", "", look), Next::Nothing, "nor started");
        let mut s = TurnState { held: Some(with_run.clone()), ..Default::default() };
        assert_eq!(s.decide("1.2.2", "", look, T0), Next::Nothing);
        assert!(s.refuses() && s.word_to_say().is_none());
        // Ended: the table's word.
        let ended = Procs1::default();
        assert_eq!(with_run.next("1.2.2", "", |h| no_installer_runs(h, &ended, None, &[])), Next::Say(TurnWord::give_back("T1")));
        // Its file only (spawned, or the start guard's, before its id was kept): the same.
        let with_path = HeldTurn { installer_paths: vec!["C:\\k\\candidate_1.2.3_x64-setup.exe".into()], ..held(HeldStep::Confirmed) };
        assert_eq!(with_path.next("1.2.2", "", |_| false), Next::Nothing);
        assert_eq!(with_path.next("1.2.2", "", |_| true), Next::Say(TurnWord::give_back("T1")));
        // None kept: at once, as before.
        assert_eq!(held(HeldStep::Confirmed).next("1.2.2", "", |_| false), Next::Say(TurnWord::give_back("T1")));
    }

    /// #1418 mend 1, ruling 3: after a yes in this go, a 404 to the first question asked again is no
    /// answer (as at the second question), never "no turn, install as built".
    #[test]
    fn after_a_yes_a_404_to_the_first_question_is_no_answer() {
        let t = till();
        let h = t.with_hub(scripted(vec![yes(), Ok(TurnAnswer::NoTurn), no("turn_held", 60)], vec![Err("x".into())], Some(true)));
        assert_eq!(take_turn(&h, &t, "1.2.3"), Ok(TurnOutcome::Waits { reason: "turn_held".into(), retry_after_secs: 60 }));
        assert_eq!(h.count("ask"), 3, "the 404 is asked again");
        assert!(t.did(&format!("pause {NO_ANSWER_ASK_SECS}")) && t.bridge.command_runs(), "commands carried meanwhile (#1540): {:?}", t.log.borrow());
        assert!(h.words.borrow().is_empty() && !t.did("installer T1"));
        // Before any yes, a 404 is the hub from before the turn: as built.
        assert_eq!(take_turn(&hub(Ok(TurnAnswer::NoTurn), yes(), Some(true)), &till(), "1.2.3"), Ok(TurnOutcome::NoTurn));
    }

    // ── Sections 7 and 8, and what round 1 built ────────────────────────────────────────────────

    #[test]
    fn the_page_is_told_until_when_a_fiscal_command_keeps_the_till_in_use() {
        assert_eq!((busy_left(0), busy_left(599), busy_left(600)), (Some(600), Some(1), None));
        // Told when it begins and ends, and when it moved a minute; not at each command of a receipt.
        assert!(busy_moved(None, Some(T0)) && busy_moved(Some(T0), None) && busy_moved(Some(T0), Some(T0 + 60)));
        assert!(!busy_moved(None, None) && !busy_moved(Some(T0), Some(T0 + 59)));
    }

    #[test]
    fn waits_for_its_turn_is_neither_a_deferral_nor_a_failure() {
        let p = Pending::default();
        p.waits("1.2.3", Origin::Auto, T0, 60);
        let r = p.request().unwrap();
        assert_eq!((r.failures, r.last_error.as_deref(), p.deferrals.count()), (0, None, 0));
        let step = |now, kept| request_step(&r, now, RUNNING, TillState::Idle, false, true, kept);
        assert_eq!(step(T0 + 59, false), RequestStep::Wait);
        assert_eq!(step(T0 + 60, false), RequestStep::Attempt);
        assert_eq!(step(T0 + 60, true), RequestStep::Wait, "a turn kept: no new turn");
        p.ask_now(UpdateBy::Turn);
        assert_eq!(request_step(&p.request().unwrap(), T0 + 1, RUNNING, TillState::Idle, false, true, false), RequestStep::Attempt);
    }

    #[test]
    fn every_word_names_its_turn_and_the_words_of_an_install_their_version() {
        let (t, v, x) = ("T1", "1.2.3", "1.2.2");
        let words = [
            TurnWord::installing(t, v),
            TurnWord::started(t, v),
            TurnWord::started_back(t, x),
            TurnWord::passed(t, v, false),
            TurnWord::went_back(t, v, x, "rolled_back"),
            TurnWord::give_back(t),
        ];
        for w in &words {
            let j = serde_json::json!(w);
            assert_eq!(j["turn"], "T1", "{w:?}");
            if w.step == WordStep::GiveBack {
                assert!(j.get("version").is_none());
            } else {
                assert!(j["version"].is_string(), "{w:?}");
            }
        }
        let back = serde_json::json!(words[4]);
        assert_eq!((back["step"].as_str(), back["verdict"].as_str(), back["version"].as_str(), back["backTo"].as_str()), (Some("verdict"), Some("back"), Some(v), Some(x)));
        assert!(back["reason"].as_str().is_some_and(|r| r.len() <= 64));
    }

    #[test]
    fn a_crash_loop_says_back_and_nothing_more() {
        // The new version crash-looped before it said `started` (the hub's turn at `installing`), the
        // start guard went back (`refused`) and kept its installer's process: `back`, once that ended.
        let guard_run = InstallerRun { pid: 7, start: "s".into() };
        let h = HeldTurn { installers: vec![guard_run], ..held(HeldStep::Installing) };
        let mut s = TurnState { held: Some(h), ..Default::default() };
        assert_eq!(s.decide("1.2.2", "1.2.3", |_| false, T0), Next::Nothing, "its installer may still run");
        assert_eq!(s.decide("1.2.2", "1.2.3", |_| true, T0), Next::Say(TurnWord::went_back("T1", "1.2.3", "1.2.2", "rolled_back")));
        let w = s.word_to_say().unwrap();
        assert_eq!(s.heard(&w, &WordAck { step: WordStep::Verdict, turn: "T1".into(), ack: true, acted: true }), Heard::Done, "`back` ends the turn");
        // It said `started` first: `back` from `started`, at the start of the version gone back to.
        let mut s = TurnState { held: Some(held(HeldStep::Started)), ..Default::default() };
        assert_eq!(s.decide("1.2.2", "1.2.3", |_| true, T0), Next::Say(TurnWord::went_back("T1", "1.2.3", "1.2.2", "rolled_back")));
        // The same version starting again in its crash loop says nothing.
        let mut s = TurnState { held: Some(held(HeldStep::Started)), ..Default::default() };
        assert_eq!(s.decide("1.2.3", "", |_| true, T0), Next::Nothing);
    }

    /// #1724: what the hub's `lateNotMade` rests on. ⚠ A number says the order only while the disk takes it: the hub
    /// takes an equal one, and a lower one made after its yes by the till's clock, for a word of that yes.
    #[test]
    fn the_report_counter_repeats_on_a_disk_that_takes_nothing_and_begins_again_without_its_file() {
        let dir = std::env::temp_dir().join(format!("lgr-1724-seq-{}-{}", std::process::id(), now_unix()));
        assert_eq!((next_seq_at(&dir), next_seq_at(&dir)), (1, 1), "nothing kept: the question and the word are numbered the same");
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!((next_seq_at(&dir), next_seq_at(&dir)), (1, 2));
        std::fs::write(turn_path(&dir), "{").unwrap();
        assert_eq!(next_seq_at(&dir), 1, "unreadable: it begins again");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_report_counter_and_the_kept_turn_outlive_the_process() {
        let dir = std::env::temp_dir().join(format!("lgr-b56-seq-{}-{}", std::process::id(), now_unix()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(next_seq_at(&dir), 1);
        assert_eq!(next_seq_at(&dir), 2);
        assert_eq!(read_turn(&turn_path(&dir)).seq, 2);
        let n = change_turn_at(&turn_path(&dir), |t| {
            t.held = Some(HeldTurn { installers: vec![InstallerRun { pid: 9, start: "x".into() }], ..held(HeldStep::Installing) });
            t.next_seq()
        });
        // A change that changes nothing is saved by definition.
        assert_eq!(change_turn_at(&turn_path(&dir), |t| t.held.is_some()), (true, Ok(())));
        assert_eq!(n, (3, Ok(())), "saved: flushed, renamed and read back");
        let again = read_turn(&turn_path(&dir));
        assert_eq!(again.seq, 3);
        assert_eq!(again.held.as_ref().map(|h| (h.step, h.installers.len())), Some((HeldStep::Installing, 1)));
        assert!(again.refuses(), "restored at the start, before a bridge opens");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn every_report_carries_its_number_the_window_the_word_and_the_wait() {
        let mut body = serde_json::json!({ "appVersion": "1.2.2" });
        ReportExtras { seq: 7, ..Default::default() }.apply(&mut body);
        assert_eq!((body["seq"].as_u64(), body["updateWait"].is_null()), (Some(7), true));
        assert!(body.get("turn").is_none() && body.get("window").is_none());
        let extras = ReportExtras {
            seq: 8,
            window: Some(WindowWord { open: false, since: "2026-12-20T10:00:00Z".into() }),
            turn: Some(TurnWord::give_back("T1")),
            update_wait: Some(UpdateWait { version: "1.2.3".into(), since: "2026-12-19T10:00:00Z".into(), busy_secs: Some(420), start_install: true }),
            check: None,
            ..Default::default()
        };
        extras.apply(&mut body);
        assert_eq!(body["window"], serde_json::json!({ "open": false, "since": "2026-12-20T10:00:00Z" }));
        assert_eq!(body["turn"], serde_json::json!({ "step": "give_back", "turn": "T1" }));
        assert_eq!(body["updateWait"]["since"], "2026-12-19T10:00:00Z");
        assert_eq!(body["updateWait"]["busySecs"], 420);
        assert_eq!(body["updateWait"]["startInstall"], true);
    }

    #[test]
    fn a_fetched_version_says_since_when_it_waits() {
        let mut s = TurnState::default();
        s.waiting("1.2.3", "A");
        s.waiting("1.2.3", "B");
        assert_eq!(s.wait_now(Some("1.2.3")), Some(UpdateWait { version: "1.2.3".into(), since: "A".into(), busy_secs: None, start_install: false }));
        assert_eq!(s.wait_now(None), None, "no promise: nothing waits");
        s.waiting("1.2.4", "C");
        assert_eq!(s.wait.as_ref().map(|w| w.since.as_str()), Some("C"), "another version waits from now");
        s.at_start("1.2.4");
        assert_eq!(s.wait, None, "installed: no longer waits");
    }

    #[test]
    fn the_hubs_update_message_starts_the_check_now() {
        // ⚠ The only test that touches `CHECK_NOW`: tests run in parallel.
        let _ = take_check_now();
        crate::presence::update_requested(UpdateBy::Admin);
        assert_eq!(take_check_now(), Some(UpdateBy::Admin));
        assert_eq!(take_check_now(), None, "once");
        check_now(UpdateBy::Admin);
        check_now(UpdateBy::Turn);
        assert_eq!(take_check_now(), Some(UpdateBy::Admin));
        check_now(UpdateBy::Turn);
        assert_eq!(take_check_now(), Some(UpdateBy::Turn));
        check_now(UpdateBy::Turn);
        check_now(UpdateBy::Admin);
        assert_eq!(take_check_now(), Some(UpdateBy::Admin));
    }

    #[test]
    fn desktop_update_by_admin_installs_with_automatic_updates_off_and_by_turn_follows_them() {
        let by = |s: &str| UpdateBy::of_message(&serde_json::from_str(s).unwrap());
        assert_eq!(by(r#"{"type":"desktop:update","by":"turn"}"#), UpdateBy::Turn);
        assert_eq!(by(r#"{"type":"desktop:update","by":"admin"}"#), UpdateBy::Admin);
        assert_eq!(by(r#"{"type":"desktop:update"}"#), UpdateBy::Admin, "a hub from before mend 2: as built (FR-14.22)");
        assert!(checks_now(Some(UpdateBy::Admin)));
        assert_eq!(on_check(Some(UpdateBy::Admin), false), Some(Origin::Button));
        assert_eq!(on_check(Some(UpdateBy::Admin), true), Some(Origin::Button));
        assert!(!checks_now(Some(UpdateBy::Turn)) && !checks_now(None));
        assert_eq!(on_check(Some(UpdateBy::Turn), true), Some(Origin::Auto));
        assert_eq!(on_check(Some(UpdateBy::Turn), false), None);
        assert_eq!(on_check(None, true), Some(Origin::Auto));
        assert_eq!(on_check(None, false), None, "off: the check only");
        let auto_off = |p: &Pending| request_step(&p.request().unwrap(), T0 + 1, RUNNING, TillState::Idle, false, false, false);
        let p = Pending::default();
        p.waits("1.2.3", Origin::Auto, T0, 60);
        p.ask_now(UpdateBy::Turn);
        assert_eq!(auto_off(&p), RequestStep::Withdraw("automatic_updates_off"), "the turn's notice follows the switch");
        let p = Pending::default();
        p.waits("1.2.3", Origin::Auto, T0, 60);
        p.ask_now(UpdateBy::Admin);
        assert_eq!(p.request().unwrap().origin, Origin::Button, "an admin's request makes the promise the person's");
        assert_eq!(auto_off(&p), RequestStep::Attempt, "asked at once, and installed with automatic updates off");
    }

    #[test]
    fn not_now_ends_the_notice_at_once() {
        let n = Notice { shown: Mutex::new(None), not_now: AtomicBool::new(false) };
        assert!(!n.press_not_now(), "no notice up");
        n.show("1.2.3", false);
        assert_eq!(n.shown().map(|n| n.version).as_deref(), Some("1.2.3"));
        assert!(n.press_not_now());
        assert!(!n.wait(NOTICE_SECS));
        assert_eq!(n.shown(), None);
        n.show("1.2.3", false);
        assert!(n.wait(0), "ran out: the install goes on");
    }

    #[test]
    fn the_waits_are_the_pages() {
        assert_eq!((QUESTION_SECS, NO_ANSWER_ASK_SECS, INSTALLING_ACK_SECS, SAY_AGAIN_SECS, ASK_AGAIN_SECS, NOTICE_SECS), (10, 10, 50, 15, 60, 10));
        assert_eq!(TILL_UPDATING, "till_updating");
    }

    /// FR-20.131: a till says with every ask whether it takes the version at its next start, and one that the
    /// cloud sends there waits for it: no question a minute, each with its installer proven again.
    #[test]
    fn a_till_that_installs_at_its_start_says_so_and_waits_for_it() {
        struct Cloud(RefCell<Vec<Question>>);
        impl TurnHub for Cloud {
            fn ask(&self, q: &Question) -> Result<TurnAnswer, String> {
                self.0.borrow_mut().push(q.clone());
                no(if q.start_install == Some(true) { CLOUD_AT_START } else { "stopped" }, 60)
            }
            fn confirm(&self, _: &Question) -> Result<TurnAnswer, String> {
                unreachable!()
            }
            fn say(&self, _: &TurnWord, _: std::time::Duration) -> Result<Option<WordAck>, String> {
                unreachable!()
            }
        }
        let h = Cloud(RefCell::default());
        assert_eq!(take_turn(&h, &till(), "1.3.0"), Ok(TurnOutcome::Waits { reason: CLOUD_AT_START.into(), retry_after_secs: CHECK_INTERVAL_SECS }));
        assert_eq!(take_turn(&h, &till(), "1.2.3"), Ok(TurnOutcome::Waits { reason: "stopped".into(), retry_after_secs: 60 }));
        assert!(h.0.borrow().iter().all(|q| q.at_start == Some(false)), "it is open");
        assert_eq!((waits_as(CLOUD_AT_START), waits_as("turn_held")), (UpdateAction::WaitForStart, UpdateAction::Wait));
    }

    /// FR-20.131: what the Overview says of a fetch that brings a damaged installer twice, until one is sound.
    #[test]
    fn a_damaged_fetch_is_said_with_the_promise_and_counts_as_no_attempt() {
        let p = Pending::default();
        p.promise("1.3.0", Origin::Auto, T0);
        let before = p.request().unwrap();
        p.fetch_said("1.4.0", Some("installer_damaged: x"));
        assert_eq!(p.request().unwrap(), before, "another version's");
        p.fetch_said("1.3.0", Some("installer_damaged: x"));
        assert_eq!(p.request().unwrap(), InstallRequest { last_error: Some("installer_damaged: x".into()), ..before.clone() });
        assert!(!p.request().unwrap().did_not_take(), "a start still takes a sound one");
        p.fetch_said("1.3.0", None);
        assert_eq!(p.request().unwrap(), before);
        // An error that is not the fetch's stays.
        p.failed("1.3.0", "install_did_not_take", T0 + 1);
        p.fetch_said("1.3.0", None);
        assert_eq!(p.request().unwrap().last_error.as_deref(), Some("install_did_not_take"));
    }

    /// The installer of a start runs before the promise is loaded: the next start still counts it.
    #[test]
    fn an_install_at_the_start_that_did_not_take_counts_as_a_failure_of_the_promise() {
        let path = std::env::temp_dir().join(format!("lgr-b58-req-{}.json", std::process::id()));
        save_request(&path, Some(&InstallRequest::new("1.3.0", Origin::Auto, T0)));
        hand_over_request(&path, "1.4.0");
        assert!(!load_request(&path).unwrap().handed_over, "another version's promise");
        hand_over_request(&path, "1.3.0");
        let next = reconcile_at_start(load_request(&path).unwrap(), "1.2.3", T0 + 60).unwrap();
        assert_eq!((next.failures, next.did_not_take()), (1, true));
        let _ = std::fs::remove_file(&path);
    }
}
