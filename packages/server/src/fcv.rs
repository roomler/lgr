//! FR-20, plan step P1-2: the featureCompatibilityVersion routine.
//!
//! mongod keeps, in the data, the release it is compatible with ("7.0"). The binaries of the next
//! release open data of the one before and run it as it is; once the version in the data is raised,
//! nothing older opens it again. So the raise is the one step of an update that a rollback of the
//! server (FR-20.20) cannot take back: after it, the version to go back to would have a database
//! that refuses its own data.
//!
//! Three rules, each with one place:
//! - **never raised while an update could still go back**: [`standing`] reads the update helper's
//!   state, which only root or SYSTEM writes, and never changes it;
//! - **raised once the version that runs is confirmed and settled** ([`pass`]; settled is B46,
//!   FR-20.123: seven days on which it ran after its confirmation, or a person's `update settle`,
//!   `install.rs#WayBack`), by the supervisor: the only
//!   process that holds the administrator's credentials and can tell whether an update is watched.
//!   Confirmed is the helper's word in the state AND five clean minutes of this very start
//!   ([`settled`]): a version nothing watched (a first install put over older data) has only those;
//! - **a bundle whose database would not open this server's data is refused before anything is
//!   switched** ([`judge`], asked by each of the three ways a version is applied in `helper.rs`).
//!
//! A server that supervises no database (the operator's own, `MONGODB_URI`) has none of the three:
//! the routine does not run, its status says [`EXTERNAL`], and a bundle is not judged, because no
//! version's mongod is ever started there.
//!
//! ⚠ Nothing is remembered between two passes: each one decides from what the database and the
//! update state say now. That is what makes a raise safe to repeat, heals a crash between the
//! confirmation and the raise at the next pass, and keeps older data put under the same binaries (a
//! restored disk) from disagreeing with a note of ours. The one file this module writes
//! (`state/compatibility.json`) only says since when the data lags, for the status page: no decision
//! reads it.
//!
//! ⚠ The version is only ever raised to the release of the binaries that run, and only while this
//! version is the one every later update would go back to. A bundle is refused unless its database
//! opens both what the data says now and that release, so a raise that lands while a bundle is
//! judged cannot strand it either.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Result;

use crate::install::{HomeManifest, Root, UpdateState};

/// A pass this often: the version is read, and raised if it is time.
pub const EVERY: Duration = Duration::from_secs(60);
/// Sooner while the database has said nothing yet (it is starting, or was just restarted).
pub const SOON: Duration = Duration::from_secs(5);
/// How long the database has to answer a read. Past it the pass says so and changes nothing.
pub const READ_WITHIN: Duration = Duration::from_secs(10);
/// How long it has to answer a raise. One that ends later is found done by the next pass's read.
pub const RAISE_WITHIN: Duration = Duration::from_secs(120);
/// How long this start must have run cleanly before a raise: the update helper's own measure for
/// confirming a version (the supervisor up that long, and the API serving that long).
pub const CLEAN: Duration = Duration::from_secs(300);

/// The release of mongod this server was written for and proven on: what `runtime.lock.json` pins
/// (the tripwire in `mongod.rs` holds the two together, and is its only reader: the routine itself
/// raises to whatever release the binaries that run say they are).
#[cfg_attr(not(test), allow(dead_code))]
pub const WRITTEN_FOR: Series = Series(7, 0);

/// A release of mongod, and the form its compatibility version takes: "7.0".
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Series(pub u32, pub u32);

impl Series {
    /// Exactly "X.Y": what mongod says of the data, and what a bundle lists.
    pub fn parse(s: &str) -> Option<Self> {
        let mut parts = s.split('.');
        let series = Self(number(parts.next()?)?, number(parts.next()?)?);
        parts.next().is_none().then_some(series)
    }

    /// The release a binary's version belongs to: "7.0.30" is "7.0".
    pub fn of_version(v: &str) -> Option<Self> {
        let mut parts = v.split('.');
        Some(Self(number(parts.next()?)?, number(parts.next()?)?))
    }
}

/// One part of a version: digits only, and few of them.
fn number(s: &str) -> Option<u32> {
    (!s.is_empty() && s.len() <= 4 && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok()).flatten()
}

impl std::fmt::Display for Series {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.0, self.1)
    }
}

// ── The raise ───────────────────────────────────────────────────────────────────────────────────

/// Where the version that runs stands with the update helper.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Standing {
    /// It runs, nothing is being watched, and it is the last known good: every later update would go
    /// back to this very version, so its database's release is one the data may take.
    Confirmed,
    /// An update could still go back, or the state does not say that none could (why).
    Unconfirmed(String),
    /// Nothing watches an update on this install (no versioned root, or no systemd: an image). The
    /// way back there is the previous image or package, which nothing here could vouch for.
    Unwatched,
}

/// The standing of `version`, from the helper's state as it reads now. ⚠ Any update in flight
/// withholds the raise, not only this version's: a supervisor still running while the helper has
/// marked the next attempt must not write either. A state that cannot be read withholds it too.
pub fn standing(state: &Result<UpdateState>, version: &str) -> Standing {
    let s = match state {
        Ok(s) => s,
        Err(e) => return Standing::Unconfirmed(format!("the update state cannot be read ({e:#})")),
    };
    if let Some(a) = &s.attempting {
        return Standing::Unconfirmed(format!("the update to {} is not confirmed yet", a.version));
    }
    if s.current == version && s.last_known_good == version {
        // B46: confirmed is not enough. While the way back is open the version before must still open
        // the data (the design's rows 14 and 15). Judged by the supervisor's own version, rightly: the
        // `mongod` raised for is the supervisor's, and a handover never changes it.
        return match s.way_back(version) {
            crate::install::WayBack::Settled => Standing::Confirmed,
            _ => Standing::Unconfirmed(s.way_back_open().unwrap_or_else(|| format!("{version} is not settled"))),
        };
    }
    Standing::Unconfirmed(format!("the update state does not name {version} as the version that runs and is known good"))
}

/// The standing of this install, read now.
fn standing_here(root: Option<&Root>, version: &str) -> Standing {
    // On Linux the update helper is systemd's to start: where none runs (an image), nothing watches.
    #[cfg(target_os = "linux")]
    let watchable = crate::pointer::has_systemd();
    #[cfg(not(target_os = "linux"))]
    let watchable = true;
    standing_of(root, watchable, version)
}

/// The standing of an install: `root` is its versioned root, if it has one, and `watchable` whether
/// anything on this machine could watch an update. Without either nothing watches one, and the
/// state is not even read.
fn standing_of(root: Option<&Root>, watchable: bool, version: &str) -> Standing {
    match root {
        Some(root) if watchable => standing(&UpdateState::load(root), version),
        _ => Standing::Unwatched,
    }
}

/// Whether the data may be raised now, as the routine asks it at every pass: the helper's word for
/// the version that runs (`here`) AND a clean run of this very start, by the supervisor's own
/// status ([`settled`]). Only the two together are [`Standing::Confirmed`]. Whatever else `here`
/// says stands as it is: an update that is watched, an install nothing watches.
///
/// ⚠ `status` is awaited first and `here` is called LAST: nothing is awaited between the read of
/// the update state and the one write that follows it in [`pass_within`]. Only a write mongod
/// refused for its cluster time waits longer: it is sent again through a new client
/// (`mongod::Admin::ask`), one connection later.
async fn standing_now(status: impl Future<Output = serde_json::Value>, here: impl FnOnce() -> Standing, needed: Duration) -> Standing {
    let clean = settled(&status.await, needed);
    match here() {
        Standing::Confirmed => clean,
        other => other,
    }
}

