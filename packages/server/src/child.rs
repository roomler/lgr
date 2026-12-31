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

#[cfg(unix)]
use crate::birth::Process;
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
    named: Option<crate::instance::Named>,
    /// The supervisor ends it, or has asked it to stop: its exit is not its own.
    ended_here: bool,
    /// FR-20.156: its process, whose group is ended after it was reaped, when its id may be another's.
    #[cfg(unix)]
    process: Option<Process>,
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

/// B44: how often the supervisor asks the API's fiscal count while it waits for the API to stop.
const STOP_LOOK_EVERY: Duration = Duration::from_secs(1);

/// B44: how long one ask of the API's fiscal count may take while it stops, the ask's own deadline
/// with it: past it the ask is [`Said::Slow`].
const STOP_LOOK_TIMEOUT: Duration = Duration::from_secs(2);

/// B44: what the supervisor asks the API each second while it stops: `GET /fiscal` on its control
/// socket, which reads only the count in memory (`unified.ts`, no database), so a loaded shop PC
/// still answers it in time, where `/status` counts the open tills and the owed postings first.
pub const FISCAL_ASK: &str = "/fiscal";

/// B44: what one ask of the API's fiscal count said.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Said {
    /// Fiscal work is in flight.
    Fiscal,
    /// None is.
    Idle,
    /// No answer within [`STOP_LOOK_TIMEOUT`] from a socket that is there: an API slow to answer,
    /// whose fiscal work does not end because its answer was slow.
    Slow,
    /// No answer that says: the socket is gone (the stop closes it after its fiscal wait, before the
    /// database), or refused.
    NoAnswer,
    /// An answer that does not say. As none, but in a handover ([`StopGrace::in_a_handover`]).
    Unclear,
}

/// B44: when one of the supervisor's waits for a stopping API ends, from the wait's start: today's
/// grace (`short`, `config::api_grace`: the API's `LGR_STOP_WAIT_MS` and 15 s), counted from the
/// wait's start or from the last ask that said fiscal work was in flight, whichever is later, and
/// never past the long grace (`long`, the API's own wait for a fiscal operation and 15 s). The long
/// grace is so kept only while the API says fiscal work is in flight: with none, or no answer (a
/// stop that hangs, a socket the stop has closed), the wait is today's grace, and the API keeps that
/// grace after the last fiscal operation it saw for the request that carried it and its own close
/// (`graceful-stop.ts#waitForWork`). A slow answer ([`Said::Slow`]) while the last answer said
/// fiscal work counts as fiscal work at that ask: an operation does not end because the API was
/// slow to say so.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StopGrace {
    short: Duration,
    long: Duration,
    fiscal_seen: Option<Duration>,
    /// The last answer said fiscal work (a slow ask since says nothing new).
    last_fiscal: bool,
    /// B52: the grace while no fiscal work was seen, in a handover: less than `short`.
    idle: Option<Duration>,
    /// B52: an answer said fiscal work, in this wait or in one before it.
    said_fiscal: bool,
    /// B52: an answer did not come, or did not say.
    doubt: bool,
    /// B52: how much of the stop was over when this wait began.
    spent: Duration,
}

impl StopGrace {
    /// Of a child stopped by `how`, whose grace is `short`.
    fn of(how: &Stop, short: Duration) -> Self {
        match how {
            Stop::Control { fiscal_grace, .. } => Self::new(short, *fiscal_grace),
            _ => Self::new(short, short),
        }
    }

    pub fn new(short: Duration, long: Duration) -> Self {
        Self { short, long: long.max(short), fiscal_seen: None, last_fiscal: false, idle: None, said_fiscal: false, doubt: false, spent: Duration::ZERO }
    }

    /// B52: the stop of an API whose drain found nothing in flight: `idle` is its grace. ⚠ Only until fiscal work is seen:
    /// from then on it is a stop as any, since what carried the print still writes its result after it, longer than `idle`.
    /// And in doubt there may be a print: a receipt cut in two is worse than a shop that waits. ⚠ But an API that hangs is in
    /// doubt for ever: one that never once said fiscal work has `short` in all, from the stop's start to its end, the wait
    /// after the signal with it.
    pub fn in_a_handover(self, idle: Duration) -> Self {
        Self { idle: Some(idle), ..self }
    }

    /// The next wait of the same stop, which began `spent` ago: it looks anew, and keeps only what a handover goes by.
    fn next_wait(&mut self, spent: Duration) {
        (self.fiscal_seen, self.last_fiscal, self.spent) = (None, false, spent);
    }

