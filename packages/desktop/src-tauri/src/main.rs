// Prevents additional console window on Windows in release
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! LGR Desktop — the shell.
//!
//! ⚠ There is **no sidecar, no Bun runtime and no local database** (FR-14.1). Local mode was
//! retired in FR-14.34; `docs/architecture/desktop.md` records what went and why.
//!
//! What this file wires up (FR-14.5–14.7, 14.9, 14.10, 14.12):
//!  · one instance per OS user, with `--view=` routing and `--status-json`;
//!  · the tray, whose Quit waits for an in-flight fiscal command;
//!  · `lgr://` deep links, every parameter validated;
//!  · rotating, redacted logs and the diagnostics bundle;
//!  · a per-user autostart login item.
//!
//! Open LGR (`lgr-web`) is FR-14.13 and lands in its own chunk. The commands below are what the
//! shell's own Vue pages call; the remote origin gets **none** of them (see `capabilities/`).

mod back_desk;
mod beside;
mod bridge;
mod check;
mod closing;
mod diagnostics;
mod discovery;
mod enroll;
mod framing;
mod identity;
mod kept_sale;
#[cfg(windows)]
mod keeper;
mod keystore;
mod presence;
mod repoint;
mod proxy;
mod login_item;
mod logs;
mod paths;
mod settings;
mod socket;
mod start_install;
mod status;
mod sysproxy;
mod till_object;
mod outside;
mod told;
mod trust;
mod update;
mod install;
mod reopen;
mod rollback;
mod validate;
mod wake;
mod way_back;
mod web;

use std::io::Write as _;
use std::sync::{Arc, Mutex};

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt;

/// Set before the process restarts into an update or a re-point: the same desktop coming straight
/// back, which an ephemeral desktop must never unregister for (`should_unregister`).
pub(crate) static RESTARTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Everything the shell knows about itself at runtime.
pub struct AppState {
    logger: logs::Logger,
    /// FR-14.26 — the native fiscal bridge: what holds the till's serial ports, and the state
    /// C08's Quit, C13's deferral and C09's Overview all read.
    ///
    /// ⚠ This replaced a `bridge_busy: Arc<Mutex<bool>>` placeholder that C08 put here so the
    /// quit path would not have to be reopened. It was not: the field changed type, the wait
    /// stayed where it was.
    bridge: Arc<bridge::BridgeState>,
    /// The view a `--view=` argument or a tray item asked for, read by the front end on start.
    pending_view: Arc<Mutex<Option<&'static str>>>,
    /// A deep link that arrived before the window was listening.
    pending_deep_link: Arc<Mutex<Option<String>>>,
    /// FR-14.17 / FR-14.21 — whether the server answers, written by the presence socket and the
    /// unreachable page's retry loop, read by the Overview.
    link: Arc<presence::LinkState>,
    /// #767 — what wakes every loop that waits for the server: the window's probe, presence and the
    /// fiscal bridge. Rung by **Retry now** and by whichever of the three reaches the server first.
    ///
    /// ⚠ A generation every waiter compares with the value it saw, never a flag one of them clears:
    /// the flag woke one loop of two (`wake.rs`).
    wake: Arc<wake::Wake>,
    /// One retry loop at a time: pressing Retry three times must ring `wake`, not spawn.
    retrying: Arc<std::sync::atomic::AtomicBool>,
    /// Set on shutdown so the presence thread stops instead of reconnecting into a closing app.
    stop: Arc<std::sync::atomic::AtomicBool>,
    /// Have the presence socket and the fiscal bridges been started for this process?
    ///
    /// ⚠ The latch exists because both are started from TWO places: `setup` (a till that was
    /// already registered when it launched) and the end of a successful enrollment (a till that
    /// was not). Without it, re-enrolling a running desktop would spawn a second presence thread
    /// and a second bridge thread per device — and two threads on one serial port is the one thing
    /// the fiscal protocol cannot survive.
    ///
    /// ⚠ It is NOT cleared on revocation. A revoked desktop's threads stop on their own
    /// (`bridge::halt`, and the presence loop sees `revoked`), and re-enrolling after that needs a
    /// restart — which is the honest outcome, because `halt()` is deliberately one-way.
    started: Arc<std::sync::atomic::AtomicBool>,
    /// The stop flag of the presence run currently in flight.
    ///
    /// ⚠ **Per-run, not the process-wide `stop`.** Re-pointing a running desktop at another
    /// server has to end THAT run and start a new one; reusing the shutdown flag would mean
    /// setting it false again, and the old thread can read it after the reset - two presence
    /// threads, which is what the `started` latch exists to prevent. `quit` sets this as well.
    presence_stop: Arc<Mutex<Option<Arc<std::sync::atomic::AtomicBool>>>>,
    /// FR-20.82 — the org moved and this desktop has not followed (yet), for the Overview.
    org_moved: Arc<Mutex<Option<status::OrgMoved>>>,
    /// FR-14.28 — the pending update: how many times it was put off for a busy till, and the
    /// install the shell promised when it was (lgr#976). Shared by the Install button and the loop.
    pending: Arc<update::Pending>,
    /// FR-14.14 — the PKCE verifier for an OAuth flow currently in the system browser.
    ///
    /// ⚠ **In memory only, and taken once.** It is the half of the credential that makes the
    /// `lgr://login` code redeemable; writing it anywhere would hand a thief of that scheme the
    /// pair. `None` means no flow is in progress, which is what makes an unsolicited `lgr://login`
    /// something to ignore rather than act on.
    oauth_verifier: Arc<Mutex<Option<String>>>,
    /// FR-20.39 (P2-4b): a master's "Sign in with LGR" in flight: its state and the shell's verifier.
    /// Memory only, like `oauth_verifier`.
    idp_flow: Arc<Mutex<Option<(String, String)>>>,
    /// FR-20.32 — the loopback proxy `lgr-web` reaches a paired master through (`proxy.rs`).
    /// `None` until a master's window is opened, and for lgrai.app, which the window loads directly.
    proxy: Arc<Mutex<Option<proxy::Running>>>,
}

impl AppState {
    fn new(logger: logs::Logger) -> Self {
        Self {
            logger,
            bridge: Arc::new(bridge::BridgeState::default()),
            pending_view: Arc::new(Mutex::new(None)),
            pending_deep_link: Arc::new(Mutex::new(None)),
            link: Arc::new(presence::LinkState::default()),
            wake: Arc::new(wake::Wake::default()),
            retrying: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            stop: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            started: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            presence_stop: Arc::new(Mutex::new(None)),
            org_moved: Arc::new(Mutex::new(None)),
            pending: Arc::new(update::Pending::default()),
            oauth_verifier: Arc::new(Mutex::new(None)),
            idp_flow: Arc::new(Mutex::new(None)),
            proxy: Arc::new(Mutex::new(None)),
        }
    }
}

/// The window's way to `server_url` (FR-20.32): for a paired master, the loopback proxy's origin
/// and its boot URL for `path`, starting the proxy if it is not running. `None` for any other
/// server, which the window loads directly.
///
/// ⚠ The port is the installation's (`settings.proxyPort`). A new port is a new origin, and the
/// window's per-origin storage, the SPAs' sessions included, would start over at every launch.
pub(crate) fn proxy_route(app: &AppHandle, server_url: &str, path: &str) -> Result<Option<(String, String)>, String> {
    let Some(tls) = trust::pinned_tls(server_url)? else {
        stop_proxy(app);
        return Ok(None);
    };
    let master = url::Url::parse(server_url).map_err(|e| e.to_string())?;
    let st = app.state::<AppState>();
    let mut slot = st.proxy.lock().map_err(|_| "the proxy's state is poisoned".to_string())?;
    if slot.as_ref().is_some_and(|r| r.master != master.origin().ascii_serialization()) {
        if let Some(old) = slot.take() {
            old.stop();
        }
    }
    if slot.is_none() {
        let mut cfg = settings::load(app);
        let log_app = app.clone();
        let up = proxy::Upstream {
            origin: master.clone(),
            tls: Arc::new(tls),
            // ⚠ Where the proxy forwards NOW: `refind_master` retargets it to the master's new address
            // (lgr#596).
            token: Arc::new(|at: &url::Url| enroll::mint_token(at.as_str()).map_err(|e| e.to_string())),
            kept: Arc::new(kept_sale::KeptSales::new(paths::local_dir(app)?.join("kept-sales"))),
        };
        let log = Arc::new(move |m: &str| log_app.state::<AppState>().logger.info(m));
        let running = proxy::start(up, cfg.proxy_port, log)?;
        if running.port != cfg.proxy_port {
            if cfg.proxy_port != 0 {
                st.logger.warn(&format!(
                    "proxy: port {} is taken; the window moves to {} and its sessions start over",
                    cfg.proxy_port, running.port
                ));
            }
            cfg.proxy_port = running.port;
            let _ = settings::save(app, &cfg);
        }
        st.logger.info(&format!("proxy: {} -> {}", running.origin(), running.master));
        *slot = Some(running);
    }
    let running = slot.as_ref().expect("started just above");
    // At each way asked for, so a language changed since is the page's from the next window on.
    running.speak(&settings::load(app).locale);
    Ok(Some((running.origin(), running.boot_url(path))))
}

/// Stop the loopback proxy, if one runs: the desktop left its master, or its pin changed.
pub(crate) fn stop_proxy(app: &AppHandle) {
    if let Some(running) = app.state::<AppState>().proxy.lock().ok().and_then(|mut s| s.take()) {
        running.stop();
    }
}

// ── Commands the shell's OWN pages call ─────────────────────────────────────────────────────
//
// ⚠ Each is reachable only from a window listed in a capability. `lgr-web` is in none of them, so
// an `invoke` from the cloud app is refused (FR-14.9, AC 4).

#[tauri::command]
fn get_settings(app: AppHandle) -> settings::Settings {
    settings::load(&app)
}

#[tauri::command]
fn save_settings(app: AppHandle, incoming: settings::Settings) -> Result<settings::Settings, String> {
    let mut s = incoming;
    // ⚠ Normalised here, not trusted from the page. `http://` is upgraded except for loopback
    // (FR-14.11), and a server URL carrying a path would misdirect every path resolved against it.
    s.server_url = validate::normalize_server_url(&s.server_url)
        .ok_or_else(|| "That does not look like a server address.".to_string())?;
    // FR-14.32 / lgr#1014 — the Proxy override, stored one way (`http://host:port`) or refused with
    // a code the page translates. The routes take it from the save that follows (`settings::save`).
    s.proxy = sysproxy::normalize_override(&s.proxy)?;
    // ⚠ What this desktop trusts is enrollment's to change, never the page's (FR-20.29): a pin is
    // written only after a pairing has checked the CA against its fingerprint. The proxy's port and
    // the window's server are the shell's own bookkeeping (FR-20.32): a page holding a copy read
    // before they changed would otherwise move the window to a new origin and lose its sessions.
    let on_disk = settings::load(&app);
    s.master = on_disk.master;
    s.proxy_port = on_disk.proxy_port;
    s.web_server = on_disk.web_server;
    // FR-20.82: a re-point's epoch is the shell's to raise; the page must not lower it.
    s.home_epoch = on_disk.home_epoch;
    settings::save(&app, &s)?;

    // Keep the OS login item in step with the setting, and report a failure rather than leaving
    // the two silently disagreeing (FR-14.7).
    let mgr = app.autolaunch();
    let result = match s.autostart {
        // ⚠ Never the plugin's there: it names the program that runs.
        true if beside::runs_kept() => login_item::enable(&app.package_info().name),
        true => mgr.enable().map_err(|e| e.to_string()),
        false => mgr.disable().map_err(|e| e.to_string()),
    };
    if let Err(e) = result {
        let verb = if s.autostart { "enable" } else { "disable" };
        app.state::<AppState>().logger.warn(&format!("autostart {verb} failed: {e}"));
    }
    Ok(s)
}

#[tauri::command]
fn get_status(app: AppHandle) -> status::Status {
    build_status(&app)
}

#[tauri::command]
fn read_logs(app: AppHandle, max_lines: Option<usize>) -> Vec<String> {
    let st = app.state::<AppState>();
    let cap = max_lines.unwrap_or(2000).min(20_000);
    let mut lines: Vec<String> = Vec::new();
    // Newest file first; stop once we have enough.
    for path in st.logger.files() {
        if let Ok(text) = std::fs::read_to_string(&path) {
            for l in text.lines().rev() {
                lines.push(l.to_string());
                if lines.len() >= cap {
                    return lines;
                }
            }
        }
    }
    lines
}

#[tauri::command]
fn create_diagnostics_bundle(app: AppHandle) -> Result<String, String> {
    let s = build_status(&app);
    let st = app.state::<AppState>();
    match diagnostics::create_bundle(&app, &st.logger, &s) {
        Ok(path) => {
            st.logger.info(&format!("diagnostics bundle written: {}", path.display()));
            Ok(path.to_string_lossy().to_string())
        }
        Err(e) => {
            // ⚠ Logged as well as returned. This is the button someone presses BECAUSE something
            // is already wrong, so its own failure must leave a trace rather than only a toast.
            st.logger.error(&format!("diagnostics bundle failed: {e}"));
            Err(e)
        }
    }
}

/// The UI reports that it rendered (FR-14.10).
///
/// ⚠ Not test scaffolding. This line in the log — and so in the diagnostics bundle — is what
/// distinguishes "the app started but the page never rendered" from "the app never started".
/// Those are indistinguishable in a user's report of a blank window, and only one of them is a
/// content-security problem.
#[tauri::command]
fn shell_ready(app: AppHandle, route: Option<String>) {
    app.state::<AppState>()
        .logger
        .info(&format!("ui ready (route={})", route.unwrap_or_else(|| "/".into())));

    // FR-14.28 — this is the moment a start COUNTS as successful, and so the moment the running
    // version becomes `last_known_good`.
    //
    // ⚠ Deliberately here and not at `setup`. A build that panics while rendering, or whose
    // webview never loads, reaches `setup` perfectly well — treating that as a good start would
    // record a crash-looping version as the one to roll back TO.
    let running = app.package_info().version.to_string();
    //
    // ⚠ B57: only the count of starts without the page ends here for a version on trial. Its trial goes
    // on to the verdict of its check (`start_update_check`), and until then the version before stays
    // `last_known_good` with its installer kept, or a failed check would have nothing to go back with.
    // An unregistered desktop has no till, device or turn to check: proven here, as built.
    let registered = stored_registered();
    let trial = update::change_state(&app, |s| {
        let trial = registered && s.on_trial(&running);
        if trial {
            s.reached_ui();
        } else {
            s.mark_started(&running);
        }
        trial
    });
    if !trial {
        // The turn of a version proven before its verdict was said (section 6).
        update::change_turn(&app, |t| t.proven(&running, false));
        update::say_now();
    }
    // #1526: from here on this version keeps its own window's word (`keep_window`). ⚠ After the state
    // above: the check begins at it.
    UI_UP.store(true, std::sync::atomic::Ordering::SeqCst);
    if !trial {
        settle_kept(&app);
    }
}

/// lgr#999: the version that runs is proven, and the installer it was installed from is the way back
/// from now on, in the place of the version's before.
fn settle_kept(app: &AppHandle) {
    // ⚠ X stays kept while a way back to it is asked (B57 step 3): settled at the tick that ends it.
    if back_desk::waits(&Here(app)) {
        return;
    }
    let running = app.package_info().version.to_string();
    // ⚠ B56: once a run. A version fetched and kept while this one runs is its candidate too, and a
    // page of the shell loaded again must not throw it away (fetch once and keep).
    static SETTLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if SETTLED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let (Some(tail), Ok(dir)) = (install::rollback_tail(), paths::local_dir(app)) else { return };
    let logger = &app.state::<AppState>().logger;
    let kept = rollback::Kept::new(dir, tail);
    // ⚠ B56 (fetch once and keep): a newer version fetched and kept, which waits for its turn, is no
    // installer of this one. It stays the candidate; only an install of it, or a crash loop's refusal
    // of it, settles it.
    if let Some(c) = kept.find(rollback::Role::Candidate) {
        if update::is_upgrade(&running, &c.version) && !update::load_state(app).refuses(&c.version) {
            logger.info(&format!("update: {} is kept, fetched and waiting for its turn", c.version));
            return;
        }
    }
    match kept.settle(&running) {
        rollback::Settled::Nothing => {}
        rollback::Settled::Promoted(v) => {
            logger.info(&format!("update: {v} is proven; its installer is kept as the way back from the next update"))
        }
        rollback::Settled::Discarded(v) => logger.info(&format!("update: the kept installer of {v} is gone: {running} runs instead")),
        rollback::Settled::Failed(e) => logger.warn(&format!(
            "update: {running}'s installer could not be kept as the way back ({e}); the next update fetches it from the hub"
        )),
    }
}

/// #1526: this start reached its UI. Before it nothing is kept of the window, so a version that
/// crash-loops leaves the word of the version before it (`reopen::hand_back`).
static UI_UP: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// #1526: keep whether the app's window is open, for the start an update makes (`reopen.rs`).
/// ⚠ Not while an installer or a restart ends this process: its windows close on the way.
/// ⚠ One writer at a time, and never "open" once the app is told to stop: the reporter may have looked
/// at `stop` right before a quit set it, and its word would land after the quit's.
fn keep_window(app: &AppHandle, open: bool) {
    use std::sync::atomic::Ordering::SeqCst;
    static KEEPING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = KEEPING.lock().unwrap_or_else(|e| e.into_inner());
    if open && app.state::<AppState>().stop.load(SeqCst) {
        return;
    }
    if !UI_UP.load(SeqCst) || RESTARTING.load(SeqCst) {
        return;
    }
    let Ok(dir) = paths::local_dir(app) else { return };
    let shown = reopen::Shown { version: app.package_info().version.to_string(), server: settings::load(app).server_url, open };
    if let Err(e) = reopen::keep(&reopen::path_in(&dir), &shown) {
        static NOT_KEPT: update::Once = update::Once::new();
        if NOT_KEPT.first(&e) {
            app.state::<AppState>().logger.warn(&format!("lgr-web: whether it is open is not kept ({e}); an update may leave the till on the overview"));
        }
    }
}

/// #1526: whether an update brought this start about on a till that showed the app.
fn shown_before_update(app: &AppHandle, server_url: &str) -> bool {
    let Ok(dir) = paths::local_dir(app) else { return false };
    let kept = reopen::read(&reopen::path_in(&dir));
    stored_registered() && reopen::after_update(kept.as_ref(), &app.package_info().version.to_string(), server_url)
}

/// What view the front end should show on start (a `--view=` argument or a tray item).
#[tauri::command]
fn take_pending_view(app: AppHandle) -> Option<String> {
    let st = app.state::<AppState>();
    let taken = st.pending_view.lock().ok()?.take();
    // ⚠ Logged when it is HANDED OVER, not when it is parsed. C17's `desktop-walk` drives
    // `--view=<v>` and needs to tell "the view was refused" from "the view never reached the page"
    // — and a missing result is a FAIL in that harness, so the distinction decides whether a lane
    // failure is a bug or a typo.
    if let Some(v) = taken {
        st.logger.info(&format!("view requested: {v}"));
    }
    taken.map(|v| v.to_string())
}

/// A deep link that arrived before the page was listening (FR-14.12).
#[tauri::command]
fn take_pending_deep_link(app: AppHandle) -> Option<String> {
    let st = app.state::<AppState>();
    let mut guard = st.pending_deep_link.lock().ok()?;
    guard.take()
}

