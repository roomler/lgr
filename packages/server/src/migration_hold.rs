//! #980: the contract migrations a master's API holds while its update is watched, and their release.
//! B46 (FR-20.123): and after its confirmation, until the version is settled (`install.rs#WayBack`):
//! seven days on which it ran, or sooner on a person's word (`lgr-server update settle`).
//!
//! A master's update runs, in one start, every migration of the releases the master skipped, and goes
//! back to the version before if the update fails its confirmation. A contract step
//! (`packages/migrations/src/registry.ts#CONTRACT`) removes what an earlier release reads, so it must
//! not run while the update can still be gone back from. The update helper decides that, and it runs
//! the previous version's code (`helper.rs`), so it cannot be taught anything by the release that
//! needs it. The API cannot read the helper's state either: Bun opens every file without
//! FILE_SHARE_DELETE on Windows, and a read that overlaps the helper's save fails its rename over the
//! file. So the supervisor, which is this version's code and reads the state with std (which shares
//! delete), decides:
//!
//! - at the API's spec ([`decide`], `config.rs#update_env`): hold while this version is the attempt,
//!   while it is confirmed and not settled (B46), or while the state cannot be read; otherwise run
//!   them, and one that fails waits (`try`). Either way the API applies again what a version that
//!   failed its confirmation applied. `try` is also the API's word that the version is settled, by
//!   which it builds a unique index that waits (`packages/db/src/indexes/verify.ts`);
//! - here ([`run`]), once the update is confirmed and settled: ask the API to run what it holds
//!   (`POST /migrations/release`, `migrations/start.ts#releaseHeld`), once for each start of the API,
//!   because a respawned API is given the same environment and holds again.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;

use crate::install::{Root, UpdateState};

/// `hold` or `try` (`migrations/start.ts#startModeFromEnv`).
pub const CONTRACT_ENV: &str = "LGR_MIGRATIONS_CONTRACT";
/// The versions that failed their confirmation, comma-separated.
pub const FAILED_ENV: &str = "LGR_MIGRATIONS_FAILED_VERSIONS";

/// FR-20.140 (row 16): a version that may have served for up to a minute before a power cut, though the one before starts:
/// its steps are listed as ones that may be misread, and none is applied again, since it did not fail.
pub const LEFT_ENV: &str = "LGR_MIGRATIONS_LEFT_VERSION";

/// The version a start of `version` may be a way back from that nobody asked: its attempt by a handover is marked, and the
/// service does not name it yet. ⚠ A start before the handover and one after it look the same, so both say it.
pub fn left_unasked(state: &anyhow::Result<UpdateState>, version: &str) -> Option<String> {
    let s = state.as_ref().ok()?;
    let a = s.attempting.as_ref().filter(|a| a.from == version)?;
    s.prepared(&a.version).filter(|p| p.handover && !p.switched).map(|_| a.version.clone())
}

/// How often the state is read for the confirmation, and the API's starts looked at after it.
pub const EVERY: Duration = Duration::from_secs(5);

/// The API answers a release at once: the run goes on in the background, and is asked about again.
const ASK: Duration = Duration::from_secs(10);

/// What a start does with the contract steps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    /// Held until the update is confirmed.
    pub hold: bool,
    /// The versions that failed their confirmation, this one aside: what they applied is applied again.
    pub failed: Vec<String>,
}

impl Decision {
    /// What [`CONTRACT_ENV`] says.
    pub fn contract(&self) -> &'static str {
        if self.hold {
            "hold"
        } else {
            "try"
        }
    }
}

/// What a start of `version` does, by the helper's state. A state that cannot be read holds: a held
/// contract step costs nothing the new code reads, and one applied under a watch is what this prevents.
/// B46: so does every start while the way back from the version known good is open, whatever version
/// starts (FR-20.123, "at every start"): the version before may run on the data again until it is
/// settled, and a contract step would leave it data it cannot read (the design's rows 14 and 15). A
/// version pointed to by hand while another's way back is open (the way back a person asked, B47, whose
/// mark keeps the version left known good) is
/// held too. And a state missing on a root with versions on disk cannot be read (`UpdateState::load`).
///
/// ⚠ `version` is the one of the API that is started (`config.rs#update_env`, by its paths), never the
/// supervisor's own: a handover makes them two (the design's row 87).
#[cfg_attr(not(test), allow(dead_code))]
pub fn decide(state: &anyhow::Result<UpdateState>, version: &str) -> Decision {
    decide_after(state, version, None)
}

/// [`decide`], with the supervisor's record of a start that applied a return's steps again and served
/// ([`AgainDone`], `config.rs#update_env`): that return's version is not named again.
pub fn decide_after(state: &anyhow::Result<UpdateState>, version: &str, done: Option<&AgainDone>) -> Decision {
    match state {
        Err(_) => Decision { hold: true, failed: vec![] },
        Ok(s) => Decision {
            hold: watched(s, version) || s.way_back_open().is_some() || left_behind(s, version),
            // A version that runs is not one gone back from, whatever an old record says: its own steps
            // would otherwise be applied again at every start. B47 (FR-20.126, row 65): but for the
            // first start after a return to the version a person left, whose version before may have
            // served and written in the old shape meanwhile: named for that start alone.
            failed: s
                .failed
                .iter()
                .map(|f| f.version.clone())
                .filter(|v| !v.is_empty() && v != version)
                .chain(steps_again(s, version, done))
                // FR-20.140: nor did these fail, and the version before wrote after them all the same.
                .chain(s.served_and_left.iter().filter(|v| !s.has_failed(v) || *v == version).cloned())
                .collect(),
        },
    }
}

