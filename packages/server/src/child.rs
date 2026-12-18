//! Starting a child the supervisor can always take down whole (FR-20 plan step P1-1).
//!
//! The API spawns Chrome for every PDF, and Chrome spawns its helpers. Killing only the process we
//! started would orphan them (2026-10-23: 54 zombies in the pod after nine renders). So a child runs
//! in its own group, and stopping it stops the group:
//! - Windows: a Job Object with KILL_ON_JOB_CLOSE. Closing the job, or the supervisor dying, ends
//!   every process in it; a graceful stop sends CTRL_BREAK to the child's console process group first.
//!   ⚠ A service has no console, so under the SCM the event cannot be sent at all, and the stop
//!   is the job, at once (waiting out a grace for a signal that never left only delayed it by
//!   15 s). The graceful path there is the API's own control socket (plan step P1-3).
//!   ⚠ The child is assigned to its job right after it starts: a process it
//!   spawned in that instant would escape, which the API (Chrome starts only for a PDF) never does.
//! - Unix: its own process group (`setsid`). A graceful stop is SIGTERM to the group, then SIGKILL.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;
use tokio::process::{Child, Command};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildSpec {
    /// `api`, later `mongod`: what the status and `restart` call it.
    pub name: String,
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    /// The whole environment: nothing is inherited from the supervisor's own.
    pub env: BTreeMap<String, String>,
    /// Where its stdout and stderr go, appended. A service has no console: without this a child's
    /// own account of why it died would be lost.
    pub log: Option<PathBuf>,
    /// How it is asked to stop before the grace period runs out and its group is killed.
    pub stop: Stop,
    /// How long it has to stop once asked. The API's covers its own wait for the requests in flight
    /// (`LGR_STOP_WAIT_MS`); its wait for a fiscal operation is its [`Stop::Control`]'s `fiscal_grace`.
    pub grace: Duration,
}

impl ChildSpec {
    /// B44: the longest grace any of its waits may get: the API's long grace while fiscal work is in
    /// flight ([`Stop::Control`]), else its grace. Its longest stop is [`longest_stop`] of this.
    pub fn longest_grace(&self) -> Duration {
        match &self.stop {
            Stop::Control { fiscal_grace, .. } => self.grace.max(*fiscal_grace),
            _ => self.grace,
        }
    }
}

/// How a child is asked to stop.
#[derive(Clone, PartialEq, Eq)]
pub enum Stop {
    /// SIGTERM to its group (Unix), CTRL_BREAK to its console group (Windows).
    Signal,
    /// mongod's own `shutdown` command, as its administrator: a clean stop on every OS, with no
    /// console needed (FR-20.23). A signal is the fallback.
    Mongo { port: u16, user: String, password: String },
    /// The API's control socket, `POST /stop` with the front secret (FR-20.23): it stops listening,
    /// lets a receipt in flight finish, disconnects the fiscal devices and exits 0. A signal is the
    /// fallback, and under the SCM the only other way, at once.
    ///
    /// B44: `fiscal_grace` is the long grace, kept only while the API's status says fiscal work is
    /// in flight ([`StopGrace`]): its own wait for a fiscal operation (`config::API_FISCAL_WAIT`)
    /// and 15 s.
    Control { socket: PathBuf, secret: String, fiscal_grace: Duration },
}

/// Never a password or a secret: a spec printed in a log or a failed assertion must not carry one.
impl std::fmt::Debug for Stop {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Stop::Signal => f.write_str("Signal"),
            Stop::Mongo { port, user, .. } => f.debug_struct("Mongo").field("port", port).field("user", user).finish_non_exhaustive(),
            Stop::Control { socket, fiscal_grace, .. } => f.debug_struct("Control").field("socket", socket).field("fiscal_grace", fiscal_grace).finish_non_exhaustive(),
        }
    }
}

/// A running child and what is needed to take it down whole.
pub struct Running {
    pub child: Child,
    #[cfg(windows)]
    job: job::Job,
}

/// How long a child's own stop command may take to be taken: the API's `POST /stop` on its control
/// socket, mongod's `shutdown` command. No answer within it, and the child is signalled.
pub const STOP_ASK: Duration = Duration::from_secs(5);

