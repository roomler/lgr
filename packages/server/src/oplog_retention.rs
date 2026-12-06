//! FR-20.15 (plan step P1-2): a master's oplog keeps at least thirty days of writes, by mongod's own
//! minimum retention, and gives them up only while the disk under the database is short of room.
//!
//! - **The mechanism.** mongod keeps every oplog entry younger than its minimum retention, whatever
//!   the oplog's size (`--oplogMinRetentionHours` at start, `replSetResizeOplog` while it runs). The
//!   oplog grows past its cap while its entries are younger, and nothing measures a write rate or
//!   guesses a size. A database made with the old 2 GB oplog comes under it at its next start, with
//!   nothing resized by hand.
//! - **The floor.** That growth has no bound of its own, so the disk is the bound. Under the larger
//!   of 10 GiB and a tenth of the volume free, the minimum is given up (0): mongod cuts the oplog
//!   back to its cap as it is next written, and the status says so. It is taken up again only once
//!   the larger of 20 GiB and a fifth of the volume is free, so a disk at the edge does not flap.
//!   ⚠ A cut does not give the file's space back (mongod reuses it for later writes): giving up stops
//!   the growth, it frees nothing.
//! - **Held against the database.** mongod forgets a run-time minimum when it restarts, and the
//!   supervisor restarts it after a crash from the spec it made at boot, whatever was sent since. So
//!   every pass reads what mongod keeps NOW (`serverStatus().oplogTruncation.oplogMinRetentionHours`,
//!   absent while 0: `getCmdLineOpts` names only the start's flag) and sends only when the rule's
//!   answer differs. Nothing is remembered on disk, where a restored disk could contradict it: the
//!   rule is answered from the free space of the moment and from what mongod keeps.
//! - The window that is measured (`mongod::OplogWindow`) stays the truth, and the cloud's alarm under
//!   seven days is unchanged: this module says whether the thirty days are kept, and why not.

use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

/// Thirty days, in hours: what the oplog keeps at least (FR-20.15).
pub const WANT_HOURS: f64 = 720.0;
const GIB: u64 = 1 << 30;
/// mongod keeps the value as a double: anything this close is the same value.
const SAME: f64 = 0.01;
/// How often the rule is held. Short, because a crash restart brings the boot's flag back and only
/// the next pass corrects it: well before a truncation marker of a shop's writes fills.
pub const EVERY: Duration = Duration::from_secs(15);
/// While mongod cannot be read (starting, restarting, no administrator yet).
const SOON: Duration = Duration::from_secs(5);
/// One read or one change, at most: a pass never hangs on a database that does not answer.
const LIMIT: Duration = Duration::from_secs(20);

/// Under this much free space, the thirty days are given up: the larger of 10 GiB and a tenth.
pub fn floor(total: u64) -> u64 {
    (10 * GIB).max(total / 10)
}

/// Given up, they are taken up again only at this much free: twice the floor, the larger of 20 GiB
/// and a fifth. ⚠ On a volume under 20 GiB that never happens while mongod runs (a start takes them
/// up again above the floor, see [`start_args`]).
pub fn resume(total: u64) -> u64 {
    (20 * GIB).max(total / 5)
}

/// Why the rule answered as it did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// Room on the disk: kept.
    Room,
    /// Under the floor, or given up and not yet back past the margin.
    DiskLow,
    /// The free space could not be read: what mongod keeps stays.
    DiskUnknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rule {
    pub keep: bool,
    pub why: Why,
}

/// The rule. `disk` is the data volume's free and total bytes as read this moment; `in_effect`
/// whether mongod keeps a minimum now, as it says itself.
pub fn rule(disk: Option<(u64, u64)>, in_effect: bool) -> Rule {
    let Some((free, total)) = disk else {
        return Rule { keep: in_effect, why: Why::DiskUnknown };
    };
    let keep = if in_effect { free >= floor(total) } else { free >= resume(total) };
    Rule { keep, why: if keep { Why::Room } else { Why::DiskLow } }
}

/// What mongod is started with: the minimum, unless the disk is already under its floor. Nothing is
/// remembered of an earlier start, so a start reads the margin as kept: it never gives up what the
/// floor allows. Unknown free space starts it kept, and says so.
pub fn start_args(disk: Option<(u64, u64)>) -> Vec<String> {
    let r = rule(disk, true);
    match (r.why, disk) {
        (Why::DiskUnknown, _) => tracing::warn!("the free space under the database is not known: it starts keeping thirty days of history"),
        (Why::DiskLow, Some((free, total))) => tracing::warn!(
            free_gib = free >> 30,
            floor_gib = floor(total) >> 30,
            "the data's disk is under its floor: the database starts without its thirty days of history, cut back to its size"
        ),
        _ => {}
    }
    if r.keep {
        vec!["--oplogMinRetentionHours".to_string(), format!("{WANT_HOURS}")]
    } else {
        vec![]
    }
}