/// B52 (row 87): the one rule for every start of a version that was handed over to, the switch's and a later round's:
/// its contract steps are held until that version itself is settled, whatever the state says of another. [`decide`] asks
/// only whether the attempt at it is marked, and that mark may be gone, or say that it failed. With no versioned
/// install (`None`) there is no state, and nothing is held.
pub fn hold_until_settled(env: &mut std::collections::BTreeMap<String, String>, state: Option<&anyhow::Result<UpdateState>>) {
    let version = env.get("LGR_SERVER_VERSION").cloned().unwrap_or_default();
    if state.is_some_and(|s| !s.as_ref().is_ok_and(|s| settled(s, &version))) {
        env.insert(CONTRACT_ENV.into(), "hold".into());
    }
}

/// B47: `version`, when it is the one a return went to and the first start after the return has not
/// yet been watched to its end (`install.rs#Returned`): its steps are applied again at that start.
/// B47 mend (F1): nor recorded by the supervisor as applied again and served ([`AgainDone`]): the
/// helper's watch of that start may never end (a restart of the machine inside it, the helper ended,
/// a failure after the return was saved), and the flag would then stand for every later start.
///
/// FR-20.140 (row 73): or a newer one, installed while the version returned to had not served since: what the version before
/// wrote in its time is in its old shape for that one too.
fn steps_again(s: &UpdateState, version: &str, done: Option<&AgainDone>) -> Option<String> {
    s.returned
        .as_ref()
        .filter(|r| r.steps_again && carries_steps_of(r, version) && !done.is_some_and(|d| d.answers(r)))
        .map(|r| r.version.clone())
}

/// Whether `version` has the steps of the version `r` returned to: it is that one, or a newer one.
fn carries_steps_of(r: &crate::install::Returned, version: &str) -> bool {
    !version.is_empty() && (r.version == version || crate::version::is_upgrade(&r.version, version))
}

/// B47 mend (F1): the supervisor's record that a start of the version a return went to applied its
/// steps again and its API then served (`<data>/state/steps-again.json`), keyed on the return it
/// answers. The API runs its migrations before it serves, and its status names the versions whose
/// steps it applied again, so once it answers with this one they are applied: no later start names
/// it again for that return ([`steps_again`]), whatever became of the helper's watch. The supervisor
/// writes it, since the update state is the helper's to write; a later return is another record.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AgainDone {
    /// The version returned to.
    pub version: String,
    /// The return's own time (`Returned::at`).
    pub at: i64,
}

impl AgainDone {
    /// None when there is none, or it cannot be read: the steps are then applied again, which is the
    /// side a migration (idempotent) can take.
    pub fn load(file: &std::path::Path) -> Option<Self> {
        serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()
    }

    fn save(&self, file: &std::path::Path) -> anyhow::Result<()> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        }
        crate::config::write_durable(file, (serde_json::to_string_pretty(self)? + "\n").as_bytes(), 0o644)
    }

    fn answers(&self, r: &crate::install::Returned) -> bool {
        self.version == r.version && self.at == r.at
    }
}

/// B47 mend (F1): where the supervisor keeps [`AgainDone`].
pub fn again_file(data: &std::path::Path) -> std::path::PathBuf {
    data.join("state").join("steps-again.json")
}

/// B47 mend (F1): the record a start owes once its API serves: its environment names the version a
/// return went to among those whose steps are applied again ([`steps_again`]). It runs that version, or a newer one.
pub fn again_given(env: &std::collections::BTreeMap<String, String>, state: &anyhow::Result<UpdateState>) -> Option<AgainDone> {
    let version = env.get("LGR_SERVER_VERSION").filter(|v| !v.is_empty())?;
    let r = state.as_ref().ok()?.returned.as_ref().filter(|r| carries_steps_of(r, version))?;
    let named = env.get(FAILED_ENV)?.split(',').any(|v| v == r.version);
    named.then(|| AgainDone { version: r.version.clone(), at: r.at })
}

/// B47 mend (F1): whether the API's `/status` says it serves after applying `version`'s steps again.
fn served_again(body: &str, version: &str) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else { return false };
    v["ok"] == true && v["migrations"]["failedVersions"].as_array().is_some_and(|a| a.iter().any(|x| x.as_str() == Some(version)))
}

