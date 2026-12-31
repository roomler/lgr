//! B52 (FR-20.20, `docs/architecture/updates-without-a-gap.md`, "The handover, step by step", steps 3 to 5): another
//! version's API, started beside the one that serves, on the same database, with a port, a control socket and a front
//! secret of its own. It stands by (`packages/api/src/front/standby.ts`) until it is told to serve.
//!
//! ⚠ It is no child of [`crate::supervisor::Supervisor`]'s list: that keeper starts again what exits, and counts its
//! exits against the version that serves. A standby is started once and watched here, and every way out of [`tend`] ends
//! its process: a second API left running would hold memory, a port and, told to serve by mistake, the leases.
//!
//! **Its limits** ([`Clock`]): three minutes to be proven, the time its marked migration steps run aside; those steps to
//! the end of the update window ([`StepsFor`]); and, once proven, 60 seconds to be asked for.
//!
//! **Whose fault it is that there is none** ([`Fault`]): in doubt the attempt's, never the version's, so a port taken
//! or a database away for a minute puts no good version on the failed list.
//!
//! It is handed over to by `handover.rs`. Only the update helper asks for either (`switch_asks.rs`, B53), for an update and
//! for its way back.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

use crate::child::{ChildSpec, Running, Stop};
use crate::config::Paths;
use crate::front::Front;
use crate::supervisor::Halted;

/// The word to the API (`front/standby.ts#API_MODE_ENV`).
pub const MODE_ENV: &str = "LGR_API_MODE";
/// How long a standby has to be proven, the time its marked steps run aside.
pub const PROOF: Duration = Duration::from_secs(180);
/// How long a proven standby waits to be asked for.
pub const ASKED: Duration = Duration::from_secs(60);
/// A person's way back has no update window. The version gone back to ran its marked steps before it was left, so what
/// runs again is only what was written since, found by an index: seconds. Past three minutes, the proof's own time, the
/// person is better served by the way back by a restart, whose gap is seconds too.
pub const STEPS_WAY_BACK: Duration = Duration::from_secs(180);
/// The grace of a standby that is ended: it serves nobody and holds nothing.
const END_GRACE: Duration = Duration::from_secs(5);
const LOOK_EVERY: Duration = Duration::from_millis(500);
/// One ask of its status: its check reads every model, each for 5 s at most.
const ASK: Duration = Duration::from_secs(20);

/// How long the marked steps may run, from the standby's start (`switch_asks.rs` names it).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepsFor {
    /// An update: until its window ends, so long from now.
    Window(Duration),
    /// A way back: [`STEPS_WAY_BACK`].
    WayBack,
}

impl StepsFor {
    fn bound(self) -> Duration {
        match self {
            StepsFor::Window(left) => left,
            StepsFor::WayBack => STEPS_WAY_BACK,
        }
    }
}

/// What the end of a standby says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Fault {
    /// This attempt failed: another is made at a later chance. Every doubt is this.
    Attempt,
    /// This version is switched to by a restart at the quiet gate (the design's row 7).
    Restart,
    /// The version is not what it says it is.
    Version,
}

/// The limits, a field so that a test can shorten them.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub proof: Duration,
    pub asked: Duration,
    pub every: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self { proof: PROOF, asked: ASKED, every: LOOK_EVERY }
    }
}

/// What one look at the standby said.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Said {
    /// Not proven yet, and why.
    NotYet(String),
    /// Its marked steps run.
    Steps,
    Proven,
    /// It can never be proven.
    Never(Fault, String),
}

/// When a standby is ended, by what the looks said. Every time is since its start.
#[derive(Debug)]
struct Clock {
    limits: Limits,
    steps_for: Duration,
    /// How long its marked steps ran, up to the last look.
    steps: Duration,
    last: Duration,
    in_steps: bool,
    proven: Option<Duration>,
    why: String,
}

impl Clock {
    fn new(limits: Limits, steps_for: StepsFor) -> Self {
        Self { limits, steps_for: steps_for.bound(), steps: Duration::ZERO, last: Duration::ZERO, in_steps: false, proven: None, why: "it has not answered yet".into() }
    }

    fn saw(&mut self, at: Duration, said: &Said) {
        if self.in_steps {
            self.steps += at.saturating_sub(self.last);
        }
        self.last = at;
        self.in_steps = *said == Said::Steps;
        match said {
            Said::NotYet(why) => self.why.clone_from(why),
            Said::Proven => self.proven = self.proven.or(Some(at)),
            Said::Steps | Said::Never(..) => {}
        }
    }

    /// When it is ended if nothing more is seen. Never without a limit: the steps' time that is set aside is itself
    /// inside `steps_for`.
    fn ends_at(&self) -> Duration {
        match self.proven {
            Some(at) => at + self.limits.asked,
            None if self.in_steps => self.steps_for,
            None => self.limits.proof + self.steps.min(self.steps_for),
        }
    }

    fn over(&self) -> (Fault, String) {
        match self.proven {
            Some(_) => (Fault::Attempt, format!("it was proven, and not asked for the handover within {} s", self.limits.asked.as_secs())),
            None if self.in_steps => (Fault::Restart, "its marked migration steps still ran when their time ended".into()),
            None => (Fault::Attempt, format!("it was not proven within {} s: {}", self.limits.proof.as_secs(), self.why)),
        }
    }
}

/// What the standby's `/status` says of it (`front/standby.ts#standbyStatus`), for the version that was asked for.
pub fn read_status(answer: &anyhow::Result<(u16, String)>, version: &str) -> Said {
    let v: serde_json::Value = match answer {
        Ok((200, body)) => match serde_json::from_str(body) {
            Ok(v) => v,
            Err(_) => return Said::NotYet("its status cannot be read".into()),
        },
        Ok((code, _)) => return Said::NotYet(format!("its control socket answered {code}")),
        Err(e) => return Said::NotYet(format!("its control socket does not answer: {e:#}")),
    };
    let s = &v["standby"];
    if s["mode"] != "standby" {
        // ⚠ A version from before the standby would serve beside the one that serves: ended at once.
        return Said::Never(Fault::Restart, "it does not stand by: this version does not know how".into());
    }
    if s["version"] != version {
        return Said::Never(Fault::Version, format!("it says it is version {}, not {version}", s["version"].as_str().unwrap_or("unknown")));
    }
    // A version from before the word has none, and answers only once it is ready.
    match s["phase"].as_str() {
        Some("steps") => return Said::Steps,
        Some("ready") | None => {}
        Some(phase) => return Said::NotYet(format!("it is {phase}")),
    }
    let check = &s["check"];
    let some = |v: &serde_json::Value| v.as_array().is_some_and(|a| !a.is_empty());
    if some(&check["migrations"]["waiting"]) || some(&check["indexes"]["missing"]) {
        return Said::Never(Fault::Restart, problems(check));
    }
    if check["ok"] != true {
        // Not `Never`: a database slow for a moment fails a read, and the next check is ten seconds away.
        return Said::NotYet(problems(check));
    }
    Said::Proven
}

fn problems(check: &serde_json::Value) -> String {
    let said: Vec<&str> = check["problems"].as_array().into_iter().flatten().filter_map(|p| p.as_str()).collect();
    if said.is_empty() { "its check of itself did not pass".into() } else { said.join(" ") }
}

/// The proof (the design's step 5): its status, then its health page and the web app's first page.
async fn look(front: &Front, version: &str) -> Said {
    let said = read_status(&crate::control::call(&front.socket, &front.secret, "GET", "/status", ASK).await, version);
    if said != Said::Proven {
        return said;
    }
    for path in ["/api/health", "/"] {
        match tokio::time::timeout(ASK, crate::ingress::ask(front.port, &front.secret, path)).await {
            Ok(Ok(200)) => {}
            Ok(Ok(code)) => return Said::NotYet(format!("{path} answered {code}")),
            Ok(Err(e)) => return Said::NotYet(format!("{path} did not answer: {e:#}")),
            Err(_) => return Said::NotYet(format!("{path} did not answer in time")),
        }
    }
    Said::Proven
}

const TOO_LITTLE_MEMORY: &str = "too little memory for a second API";
const MEMORY_NOT_JUDGED: &str = "no second API, since the memory cannot be judged";

/// Whether `why`, a supervisor's reason for no standby, is of memory ([`enough_memory`]): it says nothing of the version.
pub fn for_memory(why: &str) -> bool {
    why.starts_with(TOO_LITTLE_MEMORY) || why.starts_with(MEMORY_NOT_JUDGED)
}

/// The check of free memory (the design's "Memory and disk on the smallest machine"): one and a half times what the API
/// that runs uses must be free. What cannot be read is a no.
pub fn enough_memory(free: Option<u64>, api: Option<u64>) -> Result<(), String> {
    let mb = |b: u64| b / (1024 * 1024);
    let needed = api.filter(|&b| b > 0).map(|b| b.saturating_add(b / 2));
    match (free, needed) {
        (Some(free), Some(needed)) if free >= needed => Ok(()),
        (Some(free), Some(needed)) => Err(format!("{TOO_LITTLE_MEMORY}: {} MB free, {} MB needed", mb(free), mb(needed))),
        (free, needed) => {
            let say = |b: Option<u64>| b.map_or("cannot be read".to_string(), |b| format!("{} MB", mb(b)));
            Err(format!("{MEMORY_NOT_JUDGED}: free {}, needed {}", say(free), say(needed)))
        }
    }
}

/// What the status says of the last standby. It stays after its end, so that a shop's status says why no handover came.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub version: String,
    /// `starting`, `steps`, `proven`, `taken`, `ended`, or `refused`: never started.
    pub state: &'static str,
    pub pid: Option<u32>,
    pub reason: Option<String>,
    pub fault: Option<Fault>,
}

impl Report {
    pub fn refused(version: &str, fault: Fault, reason: &str) -> Self {
        Self { version: version.into(), state: "refused", pid: None, reason: Some(reason.into()), fault: Some(fault) }
    }
}

/// What to start: another version's directory, beside the API that `serving` fronts.
#[derive(Clone)]
pub struct Plan {
    pub paths: Paths,
    pub version: String,
    /// The home of the supervisor that runs: whose version starts it, and what that says of the APIs it starts.
    pub supervisor: PathBuf,
    pub mongo_uri: Option<String>,
    pub serving: Front,
    pub steps: StepsFor,
}

