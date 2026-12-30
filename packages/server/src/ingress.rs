//! The supervisor's ingresses (FR-20.16, plan step P1-3b): every way into a master is here.
//!
//! The API listens on 127.0.0.1 only and answers nothing that did not come through one of these
//! (`api/src/front/front-guard.ts`). Each is an HTTP/1.1 reverse proxy that, on every
//! request:
//! 1. strips whatever `X-LGR-*` the client sent, the hop-by-hop headers, and the forwarding headers
//!    a client can write to pass for a proxy (`X-Real-IP`, `X-Forwarded-*`, `Forwarded`);
//! 2. stamps the per-boot front secret, where the request came from, and the address this socket
//!    saw it from;
//! 3. passes WebSocket upgrades through, as a byte pipe once the API has answered 101, so
//!    `/ws/fiscal-bridge`, `/ws/desktop` and `/ws/tasks` work through it (AC 48).
//!
//! ⚠ The one client header carried over is the LAN's desktop credential (`X-LGR-Desktop-Token`,
//! FR-20.32). It is a credential the API verifies against its row, never a stamp it trusts.
//!
//! The console (setup, FR-20.18) is [`Console`]: loopback only, its own address in `Host` only, and a
//! session that only the one-time setup token opens.
//!
//! **The hold** (FR-20.124, B49) is [`Way`]: every ingress, the tunnel's two streams too, reaches the
//! API through [`Way`] ([`Way::dial`], or [`forward`]'s own steps of it), which waits while the API
//! is away between two of its starts or a hold is on, up to [`HOLD_BUDGET`], and sends nothing
//! meanwhile. A held request's body is read whole on the LAN and the console, and its client's socket
//! is watched below hyper, so that a client that goes is seen ([`Held::read_whole`], [`ClientWatch`]).

use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Empty, Full, LengthLimitError, Limited};
use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, CONNECTION, CONTENT_TYPE, COOKIE, EXPECT, HOST, SET_COOKIE, UPGRADE};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::convert::Infallible;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::time::Instant;

pub type Body = BoxBody<Bytes, hyper::Error>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Lan,
    /// FR-20.73 (P3-4c): what reaches an org's address through the uplink (`tunnel.rs`).
    Tunnel,
    Console,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Source::Lan => "lan",
            Source::Tunnel => "tunnel",
            Source::Console => "console",
        }
    }
}

/// Where every ingress sends what it accepts: the API's loopback port, and the secret it requires.
///
/// It names the API the round started with. Where a request goes now is its [`Way`]'s [`Place`],
/// which can change (FR-20.124): read it through [`Upstream::way`], never from these fields.
pub struct Upstream {
    pub port: u16,
    pub secret: String,
}

impl Upstream {
    /// The way to the API, shared by every ingress of the round: the LAN, the console and the
    /// tunnel. `main.rs` builds one `Upstream` for the first two and another for the tunnel, so the
    /// way is found by what both carry, the API's first port and secret: a hold turned on for one is
    /// on for all three, and their held requests are counted together against one cap.
    pub fn way(&self) -> Arc<Way> {
        let mut ways = ways().lock().unwrap_or_else(|p| p.into_inner());
        ways.entry((self.port, self.secret.clone()))
            .or_insert_with(|| Arc::new(Way::new(Place { port: self.port, secret: self.secret.as_str().into() }, HOLD_BUDGET, HOLD_CAP, HOLD_CAP_TUNNEL)))
            .clone()
    }
}

pub(crate) type Ways = HashMap<(u16, String), Arc<Way>>;

/// The ways of this process, by the API's first port and secret: one per round, and a round is
/// rare (a start, or setup's restart in place), so none is let go.
pub(crate) fn ways() -> &'static Mutex<Ways> {
    static WAYS: OnceLock<Mutex<Ways>> = OnceLock::new();
    WAYS.get_or_init(Default::default)
}

/// How long a request waits for the API, from the ingress's first try of the API's port for it,
/// before it is answered 503 (the design's decision 3: the hold has a budget of ten seconds).
pub const HOLD_BUDGET: Duration = Duration::from_secs(10);
/// The most requests held at once, on every ingress together, a request in its first connect
/// included. One more is answered at once as one held to the end of the budget is (the design's
/// row 79). As many as the tunnel's streams.
pub const HOLD_CAP: usize = 256;
/// The most of [`HOLD_CAP`] the tunnel's streams may take: the shop's network and the console
/// always keep the other 64, so an org's address busy on lgrai.app never leaves the till without
/// a place in the hold.
pub const HOLD_CAP_TUNNEL: usize = 192;
/// The most of a held request's body the LAN and the console read into memory while it waits: the
/// tunnel's window for a stream (`tunnel::WINDOW`). A body over it is answered 503 at once.
pub const HOLD_BODY_MAX: usize = 256 * 1024;
/// How long one connect to the API's loopback port may take; a longer one is a refusal. ⚠ On
/// Windows a refused connect to loopback takes about two seconds (its stack tries the SYN again).
pub const CONNECT_BOUND: Duration = Duration::from_millis(250);
/// The hold's 503 asks the client to wait this long before it sends again.
pub const RETRY_AFTER_SECS: u64 = 5;
/// The words of the hold's 503.
pub const HOLD_WORDS: &str = "The server is restarting. Try again in a moment.";
/// The code of the hold's 503 (FR-20.134): the web app sends such a request again by itself
/// (`ui-shared/composables/useHttpClient.ts`). ⚠ It says "never sent". Nothing else may say it: a
/// request that may have reached the API and is answered with it is booked twice.
pub const HOLD_CODE: &str = "server_updating";
/// The words of the log line the node lane reads for a held request whose client went.
pub const DROPPED_WORDS: &str = "a held request was dropped, never sent: its client went";
/// How often a held request tries the API's port again while it refuses.
const REDIAL: Duration = Duration::from_millis(100);

/// Where the ingresses send a request: the port of the API that serves, and its front secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Place {
    pub port: u16,
    pub secret: Arc<str>,
}

/// Why a request was never sent: the hold's budget ran out, it found the hold at its cap, its
/// body is over [`HOLD_BODY_MAX`], or its client went. The API never saw it, so it is answered 503
/// with `Retry-After` (to a client still there), and sending it again is safe.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotSent {
    Budget,
    Cap,
    Body,
    Gone,
}

/// One connect to the API's port. A field of [`Way`] so that a test can stand in a slow one.
pub(crate) type Connect = fn(u16) -> Pin<Box<dyn Future<Output = std::io::Result<TcpStream>> + Send>>;

fn loopback(port: u16) -> Pin<Box<dyn Future<Output = std::io::Result<TcpStream>> + Send>> {
    Box::pin(TcpStream::connect(("127.0.0.1", port)))
}

/// The way from the ingresses to the API (FR-20.124): where it goes, and the hold.
///
/// A request is held when it finds a hold on, or when the API's port refuses it: the API is away
/// between two of its starts. It waits, unsent, until the hold ends and the port takes it, for its
/// budget at most, and then goes to the place the way names at that moment. A request the API's
/// port took and never answered is not held: its outcome is unknown, and it keeps the 502 it gets
/// today (the design's rows 34 and 51).
///
/// The supervisor turns the hold on and off ([`Way::hold`], [`Way::release`]) and changes the place
/// ([`Way::send_to`]) around a handover (`handover.rs`). Every restart of the API under a supervisor that runs is held
/// already, by the refusal of its port.
pub struct Way {
    place: Mutex<Place>,
    on: watch::Sender<bool>,
    held: AtomicUsize,
    held_tunnel: AtomicUsize,
    going: Arc<Mutex<Going>>,
    errors: Mutex<ErrorAnswers>,
    budget: Duration,
    cap: usize,
    tunnel_cap: usize,
    connect: Connect,
}

/// FR-20.140: the requests an API was sent, and those of them it answered with an error of its own or did not answer at all.
/// ⚠ A 503 is none: the API says it on purpose (a receipt that did not print, a VAT number that cannot be looked up now, a stop,
/// a standby). Nor is what the ingress answers with no API there: the API's exits say that (`supervisor.rs#ApiWatch`). A request
/// whose client broke its own body off is not counted at all, whatever became of it.
#[derive(Debug, Default, Clone, Copy)]
struct Answers {
    errors: u64,
    answers: u64,
}

impl Answers {
    fn json(self) -> serde_json::Value {
        serde_json::json!({ "errors": self.errors, "answers": self.answers })
    }
}

/// FR-20.140: [`Answers`] of the version handed over to, beside those of this supervisor's own version since it began. ⚠ Both
/// are of so many answers: an hour in a closed shop and a trading day are not alike, one answer and another are. ⚠ For
/// people: no rule goes back on it, since one broken report asked again and again would throw out a good version.
#[derive(Default)]
struct ErrorAnswers {
    /// ⚠ Never those of a version gone back from: they would be the next one's "before".
    own: Answers,
    over: Option<(Instant, Answers)>,
    /// How many times another API took over: a request is counted for the one it was sent to, or not at all.
    turn: u64,
}

impl ErrorAnswers {
    fn one(&mut self, turn: u64, error: bool) {
        if turn != self.turn {
            return;
        }
        let of = self.over.as_mut().map_or(&mut self.own, |(_, a)| a);
        of.answers += 1;
        of.errors += u64::from(error);
    }

    fn handed_over(&mut self, now: Instant, another: bool) {
        self.turn += 1;
        self.over = another.then(|| (now, Answers::default()));
    }

    /// `before` is null where nothing was counted before it.
    fn json(&self, now: Instant) -> serde_json::Value {
        let Some((at, since)) = self.over else { return serde_json::Value::Null };
        let mut said = since.json();
        said["secs"] = now.saturating_duration_since(at).as_secs().into();
        said["before"] = if self.own.answers > 0 { self.own.json() } else { serde_json::Value::Null };
        said
    }
}

/// The requests on their way to the API, each since when, in the order they went.
#[derive(Default)]
struct Going {
    next: u64,
    since: BTreeMap<u64, Instant>,
}

/// One request on its way to the API (B52, the design's row 83): in the count from before the look whether a hold is on
/// until this is dropped, which whoever dialled does when its answer begins. A request that is held is not on its way.
///
/// ⚠ Dropped at the first word of the answer, never kept for its body, a WebSocket's pipe, or while the answer is told on:
/// a count that stays up calls every handover off. It goes with the request however that ends: its client gone (the API
/// may run it all the same, see [`Way::on_the_way`]), the API gone, a panic.
#[must_use = "dropped at once, its request is not counted"]
pub struct OnTheWay {
    going: Arc<Mutex<Going>>,
    id: u64,
}

impl Drop for OnTheWay {
    fn drop(&mut self) {
        self.going.lock().unwrap_or_else(|p| p.into_inner()).since.remove(&self.id);
    }
}

/// One request that asks for the API, counted against the hold's cap from before its first connect until
/// it is sent or answered. Dropped before either, its client went: the supervisor's log says so at
/// info (the lane reads it).
pub struct Held<'a> {
    way: &'a Way,
    tunnel: bool,
    since: Instant,
    until: Instant,
    counted: bool,
}

impl Held<'_> {
    /// Out of the count: sent, or answered.
    fn done(&mut self) {
        if std::mem::take(&mut self.counted) {
            self.way.held.fetch_sub(1, Ordering::SeqCst);
            if self.tunnel {
                self.way.held_tunnel.fetch_sub(1, Ordering::SeqCst);
            }
        }
    }

    fn waited_ms(&self) -> u64 {
        self.since.elapsed().as_millis() as u64
    }

    /// Answered 503, never sent: out of the count, and the log says why.
    fn refuse(&mut self, why: NotSent) -> NotSent {
        if why == NotSent::Gone {
            // Its drop says so: the client is gone.
            return why;
        }
        self.done();
        tracing::warn!(?why, waited_ms = self.waited_ms(), "a request was not sent: the API did not take it in the hold, answered 503");
        why
    }

    /// The API at once, unheld: no hold is on and the API's port takes the connection within
    /// [`CONNECT_BOUND`]. `None` holds the request.
    pub async fn now(&mut self) -> Option<(TcpStream, Place, OnTheWay)> {
        let going = self.way.goes();
        if *self.way.on.borrow() {
            return None;
        }
        let place = self.way.place();
        let stream = self.way.connect_once(place.port, self.until).await?;
        self.done();
        Some((stream, place, going))
    }

    /// The hold: until no hold is on and the API's port takes the connection, within the budget,
    /// and then to the place the way names at that moment. Nothing is sent on the way, so a request
    /// whose client goes while it waits is dropped with this future and never reaches the API.
    pub async fn wait(&mut self) -> Result<(TcpStream, Place, OnTheWay), NotSent> {
        let mut on = self.way.on.subscribe();
        loop {
            // On its way for this try only: it waits uncounted.
            let going = self.way.goes();
            if !*on.borrow_and_update() {
                let place = self.way.place();
                if let Some(stream) = self.way.connect_once(place.port, self.until).await {
                    self.done();
                    tracing::debug!(waited_ms = self.waited_ms(), port = place.port, "a held request goes on");
                    return Ok((stream, place, going));
                }
            }
            drop(going);
            if Instant::now() >= self.until {
                return Err(self.refuse(NotSent::Budget));
            }
            if *on.borrow_and_update() {
                // A hold is on: wait for its end.
                if tokio::time::timeout_at(self.until, on.wait_for(|on| !*on)).await.is_err() {
                    return Err(self.refuse(NotSent::Budget));
                }
            } else {
                // The port refused: try it again soon, or at once when a hold begins or ends.
                tokio::select! {
                    _ = tokio::time::sleep_until(self.until.min(Instant::now() + REDIAL)) => {}
                    _ = on.changed() => {}
                }
            }
        }
    }

    /// A held request's body, read whole into memory within the budget (FR-20.124).
    ///
    /// ⚠ hyper sees a client's close only once it has reached the end of the request's body: until
    /// then it reads the socket only as fast as the body is taken from it (its body channel holds one
    /// piece; a chunked body's last chunk, and an `Expect: 100-continue` body, are not read at all).
    /// A held request whose body was left unread went to the API after the hold although its client
    /// had gone (a sale of 12 KB, its page closed). Read whole, hyper reaches the end and watches
    /// the socket for the close, which ends the connection and this request with it.
    ///
    /// `Expect: 100-continue` is read here too: hyper answers `100 Continue` when the body is first
    /// read, so the client sends its body during the hold, and the hold sees the client go as for
    /// any other. Answered only at the release, the client would be invisible for the whole hold, and
    /// its close seen only as a body broken off on its way to the API.
    ///
    /// A client that sent anything after the body (a pipelined request, a stray CRLF) is not seen by
    /// hyper, which looks for the close only while its read buffer is empty: [`ClientWatch`] sees it
    /// (#1404).
    ///
    /// While the body is collected it takes about twice its size in memory, at most about 2 × 256 KiB.
    pub async fn read_whole<B>(&mut self, body: B) -> Result<Bytes, NotSent>
    where
        B: hyper::body::Body<Data = Bytes>,
        B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
    {
        if body.size_hint().lower() > HOLD_BODY_MAX as u64 {
            return Err(self.refuse(NotSent::Body));
        }
        match tokio::time::timeout_at(self.until, Limited::new(body, HOLD_BODY_MAX).collect()).await {
            Ok(Ok(whole)) => Ok(whole.to_bytes()),
            Ok(Err(e)) if e.is::<LengthLimitError>() => Err(self.refuse(NotSent::Body)),
            // Its body broke off: the client closed its connection on the way.
            Ok(Err(_)) => Err(self.refuse(NotSent::Gone)),
            Err(_) => Err(self.refuse(NotSent::Budget)),
        }
    }
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        if self.counted {
            self.done();
            tracing::info!(waited_ms = self.waited_ms(), "{}", DROPPED_WORDS);
        }
    }
}

impl Way {
    pub fn new(place: Place, budget: Duration, cap: usize, tunnel_cap: usize) -> Self {
        Self {
            place: Mutex::new(place),
            on: watch::Sender::new(false),
            held: AtomicUsize::new(0),
            held_tunnel: AtomicUsize::new(0),
            going: Default::default(),
            errors: Default::default(),
            budget,
            cap,
            tunnel_cap,
            connect: loopback,
        }
    }

    /// The same way, its connects made by `connect`: a test's stand-in for a slow refusal.
    #[cfg(test)]
    pub(crate) fn connecting_by(mut self, connect: Connect) -> Self {
        self.connect = connect;
        self
    }

