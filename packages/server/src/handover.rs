//! FR-20.127 (B52, `docs/architecture/updates-without-a-gap.md`, "The handover, step by step", steps 7 to 11): the API
//! that serves is changed for the one that stands by, while the ingresses hold what arrives; or the handover is called
//! off, and the API before serves again.
//!
//! In order: the refusals, with nothing touched ([`run`]); the pause of the schedulers; the hold; the drain ([`drain`]);
//! the API before stopped, its keeper waiting; the new one told to serve ([`serve`]); the switch
//! (`Supervisor::switch_to`); the end of the hold.
//!
//! **What holds however it ends**, a panic and a stop of the server too, since each is a value that is dropped:
//! - the hold ends ([`Hold`]): no request is held for ever;
//! - the API before starts again, and only once the new one's process is gone ([`crate::supervisor::Halted`], carried by
//!   [`Taken`]): some API serves, and never two.
//!
//! ⚠ The update state is the helper's: the attempt's mark is read here and never written, and the service's pointer is not
//! moved. Until the helper has moved it, every start of the service is the version before's.
//!
//! Only the update helper asks for a handover (`switch_asks.rs`, B53). In a way back (FR-20.140) the two versions change
//! places, and an API that runs no more or answers nothing is waited for no longer.

use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::FutureExt;
use serde_json::{json, Value};
use tokio::time::Instant;

use crate::ingress::Way;
use crate::install::UpdateState;
use crate::standby::{read_status, Fault, Said, Taken};
use crate::supervisor::{Supervisor, API_CHILD};

/// How long the drain may take, with every new request held: half of what a request is held for (`HOLD_BUDGET`), so one
/// that waited through a drain that is called off is answered by the API that runs. ⚠ Well inside the pause's lease, 15 s
/// from its ask and 60 s in all (`scheduler/registry.ts#pauseSchedulers`): a drain is called off, never prolonged.
pub const DRAIN: Duration = Duration::from_secs(5);
/// Between two looks of the drain, and between its two empty answers.
const EVERY: Duration = Duration::from_millis(100);
/// The grace of an API whose drain found nothing in flight, until fiscal work is seen in it (`child.rs#StopGrace`).
const GRACE: Duration = Duration::from_secs(5);
/// How long the new API has to say that it serves.
pub const SERVE: Duration = Duration::from_secs(30);
/// How long a call-off waits to see the API before started again: the new one's end, 15 s at most unless it prints, then
/// its start. Past it the call-off is said all the same, and the keeper goes on.
const AGAIN: Duration = Duration::from_secs(20);
/// One ask of an API's control socket that it answers from memory, or from one small read.
const ASK: Duration = Duration::from_secs(2);
/// How long the API has to name what held the drain, once its time is over.
const NAMING: Duration = Duration::from_millis(300);
/// The job whose step of a move is told from its look for one only by the move's own record.
const MOVE_JOB: &str = "move-worker";

/// The limits, a field so that a test can shorten them.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub drain: Duration,
    pub every: Duration,
    pub grace: Duration,
    pub serve: Duration,
    pub again: Duration,
    /// What becomes of the task of the handover once the keeper has the new API.
    #[cfg(any(test, feature = "two-real"))]
    pub switched: Switched,
}

#[cfg(any(test, feature = "two-real"))]
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug, Clone, Copy)]
pub enum Switched {
    /// The new API has said that it serves, and nothing goes to it yet.
    #[cfg_attr(not(feature = "two-real"), allow(dead_code))]
    WaitsBefore(Duration),
    GoesOn,
    Panics,
    Waits(Duration),
}

impl Default for Limits {
    fn default() -> Self {
        Self { drain: DRAIN, every: EVERY, grace: GRACE, serve: SERVE, again: AGAIN, #[cfg(any(test, feature = "two-real"))] switched: Switched::GoesOn }
    }
}

/// How a new API failed that was told to serve: what the helper counts, and puts the version on the failed list for at its
/// second time. An API that says why it cannot serve has none, nor has one that had exited before the word.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Exit,
    Silent,
}

/// Why there was no handover. The version before serves.
#[derive(Debug, Clone, PartialEq)]
pub struct CalledOff {
    pub fault: Fault,
    pub kind: Option<Kind>,
    pub reason: String,
    /// What was still at work when the drain's time ended: `{ what, name, ms }` each, as `GET /work` names it.
    pub held: Vec<Value>,
}

/// The first three of `work`, for a person.
fn names(work: &[Value]) -> String {
    let names: Vec<String> = work.iter().take(3).map(|w| format!("{} {}", w["what"].as_str().unwrap_or("?"), w["name"].as_str().unwrap_or("?"))).collect();
    names.join(", ")
}

/// ⚠ Nothing is stopped for a process that is gone. Nobody had told it to serve, so its end has no kind.
fn gone(version: &str) -> CalledOff {
    CalledOff::attempt(format!("the API of version {version} that stood by has exited"))
}

impl CalledOff {
    pub fn attempt(reason: impl Into<String>) -> Self {
        Self::of(Fault::Attempt, reason)
    }

    fn holding(self, held: Vec<Value>) -> Self {
        Self { held, ..self }
    }

    fn after_the_word(kind: Kind, reason: String) -> Self {
        Self { kind: Some(kind), ..Self::attempt(reason) }
    }

    fn of(fault: Fault, reason: impl Into<String>) -> Self {
        Self { fault, kind: None, reason: reason.into(), held: vec![] }
    }
}

/// What the status says of the last handover. It stays after its end.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub version: String,
    /// `begins`, `pausing`, `draining`, `stopping`, `serving`, `switching`, then `done` or `calledOff`.
    pub state: &'static str,
    pub reason: Option<String>,
    pub fault: Option<Fault>,
    pub kind: Option<Kind>,
    pub held: Vec<Value>,
    /// How long the ingresses held what arrived.
    pub hold_ms: Option<u64>,
    /// The server stops: no switch begins ([`stops`]).
    #[serde(skip)]
    stopping: bool,
}

impl Report {
    pub fn begins(version: &str) -> Self {
        Self { version: version.into(), state: "begins", reason: None, fault: None, kind: None, held: vec![], hold_ms: None, stopping: false }
    }
}

pub type Reported = Arc<Mutex<Report>>;

fn at(report: &Reported, state: &'static str) {
    report.lock().unwrap().state = state;
}

/// The switch begins, unless the server stops: then the one before is the API to the end.
fn switches(report: &Reported) -> Result<(), CalledOff> {
    let mut r = report.lock().unwrap();
    if r.stopping {
        return Err(CalledOff::attempt("this server is stopping"));
    }
    r.state = "switching";
    Ok(())
}

/// The server stops: the handover may be cut, and will not switch any more. `false`: it switches, and is waited for.
pub fn stops(report: &Reported) -> bool {
    let mut r = report.lock().unwrap_or_else(|p| p.into_inner());
    r.stopping = r.state != "switching";
    r.stopping
}

/// An API as it is asked over its control socket, each ask on a connection of its own.
#[derive(Clone)]
struct Asked {
    socket: PathBuf,
    secret: String,
}

impl Asked {
    /// Its answer, when it is a 200. What else it said is the error, a 404 as [`NotKnown`].
    async fn ask(&self, method: &str, path: &str) -> anyhow::Result<Value> {
        // `call` gives its own timeout a second more.
        match tokio::time::timeout(ASK, crate::control::call(&self.socket, &self.secret, method, path, ASK)).await {
            Ok(Ok((200, body))) => Ok(serde_json::from_str(&body)?),
            Ok(Ok((404, _))) => Err(NotKnown.into()),
            Ok(Ok((code, _))) => anyhow::bail!("{path} answered {code}"),
            Ok(Err(e)) => Err(e.context(format!("{path} did not answer"))),
            Err(_) => anyhow::bail!("{path} did not answer in time"),
        }
    }
}

