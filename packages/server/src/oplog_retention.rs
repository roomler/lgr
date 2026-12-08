//! FR-20.15 (plan step P1-2): a master's oplog keeps at least thirty days of writes, by mongod's own
//! minimum retention, and gives them up only while the disk under the database is short of room.
//!
//! - **The mechanism.** mongod keeps every oplog entry younger than its minimum retention, whatever
//!   the oplog's size (`--oplogMinRetentionHours` at start, `replSetResizeOplog` while it runs). The
//!   oplog grows past its cap while its entries are younger, and nothing measures a write rate or
//!   guesses a size. A database made with the old 2 GB oplog comes under it at its next start, with
//!   nothing resized by hand.
//! - **Every start carries the minimum** ([`start_args`]), whatever the disk says. mongod forgets a
//!   run-time value when it restarts, and the supervisor restarts it from the one spec it made at
//!   boot (a crash, `lgr-server restart mongod`). ⚠ A spec without the minimum lets the first writes
//!   after such a restart cut everything past the cap before a pass can take it up again: the thirty
//!   days are gone, and the next pass reads "kept". With it, a restart is a growth window of at most
//!   one pass, and the routine's first answered pass gives the minimum up when the disk says so.
//! - **The floor.** That growth has no bound of its own, so the disk is the bound. Under the larger
//!   of 10 GiB and a tenth of the volume free, the minimum is given up (0): mongod cuts the oplog
//!   back to its cap as it is next written, and the status says so. It is taken up again only once
//!   the larger of 20 GiB and a fifth of the volume is free, so a disk at the edge does not flap.
//!   ⚠ A cut does not give the file's space back (mongod reuses it for later writes): giving up stops
//!   the growth, it frees nothing.
//! - **Free space that cannot be read** keeps the minimum only while a reading this run made, no
//!   older than [`STANDS`], left room above the floor; otherwise it is given up (`disk_unknown`).
//!   One failed read must not cut the history (a give-up cuts it at the next write, for good), and a
//!   disk that cannot be read must not be written to without a bound. The reading is held in memory
//!   only. A run that has read none yet reads [`FIRST_TRIES`] times, [`SOON`] apart, before it gives
//!   the minimum up on no reading at all ([`read_disk`]).
//! - **Held against the database.** Every pass reads what mongod keeps NOW
//!   (`serverStatus().oplogTruncation.oplogMinRetentionHours`, absent while 0: `getCmdLineOpts` names
//!   only the start's flag) and sends only when the rule's answer differs. Nothing is remembered on
//!   disk, where a restored disk could contradict it.
//! - The window that is measured (`mongod::OplogWindow`) stays the truth, and the cloud's alarm under
//!   seven days is unchanged: this module says whether the thirty days are kept, and why not.

use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
// tokio's, not std's: the same clock in the field, and one a test can pause to pin the routine's own
// pause, clock and readings (`the_run_reads_soon_apart_at_its_start_then_once_a_pass_and_gives_up_past_stands`).
use tokio::time::Instant;

/// Thirty days, in hours: what the oplog keeps at least (FR-20.15).
pub const WANT_HOURS: f64 = 720.0;
const GIB: u64 = 1 << 30;
/// mongod keeps the value as a double: anything this close is the same value.
const SAME: f64 = 0.01;
/// How often the rule is held. Short, because a restart brings the start's minimum back and only
/// the next pass gives it up when the disk says so: one pass is the growth window.
pub const EVERY: Duration = Duration::from_secs(15);
/// While mongod cannot be read (starting, restarting, no administrator yet), or after a change it
/// did not take: a start's first answer, and a give-up that failed, wait no whole interval.
const SOON: Duration = Duration::from_secs(5);
/// One read or one change, at most: a pass never hangs on a database that does not answer.
const LIMIT: Duration = Duration::from_secs(20);
/// How long a reading of the free space this run made stands in for one that failed.
pub const STANDS: Duration = Duration::from_secs(15 * 60);
/// How many reads of the free space a run that has read none yet makes, [`SOON`] apart, before the
/// rule is held on no reading at all: one failed read at a start must not cut the history either.
pub const FIRST_TRIES: u32 = 3;

/// Under this much free space, the thirty days are given up: the larger of 10 GiB and a tenth.
pub fn floor(total: u64) -> u64 {
    (10 * GIB).max(total / 10)
}

/// Given up, they are taken up again only at this much free: twice the floor, the larger of 20 GiB
/// and a fifth. ⚠ On a volume under 20 GiB that never happens while mongod runs: its next start
/// takes them up again, and its first pass gives them up if the disk is under the floor.
pub fn resume(total: u64) -> u64 {
    (20 * GIB).max(total / 5)
}

/// What mongod is started with, at EVERY start: the minimum (see the module's notes for why never
/// without it). A start under the floor is given up by the routine's first answered pass.
pub fn start_args() -> Vec<String> {
    vec!["--oplogMinRetentionHours".to_string(), format!("{WANT_HOURS}")]
}

/// Why the rule answered as it did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// Room on the disk: kept.
    Room,
    /// Under the floor, or given up and not yet back past the margin.
    DiskLow,
    /// The free space could not be read this moment.
    DiskUnknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rule {
    pub keep: bool,
    pub why: Why,
}

/// The rule. `disk` is the data volume's free and total bytes as read this moment, `recent` the
/// last reading this run made while it is no older than [`STANDS`] (see [`Readings`]), `in_effect`
/// whether mongod keeps a minimum now, as it says itself.
/// - Read: given up under the floor, taken up again only past the margin.
/// - Not read: kept only while it is in effect and the recent reading left room above the floor.
///   Given up otherwise, and never taken up on a reading that failed.
pub fn rule(disk: Option<(u64, u64)>, recent: Option<(u64, u64)>, in_effect: bool) -> Rule {
    match disk {
        Some((free, total)) => {
            let keep = if in_effect { free >= floor(total) } else { free >= resume(total) };
            Rule { keep, why: if keep { Why::Room } else { Why::DiskLow } }
        }
        None => Rule { keep: in_effect && recent.is_some_and(|(free, total)| free >= floor(total)), why: Why::DiskUnknown },
    }
}

/// The last reading of the free space this run made, and when. Held in memory only: one written to
/// disk could be contradicted by a restored disk, and one from an earlier run says nothing of this
/// run's disk.
#[derive(Debug, Clone, Copy, Default)]
pub struct Readings(Option<((u64, u64), Instant)>);

