//! FR-20.127 (B52): each process of the API has a name of its own, drawn as it is started, and the supervisor tells every
//! API it starts, or tells to serve, the names of those it KNOWS are gone. An API that is ended hard keeps its scheduler
//! leases until they lapse, 18 hours for the longest; one told that their holder is gone takes them over at once
//! (`packages/services/src/scheduler/dead-holders.ts`).
//!
//! ⚠ A name and never a process number: the system gives a number again. ⚠ Known to be gone means that this supervisor
//! read its exit ([`Named`] is dropped with it read), and nothing less: a process let go before is not said, nor is one of
//! a supervisor before this one. Its leases lapse as ever.

use std::collections::VecDeque;
use std::sync::Mutex;

/// The API's own name. Said empty in a spec whose process is to have one ([`Named::of`]).
pub const INSTANCE_ENV: &str = "LGR_API_INSTANCE";
/// Those known to be gone at its start, by commas.
pub const GONE_ENV: &str = "LGR_API_GONE";
/// Each API takes over from those before it as it starts, so only the last few can still hold a lease.
const KEPT: usize = 16;

/// The process's own, as the API's watch is: a start in place keeps it.
static GONE: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());

/// The names of the APIs known to be gone, the last ones, by commas: 32 hexadecimal digits each.
pub fn gone() -> String {
    let gone = GONE.lock().unwrap_or_else(|p| p.into_inner());
    gone.iter().map(String::as_str).collect::<Vec<_>>().join(",")
}

/// The name of one process.
pub struct Named(String);

impl Named {
    /// One for a process whose spec asks for it.
    pub fn of(env: &std::collections::BTreeMap<String, String>) -> Option<Self> {
        use rand::RngCore;
        env.contains_key(INSTANCE_ENV).then(|| {
            let mut b = [0u8; 16];
            rand::thread_rng().fill_bytes(&mut b);
            Self(b.iter().map(|b| format!("{b:02x}")).collect())
        })
    }

    #[cfg(test)]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn env(&self) -> [(&'static str, String); 2] {
        [(INSTANCE_ENV, self.0.clone()), (GONE_ENV, gone())]
    }

    /// Its process has ended, and its exit was read.
    pub fn is_gone(&self) {
        let mut gone = GONE.lock().unwrap_or_else(|p| p.into_inner());
        gone.push_back(self.0.clone());
        while gone.len() > KEPT {
            gone.pop_front();
        }
    }
}
