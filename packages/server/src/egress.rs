//! The API's one way out (FR-20.53, plan step P1-3d): a CONNECT proxy on loopback that applies the
//! machine's proxy rules, and the OS's trusted roots handed to the API.
//!
//! On a master the API makes no direct internet call. Bun's `fetch` carries its own CA bundle and no
//! PAC (FR-16.55's warning), so behind a corporate proxy or a TLS-inspecting middlebox it would just
//! fail. Instead the supervisor gives the API:
//! - `HTTPS_PROXY` / `HTTP_PROXY`: this proxy, with a per-boot credential in the URL (any process on
//!   the machine can reach a loopback port; only the API knows the credential). `NO_PROXY` keeps
//!   loopback direct;
//! - `NODE_EXTRA_CA_CERTS`: the OS's trusted roots, exported at every start (`run/os-roots.pem`), so
//!   a middlebox whose root came by GPO is trusted as the machine's browser trusts it.
//!
//! Bun 1.4.4 honours all four for `fetch`, credentials included (measured).
//!
//! Upstream, for each CONNECT, in order ([`NamedBy`]):
//! 1. `EGRESS_PROXY` (`config/api.env`): `host:port`;
//! 2. on Windows, WinHTTP's own proxy (`netsh winhttp set proxy`);
//! 3. on Windows, the PAC that `EGRESS_PAC` names, and then nothing below it;
//! 4. on Windows, WPAD;
//! 5. direct.
//!
//! `EGRESS_BYPASS` and WinHTTP's own bypass list go direct. All of it is read as the service account, which has
//! no user settings to read. An answer is kept for 5 minutes, and "no WPAD here" for 10: detection can take seconds.
//!
//! ⚠ **The machine's PAC** (#1848: `AutoConfigURL` where a policy makes the proxy the machine's, `ProxySettingsPerUser` =
//! 0) **is the way to global alone, and only where 4 and 5 do not reach it.** Its proxy is taken once global itself has
//! answered through it ([`Rules::try_pac`]), and left when it no longer does. So a server that reached global before
//! this PAC was read goes the way it went. For any other host nobody here can tell a site's answer from a proxy's (the
//! API's calls are encrypted to the site): there the PAC counts once `EGRESS_PAC` names it.
//!
//! ⚠ **`EGRESS_PROXY_AUTH` (`user:password`, Basic) goes to a proxy that an administrator named** (1 to 3
//! and the machine's PAC, #1849), never to one that WPAD alone found: whoever answers that question on the network would be handed it.
//! It is never printed ([`Login`]), and a proxy's redirect is a refusal, never followed.
//!
//! ⚠ Not yet: Negotiate (Kerberos/NTLM) proxy authentication. A proxy that asks for it answers 407,
//! and the call fails with that reason in the log and to the API. Plain-HTTP requests through the
//! proxy are refused (501), never sent direct behind its back.

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// How long an answer that names a way is kept.
const KEEP: Duration = Duration::from_secs(300);
/// "No WPAD here", the usual answer on a shop's network, is asked again after this.
const KEEP_ABSENT: Duration = Duration::from_secs(600);
/// An answer that could not be had is asked for again after this.
const KEEP_FAILED: Duration = Duration::from_secs(60);
/// How long a call waits for the machine's PAC.
const PAC_PATIENCE: Duration = Duration::from_secs(5);
/// How long global has to answer `/api/health` by a way that is tried.
const ASK_PATIENCE: Duration = Duration::from_secs(8);
/// How long a way has to open before the other one is tried beside it. ⚠ Below the 10 s that a call of the API may have.
const HEAD_START: Duration = Duration::from_secs(5);
/// How long the machine's PAC's proxy is used before the way from before it is tried again.
const TRY_BACK: Duration = Duration::from_secs(600);

/// A proxy's Basic login, as its header carries it. ⚠ Never printed: a [`Route`] stands in the log.
#[derive(Clone, PartialEq, Eq)]
pub struct Login(String);

impl Login {
    fn of(user_and_password: &str) -> Self {
        Self(base64::engine::general_purpose::STANDARD.encode(user_and_password.as_bytes()))
    }
}

impl std::fmt::Debug for Login {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<login>")
    }
}

/// Where one CONNECT goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Route {
    Direct,
    /// Through an upstream proxy, `host:port`, with its Basic login if it is given one.
    Proxy { host: String, port: u16, basic: Option<Login> },
}

/// Who named the way a call takes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NamedBy {
    /// Nobody named a proxy: straight out.
    Nobody,
    /// `EGRESS_PROXY`.
    Setting,
    /// `netsh winhttp set proxy`.
    Machine,
    /// The PAC `EGRESS_PAC` names.
    SettingPac,
    /// The PAC the machine's administrator set (#1848).
    MachinePac,
    /// WPAD: whoever answers on the network.
    Network,
    /// The supervisor's own egress, which the update helper goes through.
    Supervisor,
}

impl NamedBy {
    /// Whether an administrator named the proxy, so that it may be given `EGRESS_PROXY_AUTH`.
    fn gets_the_login(self) -> bool {
        match self {
            Self::Setting | Self::Machine | Self::SettingPac | Self::MachinePac => true,
            Self::Nobody | Self::Network | Self::Supervisor => false,
        }
    }

    /// As the status has it.
    pub fn code(self) -> &'static str {
        match self {
            Self::Nobody => "nobody",
            Self::Setting => "setting",
            Self::Machine => "machine",
            Self::SettingPac => "setting_pac",
            Self::MachinePac => "machine_pac",
            Self::Network => "network",
            Self::Supervisor => "supervisor",
        }
    }

    /// For the log and `lgr-server status`.
    fn words(self) -> &'static str {
        match self {
            Self::Nobody => "no proxy is named",
            Self::Setting => "EGRESS_PROXY",
            Self::Machine => "the machine's WinHTTP proxy, netsh",
            Self::SettingPac => "the PAC of EGRESS_PAC",
            Self::MachinePac => "the machine's PAC",
            Self::Network => "found on the network, WPAD",
            Self::Supervisor => "the server's own egress",
        }
    }
}

/// A route, and who named it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Way {
    pub route: Route,
    pub by: NamedBy,
}

impl Way {
    fn direct() -> Self {
        Self { route: Route::Direct, by: NamedBy::Nobody }
    }

    /// The proxy's `host:port`, without its login.
    pub fn proxy(&self) -> Option<String> {
        match &self.route {
            Route::Direct => None,
            Route::Proxy { host, port, .. } => Some(format!("{host}:{port}")),
        }
    }

    /// "through the proxy 10.0.0.1:3128 (the machine's PAC)", "directly (no proxy is named)".
    pub fn says(&self) -> String {
        match self.proxy() {
            Some(p) => format!("through the proxy {p} ({})", self.by.words()),
            None => format!("directly ({})", self.by.words()),
        }
    }
}

/// A proxy answered the CONNECT, and not with a tunnel.
#[derive(Debug, Clone)]
pub struct ProxyRefused {
    proxy: String,
    status: String,
    by: NamedBy,
    login_sent: bool,
}

impl ProxyRefused {
    fn code(&self) -> Option<&str> {
        self.status.split_whitespace().nth(1)
    }

    /// What the server's status page says of it (#1850): the login a person has to set (again), the login that a
    /// proxy found on the network is never given, or a proxy that does not let the server through. None for any
    /// other answer: a proxy that cannot reach the internet itself (502, 504) refuses nobody.
    pub fn cause(&self) -> Option<&'static str> {
        match self.code() {
            Some("407") if self.by == NamedBy::Network => Some("proxy_login_network"),
            Some("407") => Some("proxy_login"),
            Some("403") => Some("proxy_refused"),
            _ => None,
        }
    }

    /// The cause of a call's failure, when a proxy's refusal is it.
    pub fn cause_of(e: &anyhow::Error) -> Option<&'static str> {
        e.downcast_ref::<Self>().and_then(Self::cause)
    }
}

impl std::fmt::Display for ProxyRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the proxy {} refused the tunnel: {}", self.proxy, self.status)?;
        if self.code() != Some("407") || self.by == NamedBy::Supervisor {
            return Ok(());
        }
        f.write_str(match (self.by, self.login_sent) {
            (NamedBy::Network, _) => " (a proxy found on the network by WPAD is given no login: name it in EGRESS_PROXY, with its login in EGRESS_PROXY_AUTH, in config/api.env)",
            (_, true) => " (it did not take the login in EGRESS_PROXY_AUTH, in config/api.env)",
            (_, false) => " (it asks for a login: EGRESS_PROXY_AUTH, in config/api.env)",
        })
    }
}

impl std::error::Error for ProxyRefused {}

/// What a PAC, or WPAD, says for one host.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) enum Asked {
    /// A proxy list, as WinHTTP writes it.
    Proxy(String),
    Direct,
    /// Nobody on this network answers WPAD.
    Absent,
    /// It could not be asked, or its script could not be fetched or run.
    Failed,
}

/// What the machine says of its proxy: WinHTTP and the registry on Windows, a double in the tests. Every call blocks.
pub(crate) trait Machine: Send + Sync {
    /// `netsh winhttp set proxy`: its proxy list and its bypass list, when one is set.
    fn fixed(&self) -> Option<(String, Vec<String>)>;
    /// The PAC address the machine's administrator set, for every user of the machine.
    fn pac(&self) -> Option<String>;
    /// What the PAC at `pac` says for `host`; with none, what WPAD says.
    fn ask(&self, host: &str, pac: Option<&str>) -> Asked;
}

/// The way of a host, and until when it is kept.
#[derive(Debug, Clone)]
struct Kept {
    way: Way,
    until: Instant,
}

/// Whether global answers by a way: its `/api/health`, which changes nothing.
pub(crate) type Answers = Arc<dyn Fn(Way) -> std::pin::Pin<Box<dyn Future<Output = Result<()>> + Send>> + Send + Sync>;

/// The server that the supervisor's own calls go to, the one host whose answers can be told from a proxy's.
struct Global {
    host: String,
    answers: Answers,
    /// It has answered by the way from before the machine's PAC was read.
    reached: bool,
    /// The proxy of the machine's PAC, while calls go through it, and when the way from before is tried again.
    taken: Option<(Way, Instant)>,
}

/// What the machine's PAC said for global when it was read last, and until when it is not read again.
struct PacSaid {
    address: String,
    way: Option<Way>,
    until: Instant,
}

/// The tries of the machine's PAC: one at a time.
#[derive(Default)]
struct Tries {
    said: Option<PacSaid>,
    /// Why its proxy was not taken, and until when it is not tried again.
    failed: Option<(NotTaken, Instant)>,
}

