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

impl PageAsk {
    /// None when nothing is asked, or what is said is no ask: a name nobody would give one is never kept in the update state.
    pub fn of(api: &serde_json::Value) -> Option<PageAsk> {
        let a = &api["wayBackAsk"];
        let ask = a["ask"].as_str().filter(|n| (8..=64).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))?;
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
    if crate::updates::till_turn_from(&says["api"]).is_some_and(|t| t.holds()) {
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