    /// Where a request goes now.
    pub fn place(&self) -> Place {
        self.place.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Send what comes next to another API: a request held now goes there when the hold ends.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn send_to(&self, port: u16, secret: &str) {
        *self.place.lock().unwrap_or_else(|p| p.into_inner()) = Place { port, secret: secret.into() };
    }

    /// FR-20.140: another API serves from now on: of `another` version than the supervisor's, or its own, gone back to.
    pub fn handed_over(&self, another: bool) {
        self.errors.lock().unwrap_or_else(|p| p.into_inner()).handed_over(Instant::now(), another);
    }

    /// FR-20.140: the errors among the answers since the handover, for how many seconds, and those of the version before.
    /// Null with no handover, or once gone back from it.
    pub fn error_answers(&self) -> serde_json::Value {
        self.errors.lock().unwrap_or_else(|p| p.into_inner()).json(Instant::now())
    }

    fn errors_turn(&self) -> u64 {
        self.errors.lock().unwrap_or_else(|p| p.into_inner()).turn
    }

    /// Hold every request from now on, until [`Way::release`].
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn hold(&self) {
        self.on.send_replace(true);
    }

    /// End the hold: every held request goes on, to the place the way names now.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn release(&self) {
        self.on.send_replace(false);
    }

    /// Requests on their way to the API now ([`OnTheWay`]), those in a connect that found no hold included.
    ///
    /// ⚠ What a drain may lean on (row 83): read after [`Way::hold`], zero means that no request whose client is still
    /// there reaches the API until [`Way::release`]. Each enters the count before it looks at the hold, so one that found
    /// none is in it. It says nothing of a request whose client went: that one left the count with its client, and the
    /// API may run it still, or read it from its socket only after the zero. Nor does Bun's `pendingRequests` hold it.
    pub fn on_the_way(&self) -> usize {
        self.going().since.len()
    }

    /// [`Way::on_the_way`], without those that are longer than `age` on their way (row 60).
    pub fn on_the_way_for_less_than(&self, age: Duration) -> usize {
        self.going().since.values().filter(|since| since.elapsed() < age).count()
    }

    /// Since when the one that is longest on its way is.
    pub fn longest_on_the_way(&self) -> Option<Duration> {
        self.going().since.values().next().map(Instant::elapsed)
    }

    fn going(&self) -> std::sync::MutexGuard<'_, Going> {
        self.going.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// One more on its way. ⚠ Called before the look whether a hold is on, never after it.
    fn goes(&self) -> OnTheWay {
        let mut going = self.going();
        let id = going.next;
        going.next += 1;
        going.since.insert(id, Instant::now());
        OnTheWay { going: self.going.clone(), id }
    }

    /// Requests held now, those in their first connect included.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn held(&self) -> usize {
        self.held.load(Ordering::SeqCst)
    }

    /// A request from `source` enters the count, before its first connect: over the cap, or over
    /// the tunnel's share of it, it is answered at once ([`NotSent::Cap`]). Its budget runs from
    /// here.
    pub fn enter(&self, source: Source) -> Result<Held<'_>, NotSent> {
        let take = |n: &AtomicUsize, cap: usize| n.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| (n < cap).then_some(n + 1)).is_ok();
        let tunnel = source == Source::Tunnel;
        let mut entered = !tunnel || take(&self.held_tunnel, self.tunnel_cap);
        if entered && !take(&self.held, self.cap) {
            entered = false;
            if tunnel {
                self.held_tunnel.fetch_sub(1, Ordering::SeqCst);
            }
        }
        if !entered {
            tracing::warn!(why = ?NotSent::Cap, waited_ms = 0u64, "a request was not sent: the API did not take it in the hold, answered 503");
            return Err(NotSent::Cap);
        }
        let since = Instant::now();
        Ok(Held { way: self, tunnel, since, until: since + self.budget, counted: true })
    }

    /// A connection to the API that serves, and the place it is: at once when the API is there and
    /// no hold is on, else once the hold ends and the API's port takes it, within the budget. The
    /// caller drops the [`OnTheWay`] when the answer begins.
    pub async fn dial(&self, source: Source) -> Result<(TcpStream, Place, OnTheWay), NotSent> {
        let mut held = self.enter(source)?;
        if let Some(reached) = held.now().await {
            return Ok(reached);
        }
        held.wait().await
    }

    /// One connect to `port`, within [`CONNECT_BOUND`] and `until`: `None` is a refusal.
    async fn connect_once(&self, port: u16, until: Instant) -> Option<TcpStream> {
        let by = until.min(Instant::now() + CONNECT_BOUND);
        tokio::time::timeout_at(by, (self.connect)(port)).await.ok()?.ok()
    }
}

/// Whether a client with this `Accept` reads a refusal by its code, as the web app's does: it asks for
/// JSON and for no page.
///
/// ⚠ LGR Desktop asks for neither, and must go on getting the words alone: it hands on any `code` a
/// refused credential carries, and its presence takes one it does not know for a refusal, tried again
/// once a minute and shown as signed out (`presence.rs#classify_mint_error`). A person's page load gets a sentence to read.
pub fn reads_codes<'a>(accept: impl Iterator<Item = &'a str>) -> bool {
    let (mut json, mut page) = (false, false);
    for a in accept.map(str::to_ascii_lowercase) {
        json |= a.contains("application/json");
        page |= a.contains("text/html");
    }
    json && !page
}

/// The content type and the body of the hold's 503 (FR-20.134): the words, and with `coded` the code
/// beside them. The words are in `detail`: a web app from before the code shows a `message` as it is, in
/// English, and without one says its own.
pub fn not_sent_body(coded: bool) -> (&'static str, String) {
    if coded {
        ("application/json; charset=utf-8", serde_json::json!({ "code": HOLD_CODE, "detail": HOLD_WORDS }).to_string())
    } else {
        ("text/plain; charset=utf-8", HOLD_WORDS.into())
    }
}

/// What the ingress answers for a request it never sent (FR-20.124): 503 with `Retry-After`, and its
/// code to a client that reads one ([`reads_codes`]).
pub fn not_sent(coded: bool) -> Response<Body> {
    let (kind, body) = not_sent_body(coded);
    let mut r = text(StatusCode::SERVICE_UNAVAILABLE, &body);
    r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static(kind));
    r.headers_mut().insert("retry-after", HeaderValue::from(RETRY_AFTER_SECS));
    r.headers_mut().insert("cache-control", HeaderValue::from_static("no-store"));
    r
}

pub const DESKTOP_TOKEN: &str = "x-lgr-desktop-token";

/// Headers that describe one hop, never the request (RFC 9110 §7.6.1).
const HOP_BY_HOP: &[&str] = &[
    "connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer",
    "transfer-encoding", "upgrade",
];
/// What a client could write to pass for a proxy in front of the API.
const FORWARDING: &[&str] = &["x-real-ip", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "forwarded"];

fn tokens(headers: &HeaderMap, name: HeaderName) -> impl Iterator<Item = String> + '_ {
    headers
        .get_all(name)
        .into_iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
}

/// The headers a request carries on to the API: the client's, cleaned, then the ingress's stamps.
pub fn stamp(client: &HeaderMap, source: Source, peer: IpAddr, secret: &str, tls: bool) -> HeaderMap {
    // A header named in `Connection` is hop-by-hop too, whatever it is called (never `Host`).
    let named: HashSet<String> = tokens(client, CONNECTION).filter(|t| t != "host").collect();
    let mut out = HeaderMap::with_capacity(client.len() + 4);
    for (name, value) in client {
        let n = name.as_str();
        if n.starts_with("x-lgr-") || HOP_BY_HOP.contains(&n) || FORWARDING.contains(&n) || named.contains(n) {
            continue;
        }
        out.append(name.clone(), value.clone());
    }
    if source == Source::Lan {
        if let Some(token) = client.get(DESKTOP_TOKEN) {
            out.insert(HeaderName::from_static(DESKTOP_TOKEN), token.clone());
        }
    }
    out.insert("x-lgr-front", HeaderValue::from_str(secret).expect("the secret is base64url"));
    out.insert("x-lgr-source", HeaderValue::from_static(source.as_str()));
    out.insert("x-lgr-client-ip", HeaderValue::from_str(&peer.to_string()).expect("an address is ASCII"));
    out.insert("x-forwarded-proto", HeaderValue::from_static(if tls { "https" } else { "http" }));
    out
}

/// A WebSocket upgrade, the one upgrade passed through (an `h2c` one is served as a plain request).
fn is_websocket_upgrade(headers: &HeaderMap) -> bool {
    tokens(headers, CONNECTION).any(|t| t == "upgrade") && tokens(headers, UPGRADE).any(|t| t == "websocket")
}

fn strip_hop_by_hop(headers: &mut HeaderMap) {
    let named: Vec<String> = tokens(headers, CONNECTION).collect();
    for n in HOP_BY_HOP.iter().copied().map(String::from).chain(named) {
        if let Ok(name) = HeaderName::from_bytes(n.as_bytes()) {
            headers.remove(name);
        }
    }
}

pub fn text(status: StatusCode, message: &str) -> Response<Body> {
    let mut r = Response::new(Full::new(Bytes::from(message.to_string())).map_err(|never| match never {}).boxed());
    *r.status_mut() = status;
    r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    r
}

fn empty() -> Body {
    Empty::<Bytes>::new().map_err(|never| match never {}).boxed()
}

/// Send `req` to the API and its answer back. A WebSocket upgrade becomes a byte pipe between the
/// client and the API once the API has answered 101.
///
/// The hold first (FR-20.124): the request enters the way's count, then goes to the API at once
/// when it is there and no hold is on, its body streamed as it arrives. Otherwise it is held, an
/// upgrade too: its body is read whole into memory ([`Held::read_whole`], at most
/// [`HOLD_BODY_MAX`]), and it waits ([`Held::wait`]) with nothing sent, until it is answered
/// [`not_sent`] at the end of the budget, at once over the cap or over that bound. A client that
/// closes its connection meanwhile ends this future with it (`serve_connection`), so the request is
/// never sent: hyper sees the close when its read buffer is empty, the connection's [`ClientWatch`]
/// when it is not (#1404). Once the API's port took it, a failure is the 502 of today: the request
/// may have reached the API.
pub async fn forward(mut req: Request<Incoming>, source: Source, peer: SocketAddr, up: &Upstream, tls: bool) -> Response<Body> {
    let way = up.way();
    let coded = reads_codes(req.headers().get_all(ACCEPT).iter().filter_map(|v| v.to_str().ok()));
    let Ok(mut held) = way.enter(source) else { return not_sent(coded) };
    let client = req.extensions().get::<Arc<ClientWatch>>().cloned();
    let upgrade = is_websocket_upgrade(req.headers());
    let from_client = upgrade.then(|| hyper::upgrade::on(&mut req));
    let (mut parts, incoming) = req.into_parts();
    // The client broke its own request off, as it was sent on.
    let cut = Arc::new(AtomicBool::new(false));
    let cuts = cut.clone();
    let (stream, place, going, body) = match held.now().await {
        Some((stream, place, going)) => (stream, place, going, incoming.inspect_err(move |_| cuts.store(true, Ordering::Relaxed)).boxed()),
        None => {
            // Its client's socket is watched for as long as it is held, and no longer.
            let watching = client.as_ref().map(|c| c.watching());
            let Ok(whole) = held.read_whole(incoming).await else { return not_sent(coded) };
            // Its body is here already: nothing for the API to let continue.
            parts.headers.remove(EXPECT);
            let Ok((stream, place, going)) = held.wait().await else { return not_sent(coded) };
            drop(watching);
            (stream, place, going, Full::new(whole).map_err(|never| match never {}).boxed())
        }
    };
    let turn = way.errors_turn();
    let count = |error: bool| {
        if !cut.load(Ordering::Relaxed) {
            way.errors.lock().unwrap_or_else(|p| p.into_inner()).one(turn, error);
        }
    };
    let mut headers = stamp(&parts.headers, source, peer.ip(), &place.secret, tls);
    if upgrade {
        headers.insert(CONNECTION, HeaderValue::from_static("upgrade"));
        headers.insert(UPGRADE, HeaderValue::from_static("websocket"));
    }
    let path = parts.uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
    let mut outgoing = match Request::builder().method(parts.method).uri(path).body(body) {
        Ok(r) => r,
        Err(_) => return text(StatusCode::BAD_REQUEST, "The request cannot be forwarded."),
    };
    *outgoing.headers_mut() = headers;

    // The API took it and gave no answer: it ended, or closed the connection.
    let unavailable = || {
        count(true);
        text(StatusCode::BAD_GATEWAY, "The server is starting or restarting. Try again in a moment.")
    };
    let Ok((mut sender, conn)) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await else { return unavailable() };
    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
    });
    let answered = sender.send_request(outgoing).await;
    // Its answer begins, or none comes: no longer on its way (row 83).
    drop(going);
    let Ok(mut resp) = answered else { return unavailable() };
    count(resp.status().is_server_error() && resp.status() != StatusCode::SERVICE_UNAVAILABLE);

    if let (StatusCode::SWITCHING_PROTOCOLS, Some(from_client)) = (resp.status(), from_client) {
        let from_api = hyper::upgrade::on(&mut resp);
        tokio::spawn(async move {
            if let (Ok(client), Ok(api)) = (from_client.await, from_api.await) {
                let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(client), &mut TokioIo::new(api)).await;
            }
        });
        // The API's 101 as it is: `Connection`, `Upgrade` and `Sec-WebSocket-Accept` belong to it.
        let (parts, _) = resp.into_parts();
        return Response::from_parts(parts, empty());
    }
    let (mut parts, body) = resp.into_parts();
    strip_hop_by_hop(&mut parts.headers);
    Response::from_parts(parts, body.boxed())
}

/// B52: the status one page of the API on `port` answers, asked from this machine as the console's requests are: the
/// proof of an API that stands by, which no ingress sends to yet.
#[cfg_attr(not(test), allow(dead_code))]
pub async fn ask(port: u16, secret: &str, path: &str) -> anyhow::Result<u16> {
    let stream = loopback(port).await?;
    let mut req = Request::builder().uri(path).body(Empty::<Bytes>::new())?;
    *req.headers_mut() = stamp(&HeaderMap::new(), Source::Console, IpAddr::from([127, 0, 0, 1]), secret, false);
    req.headers_mut().insert(HOST, HeaderValue::from_static("localhost"));
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    let conn = tokio::spawn(conn);
    let code = sender.send_request(req).await?.status().as_u16();
    conn.abort();
    Ok(code)
}

/// One connection: its requests go to `handle` with the peer's address, and its WebSocket upgrades
/// stay open past the response. `socket` is the client's socket under `stream` (under its TLS too),
/// which [`ClientWatch`] watches while a request of the connection is held.
async fn serve_connection<S, H, F>(stream: S, socket: RawSock, peer: SocketAddr, handle: H)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    H: Fn(Request<Incoming>, SocketAddr) -> F + Clone + Send + Sync + 'static,
    F: Future<Output = Response<Body>> + Send + 'static,
{
    let client = Arc::new(ClientWatch::new(socket));
    let watched = client.clone();
    let service = hyper::service::service_fn(move |mut req: Request<Incoming>| {
        let handle = handle.clone();
        req.extensions_mut().insert(watched.clone());
        async move { Ok::<_, Infallible>(handle(req, peer).await) }
    });
    let connection = hyper::server::conn::http1::Builder::new()
        .timer(TokioTimer::new())
        // A client that never finishes its headers must not hold a connection forever.
        .header_read_timeout(Duration::from_secs(30))
        // ⚠ A client that closes its side ends the connection, and with it the request it waits on:
        // that is how a held request whose client has gone is never sent (FR-20.124). hyper sees the
        // close only once it has reached the end of the request's body, which is why a held request's
        // body is read whole (`Held::read_whole`), and only while its read buffer is empty, which is
        // why the socket is watched below it (`ClientWatch`, #1404).
        .half_close(false)
        .serve_connection(TokioIo::new(stream), service)
        .with_upgrades();
    tokio::select! {
        _ = connection => {}
        // The connection is dropped, and the request held in it: never sent, its place in the hold
        // given back, and the drop logged (`Held`'s drop). Nothing more of it is read: a request
        // pipelined behind it goes nowhere either.
        () = client.gone() => tracing::debug!(%peer, "the client of a held request went: its connection is ended"),
    }
}

/// The client's socket by its OS handle, as the connection's stream owns it.
#[cfg(unix)]
pub(crate) type RawSock = std::os::fd::RawFd;
#[cfg(windows)]
pub(crate) type RawSock = std::os::windows::io::RawSocket;

#[cfg(unix)]
fn raw_sock(tcp: &TcpStream) -> RawSock {
    std::os::fd::AsRawFd::as_raw_fd(tcp)
}
#[cfg(windows)]
fn raw_sock(tcp: &TcpStream) -> RawSock {
    std::os::windows::io::AsRawSocket::as_raw_socket(tcp)
}

/// How often the client's socket of a held request is looked at on Windows and macOS (see [`peer_closed`]).
#[cfg(any(windows, target_os = "macos"))]
const WATCH_EVERY: Duration = Duration::from_millis(50);