    /// What an ask of the API `at` (since the wait's start) said.
    pub fn saw(&mut self, at: Duration, said: Said) {
        match said {
            Said::Fiscal => {
                self.fiscal_seen = Some(at);
                self.last_fiscal = true;
                self.said_fiscal = true;
            }
            Said::Slow if self.last_fiscal => self.fiscal_seen = Some(at),
            Said::Slow | Said::Unclear if self.idle.is_some() => {
                self.doubt = true;
                if self.said_fiscal {
                    self.fiscal_seen = Some(at);
                }
            }
            Said::Slow => {}
            Said::Idle | Said::NoAnswer | Said::Unclear => self.last_fiscal = false,
        }
    }

    /// Since the wait's start, when it ends.
    pub fn deadline(&self) -> Duration {
        match (self.fiscal_seen, self.idle) {
            (Some(at), _) => at.saturating_add(self.short).max(self.short).min(self.long),
            (None, Some(_)) if self.doubt => self.short.saturating_sub(self.spent),
            (None, idle) => idle.unwrap_or(self.short),
        }
    }
}

/// What the API's answer to [`FISCAL_ASK`] says: its `fiscalInFlight`. A socket that is not there
/// or refuses is [`Said::NoAnswer`]; any other failure (a timeout, a connection cut mid-answer) is
/// [`Said::Slow`]; another answer is [`Said::Unclear`].
fn said(answer: &anyhow::Result<(u16, String)>) -> Said {
    match answer {
        Ok((200, body)) => match serde_json::from_str::<serde_json::Value>(body).ok().and_then(|v| v["fiscalInFlight"].as_u64()) {
            Some(n) if n > 0 => Said::Fiscal,
            Some(_) => Said::Idle,
            None => Said::Unclear,
        },
        Ok(_) => Said::Unclear,
        Err(e) => {
            let gone = e.chain().filter_map(|c| c.downcast_ref::<std::io::Error>()).any(|io| matches!(io.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused));
            if gone {
                Said::NoAnswer
            } else {
                Said::Slow
            }
        }
    }
}

/// B44: wait for `exit` by [`StopGrace`]: `Some` of its output, `None` once the grace ran out.
/// With `ask` (the API's fiscal count, each [`STOP_LOOK_EVERY`]) the grace follows what it says;
/// with none it is `short`, as it always was. ⚠ Never past its deadline (the fresh review of #1370,
/// F6): the nap ends at it, and an ask is cut at it or at [`STOP_LOOK_TIMEOUT`] (a cut ask is
/// [`Said::Slow`]), so each wait ends within the grace it states.
pub(crate) async fn wait_graced<T, F, Fut>(exit: impl std::future::Future<Output = T>, grace: &mut StopGrace, mut ask: Option<F>) -> Option<T>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Said>,
{
    let start = tokio::time::Instant::now();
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
            let left = grace.deadline().saturating_sub(start.elapsed());
            if left.is_zero() {
                continue;
            }
            let said = tokio::select! {
                out = &mut exit => return Some(out),
                said = tokio::time::timeout(left.min(STOP_LOOK_TIMEOUT), ask()) => said.unwrap_or(Said::Slow),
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
    let named = crate::instance::Named::of(&spec.env);
    if let Some(named) = &named {
        cmd.envs(named.env());
    }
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
        Ok(Running { child, named, ended_here: false, job })
    }
    #[cfg(unix)]
    {
        let process = child.id().map(Process::of);
        if process.is_some_and(|p| p.born.is_none()) {
            tracing::warn!(pid = child.id(), "when this child began cannot be read: its group is ended by its id alone");
        }
        Ok(Running { child, named, ended_here: false, process })
    }
}

/// B52: the ask of a stop that is refused, with a 409 and what is at work, when anything is: judged and begun in one turn of
/// the API's loop (`control-socket.ts`). An API that does not know the word takes it as its plain stop.
pub const STOP_IF_IDLE: &str = "/stop?onlyIfIdle=1";

/// What an API said to [`STOP_IF_IDLE`].
pub enum IfIdle {
    /// It stops.
    Stops,
    /// It goes on: this is at work, as `GET /work` names it.
    AtWork(Vec<serde_json::Value>),
    /// Neither. It may have begun to stop.
    Unknown,
}

/// Whoever held it, and however it ended: its exit was read, so it is gone, or nothing is said of it.
impl Drop for Running {
    fn drop(&mut self) {
        if let (Some(named), Ok(Some(_))) = (&self.named, self.child.try_wait()) {
            named.is_gone(!self.ended_here);
        }
    }
}