/// Why the proxy of the machine's PAC was not taken.
#[derive(Clone)]
struct NotTaken {
    says: String,
    refused: Option<ProxyRefused>,
}

/// The machine's rules. The settings are read once at start; what the machine says is asked as calls come, and kept.
pub struct Rules {
    explicit: Option<Way>,
    bypass: Vec<String>,
    pac: Option<String>,
    login: Option<Login>,
    /// None off Windows: what the system says of its proxy is not read there.
    machine: Option<Arc<dyn Machine>>,
    /// The way of each host, without the machine's PAC.
    ways: Mutex<HashMap<String, Kept>>,
    global: Mutex<Option<Global>>,
    tries: tokio::sync::Mutex<Tries>,
    /// Counts on across a restart of the server: it spells the PAC's address ([`spelled`]).
    clock: Box<dyn Fn() -> u64 + Send + Sync>,
    pac_patience: Duration,
    ask_patience: Duration,
    head_start: Duration,
}

/// `host:port`, an optional `http://`, and a default port.
fn host_port(entry: &str, default: u16) -> Option<(String, u16)> {
    let e = entry.trim().trim_start_matches("http://").trim_start_matches("https://").trim_end_matches('/');
    if e.is_empty() {
        return None;
    }
    if let Some(rest) = e.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        let port = after.strip_prefix(':').map(|p| p.parse().ok()).unwrap_or(Some(default))?;
        return Some((host.to_string(), port));
    }
    match e.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => Some((h.to_string(), p.parse().ok()?)),
        _ => Some((e.to_string(), default)),
    }
}

/// WinHTTP's proxy list (`host:port`, `host:port;other:port`, `http=a:80;https=b:8080`): the proxy
/// for an `https` URL, which is what a CONNECT carries.
pub fn parse_proxy_list(list: &str) -> Option<(String, u16)> {
    let entries: Vec<&str> = list.split([';', ' ']).map(str::trim).filter(|e| !e.is_empty()).collect();
    let scheme = |s: &str| entries.iter().find_map(|e| e.strip_prefix(s));
    if let Some(e) = scheme("https=") {
        return host_port(e, 80);
    }
    if entries.iter().any(|e| e.contains('=')) {
        // Only other schemes' proxies (`http=…`, `socks=…`): none for HTTPS, which goes direct.
        return None;
    }
    entries.first().and_then(|e| host_port(e, 80))
}

/// Whether `host` matches a bypass entry: `<local>` (a name with no dot), `*.corp.lan`, `10.*`,
/// `.corp.lan`, or the name itself.
pub fn bypassed(host: &str, bypass: &[String]) -> bool {
    let host = host.to_ascii_lowercase();
    bypass.iter().any(|b| {
        let b = b.trim().to_ascii_lowercase();
        if b.is_empty() {
            false
        } else if b == "<local>" {
            !host.contains('.')
        } else if let Some(suffix) = b.strip_prefix('*') {
            host.ends_with(suffix)
        } else if let Some(prefix) = b.strip_suffix('*') {
            host.starts_with(prefix)
        } else if b.starts_with('.') {
            host.ends_with(&b)
        } else {
            host == b
        }
    })
}

/// `f` on a blocking thread; None when it panicked.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tokio::task::spawn_blocking(f).await.ok()
}

/// `f` on a thread of its own, for at most `patience`. ⚠ Not a blocking thread of the runtime: a stop of the server
/// would wait for it.
async fn within<T: Send + 'static>(patience: Duration, f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("machine-pac".into())
        .spawn(move || {
            let _ = tx.send(f());
        })
        .ok()?;
    tokio::time::timeout(patience, rx).await.ok()?.ok()
}

/// `url`, an http or https address, spelled for the `nth` time: the same address, with another case of its scheme and
/// more zeros before its port. There are 4096 spellings.
///
/// ⚠ Windows' own service (`WinHttpAutoProxySvc`) keeps a PAC's script, and that it could not be had, by the text of its
/// address, for every process and across their restarts. Measured on Windows 11: neither the server's `no-cache`, nor
/// `WinHttpResetAutoProxy`, nor the no-cache flags, nor another session or process fetches it again. Another spelling does, and
/// the server of the PAC is sent the same request; a fragment is sent to it as part of the path.
fn spelled(url: &str, nth: u64) -> String {
    let Some((scheme, rest)) = url.split_once("://") else { return url.to_string() };
    let default = match scheme.to_ascii_lowercase().as_str() {
        "http" => "80",
        "https" => "443",
        _ => return url.to_string(),
    };
    let (authority, path) = rest.split_at(rest.find(['/', '?', '#']).unwrap_or(rest.len()));
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => (h, p),
        _ => (authority, default),
    };
    let nth = (nth % 4096) as usize;
    let scheme: String = scheme.chars().enumerate().map(|(i, c)| if i < 4 && nth >> i & 1 == 1 { c.to_ascii_uppercase() } else { c.to_ascii_lowercase() }).collect();
    format!("{scheme}://{host}:{}{port}{path}", "0".repeat(nth >> 4))
}

/// `first`, and `second` beside it once `first` has failed or has not opened within `head_start`: what opens first, and
/// whether that was `second`. Neither: both errors.
async fn one_of<T>(head_start: Duration, first: impl Future<Output = Result<T>>, second: impl Future<Output = Result<T>>) -> std::result::Result<(T, bool), (anyhow::Error, anyhow::Error)> {
    tokio::pin!(first, second);
    let failed = match tokio::time::timeout(head_start, &mut first).await {
        Ok(Ok(t)) => return Ok((t, false)),
        Ok(Err(e)) => e,
        Err(_) => tokio::select! {
            r = &mut first => match r {
                Ok(t) => return Ok((t, false)),
                Err(e) => e,
            },
            r = &mut second => return match r {
                Ok(t) => Ok((t, true)),
                Err(e2) => first.await.map(|t| (t, false)).map_err(|e| (e, e2)),
            },
        },
    };
    second.await.map(|t| (t, true)).map_err(|e2| (failed, e2))
}