/// Resolve a path inside the registered server origin — the only way a page may build a URL.
///
/// ⚠ The page never constructs the target itself. Both of FR-14.12's checks happen here: the path
/// shape, then the **resolved origin**.
#[tauri::command]
fn resolve_server_url(app: AppHandle, path: String) -> Option<String> {
    let s = settings::load(&app);
    validate::resolve_in_origin(&s.server_url, &path)
}

/// Open the log folder in the OS file manager.
#[tauri::command]
fn open_log_folder(app: AppHandle) -> Result<(), String> {
    let dir = paths::log_dir(&app)?;
    open_in_os(&app, &dir.to_string_lossy())
}

/// **Open LGR** (FR-14.13) — the `lgr-web` window lands in C10.
///
/// ⚠ Takes NO url. The page asks for "the app"; the origin comes from settings and the path from
/// the assignment, both re-validated here (FR-14.12). A command that accepted a URL would be one
/// a compromised page could point anywhere, which is the whole reason `resolve_server_url` exists.
///
/// ⚠ **`async`, and that is a bug fix, not a style choice.** Tauri runs a SYNCHRONOUS command on
/// the main thread, and `WebviewWindowBuilder::build()` needs the event loop — which is the thread
/// it is being called from. So this deadlocked: the `lgr-web` window appeared as a half-created
/// `about:blank`, the promise never settled, and **every later `invoke` hung too**, because the
/// main thread never came back. The app was frozen by its own primary button.
///
/// Nothing caught it because the two paths anybody had exercised — the tray item and
/// `openLgrOnLaunch` — do not run inside a command handler. C15's CDP walk is what found it: it is
/// the first thing to press the button the way a user does.
///
/// `spawn_blocking` rather than a bare `async fn` body: everything below is blocking (a 5 s probe,
/// then window construction), and blocking inside an async task would occupy a runtime worker
/// instead of the main thread — better, but still wrong. From a blocking thread, `build()`
/// dispatches to the event loop and waits for it, which is the supported direction.
#[tauri::command]
async fn open_lgr(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_lgr_blocking(&app))
        .await
        .map_err(|e| format!("open_lgr could not run: {e}"))?
}

fn open_lgr_blocking(app: &AppHandle) -> Result<(), String> {
    // FR-20.131: a version installs before the till's window opens; it opens once that is over.
    if start_install::GATE.window_waits() {
        return Ok(());
    }
    let s = settings::load(app);
    // The assignment's `startPath` arrives with C06/C07; `/` is the documented fallback and
    // `web::target_url` re-validates whichever it gets.
    let start_path = assigned_start_path(app);

    // ⚠ Never for a master (FR-20.32): a browser cannot trust its CA, and the proxy's launch
    // secret belongs in the window's own cookie jar. In a browser's, every other server on
    // 127.0.0.1 would be sent it (cookies ignore ports).
    let master = trust::pin_for(&s.server_url).is_some();
    if s.open_in_system_browser && master {
        app.state::<AppState>()
            .logger
            .info("open_lgr: a master opens in its own window, never the system browser");
    }
    if s.open_in_system_browser && !master {
        let target = web::target_url(&s.server_url, start_path.as_deref())
            .ok_or_else(|| "the configured server address is not usable".to_string())?;
        app.state::<AppState>()
            .logger
            .info(&format!("open_lgr: system-browser url={target}"));
        return open_in_os(app, &target);
    }

    web::open(app, &s.server_url, start_path.as_deref())
}

/// The desktop's assigned start page (FR-14.16), as stored at enrollment.
///
/// ⚠ Still re-validated downstream by `web::target_url`. The value came from the server, but it
/// reaches a navigation, and `//evil.example` is a path-shaped string that is not a path.
fn assigned_start_path(_app: &AppHandle) -> Option<String> {
    let dir = keystore::secure_dir().ok()?;
    let stored = keystore::load(&dir);
    (!stored.start_path.is_empty()).then_some(stored.start_path)
}

/// Send the cloud app to the OS print dialog (FR-14.15).
///
/// ⚠ The PAGE's own `window.print()` behaves differently in WebView2, WKWebView and WebKitGTK
/// and is exercised per platform (C15, C17) — it is not something this process can make
/// uniform. What this command guarantees is a route to the dialog that does not depend on the
/// page: the tray and a shortcut can reach it even when the page's button does nothing.
///
/// ⚠ `async`, for the same reason as `open_lgr`: a print dialog is a modal the EVENT LOOP has to
/// drive, and a synchronous command occupies the thread that would drive it. Off the main thread,
/// the dialog opens and this resolves when it closes.
#[tauri::command]
async fn print_lgr(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(w) = app.get_webview_window(web::WEB_LABEL) else {
            return Err("lgr_web_not_open".into());
        };
        // C15 asserts on this line: a print dialog is not observable from CDP.
        app.state::<AppState>().logger.info("lgr-web: print-requested");
        w.print().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("print_lgr could not run: {e}"))?
}

/// Ask the hub what it is offering (FR-14.28).
///
/// ⚠ Answers honestly on every axis: whether a newer version EXISTS, whether this build is
/// REFUSED, and whether this machine may install anything at all. A per-machine install reports
/// `managed` and is never offered an Install button that cannot work.
#[tauri::command]
fn check_for_updates(app: AppHandle) -> Result<update::CheckResult, String> {
    run_update_check(&app)
}

/// The check itself, shared by the Overview's button and the background loop.
fn run_update_check(app: &AppHandle) -> Result<update::CheckResult, String> {
    let s = settings::load(app);
    let running = app.package_info().version.to_string();
    let kind = update::detect_install_kind_here();

    let (offered, min_version) = enroll::fetch_manifest(&s.server_url).map_err(|e| e.to_string())?;

    // lgr#999 — a version that crash-looped here and was rolled back from is never offered again;
    // the refusal ends with a newer one.
    let state = update::load_state(app);
    let available = offered.filter(|v| update::is_upgrade(&running, v)).filter(|v| {
        let refused = state.refuses(v);
        if refused {
            app.state::<AppState>().logger.warn(&format!(
                "update check: {v} is not offered here: it crash-looped on this machine and was rolled back from (lgr#999)"
            ));
        }
        !refused
    });
    let required = min_version
        .as_deref()
        .map(|m| !update::meets_minimum(&running, m))
        .unwrap_or(false);

    app.state::<AppState>().logger.info(&format!(
        "update check: running={running} offered={available:?} required={required} kind={}",
        kind.as_str()
    ));

    Ok(update::CheckResult {
        available,
        required,
        install_kind: kind.as_str(),
        managed: !kind.may_self_install(),
    })
}

/// B56 (#1287): *Not now* on the notice of an install in its turn. True when a notice was up.
#[tauri::command]
fn update_not_now(app: AppHandle) -> bool {
    let up = update::NOTICE.press_not_now();
    if up {
        app.state::<AppState>().logger.info("update: Not now pressed on the notice");
    }
    up
}

/// B56: the version a notice is up for, for a page of the shell that loads while it is.
#[tauri::command]
fn update_notice() -> Option<update::NoticeUp> {
    update::NOTICE.shown()
}

/// What a report says of the till's window, of a fetched version that waits and of its way back: `first` makes it
/// from the turn's state. A report is made of it (`report_extras`), and so is each look whether one is due.
fn till_as_it_is(app: &AppHandle, first: impl FnOnce(&mut update::TurnState, Option<update::WindowWord>, Option<&str>) -> update::ReportExtras) -> update::ReportExtras {
    let promised = app.state::<AppState>().pending.request().map(|r| r.version);
    // #1526: until when the till's printer keeps a fetched version waiting goes with the wait, if there is one.
    let busy_secs = app.state::<AppState>().bridge.busy_secs_left();
    let mut extras = update::change_turn(app, |t| first(t, presence::window_word(), promised.as_deref()));
    extras.update_wait = extras.update_wait.map(|w| update::UpdateWait { busy_secs, start_install: start_installs(app, &w.version), ..w });
    extras.way_back_to = back_offered(app).ok();
    extras
}

/// #1740: is a report due, because the hub has not heard of the till as it is now?
fn changed_since_told(app: &AppHandle, in_hand: bool) -> bool {
    let is = till_as_it_is(app, |t, window, promised| update::ReportExtras { window, update_wait: t.wait_now(promised), ..Default::default() });
    let connected = app.state::<AppState>().link.get() == presence::Link::Connected;
    let now = told::now();
    told::HERE.due(&told::Said::of(&is, now), connected, in_hand, now)
}

/// B56 (#1287): what every report carries for the turn: its number (row 93, kept across starts), the
/// till's window (row 40), the first word of the turn kept, and since when a fetched version waits. Made inside
/// `told::HERE.compose`.
fn report_extras(app: &AppHandle) -> update::ReportExtras {
    let mut extras = till_as_it_is(app, update::TurnState::report);
    // B57: and the verdict of the check after an update, until the hub has it.
    extras.check = check_to_say(app);
    extras.trial = on_trial_undecided(app);
    back_desk::on_report(&Here(app), &mut extras);
    extras
}

/// B57 step 3: the version this till can go back to, or why there is none.
fn back_offered(app: &AppHandle) -> Result<String, String> {
    way_back::offered_in(&paths::local_dir(app)?, &app.package_info().version.to_string())
}

/// Row 88: the version "Go back to X" names on the page for a server it cannot reach: only while the check of
/// the version that runs is not made, a verdict *held* after 15 minutes included (its trial stands).
pub(crate) fn back_while_unchecked(app: &AppHandle) -> Option<String> {
    let running = app.package_info().version.to_string();
    if !update::load_state(app).on_trial(&running) {
        return None;
    }
    back_offered(app).ok()
}

/// "Go back to X" was pressed on that page.
static GO_BACK_ASKED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// That page's button: the question itself is the shell's own page's, which says what it costs.
pub(crate) fn ask_to_go_back(app: &AppHandle) {
    GO_BACK_ASKED.store(true, std::sync::atomic::Ordering::SeqCst);
    show_main(app, Some("overview"));
    let _ = app.emit_to("main", "shell:way-back", ());
}

/// The app, as a way back sees it (`back_desk.rs`, which decides).
struct Here<'a>(&'a AppHandle);

impl back_desk::Desk for Here<'_> {
    fn path(&self) -> Result<std::path::PathBuf, String> {
        paths::local_dir(self.0).map(|d| update::turn_path(&d))
    }
    fn process(&self) -> &way_back::Process {
        &way_back::HERE
    }
    fn bridge(&self) -> &bridge::BridgeState {
        &self.0.state::<AppState>().inner().bridge
    }
    fn running(&self) -> String {
        self.0.package_info().version.to_string()
    }
    fn now(&self) -> i64 {
        update::now_unix()
    }
    fn offered(&self) -> Result<String, String> {
        back_offered(self.0)
    }
    fn versions(&self) -> (String, String) {
        let s = update::load_state(self.0);
        (s.last_known_good, s.refused)
    }
    fn check(&self, change: &mut dyn FnMut(&mut check::CheckState)) {
        let _ = check::change(self.0, change);
    }
    fn no_installer(&self, h: &update::HeldTurn) -> bool {
        install::no_installer_of(h)
    }
    fn go(&self, version: &str, back_to: &str, f: &mut dyn FnMut(&dyn update::TurnHub, &dyn way_back::BackTill)) {
        let Ok(dir) = paths::local_dir(self.0) else { return };
        let _in_hand = update::InHand::take();
        let (server, running) = (settings::load(self.0).server_url, back_desk::Desk::running(self));
        f(&install::HubHere { server_url: &server, version: &running, dir }, &install::TillHere::for_way_back(self.0, version, back_to));
    }
    fn turn_in_hand(&self) -> bool {
        update::TURN_IN_HAND.load(std::sync::atomic::Ordering::SeqCst)
    }
    fn set_window(&self, open: bool) -> bool {
        presence::set_window(open)
    }
    fn reload_page(&self) {
        web::reload(self.0);
    }
    fn changed(&self) {
        let _ = self.0.emit_to("main", "shell:way-back", ());
    }
    fn settle_kept(&self) {
        if page_is_up() && !update::load_state(self.0).on_trial(&back_desk::Desk::running(self)) {
            settle_kept(self.0);
        }
    }
    fn note(&self, bad: bool, msg: &str) {
        let logger = &self.0.state::<AppState>().inner().logger;
        if bad {
            logger.warn(&format!("update: {msg}"));
        } else {
            logger.info(&format!("update: {msg}"));
        }
    }
}

/// The hub answered a word that a way back said itself.
pub(crate) fn heard_word(app: &AppHandle, said: &update::TurnWord, ack: &update::WordAck) {
    back_desk::heard_word(&Here(app), said, ack);
}

/// What the shell's page shows of a way back (FR-20.128).
#[tauri::command]
fn way_back(app: AppHandle) -> way_back::BackView {
    back_desk::page(&Here(&app), GO_BACK_ASKED.swap(false, std::sync::atomic::Ordering::SeqCst))
}

#[tauri::command]
fn go_back(app: AppHandle, to: String) -> Result<(), String> {
    back_desk::press(&Here(&app), &to)
}

#[tauri::command]
fn go_back_alone(app: AppHandle) -> bool {
    back_desk::press_alone(&Here(&app))
}

#[tauri::command]
fn go_back_call_off(app: AppHandle) -> bool {
    back_desk::call_off(&Here(&app))
}

/// "Close the LGR window": the cloud counts a till as selling while it is open. `anyway`: the second press. ⚠ It
/// waits for the person's answer in that window, so never on the main thread.
#[tauri::command]
async fn go_back_close_window(app: AppHandle, anyway: bool) -> Result<(), String> {
    let log = app.clone();
    let close = move || {
        back_desk::close_window(&Here(&app), &web::TillWindow(&app), anyway);
        Ok(())
    };
    off_the_runtime("go_back_close_window", close, move |m| log.state::<AppState>().logger.error(m)).await
}

/// B57: this start's page came up, so the running version's check is under way or done.
pub(crate) fn page_is_up() -> bool {
    UI_UP.load(std::sync::atomic::Ordering::SeqCst)
}

/// B57: the running version, while it is on trial with no verdict.
pub(crate) fn on_trial_undecided(app: &AppHandle) -> Option<check::UpdateTrial> {
    static STARTED: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    let started = *STARTED.get_or_init(update::now_unix);
    let running = app.package_info().version.to_string();
    if !stored_registered() || !update::load_state(app).on_trial(&running) {
        return None;
    }
    let turn = update::change_turn(app, |t| t.turn_of(&running));
    check::change(app, |c| c.trial_word(&running, turn.as_deref(), started)).0
}

fn check_to_say(app: &AppHandle) -> Option<check::UpdateCheck> {
    let waits_for = update::change_turn(app, |t| t.before_started());
    check::change(app, |c| c.to_say(waits_for.as_deref())).0
}

/// B57: what the server says to the shell itself, and along the till's window's path. `within` is each
/// request's own deadline.
fn look_at_page(app: &AppHandle, server_url: &str, whole: bool, within: std::time::Duration) -> check::PageLook {
    let get = |c: &reqwest::blocking::Client, url: String, cookie: Option<&str>| {
        let mut req = c.get(url);
        if let Some(cookie) = cookie {
            req = req.header("Cookie", cookie);
        }
        req.send().ok().filter(|r| r.status().is_success())
    };
    let build_of = |r: &reqwest::blocking::Response| r.headers().get("x-lgr-build").and_then(|v| v.to_str().ok()).map(str::to_string);
    let base = server_url.trim_end_matches('/');
    let Ok(client) = trust::client_for(server_url, within) else { return check::PageLook::default() };
    // ⚠ A success only: a master's ingress answers 502 for an API that is away.
    let direct = get(&client, format!("{base}/api/health"), None);
    let mut look = check::PageLook { direct: direct.is_some(), build: direct.as_ref().and_then(build_of), ..Default::default() };
    if !whole {
        return look;
    }
    look.window = web::window_look(app);
    let (client, base, cookie) = match proxy_route(app, server_url, "/") {
        Ok(None) => (client, base.to_string(), None),
        Ok(Some((origin, _))) => {
            let cookie = app.state::<AppState>().proxy.lock().ok().and_then(|p| p.as_ref().map(proxy::Running::launch_cookie));
            let Ok(client) = reqwest::blocking::Client::builder().no_proxy().timeout(within).build() else { return look };
            (client, origin, cookie)
        }
        Err(_) => return look,
    };
    let page = get(&client, format!("{base}/"), cookie.as_deref()).filter(|r| {
        r.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|t| t.starts_with("text/html"))
    });
    look.build = look.build.or_else(|| page.as_ref().and_then(build_of));
    look.through = page.is_some() && get(&client, format!("{base}/api/health"), cookie.as_deref()).is_some();
    look
}

fn this_moment() -> check::Moment {
    check::Moment { at: update::now_unix(), uptime: install::procs::uptime() }
}

/// B57: right before the installer of `to` starts, what is true under this version. ⚠ Bounded, and never
/// in the way of the install: what it could not see, the check after it cannot make.
pub(crate) fn keep_snapshot(app: &AppHandle, turn: Option<&str>, to: &str) {
    let (said, heard) = std::sync::mpsc::channel();
    let looker = app.clone();
    std::thread::spawn(move || {
        let server = settings::load(&looker).server_url;
        let _ = said.send(look_at_page(&looker, &server, true, std::time::Duration::from_secs(3)));
    });
    let page = heard.recv_timeout(std::time::Duration::from_secs(5)).unwrap_or_default();
    let st = app.state::<AppState>();
    let devices = st.bridge.looks(&bridge::visible_ports()).unwrap_or_default();
    let snapshot = check::Snapshot {
        from: app.package_info().version.to_string(),
        to: to.to_string(),
        turn: turn.map(str::to_string),
        taken: this_moment(),
        server_build: page.build,
        page: page.through,
        window: page.window == check::Window::Loaded,
        devices: devices
            .into_iter()
            .map(|(d, answered_secs_ago)| check::DeviceBefore { id: d.id, registered: d.registered, port_shown: d.port_shown, answered_secs_ago })
            .collect(),
    };
    st.logger.info(&format!("update: before {to}: {snapshot:?}"));
    if let (_, Err(e)) = check::change(app, |c| c.snapshot = Some(snapshot)) {
        st.logger.warn(&format!("update: {e}; {to}'s checks cannot be held against this version"));
    }
}

