//! B52 (FR-20.20, `docs/architecture/updates-without-a-gap.md`, "The handover, step by step", step 11, and row 87): which
//! API serves. One owner ([`Serving`]), read at the moment of use by everything that asks, watches, judges or shows the
//! API. ⚠ Keep no copy of its socket, its secret or its version past one use: after a handover the copy names an API that
//! has ended, and what holds it (the mirror, a backup, the release of the contract steps) stops or misjudges in silence.
//!
//! With one API for the whole life of the process every answer here is the one its start gave.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use crate::config::Paths;
use crate::front::Front;
use crate::install::{HomeManifest, UpdateState};
use crate::migration_hold::{again_given, held_by, AgainDone};

/// The API that serves. ⚠ No `Debug`: its front carries the secret.
#[derive(Clone)]
pub struct Api {
    /// The version its environment names, which it records its steps under.
    pub version: String,
    pub front: Front,
    /// Its process was told to hold its contract steps: once its version is settled it is asked to run them.
    pub held: bool,
    /// The record it owes once it serves with a return's steps applied again.
    pub again: Option<AgainDone>,
}

impl Api {
    /// The API a start with `env` makes, behind `front`. `state` is the update helper's, on a versioned install.
    pub fn of(front: &Front, env: &BTreeMap<String, String>, state: Option<&anyhow::Result<UpdateState>>) -> Self {
        Self {
            version: env.get("LGR_SERVER_VERSION").cloned().unwrap_or_default(),
            front: front.clone(),
            held: held_by(env).is_some(),
            again: state.and_then(|s| again_given(env, s)),
        }
    }
}

#[derive(Default)]
struct Now {
    api: Option<Api>,
    /// This home's version, which is the API's until a handover.
    home: String,
    over: Option<Over>,
}

/// What was handed over to: where its version is, and what that home says of itself.
struct Over {
    paths: Paths,
    version: String,
    supto: Option<String>,
}

#[derive(Default)]
pub struct Serving(Mutex<Now>);

impl Serving {
    /// This process's one. A reload in place (setup) is another round of the same process, and starts the API of the
    /// version that was handed over to, never the version before's again.
    pub fn of_process() -> Arc<Self> {
        static SERVING: OnceLock<Arc<Serving>> = OnceLock::new();
        SERVING.get_or_init(Default::default).clone()
    }

    fn now(&self) -> std::sync::MutexGuard<'_, Now> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// A round begins, with no API yet: the paths its API is started from. `own` are this supervisor's.
    pub fn begin(&self, own: &Paths) -> Paths {
        let mut now = self.now();
        now.api = None;
        now.over.as_ref().map_or_else(|| own.clone(), |over| over.paths.clone())
    }

    pub fn set_home(&self, version: &str) {
        self.now().home = version.into();
    }

    /// The round's first API is started.
    pub fn started(&self, api: Api) {
        self.now().api = Some(api);
    }

    /// `api`, of the version in `paths`, serves from now on.
    pub fn handed_over(&self, api: Api, paths: Paths) {
        let supto = HomeManifest::read(&paths.home).ok().and_then(|m| m.supto);
        let over = Over { paths, version: api.version.clone(), supto };
        let mut now = self.now();
        (now.api, now.over) = (Some(api), Some(over));
    }

    /// The API that serves; none before the round's first is started.
    pub fn api(&self) -> Option<Api> {
        self.now().api.clone()
    }

    /// Its control socket and the secret it answers.
    pub fn control(&self) -> Option<(PathBuf, String)> {
        self.now().api.as_ref().map(|a| (a.front.socket.clone(), a.front.secret.clone()))
    }

    /// The version whose API serves, or that the round is about to start. Empty before the home is known.
    pub fn version(&self) -> String {
        let now = self.now();
        match (&now.api, &now.over) {
            (Some(api), _) => api.version.clone(),
            (None, Some(over)) => over.version.clone(),
            (None, None) => now.home.clone(),
        }
    }

    /// The SUPTO version it implements: the home's it came from, or this build's.
    pub fn supto(&self) -> String {
        self.now().over.as_ref().and_then(|o| o.supto.clone()).unwrap_or_else(crate::supto::this_build)
    }
}

/// The version whose API serves, by a status, when it is another than this server's own home: after a handover. `None`
/// with one API, and from a supervisor that does not say.
pub fn handed_over_to(status: &serde_json::Value) -> Option<&str> {
    let api = status["apiVersion"].as_str()?;
    status["homeVersion"].as_str().filter(|home| *home != api).map(|_| api)
}
