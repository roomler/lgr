//! B52, for one test only (`packages/tests/src/two-real/handover.test.ts`): what the update helper will ask for a handover
//! (B53), asked by a file, so that the test drives the supervisor a shop runs, its `mongod`, its ingresses and two real
//! APIs. Only in a build with the feature `two-real`, which no release can have (below).
//!
//! The asks, one at a time, in `<data>/two-real.ask`: `{"do":"standBy","version":"0.9.9"}`, answered once the second API is
//! started or refused, and `{"do":"handOver"}`, answered at its end. The answer is in `<data>/two-real.answer`. The mark of
//! the attempt and the service's pointer are the helper's, so here the test's.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use crate::config::Paths;
use crate::handover::{CalledOff, Limits, Switched};
use crate::standby::{Plan, StepsFor};
use crate::supervisor::Supervisor;

#[cfg(not(debug_assertions))]
compile_error!("the feature `two-real` lets a file on the disk ask for a handover: never in a release");

#[derive(serde::Deserialize)]
#[serde(tag = "do", rename_all = "camelCase")]
enum Ask {
    StandBy { version: String },
    /// `waits`: so many ms between the word of the new API and the switch, for a test to end something in it.
    HandOver { waits: Option<u64> },
}

pub async fn run(sup: Arc<Supervisor>, data: PathBuf, mongo_uri: Option<String>) {
    let (ask, answer) = (data.join("two-real.ask"), data.join("two-real.answer"));
    loop {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let Ok(text) = std::fs::read_to_string(&ask) else { continue };
        let _ = std::fs::remove_file(&ask);
        let done = match serde_json::from_str(&text) {
            Ok(Ask::StandBy { version }) => stand_by(&sup, &data, mongo_uri.clone(), version).await,
            Ok(Ask::HandOver { waits }) => {
                let switched = waits.map_or(Switched::GoesOn, |ms| Switched::WaitsBefore(Duration::from_millis(ms)));
                sup.hand_over(Limits { switched, ..Limits::default() }).await
            }
            Err(e) => Err(CalledOff::attempt(format!("not an ask: {e}"))),
        };
        // Renamed over, so it is never read half written.
        let half = answer.with_extension("half");
        let _ = std::fs::write(&half, said(done).to_string()).and_then(|()| std::fs::rename(&half, &answer));
    }
}

async fn stand_by(sup: &Supervisor, data: &std::path::Path, mongo_uri: Option<String>, version: String) -> Result<(), CalledOff> {
    let root = crate::install::Root::here().ok_or_else(|| CalledOff::attempt("no versioned install"))?;
    let paths = Paths::of_version(&root.version_dir(&version), data, &version).map_err(|e| CalledOff::attempt(format!("{e:#}")))?;
    let serving = sup.serving().api().ok_or_else(|| CalledOff::attempt("no API serves"))?.front;
    let supervisor = Paths::resolve().map_err(|e| CalledOff::attempt(format!("{e:#}")))?.home;
    sup.stand_by(&Plan { paths, version, supervisor, mongo_uri, serving, steps: StepsFor::Window(Duration::from_secs(600)) }).await
}

fn said(done: Result<(), CalledOff>) -> Value {
    match done {
        Ok(()) => json!({ "ok": true }),
        Err(off) => json!({ "ok": false, "fault": off.fault, "kind": off.kind, "reason": off.reason, "held": off.held }),
    }
}