impl Rules {
    fn new(explicit: Option<Way>, bypass: Vec<String>, pac: Option<String>, login: Option<Login>, machine: Option<Arc<dyn Machine>>) -> Self {
        // One step in ten seconds: a server that is started again after its PAC was corrected spells it anew.
        let clock = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() / 10);
        Self { explicit, bypass, pac, login, machine, ways: Default::default(), global: Default::default(), tries: Default::default(), clock: Box::new(clock), pac_patience: PAC_PATIENCE, ask_patience: ASK_PATIENCE, head_start: HEAD_START }
    }

    pub fn from_operator(operator: &BTreeMap<String, String>) -> Result<Self> {
        #[cfg(windows)]
        let machine: Option<Arc<dyn Machine>> = Some(Arc::new(winhttp::ThisMachine));
        #[cfg(not(windows))]
        let machine: Option<Arc<dyn Machine>> = None;
        Self::on(operator, machine)
    }

    /// The operator's settings, on a machine that says `machine` of its proxy.
    fn on(operator: &BTreeMap<String, String>, machine: Option<Arc<dyn Machine>>) -> Result<Self> {
        let login = operator.get("EGRESS_PROXY_AUTH").filter(|a| !a.is_empty()).map(|a| Login::of(a));
        let explicit = match operator.get("EGRESS_PROXY").map(|v| v.trim()).filter(|v| !v.is_empty()) {
            None => None,
            Some(v) => {
                // `http://user:password@host:port`: the login is not read there, and is not said here.
                let v = match v.rsplit_once('@') {
                    Some((_, address)) => {
                        tracing::warn!("EGRESS_PROXY holds a login, which is not read there: set EGRESS_PROXY_AUTH=user:password");
                        address
                    }
                    None => v,
                };
                let (host, port) = host_port(v, 80).with_context(|| format!("EGRESS_PROXY={v} is not host:port"))?;
                Some(Way { route: Route::Proxy { host, port, basic: login.clone() }, by: NamedBy::Setting })
            }
        };
        let bypass = operator.get("EGRESS_BYPASS").map(|b| b.split([',', ';']).map(|s| s.trim().to_string()).collect()).unwrap_or_default();
        let pac = operator.get("EGRESS_PAC").map(|p| p.trim().to_string()).filter(|p| !p.is_empty());
        Ok(Self::new(explicit, bypass, pac, login, machine))
    }

    /// Every connection through one proxy: the update helper's, through the supervisor's own egress
    /// (D-15: the supervisor owns every way out), which applies the machine's rules. `basic` is the header's value.
    pub fn through(host: &str, port: u16, basic: Option<String>) -> Self {
        let route = Route::Proxy { host: host.to_string(), port, basic: basic.map(Login) };
        Self::new(Some(Way { route, by: NamedBy::Supervisor }), vec![], None, None, None)
    }

    /// The way through the proxy of `list`, with the login where it may have it; direct when `list` has none for https.
    fn through_list(&self, list: &str, by: NamedBy) -> Way {
        match parse_proxy_list(list) {
            None => Way::direct(),
            Some((host, port)) => Way { route: Route::Proxy { host, port, basic: self.login.clone().filter(|_| by.gets_the_login()) }, by },
        }
    }

    /// The way the settings alone give `host`: nothing the machine says changes it.
    fn by_settings(&self, host: &str) -> Option<Way> {
        if bypassed(host, &self.bypass) || (self.explicit.is_none() && self.machine.is_none()) {
            return Some(Way::direct());
        }
        self.explicit.clone()
    }

    /// What `netsh winhttp set proxy` gives `host`: its proxy, direct by its bypass list, or nothing.
    fn by_netsh(&self, machine: &dyn Machine, host: &str) -> Option<Way> {
        let (list, bypass) = machine.fixed()?;
        if bypassed(host, &bypass) {
            return Some(Way::direct());
        }
        Some(self.through_list(&list, NamedBy::Machine)).filter(|w| w.route != Route::Direct)
    }

    /// The way of a call to `host`, without the machine's PAC. ⚠ The answer is kept also when the call that waited for it
    /// has gone: detection can take longer than a call has.
    async fn way(self: &Arc<Self>, host: &str) -> Way {
        let (None, Some(machine)) = (self.by_settings(host), &self.machine) else {
            return self.by_settings(host).unwrap_or_else(Way::direct);
        };
        if let Some(k) = self.ways.lock().unwrap().get(host).filter(|k| Instant::now() < k.until) {
            return k.way.clone();
        }
        let (rules, machine, h) = (self.clone(), machine.clone(), host.to_string());
        let look = blocking(move || {
            let (way, keep) = rules.look(&*machine, &h);
            let now = Instant::now();
            remember(&mut rules.ways.lock().unwrap(), h, Kept { way: way.clone(), until: now + keep }, now);
            way
        });
        look.await.unwrap_or_else(Way::direct)
    }

    /// Ask the machine for the way of `host`, and how long it is kept. Blocks.
    fn look(&self, machine: &dyn Machine, host: &str) -> (Way, Duration) {
        if let Some(way) = self.by_netsh(machine, host) {
            return (way, KEEP);
        }
        // The PAC setup named: what it says holds, DIRECT too. Else WPAD.
        let by = if self.pac.is_some() { NamedBy::SettingPac } else { NamedBy::Network };
        match machine.ask(host, self.pac.as_deref()) {
            Asked::Proxy(list) => (self.through_list(&list, by), KEEP),
            Asked::Direct => (Way::direct(), KEEP),
            Asked::Absent => (Way::direct(), KEEP_ABSENT),
            Asked::Failed => (Way::direct(), KEEP_FAILED),
        }
    }

    /// The way calls to `host` took last, for the log and the status. It asks nothing.
    pub fn last_way(&self, host: &str) -> Option<Way> {
        let host = host.to_ascii_lowercase();
        self.by_settings(&host).or_else(|| self.taken(&host)).or_else(|| self.ways.lock().unwrap().get(&host).map(|k| k.way.clone()))
    }

    /// `host` is the one the supervisor's own calls go to, and `answers` asks it by a way.
    pub(crate) fn global_is(&self, host: &str, answers: impl FnOnce() -> Answers) {
        let mut global = self.global.lock().unwrap();
        if global.as_ref().is_none_or(|g| g.host != host) {
            *global = Some(Global { host: host.to_string(), answers: answers(), reached: false, taken: None });
        }
    }

    /// What asks global, when `host` is it and the machine's PAC may be its way: no setting names another.
    fn asks(&self, host: &str) -> Option<Answers> {
        if self.machine.is_none() || self.pac.is_some() || self.by_settings(host).is_some() {
            return None;
        }
        self.global.lock().unwrap().as_ref().filter(|g| g.host == host).map(|g| g.answers.clone())
    }

    /// The proxy of the machine's PAC, while calls to `host` go through it.
    fn taken(&self, host: &str) -> Option<Way> {
        self.global.lock().unwrap().as_ref().filter(|g| g.host == host).and_then(|g| g.taken.as_ref()).map(|(way, _)| way.clone())
    }

    fn leave_pac(&self, why: &str) {
        if let Some((way, _)) = self.global.lock().unwrap().as_mut().and_then(|g| g.taken.take()) {
            tracing::warn!("calls to global no longer go {}: {why}", way.says());
        }
    }

    /// Whether global answers by `way`.
    async fn answers_by(&self, answers: &Answers, way: Way) -> Result<()> {
        tokio::time::timeout(self.ask_patience, answers(way)).await.unwrap_or_else(|_| Err(anyhow!("no answer within {:?}", self.ask_patience)))
    }

    /// The proxy that the machine's PAC names for global, taken once global itself has answered through it. None: there is
    /// no such PAC, or it names no proxy. `unless_before`: only where global does not answer by the way from before.
    async fn try_pac(self: Arc<Self>, host: String, answers: Answers, unless_before: bool) -> std::result::Result<Way, Option<NotTaken>> {
        let mut tries = self.tries.lock().await;
        if let Some(way) = self.taken(&host) {
            return Ok(way);
        }
        if let Some((why, _)) = tries.failed.as_ref().filter(|(_, until)| Instant::now() < *until) {
            return Err(Some(why.clone()));
        }
        // Most machines have no such PAC, and nothing is asked of global there.
        self.pac_address(&host).await.ok_or(None)?;
        let before = self.way(&host).await;
        if unless_before && self.answers_by(&answers, before.clone()).await.is_ok() {
            return Err(None);
        }
        let way = self.pac_s_proxy(&mut tries.said, &host).await.filter(|way| way.proxy() != before.proxy()).ok_or(None)?;
        if let Err(e) = self.answers_by(&answers, way.clone()).await {
            let why = NotTaken { says: format!("global does not answer {}: {e:#}", way.says()), refused: e.downcast_ref().cloned() };
            tries.failed = Some((why.clone(), Instant::now() + KEEP_FAILED));
            return Err(Some(why));
        }
        tracing::warn!("calls to global go {}: they did not reach it as before that PAC was read", way.says());
        if let Some(g) = self.global.lock().unwrap().as_mut().filter(|g| g.host == host) {
            g.taken = Some((way.clone(), Instant::now() + TRY_BACK));
        }
        Ok(way)
    }

    /// The address of the machine's PAC, where `netsh` does not name the way of `host`.
    async fn pac_address(self: &Arc<Self>, host: &str) -> Option<String> {
        let (rules, machine, host) = (self.clone(), self.machine.clone()?, host.to_string());
        blocking(move || machine.pac().filter(|_| rules.by_netsh(&*machine, &host).is_none())).await.flatten()
    }

    /// The proxy that the machine's PAC names for `host`. One that cannot be read leaves what it said last in force.
    ///
    /// ⚠ Each reading spells the address anew ([`spelled`]), and leaves a copy of the script in Windows' service: so it is
    /// read at most once in [`KEEP`], and not at all while calls reach global.
    async fn pac_s_proxy(self: &Arc<Self>, said: &mut Option<PacSaid>, host: &str) -> Option<Way> {
        let machine = self.machine.clone()?;
        let address = self.pac_address(host).await;
        let last = said.take().filter(|s| Some(&s.address) == address.as_ref());
        let address = address?;
        if let Some(last) = last.as_ref().filter(|s| Instant::now() < s.until) {
            let way = last.way.clone();
            *said = Some(PacSaid { address, way: way.clone(), until: last.until });
            return way;
        }
        let (h, at) = (host.to_string(), spelled(&address, (self.clock)()));
        let (way, keep) = match within(self.pac_patience, move || machine.ask(&h, Some(&at))).await {
            Some(Asked::Proxy(list)) => (Some(self.through_list(&list, NamedBy::MachinePac)).filter(|w| w.route != Route::Direct), KEEP),
            Some(Asked::Direct) => (None, KEEP),
            unread => {
                tracing::warn!("the machine's PAC could not be read");
                (last.and_then(|l| l.way), if unread.is_some() { KEEP_FAILED } else { KEEP })
            }
        };
        *said = Some(PacSaid { address, way: way.clone(), until: Instant::now() + keep });
        way
    }

    /// Carry a call to `host`: `open` opens it by one way.
    ///
    /// ⚠ Only the opening is tried by a second way, never what is sent in it: a request may change something.
    pub async fn carry<T, F, Fut>(self: &Arc<Self>, host: &str, open: F) -> Result<T>
    where
        F: Fn(Way) -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        let host = host.to_ascii_lowercase();
        let before = async { open(self.way(&host).await).await };
        let Some(answers) = self.asks(&host) else {
            return before.await;
        };
        if let Some(pac) = self.taken(&host) {
            self.try_back(&host, &answers);
            return match one_of(self.head_start, open(pac), before).await {
                Ok((t, by_before)) => {
                    if by_before {
                        self.leave_pac("it did not open, and the way from before does");
                    }
                    Ok(t)
                }
                Err((e, _)) => {
                    self.leave_pac(&format!("{e:#}"));
                    Err(e)
                }
            };
        }
        let mut not_taken = None;
        let by_pac = async {
            // ⚠ A task of its own: a call that has no more time leaves what is found to the next one.
            let tried = tokio::spawn(self.clone().try_pac(host.clone(), answers, false)).await;
            match tried.unwrap_or(Err(None)) {
                Ok(way) => open(way).await,
                Err(why) => {
                    not_taken = why;
                    bail!("the machine's PAC is no way")
                }
            }
        };
        let carried = one_of(self.head_start, before, by_pac).await;
        carried.map(|(t, _)| t).map_err(|(e, _)| self.neither(e, not_taken))
    }

    /// The error of a call that no way carried. ⚠ The refusal of the PAC's proxy is its cause only where global was never
    /// reached without that proxy: elsewhere the line is down, and nobody has to do anything about a proxy.
    fn neither(&self, before: anyhow::Error, pac: Option<NotTaken>) -> anyhow::Error {
        let Some(pac) = pac else { return before };
        let reached = self.global.lock().unwrap().as_ref().is_some_and(|g| g.reached);
        match pac.refused.filter(|r| r.cause().is_some() && !reached) {
            Some(refused) => anyhow::Error::from(refused).context(format!("{before:#}; and by the machine's PAC")),
            None => before.context(format!("{}; and as before that PAC was read", pac.says)),
        }
    }

    /// Once in [`TRY_BACK`], beside a call that goes through the machine's PAC's proxy: does global answer by the way from
    /// before again? Then calls go back to it.
    fn try_back(self: &Arc<Self>, host: &str, answers: &Answers) {
        let now = Instant::now();
        match self.global.lock().unwrap().as_mut().and_then(|g| g.taken.as_mut()) {
            Some((_, again)) if *again <= now => *again = now + TRY_BACK,
            _ => return,
        }
        let (rules, host, answers) = (self.clone(), host.to_string(), answers.clone());
        tokio::spawn(async move {
            let before = rules.way(&host).await;
            if rules.answers_by(&answers, before).await.is_ok() {
                rules.leave_pac("global answers by the way from before");
            }
        });
    }

    /// Whether global itself answered a call of the supervisor's. If not, the proxy of the machine's PAC is left; and where
    /// the call went the way from before, that PAC is tried for the next one. The call itself is not repeated.
    pub(crate) fn heard(self: &Arc<Self>, host: &str, global: bool) {
        let Some(answers) = self.asks(host) else { return };
        if global {
            if let Some(g) = self.global.lock().unwrap().as_mut().filter(|g| g.taken.is_none()) {
                g.reached = true;
            }
        } else if self.taken(host).is_some() {
            self.leave_pac("what answered a call is not global");
        } else {
            tokio::spawn(self.clone().try_pac(host.to_string(), answers, true));
        }
    }
}

/// Keep the way of `host`, and let go of every answer that has expired: the cache holds
/// the hosts asked for in the last ten minutes, never every host the API ever called (#784: a master
/// runs for months).
fn remember(cache: &mut HashMap<String, Kept>, host: String, found: Kept, now: Instant) {
    cache.retain(|_, k| now < k.until);
    cache.insert(host, found);
}

