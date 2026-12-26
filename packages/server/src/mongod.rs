//! `mongod` under the supervisor (FR-20.15, plan step P1-2): private to the server, a single-node
//! replica set, sized for a shop PC, and set up on its first boot without anyone typing a password.
//!
//! - **Private:** bound to 127.0.0.1 only, with authentication on: a keyfile for the replica set
//!   (`keys/mongo.keyfile`) and generated users (`keys/mongo.env`). Never on the LAN.
//! - **A single-node replica set, `rs0`:** transactions and change streams need one.
//! - **Sized for a shop PC:** the WiredTiger cache is capped (0.5 GB below 8 GB of RAM, the
//!   2026-10-08 OOM lesson), and the oplog starts at 2 GB.
//!
//! The first boot ([`bootstrap`]) is idempotent and crash-safe, because a till can lose power at
//! any instant:
//! 1. the passwords are written to `keys/mongo.env` BEFORE the users exist (never overwritten);
//! 2. connected without credentials, which `mongod` allows from localhost until the first user
//!    exists: `replSetInitiate` if needed, then the administrator user;
//! 3. as the administrator: the API's own user, if it is missing.
//!
//! A crash at any step is finished on the next boot. One state cannot be: users exist and
//! `keys/mongo.env` does not open them (it was lost or replaced). That is a refusal (exit 8), not a
//! reset: the data is still there, and only the keys restore it.

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use mongodb::bson::{doc, Document};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use crate::child::ChildSpec;
use crate::config::{parse_env, Paths};

/// mongod's grace once asked to stop: its last checkpoint writes out what the cache holds (up to 2 GB).
pub const GRACE: Duration = Duration::from_secs(30);

pub const REPLICA_SET: &str = "rs0";
/// Not 27017: a master may share the machine with another MongoDB, and must not answer for it.
pub const DEFAULT_PORT: u16 = 27118;
pub const DEFAULT_OPLOG_MB: u64 = 2048;
const ADMIN_USER: &str = "lgr-admin";
const APP_USER: &str = "lgr";
const APP_DB: &str = "lgr";

#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    pub binary: PathBuf,
    pub port: u16,
    pub dbpath: PathBuf,
    pub keyfile: PathBuf,
    pub secrets: PathBuf,
    pub log: PathBuf,
    pub cache_gb: f64,
    pub oplog_mb: u64,
}

/// The WiredTiger cache for a machine with `ram` bytes: a shop PC also runs the API, Chrome for
/// every PDF, and often the till. mongod's own default (half of RAM, less 1 GB) is for a database
/// server that owns the machine.
pub fn cache_gb_for(ram: Option<u64>) -> f64 {
    const GB: u64 = 1 << 30;
    match ram {
        Some(r) if r >= 16 * GB => 2.0,
        Some(r) if r >= 8 * GB => 1.0,
        _ => 0.5,
    }
}

/// Where `mongod` is: `LGR_SERVER_MONGOD`, else `<home>/bin/mongod[.exe]`.
fn binary(paths: &Paths) -> PathBuf {
    std::env::var_os("LGR_SERVER_MONGOD")
        .map(PathBuf::from)
        .unwrap_or_else(|| paths.home.join("bin").join(if cfg!(windows) { "mongod.exe" } else { "mongod" }))
}

/// The supervisor's `mongod`, or `None` when the operator points the API at a database of their own
/// (`MONGODB_URI` in `config/api.env`).
pub fn plan(paths: &Paths, operator: &BTreeMap<String, String>) -> Result<Option<Plan>> {
    if operator.contains_key("MONGODB_URI") {
        return Ok(None);
    }
    let binary = binary(paths);
    if !binary.exists() {
        bail!("no mongod at {} (the package carries one in bin/; LGR_SERVER_MONGOD points elsewhere)", binary.display());
    }
    let port = match operator.get("MONGOD_PORT") {
        Some(p) => p.parse().with_context(|| format!("MONGOD_PORT={p} is not a port"))?,
        None => DEFAULT_PORT,
    };
    let cache_gb = match operator.get("MONGOD_CACHE_GB") {
        Some(c) => c.parse().with_context(|| format!("MONGOD_CACHE_GB={c} is not a number"))?,
        None => cache_gb_for(crate::preflight::total_ram()),
    };
    Ok(Some(Plan {
        binary,
        port,
        dbpath: paths.data.join("db"),
        keyfile: paths.data.join("keys").join("mongo.keyfile"),
        secrets: paths.data.join("keys").join("mongo.env"),
        log: paths.data.join("logs").join("mongod.log"),
        cache_gb,
        oplog_mb: DEFAULT_OPLOG_MB,
    }))
}

fn random(bytes: usize) -> String {
    use rand::RngCore;
    let mut b = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut b);
    base64::engine::general_purpose::STANDARD.encode(b)
}

/// A password that needs no escaping in a connection string.
fn password() -> String {
    use rand::RngCore;
    let mut b = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut b);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

/// Write `text` to `path` for its owner only, through a temporary file and a rename, so a power cut
/// leaves the old file or the new one and never half of either.
fn write_secret(path: &Path, text: &str) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    {
        let mut f = std::fs::OpenOptions::new();
        f.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut f, 0o600);
        let mut f = f.open(&tmp).with_context(|| format!("creating {}", tmp.display()))?;
        std::io::Write::write_all(&mut f, text.as_bytes())?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path).with_context(|| format!("writing {}", path.display()))?;
    Ok(())
}

/// Wait up to `within` for nothing to listen on 127.0.0.1:`port`.
///
/// ⚠ Checked before mongod starts, because whatever already answers there is not ours, and the
/// bootstrap must never initiate, or add users to, someone else's database. A mongod of ours that
/// is still exiting (the supervisor restarted) is given the time to let go of it.
pub async fn wait_for_free_port(port: u16, within: Duration) -> bool {
    let start = std::time::Instant::now();
    loop {
        if std::net::TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return true;
        }
        if start.elapsed() >= within {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// The replica set's shared key: base64 (mongod's alphabet), at most 1024 characters, readable by
/// its owner alone on Unix (mongod refuses a group- or world-readable one).
pub fn ensure_keyfile(path: &Path) -> Result<()> {
    if path.exists() {
        return Ok(());
    }
    write_secret(path, &random(756))?;
    #[cfg(unix)]
    std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o400))?;
    Ok(())
}