/// B57 (#1288): the check after an update, from the moment the running version reached its page, if it
/// is on trial. It looks every 3 seconds in its window and every 15 after it, until the version is
/// proven or a check failed; a verdict `held` or `printer_owed` is looked at for as long as it stands.
fn start_update_check(app: &AppHandle) {
    let handle = app.clone();
    std::thread::spawn(move || {
        use std::sync::atomic::Ordering::SeqCst;
        let st = handle.state::<AppState>();
        while !UI_UP.load(SeqCst) {
            if st.stop.load(SeqCst) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
        let running = handle.package_info().version.to_string();
        let state = update::load_state(&handle);
        if !stored_registered() || !state.on_trial(&running) {
            // Proven, or gone back to: no trial here. The verdict it may owe the hub stays.
            let _ = check::change(&handle, |c| c.over());
            return;
        }
        let from = state.last_known_good;
        let turn = update::change_turn(&handle, |t| t.turn_of(&running));
        let (trial, saved) = check::change(&handle, |c| c.begin(&running, &from, turn.as_deref(), this_moment()).clone());
        if let Err(e) = saved {
            st.logger.warn(&format!("update: {e}"));
        }
        st.logger.info(&format!(
            "update: {running} is on trial until its check: {}",
            if trial.before.is_some() { "held against what the version before kept" } else { "the version before kept nothing to hold it against" }
        ));
        // A verdict taken before this start, whose effect may have been cut off.
        if let Some(o) = trial.outcome.filter(|o| matches!(o, check::Outcome::Proven | check::Outcome::Back)) {
            verdict_taken(&handle, o, false);
            return;
        }
        let clock = std::time::Instant::now();
        let mut watch = check::Watch::default();
        // ⚠ RESTARTING is waited out, never the check's end: an installer that did not start leaves this process here.
        while !st.stop.load(SeqCst) {
            if RESTARTING.load(SeqCst) {
                std::thread::sleep(std::time::Duration::from_secs(1));
                continue;
            }
            let devices = st.bridge.looks(&bridge::visible_ports()).map(|d| d.into_iter().map(|(l, _)| l).collect::<Vec<_>>());
            let latched = check::change(&handle, |c| c.trial.as_ref().is_some_and(|t| t.page)).0;
            let joined = devices.as_ref().is_some_and(|d| d.iter().all(|d| d.registered));
            let page = if latched && joined {
                check::PageLook { direct: true, ..Default::default() }
            } else {
                look_at_page(&handle, &settings::load(&handle).server_url, !latched, std::time::Duration::from_secs(5))
            };
            let looks = check::Looks { page, devices, unread: st.bridge.unread() };
            let turn = update::change_turn(&handle, |t| t.turn_of(&running));
            let mono = clock.elapsed().as_secs() as i64;
            let ((judged, new), _) = check::change(&handle, |c| {
                let Some(t) = c.trial.as_mut() else { return (None, None) };
                let judged = check::judge(t, &mut watch, &looks, this_moment(), mono);
                let new = c.take(&judged, turn.as_deref(), check::new_id(), update::now_iso());
                (Some(judged), new)
            });
            if let (Some(judged), Some(outcome)) = (judged, new) {
                st.logger.info(&format!("update: the check of {running}: {outcome:?}: {judged:?}"));
                let printer = !judged.devices.is_empty() && judged.devices.iter().all(|d| d.printer.result == check::Said::Passed);
                verdict_taken(&handle, outcome, printer);
                if matches!(outcome, check::Outcome::Proven | check::Outcome::Back) {
                    return;
                }
            }
            let every = if mono < check::WINDOW_SECS { 3 } else { 15 };
            for _ in 0..every {
                if st.stop.load(SeqCst) {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_secs(1));
            }
        }
    });
}

/// What a verdict does here. ⚠ Said again after a restart that cut it off, so each step stands twice.
fn verdict_taken(app: &AppHandle, outcome: check::Outcome, printer: bool) {
    let running = app.package_info().version.to_string();
    let logger = &app.state::<AppState>().logger;
    match outcome {
        check::Outcome::Proven => {
            // The turn's verdict first: cut off here, the next start is on trial still and comes again.
            update::change_turn(app, |t| t.proven(&running, printer));
            update::change_state(app, |s| s.mark_started(&running));
            let _ = check::change(app, |c| c.over());
            settle_kept(app);
        }
        check::Outcome::Back => {
            let back_to = update::load_state(app).last_known_good;
            if update::change_turn(app, |t| t.check_failed(&running, &back_to)) {
                logger.warn(&format!("update: a check of {running} failed; the till goes back to {back_to} when it is free, on the hub's yes"));
            } else {
                // No turn to go back under: one is asked for once the hub has the verdict (`asked_back_tick`),
                // and a person is told, on the Desktops page by `updateCheck` and here.
                logger.error(&format!("update: a check of {running} failed, and no turn is kept to go back to {back_to} under: one is asked for"));
                show_main(app, Some("overview"));
            }
        }
        // X's installer stays, and the hub gives the turn back as it stores the verdict.
        check::Outcome::PrinterOwed | check::Outcome::Held => {}
    }
    let _ = app.emit_to("main", "shell:update-check", ());
    update::say_now();
}

/// B56 (#1287): the turn's reporter. It watches the till and reports again when what the hub knows of it is no
/// longer so (`told.rs`: its window, row 40; a fetched version that waits, #1740; until when it is in use, #1526),
/// and says a kept word (`started`, the verdict, the turn given back) at once and then every 15 seconds until the
/// hub acknowledges it. ⚠ A change goes on a thread of its own: a hub that hangs holds no word and no look at the window.
fn start_turn_reporter(app: &AppHandle) {
    let handle = app.clone();
    let stop = app.state::<AppState>().stop.clone();
    std::thread::spawn(move || {
        let mut said: Option<std::time::Instant> = None;
        let mut check_said: Option<std::time::Instant> = None;
        let mut back_said: Option<std::time::Instant> = None;
        while !stop.load(std::sync::atomic::Ordering::SeqCst) {
            let open = handle.get_webview_window(web::WEB_LABEL).is_some();
            back_desk::window_is(&Here(&handle), open);
            // ⚠ Not once the app is told to stop: a quit keeps "closed" itself.
            if !stop.load(std::sync::atomic::Ordering::SeqCst) {
                keep_window(&handle, open);
            }
            let kept = update::change_turn(&handle, |t| t.held.is_some());
            let now = update::take_say_now();
            // ⚠ Not while the turn is in hand (a question, the notice, `installing`): a `confirmed`
            // kept a moment ago is not given back before its `installing` is said.
            let in_hand = update::TURN_IN_HAND.load(std::sync::atomic::Ordering::SeqCst);
            let due = kept && !in_hand && (now || update::say_due(said.map(|t| t.elapsed().as_secs())));
            // Section 6: the word decided, or looked for again (nothing until it is known).
            let word = due && matches!(back_desk::decide(&Here(&handle)), update::Next::Say(_));
            if due {
                said = Some(std::time::Instant::now());
            }
            // B57: the verdict of the check, at once and then until the hub has it.
            let owed = check::change(&handle, |c| c.due(check_said.filter(|_| !now).map(|t| t.elapsed().as_secs()))).0;
            let check_due = owed && check_to_say(&handle).is_some();
            // Row 92: the answer to an administrator's ask, the same way.
            let back_due = back_desk::answer_due(&Here(&handle), now, back_said.map(|t: std::time::Instant| t.elapsed().as_secs()));
            if back_due {
                back_said = Some(std::time::Instant::now());
            }
            if !stored_registered() {
                // Nothing to report to.
            } else if word || check_due || back_due {
                if check_due {
                    check_said = Some(std::time::Instant::now());
                }
                report_to_hub(&handle, Because::OfTheTurn);
            } else if changed_since_told(&handle, in_hand) {
                if let Some(out) = told::HERE.take() {
                    let reporter = handle.clone();
                    std::thread::spawn(move || {
                        let _out = out;
                        report_to_hub(&reporter, Because::Changed);
                    });
                }
            }
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
    });
}

/// Why a report is made, for the till's log.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Because {
    /// The presence socket has just authenticated.
    Connected,
    /// What the hub knows of the till is no longer so (`changed_since_told`).
    Changed,
    /// A word of the turn, a check's verdict or an answer to an administrator is due.
    OfTheTurn,
}

/// The one way this till reports itself once it runs (#1740), whoever asks: all that is owed goes with each. ⚠ It
/// waits for the hub: never on a thread that anything else needs.
fn report_to_hub(app: &AppHandle, because: Because) {
    let url = settings::load(app).server_url;
    let version = app.package_info().version.to_string();
    // FR-14.21 — the ports this machine can see, so an admin picks "COM4" from a
    // list on the Desktops page instead of typing it from memory.
    let ports = bridge::visible_ports();
    // lgr#999 — what an update owes the hub (a rollback, a crash loop, an install
    // without a way back) rides along until the hub says it has it.
    let recovery = update::load_state(app).report;
    let logger = &app.state::<AppState>().logger;
    if because == Because::Connected {
        told::HERE.connects();
    }
    // B56: the report's number, the window, the word of the turn and the wait.
    let (mut extras, n) = told::HERE.compose(told::now, || report_extras(app));
    let answer = send_report(app, &url, &version, &ports, recovery.as_ref(), &mut extras);
    told::HERE.ends(n, answer.is_ok(), told::now());
    let reported = match answer {
        Ok(reported) => reported,
        Err(e) => {
            let what = if because == Because::OfTheTurn { "the turn's report" } else { "self report" };
            return logger.warn(&format!("presence: {what} failed: {e}; it is sent again"));
        }
    };
    back_desk::heard(&Here(app), &extras, &reported);
    match reported.start_path {
        None if because == Because::Connected => logger.info("presence: self reported"),
        None if because == Because::Changed => logger.info(&format!("presence: reported what changed: {}", told::Said::of(&extras, 0).in_words())),
        None => {}
        // #328: an admin's assignment since the last report. Open LGR lands
        // there from now on; a window already open is left where its user is.
        Some(path) => logger.info(&format!(
            "presence: self reported; the start path is now {}",
            if path.is_empty() { "/ (none assigned)" } else { path.as_str() }
        )),
    }
    if let Some(sent) = recovery {
        if reported.recovery_received {
            update::change_state(app, |s| s.report_delivered(&sent));
            logger.info(&format!("presence: the hub has the update report ({:?} {})", sent.kind, sent.version));
        } else {
            logger.warn("presence: the hub did not take the update report; it is sent again with the next report");
        }
    }
}

/// A report to the hub. #1671: one refused for a word the hub does not know goes again at once, without that word.
fn send_report(
    app: &AppHandle,
    url: &str,
    version: &str,
    ports: &[String],
    recovery: Option<&update::RecoveryReport>,
    extras: &mut update::ReportExtras,
) -> Result<enroll::SelfReported, enroll::EnrollError> {
    let answer = enroll::report_self_with(url, version, ports, recovery, extras);
    if !answer.as_ref().is_err_and(|e| back_desk::refused(&Here(app), extras, &e.0)) {
        return answer;
    }
    extras.turn = None;
    enroll::report_self_with(url, version, ports, recovery, extras)
}

/// Install a version the hub offered, if now is a safe moment (FR-14.28).
///
/// ⚠ `deferred` is a promise, and the shell keeps it (lgr#976): the press becomes an
/// `InstallRequest` that the background loop carries out once the till is free, with automatic
/// updates on or off.
///
/// ⚠ B56: off the main thread. The turn holds this call for the notice's 10 seconds, and *Not now*
/// (`update_not_now`) and the notice's window both need the main thread meanwhile.
///
/// ⚠ #1470: and on a BLOCKING thread (`off_the_runtime`), never in the async task itself. B56 made
/// it `#[tauri::command(async)]`, which runs a plain `fn`'s body inside the task Tauri spawns on its
/// runtime, a tokio worker; on the way to the installer `install::install` waits for the updater
/// plugin with `block_on` (`install::wait_for`), which panics there ("Cannot start a runtime from
/// within a runtime"). 0.1.18's Install button installed nothing, and every later press answered
/// `install_in_progress`. A command that blocks runs in `spawn_blocking`, as `open_lgr` does.
#[tauri::command]
async fn install_update(app: AppHandle, version: String) -> Result<String, String> {
    let log = app.clone();
    off_the_runtime(
        "install_update",
        move || install_update_blocking(&app, &version),
        move |m| log.state::<AppState>().logger.error(m),
    )
    .await
}

/// #1470: what a command answers when its body stopped on a fault (a panic): `shell_fault: <command>`.
/// The Overview says it in words (`shell.overview.updateFault`); the till's log has the panic.
const SHELL_FAULT: &str = "shell_fault";

/// #1470: `body` on the async runtime's blocking pool, where it may block and `block_on`, and its
/// answer. A panic in it is said at ERROR through `said` (the till's log) with the command's name and
/// the panic's message, and answered `shell_fault: <what>`: never a promise left unsettled, never the
/// runtime's "task N panicked" on the screen.
async fn off_the_runtime<T: Send + 'static>(
    what: &'static str,
    body: impl FnOnce() -> Result<T, String> + Send + 'static,
    said: impl FnOnce(&str) + Send,
) -> Result<T, String> {
    match tauri::async_runtime::spawn_blocking(body).await {
        Ok(answer) => answer,
        Err(e) => {
            let why = match e {
                tauri::Error::JoinError(j) if j.is_panic() => format!("a panic: {}", update::panic_words(j.into_panic().as_ref())),
                other => other.to_string(),
            };
            said(&format!("{what}: stopped on a fault inside the shell, {why}"));
            Err(format!("{SHELL_FAULT}: {what}"))
        }
    }
}

fn install_update_blocking(app: &AppHandle, version: &str) -> Result<String, String> {
    if start_install::GATE.is_shut() {
        return Err(update::INSTALL_IN_PROGRESS.into());
    }
    if back_desk::waits(&Here(app)) {
        return Err("way_back_asked".into());
    }
    let running = app.package_info().version.to_string();
    let state = app.state::<AppState>();
    // FR-14.28 — the bridge is what knows whether the till is in use: a command in flight, or one
    // within `BUSY_WINDOW_SECS`. See `BridgeState::till_state` for why it never reports
    // `MidReceipt`. ⚠ And whether one is in flight, which even the force-through never overrides
    // (lgr#1000).
    let till = state.bridge.till_state();
    let in_flight = state.bridge.is_busy();
    let origin = update::Origin::Button;
    let p = origin.log_prefix();

    match update::try_install(app, &running, version, till, in_flight, &state.pending, origin) {
        Ok(update::UpdateAction::Install) => Ok("installing".into()),
        // B56: waits for its turn: neither a deferral nor a failure, and the shell keeps asking.
        Ok(update::UpdateAction::Wait) => Ok("waits_for_turn".into()),
        Ok(update::UpdateAction::WaitForStart) => Ok("waits_for_start".into()),
        Ok(update::UpdateAction::Defer) => {
            // ⚠ In the log as well as on the screen: whoever reads a till's log afterwards has to see
            // that Install was pressed and put off (lgr#976).
            state.logger.info(&format!(
                "{p}: Install pressed for {version}: deferred, the till is in use ({}/{}); it installs once the till is free",
                state.pending.deferrals.count(),
                update::MAX_DEFERRALS
            ));
            Ok("deferred".into())
        }
        Err(e) => {
            state.logger.warn(&format!("{p}: Install pressed for {version}: not installed: {e}"));
            Err(e)
        }
    }
}

/// FR-14.28 — the background half of the updater, governed by the `autoUpdate` setting.
///
/// ⚠ One thread for the life of the process, started whatever the setting says, and the setting
/// re-read on every tick (`update::auto_check_due`). Starting it only when the switch was on at
/// launch would make turning it ON need a restart, and turning it OFF would not stop a loop that
/// was already running.
///
/// ⚠ It goes through exactly the path the Install button does — `try_install`, with the till
/// state and the shared `Pending` — so automatic installs carry every rule in `update.rs`: no
/// downgrade, never mid-receipt, never self-installing a per-machine install.
///
/// ⚠ It also KEEPS THE PROMISES (lgr#976). A deferral, the button's or its own, leaves an
/// `InstallRequest`, and every tick acts on it before anything else, automatic updates on or off:
/// at once when the till is free, every `RETRY_AFTER_DEFER_SECS` while it is in use, so the
/// deferral limit still forces a till that is never free.
fn start_auto_update(app: &AppHandle) {
    let handle = app.clone();
    let stop = app.state::<AppState>().stop.clone();
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let mut last: Option<std::time::Instant> = None;
        let mut logged_enabled: Option<bool> = None;
        restore_promise(&handle);
        let logger = handle.clone();
        let tick = |step: &TickStep| {
            step.set("the setting");
            let enabled = settings::load(&handle).auto_update;
            if logged_enabled != Some(enabled) {
                logged_enabled = Some(enabled);
                handle
                    .state::<AppState>()
                    .logger
                    .info(&format!("auto-update: {}", if enabled { "on" } else { "off" }));
            }
            // ⚠ An unregistered desktop has no token to fetch the manifest with; asking anyway
            // would log a refusal every four hours on a machine that is simply not set up yet.
            // B56: the hub's `desktop:update` (#1416 mend 2, `by`): a waiting promise asks at once,
            // and an admin's request also checks now and installs what it finds, automatic updates on
            // or off (ruling 6). ⚠ Before `keep_promise`: an admin's request makes a promise the
            // person's, which automatic updates switched off do not withdraw.
            step.set("the hub's request");
            let asked = update::take_check_now();
            if let Some(by) = asked {
                handle.state::<AppState>().pending.ask_now(by);
            }
            if stored_registered() {
                step.set("the way back");
                // A till that is asked to go back takes no other version meanwhile.
                if !back_desk::tick(&Here(&handle), asked.is_some()) {
                    return;
                }
                step.set("the promise");
                keep_promise(&handle, enabled, started.elapsed().as_secs());
                step.set("the fetch ahead");
                fetch_ahead(&handle, started.elapsed().as_secs());
                step.set("the check");
                let due = update::checks_now(asked)
                    || update::auto_check_due(enabled, started.elapsed().as_secs(), last.map(|t| t.elapsed().as_secs()));
                // ⚠ Not while a promise is open: it owns the retries, and a check of the same offer would
                // spend a second attempt of the same deferral limit.
                if due && handle.state::<AppState>().pending.request().is_none() {
                    last = Some(std::time::Instant::now());
                    match update::on_check(asked, enabled) {
                        Some(origin) => auto_update_once(&handle, origin),
                        // Automatic updates off and no admin's request: the check only, nothing installed.
                        None => {
                            if let Err(e) = run_update_check(&handle) {
                                handle.state::<AppState>().logger.warn(&format!("update check: {e}"));
                            }
                        }
                    }
                }
            }
        };
        // Short ticks so Quit is not held up and a changed setting is seen within seconds; and
        // B56's `desktop:update` within one of them (put back for the loop's top to take).
        let wait = || {
            for _ in 0..15 {
                if stop.load(std::sync::atomic::Ordering::SeqCst) {
                    break;
                }
                if let Some(by) = update::take_check_now() {
                    update::check_now(by);
                    break;
                }
                if update::take_back_now() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_secs(1));
            }
        };
        let said = |e: &str| logger.state::<AppState>().logger.error(&format!("auto-update: {e}; the next tick runs"));
        tick_loop(&stop, tick, wait, said);
    });
}

/// The step a tick of the update loop is at, for the log of a panic in it.
type TickStep = std::cell::Cell<&'static str>;

/// #1470: the update loop, `tick` then `wait` until `stop`, each tick under `catch_unwind`. ⚠ A panic
/// in a tick (the way back, the promise, the check, an install) is said through `said` with the step
/// it was at, and the loop goes on to its next tick: it never ends automatic updates, the kept
/// promises or the way back until the shell restarts.
fn tick_loop(
    stop: &std::sync::atomic::AtomicBool,
    mut tick: impl FnMut(&TickStep),
    mut wait: impl FnMut(),
    said: impl Fn(&str),
) {
    while !stop.load(std::sync::atomic::Ordering::SeqCst) {
        let step = TickStep::new("the tick's start");
        if let Err(panic) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| tick(&step))) {
            said(&format!("a panic at {}: {}", step.get(), update::panic_words(panic.as_ref())));
        }
        wait();
    }
}