/// B44: the longest [`Running::stop`] of a child with this grace: the ask ([`STOP_ASK`]), the grace
/// after it, and the grace again after the signal (on Unix a SIGTERM; on Windows a CTRL_BREAK, which
/// under the SCM cannot be sent, and the child is ended at once). Given the child's longest grace
/// ([`ChildSpec::longest_grace`]) it bounds every stop. What the supervisor's pause of the API's
/// time not served (`supervisor.rs#ApiWatch::asked_to_stop`) and the update helper's
/// `LONGEST_STOP_SECS` are derived from: a stop that may take longer is one they would misjudge.
pub const fn longest_stop(grace: Duration) -> Duration {
    STOP_ASK.saturating_add(grace).saturating_add(grace)
}

/// B44: how often the supervisor asks the API's status while it waits for the API to stop.
const STOP_LOOK_EVERY: Duration = Duration::from_secs(1);

/// B44: how long one ask of the API's status may take while it stops. No answer within it is no
/// answer, read as nothing fiscal in flight.
const STOP_LOOK_TIMEOUT: Duration = Duration::from_secs(2);

/// B44: when one of the supervisor's waits for a stopping API ends, from the wait's start: today's
/// grace (`short`, `config::api_grace`: the API's `LGR_STOP_WAIT_MS` and 15 s), counted from the
/// wait's start or from the last answer of the API's status that said fiscal work was in flight,
/// whichever is later, and never past the long grace (`long`, the API's own wait for a fiscal
/// operation and 15 s). The long grace is so kept only while the status says fiscal work is in
/// flight: with none, or no answer (a stop that hangs, a socket the stop has closed), the wait is
/// today's grace, and the API keeps that grace after the last fiscal operation it saw for the
/// request that carried it and its own close (`graceful-stop.ts#waitForWork`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StopGrace {
    short: Duration,
    long: Duration,
    fiscal_seen: Option<Duration>,
}

impl StopGrace {
    pub fn new(short: Duration, long: Duration) -> Self {
        Self { short, long: long.max(short), fiscal_seen: None }
    }

    /// What an ask of the status `at` (since the wait's start) said: `Some(true)` fiscal work in
    /// flight, `Some(false)` none, `None` no answer.
    pub fn saw(&mut self, at: Duration, fiscal: Option<bool>) {
        if fiscal == Some(true) {
            self.fiscal_seen = Some(at);
        }
    }

    /// Since the wait's start, when it ends.
    pub fn deadline(&self) -> Duration {
        self.fiscal_seen.map_or(self.short, |at| at.saturating_add(self.short).max(self.short).min(self.long))
    }
}

/// Whether the API's status says fiscal work is in flight: its `fiscalInFlight`. `None` when it
/// gave no answer that says.
fn says_fiscal(answer: &anyhow::Result<(u16, String)>) -> Option<bool> {
    match answer {
        Ok((200, body)) => serde_json::from_str::<serde_json::Value>(body).ok()?["fiscalInFlight"].as_u64().map(|n| n > 0),
        _ => None,
    }
}

/// B44: wait for `exit` by [`StopGrace`]: `Some` of its output, `None` once the grace ran out.
/// With `ask` (the API's status, each [`STOP_LOOK_EVERY`]) the grace follows what it says; with
/// none it is `short`, as it always was.
pub(crate) async fn wait_graced<T, F, Fut>(exit: impl std::future::Future<Output = T>, short: Duration, long: Duration, mut ask: Option<F>) -> Option<T>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Option<bool>>,
{
    let start = tokio::time::Instant::now();
    let mut grace = StopGrace::new(short, long);
    tokio::pin!(exit);
    loop {
        let left = grace.deadline().saturating_sub(start.elapsed());
        if left.is_zero() {
            return None;
        }
        let nap = if ask.is_some() { left.min(STOP_LOOK_EVERY) } else { left };
        tokio::select! {
            out = &mut exit => return Some(out),
            _ = tokio::time::sleep(nap) => {}
        }
        if let Some(ask) = ask.as_mut() {
            let said = tokio::select! {
                out = &mut exit => return Some(out),
                said = ask() => said,
            };
            grace.saw(start.elapsed(), said);
        }
    }
}

/// A child's grace when nothing says otherwise: the tests' children. The real ones each carry
/// their own (`ChildSpec::grace`): the API's covers its wait for a receipt, mongod's its checkpoint.
#[cfg(test)]
pub const GRACE: Duration = Duration::from_secs(15);