impl Readings {
    /// Notes this moment's reading (None: it failed) and answers the one the rule may stand on when
    /// it failed: the last reading, while it is no older than [`STANDS`].
    pub fn note(&mut self, now: Option<(u64, u64)>, at: Instant) -> Option<(u64, u64)> {
        if let Some(d) = now {
            self.0 = Some((d, at));
        }
        self.0.filter(|(_, t)| at.saturating_duration_since(*t) <= STANDS).map(|(d, _)| d)
    }

    /// Whether this run has read the free space at all.
    pub fn any(&self) -> bool {
        self.0.is_some()
    }
}

/// This moment's reading of the free space. While the run has read none yet, a failed read is tried
/// again, `pause` apart, up to [`FIRST_TRIES`] reads in all: a give-up on no reading at all cuts the
/// history at the next write, so it waits for more than one failed read. Once the run has read the
/// disk, a failed read is not tried again here: the recent reading stands for it ([`Readings`]).
pub async fn read_disk(disk: &(impl Fn() -> Option<(u64, u64)> + Sync), readings: &Readings, pause: Duration) -> Option<(u64, u64)> {
    let mut reading = disk();
    let mut tries = 1;
    while reading.is_none() && !readings.any() && tries < FIRST_TRIES {
        tokio::time::sleep(pause).await;
        reading = disk();
        tries += 1;
    }
    reading
}

/// One step of the routine: this moment's reading is noted, and the rule is held on it, or on the
/// run's recent reading while it fails.
pub async fn step<D: Database>(db: &D, readings: &mut Readings, reading: Option<(u64, u64)>, at: Instant) -> Pass {
    let recent = readings.note(reading, at);
    pass(db, reading, recent).await
}

/// What the routine asks of mongod, faked in the tests; `mongod::Admin` is the real one.
pub trait Database {
    /// The minimum retention mongod keeps now, in hours, as it says itself (0 when none).
    fn hours(&self) -> impl Future<Output = Result<f64>> + Send;
    /// Sets it while mongod runs.
    fn set_hours(&self, hours: f64) -> impl Future<Output = Result<()>> + Send;
}

/// What mongod keeps, from its `serverStatus`: absent while 0.
pub fn hours_in(server_status: &mongodb::bson::Document) -> Result<f64> {
    let t = server_status.get_document("oplogTruncation").map_err(|_| anyhow!("mongod says nothing of its oplog's truncation"))?;
    Ok(match t.get("oplogMinRetentionHours") {
        None => 0.0,
        Some(v) => v.as_f64().or(v.as_i32().map(f64::from)).or(v.as_i64().map(|i| i as f64)).ok_or_else(|| anyhow!("an oplogMinRetentionHours that is not a number: {v}"))?,
    })
}

/// One pass: what mongod kept, what the rule answered, and what was sent.
#[derive(Debug, Clone, PartialEq)]
pub struct Pass {
    /// What mongod keeps after the pass (None: it could not be read).
    pub hours: Option<f64>,
    /// The rule's answer (None without mongod's value: no answer is given against a guess).
    pub rule: Option<Rule>,
    /// This moment's reading of the free space (None: it failed).
    pub disk: Option<(u64, u64)>,
    /// The value sent this pass.
    pub sent: Option<f64>,
    pub error: Option<String>,
}

async fn within<T>(asked: impl Future<Output = Result<T>>) -> Result<T> {
    tokio::time::timeout(LIMIT, asked).await.unwrap_or_else(|_| Err(anyhow!("no answer within {} s", LIMIT.as_secs())))
}

/// Holds the rule once, against what mongod says it keeps now, never against what was sent before.
/// `disk` is this moment's reading, `recent` what [`Readings::note`] answered for it.
pub async fn pass<D: Database>(db: &D, disk: Option<(u64, u64)>, recent: Option<(u64, u64)>) -> Pass {
    let now = match within(db.hours()).await {
        Ok(h) => h,
        Err(e) => return Pass { hours: None, rule: None, disk, sent: None, error: Some(format!("{e:#}")) },
    };
    let r = rule(disk, recent, now > SAME);
    let want = if r.keep { WANT_HOURS } else { 0.0 };
    if (now - want).abs() < SAME {
        return Pass { hours: Some(now), rule: Some(r), disk, sent: None, error: None };
    }
    match within(db.set_hours(want)).await {
        Ok(()) => Pass { hours: Some(want), rule: Some(r), disk, sent: Some(want), error: None },
        Err(e) => Pass { hours: Some(now), rule: Some(r), disk, sent: None, error: Some(format!("{e:#}")) },
    }
}

fn kept(hours: f64) -> bool {
    hours >= WANT_HOURS - SAME
}

/// Why the thirty days are not kept, or may not stay so. `answered`: whether mongod answered any
/// pass of this run, which tells a start that is still being checked from a database that stopped
/// answering.
/// - `checking`: no answer yet since the routine started. Not an alarm.
/// - `unreadable`: mongod answered before, and does not now.
/// - `disk_low`: under the floor, or given up and not back past the margin. With `kept` true, the
///   give-up failed (the error says how): the history may still grow, and it is tried again.
/// - `disk_unknown`: the free space cannot be read this moment. With `kept` true, they are kept on
///   a recent reading, or the give-up failed (an error is set).
/// - `command_failed`: mongod did not take a change the disk allowed (the error says why).
fn reason(p: &Pass, answered: bool) -> Option<&'static str> {
    if p.hours.is_none() {
        return Some(if answered { "unreadable" } else { "checking" });
    }
    match p.rule.map(|r| r.why) {
        Some(Why::DiskLow) => Some("disk_low"),
        Some(Why::DiskUnknown) => Some("disk_unknown"),
        _ if p.error.is_some() => Some("command_failed"),
        _ => None,
    }
}

/// The supervisor's status of the routine (`oplogRetention`): whether the thirty days are kept (null
/// while mongod cannot be read), why not, and the disk the rule read.
pub fn status_of(p: &Pass, answered: bool, at: &str) -> Value {
    let total = p.disk.map(|d| d.1);
    json!({
        "wantHours": WANT_HOURS,
        "hours": p.hours,
        "kept": p.hours.map(kept),
        "reason": reason(p, answered),
        "freeBytes": p.disk.map(|d| d.0),
        "totalBytes": total,
        "floorBytes": total.map(floor),
        "resumeBytes": total.map(resume),
        "error": p.error,
        "checkedAt": at,
    })
}

/// What the health frame says of it: the state and its reason. The error, which may name a path,
/// stays on the machine's own page.
pub fn for_health(s: &Value) -> Value {
    if !s.is_object() {
        return Value::Null;
    }
    json!({ "kept": s["kept"], "reason": s["reason"], "hours": s["hours"], "freeBytes": s["freeBytes"], "floorBytes": s["floorBytes"] })
}