pub fn spec(plan: &Plan) -> Result<ChildSpec> {
    std::fs::create_dir_all(&plan.dbpath).with_context(|| format!("creating {}", plan.dbpath.display()))?;
    // ⚠ mongod exits 1 at once when its log's directory is missing, and says so only on its console.
    if let Some(dir) = plan.log.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    ensure_keyfile(&plan.keyfile)?;
    let s = |p: &Path| p.to_string_lossy().into_owned();
    let mut env = BTreeMap::new();
    for k in ["PATH", "SystemRoot", "SystemDrive", "windir", "TEMP", "TMP", "TMPDIR"] {
        if let Ok(v) = std::env::var(k) {
            env.insert(k.to_string(), v);
        }
    }
    Ok(ChildSpec {
        name: "mongod".to_string(),
        program: plan.binary.clone(),
        args: vec![
            "--dbpath".into(), s(&plan.dbpath),
            "--port".into(), plan.port.to_string(),
            "--bind_ip".into(), "127.0.0.1".into(),
            "--replSet".into(), REPLICA_SET.into(),
            "--keyFile".into(), s(&plan.keyfile),
            "--wiredTigerCacheSizeGB".into(), plan.cache_gb.to_string(),
            "--oplogSize".into(), plan.oplog_mb.to_string(),
            "--logpath".into(), s(&plan.log),
            "--logappend".into(),
        ],
        cwd: plan.dbpath.clone(),
        env,
        // mongod writes its own log (--logpath). What it says before that log is open (a bad
        // option, a dbpath it cannot lock) goes to its console: kept here, or it is lost.
        log: plan.log.parent().map(|d| d.join("mongod.console.log")),
        // A clean stop on every OS, console or not (FR-20.23). The password exists before the user
        // does (bootstrap step 1); until the user does, the command fails and a signal stops it.
        stop: crate::child::Stop::Mongo { port: plan.port, user: ADMIN_USER.to_string(), password: secrets(plan)?.admin },
        grace: GRACE,
    })
}

/// The two generated passwords, made once and kept in `keys/mongo.env`.
struct Secrets {
    admin: String,
    app: String,
}

fn secrets(plan: &Plan) -> Result<Secrets> {
    if plan.secrets.exists() {
        let env = parse_env(&std::fs::read_to_string(&plan.secrets)?);
        let get = |k: &str| env.get(k).cloned().ok_or_else(|| anyhow!("{} has no {k}", plan.secrets.display()));
        return Ok(Secrets { admin: get("MONGO_ADMIN_PASSWORD")?, app: get("MONGO_APP_PASSWORD")? });
    }
    let s = Secrets { admin: password(), app: password() };
    // Written BEFORE either user exists: a crash after createUser must not leave users nobody knows.
    write_secret(&plan.secrets, &format!("MONGO_ADMIN_PASSWORD={}\nMONGO_APP_PASSWORD={}\n", s.admin, s.app))?;
    Ok(s)
}

/// What the API connects with.
pub fn app_uri(plan: &Plan, app_password: &str) -> String {
    format!("mongodb://{APP_USER}:{app_password}@127.0.0.1:{}/{APP_DB}?replicaSet={REPLICA_SET}&authSource=admin", plan.port)
}