impl Plan {
    /// This version's API behind `front`, as any start of it: no word that it stands by, and the contract steps judged
    /// now. ⚠ The version it is told is read from its `HOME.json`, and is the supervisor's own when that cannot be read
    /// (`updates.rs#running_version`): refused then, or a good version would be blamed for saying what it was told.
    fn spec(&self, front: &Front) -> anyhow::Result<ChildSpec> {
        let spec = crate::config::api_spec(&self.paths, self.mongo_uri.as_deref(), Some(front))?;
        let told = spec.env.get("LGR_SERVER_VERSION").map_or("", String::as_str);
        anyhow::ensure!(told == self.version, "its home reads as version {told}, not {}", self.version);
        Ok(spec)
    }

    /// Its front and what to run. A version that knows no standby is never started as one: it would build its indexes
    /// and run its migrations beside the version that serves before anything could be asked of it.
    fn prepare(&self) -> Result<(Front, ChildSpec), (Fault, String)> {
        let attempt = |e: anyhow::Error| (Fault::Attempt, format!("it could not be started: {e:#}"));
        let lines = crate::install::ReleaseLines::read(&self.paths.home).map_err(attempt)?;
        if let Some(why) = lines.no_standby(&self.version) {
            return Err((Fault::Restart, why));
        }
        let front = crate::front::beside(&self.serving).map_err(attempt)?;
        let mut spec = self.spec(&front).map_err(attempt)?;
        if let Some(why) = lines.unknown_to(&self.supervisor, &self.version).map_err(|e| (Fault::Attempt, format!("this server's own home cannot be read: {e:#}")))? {
            return Err((Fault::Restart, why));
        }
        spec.name = "standby".into();
        spec.env.insert(MODE_ENV.into(), "standby".into());
        // Always held: whether the version is settled is judged when it serves (row 87).
        spec.env.insert(crate::migration_hold::CONTRACT_ENV.into(), "hold".into());
        Ok((front, spec))
    }
}

/// A proven standby, handed to who asked for it. Dropped before it is adopted, its process is ended, its socket file
/// removed and the status says so; until then no other can be started ([`Handle::over`]).
///
/// ⚠ What waits for its end ([`Taken::hold_back`]) goes with its process wherever that goes, and is let go only once the
/// process is gone: the API before is started again by it, and never beside this one.
pub struct Taken {
    /// Its process, and the way back to [`tend`], which ends it.
    live: Option<(Running, oneshot::Sender<Returned>)>,
    /// The API before it, stopped for it.
    before: Option<Halted>,
    told: bool,
    pub front: Front,
    plan: Plan,
}

/// A process that comes back to [`tend`]. ⚠ Dropped in this order: the process, then what waited for its end.
struct Returned {
    running: Running,
    before: Option<Halted>,
    told: bool,
}

impl Taken {
    /// What the supervisor keeps of it once it serves: the spec of a start as any other. ⚠ Never the standby's own, whose
    /// first crash would bring the only API back as a standby. Asked once the switch is recorded: whether the contract
    /// steps are held is judged at the ask (`config.rs#update_env`).
    pub fn spec_to_keep(&self) -> anyhow::Result<ChildSpec> {
        self.plan.spec(&self.front)
    }

    /// Where its version is.
    pub fn paths(&self) -> &Paths {
        &self.plan.paths
    }

    /// The API before is stopped for this one, and starts again only when this one's process has ended or never served.
    pub fn hold_back(&mut self, before: Halted) {
        self.before = Some(before);
    }

    /// It is told to serve from here on, and may do so though it never says it: a print may run in it when it is ended.
    pub fn told_to_serve(&mut self) {
        self.told = true;
    }

    /// Its process runs no more, though nobody ended it.
    pub fn gone(&mut self) -> bool {
        self.live.as_mut().is_none_or(|(running, _)| !matches!(running.child.try_wait(), Ok(None)))
    }

    /// Its process has exited, with this code.
    pub async fn exited(&mut self) -> Option<i32> {
        match self.live.as_mut() {
            Some((running, _)) => running.child.wait().await.ok().and_then(|s| s.code()),
            None => None,
        }
    }

    /// Its process, the taker's to end from here on, and what waits for that end.
    pub fn adopt(mut self) -> (Running, Front, Option<Halted>) {
        let (running, _) = self.live.take().expect("taken once, and adopted once");
        (running, self.front.clone(), self.before.take())
    }
}

impl Drop for Taken {
    fn drop(&mut self) {
        let Some((running, back)) = self.live.take() else { return };
        // Its watcher is gone when the server stops: the process ends with `running`, which is dropped here.
        if let Err(returned) = back.send(Returned { running, before: self.before.take(), told: self.told }) {
            let _ = std::fs::remove_file(&self.front.socket);
            drop(returned);
        }
    }
}

enum Ctl {
    /// Not asked for yet: the helper takes its ask back by it (B53).
    #[allow(dead_code)]
    End(String),
    Kill,
    Take(oneshot::Sender<Result<Taken, String>>),
}

/// The standby as the supervisor holds it. Dropped, its channel closes and [`tend`] ends the process.
pub struct Handle {
    ctl: mpsc::Sender<Ctl>,
    task: tokio::task::JoinHandle<()>,
    report: Arc<Mutex<Report>>,
}

impl Handle {
    pub fn start(plan: &Plan, limits: Limits) -> Result<Self, (Fault, String)> {
        let (front, spec) = plan.prepare()?;
        let running = crate::child::spawn(&spec).map_err(|e| (Fault::Attempt, format!("it could not be started: {e}")))?;
        let pid = running.child.id();
        tracing::info!(version = %plan.version, pid, port = front.port, "another version's API starts beside the one that serves");
        let report = Arc::new(Mutex::new(Report { version: plan.version.clone(), state: "starting", pid, reason: None, fault: None }));
        let (ctl, orders) = mpsc::channel(4);
        let clock = Clock::new(limits, plan.steps);
        let task = tokio::spawn(tend(running, spec, plan.clone(), front, clock, report.clone(), orders));
        Ok(Self { ctl, task, report })
    }

    pub fn report(&self) -> Report {
        self.report.lock().unwrap().clone()
    }

    /// Its process is gone, or its taker's ([`Taken::adopt`]).
    pub fn over(&self) -> bool {
        self.task.is_finished()
    }

    /// End it, and wait until its process is gone.
    #[allow(dead_code)]
    pub async fn end(self, why: &str) {
        let _ = self.ctl.send(Ctl::End(why.into())).await;
        let _ = self.task.await;
    }

    /// End it at once, with no ask: the supervisor stops, and its database after it.
    pub async fn kill(self) {
        let _ = self.ctl.send(Ctl::Kill).await;
        let _ = self.task.await;
    }

    /// Take the proven standby for the handover. One that is not proven stays as it is.
    pub fn take(&self) -> impl std::future::Future<Output = Result<Taken, String>> + Send + 'static {
        let ctl = self.ctl.clone();
        async move {
            let gone = || "the standby has ended".to_string();
            let (tx, rx) = oneshot::channel();
            ctl.send(Ctl::Take(tx)).await.map_err(|_| gone())?;
            rx.await.map_err(|_| gone())?
        }
    }
}

enum Next {
    Exited(Option<i32>),
    Order(Option<Ctl>),
    Looked(Said),
    TimeUp,
}

/// Watch the standby until it is taken or ended. ⚠ Each return but the taken one has ended the process first.
async fn tend(mut running: Running, spec: ChildSpec, plan: Plan, front: Front, mut clock: Clock, report: Arc<Mutex<Report>>, mut orders: mpsc::Receiver<Ctl>) {
    let start = Instant::now();
    let set = |state: &'static str| report.lock().unwrap().state = state;
    let one_look = |every: Duration| {
        let (front, version) = (front.clone(), plan.version.clone());
        Box::pin(async move {
            tokio::time::sleep(every).await;
            look(&front, &version).await
        })
    };
    // Kept across the orders: one begun anew at each would never end while it is asked for again and again.
    let mut looking = one_look(clock.limits.every);
    let (fault, why, kill) = loop {
        let ends = start + clock.ends_at();
        let proven = clock.proven.is_some();
        let next = tokio::select! {
            biased;
            exit = running.child.wait() => Next::Exited(exit.ok().and_then(|s| s.code())),
            _ = tokio::time::sleep_until(ends) => Next::TimeUp,
            order = orders.recv() => Next::Order(order),
            said = &mut looking, if !proven => Next::Looked(said),
        };
        match next {
            Next::Exited(code) => break (Fault::Attempt, code.map_or("it was killed".into(), |c| format!("it exited with {c}")), false),
            Next::TimeUp => {
                let (fault, why) = clock.over();
                break (fault, why, false);
            }
            Next::Order(Some(Ctl::Kill)) => break (Fault::Attempt, "the server stops".into(), true),
            Next::Order(Some(Ctl::End(why))) => break (Fault::Attempt, why, false),
            Next::Order(None) => break (Fault::Attempt, "nobody holds it any more".into(), false),
            Next::Order(Some(Ctl::Take(reply))) if !proven => {
                let _ = reply.send(Err("the standby is not proven yet".into()));
            }
            Next::Order(Some(Ctl::Take(reply))) => {
                set("taken");
                let (back, mut returned) = oneshot::channel();
                // Who asked may be gone: the answer is dropped then, and its process comes back too.
                let _ = reply.send(Ok(Taken { live: Some((running, back)), before: None, told: false, front: front.clone(), plan }));
                loop {
                    // What came back first: a stop of the server waits for the end of that process, as for any other.
                    tokio::select! {
                        biased;
                        back = &mut returned => {
                            match back {
                                Ok(Returned { running, before, told }) => {
                                    end(running, &front, if told { End::Served(&spec) } else { End::Asked }).await;
                                    // Not before: two would serve.
                                    drop(before);
                                    ended(&report, Fault::Attempt, "who asked for it let it go");
                                }
                                // Its taker's own from here on: what follows of it is not told here.
                                Err(_) => report.lock().unwrap().pid = None,
                            }
                            return;
                        }
                        order = orders.recv() => match order {
                            Some(Ctl::Take(reply)) => {
                                let _ = reply.send(Err("the standby is taken already".into()));
                            }
                            // Nobody holds it here, or the server stops: its taker ends it, and it dies with its taker.
                            _ => return,
                        },
                    }
                }
            }
            Next::Looked(Said::Never(fault, why)) => break (fault, why, false),
            Next::Looked(said) => {
                looking = one_look(clock.limits.every);
                clock.saw(start.elapsed(), &said);
                match said {
                    Said::Steps => set("steps"),
                    Said::Proven => {
                        set("proven");
                        tracing::info!(version = %plan.version, "the API that stands by is proven");
                    }
                    _ => set("starting"),
                }
            }
        }
    };
    end(running, &front, if kill { End::AtOnce } else { End::Asked }).await;
    ended(&report, fault, &why);
}