pub fn spawn(spec: &ChildSpec) -> std::io::Result<Running> {
    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args)
        .current_dir(&spec.cwd)
        .env_clear()
        .envs(&spec.env)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    if let Some(path) = &spec.log {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let file = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
        cmd.stdout(file.try_clone()?).stderr(file);
    }
    #[cfg(windows)]
    {
        // Its own console process group, so CTRL_BREAK reaches it and not the supervisor.
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP);
    }
    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(|| {
            // Its own session and process group: `killpg` then reaches Chrome's helpers too.
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = cmd.spawn()?;
    #[cfg(windows)]
    {
        let job = job::Job::new()?;
        if let Some(pid) = child.id() {
            job.assign(pid)?;
        }
        Ok(Running { child, job })
    }
    #[cfg(unix)]
    Ok(Running { child })
}

impl Running {
    /// Ask the child's group to stop, wait up to `grace`, then kill it. Returns its exit code.
    pub async fn stop(mut self, how: &Stop, grace: Duration) -> Option<i32> {
        let Some(pid) = self.child.id() else {
            return self.child.wait().await.ok().and_then(|s| s.code());
        };
        if let Stop::Mongo { port, user, password } = how {
            let asked = tokio::time::timeout(STOP_ASK, crate::mongod::request_shutdown(*port, user, password)).await;
            if matches!(asked, Ok(Ok(()))) {
                if let Ok(Ok(status)) = tokio::time::timeout(grace, self.child.wait()).await {
                    self.kill_group(pid);
                    return status.code();
                }
            }
            tracing::warn!(?asked, "mongod did not stop on its shutdown command: signalling it");
        }
        if let Stop::Control { socket, secret, .. } = how {
            match crate::control::call(socket, secret, "POST", "/stop", STOP_ASK).await {
                Ok((202, _)) => {
                    if let Some(Ok(status)) = self.wait_for_exit(how, grace).await {
                        self.kill_group(pid);
                        return status.code();
                    }
                    tracing::warn!(?grace, "the API took the stop but did not exit within its grace: signalling it");
                }
                asked => tracing::warn!(?asked, "the API's control socket did not take the stop: signalling it"),
            }
        }
        #[cfg(unix)]
        unsafe {
            libc::killpg(pid as i32, libc::SIGTERM);
        }
        #[cfg(windows)]
        {
            use windows_sys::Win32::System::Console::{GenerateConsoleCtrlEvent, CTRL_BREAK_EVENT};
            // Without a console (under the SCM) the event cannot be sent at all, and waiting out the
            // grace for a signal that never left would only delay the stop by 15 s: end it now.
            if unsafe { GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, pid) } == 0 {
                self.kill_group(pid);
                return self.child.wait().await.ok().and_then(|s| s.code());
            }
        }
        match self.wait_for_exit(how, grace).await {
            Some(Ok(status)) => {
                self.kill_group(pid);
                status.code()
            }
            _ => {
                self.kill_group(pid);
                let _ = self.child.kill().await;
                self.child.wait().await.ok().and_then(|s| s.code())
            }
        }
    }

    /// B44: wait up to `grace` for the child to exit; for the API ([`Stop::Control`]) by
    /// [`StopGrace`], up to its `fiscal_grace` while its status says fiscal work is in flight.
    async fn wait_for_exit(&mut self, how: &Stop, grace: Duration) -> Option<std::io::Result<std::process::ExitStatus>> {
        match how {
            Stop::Control { socket, secret, fiscal_grace } => {
                let ask = || async move { says_fiscal(&crate::control::call(socket, secret, "GET", "/status", STOP_LOOK_TIMEOUT).await) };
                wait_graced(self.child.wait(), grace, *fiscal_grace, Some(ask)).await
            }
            _ => wait_graced(self.child.wait(), grace, grace, None::<fn() -> std::future::Ready<Option<bool>>>).await,
        }
    }

    /// Whatever is left of the group goes: helpers the child spawned and did not wait for.
    fn kill_group(&self, pid: u32) {
        #[cfg(unix)]
        unsafe {
            libc::killpg(pid as i32, libc::SIGKILL);
        }
        #[cfg(windows)]
        {
            let _ = pid;
            self.job.terminate();
        }
    }
}