/// lgr#976 — a promise the previous run saved is this run's to keep, or to close.
fn restore_promise(app: &AppHandle) {
    let st = app.state::<AppState>();
    let file = match update::request_file(app) {
        Ok(f) => f,
        Err(e) => {
            // Promises then live in memory only: kept for this run, lost to a restart.
            st.logger.warn(&format!("update: no place to keep a deferred install over a restart: {e}"));
            return;
        }
    };
    let Some(req) = st.pending.attach(file) else { return };
    let running = app.package_info().version.to_string();
    let (p, v, now) = (req.origin.log_prefix(), req.version.clone(), update::now_unix());
    let age_min = (now - req.requested_at).max(0) / 60;
    match update::reconcile_at_start(req, &running, now) {
        Ok(kept) => {
            let kept = update::change_turn(app, |t| start_install::asks_again(kept, t));
            let again = if kept.last_error.is_some() { " (its last attempt failed)" } else { "" };
            st.pending.set(Some(kept));
            st.logger.info(&format!(
                "{p}: {v} still waits to install{again}, as it was promised {age_min} min ago before this start"
            ));
        }
        Err("installed") => {
            st.pending.set(None);
            st.logger.info(&format!("{p}: {v} is installed, as it was promised {age_min} min ago"));
        }
        Err(reason) => {
            st.pending.withdraw(&v, reason, now);
            st.logger.warn(&format!("{p}: {v} no longer waits to install: {reason}"));
        }
    }
}

/// FR-20.131: a version that waits for a free till is fetched while the till works, once, so that its next
/// start finds it. ⚠ On the loop's own thread, never under a button: a download takes minutes.
fn fetch_ahead(app: &AppHandle, secs_since_start: u64) {
    static LAST: Mutex<Option<start_install::Fetches>> = Mutex::new(None);
    if secs_since_start < update::START_COOLDOWN_SECS || !install::can_install_at_start() {
        return;
    }
    let (Some(req), Some(tail), Ok(dir)) = (app.state::<AppState>().pending.request(), install::rollback_tail(), paths::local_dir(app)) else { return };
    let now = update::now_unix();
    let running = app.package_info().version.to_string();
    let whole = start_install::kept_whole(&rollback::Kept::new(dir, tail), &req.version, &running).is_ok();
    let last = || LAST.lock().unwrap_or_else(|p| p.into_inner());
    let before = last().clone();
    if !start_install::fetches(&req.version, &running, whole, &update::load_state(app), before.as_ref(), now) {
        return;
    }
    let st = app.state::<AppState>();
    // ⚠ One at a time with a pressed Install: both write the file their proof is made on.
    let fetched = st.pending.while_installing(|| {
        // ⚠ Counted before it begins: a fault in it, or a file gone again, waits as a failure does.
        let this = start_install::Fetches::and(before.as_ref(), &req.version, now);
        let wait = this.wait();
        *last() = Some(this);
        (install::fetch_ahead(app, &settings::load(app).server_url, &req.version, req.origin.log_prefix()), wait)
    });
    match fetched {
        Some((Ok(true), _)) => {
            st.pending.fetch_said(&req.version, None);
            st.logger.info(&format!("update: {} is fetched and kept: it installs when the till is free, or at the next start", req.version));
        }
        Some((Err(e), wait)) => {
            // A second damaged one is a person's to know of: on the Overview, until one is sound.
            if e.starts_with(update::INSTALLER_DAMAGED) {
                st.pending.fetch_said(&req.version, Some(&e));
            }
            st.logger.warn(&format!("update: {} is not fetched and kept: {e}; tried again in {wait} s", req.version));
        }
        Some((Ok(false), _)) | None => {}
    }
}

/// lgr#976 — one tick of the promise: wait, try, or withdraw it.
fn keep_promise(app: &AppHandle, auto_enabled: bool, secs_since_start: u64) {
    let st = app.state::<AppState>();
    let Some(req) = st.pending.request() else { return };
    let now = update::now_unix();
    let till = st.bridge.till_state();
    let in_flight = st.bridge.is_busy();
    let (p, v) = (req.origin.log_prefix(), req.version.as_str());
    let turn_kept = update::change_turn(app, |t| t.held.is_some());
    match update::request_step(&req, now, secs_since_start, till, in_flight, auto_enabled, turn_kept) {
        update::RequestStep::Wait => {}
        update::RequestStep::Withdraw(reason) => {
            st.pending.withdraw(v, reason, now);
            st.logger.warn(&format!("{p}: {v} no longer waits to install: {reason}"));
        }
        update::RequestStep::Attempt => {
            // ⚠ Logged BEFORE the attempt: a successful install on Windows never returns to say so.
            let since_min = (now - req.requested_at).max(0) / 60;
            let why = match till {
                update::TillState::Idle => "the till is free: installing".to_string(),
                _ => format!(
                    "the till is still in use: trying again ({}/{})",
                    st.pending.deferrals.count(),
                    update::MAX_DEFERRALS
                ),
            };
            st.logger.info(&format!("{p}: {v} was deferred {since_min} min ago; {why}"));
            let running = app.package_info().version.to_string();
            match update::try_install(app, &running, v, till, in_flight, &st.pending, req.origin) {
                Ok(update::UpdateAction::Defer) => st.logger.info(&format!(
                    "{p}: {v} deferred again, the till is in use ({}/{})",
                    st.pending.deferrals.count(),
                    update::MAX_DEFERRALS
                )),
                Ok(update::UpdateAction::Install) => st.logger.info(&format!("{p}: installing {v}")),
                // B56: logged by `try_install`; the promise says when to ask again.
                Ok(update::UpdateAction::Wait | update::UpdateAction::WaitForStart) => {}
                // The other path is installing it right now; the promise is untouched.
                Err(e) if e == update::INSTALL_IN_PROGRESS => {}
                Err(e) => {
                    let next = if st.pending.request().is_some() { "it tries again" } else { "no longer waits to install" };
                    st.logger.warn(&format!("{p}: {v} not installed: {e}; {next}"));
                }
            }
        }
    }
}

/// One automatic check, and the install attempt if it found something. A deferral leaves a
/// promise, which `keep_promise` carries out from the next tick. `origin`: `Auto` for the loop's own
/// check, `Button` for an admin's `desktop:update` (B56, ruling 6: a press of Install, made from the
/// Desktops page).
fn auto_update_once(app: &AppHandle, origin: update::Origin) {
    let p = origin.log_prefix();
    let st = app.state::<AppState>();
    let check = match run_update_check(app) {
        Ok(c) => c,
        Err(e) => {
            // ⚠ A failed check is not a failed app — a till offline for the afternoon still sells.
            st.logger.warn(&format!("{p}: check failed: {e}"));
            return;
        }
    };
    let Some(version) = check.available else { return };
    if check.managed {
        // Already logged by the check (`kind=per_machine`). Whoever manages the machine installs it.
        return;
    }

    let running = app.package_info().version.to_string();
    let (till, in_flight) = (st.bridge.till_state(), st.bridge.is_busy());
    match update::try_install(app, &running, &version, till, in_flight, &st.pending, origin) {
        Ok(update::UpdateAction::Defer) => {
            st.logger.info(&format!(
                "{p}: {version} deferred, the till is in use ({}/{}); it installs once the till is free",
                st.pending.deferrals.count(),
                update::MAX_DEFERRALS
            ));
        }
        Ok(update::UpdateAction::Install) => {
            st.logger.info(&format!("{p}: installing {version}"));
        }
        // B56: waits for its turn; logged by `try_install`.
        Ok(update::UpdateAction::Wait | update::UpdateAction::WaitForStart) => {}
        Err(e) if e == update::INSTALL_IN_PROGRESS => {}
        Err(e) => {
            st.logger.warn(&format!("{p}: {version} not installed: {e}"));
        }
    }
}

/// Put the paired master's pin (`settings.master`) into `trust.rs`'s registry (FR-20.31).
///
/// ⚠ Checked, not trusted: a pin whose certificate is not the one its fingerprint names, or one on a
/// name a pin may not apply to, is refused and said so. That desktop then cannot reach its master
/// until it is paired again, which is the failure to want: it trusts nothing it was not paired with.
fn restore_master_pin(app: &AppHandle) {
    let Some(m) = settings::load(app).master else { return };
    let logger = &app.state::<AppState>().logger;
    if pin_master(&m) {
        logger.info(&format!("trusting {} by its pinned CA {}", m.origin, m.fingerprint));
    } else {
        logger.error(&format!("the pin for {} in the settings proves nothing: pair this desktop again", m.origin));
    }
}

/// The paired master's pin from its setting, checked as `restore_master_pin` describes. `false` when
/// the setting proves nothing. Also what lgr#999's start guard trusts the master by, before there
/// is an app.
fn pin_master(m: &settings::MasterSetting) -> bool {
    trust::MasterPin::new(&m.ca_pem, &m.fingerprint)
        .and_then(|pin| match (&m.next_ca_pem, &m.next_fingerprint) {
            (Some(pem), Some(fp)) => pin.with_next(pem, fp),
            _ => Ok(pin),
        })
        .map(|pin| trust::set_pin(&m.origin, Some(pin)))
        .unwrap_or(false)
}

/// FR-20.30 — follow the LAN CA rotations a paired master announces: shortly after the start, then
/// hourly. A week's notice gives every till that is switched on in it 168 chances.
fn follow_ca_rotations(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(30));
        loop {
            follow_ca_rotation(&app);
            std::thread::sleep(std::time::Duration::from_secs(3600));
        }
    });
}

/// Ask the paired master about its CA, through the pinned TLS, and do what `trust::follow` decides:
/// learn an announced next CA (trusted beside the current one), or, once the switch took effect,
/// keep only the new one. The settings, the pin in force and the window's proxy all follow.
fn follow_ca_rotation(app: &AppHandle) {
    let cfg = settings::load(app);
    let Some(master) = cfg.master.clone() else { return };
    let Some(pin) = trust::pin_for(&cfg.server_url) else { return };
    let logger = &app.state::<AppState>().logger;
    let said = match trust::ca_announcement(&cfg.server_url) {
        Ok(s) => s,
        // Quiet: an unreachable master is presence's to report, and one from before P1-4 has no
        // `/__lgr/ca.json` to answer with (a desktop is often updated before its master).
        Err(_) => return,
    };
    let mut current = pin;
    // A promotion and the next announcement can arrive in one answer: follow until nothing changes.
    for _ in 0..2 {
        let next = match trust::follow(&current, &said) {
            trust::Follow::Nothing => break,
            trust::Follow::Unknown => {
                logger.warn("ca rotation: the master names a CA this desktop knows nothing of; nothing changed");
                break;
            }
            trust::Follow::Learn(pin, switch_at) => {
                logger.info(&format!(
                    "ca rotation: {} announced its next CA {}; trusted beside the current one{}",
                    master.origin,
                    pin.next.as_ref().map(|(_, fp)| fp.as_str()).unwrap_or("?"),
                    switch_at.map(|t| format!(", the switch is due at {t}")).unwrap_or_default(),
                ));
                let mut next_cfg = settings::load(app);
                if let Some(m) = next_cfg.master.as_mut() {
                    m.next_ca_pem = pin.next.as_ref().map(|(pem, _)| pem.clone());
                    m.next_fingerprint = pin.next.as_ref().map(|(_, fp)| fp.clone());
                    m.next_switch_at = switch_at;
                }
                let _ = settings::save(app, &next_cfg);
                pin
            }
            trust::Follow::Promote(pin) => {
                logger.warn(&format!("ca rotation: {} moved to its new CA {}; the old one is trusted no more", master.origin, pin.fingerprint));
                let mut next_cfg = settings::load(app);
                if let Some(m) = next_cfg.master.as_mut() {
                    m.ca_pem = pin.ca_pem.clone();
                    m.fingerprint = pin.fingerprint.clone();
                    m.next_ca_pem = None;
                    m.next_fingerprint = None;
                    m.next_switch_at = None;
                }
                let _ = settings::save(app, &next_cfg);
                pin
            }
        };
        trust::set_pin(&cfg.server_url, Some(next.clone()));
        if let (Ok(Some(tls)), Ok(slot)) = (trust::pinned_tls(&cfg.server_url), app.state::<AppState>().proxy.lock()) {
            if let Some(running) = slot.as_ref() {
                running.retrust(Arc::new(tls));
            }
        }
        current = next;
    }
}

/// The pin a status reports: the six words a person can compare with the master's Desktops page.
fn status_pin(server_url: &str, master: Option<&settings::MasterSetting>) -> Option<status::ServerPin> {
    let fingerprint = match master {
        // Without an app, the settings are all there is; checked the way `restore_master_pin` checks.
        Some(m) => trust::MasterPin::new(&m.ca_pem, &m.fingerprint).ok().map(|p| p.fingerprint)?,
        // With one, what is in force.
        None => trust::pin_for(server_url)?.fingerprint,
    };
    Some(status::ServerPin {
        words: trust::fingerprint_words(&fingerprint).unwrap_or_default().into_iter().map(String::from).collect(),
        fingerprint,
    })
}

/// Does this machine hold a live registration — the credential presence and the manifest need?
fn stored_registered() -> bool {
    keystore::secure_dir()
        .map(|d| {
            let s = keystore::load(&d);
            !s.desktop_id.is_empty() && !s.revoked && keystore::key_storage(&d) != keystore::KeyStorage::None
        })
        .unwrap_or(false)
}

/// Replace this desktop's keypair (FR-14.32). C11 implements it.
///
/// ⚠ Refuses rather than pretending. A Settings button that reported success while rotating
/// nothing would leave an operator believing a compromised key had been replaced.
#[tauri::command]
fn rotate_desktop_key(app: AppHandle) -> Result<(), String> {
    let s = settings::load(&app);
    let version = app.package_info().version.to_string();
    enroll::rotate_key(&s.server_url, &version).map_err(|e| e.to_string())
}

/// The LGR Servers on this network (FR-20.28), as their DNS-SD adverts describe them: the
/// onboarding's "on this network" list. ⚠ Unverified: a chosen server is probed and pinned as a
/// typed one is. Off the main thread: it listens for three seconds.
#[tauri::command]
async fn discover_servers() -> Result<Vec<discovery::Found>, String> {
    tauri::async_runtime::spawn_blocking(|| discovery::browse(std::time::Duration::from_secs(3)))
        .await
        .map_err(|e| format!("discovery could not run: {e}"))
}

/// What the server at `server_url` is, before pairing with it (FR-20.28, FR-20.29): a name the OS
/// store vouches for (lgrai.app), a plain LAN server, or an LGR Server whose CA's six words a person
/// compares with its Desktops page. Off the main thread, like `open_lgr`: a master that does not
/// answer takes the probe's whole timeout.
#[tauri::command]
async fn probe_server(server_url: String) -> Result<trust::ServerKind, String> {
    let server = validate::normalize_server_url(&server_url).ok_or("invalid_server_url")?;
    tauri::async_runtime::spawn_blocking(move || trust::probe(&server))
        .await
        .map_err(|e| format!("probe could not run: {e}"))?
}

/// Exchange a registration code for this desktop's identity (FR-14.19), and, for a master, pin the
/// CA its fingerprint names (FR-20.29).
///
/// ⚠ Off the main thread (see `open_lgr`). Pairing with a master is a probe, the exchange and a
/// token, each with its own timeout, and the setup screen must not freeze for all three.
#[tauri::command]
async fn enroll_desktop(app: AppHandle, req: EnrollRequest) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || enroll_desktop_blocking(&app, req))
        .await
        .map_err(|e| format!("enroll could not run: {e}"))?
}

fn enroll_desktop_blocking(app: &AppHandle, req: EnrollRequest) -> Result<(), String> {
    // ⚠ Shape first, network second. A typo in the address or the code must say so immediately
    // rather than after a 20-second timeout against something that was never a server.
    let server = validate::normalize_server_url(&req.server_url).ok_or("invalid_server_url")?;
    // A one-time code (`XXXX-XXXX`), or an enrollment KEY (#328: an ephemeral desktop, FR-14.19).
    if !is_enrollment_code(&req.code) && !enroll::is_enrollment_key(&req.code) {
        return Err("invalid_code".into());
    }

    // FR-20.29 — a master is paired by its CA's fingerprint: the one its link carried, or the one
    // whose six words a person confirmed. `trust::confirm` fetches the CA itself; the page only ever
    // names the fingerprint.
    let pin = match req.fingerprint.as_deref().map(str::trim).filter(|f| !f.is_empty()) {
        None => None,
        Some(fp) => Some(trust::confirm(&server, fp).map_err(|e| {
            app.state::<AppState>().logger.warn(&format!("pairing refused: {e}"));
            e
        })?),
    };
    // The exchange runs under the trust it is pairing with. ⚠ Put back as it was if it fails, so a
    // mistyped code does not leave a till trusting a CA nothing was registered against.
    let previous = trust::pin_for(&server);
    trust::set_pin(&server, pin.clone());

    let version = app.package_info().version.to_string();
    let name = if req.name.trim().is_empty() { settings::hostname() } else { req.name.clone() };

    let stored = enroll::enroll(&server, &req.code, &name, &version).map_err(|e| {
        trust::set_pin(&server, previous.clone());
        app.state::<AppState>().logger.warn(&format!("enroll failed: {e}"));
        e.to_string()
    })?;

    // The address that worked is the one to keep — onboarding may have upgraded or trimmed what
    // was typed, and the stored settings must match what the registration was made against. And so
    // is its trust: the pin, or none for a server the OS store vouches for.
    let mut cfg = settings::load(app);
    let left = cfg.master.take();
    cfg.server_url = server.clone();
    cfg.desktop_name = name;
    cfg.master = pin.as_ref().map(|p| settings::MasterSetting {
        origin: server.clone(),
        ca_pem: p.ca_pem.clone(),
        fingerprint: p.fingerprint.clone(),
        next_ca_pem: None,
        next_fingerprint: None,
        next_switch_at: None,
    });
    let _ = settings::save(app, &cfg);
    // A master this desktop has left is trusted no more.
    if let Some(old) = left.filter(|old| pin.is_none() || old.origin != server) {
        trust::set_pin(&old.origin, None);
    }
    if let Some(p) = &pin {
        app.state::<AppState>()
            .logger
            .info(&format!("paired with {server}: its CA {} is pinned", p.fingerprint));
    }
    // FR-20.32 — a re-point. The window still shows the previous registration and a proxy, if one
    // runs, forwards with the previous pin: both go. The next Open LGR starts over, and clears the
    // window's storage when the server changed (`web::prepare_storage`).
    stop_proxy(app);
    web::close(app);

    app.state::<AppState>()
        .logger
        .info(&format!("enrolled desktop={} org={}", stored.desktop_id, stored.org_name));

    // ⚠ Prove the stored key actually works before telling anyone this machine is registered.
    // Enrollment only proves the server accepted a PUBLIC key; minting a token is the first
    // thing that exercises the private half out of the OS keystore, and it is also where the
    // clock offset is learned. Finding out at the first sale instead would be a till that is
    // "registered" and cannot authenticate.
    match enroll::mint_token(&cfg.server_url) {
        Ok(_) => {
            app.state::<AppState>().logger.info("enrollment verified: token minted");
            // ⚠ A desktop can be re-enrolled - at a DIFFERENT server - without restarting, and
            // the `started` latch then made `start_registered_services` a no-op. Presence kept
            // talking to the previous server: the app worked (its window follows the new URL)
            // while the Overview said "unreachable" and the hub listed the new desktop as offline,
            // with nothing in the log. Observed against a till moved from a dev server to prod.
            if app.state::<AppState>().started.load(std::sync::atomic::Ordering::SeqCst) {
                restart_presence(app);
                // ⚠ The bridge cannot follow in-process. Only say so when there is actually a
                // device to move, so a desktop with none is not told to restart for nothing.
                if !app.state::<AppState>().bridge.report().is_empty() {
                    app.state::<AppState>().logger.warn(
                        "fiscal bridge still bound to the previous registration: restart LGR Desktop to move it",
                    );
                    let _ = app.emit_to("main", "shell:restart-required", "bridge");
                }
            }
            // ⚠ Now, not at the next launch. `setup` started neither the presence socket nor the
            // bridges, because at that point this machine was not registered — and a till that
            // enrolls and then cannot print until somebody thinks to restart it is a support call
            // with no symptom to go on.
            start_registered_services(app);
            Ok(())
        }
        Err(e) => {
            app.state::<AppState>()
                .logger
                .error(&format!("enrolled but cannot mint a token: {e}"));
            Err(format!("enrolled_but_token_failed:{e}"))
        }
    }
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnrollRequest {
    server_url: String,
    #[allow(dead_code)]
    name: String,
    code: String,
    /// FR-20.29 — the master's CA fingerprint, from its link or confirmed by its six words. Absent
    /// for lgrai.app, which the OS store vouches for.
    #[serde(default)]
    fingerprint: Option<String>,
}

/// `XXXX-XXXX`, as minted on the Desktops page (C06).
fn is_enrollment_code(code: &str) -> bool {
    let bytes = code.as_bytes();
    bytes.len() == 9
        && bytes[4] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, c)| i == 4 || c.is_ascii_uppercase() || c.is_ascii_digit())
}

