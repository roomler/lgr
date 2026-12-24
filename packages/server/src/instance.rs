//! FR-20.127 (B52): each process of the API has a name of its own, drawn as it is started, and the supervisor tells every
//! API it starts, or tells to serve, the names of those it KNOWS are gone. An API that is ended hard keeps its scheduler
//! leases until they lapse, 18 hours for the longest; one told that their holder is gone takes them over at once
//! (`packages/services/src/scheduler/dead-holders.ts`).
//!
//! ⚠ A name and never a process number: the system gives a number again. ⚠ Known to be gone means that this supervisor
//! read its exit ([`Named`] is dropped with it read), and nothing less: a process let go before is not said. Its leases
//! lapse as ever.
//!
//! **After a power cut, or the supervisor's own end** ([`known_from`]), nobody read the exit of the API that ran. It is gone
//! all the same once this supervisor's own `mongod` answers: that one was started on a port nobody held, so the `mongod`
//! before it had ended, and with it every connection and every operation of an API of before. So the names are kept in a
//! file. ⚠ Never with a database that is not the supervisor's own: it outlives them all.
//!
//! ⚠ Nor is one that ended by itself soon after its start ([`SOON`]). A job that ends its own API runs at the first tick of
//! the next one that gets its lease: taken over each time, that shop has no API but for seconds. Held by the dead one's
//! lease the job waits, and the shop sells. So the file has the name of an API that runs only once it has run for that long,
//! since a job may take the whole machine down.

use std::path::{Path, PathBuf};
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
static NAMES: Mutex<Names> = Mutex::new(Names { gone: vec![], runs_long: vec![], file: None });

struct Names {
    gone: Vec<String>,
    /// Those that run, and have for [`SOON`]: gone as well, once this supervisor and its database are.
    runs_long: Vec<String>,
    file: Option<PathBuf>,
}

impl Names {
    fn known_from(&mut self, file: PathBuf) {
        let text = std::fs::read_to_string(&file).unwrap_or_default();
        for name in text.split_whitespace().filter(|n| n.len() == 32 && n.bytes().all(|b| b.is_ascii_hexdigit())) {
            // Not one of this supervisor's own that runs, when it starts again in place.
            if !self.runs_long.iter().any(|n| n == name) {
                self.is_gone(name);
            }
        }
        self.file = Some(file);
    }

    fn is_gone(&mut self, name: &str) {
        self.runs_long.retain(|n| n != name);
        self.gone.retain(|n| n != name);
        self.gone.push(name.to_string());
        self.gone.drain(..self.gone.len().saturating_sub(KEPT));
        self.write();
    }

    fn runs_long(&mut self, name: &str) {
        self.runs_long.push(name.to_string());
        self.write();
    }

    /// One that ended and is not said to be gone.
    fn is_not_said(&mut self, name: &str) {
        if self.runs_long.iter().any(|n| n == name) {
            self.runs_long.retain(|n| n != name);
            self.write();
        }
    }

    fn write(&self) {
        let Some(file) = &self.file else { return };
        let all: Vec<_> = self.gone.iter().chain(&self.runs_long).map(String::as_str).collect();
        if let Err(e) = crate::config::write_durable(file, all.join("\n").as_bytes(), 0o644) {
            tracing::warn!(error = %format!("{e:#}"), "the names of the APIs could not be kept: after a power cut their leases lapse by themselves");
        }
    }
}

fn names() -> std::sync::MutexGuard<'static, Names> {
    NAMES.lock().unwrap_or_else(|p| p.into_inner())
}

/// The names of the APIs known to be gone, the last ones, by commas: 32 hexadecimal digits each.
pub fn gone() -> String {
    names().gone.join(",")
}

/// The APIs of the supervisors before this one are gone too, and from now on the names are kept for the next. ⚠ Only once
/// this supervisor's own `mongod` answers, and before its API is started.
pub fn known_from(data: &Path) {
    names().known_from(data.join("state").join("apis"));
}