/// The last pass's status, and the run that wrote it: a run that ends clears only its own.
static STATUS: Mutex<(u64, Value)> = Mutex::new((0, Value::Null));
static RUNS: AtomicU64 = AtomicU64::new(0);

/// The routine's status for `Supervisor::status`: null while it does not run (no supervised mongod).
pub fn status() -> Value {
    STATUS.lock().unwrap_or_else(|p| p.into_inner()).1.clone()
}

fn publish(run: u64, s: Value) {
    *STATUS.lock().unwrap_or_else(|e| e.into_inner()) = (run, s);
}

struct Clear(u64);

impl Drop for Clear {
    fn drop(&mut self) {
        let mut s = STATUS.lock().unwrap_or_else(|p| p.into_inner());
        if s.0 == self.0 {
            *s = (self.0, Value::Null);
        }
    }
}

fn say(p: &Pass, answered: bool) {
    let (free, total) = p.disk.map_or((None, None), |d| (Some(d.0 >> 30), Some(d.1)));
    let (floor_gib, resume_gib) = (total.map(|t| floor(t) >> 30), total.map(|t| resume(t) >> 30));
    match (p.hours.map(kept), reason(p, answered), &p.error) {
        (None, Some("checking"), _) => tracing::info!("the oplog's minimum retention is held once the database answers"),
        (None, _, e) => tracing::warn!(error = e.as_deref().unwrap_or(""), "the oplog's minimum retention could not be read: tried again"),
        (Some(true), Some("disk_low" | "disk_unknown"), Some(e)) => tracing::error!(
            error = %e,
            free_gib = free,
            floor_gib,
            "the oplog's thirty days could not be given up while the data's disk is short of room or cannot be read: the oplog may still grow, tried again"
        ),
        (Some(_), _, Some(e)) => tracing::error!(error = %e, hours = p.hours, "the oplog's minimum retention could not be changed: tried again"),
        (Some(true), None, None) => tracing::info!("the oplog keeps at least thirty days of writes"),
        (Some(true), Some(_), None) => tracing::warn!(
            stands_secs = STANDS.as_secs(),
            "the free space under the database cannot be read: the oplog keeps its thirty days on a recent reading, and gives them up if that lasts"
        ),
        (Some(false), Some("disk_low"), None) => tracing::warn!(
            free_gib = free,
            floor_gib,
            resume_gib,
            "the data's disk is short of room: the oplog no longer keeps thirty days, and is cut back to its size as it is written"
        ),
        (Some(false), Some("disk_unknown"), None) => tracing::warn!(
            "the free space under the database cannot be read, and no recent reading left room: the oplog no longer keeps thirty days, and is cut back to its size as it is written"
        ),
        (Some(false), _, None) => tracing::warn!(hours = p.hours, "the oplog does not keep thirty days"),
    }
}