// ── Helpers ─────────────────────────────────────────────────────────────────────────────────

/// What this machine's non-roaming storage says about its registration (FR-14.18, FR-14.20).
///
/// ⚠ The KEY is what decides `registered`, not the record. A `registration.json` copied from
/// another PC carries ids but no usable credential, and reporting it as registered would be the
/// Overview vouching for a machine that cannot mint a token (AC 10).
/// ⚠ A struct rather than a tuple: this grew to six fields, and `reg_status.5` at the call site
/// is how `key_storage` and `clock_skew` eventually get swapped by somebody adding a seventh.
struct RegistrationSnapshot {
    registration: status::Registration,
    key_storage: keystore::KeyStorage,
    devices: Vec<String>,
    clock_skew_ms: Option<i64>,
    assignment: status::Assignment,
    /// FR-14.29 — the hub refused this build the last time it was asked.
    update_required: bool,
}

impl Default for RegistrationSnapshot {
    fn default() -> Self {
        Self {
            registration: status::Registration {
                state: "not_registered".into(),
                desktop_id: None,
                org_slug: None,
                ephemeral: false,
            },
            key_storage: keystore::KeyStorage::None,
            devices: vec![],
            clock_skew_ms: None,
            assignment: status::Assignment::default(),
            update_required: false,
        }
    }
}

fn registration_status() -> RegistrationSnapshot {
    let Ok(dir) = keystore::secure_dir() else {
        return RegistrationSnapshot::default();
    };
    let stored = keystore::load(&dir);
    let storage = keystore::key_storage(&dir);

    let state = if stored.revoked {
        "revoked"
    } else if !stored.desktop_id.is_empty() && storage != keystore::KeyStorage::None {
        "registered"
    } else {
        "not_registered"
    };

    let assignment = status::Assignment {
        start_path: (!stored.start_path.is_empty()).then(|| stored.start_path.clone()),
        // An assigned start path is one an administrator set, which is what makes the Settings
        // field read-only (FR-14.32).
        managed: !stored.start_path.is_empty(),
    };
    // ⚠ The Overview reports how far the MACHINE is out, which is the opposite sign of the
    // offset applied to `iat`. `skew_ms()` owns that inversion so it exists in one place.
    let offset = identity::ClockOffset { millis: stored.clock_offset_ms };
    let skew = (stored.clock_offset_ms != 0).then(|| offset.skew_ms());

    RegistrationSnapshot {
        registration: status::Registration {
            state: state.into(),
            desktop_id: (!stored.desktop_id.is_empty()).then(|| stored.desktop_id.clone()),
            org_slug: (!stored.org_name.is_empty()).then(|| stored.org_name.clone()),
            ephemeral: stored.ephemeral,
        },
        key_storage: storage,
        devices: stored.fiscal_device_ids.clone(),
        clock_skew_ms: skew,
        assignment,
        update_required: stored.update_required,
    }
}

fn build_status(app: &AppHandle) -> status::Status {
    let s = settings::load(app);
    let reg_status = registration_status();
    let log_path = app
        .state::<AppState>()
        .logger
        .path()
        .to_string_lossy()
        .to_string();
    status::Status {
        schema_version: status::SCHEMA_VERSION,
        app_version: app.package_info().version.to_string(),
        os: status::OsInfo::current(),
        server_url: s.server_url.clone(),
        desktop_name: s.desktop_name.clone(),
        registration: reg_status.registration,
        bridge: status::Bridge {
            supported: true,
            devices: reg_status.devices,
            fiscal: app.state::<AppState>().bridge.report(),
        },
        autostart: s.autostart,
        open_lgr_on_launch: s.open_lgr_on_launch,
        log_path,
        // ⚠ An unmeasured clock stays `None` rather than becoming a skew of zero — the Overview
        // renders these as states a person reads out on a support call, and a flattering default
        // is a lie there. `unknown` likewise is not `connected`.
        server_link: app.state::<AppState>().link.get().as_str().into(),
        key_storage: reg_status.key_storage.as_str().into(),
        clock_skew_ms: reg_status.clock_skew_ms,
        // FR-14.29 — `required` is the hub's 426 as last seen, so the Overview's banner survives
        // a restart. `available` stays false until a manifest has actually offered something:
        // "an update exists" and "this build is refused" are different sentences, and the banner
        // that matters is the second.
        update: status::Update {
            available: false,
            required: reg_status.update_required,
            version: None,
            // lgr#976 — what the shell promised and has not done yet, or the last promise it withdrew.
            request: app.state::<AppState>().pending.request(),
            withdrawn: app.state::<AppState>().pending.withdrawn(),
            busy_secs: app.state::<AppState>().bridge.busy_secs_left(),
            check: check_status(app),
            start: start_status(app),
        },
        assignment: reg_status.assignment,
        server_pin: status_pin(&s.server_url, None),
        org_moved: app.state::<AppState>().org_moved.lock().ok().and_then(|m| m.clone()),
    }
}

/// FR-20.131: whether this till's next start installs `version`: it is kept here, and a start may still take it.
fn start_installs(app: &AppHandle, version: &str) -> bool {
    let (Some(tail), Ok(dir)) = (install::rollback_tail().filter(|_| install::can_install_at_start()), paths::local_dir(app)) else { return false };
    let whole = start_install::kept_whole(&rollback::Kept::new(dir, tail), version, &app.package_info().version.to_string()).is_ok();
    whole && update::change_turn(app, |t| start_install::installs_at_start(true, true, t, version))
}

/// FR-20.131: what the Overview says of an install at the start.
fn start_status(app: &AppHandle) -> Option<status::UpdateStart> {
    let running = app.package_info().version.to_string();
    let runs = update::change_turn(app, |t| start_install::awaited(t, &running).map(|h| h.version.clone()));
    let next = app.state::<AppState>().pending.request().map(|r| r.version).filter(|v| start_installs(app, v));
    let stands_still = outside::stands_still();
    (runs.is_some() || next.is_some() || stands_still).then_some(status::UpdateStart { runs, next, stands_still })
}

/// B57: the running version's check, while a person has something to know of it.
fn check_status(app: &AppHandle) -> Option<status::UpdateCheck> {
    let running = app.package_info().version.to_string();
    let t = check::change(app, |c| c.trial.clone()).0.filter(|t| update::same_version(&t.version, &running))?;
    let outcome = t.outcome.filter(|o| *o != check::Outcome::Proven)?;
    let goes = |h: &update::HeldTurn| h.check_failed || matches!(h.step, update::HeldStep::Failed | update::HeldStep::GoingBack);
    let by_itself = install::rollback_tail().is_some()
        && update::change_turn(app, |s| s.held.as_ref().is_some_and(|h| goes(h) && !h.hub_ended && !h.way_back_stuck));
    Some(status::UpdateCheck { outcome, version: t.version, from: t.from, by_itself })
}

/// Start the presence socket (FR-14.21), if this machine is registered.
///
/// ⚠ A thread, not a task: the shell has no async runtime, and one socket that speaks every 30 s
/// does not justify adding one. An UNREGISTERED desktop starts nothing — there is no credential
/// to authenticate with, and a socket that could only ever be refused does nothing but load the
/// server (a refusal is not audited).
fn start_presence(app: &AppHandle) {
    if !stored_registered() {
        app.state::<AppState>().logger.info("presence: not registered, socket not started");
        return;
    }

    let server_url = settings::load(app).server_url;
    let state = app.state::<AppState>();
    let link = state.link.clone();
    let wake = state.wake.clone();
    // ⚠ This run's OWN stop flag, published so `restart_presence` can end this run and only this
    // run. `quit` sets it too, which is why the process-wide flag is no longer read here.
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    if let Ok(mut slot) = state.presence_stop.lock() {
        *slot = Some(stop.clone());
    }
    let handle = app.clone();
    let logger = app.clone();
    till_object::keep(state.bridge.clone(), move |m| logger.state::<AppState>().logger.warn(&format!("update: {m}")));

    std::thread::spawn(move || {
        // Remembers the last reason LOGGED, so a long outage does not fill the log with copies.
        let mut last_reason: Option<&'static str> = None;
        // FR-20.28 — a master that stops answering may only have moved (DHCP).
        let mut unreachable_in_a_row = 0u32;
        presence::run(server_url, link, wake, stop, move |event| match event {
            presence::Event::Authenticated => {
                last_reason = None;
                unreachable_in_a_row = 0;
                handle.state::<AppState>().logger.info("presence: authenticated");
                let _ = handle.emit_to("main", "shell:link", "connected");

                // FR-14.21 — report version, OS and ports once the socket is up.
                //
                // ⚠ Here rather than at startup, and only on a FRESH authentication: it needs a
                // token, and a desktop that cannot authenticate has nothing to report to. ⚠ And
                // on its own thread — the presence loop is about to block on `read()`, and a
                // slow PUT would delay the first heartbeat. What changes from here on is the
                // reporter's (`start_turn_reporter`), by the same report.
                let reporter = handle.clone();
                std::thread::spawn(move || report_to_hub(&reporter, Because::Connected));
            }
            presence::Event::Revoked(msg) => {
                // FR-14.22, in the order the chunk sets out: say so, stop the bridge, delete the
                // key. `mark_revoked` does the last two; this is the "say so".
                handle
                    .state::<AppState>()
                    .logger
                    .error(&format!("presence: this desktop was revoked: {msg}"));
                // ⚠ The bridge is stopped by `mark_revoked` (`bridge::halt`), not here: the same
                // revocation can be discovered inside `mint_token` on a thread that has no
                // `AppHandle`, so the teardown belongs with the thing that owns the order rather
                // than being repeated at each call site. This only clears what the Overview shows.
                handle.state::<AppState>().bridge.clear();
                if let Ok(dir) = keystore::secure_dir() {
                    let mut stored = keystore::load(&dir);
                    enroll::mark_revoked(&dir, &mut stored);
                }
                let _ = handle.emit_to("main", "shell:revoked", msg);
                // Bring the shell forward: a till whose registration just died must not keep
                // showing a cloud app it can no longer reach.
                show_main(&handle, Some("overview"));
            }
            presence::Event::Repoint { instruction, name } => {
                // FR-20.82: the network work (the master's CA) off the presence thread, whose loop
                // is about to read the refusal that follows and reconnect.
                let app = handle.clone();
                std::thread::spawn(move || follow_repoint(&app, &instruction, &name));
            }
            presence::Event::Moved { name } => {
                let st = handle.state::<AppState>();
                st.logger.warn(&format!("presence: the organisation moved to its own server ({name}); lgrai.app cannot say where it answers, so this desktop waits to be paired with it"));
                if let Ok(mut m) = st.org_moved.lock() {
                    *m = Some(status::OrgMoved { name, server: None, reason: None });
                }
                show_main(&handle, Some("overview"));
            }
            presence::Event::UpdateRequested(by) => {
                // B56: a till that waits for its turn asks again at once, and an admin's request also
                // checks now and installs what it finds (`presence::update_requested`).
                let what = match by {
                    update::UpdateBy::Admin => "update requested by an admin: checking now",
                    update::UpdateBy::Turn => "the turn is free: a till that waits for it asks again",
                };
                handle.state::<AppState>().logger.info(&format!("presence: {what}"));
                let _ = handle.emit_to("main", "shell:update-requested", ());
            }
            presence::Event::Admin(word) => back_desk::admin_says(&Here(&handle), &word),
            presence::Event::Disconnected(reason, why) => {
                // ⚠ **Say it.** This arm used to emit to the UI and log NOTHING, so a till that
                // could not reach its hub produced an empty log: the app ran, the Desktops page
                // said offline, and there was nothing to go on. The bridge's own disconnect has
                // always been logged (`bridge: ... disconnected`); presence was the silent one.
                //
                // ⚠ Consecutive identical reasons are suppressed. A server that is down for a
                // day would otherwise write ~1,400 identical lines and push everything else out
                // of a rotated log - but the FIRST one, and every CHANGE, is always recorded.
                //
                // ⚠ **And what happened** (lgr#811), after the words the lanes look for, which
                // stay as they were. It is the first failure of a run of the same reason that is
                // named: a link that worked and then broke always is, because `Authenticated`
                // starts the run over.
                let r = reason.as_str();
                if last_reason != Some(r) {
                    last_reason = Some(r);
                    let st = handle.state::<AppState>();
                    let what = if why.is_empty() { String::new() } else { format!(" ({why})") };
                    match reason {
                        presence::DisconnectReason::Refused => st.logger.warn(&format!(
                            "presence: the server refused this desktop's credential; retrying slowly{what}"
                        )),
                        presence::DisconnectReason::Unreachable => st
                            .logger
                            .warn(&format!("presence: the server did not answer; retrying with backoff{what}")),
                        // #328: the line the first field lane looked for and never found.
                        presence::DisconnectReason::Silent => st.logger.warn(
                            "presence: the server said nothing for 75 s; the link is dead, reconnecting",
                        ),
                        presence::DisconnectReason::Closed => {
                            st.logger.info(&format!("presence: socket closed, reconnecting{what}"))
                        }
                        // ⚠ Names the TILL as the thing to look at. Reported as `Refused` this
                        // read as a hub problem, and the hub was never contacted.
                        presence::DisconnectReason::NotConfigured => st.logger.warn(&format!(
                            "presence: this machine cannot mint a credential (not registered, or no key); re-enrol it{what}"
                        )),
                    }
                }
                // ⚠ The STATE, not the literal `"unreachable"` this used to send for every
                // reason. `get_status` has always reported `signed_out` correctly and the
                // Overview translates it in all four locales, so the event was the one place
                // that disagreed with itself. Nothing listens to `shell:link` today, which is
                // exactly why it was wrong and nobody saw it.
                let link = handle.state::<AppState>().link.get().as_str();
                let _ = handle.emit_to("main", "shell:link", link);

                // FR-20.28 — a paired master that no longer answers where it was is looked for by
                // its CA, after three tries in a row (seconds, on presence's backoff).
                // A link that went silent counts too: a master that moved address goes quiet first.
                if matches!(reason, presence::DisconnectReason::Unreachable | presence::DisconnectReason::Silent) {
                    unreachable_in_a_row += 1;
                    if unreachable_in_a_row >= 3 {
                        maybe_refind_master(&handle);
                    }
                } else {
                    unreachable_in_a_row = 0;
                }
            }
        });
    });
}

/// Look for a paired master that stopped answering (`refind_master`): one search at a time, at most
/// every two minutes, so a master that is simply switched off is not hunted for in a loop.
fn maybe_refind_master(app: &AppHandle) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static LAST: Mutex<Option<std::time::Instant>> = Mutex::new(None);
    static SEARCHING: AtomicBool = AtomicBool::new(false);
    if settings::load(app).master.is_none() {
        return;
    }
    {
        let mut last = LAST.lock().unwrap_or_else(|p| p.into_inner());
        if last.is_some_and(|t| t.elapsed() < std::time::Duration::from_secs(120)) {
            return;
        }
        *last = Some(std::time::Instant::now());
    }
    if SEARCHING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        if !refind_master(&app) {
            app.state::<AppState>()
                .logger
                .info("presence: the master is not answering, and no address on this network proves to be it");
        }
        SEARCHING.store(false, Ordering::SeqCst);
    });
}

/// FR-20.28 — "a paired desktop finds its master by identity, not by address". A master that no
/// longer answers at its address is looked for on the network by the CA fingerprint this desktop
/// pinned; an address is used only once the pin itself proves it, and then everything follows: the
/// settings, the pin, the record of whose session the window holds, the proxy, presence.
///
/// ⚠ Proof is the pinned TLS, never the advert. Anyone on the LAN can claim a fingerprint; an
/// address whose certificate the pin does not name fails at the handshake and is skipped.
fn refind_master(app: &AppHandle) -> bool {
    let cfg = settings::load(app);
    let Some(master) = cfg.master.clone() else { return false };
    let old = cfg.server_url.clone();
    let Ok(pin) = trust::MasterPin::new(&master.ca_pem, &master.fingerprint) else { return false };
    if let Some(url) = discovery::locate(&pin, &old, std::time::Duration::from_secs(3)) {
        let mut next = settings::load(app);
        next.server_url = url.clone();
        next.master = Some(settings::MasterSetting { origin: url.clone(), ..master.clone() });
        // ⚠ The same master at a new address: its window's session is not another server's, and
        // must not be cleared as if it were (`web::prepare_storage`).
        if next.web_server == old {
            next.web_server = url.clone();
        }
        let _ = settings::save(app, &next);
        trust::set_pin(&old, None);
        if let (Ok(mut slot), Ok(target)) = (app.state::<AppState>().proxy.lock(), url::Url::parse(&url)) {
            if let Some(running) = slot.as_mut() {
                running.retarget(target);
            }
        }
        app.state::<AppState>().logger.warn(&format!(
            "the master moved from {old} to {url}: found on the network by its CA {}, proven by the pin",
            master.fingerprint
        ));
        restart_presence(app);
        // ⚠ The bridge cannot follow in-process (see `enroll_desktop_blocking`).
        if !app.state::<AppState>().bridge.report().is_empty() {
            app.state::<AppState>()
                .logger
                .warn("fiscal bridge still bound to the old address: restart LGR Desktop to move it");
            let _ = app.emit_to("main", "shell:restart-required", "bridge");
        }
        return true;
    }
    false
}