/// A connection's client, watched below hyper while one of its requests is held (FR-20.124, #1404).
///
/// ⚠ hyper (1.12, `conn.rs` `mid_message_detect_eof`) looks for its client's close during a request
/// only while its read buffer is empty. A client that sent anything after a held request's body (a
/// pipelined request, a stray CRLF, RFC 9112 §2.2) and then went was not seen, and its request went
/// to the API at the release: a sale whose page closed, booked anyway. So the socket itself is asked,
/// never read: no byte hyper has not read is taken, and hyper reads it all as before. When the peer
/// has sent its FIN or reset the connection while a request is held, [`ClientWatch::gone`] ends,
/// and `serve_connection` drops the connection with the request in it.
///
/// It watches only while a [`Watching`] lives, which `forward` holds from the moment a request is
/// held until the API's port took it: never a request the API has, never a WebSocket's pipe.
pub(crate) struct ClientWatch {
    socket: RawSock,
    /// How many requests of the connection are held now (one at most: HTTP/1.1 serves in order).
    holding: watch::Sender<usize>,
}

/// A request of the connection is held: its client is watched until this is dropped.
pub(crate) struct Watching(Arc<ClientWatch>);

impl Drop for Watching {
    fn drop(&mut self) {
        self.0.holding.send_modify(|n| *n -= 1);
    }
}

impl ClientWatch {
    fn new(socket: RawSock) -> Self {
        Self { socket, holding: watch::Sender::new(0) }
    }

    /// Watch the client from now until the result is dropped.
    pub(crate) fn watching(self: &Arc<Self>) -> Watching {
        self.holding.send_modify(|n| *n += 1);
        Watching(self.clone())
    }

    /// Ends once the client has gone while a request of the connection is held. Between two holds it
    /// waits, and leaves the socket alone.
    ///
    /// ⚠ Polled only beside the connection that owns the socket (`serve_connection`), so the socket
    /// is open whenever [`peer_closed`] looks at it: dropped together, and a request is held only
    /// while hyper still has the stream (an upgrade takes it after the hold, never during one).
    pub(crate) async fn gone(&self) {
        let (mut on, mut off) = (self.holding.subscribe(), self.holding.subscribe());
        loop {
            // The sender is `self`'s: neither wait fails while this runs.
            let _ = on.wait_for(|n| *n > 0).await;
            tokio::select! {
                biased;
                _ = off.wait_for(|n| *n == 0) => {}
                () = peer_closed(self.socket) => {
                    // A close seen as the hold ended is left to hyper: the request is the API's now.
                    if *self.holding.borrow() > 0 {
                        return;
                    }
                }
            }
        }
    }
}

/// Ends when the peer of `socket` has sent its FIN or reset the connection: Linux.
///
/// A duplicate of the socket, registered with tokio's reactor on its own (`AsyncFd`), wakes this at
/// each event of the socket: data, the FIN, a reset. Its registration is edge-triggered, so data
/// left unread (hyper's, behind a full read buffer) wakes it once, not again and again. At each
/// wake `poll(2)` is asked for `POLLRDHUP` (the peer shut its side: the FIN, even behind unread
/// data), `POLLHUP` or `POLLERR` (a reset). Nothing is read from the socket. Dropped, the
/// duplicate leaves the reactor and is closed.
#[cfg(target_os = "linux")]
async fn peer_closed(socket: RawSock) {
    use std::os::fd::{AsRawFd, BorrowedFd};
    use tokio::io::{unix::AsyncFd, Interest};
    // SAFETY: the connection that owns `socket` is open while this runs (`ClientWatch::gone`).
    let dup = match unsafe { BorrowedFd::borrow_raw(socket) }.try_clone_to_owned() {
        Ok(dup) => dup,
        Err(e) => {
            tracing::warn!(error = %e, "the client of a held request cannot be watched: its close is seen only when its read buffer is empty");
            return std::future::pending().await;
        }
    };
    // SAFETY: `dup` is an `OwnedFd`: open, and the same descriptor, for as long as `watched` has it.
    let watched = match unsafe { AsyncFd::register_with_interest(dup, Interest::READABLE) } {
        Ok(watched) => watched,
        Err(e) => {
            tracing::warn!(error = %e, "the client of a held request cannot be watched: its close is seen only when its read buffer is empty");
            return std::future::pending().await;
        }
    };
    loop {
        // Asked after each readiness is cleared, so an event that comes meanwhile wakes it again.
        let mut asked = libc::pollfd { fd: watched.as_raw_fd(), events: libc::POLLRDHUP, revents: 0 };
        // SAFETY: one `pollfd` of an open descriptor, and no wait.
        let n = unsafe { libc::poll(&mut asked, 1, 0) };
        if n > 0 && asked.revents & (libc::POLLRDHUP | libc::POLLHUP | libc::POLLERR) != 0 {
            return;
        }
        match watched.readable().await {
            Ok(mut ready) => ready.clear_ready(),
            Err(_) => return std::future::pending().await,
        }
    }
}

/// Ends when the peer of `socket` has sent its FIN or reset the connection: Windows.
///
/// `WSAPoll` with no wait, every [`WATCH_EVERY`]: it says `POLLHUP` once the peer has shut its side
/// (the FIN, even behind data not read yet) or reset the connection, `POLLERR` for a reset, and
/// reads nothing. Not on the reactor: its readiness for the socket (AFD's poll, under mio) is
/// level-triggered for data, so data left unread would wake a watcher there without end, and mio
/// has no way to register a socket's duplicate beside it. A look every 50 ms of each request held,
/// at most 256 of them for 10 seconds, is nothing to the machine.
#[cfg(windows)]
async fn peer_closed(socket: RawSock) {
    use windows_sys::Win32::Networking::WinSock::{WSAPoll, POLLERR, POLLHUP, POLLRDNORM, SOCKET, WSAPOLLFD};
    loop {
        let mut asked = WSAPOLLFD { fd: socket as SOCKET, events: POLLRDNORM, revents: 0 };
        // SAFETY: one `WSAPOLLFD` of an open socket (`ClientWatch::gone`), and no wait.
        let n = unsafe { WSAPoll(&mut asked, 1, 0) };
        if n > 0 && asked.revents & (POLLHUP | POLLERR) != 0 {
            return;
        }
        tokio::time::sleep(WATCH_EVERY).await;
    }
}

/// Ends when the peer of `socket` has sent its FIN or reset the connection: macOS (FR-20.147).
///
/// The connection's own state, asked every [`WATCH_EVERY`]: it leaves ESTABLISHED at the peer's FIN,
/// whatever lies unread before it, and at a reset. macOS has no `POLLRDHUP`, and its `POLLHUP` waits for
/// both sides to be shut. Nothing is read from the socket.
#[cfg(target_os = "macos")]
async fn peer_closed(socket: RawSock) {
    /// `TCPS_ESTABLISHED` of `<netinet/tcp_fsm.h>`, which libc does not carry.
    const ESTABLISHED: u8 = 4;
    loop {
        // SAFETY: a plain struct of numbers, written by the call within `len`, for an open socket
        // (`ClientWatch::gone`).
        let (rc, state) = unsafe {
            let mut info: libc::tcp_connection_info = std::mem::zeroed();
            let mut len = std::mem::size_of_val(&info) as libc::socklen_t;
            let rc = libc::getsockopt(socket, libc::IPPROTO_TCP, libc::TCP_CONNECTION_INFO, (&mut info as *mut libc::tcp_connection_info).cast(), &mut len);
            (rc, info.tcpi_state)
        };
        // Refused: the connection was reset, and the socket has none any more.
        if rc != 0 || state != ESTABLISHED {
            return;
        }
        tokio::time::sleep(WATCH_EVERY).await;
    }
}

/// Elsewhere (no target of the server's) the client is not watched: hyper's own look is all.
#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
async fn peer_closed(_socket: RawSock) {
    std::future::pending().await
}

/// Where the LAN ingress hands out the master's CA (FR-20.29).
pub const CA_PATH: &str = "/__lgr/ca.pem";
/// The CA in force and, while a rotation is announced, the next one (FR-20.30).
pub const CA_JSON_PATH: &str = "/__lgr/ca.json";

/// The master's CA, for a desktop.
///
/// - `ca.pem`, to pair: the desktop fetches it once over a connection it does not trust yet, then
///   checks it against the fingerprint its pairing code carries, or a person compares the six words.
/// - `ca.json`, to follow a rotation. A paired desktop reads it over the TLS it already trusts, so
///   the next CA it learns there is as authentic as its pin. ⚠ Read any other way (before pairing),
///   it proves nothing, and the desktop never takes a next CA from an unpinned fetch.
///
/// Public data: certificates, never keys. Answered here, never by the API, and with no desktop
/// credential: pairing comes before there is one. Read from the identity on every request, so it
/// follows a rotation the moment the server certificate does.
pub fn lan_ca_answer(req: &Request<Incoming>, lan: &std::sync::Mutex<crate::certs::LanIdentity>) -> Option<Response<Body>> {
    let path = req.uri().path();
    if req.method() != Method::GET || (path != CA_PATH && path != CA_JSON_PATH) {
        return None;
    }
    let id = lan.lock().unwrap_or_else(|p| p.into_inner());
    let mut r = if path == CA_PATH {
        let mut r = text(StatusCode::OK, &id.ca_pem);
        r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/x-pem-file"));
        r
    } else {
        let mut r = text(StatusCode::OK, &id.ca_view().to_string());
        r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        r
    };
    r.headers_mut().insert("cache-control", HeaderValue::from_static("no-store"));
    Some(r)
}

/// Bind `ip:port`, trying again for ten seconds while the port is taken. After a restart in place
/// (setup, FR-20.18) the previous round's listener on the same port is still closing, and one failed
/// bind would leave the console, or the LAN, shut for the whole round.
pub async fn bind_retrying(ip: &str, port: u16) -> std::io::Result<TcpListener> {
    let mut attempt = 0;
    loop {
        match TcpListener::bind((ip, port)).await {
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && attempt < 20 => {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            other => return other,
        }
    }
}

/// The connections one round's ingresses accepted (FR-20.18): they end with that round.
///
/// ⚠ A spawned task outlives the loop that spawned it. A client that keeps its connection alive (a
/// browser polling setup's state, PowerShell) went on being answered by the OLD round after a
/// restart in place: its console, its token, its supervisor. Setup's settings never read as
/// applied, and the link `setup reset` printed was refused. Found by the Windows master lane, whose
/// client is PowerShell; curl opens a connection per request, so the Linux lane never saw it. The
/// supervisor ends them after its children (`Supervisor::shutdown`), so a request in flight when a
/// stop begins still gets the API's answer.
#[derive(Clone, Default)]
pub struct Connections(Arc<std::sync::Mutex<tokio::task::JoinSet<()>>>);

impl Connections {
    pub(crate) fn spawn(&self, connection: impl Future<Output = ()> + Send + 'static) {
        let mut open = self.0.lock().unwrap_or_else(|p| p.into_inner());
        // Those that ended are let go here: a master serves for months.
        while open.try_join_next().is_some() {}
        open.spawn(connection);
    }

    /// End every connection still open.
    pub fn close(&self) {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).abort_all();
    }
}

/// Accept on `listener` forever, each connection on its own task, kept in `connections`.
pub async fn serve<H, F>(listener: TcpListener, connections: Connections, handle: H)
where
    H: Fn(Request<Incoming>, SocketAddr) -> F + Clone + Send + Sync + 'static,
    F: Future<Output = Response<Body>> + Send + 'static,
{
    loop {
        let Ok((stream, peer)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(50)).await;
            continue;
        };
        let socket = raw_sock(&stream);
        connections.spawn(serve_connection(stream, socket, peer, handle.clone()));
    }
}

/// [`serve`] behind TLS: the LAN ingress (FR-20.30), on the master's own certificate, which the
/// supervisor holds and the API never sees.
pub async fn serve_tls<H, F>(listener: TcpListener, tls: Arc<rustls::ServerConfig>, connections: Connections, handle: H)
where
    H: Fn(Request<Incoming>, SocketAddr) -> F + Clone + Send + Sync + 'static,
    F: Future<Output = Response<Body>> + Send + 'static,
{
    let acceptor = tokio_rustls::TlsAcceptor::from(tls);
    loop {
        let Ok((tcp, peer)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(50)).await;
            continue;
        };
        let (acceptor, handle) = (acceptor.clone(), handle.clone());
        let socket = raw_sock(&tcp);
        connections.spawn(async move {
            // A handshake that never finishes must not hold a connection either.
            if let Ok(Ok(stream)) = tokio::time::timeout(Duration::from_secs(10), acceptor.accept(tcp)).await {
                serve_connection(stream, socket, peer, handle).await;
            }
        });
    }
}

/// The setup console (FR-20.18): on loopback, during setup only.
///
/// - **Its own address only** in `Host` (`127.0.0.1:<port>`, `localhost:<port>`): a page that
///   rebinds its name to this machine is refused before anything else.
/// - **The one-time token opens a session.** `GET /__lgr/setup` serves a page that reads the token
///   from the URL's fragment (never sent to any server, never logged) and trades it for an
///   `HttpOnly` cookie. Every other request needs that cookie, which is stripped before the API
///   sees the request. The one exception is lgrai.app's redirect back after "Sign in with LGR",
///   which the `SameSite=Strict` cookie does not come with: it gets a page that asks for the same
///   address again from here (`IDP_RETURN_PAGE`), and that request needs the cookie like any other.
/// - **Setup itself** (`setup.rs`) is the console's own: `/__lgr/setup/app` and
///   `/__lgr/setup/api/*` are answered here and never reach the API. Everything else goes to the
///   API stamped `console`, which is how the first admin is made (FR-20.17).
/// - **It closes itself** once `state/setup-complete` exists: setup is over, and so is the console.
pub struct Console {
    pub port: u16,
    pub token: String,
    pub upstream: Arc<Upstream>,
    pub marker: PathBuf,
    /// Setup's steps, once the supervisor has started; `None` serves the session and the API only.
    setup: Option<Arc<crate::setup::Host>>,
}

pub const SESSION_COOKIE: &str = "lgr_setup";