/// The routine, for as long as the supervisor runs a mongod: started with it, it says `checking`
/// until mongod first answers, holds the rule at that first answer, then every [`EVERY`], and
/// sooner while mongod cannot be read or did not take a change. Logs when the state changes, never
/// every pass.
pub async fn run<D: Database + Send + Sync + 'static>(db: Arc<D>, disk: impl Fn() -> Option<(u64, u64)> + Send + Sync + 'static) {
    let me = RUNS.fetch_add(1, Ordering::Relaxed) + 1;
    let _clear = Clear(me);
    publish(me, status_of(&Pass { hours: None, rule: None, disk: None, sent: None, error: None }, false, &crate::uplink::now_iso()));
    let mut readings = Readings::default();
    let mut answered = false;
    let mut said = None;
    loop {
        let reading = read_disk(&disk, &readings, SOON).await;
        let p = step(&*db, &mut readings, reading, Instant::now()).await;
        answered |= p.hours.is_some();
        publish(me, status_of(&p, answered, &crate::uplink::now_iso()));
        if let Some(h) = p.sent {
            tracing::info!(hours = h, "the oplog's minimum retention was set");
        }
        let state = (p.hours.map(kept), reason(&p, answered), p.error.is_some());
        if said != Some(state) {
            say(&p, answered);
            said = Some(state);
        }
        tokio::time::sleep(if p.hours.is_none() || p.error.is_some() { SOON } else { EVERY }).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongod::{self, Plan};
    use mongodb::bson::{doc, Document, Timestamp};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::AtomicBool;

    /// mongod as the routine sees it: what it keeps, what it was sent, and whether it answers.
    #[derive(Default)]
    struct Fake {
        hours: Mutex<f64>,
        sent: Mutex<Vec<f64>>,
        silent: AtomicBool,
        refuses: bool,
    }

    fn fake(hours: f64) -> Fake {
        Fake { hours: Mutex::new(hours), ..Fake::default() }
    }

    impl Database for Fake {
        async fn hours(&self) -> Result<f64> {
            if self.silent.load(Ordering::Relaxed) {
                return Err(anyhow!("no answer"));
            }
            Ok(*self.hours.lock().unwrap())
        }

        async fn set_hours(&self, hours: f64) -> Result<()> {
            if self.refuses {
                return Err(anyhow!("replSetResizeOplog refused"));
            }
            self.sent.lock().unwrap().push(hours);
            *self.hours.lock().unwrap() = hours;
            Ok(())
        }
    }

    const TIB: u64 = 1024 * GIB;

    #[test]
    fn the_floor_is_ten_gib_or_a_tenth_and_the_margin_twice_that() {
        // Small volumes: the fixed amounts, up to 100 GiB where a tenth is 10 GiB.
        assert_eq!((floor(16 * GIB), resume(16 * GIB)), (10 * GIB, 20 * GIB));
        assert_eq!((floor(100 * GIB), resume(100 * GIB)), (10 * GIB, 20 * GIB));
        // Past it, the shares.
        assert_eq!((floor(500 * GIB), resume(500 * GIB)), (50 * GIB, 100 * GIB));
        assert_eq!((floor(16 * TIB), resume(16 * TIB)), (16 * TIB / 10, 16 * TIB / 5));
        // A total read as nothing still has the fixed floor.
        assert_eq!((floor(0), resume(0)), (10 * GIB, 20 * GIB));
    }

    #[test]
    fn the_rule_gives_up_under_the_floor_and_takes_up_again_only_past_the_margin() {
        // 500 GiB: the floor at 50, taken up again at 100.
        let t = 500 * GIB;
        for (free, in_effect, keep, why) in [
            (t, true, true, Why::Room),
            (50 * GIB, true, true, Why::Room),
            (50 * GIB - 1, true, false, Why::DiskLow),
            (0, true, false, Why::DiskLow),
            // Inside the margin, what is in effect stays, both ways.
            (75 * GIB, true, true, Why::Room),
            (75 * GIB, false, false, Why::DiskLow),
            (100 * GIB - 1, false, false, Why::DiskLow),
            (100 * GIB, false, true, Why::Room),
            (0, false, false, Why::DiskLow),
        ] {
            assert_eq!(rule(Some((free, t)), None, in_effect), Rule { keep, why }, "{free} bytes free of {t}, in effect: {in_effect}");
            // A reading of this moment is the only one that counts: a recent one is not looked at.
            assert_eq!(rule(Some((free, t)), Some((t, t)), in_effect), Rule { keep, why });
        }
        // A tiny volume: kept down to 10 GiB free, and not taken up again while mongod runs, since
        // 20 GiB can never be free on it.
        let tiny = 16 * GIB;
        assert!(rule(Some((10 * GIB, tiny)), None, true).keep);
        assert!(!rule(Some((10 * GIB - 1, tiny)), None, true).keep);
        assert!(!rule(Some((tiny, tiny)), None, false).keep);
        // A huge one: the shares (1.6 TiB and 3.2 TiB of 16 TiB).
        let huge = 16 * TIB;
        assert!(rule(Some((2 * TIB, huge)), None, true).keep);
        assert!(!rule(Some((TIB, huge)), None, true).keep);
        assert!(!rule(Some((3 * TIB, huge)), None, false).keep);
        assert!(rule(Some((4 * TIB, huge)), None, false).keep);
    }

    /// Review finding 1: free space that cannot be read never keeps the minimum without a bound.
    #[test]
    fn free_space_that_cannot_be_read_keeps_the_minimum_only_on_a_recent_reading_that_left_room() {
        let t = 100 * GIB;
        let (roomy, low) = ((60 * GIB, t), (5 * GIB, t));
        let unknown = |keep| Rule { keep, why: Why::DiskUnknown };
        // A recent reading that left room: kept, and said (`disk_unknown`).
        assert_eq!(rule(None, Some(roomy), true), unknown(true));
        // Inside the margin while in effect: the reading left room above the floor.
        assert_eq!(rule(None, Some((15 * GIB, t)), true), unknown(true));
        // A recent reading under the floor, or none: given up.
        assert_eq!(rule(None, Some(low), true), unknown(false));
        assert_eq!(rule(None, None, true), unknown(false));
        // Already given up: never taken up on a reading that failed, however roomy the last one.
        assert_eq!(rule(None, Some(roomy), false), unknown(false));
        assert_eq!(rule(None, None, false), unknown(false));

        // What a reading stands for, and how long: this run's last one, no older than fifteen minutes.
        let t0 = Instant::now();
        let mut r = Readings::default();
        assert_eq!(r.note(None, t0), None, "no reading yet: a fresh start with a disk it cannot read");
        assert_eq!(r.note(Some(roomy), t0), Some(roomy));
        assert_eq!(r.note(None, t0 + STANDS), Some(roomy), "recent");
        assert_eq!(r.note(None, t0 + STANDS + Duration::from_secs(1)), None, "stale");
        // A new reading starts the clock again, and a failed one never replaces it.
        let t1 = t0 + STANDS * 2;
        assert_eq!(r.note(Some(low), t1), Some(low));
        assert_eq!(r.note(None, t1 + Duration::from_secs(60)), Some(low));
    }

    #[test]
    fn every_start_carries_the_minimum_whatever_the_disk() {
        assert_eq!(start_args(), vec!["--oplogMinRetentionHours".to_string(), "720".to_string()]);
    }

    #[tokio::test]
    async fn every_pass_holds_the_rule_against_what_mongod_says_not_what_was_sent() {
        let roomy = Some((60 * GIB, 100 * GIB));
        let margin = Some((15 * GIB, 100 * GIB));
        let low = Some((5 * GIB, 100 * GIB));
        // An old database, started without the minimum: taken up.
        let db = fake(0.0);
        let p = pass(&db, roomy, roomy).await;
        assert_eq!((p.hours, p.sent, p.error), (Some(WANT_HOURS), Some(WANT_HOURS), None));
        // Held: nothing is sent while mongod keeps what the rule says.
        assert_eq!(pass(&db, roomy, roomy).await.sent, None);
        assert_eq!(pass(&db, margin, margin).await.sent, None);
        // Under the floor: given up, and it stays given up inside the margin.
        let p = pass(&db, low, low).await;
        assert_eq!((p.hours, p.sent, p.rule), (Some(0.0), Some(0.0), Some(Rule { keep: false, why: Why::DiskLow })));
        assert_eq!(pass(&db, margin, margin).await.sent, None);
        // The restart trap: mongod comes back with the start's minimum while the rule says given up.
        // What mongod says is read, not what was sent: the next pass puts it back to 0.
        *db.hours.lock().unwrap() = WANT_HOURS;
        assert_eq!(pass(&db, low, low).await.sent, Some(0.0));
        // Past the margin: taken up again.
        assert_eq!(pass(&db, roomy, roomy).await.sent, Some(WANT_HOURS));
        // A value set by hand counts as in effect, and is held to the thirty days or given up.
        *db.hours.lock().unwrap() = 24.0;
        assert_eq!(pass(&db, margin, margin).await.sent, Some(WANT_HOURS));
        *db.hours.lock().unwrap() = 2000.0;
        assert_eq!(pass(&db, roomy, roomy).await.sent, Some(WANT_HOURS));
        *db.hours.lock().unwrap() = 2000.0;
        assert_eq!(pass(&db, low, low).await.sent, Some(0.0));
        assert_eq!(*db.sent.lock().unwrap(), vec![WANT_HOURS, 0.0, 0.0, WANT_HOURS, WANT_HOURS, WANT_HOURS, 0.0]);
    }

    /// Review finding 1, against a database: each case of free space that cannot be read.
    #[tokio::test]
    async fn a_disk_that_cannot_be_read_gives_the_minimum_up_unless_a_recent_reading_left_room() {
        let roomy = Some((60 * GIB, 100 * GIB));
        let low = Some((5 * GIB, 100 * GIB));
        let t0 = Instant::now();
        // A recent reading that left room: kept, nothing sent, and said.
        let db = fake(WANT_HOURS);
        let mut r = Readings::default();
        r.note(roomy, t0);
        let p = pass(&db, None, r.note(None, t0 + Duration::from_secs(60))).await;
        assert_eq!((p.hours, p.sent, p.rule), (Some(WANT_HOURS), None, Some(Rule { keep: true, why: Why::DiskUnknown })));
        assert_eq!(status_of(&p, true, "t")["reason"], json!("disk_unknown"));
        // A stale one: given up, and said.
        let p = pass(&db, None, r.note(None, t0 + STANDS + Duration::from_secs(1))).await;
        assert_eq!((p.hours, p.sent), (Some(0.0), Some(0.0)));
        let s = status_of(&p, true, "t");
        assert_eq!((&s["kept"], &s["reason"]), (&json!(false), &json!("disk_unknown")));
        // None at all (a fresh start on a disk it cannot read): given up at the first pass.
        let db = fake(WANT_HOURS);
        let p = pass(&db, None, Readings::default().note(None, t0)).await;
        assert_eq!((p.hours, p.sent), (Some(0.0), Some(0.0)));
        // A recent reading under the floor: given up.
        let db = fake(WANT_HOURS);
        let mut r = Readings::default();
        r.note(low, t0);
        assert_eq!(pass(&db, None, r.note(None, t0)).await.sent, Some(0.0));
        // Already given up: it stays so, whatever the last reading said, and nothing is sent.
        let db = fake(0.0);
        let mut r = Readings::default();
        r.note(roomy, t0);
        let p = pass(&db, None, r.note(None, t0)).await;
        assert_eq!((p.hours, p.sent, p.rule), (Some(0.0), None, Some(Rule { keep: false, why: Why::DiskUnknown })));
        assert!(db.sent.lock().unwrap().is_empty());
    }

    /// Review round 2, finding 1: the routine's own step, which the table and `pass` cannot see. It
    /// notes each reading and stands on the run's recent one while a read fails, until that is stale.
    #[tokio::test]
    async fn a_step_stands_on_the_runs_recent_reading_and_gives_up_once_it_is_stale() {
        let (roomy, low) = ((60 * GIB, 100 * GIB), (5 * GIB, 100 * GIB));
        let t0 = Instant::now();
        let db = fake(WANT_HOURS);
        let mut r = Readings::default();
        assert_eq!(step(&db, &mut r, Some(roomy), t0).await.rule, Some(Rule { keep: true, why: Why::Room }));
        // Failed reads within STANDS of the last one: kept on it, nothing sent.
        for after in [Duration::from_secs(15), Duration::from_secs(60), STANDS] {
            let p = step(&db, &mut r, None, t0 + after).await;
            assert_eq!((p.hours, p.sent, p.rule), (Some(WANT_HOURS), None, Some(Rule { keep: true, why: Why::DiskUnknown })), "{after:?}");
        }
        assert!(db.sent.lock().unwrap().is_empty(), "nothing given up while the reading is recent");
        // Past STANDS: given up, once.
        assert_eq!(step(&db, &mut r, None, t0 + STANDS + Duration::from_secs(1)).await.sent, Some(0.0));
        assert_eq!(step(&db, &mut r, None, t0 + STANDS + Duration::from_secs(16)).await.sent, None);
        // The disk read again with room: given up, it is taken up only past the margin (the table's).
        assert_eq!(step(&db, &mut r, Some(roomy), t0 + STANDS + Duration::from_secs(31)).await.sent, Some(WANT_HOURS));
        // A reading under the floor gives up at once, and a failed read after it stays given up.
        assert_eq!(step(&db, &mut r, Some(low), t0 + STANDS + Duration::from_secs(46)).await.sent, Some(0.0));
        assert_eq!(step(&db, &mut r, None, t0 + STANDS + Duration::from_secs(61)).await.sent, None);
        assert_eq!(*db.sent.lock().unwrap(), vec![0.0, WANT_HOURS, 0.0]);
    }

    /// Review round 2, finding 2: a run's first read of the free space that fails is tried again before
    /// the rule may give the minimum up on no reading at all; once the run has read it, never.
    #[tokio::test]
    async fn a_run_that_has_read_nothing_yet_reads_the_disk_again_before_it_gives_up() {
        let roomy = (60 * GIB, 100 * GIB);
        let reads = AtomicU64::new(0);
        // One failed read at a start, then the disk answers: that reading is used.
        let flaky = || (reads.fetch_add(1, Ordering::Relaxed) > 0).then_some(roomy);
        assert_eq!(read_disk(&flaky, &Readings::default(), Duration::ZERO).await, Some(roomy));
        assert_eq!(reads.load(Ordering::Relaxed), 2);
        // A disk that never answers: FIRST_TRIES reads, then none, and the step gives up (said).
        reads.store(0, Ordering::Relaxed);
        let never = || {
            reads.fetch_add(1, Ordering::Relaxed);
            None
        };
        let mut r = Readings::default();
        let reading = read_disk(&never, &r, Duration::ZERO).await;
        assert_eq!((reading, reads.load(Ordering::Relaxed)), (None, u64::from(FIRST_TRIES)));
        let db = fake(WANT_HOURS);
        let p = step(&db, &mut r, reading, Instant::now()).await;
        assert_eq!((p.sent, status_of(&p, true, "t")["reason"].clone()), (Some(0.0), json!("disk_unknown")));
        // Once the run has read the disk, a failed read is read once: the recent reading stands for it.
        let mut r = Readings::default();
        r.note(Some(roomy), Instant::now());
        reads.store(0, Ordering::Relaxed);
        assert_eq!(read_disk(&never, &r, Duration::ZERO).await, None);
        assert_eq!(reads.load(Ordering::Relaxed), 1);
        // The pause between the tries is real: the routine passes SOON, never a busy loop.
        reads.store(0, Ordering::Relaxed);
        let started = Instant::now();
        assert_eq!(read_disk(&never, &Readings::default(), Duration::from_millis(50)).await, None);
        assert!(started.elapsed() >= Duration::from_millis(100), "{:?}", started.elapsed());
    }

    /// The tests that start the routine share its one status: one at a time.
    static ONE_RUN: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();

    async fn one_run() -> tokio::sync::MutexGuard<'static, ()> {
        ONE_RUN.get_or_init(|| tokio::sync::Mutex::new(())).lock().await
    }

    /// Review rounds 2 and 3, finding 1: the run itself, on tokio's paused clock, which pins what only
    /// `run` decides: the pause between reads, the clock it hands `step`, and the one `Readings` it
    /// keeps across passes. At a start whose disk cannot be read, the reads come SOON apart (0, 5 and
    /// 10 s), and the third, which leaves room, is used: nothing is given up. From then on there is one
    /// read a pass, every EVERY, and each failed one stands on that reading until it is older than
    /// STANDS: the first pass past that gives the minimum up, once.
    #[tokio::test(start_paused = true)]
    async fn the_run_reads_soon_apart_at_its_start_then_once_a_pass_and_gives_up_past_stands() {
        let _one = one_run().await;
        let t0 = Instant::now();
        let reads = Arc::new(Mutex::new(Vec::<u64>::new()));
        let log = reads.clone();
        let db = Arc::new(fake(WANT_HOURS));
        // Reads 1 and 2 fail, read 3 leaves room, and every read after it fails.
        let task = tokio::spawn(run(db.clone(), move || {
            let mut at = log.lock().unwrap();
            at.push(t0.elapsed().as_secs());
            (at.len() == 3).then_some((60 * GIB, 100 * GIB))
        }));
        let state = || (status()["kept"].clone(), status()["reason"].clone());
        tokio::time::sleep_until(t0 + Duration::from_secs(11)).await;
        assert_eq!(*reads.lock().unwrap(), vec![0, 5, 10], "three reads SOON apart at the start");
        assert_eq!(state(), (json!(true), Value::Null));
        tokio::time::sleep_until(t0 + Duration::from_secs(41)).await;
        assert_eq!(*reads.lock().unwrap(), vec![0, 5, 10, 25, 40], "once the run has read the disk, one read a pass");
        assert_eq!(state(), (json!(true), json!("disk_unknown")), "a failed read stands on the run's reading");
        // The reading was made at 10 s. It stands through the pass at 10 s + STANDS (910 s), and the
        // pass after that one (925 s) gives the minimum up.
        tokio::time::sleep_until(t0 + Duration::from_secs(911)).await;
        assert!(db.sent.lock().unwrap().is_empty(), "given up before the reading was stale: {:?}", db.sent.lock().unwrap());
        tokio::time::sleep_until(t0 + Duration::from_secs(926)).await;
        assert_eq!(*db.sent.lock().unwrap(), vec![0.0]);
        assert_eq!(state(), (json!(false), json!("disk_unknown")));
        task.abort();
        let _ = task.await;
    }

    #[tokio::test]
    async fn a_mongod_that_does_not_answer_or_refuses_is_said_and_nothing_else_changes() {
        let roomy = Some((60 * GIB, 100 * GIB));
        let low = Some((5 * GIB, 100 * GIB));
        let db = Fake { silent: AtomicBool::new(true), ..fake(WANT_HOURS) };
        let p = pass(&db, low, low).await;
        assert_eq!((p.hours, p.rule, p.sent), (None, None, None));
        assert!(db.sent.lock().unwrap().is_empty());
        // Before mongod answered this run: being checked, which is no alarm. After: an alarm.
        let s = status_of(&p, false, "t");
        assert_eq!((&s["kept"], &s["reason"], &s["error"]), (&Value::Null, &json!("checking"), &json!("no answer")));
        let s = status_of(&p, true, "t");
        assert_eq!((&s["kept"], &s["reason"], &s["error"]), (&Value::Null, &json!("unreadable"), &json!("no answer")));
        // A give-up refused under the floor: still kept, said with the disk's reason and the error.
        let db = Fake { refuses: true, ..fake(WANT_HOURS) };
        let p = pass(&db, low, low).await;
        assert_eq!((p.hours, p.sent), (Some(WANT_HOURS), None));
        let s = status_of(&p, true, "t");
        assert_eq!((&s["kept"], &s["reason"], &s["error"]), (&json!(true), &json!("disk_low"), &json!("replSetResizeOplog refused")));
        // A raise refused with room on the disk: a reason of its own, the error only as detail.
        let db = Fake { refuses: true, ..fake(0.0) };
        let p = pass(&db, roomy, roomy).await;
        assert_eq!((p.hours, p.sent), (Some(0.0), None));
        let s = status_of(&p, true, "t");
        assert_eq!((&s["kept"], &s["reason"], &s["error"]), (&json!(false), &json!("command_failed"), &json!("replSetResizeOplog refused")));
    }

    #[test]
    fn what_mongod_keeps_is_read_from_its_server_status() {
        assert_eq!(hours_in(&doc! { "oplogTruncation": { "truncateCount": 0 } }).unwrap(), 0.0);
        assert_eq!(hours_in(&doc! { "oplogTruncation": { "oplogMinRetentionHours": 720.0 } }).unwrap(), 720.0);
        assert_eq!(hours_in(&doc! { "oplogTruncation": { "oplogMinRetentionHours": 24 } }).unwrap(), 24.0);
        // No oplog at all (not a replica set): not read as "none kept".
        assert!(hours_in(&doc! { "ok": 1 }).is_err());
    }

    #[test]
    fn the_status_says_when_thirty_days_are_not_kept_and_why() {
        let low = Pass { hours: Some(0.0), rule: Some(Rule { keep: false, why: Why::DiskLow }), disk: Some((5 * GIB, 100 * GIB)), sent: Some(0.0), error: None };
        assert_eq!(
            status_of(&low, true, "2026-12-06T10:00:00Z"),
            json!({ "wantHours": 720.0, "hours": 0.0, "kept": false, "reason": "disk_low", "freeBytes": 5 * GIB, "totalBytes": 100 * GIB, "floorBytes": 10 * GIB, "resumeBytes": 20 * GIB, "error": null, "checkedAt": "2026-12-06T10:00:00Z" })
        );
        let kept = Pass { hours: Some(WANT_HOURS), rule: Some(Rule { keep: true, why: Why::Room }), disk: Some((60 * GIB, 100 * GIB)), sent: None, error: None };
        let s = status_of(&kept, true, "t");
        assert_eq!((&s["kept"], &s["reason"]), (&json!(true), &Value::Null));
        let unknown = Pass { hours: Some(WANT_HOURS), rule: Some(Rule { keep: true, why: Why::DiskUnknown }), disk: None, sent: None, error: None };
        let s = status_of(&unknown, true, "t");
        assert_eq!((&s["kept"], &s["reason"], &s["freeBytes"], &s["floorBytes"]), (&json!(true), &json!("disk_unknown"), &Value::Null, &Value::Null));
    }

    #[test]
    fn the_health_frame_carries_the_state_as_a_new_field_and_every_other_field_as_before() {
        let low = Pass { hours: Some(0.0), rule: Some(Rule { keep: false, why: Why::DiskLow }), disk: Some((5 * GIB, 100 * GIB)), sent: None, error: Some("a path".into()) };
        let before = json!({ "uptimeSecs": 5, "children": [{ "name": "mongod", "state": "running", "failures": 0 }], "api": { "ok": true } });
        let mut with = before.clone();
        with["oplogRetention"] = status_of(&low, true, "t");
        let machine = crate::uplink::Machine { disk: Some((5 * GIB, 100 * GIB)), oplog_window_secs: Some(3 * 86_400) };
        let mut old = crate::uplink::health_frame(&before, machine, None);
        let mut new = crate::uplink::health_frame(&with, machine, None);
        assert_eq!(new["oplogRetention"], json!({ "kept": false, "reason": "disk_low", "hours": 0.0, "freeBytes": 5 * GIB, "floorBytes": 10 * GIB }));
        // A supervisor that does not run it says null.
        assert!(old["oplogRetention"].is_null());
        // The window the cloud's alarm reads, and every other field, as before (the clock aside).
        assert_eq!(new["oplogWindowSecs"], json!(3 * 86_400));
        for f in [&mut old, &mut new] {
            let f = f.as_object_mut().unwrap();
            f.remove("clock");
            f.remove("oplogRetention");
        }
        assert_eq!(old, new);
    }

    #[tokio::test]
    async fn the_routine_says_each_pass_and_a_run_that_ends_clears_only_its_own() {
        let _one = one_run().await;
        async fn until(what: impl Fn(&Value) -> bool) -> Value {
            for _ in 0..500 {
                let s = status();
                if what(&s) {
                    return s;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("never said: {}", status());
        }
        // Started before its mongod answers: being checked, never an alarm.
        let silent = Arc::new(Fake { silent: AtomicBool::new(true), ..fake(WANT_HOURS) });
        let early = tokio::spawn(run(silent.clone(), || Some((60 * GIB, 100 * GIB))));
        let s = until(|s| s["error"] == json!("no answer")).await;
        assert_eq!((&s["kept"], &s["reason"]), (&Value::Null, &json!("checking")));
        early.abort();
        let _ = early.await;
        assert!(status().is_null());

        let first = tokio::spawn(run(Arc::new(fake(0.0)), || Some((60 * GIB, 100 * GIB))));
        let s = until(|s| s["kept"] == json!(true)).await;
        assert_eq!((&s["hours"], &s["reason"]), (&json!(WANT_HOURS), &Value::Null));
        // A new round's run, before the old one is gone: the old one's end leaves the new one's status.
        let second = tokio::spawn(run(Arc::new(fake(WANT_HOURS)), || Some((5 * GIB, 100 * GIB))));
        until(|s| s["kept"] == json!(false)).await;
        first.abort();
        let _ = first.await;
        assert_eq!(status()["reason"], json!("disk_low"));
        second.abort();
        let _ = second.await;
        assert!(status().is_null());
    }

    fn real_mongod() -> Option<PathBuf> {
        // ⚠ Empty is unset: a CI step that exported what `ls` found exported "" when it found nothing.
        std::env::var_os("LGR_SERVER_TEST_MONGOD").filter(|v| !v.is_empty()).map(PathBuf::from)
    }

    fn free_port() -> u16 {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    }

    fn plan_in(dir: &Path, binary: PathBuf, oplog_mb: u64) -> Plan {
        Plan {
            binary,
            port: free_port(),
            dbpath: dir.join("db"),
            keyfile: dir.join("keys").join("mongo.keyfile"),
            secrets: dir.join("keys").join("mongo.env"),
            log: dir.join("logs").join("mongod.log"),
            cache_gb: 0.25,
            oplog_mb,
        }
    }

    /// The oplog's first entry, its size and the size it is capped at, in bytes.
    async fn oplog(admin: &mongodb::Client) -> (Timestamp, i64, i64) {
        let coll = admin.database("local").collection::<Document>("oplog.rs");
        let mut s = coll.aggregate(vec![doc! { "$collStats": { "storageStats": {} } }]).await.unwrap();
        let d = futures_util::StreamExt::next(&mut s).await.unwrap().unwrap();
        let st = d.get_document("storageStats").unwrap();
        let n = |k: &str| st.get(k).and_then(|v| v.as_i64().or(v.as_i32().map(i64::from)).or(v.as_f64().map(|f| f as i64))).unwrap();
        let first = coll.find_one(doc! {}).sort(doc! { "$natural": 1 }).projection(doc! { "ts": 1 }).await.unwrap().unwrap().get_timestamp("ts").unwrap();
        (first, n("size"), n("maxSize"))
    }

    /// Bytes that do not compress, so that a size on disk means something.
    fn noise(n: usize) -> Vec<u8> {
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        (0..n)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                x as u8
            })
            .collect()
    }

    /// Writes about `bytes` through the oplog, in documents of a mebibyte; then waits for a stable
    /// checkpoint to cover them, and writes a few more. ⚠ mongod cuts nothing a stable checkpoint has
    /// not covered, and looks again only when a write starts a new truncation marker: without both,
    /// nothing moves whatever the minimum is.
    async fn write(admin: &mongodb::Client, bytes: i64) {
        let blob = mongodb::bson::Binary { subtype: mongodb::bson::spec::BinarySubtype::Generic, bytes: noise(1 << 20) };
        let coll = admin.database("lgr").collection::<Document>("fill");
        for i in 0..(bytes / (1 << 20) + 1) {
            coll.insert_one(doc! { "i": i, "b": blob.clone() }).await.unwrap();
        }
        let oplog = admin.database("local").collection::<Document>("oplog.rs");
        let last = oplog.find_one(doc! {}).sort(doc! { "$natural": -1 }).await.unwrap().unwrap().get_timestamp("ts").unwrap();
        for _ in 0..240 {
            let rs = admin.database("admin").run_command(doc! { "replSetGetStatus": 1 }).await.unwrap();
            if rs.get_timestamp("lastStableRecoveryTimestamp").is_ok_and(|s| (s.time, s.increment) >= (last.time, last.increment)) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        for i in 0..4 {
            coll.insert_one(doc! { "i": -1 - i, "b": blob.clone() }).await.unwrap();
        }
    }

    /// Whether the oplog's first entry moves past `from` within `within`.
    async fn moves(admin: &mongodb::Client, from: Timestamp, within: Duration) -> bool {
        let start = std::time::Instant::now();
        loop {
            if oplog(admin).await.0 != from {
                return true;
            }
            if start.elapsed() > within {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    /// The supervisor's own spec, with a stable checkpoint every second instead of every minute (test
    /// only): what lets a test see a cut at once.
    fn quick(mut spec: crate::child::ChildSpec) -> crate::child::ChildSpec {
        spec.args.extend(["--syncdelay".to_string(), "1".to_string()]);
        spec
    }

    /// The test's own client, for what the routines never send (writes, the oplog's own collection),
    /// made after each start. ⚠ A client kept across a restart may be refused (211) until mongod can
    /// verify the cluster time it sends back: `mongod::Admin` gives its own up and asks again, and its
    /// own test proves that; the test's reads and writes are not what is under test.
    async fn writer(plan: &Plan) -> mongodb::Client {
        mongod::Admin::new(plan.clone()).client().await.unwrap()
    }

    /// FR-20.15 on a real mongod 7.0 made with the old size (a cap, no minimum). The routine takes the
    /// minimum up while mongod runs, and every start carries it; entries outlive the cap while the
    /// rule holds; under the floor (an injected disk reading) it is given up, said, and the cap
    /// enforced again, also after a restart that brought the start's minimum back; and a restart
    /// after the thirty days were taken up again cuts nothing (review finding 2). Every value is read
    /// back from mongod itself, through the administrator's one client the routines share, kept
    /// across the restarts as in the field (lgr#1068's flake: refused once, on CI, right after one).
    #[tokio::test]
    async fn the_oplog_keeps_its_entries_past_the_old_size_and_gives_them_up_under_the_floor_on_a_real_mongod() {
        let Some(binary) = real_mongod() else {
            eprintln!("LGR_SERVER_TEST_MONGOD not set: skipped");
            return;
        };
        let roomy = Some((600 * GIB, 1000 * GIB));
        let margin = Some((150 * GIB, 1000 * GIB));
        let low = Some((50 * GIB, 1000 * GIB));
        let dir = tempfile::tempdir().unwrap();
        let plan = plan_in(dir.path(), binary.clone(), 16);
        let bare = quick(mongod::spec(&plan).unwrap());
        let mut flagged = mongod::spec(&plan).unwrap();
        flagged.args.extend(start_args());
        let flagged = quick(flagged);
        let db = mongod::Admin::new(plan.clone());

        // The old shape, as a release from before this block starts it: the cap is enforced.
        let child = crate::child::spawn(&bare).unwrap();
        mongod::bootstrap(&plan).await.unwrap();
        let admin = writer(&plan).await;
        assert_eq!(db.hours().await.unwrap(), 0.0);
        let (first, _, max) = oplog(&admin).await;
        assert_eq!(max, 16 << 20);
        write(&admin, 2 * max).await;
        assert!(moves(&admin, first, Duration::from_secs(30)).await, "the old shape cuts at its cap");

        // The routine takes the minimum up while mongod runs: entries outlive the cap.
        let p = pass(&db, roomy, roomy).await;
        assert_eq!((p.sent, p.error.as_deref()), (Some(WANT_HOURS), None));
        assert_eq!(db.hours().await.unwrap(), WANT_HOURS);
        let (first, _, _) = oplog(&admin).await;
        write(&admin, 2 * max).await;
        assert!(!moves(&admin, first, Duration::from_secs(5)).await, "nothing cut while the minimum holds");
        let (_, size, _) = oplog(&admin).await;
        assert!(size > max, "kept past the old size: {size} of {max}");

        // mongod forgets it at a restart; the start's flag brings it from the first second.
        assert!(child.stop(&bare.stop, Duration::from_secs(20)).await.is_some());
        let child = crate::child::spawn(&flagged).unwrap();
        mongod::bootstrap(&plan).await.unwrap();
        let admin = writer(&plan).await;
        assert_eq!(db.hours().await.unwrap(), WANT_HOURS, "set at start, before any pass");
        assert_eq!(pass(&db, roomy, roomy).await.sent, None, "held: nothing to send");
        assert_eq!(oplog(&admin).await.0, first, "the restart cut nothing");
        write(&admin, 2 * max).await;
        assert!(!moves(&admin, first, Duration::from_secs(5)).await);
        let (_, size, _) = oplog(&admin).await;
        assert!(size > 3 * max, "kept past the old size across the restart: {size} of {max}");

        // Under the floor: given up, said, and the oplog cut back to its size as it is written.
        let p = pass(&db, low, low).await;
        assert_eq!(p.sent, Some(0.0));
        assert_eq!(db.hours().await.unwrap(), 0.0);
        let s = status_of(&p, true, "t");
        assert_eq!((&s["kept"], &s["reason"]), (&json!(false), &json!("disk_low")));
        write(&admin, max / 2).await;
        assert!(moves(&admin, first, Duration::from_secs(30)).await, "the cap is enforced again");
        let (_, size, _) = oplog(&admin).await;
        assert!(size <= max, "cut back to its size: {size} of {max}");

        // The restart trap: mongod restarts from the boot's spec, minimum and all, while the rule says
        // given up (a start under the floor is the same). The next pass reads it back and gives it up.
        assert!(child.stop(&flagged.stop, Duration::from_secs(20)).await.is_some());
        let child = crate::child::spawn(&flagged).unwrap();
        mongod::bootstrap(&plan).await.unwrap();
        let admin = writer(&plan).await;
        assert_eq!(db.hours().await.unwrap(), WANT_HOURS, "the start's minimum came back");
        assert_eq!(pass(&db, low, low).await.sent, Some(0.0));
        assert_eq!(db.hours().await.unwrap(), 0.0);
        // Given up, it stays so inside the margin, and is taken up past it.
        assert_eq!(pass(&db, margin, margin).await.sent, None, "inside the margin: stays given up");
        assert_eq!(pass(&db, roomy, roomy).await.sent, Some(WANT_HOURS));
        assert_eq!(db.hours().await.unwrap(), WANT_HOURS);

        // Review finding 2: taken up again, the history grows past the cap; then mongod restarts (a
        // crash, `restart mongod`) from the boot's spec and is written to before any pass. Nothing
        // is cut: the spec carries the minimum, whatever the disk said at boot.
        let (first, _, _) = oplog(&admin).await;
        write(&admin, 2 * max).await;
        assert!(!moves(&admin, first, Duration::from_secs(5)).await);
        assert!(child.stop(&flagged.stop, Duration::from_secs(20)).await.is_some());
        let child = crate::child::spawn(&flagged).unwrap();
        mongod::bootstrap(&plan).await.unwrap();
        let admin = writer(&plan).await;
        write(&admin, max).await;
        assert!(!moves(&admin, first, Duration::from_secs(5)).await, "a restart after a retake cut the history before the first pass");
        let (_, size, _) = oplog(&admin).await;
        assert!(size > 2 * max, "kept past the old size across the restart: {size} of {max}");
        assert!(child.stop(&flagged.stop, Duration::from_secs(20)).await.is_some());

        // A new install keeps them from its very first start.
        let dir = tempfile::tempdir().unwrap();
        let fresh = plan_in(dir.path(), binary, 16);
        let mut spec = mongod::spec(&fresh).unwrap();
        spec.args.extend(start_args());
        let child = crate::child::spawn(&spec).unwrap();
        mongod::bootstrap(&fresh).await.unwrap();
        assert_eq!(mongod::Admin::new(fresh.clone()).hours().await.unwrap(), WANT_HOURS);
        assert!(child.stop(&spec.stop, Duration::from_secs(20)).await.is_some());
    }
}
