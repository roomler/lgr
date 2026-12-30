//! FR-20.146 (B54): the restart that follows a handover, made. The version the update state names serves already, under the
//! supervisor of another ([`crate::restart_that_follows::owed`]); the service's start runs the whole of it, and is watched as any
//! switch's is. The version is confirmed only then (`Watch::step`).
//!
//! ⚠ What runs is healthy. It is stopped only at the restart's gate, after a backup, with the state as it was, under a
//! supervisor that has not failed the version, and with the service naming the version that serves: else the start would
//! bring the version before back.

use super::*;
use crate::restart_that_follows::{owed, Owed, NO_BACKUP, OWN};

/// How long a supervisor that goes on serving after the restart was asked is waited for: systemd's `--no-block` answers before
/// the stop. A stop at work is waited for as long as one may take ([`LONGEST_STOP_SECS`]).
const COMES: u64 = 60;
/// A try that failed is not made again sooner. The supervisor wakes for it an hour apart, but a run may come of something else
/// (a day to count, a mark), and each try is a backup.
const FAILED_FOR: i64 = 30 * 60;

/// What the server that runs owes, by its own status; and whether it may be made now: it served its clean minutes, and its
/// supervisor has not failed it since.
fn owes(state: &UpdateState, says: &serde_json::Value) -> Option<(Owed, bool)> {
    let owed = owed(Some(state), says["homeVersion"].as_str()?, says["apiVersion"].as_str()?)?;
    let clean = health_from(says).and_then(|h| h.api).and_then(|a| a.judged) == Some(Judged::Clean);
    Some((owed, clean))
}

/// The restart, for the state `decided` whose lock is given. `true`: the run looks again, whatever it came to; `false`: nothing
/// was done, and the supervisor wakes a later run. Once a run (`tried`).
///
/// As in [`restart_lost`]: the lock is let go for the backup, and a start of the service meanwhile, a power cut's too, is that
/// restart: the next look watches it.
pub(super) fn restart(root: &Root, version: &str, decided: &UpdateState, lock: Lock, tried: &mut bool, world: &dyn World) -> Result<bool> {
    if *tried || !owes(decided, &world.says()).is_some_and(|(o, clean)| clean && o.serves == version) {
        return Ok(false);
    }
    if let Err(reason) = world.gate() {
        tracing::info!(version, %reason, "the restart that follows the handover waits: it is made at the next open gate, or by a restart of the service");
        return Ok(false);
    }
    if install::LastAttempt::load(root).is_some_and(|a| a.version == version && a.error.is_some() && (0..FAILED_FOR).contains(&(install::now_secs() - a.at))) {
        tracing::info!(version, "the restart that follows the handover was tried within the last half hour, and was not made: it waits for a later run");
        return Ok(false);
    }
    let not_made = |why: String| {
        tracing::warn!(version, %why, "the restart that follows the handover was not made: the version serves on, and it is tried again later");
        recorded(root, install::LastAttempt::failed(version, &why));
    };
    let named = || world.service_version(root).as_deref() == Some(version);
    if !named() {
        not_made("the service does not name the version that serves".into());
        return Ok(false);
    }
    *tried = true;
    drop(lock);
    let backed_up = world.backup();
    let Some(lock) = Lock::take_within(root, AFTER_THE_BACKUP)? else {
        tracing::info!(version, "another install has held the update lock since the backup: no restart now");
        return Ok(false);
    };
    if UpdateState::load(root)? != *decided {
        tracing::info!(version, "the update state changed while the backup was taken: no restart here, and what it says is watched");
        return Ok(true);
    }
    if let Err(e) = backed_up {
        // `backup_now` says it so itself.
        let why = format!("{e:#}");
        not_made(format!("{NO_BACKUP}{}", why.strip_prefix(NO_BACKUP).unwrap_or(&why)));
        return Ok(true);
    }
    // Once more: a till may have opened, or taken its turn, during the backup.
    if let Err(reason) = world.gate() {
        tracing::info!(version, %reason, "the gate closed during the backup: the restart that follows waits for the next open one");
        return Ok(true);
    }
    // And the version may have failed under its supervisor, or the service started: watched next, each as it is.
    if !owes(decided, &world.says()).is_some_and(|(_, clean)| clean) {
        return Ok(true);
    }
    if !named() {
        not_made("the service does not name the version that serves".into());
        return Ok(true);
    }
    tracing::warn!(version, "restarting the service: the whole of the version handed over to runs from here, and is watched");
    if let Err(e) = super::restart(root, world) {
        not_made(format!("the restart was refused: {e:#}"));
        // Windows stops first. ⚠ Not `ensure_serving` while it runs: the version that serves is the state's, so it owes nothing.
        // ⚠ Nor where nobody can say: the next turn looks for longer before it asks again.
        if world.look() == Look::Down {
            ensure_serving(root, world, &After { stopped: true, ran: Some(version.into()), ..After::default() }, &install::now_secs)?;
        }
        return Ok(true);
    }
    drop(lock);
    if came(world) {
        recorded(root, install::LastAttempt::ok(version));
    } else {
        not_made("the restart was asked for and did not come".into());
    }
    Ok(true)
}

