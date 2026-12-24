//! FR-20.127 (B52): each process of the API has a name of its own, drawn as it is started, and the supervisor tells every
//! API it starts, or tells to serve, the names of those it KNOWS are gone. An API that is ended hard keeps its scheduler
//! leases until they lapse, 18 hours for the longest; one told that their holder is gone takes them over at once
//! (`packages/services/src/scheduler/dead-holders.ts`).
//!
//! ⚠ A name and never a process number: the system gives a number again. ⚠ Known to be gone means that this supervisor
//! read its exit ([`Named`] is dropped with it read), and nothing less: a process let go before is not said, nor is one of
//! a supervisor before this one. Its leases lapse as ever.
//!
//! ⚠ Nor is one that ended by itself soon after its start ([`SOON`]). A job that ends its own API runs at the first tick of
//! the next one that gets its lease: taken over each time, that shop has no API but for seconds. Held by the dead one's
//! lease the job waits, and the shop sells.

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The API's own name. Said empty in a spec whose process is to have one ([`Named::of`]).
pub const INSTANCE_ENV: &str = "LGR_API_INSTANCE";
/// Those known to be gone at its start, by commas.
pub const GONE_ENV: &str = "LGR_API_GONE";
/// Each API takes over from those before it as it starts, so only the last few can still hold a lease.
const KEPT: usize = 16;

/// Within this of its start an API that ends by itself is not said to be gone.
const SOON: Duration = Duration::from_secs(600);

/// The process's own, as the API's watch is: a start in place keeps it.
static GONE: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());

/// The names of the APIs known to be gone, the last ones, by commas: 32 hexadecimal digits each.
pub fn gone() -> String {
    let gone = GONE.lock().unwrap_or_else(|p| p.into_inner());
    gone.iter().map(String::as_str).collect::<Vec<_>>().join(",")
}

/// The name of one process.
pub struct Named {
    name: String,
    since: Instant,
    soon: Duration,
}

/// [`SOON`]; for the tests with two real APIs, which cannot wait for it, what they say.
fn soon() -> Duration {
    #[cfg(feature = "two-real")]
    if let Some(ms) = std::env::var("LGR_TWO_REAL_SOON_MS").ok().and_then(|v| v.parse().ok()) {
        return Duration::from_millis(ms);
    }
    SOON
}

impl Named {
    /// One for a process whose spec asks for it.
    pub fn of(env: &std::collections::BTreeMap<String, String>) -> Option<Self> {
        use rand::RngCore;
        env.contains_key(INSTANCE_ENV).then(|| {
            let mut b = [0u8; 16];
            rand::thread_rng().fill_bytes(&mut b);
            Self { name: b.iter().map(|b| format!("{b:02x}")).collect(), since: Instant::now(), soon: soon() }
        })
    }

    #[cfg(test)]
    pub fn as_str(&self) -> &str {
        &self.name
    }

    /// As one that has run past [`SOON`].
    #[cfg(test)]
    pub fn ran_long(&mut self) {
        self.soon = Duration::ZERO;
    }

    pub fn env(&self) -> [(&'static str, String); 2] {
        [(INSTANCE_ENV, self.name.clone()), (GONE_ENV, gone())]
    }

    /// Its process has ended, and its exit was read; `by_itself`, or because the supervisor ended it.
    pub fn is_gone(&self, by_itself: bool) {
        let ran = self.since.elapsed();
        if by_itself && ran < self.soon {
            tracing::warn!(?ran, "the API ended by itself soon after its start: the jobs it held wait until their leases lapse");
            return;
        }
        let mut gone = GONE.lock().unwrap_or_else(|p| p.into_inner());
        gone.push_back(self.name.clone());
        while gone.len() > KEPT {
            gone.pop_front();
        }
    }
}