/// The API does not know the ask: it is of a version from before it.
#[derive(Debug)]
struct NotKnown;
impl std::fmt::Display for NotKnown {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the API that runs does not know this ask")
    }
}
impl std::error::Error for NotKnown {}

/// No move of an organization is in work, by the moves' own record. What cannot be read is no "none".
async fn no_move(api: &Asked) -> Result<(), CalledOff> {
    let moves = match api.ask("GET", "/moves").await {
        Ok(v) => v["inWork"].as_array().cloned(),
        Err(e) if e.is::<NotKnown>() => return Err(CalledOff::of(Fault::Restart, "the API that runs cannot say whether a move of an organization is in work: this version is switched to by a restart")),
        Err(e) => return Err(CalledOff::attempt(format!("whether a move of an organization is in work cannot be read: {e:#}"))),
    };
    match moves {
        Some(m) if m.is_empty() => Ok(()),
        Some(m) => Err(CalledOff {
            held: m.iter().map(|phase| json!({ "what": "move", "name": phase, "ms": null })).collect(),
            ..CalledOff::attempt("a move of an organization is in work")
        }),
        None => Err(CalledOff::attempt("whether a move of an organization is in work cannot be read")),
    }
}

/// The same for whoever starts a standby: none is started beside a move.
pub async fn no_move_in_work(sup: &Supervisor) -> Result<(), CalledOff> {
    let (socket, secret) = sup.api_control().ok_or_else(|| CalledOff::attempt("no API serves"))?;
    no_move(&Asked { socket, secret }).await
}

/// The attempt at `version` is marked: the helper's word that it knows of this handover. Without it no later start would
/// know that the version is under watch. Or the state went back to `version` from the one that serves (FR-20.140): `true`.
fn marked(state: Option<anyhow::Result<UpdateState>>, version: &str, serving: &str) -> Result<bool, CalledOff> {
    match state {
        None => Err(CalledOff::attempt("this server is no versioned install: it has no update state")),
        Some(Err(e)) => Err(CalledOff::attempt(format!("the update state cannot be read: {e:#}"))),
        Some(Ok(s)) if s.attempting.as_ref().is_some_and(|a| a.version == version) => Ok(false),
        Some(Ok(s)) if s.current == version && s.went_back_from(serving) => Ok(true),
        Some(Ok(_)) => Err(CalledOff::attempt(format!("the update state does not mark an attempt at version {version}"))),
    }
}

/// The hold of every ingress. ⚠ Ended by its drop, so that no way out leaves one on.
struct Hold {
    way: Arc<Way>,
    since: Instant,
    report: Reported,
}

impl Hold {
    fn on(way: Arc<Way>, report: Reported) -> Self {
        way.hold();
        Self { way, since: Instant::now(), report }
    }
}

impl Drop for Hold {
    fn drop(&mut self) {
        self.way.release();
        self.report.lock().unwrap_or_else(|p| p.into_inner()).hold_ms = Some(self.since.elapsed().as_millis() as u64);
    }
}

/// FR-20.140 (row 60): what a drain does not count, since it held every try of the update window before: what began by this
/// unix second. And FR-20.150: what has run for so long that it held the whole window before, as the gate counts it: a backup
/// that hangs shuts the gate for a window, so no try was made that could have named it. It is cut by the stop, as any stop cuts it.
#[derive(Debug, Clone, Copy, Default)]
pub struct Past(Option<i64>, Option<Duration>, Option<Duration>);

impl Past {
    /// `backup`: #1883, how old a backup is, and nothing else, that the gate went past. ⚠ A way `back` is no update and has no gate: it
    /// goes past what was named alone, and an old backup holds it as any other work does.
    fn of(state: Option<anyhow::Result<UpdateState>>, version: &str, back: bool, held_a_window: Option<Duration>, backup: Option<Duration>) -> Self {
        let named = state.and_then(Result::ok).and_then(|s| s.prepared(version)?.passes);
        if back { Past(named, None, None) } else { Past(named, held_a_window, backup) }
    }

    /// ⚠ Never by a time that is not past (the clock was set back since): nothing is left out for it then.
    fn age(self) -> Option<Duration> {
        let named = self.0.and_then(|by| u64::try_from(crate::install::now_secs() - by).ok()).filter(|secs| *secs > 0).map(Duration::from_secs);
        named.into_iter().chain(self.1).min()
    }

    /// What is left of `work`. ⚠ Only a scheduled run, a background task, a request and the backup that the control socket was asked
    /// for are ever left out: never a receipt, nor a move, nor what has no time to tell it by.
    pub fn leaves(self, work: Vec<Value>) -> Vec<Value> {
        let age = self.age();
        let past = |w: &Value| {
            let backup = crate::install::is_a_backup(w["what"].as_str().unwrap_or_default(), w["name"].as_str().unwrap_or_default());
            let may = backup || matches!(w["what"].as_str(), Some("run" | "task" | "request"));
            let age = age.filter(|_| may).into_iter().chain(self.2.filter(|_| backup)).min();
            age.zip(w["ms"].as_u64()).is_some_and(|(age, ms)| Duration::from_millis(ms) >= age)
        };
        work.into_iter().filter(|w| !past(w)).collect()
    }
}

/// How a drain ended that was not called off.
#[derive(Debug, PartialEq)]
enum Drained {
    Empty,
    /// The API exited by itself (row 81): nothing is left to wait for, and nothing it did can be saved.
    Gone,
}

/// What one look of the drain found.
enum Seen {
    Empty,
    AtWork(Vec<Value>),
}

/// One look: the requests on their way first, then what the API says, then the requests again. An answer counts only when
/// both counts were zero around it, and only from an API whose schedulers are still paused.
async fn look(way: &Way, api: &Asked, first: bool, past: Past) -> Result<Seen, CalledOff> {
    let on_the_way = || {
        let ms = way.longest_on_the_way().map(|t| t.as_millis() as u64);
        let count = past.age().map_or_else(|| way.on_the_way(), |age| way.on_the_way_for_less_than(age));
        (count > 0).then(|| Seen::AtWork(vec![json!({ "what": "request", "name": "on its way to the API", "ms": ms })]))
    };
    if let Some(busy) = on_the_way() {
        return Ok(busy);
    }
    let unsaid = |e: anyhow::Error| Ok(Seen::AtWork(vec![json!({ "what": "answer", "name": format!("{e:#}"), "ms": null })]));
    let said = match api.ask("GET", "/work").await {
        Ok(v) => v,
        Err(e) => return unsaid(e),
    };
    if said["paused"] != true {
        // The pause's lease is over: what was due in it has begun.
        return match api.ask("POST", "/drain").await {
            Ok(_) => Ok(Seen::AtWork(vec![json!({ "what": "run", "name": "the schedulers were not paused", "ms": null })])),
            Err(e) => unsaid(e),
        };
    }
    let work = said["work"].as_array().cloned().unwrap_or_default();
    let idle = said["idle"] == true && said["count"] == 0 && work.is_empty();
    // A step of a move is not waited for. Asked before the first empty answer counts, so the second comes after it.
    if (idle && first) || work.iter().any(|w| w["what"] == "run" && w["name"] == MOVE_JOB) {
        no_move(api).await?;
    }
    if !idle {
        // One that is counted and not named could be anything.
        let named = said["count"].as_u64() == Some(work.len() as u64);
        let left = past.leaves(work);
        if !left.is_empty() || !named {
            return Ok(Seen::AtWork(left));
        }
    }
    Ok(on_the_way().unwrap_or(Seen::Empty))
}