/// What the routine asks of mongod, faked in the tests; `mongod::Retention` is the real one.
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
    pub disk: Option<(u64, u64)>,
    /// The value sent this pass.
    pub sent: Option<f64>,
    pub error: Option<String>,
}

async fn within<T>(asked: impl Future<Output = Result<T>>) -> Result<T> {
    tokio::time::timeout(LIMIT, asked).await.unwrap_or_else(|_| Err(anyhow!("no answer within {} s", LIMIT.as_secs())))
}

/// Holds the rule once, against what mongod says it keeps now, never against what was sent before.
pub async fn pass<D: Database>(db: &D, disk: Option<(u64, u64)>) -> Pass {
    let now = match within(db.hours()).await {
        Ok(h) => h,
        Err(e) => return Pass { hours: None, rule: None, disk, sent: None, error: Some(format!("{e:#}")) },
    };
    let r = rule(disk, now > SAME);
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

fn reason(p: &Pass) -> Option<&'static str> {
    if p.hours.is_none() {
        return Some("unreadable");
    }
    match p.rule.map(|r| r.why) {
        Some(Why::DiskLow) => Some("disk_low"),
        Some(Why::DiskUnknown) => Some("disk_unknown"),
        _ => None,
    }
}

/// The supervisor's status of the routine (`oplogRetention`): whether the thirty days are kept (null
/// while mongod cannot be read), why not, and the disk the rule read.
pub fn status_of(p: &Pass, at: &str) -> Value {
    let total = p.disk.map(|d| d.1);
    json!({
        "wantHours": WANT_HOURS,
        "hours": p.hours,
        "kept": p.hours.map(kept),
        "reason": reason(p),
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

struct Clear(u64);

impl Drop for Clear {
    fn drop(&mut self) {
        let mut s = STATUS.lock().unwrap_or_else(|p| p.into_inner());
        if s.0 == self.0 {
            *s = (self.0, Value::Null);
        }
    }
}

fn say(p: &Pass) {
    let (free, total) = p.disk.map_or((None, None), |d| (Some(d.0 >> 30), Some(d.1)));
    match (p.hours.map(kept), reason(p), &p.error) {
        (None, _, e) => tracing::warn!(error = e.as_deref().unwrap_or(""), "the oplog's minimum retention could not be read: tried again"),
        (Some(_), _, Some(e)) => tracing::error!(error = %e, hours = p.hours, "the oplog's minimum retention could not be changed: tried again"),
        (Some(true), None, None) => tracing::info!("the oplog keeps at least thirty days of writes"),
        (Some(true), Some(_), None) => tracing::warn!("the free space under the database is not known: the oplog keeps its thirty days"),
        (Some(false), Some("disk_low"), None) => tracing::warn!(
            free_gib = free,
            floor_gib = total.map(|t| floor(t) >> 30),
            resume_gib = total.map(|t| resume(t) >> 30),
            "the data's disk is short of room: the oplog no longer keeps thirty days, and is cut back to its size as it is written"
        ),
        (Some(false), _, None) => tracing::warn!(hours = p.hours, "the oplog does not keep thirty days"),
    }
}

/// The routine, for as long as the supervisor runs a mongod: one pass at once, then every
/// [`EVERY`], and sooner while mongod cannot be read. Logs when the state changes, never every pass.
pub async fn run<D: Database + Send + Sync + 'static>(db: D, disk: impl Fn() -> Option<(u64, u64)> + Send + 'static) {
    let me = RUNS.fetch_add(1, Ordering::Relaxed) + 1;
    let _clear = Clear(me);
    let mut said = None;
    loop {
        let reading = disk();
        let p = pass(&db, reading).await;
        *STATUS.lock().unwrap_or_else(|e| e.into_inner()) = (me, status_of(&p, &crate::uplink::now_iso()));
        if let Some(h) = p.sent {
            tracing::info!(hours = h, "the oplog's minimum retention was set");
        }
        let state = (p.hours.map(kept), reason(&p), p.error.is_some());
        if said != Some(state) {
            say(&p);
            said = Some(state);
        }
        tokio::time::sleep(if p.hours.is_none() { SOON } else { EVERY }).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongod::{self, Plan};
    use mongodb::bson::{doc, Document, Timestamp};
    use std::path::{Path, PathBuf};

    /// mongod as the routine sees it: what it keeps, what it was sent, and whether it answers.
    #[derive(Default)]
    struct Fake {
        hours: Mutex<f64>,
        sent: Mutex<Vec<f64>>,
        silent: bool,
        refuses: bool,
    }

    fn fake(hours: f64) -> Fake {
        Fake { hours: Mutex::new(hours), ..Fake::default() }
    }

    impl Database for Fake {
        async fn hours(&self) -> Result<f64> {
            if self.silent {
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
            assert_eq!(rule(Some((free, t)), in_effect), Rule { keep, why }, "{free} bytes free of {t}, in effect: {in_effect}");
        }
        // A tiny volume: kept down to 10 GiB free, and not taken up again while mongod runs, since
        // 20 GiB can never be free on it.
        let tiny = 16 * GIB;
        assert!(rule(Some((10 * GIB, tiny)), true).keep);
        assert!(!rule(Some((10 * GIB - 1, tiny)), true).keep);
        assert!(!rule(Some((tiny, tiny)), false).keep);
        // A huge one: the shares (1.6 TiB and 3.2 TiB of 16 TiB).
        let huge = 16 * TIB;
        assert!(rule(Some((2 * TIB, huge)), true).keep);
        assert!(!rule(Some((TIB, huge)), true).keep);
        assert!(!rule(Some((3 * TIB, huge)), false).keep);
        assert!(rule(Some((4 * TIB, huge)), false).keep);
        // Unknown: what is in effect stays, and that is said.
        assert_eq!(rule(None, true), Rule { keep: true, why: Why::DiskUnknown });
        assert_eq!(rule(None, false), Rule { keep: false, why: Why::DiskUnknown });
    }

    #[test]
    fn a_start_carries_the_minimum_unless_its_disk_is_under_the_floor() {
        let flag = vec!["--oplogMinRetentionHours".to_string(), "720".to_string()];
        let t = 100 * GIB;
        assert_eq!(start_args(Some((60 * GIB, t))), flag);
        // Inside the margin: nothing is remembered of an earlier start, so it is kept.
        assert_eq!(start_args(Some((15 * GIB, t))), flag);
        assert_eq!(start_args(Some((10 * GIB, t))), flag);
        assert!(start_args(Some((10 * GIB - 1, t))).is_empty());
        assert_eq!(start_args(None), flag);
    }

    #[tokio::test]
    async fn every_pass_holds_the_rule_against_what_mongod_says_not_what_was_sent() {
        let roomy = Some((60 * GIB, 100 * GIB));
        let margin = Some((15 * GIB, 100 * GIB));
        let low = Some((5 * GIB, 100 * GIB));
        // An old database, started without the minimum: taken up.
        let db = fake(0.0);
        let p = pass(&db, roomy).await;
        assert_eq!((p.hours, p.sent, p.error), (Some(WANT_HOURS), Some(WANT_HOURS), None));
        // Held: nothing is sent while mongod keeps what the rule says.
        assert_eq!(pass(&db, roomy).await.sent, None);
        assert_eq!(pass(&db, margin).await.sent, None);
        // Under the floor: given up, and it stays given up inside the margin.
        let p = pass(&db, low).await;
        assert_eq!((p.hours, p.sent, p.rule), (Some(0.0), Some(0.0), Some(Rule { keep: false, why: Why::DiskLow })));
        assert_eq!(pass(&db, margin).await.sent, None);
        // The restart trap: mongod comes back with the boot's flag while the rule says given up. What
        // mongod says is read, not what was sent: the next pass puts it back to 0.
        *db.hours.lock().unwrap() = WANT_HOURS;
        assert_eq!(pass(&db, low).await.sent, Some(0.0));
        // The other way round: a start made under the floor, and the disk freed since.
        assert_eq!(pass(&db, roomy).await.sent, Some(WANT_HOURS));
        // A value set by hand counts as in effect, and is held to the thirty days or given up.
        *db.hours.lock().unwrap() = 24.0;
        assert_eq!(pass(&db, margin).await.sent, Some(WANT_HOURS));
        *db.hours.lock().unwrap() = 2000.0;
        assert_eq!(pass(&db, roomy).await.sent, Some(WANT_HOURS));
        *db.hours.lock().unwrap() = 2000.0;
        assert_eq!(pass(&db, low).await.sent, Some(0.0));
        assert_eq!(*db.sent.lock().unwrap(), vec![WANT_HOURS, 0.0, 0.0, WANT_HOURS, WANT_HOURS, WANT_HOURS, 0.0]);
        // Unknown free space: what mongod keeps stays, either way, and nothing is sent.
        for h in [0.0, WANT_HOURS] {
            *db.hours.lock().unwrap() = h;
            let p = pass(&db, None).await;
            assert_eq!((p.hours, p.sent, p.rule), (Some(h), None, Some(Rule { keep: h > 0.0, why: Why::DiskUnknown })));
        }
    }

    #[tokio::test]
    async fn a_mongod_that_does_not_answer_or_refuses_is_said_and_nothing_else_changes() {
        let low = Some((5 * GIB, 100 * GIB));
        let db = Fake { silent: true, ..fake(WANT_HOURS) };
        let p = pass(&db, low).await;
        assert_eq!((p.hours, p.rule, p.sent), (None, None, None));
        assert!(db.sent.lock().unwrap().is_empty());
        let s = status_of(&p, "t");
        assert_eq!((&s["kept"], &s["reason"], &s["error"]), (&Value::Null, &json!("unreadable"), &json!("no answer")));
        // A refused change: said, beside what mongod still keeps.
        let db = Fake { refuses: true, ..fake(WANT_HOURS) };
        let p = pass(&db, low).await;
        assert_eq!((p.hours, p.sent), (Some(WANT_HOURS), None));
        let s = status_of(&p, "t");
        assert_eq!((&s["kept"], &s["reason"], &s["error"]), (&json!(true), &json!("disk_low"), &json!("replSetResizeOplog refused")));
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
            status_of(&low, "2026-12-06T10:00:00Z"),
            json!({ "wantHours": 720.0, "hours": 0.0, "kept": false, "reason": "disk_low", "freeBytes": 5 * GIB, "totalBytes": 100 * GIB, "floorBytes": 10 * GIB, "resumeBytes": 20 * GIB, "error": null, "checkedAt": "2026-12-06T10:00:00Z" })
        );
        let kept = Pass { hours: Some(WANT_HOURS), rule: Some(Rule { keep: true, why: Why::Room }), disk: Some((60 * GIB, 100 * GIB)), sent: None, error: None };
        let s = status_of(&kept, "t");
        assert_eq!((&s["kept"], &s["reason"]), (&json!(true), &Value::Null));
        let unknown = Pass { hours: Some(WANT_HOURS), rule: Some(Rule { keep: true, why: Why::DiskUnknown }), disk: None, sent: None, error: None };
        let s = status_of(&unknown, "t");
        assert_eq!((&s["kept"], &s["reason"], &s["freeBytes"], &s["floorBytes"]), (&json!(true), &json!("disk_unknown"), &Value::Null, &Value::Null));
    }

    #[test]
    fn the_health_frame_carries_the_state_as_a_new_field_and_every_other_field_as_before() {
        let low = Pass { hours: Some(0.0), rule: Some(Rule { keep: false, why: Why::DiskLow }), disk: Some((5 * GIB, 100 * GIB)), sent: None, error: Some("a path".into()) };
        let before = json!({ "uptimeSecs": 5, "children": [{ "name": "mongod", "state": "running", "failures": 0 }], "api": { "ok": true } });
        let mut with = before.clone();
        with["oplogRetention"] = status_of(&low, "t");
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
        let first = tokio::spawn(run(fake(0.0), || Some((60 * GIB, 100 * GIB))));
        let s = until(|s| !s.is_null()).await;
        assert_eq!((&s["kept"], &s["hours"]), (&json!(true), &json!(WANT_HOURS)));
        // A new round's run, before the old one is gone: the old one's end leaves the new one's status.
        let second = tokio::spawn(run(fake(WANT_HOURS), || Some((5 * GIB, 100 * GIB))));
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

    /// FR-20.15 on a real mongod 7.0 made with the old size (a cap, no minimum). The routine takes the
    /// minimum up while mongod runs and a start carries it; entries outlive the cap while the rule
    /// holds; under the floor (an injected disk reading) it is given up, said, and the cap enforced
    /// again, also after a restart that brought the boot's flag back. Every value is read back from
    /// mongod itself.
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
        flagged.args.extend(start_args(roomy));
        let flagged = quick(flagged);
        let db = mongod::Retention::new(plan.clone());

        // The old shape: the cap is enforced.
        let child = crate::child::spawn(&bare).unwrap();
        mongod::bootstrap(&plan).await.unwrap();
        let admin = mongod::admin_client(&plan).await.unwrap();
        assert_eq!(db.hours().await.unwrap(), 0.0);
        let (first, _, max) = oplog(&admin).await;
        assert_eq!(max, 16 << 20);
        write(&admin, 2 * max).await;
        assert!(moves(&admin, first, Duration::from_secs(30)).await, "the old shape cuts at its cap");

        // The routine takes the minimum up while mongod runs: entries outlive the cap.
        let p = pass(&db, roomy).await;
        assert_eq!((p.sent, p.error.as_deref()), (Some(WANT_HOURS), None));
        assert_eq!(db.hours().await.unwrap(), WANT_HOURS);
        let (first, _, _) = oplog(&admin).await;
        write(&admin, 2 * max).await;
        assert!(!moves(&admin, first, Duration::from_secs(5)).await, "nothing cut while the minimum holds");
        let (_, size, _) = oplog(&admin).await;
        assert!(size > max, "kept past the old size: {size} of {max}");

        // mongod forgets it at a restart; the start's flag brings it from the first second.
        drop(admin);
        assert!(child.stop(&bare.stop, Duration::from_secs(20)).await.is_some());
        let child = crate::child::spawn(&flagged).unwrap();
        mongod::bootstrap(&plan).await.unwrap();
        let admin = mongod::admin_client(&plan).await.unwrap();
        assert_eq!(db.hours().await.unwrap(), WANT_HOURS, "set at start, before any pass");
        assert_eq!(pass(&db, roomy).await.sent, None, "held: nothing to send");
        assert_eq!(oplog(&admin).await.0, first, "the restart cut nothing");
        write(&admin, 2 * max).await;
        assert!(!moves(&admin, first, Duration::from_secs(5)).await);
        let (_, size, _) = oplog(&admin).await;
        assert!(size > 3 * max, "kept past the old size across the restart: {size} of {max}");

        // Under the floor: given up, said, and the oplog cut back to its size as it is written.
        let p = pass(&db, low).await;
        assert_eq!(p.sent, Some(0.0));
        assert_eq!(db.hours().await.unwrap(), 0.0);
        let s = status_of(&p, "t");
        assert_eq!((&s["kept"], &s["reason"]), (&json!(false), &json!("disk_low")));
        write(&admin, max / 2).await;
        assert!(moves(&admin, first, Duration::from_secs(30)).await, "the cap is enforced again");
        let (_, size, _) = oplog(&admin).await;
        assert!(size <= max, "cut back to its size: {size} of {max}");

        // The restart trap: mongod restarts after a crash from the boot's spec, flag and all, while
        // the rule says given up. The next pass reads it back from mongod and puts it back to 0.
        drop(admin);
        assert!(child.stop(&flagged.stop, Duration::from_secs(20)).await.is_some());
        let child = crate::child::spawn(&flagged).unwrap();
        mongod::bootstrap(&plan).await.unwrap();
        assert_eq!(db.hours().await.unwrap(), WANT_HOURS, "the boot's flag came back");
        assert_eq!(pass(&db, low).await.sent, Some(0.0));
        assert_eq!(db.hours().await.unwrap(), 0.0);

        // A start under the floor carries no minimum; the routine takes it up again only past the margin.
        assert!(start_args(low).is_empty());
        assert!(child.stop(&flagged.stop, Duration::from_secs(20)).await.is_some());
        let child = crate::child::spawn(&bare).unwrap();
        mongod::bootstrap(&plan).await.unwrap();
        assert_eq!(db.hours().await.unwrap(), 0.0);
        assert_eq!(pass(&db, margin).await.sent, None, "inside the margin: stays given up");
        assert_eq!(pass(&db, roomy).await.sent, Some(WANT_HOURS));
        assert_eq!(db.hours().await.unwrap(), WANT_HOURS);
        assert!(child.stop(&bare.stop, Duration::from_secs(20)).await.is_some());

        // A new install keeps them from its very first start.
        let dir = tempfile::tempdir().unwrap();
        let fresh = plan_in(dir.path(), binary, 16);
        let mut spec = mongod::spec(&fresh).unwrap();
        spec.args.extend(start_args(roomy));
        let child = crate::child::spawn(&spec).unwrap();
        mongod::bootstrap(&fresh).await.unwrap();
        assert_eq!(mongod::Retention::new(fresh.clone()).hours().await.unwrap(), WANT_HOURS);
        assert!(child.stop(&spec.stop, Duration::from_secs(20)).await.is_some());
    }
}