/// Open the till's fiscal devices and bridge them to the hub (FR-14.26).
///
/// ⚠ **One thread per device.** Commands on one serial port must be serialized, and a thread that
/// blocks on its socket until an exchange finishes gives that for free. Two devices are two
/// independent ports, so they are two threads — a long Z-report on one must not hold up a sale on
/// the other.
///
/// ⚠ **The assignment is fetched, not assumed.** `fiscalDeviceIds` from enrollment is only a list
/// of ids; the port, baud rate, device number and manufacturer come from the hub, so an admin
/// moving a printer from COM3 to COM4 reaches a running till on its next reconnect.
///
/// ⚠ An UNREGISTERED desktop starts nothing, for the same reason the presence socket does not:
/// there is no credential, and a bridge that could only ever be refused only loads the server.
fn start_bridges(app: &AppHandle) {
    let registered = keystore::secure_dir()
        .map(|d| {
            let s = keystore::load(&d);
            !s.desktop_id.is_empty() && !s.revoked && keystore::key_storage(&d) != keystore::KeyStorage::None
        })
        .unwrap_or(false);
    if !registered {
        app.state::<AppState>().logger.info("bridge: not registered, no device opened");
        return;
    }

    let server_url = settings::load(app).server_url;
    let state = app.state::<AppState>();
    let bridge_state = state.bridge.clone();
    let stop = state.stop.clone();
    let wake = state.wake.clone();
    let handle = app.clone();

    // ⚠ The fetch is on its own thread: it is a network call, and `setup` must not block on the
    // hub being reachable. A till with no internet still has to show its Overview.
    std::thread::spawn(move || {
        // ⚠ Asked until the server answers, never once (lgr#575): a till whose app started while its
        // server was away opened no fiscal device until somebody restarted it. Said when the reason
        // changes, not every minute of an outage.
        let mut said = String::new();
        let mut failed = 0u32;
        let devices = match bridge::fetch_assignment_until(&server_url, &stop, &wake, |err, secs| {
            failed += 1;
            bridge_state.assignment_unread(err);
            if err != said {
                handle.state::<AppState>().logger.warn(&format!(
                    "bridge: could not read the device assignment: {err}; asking again in {secs} s, and until it answers"
                ));
                said = err.to_string();
            }
        }) {
            Ok(d) => d,
            Err(e) => {
                bridge_state.assignment_unread(&e);
                handle
                    .state::<AppState>()
                    .logger
                    .warn(&format!("bridge: could not read the device assignment: {e}; no device opened"));
                return;
            }
        };
        if failed > 0 {
            handle
                .state::<AppState>()
                .logger
                .info(&format!("bridge: the device assignment answered after {failed} failed tries"));
        }

        bridge_state.set_assigned(&devices);
        if devices.is_empty() {
            handle.state::<AppState>().logger.info("bridge: no fiscal device assigned");
            return;
        }

        for device in devices {
            let url = server_url.clone();
            let st = bridge_state.clone();
            let stop = stop.clone();
            let wake = wake.clone();
            let h = handle.clone();
            let label = format!("{} ({})", device.name, device.device_number);
            // ⚠ The manufacturer is logged, not acted on: the DRIVER lives on the hub, and this
            // line is what tells a support call whether the device an operator described is the
            // one the till actually opened.
            h.state::<AppState>().logger.info(&format!(
                "bridge: opening {label} [{}] on {} at {} baud",
                device.manufacturer,
                device.port.clone().unwrap_or_else(|| "<no port>".into()),
                device.baud_rate,
            ));

            std::thread::spawn(move || {
                bridge::run(url, device, st, wake, stop, move |event| match event {
                    bridge::Event::Registered(id) => h
                        .state::<AppState>()
                        .logger
                        .info(&format!("bridge: {label} registered with the hub (device {id})")),
                    bridge::Event::Refused { device_id, code } => {
                        // ⚠ `error`, not `warn`: this is the state where a till cannot print and
                        // only an admin can fix it, which is exactly what a support call needs to
                        // find in the log.
                        h.state::<AppState>()
                            .logger
                            .error(&format!("bridge: {label} refused ({code}); device {device_id} will not retry"));
                        let _ = h.emit_to("main", "shell:bridge-refused", code);
                    }
                    // ⚠ With what ended it (lgr#811). The line said only "disconnected", for a reset,
                    // a TLS error, a port in use and a failed ping alike.
                    bridge::Event::Disconnected { device_id, why } => h
                        .state::<AppState>()
                        .logger
                        .warn(&format!("bridge: {label} disconnected (device {device_id}), retrying: {why}")),
                    bridge::Event::Silent(id) => h.state::<AppState>().logger.warn(&format!(
                        "bridge: {label} heard nothing from the hub for {} s (device {id}); connecting again",
                        bridge::SILENT_AFTER.as_secs()
                    )),
                });
            });
        }
    });
}

/// Start everything a REGISTERED desktop runs: the presence socket and the fiscal bridges.
///
/// ⚠ Called from `setup` and from the end of a successful enrollment, which is the whole reason it
/// exists. Both `start_presence` and `start_bridges` return immediately when the machine is not
/// registered, so a till enrolled at 9 a.m. on a shell launched at 8 used to have **no presence
/// socket and no fiscal bridge until somebody restarted it** — and nothing in onboarding said so.
/// The till looked enrolled, the Desktops page showed it offline, and its printer never opened.
///
/// ⚠ Idempotent via the latch: enrolling twice must not put two threads on one serial port.
fn start_registered_services(app: &AppHandle) {
    use std::sync::atomic::Ordering;
    // FR-20.131: no bridge opens while a version installs at the start; `open_the_till` starts them after.
    if start_install::GATE.is_shut() {
        return;
    }
    if app.state::<AppState>().started.swap(true, Ordering::SeqCst) {
        return;
    }
    start_presence(app);
    // FR-14.26 — open the till's fiscal devices. After the presence socket on purpose: both need a
    // token, and the presence thread is what reports this machine's serial ports, so an admin can
    // see them before assigning one.
    start_bridges(app);
}

/// End the presence run in flight and start a new one against the CURRENT settings.
///
/// ⚠ **Presence only, and bridges deliberately NOT.** `bridge::halt()` is one-way by design
/// ("a resettable flag is one mis-ordered call away from a revoked till printing again"), and
/// restarting a bridge means handing a serial port from one thread to another - two threads on one
/// port is the single thing the fiscal protocol cannot survive. So a re-pointed till keeps its old
/// bridge until it restarts, and `enroll_desktop` says so out loud rather than pretending.
///
/// ⚠ Presence has no port and no such hazard: the old run is told to stop, and a new one starts.
/// Its backoff wait looks at its own stop flag every 100 ms (`wake::Wake::sleep`), so it leaves
/// that sleep in milliseconds rather than up to a minute.
///
/// ⚠ **No ring** (#767). This used to nudge the shared flag as well, which the window's retry loop
/// could take in the old run's place (that run then still left on its flag; the nudge was spent on
/// a probe nobody asked for). A ring wakes every waiter, so it is kept for Retry now and for a loop
/// that reached the server, and a stop is the run's own business.
fn restart_presence(app: &AppHandle) {
    let st = app.state::<AppState>();
    if let Ok(mut slot) = st.presence_stop.lock() {
        if let Some(flag) = slot.take() {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
    st.logger.info("presence: restarting against the current server");
    start_presence(app);
}

/// Show and focus the main window, optionally routing it to a view first.
fn show_main(app: &AppHandle, view: Option<&'static str>) {
    if let Some(v) = view {
        if let Ok(mut pending) = app.state::<AppState>().pending_view.lock() {
            *pending = Some(v);
        }
        let _ = app.emit_to("main", "shell:view", v);
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Open a path with the OS default handler.
///
/// ⚠ `tauri-plugin-opener`, not `ShellExt::shell().open()` — the latter is deprecated and clippy
/// under `-D warnings` (which `ci.yml` runs) refuses it. That is the right outcome: opening a path
/// is exactly the operation worth keeping on a maintained, scoped API.
fn open_in_os(_app: &AppHandle, target: &str) -> Result<(), String> {
    tauri_plugin_opener::open_path(target, None::<&str>).map_err(|e| e.to_string())
}

/// Handle a `lgr://` URL (FR-14.12).
fn handle_deep_link(app: &AppHandle, raw: &str) {
    let st = app.state::<AppState>();
    let store = |link: &str| {
        if let Ok(mut p) = st.pending_deep_link.lock() {
            *p = Some(link.to_string());
        }
    };
    match validate::parse_deep_link(raw) {
        // ⚠ Enroll PRE-FILLS and asks. It never registers silently — the front end shows the
        // confirmation, which is why this only stores and routes.
        Some(validate::DeepLink::Enroll { .. }) => {
            st.logger.info("deep link: enroll (awaiting confirmation)");
            store(raw);
            show_main(app, Some("onboarding"));
        }
        Some(validate::DeepLink::Open { path }) => {
            st.logger.info(&format!("deep link: open {path}"));
            store(raw);
            show_main(app, Some("overview"));
        }
        Some(validate::DeepLink::Login { code, state }) => {
            // FR-14.14 — the system browser finished an OAuth handshake and sent the one-time
            // code back. ⚠ NOT stored as a pending deep link: this one is acted on immediately
            // and in Rust, because redeeming it needs the verifier, which never leaves this
            // process until it goes into `lgr-web`'s URL fragment. Parking it for the front end
            // would mean handing the code to a page that cannot complete it.
            //
            // ⚠ The CODE is not logged. It is half a credential for the next 60 seconds.
            st.logger.info("deep link: login code received");
            // FR-20.39: a master's "Sign in with LGR" this shell started carries its state.
            if let Some(state) = state.as_deref() {
                if web::finish_master_idp(app, &code, state) {
                    return;
                }
            }
            web::finish_desktop_oauth(app, &code);
        }
        None => {
            // ⚠ Refused, and said so. A deep link is attacker-controlled input: `lgr://` is
            // registered with the OS, so any process or page on this machine can send one.
            st.logger.warn("deep link refused: not a link this app understands");
        }
    }
}

/// Wait for the fiscal bridge to go idle, then exit (FR-14.6).
/// FR-20.82 — follow a re-point: believe it (`repoint::verify`), check the master's CA against its
/// pin (`trust::confirm`), keep the new server and pin, and restart into them. The desktop keeps
/// its id and its key: its registry row moved with the org, so it mints its tokens at the master as
/// it did here. ⚠ A restart, not an in-place switch: the bridges hold the till's ports and cannot
/// follow in-process, and a move needs every till closed anyway (its preflight).
///
/// Not followed, it says why on the Overview, and follows the instruction lgrai.app sends again on
/// the next connection (a master switched off for the night is reached in the morning).
fn follow_repoint(app: &AppHandle, instruction: &str, name: &str) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static FOLLOWING: AtomicBool = AtomicBool::new(false);
    if FOLLOWING.swap(true, Ordering::SeqCst) {
        return;
    }
    let st = app.state::<AppState>();
    let said = |server: Option<String>, reason: &str| {
        if let Ok(mut m) = st.org_moved.lock() {
            *m = Some(status::OrgMoved { name: name.to_string(), server, reason: Some(reason.to_string()) });
        }
    };
    let outcome = (|| -> Result<repoint::Repoint, (Option<String>, String)> {
        let dir = keystore::secure_dir().map_err(|_| (None, "no_secure_storage".to_string()))?;
        let stored = keystore::load(&dir);
        let cfg = settings::load(app);
        // The corrected clock, as every assertion this desktop makes.
        let now = identity::ClockOffset { millis: stored.clock_offset_ms }.now_sec(chrono::Utc::now().timestamp_millis());
        let r = repoint::verify(instruction, &stored.desktop_id, &stored.org_id, cfg.home_epoch, now).map_err(|e| (None, e.to_string()))?;
        let mut cfg = cfg;
        // FR-20.80 (P3-6c): back to lgrai.app. No pin: the machine's store vouches for the cloud, and
        // `verify` took the instruction only for the cloud built into this binary.
        let Some(fingerprint) = r.fingerprint.clone() else {
            let left = cfg.master.take();
            cfg.server_url = r.server.clone();
            cfg.home_epoch = r.epoch;
            settings::save(app, &cfg).map_err(|e| (Some(r.server.clone()), format!("settings_not_saved: {e}")))?;
            if let Some(old) = left {
                trust::set_pin(&old.origin, None);
            }
            return Ok(r);
        };
        let pin = trust::confirm(&r.server, &fingerprint).map_err(|e| (Some(r.server.clone()), e))?;
        let left = cfg.master.take();
        cfg.server_url = r.server.clone();
        cfg.master = Some(settings::MasterSetting {
            origin: r.server.clone(),
            ca_pem: pin.ca_pem.clone(),
            fingerprint: pin.fingerprint.clone(),
            next_ca_pem: None,
            next_fingerprint: None,
            next_switch_at: None,
        });
        cfg.home_epoch = r.epoch;
        settings::save(app, &cfg).map_err(|e| (Some(r.server.clone()), format!("settings_not_saved: {e}")))?;
        trust::set_pin(&r.server, Some(pin));
        if let Some(old) = left.filter(|old| old.origin != r.server) {
            trust::set_pin(&old.origin, None);
        }
        Ok(r)
    })();
    match outcome {
        Ok(r) => {
            match &r.fingerprint {
                Some(fp) => st.logger.info(&format!(
                    "re-pointed: the organisation now lives on {name} at {} (its CA {fp} is pinned, epoch {}); restarting to follow it",
                    r.server, r.epoch
                )),
                None => st.logger.info(&format!(
                    "re-pointed: the organisation lives on {} again (epoch {}); the server's pin is dropped; restarting to follow it",
                    r.server, r.epoch
                )),
            }
            prepare_exit(app);
            RESTARTING.store(true, std::sync::atomic::Ordering::SeqCst);
            app.restart();
        }
        Err((server, reason)) => {
            st.logger.warn(&format!("re-point to {name} not followed: {reason}; tried again on the next connection"));
            said(server, &reason);
            FOLLOWING.store(false, Ordering::SeqCst);
        }
    }
}

/// What quitting and restarting share: the bridge given its 10 s to finish a fiscal command, and
/// every thread told to stop, so the next process finds the serial ports free.
fn prepare_exit(app: &AppHandle) {
    let st = app.state::<AppState>();
    // ⚠ Bounded (`wait_until_idle`): a stuck bridge must not leave a window nobody can close.
    if !st.bridge.wait_until_idle(bridge::EXIT_WAIT) {
        // ⚠ Said out loud. A receipt cut short by a quit is a fiscal problem somebody has to
        // reconcile against the device's own journal, and the log is where they will look.
        st.logger.warn("quitting while a fiscal command is still in flight: the 10 s wait expired");
    }
    // Let go of the serial ports before the process goes away, so the next thing to open them
    // (another till, a Chrome tab, the app restarting) is not refused by a port we still hold.
    st.stop.store(true, std::sync::atomic::Ordering::SeqCst);
    // ⚠ The presence run reads its own flag now, not this one, so shutdown has to set both or a
    // closing app would keep reconnecting.
    if let Ok(slot) = st.presence_stop.lock() {
        if let Some(flag) = slot.as_ref() {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    };
}

fn quit(app: &AppHandle) {
    prepare_exit(app);
    // #1526: a person closed the app; an update made while it is shut opens no window. ⚠ After
    // `prepare_exit`: its wait is up to 10 s with the window still open, and until it sets `stop` the
    // reporter keeps "open" again.
    keep_window(app, false);
    app.state::<AppState>().logger.info("quitting");
    app.exit(0);
}

/// #1671: what a person closed is closed, and nothing in the LGR window waits any more: `closing::person_closes`
/// asked its page, or there was no such window.
pub(crate) fn person_closed(app: &AppHandle, what: closing::What) {
    match what {
        closing::What::Lgr => app.state::<AppState>().logger.info("lgr-web: closed"),
        closing::What::Main => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.hide();
            }
        }
        // (on the main thread, where the tray's menu always ran it)
        closing::What::Quit => {
            let on = app.clone();
            let _ = app.run_on_main_thread(move || quit(&on));
        }
    }
}

/// #344 — off Windows, a logout or a shutdown ends the app with SIGTERM, a closed terminal with
/// SIGHUP, Ctrl+C with SIGINT. Left at their default, each kills the process where it stands: no
/// `RunEvent::Exit`, so an ephemeral desktop never leaves (its row waits for the hub's reaper,
/// FR-14.19's backstop), and the fiscal bridge gets no chance to finish a command. Here each one
/// takes the way out a Quit takes, as Windows ending the session already does.
///
/// ⚠ Only the FIRST signal is graceful. That way out waits for the bridge (up to 10 s) and the hub
/// (2 s), and whoever signals again has stopped waiting: the next one ends the process at once, as
/// the signal's own default would have.
#[cfg(unix)]
fn quit_on_signals(app: &AppHandle) {
    use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};
    let mut signals = match signal_hook::iterator::Signals::new([SIGTERM, SIGHUP, SIGINT]) {
        Ok(s) => s,
        Err(e) => {
            app.state::<AppState>()
                .logger
                .warn(&format!("signals: no handler ({e}); a SIGTERM ends the app without its clean exit"));
            return;
        }
    };
    let app = app.clone();
    std::thread::spawn(move || {
        let mut first = true;
        for sig in signals.forever() {
            if !first {
                let _ = signal_hook::low_level::emulate_default_handler(sig);
                std::process::exit(128 + sig);
            }
            first = false;
            app.state::<AppState>().logger.info(&format!("signal {sig}: quitting"));
            // `quit` waits on the bridge, and this thread has to stay free to hear a second signal.
            let app = app.clone();
            std::thread::spawn(move || quit(&app));
        }
    });
}

/// FR-14.19, #328 — an ephemeral desktop removes its own row on a clean shutdown: a Quit, or the OS
/// ending the session (tao turns `WM_ENDSESSION` into the loop's end, and so `RunEvent::Exit`,
/// before the process goes; off Windows, the SIGTERM a logout sends, see `quit_on_signals`). A
/// machine that cannot reach its hub in time leaves the row to the hub's reaper.
fn leave_if_ephemeral(app: &AppHandle) {
    let Some(st) = app.try_state::<AppState>() else { return };
    let Ok(dir) = keystore::secure_dir() else { return };
    let stored = keystore::load(&dir);
    let registered = !stored.desktop_id.is_empty() && !stored.revoked;
    let started = st.started.load(std::sync::atomic::Ordering::SeqCst);
    if !should_unregister(stored.ephemeral, registered, started, RESTARTING.load(std::sync::atomic::Ordering::SeqCst)) {
        return;
    }
    let server = settings::load(app).server_url;
    match enroll::unregister_self(&server, std::time::Duration::from_secs(2)) {
        Ok(()) => st.logger.info("ephemeral: unregistered from the hub on a clean shutdown"),
        Err(e) => st
            .logger
            .warn(&format!("ephemeral: could not unregister ({e}); the hub's reaper removes the row")),
    }
}

/// Whether this exit is an ephemeral desktop leaving. Pure, so the whole rule is one table test.
///
/// ⚠ Never on a RESTART (an update, a re-point): the same desktop comes straight back, and roomler
/// learned that an unregister there turns an update into a re-enrollment (FR-51,
/// `should_self_unenroll`). ⚠ And only from a process that started this registration's services:
/// a second instance, told to hand over to the first and exit, must not take the first one's row
/// with it.
fn should_unregister(ephemeral: bool, registered: bool, started: bool, restarting: bool) -> bool {
    ephemeral && registered && started && !restarting
}

/// B56 (#1287, the protocol's section 4): a turn kept at `confirmed`, `installing` or `going_back` (or one
/// the hub ended while it refused) restores the shell's own refusal, BEFORE a bridge opens, until its word is
/// decided. Its word is the turn's reporter's (section 6), said once the shell knows that no installer of it runs.
fn restore_refusal(app: &AppHandle) {
    let running = app.package_info().version.to_string();
    let kept = update::change_turn(app, |t| {
        t.at_start(&running);
        // #1540: no installer reached a kept `confirmed`: its word now, and nothing refused for it.
        // Every other step waits for the look (`decide_turn`).
        t.decide(&running, "", |_| false, update::now_unix());
        t.held.as_ref().map(|h| (h.turn.clone(), h.step, t.refuses()))
    });
    if let Some((turn, step, refuses)) = kept {
        let st = app.state::<AppState>();
        if refuses {
            st.bridge.hold_now();
        }
        st.logger.info(&format!(
            "update: turn {turn} is kept at {step:?}{}",
            if refuses { "; new fiscal commands are refused until its word is decided" } else { "" }
        ));
    }
}

/// The till opens: its window, then all that a registered desktop runs, its bridges among them. ⚠ The one
/// place that does either at a start (FR-20.131), called once: from `setup`, or once an install at this start
/// is put off.
fn open_the_till(app: &AppHandle, window: bool) {
    if window {
        // From `setup`, before the event loop starts, or from a thread of its own (see the tray handler).
        if let Err(e) = open_lgr_blocking(app) {
            // Not fatal. A till with no network still has to finish starting, and the Overview is what
            // tells its operator why the screen is empty.
            app.state::<AppState>().logger.error(&format!("open_lgr on launch: {e}"));
        }
    }
    start_registered_services(app);
    start_auto_update(app);
    start_turn_reporter(app);
    start_update_check(app);
}

/// What a second start brought before this shell had its state: `setup` takes it up.
static EARLY: Mutex<Option<Vec<String>>> = Mutex::new(None);

/// LGR Desktop was opened a second time, with `argv`.
///
/// ⚠ It may come before `setup` (lgr#1752): the windows are made first, and what waits for this thread is let in as
/// they are. `app.state` panicked there, inside a window procedure, which ends the process: the first start was gone,
/// the second had left for it, and no till ran.
fn second_start(app: &AppHandle, argv: Vec<String>) {
    let Some(st) = app.try_state::<AppState>() else {
        *EARLY.lock().unwrap_or_else(|p| p.into_inner()) = Some(argv);
        return;
    };
    st.logger.info("second instance: focusing the running one");
    show_main(app, argv.iter().find_map(|a| a.strip_prefix("--view=")).and_then(validate::parse_view));
    // A deep link delivered to the second instance belongs to the first.
    if let Some(link) = argv.iter().find(|a| a.starts_with("lgr://")) {
        handle_deep_link(app, link);
    }
}

fn main() {
    // ── `--status-json` answers before any window exists ───────────────────────────────────
    //
    // ⚠ Handled before the Tauri builder, so it works on a machine where the app cannot start a
    // window at all — which is exactly when a harness most needs an answer. It prints what is on
    // disk and needs no IPC to do it.
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--status-json") {
        print_status_without_app();
        return;
    }
    // FR-14.28 — the release pipeline's proof that what it is about to publish is installable:
    // the key compiled into THIS binary accepts the `.sig`, for this version, and the installer
    // carries roomler's Authenticode publisher. Same function the till runs before installing.
    if let Some(i) = args.iter().position(|a| a == "--verify-update") {
        std::process::exit(verify_update_cli(&args[i + 1..]));
    }

    // FR-20 B59: the shell that started this one after an install leaves first.
    #[cfg(windows)]
    outside::after(&args, |pid| !matches!(install::procs::start_of(pid), Ok(None)));

    // lgr#1752: the keeper of an install, which is no shell; and a shell opened while an installer of ours is at
    // work, which leaves. ⚠ Before the start guard: it is no start of this version.
    #[cfg(windows)]
    {
        let own: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
        if let Some(flag) = own.first().filter(|a| *a == keeper::FLAG || *a == keeper::FLAG_AHEAD) {
            std::process::exit(keeper::run(&own[1..], flag == keeper::FLAG_AHEAD));
        }
        // ⚠ Looked at again after a wait: the shell waited for may have left for its installer.
        if leaves_for_an_installer() || (keeper::alone() && leaves_for_an_installer()) {
            return;
        }
    }

    // lgr#999 — before anything that could fail to start. On the third start in a row of an update
    // that never reached its UI, this does not return: the kept installer of the last good version
    // is running, and this process has exited for it.
    start_guard();

    let requested_view = args
        .iter()
        .find_map(|a| a.strip_prefix("--view="))
        .and_then(validate::parse_view);

    let result = tauri::Builder::default()
        // ⚠ Registered FIRST, as the plugin requires: a second launch must reach the running
        // instance rather than start a rival that would fight it for the till's serial port.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| second_start(app, argv)))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        // FR-14.15 — the Save-as dialog for `lgr-web`'s downloads. ⚠ Used from Rust only, in
        // `web::save_as`; it is deliberately NOT in any capability, so neither the shell's
        // pages nor the cloud app can open a file picker through it.
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_deep_link::init())
        // ⚠ Per-user, and the installer registers nothing machine-wide. Autostart on a shared PC
        // would otherwise start the app for every user who signs in (FR-14.7, trap 13).
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        // FR-14.28 — driven from `install.rs` only. ⚠ No `updater:*` permission in any
        // capability, so no page — the shell's own or the cloud app — can start a download.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            shell_ready,
            get_settings,
            save_settings,
            get_status,
            read_logs,
            create_diagnostics_bundle,
            open_log_folder,
            take_pending_view,
            take_pending_deep_link,
            resolve_server_url,
            open_lgr,
            print_lgr,
            check_for_updates,
            update_not_now,
            update_notice,
            way_back,
            go_back,
            go_back_alone,
            go_back_call_off,
            go_back_close_window,
            install_update,
            rotate_desktop_key,
            discover_servers,
            probe_server,
            enroll_desktop,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let log_dir = paths::log_dir(&handle).unwrap_or_else(|_| std::env::temp_dir());
            let logger = logs::Logger::new(log_dir);
            logger.info(&format!(
                "LGR Desktop {} starting on {} {}",
                app.package_info().version,
                std::env::consts::OS,
                std::env::consts::ARCH
            ));
            // lgr#1752: the shell before may have left for its installer after this one's first look. Nothing is open yet.
            #[cfg(windows)]
            if leaves_for_an_installer() {
                std::process::exit(0);
            }
            // lgr#1014 — the desktop's own Proxy override, in force before the first call it carries.
            // `settings::save` keeps it in step after this.
            if let Err(e) = sysproxy::set_override(&settings::load(&handle).proxy) {
                logger.warn(&format!("system proxy: the Proxy override setting is not a proxy address ({e}) and is not used"));
            }
            // lgr#1014 — where the way out for the shell's own calls is read from, and what it says:
            // the first thing to check when a till behind a corporate proxy cannot reach its server.
            logger.info(&format!("system proxy: {}", sysproxy::describe()));
            let st = AppState::new(logger);
            if let Some(v) = requested_view {
                if let Ok(mut pending) = st.pending_view.lock() {
                    *pending = Some(v);
                }
            }
            app.manage(st);
            // lgr#1014 — the proxy floor's two lines: a proxy passed over, and one carrying calls again.
            let log_to = handle.clone();
            sysproxy::set_log(move |level, line| {
                if let Some(st) = log_to.try_state::<AppState>() {
                    st.logger.line(level, line);
                }
            });
            #[cfg(unix)]
            quit_on_signals(&handle);

            // FR-20.31 — before anything below talks to the server.
            restore_master_pin(&handle);
            // FR-20.30 — a rotation the master announces is taken up within the hour.
            follow_ca_rotations(&handle);

            build_tray(&handle)?;
            // FR-14.7: the uninstaller of the per-user build takes the entry with it.
            login_item::restore(&handle);

            // A deep link that launched the app (Windows and Linux deliver it as an argument).
            if let Some(link) = std::env::args().find(|a| a.starts_with("lgr://")) {
                handle_deep_link(&handle, &link);
            }
            // …or that a second start brought before the state was there.
            let early = EARLY.lock().unwrap_or_else(|p| p.into_inner()).take();
            if let Some(argv) = early {
                second_start(&handle, argv);
            }
            // …and any that arrive while it runs (how macOS always delivers them).
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let h = handle.clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        handle_deep_link(&h, url.as_str());
                    }
                });
            }

            // FR-14.16 / AC 8 — after autostart, the POS is on screen without anyone touching
            // it. ⚠ Only when the setting is on AND no `--view=` or deep link already decided
            // where this launch should land: a person who opened Settings from the tray must
            // not have the cloud app thrown over the top of it.
            //
            // #1526: and after an update on a till that showed the app when it began, whatever the
            // setting. ⚠ `--view=` does not stop that one: the installer starts the new version with
            // the arguments of the old one (`install::nsis_args`), so it is no person's word there.
            let at_start = settings::load(&handle);
            let reopened = shown_before_update(&handle, &at_start.server_url);
            if reopened {
                handle.state::<AppState>().logger.info("lgr-web: it was open when the update began; opening it again");
            }
            let opens_window = reopened || (at_start.open_lgr_on_launch && requested_view.is_none());

            // FR-14.28 / lgr#999 — the crash-loop count is the start guard's, at the top of `main()`
            // (`start_guard`), and cleared at `shell_ready`.

            restore_refusal(&handle);
            // FR-20 B59: before a bridge opens, so that no installer finds a till with nobody to answer.
            outside::watch(&handle);
            // FR-20.131: a version that is fetched and waits installs here, before the till's window and before a
            // bridge opens. Every other start opens the till at once, on this thread, as it always did. One that finds an
            // installer at work has left (`leaves_for_an_installer`).
            let (h, again) = (handle.clone(), handle.clone());
            // Its question may have told of a turn of this till's own, which refuses.
            let before = move || restore_refusal(&again);
            let after = move || start_install::GATE.opens(opens_window, |window| open_the_till(&h, window));
            match start_install::due_here(&handle, stored_registered()) {
                Ok(version) => start_install::begin(&handle, version, opens_window, before, after),
                Err(why) => {
                    handle.state::<AppState>().logger.info(&format!("update at the start: none ({why})"));
                    open_the_till(&handle, opens_window);
                }
            }

            handle.state::<AppState>().logger.info("setup complete");
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // ⚠ This fires for EVERY window, and the two must be handled differently.
                //
                // `main` hides and keeps running in the tray (FR-14.6), taking `lgr-web` with
                // it — a hidden window holding a signed-in cloud session is how a till shows
                // the previous shift's user.
                //
                // `lgr-web` closing is just the person closing the app window: it is DESTROYED,
                // never hidden. Hiding it and preventing the close —
                // which is what this handler did to every window — left exactly the signed-in
                // hidden webview the rule above exists to prevent, and it could never be
                // reopened because `web::open` would find it and merely focus it.
                //
                // ⚠ #1671: either way its page is asked first, or a cart in it is gone without a word.
                let app = window.app_handle();
                let what = if window.label() == web::WEB_LABEL { closing::What::Lgr } else { closing::What::Main };
                api.prevent_close();
                if !web::person_closes(app, what) {
                    person_closed(app, what);
                }
            }
        })
        .build(tauri::generate_context!())
        .map(|app| {
            app.run(|handle, event| {
                if let tauri::RunEvent::Exit = event {
                    leave_if_ephemeral(handle);
                    // The last line a clean exit writes: a log that ends without it was killed.
                    if let Some(st) = handle.try_state::<AppState>() {
                        st.logger.info("exited cleanly");
                    }
                }
            })
        });

    if let Err(e) = result {
        let msg = format!("Application failed to start: {e}");
        eprintln!("{msg}");
        fallback_log(&msg);
        #[cfg(target_os = "windows")]
        windows_message_box(&msg);
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    // FR-14.6 — five items, in this order.
    // ⚠ `_item`, because the command below is also called `open_lgr` and a local binding would
    // shadow it inside the menu-event closure.
    let open_lgr_item = MenuItem::with_id(app, "open-lgr", "Open LGR", true, None::<&str>)?;
    let overview = MenuItem::with_id(app, "overview", "Overview", true, None::<&str>)?;
    // ⚠ Disabled until FR-14.28 ships the updater. A menu item that silently does nothing is
    // worse than one that is visibly not ready yet.
    let updates = MenuItem::with_id(app, "check-updates", "Check for updates", false, None::<&str>)?;
    let open_logs = MenuItem::with_id(app, "open-logs", "Open logs folder", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open_lgr_item, &overview, &updates, &open_logs, &quit_item])?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("LGR Desktop")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            // FR-14.13 — the tray's Open LGR opens the window directly. It is the item a till
            // operator uses, and routing it through the Overview would mean two clicks to get
            // back to the screen they were just looking at.
            "open-lgr" => {
                // ⚠ On a thread, for the same reason the command is `async`: this callback runs ON
                // the event loop, and `WebviewWindowBuilder::build()` needs the event loop to make
                // the window — so building here would wait for a thread that is waiting for us.
                //
                // ⚠ The `setup` call below is the one exception and stays direct: it runs BEFORE
                // the event loop exists, where there is nothing to dispatch to and a spawned
                // thread would block instead.
                let app = app.clone();
                std::thread::spawn(move || {
                    if let Err(e) = open_lgr_blocking(&app) {
                        app.state::<AppState>().logger.error(&format!("open_lgr: {e}"));
                        show_main(&app, Some("overview"));
                    }
                });
            }
            "overview" => show_main(app, Some("overview")),
            "open-logs" => {
                if let Ok(dir) = paths::log_dir(app) {
                    let _ = open_in_os(app, &dir.to_string_lossy());
                }
            }
            // (with nothing open it quits right here, as a signal does; `quit` itself asks nobody)
            "quit" if !web::person_closes(app, closing::What::Quit) => quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // Left click opens the Overview (FR-14.6).
            if let TrayIconEvent::Click { button: MouseButton::Left, .. } = event {
                show_main(tray.app_handle(), Some("overview"));
            }
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