#[cfg(windows)]
mod job {
    use std::io;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    /// A Job Object whose processes all die when it closes: with the child, or with the supervisor.
    pub struct Job(HANDLE);
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        pub fn new() -> io::Result<Self> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    let e = io::Error::last_os_error();
                    CloseHandle(handle);
                    return Err(e);
                }
                Ok(Job(handle))
            }
        }

        pub fn assign(&self, pid: u32) -> io::Result<()> {
            unsafe {
                let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if process.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let ok = AssignProcessToJobObject(self.0, process);
                CloseHandle(process);
                if ok == 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            }
        }

        pub fn terminate(&self) {
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::Instant;

    /// Today's grace for the API, its default wait and 15 s, and the long grace, its wait for a
    /// fiscal operation and 15 s.
    const SHORT: Duration = crate::config::api_grace(crate::config::API_STOP_WAIT);
    const LONG: Duration = crate::config::api_grace(crate::config::API_FISCAL_WAIT);
    const fn secs(s: u64) -> Duration {
        Duration::from_secs(s)
    }

    /// An API's status that says fiscal work is in flight until `until` into the wait, and none after.
    fn fiscal_until(start: Instant, until: Duration) -> impl FnMut() -> std::future::Ready<Option<bool>> {
        move || std::future::ready(Some(start.elapsed() < until))
    }

    /// B44, on tokio's paused clock: the supervisor keeps the long grace for the API only while its
    /// status says fiscal work is in flight. A stop that waits five minutes for a fiscal operation is
    /// waited for; one that hangs once the operation has ended is ended today's grace after the last
    /// answer that said so; one that never ends, at the long grace.
    #[tokio::test(start_paused = true)]
    async fn the_long_grace_is_kept_only_while_the_status_says_fiscal_work_is_in_flight() {
        assert_eq!((SHORT, LONG), (secs(40), secs(1725)));
        let start = Instant::now();
        let out = wait_graced(tokio::time::sleep(secs(310)), SHORT, LONG, Some(fiscal_until(start, secs(300)))).await;
        assert_eq!((out, start.elapsed()), (Some(()), secs(310)), "waited past today's grace for the fiscal operation");
        let start = Instant::now();
        let out = wait_graced(std::future::pending::<()>(), SHORT, LONG, Some(fiscal_until(start, secs(300)))).await;
        assert_eq!((out, start.elapsed()), (None, secs(299 + 40)), "today's grace after the last answer that said fiscal work");
        let start = Instant::now();
        let out = wait_graced(std::future::pending::<()>(), SHORT, LONG, Some(fiscal_until(start, secs(100_000)))).await;
        assert_eq!((out, start.elapsed()), (None, LONG), "never past the long grace");
    }

    /// B44 (row 74): a stop that hangs with nothing fiscal in flight, or with no answer, or for a
    /// child whose status is not asked, is ended after today's grace.
    #[tokio::test(start_paused = true)]
    async fn a_stop_that_hangs_with_nothing_fiscal_or_no_answer_ends_after_todays_grace() {
        let start = Instant::now();
        let out = wait_graced(std::future::pending::<()>(), SHORT, LONG, Some(fiscal_until(start, Duration::ZERO))).await;
        assert_eq!((out, start.elapsed()), (None, SHORT), "nothing fiscal in flight");
        let start = Instant::now();
        let out = wait_graced(std::future::pending::<()>(), SHORT, LONG, Some(|| std::future::ready(None))).await;
        assert_eq!((out, start.elapsed()), (None, SHORT), "no answer");
        let start = Instant::now();
        let out = wait_graced(std::future::pending::<()>(), SHORT, LONG, None::<fn() -> std::future::Ready<Option<bool>>>).await;
        assert_eq!((out, start.elapsed()), (None, SHORT), "not asked");
        // An answer that says fiscal work, then none, then fiscal work again: each extends it.
        let mut g = StopGrace::new(SHORT, LONG);
        g.saw(secs(10), Some(true));
        g.saw(secs(20), None);
        assert_eq!(g.deadline(), secs(50));
        g.saw(secs(45), Some(true));
        assert_eq!(g.deadline(), secs(85));
        assert_eq!(StopGrace::new(SHORT, LONG).deadline(), SHORT);
    }

    /// The API's status is read as fiscal work in flight only when it says so.
    #[test]
    fn the_status_says_fiscal_work_only_by_its_count() {
        let ok = |body: &str| Ok((200u16, body.to_string()));
        assert_eq!(says_fiscal(&ok(r#"{"ok":false,"fiscalInFlight":2}"#)), Some(true));
        assert_eq!(says_fiscal(&ok(r#"{"ok":false,"fiscalInFlight":0}"#)), Some(false));
        assert_eq!(says_fiscal(&ok(r#"{"ok":true}"#)), None);
        assert_eq!(says_fiscal(&Ok((403, String::new()))), None);
        assert_eq!(says_fiscal(&Err(anyhow::anyhow!("no answer"))), None);
    }
}