impl Running {
    #[cfg(test)]
    pub fn name(&self) -> Option<&str> {
        self.named.as_ref().map(crate::instance::Named::as_str)
    }

    #[cfg(test)]
    pub fn ran_long(&mut self) {
        self.named.as_mut().unwrap().ran_long();
    }

    /// The supervisor is about to end it. One that has exited already did so by itself.
    fn ends_here(&mut self) {
        self.ended_here |= matches!(self.child.try_wait(), Ok(None));
    }

    /// B52: ask it to stop only if nothing is at work.
    pub async fn stop_if_idle(&mut self, how: &Stop) -> IfIdle {
        let Stop::Control { socket, secret, .. } = how else { return IfIdle::Unknown };
        match tokio::time::timeout(STOP_ASK, crate::control::call(socket, secret, "POST", STOP_IF_IDLE, STOP_ASK)).await {
            Ok(Ok((202, _))) => {
                self.ended_here = true;
                IfIdle::Stops
            }
            Ok(Ok((409, body))) => {
                let said: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
                IfIdle::AtWork(said["work"].as_array().cloned().unwrap_or_default())
            }
            said => {
                tracing::warn!(?said, "the API did not say whether it stops: asked again, whatever is at work");
                IfIdle::Unknown
            }
        }
    }

    /// B52: end the child's whole group at once, with no ask: a standby, when the supervisor itself stops.
    #[cfg_attr(not(test), allow(dead_code))]
    pub async fn kill(mut self) {
        self.ends_here();
        if let Some(pid) = self.child.id() {
            self.kill_group(pid);
        }
        let _ = self.child.kill().await;
    }

    /// Ask the child's group to stop, wait up to `grace`, then kill it. Returns its exit code.
    pub async fn stop(self, how: &Stop, grace: Duration) -> Option<i32> {
        self.stop_by(how, StopGrace::of(how, grace), false).await
    }

    /// B52: the stop of an API in a handover, whose drain found nothing in flight: `idle` is its grace until fiscal work is
    /// seen ([`StopGrace::in_a_handover`]). `asked`: it has begun to stop already ([`Running::stop_if_idle`]).
    pub async fn stop_in_a_handover(self, how: &Stop, grace: Duration, idle: Duration, asked: bool) -> Option<i32> {
        self.stop_by(how, StopGrace::of(how, grace).in_a_handover(idle), asked).await
    }

