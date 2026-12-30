//! FR-20.138 (B53, its step 2): the update helper's switch by a handover, on what the supervisor does (`handover.rs`).
//!
//! The order: the standby with the update lock let go, the mark, the handover, the service's pointer moved with nothing
//! stopped. Between the mark and the pointer the state names the new version while the service names the one before, and
//! `preparing` still stands: that is how a run that begins there knows ([`between`]), and it asks which API serves.
//!
//! ⚠ Who serves decides, by the supervisor's status, never an answer that was given or lost ([`judge`]).

use super::*;
pub(super) use crate::standby::for_memory;

/// The ask to stand by, and how long a supervisor that stopped answering is asked again.
const ASK: Duration = Duration::from_secs(30);
/// What a handover may take: its drain, the stop of the API before, the serve of the new one (`handover.rs`).
const HANDS_OVER: Duration = Duration::from_secs(5 + 15 + 30);
/// How long an API that starts is waited for before the version it is said to be decides.
const START: u64 = 180;
/// How many looks in a row, a second and an ask of 5 s apart, find no supervisor before it counts as one that gives no answer.
const SILENT: u32 = 6;
/// A pointer that cannot be moved is tried again every 10 s for 60 s.
const POINTS_EVERY: Duration = Duration::from_secs(10);
const POINTS: u32 = 7;
/// And so is a handover in reverse that something at work holds.
const BACK_EVERY: Duration = Duration::from_secs(10);
const BACKS: u32 = 7;
/// B52's ruling 17: a version that failed so often once told to serve is not tried again.
const FAILED_TO_SERVE: u32 = 2;

/// Why there was no handover, as the supervisor says it. The version before serves.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct Off {
    /// This version is switched to by a restart.
    pub restart: bool,
    /// The new API had been told to serve, and exited or said nothing.
    pub failed_to_serve: bool,
    pub why: String,
    /// What was still at work.
    pub held: Vec<install::Held>,
    /// In a way back ([`back`]): the version before stood by, proven, and never failed the word to serve.
    pub proven: bool,
    /// And at one of the tries it was told to serve, or may have been.
    pub may_have_served: bool,
}

impl Off {
    fn attempt(why: impl Into<String>) -> Self {
        Off { why: why.into(), ..Default::default() }
    }

    /// `{ fault, kind, reason, held }`, of an answer or of the status's `standby`.
    pub(super) fn read(said: &serde_json::Value, now: i64) -> Self {
        let held = said["held"].as_array().into_iter().flatten().map(|w| install::Held {
            what: w["what"].as_str().unwrap_or("?").into(),
            name: w["name"].as_str().unwrap_or("?").into(),
            since: w["ms"].as_i64().map(|ms| now - ms / 1000),
        });
        Off { restart: said["fault"] == "restart", failed_to_serve: said["kind"].is_string(), why: said["reason"].as_str().unwrap_or("the supervisor does not say why").into(), held: held.collect(), ..Default::default() }
    }
}

/// Which version's API serves, by the supervisor's status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Api {
    NoAnswer,
    /// A handover is at work.
    Between,
    /// None serves yet; the version of the one that starts.
    Starts(Option<String>),
    Serves(String),
}

impl Api {
    pub(super) fn read(status: Option<&serde_json::Value>) -> Self {
        let Some(s) = status else { return Api::NoAnswer };
        if s["handover"]["state"].as_str().is_some_and(|state| !matches!(state, "done" | "calledOff")) {
            return Api::Between;
        }
        match s["apiVersion"].as_str().map(str::to_string) {
            Some(v) if s["api"]["ok"] == true => Api::Serves(v),
            v => Api::Starts(v),
        }
    }
}