/// `--verify-update <installer> <installer.sig> <version>` — prints one JSON line, exits 0 only
/// when a till would install this file.
///
/// ⚠ No `AppHandle`, like `--status-json`: it runs on a CI runner where no window can open.
fn verify_update_cli(rest: &[String]) -> i32 {
    let print = |ok: bool, detail: serde_json::Value| {
        // ⚠ `writeln!`, not `println!`: the release build is a GUI-subsystem program, and a caller
        // that does not wait for it (PowerShell's `& exe`) closes the pipe — `println!` then
        // PANICS, which is how 0.1.6's first release run died. A lost answer must still leave the
        // exit code meaning what it says, and the caller requires the JSON verdict anyway.
        use std::io::Write;
        let line = serde_json::json!({ "ok": ok, "keyPinned": install::pubkey().is_some(), "detail": detail });
        let _ = writeln!(std::io::stdout(), "{line}");
        if ok { 0 } else { 1 }
    };
    let [installer, sig, version] = rest else {
        return print(false, "usage: --verify-update <installer> <installer.sig> <version>".into());
    };
    let bytes = match std::fs::read(installer) {
        Ok(b) => b,
        Err(e) => return print(false, format!("cannot read {installer}: {e}").into()),
    };
    let signature = match std::fs::read_to_string(sig) {
        Ok(s) => s,
        Err(e) => return print(false, format!("cannot read {sig}: {e}").into()),
    };
    match install::verify_installer(&bytes, &signature, version, &std::env::temp_dir()) {
        Ok(proven) => print(true, serde_json::json!({ "platform": install::platform(), "verified": proven })),
        Err(e) => print(false, e.into()),
    }
}

/// `--status-json` without a Tauri app: read the settings file from the same non-roaming location
/// the app uses and print what can be known.
///
/// ⚠ It must not construct an `AppHandle`, because the point is to answer on a machine where the
/// app will not start.
fn print_status_without_app() {
    let dir = local_data_dir_without_app();
    let s = dir.as_deref().map(settings::load_from).unwrap_or_default();
    let log_path = dir
        .as_ref()
        .map(|d| d.join("logs").join("lgr-desktop.log").to_string_lossy().to_string())
        .unwrap_or_default();
    // ⚠ The registration IS knowable here, and reporting it as `not_registered` was a lie this
    // path used to tell. `registration_status()` takes no `AppHandle` — it reads the non-roaming
    // identity directory, which is resolved from environment variables alone — so the only thing
    // the missing app costs is the LIVE state: the server link, which nothing has probed, and the
    // update check, which needs a network call.
    //
    // It mattered because `--status-json` is the interface C15's harness and C17's guest drivers
    // read INSTEAD of scraping screens. A lane's `register` check would have read `not_registered`
    // from a till that had just enrolled successfully, and the obvious conclusion — "enrollment is
    // broken" — would have been wrong.
    let reg = registration_status();
    let server_pin = status_pin(&s.server_url, s.master.as_ref());
    let st = status::Status {
        schema_version: status::SCHEMA_VERSION,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        os: status::OsInfo::current(),
        server_url: s.server_url,
        desktop_name: s.desktop_name,
        registration: reg.registration,
        // ⚠ `fiscal` is empty and `devices` is not: the ASSIGNMENT is on disk, while per-device
        // port and state exist only inside a running bridge. An empty `fiscal` from this path
        // therefore means "not running", which is exactly what it should mean.
        bridge: status::Bridge { supported: true, devices: reg.devices, fiscal: vec![] },
        autostart: s.autostart,
        open_lgr_on_launch: s.open_lgr_on_launch,
        log_path,
        // ⚠ These two stay at "not measured", because they genuinely are: nothing has probed the
        // server and nothing has asked the hub for a manifest.
        server_link: "unknown".into(),
        update: status::Update { required: reg.update_required, ..status::Update::default() },
        key_storage: reg.key_storage.as_str().into(),
        clock_skew_ms: reg.clock_skew_ms,
        assignment: reg.assignment,
        server_pin,
        org_moved: None,
    };
    // One line, so every consumer can capture it (see `status`).
    println!("{}", serde_json::to_string(&st).unwrap_or_else(|_| "{}".into()));
}

/// The same non-roaming directory `paths::local_dir` resolves, without an app handle.
fn local_data_dir_without_app() -> Option<std::path::PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("LOCALAPPDATA").map(|p| std::path::PathBuf::from(p).join("com.lgr.desktop"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME")
            .map(|h| std::path::PathBuf::from(h).join("Library/Application Support/com.lgr.desktop"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::env::var_os("XDG_DATA_HOME")
            .map(std::path::PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".local/share"))
            })
            .map(|p| p.join("com.lgr.desktop"))
    }
}

/// The folder `paths::log_dir` resolves, without an app handle: `logs` in the local folder, except
/// on macOS, where Tauri keeps logs in `~/Library/Logs/<identifier>`.
fn log_dir_without_app(local: &std::path::Path) -> std::path::PathBuf {
    if cfg!(target_os = "macos") {
        if let Some(home) = std::env::var_os("HOME") {
            return std::path::PathBuf::from(home).join("Library/Logs").join(rollback::APP_IDENTIFIER);
        }
    }
    local.join("logs")
}

/// lgr#1752: whether this start leaves for an installer at work (`keeper::leaves`).
#[cfg(windows)]
fn leaves_for_an_installer() -> bool {
    let Some(dir) = local_data_dir_without_app() else { return false };
    let logger = logs::Logger::new(log_dir_without_app(&dir));
    keeper::leaves(&dir, env!("CARGO_PKG_VERSION"), install::can_install_at_start(), &logger)
}

/// lgr#999 — the start guard: count this start while the running version is an update on trial,
/// and on the third start in a row that has not reached the UI, put the last known good version
/// back with its kept installer, or say why that cannot be done. `update::UpdateState::on_start`
/// decides; this acts.
///
/// ⚠ HERE, before the builder and every plugin: a build that dies in a plugin's init or in `setup`
/// never reaches anything later, and those are exactly the starts to count. So there is no app to
/// ask: the folders and the settings are found the way `--status-json` finds them.
///
/// ⚠ Never in the way of a start. A panic in here is caught, and the start goes on as if the guard
/// had not run.
fn start_guard() {
    if std::panic::catch_unwind(start_guard_inner).is_err() {
        fallback_log("start guard: it failed; starting as usual");
    }
}