    async fn stop_by(mut self, how: &Stop, mut grace: StopGrace, asked: bool) -> Option<i32> {
        let since = tokio::time::Instant::now();
        self.ends_here();
        let Some(pid) = self.child.id() else {
            return self.child.wait().await.ok().and_then(|s| s.code());
        };
        if let Stop::Mongo { port, user, password } = how {
            let asked = tokio::time::timeout(STOP_ASK, crate::mongod::request_shutdown(*port, user, password)).await;
            if matches!(asked, Ok(Ok(()))) {
                if let Ok(Ok(status)) = tokio::time::timeout(grace.short, self.child.wait()).await {
                    self.kill_group(pid);
                    return status.code();
                }
            }
            tracing::warn!(?asked, "mongod did not stop on its shutdown command: signalling it");
        }
        if let Stop::Control { socket, secret, .. } = how {
            // Within STOP_ASK, the call's own extra second cut (F6): `longest_stop` counts STOP_ASK.
            let asked = if asked {
                Ok((202, String::new()))
            } else {
                tokio::time::timeout(STOP_ASK, crate::control::call(socket, secret, "POST", "/stop", STOP_ASK)).await.unwrap_or_else(|_| Err(anyhow::anyhow!("the API's control socket did not take the stop within {STOP_ASK:?}")))
            };
            match asked {
                Ok((202, _)) => {
                    if let Some(Ok(status)) = self.wait_for_exit(how, &mut grace, since).await {
                        self.kill_group(pid);
                        return status.code();
                    }
                    tracing::warn!(?grace, "the API took the stop but did not exit within its grace: signalling it");
                }
                asked => {
                    tracing::warn!(?asked, "the API's control socket did not take the stop: signalling it");
                    // ⚠ On Windows the signal ends it at once, a print with it.
                    #[cfg(windows)]
                    if grace.idle.is_some() {
                        if let Some(Ok(status)) = self.wait_for_exit(how, &mut grace, since).await {
                            self.kill_group(pid);
                            return status.code();
                        }
                    }
                }
            }
        }
        #[cfg(unix)]
        self.signal_group(pid, libc::SIGTERM);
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
        match self.wait_for_exit(how, &mut grace, since).await {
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
    /// [`StopGrace`], up to its `fiscal_grace` while it says fiscal work is in flight ([`FISCAL_ASK`]).
    async fn wait_for_exit(&mut self, how: &Stop, grace: &mut StopGrace, since: tokio::time::Instant) -> Option<std::io::Result<std::process::ExitStatus>> {
        grace.next_wait(since.elapsed());
        match how {
            Stop::Control { socket, secret, .. } => {
                let ask = || async move { said(&crate::control::call(socket, secret, "GET", FISCAL_ASK, STOP_LOOK_TIMEOUT).await) };
                wait_graced(self.child.wait(), grace, Some(ask)).await
            }
            _ => wait_graced(self.child.wait(), grace, None::<fn() -> std::future::Ready<Said>>).await,
        }
    }

    /// Whatever is left of the group goes: helpers the child spawned and did not wait for.
    fn kill_group(&self, pid: u32) {
        #[cfg(unix)]
        self.signal_group(pid, libc::SIGKILL);
        #[cfg(windows)]
        {
            let _ = pid;
            self.job.terminate();
        }
    }

    /// ⚠ While anything of the group is left its number is given to no other process. So when its leader's id is another
    /// process's, nothing of it is left; and when the id is nobody's, helpers may be.
    #[cfg(unix)]
    fn signal_group(&self, pid: u32, signal: i32) {
        if self.process.is_some_and(|p| p.given_out_again(crate::birth::born(pid))) {
            tracing::info!(pid, "nothing is left of the child's group, and its id is another process's now: left alone");
            return;
        }
        // SAFETY: killpg(2) takes a group's number.
        unsafe { libc::killpg(pid as i32, signal) };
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
    const NOT_ASKED: Option<fn() -> std::future::Ready<Said>> = None;

    /// An API that says fiscal work is in flight until `until` into the wait, and none after.
    fn fiscal_until(start: Instant, until: Duration) -> impl FnMut() -> std::future::Ready<Said> {
        move || std::future::ready(if start.elapsed() < until { Said::Fiscal } else { Said::Idle })
    }

    /// B44, on tokio's paused clock: the supervisor keeps the long grace for the API only while it
    /// says fiscal work is in flight. A stop that waits five minutes for a fiscal operation is
    /// waited for; one that hangs once the operation has ended is ended today's grace after the last
    /// answer that said so; one that never ends, at the long grace.
    #[tokio::test(start_paused = true)]
    async fn the_long_grace_is_kept_only_while_the_status_says_fiscal_work_is_in_flight() {
        assert_eq!((SHORT, LONG), (secs(40), secs(1725)));
        let start = Instant::now();
        let out = wait_graced(tokio::time::sleep(secs(310)), &mut StopGrace::new(SHORT, LONG), Some(fiscal_until(start, secs(300)))).await;
        assert_eq!((out, start.elapsed()), (Some(()), secs(310)), "waited past today's grace for the fiscal operation");
        let start = Instant::now();
        let out = wait_graced(std::future::pending::<()>(), &mut StopGrace::new(SHORT, LONG), Some(fiscal_until(start, secs(300)))).await;
        assert_eq!((out, start.elapsed()), (None, secs(299 + 40)), "today's grace after the last answer that said fiscal work");
        let start = Instant::now();
        let out = wait_graced(std::future::pending::<()>(), &mut StopGrace::new(SHORT, LONG), Some(fiscal_until(start, secs(100_000)))).await;
        assert_eq!((out, start.elapsed()), (None, LONG), "never past the long grace");
    }

    /// B44 (row 74): a stop that hangs with nothing fiscal in flight, or with no answer, or for a
    /// child whose status is not asked, is ended after today's grace.
    #[tokio::test(start_paused = true)]
    async fn a_stop_that_hangs_with_nothing_fiscal_or_no_answer_ends_after_todays_grace() {
        let start = Instant::now();
        let out = wait_graced(std::future::pending::<()>(), &mut StopGrace::new(SHORT, LONG), Some(fiscal_until(start, Duration::ZERO))).await;
        assert_eq!((out, start.elapsed()), (None, SHORT), "nothing fiscal in flight");
        let start = Instant::now();
        let out = wait_graced(std::future::pending::<()>(), &mut StopGrace::new(SHORT, LONG), Some(|| std::future::ready(Said::NoAnswer))).await;
        assert_eq!((out, start.elapsed()), (None, SHORT), "no answer");
        let start = Instant::now();
        let out = wait_graced(std::future::pending::<()>(), &mut StopGrace::new(SHORT, LONG), NOT_ASKED).await;
        assert_eq!((out, start.elapsed()), (None, SHORT), "not asked");
        // An answer that says fiscal work, then none, then fiscal work again: each extends it.
        let mut g = StopGrace::new(SHORT, LONG);
        g.saw(secs(10), Said::Fiscal);
        g.saw(secs(20), Said::NoAnswer);
        assert_eq!(g.deadline(), secs(50));
        g.saw(secs(45), Said::Fiscal);
        assert_eq!(g.deadline(), secs(85));
        assert_eq!(StopGrace::new(SHORT, LONG).deadline(), SHORT);
    }

    /// B44 (the fresh review of #1370, point 5): a slow answer while the last answer said fiscal
    /// work keeps the long grace: a Z does not end because the API was slow to say so. A slow answer
    /// after one that said none, or after no answer, keeps nothing.
    #[tokio::test(start_paused = true)]
    async fn a_slow_answer_after_fiscal_work_keeps_the_long_grace() {
        // Fiscal work said for 10 s, then every ask answers 5 s late (cut at 2 s: slow).
        let start = Instant::now();
        let late = move || async move {
            if start.elapsed() < secs(10) {
                Said::Fiscal
            } else {
                tokio::time::sleep(secs(5)).await;
                Said::Fiscal
            }
        };
        let out = wait_graced(tokio::time::sleep(secs(300)), &mut StopGrace::new(SHORT, LONG), Some(late)).await;
        assert_eq!((out, start.elapsed()), (Some(()), secs(300)), "a Z whose API answers late is waited for");
        let mut g = StopGrace::new(SHORT, LONG);
        g.saw(secs(10), Said::Fiscal);
        g.saw(secs(100), Said::Slow);
        assert_eq!(g.deadline(), secs(140), "slow after fiscal work: as fiscal work");
        g.saw(secs(110), Said::Idle);
        g.saw(secs(200), Said::Slow);
        assert_eq!(g.deadline(), secs(140), "slow after none: nothing kept");
        let mut g = StopGrace::new(SHORT, LONG);
        g.saw(secs(5), Said::Slow);
        assert_eq!(g.deadline(), SHORT, "slow from the first ask: today's grace");
    }

    /// B52: the stop of a handover. With nothing fiscal seen its grace is short. Once it is seen it is the API's own as at any
    /// stop, never the short one from the last look: what carried the print still writes. An answer that does not come or does
    /// not say may hide a print, and gives the API's own grace once, not after each look. A socket that is gone says that the
    /// fiscal wait is over.
    #[tokio::test(start_paused = true)]
    async fn in_a_handover_the_grace_is_short_until_fiscal_work_is_seen_or_may_be_there() {
        let handover = || StopGrace::new(SHORT, LONG).in_a_handover(secs(5));
        let ends = |mut g: StopGrace, says: Option<Said>| async move {
            let start = Instant::now();
            // What it says for the first 3 s; then that nothing is.
            let ask = move || async move {
                match says.filter(|_| start.elapsed() < secs(3)) {
                    Some(Said::Slow) => std::future::pending().await,
                    said => said.unwrap_or(Said::Idle),
                }
            };
            assert_eq!(wait_graced(std::future::pending::<()>(), &mut g, Some(ask)).await, None);
            start.elapsed()
        };
        assert_eq!(ends(handover(), None).await, secs(5));
        assert_eq!(ends(handover(), Some(Said::NoAnswer)).await, secs(5), "its socket is closed after its fiscal wait");
        assert_eq!(ends(handover(), Some(Said::Fiscal)).await, secs(2 + 40));
        assert_eq!(ends(handover(), Some(Said::Unclear)).await, SHORT);
        assert_eq!(ends(handover(), Some(Said::Slow)).await, SHORT);
        assert_eq!(ends(StopGrace::new(SHORT, LONG), Some(Said::Unclear)).await, SHORT, "at any other stop as before");
        let mut g = handover();
        g.saw(secs(1720), Said::Fiscal);
        assert_eq!(g.deadline(), LONG, "never past the long grace");

        // The wait after the signal is the same stop: what is left of the one grace, and none is left of a whole one.
        let mut g = handover();
        g.saw(secs(3), Said::Slow);
        g.next_wait(secs(15));
        assert_eq!(g.deadline(), secs(25));
        g.next_wait(secs(45));
        assert_eq!(g.deadline(), Duration::ZERO);
        // But one that said once that it prints is believed: a slow answer since hides a print, in the next wait too.
        g.saw(secs(1), Said::Fiscal);
        g.saw(secs(9), Said::Slow);
        assert_eq!(g.deadline(), secs(9 + 40));
        g.next_wait(secs(100));
        g.saw(secs(2), Said::Unclear);
        assert_eq!(g.deadline(), secs(2 + 40));
        // And at any other stop each wait has its own.
        let mut g = StopGrace::new(SHORT, LONG);
        g.saw(secs(3), Said::Slow);
        g.next_wait(secs(45));
        assert_eq!(g.deadline(), SHORT);
    }

    /// B52: in a handover an API whose socket does not take the stop is not signalled at once while it prints: on Windows
    /// the signal is its end.
    #[tokio::test]
    async fn in_a_handover_a_stop_that_is_not_taken_waits_for_the_print_too() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("api.sock");
        let asked = fake_api(&socket, 503);
        let stop = Stop::Control { socket, secret: "secret".into(), fiscal_grace: secs(30) };
        let spec = exits_after(6000, stop.clone(), secs(10));
        let mut running = ready(&spec, dir.path()).await;
        assert!(matches!(running.stop_if_idle(&stop).await, IfIdle::Unknown));
        let code = running.stop_in_a_handover(&stop, spec.grace, secs(2), false).await;
        let asked = asked.lock().unwrap().clone();
        assert_eq!(code, Some(0), "cut: {asked:?}");
        assert_eq!(asked[..2], ["POST /stop?onlyIfIdle=1", "POST /stop"], "{asked:?}");
    }

    /// B52: a new API that was told to serve and hangs. Its answers never say whether it prints, and that alone holds the shop
    /// for its ordinary grace in all, the ask and the wait after the signal with it: not that long after each look, nor twice.
    #[tokio::test]
    async fn in_a_handover_an_api_that_hangs_and_never_said_it_prints_is_ended_after_one_grace_in_all() {
        for taken in [202, 503] {
            let dir = tempfile::tempdir().unwrap();
            let socket = dir.path().join("api.sock");
            let asked = fake_api_whose_fiscal_says(&socket, taken, "{}");
            let stop = Stop::Control { socket, secret: "secret".into(), fiscal_grace: secs(20) };
            let spec = exits_after(60_000, stop.clone(), secs(4));
            let running = ready(&spec, dir.path()).await;
            let started = Instant::now();
            let code = running.stop_in_a_handover(&stop, spec.grace, secs(2), false).await;
            let took = started.elapsed();
            assert_ne!(code, Some(0), "{taken}");
            assert!(took >= Duration::from_millis(3500) && took < secs(7), "{taken}: {took:?}, {:?}", asked.lock().unwrap());
        }
    }

    /// B44 (the fresh review of #1370, F6): each wait ends at the grace it states, never an ask's
    /// time past it: an ask that answers late is cut at the deadline, and one that never answers too.
    #[tokio::test(start_paused = true)]
    async fn each_wait_ends_at_its_grace_whatever_the_asks_take() {
        let start = Instant::now();
        let slow = || async {
            tokio::time::sleep(Duration::from_millis(1700)).await;
            Said::Idle
        };
        let out = wait_graced(std::future::pending::<()>(), &mut StopGrace::new(SHORT, LONG), Some(slow)).await;
        assert_eq!((out, start.elapsed()), (None, SHORT), "an ask of 1.7 s, whose last would end 0.5 s past the grace");
        let start = Instant::now();
        let out = wait_graced(std::future::pending::<()>(), &mut StopGrace::new(SHORT, LONG), Some(std::future::pending::<Said>)).await;
        assert_eq!((out, start.elapsed()), (None, SHORT), "an ask that never answers");
    }

    /// The API's answer is read as fiscal work in flight only when it says so; a socket that is not
    /// there is no answer, on this OS's own error.
    #[tokio::test]
    async fn the_fiscal_ask_reads_the_count_and_a_missing_socket_is_no_answer() {
        let ok = |body: &str| Ok((200u16, body.to_string()));
        assert_eq!(said(&ok(r#"{"fiscalInFlight":2}"#)), Said::Fiscal);
        assert_eq!(said(&ok(r#"{"fiscalInFlight":0}"#)), Said::Idle);
        assert_eq!(said(&ok(r#"{"ok":true}"#)), Said::Unclear);
        assert_eq!(said(&Ok((404, String::new()))), Said::Unclear);
        assert_eq!(said(&Err(anyhow::anyhow!("the API's control socket did not answer within 2s"))), Said::Slow);
        let dir = tempfile::tempdir().unwrap();
        let gone = crate::control::call(&dir.path().join("api.sock"), "secret", "GET", FISCAL_ASK, STOP_LOOK_TIMEOUT).await;
        assert_eq!(said(&gone), Said::NoAnswer, "{gone:?}");
    }

    /// A child for the stop tests, not a test: this binary, re-run, exits 0 after
    /// `LGR_SERVER_TEST_EXIT_AFTER_MS`, and on Unix ignores SIGTERM, then says it is ready by
    /// writing `LGR_SERVER_TEST_READY`.
    #[test]
    #[ignore = "a child process for the stop tests, not a test"]
    fn child_exits_after_a_while() {
        let Some(ms) = std::env::var("LGR_SERVER_TEST_EXIT_AFTER_MS").ok().and_then(|v| v.parse::<u64>().ok()) else { return };
        #[cfg(unix)]
        unsafe {
            libc::signal(libc::SIGTERM, libc::SIG_IGN);
        }
        if let Some(ready) = std::env::var_os("LGR_SERVER_TEST_READY") {
            std::fs::write(ready, b"ready").unwrap();
        }
        std::thread::sleep(Duration::from_millis(ms));
    }

    /// Started, and once it is ready (its SIGTERM ignored: a stop asked before that would kill it).
    async fn ready(spec: &ChildSpec, dir: &std::path::Path) -> Running {
        let mut spec = spec.clone();
        let file = dir.join("ready");
        spec.env.insert("LGR_SERVER_TEST_READY".into(), file.display().to_string());
        let running = spawn(&spec).unwrap();
        for _ in 0..200 {
            if file.exists() {
                return running;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the child never said it was ready");
    }

    fn exits_after(ms: u64, stop: Stop, grace: Duration) -> ChildSpec {
        let mut env = std::collections::BTreeMap::new();
        for key in ["PATH", "SystemRoot"] {
            if let Ok(v) = std::env::var(key) {
                env.insert(key.to_string(), v);
            }
        }
        env.insert("LGR_SERVER_TEST_EXIT_AFTER_MS".into(), ms.to_string());
        let args = ["--exact", "child::tests::child_exits_after_a_while", "--ignored", "--quiet"].map(String::from).to_vec();
        ChildSpec { name: "api".into(), program: std::env::current_exe().unwrap(), args, cwd: std::env::temp_dir(), env, log: None, stop, grace }
    }

    /// A fake API control socket: `POST /stop` answered `stop_code`, `GET /fiscal` that fiscal work
    /// is in flight, anything else 404. What was asked, in order.
    fn fake_api(path: &std::path::Path, stop_code: u16) -> std::sync::Arc<std::sync::Mutex<Vec<String>>> {
        fake_api_whose_fiscal_says(path, stop_code, r#"{"fiscalInFlight":1}"#)
    }

    fn fake_api_whose_fiscal_says(path: &std::path::Path, stop_code: u16, fiscal: &'static str) -> std::sync::Arc<std::sync::Mutex<Vec<String>>> {
        use std::io::{Read, Write};
        #[cfg(unix)]
        let listener = std::os::unix::net::UnixListener::bind(path).unwrap();
        #[cfg(windows)]
        let listener = uds_windows::UnixListener::bind(path).unwrap();
        let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = asked.clone();
        std::thread::spawn(move || {
            while let Ok((mut s, _)) = listener.accept() {
                let (mut got, mut chunk) = (Vec::new(), [0u8; 1024]);
                while !got.windows(4).any(|w| w == b"\r\n\r\n") {
                    match s.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => got.extend_from_slice(&chunk[..n]),
                    }
                }
                let line = String::from_utf8_lossy(&got).lines().next().unwrap_or("").split_whitespace().take(2).collect::<Vec<_>>().join(" ");
                let (code, body) = match line.as_str() {
                    "POST /stop" => (stop_code, r#"{"ok":true,"stopping":true}"#),
                    "GET /fiscal" => (200, fiscal),
                    _ => (404, "{}"),
                };
                seen.lock().unwrap().push(line);
                let _ = s.write_all(format!("HTTP/1.1 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes());
            }
        });
        asked
    }

    /// B44 (the fresh review of #1370, point 10a): `Running::stop` of the API asks its fiscal count on
    /// the real control socket while it waits after the stop it asked, and keeps the long grace while
    /// it says fiscal work: an API that takes 5 s to finish, with a grace of 2 s, exits by itself.
    #[tokio::test]
    async fn the_apis_stop_asks_its_fiscal_count_after_the_stop_it_asked() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("api.sock");
        let asked = fake_api(&socket, 202);
        let stop = Stop::Control { socket, secret: "secret".into(), fiscal_grace: secs(30) };
        let spec = exits_after(5000, stop.clone(), secs(2));
        let running = ready(&spec, dir.path()).await;
        let started = std::time::Instant::now();
        let code = running.stop(&stop, spec.grace).await;
        let asked = asked.lock().unwrap().clone();
        assert_eq!(code, Some(0), "ended, not waited for: {asked:?}");
        assert!(started.elapsed() >= Duration::from_millis(4500), "{:?}", started.elapsed());
        assert_eq!(asked.first().map(String::as_str), Some("POST /stop"), "{asked:?}");
        assert!(asked.iter().skip(1).all(|a| a == "GET /fiscal") && asked.len() > 1, "{asked:?}");
    }

    /// FR-20.156 (#1911): the group of a child is left alone once its id is another process's, and ended in every other case: the child
    /// runs, when it began is not known, or it is gone and a helper of its group is not.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_group_is_ended_unless_its_number_is_another_processs() {
        let dir = tempfile::tempdir().unwrap();
        let stop = Stop::Signal;
        let spec = exits_after(9000, stop, secs(1));
        let mut running = ready(&spec, dir.path()).await;
        let pid = running.child.id().unwrap();
        let own = running.process.unwrap();
        assert!(own.born.is_some());
        running.process = Some(Process { born: own.born.map(|b| b + 1), ..own });
        running.kill_group(pid);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(running.child.try_wait().unwrap().is_none(), "another process has the id: left alone");
        for process in [Some(own), Some(Process { born: None, ..own })] {
            let _ = std::fs::remove_file(dir.path().join("ready"));
            let mut running = ready(&spec, dir.path()).await;
            let pid = running.child.id().unwrap();
            running.process = process.map(|p| Process { pid, born: p.born.and_then(|_| crate::birth::born(pid)) });
            running.kill_group(pid);
            assert!(tokio::time::timeout(secs(3), running.child.wait()).await.is_ok(), "{process:?}");
        }
        running.process = Some(own);
        running.kill_group(pid);
        assert!(tokio::time::timeout(secs(3), running.child.wait()).await.is_ok());

        // The child is gone and reaped, its helper runs on.
        let args = ["-c", "sleep 9 & echo $! > helper.new; mv helper.new helper"].map(String::from).to_vec();
        let spec = ChildSpec { program: "/bin/sh".into(), args, cwd: dir.path().into(), ..spec };
        let mut running = spawn(&spec).unwrap();
        let pid = running.child.id().unwrap();
        tokio::time::timeout(secs(3), running.child.wait()).await.unwrap().unwrap();
        let helper: i32 = std::fs::read_to_string(dir.path().join("helper")).unwrap().trim().parse().unwrap();
        assert_eq!(unsafe { libc::getpgid(helper) }, pid as i32, "it runs, in the child's group");
        running.kill_group(pid);
        for _ in 0..60 {
            // Ended: gone, or not yet reaped by whoever it was given to.
            if unsafe { libc::getpgid(helper) } != pid as i32 || std::fs::read_to_string(format!("/proc/{helper}/stat")).is_ok_and(|s| s.contains(") Z")) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the helper of a child that is gone runs on");
    }

    /// B44 (the fresh review of #1370, point 10a): the same after the signal, when the control socket
    /// did not take the stop (Unix: a SIGTERM the child does not die of; under Windows' SCM there is
    /// no wait after the signal).
    #[cfg(unix)]
    #[tokio::test]
    async fn the_apis_stop_asks_its_fiscal_count_after_its_signal() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("api.sock");
        let asked = fake_api(&socket, 503);
        let stop = Stop::Control { socket, secret: "secret".into(), fiscal_grace: secs(30) };
        let spec = exits_after(5000, stop.clone(), secs(2));
        let code = ready(&spec, dir.path()).await.stop(&stop, spec.grace).await;
        let asked = asked.lock().unwrap().clone();
        assert_eq!(code, Some(0), "killed, not waited for: {asked:?}");
        assert_eq!(asked.first().map(String::as_str), Some("POST /stop"), "{asked:?}");
        assert!(asked.iter().skip(1).all(|a| a == "GET /fiscal") && asked.len() > 1, "{asked:?}");
    }
}
