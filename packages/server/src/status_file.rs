//! The supervisor's account of itself, written for the API (FR-20.98, plan step P3-8b): a master's
//! own status page reads it, offline above all, when nothing of it reaches lgrai.app.
//!
//! - Every 30 s, whether the uplink is up or not, and atomically (a temporary file, then a rename):
//!   the account `lgr-server status` gives, with the data volume's space and the oplog's reach
//!   beside it, a version the update helper refused for its database (`updateRefused`), and when
//!   it was written (a page that finds it old says the supervisor is not writing).
//! - Nothing secret is in it: the front's secrets and the node key are never in the supervisor's
//!   status. The API still shows an org's admin only what concerns that org.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;

use crate::install::{LastAttempt, Root};
use crate::mongod::OplogWindow;
use crate::supervisor::Supervisor;
use crate::uplink::now_iso;

pub const EVERY: Duration = Duration::from_secs(30);

/// Write `state/status.json` every `every`, for as long as the supervisor runs. `root` is the
/// versioned install, if this is one: the update helper's last attempt is read from it and measured
/// against the version whose API serves.
pub async fn run(sup: Arc<Supervisor>, file: PathBuf, data: PathBuf, oplog: Option<Arc<OplogWindow>>, root: Option<Root>, every: Duration) {
    let mut failing = false;
    loop {
        let oplog_window_secs = match &oplog {
            Some(o) => o.secs().await,
            None => None,
        };
        // FR-20 P1-2: read at every write, so a refusal shows within half a minute of the package
        // or the `update apply` that met it, and goes within half a minute of the next attempt.
        let refused = crate::updates::refused_of(&sup.serving().version(), root.as_ref().and_then(LastAttempt::load).as_ref());
        let mut status = account(sup.status(), crate::preflight::disk_space(&data), oplog_window_secs, refused);
        // FR-20.152: read at every write too, with no update look needed: the way back needs no internet.
        let serving = sup.serving();
        status["goBack"] = root.as_ref().map(|r| crate::way_back_page::said(r, &serving.version(), &serving.home())).into();
        match write(&file, &status) {
            Ok(()) => failing = false,
            // Once, not every half minute: a reader holding the file a moment is no news.
            Err(e) if !failing => {
                failing = true;
                tracing::warn!(error = %format!("{e:#}"), file = %file.display(), "the status file was not written: the status page shows the last one");
            }
            Err(_) => {}
        }
        tokio::time::sleep(every).await;
    }
}

/// The supervisor's status, with the machine's facts beside it.
///
/// `update_refused` (FR-20 P1-2, `updates::refused_of`) is written as `updateRefused`, beside
/// `database`: null, or the version whose database would not open this server's data, when it was
/// refused and why. ⚠ It is a key of its own and not a part of `update`: that one is there only
/// where the supervisor looks for updates, and says a failure only for the version on offer.
pub fn account(mut status: serde_json::Value, disk: Option<(u64, u64)>, oplog_window_secs: Option<u64>, update_refused: serde_json::Value) -> serde_json::Value {
    status["disk"] = serde_json::json!({ "freeBytes": disk.map(|d| d.0), "totalBytes": disk.map(|d| d.1) });
    status["oplogWindowSecs"] = oplog_window_secs.into();
    status["updateRefused"] = update_refused;
    status["writtenAt"] = now_iso().into();
    status
}