/// The OS's trusted roots as one PEM file, for `NODE_EXTRA_CA_CERTS`, with the CA `extra` names
/// (`LGR_SERVER_EXTRA_CA`): the API's own calls to global go out through the same middlebox as the
/// supervisor's, so it trusts the same roots. Returns how many.
pub fn export_os_roots(file: &Path, extra: Option<&Path>) -> Result<usize> {
    let found = rustls_native_certs::load_native_certs();
    for e in &found.errors {
        tracing::warn!(error = %e, "an OS trust store could not be read in full");
    }
    if found.certs.is_empty() {
        bail!("the OS trust store has no roots to give the API");
    }
    let mut ders: Vec<Vec<u8>> = found.certs.iter().map(|c| c.as_ref().to_vec()).collect();
    if let Some(path) = extra {
        ders.extend(crate::https::extra_ca_certs(path)?.iter().map(|c| c.as_ref().to_vec()));
    }
    let mut pem = String::new();
    for cert in &ders {
        let b64 = base64::engine::general_purpose::STANDARD.encode(cert);
        pem.push_str("-----BEGIN CERTIFICATE-----\n");
        for line in b64.as_bytes().chunks(64) {
            pem.push_str(std::str::from_utf8(line).expect("base64 is ASCII"));
            pem.push('\n');
        }
        pem.push_str("-----END CERTIFICATE-----\n");
    }
    let tmp = file.with_extension("tmp");
    std::fs::write(&tmp, pem).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, file).with_context(|| format!("writing {}", file.display()))?;
    Ok(ders.len())
}