/// B47 mend (F1): [`AgainDone`] written once the API that serves and owes it says so, asked over its
/// control socket. Kept for the round, as a service is: an API handed over to may owe one too (B52).
pub async fn record_again(serving: Arc<crate::serving::Serving>, file: std::path::PathBuf, every: Duration) {
    let mut done: Option<AgainDone> = None;
    loop {
        if let Some(owed) = serving.api().and_then(|a| a.again).filter(|owed| done.as_ref() != Some(owed)) {
            let still = || serving.api().filter(|a| a.again.as_ref() == Some(&owed)).map(|a| (a.front.socket, a.front.secret));
            record_when_served(&file, &owed, every, || {
                let api = still();
                async move {
                    let Some((socket, secret)) = api else { return Ok(None) };
                    crate::control::call(&socket, &secret, "GET", "/status", ASK).await.map(Some)
                }
            })
            .await;
            done = Some(owed);
        }
        tokio::time::sleep(every).await;
    }
}

/// [`record_again`] of one record, with the ask passed in: `None` once another API serves, which ends it.
pub async fn record_when_served<A, F>(file: &std::path::Path, done: &AgainDone, every: Duration, ask: A)
where
    A: Fn() -> F,
    F: Future<Output = anyhow::Result<Option<(u16, String)>>>,
{
    let mut said = false;
    loop {
        let answer = ask().await;
        if matches!(answer, Ok(None)) {
            return;
        }
        if let Ok(Some((200, body))) = answer {
            if served_again(&body, &done.version) {
                match done.save(file) {
                    Ok(()) => {
                        tracing::info!(version = %done.version, "the steps of the version returned to were applied again, and its API serves: no later start applies them again");
                        return;
                    }
                    Err(e) if !said => {
                        tracing::warn!(error = %format!("{e:#}"), file = %file.display(), "the record that the steps were applied again cannot be written: the next start applies them again");
                        said = true;
                    }
                    Err(_) => {}
                }
            }
        }
        tokio::time::sleep(every).await;
    }
}

/// The API's environment holds the contract steps: the version it runs, which [`run`] releases.
pub fn held_by(env: &std::collections::BTreeMap<String, String>) -> Option<String> {
    (env.get(CONTRACT_ENV).map(String::as_str) == Some("hold")).then(|| env.get("LGR_SERVER_VERSION").cloned().unwrap_or_default())
}

/// This version is the switch the helper watches.
fn watched(s: &UpdateState, version: &str) -> bool {
    s.attempting.as_ref().is_some_and(|a| a.version == version)
}

/// This version ran cleanly through its confirmation.
pub(crate) fn confirmed(s: &UpdateState, version: &str) -> bool {
    !watched(s, version) && s.last_known_good == version
}

/// B46: confirmed AND settled: what the release of the contract steps waits for.
pub(crate) fn settled(s: &UpdateState, version: &str) -> bool {
    confirmed(s, version) && s.way_back(version) == crate::install::WayBack::Settled
}

/// Gone back from, by the state's own word, and started all the same: the way back is marked and not made yet (a power cut or
/// a start of the service in its wait, its stop or before the pointer moves), or the service could not be pointed away from it.
/// The version before runs on this data next, so its contract steps stay held (rows 14 and 87). So do those of a version returned
/// to and not confirmed (FR-20.140, rows 65 and 69): no attempt marks it, and the version known good is another.
fn left_behind(s: &UpdateState, version: &str) -> bool {
    (gone_back(s, version) && s.current != version) || s.return_unconfirmed().is_some_and(|r| r.version == version)
}

/// Gone back from: the helper stops this server for the switch.
pub(crate) fn gone_back(s: &UpdateState, version: &str) -> bool {
    !watched(s, version) && s.failed.iter().any(|f| f.version == version)
}

/// The API's answer to a release: whether nothing waits for the confirmation any more, and what
/// contract steps are still not applied (one failed, and waits for a later start with those after it).
fn answer(body: &str) -> Option<(bool, Vec<String>)> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let held = v["held"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
    Some((v["released"].as_bool()?, held))
}

/// The API that serves, as the release sees it: its version, which of its starts, and where it is asked.
#[derive(Clone)]
pub struct Held {
    pub version: String,
    pub start: u32,
    pub socket: std::path::PathBuf,
    pub secret: String,
}

/// Once the version of the API that serves is confirmed and settled (B46), asks that API to run what it held, once for
/// each of its starts. Kept for the round, as a service is (`Supervisor::add_service`).
pub async fn run(sup: Arc<crate::supervisor::Supervisor>, root: Root) {
    release_when_settled(&root, EVERY, move || sup.held_api(), |api| async move {
        crate::control::call(&api.socket, &api.secret, "POST", "/migrations/release", ASK).await
    })
    .await
}