/// The drain (the design's step 8): two empty looks in a row, `every` apart. ⚠ One is not enough: a request whose client
/// went may wait unread in the API's socket.
#[allow(clippy::too_many_arguments)]
async fn drain(sup: &Supervisor, way: &Way, api: &Asked, start: u32, (back, past): (bool, Past), taken: &mut Taken, version: &str, limits: &Limits) -> Result<Drained, CalledOff> {
    let mut exited = std::pin::pin!(taken.exited());
    let ends = Instant::now() + limits.drain;
    let mut empty = false;
    let mut held = vec![json!({ "what": "answer", "name": "the API that runs did not answer", "ms": null })];
    // Beside each ask, never between two: one of an API that dies may take its whole two seconds, and by then its keeper has
    // started it again.
    let changed = || async {
        loop {
            match sup.child_now(API_CHILD) {
                Some((true, starts)) if starts == start => tokio::time::sleep(limits.every).await,
                // It exits again and again: what it did is gone, and its next start is stopped.
                Some((true, _)) if back => return Ok(Drained::Gone),
                Some((true, _)) => return Err(CalledOff::attempt("the API that runs was started again while it was drained")),
                Some((false, _)) => return Ok(Drained::Gone),
                None => return Err(CalledOff::attempt("this server is stopping")),
            }
        }
    };
    loop {
        let seen = tokio::select! {
            biased;
            // The one that stands by too: nobody is held for an API that is gone.
            _ = &mut exited => return Err(gone(version)),
            changed = changed() => return changed,
            seen = tokio::time::timeout_at(ends, look(way, api, !empty, past)) => seen,
        };
        match seen {
            Ok(Ok(Seen::Empty)) if empty => return Ok(Drained::Empty),
            Ok(Ok(Seen::Empty)) => empty = true,
            Ok(Ok(Seen::AtWork(work))) => (empty, held) = (false, work),
            Ok(Err(off)) => return Err(off),
            Err(_) => {}
        }
        if Instant::now() + limits.every >= ends {
            let held = named_by_the_api(api, held, past).await;
            return Err(CalledOff::attempt(format!("something was still at work after {} s: {}", limits.drain.as_secs_f32(), names(&held))).holding(held));
        }
        tokio::time::sleep(limits.every).await;
    }
}

/// What held the drain to its end, with what the API itself says is at work, a receipt first: the ingress counts the sale
/// it is printed for as a request, and has no name for it. The shop is held for no more than [`NAMING`] by the ask.
async fn named_by_the_api(api: &Asked, held: Vec<Value>, past: Past) -> Vec<Value> {
    if held.iter().any(|w| w["what"] != "request") {
        return held;
    }
    let said = tokio::time::timeout(NAMING, api.ask("GET", "/work")).await;
    let mut all = past.leaves(said.ok().and_then(Result::ok).and_then(|v| v["work"].as_array().cloned()).unwrap_or_default());
    all.extend(held);
    all.sort_by_key(|w| w["what"] != "fiscal");
    all.dedup();
    all
}

/// The word to serve (the design's step 10), and whose fault it is that it is not taken (row 10): a restart's to mend, when
/// its marked steps still run; else the attempt's, with its kind when it exits or says nothing.
async fn serve(taken: &mut Taken, version: &str, limit: Duration) -> Result<(), CalledOff> {
    let api = Asked { socket: taken.front.socket.clone(), secret: taken.front.secret.clone() };
    let exited = |code: Option<i32>| CalledOff::after_the_word(Kind::Exit, format!("told to serve, version {version} {}", code.map_or("was killed".into(), |c| format!("exited with {c}"))));
    taken.told_to_serve();
    let since = Instant::now();
    // With the API before, whose end was read, and any since this one was started.
    let word = format!("/serve?gone={}", crate::instance::gone());
    let answer = tokio::select! {
        answer = tokio::time::timeout(limit, crate::control::call(&api.socket, &api.secret, "POST", &word, limit)) => answer,
        code = taken.exited() => return Err(exited(code)),
    };
    match answer {
        Ok(Ok((code, body))) => {
            let said: Value = serde_json::from_str(&body).unwrap_or_default();
            if code == 200 && said["serving"] == true {
                return Ok(());
            }
            let why = said["error"].as_str().map_or_else(|| format!("it answered {code}"), String::from);
            Err(CalledOff::attempt(format!("told to serve, version {version} could not: {why}")))
        }
        // Its socket broke before its time was over: it ends, or this machine failed the ask.
        Ok(Err(e)) if since.elapsed() + Duration::from_millis(100) < limit => match tokio::time::timeout(ASK, taken.exited()).await {
            Ok(code) => Err(exited(code)),
            Err(_) => Err(CalledOff::attempt(format!("version {version} did not take the word to serve: {e:#}"))),
        },
        _ => {
            let status = tokio::time::timeout(ASK, crate::control::call(&api.socket, &api.secret, "GET", "/status", ASK)).await;
            if matches!(status, Ok(answer) if read_status(&answer, version) == Said::Steps) {
                return Err(CalledOff::of(Fault::Restart, format!("the marked migration steps of version {version} still ran {} s after it was told to serve", limit.as_secs())));
            }
            Err(CalledOff::after_the_word(Kind::Silent, format!("version {version} did not say that it serves within {} s", limit.as_secs())))
        }
    }
}

/// The handover to the standby of `version` that `take` gives, from its refusals to the end of the hold. ⚠ Run in a task of
/// the supervisor's own (`Supervisor::hand_over`), never in its asker's future, whose end would call it off.
pub async fn run(sup: &Supervisor, version: &str, take: impl Future<Output = Result<Taken, String>>, report: &Reported, limits: &Limits) -> Result<(), CalledOff> {
    // Refused with nothing touched: the standby stands by still.
    let (socket, secret) = sup.api_control().ok_or_else(|| CalledOff::attempt("no API serves"))?;
    let api = Asked { socket, secret };
    let way = sup.way().ok_or_else(|| CalledOff::attempt("no ingress is open yet"))?;
    let back = marked(sup.update_state(), version, &sup.serving().version())?;
    let past = Past::of(sup.update_state(), version, back, sup.a_window_ago(), sup.past_a_backup());
    let Some((runs, start)) = sup.child_now(API_CHILD).filter(|(runs, _)| *runs || back) else { return Err(CalledOff::attempt("the API does not run")) };
    match no_move(&api).await {
        // A way back is owed though the API that failed says nothing: nothing can be waited for then.
        Err(off) if back && off.held.is_empty() => tracing::warn!(why = %off.reason, "the API gone back from does not answer"),
        said => said?,
    }

    let mut taken = take.await.map_err(CalledOff::attempt)?;
    // ⚠ Asked with the attempt marked, and before anything is held: only this can fail for the version's files.
    let spec = taken.spec_to_keep().map_err(|e| CalledOff::attempt(format!("version {version} could not be started again: {e:#}")))?;

    // The pause before the hold: one that is refused has held nobody.
    at(report, "pausing");
    let mut answers = runs;
    if let (true, Err(e)) = (runs, api.ask("POST", "/drain").await) {
        // An ask with no answer may have been taken.
        let _ = api.ask("POST", "/drain/end").await;
        let fault = if e.is::<NotKnown>() { Fault::Restart } else { Fault::Attempt };
        if !back || fault == Fault::Restart {
            return Err(CalledOff::of(fault, format!("the schedulers could not be paused: {e:#}")));
        }
        answers = false;
    }

    at(report, "draining");
    let hold = Hold::on(way.clone(), report.clone());
    let drained = if answers { drain(sup, &way, &api, start, (back, past), &mut taken, version, limits).await } else { Ok(Drained::Gone) };
    let stopped = match drained {
        Ok(drained) => {
            if drained == Drained::Gone {
                tracing::warn!("the API that runs exited by itself, or does not answer: the handover goes on");
            }
            at(report, "stopping");
            match sup.halt(API_CHILD, limits.grace, past).await {
                Some(Ok(halted)) => Ok(halted),
                Some(Err(work)) => Err(CalledOff::attempt(format!("something began before it was asked to stop: {}", names(&work))).holding(work)),
                None => Err(CalledOff::attempt("this server is stopping")),
            }
        }
        Err(off) => Err(off),
    };
    match stopped {
        Ok(halted) => taken.hold_back(halted),
        Err(off) => {
            // Nothing is stopped. The shop first: the pause ends by its lease if this ask is lost.
            drop(hold);
            let _ = api.ask("POST", "/drain/end").await;
            return Err(off);
        }
    }

    at(report, "serving");
    let served = if taken.gone() { Err(gone(version)) } else { serve(&mut taken, version, limits.serve).await };
    if let Err(off) = served.and_then(|()| switches(report)) {
        // The way still names the port of the API before: what is held waits on its refusal, and never reaches this one.
        drop(hold);
        let started = sup.starts(API_CHILD);
        // Ends its process, and then starts the API before.
        drop(taken);
        let until = Instant::now() + limits.again;
        while started.is_some() && sup.starts(API_CHILD) == started {
            if Instant::now() >= until {
                tracing::error!("the API before has not started again yet: its keeper goes on");
                break;
            }
            tokio::time::sleep(limits.every).await;
        }
        return Err(off);
    }

    #[cfg(any(test, feature = "two-real"))]
    if let Switched::WaitsBefore(for_so_long) = limits.switched {
        tokio::time::sleep(for_so_long).await;
    }
    sup.switch_to(taken, spec).await.map_err(CalledOff::attempt)?;
    #[cfg(any(test, feature = "two-real"))]
    match limits.switched {
        Switched::WaitsBefore(_) => {}
        Switched::GoesOn => {}
        Switched::Panics => panic!("a panic of the test, after the keeper took the new API"),
        Switched::Waits(for_so_long) => tokio::time::sleep(for_so_long).await,
    }
    drop(hold);
    Ok(())
}