/// Read a request or response head: up to and including the blank line, at most 8 KB. Returns the
/// head and whatever came after it.
async fn read_head(s: &mut TcpStream, timeout: Duration) -> Result<(String, Vec<u8>)> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = buf.split_off(end + 4);
            return Ok((String::from_utf8_lossy(&buf).into_owned(), rest));
        }
        if buf.len() > 8192 {
            bail!("a head larger than 8 KB");
        }
        let n = tokio::time::timeout_at(deadline, s.read(&mut chunk)).await.map_err(|_| anyhow!("no complete head within {timeout:?}"))??;
        if n == 0 {
            bail!("the connection closed before its head was complete");
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

async fn answer(s: &mut TcpStream, status: &str, extra: &str, body: &str) {
    let _ = s
        .write_all(format!("HTTP/1.1 {status}\r\n{extra}Content-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes())
        .await;
}

/// A tunnel to `host:port` through an upstream proxy, which `by` named.
///
/// ⚠ Any answer but 200 is a refusal, a redirect too: where it points gets neither the call nor the login.
pub(crate) async fn connect_via(proxy_host: &str, proxy_port: u16, basic: Option<&Login>, by: NamedBy, host: &str, port: u16) -> Result<TcpStream> {
    let mut s = tokio::time::timeout(Duration::from_secs(10), TcpStream::connect((proxy_host, proxy_port)))
        .await
        .map_err(|_| anyhow!("the proxy {proxy_host}:{proxy_port} did not answer within 10 s"))?
        .with_context(|| format!("connecting to the proxy {proxy_host}:{proxy_port}"))?;
    let auth = basic.map(|Login(b)| format!("Proxy-Authorization: Basic {b}\r\n")).unwrap_or_default();
    s.write_all(format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n{auth}\r\n").as_bytes()).await?;
    let (head, _) = read_head(&mut s, Duration::from_secs(15)).await?;
    let status = head.lines().next().unwrap_or("").to_string();
    if status.split_whitespace().nth(1) != Some("200") {
        return Err(ProxyRefused { proxy: format!("{proxy_host}:{proxy_port}"), status, by, login_sent: basic.is_some() }.into());
    }
    Ok(s)
}

async fn tunnel(mut client: TcpStream, secret: Arc<String>, rules: Arc<Rules>) -> Result<()> {
    let (head, early) = read_head(&mut client, Duration::from_secs(10)).await?;
    let mut lines = head.lines();
    let request = lines.next().unwrap_or("");
    let mut parts = request.split_whitespace();
    let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    // The per-boot credential, `Basic base64("lgr:<secret>")`: only the API holds it.
    let expected = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("lgr:{secret}")));
    let given = lines.find_map(|l| l.split_once(':').filter(|(k, _)| k.trim().eq_ignore_ascii_case("proxy-authorization")).map(|(_, v)| v.trim().to_string()));
    let authorised = given.is_some_and(|g| g.len() == expected.len() && g.bytes().zip(expected.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0);
    if !authorised {
        answer(&mut client, "407 Proxy Authentication Required", "Proxy-Authenticate: Basic realm=\"lgr-server\"\r\n", "This proxy carries the LGR API's calls only.").await;
        return Ok(());
    }
    if !method.eq_ignore_ascii_case("CONNECT") {
        answer(&mut client, "501 Not Implemented", "", "Only https:// calls are carried; plain HTTP is not.").await;
        return Ok(());
    }
    let Some((host, port)) = host_port(target, 443) else {
        answer(&mut client, "400 Bad Request", "", "CONNECT needs host:port.").await;
        return Ok(());
    };
    let to = host.as_str();
    let upstream = rules
        .carry(to, |way| async move {
            match &way.route {
                Route::Direct => tokio::time::timeout(Duration::from_secs(10), TcpStream::connect((to, port)))
                    .await
                    .map_err(|_| anyhow!("{to}:{port} did not answer within 10 s"))
                    .and_then(|r| r.with_context(|| format!("connecting to {to}:{port}"))),
                Route::Proxy { host: ph, port: pp, basic } => connect_via(ph, *pp, basic.as_ref(), way.by, to, port).await,
            }
        })
        .await;
    let mut upstream = match upstream {
        Ok(u) => u,
        Err(e) => {
            let way = rules.last_way(&host).map(|w| w.says()).unwrap_or_default();
            tracing::warn!(%host, port, %way, error = %format!("{e:#}"), "an outbound call could not be carried");
            answer(&mut client, "502 Bad Gateway", "", &format!("{e:#}")).await;
            return Ok(());
        }
    };
    client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await?;
    if !early.is_empty() {
        upstream.write_all(&early).await?;
    }
    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    Ok(())
}

/// Carry the API's CONNECTs on `listener` until aborted.
pub async fn serve(listener: TcpListener, secret: String, rules: Arc<Rules>) {
    let secret = Arc::new(secret);
    loop {
        let Ok((client, _)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(50)).await;
            continue;
        };
        let (secret, rules) = (secret.clone(), rules.clone());
        tokio::spawn(async move {
            if let Err(e) = tunnel(client, secret, rules).await {
                tracing::debug!(error = %format!("{e:#}"), "an egress connection ended badly");
            }
        });
    }
}

/// The proxy URL the API is given: `http://lgr:<secret>@127.0.0.1:<port>`.
pub fn proxy_url(port: u16, secret: &str) -> String {
    format!("http://lgr:{secret}@127.0.0.1:{port}")
}

#[cfg(windows)]
mod winhttp {
    use super::{Asked, Machine};
    use windows_sys::Win32::Foundation::{GetLastError, GlobalFree};
    use windows_sys::Win32::Networking::WinHttp::*;
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ};

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Read a WinHTTP-allocated string and free it.
    unsafe fn take(p: windows_sys::core::PWSTR) -> Option<String> {
        if p.is_null() {
            return None;
        }
        let mut len = 0;
        while *p.add(len) != 0 {
            len += 1;
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(p, len));
        GlobalFree(p.cast());
        Some(s)
    }

    /// How many WinHTTP sessions this process has opened: one, ever (see [`session`]).
    pub(super) static OPENED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    /// The one WinHTTP session the WPAD lookups ask through, for the life of the process. WinHTTP's
    /// handles are thread-safe, so lookups on two blocking threads may share it.
    ///
    /// ⚠ Never a session per lookup (#784). Each `WinHttpOpen` + `WinHttpCloseHandle` pair keeps
    /// about 1.5 KB of private memory inside winhttp.dll: measured on Windows 11, 1,500 pairs grew
    /// it by 2.2 MB at a steady rate, and 30 s idle gave back a tenth, while the Rust heap stayed
    /// flat. The same lookups through one kept session stayed flat once warmed up. A master looks
    /// each host up again every one to ten minutes, for months.
    fn session() -> Option<*mut std::ffi::c_void> {
        static SESSION: std::sync::Mutex<usize> = std::sync::Mutex::new(0);
        let mut kept = SESSION.lock().unwrap_or_else(|p| p.into_inner());
        if *kept == 0 {
            let agent = wide("lgr-server");
            // SAFETY: a NUL-terminated agent name; the handle is kept until the process ends.
            *kept = unsafe { WinHttpOpen(agent.as_ptr(), WINHTTP_ACCESS_TYPE_NO_PROXY, std::ptr::null(), std::ptr::null(), 0) } as usize;
            if *kept != 0 {
                OPENED.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
        }
        (*kept != 0).then_some(*kept as *mut std::ffi::c_void)
    }

    /// Where a policy says whose the proxy settings are: `ProxySettingsPerUser` = 0, the machine's.
    const POLICY: &str = r"SOFTWARE\Policies\Microsoft\Windows\CurrentVersion\Internet Settings";
    /// The machine's own, in force only with that policy.
    const SETTINGS: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Internet Settings";

    /// The machine's PAC address ("Use setup script") under `root`, when the proxy is the machine's and not each user's.
    pub(super) fn machine_pac(root: HKEY, policy: &str, settings: &str) -> Option<String> {
        let (mut per_user, mut size) = (1u32, 4u32);
        // SAFETY: NUL-terminated names, and a DWORD of `size` bytes to write.
        let rc = unsafe { RegGetValueW(root, wide(policy).as_ptr(), wide("ProxySettingsPerUser").as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut per_user as *mut u32).cast(), &mut size) };
        if rc != 0 || per_user != 0 {
            return None;
        }
        // An address longer than this is none.
        let mut buf = [0u16; 2084];
        let mut size = (buf.len() * 2) as u32;
        // SAFETY: NUL-terminated names, and `buf` holds `size` bytes; what is written ends with a NUL.
        let rc = unsafe { RegGetValueW(root, wide(settings).as_ptr(), wide("AutoConfigURL").as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut size) };
        if rc != 0 {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..end]).trim().to_string()).filter(|url| !url.is_empty())
    }

    pub(super) struct ThisMachine;

    impl Machine for ThisMachine {
        fn fixed(&self) -> Option<(String, Vec<String>)> {
            // SAFETY: WinHTTP fills `info`, and its two strings are ours to free.
            unsafe {
                let mut info: WINHTTP_PROXY_INFO = std::mem::zeroed();
                if WinHttpGetDefaultProxyConfiguration(&mut info) == 0 {
                    return None;
                }
                let proxy = take(info.lpszProxy);
                let bypass = take(info.lpszProxyBypass).map(|b| b.split([';', ' ']).map(String::from).collect()).unwrap_or_default();
                (info.dwAccessType == WINHTTP_ACCESS_TYPE_NAMED_PROXY).then(|| (proxy.unwrap_or_default(), bypass))
            }
        }

        fn pac(&self) -> Option<String> {
            machine_pac(HKEY_LOCAL_MACHINE, POLICY, SETTINGS)
        }

        fn ask(&self, host: &str, pac: Option<&str>) -> Asked {
            let Some(session) = session() else {
                return Asked::Failed;
            };
            let url = wide(&format!("https://{host}/"));
            let pac_w = pac.map(wide);
            // SAFETY: the strings live to the end of the call; WinHTTP fills `found`, whose strings are ours to free.
            unsafe {
                let mut options: WINHTTP_AUTOPROXY_OPTIONS = std::mem::zeroed();
                options.dwFlags = if pac_w.is_some() { WINHTTP_AUTOPROXY_CONFIG_URL } else { WINHTTP_AUTOPROXY_AUTO_DETECT };
                options.dwAutoDetectFlags = WINHTTP_AUTO_DETECT_TYPE_DHCP | WINHTTP_AUTO_DETECT_TYPE_DNS_A;
                options.lpszAutoConfigUrl = pac_w.as_ref().map_or(std::ptr::null(), |w| w.as_ptr());
                options.fAutoLogonIfChallenged = 1;
                let mut found: WINHTTP_PROXY_INFO = std::mem::zeroed();
                if WinHttpGetProxyForUrl(session, url.as_ptr(), &mut options, &mut found) == 0 {
                    return if GetLastError() == ERROR_WINHTTP_AUTODETECTION_FAILED { Asked::Absent } else { Asked::Failed };
                }
                let proxy = take(found.lpszProxy);
                let _ = take(found.lpszProxyBypass);
                match proxy {
                    Some(list) if found.dwAccessType == WINHTTP_ACCESS_TYPE_NAMED_PROXY => Asked::Proxy(list),
                    _ => Asked::Direct,
                }
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// #784: an API that calls a new host every minute for months leaves the cache holding the last
    /// ten minutes' hosts, never all of them.
    #[test]
    fn the_route_cache_lets_go_of_expired_answers() {
        let mut cache = HashMap::new();
        let start = Instant::now();
        for minute in 0..10_000u64 {
            let now = start + Duration::from_secs(60 * minute);
            remember(&mut cache, format!("host-{minute}.example"), Kept { way: Way::direct(), until: now + Duration::from_secs(600) }, now);
            assert!(cache.len() <= 10, "minute {minute}: {} answers kept", cache.len());
        }
        // An answer that has not expired is still there, and asked again it is replaced, not doubled.
        let now = start + Duration::from_secs(60 * 10_000);
        remember(&mut cache, "host-9999.example".into(), Kept { way: Way::direct(), until: now + Duration::from_secs(600) }, now);
        assert!(cache.contains_key("host-9998.example"));
        assert_eq!(cache.keys().filter(|k| k.as_str() == "host-9999.example").count(), 1);
    }

    /// #784: every WPAD lookup goes through the one session the process keeps (a session opened and
    /// closed per lookup leaks inside winhttp.dll).
    #[cfg(windows)]
    #[test]
    fn every_wpad_lookup_shares_one_winhttp_session() {
        for host in ["lgrai.app", "example.com", "lgrai.app"].iter().cycle().take(30) {
            let _ = winhttp::ThisMachine.ask(host, None);
        }
        assert!(winhttp::OPENED.load(std::sync::atomic::Ordering::Relaxed) <= 1);
    }

    #[test]
    fn winhttp_proxy_lists_are_read_for_https() {
        assert_eq!(parse_proxy_list("proxy.corp:8080"), Some(("proxy.corp".into(), 8080)));
        assert_eq!(parse_proxy_list("a:3128; b:3128"), Some(("a".into(), 3128)));
        assert_eq!(parse_proxy_list("http=a:80;https=b:8443"), Some(("b".into(), 8443)));
        assert_eq!(parse_proxy_list("http=a:80;socks=c:1080"), None);
        assert_eq!(parse_proxy_list("http://proxy.corp:8080/"), Some(("proxy.corp".into(), 8080)));
        assert_eq!(parse_proxy_list(""), None);
    }

    #[test]
    fn the_bypass_list_reads_as_winhttp_writes_it() {
        let b: Vec<String> = ["<local>", "*.corp.lan", "10.*", ".shop.lan", "exact.example"].iter().map(|s| s.to_string()).collect();
        for direct in ["intranet", "a.corp.lan", "10.1.2.3", "x.shop.lan", "EXACT.example"] {
            assert!(bypassed(direct, &b), "{direct}");
        }
        for proxied in ["lgrai.app", "corp.lan.evil.example", "110.1.2.3", "sub.exact.example"] {
            assert!(!bypassed(proxied, &b), "{proxied}");
        }
    }

    #[test]
    fn the_explicit_proxy_comes_from_setup_with_its_credential() {
        let op = BTreeMap::from([
            ("EGRESS_PROXY".to_string(), "http://proxy.corp:3128".to_string()),
            ("EGRESS_PROXY_AUTH".to_string(), "shop:pa ss".to_string()),
        ]);
        let rules = Rules::from_operator(&op).unwrap();
        assert_eq!(rules.explicit, Some(Way { route: Route::Proxy { host: "proxy.corp".into(), port: 3128, basic: Some(Login::of("shop:pa ss")) }, by: NamedBy::Setting }));
        assert!(Rules::from_operator(&BTreeMap::from([("EGRESS_PROXY".to_string(), "http://:x".to_string())])).is_err());
    }

    #[test]
    fn the_os_roots_are_exported_as_pem() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("os-roots.pem");
        let n = export_os_roots(&file, None).unwrap();
        assert!(n > 10, "only {n} roots");
        let text = std::fs::read_to_string(&file).unwrap();
        assert_eq!(text.matches("-----BEGIN CERTIFICATE-----").count(), n);
    }

    #[test]
    fn the_extra_ca_joins_the_exported_roots_and_a_missing_one_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let mut p = rcgen::CertificateParams::new(vec![]).unwrap();
        p.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        p.distinguished_name.push(rcgen::DnType::CommonName, "a shop's middlebox");
        let ca = p.self_signed(&rcgen::KeyPair::generate().unwrap()).unwrap().pem();
        let extra = dir.path().join("extra.pem");
        std::fs::write(&extra, &ca).unwrap();
        let file = dir.path().join("os-roots.pem");
        let os = export_os_roots(&file, None).unwrap();
        assert_eq!(export_os_roots(&file, Some(&extra)).unwrap(), os + 1);
        let text = std::fs::read_to_string(&file).unwrap();
        let body: String = ca.lines().filter(|l| !l.starts_with("-----")).collect();
        let exported: String = text.lines().filter(|l| !l.starts_with("-----")).collect();
        assert!(exported.ends_with(&body), "the middlebox's CA is the last root");
        assert!(export_os_roots(&file, Some(&dir.path().join("missing.pem"))).is_err());
    }

    // ── End to end over real sockets ─────────────────────────────────────────────────────────────

    /// A TCP echo standing in for an internet host.
    async fn echo_host() -> u16 {
        let l = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let (mut s, _) = l.accept().await.unwrap();
                tokio::spawn(async move {
                    let mut buf = [0u8; 64];
                    if let Ok(n) = s.read(&mut buf).await {
                        let _ = s.write_all(&buf[..n]).await;
                    }
                });
            }
        });
        port
    }

    async fn egress(rules: Rules) -> u16 {
        let l = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(serve(l, "per-boot".into(), Arc::new(rules)));
        port
    }

    fn auth() -> String {
        format!("Proxy-Authorization: Basic {}\r\n", base64::engine::general_purpose::STANDARD.encode("lgr:per-boot"))
    }

    /// Send a head; return the status line and the open stream.
    async fn ask(port: u16, head: &str) -> (String, TcpStream) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(head.as_bytes()).await.unwrap();
        let (reply, _) = read_head(&mut s, Duration::from_secs(10)).await.unwrap();
        (reply.lines().next().unwrap_or("").to_string(), s)
    }

    #[tokio::test]
    async fn a_connect_with_the_credential_becomes_a_tunnel() {
        let host = echo_host().await;
        let proxy = egress(Rules::from_operator(&BTreeMap::new()).unwrap()).await;
        let (status, mut s) = ask(proxy, &format!("CONNECT 127.0.0.1:{host} HTTP/1.1\r\nHost: 127.0.0.1:{host}\r\n{}\r\n", auth())).await;
        assert_eq!(status, "HTTP/1.1 200 Connection Established");
        s.write_all(b"ping").await.unwrap();
        let mut echo = [0u8; 4];
        s.read_exact(&mut echo).await.unwrap();
        assert_eq!(&echo, b"ping");
    }

    #[tokio::test]
    async fn without_the_credential_or_with_plain_http_nothing_is_carried() {
        let host = echo_host().await;
        let proxy = egress(Rules::from_operator(&BTreeMap::new()).unwrap()).await;
        let (status, _) = ask(proxy, &format!("CONNECT 127.0.0.1:{host} HTTP/1.1\r\n\r\n")).await;
        assert!(status.starts_with("HTTP/1.1 407"), "{status}");
        let wrong = format!("Proxy-Authorization: Basic {}\r\n", base64::engine::general_purpose::STANDARD.encode("lgr:guessed"));
        let (status, _) = ask(proxy, &format!("CONNECT 127.0.0.1:{host} HTTP/1.1\r\n{wrong}\r\n")).await;
        assert!(status.starts_with("HTTP/1.1 407"), "{status}");
        let (status, _) = ask(proxy, &format!("GET http://127.0.0.1:{host}/ HTTP/1.1\r\n{}\r\n", auth())).await;
        assert!(status.starts_with("HTTP/1.1 501"), "{status}");
    }

    #[tokio::test]
    async fn an_explicit_upstream_proxy_carries_the_tunnel_and_a_refusal_is_a_502() {
        let host = echo_host().await;
        // The upstream: this same proxy, whose credential the explicit route then carries.
        let upstream = egress(Rules::from_operator(&BTreeMap::new()).unwrap()).await;
        let op = BTreeMap::from([
            ("EGRESS_PROXY".to_string(), format!("127.0.0.1:{upstream}")),
            ("EGRESS_PROXY_AUTH".to_string(), "lgr:per-boot".to_string()),
        ]);
        let proxy = egress(Rules::from_operator(&op).unwrap()).await;
        let (status, mut s) = ask(proxy, &format!("CONNECT 127.0.0.1:{host} HTTP/1.1\r\n{}\r\n", auth())).await;
        assert_eq!(status, "HTTP/1.1 200 Connection Established");
        s.write_all(b"pong").await.unwrap();
        let mut echo = [0u8; 4];
        s.read_exact(&mut echo).await.unwrap();
        assert_eq!(&echo, b"pong");

        // An upstream that wants a credential we do not have: the API is told why.
        let op = BTreeMap::from([("EGRESS_PROXY".to_string(), format!("127.0.0.1:{upstream}"))]);
        let proxy = egress(Rules::from_operator(&op).unwrap()).await;
        let (status, _) = ask(proxy, &format!("CONNECT 127.0.0.1:{host} HTTP/1.1\r\n{}\r\n", auth())).await;
        assert!(status.starts_with("HTTP/1.1 502"), "{status}");
    }

    // ── What the machine says of its proxy (#1848, #1849) ───────────────────────────────────────

    /// What WinHTTP and the registry would say, and what was asked of them.
    #[derive(Default)]
    struct Said {
        fixed: Option<(String, Vec<String>)>,
        pac: Mutex<Option<String>>,
        /// By PAC address; WPAD's under "".
        answers: Mutex<HashMap<String, Asked>>,
        /// How long the PAC takes to answer.
        slow: Duration,
        asked: Mutex<Vec<String>>,
    }

    impl Machine for Said {
        fn fixed(&self) -> Option<(String, Vec<String>)> {
            self.fixed.clone()
        }
        fn pac(&self) -> Option<String> {
            self.pac.lock().unwrap().clone()
        }
        fn ask(&self, _host: &str, pac: Option<&str>) -> Asked {
            let of = plain(pac.unwrap_or(""));
            self.asked.lock().unwrap().push(of.clone());
            if pac.is_some() {
                std::thread::sleep(self.slow);
            }
            self.answers.lock().unwrap().get(&of).cloned().unwrap_or(Asked::Absent)
        }
    }

    const PAC: &str = "http://pac.corp/proxy.pac";

    /// The address of a spelling of [`PAC`], for a double that answers by address; any other address as it is.
    fn plain(at: &str) -> String {
        if (0..4096).any(|n| spelled(PAC, n) == at) { PAC.into() } else { at.into() }
    }

    #[test]
    fn an_address_is_spelled_anew_and_stays_the_same_address() {
        assert_eq!(spelled("http://pac.corp/proxy.pac", 0), "http://pac.corp:80/proxy.pac");
        assert_eq!(spelled("HTTPS://Pac.corp:8443/a?b=c:1", 0), "https://Pac.corp:8443/a?b=c:1");
        assert_eq!(spelled("https://pac.corp?x", 0b10_0101), "HtTps://pac.corp:00443?x");
        assert_eq!(spelled("http://[fd00::1]/p", 16), "http://[fd00::1]:080/p");
        assert_eq!(spelled("http://[fd00::1]:81/p", 16), "http://[fd00::1]:081/p");
        assert_eq!(spelled("http://pac.corp", 1), "Http://pac.corp:80");
        for not_http in ["file://C:/p.pac", "pac.corp/p.pac", ""] {
            assert_eq!(spelled(not_http, 7), not_http);
        }
        let all: std::collections::HashSet<String> = (0..4096).map(|n| spelled(PAC, n)).collect();
        assert_eq!(all.len(), 4096);
        assert_eq!(spelled(PAC, 4096), spelled(PAC, 0));
    }

    fn said(pac: Option<&str>, answers: &[(&str, Asked)]) -> Said {
        Said { pac: Mutex::new(pac.map(String::from)), answers: Mutex::new(answers.iter().map(|(k, v)| (k.to_string(), v.clone())).collect()), ..Said::default() }
    }

    fn named(list: &str) -> Asked {
        Asked::Proxy(list.to_string())
    }

    type Settings<'a> = Vec<(&'a str, &'a str)>;

    fn settings(of: &[(&str, &str)]) -> BTreeMap<String, String> {
        of.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    /// The rules of a machine whose PAC names `pac`, on a network whose WPAD names `wpad`, with short patiences.
    pub(crate) fn pac_and_wpad(pac: &str, wpad: &str) -> Arc<Rules> {
        let machine = said(Some(PAC), &[(PAC, named(pac)), ("", named(wpad))]);
        let mut rules = Rules::on(&settings(&[]), Some(Arc::new(machine))).unwrap();
        assert_eq!((rules.head_start, rules.ask_patience, rules.pac_patience), (HEAD_START, ASK_PATIENCE, PAC_PATIENCE));
        (rules.head_start, rules.ask_patience) = (Duration::from_millis(400), Duration::from_millis(600));
        Arc::new(rules)
    }

    /// Ten minutes later: the way from before is due to be tried again, and what failed may be tried again.
    pub(crate) async fn ten_minutes_later(rules: &Rules) {
        if let Some((_, again)) = rules.global.lock().unwrap().as_mut().and_then(|g| g.taken.as_mut()) {
            *again = Instant::now();
        }
        rules.tries.lock().await.failed = None;
    }

    /// Windows' service holds no copy of the PAC's script because of `rules`.
    pub(crate) async fn pac_unread(rules: &Rules) -> bool {
        rules.tries.lock().await.said.is_none()
    }

    /// `host` is global, and answers by the ways that `by` says yes to.
    fn global_at(rules: &Rules, host: &str, by: impl Fn(&Way) -> bool + Send + Sync + 'static) {
        rules.global_is(host, || {
            Arc::new(move |way| {
                let yes = by(&way);
                Box::pin(async move { if yes { Ok(()) } else { Err(anyhow!("not global")) } })
            })
        });
    }

    /// The way that a call to lgrai.app is opened by, where only `opens` opens; global answers by it too.
    async fn goes(rules: &Arc<Rules>, opens: Option<&'static str>) -> Option<Way> {
        let is = move |way: &Way| way.proxy().as_deref() == opens;
        global_at(rules, "lgrai.app", is);
        rules.carry("LGRAI.app", |way| async move { if is(&way) { Ok(way) } else { Err(anyhow!("closed")) } }).await.ok()
    }

    fn rules_on(of: &[(&str, &str)], machine: Said) -> (Arc<Rules>, Arc<Said>) {
        let machine = Arc::new(machine);
        (Arc::new(Rules::on(&settings(of), Some(machine.clone())).unwrap()), machine)
    }

    /// The table of #1848: the way of a call is the one from before the machine's PAC was read, whatever that PAC says.
    /// Where nothing opens by that way, the PAC's proxy is taken, if no setting or `netsh` says otherwise.
    #[tokio::test]
    async fn the_way_out_is_the_one_from_before_and_the_machine_s_pac_only_where_that_does_not_open() {
        let fixed = |bypass: &[&str]| Some(("fixed:1".to_string(), bypass.iter().map(|b| b.to_string()).collect::<Vec<_>>()));
        let elsewhere = [(PAC, named("pac:3")), ("http://mine/p.pac", named("mine:2")), ("", named("wpad:4"))];
        let mine = vec![("EGRESS_PAC", "http://mine/p.pac")];
        let mine_says = |a: Asked| said(Some(PAC), &[(PAC, named("pac:3")), ("http://mine/p.pac", a), ("", named("wpad:4"))]);
        // What, the settings, the machine; the proxy as before and who named it; whether the PAC's proxy may stand in.
        type Row<'a> = (&'a str, Settings<'a>, Box<dyn Fn() -> Said + 'a>, Option<&'static str>, NamedBy, bool);
        let rows: Vec<Row> = vec![
            ("nothing is named", vec![], Box::new(|| said(None, &[])), None, NamedBy::Nobody, false),
            ("EGRESS_PROXY, over all else", vec![("EGRESS_PROXY", "set:9")], Box::new(|| Said { fixed: fixed(&[]), ..said(Some(PAC), &elsewhere) }), Some("set:9"), NamedBy::Setting, false),
            ("EGRESS_BYPASS, over all else", vec![("EGRESS_PROXY", "set:9"), ("EGRESS_BYPASS", "lgrai.app")], Box::new(|| said(Some(PAC), &elsewhere)), None, NamedBy::Nobody, false),
            ("netsh, over every PAC", mine.clone(), Box::new(|| Said { fixed: fixed(&[]), ..said(Some(PAC), &elsewhere) }), Some("fixed:1"), NamedBy::Machine, false),
            ("netsh alone", vec![], Box::new(|| Said { fixed: fixed(&[]), ..said(Some(PAC), &elsewhere) }), Some("fixed:1"), NamedBy::Machine, false),
            ("netsh's bypass", vec![], Box::new(|| Said { fixed: fixed(&["*.app"]), ..said(Some(PAC), &elsewhere) }), None, NamedBy::Nobody, false),
            ("EGRESS_PAC, over the machine's", mine.clone(), Box::new(|| said(Some(PAC), &elsewhere)), Some("mine:2"), NamedBy::SettingPac, false),
            ("EGRESS_PAC that says DIRECT", mine.clone(), Box::new(|| mine_says(Asked::Direct)), None, NamedBy::Nobody, false),
            ("EGRESS_PAC that cannot be read", mine.clone(), Box::new(|| mine_says(Asked::Failed)), None, NamedBy::Nobody, false),
            ("WPAD", vec![], Box::new(|| said(None, &elsewhere)), Some("wpad:4"), NamedBy::Network, false),
            ("the machine's PAC names a proxy, WPAD another", vec![], Box::new(|| said(Some(PAC), &elsewhere)), Some("wpad:4"), NamedBy::Network, true),
            ("... and there is no WPAD", vec![], Box::new(|| said(Some(PAC), &[(PAC, named("pac:3"))])), None, NamedBy::Nobody, true),
            ("... and says DIRECT", vec![], Box::new(|| said(Some(PAC), &[(PAC, Asked::Direct)])), None, NamedBy::Nobody, false),
            ("... and has a proxy for http alone", vec![], Box::new(|| said(Some(PAC), &[(PAC, named("http=pac:3"))])), None, NamedBy::Nobody, false),
            ("... and cannot be read", vec![], Box::new(|| said(Some(PAC), &[(PAC, Asked::Failed), ("", named("wpad:4"))])), Some("wpad:4"), NamedBy::Network, false),
        ];
        for (what, of, machine, proxy, by, pac) in rows {
            let (rules, asked) = rules_on(&of, machine());
            let way = goes(&rules, proxy).await.unwrap_or_else(|| panic!("{what}"));
            assert_eq!((way.proxy().as_deref(), way.by), (proxy, by), "{what}");
            assert_eq!(rules.last_way("LGRAI.app"), Some(way), "{what}");
            assert!(!asked.asked.lock().unwrap().contains(&PAC.to_string()), "{what}: a call that goes leaves the PAC unread");
            // Nothing but the PAC's proxy opens.
            let (rules, _) = rules_on(&of, machine());
            assert_eq!(goes(&rules, Some("pac:3")).await.map(|w| w.by), pac.then_some(NamedBy::MachinePac), "{what}");
            // Another host than global never goes by it.
            let other = rules.carry("vies.example", |way| async move { if way.by == NamedBy::MachinePac { Ok(()) } else { Err(anyhow!("closed")) } });
            assert!(other.await.is_err(), "{what}");
        }
    }

    #[tokio::test]
    async fn the_login_goes_to_a_proxy_an_administrator_named_and_never_to_one_found_on_the_network() {
        let login = ("EGRESS_PROXY_AUTH", "shop:secret");
        let fixed = Some(("fixed:1".to_string(), vec![]));
        let both = || said(Some(PAC), &[(PAC, named("pac:3")), ("", named("wpad:4"))]);
        let rows: Vec<(Settings, Said, &'static str, NamedBy, bool)> = vec![
            (vec![login, ("EGRESS_PROXY", "set:9")], said(None, &[]), "set:9", NamedBy::Setting, true),
            (vec![login], Said { fixed, ..Said::default() }, "fixed:1", NamedBy::Machine, true),
            (vec![login, ("EGRESS_PAC", PAC)], said(None, &[(PAC, named("pac:3"))]), "pac:3", NamedBy::SettingPac, true),
            (vec![login], both(), "pac:3", NamedBy::MachinePac, true),
            // The machine's PAC is there, and it is WPAD that names the proxy.
            (vec![login], both(), "wpad:4", NamedBy::Network, false),
        ];
        for (of, machine, opens, by, given) in rows {
            let (rules, _) = rules_on(&of, machine);
            let way = goes(&rules, Some(opens)).await.unwrap();
            assert_eq!(way.by, by);
            let Route::Proxy { basic, .. } = &way.route else { panic!("{by:?}: no proxy") };
            assert_eq!(*basic, given.then(|| Login::of("shop:secret")), "{by:?}");
            // And nothing that prints a way prints the login.
            for text in [format!("{way:?}"), way.says(), format!("{:?}", way.proxy())] {
                assert!(!text.contains("secret") && !text.contains(&Login::of("shop:secret").0), "{text}");
            }
        }
    }

    #[test]
    fn a_login_written_into_the_proxy_s_address_is_neither_used_nor_said() {
        let rules = Rules::on(&settings(&[("EGRESS_PROXY", "http://shop:pa@ss@proxy.corp:3128")]), None).unwrap();
        assert_eq!(rules.explicit, Some(Way { route: Route::Proxy { host: "proxy.corp".into(), port: 3128, basic: None }, by: NamedBy::Setting }));
        let e = Rules::on(&settings(&[("EGRESS_PROXY", "shop:secret@proxy.corp:x")]), None).err().unwrap();
        assert!(!format!("{e:#}").contains("secret"), "{e:#}");
    }

    fn pac_readings(machine: &Said) -> usize {
        machine.asked.lock().unwrap().iter().filter(|a| *a == PAC).count()
    }

    #[tokio::test]
    async fn a_pac_that_gives_no_answer_holds_one_call_for_its_patience_and_the_others_not_at_all() {
        let machine = Arc::new(Said { slow: Duration::from_secs(3), ..said(Some(PAC), &[(PAC, named("pac:3"))]) });
        let mut rules = Rules::on(&settings(&[]), Some(machine.clone())).unwrap();
        rules.pac_patience = Duration::from_millis(200);
        let rules = Arc::new(rules);
        let started = Instant::now();
        for _ in 0..4 {
            assert!(goes(&rules, Some("pac:3")).await.is_none());
        }
        assert!(started.elapsed() < Duration::from_secs(1), "{:?}", started.elapsed());
        assert_eq!(pac_readings(&machine), 1);
        // It is read again five minutes later, not sooner.
        let until = rules.tries.lock().await.said.as_ref().unwrap().until;
        assert!(until > Instant::now() + KEEP - Duration::from_secs(5) && until < Instant::now() + KEEP);
    }

    /// Windows holds a script by the text of its address, across a restart of the server: so does this double.
    #[derive(Default)]
    struct Held {
        script: Mutex<Option<&'static str>>,
        address: Mutex<&'static str>,
        held: Mutex<HashMap<String, Asked>>,
    }

    impl Machine for Held {
        fn fixed(&self) -> Option<(String, Vec<String>)> {
            None
        }
        fn pac(&self) -> Option<String> {
            Some(self.address.lock().unwrap().to_string())
        }
        fn ask(&self, _host: &str, pac: Option<&str>) -> Asked {
            let Some(at) = pac else { return Asked::Absent };
            let now = self.script.lock().unwrap().map_or(Asked::Failed, named);
            self.held.lock().unwrap().entry(at.to_string()).or_insert(now).clone()
        }
    }

    fn held(script: &'static str) -> Arc<Held> {
        Arc::new(Held { script: Mutex::new(Some(script)), address: Mutex::new(PAC), ..Held::default() })
    }

    /// A start of the server at `clock`.
    fn started(machine: &Arc<Held>, clock: u64) -> Arc<Rules> {
        let mut rules = Rules::on(&settings(&[]), Some(machine.clone())).unwrap();
        rules.clock = Box::new(move || clock);
        Arc::new(rules)
    }

    async fn readable_again(rules: &Rules) {
        let mut tries = rules.tries.lock().await;
        tries.failed = None;
        tries.said.iter_mut().for_each(|s| s.until = Instant::now());
    }

    #[tokio::test]
    async fn a_script_that_changed_counts_after_a_restart_and_while_the_server_runs() {
        let machine = held("old:1");
        assert!(goes(&started(&machine, 7), Some("new:2")).await.is_none());
        *machine.script.lock().unwrap() = Some("new:2");
        assert_eq!(goes(&started(&machine, 8), Some("new:2")).await.unwrap().proxy().as_deref(), Some("new:2"));
        // The clock of a server is the machine's, not the process's: two steps apart are two spellings.
        let (one, other) = ((Rules::on(&settings(&[]), None).unwrap().clock)(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() / 10);
        assert!(other - one <= 1, "{one} {other}");
        // While it runs: the proxy it went through is gone, and the script names another. It is read once in five minutes.
        let rules = started(&machine, 9);
        assert!(goes(&rules, Some("new:2")).await.is_some());
        *machine.script.lock().unwrap() = Some("third:3");
        let mut rules = Arc::into_inner(rules).unwrap();
        (rules.clock, rules.global) = (Box::new(|| 10), Mutex::default());
        let rules = Arc::new(rules);
        assert!(goes(&rules, Some("third:3")).await.is_none());
        readable_again(&rules).await;
        assert_eq!(goes(&rules, Some("third:3")).await.unwrap().proxy().as_deref(), Some("third:3"));
    }

    #[tokio::test]
    async fn a_pac_that_was_read_and_then_cannot_be_leaves_what_it_said_in_force_for_its_own_address() {
        let machine = held("pac:3");
        let rules = started(&machine, 1);
        assert!(goes(&rules, Some("pac:3")).await.is_some());
        *machine.script.lock().unwrap() = None;
        machine.held.lock().unwrap().clear();
        rules.leave_pac("a test");
        readable_again(&rules).await;
        assert!(goes(&rules, Some("pac:3")).await.is_some());
        let until = rules.tries.lock().await.said.as_ref().unwrap().until;
        assert!(until <= Instant::now() + KEEP_FAILED);
        *machine.address.lock().unwrap() = "http://other.corp/p.pac";
        rules.leave_pac("a test");
        assert!(goes(&rules, Some("pac:3")).await.is_none());
    }

    /// ⚠ Each reading leaves a copy of the script in Windows' service.
    #[tokio::test]
    async fn the_pac_is_read_once_in_five_minutes_at_most_and_a_proxy_that_failed_is_left_alone_for_one() {
        let (rules, machine) = rules_on(&[], said(Some(PAC), &[(PAC, named("pac:3"))]));
        let asked = Arc::new(Mutex::new(0));
        let count = asked.clone();
        global_at(&rules, "lgrai.app", move |_| {
            *count.lock().unwrap() += 1;
            false
        });
        for _ in 0..5 {
            assert!(rules.carry("lgrai.app", |_| async { Err::<(), _>(anyhow!("closed")) }).await.is_err());
        }
        assert_eq!((pac_readings(&machine), *asked.lock().unwrap()), (1, 1));
        rules.tries.lock().await.failed = None;
        assert!(rules.carry("lgrai.app", |_| async { Err::<(), _>(anyhow!("closed")) }).await.is_err());
        assert_eq!((pac_readings(&machine), *asked.lock().unwrap()), (1, 2));
    }

    /// A proxy that answers every CONNECT with `head`, echoes after a 200, and keeps the heads it was sent.
    async fn proxy_that_says(head: &'static str) -> (u16, Arc<Mutex<Vec<String>>>) {
        let l = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        let heads = Arc::new(Mutex::new(vec![]));
        let kept = heads.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let kept = kept.clone();
                tokio::spawn(async move {
                    let Ok((asked, _)) = read_head(&mut s, Duration::from_secs(5)).await else { return };
                    kept.lock().unwrap().push(asked);
                    let _ = s.write_all(head.as_bytes()).await;
                    let mut buf = [0u8; 64];
                    if let Ok(n) = s.read(&mut buf).await {
                        let _ = s.write_all(&buf[..n]).await;
                    }
                });
            }
        });
        (port, heads)
    }

    const OK: &str = "HTTP/1.1 200 OK\r\n\r\n";

    /// A CONNECT through the supervisor's egress, on `rules`: the status line, and what came back of "ping".
    async fn call(rules: &Arc<Rules>, port: u16) -> (String, String) {
        call_to(rules, &format!("127.0.0.1:{port}")).await
    }

    async fn call_to(rules: &Arc<Rules>, host_port: &str) -> (String, String) {
        let l = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let egress = l.local_addr().unwrap().port();
        let serving = tokio::spawn(serve(l, "per-boot".into(), rules.clone()));
        let mut s = TcpStream::connect(("127.0.0.1", egress)).await.unwrap();
        s.write_all(format!("CONNECT {host_port} HTTP/1.1\r\n{}\r\n", auth()).as_bytes()).await.unwrap();
        let (head, mut rest) = read_head(&mut s, Duration::from_secs(20)).await.unwrap();
        if head.starts_with("HTTP/1.1 200") {
            s.write_all(b"ping").await.unwrap();
            let mut buf = [0u8; 16];
            let n = s.read(&mut buf).await.unwrap();
            rest.extend_from_slice(&buf[..n]);
        } else {
            let _ = s.read_to_end(&mut rest).await;
        }
        serving.abort();
        (head.lines().next().unwrap_or("").to_string(), String::from_utf8_lossy(&rest).into_owned())
    }

    #[tokio::test]
    async fn the_machine_s_pac_carries_a_call_with_the_login_and_wpad_s_proxy_is_sent_none() {
        let (port, heads) = proxy_that_says(OK).await;
        let at = format!("127.0.0.1:{port}");
        let login = [("EGRESS_PROXY_AUTH", "shop:secret")];
        let header = format!("Proxy-Authorization: Basic {}\r\n", Login::of("shop:secret").0);
        let nobody = closed_port().await;
        let (rules, _) = rules_on(&login, said(Some(PAC), &[(PAC, named(&at))]));
        global_at(&rules, "127.0.0.1", |way| way.by == NamedBy::MachinePac);
        assert_eq!(call(&rules, nobody).await, ("HTTP/1.1 200 Connection Established".into(), "ping".into()));
        assert!(heads.lock().unwrap().remove(0).contains(&header));
        let (rules, _) = rules_on(&login, said(None, &[("", named(&at))]));
        assert_eq!(call(&rules, 9).await.1, "ping");
        let head = heads.lock().unwrap().remove(0);
        assert!(!head.to_ascii_lowercase().contains("authorization"), "{head}");
    }

    #[tokio::test]
    async fn a_proxy_s_redirect_is_a_refusal_and_where_it_points_hears_nothing() {
        let (elsewhere, heard) = proxy_that_says(OK).await;
        let answer: &'static str = Box::leak(format!("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{elsewhere}/\r\nContent-Length: 0\r\n\r\n").into_boxed_str());
        let (port, _) = proxy_that_says(answer).await;
        let at = format!("127.0.0.1:{port}");
        let rules = Arc::new(Rules::on(&settings(&[("EGRESS_PROXY", &at), ("EGRESS_PROXY_AUTH", "shop:secret")]), None).unwrap());
        let (status, body) = call(&rules, 9).await;
        assert!(status.starts_with("HTTP/1.1 502") && body.contains("302 Found"), "{status} {body}");
        assert!(!body.contains("secret") && !body.contains(&Login::of("shop:secret").0), "{body}");
        assert!(heard.lock().unwrap().is_empty());
    }

    /// A port of loopback on which nobody listens.
    async fn closed_port() -> u16 {
        TcpListener::bind(("127.0.0.1", 0)).await.unwrap().local_addr().unwrap().port()
    }

    #[test]
    fn a_refusal_s_cause_is_the_login_or_the_proxy_s_no_and_nothing_else() {
        let refused = |status: &str, by, login_sent| anyhow::Error::from(ProxyRefused { proxy: "p:1".into(), status: status.into(), by, login_sent }).context("connecting");
        for by in [NamedBy::Setting, NamedBy::Machine, NamedBy::SettingPac, NamedBy::MachinePac] {
            assert_eq!(ProxyRefused::cause_of(&refused("HTTP/1.1 407 x", by, true)), Some("proxy_login"));
        }
        assert_eq!(ProxyRefused::cause_of(&refused("HTTP/1.1 407 x", NamedBy::Network, false)), Some("proxy_login_network"));
        assert_eq!(ProxyRefused::cause_of(&refused("HTTP/1.1 403 Forbidden", NamedBy::Setting, true)), Some("proxy_refused"));
        for other in ["HTTP/1.1 502 Bad Gateway", "HTTP/1.1 504 x", "HTTP/1.1 302 Found", "", "407"] {
            assert_eq!(ProxyRefused::cause_of(&refused(other, NamedBy::Setting, true)), None, "{other}");
        }
        assert_eq!(ProxyRefused::cause_of(&anyhow!("407")), None);
        let says = |by, sent| format!("{:#}", refused("HTTP/1.1 407 x", by, sent));
        assert!(says(NamedBy::Setting, true).contains("did not take the login"));
        assert!(says(NamedBy::MachinePac, false).contains("asks for a login"));
        assert!(says(NamedBy::Network, false).contains("name it in EGRESS_PROXY"));
        assert!(!says(NamedBy::Supervisor, true).contains("EGRESS"));
    }

    #[cfg(windows)]
    #[test]
    fn the_machine_s_pac_is_read_only_where_a_policy_makes_the_proxy_the_machine_s() {
        use windows_sys::Win32::System::Registry::{RegDeleteTreeW, RegDeleteKeyValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_DWORD, REG_EXPAND_SZ, REG_SZ};
        let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let root = format!(r"Software\lgr-server-test-pac-{}", std::process::id());
        let (policy, settings) = (format!(r"{root}\policy"), format!(r"{root}\settings"));
        let text = |value: &str, kind| {
            let data = wide(value);
            // SAFETY: NUL-terminated names and text, of the size given.
            assert_eq!(unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, wide(&settings).as_ptr(), wide("AutoConfigURL").as_ptr(), kind, data.as_ptr().cast(), (data.len() * 2) as u32) }, 0);
        };
        let per_user = |value: u32| {
            // SAFETY: NUL-terminated names and a DWORD.
            assert_eq!(unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, wide(&policy).as_ptr(), wide("ProxySettingsPerUser").as_ptr(), REG_DWORD, (&value as *const u32).cast(), 4) }, 0);
        };
        let read = || winhttp::machine_pac(HKEY_CURRENT_USER, &policy, &settings);
        let mut seen = vec![read()];
        text(" http://pac.corp/a.pac ", REG_SZ);
        seen.push(read());
        per_user(1);
        seen.push(read());
        per_user(0);
        seen.push(read());
        text("http://pac.corp/b.pac", REG_EXPAND_SZ);
        seen.push(read());
        text(&format!("http://pac.corp/{}", "x".repeat(3000)), REG_SZ);
        seen.push(read());
        text("", REG_SZ);
        seen.push(read());
        // SAFETY: NUL-terminated names, of the test's own key.
        unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, wide(&settings).as_ptr(), wide("AutoConfigURL").as_ptr()) };
        seen.push(read());
        unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, wide(&root).as_ptr()) };
        let pac = |f: &str| Some(format!("http://pac.corp/{f}.pac"));
        assert_eq!(seen, vec![None, None, None, pac("a"), pac("b"), None, None, None]);
    }

    /// The PAC file itself, over HTTP on loopback, read by the real WinHTTP. `script` may change.
    #[cfg(windows)]
    fn pac_server(script: Arc<Mutex<String>>) -> String {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for s in l.incoming() {
                let Ok(mut s) = s else { continue };
                let mut asked = [0u8; 4096];
                let n = s.read(&mut asked).unwrap_or(0);
                let asked = String::from_utf8_lossy(&asked[..n]).into_owned();
                assert!(asked.starts_with("GET /proxy.pac HTTP/1.1\r\n") && asked.contains(&format!("Host: 127.0.0.1:{port}\r\n")), "{asked}");
                let body = script.lock().unwrap().clone();
                let _ = s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/x-ns-proxy-autoconfig\r\nCache-Control: no-cache\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes());
            }
        });
        format!("http://127.0.0.1:{port}/proxy.pac")
    }

    /// The real WinHTTP on the machine's PAC: a script that changes is read again, and its server is sent one and the same request.
    #[cfg(windows)]
    #[tokio::test]
    async fn the_machine_s_pac_is_read_again_when_its_script_changes() {
        struct Real(String);
        impl Machine for Real {
            fn fixed(&self) -> Option<(String, Vec<String>)> {
                None
            }
            fn pac(&self) -> Option<String> {
                Some(self.0.clone())
            }
            fn ask(&self, host: &str, pac: Option<&str>) -> Asked {
                pac.map_or(Asked::Absent, |p| winhttp::ThisMachine.ask(host, Some(p)))
            }
        }
        let js = |answer: &str| format!("function FindProxyForURL(url, host) {{ return \"{answer}\"; }}");
        let script = Arc::new(Mutex::new(js("PROXY one:1")));
        let real = Arc::new(Real(pac_server(script.clone())));
        for (clock, answer, proxy) in [(4000, "PROXY one:1", Some("one:1")), (4006, "PROXY two:2; DIRECT", Some("two:2")), (4012, "DIRECT", None), (5000, "PROXY three:3", Some("three:3"))] {
            *script.lock().unwrap() = js(answer);
            let mut rules = Rules::on(&settings(&[]), Some(real.clone())).unwrap();
            rules.clock = Box::new(move || clock);
            assert_eq!(Arc::new(rules).pac_s_proxy(&mut None, "lgrai.app").await.and_then(|w| w.proxy()).as_deref(), proxy, "{answer}");
        }
    }

    /// The real WinHTTP on a real PAC, with the login of the settings (#1849: until then the CONNECT carried none).
    #[cfg(windows)]
    #[tokio::test]
    async fn a_proxy_that_a_pac_names_is_given_the_login() {
        let (port, heads) = proxy_that_says(OK).await;
        let script = format!("function FindProxyForURL(url, host) {{ return \"PROXY 127.0.0.1:{port}\"; }}");
        let pac = pac_server(Arc::new(Mutex::new(script)));
        let rules = Arc::new(Rules::from_operator(&BTreeMap::from([("EGRESS_PAC".to_string(), pac), ("EGRESS_PROXY_AUTH".to_string(), "shop:secret".to_string())])).unwrap());
        // ⚠ Not a loopback host: WinHTTP sends those directly, whatever the PAC says.
        assert_eq!(call_to(&rules, "lgrai.app:443").await.1, "ping");
        let head = heads.lock().unwrap().remove(0);
        assert!(head.contains(&format!("Proxy-Authorization: Basic {}\r\n", base64::engine::general_purpose::STANDARD.encode("shop:secret"))), "{head}");
    }
}