/// The name of one process.
pub struct Named {
    name: String,
    since: Instant,
    soon: Duration,
    /// Says that it has run for that long.
    long: tokio::task::JoinHandle<()>,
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
        env.contains_key(INSTANCE_ENV).then(|| Self::drawn(soon()))
    }

    fn drawn(soon: Duration) -> Self {
        use rand::RngCore;
        let mut b = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut b);
        let name: String = b.iter().map(|b| format!("{b:02x}")).collect();
        let said = name.clone();
        let long = tokio::spawn(async move {
            tokio::time::sleep(soon).await;
            names().runs_long(&said);
        });
        Self { name, since: Instant::now(), soon, long }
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
        names().is_gone(&self.name);
    }
}

impl Drop for Named {
    fn drop(&mut self) {
        self.long.abort();
        // Let go with its exit unread, or not named: it may run on.
        names().is_not_said(&self.name);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn none() -> Names {
        Names { gone: vec![], runs_long: vec![], file: None }
    }
    const N: [&str; 4] = ["11111111111111111111111111111111", "22222222222222222222222222222222", "33333333333333333333333333333333", "44444444444444444444444444444444"];

    /// Ruling 27: what the supervisor after a power cut knows: who ran long, and who was gone before it.
    #[test]
    fn the_next_supervisor_knows_who_ran_long_and_who_was_gone() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("apis");
        let mut before = none();
        before.known_from(file.clone());
        assert!(before.gone.is_empty(), "none is kept yet");
        // Each is written as it is said: the power may go right after it.
        let kept = || std::fs::read_to_string(&file).unwrap();
        before.is_gone(N[0]);
        assert_eq!(kept(), N[0]);
        before.runs_long(N[1]);
        assert_eq!(kept(), format!("{}\n{}", N[0], N[1]));
        // One that ran long and was let go with nothing known of its end: never said.
        before.runs_long(N[2]);
        before.is_not_said(N[2]);
        let mut next = none();
        next.known_from(file.clone());
        assert_eq!(next.gone, [N[0], N[1]]);
        next.runs_long(N[3]);
        // In place again: its own that runs is not gone.
        next.known_from(file.clone());
        assert_eq!((next.gone.clone(), next.runs_long.clone()), (vec![N[0].to_string(), N[1].into()], vec![N[3].to_string()]));
        // And nothing that is no name is said to an API.
        std::fs::write(&file, format!("{} x,y\n{}\0\n{}\n{}", N[0], N[1], "x".repeat(32), &N[2][..25])).unwrap();
        let mut torn = none();
        torn.known_from(file);
        assert_eq!(torn.gone, [N[0]]);
        // One that ran long and ended is gone, and runs no more.
        torn.runs_long(N[3]);
        torn.is_gone(N[3]);
        assert_eq!((torn.gone.last().map(String::as_str), torn.runs_long.len()), (Some(N[3]), 0));
    }

    /// The guard of a crash loop, for a job that takes the machine down: only one that has run for that long is kept.
    #[tokio::test]
    async fn one_that_runs_is_kept_for_the_next_only_once_it_has_run_long() {
        let kept = |n: &Named| names().runs_long.contains(&n.name);
        let (young, old) = (Named::drawn(SOON), Named::drawn(Duration::from_millis(1)));
        for _ in 0..200 {
            if kept(&old) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!((kept(&young), kept(&old)), (false, true));
        let name = old.name.clone();
        drop(old);
        assert!(!names().runs_long.contains(&name), "let go with its exit unread");
    }

    #[test]
    fn only_the_last_are_kept() {
        let mut names = none();
        for i in 0..40 {
            names.is_gone(&format!("{i:032}"));
        }
        assert_eq!((names.gone.len(), names.gone[0].as_str()), (KEPT, format!("{:032}", 24).as_str()));
    }
}