/// Whether this start has run cleanly for `needed`, by the supervisor's own status: the account
/// the update helper confirms a version by. ⚠ The state's word alone is not enough: a first install
/// is written as known good at once, and one put over older data (a reinstall, an update state that
/// was lost) would be raised at its first start, before anything showed that it runs.
pub fn settled(status: &serde_json::Value, needed: Duration) -> Standing {
    let up = status["uptimeSecs"].as_u64().unwrap_or(0);
    let serving = (status["api"]["ok"] == true).then(|| status["api"]["uptimeSecs"].as_u64()).flatten().unwrap_or(0);
    if up.min(serving) >= needed.as_secs() {
        return Standing::Confirmed;
    }
    Standing::Unconfirmed(format!("this start has not run cleanly for {} minutes yet (the server for {up} s, its API serving for {serving} s)", needed.as_secs() / 60))
}

/// What the database says of itself: the version of the binaries, and what its data is compatible with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Said {
    pub version: String,
    pub compatibility: String,
}

/// The two admin commands the routine uses. [`crate::mongod::Admin`] is the real one; the tests'
/// double counts what it was asked.
pub trait Database {
    fn read(&self) -> impl Future<Output = Result<Said>> + Send;
    /// Raise the data's compatibility version to `to`. Asked again for a version the data already
    /// has, mongod answers yes and changes nothing; asked again after it was interrupted, it ends
    /// what it began.
    fn raise(&self, to: Series) -> impl Future<Output = Result<()>> + Send;
}

/// What one pass came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// The data is at its binaries' release: nothing to do.
    Current,
    /// Raised by this pass, from the release named.
    Raised { from: Series },
    /// Behind, and not raised: an update could still go back (why).
    Waiting(String),
    /// Behind, on an install nothing watches: never raised by itself.
    Manual,
    /// Behind and confirmed, and the raise did not happen (why). Tried again at the next pass.
    Failing(String),
    /// The database did not say (why): nothing is decided, and nothing is written.
    Unknown(String),
}

/// A pass: what the database said last, and what was done about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    pub said: Option<Said>,
    pub outcome: Outcome,
}

/// One pass of the routine, with the limits a server runs with.
pub async fn pass<D: Database, F: Future<Output = Standing>>(db: &D, standing: impl FnOnce() -> F) -> Report {
    pass_within(db, standing, READ_WITHIN, RAISE_WITHIN).await
}

/// One pass: read the version, and raise it only when the data is behind its binaries AND the
/// version that runs is confirmed. ⚠ `standing` is asked last, right before the one write, so the
/// state it reads is as fresh as a read can be. A command that fails or does not answer in time is
/// said and nothing else changes: no retry inside the pass, no other command, no restart.
pub async fn pass_within<D: Database, F: Future<Output = Standing>>(db: &D, standing: impl FnOnce() -> F, read_within: Duration, raise_within: Duration) -> Report {
    let unknown = |why: String| Report { said: None, outcome: Outcome::Unknown(why) };
    let said = match within(read_within, db.read()).await {
        Ok(said) => said,
        Err(why) => return unknown(format!("the database did not say its compatibility version: {why}")),
    };
    let (Some(binaries), Some(data)) = (Series::of_version(&said.version), Series::parse(&said.compatibility)) else {
        return unknown(format!("the database says it is {:?} with data compatible with {:?}, which are not versions this server reads", said.version, said.compatibility));
    };
    if data >= binaries {
        return Report { said: Some(said), outcome: Outcome::Current };
    }
    let outcome = match standing().await {
        Standing::Unconfirmed(why) => Outcome::Waiting(why),
        Standing::Unwatched => Outcome::Manual,
        Standing::Confirmed => match within(raise_within, db.raise(binaries)).await {
            Err(why) => Outcome::Failing(why),
            // What the status carries is what the database says after it, never what was asked.
            Ok(()) => match within(read_within, db.read()).await {
                Ok(now) if Series::parse(&now.compatibility) == Some(binaries) => return Report { said: Some(now), outcome: Outcome::Raised { from: data } },
                Ok(now) => return Report { outcome: Outcome::Failing(format!("the database took the command and still says {}", now.compatibility)), said: Some(now) },
                Err(why) => return unknown(format!("the database took the command and then did not say its compatibility version: {why}")),
            },
        },
    };
    Report { said: Some(said), outcome }
}

/// An answer within the time given, or why there is none.
async fn within<T>(limit: Duration, asked: impl Future<Output = Result<T>>) -> Result<T, String> {
    match tokio::time::timeout(limit, asked).await {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(format!("{e:#}")),
        Err(_) => Err(format!("no answer within {} s", limit.as_secs_f32())),
    }
}

/// What the supervisor's status says of the database (`database`): the version of mongod, what the
/// data is compatible with, and where the routine stands. `behindSince` only while the data lags.
pub fn status_of(report: &Report, behind_since: Option<&str>) -> serde_json::Value {
    let (state, reason, error) = match &report.outcome {
        Outcome::Current | Outcome::Raised { .. } => ("current", None, None),
        Outcome::Waiting(why) => ("waiting", Some(why.as_str()), None),
        Outcome::Manual => ("manual", None, None),
        Outcome::Failing(why) => ("failing", None, Some(why.as_str())),
        Outcome::Unknown(why) => ("unknown", None, Some(why.as_str())),
    };
    serde_json::json!({
        "version": report.said.as_ref().map(|s| s.version.as_str()),
        "compatibility": report.said.as_ref().map(|s| s.compatibility.as_str()),
        // The release the data would be raised to: the binaries' own.
        "binaries": report.said.as_ref().and_then(|s| Series::of_version(&s.version)).map(|s| s.to_string()),
        "state": state,
        "reason": reason,
        "error": error,
        "behindSince": behind_since,
    })
}

/// The state of a server that supervises no database: the operator points its API at one of their
/// own (`MONGODB_URI`), and the mongod a version carries is never started.
pub const EXTERNAL: &str = "external";

/// What the supervisor's status says of the database when it supervises none: the keys of
/// [`status_of`], all null but the state. The routine does not run there, and a bundle is not
/// judged against that database ([`Data::NotSupervised`]).
///
/// ⚠ `compatibility` stays null: a reader that knows only that key takes it as nothing said, and
/// goes on refusing a bundle with another release of the database.
pub fn status_external() -> serde_json::Value {
    serde_json::json!({ "version": null, "compatibility": null, "binaries": null, "state": EXTERNAL, "reason": null, "error": null, "behindSince": null })
}

/// Since when the data lags its binaries (`state/compatibility.json`), for the status page's line
/// "from the second day". Kept across restarts: a shop's machine is switched off every night.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Lag {
    /// RFC 3339, UTC.
    since: String,
    compatibility: String,
    binaries: String,
}

/// The lag's start, after this pass: the one on file while the same lag goes on, `now` for a new
/// one, none (and no file) once the data is at its binaries' release. An unknown pass keeps the file.
fn behind_since(file: &Path, report: &Report, now: &str) -> Option<String> {
    let lagging = matches!(report.outcome, Outcome::Waiting(_) | Outcome::Manual | Outcome::Failing(_));
    let said = report.said.as_ref()?;
    if !lagging {
        if file.exists() {
            let _ = std::fs::remove_file(file);
        }
        return None;
    }
    let binaries = Series::of_version(&said.version).map(|s| s.to_string()).unwrap_or_default();
    let on_file = std::fs::read_to_string(file).ok().and_then(|t| serde_json::from_str::<Lag>(&t).ok());
    if let Some(l) = on_file.filter(|l| !l.since.is_empty() && l.compatibility == said.compatibility && l.binaries == binaries) {
        return Some(l.since);
    }
    let lag = Lag { since: now.to_string(), compatibility: said.compatibility.clone(), binaries };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Err(e) = std::fs::write(file, serde_json::to_string_pretty(&lag).unwrap_or_default()) {
        tracing::warn!(error = %e, "since when the database's compatibility version lags could not be noted: the status counts from this start");
    }
    Some(lag.since)
}