/// The task of a handover has panicked: who serves says how it ended, and nothing else can. What it held is let go by now.
/// Its orders to the keeper may still be on their way: the keeper takes the new API, or starts the one before again.
async fn after_a_panic(sup: &Supervisor, version: &str, limits: &Limits) -> Result<(), CalledOff> {
    let until = Instant::now() + limits.again;
    while sup.serving().version() != version && sup.child_now(API_CHILD).is_some_and(|(runs, _)| !runs) && Instant::now() < until {
        tokio::time::sleep(limits.every).await;
    }
    if sup.serving().version() == version {
        return Ok(());
    }
    Err(CalledOff::attempt("a fault of this server's own: its log says where"))
}

/// [`run`], with its end said in the status and the log.
pub async fn run_and_say(sup: Arc<Supervisor>, version: String, take: impl Future<Output = Result<Taken, String>>, report: Reported, limits: Limits) -> Result<(), CalledOff> {
    tracing::info!(%version, "a handover begins");
    let done = match std::panic::AssertUnwindSafe(run(&sup, &version, take, &report, &limits)).catch_unwind().await {
        Ok(done) => done,
        Err(_) => after_a_panic(&sup, &version, &limits).await,
    };
    let mut r = report.lock().unwrap_or_else(|p| p.into_inner());
    match &done {
        Ok(()) => {
            r.state = "done";
            tracing::info!(%version, hold_ms = r.hold_ms, "handed over");
        }
        Err(off) => {
            tracing::warn!(%version, at = r.state, fault = ?off.fault, kind = ?off.kind, why = %off.reason, hold_ms = r.hold_ms, "the handover is called off: the version before serves");
            (r.state, r.reason, r.fault, r.kind, r.held) = ("calledOff", Some(off.reason.clone()), Some(off.fault), off.kind, off.held.clone());
        }
    }
    drop(r);
    done
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingress::{Source, HOLD_BUDGET};
    use crate::install::Root;
    use crate::standby::tests::{alive, said, shop, shop_kept_by, until, version, Shop, PLENTY, QUICK};
    use crate::standby::StepsFor;

    const fn s(n: u64) -> Duration {
        Duration::from_secs(n)
    }
    const SHORT: Limits = Limits { drain: s(2), every: Duration::from_millis(50), grace: GRACE, serve: s(2), again: AGAIN, switched: Switched::GoesOn };
    /// As its start made it: no standby, and no word on contract steps.
    const BEFORE: &str = r#"["1.0.0",null,null]"#;
    const NEW: &str = r#"["2.0.0","standby","hold"]"#;

    /// Version 1.0.0 serves, 2.0.0 stands by, proven, and the attempt at it is marked. Its process.
    async fn stands_by() -> (Shop, u32) {
        proven(shop().await).await
    }

    /// ⚠ The one called off is still ending for a moment after its process is gone, and until then no other is started.
    async fn another_stands_by(shop: &Shop) {
        until("another one is started", || async { shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::WayBack), QUICK, PLENTY).is_ok() }).await;
    }

    async fn proven(shop: Shop) -> (Shop, u32) {
        shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::Window(s(60))), QUICK, PLENTY).unwrap();
        let pid = crate::standby::tests::known(shop.reaches("proven").await["pid"].as_u64().unwrap() as u32);
        shop.save(shop.marked());
        (shop, pid)
    }

    impl Shop {
        fn tells(&self, version: &str, what: Value) {
            let package = self.dir.path().join(version).join("package");
            // Renamed over: the double reads it at any moment.
            std::fs::write(package.join("tells.tmp"), what.to_string()).unwrap();
            std::fs::rename(package.join("tells.tmp"), package.join("tells.json")).unwrap();
        }

        fn begins(&self, limits: Limits) -> tokio::task::JoinHandle<Result<(), CalledOff>> {
            let sup = self.sup.clone();
            tokio::spawn(async move { sup.hand_over(limits).await })
        }

        async fn at(&self, state: &str) {
            until(state, || async { self.sup.status()["handover"]["state"] == state }).await;
        }

        /// A request through an ingress: the port of the API that takes it.
        fn request(&self) -> tokio::task::JoinHandle<Option<u16>> {
            let way = self.sup.way().unwrap();
            tokio::spawn(async move { way.dial(Source::Lan).await.ok().map(|(_, place, _)| place.port) })
        }

        fn asked(&self, version: &str, path: &str) -> usize {
            self.wrote(version, "asked").iter().filter(|a| *a == path).count()
        }

        fn never_two(&self) {
            for file in ["two.txt", "kept.txt"] {
                assert_eq!(std::fs::read_to_string(self.dir.path().join(file)).ok(), None, "{file}");
            }
        }

        /// Nothing is held, and the API before serves by its own spec, as another process when it was stopped.
        async fn before_serves(&self, was: u32, stopped: bool) {
            until("the version before serves", || async { said(&self.sup.status_with_api().await).1 == BEFORE }).await;
            let status = self.sup.status_with_api().await;
            assert_eq!(said(&status).0 == u64::from(was), !stopped, "{status}");
            assert_eq!((status["apiVersion"].as_str(), status["handover"]["state"].as_str()), (Some("1.0.0"), Some("calledOff")));
            assert_eq!(self.request().await.unwrap(), Some(self.serving.port), "a request is answered by it");
            self.never_two();
        }
    }

    #[test]
    fn the_limits_fit_into_each_other() {
        let l = Limits::default();
        assert_eq!((l.drain, l.serve, l.grace), (s(5), s(30), s(5)));
        assert!(l.drain + ASK * 2 < HOLD_BUDGET, "one held through a drain that is called off is answered");
        assert!(ASK + l.drain + crate::child::STOP_ASK < s(15), "the stop is asked inside the pause's lease");
    }

    /// A stop of the server and the switch, whichever comes first: a switch that has begun is waited for, and none begins
    /// once the handover may be cut.
    #[test]
    fn a_switch_and_a_stop_of_the_server_exclude_each_other() {
        let report = Arc::new(Mutex::new(Report::begins("2.0.0")));
        assert!(stops(&report));
        assert_eq!(switches(&report).unwrap_err().reason, "this server is stopping");
        let report = Arc::new(Mutex::new(Report::begins("2.0.0")));
        assert_eq!(switches(&report), Ok(()));
        assert!(!stops(&report));
    }

    /// The whole of it: what arrives in the hold is answered by the new API, the one before is gone, and the new one is
    /// under watch with its contract steps held.
    #[tokio::test]
    async fn hands_over_with_what_arrives_held() {
        let (shop, second) = stands_by().await;
        let first = shop.first().await.unwrap() as u32;
        shop.tells("1.0.0", json!({ "work": [{ "what": "request", "name": "POST /sale", "ms": 40 }] }));
        let handing = shop.begins(SHORT);
        shop.at("draining").await;
        let held = shop.request();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!held.is_finished() && shop.asked("1.0.0", "/stop") == 0, "held, and waited for");
        // While it runs: no other handover, no second standby, no restart of the API it is about to stop.
        assert!(shop.sup.hand_over(SHORT).await.unwrap_err().reason.contains("runs already"));
        assert!(shop.sup.restart(API_CHILD).await.error.unwrap().contains("taking over"));
        assert!(shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::WayBack), QUICK, PLENTY).is_err());
        shop.tells("1.0.0", json!({}));
        assert_eq!(handing.await.unwrap(), Ok(()));
        let api = shop.sup.serving().api().unwrap();
        assert_eq!(held.await.unwrap(), Some(api.front.port));
        assert!(api.front.port != shop.serving.port && !alive(first) && alive(second));
        let status = shop.sup.status_with_api().await;
        assert_eq!(said(&status), (second as u64, NEW.into()));
        assert_eq!((status["apiVersion"].as_str(), status["handover"]["state"].as_str()), (Some("2.0.0"), Some("done")));
        assert!(status["handover"]["holdMs"].as_u64() >= Some(300));
        assert_eq!(status["apiWatch"]["underWatch"], true);
        assert_eq!((status["errorAnswers"]["answers"].as_u64(), status["errorAnswers"]["exits"].as_u64()), (Some(0), Some(0)), "counted from the switch");
        let to = shop.wrote("1.0.0", "asked");
        let order: Vec<&str> = to.iter().map(String::as_str).filter(|p| ["/moves", "/drain", "/stop", "/drain/end"].contains(p)).collect();
        assert_eq!(order, ["/moves", "/drain", "/moves", "/stop"], "refused first, paused, asked again in the drain, stopped");
        assert_eq!((shop.asked("2.0.0", "/serve"), shop.asked("2.0.0", "/migrations/release")), (1, 0));
        shop.never_two();
        // It is told that the API before is gone, by the name that one was started by: not before its end, and then at the word.
        let (before, new) = (shop.wrote("1.0.0", "instance"), shop.wrote("2.0.0", "instance"));
        assert!(before.len() == 1 && before[0].len() == 32 && new[0].len() == 32 && before != new, "{before:?} {new:?}");
        assert!(!shop.wrote("2.0.0", "gone-at-start")[0].contains(&before[0]));
        assert!(shop.wrote("2.0.0", "gone")[0].contains(&before[0]) && !shop.wrote("2.0.0", "gone")[0].contains(&new[0]));
        // It is the API as any other now, and its steps are held at its next start too.
        assert!(shop.sup.restart(API_CHILD).await.ok);
        until("started again", || async { said(&shop.sup.status_with_api().await).1 == r#"["2.0.0",null,"hold"]"# }).await;
        shop.sup.shutdown().await;
    }

    /// A receipt prints, and does not end in the drain's time: nothing is stopped, what waited is answered by the API that
    /// runs, and the pause ends.
    #[tokio::test]
    async fn a_receipt_in_print_calls_it_off_and_is_never_cut() {
        let (shop, second) = stands_by().await;
        let first = shop.first().await.unwrap() as u32;
        shop.tells("1.0.0", json!({ "work": [{ "what": "fiscal", "name": "fiscal", "ms": 900 }] }));
        let handing = shop.begins(SHORT);
        shop.at("draining").await;
        let held = shop.request();
        let off = handing.await.unwrap().unwrap_err();
        assert_eq!((off.fault, off.held[0]["what"].as_str()), (Fault::Attempt, Some("fiscal")), "{off:?}");
        assert!(off.reason.contains("fiscal fiscal"), "{off:?}");
        assert_eq!(held.await.unwrap(), Some(shop.serving.port));
        assert_eq!((shop.asked("1.0.0", "/stop"), shop.asked("1.0.0", "/drain/end"), shop.asked("2.0.0", "/serve")), (0, 1, 0));
        until("the standby is ended", || async { !alive(second) }).await;
        shop.before_serves(first, false).await;
        assert_eq!(shop.sup.status()["handover"]["held"][0]["ms"], 900);
        shop.untouched(first as u64).await;
        shop.sup.shutdown().await;
    }

    /// The sale a receipt prints for is a request too, which the ingress counts and cannot name: the receipt is said first.
    #[tokio::test]
    async fn a_receipt_in_print_is_named_though_its_sale_is_on_its_way() {
        let (shop, _) = stands_by().await;
        shop.tells("1.0.0", json!({ "work": [{ "what": "request", "name": "POST /sale", "ms": 950 }, { "what": "fiscal", "name": "fiscal", "ms": 900 }] }));
        let (_stream, _, _going) = shop.sup.way().unwrap().dial(Source::Lan).await.unwrap();
        let off = shop.begins(SHORT).await.unwrap().unwrap_err();
        let whats: Vec<_> = off.held.iter().map(|w| w["what"].as_str().unwrap()).collect();
        assert_eq!(whats, ["fiscal", "request", "request"], "{off:?}");
        assert!(off.reason.contains("fiscal"), "{off:?}");
        assert_eq!(shop.sup.status()["handover"]["held"][0]["what"], "fiscal");
        assert_eq!(shop.asked("1.0.0", "/stop"), 0);
        shop.sup.shutdown().await;
    }

    /// Row 83: a request that found no hold is waited for, though the API does not count it yet. And an answer of an API
    /// whose pause has ended is no empty one: it is paused again first.
    #[tokio::test]
    async fn a_request_on_its_way_and_a_pause_that_ended_hold_the_drain() {
        let (shop, _) = stands_by().await;
        let (_stream, _, going) = shop.sup.way().unwrap().dial(Source::Tunnel).await.unwrap();
        let handing = shop.begins(SHORT);
        shop.at("draining").await;
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!((shop.asked("1.0.0", "/work"), shop.asked("1.0.0", "/stop")), (0, 0), "asked only once none is on its way");
        drop(going);
        assert_eq!(handing.await.unwrap(), Ok(()));
        shop.sup.shutdown().await;

        let (shop, _) = stands_by().await;
        let first = shop.first().await.unwrap() as u32;
        shop.tells("1.0.0", json!({ "unpaused": true }));
        let off = shop.begins(SHORT).await.unwrap().unwrap_err();
        assert!(off.reason.contains("not paused"), "{off:?}");
        assert!(shop.asked("1.0.0", "/drain") > 2);
        shop.before_serves(first, false).await;
        shop.sup.shutdown().await;
    }

    /// Rulings 8 and 13: none begins while a move is in work, and one found in the drain calls it off at once.
    #[tokio::test]
    async fn no_handover_beside_a_move() {
        let (shop, second) = stands_by().await;
        let first = shop.first().await.unwrap() as u32;
        shop.tells("1.0.0", json!({ "moves": ["importing"] }));
        let off = shop.sup.hand_over(SHORT).await.unwrap_err();
        assert_eq!((off.reason.as_str(), off.held[0]["name"].as_str()), ("a move of an organization is in work", Some("importing")));
        assert!(alive(second) && shop.asked("1.0.0", "/drain") == 0, "nothing was touched: the standby stands by");
        assert_eq!(shop.sup.stand_by(&shop.plan("stands by", StepsFor::WayBack)).await.unwrap_err().reason, off.reason);

        shop.tells("1.0.0", json!({ "work": [{ "what": "run", "name": "billing", "ms": 5 }] }));
        let handing = shop.begins(Limits { drain: s(20), ..SHORT });
        shop.at("draining").await;
        shop.tells("1.0.0", json!({ "work": [{ "what": "run", "name": "move-worker", "ms": 5 }], "moves": ["frozen"] }));
        let since = Instant::now();
        assert_eq!(handing.await.unwrap().unwrap_err().reason, "a move of an organization is in work");
        assert!(since.elapsed() < s(10), "at once, not at the drain's end");
        shop.before_serves(first, false).await;
        shop.sup.shutdown().await;
    }

    /// Row 10: told to serve, it does not. It is ended first, then the version before starts again by its own spec, and
    /// what waited goes to it.
    #[tokio::test]
    async fn a_new_api_that_does_not_serve_gives_the_shop_back_to_the_one_before() {
        for (does, fault, kind, why) in [
            ("exits", Fault::Attempt, Some("exit"), "exited with 5"),
            ("says nothing", Fault::Attempt, Some("silent"), "did not say that it serves"),
            // Two would serve, were the one before started before this one is gone.
            ("begins and does not say it", Fault::Attempt, Some("silent"), "did not say that it serves"),
            ("steps", Fault::Restart, None, "steps of version 2.0.0 still ran"),
            ("The database does not answer.", Fault::Attempt, None, "The database does not answer."),
            ("answers with no word", Fault::Attempt, None, "it answered 200"),
        ] {
            let (shop, second) = stands_by().await;
            let first = shop.first().await.unwrap() as u32;
            // It takes its time to end, too.
            shop.tells("2.0.0", json!({ "serve": does, "stop": 2500 }));
            let handing = shop.begins(SHORT);
            shop.at("serving").await;
            let held = shop.request();
            let off = handing.await.unwrap().unwrap_err();
            assert!(off.fault == fault && off.reason.contains(why), "{does}: {off:?}");
            assert!(!alive(first) && !alive(second), "{does}");
            assert_eq!(held.await.unwrap(), Some(shop.serving.port), "{does}");
            shop.before_serves(first, true).await;
            assert_eq!(shop.sup.status()["handover"]["kind"].as_str(), kind, "{does}");
            assert_eq!(shop.wrote("1.0.0", "starts").len(), 2, "{does}");
            // Another try is another standby.
            shop.tells("2.0.0", json!({}));
            another_stands_by(&shop).await;
            shop.reaches("proven").await;
            assert_eq!(shop.sup.hand_over(SHORT).await, Ok(()), "{does}");
            shop.never_two();
            shop.sup.shutdown().await;
        }
    }

    /// FR-20.140 (row 60, the review's P4): a time of the window before that is not past (the clock was set back since) leaves
    /// nothing out of a drain; one that is leaves out what began by it, and never a receipt.
    #[test]
    fn a_clock_set_back_leaves_nothing_out_of_a_drain() {
        let of = |what: &str, ms: u64| json!({ "what": what, "name": what, "ms": ms });
        let work = vec![of("request", 300), of("task", 2000), of("run", 50_000_000), of("fiscal", 50_000_000)];
        let now = crate::install::now_secs();
        let left = |by: Option<i64>| Past(by, None, None).leaves(work.clone()).len();
        assert_eq!((left(None), left(Some(now + 40_000)), left(Some(now + 1)), left(Some(now - 40_000))), (4, 4, 4, 3));
        assert_eq!((Past(Some(now + 40_000), None, None).age(), Past(Some(now), None, None).age().is_none_or(|age| age.as_secs() == 1)), (None, true));
        // FR-20.150: by its age, whatever the clock did: what held the whole window before, `backup now` among it, and no other ask.
        let old = |what: &str, name: &str| json!({ "what": what, "name": name, "ms": 100_000_000 });
        let work = vec![old("run", "backup"), old("control", "/backup"), old("control", "/serve"), old("fiscal", "fiscal"), of("run", 50_000_000)];
        let left = |by: Option<i64>, secs: u64| Past(by, Some(Duration::from_secs(secs)), None).leaves(work.clone()).iter().map(|w| w["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(left(Some(now + 40_000), 90_000), ["/serve", "fiscal", "run"]);
        assert_eq!(left(None, 100_001).len(), 5, "one that began in the window before is counted");
        // #1883: a backup alone, by the age from which the gate goes past it.
        let work = vec![of("run", 2_000_000), json!({ "what": "run", "name": "backup", "ms": 2_000_000 }), json!({ "what": "control", "name": "/backup", "ms": 1_000_000 })];
        let left = Past(None, None, Some(Duration::from_secs(1800))).leaves(work);
        assert_eq!(left.iter().map(|w| w["name"].as_str().unwrap()).collect::<Vec<_>>(), ["run", "/backup"]);
    }

    /// #1883: a way back goes past what was named alone. An old backup holds it as other work does, each try called off by it, up to the
    /// restart that follows the tries.
    #[test]
    fn a_way_back_goes_past_no_old_work_that_was_not_named() {
        let old = vec![json!({ "what": "run", "name": "backup", "ms": 200_000_000 }), json!({ "what": "task", "name": "import", "ms": 200_000_000 })];
        let left = |back: bool, passes: Option<i64>| {
            let state = UpdateState { preparing: Some(crate::install::Preparing { version: "1.0.0".into(), passes, ..Default::default() }), ..Default::default() };
            Past::of(Some(Ok(state)), "1.0.0", back, Some(Duration::from_secs(90_000)), Some(Duration::from_secs(1800))).leaves(old.clone()).len()
        };
        let named = Some(crate::install::now_secs() - 100_000);
        assert_eq!((left(false, None), left(true, None), left(true, named)), (0, 2, 0));
    }

    /// Row 81: the API that runs exits by itself in the hold. It is not started again beside the new one, which serves.
    #[tokio::test]
    async fn an_api_that_exits_in_the_hold_is_followed_by_the_new_one() {
        // The keeper's own backoff: it would start it again after 2 s.
        let (shop, second) = proven(shop_kept_by(crate::backoff::Policy::default()).await).await;
        shop.tells("1.0.0", json!({ "work": [{ "what": "task", "name": "import", "ms": 5 }] }));
        let handing = shop.begins(Limits { drain: s(20), ..SHORT });
        shop.at("draining").await;
        let _ = crate::control::call(&shop.serving.socket, &shop.serving.secret, "GET", "/die", s(5)).await;
        assert_eq!(handing.await.unwrap(), Ok(()));
        assert_eq!(said(&shop.sup.status_with_api().await).0, second as u64);
        tokio::time::sleep(Duration::from_millis(2500)).await;
        assert_eq!(shop.wrote("1.0.0", "starts").len(), 1);
        shop.never_two();
        shop.sup.shutdown().await;
    }

    /// Refused with nothing touched: no mark of the attempt, and an API too old to pause or to say its moves, which is
    /// switched from by a restart.
    #[tokio::test]
    async fn refused_without_the_mark_and_by_an_api_that_does_not_know_how() {
        let (shop, second) = stands_by().await;
        let first = shop.first().await.unwrap() as u32;
        let none = UpdateState { attempting: None, ..shop.marked() };
        let mut of_another = shop.marked();
        of_another.attempting.as_mut().unwrap().version = "3.0.0".into();
        for state in [none, of_another] {
            shop.save(state);
            assert!(shop.sup.hand_over(SHORT).await.unwrap_err().reason.contains("does not mark an attempt at version 2.0.0"));
        }
        shop.save(shop.marked());
        shop.tells("1.0.0", json!({ "old": ["/moves"] }));
        assert_eq!(shop.sup.hand_over(SHORT).await.unwrap_err().fault, Fault::Restart);
        assert!(alive(second), "the standby stands by still");
        shop.tells("1.0.0", json!({ "old": ["/drain"] }));
        let off = shop.sup.hand_over(SHORT).await.unwrap_err();
        assert!(off.fault == Fault::Restart && shop.sup.status()["handover"]["holdMs"].is_null(), "nobody was held: {off:?}");
        assert_eq!(shop.asked("1.0.0", "/drain/end"), 1, "an ask that was refused may have been taken all the same");
        shop.before_serves(first, false).await;
        // It is ended, so there is none to hand over to.
        until("ended", || async { !alive(second) }).await;
        assert!(shop.sup.hand_over(SHORT).await.unwrap_err().reason.contains("stands by, proven"));
        shop.sup.shutdown().await;
    }

    /// The server stops at each step, and after the switch before the pointer has moved: no process is left, and the next
    /// start of the service serves the version the pointer names, the one before, with the attempt still marked for the
    /// helper to judge.
    #[tokio::test]
    async fn a_stop_of_the_server_at_any_step_leaves_no_api_and_the_next_start_serves() {
        for step in ["draining", "stopping", "serving", "switching", "done"] {
            let (shop, second) = stands_by().await;
            let first = shop.first().await.unwrap() as u32;
            if step == "draining" {
                shop.tells("1.0.0", json!({ "work": [{ "what": "task", "name": "import", "ms": 5 }] }));
            } else if step == "stopping" {
                shop.tells("1.0.0", json!({ "stop": "hangs" }));
            } else if step == "serving" {
                shop.tells("2.0.0", json!({ "serve": "says nothing" }));
            }
            let way = shop.sup.way().unwrap();
            let handing = shop.begins(Limits { drain: s(20), serve: s(20), switched: if step == "switching" { Switched::Waits(s(1)) } else { Switched::GoesOn }, ..SHORT });
            shop.at(step).await;
            if step == "switching" {
                until("the new API is the keeper's", || async { shop.sup.serving().version() == "2.0.0" }).await;
            }
            shop.sup.shutdown().await;
            // ⚠ When it returns, not some time later: the database is stopped next.
            let pids: Vec<u32> = shop.wrote("1.0.0", "starts").iter().filter_map(|p| p.parse().ok()).chain([first, second]).collect();
            assert!(!pids.iter().any(|p| alive(*p)), "{step}: an API is left");
            // Its answer is who served, the word the helper judges by.
            assert_eq!(handing.await.unwrap().is_ok(), ["switching", "done"].contains(&step), "{step}");
            assert_eq!(shop.sup.serving().version(), if ["switching", "done"].contains(&step) { "2.0.0" } else { "1.0.0" }, "{step}");
            if step == "switching" {
                assert_eq!(shop.sup.status()["handover"]["state"], "done", "it went to its end, and was not cut");
            }
            assert_eq!(shop.sup.hand_over(SHORT).await.unwrap_err().reason, "this server is stopping", "{step}");
            assert!(way.held() == 0, "{step}");
            shop.never_two();

            let state = UpdateState::load(&Root(shop.dir.path().to_path_buf())).unwrap();
            assert_eq!((state.current.as_str(), state.attempting.map(|a| a.version)), ("1.0.0", Some("2.0.0".into())));
            let next = Supervisor::new(crate::backoff::Policy::default());
            let own = version(shop.dir.path(), "1.0.0", "serves");
            shop.tells("1.0.0", json!({}));
            let front = crate::front::prepare(&own, &Default::default()).unwrap();
            next.add(crate::config::api_spec(&next.serving().begin(&own), None, Some(&front)).unwrap());
            until("the next start serves", || async { matches!(crate::control::call(&front.socket, &front.secret, "GET", "/status", s(5)).await, Ok((200, b)) if b.contains(r#""as":["1.0.0",null"#)) }).await;
            next.shutdown().await;
        }
    }

    /// Row 9: the API that stops does not end. Its grace is the handover's, not a stop's of its own, and the new one serves.
    #[tokio::test]
    async fn an_api_that_does_not_end_is_ended_after_the_handovers_grace() {
        let (shop, second) = stands_by().await;
        let first = shop.first().await.unwrap() as u32;
        shop.tells("1.0.0", json!({ "stop": "hangs" }));
        let since = Instant::now();
        assert_eq!(shop.sup.hand_over(Limits { grace: s(1), ..SHORT }).await, Ok(()));
        assert!(since.elapsed() < s(15), "{:?}", since.elapsed());
        assert!(!alive(first) && said(&shop.sup.status_with_api().await).0 == second as u64);
        shop.never_two();
        shop.sup.shutdown().await;
    }

    /// The one that stood by dies in the drain: the hold ends at once, the API that runs is not stopped for it, and the
    /// version is not blamed.
    #[tokio::test]
    async fn nothing_is_stopped_for_a_new_api_that_is_gone() {
        let (shop, second) = stands_by().await;
        let first = shop.first().await.unwrap() as u32;
        shop.tells("1.0.0", json!({ "work": [{ "what": "run", "name": "billing", "ms": 5 }] }));
        let handing = shop.begins(Limits { drain: s(20), ..SHORT });
        shop.at("draining").await;
        std::fs::write(shop.dir.path().join("2.0.0").join("package").join("dies.txt"), "").unwrap();
        until("it exits", || async { !shop.wrote("2.0.0", "gone").is_empty() }).await;
        let since = Instant::now();
        let off = handing.await.unwrap().unwrap_err();
        assert!(since.elapsed() < s(8), "at once, not at the drain's end: {:?}", since.elapsed());
        assert!(off.fault == Fault::Attempt && off.kind.is_none() && off.reason.contains("has exited"), "{off:?}");
        assert_eq!((shop.asked("1.0.0", "/stop"), shop.asked("1.0.0", "/drain/end")), (0, 1));
        shop.before_serves(first, false).await;
        assert!(!alive(second));
        shop.sup.shutdown().await;
    }

    /// It dies while the API before stops for it: nobody had told it to serve, so its end has no kind, and the one before
    /// starts again at once.
    #[tokio::test]
    async fn a_new_api_that_dies_while_the_one_before_stops_was_never_told_to_serve() {
        let (shop, _) = stands_by().await;
        let first = shop.first().await.unwrap() as u32;
        shop.tells("1.0.0", json!({ "stop": 2500 }));
        let handing = shop.begins(SHORT);
        until("the stop is asked", || async { shop.asked("1.0.0", "/stop") > 0 }).await;
        std::fs::write(shop.dir.path().join("2.0.0").join("package").join("dies.txt"), "").unwrap();
        let off = handing.await.unwrap().unwrap_err();
        assert!(off.fault == Fault::Attempt && off.kind.is_none() && off.reason.contains("has exited"), "{off:?}");
        assert_eq!(shop.asked("2.0.0", "/serve"), 0);
        shop.before_serves(first, true).await;
        shop.sup.shutdown().await;
    }

    /// Something began after the drain's last look, a print of a bridge's: the API that runs says so in the answer to its
    /// stop and does not stop, so nothing is cut.
    #[tokio::test]
    async fn what_began_after_the_drain_calls_it_off_with_nothing_stopped() {
        let (shop, second) = stands_by().await;
        let first = shop.first().await.unwrap() as u32;
        shop.tells("1.0.0", json!({ "begun": [{ "what": "fiscal", "name": "fiscal", "ms": 3 }] }));
        let off = shop.sup.hand_over(SHORT).await.unwrap_err();
        assert_eq!((off.fault, off.held.len(), off.held[0]["ms"].as_u64()), (Fault::Attempt, 1, Some(3)), "{off:?}");
        assert!(off.reason.contains("fiscal fiscal"), "{off:?}");
        assert_eq!((shop.asked("1.0.0", "/stop"), shop.asked("1.0.0", "/drain/end"), shop.asked("2.0.0", "/serve")), (1, 1, 0));
        until("the standby is ended", || async { !alive(second) }).await;
        shop.before_serves(first, false).await;
        shop.untouched(first as u64).await;
        // Its keeper keeps it as before: the next one is handed over to.
        shop.tells("1.0.0", json!({}));
        another_stands_by(&shop).await;
        shop.reaches("proven").await;
        assert_eq!(shop.sup.hand_over(SHORT).await, Ok(()));
        assert!(!alive(first));
        shop.never_two();
        shop.sup.shutdown().await;
    }

    /// A receipt cut in two is worse than a shop held. An API that prints when it is ended is waited for, what it writes
    /// after the print too, as at any stop of it: the API before, and a new one that was told to serve and does not say that
    /// it does. An answer that does not come, or does not say, is taken for a print.
    #[tokio::test]
    async fn what_prints_when_it_is_ended_is_waited_for_and_what_it_writes_after() {
        // Printing for 2.5 s of the grace's 3, and at its end after 7: past the grace counted from the last look.
        const PRINTS: Limits = Limits { grace: s(3), ..SHORT };
        for fiscal in [json!(2500), json!("slow"), json!("unclear")] {
            let (shop, second) = stands_by().await;
            shop.tells("1.0.0", json!({ "stop": 7000, "fiscal": fiscal }));
            assert_eq!(shop.sup.hand_over(PRINTS).await, Ok(()), "{fiscal}");
            assert_eq!(shop.wrote("1.0.0", "whole").len(), 1, "{fiscal}: the API before was cut");
            assert_eq!(said(&shop.sup.status_with_api().await).0, second as u64);
            shop.never_two();
            shop.sup.shutdown().await;
        }
        for fiscal in [json!(3500), json!("slow")] {
            let (shop, second) = stands_by().await;
            let first = shop.first().await.unwrap() as u32;
            shop.tells("2.0.0", json!({ "serve": "begins and does not say it", "stop": 11000, "fiscal": fiscal }));
            assert!(shop.sup.hand_over(SHORT).await.is_err());
            assert!(!alive(second));
            assert_eq!(shop.wrote("2.0.0", "whole").len(), 1, "{fiscal}: the new API was cut");
            shop.before_serves(first, true).await;
            shop.sup.shutdown().await;
        }
    }

    /// The task of the handover panics. Who serves decides what is said, never that the task was lost: past the switch it
    /// is done, and before it it is called off. Nothing is held, and the status does not stay at a step.
    #[tokio::test]
    async fn a_panic_is_answered_by_who_serves() {
        let (shop, second) = stands_by().await;
        assert_eq!(shop.sup.hand_over(Limits { switched: Switched::Panics, ..SHORT }).await, Ok(()));
        let status = shop.sup.status_with_api().await;
        assert_eq!((said(&status).0, status["apiVersion"].as_str(), status["handover"]["state"].as_str()), (second as u64, Some("2.0.0"), Some("done")));
        assert_eq!(shop.request().await.unwrap(), Some(shop.sup.serving().api().unwrap().front.port));
        shop.never_two();
        shop.sup.shutdown().await;

        let (shop, _) = stands_by().await;
        let report = Arc::new(Mutex::new(Report::begins("2.0.0")));
        let off = run_and_say(shop.sup.clone(), "2.0.0".into(), async { panic!("a panic of the test, before anything is held") }, report.clone(), SHORT).await.unwrap_err();
        assert_eq!((off.fault, off.kind, report.lock().unwrap().state), (Fault::Attempt, None, "calledOff"));
        shop.sup.shutdown().await;
    }

    /// The API that runs dies in the drain and its keeper has started it again before the drain looks: that one was never
    /// drained nor paused.
    #[tokio::test]
    async fn an_api_started_again_in_the_drain_calls_it_off() {
        let at_once = crate::backoff::Policy { initial: Duration::from_millis(1), cap: Duration::from_millis(1), healthy: s(30) };
        let (shop, _) = proven(shop_kept_by(at_once).await).await;
        let first = shop.first().await.unwrap() as u32;
        shop.tells("1.0.0", json!({ "work": [{ "what": "task", "name": "import", "ms": 5 }] }));
        let handing = shop.begins(Limits { drain: s(20), every: s(1), ..SHORT });
        shop.at("draining").await;
        let _ = crate::control::call(&shop.serving.socket, &shop.serving.secret, "GET", "/die", s(5)).await;
        let off = handing.await.unwrap().unwrap_err();
        assert!(off.fault == Fault::Attempt && off.reason.contains("started again while it was drained"), "{off:?}");
        shop.before_serves(first, true).await;
        assert_eq!(shop.asked("1.0.0", "/stop"), 0);
        shop.sup.shutdown().await;
    }

    /// The new version's files are damaged once it is proven: it could not be started again after its first crash. Known
    /// before anybody is held.
    #[tokio::test]
    async fn a_version_that_could_not_be_started_again_holds_nobody() {
        let (shop, second) = stands_by().await;
        let first = shop.first().await.unwrap() as u32;
        std::fs::remove_file(shop.dir.path().join("2.0.0").join("HOME.json")).unwrap();
        let off = shop.sup.hand_over(SHORT).await.unwrap_err();
        assert!(off.fault == Fault::Attempt && off.reason.contains("could not be started again"), "{off:?}");
        assert!(shop.asked("1.0.0", "/drain") == 0 && shop.sup.status()["handover"]["holdMs"].is_null());
        until("it is ended", || async { !alive(second) }).await;
        shop.before_serves(first, false).await;
        shop.sup.shutdown().await;
    }

    /// Whoever asked goes away: the handover goes on to its end. With nothing at work, that end is the second empty
    /// answer, the moves read before it.
    #[tokio::test]
    async fn an_asker_that_goes_cuts_nothing() {
        let (shop, second) = stands_by().await;
        let asker = shop.begins(SHORT);
        until("it has begun", || async { !shop.sup.status()["handover"].is_null() }).await;
        asker.abort();
        shop.at("done").await;
        assert_eq!(said(&shop.sup.status_with_api().await).0, second as u64);
        let asked = shop.wrote("1.0.0", "asked");
        let order: Vec<&str> = asked.iter().map(String::as_str).skip_while(|p| *p != "/moves").filter(|p| *p != "/status").collect();
        assert_eq!(order, ["/moves", "/drain", "/work", "/moves", "/work", "/stop"]);
        shop.sup.shutdown().await;
    }
}
