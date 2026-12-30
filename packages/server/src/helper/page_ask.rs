//! FR-20.152 (B48): a way back asked on the server's status page. The API says the ask in its status until the helper has taken
//! it (`wayBackAsk`); the supervisor wakes a run for it (`way_back_page.rs#wake_due`), and the run marks it here, by the same
//! judgement, waits and mark as `lgr-server update back` ([`super::back_with`]). The turn that follows makes the mark true, as it
//! does any other person's.
//!
//! ⚠ The service's own account writes that status, so it is not believed: no version is taken from it but to compare, and what
//! it can bring about is the one way back a person at the server could ask for.

use super::*;

/// What the page asked, as the API says it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageAsk {
    /// Its name, by which a copy of it is known (row 91).
    pub ask: String,
    /// The version it goes back from.
    pub from: String,
    pub by: String,
    pub reason: String,
}

/// Words of a person, for the update state and the log: one line, and not a long one.
fn line(v: &serde_json::Value, most: usize) -> String {
    let one: String = v.as_str().unwrap_or_default().chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    one.trim().chars().take(most).collect()
}

/// A name an ask can have.
pub fn named(ask: &str) -> bool {
    (8..=64).contains(&ask.len()) && ask.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Whether the ask still stands, asked of the API right before the mark, and taken up there with the answer: from then on no
/// person takes it back. `None`: no answer.
pub(super) fn take_up_at(endpoint: &str, ask: &str) -> Option<bool> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().ok()?;
    let request = crate::ipc::Request::TakeUpWayBack { ask: ask.into() };
    let answer = rt.block_on(async { tokio::time::timeout(IN_FLIGHT_ASK, crate::ipc::request(endpoint, &request)).await }).ok()?.ok()?;
    answer.status.filter(|_| answer.ok)?["stands"].as_bool()
}

/// ⚠ Under the update lock, as the last thing before the mark is saved: what this run read of the ask may be a minute old, and
/// the wait for a receipt is as long. False: it was taken back, or its hour is over, and nothing is marked. A command's is
/// nobody's to take back. No answer is of the moment: nothing is marked, and the ask is tried again while it stands. A till that
/// took its turn since then is too, and is asked about first: an ask that waits for it can still be taken back.
pub(super) fn stands(world: &dyn World, ask: Option<&str>) -> Result<bool> {
    let Some(ask) = ask else { return Ok(true) };
    if a_till_is_in_its_turn(&world.says()["api"]) {
        tracing::info!(%ask, "a till took its turn while the way back asked on the server's page waited: nothing is marked, and it is tried again");
        return Ok(false);
    }
    let stands = world.take_up(ask).context("not gone back: the API does not say whether the ask still stands")?;
    if !stands {
        tracing::warn!(%ask, "the way back asked on the server's page was taken back or has ended since this run read it: nothing is marked");
    }
    Ok(stands)
}

fn a_till_is_in_its_turn(api: &serde_json::Value) -> bool {
    crate::updates::till_turn_from(api).is_some_and(|t| t.holds())
}

impl PageAsk {
    /// None when nothing is asked, or what is said is no ask: a name nobody would give one is never kept in the update state.
    pub fn of(api: &serde_json::Value) -> Option<PageAsk> {
        let a = &api["wayBackAsk"];
        let ask = a["ask"].as_str().filter(|n| named(n))?;
        let from = a["from"].as_str().filter(|v| crate::version::parse(v).is_some())?;
        Some(PageAsk { ask: ask.into(), from: from.into(), by: line(&a["by"], 80), reason: line(&a["reason"], 200) })
    }
}

/// The ask that stands, taken before a turn of a run. True when one stands still: something of the moment holds it, and the
/// supervisor wakes a run for it again.
pub(super) fn take(root: &Root, world: &dyn World) -> bool {
    let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return false };
    let mut wait = || wait_for_quiet(&mut || ask_in_flight(&rt), &mut Wall(Instant::now()), PERSON_WAITS, &|| STOP.load(Ordering::SeqCst));
    take_with(root, world, &mut wait, install::now_secs()).unwrap_or_else(|e| {
        tracing::warn!(error = %format!("{e:#}"), "the way back asked on the server's page could not be taken now: it stands, and is tried again");
        true
    })
}

pub(super) fn take_with(root: &Root, world: &dyn World, wait: &mut dyn FnMut() -> Quiet, now: i64) -> Result<bool> {
    // No update state: nothing says what there is to go back to, and the page says that itself.
    let Ok(state) = UpdateState::load(root) else { return Ok(false) };
    let says = world.says();
    let Some(asked) = PageAsk::of(&says["api"]) else { return Ok(false) };
    // ⚠ A copy first, whatever else stands: it is acknowledged by the names the state keeps, and nothing is written.
    if state.asks_taken.contains(&asked.ask) {
        return Ok(false);
    }
    // A switch marked and not judged: this run watches it, or settles its mark. Whichever version runs after it, the ask is then
    // of that one, or of one that is gone.
    if state.attempting.is_some() && state.watched_after_a_handover().is_none() {
        return Ok(true);
    }
    if let Err(why) = state.ask_verdict(&asked.ask, &asked.from) {
        return refuse(root, &asked, now, &why);
    }
    // A till that began its install since the page was asked: its check would meet a server that is away.
    if a_till_is_in_its_turn(&says["api"]) {
        return Ok(true);
    }
    // The page's yes was to the way back it described. ⚠ There is no one to ask the second question, whether to go on over an API
    // that gives no answer: nothing is done, and the ask stands for when it does.
    let mut questions = 0;
    let mut yes = |_: &str| {
        questions += 1;
        questions == 1
    };
    let by = format!("page:{}", asked.by);
    let made = back_with(root, world, BackAsked { by: &by, reason: &asked.reason, now, yes: &mut yes, wait, patience: SETTLE_PATIENCE, restarts: true, ask: Some(&asked.ask) });
    match made {
        Ok(Some(_)) => Ok(false),
        Ok(None) => Ok(true),
        Err(e) => match e.downcast_ref::<install::NotGoneBack>() {
            Some(why) => refuse(root, &asked, now, &install::NotGoneBack::new(why.code, format!("{e:#}"))),
            None => Err(e),
        },
    }
}

/// Acknowledged with why, and nothing else changed.
fn refuse(root: &Root, asked: &PageAsk, now: i64, why: &install::NotGoneBack) -> Result<bool> {
    let _lock = Lock::take_within(root, SETTLE_PATIENCE)?.context("another update is in progress")?;
    tracing::warn!(ask = %asked.ask, from = %asked.from, by = %asked.by, code = why.code, why = %why.said, "the way back asked on the server's page is not made");
    UpdateState::load(root)?.ask_refused(&asked.ask, now, why).save(root)?;
    Ok(false)
}