/// Ask mongod to shut itself down cleanly, as its administrator. `force`: a single-node set has no
/// secondary to wait for, and without it a primary may refuse to stop. Answers once the command
/// was sent; mongod closing the connection under it is how it says yes.
pub async fn request_shutdown(port: u16, user: &str, password: &str) -> Result<()> {
    let uri = format!("mongodb://{user}:{password}@127.0.0.1:{port}/?directConnection=true&authSource=admin&serverSelectionTimeoutMS=2000");
    let c = mongodb::Client::with_uri_str(uri).await?;
    match c.database("admin").run_command(doc! { "shutdown": 1, "force": true }).await {
        Ok(_) => Ok(()),
        Err(e) if is_going_down(&e) => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Whether a failed `shutdown` is the shutdown happening: the connection dropped under the command,
/// or the server answered that it is already going down (InterruptedAtShutdown, ShutdownInProgress).
/// Told by the error's kind, never by its words: anything else (refused credentials, nothing
/// listening) means the command did not stop it, and the signal must follow at once.
fn is_going_down(e: &mongodb::error::Error) -> bool {
    use mongodb::error::ErrorKind;
    match e.kind.as_ref() {
        ErrorKind::Io(_) | ErrorKind::ConnectionPoolCleared { .. } => true,
        ErrorKind::Command(c) => matches!(c.code, 11600 | 91),
        _ => false,
    }
}

/// FR-20.101: how far back the oplog reaches. A capture stopped longer than that loses its history
/// (FR-20.61) and the mirror is reconciled from scratch, so a window under seven days is an alarm.
/// Read as the administrator: the API's own user cannot read `local`. The client is made once and
/// kept; `None` while it cannot be read (no secrets yet, mongod down), and ⚠ while the oplog is not
/// yet full: until it wraps, its first entry is only the server's first day, and a new install
/// would read as a short window for a week.
pub struct OplogWindow {
    plan: Plan,
    client: tokio::sync::OnceCell<mongodb::Client>,
}

impl OplogWindow {
    pub fn new(plan: Plan) -> Self {
        Self { plan, client: tokio::sync::OnceCell::new() }
    }

    pub async fn secs(&self) -> Option<u64> {
        let c = self
            .client
            .get_or_try_init(|| async {
                // Only ever read the secrets here: `secrets` writes them when they are missing.
                let env = parse_env(&std::fs::read_to_string(&self.plan.secrets)?);
                let admin = env.get("MONGO_ADMIN_PASSWORD").ok_or_else(|| anyhow!("no administrator password yet"))?;
                client(&self.plan, Some((ADMIN_USER, admin))).await
            })
            .await
            .ok()?;
        let oplog = c.database("local").collection::<Document>("oplog.rs");
        // Not wrapping yet: nothing is lost however long a capture stops, whatever the first entry says.
        let mut stats = oplog.aggregate(vec![doc! { "$collStats": { "storageStats": {} } }]).await.ok()?;
        let storage = futures_util::StreamExt::next(&mut stats).await?.ok()?.get_document("storageStats").ok()?.clone();
        let size = storage.get("size").and_then(|v| v.as_i64().or(v.as_i32().map(i64::from)).or(v.as_f64().map(|f| f as i64)))?;
        let max = storage.get("maxSize").and_then(|v| v.as_i64().or(v.as_i32().map(i64::from)).or(v.as_f64().map(|f| f as i64)))?;
        if max <= 0 || (size as f64) < (max as f64) * 0.9 {
            return None;
        }
        let ts = |d: Option<Document>| d.and_then(|d| d.get_timestamp("ts").ok());
        let first = ts(oplog.find_one(doc! {}).sort(doc! { "$natural": 1 }).projection(doc! { "ts": 1 }).await.ok()?)?;
        let last = ts(oplog.find_one(doc! {}).sort(doc! { "$natural": -1 }).projection(doc! { "ts": 1 }).await.ok()?)?;
        Some(u64::from(last.time.saturating_sub(first.time)))
    }
}

/// FR-20 P1-2: the two admin commands of the featureCompatibilityVersion routine (`fcv.rs`), asked
/// as the administrator. Only ever reads the secrets (`secrets` writes them when they are missing).
/// FR-20.15's oplog retention asks through the same one.
///
/// The client is made at the first ask and kept, across mongod's restarts too, with one exception
/// ([`Admin::ask`]). ⚠ A kept client sends back the cluster time (`$clusterTime`) the last mongod
/// signed, and a mongod that cannot verify that signature refuses EVERY command from it with 211
/// KeyNotFound. A mongod restarted moments ago and still loading its signing keys does so for a
/// moment (#1068's test, once, on a loaded Windows runner), and another database put in place of
/// the old one, with keys of its own, does so until its own clock passes the kept time.
pub struct Admin {
    plan: Plan,
    /// The kept client, and the number it was made under: an ask gives up only the client it was
    /// refused through, never one another ask has already made in its place.
    client: Mutex<Option<(u64, mongodb::Client)>>,
    made: AtomicU64,
}

impl Admin {
    pub fn new(plan: Plan) -> Self {
        Self { plan, client: Mutex::new(None), made: AtomicU64::new(0) }
    }

    /// The kept client, made at the first ask, or at the first after one was given up.
    async fn kept(&self) -> Result<(u64, mongodb::Client)> {
        if let Some(kept) = self.client.lock().unwrap_or_else(|p| p.into_inner()).clone() {
            return Ok(kept);
        }
        let env = parse_env(&std::fs::read_to_string(&self.plan.secrets)?);
        let admin = env.get("MONGO_ADMIN_PASSWORD").ok_or_else(|| anyhow!("no administrator password yet"))?;
        let made = client(&self.plan, Some((ADMIN_USER, admin))).await?;
        let mut held = self.client.lock().unwrap_or_else(|p| p.into_inner());
        // Two asks may each have made one: the first kept stays, and the other is dropped unused.
        Ok(held.get_or_insert_with(|| (self.made.fetch_add(1, Ordering::Relaxed) + 1, made)).clone())
    }

    /// One command in `admin`, as the administrator, through [`Admin::ask`].
    async fn command(&self, command: Document) -> Result<Document> {
        let name = command.keys().next().cloned().unwrap_or_default();
        self.ask(&name, |c| {
            let command = command.clone();
            async move { c.database("admin").run_command(command).await }
        })
        .await
    }

    /// `run` through the kept client. Refused for the cluster time that client sent back (211), the
    /// client is given up and `run` sent ONCE more, through a new one, which holds no time from
    /// before: only one the present mongod signed, which it takes. Any other answer, an error too,
    /// is returned as it is, and the client kept.
    ///
    /// Safe for every command sent here, `setFeatureCompatibilityVersion` and `replSetResizeOplog`
    /// included, for two reasons: mongod refuses while it reads the request, before the command
    /// runs (`a_kept_client_that_mongod_cannot_verify_is_replaced_and_the_command_sent_again`), and
    /// each of them gives the same result when it is sent twice. A command added here keeps both.
    async fn ask<F, Fut>(&self, name: &str, run: F) -> Result<Document>
    where
        F: Fn(mongodb::Client) -> Fut,
        Fut: std::future::Future<Output = mongodb::error::Result<Document>>,
    {
        let (n, c) = self.kept().await?;
        let e = match run(c).await {
            Ok(answer) => return Ok(answer),
            Err(e) => e,
        };
        let Some(why) = cluster_time_unverified(&e).map(str::to_owned) else {
            return Err(e.into());
        };
        tracing::info!("mongod refused `{name}` for the cluster time the administrator's client sent back ({why}): sent again through a new client");
        self.give_up(n);
        let (_, c) = self.kept().await?;
        Ok(run(c).await?)
    }

    /// Drops the kept client, only if it is still the one numbered `n`: another ask may already
    /// have put a new one in its place, which stays.
    fn give_up(&self, n: u64) {
        let mut held = self.client.lock().unwrap_or_else(|p| p.into_inner());
        if held.as_ref().is_some_and(|(m, _)| *m == n) {
            *held = None;
        }
    }
}

/// mongod's 211 KeyNotFound, and its words: no key it holds verifies the cluster time the client
/// sent back.
fn cluster_time_unverified(e: &mongodb::error::Error) -> Option<&str> {
    match &*e.kind {
        mongodb::error::ErrorKind::Command(c) if c.code == 211 => Some(&c.message),
        _ => None,
    }
}

impl crate::fcv::Database for Admin {
    async fn read(&self) -> Result<crate::fcv::Said> {
        let build = self.command(doc! { "buildInfo": 1 }).await?;
        let parameter = self.command(doc! { "getParameter": 1, "featureCompatibilityVersion": 1 }).await?;
        Ok(crate::fcv::Said {
            version: build.get_str("version")?.to_string(),
            compatibility: parameter.get_document("featureCompatibilityVersion")?.get_str("version")?.to_string(),
        })
    }

    /// ⚠ The only place in LGR that sends `setFeatureCompatibilityVersion`, and `fcv::pass` is its
    /// only caller outside the tests. `confirm`: mongod asks for it from 7.0 on, because the raise is
    /// not taken back by an older binary.
    async fn raise(&self, to: crate::fcv::Series) -> Result<()> {
        self.command(doc! { "setFeatureCompatibilityVersion": to.to_string(), "confirm": true }).await?;
        Ok(())
    }
}

/// FR-20.15: the oplog's minimum retention (`oplog_retention.rs`), through the same client. main.rs
/// hands both routines one `Admin`.
impl crate::oplog_retention::Database for Admin {
    /// ⚠ From `serverStatus`, where the value is the one in force: `getCmdLineOpts` names only the
    /// start's flag, and a run-time change never shows there.
    async fn hours(&self) -> Result<f64> {
        let status = self.command(doc! { "serverStatus": 1, "wiredTiger": 0, "metrics": 0 }).await?;
        crate::oplog_retention::hours_in(&status)
    }

    /// ⚠ The only place in LGR that sends `replSetResizeOplog`, and `oplog_retention::pass` is its only
    /// caller outside the tests. Without `size`: the cap the oplog was made with stays.
    async fn set_hours(&self, hours: f64) -> Result<()> {
        self.command(doc! { "replSetResizeOplog": 1, "minRetentionHours": hours }).await?;
        Ok(())
    }
}

#[cfg(test)]
impl Admin {
    /// The tests' way to the kept client, for what the routines never send (writes, the oplog's
    /// own collection). ⚠ Not through [`Admin::command`]: take it again after a restart.
    pub async fn client(&self) -> Result<mongodb::Client> {
        Ok(self.kept().await?.1)
    }
}

/// #592: mongod starts its log over (`logRotate`, as the administrator): it renames `mongod.log` to
/// `mongod.log.<time>` and opens a new one, and `logs::prune_mongod` deletes the oldest. Only ever
/// reads the secrets: `secrets` writes them when they are missing.
pub async fn rotate_log(plan: &Plan) -> Result<()> {
    let env = parse_env(&std::fs::read_to_string(&plan.secrets)?);
    let admin = env.get("MONGO_ADMIN_PASSWORD").ok_or_else(|| anyhow!("no administrator password yet"))?;
    let c = client(plan, Some((ADMIN_USER, admin))).await?;
    c.database("admin").run_command(doc! { "logRotate": 1 }).await?;
    Ok(())
}

/// The API's URI as `keys/mongo.env` gives it, without touching the database: what `run-script`
/// hands a script, so it reaches the database the API does.
pub fn known_app_uri(plan: &Plan) -> Option<String> {
    let env = parse_env(&std::fs::read_to_string(&plan.secrets).ok()?);
    env.get("MONGO_APP_PASSWORD").map(|pw| app_uri(plan, pw))
}

async fn client(plan: &Plan, credentials: Option<(&str, &str)>) -> Result<mongodb::Client> {
    let uri = match credentials {
        Some((user, pw)) => format!("mongodb://{user}:{pw}@127.0.0.1:{}/?directConnection=true&authSource=admin&serverSelectionTimeoutMS=3000", plan.port),
        None => format!("mongodb://127.0.0.1:{}/?directConnection=true&serverSelectionTimeoutMS=3000", plan.port),
    };
    Ok(mongodb::Client::with_uri_str(uri).await?)
}

async fn hello(c: &mongodb::Client) -> Result<Document> {
    Ok(c.database("admin").run_command(doc! { "hello": 1 }).await?)
}

fn is_auth_error(e: &anyhow::Error) -> bool {
    e.chain().any(|c| {
        let s = c.to_string();
        s.contains("Authentication failed") || s.contains("AuthenticationFailed") || s.contains("auth error") || s.contains("SCRAM")
    })
}

/// Until it answers at all: the child may still be starting.
async fn wait_until_up(plan: &Plan, deadline: Duration) -> Result<()> {
    let start = std::time::Instant::now();
    loop {
        if tokio::net::TcpStream::connect(("127.0.0.1", plan.port)).await.is_ok() {
            return Ok(());
        }
        if start.elapsed() > deadline {
            bail!("mongod did not listen on 127.0.0.1:{} within {deadline:?}", plan.port);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

async fn wait_for_primary(c: &mongodb::Client) -> Result<()> {
    for _ in 0..150 {
        if hello(c).await?.get_bool("isWritablePrimary").unwrap_or(false) {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    bail!("the replica set did not elect a primary within 30 s")
}

async fn ensure_app_user(admin: &mongodb::Client, s: &Secrets) -> Result<()> {
    let db = admin.database("admin");
    let found = db.run_command(doc! { "usersInfo": APP_USER }).await?;
    let exists = found.get_array("users").map(|u| !u.is_empty()).unwrap_or(false);
    if !exists {
        db.run_command(doc! {
            "createUser": APP_USER,
            "pwd": &s.app,
            // dbAdmin: the API creates its collections and indexes, and enables pre-images on them.
            "roles": [ { "role": "readWrite", "db": APP_DB }, { "role": "dbAdmin", "db": APP_DB } ],
        })
        .await
        .context("creating the API's user")?;
        tracing::info!("created the API's database user");
    }
    Ok(())
}

/// Make the database ready for the API, whatever state the last boot left it in. Returns the URI
/// the API connects with.
pub async fn bootstrap(plan: &Plan) -> Result<String> {
    wait_until_up(plan, Duration::from_secs(60)).await?;
    let s = secrets(plan)?;

    // The usual case: everything exists, and the administrator's password opens it.
    let as_admin = async {
        let c = client(plan, Some((ADMIN_USER, &s.admin))).await?;
        hello(&c).await?;
        c.database("admin").run_command(doc! { "connectionStatus": 1 }).await?;
        Ok::<_, anyhow::Error>(c)
    }
    .await;
    // Whether the administrator's password was REFUSED, as opposed to the login failing for some
    // other reason (mongod still starting, a dropped connection). Only a refusal may end in "the
    // keys do not open this database": exit 8 stops the service for good (systemd's
    // RestartPreventExitStatus), so a transient error read as one would take the shop down.
    let password_refused = match as_admin {
        Ok(c) => {
            wait_for_primary(&c).await?;
            ensure_app_user(&c, &s).await?;
            return Ok(app_uri(plan, &s.app));
        }
        Err(e) => {
            let refused = is_auth_error(&e);
            tracing::debug!(error = %format!("{e:#}"), refused, "the administrator login did not work");
            refused
        }
    };
    // Users exist (the open path below was refused), so the localhost exception is closed.
    let users_exist = |what: &str, e: anyhow::Error| -> anyhow::Error {
        if password_refused {
            anyhow::Error::new(Refused(format!(
                "the database at {} has users that {} does not open: it was lost or replaced. Restore it; nothing was reset",
                plan.dbpath.display(),
                plan.secrets.display()
            )))
        } else {
            e.context(format!("{what}: the database has users, and the administrator login failed for another reason; retrying"))
        }
    };
    let needs_a_user = |e: &anyhow::Error| {
        let s = e.to_string();
        s.contains("requires authentication") || s.contains("Unauthorized") || s.contains("already exists")
    };

    // First boot (or one a crash interrupted): no users yet, so localhost may set things up.
    let open = client(plan, None).await?;
    let h = hello(&open).await?;
    if h.get_str("setName").is_err() {
        let init = open
            .database("admin")
            .run_command(doc! { "replSetInitiate": { "_id": REPLICA_SET, "members": [ { "_id": 0, "host": format!("127.0.0.1:{}", plan.port) } ] } })
            .await;
        if let Err(e) = init {
            let e = anyhow::Error::from(e);
            if needs_a_user(&e) {
                return Err(users_exist("initiating the replica set", e));
            }
            return Err(e.context("initiating the replica set"));
        }
        tracing::info!("initiated the replica set {REPLICA_SET}");
    }
    wait_for_primary(&open).await?;
    match open
        .database("admin")
        .run_command(doc! { "createUser": ADMIN_USER, "pwd": &s.admin, "roles": [ { "role": "root", "db": "admin" } ] })
        .await
    {
        Ok(_) => tracing::info!("created the database administrator"),
        Err(e) => {
            let e = anyhow::Error::from(e);
            if needs_a_user(&e) {
                return Err(users_exist("creating the database administrator", e));
            }
            return Err(e.context("creating the database administrator"));
        }
    }
    let admin = client(plan, Some((ADMIN_USER, &s.admin))).await?;
    ensure_app_user(&admin, &s).await?;
    Ok(app_uri(plan, &s.app))
}

/// A bootstrap that must not be retried: an operator has to act. The supervisor exits 8.
#[derive(Debug)]
pub struct Refused(pub String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Refused {}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_port_someone_else_holds_is_never_taken_for_ours() {
        let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = held.local_addr().unwrap().port();
        assert!(!wait_for_free_port(port, Duration::from_millis(600)).await);
        drop(held);
        assert!(wait_for_free_port(port, Duration::from_secs(2)).await);
    }

    /// ⚠ A tripwire. The featureCompatibilityVersion routine (`fcv.rs`, plan step P1-2) was written
    /// for and proven on ONE release of mongod, the one every package has carried so far. Moving to
    /// another release is not part of it: a pull request that pins one fails here, and this is what it
    /// has to bring with it.
    /// - `opens` in the lock: the compatibility versions the new mongod opens. The list travels in
    ///   every bundle's `HOME.json` (`mongodOpens`), and it is what the helper of an OLDER version
    ///   admits or refuses the bundle by.
    /// - [`crate::fcv::WRITTEN_FOR`], with the real-mongod test below run on both releases: the new
    ///   binaries on the old data while watched (nothing written), gone back from (the old binaries
    ///   open the data again), and confirmed (raised).
    /// - What the routine leaves to a person today, decided: an install nothing watches (an image) is
    ///   never raised by itself and has no command to raise it; a package installed while the server
    ///   is stopped cannot ask what the data is compatible with, and stays refused until it can.
    /// - The way such a version reaches a Windows master. The installer there stops the service
    ///   before its action runs, so a package's install cannot ask the server what its data is
    ///   compatible with, and no package updates a master to a bundle with another release of the
    ///   database. It is switched to only by the automatic update or `update apply`, with the
    ///   server running.
    /// - A first install over data that exists, which is not judged. Removing the package deletes
    ///   the versions and the update state and keeps the data. A package two releases of the
    ///   database ahead then plans a first install, and nothing asks whether its database opens
    ///   that data. An update state that names no version, or a current home that is not whole,
    ///   plans a first install the same way.
    /// - The offer naming what the bundle carries, so that a version the helper would refuse is
    ///   refused before its download and not after each one.
    ///
    /// Why any of it: a new release opens the data of the one before and keeps its compatibility
    /// version until told. Raised during an attempt, a rollback starts the OLD mongod on data it
    /// refuses, and the master is down with nothing to go back to. Never raised, the release after
    /// next refuses the data at its first start.
    #[test]
    fn the_packaged_mongod_is_the_release_the_routine_was_proven_on() {
        use crate::fcv::{Series, WRITTEN_FOR};
        let lock: serde_json::Value = serde_json::from_str(include_str!("../runtime.lock.json")).unwrap();
        let version = lock["mongod"]["version"].as_str().unwrap();
        let series = Series::of_version(version).expect("a version");
        assert_eq!(series, WRITTEN_FOR, "runtime.lock.json pins mongod {version}: the featureCompatibilityVersion routine is proven on {WRITTEN_FOR} only (this test says what another release has to bring)");
        // What it opens is said by the lock, oldest first, and its own release is the newest of them.
        let opens: Vec<Series> = lock["mongod"]["opens"].as_array().expect("runtime.lock.json: mongod.opens").iter().map(|o| Series::parse(o.as_str().unwrap_or_default()).expect("a compatibility version")).collect();
        assert_eq!(opens.last(), Some(&series), "the newest compatibility version a mongod opens is its own");
        assert!(opens.windows(2).all(|w| w[0] < w[1]), "oldest first, each once: {opens:?}");
    }

    #[test]
    fn the_cache_is_sized_for_a_shop_pc() {
        const GB: u64 = 1 << 30;
        assert_eq!(cache_gb_for(Some(4 * GB)), 0.5);
        assert_eq!(cache_gb_for(Some(8 * GB - 1)), 0.5);
        assert_eq!(cache_gb_for(Some(8 * GB)), 1.0);
        assert_eq!(cache_gb_for(Some(32 * GB)), 2.0);
        assert_eq!(cache_gb_for(None), 0.5);
    }

    #[test]
    fn an_operator_database_means_no_supervised_mongod() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths { home: dir.path().into(), package: dir.path().join("package"), data: dir.path().join("data"), bun: "bun".into(), chrome: None };
        let operator = BTreeMap::from([("MONGODB_URI".to_string(), "mongodb://elsewhere/lgr".to_string())]);
        assert_eq!(plan(&paths, &operator).unwrap(), None);
        // And without one, a missing binary is a configuration error that says where it looked.
        std::env::remove_var("LGR_SERVER_MONGOD");
        let err = plan(&paths, &BTreeMap::new()).unwrap_err().to_string();
        assert!(err.contains("no mongod at"), "{err}");
    }

    #[test]
    fn mongod_is_private_to_the_machine_and_sized() {
        let dir = tempfile::tempdir().unwrap();
        let plan = Plan {
            binary: "mongod".into(),
            port: 27118,
            dbpath: dir.path().join("db"),
            keyfile: dir.path().join("keys").join("mongo.keyfile"),
            secrets: dir.path().join("keys").join("mongo.env"),
            log: dir.path().join("logs").join("mongod.log"),
            cache_gb: 0.5,
            oplog_mb: 2048,
        };
        let spec = spec(&plan).unwrap();
        let args = spec.args.join(" ");
        assert!(args.contains("--bind_ip 127.0.0.1"));
        assert!(!args.contains("0.0.0.0"));
        assert!(args.contains("--replSet rs0"));
        assert!(args.contains("--keyFile"));
        assert!(args.contains("--wiredTigerCacheSizeGB 0.5"));
        assert!(args.contains("--oplogSize 2048"));
        let key = std::fs::read_to_string(&plan.keyfile).unwrap();
        assert!(key.len() <= 1024 && key.len() >= 6, "mongod takes 6 to 1024 base64 characters, got {}", key.len());
        // Made once: a second plan keeps the key the data was written with.
        spec_again_keeps_the_key(&plan, &key);
    }

    /// Nothing listening is not a stop: the supervisor would wait out a grace for an exit that the
    /// command never caused, instead of signalling at once.
    #[tokio::test]
    async fn a_shutdown_request_to_nothing_is_an_error() {
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let asked = request_shutdown(port, ADMIN_USER, "no-one-listens").await;
        assert!(asked.is_err(), "{asked:?}");
    }

    fn spec_again_keeps_the_key(plan: &Plan, key: &str) {
        spec(plan).unwrap();
        assert_eq!(std::fs::read_to_string(&plan.keyfile).unwrap(), key);
    }

    /// The real thing: a `mongod` binary (`LGR_SERVER_TEST_MONGOD`, which CI and a developer machine
    /// both have from mongodb-memory-server's cache), started, bootstrapped twice, and opened with
    /// what the API gets. Skipped without one.
    #[tokio::test]
    async fn a_first_boot_and_a_reboot_against_a_real_mongod() {
        // ⚠ Empty is unset: a CI step that exported what `ls` found exported "" when it found nothing.
        let Some(binary) = std::env::var_os("LGR_SERVER_TEST_MONGOD").filter(|v| !v.is_empty()).map(PathBuf::from) else {
            eprintln!("LGR_SERVER_TEST_MONGOD not set: skipped");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let plan = Plan {
            binary,
            port,
            dbpath: dir.path().join("db"),
            keyfile: dir.path().join("keys").join("mongo.keyfile"),
            secrets: dir.path().join("keys").join("mongo.env"),
            log: dir.path().join("logs").join("mongod.log"),
            cache_gb: 0.25,
            oplog_mb: 64,
        };
        // No logs/ made here: spec() must make it, or mongod exits 1 (it did, under the supervisor).
        let spec = spec(&plan).unwrap();

        let first = crate::child::spawn(&spec).unwrap();
        let uri = bootstrap(&plan).await.unwrap();
        // What the API gets works: it can write to its database...
        let app = mongodb::Client::with_uri_str(&uri).await.unwrap();
        app.database("lgr").collection::<Document>("probe").insert_one(doc! { "at": 1 }).await.unwrap();
        // ...and nobody gets in without a password.
        let anonymous = client(&plan, None).await.unwrap();
        let refused = anonymous.database("lgr").collection::<Document>("probe").find_one(doc! {}).await;
        assert!(refused.is_err(), "an unauthenticated read must be refused");
        drop(app);
        drop(anonymous);
        // Stopped by its own shutdown command, so cleanly: exit 0, and mongod says how it went (a
        // signal stops it cleanly too on Unix, so the exit code alone would not tell).
        let by_command = || std::fs::read_to_string(&plan.log).unwrap().matches("Terminating via shutdown command").count();
        assert_eq!(first.stop(&spec.stop, Duration::from_secs(10)).await, Some(0));
        assert_eq!(by_command(), 1);

        // A reboot: the same keys, the same users, no reset.
        let second = crate::child::spawn(&spec).unwrap();
        let again = bootstrap(&plan).await.unwrap();
        assert_eq!(again, uri);
        let app = mongodb::Client::with_uri_str(&again).await.unwrap();
        let n = app.database("lgr").collection::<Document>("probe").count_documents(doc! {}).await.unwrap();
        assert_eq!(n, 1);
        drop(app);

        // Keys lost: refused, never reset.
        std::fs::remove_file(&plan.secrets).unwrap();
        let err = bootstrap(&plan).await.unwrap_err();
        assert!(err.downcast_ref::<Refused>().is_some(), "{err:#}");
        // What a supervisor started after the loss knows is the new, wrong password: the shutdown
        // command is refused, and the signal stops it instead, without waiting out a grace first.
        let after_loss = super::spec(&plan).unwrap();
        assert_ne!(after_loss.stop, spec.stop);
        let started = std::time::Instant::now();
        assert!(second.stop(&after_loss.stop, Duration::from_secs(10)).await.is_some());
        assert!(started.elapsed() < Duration::from_secs(8), "took {:?}", started.elapsed());
        assert_eq!(by_command(), 1, "the refused command must not have stopped it");
    }

    /// #592 against the real thing: `logRotate` as the administrator renames the log to a name
    /// `logs::prune_mongod` knows as mongod's, and mongod opens a new one. Skipped without a binary.
    #[tokio::test]
    async fn a_real_mongod_starts_its_log_over_when_asked() {
        let Some(binary) = std::env::var_os("LGR_SERVER_TEST_MONGOD").filter(|v| !v.is_empty()).map(PathBuf::from) else {
            eprintln!("LGR_SERVER_TEST_MONGOD not set: skipped");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let plan = Plan {
            binary,
            port,
            dbpath: dir.path().join("db"),
            keyfile: dir.path().join("keys").join("mongo.keyfile"),
            secrets: dir.path().join("keys").join("mongo.env"),
            log: dir.path().join("logs").join("mongod.log"),
            cache_gb: 0.25,
            oplog_mb: 64,
        };
        let spec = spec(&plan).unwrap();
        let running = crate::child::spawn(&spec).unwrap();
        bootstrap(&plan).await.unwrap();
        let logs = plan.log.parent().unwrap().to_path_buf();
        let rotated = || -> Vec<String> {
            let mut v: Vec<String> = std::fs::read_dir(&logs)
                .unwrap()
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .filter(|n| n.starts_with("mongod.log."))
                .collect();
            v.sort();
            v
        };
        assert!(rotated().is_empty(), "{:?}", rotated());

        rotate_log(&plan).await.unwrap();
        assert_eq!(rotated().len(), 1, "one rotated log: {:?}", rotated());
        assert!(plan.log.exists(), "and a new one, mongod's own");
        // The name is one prune_mongod deletes: keeping none deletes it, and only it.
        assert_eq!(crate::logs::prune_mongod(&plan.log, 5).unwrap(), 0);
        assert_eq!(crate::logs::prune_mongod(&plan.log, 0).unwrap(), 1, "{:?}", rotated());
        assert!(rotated().is_empty());
        assert!(plan.log.exists() && logs.join("mongod.console.log").exists(), "nothing else went");

        assert_eq!(running.stop(&spec.stop, Duration::from_secs(10)).await, Some(0));
        let after = std::fs::read_to_string(&plan.log).unwrap();
        assert!(after.contains("Terminating via shutdown command"), "mongod went on writing to its new log");
    }

    #[tokio::test]
    async fn the_oplog_window_is_read_only_once_the_oplog_wraps() {
        let Some(binary) = std::env::var_os("LGR_SERVER_TEST_MONGOD").filter(|v| !v.is_empty()).map(PathBuf::from) else {
            eprintln!("LGR_SERVER_TEST_MONGOD not set: skipped");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let plan = Plan {
            binary,
            port,
            dbpath: dir.path().join("db"),
            keyfile: dir.path().join("keys").join("mongo.keyfile"),
            secrets: dir.path().join("keys").join("mongo.env"),
            log: dir.path().join("logs").join("mongod.log"),
            cache_gb: 0.25,
            oplog_mb: 64,
        };
        let spec = spec(&plan).unwrap();
        let child = crate::child::spawn(&spec).unwrap();
        let uri = bootstrap(&plan).await.unwrap();
        let window = OplogWindow::new(plan.clone());
        // A new server: its oplog does not wrap yet, so nothing is lost however long a capture stops.
        assert_eq!(window.secs().await, None);
        // Filled past nine tenths of what it may hold, it reaches back only so far.
        let app = mongodb::Client::with_uri_str(&uri).await.unwrap();
        let blob = mongodb::bson::Binary { subtype: mongodb::bson::spec::BinarySubtype::Generic, bytes: vec![7u8; 512 * 1024] };
        let admin = client(&plan, Some((ADMIN_USER, &secrets(&plan).unwrap().admin))).await.unwrap();
        let max_size = || async {
            let mut s = admin.database("local").collection::<Document>("oplog.rs").aggregate(vec![doc! { "$collStats": { "storageStats": {} } }]).await.unwrap();
            let d = futures_util::StreamExt::next(&mut s).await.unwrap().unwrap();
            let st = d.get_document("storageStats").unwrap().clone();
            let n = |k: &str| st.get(k).and_then(|v| v.as_i64().or(v.as_i32().map(i64::from)).or(v.as_f64().map(|f| f as i64))).unwrap();
            (n("size"), n("maxSize"))
        };
        let (_, max) = max_size().await;
        if max > 256 * 1024 * 1024 {
            eprintln!("mongod keeps an oplog of {max} bytes whatever it is asked: the full case is not filled here");
        } else {
            for i in 0..(2 * max / (512 * 1024) + 8) {
                app.database("lgr").collection::<Document>("fill").insert_one(doc! { "i": i, "b": blob.clone() }).await.unwrap();
                if i % 16 == 0 && max_size().await.0 as f64 >= max as f64 * 0.95 {
                    break;
                }
            }
            let secs = window.secs().await.expect("a full oplog has a window");
            assert!(secs < 600, "{secs}");
        }
        drop(app);
        drop(admin);
        child.stop(&spec.stop, Duration::from_secs(10)).await;
    }

    /// FR-20 P1-2 against a real mongod: the version is read; where there is nothing to raise the
    /// routine asks for nothing, and the command itself changes nothing when it is repeated; a bundle
    /// two releases ahead of what this database says is refused; and data one release behind its
    /// binaries is left alone while an update could still go back, and raised once it is confirmed.
    #[tokio::test]
    async fn the_compatibility_version_against_a_real_mongod() {
        use crate::fcv::{self, Carried, Database as _, Outcome, Series, Standing, Verdict};
        let Some(binary) = std::env::var_os("LGR_SERVER_TEST_MONGOD").filter(|v| !v.is_empty()).map(PathBuf::from) else {
            eprintln!("LGR_SERVER_TEST_MONGOD not set: skipped");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let plan = Plan {
            binary,
            port,
            dbpath: dir.path().join("db"),
            keyfile: dir.path().join("keys").join("mongo.keyfile"),
            secrets: dir.path().join("keys").join("mongo.env"),
            log: dir.path().join("logs").join("mongod.log"),
            cache_gb: 0.25,
            oplog_mb: 64,
        };
        let spec = spec(&plan).unwrap();
        let child = crate::child::spawn(&spec).unwrap();
        bootstrap(&plan).await.unwrap();
        let db = Admin::new(plan.clone());

        // Read. A new install's data is at its binaries' release: there is nothing to raise.
        let said = db.read().await.unwrap();
        let binaries = Series::of_version(&said.version).expect("mongod's own version");
        assert_eq!(Series::parse(&said.compatibility), Some(binaries), "{said:?}");
        assert_eq!(fcv::pass(&db, || std::future::ready(Standing::Confirmed)).await.outcome, Outcome::Current);
        // The command itself, sent for the version the data already has: yes, and nothing changes.
        db.raise(binaries).await.unwrap();
        db.raise(binaries).await.unwrap();
        assert_eq!(db.read().await.unwrap(), said);

        // The refusal, judged by what this database says of its data.
        let data = || fcv::Data::said(&said.compatibility);
        let ahead = |by: u32| Carried { version: format!("{}.0.1", binaries.0 + by), series: Series(binaries.0 + by, 0), opens: vec![Series(binaries.0 + by - 1, 0), Series(binaries.0 + by, 0)] };
        assert_eq!(fcv::judge(Some(binaries), &ahead(1), &data), Verdict::Opens);
        assert!(matches!(fcv::judge(Some(binaries), &ahead(2), &data), Verdict::Refused(why) if why.contains("more than one release ahead")));

        // Data one release behind its binaries, which is what an update to the next mongod starts on.
        // Made here by lowering the version under the binaries the test has.
        if binaries == Series(7, 0) {
            let admin = client(&plan, Some((ADMIN_USER, &secrets(&plan).unwrap().admin))).await.unwrap();
            admin.database("admin").run_command(doc! { "setFeatureCompatibilityVersion": "6.0", "confirm": true }).await.unwrap();
            drop(admin);
            assert_eq!(db.read().await.unwrap().compatibility, "6.0");
            // While an update could still go back, and where nothing watches one: never written.
            assert!(matches!(fcv::pass(&db, || std::future::ready(Standing::Unconfirmed("the update to 9.9.9 is still being watched".into()))).await.outcome, Outcome::Waiting(_)));
            assert_eq!(fcv::pass(&db, || std::future::ready(Standing::Unwatched)).await.outcome, Outcome::Manual);
            assert_eq!(db.read().await.unwrap().compatibility, "6.0");
            // Confirmed: raised, with `confirm`, to the binaries' release. And only once.
            let raised = fcv::pass(&db, || std::future::ready(Standing::Confirmed)).await;
            assert_eq!(raised.outcome, Outcome::Raised { from: Series(6, 0) });
            assert_eq!(raised.said.unwrap().compatibility, "7.0");
            assert_eq!(db.read().await.unwrap().compatibility, "7.0");
            assert_eq!(fcv::pass(&db, || std::future::ready(Standing::Confirmed)).await.outcome, Outcome::Current);
        } else {
            eprintln!("mongod {}: the raise from the release before is proven on 7.0 only", said.version);
        }
        drop(db);
        child.stop(&spec.stop, Duration::from_secs(10)).await;
    }

    /// A command error with `code`, as mongod answers one.
    fn refusal(code: i32) -> mongodb::error::Error {
        let e: mongodb::error::CommandError = mongodb::bson::from_document(doc! { "code": code, "codeName": "Refused", "errmsg": "refused" }).unwrap();
        mongodb::error::ErrorKind::Command(e).into()
    }

    /// An `Admin` with its secrets and nothing listening on its port. Making a client asks nothing
    /// of mongod, so what `Admin` does with its clients is seen without one.
    fn offline(dir: &std::path::Path) -> Admin {
        std::fs::create_dir_all(dir.join("keys")).unwrap();
        std::fs::write(dir.join("keys").join("mongo.env"), "MONGO_ADMIN_PASSWORD=unused\n").unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        Admin::new(Plan {
            binary: PathBuf::from("mongod"),
            port,
            dbpath: dir.join("db"),
            keyfile: dir.join("keys").join("mongo.keyfile"),
            secrets: dir.join("keys").join("mongo.env"),
            log: dir.join("logs").join("mongod.log"),
            cache_gb: 0.25,
            oplog_mb: 64,
        })
    }

    /// What a fake `run` answers, in turn.
    #[derive(Clone, Copy, Debug)]
    enum Answer {
        Doc,
        Code(i32),
        Other,
    }

    /// `Admin::ask` with a `run` that answers from `answers` in turn, and a document past their end:
    /// what `ask` returned, and how many times `run` ran.
    async fn ask_through(db: &Admin, answers: &[Answer]) -> (Result<Document>, usize) {
        let ran = std::sync::atomic::AtomicUsize::new(0);
        let answer = db
            .ask("ping", |_| {
                let at = answers.get(ran.fetch_add(1, Ordering::Relaxed)).copied().unwrap_or(Answer::Doc);
                async move {
                    match at {
                        Answer::Doc => Ok(doc! { "ok": 1 }),
                        Answer::Code(code) => Err(refusal(code)),
                        Answer::Other => Err(mongodb::error::Error::custom("no answer")),
                    }
                }
            })
            .await;
        (answer, ran.load(Ordering::Relaxed))
    }

    /// Only a refusal for the cluster time gives the kept client up: any other error is the
    /// command's own, and sending it again through a new client would change nothing.
    #[test]
    fn only_a_refused_cluster_time_gives_the_kept_client_up() {
        assert_eq!(cluster_time_unverified(&refusal(211)), Some("refused"));
        for code in [13, 18, 91, 189] {
            assert_eq!(cluster_time_unverified(&refusal(code)), None, "{code}");
        }
        assert_eq!(cluster_time_unverified(&mongodb::error::Error::custom("no answer")), None);
    }

    /// What `ask` does with each answer, without a mongod: refused for the cluster time, it sends
    /// once more through a new client, and only once; any other error is returned as it is, never
    /// sent again, and the client is kept.
    #[tokio::test]
    async fn a_refused_ask_is_sent_once_more_through_a_new_client_and_nothing_else_is() {
        use Answer::*;
        let dir = tempfile::tempdir().unwrap();
        // Refused, then answered: answered, through a second client.
        let db = offline(dir.path());
        let (answer, ran) = ask_through(&db, &[Code(211), Doc]).await;
        assert!(answer.is_ok(), "{answer:?}");
        assert_eq!((ran, db.made.load(Ordering::Relaxed)), (2, 2));
        // Refused twice: the second refusal is returned, not sent a third time.
        let db = offline(dir.path());
        let (answer, ran) = ask_through(&db, &[Code(211), Code(211), Doc]).await;
        assert!(answer.as_ref().is_err_and(|e| e.to_string().contains("211")), "{answer:?}");
        assert_eq!((ran, db.made.load(Ordering::Relaxed)), (2, 2));
        // Any other error: returned, never sent again, and the client kept for the next ask.
        for first in [Code(13), Code(18), Code(91), Code(189), Other] {
            let db = offline(dir.path());
            let (answer, ran) = ask_through(&db, &[first, Doc]).await;
            assert!(answer.is_err(), "{first:?}: {answer:?}");
            assert_eq!(ran, 1, "{first:?} was sent again");
            assert!(ask_through(&db, &[Doc]).await.0.is_ok());
            assert_eq!(db.made.load(Ordering::Relaxed), 1, "{first:?} gave the client up");
        }
    }

    /// `give_up` drops only the client it names. Two asks refused at once both give up the same
    /// client, and the second must not drop the one the first has already made in its place.
    #[tokio::test]
    async fn only_the_refused_client_is_given_up() {
        let dir = tempfile::tempdir().unwrap();
        let db = offline(dir.path());
        let (refused, _) = db.kept().await.unwrap();
        assert_eq!((refused, db.kept().await.unwrap().0), (1, 1), "kept, not made again");
        // The first ask gives client 1 up and makes client 2.
        db.give_up(refused);
        assert_eq!(db.kept().await.unwrap().0, 2);
        // The second gives client 1 up too, which is gone already: client 2 stays.
        db.give_up(refused);
        assert_eq!(db.kept().await.unwrap().0, 2);
        assert_eq!(db.made.load(Ordering::Relaxed), 2);
    }

    /// Whether `admin`'s kept client holds a cluster time past `past`, asked for up to 30 s: mongod
    /// hands out none before it has made its signing keys, which a loaded machine may still be doing.
    async fn holds_time_past(admin: &Admin, past: &mongodb::ClusterTime) -> bool {
        let c = admin.client().await.unwrap();
        for _ in 0..120 {
            let mut s = c.start_session().await.unwrap();
            c.database("admin").run_command(doc! { "ping": 1 }).session(&mut s).await.unwrap();
            if s.cluster_time().is_some_and(|t| t > past) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        false
    }

    /// The refusal #1068's test met once, by timing alone (a mongod restarted moments ago, still
    /// loading its signing keys), made certain: another database takes the first one's place under
    /// the kept clients. The first one's clock is first put an hour ahead (as `__system`, the
    /// keyfile's own user, from whom mongod takes a cluster time unchecked), so each kept client
    /// holds a time signed an hour ahead; the second has signing keys of its own and its clock at
    /// now, and refuses every command from those clients with 211 for that hour. Each of the
    /// routines' four asks, the first through its own refused client, is answered all the same,
    /// through a new client made once and then kept. And a command refused that way never ran,
    /// which is one of the two things that make sending it again safe.
    #[tokio::test]
    async fn a_kept_client_that_mongod_cannot_verify_is_replaced_and_the_command_sent_again() {
        use crate::fcv::Database as _;
        use crate::oplog_retention::Database as _;
        use mongodb::options::{AuthMechanism, ClientOptions, Credential};
        let Some(binary) = std::env::var_os("LGR_SERVER_TEST_MONGOD").filter(|v| !v.is_empty()).map(PathBuf::from) else {
            eprintln!("LGR_SERVER_TEST_MONGOD not set: skipped");
            return;
        };
        // A cluster time `ahead` seconds from now under key `key`, with a hash of zeros: mongod takes
        // it unchecked from `__system`, and from anyone else looks the key up first.
        let time = |ahead: u32, key: i64| -> mongodb::ClusterTime {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as u32;
            mongodb::bson::from_document(doc! {
                "clusterTime": mongodb::bson::Timestamp { time: now + ahead, increment: 1 },
                "signature": { "hash": mongodb::bson::Binary { subtype: mongodb::bson::spec::BinarySubtype::Generic, bytes: vec![0; 20] }, "keyId": key },
            })
            .unwrap()
        };
        let dir = tempfile::tempdir().unwrap();
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let plan = Plan {
            binary,
            port,
            dbpath: dir.path().join("db"),
            keyfile: dir.path().join("keys").join("mongo.keyfile"),
            secrets: dir.path().join("keys").join("mongo.env"),
            log: dir.path().join("logs").join("mongod.log"),
            cache_gb: 0.25,
            oplog_mb: 64,
        };
        let first = spec(&plan).unwrap();
        let child = crate::child::spawn(&first).unwrap();
        bootstrap(&plan).await.unwrap();
        let db = Admin::new(plan.clone());
        assert_eq!(db.hours().await.unwrap(), 0.0);
        let series = crate::fcv::Series::of_version(&db.read().await.unwrap().version).expect("mongod's own version");

        // Refused for its cluster time, a command never ran: an insert carrying a time under a key
        // no mongod has.
        let another = Admin::new(plan.clone()).client().await.unwrap();
        let probe = another.database("lgr").collection::<Document>("probe");
        let mut session = another.start_session().await.unwrap();
        session.advance_cluster_time(&time(3600, 1));
        let refused = probe.insert_one(doc! { "at": 1 }).session(&mut session).await.unwrap_err();
        assert!(cluster_time_unverified(&refused).is_some(), "{refused}");
        assert_eq!(probe.count_documents(doc! {}).await.unwrap(), 0, "a command refused for its cluster time ran");
        drop((session, probe, another));

        // The first database's clock an hour ahead; the kept client's next answer is signed then.
        let mut options = ClientOptions::parse(format!("mongodb://127.0.0.1:{port}/?directConnection=true&serverSelectionTimeoutMS=3000")).await.unwrap();
        let key: String = std::fs::read_to_string(&plan.keyfile).unwrap().split_whitespace().collect();
        options.credential = Some(Credential::builder().username("__system".to_string()).password(key).source("local".to_string()).mechanism(AuthMechanism::ScramSha256).build());
        let system = mongodb::Client::with_options(options).unwrap();
        let mut ahead = system.start_session().await.unwrap();
        ahead.advance_cluster_time(&time(3600, 0));
        system.database("admin").run_command(doc! { "ping": 1 }).session(&mut ahead).await.unwrap();
        drop((ahead, system));
        // One `Admin` for each of the routines' four asks, so that each is the first through a
        // refused client below; each kept client holds a time signed an hour ahead.
        let (reader, raiser, setter) = (Admin::new(plan.clone()), Admin::new(plan.clone()), Admin::new(plan.clone()));
        for admin in [&db, &reader, &raiser, &setter] {
            assert!(holds_time_past(admin, &time(1800, 0)).await, "mongod handed out no cluster time signed an hour ahead");
        }
        assert!(child.stop(&first.stop, Duration::from_secs(20)).await.is_some());

        // Another database in its place: the same port, keyfile and secrets, its own signing keys.
        let dir = tempfile::tempdir().unwrap();
        let other = Plan { dbpath: dir.path().join("db"), log: dir.path().join("logs").join("mongod.log"), ..plan.clone() };
        let second = spec(&other).unwrap();
        let child = crate::child::spawn(&second).unwrap();
        bootstrap(&other).await.unwrap();
        // The kept client is refused, every time.
        let kept = db.client().await.unwrap();
        for _ in 0..2 {
            let refused = kept.database("admin").run_command(doc! { "ping": 1 }).await.unwrap_err();
            assert!(cluster_time_unverified(&refused).is_some(), "{refused}");
        }
        drop(kept);
        assert_eq!(db.made.load(Ordering::Relaxed), 1);
        // Each ask is answered, the first through its refused client, through a new one.
        assert_eq!(db.hours().await.unwrap(), 0.0);
        reader.read().await.unwrap();
        raiser.raise(series).await.unwrap();
        setter.set_hours(0.0).await.unwrap();
        for (ask, admin) in [("hours", &db), ("read", &reader), ("raise", &raiser), ("set_hours", &setter)] {
            assert_eq!(admin.made.load(Ordering::Relaxed), 2, "{ask}");
        }
        // And the new client is kept.
        db.read().await.unwrap();
        db.set_hours(0.0).await.unwrap();
        assert_eq!(db.made.load(Ordering::Relaxed), 2, "the new client was not kept");
        drop((db, reader, raiser, setter));
        assert!(child.stop(&second.stop, Duration::from_secs(20)).await.is_some());
    }
}