/// The routine, for as long as the supervisor runs. Started once mongod answered its bootstrap.
pub async fn run<D: Database + Send + Sync + 'static>(sup: std::sync::Arc<crate::supervisor::Supervisor>, db: std::sync::Arc<D>, root: Option<Root>, version: String, note: PathBuf) {
    let status = sup.database_status();
    // Logged when the kind of outcome changes, never on every pass: a database that stays down
    // would otherwise write a line every few seconds, each with another wording of the same error.
    let mut last: Option<std::mem::Discriminant<Outcome>> = None;
    loop {
        let report = pass(&*db, || standing_now(sup.status_with_api(), || standing_here(root.as_ref(), &version), CLEAN)).await;
        let now = time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339).unwrap_or_default();
        let since = behind_since(&note, &report, &now);
        *status.lock().unwrap() = status_of(&report, since.as_deref());
        if last != Some(std::mem::discriminant(&report.outcome)) {
            let (mongod, compatibility) = report.said.as_ref().map(|s| (s.version.as_str(), s.compatibility.as_str())).unwrap_or_default();
            match &report.outcome {
                Outcome::Current => tracing::info!(mongod, compatibility, "the database's compatibility version is its binaries'"),
                Outcome::Raised { from } => tracing::info!(mongod, from = %from, to = compatibility, "the database's compatibility version was raised: this version is confirmed"),
                Outcome::Waiting(why) => tracing::info!(mongod, compatibility, reason = %why, "the database's compatibility version is not raised yet"),
                Outcome::Manual => tracing::warn!(mongod, compatibility, "the database's compatibility version lags its binaries, and nothing watches an update on this install: it is never raised by itself"),
                Outcome::Failing(why) => tracing::error!(mongod, compatibility, error = %why, "the database's compatibility version could not be raised: tried again"),
                Outcome::Unknown(why) => tracing::warn!(error = %why, "the database's compatibility version is not known"),
            }
            last = Some(std::mem::discriminant(&report.outcome));
        }
        tokio::time::sleep(if report.said.is_none() { SOON } else { EVERY }).await;
    }
}

// ── The refusal ─────────────────────────────────────────────────────────────────────────────────

/// What a version's home says of the database it carries (`HOME.json`, inside the signed bytes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Carried {
    pub version: String,
    pub series: Series,
    /// The compatibility versions its mongod opens, its own among them.
    pub opens: Vec<Series>,
}

impl Carried {
    /// `Ok(None)`: the home does not name its database, which only a hand-made home does not. An
    /// `Err` is a home that names one this server cannot read, and is a refusal.
    ///
    /// ⚠ The list comes from the bundle (`mongodOpens`), so the helper of an older version judges a
    /// newer bundle without knowing how MongoDB numbers its releases. A home from before the list was
    /// written is read as opening its own release only: every one of those carries the same mongod.
    pub fn of(home: &HomeManifest) -> Result<Option<Self>, String> {
        let Some(version) = home.mongod.as_deref().filter(|v| !v.is_empty()) else { return Ok(None) };
        let series = Series::of_version(version).ok_or_else(|| format!("its HOME.json names a database version that is not one ({version:?})"))?;
        let mut opens = Vec::new();
        for o in home.mongod_opens.iter().flatten() {
            opens.push(Series::parse(o).ok_or_else(|| format!("its HOME.json lists a compatibility version that is not one ({o:?})"))?);
        }
        if !opens.contains(&series) {
            opens.push(series);
        }
        opens.sort();
        Ok(Some(Self { version: version.to_string(), series, opens }))
    }
}

/// Whether a bundle's database opens this server's data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Opens,
    Refused(String),
}

/// What the running server answers when it is asked what its data is compatible with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Data {
    /// The data's compatibility version, as its database says it.
    Says(Series),
    /// Nothing: no server answered, or one that has no version to give (its database has not
    /// answered yet, or the server is from before the routine).
    NotSaid,
    /// The server supervises no database ([`EXTERNAL`]): no version's mongod is started on this
    /// machine, so a bundle's database has nothing to open here. What a supervised mongod left in
    /// the data directory before the operator named a database of their own is not looked at.
    NotSupervised,
}

impl Data {
    /// From the text a database gives for its data: what does not read as a version is nothing said.
    pub fn said(compatibility: &str) -> Self {
        Series::parse(compatibility).map_or(Self::NotSaid, Self::Says)
    }
}

/// Judge a bundle before it is switched to. `running` is the release of the mongod that runs now
/// (the current version's own `HOME.json`), `data` what the data is compatible with, asked of the
/// running server and only when it is needed.
///
/// - The same release as the one that runs: it opens whatever that one opens. Nothing is asked.
/// - Another release: it must open what the data says now, AND the release that runs, which the
///   data may be raised to until the moment that version is stopped.
/// - Another release while the data's version is not known: refused. Never guessed, never skipped.
/// - Another release on a server that supervises no database: it opens. The database there is the
///   operator's own, and the one the bundle carries is never started.
pub fn judge(running: Option<Series>, bundle: &Carried, data: &dyn Fn() -> Data) -> Verdict {
    if running == Some(bundle.series) {
        return Verdict::Opens;
    }
    let opens = bundle.opens.iter().map(Series::to_string).collect::<Vec<_>>().join(" and ");
    let data = match data() {
        Data::Says(data) => data,
        Data::NotSupervised => return Verdict::Opens,
        Data::NotSaid => {
            return Verdict::Refused(format!(
                "its database is mongod {}, another release than the one that runs, and this server did not say which version its data is compatible with: such a version is switched to only while the server runs and says so",
                bundle.version
            ));
        }
    };
    let refused = |has: Series, what: &str| {
        let (lowest, highest) = (bundle.opens.first().copied().unwrap_or(bundle.series), bundle.opens.last().copied().unwrap_or(bundle.series));
        let advice = if has < lowest {
            "it is more than one release ahead: update through a version whose database is in between first, and let that one be confirmed"
        } else if has > highest {
            "a database never opens data that a newer one has taken over"
        } else {
            "it does not open that one"
        };
        Verdict::Refused(format!("its database is mongod {}, which opens data compatible with {opens}, and {what} {has}: {advice}", bundle.version))
    };
    if !bundle.opens.contains(&data) {
        return refused(data, "this server's data is compatible with");
    }
    match running.filter(|r| !bundle.opens.contains(r)) {
        Some(r) => refused(r, "the version that runs may raise this server's data to"),
        None => Verdict::Opens,
    }
}