fn ended(report: &Mutex<Report>, fault: Fault, why: &str) {
    let mut r = report.lock().unwrap();
    tracing::warn!(version = %r.version, ?fault, why, "the API that stood by is ended");
    (r.state, r.pid, r.reason, r.fault) = ("ended", None, Some(why.into()), Some(fault));
}

/// How a standby is ended.
enum End<'a> {
    AtOnce,
    /// It serves nobody and holds nothing.
    Asked,
    /// It was told to serve: whatever it said, it may serve and print, so it is stopped as the API before it is.
    Served(&'a ChildSpec),
}

async fn end(running: Running, front: &Front, how: End<'_>) {
    match how {
        End::AtOnce => running.kill().await,
        End::Asked => {
            running.stop(&Stop::Control { socket: front.socket.clone(), secret: front.secret.clone(), fiscal_grace: END_GRACE }, END_GRACE).await;
        }
        End::Served(spec) => {
            running.stop_in_a_handover(&spec.stop, spec.grace, END_GRACE, false).await;
        }
    }
    let _: std::io::Result<()> = std::fs::remove_file::<&PathBuf>(&front.socket);
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::backoff::Policy;
    use crate::ingress::Upstream;
    use crate::install::{Attempt, Returned, Root, UpdateState};
    use crate::migration_hold::{again_file, record_again, AgainDone, FAILED_ENV};
    use crate::replication::{ApiPages, Built, PageSource};
    use crate::serving::{handed_over_to, Api};
    use crate::supervisor::{look_at_each_api, Supervisor, API_CHILD};
    use std::path::Path;

    const fn s(n: u64) -> Duration {
        Duration::from_secs(n)
    }
    const MB: u64 = 1024 * 1024;

    fn clock(steps: StepsFor) -> Clock {
        Clock::new(Limits::default(), steps)
    }

    #[test]
    fn a_standby_not_proven_in_three_minutes_is_over_and_the_attempt_is_blamed() {
        let mut c = clock(StepsFor::Window(s(3600)));
        assert_eq!(c.ends_at(), s(180));
        c.saw(s(100), &Said::NotYet("its database does not answer".into()));
        assert_eq!(c.ends_at(), s(180));
        assert_eq!(c.over(), (Fault::Attempt, "it was not proven within 180 s: its database does not answer".into()));
    }

    #[test]
    fn the_time_its_marked_steps_run_is_set_aside_up_to_the_windows_end() {
        let mut c = clock(StepsFor::Window(s(3600)));
        c.saw(s(10), &Said::Steps);
        assert_eq!(c.ends_at(), s(3600), "while they run only the window ends it");
        c.saw(s(1000), &Said::Steps);
        assert_eq!(c.over(), (Fault::Restart, "its marked migration steps still ran when their time ended".into()));
        // They ended at 1010: 1000 s of steps, and the three minutes for the rest.
        c.saw(s(1010), &Said::NotYet("it is starting".into()));
        assert_eq!(c.ends_at(), s(1180));
        assert_eq!(c.over().0, Fault::Attempt);
        // Steps that run on and off never pass the window and the three minutes.
        for n in 0..100 {
            c.saw(s(1100 + 200 * n), &Said::Steps);
            c.saw(s(1200 + 200 * n), &Said::NotYet("it is starting".into()));
        }
        assert_eq!(c.ends_at(), s(3780));
    }

    #[test]
    fn a_way_back_a_person_asked_gives_the_steps_three_minutes_of_their_own() {
        let mut c = clock(StepsFor::WayBack);
        c.saw(s(5), &Said::Steps);
        assert_eq!(c.ends_at(), STEPS_WAY_BACK);
    }

    #[test]
    fn a_proven_standby_waits_sixty_seconds_from_its_first_proof() {
        let mut c = clock(StepsFor::Window(s(3600)));
        c.saw(s(170), &Said::Proven);
        c.saw(s(175), &Said::Proven);
        assert_eq!(c.ends_at(), s(230));
        assert_eq!(c.over(), (Fault::Attempt, "it was proven, and not asked for the handover within 60 s".into()));
    }

    /// What a standby of version 2.0.0 answers, with `f` changed in its `standby`.
    fn status(f: impl Fn(&mut serde_json::Value)) -> anyhow::Result<(u16, String)> {
        let mut v = serde_json::json!({ "mode": "standby", "version": "2.0.0", "phase": "ready", "check": {
            "ok": true, "problems": [], "migrations": { "run": [], "held": [], "waiting": [] }, "indexes": { "missing": [] } } });
        f(&mut v);
        Ok((200, serde_json::json!({ "ok": true, "standby": v }).to_string()))
    }

    #[test]
    fn its_status_is_read_for_the_version_asked_and_only_another_version_is_the_versions_fault() {
        let read = |a: &anyhow::Result<(u16, String)>| read_status(a, "2.0.0");
        assert_eq!(read(&status(|_| {})), Said::Proven);
        assert_eq!(read(&status(|v| { v.as_object_mut().unwrap().remove("phase"); })), Said::Proven, "a version from before the word");
        assert_eq!(read(&status(|v| { v["phase"] = "steps".into(); v["check"] = serde_json::Value::Null; })), Said::Steps);
        assert_eq!(read(&status(|v| v["phase"] = "starting".into())), Said::NotYet("it is starting".into()));
        assert!(matches!(read(&status(|v| v["version"] = "1.0.0".into())), Said::Never(Fault::Version, _)));
        // Row 7: a step that waits, and an index its serve would build.
        assert!(matches!(read(&status(|v| { v["check"]["ok"] = false.into(); v["check"]["migrations"]["waiting"] = serde_json::json!(["0099-x"]); })), Said::Never(Fault::Restart, _)));
        assert!(matches!(read(&status(|v| { v["check"]["ok"] = false.into(); v["check"]["indexes"]["missing"] = serde_json::json!([{ "model": "Org" }]); })), Said::Never(Fault::Restart, _)));
        // A check that failed may pass the next time: a slow database is not the version's fault.
        assert_eq!(read(&status(|v| { v["check"]["ok"] = false.into(); v["check"]["problems"] = serde_json::json!(["1 model(s) could not be read: Org."]); })), Said::NotYet("1 model(s) could not be read: Org.".into()));
        // A version that knows no standby serves beside the one that serves.
        assert!(matches!(read(&Ok((200, r#"{"ok":true}"#.into()))), Said::Never(Fault::Restart, _)));
        assert!(matches!(read(&Err(anyhow::anyhow!("refused"))), Said::NotYet(_)));
        assert!(matches!(read(&Ok((503, String::new()))), Said::NotYet(_)));
    }

    #[test]
    fn a_second_api_needs_one_and_a_half_times_what_the_first_uses_and_what_cannot_be_read_is_a_no() {
        assert_eq!(enough_memory(Some(600 * MB), Some(400 * MB)), Ok(()));
        assert_eq!(enough_memory(Some(599 * MB), Some(400 * MB)), Err("too little memory for a second API: 599 MB free, 600 MB needed".into()));
        for (free, api) in [(None, Some(400 * MB)), (Some(9000 * MB), None), (Some(9000 * MB), Some(0)), (None, None)] {
            let no = enough_memory(free, api).unwrap_err();
            assert!(no.contains("cannot be judged") && no.contains("cannot be read"), "{no}");
        }
        let proc = "MemTotal:  9 kB\nMemAvailable:    2048 kB\n";
        assert_eq!(crate::preflight::kb_line(proc, "MemAvailable:"), Some(2 * MB));
        assert_eq!(crate::preflight::kb_line(proc, "VmSwap:"), None);
        // And both are readable here, of this process.
        #[cfg(not(target_os = "macos"))]
        assert!(crate::preflight::used_by(std::process::id()).unwrap() > MB);
        assert!(crate::preflight::free_ram().is_none_or(|b| b > MB));
        // On macOS neither is read: no second API there, and the status says why.
        #[cfg(target_os = "macos")]
        assert_eq!((crate::preflight::free_ram(), crate::preflight::used_by(std::process::id())), (None, None));
    }

    /// An API's double, run by the real Bun: what it does is `does.txt` in its package. It speaks the control socket and
    /// the port as the API does, behind the front secret.
    const DOUBLE: &str = r#"
const { appendFileSync, existsSync, readFileSync, rmSync } = require('node:fs')
// What it is told to answer, read at each ask, so that a test can change it.
const tells = () => existsSync('tells.json') ? JSON.parse(readFileSync('tells.json', 'utf8')) : {}
let paused = false, serves = false, stopped = 0
setInterval(() => { if (existsSync('dies.txt')) { appendFileSync('gone.txt', '1'); process.exit(9) } }, 50)
// It serves from now on. Two that do at one time are written down, each by its pid and its birth: Windows gives the pid of a
// process that is gone to another program within seconds.
const begins = () => {
  const born = p => {
    if (process.platform !== 'win32') { try { process.kill(p, 0); return '1' } catch { return '' } }
    const { dlopen } = require('bun:ffi')
    const k = dlopen('kernel32.dll', { OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'ptr' }, GetProcessTimes: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' }, GetExitCodeProcess: { args: ['ptr', 'ptr'], returns: 'i32' }, CloseHandle: { args: ['ptr'], returns: 'i32' } }).symbols
    const h = k.OpenProcess(0x1000, 0, p), at = new BigUint64Array(4), code = new Uint32Array(1)
    if (!h) return ''
    const runs = k.GetExitCodeProcess(h, code) && code[0] === 259 && k.GetProcessTimes(h, at, at.subarray(1), at.subarray(2), at.subarray(3))
    k.CloseHandle(h)
    return runs ? String(at[0]) : ''
  }
  for (const [p, was] of existsSync('../../serve.txt') ? readFileSync('../../serve.txt', 'utf8').split(' ').filter(Boolean).map(w => w.split(':')) : []) if (Number(p) !== process.pid && was && born(Number(p)) === was) appendFileSync('../../two.txt', p + '+' + process.pid + ' ')
  appendFileSync('../../serve.txt', process.pid + ':' + born(process.pid) + ' ')
  serves = true
}
appendFileSync('starts.txt', process.pid + ' ')
const e = process.env, does = readFileSync('does.txt', 'utf8'), standby = e.LGR_API_MODE === 'standby' && does !== 'serves'
if (does === 'exits') process.exit(3)
if (does === 'refuses') process.exit(7)
if (!standby) begins()
const mine = r => r.headers.get('x-lgr-front') === e.LGR_FRONT_SECRET
const check = { ok: true, problems: [], migrations: { waiting: [] }, indexes: { missing: [] } }
const said = { mode: 'standby', version: e.LGR_SERVER_VERSION, phase: does === 'steps' ? 'steps' : 'ready', check, contract: e.LGR_MIGRATIONS_CONTRACT }
rmSync(e.LGR_CONTROL_SOCKET, { force: true })
appendFileSync('instance.txt', e.LGR_API_INSTANCE + ' ')
appendFileSync('gone-at-start.txt', (e.LGR_API_GONE || 'none') + ' ')
Bun.serve({ unix: e.LGR_CONTROL_SOCKET, async fetch(r) {
  if (!mine(r)) return new Response('', { status: 403 })
  const { pathname: path, search } = new URL(r.url)
  appendFileSync('asked.txt', path + ' ')
  const t = tells()
  // Something began since its last empty answer.
  if (path === '/stop' && search && t.begun) return Response.json({ code: 'at_work', idle: false, count: t.begun.length, work: t.begun }, { status: 409 })
  if (path === '/stop' && t.stop === 'hangs') return new Response('{}', { status: 202 })
  // It takes so many ms to end by itself, and then says that nobody ended it.
  if (path === '/stop') { stopped ||= Date.now(); setTimeout(() => { appendFileSync('whole.txt', '1'); process.exit(0) }, t.stop ?? 10); return new Response('{}', { status: 202 }) }
  // A print goes on for so many ms after the stop was asked; or its answer does not come, or does not say.
  if (path === '/fiscal' && t.fiscal === 'slow') return new Promise(() => {})
  if (path === '/fiscal' && t.fiscal === 'unclear') return new Response('{}', { status: 500 })
  if (path === '/fiscal') return Response.json({ fiscalInFlight: stopped && Date.now() - stopped < (t.fiscal ?? 0) ? 1 : 0 })
  if (path === '/die') process.exit(9)
  if (t.hangs?.includes(path)) return new Promise(() => {})
  if (t.old?.includes(path)) return new Response('{}', { status: 404 })
  if (path === '/moves') return Response.json({ inWork: t.moves ?? [] })
  if (path === '/drain') { paused = !t.unpaused; return Response.json({ paused: true, leaseMs: 15000 }) }
  if (path === '/drain/end') { paused = false; return Response.json({ paused: false, begun: 0 }) }
  if (path === '/work') {
    if (r.headers.get('connection') !== 'close') appendFileSync('../../kept.txt', path)
    const work = t.work ?? []
    return Response.json({ idle: !work.length, paused, count: work.length, work })
  }
  if (path === '/serve') {
    appendFileSync('gone.txt', (new URLSearchParams(search).get('gone') || 'none') + ' ')
    if (t.serve === 'exits') process.exit(5)
    if (t.serve === 'begins and does not say it') { begins(); return new Promise(() => {}) }
    if (t.serve === 'says nothing' || t.serve === 'steps') return new Promise(() => {})
    if (t.serve === 'answers with no word') return Response.json({})
    if (t.serve) return Response.json({ serving: false, error: t.serve }, { status: 500 })
    begins()
    return Response.json({ serving: true, version: e.LGR_SERVER_VERSION })
  }
  // The asks that stand still (FR-20.152); untold, it cannot read them.
  if (path === '/way-back/take-up' && r.method === 'POST') return t.standing ? Response.json({ stands: t.standing.includes(new URLSearchParams(search).get('ask')) }) : new Response('{}', { status: 500 })
  if (path === '/replication/page') return new Response(null, { status: 204 })
  if (path === '/migrations/release') return Response.json({ released: true, held: [] })
  return Response.json({ ok: true, uptimeSecs: 1, pid: process.pid, as: [e.LGR_SERVER_VERSION, e.LGR_API_MODE ?? null, e.LGR_MIGRATIONS_CONTRACT ?? null], migrations: { failedVersions: existsSync('failed.txt') ? readFileSync('failed.txt', 'utf8').split(',') : [] }, ...(serves ? {} : { standby: { ...said, phase: t.serve === 'steps' ? 'steps' : said.phase } }) })
} })
Bun.serve({ hostname: '127.0.0.1', port: Number(e.PORT), fetch: r => new Response('', { status: !mine(r) || r.headers.get('host') !== 'localhost' ? 403 : does === 'no ' + new URL(r.url).pathname ? 500 : 200 }) })
"#;

    /// A version's directory, its API the double that `does`, and the data both share.
    pub(crate) fn version(root: &Path, v: &str, does: &str) -> Paths {
        let home = root.join(v);
        std::fs::create_dir_all(home.join("package").join("app")).unwrap();
        std::fs::write(home.join("package").join("app").join("server.js"), DOUBLE).unwrap();
        std::fs::write(home.join("package").join("does.txt"), does).unwrap();
        std::fs::write(home.join("HOME.json"), format!(r#"{{"name":"lgr-server","version":"{v}","target":"{}","files":1,"bytes":1,"apiKnowsStandby":true,"oldestSupervisor":"1.0.0","oldestApi":"1.0.0"}}"#, crate::install::this_target())).unwrap();
        Paths { package: home.join("package"), home, data: root.join("data"), bun: PathBuf::from(if cfg!(windows) { "bun.exe" } else { "bun" }), chrome: None }
    }

    pub(crate) const QUICK: Limits = Limits { proof: s(60), asked: s(60), every: Duration::from_millis(100) };
    pub(crate) const PLENTY: fn(u32) -> (Option<u64>, Option<u64>) = |_| (Some(4096 * MB), Some(400 * MB));

    pub(crate) struct Shop {
        pub dir: tempfile::TempDir,
        pub sup: Arc<Supervisor>,
        pub serving: Front,
    }

    /// Version 1.0.0's API, kept by the supervisor and answering.
    pub(crate) async fn shop() -> Shop {
        shop_kept_by(QUICKLY).await
    }

    pub(crate) const QUICKLY: Policy = Policy { initial: Duration::from_millis(50), cap: Duration::from_millis(200), healthy: s(30) };

    pub(crate) async fn shop_kept_by(policy: Policy) -> Shop {
        shop_whose_front(policy, |_| ()).await.0
    }

    /// `meanwhile`: what happens once its front is picked and before its API starts; kept as long as the caller keeps it.
    async fn shop_whose_front<T>(policy: Policy, meanwhile: impl FnOnce(&Front) -> T) -> (Shop, T) {
        let dir = tempfile::tempdir().unwrap();
        let paths = version(dir.path(), "1.0.0", "serves");
        let serving = crate::front::prepare(&paths, &Default::default()).unwrap();
        let sup = Arc::new(Supervisor::new(policy));
        // As `main.rs` starts it: version 1.0.0, settled long ago.
        let root = Root(dir.path().to_path_buf());
        UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), ..Default::default() }.save(&root).unwrap();
        sup.set_home("1.0.0".into(), Some(root));
        let mut spec = crate::config::api_spec(&sup.serving().begin(&paths), None, Some(&serving)).unwrap();
        let first = sup.serving().first(&serving, &mut spec.env, None);
        sup.set_way(Upstream { port: serving.port, secret: serving.secret.clone() }.way());
        sup.serving().started(first);
        let its = meanwhile(&serving);
        sup.add(spec);
        sup.set_front_info(serde_json::json!({ "hosts": [] }));
        let shop = Shop { dir, sup, serving };
        until("the first API answers", || async { shop.first().await.is_some() }).await;
        (shop, its)
    }

    fn takes(port: u16) -> std::io::Result<std::net::TcpListener> {
        std::net::TcpListener::bind(("127.0.0.1", port))
    }

    impl Shop {
        /// The API's port, by whoever asks for it, and that it answers there with its secret.
        async fn answers_at(&self) -> u16 {
            let Front { port, secret, .. } = self.sup.serving().api().unwrap().front;
            // What the ingresses hold since before the move.
            let place = Upstream { port: self.serving.port, secret: self.serving.secret.clone() }.way().place();
            assert_eq!((place.port, &*place.secret), (port, secret.as_str()));
            assert_eq!(crate::ingress::ask(port, &secret, "/").await.unwrap(), 200);
            // One that moved answers nothing that the program on its port before can have read.
            assert_eq!(port != self.serving.port, secret != self.serving.secret);
            assert_eq!(crate::ingress::ask(port, &self.serving.secret, "/").await.unwrap(), if port == self.serving.port { 200 } else { 403 });
            assert_eq!(self.sup.status()["front"]["apiPort"].as_u64(), Some(port as u64));
            port
        }
    }

    /// #1642: its port was free when it was picked, and is not when it starts.
    #[tokio::test]
    async fn an_api_whose_port_another_program_took_starts_on_another_one() {
        let (shop, _theirs) = shop_whose_front(QUICKLY, |front| takes(front.port).unwrap()).await;
        assert_ne!(shop.answers_at().await, shop.serving.port);
        let api = &shop.sup.status()["children"][0];
        assert_eq!((api["starts"].as_u64(), api["failures"].as_u64()), (Some(1), Some(0)), "no start is lost by it");
        shop.sup.shutdown().await;
    }

    /// #1642: taken while the API was away. And one that finds its port free keeps it.
    #[tokio::test]
    async fn an_api_that_comes_back_leaves_a_port_that_was_taken_and_keeps_one_that_was_not() {
        let shop = shop_kept_by(Policy { initial: s(1), ..QUICKLY }).await;
        let first = shop.first().await.unwrap() as u32;
        ends(first);
        let theirs = std::cell::RefCell::new(None);
        until("its port to be taken", || async { theirs.replace_with(|t| t.take().or_else(|| takes(shop.serving.port).ok())); theirs.borrow().is_some() }).await;
        shop.serves_after(1).await;
        let moved = shop.answers_at().await;
        assert_ne!(moved, shop.serving.port);

        let starts = shop.wrote("1.0.0", "starts").len();
        assert!(shop.sup.restart(crate::supervisor::API_CHILD).await.ok);
        shop.serves_after(starts).await;
        assert_eq!(shop.answers_at().await, moved);
        // Both stops were asked with the secret it has now, and it ended by its own word.
        shop.sup.shutdown().await;
        assert_eq!(shop.wrote("1.0.0", "whole"), ["11"]);
    }

    /// #1642: a request that waits for the API never reaches the look at its port.
    /// ⚠ Its tries come from 127.0.0.2, which macOS has not: from the port's own address one can be connected to itself.
    #[cfg(not(target_os = "macos"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_look_at_a_port_lets_no_connection_in() {
        let port = crate::front::free_loopback_port().unwrap();
        let ends = Instant::now() + s(3);
        let gets_in = move || async move {
            let from = tokio::net::TcpSocket::new_v4()?;
            from.bind(([127, 0, 0, 2], 0).into())?;
            from.connect(([127, 0, 0, 1], port).into()).await
        };
        // Windows tries a refused port for two seconds before it says so: many at once, and none waited out.
        let waiting: Vec<_> = (0..200)
            .map(|_| tokio::spawn(async move { tokio::time::timeout_at(ends, async { while gets_in().await.is_err() { tokio::task::yield_now().await } }).await.is_ok() }))
            .collect();
        let mut looks = 0;
        while Instant::now() < ends {
            assert!(!crate::front::port_taken(port));
            looks += 1;
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let mut through = 0;
        for w in waiting {
            through += w.await.unwrap() as u32;
        }
        assert_eq!(through, 0, "in {looks} looks");
    }

    /// #1642: a port that a program holds on every address for itself alone, as Windows services do: "permission denied" there.
    #[cfg(windows)]
    #[test]
    fn a_port_held_on_every_address_is_taken() {
        use std::os::windows::io::AsRawSocket;
        use windows_sys::Win32::Networking::WinSock::{setsockopt, SOL_SOCKET, SO_EXCLUSIVEADDRUSE};
        let theirs = tokio::net::TcpSocket::new_v4().unwrap();
        let alone = 1i32.to_ne_bytes();
        assert_eq!(0, unsafe { setsockopt(theirs.as_raw_socket() as usize, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, alone.as_ptr(), 4) });
        theirs.bind(([0, 0, 0, 0], 0).into()).unwrap();
        let port = theirs.local_addr().unwrap().port();
        assert_eq!(takes(port).unwrap_err().kind(), std::io::ErrorKind::PermissionDenied);
        assert!(crate::front::port_taken(port));
    }

    impl Shop {
        /// The process that serves, as it answers on its own socket.
        pub async fn first(&self) -> Option<u64> {
            // With the secret it has now: another one than its first once it moved (#1642).
            let secret = self.sup.serving().api().filter(|api| api.front.socket == self.serving.socket).map_or(self.serving.secret.clone(), |api| api.front.secret);
            let (_, body) = crate::control::call(&self.serving.socket, &secret, "GET", "/status", s(5)).await.ok()?;
            serde_json::from_str::<serde_json::Value>(&body).ok()?["pid"].as_u64().map(|pid| u64::from(known(pid as u32)))
        }

        /// Version 1.0.0 answers, started again since it had written down `starts` starts. ⚠ Never told by another pid: Windows
        /// gives the pid of the process that ended to the next (#1904).
        async fn serves_after(&self, starts: usize) {
            until("another start of it answers", || async { self.wrote("1.0.0", "starts").len() > starts && self.first().await.is_some() }).await;
        }

        pub fn plan(&self, does: &str, steps: StepsFor) -> Plan {
            Plan { paths: version(self.dir.path(), "2.0.0", does), version: "2.0.0".into(), supervisor: self.dir.path().join("1.0.0"), mongo_uri: None, serving: self.serving.clone(), steps }
        }

        /// What an API of `v` wrote of itself: `starts` or `asked`.
        pub fn wrote(&self, v: &str, what: &str) -> Vec<String> {
            let text = std::fs::read_to_string(self.dir.path().join(v).join("package").join(format!("{what}.txt"))).unwrap_or_default();
            text.split_whitespace().map(String::from).collect()
        }

        /// Version 2.0.0 stands by, is proven and is taken for the handover. Its process.
        async fn proven(&self) -> (u32, Taken) {
            let handle = Handle::start(&self.plan("stands by", StepsFor::Window(s(60))), QUICK).unwrap();
            until("proven", || async { handle.report().state == "proven" }).await;
            let pid = runs(&handle);
            (pid, handle.take().await.map_err(|e| panic!("{e}")).unwrap())
        }

        /// The attempt at version 2.0.0 marked, the pointer not moved yet.
        pub fn marked(&self) -> UpdateState {
            let marked = Attempt { version: "2.0.0".into(), from: "1.0.0".into(), at: 1, by: "helper".into() };
            UpdateState { current: "1.0.0".into(), last_known_good: "1.0.0".into(), attempting: Some(marked), ..Default::default() }
        }

        pub fn save(&self, state: UpdateState) {
            state.save(&Root(self.dir.path().to_path_buf())).unwrap();
        }

        /// Version 2.0.0 stands by and is proven, the attempt at it is marked, and it is handed over to. Its process.
        async fn hands_over(&self) -> u32 {
            let (pid, taken) = self.proven().await;
            self.save(self.marked());
            let spec = taken.spec_to_keep().unwrap();
            self.sup.switch_to(taken, spec).await.unwrap();
            pid
        }

        /// The first process of the API that serves is told to exit, and the next one serves.
        async fn dies_and_serves_again(&self) {
            let (socket, secret) = self.sup.api_control().unwrap();
            let starts = self.sup.starts(API_CHILD);
            let _ = crate::control::call(&socket, &secret, "GET", "/die", s(5)).await;
            until("it serves again", || async { self.sup.starts(API_CHILD) > starts && said(&self.sup.status_with_api().await).0 != 0 }).await;
        }

        fn standby(&self) -> serde_json::Value {
            self.sup.status()["standby"].clone()
        }

        pub async fn reaches(&self, state: &str) -> serde_json::Value {
            until(state, || async { self.standby()["state"] == state }).await;
            self.standby()
        }

        /// The first API was not touched: the same process, started once, still answering.
        pub async fn untouched(&self, pid: u64) {
            assert_eq!(self.first().await, Some(pid));
            assert_eq!(self.sup.starts(API_CHILD), Some(1));
        }
    }

    pub(crate) async fn until<F: std::future::Future<Output = bool>>(what: &str, cond: impl Fn() -> F) {
        for _ in 0..600 {
            if cond().await {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("not reached: {what}");
    }

    std::thread_local! {
        /// The births of the processes this test knows by their pids, each a test's thread's own.
        static BORN: std::cell::RefCell<std::collections::HashMap<u32, u64>> = Default::default();
    }

    /// `pid` is a process this test started, and runs now.
    pub(crate) fn known(pid: u32) -> u32 {
        if let Some(at) = born(pid) {
            BORN.with(|b| b.borrow_mut().insert(pid, at));
        }
        pid
    }

    /// When the process began that runs under `pid`; None when none does. 1 where a pid is not given again within a test.
    ///
    /// ⚠ On Windows not that it can be opened: one that has exited is seen for as long as anyone holds a handle of it. It runs
    /// while it has no exit code.
    fn born(pid: u32) -> Option<u64> {
        #[cfg(target_os = "macos")]
        {
            (unsafe { libc::kill(pid as i32, 0) } == 0).then_some(1)
        }
        #[cfg(target_os = "linux")]
        {
            crate::preflight::used_by(pid).map(|_| 1)
        }
        #[cfg(windows)]
        unsafe {
            use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, STILL_ACTIVE};
            use windows_sys::Win32::System::Threading::{GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return None;
            }
            let (mut code, mut at, mut unused): (u32, FILETIME, [FILETIME; 3]) = std::mem::zeroed();
            let [exit, kernel, user] = &mut unused;
            let runs = GetExitCodeProcess(process, &mut code) != 0 && code == STILL_ACTIVE as u32 && GetProcessTimes(process, &mut at, exit, kernel, user) != 0;
            CloseHandle(process);
            runs.then(|| u64::from(at.dwHighDateTime) << 32 | u64::from(at.dwLowDateTime))
        }
    }

    /// ⚠ Windows gives the pid of a process that is gone to another program within seconds: one this test knows is alive only
    /// as the process it was.
    pub(crate) fn alive(pid: u32) -> bool {
        born(pid).is_some_and(|at| BORN.with(|b| b.borrow().get(&pid).is_none_or(|was| *was == at)))
    }

    /// FR-20.140: another process that has the pid of one that is gone is not that one.
    #[test]
    fn a_pid_given_to_another_process_is_not_the_one_that_had_it() {
        let me = std::process::id();
        assert!(alive(known(me)));
        BORN.with(|b| b.borrow_mut().insert(me, 7));
        assert!(!alive(me));
    }

    /// FR-20.140: a process that has exited is not alive, though this test still holds it.
    #[cfg(windows)]
    #[test]
    fn a_process_that_exited_is_not_alive_while_a_handle_of_it_is_held() {
        let mut child = std::process::Command::new("cmd").args(["/C", "set /p x="]).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).spawn().unwrap();
        assert!(alive(child.id()));
        drop(child.stdin.take());
        child.wait().unwrap();
        assert!(!alive(child.id()), "its handle is `child`'s until here");
        drop(child);
    }

    /// Ends a process at once, as a crash would.
    fn ends(pid: u32) {
        #[cfg(unix)]
        unsafe {
            libc::kill(pid as i32, libc::SIGKILL);
        }
        #[cfg(windows)]
        assert!(std::process::Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).output().unwrap().status.success());
    }

    /// The process of a standby that runs, known from now on ([`alive`]).
    fn runs(handle: &Handle) -> u32 {
        known(handle.report().pid.unwrap())
    }

    fn pid_of(report: &serde_json::Value) -> u32 {
        known(report["pid"].as_u64().unwrap() as u32)
    }

    #[tokio::test]
    async fn two_processes_the_second_is_proven_beside_the_first_and_ended_when_nobody_asks() {
        let shop = shop().await;
        let first = shop.first().await.unwrap();
        shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::Window(s(60))), Limits { asked: s(2), ..QUICK }, PLENTY).unwrap();
        let second = pid_of(&shop.reaches("proven").await);
        assert!(alive(second) && second as u64 != first);
        let again = shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::WayBack), QUICK, PLENTY).unwrap_err();
        assert_eq!(again, "another version's API stands by already");
        let end = shop.reaches("ended").await;
        assert_eq!(end["reason"], "it was proven, and not asked for the handover within 2 s");
        assert_eq!(end["fault"], "attempt");
        assert!(!alive(second));
        assert!(!shop.serving.socket.with_file_name("api2.sock").exists());
        shop.untouched(first).await;
        shop.sup.shutdown().await;
    }

    #[tokio::test]
    async fn two_processes_one_whose_marked_steps_run_past_their_time_is_ended() {
        let shop = shop().await;
        let first = shop.first().await.unwrap();
        shop.sup.start_standby_by(&shop.plan("steps", StepsFor::Window(s(4))), QUICK, PLENTY).unwrap();
        let second = pid_of(&shop.reaches("steps").await);
        let end = shop.reaches("ended").await;
        assert_eq!((end["fault"].as_str(), end["reason"].as_str()), (Some("restart"), Some("its marked migration steps still ran when their time ended")));
        assert!(!alive(second));
        shop.untouched(first).await;
        shop.sup.shutdown().await;
    }

    #[tokio::test]
    async fn two_processes_one_asked_for_in_time_is_not_ended_and_holds_its_own_front() {
        let shop = shop().await;
        let plan = shop.plan("stands by", StepsFor::Window(s(60)));
        let handle = Handle::start(&plan, Limits { asked: s(3), ..QUICK }).unwrap();
        assert_eq!(handle.take().await.err().as_deref(), Some("the standby is not proven yet"));
        until("proven", || async { handle.report().state == "proven" }).await;
        let taken = handle.take().await.map_err(|e| panic!("{e}")).unwrap();
        tokio::time::sleep(s(4)).await;
        assert!(alive(handle.report().pid.unwrap()), "past the 60 seconds' stand-in, it lives");
        assert!(handle.take().await.is_err(), "only once");
        let (front, was) = (&taken.front, &shop.serving);
        assert!(front.port != was.port && front.secret != was.secret && front.socket != was.socket);
        assert_eq!((front.egress_port, &front.egress_secret), (was.egress_port, &was.egress_secret));
        // What is kept once it serves: no word that it stands by, or its first crash would bring it back as a standby.
        let kept = taken.spec_to_keep().unwrap();
        assert_eq!((kept.env.get(MODE_ENV), kept.env["LGR_SERVER_VERSION"].as_str(), kept.name.as_str()), (None, "2.0.0", API_CHILD));
        assert_eq!((kept.env["PORT"].as_str(), &kept.env["LGR_FRONT_SECRET"]), (front.port.to_string().as_str(), &front.secret));
        assert_eq!(crate::front::beside(front).unwrap().socket, was.socket, "the two names take turns");
        let (running, front, _) = taken.adopt();
        until("it is its taker's", || async { handle.over() }).await;
        assert_eq!((handle.report().state, handle.report().pid), ("taken", None));
        assert!(alive(running.child.id().unwrap()));
        end(running, &front, End::Asked).await;
        shop.sup.shutdown().await;
    }

    #[tokio::test]
    async fn two_processes_one_that_exits_is_not_started_again_and_one_that_would_serve_is_ended() {
        let shop = shop().await;
        let first = shop.first().await.unwrap();
        for (does, fault, reason) in [("exits", "attempt", "it exited with 3"), ("serves", "restart", "it does not stand by: this version does not know how")] {
            shop.sup.start_standby_by(&shop.plan(does, StepsFor::Window(s(60))), QUICK, PLENTY).unwrap();
            let end = shop.reaches("ended").await;
            assert_eq!((end["fault"].as_str(), end["reason"].as_str(), end["pid"].as_u64()), (Some(fault), Some(reason), None), "{does}");
            // The slot is free again once its task has ended.
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        shop.untouched(first).await;
        shop.sup.shutdown().await;
    }

    /// The review of step 1, 1 and 2: judged before a process is started.
    #[tokio::test]
    async fn none_is_started_of_a_home_that_cannot_be_read_or_whose_api_knows_no_standby() {
        let shop = shop().await;
        let first = shop.first().await.unwrap();
        for (home, fault, reason) in [
            (None, "attempt", "HOME.json"),
            // It reads as no manifest: the environment would name the supervisor's own version, and the API repeat it.
            (Some(r#"{"apiKnowsStandby":true}"#), "attempt", "not 2.0.0"),
            (Some(r#"{"name":"lgr-server","version":"2.0.0","apiKnowsStandby":false}"#), "restart", "does not know how to stand by"),
            (Some(r#"{"name":"lgr-server","version":"2.0.0"}"#), "restart", "does not know how to stand by"),
        ] {
            let plan = shop.plan("stands by", StepsFor::Window(s(60)));
            let file = plan.paths.home.join("HOME.json");
            match home {
                Some(text) => std::fs::write(file, text).unwrap(),
                None => std::fs::remove_file(file).unwrap(),
            }
            let _ = shop.sup.start_standby_by(&plan, QUICK, PLENTY);
            let end = until_over(&shop).await;
            assert_eq!((end["state"].as_str(), end["fault"].as_str(), end["pid"].as_u64()), (Some("refused"), Some(fault), None), "{home:?}: {end}");
            assert!(end["reason"].as_str().unwrap().contains(reason), "{end}");
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        shop.untouched(first).await;
        shop.sup.shutdown().await;
    }

    /// Ruling 31: each release's own line of the other: the API's of the supervisors it runs under, the supervisor's of the
    /// APIs it starts.
    #[tokio::test]
    async fn none_is_started_where_the_supervisor_and_that_api_do_not_know_each_other() {
        let shop = shop().await;
        let first = shop.first().await.unwrap();
        for (home, line, says, reason) in [
            ("2.0.0", "oldestSupervisor", "\"1.0.1\"", "runs under a supervisor of 1.0.1 at the oldest, and this one is 1.0.0"),
            ("2.0.0", "oldestSupervisor", "null", "runs under a supervisor of none it names"),
            ("1.0.0", "oldestApi", "\"2.0.1\"", "starts an API of 2.0.1 at the oldest, and that one is 2.0.0"),
            ("1.0.0", "oldestApi", "\"newest\"", "starts an API of newest"),
            ("1.0.0", "oldestApi", "null", "starts an API of none it names"),
        ] {
            let plan = shop.plan("stands by", StepsFor::Window(s(60)));
            let file = shop.dir.path().join(home).join("HOME.json");
            let was = std::fs::read_to_string(&file).unwrap();
            std::fs::write(&file, was.replace(&format!("\"{line}\":\"1.0.0\""), &format!("\"{line}\":{says}"))).unwrap();
            let _ = shop.sup.start_standby_by(&plan, QUICK, PLENTY);
            let end = until_over(&shop).await;
            std::fs::write(&file, was).unwrap();
            assert_eq!((end["state"].as_str(), end["fault"].as_str(), end["pid"].as_u64()), (Some("refused"), Some("restart"), None), "{end}");
            assert!(end["reason"].as_str().unwrap().contains(reason), "{end}");
        }
        shop.untouched(first).await;
        shop.sup.shutdown().await;
    }

    /// Row 87: whatever the helper's state says of that version, its contract steps wait while it stands by.
    #[tokio::test]
    async fn a_standby_is_always_told_to_hold_the_contract_steps() {
        let shop = shop().await;
        let plan = shop.plan("stands by", StepsFor::Window(s(60)));
        let contract = |spec: &ChildSpec| spec.env.get(crate::migration_hold::CONTRACT_ENV).cloned();
        let (front, spec) = plan.prepare().unwrap();
        assert_eq!(contract(&spec).as_deref(), Some("hold"));
        // Not by the state: nothing holds them for any other start of this home.
        assert_eq!(contract(&plan.spec(&front).unwrap()), None);
        shop.sup.shutdown().await;
    }

    async fn until_over(shop: &Shop) -> serde_json::Value {
        until("refused or ended", || async { ["refused", "ended"].contains(&shop.standby()["state"].as_str().unwrap_or("")) }).await;
        shop.standby()
    }

    /// The review of step 1, 5: each order began the look in progress again.
    #[tokio::test]
    async fn asked_for_again_and_again_before_its_proof_it_is_proven_all_the_same() {
        let shop = shop().await;
        let handle = Handle::start(&shop.plan("stands by", StepsFor::Window(s(60))), QUICK).unwrap();
        let start = Instant::now();
        let taken = loop {
            match handle.take().await {
                Ok(taken) => break taken,
                Err(why) => assert_eq!(why, "the standby is not proven yet"),
            }
            assert!(start.elapsed() < s(15), "never proven while it is asked for");
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        // 6: dropped by its taker, it cleans up after itself, and only then another may be started.
        let (pid, socket) = (runs(&handle), taken.front.socket.clone());
        assert!(alive(pid) && socket.exists() && !handle.over());
        drop(taken);
        until("the dropped one is ended", || async { handle.report().state == "ended" }).await;
        assert_eq!((handle.report().pid, handle.report().fault), (None, Some(Fault::Attempt)));
        assert!(!alive(pid) && !socket.exists());
        until("its slot is free", || async { handle.over() }).await;
        shop.sup.shutdown().await;
    }

    /// The review of step 1, 7: who asked is gone before the answer, and who holds it is gone.
    #[tokio::test]
    async fn a_take_nobody_waits_for_and_a_handle_that_is_dropped_leave_no_process() {
        let shop = shop().await;
        for abandoned in [true, false] {
            let handle = Handle::start(&shop.plan("stands by", StepsFor::Window(s(60))), QUICK).unwrap();
            until("proven", || async { handle.report().state == "proven" }).await;
            let (pid, report) = (runs(&handle), handle.report.clone());
            if abandoned {
                let (tx, _) = oneshot::channel();
                assert!(handle.ctl.send(Ctl::Take(tx)).await.is_ok());
                until("the abandoned one is gone", || async { !alive(pid) }).await;
                until("its slot is free", || async { handle.over() }).await;
            } else {
                drop(handle);
                until("the dropped one is gone", || async { !alive(pid) }).await;
            }
            until("its end is said", || async { report.lock().unwrap().state == "ended" }).await;
        }
        shop.sup.shutdown().await;
    }

    /// The review of step 1, 7: the proof is its pages too, not its word alone.
    #[tokio::test]
    async fn one_whose_health_page_or_first_page_fails_is_never_proven() {
        let shop = shop().await;
        for page in ["/api/health", "/"] {
            let handle = Handle::start(&shop.plan(&format!("no {page}"), StepsFor::Window(s(60))), Limits { proof: s(3), ..QUICK }).unwrap();
            until("ended", || async { handle.report().state == "ended" }).await;
            assert_eq!(handle.report().reason.unwrap(), format!("it was not proven within 3 s: {page} answered 500"));
        }
        shop.sup.shutdown().await;
    }

    #[tokio::test]
    async fn with_too_little_memory_none_is_started_and_the_status_says_the_figures() {
        let shop = shop().await;
        let first = shop.first().await.unwrap();
        assert_eq!(shop.standby(), serde_json::Value::Null, "nobody asked for one");
        let asked = std::cell::Cell::new(0);
        let no = shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::WayBack), QUICK, |pid| {
            asked.set(pid);
            (Some(300 * MB), Some(400 * MB))
        });
        assert!(no.is_err());
        assert_eq!(asked.get() as u64, first, "what the API that runs uses");
        assert_eq!(shop.standby()["state"], "refused");
        assert_eq!(shop.standby()["reason"], "too little memory for a second API: 300 MB free, 600 MB needed");
        assert!(!shop.serving.socket.with_file_name("api2.sock").exists());
        shop.untouched(first).await;
        shop.sup.shutdown().await;
    }

    #[tokio::test]
    async fn a_stop_of_the_server_ends_the_standby_and_none_is_started_after() {
        let shop = shop().await;
        shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::Window(s(60))), QUICK, PLENTY).unwrap();
        let second = pid_of(&shop.reaches("proven").await);
        shop.sup.shutdown().await;
        assert!(!alive(second));
        let late = shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::WayBack), QUICK, PLENTY);
        assert_eq!(late.unwrap_err(), "this server is stopping");
    }

    /// The supervisor of the next test, in a process of its own, which is killed.
    #[tokio::test]
    #[ignore = "a child process for the test below, not a test"]
    async fn child_holds_a_standby() {
        let Some(file) = std::env::var_os("LGR_TEST_STANDBY_PIDS") else { return };
        let shop = shop().await;
        shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::Window(s(60))), QUICK, PLENTY).unwrap();
        let second = pid_of(&shop.reaches("proven").await);
        std::fs::write(file, format!("{} {second}", shop.first().await.unwrap())).unwrap();
        tokio::time::sleep(s(60)).await;
    }

    /// The supervisor killed, not stopped: the standby goes the way the API that serves goes. On Windows by its job,
    /// whose last handle was the supervisor's. On Linux by the service's cgroup, which systemd empties
    /// (`KillMode=mixed`): shown here is that the standby is in it, as the API is.
    #[tokio::test]
    async fn a_supervisor_that_is_killed_leaves_no_standby() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("pids");
        let mut holder = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "standby::tests::child_holds_a_standby", "--ignored"])
            .env("LGR_TEST_STANDBY_PIDS", &file)
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        until("both APIs run", || async { std::fs::read_to_string(&file).is_ok_and(|t| t.contains(' ')) }).await;
        let pids: Vec<u32> = std::fs::read_to_string(&file).unwrap().split(' ').map(|p| p.parse().unwrap()).collect();
        assert!(pids.iter().all(|&p| alive(p)));
        #[cfg(target_os = "linux")]
        let groups: Vec<String> = pids.iter().copied().chain([holder.id()]).map(|p| std::fs::read_to_string(format!("/proc/{p}/cgroup")).unwrap()).collect();
        holder.kill().unwrap();
        holder.wait().unwrap();
        #[cfg(windows)]
        until("both APIs are gone", || async { pids.iter().all(|&p| !alive(p)) }).await;
        #[cfg(unix)]
        for &p in &pids {
            unsafe { libc::kill(p as i32, libc::SIGKILL) };
        }
        #[cfg(target_os = "linux")]
        {
            assert!(groups.iter().all(|g| *g == groups[2]), "{groups:?}");
            assert!(include_str!("../packaging/linux/lgr-server.service").contains("\nKillMode=mixed\n"));
        }
    }

    #[test]
    fn a_versions_paths_are_its_own_directorys_and_only_for_the_version_asked() {
        let dir = tempfile::tempdir().unwrap();
        let home = version(dir.path(), "2.0.0", "stands by").home;
        let of = |v: &str| Paths::of_version(&home, &dir.path().join("data"), v);
        assert!(of("2.0.0").unwrap_err().to_string().contains("no Bun at"), "never the machine's Bun");
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::write(home.join("bin").join(if cfg!(windows) { "bun.exe" } else { "bun" }), "").unwrap();
        let paths = of("2.0.0").unwrap();
        assert!(paths.bun.starts_with(&home) && paths.package == home.join("package") && paths.data == dir.path().join("data"));
        assert!(of("3.0.0").unwrap_err().to_string().contains("holds version 2.0.0, not 3.0.0"));
    }

    /// The API's own word in the status: which process, and the version, mode and contract word it was started with.
    pub(crate) fn said(status: &serde_json::Value) -> (u64, String) {
        (status["api"]["pid"].as_u64().unwrap_or(0), status["api"]["as"].to_string())
    }

    /// With one API nothing is another than before B52: the status names its port, its socket and its version, the
    /// home's own, and no word of a handover is said.
    #[tokio::test]
    async fn with_one_api_every_answer_is_the_one_its_start_gave() {
        let shop = shop().await;
        let status = shop.sup.status_with_api().await;
        assert_eq!((status["homeVersion"].as_str(), status["apiVersion"].as_str(), handed_over_to(&status)), (Some("1.0.0"), Some("1.0.0"), None));
        assert_eq!(status["front"], serde_json::json!({ "hosts": [], "apiPort": shop.serving.port, "controlSocket": shop.serving.socket }));
        assert_eq!(crate::uplink::health_frame(&status, Default::default(), None)["versions"]["app"], env!("CARGO_PKG_VERSION"));
        assert_eq!(shop.sup.api_control(), Some((shop.serving.socket.clone(), shop.serving.secret.clone())));
        assert!(shop.sup.held_api().is_none(), "its start held nothing: nothing is released");
        assert_eq!((status["waitsForRestart"].as_str(), shop.sup.serving().supto()), (None, crate::supto::this_build()));
        shop.sup.shutdown().await;
    }

    /// The design's step 11: from one moment on everything asks, watches and shows the API handed over to. What was
    /// built before the switch too: the mirror's source, the ingresses' way, the release of the contract steps.
    #[tokio::test]
    async fn after_the_switch_everything_goes_to_the_api_handed_over_to() {
        let shop = shop().await;
        let first = shop.first().await.unwrap() as u32;
        let pages = ApiPages::new(shop.sup.serving(), None);
        let way = Upstream { port: shop.serving.port, secret: shop.serving.secret.clone() }.way();
        let second = shop.hands_over().await;
        // Its end is asked for, and Windows takes a moment to make it.
        until("one API, the new one", || async { !alive(first) }).await;
        assert!(alive(second));

        let api = shop.sup.serving().api().unwrap();
        assert!(way.place().port == api.front.port && *way.place().secret == *api.front.secret && api.front.port != shop.serving.port);
        assert_eq!(crate::ingress::ask(way.place().port, &way.place().secret, "/").await.unwrap(), 200);
        let asked = shop.wrote("1.0.0", "asked").len();
        assert_eq!(pages.page("o", 0, "").await.unwrap(), Built::Empty);

        let status = shop.sup.status_with_api().await;
        assert_eq!(said(&status), (second as u64, r#"["2.0.0","standby","hold"]"#.into()));
        assert_eq!((status["apiVersion"].as_str(), status["homeVersion"].as_str(), handed_over_to(&status)), (Some("2.0.0"), Some("1.0.0"), Some("2.0.0")));
        // Every ask for the version that runs: the update loop, its wake, the night's restart, a refusal.
        assert_eq!(shop.sup.serving().version(), "2.0.0");
        // The state still points at the version before: nothing waits for a restart. Nor once the pointer has moved.
        assert_eq!(status["waitsForRestart"], serde_json::Value::Null);
        shop.save(UpdateState { current: "2.0.0".into(), ..shop.marked() });
        assert_eq!(shop.sup.status()["waitsForRestart"], serde_json::Value::Null);
        assert_eq!((status["front"]["apiPort"].as_u64(), &status["front"]["controlSocket"]), (Some(api.front.port as u64), &serde_json::json!(api.front.socket)));
        assert_eq!((status["children"][0]["pid"].as_u64(), status["children"][0]["state"].as_str()), (Some(second as u64), Some("running")));
        assert_eq!(crate::uplink::health_frame(&status, Default::default(), None)["versions"]["app"], "2.0.0");

        // A backup asked of the supervisor, as the update helper asks it.
        let (calls, orders) = mpsc::channel(1);
        let sup = shop.sup.clone();
        let serving = tokio::spawn(async move { sup.serve(orders, std::future::pending(), &mut tokio::spawn(std::future::pending())).await });
        let (reply, answer) = oneshot::channel();
        assert!(calls.send((crate::ipc::Request::BackupNow { by_hand: false }, reply)).await.is_ok());
        assert_eq!(answer.await.unwrap().status.unwrap()["pid"], second);
        // And `lgr-server restart api`: the same version again, never as a standby.
        assert!(shop.sup.restart(API_CHILD).await.ok);
        until("started again", || async { said(&shop.sup.status_with_api().await).1 == r#"["2.0.0",null,"hold"]"# }).await;
        serving.abort();

        let to = shop.wrote("2.0.0", "asked");
        assert!(["/replication/page", "/backup", "/stop"].iter().all(|p| to.iter().any(|a| a == p)), "{to:?}");
        assert_eq!((shop.wrote("1.0.0", "asked").len(), shop.wrote("1.0.0", "starts").len()), (asked, 1), "nothing more of the API before");
        let held = shop.sup.held_api().unwrap();
        assert_eq!((held.version.as_str(), held.start, held.socket == api.front.socket), ("2.0.0", 3, true), "released by its own version");
        shop.sup.shutdown().await;
    }

    /// The API before crashes until the switch, its next start already due; or was left stopped, since starting it again
    /// cannot help; or runs again after a crash. It is never started again beside the new one, and neither its exits nor
    /// its count for the backoff are the new one's.
    #[tokio::test]
    async fn the_api_before_is_not_started_again_and_its_exits_are_not_held_against_the_new_one() {
        for (does, state, exits) in [("exits", "waiting", 3), ("refuses", "stopped", 2), ("serves", "running", 1)] {
            let shop = shop().await;
            std::fs::write(shop.dir.path().join("1.0.0").join("package").join("does.txt"), does).unwrap();
            let _ = crate::control::call(&shop.serving.socket, &shop.serving.secret, "GET", "/die", s(5)).await;
            until(state, || async {
                let status = shop.sup.status();
                status["apiWatch"]["exits"].as_u64() >= Some(exits) && status["children"][0]["state"] == state
            })
            .await;
            assert!(shop.sup.status()["children"][0]["failures"].as_u64() >= Some(1));
            let second = shop.hands_over().await;
            let starts = shop.wrote("1.0.0", "starts").len();
            tokio::time::sleep(s(1)).await;
            assert_eq!(shop.wrote("1.0.0", "starts").len(), starts, "{does}: started again beside the new one");
            let counted = |status: &serde_json::Value| {
                let api = &status["children"][0];
                (status["apiWatch"]["exits"].as_u64(), api["failures"].as_u64(), api["lastExit"].as_i64())
            };
            let status = shop.sup.status_with_api().await;
            assert_eq!(said(&status).0, second as u64);
            assert_eq!(counted(&status), (Some(0), Some(0), None), "{does}: {status}");
            // Its own first exit is the first of its backoff too.
            shop.dies_and_serves_again().await;
            assert_eq!(counted(&shop.sup.status()), (Some(1), Some(1), Some(9)), "{does}");
            shop.sup.shutdown().await;
        }
    }

    /// The looks at an API end once it is clean. The switch begins them again, for the one handed over to.
    #[tokio::test]
    async fn the_switch_wakes_the_looks_that_had_ended() {
        let shop = shop().await;
        shop.sup.set_clean_secs(2);
        let looking = tokio::spawn(look_at_each_api(shop.sup.clone()));
        let watched = || shop.sup.status()["apiWatch"]["underWatch"] == true;
        until("the API before is clean", || async { !watched() }).await;
        // The looks end at the turn after that, a second later.
        tokio::time::sleep(s(3)).await;
        shop.hands_over().await;
        assert!(watched());
        until("the new one is clean, by looks nobody else made", || async { !watched() }).await;
        looking.abort();
        shop.sup.shutdown().await;
    }

    /// A return's steps, applied again at a start that names its own version: recorded by the word of the very API that
    /// owes it. Another version's API says of the one before that its steps were applied again after it failed, which is
    /// no word that the one before did; and what the API handed over to owes itself is carried over the switch.
    #[tokio::test]
    async fn a_returns_steps_are_recorded_by_the_api_that_owes_them_and_no_other() {
        for owes in [false, true] {
            let shop = shop().await;
            let file = again_file(shop.dir.path());
            let of_the_first = AgainDone { version: "1.0.0".into(), at: 3 };
            shop.sup.serving().started(Api { again: Some(of_the_first), ..shop.sup.serving().api().unwrap() });
            let recording = tokio::spawn(record_again(shop.sup.serving(), file.clone(), Duration::from_millis(20)));
            let (_, taken) = shop.proven().await;
            let mut spec = taken.spec_to_keep().unwrap();
            let mut state = shop.marked();
            if owes {
                state.returned = Some(Returned { version: "2.0.0".into(), from: "1.0.0".into(), at: 4, steps_again: true, ..Default::default() });
                spec.env.insert(FAILED_ENV.into(), "1.0.0,2.0.0".into());
            }
            shop.save(state);
            std::fs::write(shop.dir.path().join("2.0.0").join("package").join("failed.txt"), if owes { "1.0.0,2.0.0" } else { "1.0.0" }).unwrap();
            shop.sup.switch_to(taken, spec).await.unwrap();
            if owes {
                until("its own is recorded", || async { AgainDone::load(&file) == Some(AgainDone { version: "2.0.0".into(), at: 4 }) }).await;
            } else {
                tokio::time::sleep(s(1)).await;
                assert_eq!(AgainDone::load(&file), None, "by the word of another version's API");
            }
            recording.abort();
            shop.sup.shutdown().await;
        }
    }

    /// It dies right after the switch: started again by its keeper, as the API of its own version, on the same port,
    /// its contract steps held though the version before is settled (row 87), and the exit is its own.
    #[tokio::test]
    async fn an_api_that_dies_after_the_switch_is_started_again_as_the_api_that_serves() {
        let shop = shop().await;
        shop.hands_over().await;
        shop.dies_and_serves_again().await;
        let status = shop.sup.status_with_api().await;
        assert_eq!(said(&status).1, r#"["2.0.0",null,"hold"]"#);
        assert_eq!((status["apiWatch"]["exits"].as_u64(), status["apiVersion"].as_str()), (Some(1), Some("2.0.0")));
        assert_eq!(shop.wrote("1.0.0", "starts").len(), 1);
        // The next standby takes the other socket name, though whoever asks still names the round's first API.
        shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::WayBack), QUICK, PLENTY).unwrap();
        shop.reaches("proven").await;
        assert_eq!(said(&shop.sup.status_with_api().await).0, said(&status).0, "its socket was taken");
        // A reload in place is another round of this process: it starts the version handed over to.
        let own = version(shop.dir.path(), "1.0.0", "serves");
        shop.sup.shutdown().await;
        let next = shop.sup.serving().begin(&own);
        assert_eq!((next.home, shop.sup.serving().version()), (shop.dir.path().join("2.0.0"), "2.0.0".into()));
    }

    /// While the server stops, a switch leaves no process.
    #[tokio::test]
    async fn a_switch_while_the_server_stops_ends_the_api_it_was_given() {
        let shop = shop().await;
        let (pid, taken) = shop.proven().await;
        let spec = taken.spec_to_keep().unwrap();
        shop.sup.shutdown().await;
        assert_eq!(shop.sup.switch_to(taken, spec).await, Err("this server is stopping".into()));
        until("it is gone", || async { !alive(pid) }).await;
    }

    /// The keeper is found, and ends before it is asked, or with the ask unread: an error too, and who serves is as it was
    /// before the call.
    #[tokio::test]
    async fn a_switch_whose_keeper_ends_under_it_leaves_who_serves_as_it_was() {
        for ended_before in [true, false] {
            let shop = shop().await;
            let way = Upstream { port: shop.serving.port, secret: shop.serving.secret.clone() }.way();
            let (pid, taken) = shop.proven().await;
            shop.save(shop.marked());
            let spec = taken.spec_to_keep().unwrap();
            shop.sup.end_keeper(API_CHILD, ended_before).await;
            assert_eq!(shop.sup.switch_to(taken, spec).await, Err("this server is stopping".into()));
            let status = shop.sup.status();
            assert_eq!((status["apiVersion"].as_str(), handed_over_to(&status)), (Some("1.0.0"), None), "{ended_before}");
            assert_eq!(shop.sup.api_control(), Some((shop.serving.socket.clone(), shop.serving.secret.clone())));
            assert!(way.place().port == shop.serving.port && *way.place().secret == *shop.serving.secret);
            let own = version(shop.dir.path(), "1.0.0", "serves");
            assert_eq!(shop.sup.serving().begin(&own).home, own.home, "a reload starts this server's own again");
            until("the one given is gone", || async { !alive(pid) }).await;
            shop.sup.shutdown().await;
        }
    }

    /// No copy of the first API's socket, secret or version outlives the start in `main.rs`: what follows the API reads
    /// `Serving`. Three rules are this supervisor's own version's, rightly: its home, the raise of the data of its
    /// `mongod` (`fcv.rs`), and its unit's stop limit.
    #[test]
    fn main_keeps_no_copy_of_the_first_api() {
        let main = include_str!("main.rs");
        assert!(!main.contains("front.socket.clone()"));
        assert_eq!(main.matches("front.secret.clone()").count(), 2, "the two `Upstream`s, which find the way that is moved");
        assert_eq!(main.matches("updates::running_version(&paths)").count(), 3);
        let at = |call: &str| main.find(call).unwrap_or_else(|| panic!("{call}"));
        assert!(at("sup.set_way(") < at("sup.add(api);") && at("sup.serving().started(first)") < at("sup.add(api);"), "both said before its first start, which can move it (#1642)");
        assert!(main.contains("config::api_spec(&api_paths, mongo_uri"), "a reload starts the version handed over to");
        assert!(main.contains("sup.serving().first(&front, &mut api.env,"), "and holds its contract steps by the switch's rule");
    }

    /// A standby and a handover are asked for in one place, which the pipe's two requests reach (B53, `switch_asks.rs`), and
    /// those only the helper's switch by a handover sends: no start, no other switch.
    #[test]
    fn only_the_helpers_switch_by_a_handover_asks_for_a_standby() {
        for (file, text) in [("main.rs", include_str!("main.rs")), ("updates.rs", include_str!("updates.rs")), ("helper.rs", include_str!("helper.rs")), ("ipc.rs", include_str!("ipc.rs")), ("service.rs", include_str!("service.rs"))] {
            for call in ["start_standby", "standby::", "sup.stand_by(", "sup.hand_over(", " handover::", "Request::StandBy", "Request::HandOver"] {
                assert!(!text.contains(call), "{file}: {call}");
            }
        }
        let supervisor = include_str!("supervisor.rs").split("\nmod tests {").next().unwrap();
        assert_eq!(supervisor.matches(".start_standby(").count(), 1, "`stand_by`, which asks for the moves first");
        assert_eq!((supervisor.matches("stand_by(").count(), supervisor.matches("hand_over(").count()), (1, 1), "their definitions");
        let dir = tempfile::tempdir().unwrap();
        let paths = version(dir.path(), "1.0.0", "serves");
        let front = crate::front::prepare(&paths, &Default::default()).unwrap();
        assert!(!crate::config::api_spec(&paths, None, Some(&front)).unwrap().env.contains_key(MODE_ENV));
    }
}