/// Asks the supervisor at `endpoint` for a standby, and waits until it is proven. The supervisor bounds it.
pub(super) fn stand_by_at(endpoint: &str, version: &str) -> std::result::Result<(), Off> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| Off::attempt(e.to_string()))?;
    let asked = rt.block_on(async { tokio::time::timeout(ASK, crate::ipc::request(endpoint, &crate::ipc::Request::StandBy)).await });
    match asked {
        Ok(Ok(a)) if a.ok => {}
        Ok(Ok(a)) => return Err(a.status.map_or_else(|| Off::attempt(a.error.unwrap_or_default()), |s| Off::read(&s, install::now_secs()))),
        _ => return Err(Off::attempt("the supervisor gave no answer to the ask for a standby")),
    }
    let mut silent = 0;
    loop {
        let status = status_at(&rt, endpoint);
        silent = if status.is_some() { 0 } else { silent + 1 };
        if silent >= SILENT {
            return Err(Off::attempt("the supervisor stopped answering while the new version stood by"));
        }
        if let Some(done) = status.and_then(|s| stands(&s["standby"], version)) {
            return done;
        }
        if STOP.load(Ordering::SeqCst) {
            return Err(Off::attempt("the update helper was stopped"));
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

/// The status's `standby`: proven, over, or None: not yet.
pub(super) fn stands(said: &serde_json::Value, version: &str) -> Option<std::result::Result<(), Off>> {
    if said["version"] != version {
        return Some(Err(Off::attempt(format!("no API of version {version} stands by"))));
    }
    match said["state"].as_str() {
        Some("proven") => Some(Ok(())),
        Some("ended" | "refused") => Some(Err(Off::read(said, install::now_secs()))),
        _ => None,
    }
}

/// Asks the supervisor to hand over. `None`: no answer in the time a handover may take.
pub(super) fn hand_over_at(endpoint: &str) -> Option<std::result::Result<(), Off>> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().ok()?;
    let a = rt.block_on(async { tokio::time::timeout(HANDS_OVER, crate::ipc::request(endpoint, &crate::ipc::Request::HandOver)).await }).ok()?.ok()?;
    if a.ok {
        return Some(Ok(()));
    }
    a.status.map(|s| Err(Off::read(&s, install::now_secs())))
}

/// What [`judge`] came to.
#[derive(Debug, PartialEq, Eq)]
enum Who {
    Version(String),
    /// The supervisor answers, and has started no API yet: its database is still opening.
    NoneYet,
    /// It gives no answer, or its handover does not end.
    Unsaid,
}

/// Which version's API serves, waited for.
/// ⚠ Never judged while a handover is at work: the API before may print for longer than the ask was waited for, and the
/// mark taken back then would stand under a new version that serves a moment later.
///
/// `start`: how long an API that does not serve yet is waited for. None is in a way back: the version gone back from may
/// never serve again, and the supervisor's word on whose turn it is stands all the same.
fn judge(world: &dyn World, start: u64) -> Who {
    let (mut silent, mut starting, mut between) = (0, 0, 0);
    loop {
        match world.api() {
            Api::Serves(v) => return Who::Version(v),
            Api::NoAnswer if silent + 1 >= SILENT => return Who::Unsaid,
            Api::NoAnswer => silent += 1,
            Api::Between if between >= LONGEST_STOP_SECS => return Who::Unsaid,
            Api::Between => (silent, between) = (0, between + 1),
            Api::Starts(v) if starting >= start => return v.map_or(Who::NoneYet, Who::Version),
            Api::Starts(_) => (silent, starting) = (0, starting + 1),
        }
        world.pause(Duration::from_secs(1));
    }
}

/// The state after a handover that was not made: no mark, and what is known of the try.
///
/// `served`: the new version did, or may have. Its marked steps count as finished then, and what the version before writes
/// from here on lacks them (FR-20.140).
fn called_off(state: &UpdateState, version: &str, off: &Off, day: Option<&str>, served: bool) -> UpdateState {
    let mut s = state.clone();
    if served && !s.served_and_left.iter().any(|v| v == version) {
        s.served_and_left.push(version.into());
    }
    if let Some(a) = s.attempting.take_if(|a| a.version == version) {
        s.current = a.from;
    }
    let was = state.prepared(version).cloned().unwrap_or_default();
    // What was at work held it, not the version: the next look may find the shop quiet (row 8).
    let tries = was.tries + u32::from(off.held.is_empty());
    let failed_to_serve = was.failed_to_serve + u32::from(off.failed_to_serve);
    if failed_to_serve >= FAILED_TO_SERVE {
        s.preparing = None;
        s.record_failure(version, &format!("told to serve in a handover, it failed {failed_to_serve} times, the last: {}", off.why));
        return s;
    }
    // Row 60: a try that failed otherwise says nothing of what held the ones before it.
    let (held_at, held_in) = if off.held.is_empty() { (was.held_at, was.held_in) } else { (Some(install::now_secs()), day.unwrap_or_default().into()) };
    s.preparing = Some(install::Preparing { version: version.into(), handover: !off.restart, why: off.why.clone(), tries, held: off.held.clone(), held_at, held_in, passes: was.passes, failed_to_serve, switched: false });
    s
}

fn not_made(root: &Root, state: &UpdateState, version: &str, off: &Off, served: bool, world: &dyn World) -> Result<Switch> {
    called_off(state, version, off, world.says()["updateWindow"].as_str(), served).save(root)?;
    anyhow::bail!("not switched to: {version} {}{}", install::NOT_HANDED_OVER, off.why)
}

/// The switch by a handover of the state decided on, whose lock is given and let go for the standby (row 22).
pub(super) fn switch(root: &Root, decided: UpdateState, plan: &Plan, version: &str, world: &dyn World, lock: Lock) -> Result<Switch> {
    drop(lock);
    let stood = world.stand_by(version);
    // ⚠ A proven standby is kept for 60 s: another that holds the lock is not waited for longer.
    let Some(_lock) = Lock::take_within(root, AFTER_THE_BACKUP.min(ASK))? else {
        tracing::info!(version, "another install holds the update lock: not handed over to now");
        return Ok(Switch::NotNow);
    };
    if UpdateState::load(root)? != decided {
        tracing::info!(version, "another install changed the update state while the version stood by: not handed over to, and what it left is watched");
        return Ok(Switch::Overtaken);
    }
    if let Err(off) = stood {
        return not_made(root, &decided, version, &off, false, world);
    }
    // The gate once more. ⚠ Not its question of memory: the second API it asks room for is there already.
    if let HandoverGate::Closed(reason) = world.handover_gate() {
        tracing::info!(version, %reason, "stood by, and not handed over to now: a later chance tries again");
        return Ok(Switch::NotNow);
    }
    let marked = UpdateState { preparing: decided.preparing.clone().map(|p| p.in_window(world.says()["updateWindow"].as_str())), ..install::apply(&decided, version, plan, "helper") };
    marked.save(root)?;
    tracing::info!(version, "handing over to an update");
    let answer = world.hand_over_api();
    settle_the_mark(root, &marked, answer.and_then(|a| a.err()), world)?;
    Ok(Switch::Made)
}

/// Whether the state marks an attempt by a handover whose pointer is not known to be moved.
pub(super) fn between(state: &UpdateState) -> bool {
    state.handover_unsettled()
}

/// Rows 16, 52 and 68: the mark of a handover, settled by who serves. `Ok`: the new version, which the service now names
/// and which is watched next. `Err`: the version before, and the mark is taken back.
pub(super) fn settle_the_mark(root: &Root, marked: &UpdateState, off: Option<Off>, world: &dyn World) -> Result<()> {
    let attempt = marked.attempting.clone().context("no attempt is marked")?;
    let version = attempt.version.as_str();
    // Moved before the run ended, and not written down.
    let moved = world.service_version(root).as_deref() == Some(version);
    let serves = judge(world, START);
    if moved || serves == Who::Version(version.into()) {
        if moved || point(root, version, world) {
            let mut next = marked.clone();
            if let Some(p) = next.preparing.as_mut() {
                p.switched = true;
            }
            // Its next start is its own, with nothing written before it meanwhile.
            next.served_and_left.retain(|v| v != version);
            next.save(root)?;
            tracing::info!(version, "handed over to an update: the service names it, and nothing was stopped");
            return Ok(());
        }
        return back_to_the_one_before(root, marked, &attempt, &Off::attempt("the service could not be pointed at it"), (true, true), world);
    }
    // Only the supervisor's own word that it was not told to serve says that it never did.
    let served = off.as_ref().is_none_or(|off| off.failed_to_serve);
    let off = off.unwrap_or_else(|| Off::attempt("the update helper or the server ended in the handover, and the version before serves"));
    // ⚠ A supervisor of the version before that has started no API yet starts its own: after a power cut the database may open
    // for longer than is waited here, and a stop would begin that again (FR-20.140).
    let its_own = serves == Who::NoneYet && world.says()["homeVersion"] == attempt.from.as_str();
    if !its_own && !matches!(serves, Who::Version(_)) {
        return back_to_the_one_before(root, marked, &attempt, &Off { why: format!("{} (the supervisor does not say which version serves)", off.why), ..off }, (served, world.running()), world);
    }
    not_made(root, marked, version, &off, served, world).map(|_| ())
}

fn point(root: &Root, version: &str, world: &dyn World) -> bool {
    point_for_a_minute(root, version, world).is_ok()
}

fn point_for_a_minute(root: &Root, version: &str, world: &dyn World) -> Result<()> {
    let data = data_dir()?;
    let mut said = Ok(());
    for n in 0..POINTS {
        if n > 0 {
            world.pause(POINTS_EVERY);
        }
        said = world.point_service(root, version, &data, false);
        match &said {
            Ok(()) => break,
            Err(e) => tracing::warn!(version, error = %format!("{e:#}"), "the service could not be pointed at the version that serves"),
        }
    }
    said
}

/// FR-20.140: the handover in reverse, from `left`, whose API serves, to the version the state names, which it already names.
/// `Err`: it was not made, why, and what was at work. Else `to` serves, and what became of the service's pointer.
///
/// - Only while the supervisor that runs is `to`'s own, so nothing of `left` stays: after the restart that follows, the
///   way back is the one of a restart (the page's "What back costs").
/// - What is at work holds a try, and there is another every 10 s for 60 s. Any other failure ends them: a version that
///   failed must not stay.
/// - ⚠ Who serves decides, as in [`settle_the_mark`].
pub(super) fn back(root: &Root, to: &str, left: &str, world: &dyn World) -> std::result::Result<Result<()>, Off> {
    let says = world.says();
    if says["homeVersion"] != to || says["apiVersion"] != left {
        // The server started again since the mark: a run before may have told `to` to serve.
        return Err(Off { may_have_served: true, ..Off::attempt(format!("the server that runs is not {to}'s own, with {left}'s API")) });
    }
    let (mut last, mut served) = (Off::default(), false);
    for n in 0..BACKS {
        if n > 0 {
            world.pause(BACK_EVERY);
        }
        let off = match world.stand_by(to) {
            Err(off) => off,
            Ok(()) => {
                let off = world.hand_over_api().and_then(|a| a.err());
                // Only the supervisor's own word that it was not told to serve says that it never did, as in `settle_the_mark`.
                // ⚠ Not named, here and there: `to` told to serve that answers that it could not, or whose answer is lost while it
                // lives (`handover.rs#serve`, no `kind`). It is ended in seconds, and a step marked as one that may run beside the
                // version before is not applied again to what it wrote in them. No step is marked yet; the first needs that word.
                served |= off.as_ref().is_none_or(|off| off.failed_to_serve);
                if judge(world, 0) == Who::Version(to.into()) {
                    tracing::warn!(version = to, left, "handed back to the version before: nothing was stopped");
                    return Ok(point_for_a_minute(root, to, world));
                }
                let off = off.unwrap_or_else(|| Off::attempt("the supervisor gave no answer, and the version left serves"));
                Off { proven: !off.failed_to_serve, ..off }
            }
        };
        tracing::warn!(version = to, left, why = %off.why, "not handed back to the version before");
        let ends = off.held.is_empty() || STOP.load(Ordering::SeqCst);
        last = Off { may_have_served: served, ..off };
        if ends {
            break;
        }
    }
    Err(last)
}

/// FR-20.140 (row 56): the way back a person asked inside the watch of a handover, made by the handover in reverse, or taken
/// back with nothing stopped: a restart, and its gap, are the person's to say yes to. `true`: made.
/// ⚠ Who serves first: a run may have ended between the handover and this record of it.
pub(super) fn asked_back(root: &Root, state: &UpdateState, mark: &install::GoingBack, world: &dyn World) -> Result<bool> {
    let made = if judge(world, 0) == Who::Version(mark.to.clone()) { Ok(point_for_a_minute(root, &mark.to, world)) } else { back(root, &mark.to, &mark.left, world) };
    match made {
        Ok(pointed) => {
            state.back_by_handover_made(mark).save(root)?;
            tracing::warn!(left = %mark.left, to = %mark.to, by = %mark.by, reason = %mark.reason, "the way back a person asked is made by a handover: nothing was stopped");
            handed_back(root, &mark.left, pointed, world)?;
            Ok(true)
        }
        Err(off) => {
            tracing::warn!(left = %mark.left, to = %mark.to, by = %mark.by, why = %off.why, "the way back a person asked was not made by a handover: the version serves on, and is watched as before");
            let not = install::BackNotMade { why: off.why, held: off.held, proven: off.proven, ..Default::default() };
            state.back_by_handover_not_made(mark, not, off.may_have_served).save(root)?;
            Ok(false)
        }
    }
}

/// The supervisor that runs and its API are both `version`'s.
pub(super) fn runs_whole(says: &serde_json::Value, version: &str) -> bool {
    says["homeVersion"] == version && says["apiVersion"] == version
}

/// What the service runs and names after [`back`], recorded: a pointer that did not move is moved by a later run.
pub(super) fn handed_back(root: &Root, left: &str, pointed: Result<()>, world: &dyn World) -> Result<Ensured> {
    let after = After { ran: Some(UpdateState::load(root)?.current), pointing: Some(pointed.map_err(|e| format!("{e:#}"))), ..After::default() };
    tracing::info!(left, "the version before serves again");
    ensure_serving(root, world, &after, &install::now_secs)
}

/// The version before: by the handover in reverse, else by a stop and a start. Its mark first, so a run that ends here is
/// followed by `reconcile`.
/// `served`: see [`called_off`]. `stop`: something runs. A service that does not run is left to whoever starts it.
fn back_to_the_one_before(root: &Root, marked: &UpdateState, attempt: &Attempt, off: &Off, (served, stop): (bool, bool), world: &dyn World) -> Result<()> {
    let data = data_dir()?;
    called_off(marked, &attempt.version, off, world.says()["updateWindow"].as_str(), served).save(root)?;
    if let Some(pointed) = stop.then(|| back(root, &attempt.from, &attempt.version, world)).and_then(|made| made.ok()) {
        handed_back(root, &attempt.version, pointed, world)?;
    } else if stop {
        world.quiet();
        let stopped = stop_for_switch(root, world);
        // ⚠ Pointed whatever the stop came to: a pointing that failed half-way may name the new version.
        let pointed = point_twice(root, world, &attempt.from, &data);
        let after = After { stopped: stopped.is_ok(), ran: Some(attempt.version.clone()), pointing: Some(pointed.map_err(|e| format!("{e:#}"))), restart_other: true, ..After::default() };
        ensure_serving(root, world, &after, &install::now_secs)?;
    } else {
        point_twice(root, world, &attempt.from, &data)?;
    }
    anyhow::bail!("not switched to: {} {}{}", attempt.version, install::NOT_HANDED_OVER, off.why)
}