/// Whole or not at all: the API never reads half a file.
pub fn write(file: &Path, v: &serde_json::Value) -> Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(v)?)?;
    std::fs::rename(&tmp, file)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_account_carries_the_machine_and_is_written_whole() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("state").join("status.json");
        let v = account(serde_json::json!({ "service": "lgr-server", "version": "1.2.3", "uplink": { "bulk": { "state": "connected" } } }), Some((10, 100)), None, serde_json::Value::Null);
        write(&file, &v).unwrap();
        let back: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(back["version"], "1.2.3");
        assert_eq!(back["uplink"]["bulk"]["state"], "connected");
        assert_eq!((back["disk"]["freeBytes"].as_u64(), back["disk"]["totalBytes"].as_u64()), (Some(10), Some(100)));
        assert!(back["oplogWindowSecs"].is_null());
        assert!(back["writtenAt"].as_str().is_some_and(|w| w.starts_with("20")));
        // No refusal: the key is there, and null.
        assert!(back.as_object().unwrap().contains_key("updateRefused") && back["updateRefused"].is_null());
        // Written again over itself, and no temporary file left behind.
        write(&file, &account(serde_json::json!({ "version": "1.2.4" }), None, Some(9), serde_json::Value::Null)).unwrap();
        let again: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!((again["version"].as_str(), again["oplogWindowSecs"].as_u64()), (Some("1.2.4"), Some(9)));
        assert!(!file.with_extension("json.tmp").exists());
    }

    /// B52: a refusal is measured against the version whose API serves, never the supervisor's own: handed over to, the
    /// version refused once is no longer refused.
    #[tokio::test]
    async fn a_refusal_is_said_until_the_version_refused_is_the_one_that_serves() {
        let dir = tempfile::tempdir().unwrap();
        let (root, file) = (Root(dir.path().to_path_buf()), dir.path().join("status.json"));
        LastAttempt::refused("2.0.0", "its database would not open the data").save(&root).unwrap();
        let sup = Arc::new(Supervisor::new(Default::default()));
        sup.set_home("1.0.0".into(), Some(root.clone()));
        sup.serving().started(crate::serving::Api::double("1.0.0", "nowhere".into(), "secret".into()));
        let task = tokio::spawn(run(sup.clone(), file.clone(), dir.path().to_path_buf(), None, Some(root), Duration::from_millis(10)));
        let says = |refused: serde_json::Value| {
            let file = file.clone();
            async move {
                for _ in 0..500 {
                    let said = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok());
                    if said.is_some_and(|s| s["updateRefused"]["version"] == refused) {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                panic!("the status never said {refused}");
            }
        };
        says("2.0.0".into()).await;
        sup.serving().double_handed_over(dir.path(), "2.0.0", "9.9.9");
        says(serde_json::Value::Null).await;
        task.abort();
    }

    /// FR-20 P1-2: a version the helper refused is said beside `database`, from the helper's own
    /// record, with no update status at all (a master that looks for no update has none).
    #[test]
    fn the_account_says_a_refused_version_beside_the_database() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        let supervisor = || serde_json::json!({ "version": "1.2.3", "update": null, "database": { "version": "7.0.30", "compatibility": "7.0", "state": "current" } });
        let said = |running: &str| account(supervisor(), None, None, crate::updates::refused_of(running, LastAttempt::load(&root).as_ref()));
        // Nothing was ever attempted.
        assert!(said("1.2.3")["updateRefused"].is_null());
        // A package's install, or `update apply`, met a database that would not open the data.
        let why = "its database is mongod 9.0.1, which opens data compatible with 8.0 and 9.0, and this server's data is compatible with 7.0: it is more than one release ahead";
        LastAttempt::refused("1.4.0", why).save(&root).unwrap();
        let status = said("1.2.3");
        let refused = &status["updateRefused"];
        assert_eq!((refused["version"].as_str(), refused["reason"].as_str()), (Some("1.4.0"), Some(why)));
        // When, as RFC 3339 in UTC: "2026-12-06T10:00:00Z".
        let at = refused["at"].as_str().unwrap();
        assert!(at.len() == 20 && at.starts_with("20") && at.as_bytes()[10] == b'T' && at.ends_with('Z'), "{refused}");
        let mut keys: Vec<&str> = refused.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["at", "reason", "version"]);
        // It is a sibling of `database`, which is as the supervisor said it.
        assert_eq!(status["database"], supervisor()["database"]);
        // The server runs that version by now: nothing is said. Nor after an attempt of another kind.
        assert!(said("1.4.0")["updateRefused"].is_null());
        LastAttempt::failed("1.4.0", "the bundle's sha256 is not the offer's").save(&root).unwrap();
        assert!(said("1.2.3")["updateRefused"].is_null());
    }
}
