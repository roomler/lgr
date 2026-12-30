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
use crate::migration_hold::{again_given, held_by, hold_until_settled, AgainDone};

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

    /// The version of the supervisor that runs, whatever API serves.
    pub fn home(&self) -> String {
        self.now().home.clone()
    }

    /// The API the round's first start makes with `env`, whose contract steps are held by the rule of the switch
    /// ([`hold_until_settled`]) when its version was handed over to: a reload in place, whatever became of the attempt.
    pub fn first(&self, front: &Front, env: &mut BTreeMap<String, String>, state: Option<&anyhow::Result<UpdateState>>) -> Api {
        if self.now().over.is_some() {
            hold_until_settled(env, state);
        }
        Api::of(front, env, state)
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

    /// #1642: the API starts on another port than it had, and answers another secret.
    pub fn moved(&self, port: u16, secret: &str) {
        if let Some(api) = self.now().api.as_mut() {
            (api.front.port, api.front.secret) = (port, secret.into());
        }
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

#[cfg(test)]
impl Api {
    /// An API of `version` behind this control socket, with no process.
    pub fn double(version: &str, socket: PathBuf, secret: String) -> Self {
        let front = Front { secret, port: 0, socket, hosts: vec![], setup_port: 0, egress_port: 0, egress_secret: String::new(), roots: None, lan_url: None, lan_fingerprint: None, lan_state: None };
        Self { version: version.into(), front, held: false, again: None }
    }
}

#[cfg(test)]
impl Serving {
    /// As before anything was handed over to.
    pub fn forget(&self) {
        let mut now = self.now();
        (now.api, now.over) = (None, None);
    }

    /// Handed over to `version`, whose home in `dir` says it implements SUPTO version `supto`, with no process.
    pub fn double_handed_over(&self, dir: &std::path::Path, version: &str, supto: &str) {
        let home = dir.join(version);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("HOME.json"), format!(r#"{{"name":"lgr-server","version":"{version}","target":"any","supto":"{supto}","files":1,"bytes":1}}"#)).unwrap();
        let paths = Paths { package: home.join("package"), home, data: dir.join("data"), bun: PathBuf::from("bun"), chrome: None };
        self.handed_over(Api::double(version, PathBuf::from("nowhere"), "secret".into()), paths);
    }
}

/// The version whose API serves, by a status, when it is another than this server's own home: after a handover. `None`
/// with one API, and from a supervisor that does not say.
pub fn handed_over_to(status: &serde_json::Value) -> Option<&str> {
    let api = status["apiVersion"].as_str()?;
    status["homeVersion"].as_str().filter(|home| *home != api).map(|_| api)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::install::{Attempt, Confirmation, Failure};
    use crate::migration_hold::{decide, CONTRACT_ENV};

    fn state(current: &str, lkg: &str) -> UpdateState {
        UpdateState { current: current.into(), last_known_good: lkg.into(), ..Default::default() }
    }

    /// Row 87, at a reload in place: held by the rule of the switch, whatever became of the attempt, and not by its mark
    /// alone, which a helper that judged it failed has taken away.
    #[test]
    fn a_reload_holds_the_contract_steps_of_a_version_handed_over_to_until_it_is_settled() {
        let dir = tempfile::tempdir().unwrap();
        let (before, after) = (Serving::default(), Serving::default());
        after.double_handed_over(dir.path(), "2.0.0", "9.9.9");
        let front = Api::double("", PathBuf::from("nowhere"), "secret".into()).front;
        let start = |serving: &Serving, state: &UpdateState| {
            let state = Ok(state.clone());
            // As `config.rs#update_env` makes it.
            let mut env = BTreeMap::from([("LGR_SERVER_VERSION".to_string(), "2.0.0".to_string()), (CONTRACT_ENV.to_string(), decide(&state, "2.0.0").contract().to_string())]);
            let api = serving.first(&front, &mut env, Some(&state));
            assert_eq!(api.held, env[CONTRACT_ENV] == "hold");
            env[CONTRACT_ENV].clone()
        };
        let marked = UpdateState { attempting: Some(Attempt { version: "2.0.0".into(), from: "1.0.0".into(), at: 1, by: "helper".into() }), ..state("1.0.0", "1.0.0") };
        let failed = UpdateState { failed: vec![Failure { version: "2.0.0".into(), at: 1, reason: "it did not run cleanly".into() }], ..state("1.0.0", "1.0.0") };
        let confirmed = |settled_at| UpdateState { confirmation: Some(Confirmation { version: "2.0.0".into(), at: 1, settled_at, ..Default::default() }), ..state("2.0.0", "2.0.0") };
        for (what, state, alone) in [("marked", marked, "hold"), ("failed", failed, "hold"), ("the mark gone", state("1.0.0", "1.0.0"), "try"), ("confirmed", confirmed(None), "hold")] {
            assert_eq!(start(&after, &state), "hold", "{what}");
            assert_eq!(start(&before, &state), alone, "{what}: with one API, as its state alone says");
        }
        assert_eq!(start(&after, &confirmed(Some(2))), "try", "settled");
        // A state that cannot be read holds, and no versioned install has nothing to hold by.
        let mut env = BTreeMap::from([("LGR_SERVER_VERSION".to_string(), "2.0.0".to_string())]);
        assert!(!after.first(&front, &mut env, None).held);
        assert!(after.first(&front, &mut env, Some(&Err(anyhow::anyhow!("damaged")))).held);
    }

    /// What asks this owner for a version is given that of the API that serves, its SUPTO version with it, from the
    /// switch on and in the rounds after it.
    #[test]
    fn the_version_and_the_supto_version_are_those_of_the_api_that_serves() {
        let dir = tempfile::tempdir().unwrap();
        let serving = Serving::default();
        serving.set_home("1.0.0");
        assert_eq!((serving.version(), serving.supto()), ("1.0.0".into(), crate::supto::this_build()));
        serving.started(Api::double("1.0.0", PathBuf::from("nowhere"), "secret".into()));
        assert_eq!((serving.version(), serving.supto()), ("1.0.0".into(), crate::supto::this_build()));
        serving.double_handed_over(dir.path(), "2.0.0", "9.9.9");
        assert_eq!((serving.version(), serving.supto()), ("2.0.0".into(), "9.9.9".into()));
        let own = Paths { package: dir.path().join("package"), home: dir.path().join("1.0.0"), data: dir.path().join("data"), bun: PathBuf::from("bun"), chrome: None };
        assert_eq!(serving.begin(&own).home, dir.path().join("2.0.0"));
        assert_eq!((serving.version(), serving.supto()), ("2.0.0".into(), "9.9.9".into()));
    }
}