/// Waits until the supervisor before no longer answers with the API it was handed. Watched sooner, it would say that all is well.
fn came(world: &dyn World) -> bool {
    let (mut serves, mut waited) = (0, 0);
    while serves < COMES && waited < LONGEST_STOP_SECS && !STOP.load(Ordering::SeqCst) {
        let says = world.says();
        if crate::serving::handed_over_to(&says).is_none() {
            return true;
        }
        serves += u64::from(says["api"]["ok"] == true);
        waited += 1;
        world.pause(Duration::from_secs(1));
    }
    STOP.load(Ordering::SeqCst)
}

/// Said by the supervisor's status while it waits. Lost, it changes nothing.
fn recorded(root: &Root, attempt: install::LastAttempt) {
    if let Err(e) = attempt.save(root) {
        tracing::warn!(error = %format!("{e:#}"), "what became of the restart that follows could not be recorded");
    }
}

/// Row 72: after a way back by the handover in reverse under the supervisor of the version left, that supervisor's own way back
/// is written down at first sight, before it is made, so that any start from here on is watched as a way back a person asked
/// is, and returned from once. `true`: written.
///
/// ⚠ No way back leaves this state yet (`by_handover.rs#back` is made under the supervisor of the version gone back to alone).
pub(super) fn mark_own_way_back(root: &Root, state: &UpdateState, world: &dyn World) -> Result<bool> {
    if state.attempting.is_some() || state.going_back.is_some() || state.current.is_empty() {
        return Ok(false);
    }
    let Some((o, _)) = owes(state, &world.says()).filter(|(o, _)| o.way_back) else { return Ok(false) };
    tracing::warn!(left = %o.home, to = %o.serves, "the version gone back to serves under the supervisor of the version left: its restart is owed, and marked");
    let reason = "its API was gone back from by a handover, and its supervisor follows".into();
    state.going_back_marked(install::GoingBack { left: o.home, to: o.serves, at: install::now_secs(), by: OWN.into(), reason, ..Default::default() }).save(root)?;
    Ok(true)
}

/// And made, once its supervisor says the version ran clean. ⚠ A person's mark never is: nothing is [`owed`] beside it.
pub(super) fn own_way_back_made(root: &Root, mark: &install::GoingBack, tried: &mut bool, world: &dyn World) -> Result<bool> {
    let lock = Lock::take(root, Duration::from_secs(300))?;
    let state = UpdateState::load(root)?;
    if state.going_back.as_ref() != Some(mark) {
        return Ok(false);
    }
    restart(root, &mark.to, &state, lock, tried, world)
}

/// `update status`'s line while it is owed.
pub(super) fn line(state: &UpdateState, says: &serde_json::Value) -> Option<String> {
    let (o, _) = owes(state, says)?;
    Some(format!("a restart of the server, at a quiet moment: {} serves under the supervisor of {} (`lgr-server status` says what it waits for)", o.serves, o.home))
}