const SETUP_PAGE: &str = r#"<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>LGR Server setup</title><link rel="icon" href="data:,">
<body style="font-family:system-ui,sans-serif;margin:3rem;max-width:40rem">
<p id="m">Opening setup…</p>
<script>
const token = location.hash.slice(1)
history.replaceState(null, '', location.pathname)
fetch('/__lgr/setup/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) })
  .then(r => { if (r.ok) location.replace('/__lgr/setup/app'); else throw new Error() })
  .catch(() => { document.getElementById('m').textContent = 'This setup link does not open setup. As an administrator, run "lgr-server setup-token" for the current one.' })
</script>
"#;

/// The path lgrai.app sends "Sign in with LGR" back to (FR-20.39; `redirectAllowed` takes no other).
const IDP_CALLBACK: &str = "/auth/idp/callback";

/// lgrai.app's redirect back to the console after "Sign in with LGR" (FR-20.39), asked for again.
///
/// ⚠ The session cookie is `SameSite=Strict`, and a browser does not send such a cookie with a
/// navigation another site started, which is exactly what that redirect is. Refused, the person
/// who pressed the button in setup's browser was left on "Setup needs its link" with the code in
/// the address bar, after Cancel and after Continue alike, and a reload changed nothing: the
/// browser keeps the navigation's cross-site start. This page asks for the same address again,
/// from the console's own origin. The cookie comes with that request, and the API serves the
/// sign-in page as it always did.
///
/// It carries nothing and opens nothing: a request without the session still reaches no API, and
/// the page that loads next is what checks the state and the verifier its tab started with. It
/// asks once per state, so a browser that sent the second request cross-site as well stops here
/// with a message instead of loading itself forever.
const IDP_RETURN_PAGE: &str = r#"<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>LGR Server setup</title><link rel="icon" href="data:,">
<body style="font-family:system-ui,sans-serif;margin:3rem;max-width:40rem">
<p id="m">Signing in…</p>
<script>
let again = true
try {
  const key = 'lgr_setup_idp_return', state = new URLSearchParams(location.search).get('state') || ''
  again = sessionStorage.getItem(key) !== state
  if (again) sessionStorage.setItem(key, state); else sessionStorage.removeItem(key)
} catch {}
if (again) location.replace(location.href)
else document.getElementById('m').textContent = 'This sign-in did not get back to setup. Sign in again from setup.'
</script>
"#;

/// Is this lgrai.app's redirect back: a top-level navigation another site started, to the callback,
/// without the session? Read from the Fetch Metadata the browser sets, which a page cannot write.
/// Only `cross-site`: the cookie comes with a same-site navigation and with one the person started.
fn is_idp_return(method: &Method, path: &str, headers: &HeaderMap) -> bool {
    let is = |name: &str, want: &str| headers.get(name).and_then(|v| v.to_str().ok()) == Some(want);
    method == Method::GET
        && path == IDP_CALLBACK
        && is("sec-fetch-site", "cross-site")
        && is("sec-fetch-mode", "navigate")
        && is("sec-fetch-dest", "document")
}

/// One of the console's own pages: HTML, never cached, and no address of it sent on as a referrer.
fn page(html: &'static str) -> Response<Body> {
    let mut r = text(StatusCode::OK, html);
    r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    r.headers_mut().insert("cache-control", HeaderValue::from_static("no-store"));
    r.headers_mut().insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    r
}

/// Equal, in time that depends on the length only.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

impl Console {
    pub fn new(port: u16, token: String, upstream: Arc<Upstream>, marker: PathBuf) -> Self {
        Self { port, token, upstream, marker, setup: None }
    }

    /// The console with setup's steps (`setup.rs`).
    pub fn with_setup(mut self, host: Arc<crate::setup::Host>) -> Self {
        self.setup = Some(host);
        self
    }

    fn host_is_mine(&self, headers: &HeaderMap) -> bool {
        let Some(host) = headers.get(HOST).and_then(|h| h.to_str().ok()) else { return false };
        let host = host.trim().to_ascii_lowercase();
        [format!("127.0.0.1:{}", self.port), format!("localhost:{}", self.port), format!("[::1]:{}", self.port)].contains(&host)
    }

    /// The session cookie's value, if the request carries the one this console's token opens.
    fn session_of(&self, headers: &HeaderMap) -> Option<String> {
        let session = crate::front::setup_session(&self.token);
        headers
            .get_all(COOKIE)
            .into_iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(';'))
            .filter_map(|c| c.trim().split_once('='))
            .filter(|(k, _)| *k == SESSION_COOKIE)
            .map(|(_, v)| v.to_string())
            .find(|v| same(session.as_bytes(), v.as_bytes()))
    }

    async fn open_session(&self, req: Request<Incoming>) -> Response<Body> {
        let refused = || text(StatusCode::FORBIDDEN, "This setup link does not open setup.");
        let Ok(body) = Limited::new(req.into_body(), 4096).collect().await else { return refused() };
        let given = serde_json::from_slice::<serde_json::Value>(&body.to_bytes())
            .ok()
            .and_then(|v| v["token"].as_str().map(String::from))
            .unwrap_or_default();
        if !same(given.as_bytes(), self.token.as_bytes()) {
            tracing::warn!("a setup session was refused: the token did not match");
            return refused();
        }
        let session = crate::front::setup_session(&self.token);
        tracing::info!("a setup session was opened on the console");
        let mut r = text(StatusCode::NO_CONTENT, "");
        r.headers_mut().insert(
            SET_COOKIE,
            HeaderValue::from_str(&format!("{SESSION_COOKIE}={session}; Path=/; HttpOnly; SameSite=Strict")).expect("ASCII"),
        );
        r
    }

    pub async fn handle(self: Arc<Self>, mut req: Request<Incoming>, peer: SocketAddr) -> Response<Body> {
        if !self.host_is_mine(req.headers()) {
            return text(StatusCode::FORBIDDEN, "The setup console answers to its own address only.");
        }
        match (req.method(), req.uri().path()) {
            (&Method::GET, "/__lgr/setup") => return page(SETUP_PAGE),
            (&Method::POST, "/__lgr/setup/session") => return self.open_session(req).await,
            _ => {}
        }
        if self.session_of(req.headers()).is_none() {
            if is_idp_return(req.method(), req.uri().path(), req.headers()) {
                return page(IDP_RETURN_PAGE);
            }
            return text(StatusCode::FORBIDDEN, "Setup needs its link. As an administrator, run \"lgr-server setup-token\".");
        }
        // Setup's own steps: answered here, never forwarded (FR-20.18: the API serves no setup).
        if crate::setup::is_setup_path(req.uri().path()) {
            return match &self.setup {
                Some(host) => crate::setup::handle(host.clone(), req).await,
                None => text(StatusCode::SERVICE_UNAVAILABLE, "Setup is starting. Try again in a moment."),
            };
        }
        // The supervisor's credential, not the API's: it stops here.
        let kept: Vec<String> = req
            .headers()
            .get_all(COOKIE)
            .into_iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(';'))
            .map(str::trim)
            .filter(|c| !c.starts_with(&format!("{SESSION_COOKIE}=")) && !c.is_empty())
            .map(String::from)
            .collect();
        req.headers_mut().remove(COOKIE);
        if !kept.is_empty() {
            req.headers_mut().insert(COOKIE, HeaderValue::from_str(&kept.join("; ")).expect("it came in as a header"));
        }
        forward(req, Source::Console, peer, &self.upstream, false).await
    }

    /// Serve on 127.0.0.1 until setup is complete, then stop listening. Its connections are the
    /// round's (`connections`), which ends them.
    pub async fn run(self: Arc<Self>, connections: Connections) {
        match bind_retrying("127.0.0.1", self.port).await {
            Ok(listener) => {
                tracing::info!(port = self.port, "the setup console is open on loopback");
                self.serve_until_complete(listener, connections, Duration::from_secs(2)).await;
            }
            Err(e) => tracing::error!(port = self.port, error = %e, "the setup console cannot listen (is SETUP_PORT in use?)"),
        }
    }

    async fn serve_until_complete(self: Arc<Self>, listener: TcpListener, connections: Connections, check: Duration) {
        /// Aborts the accept loop when this future is dropped, not only when setup completes.
        struct AbortOnDrop(tokio::task::JoinHandle<()>);
        impl Drop for AbortOnDrop {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        let me = self.clone();
        // ⚠ A stop or a restart in place (FR-20.18) drops this future, and a spawned task outlives
        // its JoinHandle: the accept loop went on listening with the OLD round's token and upstream,
        // and the next round's console could not bind its port (found running setup on Windows).
        let _accepting = AbortOnDrop(tokio::spawn(serve(listener, connections, move |req, peer| me.clone().handle(req, peer))));
        while !self.marker.exists() {
            tokio::time::sleep(check).await;
        }
        tracing::info!("setup is complete: the console is closed");
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.append(HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
        }
        h
    }

    #[test]
    fn a_forged_stamp_never_reaches_the_api() {
        let client = headers(&[
            ("host", "kasa-1.local:4443"),
            ("x-lgr-front", "guessed"),
            ("x-lgr-source", "console"),
            ("x-lgr-client-ip", "10.0.0.1"),
            ("X-LGR-Anything", "x"),
            ("x-real-ip", "6.6.6.6"),
            ("x-forwarded-for", "7.7.7.7"),
            ("forwarded", "for=8.8.8.8"),
            ("cookie", "a=1"),
            ("authorization", "Bearer user-session"),
        ]);
        let out = stamp(&client, Source::Tunnel, "93.152.1.2".parse().unwrap(), "the-front-secret", false);
        assert_eq!(out["x-lgr-front"], "the-front-secret");
        assert_eq!(out["x-lgr-source"], "tunnel");
        assert_eq!(out["x-lgr-client-ip"], "93.152.1.2");
        assert_eq!(out.get_all("x-lgr-source").iter().count(), 1);
        assert!(out.get("x-lgr-anything").is_none());
        for gone in ["x-real-ip", "x-forwarded-for", "forwarded"] {
            assert!(out.get(gone).is_none(), "{gone}");
        }
        // What the request is about stays: its host, its session, its cookies.
        assert_eq!(out["host"], "kasa-1.local:4443");
        assert_eq!(out["authorization"], "Bearer user-session");
        assert_eq!(out["cookie"], "a=1");
        assert_eq!(out["x-forwarded-proto"], "http");
    }

    #[test]
    fn the_desktop_credential_crosses_the_lan_ingress_only() {
        let client = headers(&[("host", "kasa-1.local"), ("x-lgr-desktop-token", "a.b.c")]);
        assert_eq!(stamp(&client, Source::Lan, "192.168.1.20".parse().unwrap(), "the-front-secret", true)["x-lgr-desktop-token"], "a.b.c");
        assert!(stamp(&client, Source::Tunnel, "1.2.3.4".parse().unwrap(), "the-front-secret", false).get("x-lgr-desktop-token").is_none());
        assert!(stamp(&client, Source::Console, "127.0.0.1".parse().unwrap(), "the-front-secret", false).get("x-lgr-desktop-token").is_none());
        assert_eq!(stamp(&client, Source::Lan, "192.168.1.20".parse().unwrap(), "the-front-secret", true)["x-forwarded-proto"], "https");
    }

    #[test]
    fn hop_by_hop_headers_stop_at_the_ingress_but_host_never_does() {
        let client = headers(&[("host", "kasa-1"), ("connection", "keep-alive, X-Secret-Hop, host"), ("keep-alive", "timeout=5"), ("x-secret-hop", "1"), ("te", "trailers")]);
        let out = stamp(&client, Source::Lan, "192.168.1.2".parse().unwrap(), "the-front-secret", true);
        for gone in ["connection", "keep-alive", "x-secret-hop", "te"] {
            assert!(out.get(gone).is_none(), "{gone}");
        }
        assert_eq!(out["host"], "kasa-1");
    }

    #[test]
    fn only_a_websocket_upgrade_is_one() {
        assert!(is_websocket_upgrade(&headers(&[("connection", "keep-alive, Upgrade"), ("upgrade", "websocket")])));
        assert!(!is_websocket_upgrade(&headers(&[("connection", "Upgrade"), ("upgrade", "h2c")])));
        assert!(!is_websocket_upgrade(&headers(&[("upgrade", "websocket")])));
    }

    #[test]
    fn same_is_exact() {
        assert!(same(b"token", b"token"));
        assert!(!same(b"token", b"tokeN"));
        assert!(!same(b"token", b"token2"));
        assert!(!same(b"", b"x"));
    }

    // ── End to end: a real upstream, real sockets ────────────────────────────────────────────────

    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// An upstream standing in for the API: every request is answered with the headers and body it
    /// arrived with, as JSON; a WebSocket upgrade is answered 101 and then echoes raw bytes back.
    async fn echo_upstream() -> u16 {
        echo_counting().await.0
    }

    /// [`echo_upstream`], and the count of the requests it heard.
    async fn echo_counting() -> (u16, Arc<AtomicUsize>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        (listener.local_addr().unwrap().port(), echo_on(listener))
    }

    /// The stand-in API of [`echo_upstream`] on `listener`: the count of the requests it heard.
    fn echo_on(listener: TcpListener) -> Arc<AtomicUsize> {
        let heard = Arc::new(AtomicUsize::new(0));
        let count = heard.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let count = count.clone();
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |mut req: Request<Incoming>| {
                        count.fetch_add(1, Ordering::SeqCst);
                        async move {
                            if is_websocket_upgrade(req.headers()) {
                                let upgraded = hyper::upgrade::on(&mut req);
                                tokio::spawn(async move {
                                    let mut io = TokioIo::new(upgraded.await.unwrap());
                                    let mut buf = [0u8; 64];
                                    let n = io.read(&mut buf).await.unwrap();
                                    io.write_all(&buf[..n]).await.unwrap();
                                });
                                let mut r = Response::new(empty());
                                *r.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
                                r.headers_mut().insert(CONNECTION, HeaderValue::from_static("upgrade"));
                                r.headers_mut().insert(UPGRADE, HeaderValue::from_static("websocket"));
                                return Ok::<_, Infallible>(r);
                            }
                            let seen: serde_json::Map<String, serde_json::Value> =
                                req.headers().iter().map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").into())).collect();
                            let body = req.into_body().collect().await.map(|b| b.to_bytes()).unwrap_or_default();
                            Ok(text(StatusCode::OK, &serde_json::json!({ "headers": seen, "body": String::from_utf8_lossy(&body) }).to_string()))
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service).with_upgrades().await;
                });
            }
        });
        heard
    }

    /// An ingress of `source` in front of `api`, on a port of its own.
    async fn ingress(source: Source, api: u16) -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let up = Arc::new(Upstream { port: api, secret: "the-front-secret".into() });
        tokio::spawn(serve(listener, Connections::default(), move |req, peer| {
            let up = up.clone();
            async move { forward(req, source, peer, &up, source == Source::Lan).await }
        }));
        port
    }

    /// One raw HTTP/1.1 exchange, `Connection: close`: (status, head, body).
    async fn raw(port: u16, request: &str) -> (u16, String, String) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(request.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), s.read_to_end(&mut out)).await.unwrap().unwrap();
        let text = String::from_utf8_lossy(&out).into_owned();
        // A `100 Continue` before the answer, to a request that expected it.
        let text = text.strip_prefix("HTTP/1.1 100 Continue\r\n\r\n").unwrap_or(&text);
        let (head, body) = text.split_once("\r\n\r\n").unwrap_or((text, ""));
        let status = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
        (status, head.to_string(), body.to_string())
    }

    #[tokio::test]
    async fn a_request_reaches_the_api_cleaned_stamped_and_whole() {
        let lan = ingress(Source::Lan, echo_upstream().await).await;
        let (status, _, body) = raw(
            lan,
            "POST /api/x?y=1 HTTP/1.1\r\nHost: kasa-1.local:4443\r\nX-LGR-Source: console\r\nX-LGR-Front: guessed\r\n\
             X-Forwarded-For: 6.6.6.6\r\nX-LGR-Desktop-Token: a.b.c\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let seen: serde_json::Value = serde_json::from_str(&body).unwrap();
        let h = &seen["headers"];
        assert_eq!(h["x-lgr-source"], "lan");
        assert_eq!(h["x-lgr-front"], "the-front-secret");
        assert_eq!(h["x-lgr-client-ip"], "127.0.0.1");
        assert_eq!(h["x-lgr-desktop-token"], "a.b.c");
        assert_eq!(h["x-forwarded-proto"], "https");
        assert_eq!(h["host"], "kasa-1.local:4443");
        assert!(h.get("x-forwarded-for").is_none());
        assert_eq!(seen["body"], "hello");
    }

    #[tokio::test]
    async fn a_websocket_upgrade_becomes_a_pipe_to_the_api() {
        let lan = ingress(Source::Lan, echo_upstream().await).await;
        let mut s = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
        s.write_all(
            b"GET /ws/tasks HTTP/1.1\r\nHost: kasa-1.local\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
              Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
        )
        .await
        .unwrap();
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            s.read_exact(&mut byte).await.unwrap();
            head.push(byte[0]);
        }
        assert!(String::from_utf8_lossy(&head).starts_with("HTTP/1.1 101"), "{}", String::from_utf8_lossy(&head));
        // Past the 101 it is the API's socket, byte for byte.
        s.write_all(b"ping").await.unwrap();
        let mut echo = [0u8; 4];
        tokio::time::timeout(Duration::from_secs(5), s.read_exact(&mut echo)).await.unwrap().unwrap();
        assert_eq!(&echo, b"ping");
    }

    /// A listener on a port that no other test is given once it is closed, for a test that closes it
    /// and then looks at the port again: below the ports the OS hands out for port 0 and for a
    /// connect's own end (Linux 32768-60999, Windows and macOS 49152-65535).
    ///
    /// ⚠ Not port 0: a port closed there was given to a test running beside it within the 100 ms the
    /// look waits, and the look failed (#1421, 2 runs in 50 on Linux).
    async fn listener_off_the_ephemeral_ports() -> TcpListener {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let from = std::process::id() as usize;
        for _ in 0..1000 {
            let port = 20_000 + (from + NEXT.fetch_add(1, Ordering::SeqCst) * 7_919) % 12_000;
            if let Ok(listener) = TcpListener::bind(("127.0.0.1", port as u16)).await {
                return listener;
            }
        }
        panic!("no port between 20000 and 32000 to listen on");
    }

    #[tokio::test]
    async fn the_console_opens_with_its_token_only_and_keeps_its_session_to_itself() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("setup-complete");
        let listener = listener_off_the_ephemeral_ports().await;
        let port = listener.local_addr().unwrap().port();
        let up = Arc::new(Upstream { port: echo_upstream().await, secret: "the-front-secret".into() });
        let console = Arc::new(Console::new(port, "the-setup-token".into(), up, marker.clone()));
        let closed = tokio::spawn(console.serve_until_complete(listener, Connections::default(), Duration::from_millis(100)));
        let host = format!("127.0.0.1:{port}");
        let get = |path: &str, extra: &str| format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n{extra}Connection: close\r\n\r\n");

        // Its own address only: a page that rebinds its name to this machine is refused first.
        let (status, _, _) = raw(port, &format!("GET /__lgr/setup HTTP/1.1\r\nHost: attacker.example:{port}\r\nConnection: close\r\n\r\n")).await;
        assert_eq!(status, 403);
        // The page that trades the fragment's token for a session.
        let (status, head, page) = raw(port, &get("/__lgr/setup", "")).await;
        assert_eq!(status, 200);
        assert!(head.to_ascii_lowercase().contains("text/html") && page.contains("/__lgr/setup/session"));
        // Nothing else without a session.
        assert_eq!(raw(port, &get("/", "")).await.0, 403);

        let session = |token: &str| {
            let body = serde_json::json!({ "token": token }).to_string();
            format!("POST /__lgr/setup/session HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
        };
        assert_eq!(raw(port, &session("a-guess")).await.0, 403);
        let (status, head, _) = raw(port, &session("the-setup-token")).await;
        assert_eq!(status, 204);
        let cookie = head
            .lines()
            .find_map(|l| l.strip_prefix("set-cookie: ").or_else(|| l.strip_prefix("Set-Cookie: ")))
            .and_then(|c| c.split(';').next())
            .unwrap()
            .to_string();
        assert!(cookie.starts_with("lgr_setup="), "{cookie}");
        assert!(head.contains("HttpOnly") && head.contains("SameSite=Strict"), "{head}");

        // With it, the request reaches the API stamped `console`, and the session stops here.
        let (status, _, body) = raw(port, &get("/api/auth/register", &format!("Cookie: theme=dark; {cookie}\r\nX-LGR-Source: lan\r\n"))).await;
        assert_eq!(status, 200, "{body}");
        let h = &serde_json::from_str::<serde_json::Value>(&body).unwrap()["headers"];
        assert_eq!(h["x-lgr-source"], "console");
        assert_eq!(h["cookie"], "theme=dark");
        // A made-up session is no session.
        assert_eq!(raw(port, &get("/", "Cookie: lgr_setup=made-up\r\n")).await.0, 403);

        // Setup complete: the console closes itself.
        std::fs::write(&marker, "").unwrap();
        tokio::time::timeout(Duration::from_secs(5), closed).await.unwrap().unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err(), "the console still listens");
    }

    /// A console as one round of the supervisor starts it, on a port of its own.
    async fn console_round(token: &str, api: u16, marker: PathBuf) -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let up = Arc::new(Upstream { port: api, secret: "the-front-secret".into() });
        let c = Arc::new(Console::new(port, token.into(), up, marker));
        tokio::spawn(c.serve_until_complete(listener, Connections::default(), Duration::from_millis(100)));
        port
    }

    #[tokio::test]
    async fn global_s_redirect_back_is_asked_for_again_from_the_console_s_own_origin() {
        let dir = tempfile::tempdir().unwrap();
        let port = console_round("the-setup-token", echo_upstream().await, dir.path().join("setup-complete")).await;
        let host = format!("127.0.0.1:{port}");
        let get = |path: &str, extra: &str| format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n{extra}Connection: close\r\n\r\n");
        let fetch = |site: &str, mode: &str, dest: &str| format!("Sec-Fetch-Site: {site}\r\nSec-Fetch-Mode: {mode}\r\nSec-Fetch-Dest: {dest}\r\n");
        let back = "/auth/idp/callback?code=the-code&state=the-state";
        let cross = fetch("cross-site", "navigate", "document");

        // lgrai.app's redirect back, which the SameSite=Strict session does not come with: a page
        // that asks for the same address again, repeating nothing of it.
        let (status, head, body) = raw(port, &get(back, &cross)).await;
        assert_eq!(status, 200, "{body}");
        let head = head.to_ascii_lowercase();
        assert!(head.contains("text/html") && head.contains("cache-control: no-store") && head.contains("referrer-policy: no-referrer"), "{head}");
        assert!(body.contains("location.replace(location.href)") && !body.contains("the-code"), "{body}");

        // Asked again from the console's own origin, still without the session: refused, as before.
        // That is also why the page cannot load itself again and again.
        assert_eq!(raw(port, &get(back, &fetch("same-origin", "navigate", "document"))).await.0, 403);
        // That path only, and only a top-level navigation another site started.
        for (request, what) in [
            (get("/auth/idp/callback/", &cross), "another path"),
            (get("/auth/idp/callbacks?code=c", &cross), "a longer path"),
            (get("/api/auth/idp/redeem", &cross), "the API"),
            (get(back, &fetch("same-site", "navigate", "document")), "a same-site navigation"),
            (get(back, &fetch("none", "navigate", "document")), "one the person started"),
            (get(back, &fetch("cross-site", "navigate", "iframe")), "a frame"),
            (get(back, &fetch("cross-site", "no-cors", "image")), "a subresource"),
            (get(back, ""), "a client that sends no fetch metadata"),
            (format!("POST {back} HTTP/1.1\r\nHost: {host}\r\n{cross}Content-Length: 0\r\nConnection: close\r\n\r\n"), "a POST"),
        ] {
            assert_eq!(raw(port, &request).await.0, 403, "{what}");
        }

        // With the session, the second request reaches the API as any other does.
        let cookie = format!("{SESSION_COOKIE}={}", crate::front::setup_session("the-setup-token"));
        let (status, _, body) = raw(port, &get(back, &format!("Cookie: {cookie}\r\n{}", fetch("same-origin", "navigate", "document")))).await;
        assert_eq!(status, 200, "{body}");
        let seen: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(seen["headers"]["x-lgr-source"], "console");
        assert!(seen["headers"].get("cookie").is_none(), "the session went on to the API: {seen}");
    }

    #[tokio::test]
    async fn a_console_stopped_with_its_round_lets_go_of_its_port() {
        let dir = tempfile::tempdir().unwrap();
        let listener = listener_off_the_ephemeral_ports().await;
        let port = listener.local_addr().unwrap().port();
        let up = Arc::new(Upstream { port: echo_upstream().await, secret: "the-front-secret".into() });
        let console = Arc::new(Console::new(port, "the-setup-token".into(), up, dir.path().join("setup-complete")));
        // What a stop or a restart in place does to every ingress: abort the task the round spawned.
        let round = tokio::spawn(console.serve_until_complete(listener, Connections::default(), Duration::from_millis(100)));
        tokio::time::sleep(Duration::from_millis(100)).await;
        round.abort();
        let _ = round.await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        // The next round's console binds the same port: the accept loop went with the round.
        TcpListener::bind(("127.0.0.1", port)).await.expect("the old console still holds its port");
    }

    /// One answer off a connection that stays open: its head, then the body its length says.
    async fn read_answer(s: &mut TcpStream) -> String {
        let mut got = Vec::new();
        let mut byte = [0u8; 1];
        while !got.ends_with(b"\r\n\r\n") {
            let n = tokio::time::timeout(Duration::from_secs(5), s.read(&mut byte)).await.unwrap().unwrap();
            assert_eq!(n, 1, "the connection closed mid-answer");
            got.push(byte[0]);
        }
        let head = String::from_utf8_lossy(&got).into_owned();
        let length = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap())).unwrap_or(0);
        let mut body = vec![0u8; length];
        tokio::time::timeout(Duration::from_secs(5), s.read_exact(&mut body)).await.unwrap().unwrap();
        head + &String::from_utf8_lossy(&body)
    }

    /// A browser polling setup's state, or PowerShell, keeps its connection alive. After a restart in
    /// place nothing of the old round may answer on it: its console, its token, its supervisor (the
    /// Windows master lane: setup's settings never read as applied, and a reset's link was refused).
    #[tokio::test]
    async fn a_connection_kept_alive_ends_with_its_round() {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let up = Arc::new(Upstream { port: echo_upstream().await, secret: "the-front-secret".into() });
        let console = Arc::new(Console::new(port, "the-setup-token".into(), up, dir.path().join("setup-complete")));
        let connections = Connections::default();
        let round = tokio::spawn(console.serve_until_complete(listener, connections.clone(), Duration::from_millis(100)));

        // One connection, answered, and still open.
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let ask = format!("GET /__lgr/setup HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");
        s.write_all(ask.as_bytes()).await.unwrap();
        let first = read_answer(&mut s).await;
        assert!(first.starts_with("HTTP/1.1 200"), "{first}");

        // The round ends as a stop or a restart in place ends it: its ingresses first, then, once its
        // children have stopped, the connections they accepted (`Supervisor::shutdown`).
        round.abort();
        let _ = round.await;
        connections.close();

        // Nothing answers on it: the client opens another, which reaches the next round.
        let _ = s.write_all(ask.as_bytes()).await;
        let mut rest = Vec::new();
        let read = tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut rest)).await;
        assert!(read.is_ok(), "the old round still holds the connection open");
        assert!(rest.is_empty(), "the old round answered: {}", String::from_utf8_lossy(&rest));
    }

    #[tokio::test]
    async fn a_setup_session_outlives_a_restart_in_place_but_not_a_new_token() {
        let dir = tempfile::tempdir().unwrap();
        let api = echo_upstream().await;
        let marker = dir.path().join("setup-complete");
        let cookie = format!("{SESSION_COOKIE}={}", crate::front::setup_session("the-setup-token"));
        let get = |port: u16, path: &str| format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: {cookie}\r\nConnection: close\r\n\r\n");

        // Setup restarts the supervisor to apply what it chose: the page's cookie still opens the next
        // round's console, which has the same token.
        let next_round = console_round("the-setup-token", api, marker.clone()).await;
        assert_eq!(raw(next_round, &get(next_round, "/api/auth/me")).await.0, 200);
        // Setup's own paths are the console's: before the steps are wired in, they wait, and never
        // reach the API.
        let (status, _, body) = raw(next_round, &get(next_round, "/__lgr/setup/api/state")).await;
        assert_eq!(status, 503, "{body}");
        assert!(!body.contains("x-lgr-source"), "setup reached the API: {body}");

        // `setup reset` makes a new token: every session the old one opened ends.
        let after_reset = console_round("a-new-token", api, marker).await;
        assert_eq!(raw(after_reset, &get(after_reset, "/api/auth/me")).await.0, 403);
        assert_ne!(crate::front::setup_session("the-setup-token"), "the-setup-token", "the cookie never carries the token");
    }

    #[tokio::test]
    async fn the_lan_ingress_speaks_tls_on_the_masters_own_certificate() {
        let dir = tempfile::tempdir().unwrap();
        let names = crate::certs::wanted_names(&["kasa-1".into(), "kasa-1.local".into()], &[]);
        let identity = crate::certs::LanIdentity::ensure(dir.path(), &names).unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let up = Arc::new(Upstream { port: echo_upstream().await, secret: "the-front-secret".into() });
        let tls = identity.server_config().unwrap();
        let ca_pem = identity.ca_pem.clone();
        let lan = Arc::new(std::sync::Mutex::new(identity));
        let served = lan.clone();
        tokio::spawn(serve_tls(listener, tls, Connections::default(), move |req, peer| {
            let (up, lan) = (up.clone(), served.clone());
            async move {
                if let Some(answer) = lan_ca_answer(&req, &lan) {
                    return answer;
                }
                forward(req, Source::Lan, peer, &up, true).await
            }
        }));

        let connect = |roots: rustls::RootCertStore, name: &'static str| async move {
            let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_root_certificates(roots)
                .with_no_client_auth();
            let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let server = rustls::pki_types::ServerName::try_from(name).unwrap();
            tokio_rustls::TlsConnector::from(Arc::new(config)).connect(server, tcp).await
        };
        // Pinned to the master's CA, by name and by address.
        let mut pinned = rustls::RootCertStore::empty();
        use rustls::pki_types::pem::PemObject;
        pinned.add(rustls::pki_types::CertificateDer::from_pem_slice(ca_pem.as_bytes()).unwrap()).unwrap();
        for name in ["kasa-1.local", "127.0.0.1"] {
            let mut tls = connect(pinned.clone(), name).await.unwrap_or_else(|e| panic!("{name}: {e}"));
            tls.write_all(format!("GET /api/x HTTP/1.1\r\nHost: {name}:{port}\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
            let mut out = Vec::new();
            let _ = tls.read_to_end(&mut out).await;
            let text = String::from_utf8_lossy(&out);
            assert!(text.starts_with("HTTP/1.1 200"), "{name}: {text}");
            let body = text.split_once("\r\n\r\n").unwrap().1;
            let h = &serde_json::from_str::<serde_json::Value>(body).unwrap()["headers"];
            assert_eq!(h["x-lgr-source"], "lan");
            assert_eq!(h["x-forwarded-proto"], "https");
        }
        // The CA, for a desktop pairing with this master: answered by the ingress itself, exactly the
        // CA it is pinned to, and to GET only (anything else goes to the API as usual).
        let mut tls = connect(pinned.clone(), "kasa-1.local").await.unwrap();
        tls.write_all(format!("GET {CA_PATH} HTTP/1.1\r\nHost: kasa-1.local:{port}\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
        let mut out = Vec::new();
        let _ = tls.read_to_end(&mut out).await;
        let text = String::from_utf8_lossy(&out);
        assert!(text.starts_with("HTTP/1.1 200"), "{text}");
        assert!(text.to_ascii_lowercase().contains("application/x-pem-file"), "{text}");
        assert_eq!(text.split_once("\r\n\r\n").unwrap().1, ca_pem);
        // And what a paired desktop follows a rotation by: the CA in force, then the next one once announced.
        let ca_json = || async {
            let mut tls = connect(pinned.clone(), "kasa-1.local").await.unwrap();
            tls.write_all(format!("GET {CA_JSON_PATH} HTTP/1.1\r\nHost: kasa-1.local:{port}\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
            let mut out = Vec::new();
            let _ = tls.read_to_end(&mut out).await;
            let text = String::from_utf8_lossy(&out).into_owned();
            serde_json::from_str::<serde_json::Value>(text.split_once("\r\n\r\n").unwrap().1).unwrap()
        };
        let before = ca_json().await;
        assert_eq!(before["current"]["pem"], ca_pem.as_str());
        assert!(before["next"].is_null());
        let next = lan.lock().unwrap().announce_rotation(time::OffsetDateTime::now_utc(), crate::certs::ROTATION_LEAD).unwrap();
        assert_eq!(ca_json().await["next"]["fingerprint"], next.fingerprint.as_str());
        let mut tls = connect(pinned.clone(), "kasa-1.local").await.unwrap();
        tls.write_all(format!("POST {CA_PATH} HTTP/1.1\r\nHost: kasa-1.local:{port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
        let mut out = Vec::new();
        let _ = tls.read_to_end(&mut out).await;
        assert!(String::from_utf8_lossy(&out).contains("x-lgr-source"), "a POST is the API's");

        // A name the certificate does not carry, and a client that does not trust the CA: no handshake.
        assert!(connect(pinned.clone(), "attacker.example").await.is_err());
        assert!(connect(rustls::RootCertStore::empty(), "kasa-1.local").await.is_err());
    }

    // ── The hold (FR-20.124, B49): a request waits for the API instead of a 502 ────────────────────

    /// An API that is away: a port on loopback that refuses, and stays the test's. Bound and not
    /// listening, so a connect to it is refused, and no other test is given the port (a listener on
    /// port 0, or a connect's own end) while this lives. `listen` on it is the API back.
    ///
    /// ⚠ Never a port found free and let go (bind, read the port, drop): another test running at the
    /// same time was given it for its stand-in API, which then answered the requests that were to be
    /// held (#1421, about 2 runs in 11 on Linux).
    fn away_api() -> (tokio::net::TcpSocket, u16) {
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
        let port = socket.local_addr().unwrap().port();
        (socket, port)
    }

    /// An ingress in front of `api` whose way has this budget and cap. Each test names its own
    /// secret, so no other test's way is its.
    async fn held_ingress(api: u16, secret: &str, budget: Duration, cap: usize) -> (u16, Arc<Way>) {
        ingress_on(Way::new(Place { port: api, secret: secret.into() }, budget, cap, cap)).await
    }

    /// A LAN ingress in front of `way`'s place, which is its way.
    async fn ingress_on(way: Way) -> (u16, Arc<Way>) {
        let Place { port: api, secret } = way.place();
        let way = Arc::new(way);
        ways().lock().unwrap().insert((api, secret.to_string()), way.clone());
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let up = Arc::new(Upstream { port: api, secret: secret.to_string() });
        tokio::spawn(serve(listener, Connections::default(), move |req, peer| {
            let up = up.clone();
            async move { forward(req, Source::Lan, peer, &up, true).await }
        }));
        (port, way)
    }

    fn get(path: &str) -> String {
        format!("GET {path} HTTP/1.1\r\nHost: kasa-1\r\nConnection: close\r\n\r\n")
    }

    /// Until `cond` holds, two seconds at most.
    async fn until(what: &str, cond: impl Fn() -> bool) {
        for _ in 0..200 {
            if cond() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("never: {what}");
    }

    #[tokio::test]
    async fn a_request_waits_for_an_api_that_is_away_and_reaches_it_once_it_is_back() {
        let (away, api) = away_api();
        let (lan, way) = held_ingress(api, "s-away", Duration::from_secs(8), 8).await;
        let ask = get("/api/x");
        let asked = tokio::spawn(async move { raw(lan, &ask).await });
        until("the request is held", || way.held() == 1).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!asked.is_finished(), "answered while the API was away");
        // The API's next start takes the port, and the request that waited is its first.
        let heard = echo_on(away.listen(1024).unwrap());
        let (status, _, body) = asked.await.unwrap();
        assert_eq!(status, 200, "{body}");
        assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap()["headers"]["x-lgr-front"], "s-away");
        assert_eq!((heard.load(Ordering::SeqCst), way.held()), (1, 0));
    }

    #[tokio::test]
    async fn a_request_held_to_the_end_of_its_budget_is_a_503_with_retry_after_and_never_sent() {
        let (_away, api) = away_api();
        let (lan, way) = held_ingress(api, "s-budget", Duration::from_millis(700), 8).await;
        let began = std::time::Instant::now();
        let (status, head, body) = raw(lan, &get("/api/x")).await;
        let waited = began.elapsed();
        assert_eq!(status, 503, "{head}{body}");
        assert!(head.to_ascii_lowercase().contains(&format!("retry-after: {RETRY_AFTER_SECS}")), "{head}");
        assert_eq!(body, HOLD_WORDS);
        // Its budget, and no more: every connect is bounded by it.
        assert!(waited >= Duration::from_millis(650) && waited < Duration::from_millis(700 + 1000), "{waited:?}");
        assert_eq!(way.held(), 0);
    }

    #[test]
    fn the_code_goes_to_a_client_that_asks_for_json_and_no_page() {
        for (accept, coded) in [
            // axios, the web app's client.
            (vec!["application/json, text/plain, */*"], true),
            (vec!["Application/JSON"], true),
            (vec!["text/plain", "application/json"], true),
            // LGR Desktop and curl; a browser's page load; a page load that takes JSON too.
            (vec![], false),
            (vec!["*/*"], false),
            (vec!["text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"], false),
            (vec!["text/html, application/json"], false),
            (vec!["application/json", "text/html"], false),
        ] {
            assert_eq!(reads_codes(accept.iter().copied()), coded, "{accept:?}");
        }
    }

    /// FR-20.134: every way a request is answered unsent names itself to the web app, and the request
    /// whose sending began (its 502) never does. Everybody else reads the words as before the code.
    #[tokio::test]
    async fn a_request_never_sent_says_its_code_to_the_web_app_and_the_words_alone_to_everybody_else() {
        const AXIOS: &str = "Accept: application/json, text/plain, */*\r\n";
        let ask = |accept: &str, body: &str| {
            format!("POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\n{accept}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
        };
        let is_coded = |(status, head, body): (u16, String, String), what: &str| {
            let head = head.to_ascii_lowercase();
            assert_eq!(status, 503, "{what}: {head}{body}");
            assert!(head.contains("content-type: application/json") && head.contains(&format!("retry-after: {RETRY_AFTER_SECS}")), "{what}: {head}");
            let said: serde_json::Value = serde_json::from_str(&body).unwrap();
            // No `message`: a web app from before the code would show it in English.
            assert_eq!(said, serde_json::json!({ "code": "server_updating", "detail": HOLD_WORDS }), "{what}");
        };
        let (_away, api) = away_api();
        let (lan, way) = held_ingress(api, "s-coded", Duration::from_millis(400), 1).await;
        is_coded(raw(lan, &ask(AXIOS, "sale")).await, "the budget");
        // Declared over the bound, and answered before it is sent.
        let over = ask(AXIOS, "").replace("Content-Length: 0", &format!("Content-Length: {}", HOLD_BODY_MAX + 1));
        is_coded(raw(lan, &over).await, "the body");
        for accept in ["", "Accept: */*\r\n", "Accept: text/html,*/*;q=0.8\r\n"] {
            let (status, head, body) = raw(lan, &ask(accept, "sale")).await;
            assert_eq!((status, body.as_str()), (503, HOLD_WORDS), "{accept}");
            assert!(head.to_ascii_lowercase().contains("content-type: text/plain"), "{accept}: {head}");
        }
        let first = ask("", "sale");
        let first = tokio::spawn(async move { raw(lan, &first).await });
        until("the first is held", || way.held() == 1).await;
        is_coded(raw(lan, &ask(AXIOS, "sale")).await, "the cap");
        first.await.unwrap();

        // An API that takes the request and is gone: it may have run.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (lan, _way) = held_ingress(listener.local_addr().unwrap().port(), "s-began", Duration::from_secs(2), 8).await;
        tokio::spawn(async move {
            loop {
                let (mut s, _) = listener.accept().await.unwrap();
                let _ = s.read(&mut [0u8; 64]).await;
            }
        });
        let (status, _, body) = raw(lan, &ask(AXIOS, "sale")).await;
        assert_eq!(status, 502, "{body}");
        assert!(!body.contains(HOLD_CODE), "{body}");
    }

    #[tokio::test]
    async fn a_hold_holds_every_request_until_it_ends_and_they_go_where_the_way_then_sends() {
        let (before, heard_before) = echo_counting().await;
        let (after, heard_after) = echo_counting().await;
        let (lan, way) = held_ingress(before, "s-place", Duration::from_secs(8), 8).await;
        way.hold();
        let sale = "POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\nContent-Length: 4\r\nConnection: close\r\n\r\nsale";
        let asked = tokio::spawn(raw(lan, sale));
        until("the sale is held", || way.held() == 1).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!asked.is_finished(), "answered during the hold");
        // The handover: the next API, with its own secret, then the hold's end.
        way.send_to(after, "the-next-secret");
        way.release();
        let (status, _, body) = asked.await.unwrap();
        assert_eq!(status, 200, "{body}");
        let seen: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!((seen["headers"]["x-lgr-front"].as_str(), seen["body"].as_str()), (Some("the-next-secret"), Some("sale")));
        assert_eq!((heard_before.load(Ordering::SeqCst), heard_after.load(Ordering::SeqCst)), (0, 1));
    }

    #[tokio::test]
    async fn over_the_cap_a_request_is_answered_503_at_once_and_the_held_one_goes_on() {
        let (api, heard) = echo_counting().await;
        let (lan, way) = held_ingress(api, "s-cap", Duration::from_secs(8), 1).await;
        way.hold();
        let ask = get("/api/first");
        let first = tokio::spawn(async move { raw(lan, &ask).await });
        until("the first is held", || way.held() == 1).await;
        let began = std::time::Instant::now();
        let (status, head, body) = raw(lan, &get("/api/second")).await;
        assert_eq!(status, 503, "{head}{body}");
        assert!(head.to_ascii_lowercase().contains(&format!("retry-after: {RETRY_AFTER_SECS}")), "{head}");
        assert!(began.elapsed() < Duration::from_secs(1), "the one over the cap waited: {:?}", began.elapsed());
        way.release();
        assert_eq!(first.await.unwrap().0, 200);
        assert_eq!(heard.load(Ordering::SeqCst), 1, "only the held one reached the API");
    }

    #[tokio::test]
    async fn a_websocket_upgrade_is_held_too() {
        let (api, heard) = echo_counting().await;
        let (lan, way) = held_ingress(api, "s-ws", Duration::from_secs(8), 8).await;
        way.hold();
        let mut s = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
        s.write_all(b"GET /ws/fiscal-bridge HTTP/1.1\r\nHost: kasa-1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").await.unwrap();
        until("the upgrade is held", || way.held() == 1).await;
        let mut byte = [0u8; 1];
        assert!(tokio::time::timeout(Duration::from_millis(300), s.read(&mut byte)).await.is_err(), "answered during the hold");
        assert_eq!(heard.load(Ordering::SeqCst), 0);
        way.release();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            tokio::time::timeout(Duration::from_secs(5), s.read_exact(&mut byte)).await.unwrap().unwrap();
            head.push(byte[0]);
        }
        assert!(head.starts_with(b"HTTP/1.1 101"), "{}", String::from_utf8_lossy(&head));
        s.write_all(b"ping").await.unwrap();
        let mut echo = [0u8; 4];
        tokio::time::timeout(Duration::from_secs(5), s.read_exact(&mut echo)).await.unwrap().unwrap();
        assert_eq!(&echo, b"ping");
    }

    #[tokio::test]
    async fn a_held_request_whose_client_has_gone_is_never_sent() {
        let (api, heard) = echo_counting().await;
        let (lan, way) = held_ingress(api, "s-gone", Duration::from_secs(8), 8).await;
        way.hold();
        for (request, what) in [
            ("GET /api/presence HTTP/1.1\r\nHost: kasa-1\r\n\r\n", "a read"),
            ("POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n{\"total\":120}", "a sale, its body whole"),
            ("GET /ws/tasks HTTP/1.1\r\nHost: kasa-1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n", "an upgrade"),
        ] {
            let mut s = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
            s.write_all(request.as_bytes()).await.unwrap();
            until(&format!("{what} is held"), || way.held() == 1).await;
            // The page closes: its connection with it.
            drop(s);
            until(&format!("{what} is dropped"), || way.held() == 0).await;
        }
        way.release();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(heard.load(Ordering::SeqCst), 0, "a request whose client had gone reached the API");
    }

    #[tokio::test]
    async fn a_request_the_api_took_and_never_answered_is_a_502_at_once() {
        // The API takes the request and dies under it: its outcome is unknown, so it is not held
        // and not sent again (the design's rows 34 and 51).
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let api = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let (mut s, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf).await;
            }
        });
        let (lan, way) = held_ingress(api, "s-taken", Duration::from_secs(8), 8).await;
        let began = std::time::Instant::now();
        let (status, _, body) = raw(lan, &get("/api/sale")).await;
        assert_eq!(status, 502, "{body}");
        assert!(body.contains("starting"), "{body}");
        assert!(began.elapsed() < Duration::from_secs(2), "it was held: {:?}", began.elapsed());
        assert_eq!(way.held(), 0);
    }

    #[test]
    fn every_ingress_of_a_round_shares_one_way() {
        let lan_and_console = Upstream { port: 41_234, secret: "s-shared".into() };
        let tunnel = Upstream { port: 41_234, secret: "s-shared".into() };
        assert!(Arc::ptr_eq(&lan_and_console.way(), &tunnel.way()));
        // Another round (another port or another secret) has a way of its own.
        assert!(!Arc::ptr_eq(&lan_and_console.way(), &Upstream { port: 41_234, secret: "s-next-round".into() }.way()));
        assert!(!Arc::ptr_eq(&lan_and_console.way(), &Upstream { port: 41_235, secret: "s-shared".into() }.way()));
        assert_eq!(lan_and_console.way().place(), Place { port: 41_234, secret: "s-shared".into() });
        // The hold's numbers: ten seconds, 256 at once, of which the tunnel takes 192 at most.
        let way = lan_and_console.way();
        assert_eq!((way.budget, way.cap, way.tunnel_cap), (Duration::from_secs(10), 256, 192));
        assert_eq!(HOLD_CAP - HOLD_CAP_TUNNEL, 64, "the LAN and the console keep 64");
    }

    /// A body in chunks of 4 KiB, its last chunk and the end.
    fn chunked(body: &str) -> String {
        let mut out: String = body.as_bytes().chunks(4096).map(|c| format!("{:x}\r\n{}\r\n", c.len(), String::from_utf8_lossy(c))).collect();
        out.push_str("0\r\n\r\n");
        out
    }

    /// 100 000 bytes of text, a basket far over hyper's first read of 8 KB.
    fn basket() -> String {
        (0..100_000u32).map(|i| char::from(b'a' + (i % 26) as u8)).collect()
    }

    /// `request` sent whole during a hold, its connection then closed, the hold then ended: the API
    /// must hear nothing.
    async fn sent_whole_then_gone(secret: &str, request: &str) {
        let (api, heard) = echo_counting().await;
        let (lan, way) = held_ingress(api, secret, Duration::from_secs(8), 8).await;
        way.hold();
        let mut s = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
        s.write_all(request.as_bytes()).await.unwrap();
        until("it is held", || way.held() == 1).await;
        // The page closes, its whole request sent: its connection with it.
        drop(s);
        until("it is dropped", || way.held() == 0).await;
        way.release();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(heard.load(Ordering::SeqCst), 0, "a request whose client had gone reached the API");
    }

    #[tokio::test]
    async fn a_held_body_of_100_000_bytes_sent_whole_whose_client_goes_is_never_sent() {
        let basket = basket();
        sent_whole_then_gone("s-gone-body", &format!("POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\nContent-Length: {}\r\n\r\n{basket}", basket.len())).await;
    }

    #[tokio::test]
    async fn a_held_chunked_body_sent_whole_whose_client_goes_is_never_sent() {
        sent_whole_then_gone("s-gone-chunked", &format!("POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\nTransfer-Encoding: chunked\r\n\r\n{}", chunked("{\"total\":120}"))).await;
    }

    #[tokio::test]
    async fn a_held_request_that_expects_100_continue_is_let_continue_in_the_hold_and_never_sent_once_its_client_goes() {
        let (api, heard) = echo_counting().await;
        let (lan, way) = held_ingress(api, "s-gone-expect", Duration::from_secs(8), 8).await;
        way.hold();
        let mut s = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
        s.write_all(b"POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\nContent-Type: application/json\r\nExpect: 100-continue\r\nContent-Length: 13\r\n\r\n").await.unwrap();
        until("the sale is held", || way.held() == 1).await;
        // As curl does: a second for `100 Continue`, then the body anyway.
        let mut interim = [0u8; 25];
        let continued = tokio::time::timeout(Duration::from_secs(1), s.read_exact(&mut interim)).await.is_ok_and(|r| r.is_ok());
        s.write_all(b"{\"total\":120}").await.unwrap();
        assert!(continued, "no 100 Continue during the hold: {}", String::from_utf8_lossy(&interim));
        assert_eq!(&interim, b"HTTP/1.1 100 Continue\r\n\r\n");
        drop(s);
        until("the sale is dropped", || way.held() == 0).await;
        way.release();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(heard.load(Ordering::SeqCst), 0, "a request whose client had gone reached the API");
    }

    /// A sale of 13 bytes, its body whole, its connection kept alive.
    const SALE: &str = "POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n{\"total\":120}";

    /// How a held request's client goes.
    #[derive(Clone, Copy)]
    enum Goes {
        /// It closes its connection: a FIN.
        Closes,
        /// It resets it: an RST (no linger).
        Resets,
    }

    /// [`SALE`] held, `behind` sent with it after its body, then its client gone: its place in the
    /// hold is given back during the hold, and the API hears nothing (#1404). hyper looks for the
    /// close only while its read buffer is empty, and `behind` is in it, so only the connection's
    /// [`ClientWatch`] sees it.
    async fn held_then_gone(secret: &str, behind: &str, goes: Goes) {
        let (api, heard) = echo_counting().await;
        let (lan, way) = held_ingress(api, secret, Duration::from_secs(8), 8).await;
        way.hold();
        let mut s = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
        s.write_all(format!("{SALE}{behind}").as_bytes()).await.unwrap();
        until("the sale is held", || way.held() == 1).await;
        // hyper has read what came behind the body by now, and reads no more.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(way.held(), 1, "dropped before its client went");
        // The page closes: its connection with it.
        if let Goes::Resets = goes {
            s.set_zero_linger().unwrap();
        }
        drop(s);
        until("the sale is dropped during the hold", || way.held() == 0).await;
        way.release();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(heard.load(Ordering::SeqCst), 0, "a request whose client had gone reached the API");
    }

    /// Was the known limit of B49 (`pipelined_client_close_is_not_seen_known_limit`): the sale went
    /// to the API at the release. Its client sent a second request behind it, as a client that
    /// pipelines does.
    #[tokio::test]
    async fn a_held_request_with_another_pipelined_behind_it_whose_client_goes_is_never_sent() {
        held_then_gone("s-pipelined", &get("/api/presence"), Goes::Closes).await;
    }

    #[tokio::test]
    async fn a_held_request_with_a_stray_crlf_behind_it_whose_client_goes_is_never_sent() {
        // RFC 9112 §2.2: a client may send a CRLF after a request's body.
        held_then_gone("s-crlf", "\r\n", Goes::Closes).await;
    }

    #[tokio::test]
    async fn a_held_request_whose_client_resets_its_connection_is_never_sent() {
        held_then_gone("s-reset", &get("/api/presence"), Goes::Resets).await;
    }

    #[tokio::test]
    async fn a_held_request_whose_client_goes_behind_bytes_hyper_has_not_read_is_never_sent() {
        // 48 KiB behind the sale: hyper reads its first 8 KiB, and the rest waits unread in the
        // socket, ahead of the FIN. A look that read or peeked the socket would see data, never the
        // close behind it.
        let import = "x".repeat(48 * 1024);
        let behind = format!("POST /api/import HTTP/1.1\r\nHost: kasa-1\r\nContent-Length: {}\r\n\r\n{import}", import.len());
        held_then_gone("s-unread", &behind, Goes::Closes).await;
    }

    #[tokio::test]
    async fn a_held_request_whose_client_sends_more_and_stays_reaches_the_api_after_the_hold() {
        let (api, heard) = echo_counting().await;
        let (lan, way) = held_ingress(api, "s-more-stays", Duration::from_secs(8), 8).await;
        way.hold();
        let mut s = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
        s.write_all(format!("{SALE}\r\n").as_bytes()).await.unwrap();
        until("the sale is held", || way.held() == 1).await;
        // More comes during the hold, a request behind the sale, and the client stays.
        tokio::time::sleep(Duration::from_millis(100)).await;
        s.write_all(get("/api/presence").as_bytes()).await.unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(way.held(), 1, "a client that stayed was taken for gone");
        let mut byte = [0u8; 1];
        assert!(tokio::time::timeout(Duration::from_millis(10), s.read(&mut byte)).await.is_err(), "answered during the hold");
        way.release();
        let mut out = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut out)).await.unwrap().unwrap();
        let out = String::from_utf8_lossy(&out);
        // The sale's answer, then the next request's: both reached the API, in order.
        assert_eq!(out.matches("HTTP/1.1 200").count(), 2, "{out}");
        let sale_at = out.find("{\\\"total\\\":120}").expect("the sale's body reached the API");
        assert!(sale_at < out.rfind("HTTP/1.1 200").unwrap(), "{out}");
        assert_eq!((heard.load(Ordering::SeqCst), way.held()), (2, 0));
    }

    /// A stand-in API that answers a sale with its body once `answer` is notified, and any other
    /// request at once: the count of the requests it heard.
    fn answering_a_sale_when_told(listener: TcpListener, answer: Arc<tokio::sync::Notify>) -> Arc<AtomicUsize> {
        let heard = Arc::new(AtomicUsize::new(0));
        let count = heard.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let (count, answer) = (count.clone(), answer.clone());
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                        count.fetch_add(1, Ordering::SeqCst);
                        let answer = answer.clone();
                        async move {
                            let sale = req.uri().path() == "/api/sale";
                            let body = req.into_body().collect().await.map(|b| b.to_bytes()).unwrap_or_default();
                            if sale {
                                answer.notified().await;
                            }
                            Ok::<_, Infallible>(text(StatusCode::OK, &String::from_utf8_lossy(&body)))
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
                });
            }
        });
        heard
    }

    /// The watch ends where the API's port took the held request (`forward` drops its `Watching`),
    /// and no later (#1421). A client that pipelines, whose sale was held and has gone on, then shuts
    /// its sending side (`shutdown(SHUT_WR)`) while the API works on the sale, and reads the sale's
    /// answer: hyper does not see that half-close (the request pipelined behind is in its read
    /// buffer), and the watch no longer looks. A watch that outlived the hold took it for gone.
    #[tokio::test]
    async fn a_client_that_half_closes_once_its_held_request_has_gone_on_still_reads_its_answer() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let api = listener.local_addr().unwrap().port();
        let answer = Arc::new(tokio::sync::Notify::new());
        let heard = answering_a_sale_when_told(listener, answer.clone());
        let (lan, way) = held_ingress(api, "s-half-close-after", Duration::from_secs(8), 8).await;
        way.hold();
        let mut s = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
        s.write_all(format!("{SALE}{}", get("/api/presence")).as_bytes()).await.unwrap();
        until("the sale is held", || way.held() == 1).await;
        way.release();
        // The API has the sale and has not answered yet: the hold is over, and its watch with it.
        until("the sale reaches the API", || heard.load(Ordering::SeqCst) == 1).await;
        assert_eq!(way.held(), 0);
        s.shutdown().await.unwrap();
        // Longer than a watch takes to see the FIN, on either platform (50 ms on Windows).
        tokio::time::sleep(Duration::from_millis(300)).await;
        answer.notify_one();
        let mut out = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut out)).await;
        let out = String::from_utf8_lossy(&out);
        assert!(out.starts_with("HTTP/1.1 200") && out.contains("{\"total\":120}"), "the sale's answer never came back: {out:?}");
    }

    #[tokio::test]
    async fn over_tls_a_held_request_with_another_pipelined_behind_it_whose_client_goes_is_never_sent() {
        let dir = tempfile::tempdir().unwrap();
        let names = crate::certs::wanted_names(&["kasa-1".into()], &[]);
        let identity = crate::certs::LanIdentity::ensure(dir.path(), &names).unwrap();
        let (api, heard) = echo_counting().await;
        let way = Arc::new(Way::new(Place { port: api, secret: "s-tls-pipelined".into() }, Duration::from_secs(8), 8, 8));
        ways().lock().unwrap().insert((api, "s-tls-pipelined".into()), way.clone());
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let lan = listener.local_addr().unwrap().port();
        let up = Arc::new(Upstream { port: api, secret: "s-tls-pipelined".into() });
        tokio::spawn(serve_tls(listener, identity.server_config().unwrap(), Connections::default(), move |req, peer| {
            let up = up.clone();
            async move { forward(req, Source::Lan, peer, &up, true).await }
        }));
        let mut roots = rustls::RootCertStore::empty();
        use rustls::pki_types::pem::PemObject;
        roots.add(rustls::pki_types::CertificateDer::from_pem_slice(identity.ca_pem.as_bytes()).unwrap()).unwrap();
        let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
        let tcp = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
        let name = rustls::pki_types::ServerName::try_from("kasa-1").unwrap();
        way.hold();
        let mut tls = tokio_rustls::TlsConnector::from(Arc::new(config)).connect(name, tcp).await.unwrap();
        tls.write_all(format!("{SALE}{}", get("/api/presence")).as_bytes()).await.unwrap();
        until("the sale is held", || way.held() == 1).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        // The page closes its socket, no TLS close first: a FIN under the TLS.
        drop(tls);
        until("the sale is dropped during the hold", || way.held() == 0).await;
        way.release();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(heard.load(Ordering::SeqCst), 0, "a request whose client had gone reached the API");
    }

    #[tokio::test]
    async fn the_client_s_socket_is_watched_only_while_a_request_of_it_is_held() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let (server, _) = listener.accept().await.unwrap();
        let watch = Arc::new(ClientWatch::new(raw_sock(&server)));
        // Its client goes while nothing is held: not seen, and not looked for.
        drop(client);
        let gone = watch.gone();
        tokio::pin!(gone);
        assert!(tokio::time::timeout(Duration::from_millis(300), &mut gone).await.is_err(), "seen with nothing held");
        // A hold that begins sees it.
        let held = watch.watching();
        tokio::time::timeout(Duration::from_secs(2), &mut gone).await.expect("not seen while a request was held");
        // A hold that ended no longer looks.
        drop(held);
        assert!(tokio::time::timeout(Duration::from_millis(300), watch.gone()).await.is_err(), "seen after the hold ended");
        assert_eq!(*watch.holding.borrow(), 0);
        drop(server);
    }

    #[tokio::test]
    async fn a_held_body_whose_client_stays_reaches_the_api_whole_after_the_hold() {
        let (api, heard) = echo_counting().await;
        let (lan, way) = held_ingress(api, "s-stays", Duration::from_secs(8), 8).await;
        way.hold();
        let basket = basket();
        let requests = [
            format!("POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{basket}", basket.len()),
            format!("POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{}", chunked(&basket)),
            format!("POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\nExpect: 100-continue\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{basket}", basket.len()),
        ];
        let asked: Vec<_> = requests.into_iter().map(|r| tokio::spawn(async move { raw(lan, &r).await })).collect();
        until("the three are held", || way.held() == 3).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(asked.iter().all(|a| !a.is_finished()), "answered during the hold");
        way.release();
        for (i, a) in asked.into_iter().enumerate() {
            let (status, head, body) = a.await.unwrap();
            assert_eq!(status, 200, "request {i}: {head}");
            let seen: serde_json::Value = serde_json::from_str(&body).unwrap();
            assert!(seen["body"].as_str() == Some(basket.as_str()), "request {i}: its body did not reach the API whole");
            assert_eq!(seen["headers"]["content-length"], "100000", "request {i}");
            assert!(seen["headers"].get("expect").is_none(), "request {i}: the API was asked to let a body continue that it holds");
        }
        assert_eq!(heard.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn a_held_body_over_its_bound_is_a_503_at_once_and_one_that_never_ends_a_503_at_the_budget() {
        let (api, heard) = echo_counting().await;
        let (lan, way) = held_ingress(api, "s-body-max", Duration::from_millis(1500), 8).await;
        way.hold();
        let is_503 = |status: u16, head: &str| status == 503 && head.to_ascii_lowercase().contains(&format!("retry-after: {RETRY_AFTER_SECS}"));
        // Declared over the bound: answered before its body.
        let began = std::time::Instant::now();
        let (status, head, _) = raw(lan, &format!("POST /api/import HTTP/1.1\r\nHost: kasa-1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", HOLD_BODY_MAX + 1)).await;
        assert!(is_503(status, &head), "{head}");
        assert!(began.elapsed() < Duration::from_millis(700), "over the bound it waited: {:?}", began.elapsed());
        // In chunks, over the bound once it has come: answered then.
        let began = std::time::Instant::now();
        let mut s = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
        s.write_all(b"POST /api/import HTTP/1.1\r\nHost: kasa-1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").await.unwrap();
        let piece = "x".repeat(64 * 1024);
        for _ in 0..HOLD_BODY_MAX / piece.len() {
            s.write_all(format!("{:x}\r\n{piece}\r\n", piece.len()).as_bytes()).await.unwrap();
        }
        s.write_all(b"1\r\nx\r\n").await.unwrap();
        let mut out = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut out)).await.unwrap().unwrap();
        let out = String::from_utf8_lossy(&out);
        assert!(is_503(out.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0), &out), "{out}");
        assert!(began.elapsed() < Duration::from_millis(1000), "over the bound it waited: {:?}", began.elapsed());
        // A body that does not end: answered at the end of the budget.
        let began = std::time::Instant::now();
        let (status, head, _) = raw(lan, "POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{\"total\":").await;
        assert!(is_503(status, &head), "{head}");
        assert!(began.elapsed() >= Duration::from_millis(1400), "answered before the budget: {:?}", began.elapsed());
        assert_eq!(way.held(), 0);
        way.release();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(heard.load(Ordering::SeqCst), 0, "a request answered 503 reached the API");
    }

    /// What the supervisor logs, for a test that runs on one thread (`#[tokio::test]`'s runtime).
    #[derive(Clone, Default)]
    pub(crate) struct Log(Arc<Mutex<Vec<u8>>>);

    impl Log {
        /// Its log from here on, for as long as the guard is held.
        pub(crate) fn begin() -> (Self, tracing::subscriber::DefaultGuard) {
            // ⚠ tracing keeps one interest per callsite for every thread, and while a single dispatcher is
            // registered it asks only the default of the thread that first reaches the callsite: another
            // test's thread reached this drop first, and this test's log stayed empty. A second, silent
            // dispatcher, kept for the whole run, makes it ask every one registered.
            static SILENT: OnceLock<tracing::Dispatch> = OnceLock::new();
            SILENT.get_or_init(|| tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default()));
            let log = Log::default();
            let writer = log.clone();
            let subscriber = tracing_subscriber::fmt().with_writer(move || writer.clone()).with_ansi(false).with_max_level(tracing::Level::TRACE).finish();
            (log, tracing::subscriber::set_default(subscriber))
        }

        pub(crate) fn text(&self) -> String {
            String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
        }
    }

    impl std::io::Write for Log {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn the_log_says_at_info_that_a_held_request_was_dropped_never_sent() {
        let (log, _logging) = Log::begin();
        let (api, _) = echo_counting().await;
        let (lan, way) = held_ingress(api, "s-gone-log", Duration::from_secs(8), 8).await;
        way.hold();
        let mut s = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
        s.write_all(get("/api/presence").as_bytes()).await.unwrap();
        until("it is held", || way.held() == 1).await;
        drop(s);
        until("it is dropped", || way.held() == 0).await;
        let text = log.text();
        // The words the node lane looks for, at the level it reads.
        let line = text.lines().find(|l| l.contains("a held request was dropped, never sent: its client went"));
        assert!(line.is_some_and(|l| l.contains(" INFO ") && l.contains("waited_ms=")), "{text}");
        way.release();
    }

    /// Connects begun by [`never_connects`].
    static NEVER: AtomicUsize = AtomicUsize::new(0);

    /// A connect that does not end: a refused one on Windows takes about two seconds.
    fn never_connects(_: u16) -> Pin<Box<dyn Future<Output = std::io::Result<TcpStream>> + Send>> {
        NEVER.fetch_add(1, Ordering::SeqCst);
        Box::pin(std::future::pending())
    }

    #[tokio::test]
    async fn a_request_is_counted_in_its_first_connect_and_the_cap_answers_at_once() {
        let (_away, api) = away_api();
        let way = Way::new(Place { port: api, secret: "s-first".into() }, Duration::from_secs(8), 1, 1).connecting_by(never_connects);
        let (lan, way) = ingress_on(way).await;
        let ask = get("/api/first");
        let first = tokio::spawn(async move { raw(lan, &ask).await });
        until("its first connect begins", || NEVER.load(Ordering::SeqCst) > 0).await;
        assert_eq!(way.held(), 1, "a request in its first connect is not counted");
        let began = std::time::Instant::now();
        let (status, head, _) = raw(lan, &get("/api/second")).await;
        assert_eq!(status, 503, "{head}");
        assert!(began.elapsed() < Duration::from_millis(200), "the full cap answered after a connect: {:?}", began.elapsed());
        first.abort();
    }

    /// Connects begun by [`slow_first`].
    static SLOW: AtomicUsize = AtomicUsize::new(0);

    /// The first connect does not end; those after it are real.
    fn slow_first(port: u16) -> Pin<Box<dyn Future<Output = std::io::Result<TcpStream>> + Send>> {
        if SLOW.fetch_add(1, Ordering::SeqCst) == 0 {
            Box::pin(std::future::pending())
        } else {
            loopback(port)
        }
    }

    #[tokio::test]
    async fn a_connect_longer_than_its_bound_is_a_refusal_and_the_request_tries_again() {
        let (api, heard) = echo_counting().await;
        let way = Way::new(Place { port: api, secret: "s-bound".into() }, Duration::from_secs(4), 8, 8).connecting_by(slow_first);
        let (lan, _) = ingress_on(way).await;
        let began = std::time::Instant::now();
        let (status, _, body) = raw(lan, &get("/api/x")).await;
        assert_eq!(status, 200, "{body}");
        assert!(began.elapsed() < Duration::from_millis(1500), "a connect held the request past its bound: {:?}", began.elapsed());
        assert_eq!((SLOW.load(Ordering::SeqCst), heard.load(Ordering::SeqCst)), (2, 1));
    }


    // ── On the way (B52, the design's row 83): sent, or about to be, and not answered yet ──────────

    /// An API that takes one connection and reads its request's head; what follows is the test's.
    async fn takes_one(listener: &TcpListener) -> (TcpStream, String) {
        let (mut s, _) = listener.accept().await.unwrap();
        let (mut head, mut byte) = (vec![], [0u8; 1]);
        while !head.ends_with(b"\r\n\r\n") {
            assert_eq!(s.read(&mut byte).await.unwrap(), 1);
            head.push(byte[0]);
        }
        (s, String::from_utf8_lossy(&head).into_owned())
    }

    const UPGRADE_ASK: &str = "GET /ws/tasks HTTP/1.1\r\nHost: kasa-1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";

    /// FR-20.140: of how many answers, beside those of the version before; none of a version gone back from, and none for one's own.
    #[test]
    fn the_errors_of_a_version_are_counted_beside_those_of_the_version_before() {
        let t = Instant::now();
        let at = |secs: u64| t + Duration::from_secs(secs);
        let mut e = ErrorAnswers::default();
        let many = |e: &mut ErrorAnswers, errors: u64, answers: u64| (0..answers).for_each(|n| e.one(e.turn, n < errors));
        e.handed_over(at(0), true);
        assert_eq!(e.json(at(5)), serde_json::json!({ "errors": 0, "answers": 0, "secs": 5, "before": null }), "nothing is known of before");
        e.handed_over(at(10), false);
        assert!(e.json(at(11)).is_null());
        many(&mut e, 3, 40);
        // One that fails, gone back from; what it was sent and answered later is nobody's.
        e.handed_over(at(100), true);
        let sent = e.turn;
        many(&mut e, 200, 210);
        assert_eq!(e.json(at(7300)), serde_json::json!({ "errors": 200, "answers": 210, "secs": 7200, "before": { "errors": 3, "answers": 40 } }));
        e.handed_over(at(7300), false);
        e.one(sent, true);
        many(&mut e, 0, 2);
        e.handed_over(at(7400), true);
        assert_eq!(e.json(at(7400))["before"], serde_json::json!({ "errors": 3, "answers": 42 }), "the next one's before is the version before's");
    }

    /// The API's own errors and its silence; never its 503s, nor what the ingress answers.
    #[tokio::test]
    async fn an_answer_of_the_api_is_an_error_but_for_its_503() {
        let api = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let (lan, way) = held_ingress(api.local_addr().unwrap().port(), "w-errors", Duration::from_millis(300), 8).await;
        way.handed_over(true);
        for (answer, status) in [("500 Internal Server Error", 500), ("200 OK", 200), ("404 Not Found", 404), ("503 Service Unavailable", 503), ("", 502)] {
            let asked = tokio::spawn(raw(lan, "GET /api/x HTTP/1.1\r\nHost: kasa-1\r\nConnection: close\r\n\r\n"));
            let (mut s, _) = takes_one(&api).await;
            if !answer.is_empty() {
                s.write_all(format!("HTTP/1.1 {answer}\r\ncontent-length: 0\r\n\r\n").as_bytes()).await.unwrap();
            }
            drop(s);
            assert_eq!(asked.await.unwrap().0, status);
        }
        let said = || (way.error_answers()["errors"].as_u64(), way.error_answers()["answers"].as_u64());
        assert_eq!(said(), (Some(2), Some(5)));
        way.hold();
        assert_eq!(raw(lan, "GET /api/x HTTP/1.1\r\nHost: kasa-1\r\nConnection: close\r\n\r\n").await.0, 503);
        assert_eq!(said(), (Some(2), Some(5)), "the hold's own 503");
    }

    /// An upload its own client breaks off (a phone on weak wifi) is no silence of the API, nor is what the API says to it.
    #[tokio::test]
    async fn an_upload_its_client_breaks_off_is_no_error_of_the_api() {
        let api = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let (lan, way) = held_ingress(api.local_addr().unwrap().port(), "w-cut", Duration::from_millis(300), 8).await;
        way.handed_over(true);
        let said = || (way.error_answers()["errors"].as_u64(), way.error_answers()["answers"].as_u64());
        const HEAD: &str = "POST /api/files HTTP/1.1\r\nHost: kasa-1\r\nContent-Length: 10\r\nConnection: close\r\n\r\n";
        for _ in 0..3 {
            let mut c = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
            c.write_all(format!("{HEAD}abc").as_bytes()).await.unwrap();
            let (mut s, _) = takes_one(&api).await;
            drop(c);
            let _ = tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut vec![])).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(said(), (Some(0), Some(0)));
        // One that came whole, with no answer or a 500, is the API's still.
        for answer in ["", "HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\n\r\n"] {
            let asked = tokio::spawn(async move { raw(lan, &format!("{HEAD}0123456789")).await });
            let (mut s, _) = takes_one(&api).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
            s.write_all(answer.as_bytes()).await.unwrap();
            drop(s);
            asked.await.unwrap();
        }
        assert_eq!(said(), (Some(2), Some(2)));
    }

    #[tokio::test]
    async fn a_request_is_on_its_way_until_its_answer_begins_and_never_while_it_is_held() {
        let api = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let (lan, way) = held_ingress(api.local_addr().unwrap().port(), "w-until", Duration::from_secs(8), 8).await;
        way.hold();
        let asked = tokio::spawn(raw(lan, "POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\nContent-Length: 4\r\nConnection: close\r\n\r\nsale"));
        until("the sale is held", || way.held() == 1).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(way.on_the_way(), 0, "a held request is not on its way");
        way.release();
        let (mut s, _) = takes_one(&api).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!((way.on_the_way(), way.held()), (1, 0), "the API has it, and has not answered");
        assert!(way.longest_on_the_way().is_some_and(|t| t >= Duration::from_millis(150) && t < Duration::from_secs(5)));
        // Its answer begins, and is not whole: the API counts it from here on.
        s.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 4\r\n\r\nbo").await.unwrap();
        until("its answer began", || way.on_the_way() == 0).await;
        assert_eq!(way.longest_on_the_way(), None);
        assert!(!asked.is_finished());
        s.write_all(b"ok").await.unwrap();
        assert_eq!(asked.await.unwrap().2, "book");
    }

    /// The race of row 83: a request that found no hold, its connection not landed yet as the hold begins.
    #[tokio::test]
    async fn a_request_that_found_no_hold_is_on_its_way_before_its_connection_lands() {
        fn slow(port: u16) -> Pin<Box<dyn Future<Output = std::io::Result<TcpStream>> + Send>> {
            Box::pin(async move {
                tokio::time::sleep(Duration::from_millis(150)).await;
                TcpStream::connect(("127.0.0.1", port)).await
            })
        }
        let (api, heard) = echo_counting().await;
        let (lan, way) = ingress_on(Way::new(Place { port: api, secret: "w-lands".into() }, Duration::from_secs(8), 8, 8).connecting_by(slow)).await;
        let asked = tokio::spawn(raw(lan, "GET /api/x HTTP/1.1\r\nHost: kasa-1\r\nConnection: close\r\n\r\n"));
        until("it is in its connect", || way.held() == 1).await;
        way.hold();
        assert_eq!((way.on_the_way(), heard.load(Ordering::SeqCst)), (1, 0));
        assert_eq!(asked.await.unwrap().0, 200, "it is not held: it found no hold");
        assert_eq!((way.on_the_way(), heard.load(Ordering::SeqCst)), (0, 1));
    }

    /// The order itself: while the hold is being set nobody can look at it, and the request that comes to look is in the
    /// count already. Counted after its look, one that found no hold could be missed by a count read right after the hold.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_request_is_counted_before_it_looks_whether_a_hold_is_on() {
        let (api, heard) = echo_counting().await;
        let (lan, way) = held_ingress(api, "w-order", Duration::from_secs(8), 8).await;
        let (setting, set) = std::sync::mpsc::channel();
        let w = way.clone();
        let holds = std::thread::spawn(move || {
            let mut counted = false;
            w.on.send_modify(|on| {
                setting.send(()).unwrap();
                for _ in 0..200 {
                    counted = w.on_the_way() == 1;
                    if counted {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                *on = true;
            });
            counted
        });
        set.recv().unwrap();
        let asked = tokio::spawn(raw(lan, "GET /api/x HTTP/1.1\r\nHost: kasa-1\r\nConnection: close\r\n\r\n"));
        while !holds.is_finished() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(holds.join().unwrap(), "it looked before it was counted");
        until("it found the hold, and waits uncounted", || way.on_the_way() == 0 && way.held() == 1).await;
        assert_eq!(heard.load(Ordering::SeqCst), 0);
        way.release();
        assert_eq!(asked.await.unwrap().0, 200);
    }

    /// The same order in the wait of a held request, which looks again at every try of the port.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_held_request_is_counted_before_each_look_whether_the_hold_is_on() {
        static TRIES: AtomicUsize = AtomicUsize::new(0);
        fn refused(_: u16) -> Pin<Box<dyn Future<Output = std::io::Result<TcpStream>> + Send>> {
            TRIES.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(std::io::ErrorKind::ConnectionRefused.into()) })
        }
        let way = Way::new(Place { port: 1, secret: "w-look".into() }, Duration::from_secs(8), 8, 8).connecting_by(refused);
        let (lan, way) = ingress_on(way).await;
        let asked = tokio::spawn(raw(lan, "GET /api/x HTTP/1.1\r\nHost: kasa-1\r\nConnection: close\r\n\r\n"));
        // No hold is on, the port refuses, and it looks again every 100 ms. Several times: a slow machine may set the
        // hold just after a try, where it looks once more only to know what to wait for, and is rightly uncounted.
        let mut counted = false;
        for _ in 0..5 {
            let tried = TRIES.load(Ordering::SeqCst);
            until("it tried the port", || TRIES.load(Ordering::SeqCst) > tried.max(1)).await;
            let w = way.clone();
            counted = tokio::task::spawn_blocking(move || {
                let mut counted = false;
                // While this runs nobody can look.
                w.on.send_modify(|_| {
                    for _ in 0..50 {
                        counted = w.on_the_way() == 1;
                        if counted {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                });
                counted
            })
            .await
            .unwrap();
            if counted {
                break;
            }
        }
        assert!(counted, "it looked before it was counted");
        way.hold();
        until("it found the hold, and waits uncounted", || way.on_the_way() == 0 && way.held() == 1).await;
        asked.abort();
    }

    #[tokio::test]
    async fn the_longest_on_its_way_is_the_one_that_went_first() {
        let way = Way::new(Place { port: 1, secret: "w-longest".into() }, HOLD_BUDGET, 8, 8);
        let first = way.goes();
        let since_first = Instant::now();
        tokio::time::sleep(Duration::from_millis(60)).await;
        let before_second = Instant::now();
        let second = way.goes();
        let at_least = since_first.elapsed();
        assert!(way.longest_on_the_way().unwrap() >= at_least, "the newest was said");
        drop(first);
        assert!(way.longest_on_the_way().unwrap() <= before_second.elapsed());
        drop(second);
        assert_eq!(way.longest_on_the_way(), None);
    }

    /// What the drain leans on: a hold, then a count of zero, and no request whose client stays reaches the API until
    /// the release. Eight clients send at one moment, and each round sets its hold a little later after it, so the holds
    /// meet them at every step of their way. The clients keep their connections: a request costs one closed connection,
    /// the ingress's own to the API, 320 in all.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn once_a_hold_is_on_and_the_count_is_zero_no_request_of_a_client_that_stays_reaches_the_api() {
        const ROUNDS: usize = 40;
        let (api, heard) = echo_counting().await;
        let (lan, way) = held_ingress(api, "w-drain", Duration::from_secs(8), 64).await;
        let (go, _) = watch::channel(0);
        let answered = Arc::new(AtomicUsize::new(0));
        let clients: Vec<_> = (0..8)
            .map(|_| {
                let (mut go, answered) = (go.subscribe(), answered.clone());
                tokio::spawn(async move {
                    let mut s = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
                    for round in 1..=ROUNDS {
                        go.wait_for(|now| *now >= round).await.unwrap();
                        s.write_all(b"GET /api/x HTTP/1.1\r\nHost: kasa-1\r\n\r\n").await.unwrap();
                        assert!(read_answer(&mut s).await.starts_with("HTTP/1.1 200"));
                        answered.fetch_add(1, Ordering::SeqCst);
                    }
                })
            })
            .collect();
        let mut seen_on_the_way = 0;
        for round in 1..=ROUNDS {
            go.send_replace(round);
            let sent = std::time::Instant::now();
            while sent.elapsed() < Duration::from_micros(50 * round as u64) {
                std::hint::spin_loop();
            }
            way.hold();
            seen_on_the_way += way.on_the_way();
            until("drained", || way.on_the_way() == 0).await;
            let at_zero = heard.load(Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(20)).await;
            assert_eq!(heard.load(Ordering::SeqCst), at_zero, "a request that was not counted reached the API");
            way.release();
            until("the round is answered", || answered.load(Ordering::SeqCst) == 8 * round).await;
        }
        assert!(seen_on_the_way > 0, "no hold met a request on its way: the test proves nothing");
        for c in clients {
            c.await.unwrap();
        }
        assert_eq!((way.on_the_way(), way.held()), (0, 0));
    }

    /// A count that stays up would call every handover off.
    #[tokio::test]
    async fn the_count_comes_back_to_zero_however_a_request_ends() {
        let api = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let (lan, way) = held_ingress(api.local_addr().unwrap().port(), "w-zero", Duration::from_secs(8), 8).await;
        let zero = || way.on_the_way() == 0 && way.held() == 0;
        // Its client goes in the middle of it.
        let mut client = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
        client.write_all(get("/api/x").as_bytes()).await.unwrap();
        let (api_side, _) = takes_one(&api).await;
        assert_eq!(way.on_the_way(), 1);
        drop(client);
        until("the client went", zero).await;
        drop(api_side);
        // The API ends after it took it: the 502 of today.
        let ask = get("/api/x");
        let asked = tokio::spawn(async move { raw(lan, &ask).await });
        let (api_side, _) = takes_one(&api).await;
        assert_eq!(way.on_the_way(), 1);
        drop(api_side);
        assert_eq!(asked.await.unwrap().0, 502);
        assert!(zero());
        // An upgrade the API refuses.
        let asked = tokio::spawn(raw(lan, UPGRADE_ASK));
        let (mut api_side, _) = takes_one(&api).await;
        assert_eq!(way.on_the_way(), 1);
        api_side.write_all(b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").await.unwrap();
        until("the upgrade is refused", zero).await;
        asked.abort();
        // One it takes: its pipe is no request on its way, for as long as it is open.
        let mut client = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
        client.write_all(UPGRADE_ASK.as_bytes()).await.unwrap();
        let (mut api_side, _) = takes_one(&api).await;
        assert_eq!(way.on_the_way(), 1);
        api_side.write_all(b"HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n").await.unwrap();
        assert!(read_answer(&mut client).await.starts_with("HTTP/1.1 101"));
        assert!(zero(), "an open socket counts");
        client.write_all(b"hi").await.unwrap();
        let mut two = [0u8; 2];
        api_side.read_exact(&mut two).await.unwrap();
        // A panic of what sends it.
        let held = way.clone();
        let panicked = tokio::spawn(async move {
            let _reached = held.dial(Source::Lan).await.map_err(|e| format!("{e:?}")).unwrap();
            assert_eq!(held.on_the_way(), 0, "on purpose");
        });
        assert!(panicked.await.unwrap_err().is_panic());
        assert!(zero());
    }

    #[tokio::test]
    async fn the_count_is_zero_after_a_dial_that_fails() {
        let (_away, api) = away_api();
        let (lan, way) = held_ingress(api, "w-refused", Duration::from_millis(700), 8).await;
        assert_eq!(raw(lan, &get("/api/x")).await.0, 503);
        assert_eq!((way.on_the_way(), way.held()), (0, 0));
    }

    /// The figures of a change to the ingress: `cargo test --release -- --ignored --nocapture the_ingress_under_load`,
    /// before it and after it, on the same machine, several times in turn. Sales one after the other on one connection,
    /// then on 64 at once, through [`forward`] to the echo of these tests. The first round warms up and is not said.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "a measurement, not a test"]
    async fn the_ingress_under_load() {
        let (api, _) = echo_counting().await;
        let lan = ingress(Source::Lan, api).await;
        for (clients, each) in [(1usize, 200usize), (1, 1000), (64, 16)] {
            let began = std::time::Instant::now();
            let asking: Vec<_> = (0..clients)
                .map(|_| {
                    tokio::spawn(async move {
                        let mut s = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
                        let mut took = Vec::with_capacity(each);
                        for _ in 0..each {
                            let at = std::time::Instant::now();
                            s.write_all(b"POST /api/sale HTTP/1.1\r\nHost: kasa-1\r\nContent-Length: 4\r\n\r\nsale").await.unwrap();
                            assert!(read_answer(&mut s).await.starts_with("HTTP/1.1 200"));
                            took.push(at.elapsed());
                        }
                        took
                    })
                })
                .collect();
            let mut took = vec![];
            for c in asking {
                took.extend(c.await.unwrap());
            }
            let whole = began.elapsed();
            took.sort();
            let at = |p: usize| took[(took.len() - 1) * p / 100].as_micros();
            if each != 200 {
                println!("LOAD {clients} {:.0} {} {} {}", took.len() as f64 / whole.as_secs_f64(), at(50), at(95), at(99));
            }
        }
    }

    /// What the count itself adds to a request: entered and left, by one task and by 64 at once.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "a measurement, not a test"]
    async fn what_the_count_costs() {
        const EACH: u32 = 20_000;
        let way = Arc::new(Way::new(Place { port: 1, secret: "w-cost".into() }, HOLD_BUDGET, HOLD_CAP, HOLD_CAP_TUNNEL));
        for tasks in [1u32, 64] {
            let began = std::time::Instant::now();
            let counting: Vec<_> = (0..tasks)
                .map(|_| {
                    let way = way.clone();
                    tokio::spawn(async move {
                        for _ in 0..EACH {
                            drop(std::hint::black_box(way.goes()));
                        }
                    })
                })
                .collect();
            for c in counting {
                c.await.unwrap();
            }
            println!("COST {tasks} {} ns", (began.elapsed() / (EACH * tasks)).as_nanos());
        }
    }
}