/// Why `candidate`, installed under `root`, must not be switched to from `current`: `None` when its
/// database opens this server's data. Reads the two homes' `HOME.json`; `data` is asked only when
/// they carry different releases of mongod.
///
/// ⚠ It reads and answers, and that is all: a refusal changes nothing, here or in its callers,
/// which leave the state, the pointers and the running server as they were.
pub fn refusal(root: &Root, current: &str, candidate: &str, data: &dyn Fn() -> Data) -> Option<String> {
    let home = match HomeManifest::read(&root.version_dir(candidate)) {
        Ok(home) => home,
        Err(e) => return Some(format!("its HOME.json cannot be read ({e:#})")),
    };
    let bundle = match Carried::of(&home) {
        Ok(Some(bundle)) => bundle,
        Ok(None) => {
            tracing::info!(version = candidate, "its home does not name its database: not judged against this server's data");
            return None;
        }
        Err(why) => return Some(why),
    };
    let running = HomeManifest::read(&root.version_dir(current)).ok().and_then(|h| Carried::of(&h).ok().flatten()).map(|c| c.series);
    match judge(running, &bundle, data) {
        Verdict::Opens => None,
        Verdict::Refused(why) => Some(why),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::install::Attempt;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Mutex;

    /// A double of the admin commands: says what it is told to, and counts what it was asked.
    #[derive(Default)]
    struct Fake {
        version: &'static str,
        compatibility: Mutex<String>,
        /// The read fails with this.
        read_fails: Option<&'static str>,
        /// The raise fails with this, and changes nothing.
        raise_fails: Option<&'static str>,
        /// The raise answers yes and changes nothing.
        raise_is_ignored: bool,
        /// Neither command ever answers.
        hangs: bool,
        reads: AtomicU32,
        raises: Mutex<Vec<String>>,
    }

    impl Fake {
        fn says(version: &'static str, compatibility: &str) -> Self {
            Self { version, compatibility: Mutex::new(compatibility.into()), ..Default::default() }
        }
        fn compatibility(&self) -> String {
            self.compatibility.lock().unwrap().clone()
        }
        fn raises(&self) -> Vec<String> {
            self.raises.lock().unwrap().clone()
        }
    }

    impl Database for Fake {
        async fn read(&self) -> Result<Said> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            if self.hangs {
                std::future::pending::<()>().await;
            }
            if let Some(why) = self.read_fails {
                anyhow::bail!("{why}");
            }
            Ok(Said { version: self.version.into(), compatibility: self.compatibility() })
        }
        async fn raise(&self, to: Series) -> Result<()> {
            self.raises.lock().unwrap().push(to.to_string());
            if self.hangs {
                std::future::pending::<()>().await;
            }
            if let Some(why) = self.raise_fails {
                anyhow::bail!("{why}");
            }
            if !self.raise_is_ignored {
                *self.compatibility.lock().unwrap() = to.to_string();
            }
            Ok(())
        }
    }

    const QUICK: Duration = Duration::from_millis(50);

    /// A standing that is known at once.
    fn at(standing: Standing) -> impl FnOnce() -> std::future::Ready<Standing> {
        move || std::future::ready(standing)
    }

    fn state(current: &str, last_known_good: &str, attempting: Option<&str>) -> Result<UpdateState> {
        Ok(UpdateState {
            current: current.into(),
            last_known_good: last_known_good.into(),
            attempting: attempting.map(|v| Attempt { version: v.into(), from: last_known_good.into(), at: 1, by: "helper".into() }),
            ..Default::default()
        })
    }

    #[test]
    fn a_series_is_two_numbers_and_orders_as_numbers() {
        assert_eq!(Series::parse("7.0"), Some(Series(7, 0)));
        assert_eq!(Series::parse("8.2"), Some(Series(8, 2)));
        assert_eq!(Series::of_version("7.0.30"), Some(Series(7, 0)));
        assert_eq!(Series::of_version("8.2.1-rc0"), Some(Series(8, 2)));
        assert_eq!(Series(7, 0).to_string(), "7.0");
        assert!(Series(10, 0) > Series(9, 0), "as numbers, never as text");
        assert!(Series(8, 2) > Series(8, 0));
        for not_one in ["", "7", "7.", "7.0.30", "7.x", "v7.0", " 7.0", "7.0 ", "7.-1", "70000.0"] {
            assert_eq!(Series::parse(not_one), None, "{not_one:?}");
        }
        for not_one in ["", "7", "seven.0.1", "7.x.1"] {
            assert_eq!(Series::of_version(not_one), None, "{not_one:?}");
        }
    }

    /// The update's side of the table: when the version that runs is confirmed.
    #[test]
    fn only_a_version_nothing_can_go_back_past_is_confirmed() {
        // Runs, known good, nothing watched: a first install, and every update five clean minutes on.
        assert_eq!(standing(&state("1.1.0", "1.1.0", None), "1.1.0"), Standing::Confirmed);
        // The update to this version is being watched: it could still go back.
        assert!(matches!(standing(&state("1.1.0", "1.0.0", Some("1.1.0")), "1.1.0"), Standing::Unconfirmed(why) if why.contains("1.1.0 is not confirmed yet")));
        // ⚠ So is the NEXT one, marked while this supervisor still runs: no write then either.
        assert!(matches!(standing(&state("1.2.0", "1.1.0", Some("1.2.0")), "1.1.0"), Standing::Unconfirmed(why) if why.contains("1.2.0 is not confirmed yet")));
        // Gone back from: the state names the version before it.
        assert!(matches!(standing(&state("1.0.0", "1.0.0", None), "1.1.0"), Standing::Unconfirmed(_)));
        // Running without being the known good (a state someone repaired by hand): not confirmed.
        assert!(matches!(standing(&state("1.1.0", "1.0.0", None), "1.1.0"), Standing::Unconfirmed(_)));
        // No state at all, and one that cannot be read.
        assert!(matches!(standing(&Ok(UpdateState::default()), "1.1.0"), Standing::Unconfirmed(_)));
        assert!(matches!(standing(&Err(anyhow::anyhow!("access denied")), "1.1.0"), Standing::Unconfirmed(why) if why.contains("access denied")));
        // B46: confirmed by a helper that writes the record, and the way back still open: not yet.
        let record = |v: &str, settled: bool| crate::install::Confirmation { version: v.into(), at: 1, days: vec!["2026-12-01".into()], settled_at: settled.then_some(2), settled_by: settled.then(|| "person".into()), unproven: false };
        let with = |c| Ok(UpdateState { previous: "1.0.0".into(), confirmation: Some(c), ..state("1.1.0", "1.1.0", None).unwrap() });
        assert!(matches!(standing(&with(record("1.1.0", false)), "1.1.0"), Standing::Unconfirmed(why) if why.contains("way back from 1.1.0 to 1.0.0 stays open") && why.contains("1 of 7")));
        assert_eq!(standing(&with(record("1.1.0", true)), "1.1.0"), Standing::Confirmed);
        // A record of another version says nothing of this one.
        assert!(matches!(standing(&with(record("1.0.0", true)), "1.1.0"), Standing::Unconfirmed(_)));
    }

    /// The helper's word is not enough: this start has to have run cleanly for as long as a watch lasts.
    #[test]
    fn a_start_is_clean_after_five_minutes_of_the_server_and_of_its_api() {
        let status = |up: u64, api: serde_json::Value| serde_json::json!({ "uptimeSecs": up, "api": api });
        assert_eq!(settled(&status(300, serde_json::json!({ "ok": true, "uptimeSecs": 300 })), CLEAN), Standing::Confirmed);
        assert_eq!(settled(&status(86_400, serde_json::json!({ "ok": true, "uptimeSecs": 4000 })), CLEAN), Standing::Confirmed);
        // A first start, however the update state reads; an API that was just restarted; one that
        // answers and does not serve; none at all; and a status that says nothing.
        for (up, api) in [(12, serde_json::json!({ "ok": true, "uptimeSecs": 10 })), (4000, serde_json::json!({ "ok": true, "uptimeSecs": 299 })), (4000, serde_json::json!({ "ok": false, "uptimeSecs": 4000 })), (4000, serde_json::Value::Null)] {
            assert!(matches!(settled(&status(up, api.clone()), CLEAN), Standing::Unconfirmed(why) if why.contains("has not run cleanly for 5 minutes")), "{up} {api}");
        }
        assert!(matches!(settled(&serde_json::Value::Null, CLEAN), Standing::Unconfirmed(_)));
    }

    /// What the routine asks at every pass, the two halves together: the helper's word for the
    /// version that runs, and five clean minutes of this very start. ⚠ Either alone raises nothing.
    #[tokio::test]
    async fn a_raise_needs_the_helpers_word_and_five_clean_minutes_of_this_start() {
        let up = |secs: u64| std::future::ready(serde_json::json!({ "uptimeSecs": secs, "api": { "ok": true, "uptimeSecs": secs } }));
        let watched = || Standing::Unconfirmed("the update to 1.1.0 is not confirmed yet".into());
        // The helper's word without five clean minutes: a first install put over older data, at
        // its first start.
        assert!(matches!(standing_now(up(12), || Standing::Confirmed, CLEAN).await, Standing::Unconfirmed(why) if why.contains("has not run cleanly for 5 minutes")));
        // Five clean minutes with an update in flight: what the state says stands, as it does when
        // the start is young too.
        assert_eq!(standing_now(up(4000), watched, CLEAN).await, watched());
        assert_eq!(standing_now(up(12), watched, CLEAN).await, watched());
        // Both.
        assert_eq!(standing_now(up(300), || Standing::Confirmed, CLEAN).await, Standing::Confirmed);
        // An install nothing watches stays one however long it has run: never raised by itself.
        for secs in [12, 4000] {
            assert_eq!(standing_now(up(secs), || Standing::Unwatched, CLEAN).await, Standing::Unwatched, "{secs}");
        }
        // ⚠ The status is awaited first, and the update state is read last.
        let order = std::cell::RefCell::new(Vec::new());
        let status = async {
            order.borrow_mut().push("the status");
            serde_json::json!({})
        };
        let here = || {
            order.borrow_mut().push("the update state");
            Standing::Confirmed
        };
        standing_now(status, here, CLEAN).await;
        assert_eq!(*order.borrow(), ["the status", "the update state"]);
    }

    /// Nothing watches an update on an install with no versioned root (a hand-unpacked home), or on
    /// a machine where nothing starts the helper (no systemd: an image). Its data is never raised by
    /// itself, whatever an update state beside it says, and that state is not even read.
    #[test]
    fn an_install_with_no_versioned_root_or_no_systemd_is_unwatched() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        // A state that confirms the version where an update is watched.
        state("1.1.0", "1.1.0", None).unwrap().save(&root).unwrap();
        assert_eq!(standing_of(Some(&root), true, "1.1.0"), Standing::Confirmed);
        assert_eq!(standing_of(Some(&root), false, "1.1.0"), Standing::Unwatched);
        assert_eq!(standing_of(None, true, "1.1.0"), Standing::Unwatched);
        assert_eq!(standing_of(None, false, "1.1.0"), Standing::Unwatched);
        // Watched, the state decides as it reads now: an update in flight, a damaged file.
        state("1.2.0", "1.1.0", Some("1.2.0")).unwrap().save(&root).unwrap();
        assert!(matches!(standing_of(Some(&root), true, "1.1.0"), Standing::Unconfirmed(why) if why.contains("1.2.0 is not confirmed yet")));
        std::fs::write(root.state_file(), "{").unwrap();
        assert!(matches!(standing_of(Some(&root), true, "1.1.0"), Standing::Unconfirmed(why) if why.contains("cannot be read")));
        assert_eq!(standing_of(Some(&root), false, "1.1.0"), Standing::Unwatched);
        // This process: with no versioned root it is unwatched on every machine.
        assert_eq!(standing_here(None, "1.1.0"), Standing::Unwatched);
    }

    /// The decision table of the raise: the data's version, the binaries, the update's standing.
    #[tokio::test]
    async fn the_version_is_raised_only_behind_its_binaries_and_only_once_confirmed() {
        let waiting = || Standing::Unconfirmed("the update to 1.1.0 is not confirmed yet".into());
        // (binaries, data, standing) → (outcome, the raises asked for, the data after).
        // The data at its binaries' release: nothing is asked, whatever the update's standing.
        for standing in [Standing::Confirmed, waiting(), Standing::Unwatched] {
            let db = Fake::says("7.0.30", "7.0");
            let r = pass_within(&db, at(standing.clone()), QUICK, QUICK).await;
            assert_eq!((r.outcome, db.raises(), db.compatibility()), (Outcome::Current, vec![], "7.0".into()), "{standing:?}");
        }
        // Behind, while an update could still go back: never written.
        let db = Fake::says("8.0.4", "7.0");
        let r = pass_within(&db, at(waiting()), QUICK, QUICK).await;
        assert_eq!(r.outcome, Outcome::Waiting("the update to 1.1.0 is not confirmed yet".into()));
        assert_eq!((db.raises(), db.compatibility()), (vec![], "7.0".into()));
        // Behind, where nothing watches an update: never raised by itself.
        let db = Fake::says("8.0.4", "7.0");
        assert_eq!(pass_within(&db, at(Standing::Unwatched), QUICK, QUICK).await.outcome, Outcome::Manual);
        assert_eq!((db.raises(), db.compatibility()), (vec![], "7.0".into()));
        // Behind and confirmed: raised, to the binaries' release, and the report says what the
        // database says afterwards.
        let db = Fake::says("8.0.4", "7.0");
        let r = pass_within(&db, at(Standing::Confirmed), QUICK, QUICK).await;
        assert_eq!(r.outcome, Outcome::Raised { from: Series(7, 0) });
        assert_eq!(r.said, Some(Said { version: "8.0.4".into(), compatibility: "8.0".into() }));
        assert_eq!(db.raises(), vec!["8.0"]);
        // ⚠ Safe to repeat: the next pass asks for nothing.
        let r = pass_within(&db, at(Standing::Confirmed), QUICK, QUICK).await;
        assert_eq!((r.outcome, db.raises()), (Outcome::Current, vec!["8.0".to_string()]));
        // Data NEWER than the binaries is never "behind" (mongod would not have started on it).
        let db = Fake::says("7.0.30", "8.0");
        assert_eq!(pass_within(&db, at(Standing::Confirmed), QUICK, QUICK).await.outcome, Outcome::Current);
        assert_eq!(db.raises(), Vec::<String>::new());
    }

    /// ⚠ The standing is read only when there is something to raise, and last: right before the write.
    #[tokio::test]
    async fn the_update_state_is_read_last_and_only_for_a_raise() {
        let db = Fake::says("7.0.30", "7.0");
        let asked = AtomicU32::new(0);
        pass_within(&db, || { asked.fetch_add(1, Ordering::SeqCst); std::future::ready(Standing::Confirmed) }, QUICK, QUICK).await;
        assert_eq!(asked.load(Ordering::SeqCst), 0, "nothing to raise: the state is not even read");
        let db = Fake::says("8.0.4", "7.0");
        pass_within(&db, || { assert_eq!(db.reads.load(Ordering::SeqCst), 1, "after the read"); assert!(db.raises().is_empty(), "before the write"); std::future::ready(Standing::Confirmed) }, QUICK, QUICK).await;
        assert_eq!(db.raises(), vec!["8.0"]);
    }

    /// A command that fails, or never answers: the status says so, and nothing else changes.
    #[tokio::test]
    async fn a_failing_or_silent_admin_command_is_said_and_changes_nothing() {
        // The read fails: nothing is decided, and no raise is asked for, confirmed or not.
        let db = Fake { read_fails: Some("not authorized on admin"), ..Fake::says("8.0.4", "7.0") };
        let r = pass_within(&db, at(Standing::Confirmed), QUICK, QUICK).await;
        assert!(matches!(&r.outcome, Outcome::Unknown(why) if why.contains("not authorized on admin")), "{r:?}");
        assert_eq!((r.said, db.raises()), (None, vec![]));
        // The read never answers: the same, within the limit.
        let db = Fake { hangs: true, ..Fake::says("8.0.4", "7.0") };
        let r = pass_within(&db, at(Standing::Confirmed), QUICK, QUICK).await;
        assert!(matches!(&r.outcome, Outcome::Unknown(why) if why.contains("no answer within")), "{r:?}");
        assert_eq!(db.raises(), Vec::<String>::new());
        // The raise fails: said, once, and the data is as it was. The next pass asks again.
        let db = Fake { raise_fails: Some("cannot upgrade while a backup cursor is open"), ..Fake::says("8.0.4", "7.0") };
        let r = pass_within(&db, at(Standing::Confirmed), QUICK, QUICK).await;
        assert_eq!(r.outcome, Outcome::Failing("cannot upgrade while a backup cursor is open".into()));
        assert_eq!((db.raises(), db.compatibility()), (vec!["8.0".to_string()], "7.0".into()));
        assert_eq!(r.said.unwrap().compatibility, "7.0");
        pass_within(&db, at(Standing::Confirmed), QUICK, QUICK).await;
        assert_eq!(db.raises(), vec!["8.0", "8.0"], "one try per pass, never a loop inside one");
        // An answer of yes that changed nothing is not a raise.
        let db = Fake { raise_is_ignored: true, ..Fake::says("8.0.4", "7.0") };
        let r = pass_within(&db, at(Standing::Confirmed), QUICK, QUICK).await;
        assert!(matches!(&r.outcome, Outcome::Failing(why) if why.contains("still says 7.0")), "{r:?}");
        // What the database says of itself must read as versions, or nothing is decided.
        let db = Fake::says("eight", "7.0");
        assert!(matches!(pass_within(&db, at(Standing::Confirmed), QUICK, QUICK).await.outcome, Outcome::Unknown(_)));
        assert_eq!(db.raises(), Vec::<String>::new());
    }

    /// The whole life of an update, against the helper's own state on disk: applied, watched,
    /// confirmed; a crash between the confirmation and the raise; and the way back.
    #[tokio::test]
    async fn an_update_is_never_raised_before_it_is_confirmed_and_a_rollback_leaves_the_version() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        std::fs::create_dir_all(root.update()).unwrap();
        // What the routine asks at every pass (`standing_now`): the helper's state on disk, and how
        // long this start has run cleanly. `here`: for long, so the state alone decides.
        let asked = |version: &'static str, up: u64| {
            let root = root.clone();
            move || standing_now(std::future::ready(serde_json::json!({ "uptimeSecs": up, "api": { "ok": true, "uptimeSecs": up } })), move || standing_of(Some(&root), true, version), CLEAN)
        };
        let here = |version: &'static str| asked(version, 4000);
        // 1.0.0 (mongod 7.0) is known good, and 1.1.0 (mongod 8.0) was applied: it runs, watched.
        let good = UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() };
        let plan = crate::install::plan(&good, "1.1.0", true);
        let applied = crate::install::apply(&good, "1.1.0", &plan, "helper");
        applied.save(&root).unwrap();
        let db = Fake::says("8.0.4", "7.0");
        for _ in 0..3 {
            assert!(matches!(pass_within(&db, here("1.1.0"), QUICK, QUICK).await.outcome, Outcome::Waiting(_)));
        }
        assert_eq!((db.raises(), db.compatibility()), (vec![], "7.0".into()), "watched: never written");

        // It fails its watch: the helper goes back. Whatever this supervisor still does before it is
        // stopped, the data stays what 1.0.0's database opens.
        let attempt = applied.attempting.clone().unwrap();
        crate::install::rolled_back(&applied, &attempt, "the API never answered").save(&root).unwrap();
        assert!(matches!(pass_within(&db, here("1.1.0"), QUICK, QUICK).await.outcome, Outcome::Waiting(_)));
        assert_eq!((db.raises(), db.compatibility()), (vec![], "7.0".into()), "a rollback after an apply leaves the version as it was");
        // And 1.0.0, back and confirmed, has nothing to raise: its own binaries are the data's.
        let old = Fake::says("7.0.30", "7.0");
        assert_eq!(pass_within(&old, here("1.0.0"), QUICK, QUICK).await.outcome, Outcome::Current);
        assert_eq!(old.raises(), Vec::<String>::new());

        // The other end: the watch is clean, and the helper writes `last_known_good`.
        let confirmed = crate::install::confirmed(&applied, &attempt);
        confirmed.save(&root).unwrap();
        // B46: confirmed, and the way back to 1.0.0 open: never written, on the day before the last.
        let mut open = confirmed.clone();
        for day in 1..=6u8 {
            open.count_day("1.1.0", time::Date::from_calendar_date(2026, time::Month::December, day).unwrap(), 10);
        }
        open.save(&root).unwrap();
        let waiting = Fake::says("8.0.4", "7.0");
        assert!(matches!(pass_within(&waiting, here("1.1.0"), QUICK, QUICK).await.outcome, Outcome::Waiting(why) if why.contains("way back from 1.1.0 to 1.0.0 stays open")));
        assert_eq!((waiting.raises(), waiting.compatibility()), (vec![], "7.0".into()), "confirmed and not settled: never written");
        // The last day counted: settled.
        let mut settled = open.clone();
        assert_eq!(settled.count_day("1.1.0", time::Date::from_calendar_date(2026, time::Month::December, 7).unwrap(), 11), crate::install::Counted::Settled);
        settled.save(&root).unwrap();
        // ⚠ A crash right here, between the settlement and the raise, loses nothing: nothing was
        // remembered, so the next start's first pass reads the same two facts and raises. Not before
        // that start has run cleanly for five minutes itself: the helper's word alone raises nothing.
        let after_restart = Fake::says("8.0.4", "7.0");
        assert!(matches!(pass_within(&after_restart, asked("1.1.0", 12), QUICK, QUICK).await.outcome, Outcome::Waiting(why) if why.contains("has not run cleanly for 5 minutes")));
        assert_eq!((after_restart.raises(), after_restart.compatibility()), (vec![], "7.0".into()), "a young start: never written");
        assert_eq!(pass_within(&after_restart, here("1.1.0"), QUICK, QUICK).await.outcome, Outcome::Raised { from: Series(7, 0) });
        assert_eq!((after_restart.raises(), after_restart.compatibility()), (vec!["8.0".to_string()], "8.0".into()));
        assert_eq!(pass_within(&after_restart, here("1.1.0"), QUICK, QUICK).await.outcome, Outcome::Current);
        assert_eq!(after_restart.raises().len(), 1, "and never twice");
        // The state was only ever read: it is what the helper wrote.
        assert_eq!(UpdateState::load(&root).unwrap(), settled);
    }

    /// B46 (FR-20.123) against a real mongod (`LGR_SERVER_TEST_MONGOD`): data one release behind its
    /// binaries is not raised while the version that runs is confirmed and its way back is open, on
    /// the day before the last too, by the helper's own state on disk; it is raised once a person
    /// settles it.
    #[tokio::test]
    async fn the_compatibility_version_waits_for_settled_against_a_real_mongod() {
        use crate::mongod::{bootstrap, spec, Admin, Plan};
        let Some(binary) = std::env::var_os("LGR_SERVER_TEST_MONGOD").filter(|v| !v.is_empty()).map(std::path::PathBuf::from) else {
            eprintln!("LGR_SERVER_TEST_MONGOD not set: skipped");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let plan = Plan {
            binary,
            port,
            dbpath: dir.path().join("db"),
            keyfile: dir.path().join("keys").join("mongo.keyfile"),
            secrets: dir.path().join("keys").join("mongo.env"),
            log: dir.path().join("logs").join("mongod.log"),
            cache_gb: 0.25,
            oplog_mb: 64,
        };
        let spec = spec(&plan).unwrap();
        let child = crate::child::spawn(&spec).unwrap();
        bootstrap(&plan).await.unwrap();
        let db = Admin::new(plan.clone());
        let said = db.read().await.unwrap();
        let binaries = Series::of_version(&said.version).unwrap();
        if binaries != Series(7, 0) {
            eprintln!("mongod {}: the wait for settled is proven on 7.0 only", said.version);
            drop(db);
            child.stop(&spec.stop, Duration::from_secs(10)).await;
            return;
        }
        // The data one release behind, as an update to the next mongod starts on it.
        db.raise(Series(6, 0)).await.unwrap();
        assert_eq!(db.read().await.unwrap().compatibility, "6.0");

        let root = Root(dir.path().join("root"));
        std::fs::create_dir_all(root.update()).unwrap();
        let here = || {
            let root = root.clone();
            move || standing_now(std::future::ready(serde_json::json!({ "uptimeSecs": 4000, "api": { "ok": true, "uptimeSecs": 4000 } })), move || standing_of(Some(&root), true, "1.1.0"), CLEAN)
        };
        // 1.1.0 confirmed, six days counted: the day before the last. Never written.
        let good = UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() };
        let applied = crate::install::apply(&good, "1.1.0", &crate::install::plan(&good, "1.1.0", true), "helper");
        let mut s = crate::install::confirmed(&applied, applied.attempting.as_ref().unwrap());
        for day in 1..=6u8 {
            s.count_day("1.1.0", time::Date::from_calendar_date(2026, time::Month::December, day).unwrap(), 10);
        }
        s.save(&root).unwrap();
        for _ in 0..2 {
            assert!(matches!(pass(&db, here()).await.outcome, Outcome::Waiting(why) if why.contains("stays open")));
        }
        assert_eq!(db.read().await.unwrap().compatibility, "6.0", "confirmed and not settled: never raised");
        // `update settle`: raised at the next pass, to the binaries' release.
        assert_eq!(s.settle(20, "person:goran"), Ok(crate::install::Settle::Now));
        s.save(&root).unwrap();
        assert_eq!(pass(&db, here()).await.outcome, Outcome::Raised { from: Series(6, 0) });
        assert_eq!(db.read().await.unwrap().compatibility, "7.0");
        drop(db);
        child.stop(&spec.stop, Duration::from_secs(10)).await;
    }

    #[test]
    fn the_status_says_what_the_database_said_and_where_the_routine_stands() {
        let said = |c: &str| Some(Said { version: "8.0.4".into(), compatibility: c.into() });
        let s = status_of(&Report { said: said("8.0"), outcome: Outcome::Current }, None);
        assert_eq!(s, serde_json::json!({ "version": "8.0.4", "compatibility": "8.0", "binaries": "8.0", "state": "current", "reason": null, "error": null, "behindSince": null }));
        assert_eq!(status_of(&Report { said: said("8.0"), outcome: Outcome::Raised { from: Series(7, 0) } }, None)["state"], "current");
        let s = status_of(&Report { said: said("7.0"), outcome: Outcome::Waiting("the update to 1.1.0 is not confirmed yet".into()) }, Some("2026-12-06T10:00:00Z"));
        assert_eq!((s["state"].as_str(), s["reason"].as_str(), s["behindSince"].as_str()), (Some("waiting"), Some("the update to 1.1.0 is not confirmed yet"), Some("2026-12-06T10:00:00Z")));
        assert_eq!(status_of(&Report { said: said("7.0"), outcome: Outcome::Manual }, None)["state"], "manual");
        let s = status_of(&Report { said: said("7.0"), outcome: Outcome::Failing("no answer within 120 s".into()) }, None);
        assert_eq!((s["state"].as_str(), s["error"].as_str()), (Some("failing"), Some("no answer within 120 s")));
        // ⚠ Unknown carries no version at all: an old answer would be read as today's by the helper.
        let s = status_of(&Report { said: None, outcome: Outcome::Unknown("no answer within 10 s".into()) }, None);
        assert_eq!((s["state"].as_str(), s["compatibility"].is_null(), s["version"].is_null()), (Some("unknown"), true, true));
        // No supervised database: the same keys, and only the state says anything.
        assert_eq!(status_external(), serde_json::json!({ "version": null, "compatibility": null, "binaries": null, "state": "external", "reason": null, "error": null, "behindSince": null }));
        assert_eq!(status_external().as_object().unwrap().keys().collect::<Vec<_>>(), s.as_object().unwrap().keys().collect::<Vec<_>>());
    }

    #[test]
    fn the_lag_counts_from_its_first_day_across_restarts() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("state").join("compatibility.json");
        let lagging = |c: &str| Report { said: Some(Said { version: "8.0.4".into(), compatibility: c.into() }), outcome: Outcome::Manual };
        assert_eq!(behind_since(&file, &lagging("7.0"), "2026-12-01T08:00:00Z").as_deref(), Some("2026-12-01T08:00:00Z"));
        // The next day, after a restart: still counted from the first.
        assert_eq!(behind_since(&file, &lagging("7.0"), "2026-12-02T08:00:00Z").as_deref(), Some("2026-12-01T08:00:00Z"));
        // An unknown pass says nothing and keeps the count.
        assert_eq!(behind_since(&file, &Report { said: None, outcome: Outcome::Unknown("down".into()) }, "2026-12-02T09:00:00Z"), None);
        assert!(file.exists());
        // Another lag (other data under the same binaries) starts its own count.
        assert_eq!(behind_since(&file, &lagging("6.0"), "2026-12-03T08:00:00Z").as_deref(), Some("2026-12-03T08:00:00Z"));
        // Raised: no lag, and no file.
        assert_eq!(behind_since(&file, &Report { said: lagging("8.0").said, outcome: Outcome::Current }, "2026-12-04T08:00:00Z"), None);
        assert!(!file.exists());
        // A file that does not read is a lag that starts now.
        std::fs::write(&file, "{ not json").unwrap();
        assert_eq!(behind_since(&file, &lagging("7.0"), "2026-12-05T08:00:00Z").as_deref(), Some("2026-12-05T08:00:00Z"));
    }

    fn carried(version: &str, opens: &[&str]) -> Carried {
        Carried { version: version.into(), series: Series::of_version(version).unwrap(), opens: opens.iter().map(|o| Series::parse(o).unwrap()).collect() }
    }

    /// The decision table of the refusal: the release that runs, the bundle's, the data's version.
    #[test]
    fn a_bundle_is_switched_to_only_when_its_database_opens_this_servers_data() {
        let never = || -> Data { panic!("the data's version is not asked for a bundle of the same release") };
        let says = |c: &'static str| move || Data::said(c);
        let silent = || Data::NotSaid;
        let external = || Data::NotSupervised;
        let why = |v: Verdict| match v {
            Verdict::Refused(why) => why,
            Verdict::Opens => panic!("not refused"),
        };
        let (r70, r80) = (Some(Series(7, 0)), Some(Series(8, 0)));
        // Every package so far: the same release as the one that runs. Nothing is asked.
        assert_eq!(judge(r70, &carried("7.0.30", &["6.0", "7.0"]), &never), Verdict::Opens);
        assert_eq!(judge(r70, &carried("7.0.31", &["7.0"]), &never), Verdict::Opens);
        // One release ahead of data it opens.
        assert_eq!(judge(r70, &carried("8.0.4", &["7.0", "8.0"]), &says("7.0")), Verdict::Opens);
        // ⚠ More than one ahead of the data: refused, with what to do.
        let w = why(judge(r70, &carried("9.0.1", &["8.0", "9.0"]), &says("7.0")));
        assert!(w.contains("mongod 9.0.1") && w.contains("8.0 and 9.0") && w.contains("data is compatible with 7.0") && w.contains("more than one release ahead"), "{w}");
        // ⚠ One ahead of the binaries, and two ahead of data that was never raised (the raise fails).
        let w = why(judge(r80, &carried("9.0.1", &["8.0", "9.0"]), &says("7.0")));
        assert!(w.contains("data is compatible with 7.0") && w.contains("more than one release ahead"), "{w}");
        // The same case once the data was raised.
        assert_eq!(judge(r80, &carried("9.0.1", &["8.0", "9.0"]), &says("8.0")), Verdict::Opens);
        // ⚠ Older binaries after a raise: refused, whoever asks.
        let w = why(judge(r80, &carried("7.0.30", &["6.0", "7.0"]), &says("8.0")));
        assert!(w.contains("data is compatible with 8.0") && w.contains("never opens data that a newer one has taken over"), "{w}");
        // ⚠ Older binaries BEFORE the raise: the data reads 7.0, and the version that runs may raise
        // it to 8.0 until it is stopped. Refused all the same.
        let w = why(judge(r80, &carried("7.0.30", &["6.0", "7.0"]), &says("7.0")));
        assert!(w.contains("may raise this server's data to 8.0"), "{w}");
        // Another release while the server says nothing (it is stopped, or older than this routine).
        let w = why(judge(r70, &carried("8.0.4", &["7.0", "8.0"]), &silent));
        assert!(w.contains("did not say which version its data is compatible with"), "{w}");
        // The home that runs does not name its database: the data alone decides.
        assert_eq!(judge(None, &carried("8.0.4", &["7.0", "8.0"]), &says("7.0")), Verdict::Opens);
        assert!(matches!(judge(None, &carried("8.0.4", &["7.0", "8.0"]), &silent), Verdict::Refused(_)));
        // A release inside the list's range that is not in it (8.2 opens 8.0 and 8.2, never 8.1).
        let w = why(judge(Some(Series(8, 1)), &carried("8.2.0", &["8.0", "8.2"]), &says("8.1")));
        assert!(w.contains("it does not open that one"), "{w}");
        // A server that supervises no database (the operator's own): the bundle's mongod is never
        // started there, so any release opens, ahead or behind, whatever the home that runs names.
        for running in [r70, r80, None] {
            for bundle in [carried("9.0.1", &["8.0", "9.0"]), carried("8.0.4", &["7.0", "8.0"]), carried("6.0.20", &["5.0", "6.0"])] {
                assert_eq!(judge(running, &bundle, &external), Verdict::Opens, "{running:?} {bundle:?}");
            }
        }
        // The three answers, for one bundle: a version, nothing said, no supervised database.
        let ahead = carried("9.0.1", &["8.0", "9.0"]);
        assert!(why(judge(r70, &ahead, &says("7.0"))).contains("more than one release ahead"));
        assert!(why(judge(r70, &ahead, &silent)).contains("did not say"));
        assert_eq!(judge(r70, &ahead, &external), Verdict::Opens);
        // What a database gives for its data is a version or nothing said, never a guess.
        assert_eq!((Data::said("7.0"), Data::said("7.0.30"), Data::said("")), (Data::Says(Series(7, 0)), Data::NotSaid, Data::NotSaid));
    }

    fn home(mongod: Option<&str>, opens: Option<&[&str]>) -> HomeManifest {
        HomeManifest { name: "lgr-server".into(), version: "1.0.0".into(), target: crate::install::this_target().into(), commit: None, supto: None, mongod: mongod.map(Into::into), mongod_opens: opens.map(|o| o.iter().map(|s| s.to_string()).collect()), files: 1, bytes: 1 }
    }

    #[test]
    fn what_a_home_carries_is_read_from_its_own_manifest() {
        assert_eq!(Carried::of(&home(Some("7.0.30"), Some(&["6.0", "7.0"]))), Ok(Some(carried("7.0.30", &["6.0", "7.0"]))));
        // A home from before the list: its own release only.
        assert_eq!(Carried::of(&home(Some("7.0.30"), None)), Ok(Some(carried("7.0.30", &["7.0"]))));
        // Its own release is always among them, and the list is in order.
        assert_eq!(Carried::of(&home(Some("8.0.4"), Some(&["7.0"]))), Ok(Some(carried("8.0.4", &["7.0", "8.0"]))));
        assert_eq!(Carried::of(&home(Some("8.2.0"), Some(&["8.2", "8.0"]))), Ok(Some(carried("8.2.0", &["8.0", "8.2"]))));
        // A hand-made home names none: not judged.
        assert_eq!(Carried::of(&home(None, None)), Ok(None));
        assert_eq!(Carried::of(&home(Some(""), None)), Ok(None));
        // One that cannot be read is a refusal, never a guess.
        assert!(Carried::of(&home(Some("latest"), None)).unwrap_err().contains("not one"));
        assert!(Carried::of(&home(Some("8.0.4"), Some(&["7.0", "8"]))).unwrap_err().contains("not one"));
        // As `HOME.json` says it: the list, a home from before it, and a list of one that a JSON
        // round trip turned into a bare value.
        let read = |json: &str| Carried::of(&serde_json::from_str::<HomeManifest>(json).unwrap()).unwrap().map(|c| c.opens);
        let said = |rest: &str| format!(r#"{{ "name": "lgr-server", "version": "1.0.0", "target": "x", "files": 1, "bytes": 1, "bun": "1.4.4", "chrome": null {rest} }}"#);
        assert_eq!(read(&said(r#", "mongod": "7.0.30", "mongodOpens": ["6.0", "7.0"]"#)), Some(vec![Series(6, 0), Series(7, 0)]));
        assert_eq!(read(&said(r#", "mongod": "7.0.30""#)), Some(vec![Series(7, 0)]));
        assert_eq!(read(&said(r#", "mongod": "7.0.30", "mongodOpens": null"#)), Some(vec![Series(7, 0)]));
        assert_eq!(read(&said(r#", "mongod": "8.0.4", "mongodOpens": "8.0""#)), Some(vec![Series(8, 0)]));
        assert_eq!(read(&said("")), None);
    }

    /// The refusal against homes on disk, as the helper asks it: and it changes nothing.
    #[test]
    fn a_refusal_reads_two_manifests_and_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        let lay = |version: &str, mongod: Option<&str>, opens: Option<&[&str]>| {
            let d = root.version_dir(version);
            std::fs::create_dir_all(&d).unwrap();
            let h = HomeManifest { version: version.into(), ..home(mongod, opens) };
            std::fs::write(d.join("HOME.json"), serde_json::to_string(&h).unwrap()).unwrap();
        };
        lay("1.0.0", Some("7.0.30"), Some(&["6.0", "7.0"]));
        lay("1.0.1", Some("7.0.31"), Some(&["6.0", "7.0"]));
        lay("1.1.0", Some("8.0.4"), Some(&["7.0", "8.0"]));
        lay("1.2.0", Some("9.0.1"), Some(&["8.0", "9.0"]));
        lay("0.9.0", None, None);
        let before = snapshot(dir.path());
        let never = || -> Data { panic!("not asked") };
        assert_eq!(refusal(&root, "1.0.0", "1.0.1", &never), None);
        assert_eq!(refusal(&root, "1.0.0", "1.1.0", &|| Data::said("7.0")), None);
        assert!(refusal(&root, "1.0.0", "1.2.0", &|| Data::said("7.0")).unwrap().contains("more than one release ahead"));
        assert!(refusal(&root, "1.0.0", "1.1.0", &|| Data::NotSaid).unwrap().contains("did not say"));
        // No supervised database: the same bundle, two releases ahead, is not refused.
        assert_eq!(refusal(&root, "1.0.0", "1.2.0", &|| Data::NotSupervised), None);
        // A bundle that names no database is not judged, and one that is not there is refused.
        assert_eq!(refusal(&root, "1.0.0", "0.9.0", &never), None);
        assert!(refusal(&root, "1.0.0", "3.0.0", &never).unwrap().contains("HOME.json cannot be read"));
        assert_eq!(snapshot(dir.path()), before, "judging wrote or removed something");
    }

    /// Every file under `dir`, with its bytes.
    fn snapshot(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
        let mut out = Vec::new();
        let mut todo = vec![dir.to_path_buf()];
        while let Some(d) = todo.pop() {
            for e in std::fs::read_dir(&d).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    todo.push(p);
                } else {
                    out.push((p.clone(), std::fs::read(&p).unwrap()));
                }
            }
        }
        out.sort();
        out
    }
}