/// [`run`], with what it needs of the supervisor passed in: the API that serves, when its process holds its contract
/// steps, and a release.
///
/// ⚠ Judged at every turn, by the version of the API that is asked (B52, the design's row 87): a handover puts another
/// version's API here, whose way back is open though the version before was settled long ago.
pub async fn release_when_settled<N, R, F>(root: &Root, every: Duration, now: N, release: R)
where
    N: Fn() -> Option<Held>,
    R: Fn(Held) -> F,
    F: Future<Output = anyhow::Result<(u16, String)>>,
{
    let mut done: Option<(String, u32)> = None;
    // What was said last of what the state says, and of what an ask met: once each, not every five seconds. ⚠ Two, since
    // one turn may say both.
    let (mut state_said, mut ask_said) = (String::new(), String::new());
    let say = |said: &mut String, what: String, line: &dyn Fn(&str)| {
        if *said != what {
            line(&what);
            *said = what;
        }
    };
    loop {
        if let Some(api) = now().filter(|a| a.start > 0 && done.as_ref() != Some(&(a.version.clone(), a.start))) {
            let (version, start) = (api.version.clone(), api.start);
            match UpdateState::load(root) {
                Ok(s) if settled(&s, &version) => {
                    say(&mut state_said, format!("version {version} is confirmed and settled: its API runs the contract migrations it held"), &|m| tracing::info!("{m}"));
                    match release(api).await {
                        Ok((200, body)) => match answer(&body) {
                            Some((true, held)) => {
                                ask_said.clear();
                                done = Some((version, start));
                                if held.is_empty() {
                                    tracing::info!(start, "the API applied the contract migrations it held");
                                } else {
                                    tracing::warn!(start, held = %held.join(", "), "the API applied the contract migrations it held, but for some that failed: they wait for a later start (its status says why)");
                                }
                            }
                            Some((false, _)) => {}
                            None => say(&mut ask_said, format!("version {version}: its answer is not one: {}", body.chars().take(200).collect::<String>()), &not_taken),
                        },
                        Ok((code, body)) => say(&mut ask_said, format!("version {version}: its control socket answered {code}: {}", body.chars().take(200).collect::<String>()), &not_taken),
                        // Starting, or between two starts: asked again on the next turn.
                        Err(e) => tracing::debug!(error = %format!("{e:#}"), "the API did not take the release yet"),
                    }
                }
                Ok(s) if confirmed(&s, &version) => {
                    let why = s.way_back_open().unwrap_or_default();
                    say(&mut state_said, format!("version {version} is confirmed and not settled, so its contract migrations stay held: {why}"), &|m| tracing::info!("{m}"));
                }
                Ok(s) if gone_back(&s, &version) => {
                    say(&mut state_said, format!("version {version} was gone back from: the contract migrations it held never run in it"), &|m| tracing::warn!("{m}"));
                }
                Ok(_) => {}
                Err(e) => say(&mut state_said, format!("the update state cannot be read, so the API's contract migrations stay held until it can: {e:#}"), &|m| tracing::warn!("{m}")),
            }
        }
        tokio::time::sleep(every).await;
    }
}

