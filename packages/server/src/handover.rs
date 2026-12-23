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
//! ⚠ Nothing asks for a handover yet: the helper will (B53).

use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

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
/// The grace of an API whose drain found nothing in flight.
const GRACE: Duration = Duration::from_secs(5);
/// How long the new API has to say that it serves.
pub const SERVE: Duration = Duration::from_secs(30);
/// How long a call-off waits to see the API before started again: the new one's end, 15 s at most, then its start.
const AGAIN: Duration = Duration::from_secs(20);
/// One ask of an API's control socket that it answers from memory, or from one small read.
const ASK: Duration = Duration::from_secs(2);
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
}

impl Default for Limits {
    fn default() -> Self {
        Self { drain: DRAIN, every: EVERY, grace: GRACE, serve: SERVE, again: AGAIN }
    }
}

/// Why there was no handover. The version before serves.
#[derive(Debug, Clone, PartialEq)]
pub struct CalledOff {
    pub fault: Fault,
    pub reason: String,
    /// What was still at work when the drain's time ended: `{ what, name, ms }` each, as `GET /work` names it.
    pub held: Vec<Value>,
}

impl CalledOff {
    pub fn attempt(reason: impl Into<String>) -> Self {
        Self::of(Fault::Attempt, reason)
    }

    fn of(fault: Fault, reason: impl Into<String>) -> Self {
        Self { fault, reason: reason.into(), held: vec![] }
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
    pub held: Vec<Value>,
    /// How long the ingresses held what arrived.
    pub hold_ms: Option<u64>,
}

impl Report {
    pub fn begins(version: &str) -> Self {
        Self { version: version.into(), state: "begins", reason: None, fault: None, held: vec![], hold_ms: None }
    }
}

pub type Reported = Arc<Mutex<Report>>;

fn at(report: &Reported, state: &'static str) {
    report.lock().unwrap().state = state;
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
/// know that the version is under watch.
fn marked(state: Option<anyhow::Result<UpdateState>>, version: &str) -> Result<(), CalledOff> {
    match state {
        None => Err(CalledOff::attempt("this server is no versioned install: it has no update state")),
        Some(Err(e)) => Err(CalledOff::attempt(format!("the update state cannot be read: {e:#}"))),
        Some(Ok(s)) if s.attempting.as_ref().is_some_and(|a| a.version == version) => Ok(()),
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
async fn look(way: &Way, api: &Asked, first: bool) -> Result<Seen, CalledOff> {
    let on_the_way = || {
        let ms = way.longest_on_the_way().map(|t| t.as_millis() as u64);
        (way.on_the_way() > 0).then(|| Seen::AtWork(vec![json!({ "what": "request", "name": "on its way to the API", "ms": ms })]))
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
        return Ok(Seen::AtWork(work));
    }
    Ok(on_the_way().unwrap_or(Seen::Empty))
}

/// The drain (the design's step 8): two empty looks in a row, `every` apart. ⚠ One is not enough: a request whose client
/// went may wait unread in the API's socket.
async fn drain(sup: &Supervisor, way: &Way, api: &Asked, start: u32, limits: &Limits) -> Result<Drained, CalledOff> {
    let ends = Instant::now() + limits.drain;
    let mut empty = false;
    let mut held = vec![json!({ "what": "answer", "name": "the API that runs did not answer", "ms": null })];
    // Beside each ask, never between two: one of an API that dies may take its whole two seconds, and by then its keeper has
    // started it again.
    let changed = || async {
        loop {
            match sup.child_now(API_CHILD) {
                Some((true, starts)) if starts == start => tokio::time::sleep(limits.every).await,
                Some((true, _)) => return Err(CalledOff::attempt("the API that runs was started again while it was drained")),
                Some((false, _)) => return Ok(Drained::Gone),
                None => return Err(CalledOff::attempt("this server is stopping")),
            }
        }
    };
    loop {
        let seen = tokio::select! {
            biased;
            changed = changed() => return changed,
            seen = tokio::time::timeout_at(ends, look(way, api, !empty)) => seen,
        };
        match seen {
            Ok(Ok(Seen::Empty)) if empty => return Ok(Drained::Empty),
            Ok(Ok(Seen::Empty)) => empty = true,
            Ok(Ok(Seen::AtWork(work))) => (empty, held) = (false, work),
            Ok(Err(off)) => return Err(off),
            Err(_) => {}
        }
        if Instant::now() + limits.every >= ends {
            let names: Vec<String> = held.iter().take(3).map(|w| format!("{} {}", w["what"].as_str().unwrap_or("?"), w["name"].as_str().unwrap_or("?"))).collect();
            return Err(CalledOff { held, ..CalledOff::attempt(format!("something was still at work after {} s: {}", limits.drain.as_secs_f32(), names.join(", "))) });
        }
        tokio::time::sleep(limits.every).await;
    }
}

/// The word to serve (the design's step 10), and whose fault it is that it is not taken (row 10): the version's, when it
/// exits or says nothing; a restart's to mend, when its marked steps still run; else, when it says why, the attempt's.
async fn serve(taken: &mut Taken, version: &str, limit: Duration) -> Result<(), CalledOff> {
    let api = Asked { socket: taken.front.socket.clone(), secret: taken.front.secret.clone() };
    let exited = |code: Option<i32>| CalledOff::of(Fault::Version, format!("told to serve, version {version} {}", code.map_or("was killed".into(), |c| format!("exited with {c}"))));
    let since = Instant::now();
    let answer = tokio::select! {
        answer = tokio::time::timeout(limit, crate::control::call(&api.socket, &api.secret, "POST", "/serve", limit)) => answer,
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
            Err(CalledOff::of(Fault::Version, format!("version {version} did not say that it serves within {} s", limit.as_secs())))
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
    let Some((true, start)) = sup.child_now(API_CHILD) else { return Err(CalledOff::attempt("the API does not run")) };
    marked(sup.update_state(), version)?;
    no_move(&api).await?;

    let mut taken = take.await.map_err(CalledOff::attempt)?;
    // ⚠ Asked with the attempt marked, and before anything is held: only this can fail for the version's files.
    let spec = taken.spec_to_keep().map_err(|e| CalledOff::attempt(format!("version {version} could not be started again: {e:#}")))?;

    // The pause before the hold: one that is refused has held nobody.
    at(report, "pausing");
    if let Err(e) = api.ask("POST", "/drain").await {
        // An ask with no answer may have been taken.
        let _ = api.ask("POST", "/drain/end").await;
        let fault = if e.is::<NotKnown>() { Fault::Restart } else { Fault::Attempt };
        return Err(CalledOff::of(fault, format!("the schedulers could not be paused: {e:#}")));
    }

    at(report, "draining");
    let hold = Hold::on(way.clone(), report.clone());
    match drain(sup, &way, &api, start, limits).await {
        Ok(Drained::Empty) => {}
        Ok(Drained::Gone) => tracing::warn!("the API that runs exited by itself in the hold: the handover goes on"),
        Err(off) => {
            // The shop first. The pause ends by its lease if this ask is lost.
            drop(hold);
            let _ = api.ask("POST", "/drain/end").await;
            return Err(off);
        }
    }
    // ⚠ Nothing is stopped for a process that is gone. Nobody had told it to serve, so its version is not at fault.
    let gone = || CalledOff::attempt(format!("the API of version {version} that stood by has exited"));
    if taken.gone() {
        drop(hold);
        let _ = api.ask("POST", "/drain/end").await;
        return Err(gone());
    }

    at(report, "stopping");
    taken.hold_back(sup.halt(API_CHILD, limits.grace).await.ok_or_else(|| CalledOff::attempt("this server is stopping"))?);

    at(report, "serving");
    let served = if taken.gone() { Err(gone()) } else { serve(&mut taken, version, limits.serve).await };
    if let Err(off) = served {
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

    at(report, "switching");
    sup.switch_to(taken, spec).await.map_err(CalledOff::attempt)?;
    drop(hold);
    Ok(())
}

/// [`run`], with its end said in the status and the log.
pub async fn run_and_say(sup: Arc<Supervisor>, version: String, take: impl Future<Output = Result<Taken, String>>, report: Reported, limits: Limits) -> Result<(), CalledOff> {
    tracing::info!(%version, "a handover begins");
    let done = run(&sup, &version, take, &report, &limits).await;
    let mut r = report.lock().unwrap_or_else(|p| p.into_inner());
    match &done {
        Ok(()) => {
            r.state = "done";
            tracing::info!(%version, hold_ms = r.hold_ms, "handed over");
        }
        Err(off) => {
            tracing::warn!(%version, at = r.state, fault = ?off.fault, why = %off.reason, hold_ms = r.hold_ms, "the handover is called off: the version before serves");
            (r.state, r.reason, r.fault, r.held) = ("calledOff", Some(off.reason.clone()), Some(off.fault), off.held.clone());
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
    const SHORT: Limits = Limits { drain: s(2), every: Duration::from_millis(50), grace: GRACE, serve: s(2), again: AGAIN };
    /// As its start made it: no standby, and no word on contract steps.
    const BEFORE: &str = r#"["1.0.0",null,null]"#;
    const NEW: &str = r#"["2.0.0","standby","hold"]"#;

    /// Version 1.0.0 serves, 2.0.0 stands by, proven, and the attempt at it is marked. Its process.
    async fn stands_by() -> (Shop, u32) {
        proven(shop().await).await
    }

    async fn proven(shop: Shop) -> (Shop, u32) {
        shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::Window(s(60))), QUICK, PLENTY).unwrap();
        let pid = shop.reaches("proven").await["pid"].as_u64().unwrap() as u32;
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
        let to = shop.wrote("1.0.0", "asked");
        let order: Vec<&str> = to.iter().map(String::as_str).filter(|p| ["/moves", "/drain", "/stop", "/drain/end"].contains(p)).collect();
        assert_eq!(order, ["/moves", "/drain", "/moves", "/stop"], "refused first, paused, asked again in the drain, stopped");
        assert_eq!((shop.asked("2.0.0", "/serve"), shop.asked("2.0.0", "/migrations/release")), (1, 0));
        shop.never_two();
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
        for (does, fault, why) in [
            ("exits", Fault::Version, "exited with 5"),
            ("says nothing", Fault::Version, "did not say that it serves"),
            // Two would serve, were the one before started before this one is gone.
            ("begins and does not say it", Fault::Version, "did not say that it serves"),
            ("steps", Fault::Restart, "steps of version 2.0.0 still ran"),
            ("The database does not answer.", Fault::Attempt, "The database does not answer."),
        ] {
            let (shop, second) = stands_by().await;
            let first = shop.first().await.unwrap() as u32;
            shop.tells("2.0.0", json!({ "serve": does }));
            let handing = shop.begins(SHORT);
            shop.at("serving").await;
            let held = shop.request();
            let off = handing.await.unwrap().unwrap_err();
            assert!(off.fault == fault && off.reason.contains(why), "{does}: {off:?}");
            assert!(!alive(first) && !alive(second), "{does}");
            assert_eq!(held.await.unwrap(), Some(shop.serving.port), "{does}");
            shop.before_serves(first, true).await;
            assert_eq!(shop.wrote("1.0.0", "starts").len(), 2, "{does}");
            // Another try is another standby.
            shop.tells("2.0.0", json!({}));
            shop.sup.start_standby_by(&shop.plan("stands by", StepsFor::WayBack), QUICK, PLENTY).unwrap();
            shop.reaches("proven").await;
            assert_eq!(shop.sup.hand_over(SHORT).await, Ok(()), "{does}");
            shop.never_two();
            shop.sup.shutdown().await;
        }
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
        shop.save(none);
        assert!(shop.sup.hand_over(SHORT).await.unwrap_err().reason.contains("does not mark"));
        shop.save(shop.marked());
        shop.tells("1.0.0", json!({ "old": ["/moves"] }));
        assert_eq!(shop.sup.hand_over(SHORT).await.unwrap_err().fault, Fault::Restart);
        assert!(alive(second), "the standby stands by still");
        shop.tells("1.0.0", json!({ "old": ["/drain"] }));
        let off = shop.sup.hand_over(SHORT).await.unwrap_err();
        assert!(off.fault == Fault::Restart && shop.sup.status()["handover"]["holdMs"].is_null(), "nobody was held: {off:?}");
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
        for step in ["draining", "stopping", "serving", "done"] {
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
            let handing = shop.begins(Limits { drain: s(20), serve: s(20), ..SHORT });
            shop.at(step).await;
            shop.sup.shutdown().await;
            // ⚠ When it returns, not some time later: the database is stopped next.
            let pids: Vec<u32> = shop.wrote("1.0.0", "starts").iter().filter_map(|p| p.parse().ok()).chain([first, second]).collect();
            assert!(!pids.iter().any(|p| alive(*p)), "{step}: an API is left");
            assert_eq!(handing.await.unwrap().is_ok(), step == "done", "{step}");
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

    /// The one that stood by dies in the drain: the API that runs is not stopped for it, and the version is not blamed.
    #[tokio::test]
    async fn nothing_is_stopped_for_a_new_api_that_is_gone() {
        let (shop, second) = stands_by().await;
        let first = shop.first().await.unwrap() as u32;
        shop.tells("1.0.0", json!({ "work": [{ "what": "run", "name": "billing", "ms": 5 }] }));
        let handing = shop.begins(Limits { drain: s(20), ..SHORT });
        shop.at("draining").await;
        std::fs::write(shop.dir.path().join("2.0.0").join("package").join("dies.txt"), "").unwrap();
        until("it exits", || async { !shop.wrote("2.0.0", "gone").is_empty() }).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        shop.tells("1.0.0", json!({}));
        let off = handing.await.unwrap().unwrap_err();
        assert!(off.fault == Fault::Attempt && off.reason.contains("has exited"), "{off:?}");
        assert_eq!((shop.asked("1.0.0", "/stop"), shop.asked("1.0.0", "/drain/end")), (0, 1));
        shop.before_serves(first, false).await;
        assert!(!alive(second));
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