/// How long the guard waits for the hub to take a crash-loop report before the start goes on.
const EARLY_REPORT_WAIT: std::time::Duration = std::time::Duration::from_secs(12);
/// Each of its two requests' own deadline (the token, then `PUT /self`).
const EARLY_REPORT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// The installer of a crash loop's way back, by `start`, and what goes before it: it closes this shell before the shell comes
/// to anything else. Where none runs, that is undone.
fn start_way_back(dir: &std::path::Path, running: &str, logger: &logs::Logger, start: impl FnOnce() -> Result<u32, String>) -> Result<u32, String> {
    // lgr#1752: the keeper beside it from its first moment, as `install::spawn_installer_if`.
    #[cfg(windows)]
    let keeper = keeper::begin_ahead(dir);
    #[cfg(windows)]
    if let Some(e) = keeper.missing() {
        logger.warn(&format!("update: no keeper beside the installer ({e})"));
    }
    #[cfg(not(windows))]
    let _ = logger;
    // #1526: the version gone back to shows the app again, if it was shown when this one came.
    let window = reopen::path_in(dir);
    let was = reopen::hand_back(&window, running);
    let started = start();
    #[cfg(windows)]
    keeper.settle(started.is_ok());
    if started.is_err() {
        reopen::not_handed_back(&window, was);
    }
    started
}

fn start_guard_inner() {
    let Some(dir) = local_data_dir_without_app() else { return };
    // ⚠ A second launch hands over to the running instance and exits in the single-instance
    // plugin: it is no start of this version, whatever happens to it.
    if rollback::another_instance_running() {
        return;
    }
    let running = env!("CARGO_PKG_VERSION");
    let now = update::now_unix();
    let state_path = update::state_path(&dir);
    let tail = install::rollback_tail();
    let env = update::StartEnv {
        may_self_install: update::detect_install_kind_here().may_self_install(),
        can_roll_back: tail.is_some(),
        beside: beside::here().is_some(),
    };
    let verify = install::Pinned { scratch: dir.clone() };
    let mut to_run: Option<rollback::KeptInstaller> = None;
    // ⚠ Read before this start writes it. The name goes only when a version is proven here.
    let anew = update::read_state(&state_path).attempting.is_empty();
    let guard = update::change_state_at(&state_path, |s| {
        s.on_start(
            running,
            env,
            |fallback| {
                if let Some(kept) = beside::here() {
                    return beside::proven_here(&kept, fallback);
                }
                let Some(tail) = tail else { return Err(update::KeptError::Missing) };
                let kept = rollback::Kept::new(dir.clone(), tail);
                to_run = Some(rollback::verified_for_rollback(&kept, fallback, &verify)?);
                Ok(())
            },
            now,
        )
    });
    if guard == update::Guard::Proven {
        return;
    }

    let logger = logs::Logger::new(log_dir_without_app(&dir));
    if anew {
        if let Err(e) = check::begins_anew(&dir) {
            logger.warn(&format!("update: {e}; what an earlier trial of {running} left stands"));
        }
    }
    if env.beside && !matches!(guard, update::Guard::Beside { .. }) && update::read_state(&state_path).refuses(running) {
        beside::not_gone(&update::turn_path(&dir), running, "the version before is not proven");
    }
    match guard {
        update::Guard::Proven => {}
        update::Guard::Trial(n) => logger.info(&format!(
            "update: {running} is on trial: start {n} in a row without the UI yet (a crash loop at {})",
            update::CRASH_LOOP_LIMIT
        )),
        update::Guard::RolledBack { from } => logger.warn(&format!(
            "update: {running} is back in place of {from}, which crash-looped here; {from} is not installed again until a newer version appears (lgr#999)"
        )),
        update::Guard::RollBack { fallback, starts } => {
            logger.error(&format!(
                "update: {running} crash-looped ({starts} starts in a row without the UI); going back to {fallback} with its kept installer (lgr#999)"
            ));
            // B56 (the protocol's section 6): a turn kept here keeps this installer too, its file before
            // the spawn and its process right after, so the version gone back to knows when it ended.
            let turn_file = update::turn_path(&dir);
            let turn = update::read_turn(&turn_file).held.map(|h| h.turn);
            // It also stamps the turn, so that a boot counts only from this spawn. ⚠ Not on disk: no
            // installer under a kept turn (#1418 mend 1, ruling 1); the crash loop is reported instead.
            let kept = match (&turn, &to_run) {
                (Some(turn), Some(k)) => install::keep_installer_path(&turn_file, turn, &k.installer.display().to_string()),
                _ => Ok(()),
            };
            let started = start_way_back(&dir, running, &logger, || match (&to_run, kept) {
                (Some(k), Ok(())) => rollback::run_installer(&k.installer),
                (Some(_), Err(e)) => Err(format!("installer_not_started: {e}")),
                (None, _) => Err("installer_not_started: none was verified".into()),
            });
            match started {
                Ok(pid) => {
                    if let Some(turn) = &turn {
                        if let Err(e) = install::keep_installer(&turn_file, turn, install::procs::identify(pid)) {
                            install::installer_not_kept(&|m| logger.warn(&format!("update: {m}")), turn, pid, &e);
                        }
                    }
                    logger.warn(&format!(
                        "update: the installer of {fallback} is running (pid {pid}, {}); exiting for it",
                        rollback::INSTALLER_ARGS.join(" ")
                    ));
                    std::process::exit(0);
                }
                Err(e) => {
                    logger.error(&format!("update: the installer of {fallback} could not be started ({e}); the crash loop is reported instead"));
                    update::change_state_at(&state_path, |s| s.rollback_not_started(running, now));
                }
            }
        }
        update::Guard::Beside { fallback, starts, first } => {
            let why = if first { format!("crash-looped ({starts} starts in a row without the UI)") } else { "was gone back from on this till".into() };
            logger.warn(&format!("update: {running} {why}: starting {fallback}, kept beside it, and leaving (FR-20.145)"));
            let started = beside::here().ok_or("it is gone".to_string()).and_then(|k| beside::start(&k, till_object::in_use::program_data(), std::env::args_os().skip(1), |m| logger.warn(&format!("update: {m}"))));
            match started {
                Ok(()) => {
                    reopen::hand_back(&reopen::path_in(&dir), running);
                    std::process::exit(0);
                }
                Err(e) => {
                    logger.error(&format!("update: {fallback} could not be started ({e}): {running} starts"));
                    if first {
                        update::change_state_at(&state_path, |s| s.rollback_not_started(running, now));
                    }
                    beside::not_gone(&update::turn_path(&dir), running, &e);
                }
            }
        }
        update::Guard::ReportOnly { reason, starts } => logger.error(&format!(
            "update: {running} crash-looped ({starts} starts in a row without the UI) and is not rolled back: {reason}; the hub is told (lgr#999)"
        )),
    }
    report_early(&dir, &state_path, running, &logger);
}

/// lgr#999 — the crash loop of the running build, told to the hub before the build starts: it may
/// never get as far as presence, which carries every other report. Bounded (`EARLY_REPORT_WAIT`),
/// and only while the build is on trial (`report_due_at_start`), so a till that starts offline is
/// held up only while it is crash-looping anyway.
///
/// ⚠ The thread never logs: the app's own logger takes over the same files once this returns.
fn report_early(dir: &std::path::Path, state_path: &std::path::Path, running: &str, logger: &logs::Logger) {
    let Some(report) = update::read_state(state_path).report_due_at_start(running) else { return };
    if !stored_registered() {
        return;
    }
    let s = settings::load_from(dir);
    // A paired master is trusted by its pinned CA, and the app has not restored it yet.
    if let Some(m) = s.master.as_ref() {
        pin_master(m);
    }
    let trial = check::trial_word_in(dir, running, update::now_unix());
    let (server, version, path) = (s.server_url, running.to_string(), state_path.to_path_buf());
    // B56 (row 93): every report carries its number, kept beside the state.
    let seq = update::next_seq_at(state_path.parent().unwrap_or(dir));
    let back = way_back::offered_in(dir, running).ok();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let sent = enroll::report_recovery(&server, &version, &report, seq, trial.as_ref(), back.as_deref(), EARLY_REPORT_TIMEOUT);
        if matches!(sent, Ok(true)) {
            update::change_state_at(&path, |st| st.report_delivered(&report));
        }
        let _ = tx.send(sent);
    });
    match rx.recv_timeout(EARLY_REPORT_WAIT) {
        Ok(Ok(true)) => logger.info("update: the hub has the crash-loop report"),
        Ok(Ok(false)) => logger.warn("update: the hub did not take the crash-loop report; presence sends it again"),
        Ok(Err(e)) => logger.warn(&format!("update: the crash-loop report did not reach the hub ({e}); it is sent again")),
        Err(_) => logger.warn("update: the hub did not answer the crash-loop report in time; it is sent again"),
    }
}

/// Last-resort log when the app could not start, so `windows_subsystem = "windows"` hiding stderr
/// does not turn a startup failure into silence.
fn fallback_log(msg: &str) {
    if let Some(dir) = local_data_dir_without_app() {
        let _ = std::fs::create_dir_all(&dir);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("startup-error.log"))
        {
            let _ = writeln!(f, "[{}] {msg}", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"));
        }
    }
}

#[cfg(target_os = "windows")]
fn windows_message_box(msg: &str) {
    use std::ffi::CString;
    let text = CString::new(msg).unwrap_or_default();
    let title = CString::new("LGR Desktop Error").unwrap_or_default();
    unsafe {
        extern "system" {
            fn MessageBoxA(
                hwnd: *mut std::ffi::c_void,
                text: *const i8,
                caption: *const i8,
                utype: u32,
            ) -> i32;
        }
        MessageBoxA(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), 0x10);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #1470: the Install button's body, run as Tauri runs an async command (a task on its runtime,
    /// a tokio worker), may wait for the updater plugin as `install::install` does. On 0.1.18 the
    /// body ran in the task itself and `block_on` panicked there: nothing installed.
    /// #1540: the glue of a word decided: the printer opens, and the turn given back goes on the bridges,
    /// before the turn's file is written; here that write fails, and both happened all the same.
    #[test]
    fn a_word_decided_opens_the_printer_before_the_disk() {
        let nowhere = std::env::temp_dir().join(format!("lgr-1540-nodir-{}", std::process::id())).join("turn-state.json");
        for (step, runs, no_installer, open, gives) in [
            (update::HeldStep::Confirmed, "1.2.2", false, true, true),
            (update::HeldStep::Installing, "1.2.2", true, true, true),
            (update::HeldStep::Installing, "1.2.3", true, true, false),
            (update::HeldStep::Installing, "1.2.2", false, false, false),
        ] {
            let bridge = bridge::BridgeState::default();
            bridge.hold_now();
            let mut held = update::HeldTurn::confirmed("T1", "1.2.3", 0);
            held.step = step;
            let (next, saved) = update::change_turn_at(&nowhere, |t| {
                t.held = Some(held);
                let next = back_desk::decide_and_open(t, &bridge, runs, "", |_| no_installer, 1);
                assert_eq!(bridge.command_runs(), open, "{step:?} {runs}: before the save");
                next
            });
            assert!(saved.is_err());
            assert_eq!(matches!(next, update::Next::Say(_)), open, "{step:?} {runs}");
            assert_eq!(bridge.gives().as_deref(), gives.then_some("T1"), "{step:?} {runs}");
        }
    }

    #[test]
    fn the_install_buttons_body_may_block_on_the_updater() {
        let command = tauri::async_runtime::spawn(off_the_runtime(
            "install_update",
            || Ok(install::wait_for(async { "installing" })),
            |m| panic!("nothing is said: {m}"),
        ));
        let answer = tauri::async_runtime::block_on(command).expect("the command's task panicked");
        assert_eq!(answer, Ok("installing"));
    }

    /// #1470: a panic in the body is said in the till's log with the command's name, and the command
    /// answers `shell_fault`, never an IPC promise left unsettled nor the runtime's "task N panicked".
    #[test]
    fn a_panic_in_the_install_buttons_body_is_said_and_answered_in_words() {
        let heard = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let log = heard.clone();
        let command = tauri::async_runtime::spawn(off_the_runtime(
            "install_update",
            || -> Result<(), String> { panic!("in the install") },
            move |m| log.lock().unwrap().push(m.to_string()),
        ));
        let answer = tauri::async_runtime::block_on(command).expect("the command's task panicked");
        assert_eq!(answer, Err("shell_fault: install_update".to_string()));
        assert_eq!(*heard.lock().unwrap(), ["install_update: stopped on a fault inside the shell, a panic: in the install"]);
    }

    /// #1470: the command the Overview's Install button calls runs its body through `off_the_runtime`,
    /// and every `async fn` command runs its body off the runtime's workers. No `tauri::test` mock app
    /// here: the commands take the concrete `AppHandle` (Wry), and `install_update`'s body needs the
    /// shell's state. So the source is pinned: the 0.1.18 shape (the body called in the async task) fails.
    #[test]
    fn every_async_command_runs_its_body_off_the_runtime() {
        let src = include_str!("main.rs");
        let lines: Vec<&str> = src.lines().collect();
        let no_space = |s: &[&str]| s.concat().chars().filter(|c| !c.is_whitespace()).collect::<String>();
        let mut seen = Vec::new();
        for (i, line) in lines.iter().enumerate() {
            let line = line.trim();
            assert!(!line.starts_with("#[tauri::command(async)]"), "line {}: a plain fn run inside the async task", i + 1);
            if line != "#[tauri::command]" || !lines[i + 1].starts_with("async fn ") {
                continue;
            }
            let end = (i + 1..lines.len()).find(|&j| lines[j].trim_end() == "}").expect("the command's end");
            let body = no_space(&lines[i + 1..=end]);
            let name = lines[i + 1]["async fn ".len()..].split('(').next().unwrap().to_string();
            assert!(body.contains("spawn_blocking(") || body.contains("off_the_runtime("), "`{name}` runs its body in the async task");
            seen.push(name);
        }
        for name in ["open_lgr", "print_lgr", "install_update", "discover_servers", "probe_server", "enroll_desktop"] {
            assert!(seen.iter().any(|s| s == name), "{name} is not an async command any more: {seen:?}");
        }
        let start = lines.iter().position(|l| l.starts_with("async fn install_update(")).expect("install_update");
        let end = (start..lines.len()).find(|&j| lines[j].trim_end() == "}").unwrap();
        let body = no_space(&lines[start..=end]);
        assert!(
            body.contains("off_the_runtime(\"install_update\",move||install_update_blocking(&app,&version),"),
            "install_update calls its blocking body only through off_the_runtime: {body}"
        );
        assert_eq!(body.matches("install_update_blocking(").count(), 1, "{body}");
    }

    /// #1470: a panic in a tick of the update loop is said with its step, and the next tick runs after
    /// its wait. Before, it ended the loop's thread: no automatic update, no kept promise, no way back
    /// until a restart.
    #[test]
    fn a_panic_in_a_tick_of_the_update_loop_is_said_and_the_next_tick_runs() {
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let said = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let (st, heard) = (stop.clone(), said.clone());
        let looped = std::thread::spawn(move || {
            let (mut ticks, mut waits) = (0, 0);
            tick_loop(
                &st,
                |step| {
                    ticks += 1;
                    step.set("the way back");
                    if ticks == 1 {
                        panic!("in the way back");
                    }
                    st.store(true, std::sync::atomic::Ordering::SeqCst);
                },
                || waits += 1,
                |e| heard.lock().unwrap().push(e.to_string()),
            );
            (ticks, waits)
        });
        let (ticks, waits) = looped.join().expect("a panic in a tick ended the update loop");
        assert_eq!(ticks, 2, "the tick after the panic ran");
        assert_eq!(waits, 2, "a panicked tick waits too: never a tight loop of panics");
        assert_eq!(*said.lock().unwrap(), ["a panic at the way back: in the way back"]);
    }

    /// FR-14.19, #328 — the whole rule, as roomler tests `should_self_unenroll`.
    /// #1526: `reopen.rs` holds the rule; this holds where the shell asks it, in the source (no app here).
    #[test]
    fn a_start_an_update_made_opens_the_app_and_each_way_out_keeps_its_word() {
        let src = include_str!("main.rs").replace("\r\n", "\n");
        let body = |name: &str| {
            let at = src.find(&format!("\nfn {name}(")).expect(name);
            src[at..at + src[at..].find("\n}\n").expect(name)].to_string()
        };
        let main = body("main");
        assert!(main.contains("let opens_window = reopened || (at_start.open_lgr_on_launch && requested_view.is_none());"), "the start opens it");
        assert!(main.contains("open_the_till(&handle, opens_window);") && main.contains("GATE.opens(opens_window, |window| open_the_till(&h, window));"), "after an install put off too (FR-20.131)");
        assert!(body("shown_before_update").contains("stored_registered() && reopen::after_update("), "never on a till with no pairing");
        assert!(body("keep_window").contains("if !UI_UP.load(SeqCst) || RESTARTING.load(SeqCst) {\n        return;"), "an update's own closing is no word");
        assert!(body("keep_window").contains("KEEPING.lock()") && body("keep_window").contains("if open && app.state::<AppState>().stop.load(SeqCst) {\n        return;"), "no 'open' after a quit's word");
        let quit = body("quit");
        let closed = quit.find("\n    keep_window(app, false);").expect("a person closed it");
        assert!(quit.find("\n    prepare_exit(app);").is_some_and(|n| n < closed), "after the reporter is told to stop, or it keeps 'open' again");
        assert!(body("start_turn_reporter").contains("keep_window(&handle, open);"));
        let guard = body("start_guard_inner");
        let beside = guard.find("                Ok(()) => {\n                    reopen::hand_back(").expect("the one beside");
        assert!(guard[beside..].find("std::process::exit(0)").is_some_and(|n| n < 150), "handed back right before it exits for the one beside");
    }

    /// ⚠ All of it stands before the installer starts, which closes this shell; and none of it where it does not start.
    #[test]
    fn a_crash_loop_s_way_back_has_its_keeper_and_its_word_before_its_installer() {
        let d = std::env::temp_dir().join(format!("lgr-1752-back-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let window = reopen::path_in(&d);
        let of = |version: &str| reopen::Shown { version: version.into(), server: "https://x".into(), open: true };
        let logger = logs::Logger::new(d.join("logs"));
        for (answer, kept, off) in [(Err("installer_not_started: 5".to_string()), "0.1.18", true), (Ok(7), "0.1.19", false)] {
            let _ = std::fs::remove_file(logger.path());
            reopen::keep(&window, &of("0.1.18")).unwrap();
            let did = start_way_back(&d, "0.1.19", &logger, || {
                assert_eq!(reopen::read(&window), Some(of("0.1.19")));
                assert_eq!(d.join("lgr-desktop-updating.exe").is_file(), cfg!(windows));
                answer.clone()
            });
            assert_eq!((did, reopen::read(&window)), (answer, Some(of(kept))));
            let log = std::fs::read_to_string(logger.path()).unwrap_or_default();
            assert_eq!(log.contains("keeper: called off, no installer runs"), off && cfg!(windows), "{log}");
        }
        #[cfg(windows)]
        keeper::remove_soon(&d);
        #[cfg(not(windows))]
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn an_ephemeral_desktop_leaves_only_on_a_real_shutdown() {
        // (ephemeral, registered, started, restarting) → unregister?
        let cases = [
            ((true, true, true, false), true),
            ((false, true, true, false), false), // a permanent till never removes itself
            ((true, false, true, false), false), // nothing registered to remove
            ((true, true, false, false), false), // a second instance handing over to the first
            ((true, true, true, true), false),   // restarting into an update or a re-point
        ];
        for ((ephemeral, registered, started, restarting), leaves) in cases {
            assert_eq!(
                should_unregister(ephemeral, registered, started, restarting),
                leaves,
                "ephemeral={ephemeral} registered={registered} started={started} restarting={restarting}"
            );
        }
    }
}