fn not_taken(problem: &str) {
    tracing::warn!(problem, "the API did not take the release of its contract migrations: asked again");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::install::{Attempt, Failure};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Mutex;

    fn state(current: &str, lkg: &str, attempting: Option<&str>, failed: &[&str]) -> UpdateState {
        UpdateState {
            current: current.into(),
            last_known_good: lkg.into(),
            previous: String::new(),
            attempting: attempting.map(|v| Attempt { version: v.into(), from: lkg.into(), at: 1, by: "helper".into() }),
            failed: failed.iter().map(|v| Failure { version: (*v).into(), at: 1, reason: "it did not run cleanly".into() }).collect(),
            // A state from before B46: a confirmed version is settled.
            confirmation: None,
            ..Default::default()
        }
    }

    /// B46: confirmed by a helper that writes the record, on `days` days, and settled or not.
    fn confirmed_on(version: &str, days: usize, settled_by: Option<&str>) -> UpdateState {
        UpdateState {
            previous: "0.1.12".into(),
            confirmation: Some(crate::install::Confirmation {
                version: version.into(),
                at: 1,
                days: (1..=days).map(|d| format!("2026-12-{d:02}")).collect(),
                settled_at: settled_by.map(|_| 2),
                settled_by: settled_by.map(str::to_string),
                unproven: false,
            }),
            ..state(version, version, None, &[])
        }
    }

    #[test]
    fn a_confirmed_version_holds_its_contract_steps_until_it_is_settled() {
        // Confirmed, the way back open: held, on the first day and on the sixth.
        for days in [1, 6] {
            let d = decide(&Ok(confirmed_on("0.1.14", days, None)), "0.1.14");
            assert_eq!((d.hold, d.contract()), (true, "hold"), "{days} days");
        }
        // Settled by its days, or by a person: run.
        assert!(!decide(&Ok(confirmed_on("0.1.14", 7, Some("days"))), "0.1.14").hold);
        assert!(!decide(&Ok(confirmed_on("0.1.14", 2, Some("person"))), "0.1.14").hold);
        // A record that speaks for another version is no word that this one is settled.
        let other = UpdateState { confirmation: confirmed_on("0.1.13", 7, Some("days")).confirmation, ..state("0.1.14", "0.1.14", None, &[]) };
        assert!(decide(&Ok(other), "0.1.14").hold);
        // The days counted on the fake clock, and a person's word, through the state's own steps.
        let mut s = confirmed_on("0.1.14", 0, None);
        for day in 1..=7u8 {
            assert!(decide(&Ok(s.clone()), "0.1.14").hold, "day {day}");
            s.count_day("0.1.14", time::Date::from_calendar_date(2026, time::Month::December, day).unwrap(), 10);
        }
        assert!(!decide(&Ok(s), "0.1.14").hold);
    }

    /// B46-W2 F4: while the way back from the version known good is open, every start is held, whatever
    /// version starts: the version before pointed to by hand (the way back itself), or any other.
    #[test]
    fn every_start_is_held_while_the_way_back_is_open_whatever_the_version() {
        let open = confirmed_on("0.1.14", 3, None);
        for version in ["0.1.14", "0.1.12", "0.1.13", "0.1.15"] {
            assert!(decide(&Ok(open.clone()), version).hold, "{version}");
        }
        // Settled: a version pointed to by hand runs its contract steps, as before B46.
        let settled = confirmed_on("0.1.14", 7, Some("days"));
        assert!(!decide(&Ok(settled), "0.1.12").hold);
    }

    /// B46-W2 F2: no state on a root with versions on disk holds, as a state that cannot be read does;
    /// a root with none (nothing installed yet) does not.
    #[test]
    fn a_missing_state_on_a_versioned_root_holds() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        assert!(!decide(&UpdateState::load(&root), "0.1.14").hold);
        std::fs::create_dir_all(root.version_dir("0.1.14")).unwrap();
        let d = decide(&UpdateState::load(&root), "0.1.14");
        assert_eq!((d.hold, d.contract()), (true, "hold"));
    }

    #[tokio::test]
    async fn the_release_waits_for_settled_and_not_only_for_confirmed() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        confirmed_on("0.1.14", 6, None).save(&root).unwrap();
        let fake = Arc::new(Fake { version: Default::default(), starts: AtomicU32::new(1), asked: Mutex::new(vec![]), busy: AtomicU32::new(0) });
        let task = spawn_loop(&root, "0.1.14", fake.clone());
        // Confirmed, the day before the last: nothing is asked.
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(fake.asked.lock().unwrap().is_empty());
        // The last day counted: released.
        confirmed_on("0.1.14", 7, Some("days")).save(&root).unwrap();
        until("released once settled", || fake.asked.lock().unwrap().len() == 1).await;
        task.abort();
    }

    #[test]
    fn a_start_holds_while_it_is_the_switch_watched_or_the_state_cannot_be_read() {
        let watched = decide(&Ok(state("0.1.14", "0.1.12", Some("0.1.14"), &[])), "0.1.14");
        assert_eq!((watched.hold, watched.contract()), (true, "hold"));
        let confirmed = decide(&Ok(state("0.1.14", "0.1.14", None, &[])), "0.1.14");
        assert_eq!((confirmed.hold, confirmed.contract()), (false, "try"));
        // Nothing switched to yet (a first install), or a newer package waiting for the next start.
        assert!(!decide(&Ok(UpdateState::default()), "0.1.14").hold);
        assert!(!decide(&Ok(state("0.1.14", "0.1.14", Some("0.1.15"), &[])), "0.1.14").hold);
        let unreadable = decide(&Err(anyhow::anyhow!("state.json is damaged")), "0.1.14");
        assert_eq!(unreadable, Decision { hold: true, failed: vec![] });
    }

    /// The helper marks its own way back before it makes it, and waits for what is in flight between the two. A version
    /// started again there by its own service is one the shop is about to leave: the version before could not read what
    /// its contract steps remove.
    #[test]
    fn a_version_gone_back_from_that_starts_again_holds_its_contract_steps() {
        let watched = state("0.1.18", "0.1.17", Some("0.1.18"), &[]);
        let marked = crate::install::rolled_back(&watched, watched.attempting.as_ref().unwrap(), "its API exited 3 times within 10 minutes");
        let d = decide(&Ok(marked.clone()), "0.1.18");
        assert_eq!((d.hold, d.contract()), (true, "hold"));
        assert!(!settled(&marked, "0.1.18"), "nor released while it runs");
        // The version gone back to is settled, as it was; and a failure of long ago holds nothing of a version that runs.
        assert!(!decide(&Ok(marked), "0.1.17").hold);
        assert!(!decide(&Ok(state("0.1.18", "0.1.18", None, &["0.1.18"])), "0.1.18").hold);
    }

    #[test]
    fn the_versions_that_failed_are_named_but_never_the_one_that_runs() {
        let d = decide(&Ok(state("0.1.15", "0.1.15", None, &["0.1.13", "0.1.15", "", "0.1.14"])), "0.1.15");
        assert_eq!(d.failed, ["0.1.13", "0.1.14"]);
    }

    /// B47 (FR-20.126, row 65): after the return to the version a person left, the first start of it
    /// names it among the versions whose steps are applied again: the version before may have served
    /// and written in the old shape meanwhile. Once the helper's watch of that start has ended, the
    /// start after it names it no more, and neither does the start of any other version.
    #[test]
    fn the_first_start_after_a_return_applies_the_steps_of_the_version_returned_to_again_once() {
        let left = confirmed_on("0.1.15", 2, None);
        let mark = crate::install::GoingBack { left: "0.1.15".into(), to: "0.1.12".into(), at: 3, by: "person:goran".into(), reason: "a wrong total".into(), ask: None, over: None, by_restart: false };
        let marked = left.going_back_marked(mark.clone());
        // While the mark stands: the version gone back to starts, every start held, the version left named.
        let d = decide(&Ok(marked.clone()), "0.1.12");
        assert_eq!((d.hold, d.failed.clone()), (true, vec!["0.1.15".to_string()]));
        // The return: the first start of the version left names it, and holds (its way back is open).
        let back = marked.returned_to_left(&mark, "its API exited 3 times within 10 minutes", 4);
        let first = decide(&Ok(back.clone()), "0.1.15");
        assert_eq!((first.hold, first.failed), (true, vec!["0.1.15".to_string()]));
        // A start of another version is not told to apply the version left's steps.
        assert!(decide(&Ok(back.clone()), "0.1.12").failed.is_empty());
        // B47 mend 3 (F-A): the helper's watch of that start FAILED it, or it never came: still named,
        // so the first start that serves applies them (the supervisor's record keeps that to one).
        assert_eq!(decide(&Ok(back.return_judged(4, Err("it did not run".into()), 5)), "0.1.15").failed, ["0.1.15"]);
        // The helper's watch of that start confirmed it: the start after it names nothing.
        let watched = back.return_judged(4, Ok(()), 5);
        assert!(decide(&Ok(watched), "0.1.15").failed.is_empty());
    }

    /// B47 mend (F1): the record of a start that applied a return's steps again: owed only by a start
    /// whose environment names the version it runs, written only once its API answers that it serves
    /// with them applied, and keyed on the return, so a later return's first start names it again.
    #[tokio::test]
    async fn the_record_of_steps_applied_again_is_written_once_the_api_serves_and_names_its_return() {
        let dir = tempfile::tempdir().unwrap();
        let file = again_file(dir.path());
        let left = confirmed_on("0.1.15", 2, None);
        let mark = crate::install::GoingBack { left: "0.1.15".into(), to: "0.1.12".into(), at: 3, by: "person:goran".into(), reason: "r".into(), ask: None, over: None, by_restart: false };
        let back = left.going_back_marked(mark.clone()).returned_to_left(&mark, "it did not run", 4);
        let env = |failed: &str| [("LGR_SERVER_VERSION", "0.1.15"), (FAILED_ENV, failed)].iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<std::collections::BTreeMap<_, _>>();
        let done = again_given(&env("0.1.12,0.1.15"), &Ok(back.clone())).unwrap();
        assert_eq!(done, AgainDone { version: "0.1.15".into(), at: 4 });
        assert_eq!(again_given(&env("0.1.12"), &Ok(back.clone())), None, "a start that does not name the version it runs owes nothing");
        assert_eq!(again_given(&env("0.1.15"), &Ok(left.clone())), None, "nor one with no return");
        // Asked until the API serves with the version's steps applied again: then written, and the ask ends.
        let asked = AtomicU32::new(0);
        record_when_served(&file, &done, Duration::from_millis(1), || {
            let n = asked.fetch_add(1, Ordering::SeqCst);
            async move {
                match n {
                    0 => Err(anyhow::anyhow!("the API is starting")),
                    1 => Ok(Some((200, r#"{"ok":true,"migrations":{"failedVersions":["0.1.12"]}}"#.to_string()))),
                    2 => Ok(Some((200, r#"{"ok":false,"migrations":{"failedVersions":["0.1.15"]}}"#.to_string()))),
                    _ => Ok(Some((200, r#"{"ok":true,"migrations":{"failedVersions":["0.1.15"]}}"#.to_string()))),
                }
            }
        })
        .await;
        assert_eq!(asked.load(Ordering::SeqCst), 4);
        // B52: another version's API serves before this one said so: it ends, and nothing is recorded.
        let none = dir.path().join("none.json");
        record_when_served(&none, &done, Duration::from_millis(1), || async { Ok(None) }).await;
        assert_eq!(AgainDone::load(&none), None);
        assert_eq!(AgainDone::load(&file), Some(done.clone()));
        assert!(decide_after(&Ok(back.clone()), "0.1.15", AgainDone::load(&file).as_ref()).failed.is_empty());
        // A later return to the same version is another: its first start names it again.
        let mark2 = crate::install::GoingBack { at: 9, ..mark.clone() };
        let again = back.going_back_marked(mark2.clone()).returned_to_left(&mark2, "it did not run", 10);
        assert_eq!(decide_after(&Ok(again), "0.1.15", AgainDone::load(&file).as_ref()).failed, ["0.1.15"]);
    }

    #[test]
    fn only_a_hold_is_released_and_the_version_comes_with_it() {
        let env = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<std::collections::BTreeMap<_, _>>();
        assert_eq!(held_by(&env(&[(CONTRACT_ENV, "hold"), ("LGR_SERVER_VERSION", "0.1.14")])), Some("0.1.14".into()));
        assert_eq!(held_by(&env(&[(CONTRACT_ENV, "try"), ("LGR_SERVER_VERSION", "0.1.14")])), None);
        assert_eq!(held_by(&env(&[("LGR_SERVER_VERSION", "0.1.14")])), None);
    }

    #[test]
    fn the_apis_answer_is_read_for_released_and_what_still_waits() {
        assert_eq!(answer(r#"{"released":true,"releasing":false,"held":[]}"#), Some((true, vec![])));
        assert_eq!(answer(r#"{"released":true,"releasing":false,"held":["0019-drop"]}"#), Some((true, vec!["0019-drop".to_string()])));
        assert_eq!(answer(r#"{"released":false,"releasing":true,"held":["0017-a"]}"#), Some((false, vec!["0017-a".to_string()])));
        assert_eq!(answer("<html>"), None);
        assert_eq!(answer(r#"{"held":[]}"#), None);
    }

    /// The loop against a state on disk and a counted API: what it asked, and when.
    struct Fake {
        /// The version whose API serves, holding its contract steps; empty: one that holds none.
        version: Mutex<String>,
        starts: AtomicU32,
        asked: Mutex<Vec<u32>>,
        /// Answers `released: false` this many times, then `true`.
        busy: AtomicU32,
    }

    fn spawn_loop(root: &Root, version: &str, fake: Arc<Fake>) -> tokio::task::JoinHandle<()> {
        let root = root.clone();
        *fake.version.lock().unwrap() = version.into();
        tokio::spawn(async move {
            let (s, r) = (fake.clone(), fake.clone());
            let now = move || Some(s.version.lock().unwrap().clone()).filter(|v| !v.is_empty()).map(|version| Held { version, start: s.starts.load(Ordering::SeqCst), socket: Default::default(), secret: String::new() });
            release_when_settled(&root, Duration::from_millis(10), now, move |api| {
                let f = r.clone();
                async move {
                    f.asked.lock().unwrap().push(api.start);
                    let released = f.busy.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |b| b.checked_sub(1)).is_err();
                    Ok((200, format!(r#"{{"released":{released},"releasing":{},"held":[]}}"#, !released)))
                }
            })
            .await
        })
    }

    async fn until(what: &str, ok: impl Fn() -> bool) {
        for _ in 0..500 {
            if ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting: {what}");
    }

    #[tokio::test]
    async fn a_confirmed_update_releases_what_each_start_of_the_api_held() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        state("0.1.14", "0.1.12", Some("0.1.14"), &[]).save(&root).unwrap();
        let fake = Arc::new(Fake { version: Default::default(), starts: AtomicU32::new(1), asked: Mutex::new(vec![]), busy: AtomicU32::new(2) });
        let task = spawn_loop(&root, "0.1.14", fake.clone());

        // Watched: nothing is asked.
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(fake.asked.lock().unwrap().is_empty());

        // Confirmed: asked until the API says released (twice busy, then done), then not again.
        state("0.1.14", "0.1.14", None, &[]).save(&root).unwrap();
        until("the first start released", || fake.asked.lock().unwrap().len() == 3).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(*fake.asked.lock().unwrap(), [1, 1, 1]);

        // A respawned API holds again (the same environment): asked again, once it answers released.
        fake.starts.store(2, Ordering::SeqCst);
        until("the second start released", || fake.asked.lock().unwrap().len() == 4).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(*fake.asked.lock().unwrap(), [1, 1, 1, 2]);
        task.abort();
    }

    /// An API that answers the release with anything but its word is asked at every turn. What is said of it is said once,
    /// and so is that its version is settled.
    #[tokio::test]
    async fn a_release_not_taken_is_said_once_however_often_it_is_asked() {
        let (log, _logging) = crate::ingress::tests::Log::begin();
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        state("0.1.14", "0.1.14", None, &[]).save(&root).unwrap();
        let asked = AtomicU32::new(0);
        let api = || Some(Held { version: "0.1.14".into(), start: 1, socket: Default::default(), secret: String::new() });
        let looped = release_when_settled(&root, Duration::from_millis(2), api, |_| {
            let n = asked.fetch_add(1, Ordering::SeqCst);
            async move { Ok(if n < 10 { (500, "no".to_string()) } else { (200, "<html>".to_string()) }) }
        });
        tokio::select! {
            _ = looped => unreachable!(),
            _ = until("asked again and again", || asked.load(Ordering::SeqCst) >= 20) => {}
        }
        let text = log.text();
        for (words, times) in [("is confirmed and settled", 1), ("its control socket answered 500", 1), ("its answer is not one", 1)] {
            assert_eq!(text.matches(words).count(), times, "{words}: {text}");
        }
    }

    #[tokio::test]
    async fn an_update_gone_back_from_never_releases() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        state("0.1.14", "0.1.12", Some("0.1.14"), &[]).save(&root).unwrap();
        let fake = Arc::new(Fake { version: Default::default(), starts: AtomicU32::new(1), asked: Mutex::new(vec![]), busy: AtomicU32::new(0) });
        let task = spawn_loop(&root, "0.1.14", fake.clone());
        state("0.1.12", "0.1.12", None, &["0.1.14"]).save(&root).unwrap();
        // It goes on (B52: another version's API may serve next), and asks this one nothing, at no start of it.
        for start in 2..5 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            fake.starts.store(start, Ordering::SeqCst);
        }
        assert!(fake.asked.lock().unwrap().is_empty() && !task.is_finished());
        task.abort();
    }

    /// B52 (row 87): the version before was settled long ago and its API released; then another version's API serves,
    /// by a handover. Nothing is asked of that one, at its first start or a later one, before its own version is settled.
    #[tokio::test]
    async fn an_api_handed_over_to_is_released_only_once_its_own_version_is_settled() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        state("0.1.14", "0.1.14", None, &[]).save(&root).unwrap();
        let fake = Arc::new(Fake { version: Default::default(), starts: AtomicU32::new(1), asked: Mutex::new(vec![]), busy: AtomicU32::new(0) });
        let task = spawn_loop(&root, "0.1.14", fake.clone());
        until("the version before is released", || fake.asked.lock().unwrap().len() == 1).await;

        state("0.1.14", "0.1.14", Some("0.1.15"), &[]).save(&root).unwrap();
        *fake.version.lock().unwrap() = "0.1.15".into();
        for start in 2..5 {
            fake.starts.store(start, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(*fake.asked.lock().unwrap(), [1], "watched, at each of its starts");
        // Its pointer moved, and still watched; then confirmed, its way back open.
        state("0.1.15", "0.1.14", Some("0.1.15"), &[]).save(&root).unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        confirmed_on("0.1.15", 6, None).save(&root).unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(*fake.asked.lock().unwrap(), [1], "confirmed and not settled");
        confirmed_on("0.1.15", 7, Some("days")).save(&root).unwrap();
        until("released once its own version is settled", || fake.asked.lock().unwrap().len() == 2).await;
        assert_eq!(*fake.asked.lock().unwrap(), [1, 4]);
        // Counted by the version and its start: another version's, settled too, at a start of the same number is asked.
        state("0.1.16", "0.1.16", None, &[]).save(&root).unwrap();
        *fake.version.lock().unwrap() = "0.1.16".into();
        until("the next version's API is asked", || fake.asked.lock().unwrap().len() == 3).await;
        assert_eq!(*fake.asked.lock().unwrap(), [1, 4, 4]);
        task.abort();
    }

    /// With one API whose start held nothing, nothing is asked, as before B52.
    #[tokio::test]
    async fn an_api_that_holds_nothing_is_asked_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        state("0.1.14", "0.1.14", None, &[]).save(&root).unwrap();
        let fake = Arc::new(Fake { version: Default::default(), starts: AtomicU32::new(1), asked: Mutex::new(vec![]), busy: AtomicU32::new(0) });
        let task = spawn_loop(&root, "", fake.clone());
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(fake.asked.lock().unwrap().is_empty());
        task.abort();
    }

    #[tokio::test]
    async fn a_state_that_cannot_be_read_keeps_them_held_until_it_can() {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().to_path_buf());
        std::fs::create_dir_all(root.update()).unwrap();
        std::fs::write(root.state_file(), "{ \"current\": \"0.1.1").unwrap();
        let fake = Arc::new(Fake { version: Default::default(), starts: AtomicU32::new(1), asked: Mutex::new(vec![]), busy: AtomicU32::new(0) });
        let task = spawn_loop(&root, "0.1.14", fake.clone());
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(fake.asked.lock().unwrap().is_empty());
        state("0.1.14", "0.1.14", None, &[]).save(&root).unwrap();
        until("released once readable", || fake.asked.lock().unwrap().len() == 1).await;
        task.abort();
    }

    /// Why the supervisor reads the state and the API never does: a reader that shares delete (std's
    /// default, on Windows too) never fails the helper's save, which renames over the file it reads.
    #[test]
    fn reading_the_state_never_fails_the_helpers_save() {
        let dir = tempfile::tempdir().unwrap();
        let root = Arc::new(Root(dir.path().to_path_buf()));
        state("0.1.14", "0.1.12", Some("0.1.14"), &[]).save(&root).unwrap();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reader = {
            let (root, stop) = (root.clone(), stop.clone());
            std::thread::spawn(move || {
                let mut reads = 0u32;
                while !stop.load(Ordering::SeqCst) {
                    UpdateState::load(&root).expect("a read never meets a half-written state");
                    reads += 1;
                }
                reads
            })
        };
        let mut failed = 0;
        for i in 0..300 {
            let lkg = if i % 2 == 0 { "0.1.14" } else { "0.1.12" };
            if state("0.1.14", lkg, None, &[]).save(&root).is_err() {
                failed += 1;
            }
        }
        stop.store(true, Ordering::SeqCst);
        let reads = reader.join().unwrap();
        assert_eq!(failed, 0, "saves failed while the state was read ({reads} reads)");
        assert!(reads > 0);
    }
}
