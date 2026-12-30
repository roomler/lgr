//! Registering the supervisor with the OS (FR-20 plan step P1-1): `lgr-server service install`,
//! `uninstall`, and `run` (what the OS starts).
//!
//! - **Windows:** the service `LGRServer`, as the virtual account `NT SERVICE\LGRServer`, automatic,
//!   started again 5 s after every crash and every non-crash failure, as systemd does (the owner's
//!   ruling of 2026-12-17: 5 s / 30 s / 60 s cost a way back on Windows 65 s against Ubuntu's 7.5 s). The data directory is readable by the service, SYSTEM and the
//!   administrators alone (FR-20.14), and the service may modify it.
//! - **Linux:** `lgr-server.service`, `User=lgr`, `Restart=always`, and `RestartPreventExitStatus=7 8`:
//!   a configuration error or a deliberate refusal is not retried by systemd either.
//! - **macOS:** the LaunchDaemon `ai.lgrai.server`, as `_lgrserver`, and beside it the update helper's
//!   (`launchd.rs`). `packaging/macos/` holds both, as `service install` writes them.
//!
//! The MSI (plan step P1-7) calls `service install --no-start` from a deferred custom action and
//! starts the service itself afterwards (roomler's `wix-perMachine`: a service started inside the
//! action fails the install with error 87). Installing again, as an upgrade does, updates the
//! service in place. Uninstalling leaves the data where it is: the database and the keys outlive a
//! reinstall. The Linux packages carry `packaging/linux/lgr-server.service`, the unit
//! `systemd_unit` writes, and never start anything themselves.
//!
//! B44 W5: the service manager's limit for a whole stop clears the longest stop the supervisor
//! makes, a stop that waits for each fiscal operation in flight (a Z report owing its float, up to
//! 1710 s) and then stops the database: on Linux the unit's `TimeoutStopSec` ([`UNIT_STOP_LIMIT`]),
//! which the update helper also writes in a drop-in for a master whose unit an older package laid
//! ([`keep_stop_limit`]); on Windows the wait hint the stopping service reports, with a checkpoint
//! that moves every [`STOP_REPORT_EVERY`] ([`report_stop`], [`SCM_STOP_LIMIT`]).

use anyhow::Result;
use std::path::Path;
use std::time::Duration;

/// B44 W5: systemd's limit for the whole stop of `lgr-server.service` (`TimeoutStopSec`). At it,
/// `KillMode=mixed` sends SIGKILL to every process of the service at once: the API mid-command,
/// `mongod` never asked to stop. Above the longest whole stop the supervisor makes on Linux,
/// `helper::whole_stop(config::api_fiscal_grace, mongod::GRACE)` = (5 + 1725 + 1725) + (5 + 30 + 30)
/// = 3520 s, with 80 s for what the supervisor does around its children (the ingresses, the last
/// kills, its own exit). `helper::LONGEST_STOP_SECS` stays above it; `helper.rs` tests the order.
/// 30 s until B44, which cut a stop that waited for a receipt.
pub const UNIT_STOP_LIMIT: Duration = Duration::from_secs(3600);

/// B44 W5: on Windows, how long the service says its stop may take, from the stop's control: the
/// wait hint it reports while STOP_PENDING is the time left to this. Above the longest whole stop the
/// supervisor makes under the SCM, where a child is ended at once after its grace (no console to
/// signal, `child.rs#stop`): (5 + 1725) + (5 + 30) = 1765 s, with 35 s to spare. Past it the service
/// reports nothing more, and a controller may judge the stop hung (the update helper's watch does,
/// `helper.rs#Watch`); the helper's own wait for a stop it asked, `pointer::HELPER_STOP_WAIT`, is above
/// it. 180 s with one checkpoint until B44.
pub const SCM_STOP_LIMIT: Duration = Duration::from_secs(1800);

/// B44 W5: how often a stopping service on Windows reports again, with the next checkpoint. The SCM
/// asks for a new checkpoint before the wait hint last given has passed: the hint is the time left to
/// [`SCM_STOP_LIMIT`], never shorter than this but at its very end.
pub const STOP_REPORT_EVERY: Duration = Duration::from_secs(5);

/// B44 W5: what a stopping service reports on Windows, from its stop's control until the stop ends
/// or [`SCM_STOP_LIMIT`] has passed: STOP_PENDING with checkpoints 1, 2, 3, ... every
/// [`STOP_REPORT_EVERY`], each with the time left to the limit as its wait hint. `report` says it
/// with a checkpoint and a wait hint, and answers `false` once the stop has ended (STOPPED was said):
/// nothing is reported after it. `clock` counts from the stop's control.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn report_stop(report: &mut dyn FnMut(u32, Duration) -> bool, clock: &mut dyn crate::helper::Clock) {
    let mut checkpoint = 0u32;
    loop {
        let Some(left) = SCM_STOP_LIMIT.checked_sub(clock.elapsed()).filter(|left| !left.is_zero()) else {
            tracing::warn!(secs = SCM_STOP_LIMIT.as_secs(), "the stop has run past its own limit: no further checkpoint");
            return;
        };
        checkpoint = checkpoint.saturating_add(1);
        if !report(checkpoint, left) {
            return;
        }
        clock.sleep(STOP_REPORT_EVERY.min(left));
    }
}

/// B44 W5: where the update helper writes the unit's stop limit on Linux, beside the unit (a drop-in
/// applies to the package's unit in `/lib/systemd/system` and to the one `service install` writes in
/// `/etc/systemd/system`).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const STOP_LIMIT_DROPIN: &str = "/etc/systemd/system/lgr-server.service.d/stop-limit.conf";

/// B44 W5: the drop-in's text: [`UNIT_STOP_LIMIT`] and, since #1421, [`UNIT_OPEN_FILES`], as the
/// unit says them, for a master whose unit an older package laid.
///
/// ⚠ systemd reads it only once it is made to (`daemon-reload`, which [`keep_stop_limit`] runs after
/// each write), and a descriptor limit reaches the service only when systemd next starts it: written
/// by the helper at its start, beside a service that runs already, `LimitNOFILE` holds from the
/// service's next start (an update's switch, a restart, a reboot). `TimeoutStopSec` holds from the
/// next stop.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn stop_limit_dropin() -> String {
    format!(
        "# Written by the LGR Server update helper at each of its starts (B44): the limit of a whole stop,\n\
         # which waits for each fiscal operation in flight, for a unit an older package laid; and (#1421)\n\
         # the limit of open descriptors, which a request the ingress holds takes one more of.\n\
         [Service]\n\
         TimeoutStopSec={}\n\
         LimitNOFILE={}\n",
        UNIT_STOP_LIMIT.as_secs(),
        UNIT_OPEN_FILES,
    )
}

/// B44 W6: whether `file` says the stop limit as [`keep_stop_limit`] writes it: what it compares
/// before it writes, and what the service reads at its start (`stop_limit.rs`), which may not write.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn stop_limit_kept(file: &Path) -> bool {
    std::fs::read_to_string(file).is_ok_and(|said| said == stop_limit_dropin())
}

/// B44 W5: the unit's stop limit for a master updated by a bundle, whose `lgr-server.service` is the
/// one its last package laid (an update moves the links and runs no package script): `file` written
/// with [`stop_limit_dropin`] and systemd made to read it again (`reload`, `daemon-reload`) when it
/// says otherwise or is missing, and left alone when it says the same. `true` when it was written. A
/// reload that fails takes the file away again, so the next start writes and reloads once more.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn keep_stop_limit(file: &Path, reload: &mut dyn FnMut() -> Result<()>) -> Result<bool> {
    use anyhow::Context;
    if stop_limit_kept(file) {
        return Ok(false);
    }
    let wanted = stop_limit_dropin();
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    let incoming = file.with_extension("conf.incoming");
    std::fs::write(&incoming, &wanted).with_context(|| format!("writing {}", incoming.display()))?;
    std::fs::rename(&incoming, file).with_context(|| format!("writing {}", file.display()))?;
    if let Err(e) = reload() {
        let _ = std::fs::remove_file(file);
        return Err(e.context("systemd did not read the unit again"));
    }
    Ok(true)
}

/// B44 W5: what `service uninstall` takes away of the stop limit (the package's `postrm` does the
/// same): `file`, then its folder when nothing else is in it, so an operator's drop-ins stay (an
/// `override.conf` beside ours). What is not there is no error.
#[cfg_attr(not(any(all(unix, not(target_os = "macos")), test)), allow(dead_code))]
pub fn remove_stop_limit(file: &Path) {
    let _ = std::fs::remove_file(file);
    if let Some(dir) = file.parent() {
        let _ = std::fs::remove_dir(dir);
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub const NAME: &str = "LGRServer";
pub const DISPLAY_NAME: &str = "LGR Server";
#[cfg_attr(not(windows), allow(dead_code))]
pub const DESCRIPTION: &str = "LGR on-premises master: the API, its database, and the link to lgrai.app";

/// The unit's limit of open descriptors (`LimitNOFILE=`, #1421), for the supervisor and its children
/// alike: the soft default of 1024 is near what a full hold of the ingress takes (256 held requests,
/// each its connection and a second descriptor of its socket, `ingress::ClientWatch`), beside the
/// connections that are not held, the API's and the database's.
pub const UNIT_OPEN_FILES: u32 = 65_536;

/// The systemd unit for `exe`, run as `user`.
#[cfg_attr(any(windows, target_os = "macos"), allow(dead_code))]
pub fn systemd_unit(exe: &Path, user: &str, data: &Path) -> String {
    format!(
        "[Unit]\n\
         Description={DISPLAY_NAME}\n\
         After=network-online.target\n\
         Wants=network-online.target\n\
         # FR-20.20: every start pulls in the update helper, which watches a new version run, and\n\
         # goes back to the previous one by itself if it does not. Otherwise it looks for an update,\n\
         # and exits at once when none is due.\n\
         Wants=lgr-server-update.service\n\
         # And the path unit the service wakes it by (P1-8c): the service user may touch the file it\n\
         # watches, and that only starts the helper, which reads nothing from it.\n\
         Wants=lgr-server-update.path\n\
         \n\
         [Service]\n\
         Type=simple\n\
         User={user}\n\
         Group={user}\n\
         ExecStart={exe} service run\n\
         Environment=LGR_SERVER_DATA={data}\n\
         # /run/lgr-server, owned by the service user: where the control socket lives.\n\
         RuntimeDirectory=lgr-server\n\
         RuntimeDirectoryMode=0750\n\
         Restart=always\n\
         RestartSec=5\n\
         # 7: the configuration is wrong. 8: it refused to start on purpose. Neither is fixed by a retry.\n\
         RestartPreventExitStatus=7 8\n\
         # SIGTERM to the supervisor alone, which stops its children in turn; at the limit, SIGKILL to all.\n\
         KillMode=mixed\n\
         # B44: a whole stop waits for each fiscal operation in flight, then stops the database: up to\n\
         # 3520 s. The update helper writes this limit in a drop-in too, for a unit an older package laid.\n\
         TimeoutStopSec={stop}\n\
         # #1421: a request the ingress holds keeps a second descriptor of its client's socket (its\n\
         # watch), so a full hold takes about 256 more than its connections: room above the 1024 default.\n\
         LimitNOFILE={files}\n\
         \n\
         [Install]\n\
         WantedBy=multi-user.target\n",
        exe = exe.display(),
        data = data.display(),
        stop = UNIT_STOP_LIMIT.as_secs(),
        files = UNIT_OPEN_FILES,
    )
}

/// macOS: the folders `service install` makes under `data`, each given (`give`) to the service's user with
/// its mode. ⚠ The package sets the owner of what it made, not of all below it: what the service made is its
/// own already, and what an administrator put there (`config/`) stays theirs, as with the Linux package.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn give_folders(data: &Path, give: &mut dyn FnMut(&Path, u32) -> Result<()>) -> Result<()> {
    give(data, 0o750)?;
    give(&data.join("keys"), 0o700)?;
    give(&data.join("run"), 0o755)
}

/// One folder's owner and mode. A folder only, and itself: what a link names is refused.
#[cfg(unix)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn give_folder(folder: &Path, uid: u32, gid: u32, mode: u32) -> Result<()> {
    use anyhow::Context;
    use std::os::unix::fs::{fchown, OpenOptionsExt, PermissionsExt};
    let open = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW).open(folder).with_context(|| format!("{} is not a folder of its own", folder.display()))?;
    fchown(&open, Some(uid), Some(gid)).with_context(|| format!("giving {} to the service's user", folder.display()))?;
    open.set_permissions(std::fs::Permissions::from_mode(mode)).with_context(|| format!("setting the mode of {}", folder.display()))
}

/// The LaunchDaemon for `exe`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn launchd_plist(exe: &Path, user: &str, data: &Path) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>ai.lgrai.server</string>
  <key>ProgramArguments</key>
  <array><string>{exe}</string><string>service</string><string>run</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>LGR_SERVER_DATA</key><string>{data}</string></dict>
  <key>UserName</key><string>{user}</string>
  <!-- A session of its own. In the system's, the PDF browser reaches the screen of whoever is signed in, and macOS 15 ends it. -->
  <key>SessionCreate</key><true/>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <!-- The most launchd honours; above it, it says 60 all the same. -->
  <key>ExitTimeOut</key><integer>{exit}</integer>
  <!-- As the systemd unit's LimitNOFILE: launchd's own is 256, and the database asks for 64000. -->
  <key>SoftResourceLimits</key>
  <dict><key>NumberOfFiles</key><integer>{files}</integer></dict>
  <key>HardResourceLimits</key>
  <dict><key>NumberOfFiles</key><integer>{files}</integer></dict>
</dict>
</plist>
"#,
        exe = crate::launchd::xml(&exe.display().to_string()),
        data = crate::launchd::xml(&data.display().to_string()),
        exit = crate::launchd::EXIT_LIMIT.as_secs(),
        files = UNIT_OPEN_FILES,
    )
}

#[cfg(windows)]
pub mod platform {
    use super::*;
    use anyhow::Context;
    use std::ffi::OsString;
    use std::time::Duration;
    use windows_service::service::{
        ServiceAccess, ServiceAction, ServiceActionType, ServiceControl, ServiceControlAccept, ServiceErrorControl,
        ServiceExitCode, ServiceFailureActions, ServiceFailureResetPeriod, ServiceInfo, ServiceStartType, ServiceState,
        ServiceStatus, ServiceType,
    };
    use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
    use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};
    use windows_service::{define_windows_service, service_dispatcher};

    const ACCOUNT: &str = r"NT SERVICE\LGRServer";

    /// Grant `who` the `rights` icacls spells, on `path`.
    fn icacls(path: &Path, args: &[&str]) -> Result<()> {
        let out = std::process::Command::new("icacls").arg(path).args(args).output().context("running icacls")?;
        if !out.status.success() {
            anyhow::bail!("icacls {} {:?}: {}", path.display(), args, String::from_utf8_lossy(&out.stdout));
        }
        Ok(())
    }

    pub fn install(data: &Path, start: bool) -> Result<()> {
        install_at(&std::env::current_exe()?, data, false, true)?;
        // FR-20.130: before the start, which may fail. What it could not write it says, and an install
        // never fails for it.
        crate::night_restart_windows::write_at_install();
        if start {
            start_service()?;
        }
        Ok(())
    }

    /// Start the service. One that runs already is started: `service install` again on a running server is no
    /// error.
    fn start_service() -> Result<()> {
        let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)?;
        match manager.open_service(NAME, ServiceAccess::START).and_then(|s| s.start::<&str>(&[])) {
            Ok(()) => Ok(()),
            // ERROR_SERVICE_ALREADY_RUNNING
            Err(windows_service::Error::Winapi(e)) if e.raw_os_error() == Some(1056) => Ok(()),
            Err(e) => Err(anyhow::Error::from(e).context("starting the service")),
        }
    }

    /// Register the service, or point it, at `exe`. `secure_data`: set the data directory's ACL too
    /// (a first install, `service install` by hand). A switch between versions leaves it alone:
    /// rewriting an inheritable ACL walks every file of the database and the uploads.
    pub fn install_at(exe: &Path, data: &Path, start: bool, secure_data: bool) -> Result<()> {
        let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE)
            .context("opening the service manager (run as an administrator)")?;
        let info = ServiceInfo {
            name: OsString::from(NAME),
            display_name: OsString::from(DISPLAY_NAME),
            service_type: ServiceType::OWN_PROCESS,
            start_type: ServiceStartType::AutoStart,
            error_control: ServiceErrorControl::Normal,
            executable_path: exe.to_path_buf(),
            launch_arguments: vec![OsString::from("service"), OsString::from("run")],
            dependencies: vec![],
            account_name: Some(OsString::from(ACCOUNT)),
            account_password: None,
        };
        // An upgrade installs again over the same service: it is brought up to date, not refused.
        let service = match manager.create_service(&info, ServiceAccess::CHANGE_CONFIG | ServiceAccess::START) {
            Ok(s) => s,
            // ERROR_SERVICE_EXISTS
            Err(windows_service::Error::Winapi(e)) if e.raw_os_error() == Some(1073) => {
                let s = manager.open_service(NAME, ServiceAccess::CHANGE_CONFIG | ServiceAccess::START).context("opening the service")?;
                s.change_config(&info).context("updating the service")?;
                s
            }
            Err(e) => return Err(anyhow::Error::from(e).context("creating the service")),
        };
        service.set_description(DESCRIPTION)?;
        service.update_failure_actions(failure_actions())?;
        service.set_failure_actions_on_non_crash_failures(true)?;

        // FR-20.14: readable only by the service account and administrators. ProgramData's own ACL
        // lets every user read, so the data directory does not inherit it: the service, SYSTEM
        // (S-1-5-18) and Administrators (S-1-5-32-544), named by SID so a localized Windows agrees.
        // ⚠ Only when asked: the update helper points the service at a version without ever writing
        // under the data directory, which the service account may change (AC 59).
        if secure_data {
            let keys = data.join("keys");
            std::fs::create_dir_all(&keys)?;
            for (dir, rights) in [(data, "M"), (keys.as_path(), "F")] {
                let service = format!("{ACCOUNT}:(OI)(CI){rights}");
                icacls(dir, &["/inheritance:r", "/grant:r", &service, "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F"])?;
            }
        }
        if start {
            service.start::<&str>(&[]).context("starting the service")?;
        }
        Ok(())
    }

    pub fn uninstall() -> Result<()> {
        let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)?;
        let access = ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::DELETE | ServiceAccess::CHANGE_CONFIG;
        let service = match manager.open_service(NAME, access) {
            Ok(s) => s,
            // ERROR_SERVICE_DOES_NOT_EXIST: nothing to do.
            Err(windows_service::Error::Winapi(e)) if e.raw_os_error() == Some(1060) => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        // No restart while it goes: a stop that ends in an error is a failure to the service manager,
        // which would start it again 5 s later (`failure_actions`), inside the uninstall, with the
        // versions' files open as they are removed. Best effort: the delete below is what matters.
        let _ = service.update_failure_actions(ServiceFailureActions {
            reset_period: ServiceFailureResetPeriod::After(Duration::from_secs(24 * 3600)),
            reboot_msg: None,
            command: None,
            actions: Some(vec![]),
        });
        if service.query_status()?.current_state != ServiceState::Stopped {
            let _ = service.stop();
            for _ in 0..60 {
                std::thread::sleep(Duration::from_millis(500));
                if service.query_status()?.current_state == ServiceState::Stopped {
                    break;
                }
            }
        }
        service.delete()?;
        Ok(())
    }

    /// What the service reports when it stops, which the event log renders.
    ///
    /// ⚠ A service-specific code is shown with the SYSTEM message of the same number: exit 7 read
    /// "The storage control blocks were destroyed" (Win32 error 7) on the first clean Windows a master
    /// met (vmtest, 2026-10-28). The two deliberate refusals carry a Win32 error whose text is true;
    /// `logs\lgr-server.log` says the rest.
    fn exit_code(code: u32) -> ServiceExitCode {
        use windows_sys::Win32::Foundation::{ERROR_BAD_ENVIRONMENT, ERROR_INVALID_STATE};
        match code as i32 {
            0 => ServiceExitCode::Win32(0),
            // "The environment is incorrect."
            crate::backoff::EXIT_CONFIG => ServiceExitCode::Win32(ERROR_BAD_ENVIRONMENT),
            // "The group or resource is not in the correct state to perform the requested operation."
            crate::backoff::EXIT_REFUSED => ServiceExitCode::Win32(ERROR_INVALID_STATE),
            _ => ServiceExitCode::ServiceSpecific(code),
        }
    }

    /// How long after a crash the service manager starts the service again: 5 s every time, as
    /// systemd's `RestartSec=5` with `Restart=always`. The manager repeats the last action for every
    /// failure after the third, and counts afresh after a day without one.
    ///
    /// The owner's ruling of 2026-12-17. Until then the ladder was 5, 30 and 60 s, and a new
    /// version that exits again and again left a Windows shop without its server for 65 s before its
    /// way back, against 7.5 s on Ubuntu (`docs/architecture/updates-without-a-gap.md`). A switch
    /// writes these again (`install_at`), so a master takes them with its next version.
    /// ⚠ Unlike `RestartPreventExitStatus=7 8`, a refusal (7, 8) is started again too, every 5 s now.
    fn failure_actions() -> ServiceFailureActions {
        let restart = ServiceAction { action_type: ServiceActionType::Restart, delay: RESTART_AFTER };
        ServiceFailureActions {
            reset_period: ServiceFailureResetPeriod::After(Duration::from_secs(24 * 3600)),
            reboot_msg: None,
            command: None,
            actions: Some(vec![restart.clone(), restart.clone(), restart]),
        }
    }

    const RESTART_AFTER: Duration = Duration::from_secs(5);

    #[cfg(test)]
    #[test]
    fn a_crash_is_started_again_after_5_seconds_every_time() {
        let actions = failure_actions().actions.unwrap();
        assert_eq!(actions.len(), 3);
        for a in &actions {
            assert_eq!(a.action_type, ServiceActionType::Restart);
            assert_eq!(a.delay, Duration::from_secs(5));
        }
    }

    #[cfg(test)]
    #[test]
    fn a_refusal_reads_true_in_the_event_log() {
        assert_eq!(exit_code(0), ServiceExitCode::Win32(0));
        assert_eq!(exit_code(7), ServiceExitCode::Win32(10));
        assert_eq!(exit_code(8), ServiceExitCode::Win32(5023));
        assert_eq!(exit_code(3), ServiceExitCode::ServiceSpecific(3));
    }

    define_windows_service!(ffi_service_main, service_main);

    /// What the SCM starts (`lgr-server service run`).
    pub fn run() -> Result<()> {
        service_dispatcher::start(NAME, ffi_service_main).context("connecting to the service manager (was this started by it?)")?;
        Ok(())
    }

    fn service_main(_args: Vec<OsString>) {
        if let Err(e) = run_service() {
            tracing::error!(error = %e, "the service failed");
        }
    }

    /// What the service tells the SCM. A pending state carries a checkpoint, as the SCM asks; the
    /// others carry none.
    fn status(state: ServiceState, code: u32, checkpoint: u32, wait: Duration) -> ServiceStatus {
        let pending = state == ServiceState::StopPending;
        ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: state,
            controls_accepted: if state == ServiceState::Running { ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN } else { ServiceControlAccept::empty() },
            exit_code: exit_code(code),
            checkpoint: if pending { checkpoint.max(1) } else { 0 },
            wait_hint: if pending { wait } else { Duration::ZERO },
            process_id: None,
        }
    }

    fn run_service() -> Result<()> {
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
        let stop_tx = std::sync::Mutex::new(Some(stop_tx));
        let handle = service_control_handler::register(NAME, move |event| match event {
            ServiceControl::Stop | ServiceControl::Shutdown => {
                if let Some(tx) = stop_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                ServiceControlHandlerResult::NoError
            }
            ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
            _ => ServiceControlHandlerResult::NotImplemented,
        })?;
        handle.set_service_status(status(ServiceState::Running, 0, 0, Duration::ZERO))?;
        // B44 W5: set once STOPPED is said; no STOP_PENDING is reported after it.
        let stopped = std::sync::Arc::new(std::sync::Mutex::new(false));
        let reporter_stopped = stopped.clone();
        // B44 W6m (F1): the SCM runs this supervisor, whose wait hint clears the long stop: the API is
        // given its long fiscal wait (`config::service_manager_runs_this`).
        crate::config::started_by_scm();
        let code = crate::run_supervisor_blocking(async move {
            let _ = stop_rx.await;
            // lgr#556: the stop is under way, said before the children stop. It went unsaid, so the
            // service stayed RUNNING through a stop of several seconds, and a controller that waited
            // 2 s (Restart-Service) called that "stop failed" and never started the service again.
            // B44 W5: and said again with the next checkpoint every 5 s, its wait hint the time left
            // to SCM_STOP_LIMIT, from a thread of its own: a stop that waits for a Z report is never
            // judged hung, and one that runs past its own limit is.
            let (said, first) = std::sync::mpsc::channel::<()>();
            std::thread::spawn(move || {
                let mut report = |checkpoint: u32, wait: Duration| {
                    let ended = reporter_stopped.lock().unwrap_or_else(|e| e.into_inner());
                    if *ended {
                        return false;
                    }
                    if let Err(e) = handle.set_service_status(status(ServiceState::StopPending, 0, checkpoint, wait)) {
                        tracing::warn!(error = %e, checkpoint, "could not tell the service manager the stop is under way");
                    }
                    let _ = said.send(());
                    true
                };
                super::report_stop(&mut report, &mut crate::helper::Wall(std::time::Instant::now()));
            });
            // The first report before the children stop (lgr#556).
            let _ = first.recv_timeout(Duration::from_secs(2));
        });
        let ended = {
            let mut ended = stopped.lock().unwrap_or_else(|e| e.into_inner());
            *ended = true;
            handle.set_service_status(status(ServiceState::Stopped, code as u32, 0, Duration::ZERO))
        };
        ended?;
        Ok(())
    }

    #[cfg(test)]
    #[test]
    fn a_stop_says_it_is_under_way() {
        let pending = status(ServiceState::StopPending, 0, 7, super::SCM_STOP_LIMIT);
        assert_eq!(pending.current_state, ServiceState::StopPending);
        assert!(pending.controls_accepted.is_empty(), "no control while it stops");
        assert_eq!((pending.checkpoint, pending.wait_hint), (7, super::SCM_STOP_LIMIT));
        let running = status(ServiceState::Running, 0, 0, Duration::ZERO);
        assert!(running.controls_accepted.contains(ServiceControlAccept::STOP));
        assert_eq!((running.checkpoint, running.wait_hint), (0, Duration::ZERO));
        assert_eq!(status(ServiceState::Stopped, 0, 3, Duration::from_secs(5)).checkpoint, 0);
    }
}

#[cfg(unix)]
pub mod platform {
    use super::*;
    use anyhow::Context;

    #[cfg(target_os = "macos")]
    const USER: &str = crate::launchd::USER;
    #[cfg(not(target_os = "macos"))]
    const USER: &str = "lgr";

    fn sh(program: &str, args: &[&str]) -> Result<()> {
        let status = std::process::Command::new(program).args(args).status().with_context(|| format!("running {program}"))?;
        if !status.success() {
            anyhow::bail!("{program} {args:?} failed ({status})");
        }
        Ok(())
    }

    fn user_exists(user: &str) -> bool {
        std::process::Command::new("id").arg(user).output().map(|o| o.status.success()).unwrap_or(false)
    }

    /// The service's own account and group: hidden, no password, no shell, no home. With the id that owns
    /// the data of an earlier install where that one is free, so the account made again reads it.
    #[cfg(target_os = "macos")]
    fn create_user(data: &Path) -> Result<()> {
        use std::os::unix::fs::MetadataExt;
        let list = |what: &str, key: &str| -> Result<String> {
            Ok(String::from_utf8_lossy(&std::process::Command::new("/usr/bin/dscl").args([".", "-list", what, key]).output().context("running dscl")?.stdout).into_owned())
        };
        let id = crate::launchd::free_id(&list("/Users", "UniqueID")?, &list("/Groups", "PrimaryGroupID")?, std::fs::metadata(data).ok().map(|m| m.uid())).context("no free id for the service's account")?.to_string();
        let (user, group) = (&*format!("/Users/{USER}"), &*format!("/Groups/{USER}"));
        for args in [
            vec![group],
            vec![group, "PrimaryGroupID", &id],
            vec![user],
            vec![user, "UniqueID", &id],
            vec![user, "PrimaryGroupID", &id],
            vec![user, "UserShell", "/usr/bin/false"],
            vec![user, "NFSHomeDirectory", "/var/empty"],
            vec![user, "RealName", DISPLAY_NAME],
            vec![user, "IsHidden", "1"],
        ] {
            sh("/usr/bin/dscl", &[&[".", "-create"], args.as_slice()].concat())?;
        }
        Ok(())
    }

    /// An id of the service's account: `-u` its user's, `-g` its group's.
    #[cfg(target_os = "macos")]
    fn id(flag: &str) -> Result<u32> {
        let out = std::process::Command::new("/usr/bin/id").args([flag, USER]).output().context("running id")?;
        String::from_utf8_lossy(&out.stdout).trim().parse().context("the service's account has no id")
    }

    /// launchd refuses a definition others than root may write.
    #[cfg(target_os = "macos")]
    fn write_plist(file: &Path, text: &str) -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(file, text).with_context(|| format!("writing {}", file.display()))?;
        Ok(std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o644))?)
    }

    pub fn install(data: &Path, start: bool) -> Result<()> {
        let exe = crate::install::this_exe()?;
        if !user_exists(USER) {
            #[cfg(target_os = "macos")]
            create_user(data)?;
            #[cfg(not(target_os = "macos"))]
            sh("useradd", &["--system", "--home-dir", &data.to_string_lossy(), "--shell", "/usr/sbin/nologin", USER])?;
        }
        std::fs::create_dir_all(data.join("keys"))?;
        // The folder of the file launchd wakes the helper by: there before launchd looks for it.
        #[cfg(target_os = "macos")]
        std::fs::create_dir_all(data.join("run"))?;
        #[cfg(target_os = "macos")]
        {
            let (uid, gid) = (id("-u")?, id("-g")?);
            super::give_folders(data, &mut |folder, mode| super::give_folder(folder, uid, gid, mode))?;
        }
        #[cfg(not(target_os = "macos"))]
        {
            sh("chown", &["-R", &format!("{USER}:{USER}"), &data.to_string_lossy()])?;
            sh("chmod", &["0750", &data.to_string_lossy()])?;
            sh("chmod", &["0700", &data.join("keys").to_string_lossy()])?;
        }
        #[cfg(target_os = "macos")]
        {
            use crate::launchd::{helper_plist, live::launchctl, load, plist_of, HELPER_LABEL, LABEL};
            // Before the definitions: with one there, the next boot starts the server, which would find no
            // secret and write its node key plain. Root's to make, the service's to read.
            let uid = id("-u")?;
            if !crate::keychain::make(uid)? {
                println!("{}", crate::keychain::anothers_word(USER, uid, data));
            }
            let clock = &mut crate::helper::Wall(std::time::Instant::now());
            // An installed server is named by its links, so a switch moves them and never the plist.
            let root = crate::install::Root::here();
            let program = root.as_ref().map_or(exe, |r| r.0.join("current").join(crate::install::exe_name()));
            let plist = plist_of(LABEL);
            write_plist(&plist, &launchd_plist(&program, USER, data))?;
            if let Some(root) = &root {
                let helper = plist_of(HELPER_LABEL);
                write_plist(&helper, &helper_plist(&root.0.join("lkg").join(crate::install::exe_name()), &root.0, data))?;
                if start {
                    load(&mut launchctl, HELPER_LABEL, &helper, clock)?;
                }
            }
            // Not started: launchd loads both at the next boot.
            if start {
                load(&mut launchctl, LABEL, &plist, clock)?;
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            std::fs::write("/etc/systemd/system/lgr-server.service", systemd_unit(&exe, USER, data))?;
            // #370: what the .deb's conffile says, for a home installed from the tarball: needrestart
            // never restarts the server, which restarts itself at night. Never removed by `uninstall`,
            // which the .deb's prerm runs: dpkg takes a deleted conffile as the administrator's choice.
            if Path::new("/etc/needrestart").is_dir() {
                let _ = std::fs::create_dir_all("/etc/needrestart/conf.d");
                let _ = std::fs::write("/etc/needrestart/conf.d/lgr-server.conf", include_str!("../packaging/linux/needrestart.conf"));
            }
            // #356: what `update install-bundle` gives a version, for a home installed from the tarball.
            crate::arp::grant_file_capability(&exe);
            sh("systemctl", &["daemon-reload"])?;
            sh("systemctl", &[if start { "--now" } else { "--no-block" }, "enable", "lgr-server.service"])?;
        }
        Ok(())
    }

    pub fn uninstall() -> Result<()> {
        #[cfg(target_os = "macos")]
        {
            // The helper first: it would start the service again.
            crate::pointer::remove_helper()?;
            crate::launchd::bootout(&mut crate::launchd::live::launchctl, crate::launchd::LABEL, &mut crate::helper::Wall(std::time::Instant::now()))?;
            // Before anybody removes the files it runs from. With no account nothing of it runs.
            if let Ok(uid) = id("-u") {
                crate::launchd::live::end_leftovers(uid);
            }
            let _ = std::fs::remove_file(crate::launchd::plist_of(crate::launchd::LABEL));
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = sh("systemctl", &["disable", "--now", "lgr-server.service"]);
            let _ = std::fs::remove_file("/etc/systemd/system/lgr-server.service");
            // B44 W5: the stop limit the update helper wrote beside it; an operator's drop-ins stay.
            super::remove_stop_limit(Path::new(STOP_LIMIT_DROPIN));
            // #1414 (F1): the restart the helper writes beside its own unit while a mark stands.
            super::remove_stop_limit(Path::new(crate::pointer::HELPER_RESTART_DROPIN));
            let _ = sh("systemctl", &["daemon-reload"]);
        }
        Ok(())
    }

    /// What systemd or launchd starts: the supervisor in the foreground, stopped by SIGTERM. It
    /// starts again in place, as the same process, for a library a security update replaced (#370).
    pub fn run() -> Result<()> {
        #[cfg(target_os = "macos")]
        crate::launchd::live::clear_leftovers();
        let code = crate::night_restart::run_or_reexec(|| {
            #[cfg(target_os = "macos")]
            let _awake = crate::awake::hold();
            crate::run_supervisor_blocking(async {
                let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM handler");
                tokio::select! {
                    _ = term.recv() => {}
                    _ = tokio::signal::ctrl_c() => {}
                }
            })
        });
        std::process::exit(code);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn the_packaged_unit_is_the_one_install_writes() {
        // packaging/linux/lgr-server.service ships in the .deb; it must not drift from this.
        let packaged = include_str!("../packaging/linux/lgr-server.service").replace("\r\n", "\n");
        assert_eq!(packaged, systemd_unit(&PathBuf::from("/opt/lgr-server/current/lgr-server"), "lgr", &PathBuf::from("/var/lib/lgr")));
    }

    /// macOS: three folders by name, and nothing that lies in them (the Mac lane installs again over an
    /// administrator's file and looks at its owner).
    #[test]
    fn an_install_gives_the_service_the_folders_it_made_and_nothing_below_them() {
        let mut given = vec![];
        give_folders(Path::new("/data"), &mut |f, mode| {
            given.push((f.to_path_buf(), mode));
            Ok(())
        })
        .unwrap();
        assert_eq!(given, [(PathBuf::from("/data"), 0o750), (Path::new("/data").join("keys"), 0o700), (Path::new("/data").join("run"), 0o755)]);
        let source = include_str!("service.rs").replace("\r\n", "\n");
        let install = &source[source.find("    pub fn install(data: &Path, start: bool)").unwrap()..];
        let recursive = install.find("sh(\"chown\", &[\"-R\"").expect("Linux's");
        assert!(install[..recursive].ends_with("#[cfg(not(target_os = \"macos\"))]\n        {\n            "), "never on a Mac");
    }

    /// macOS: a secret that cannot be made ends the install with no definition written, so no boot starts a
    /// server without it.
    #[test]
    fn the_node_keys_secret_is_made_before_launchd_has_a_definition() {
        let source = include_str!("service.rs").replace("\r\n", "\n");
        let install = &source[source.find("    pub fn install(data: &Path, start: bool)").unwrap()..];
        assert!(install.find("crate::keychain::make(uid)?").unwrap() < install.find("write_plist(&").unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_is_given_itself_and_never_what_a_link_names() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let (real, link, file) = (dir.path().join("real"), dir.path().join("link"), dir.path().join("file"));
        std::fs::create_dir(&real).unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(&file, "").unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let me = std::fs::metadata(&real).unwrap();
        let mode = || std::fs::metadata(&real).unwrap().mode() & 0o777;
        assert!(give_folder(&link, me.uid(), me.gid(), 0o700).is_err());
        assert!(give_folder(&file, me.uid(), me.gid(), 0o700).is_err());
        assert_eq!(mode(), 0o755);
        give_folder(&real, me.uid(), me.gid(), 0o700).unwrap();
        assert_eq!(mode(), 0o700);
    }

    #[test]
    fn systemd_does_not_retry_what_a_retry_cannot_fix() {
        let unit = systemd_unit(&PathBuf::from("/opt/lgr-server/current/lgr-server"), "lgr", &PathBuf::from("/var/lib/lgr"));
        assert!(unit.contains("ExecStart=/opt/lgr-server/current/lgr-server service run\n"));
        assert!(unit.contains("Wants=lgr-server-update.service\n"), "a new version is watched from its first start");
        assert!(unit.contains("Wants=lgr-server-update.path\n"), "the service can wake the helper");
        assert!(unit.contains("User=lgr\n"));
        assert!(unit.contains("Restart=always\n"));
        assert!(unit.contains("RuntimeDirectory=lgr-server\n"), "the non-root user cannot create /run/lgr-server itself");
        assert!(unit.contains("RestartPreventExitStatus=7 8\n"));
        assert!(unit.contains("Environment=LGR_SERVER_DATA=/var/lib/lgr\n"));
        assert!(!unit.contains("User=root"));
        // B44 W5: SIGTERM to the supervisor alone, which stops its children in turn, and a limit above
        // its whole stop (`helper.rs` tests the order).
        assert!(unit.contains("KillMode=mixed\n"));
        assert!(unit.contains("TimeoutStopSec=3600\n"));
    }

    /// #1421: each request the ingress holds keeps a second descriptor (its watch, Linux), so a full
    /// hold of 256 takes about 256 more than its connections. The unit raises the soft default of 1024,
    /// in its `[Service]` section, where systemd reads it.
    #[test]
    fn the_unit_leaves_room_for_a_full_hold_s_descriptors() {
        let unit = systemd_unit(&PathBuf::from("/opt/lgr-server/current/lgr-server"), "lgr", &PathBuf::from("/var/lib/lgr"));
        let service = &unit[unit.find("\n[Service]\n").expect("a [Service] section")..unit.find("\n[Install]\n").expect("an [Install] section")];
        assert!(service.contains("\nLimitNOFILE=65536\n"), "{unit}");
        assert_eq!(unit.matches("LimitNOFILE=").count(), 1, "{unit}");
        assert!(UNIT_OPEN_FILES as usize >= 4 * crate::ingress::HOLD_CAP, "{UNIT_OPEN_FILES}");
    }

    /// #1421: a master updated by a bundle keeps the unit its last package laid (an update runs no
    /// package script), so the helper's drop-in carries the descriptor limit too, from the one
    /// source the unit reads ([`UNIT_OPEN_FILES`]). A drop-in that said only the stop limit (every
    /// master before #1421) says otherwise, so the helper writes it again and runs `daemon-reload`
    /// ([`keep_stop_limit`]); the limit holds from the service's next start.
    #[test]
    fn the_drop_in_carries_the_units_limit_of_open_descriptors() {
        let dropin = stop_limit_dropin();
        let unit = systemd_unit(&PathBuf::from("/opt/lgr-server/current/lgr-server"), "lgr", &PathBuf::from("/var/lib/lgr"));
        let limit_in = |text: &str| text.lines().find_map(|l| l.strip_prefix("LimitNOFILE=")).map(str::to_string);
        assert_eq!(limit_in(&dropin).as_deref(), Some("65536"), "{dropin}");
        assert_eq!(limit_in(&dropin), limit_in(&unit), "the drop-in says what the unit says");
        assert!(dropin.contains("\n[Service]\nTimeoutStopSec=3600\nLimitNOFILE=65536\n"), "{dropin}");
        // A master's drop-in from before #1421 is written again, and systemd made to read it.
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("lgr-server.service.d").join("stop-limit.conf");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "# Written by the LGR Server update helper at each of its starts (B44): the limit of a whole stop,\n# which waits for each fiscal operation in flight, for a unit an older package laid.\n[Service]\nTimeoutStopSec=3600\n").unwrap();
        assert!(!stop_limit_kept(&file));
        let reloads = std::cell::Cell::new(0);
        assert!(keep_stop_limit(&file, &mut || {
            reloads.set(reloads.get() + 1);
            Ok(())
        })
        .unwrap());
        assert_eq!((std::fs::read_to_string(&file).unwrap(), reloads.get()), (dropin, 1));
    }

    /// B44 W5: the unit's stop limit reaches a master updated by a bundle: written beside the unit
    /// when the drop-in is missing or says otherwise, systemd made to read it again, and left alone
    /// when it says the same (a fake systemd).
    #[test]
    fn the_units_stop_limit_is_written_beside_it_when_it_says_otherwise() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("lgr-server.service.d").join("stop-limit.conf");
        let reloads = std::cell::Cell::new(0);
        let mut systemd = || {
            reloads.set(reloads.get() + 1);
            Ok(())
        };
        assert!(stop_limit_dropin().contains("\n[Service]\nTimeoutStopSec=3600\n"), "{}", stop_limit_dropin());
        // None yet: written, and read again.
        assert!(keep_stop_limit(&file, &mut systemd).unwrap());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), stop_limit_dropin());
        assert_eq!(reloads.get(), 1);
        // The same: left alone, and systemd is not asked.
        assert!(!keep_stop_limit(&file, &mut systemd).unwrap());
        assert_eq!(reloads.get(), 1);
        // Otherwise (an older limit, an operator's edit): written again, and read again.
        std::fs::write(&file, "[Service]\nTimeoutStopSec=30\n").unwrap();
        assert!(keep_stop_limit(&file, &mut systemd).unwrap());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), stop_limit_dropin());
        assert_eq!(reloads.get(), 2);
        // systemd does not read it (its bus away): the file is taken away, and the next start tries again.
        std::fs::write(&file, "[Service]\nTimeoutStopSec=30\n").unwrap();
        let failed = keep_stop_limit(&file, &mut || anyhow::bail!("the bus is away"));
        assert!(failed.is_err() && !file.exists(), "{failed:?}");
        assert!(keep_stop_limit(&file, &mut systemd).unwrap());
        assert_eq!(reloads.get(), 3);
        assert!(!dir.path().join("lgr-server.service.d").join("stop-limit.conf.incoming").exists());
    }

    /// B44 W6: `service uninstall` and the package's removal take our stop limit away, and its folder
    /// with it when it is ours alone; an operator's `override.conf` beside it stays, folder and all.
    #[test]
    fn the_removal_takes_the_stop_limit_away_and_leaves_an_operators_drop_in() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("lgr-server.service.d");
        let file = folder.join("stop-limit.conf");
        assert!(keep_stop_limit(&file, &mut || Ok(())).unwrap());
        remove_stop_limit(&file);
        assert!(!file.exists() && !folder.exists());
        remove_stop_limit(&file); // Nothing there: no error.

        assert!(keep_stop_limit(&file, &mut || Ok(())).unwrap());
        std::fs::write(folder.join("override.conf"), "[Service]\nTimeoutStopSec=90\n").unwrap();
        remove_stop_limit(&file);
        assert!(!file.exists());
        assert_eq!(std::fs::read_to_string(folder.join("override.conf")).unwrap(), "[Service]\nTimeoutStopSec=90\n");

        // The seams: `service uninstall` (Linux) calls it on the drop-in, and the package's postrm
        // removes the same file and folder on a removal, then reloads systemd.
        let source = include_str!("service.rs").replace("\r\n", "\n");
        let uninstall = &source[source.find("    pub fn uninstall() -> Result<()> {\n        #[cfg(target_os = \"macos\")]").expect("the Unix uninstall")..];
        let uninstall = &uninstall[..uninstall.find("\n    }\n").unwrap()];
        assert!(uninstall.contains("super::remove_stop_limit(Path::new(STOP_LIMIT_DROPIN));"), "{uninstall}");
        let postrm = include_str!("../packaging/linux/postrm").replace("\r\n", "\n");
        // B44 W6m (F5): on a removal only (`remove`/`purge`, rpm's 0), never on an upgrade, whose
        // helper keeps the drop-in: the gate and the two lines are one block.
        let block = format!(
            "if [ \"$1\" = remove ] || [ \"$1\" = purge ] || [ \"$1\" = 0 ]; then\n  rm -f {STOP_LIMIT_DROPIN}\n  rmdir {} 2>/dev/null || true\nfi\n",
            Path::new(STOP_LIMIT_DROPIN).parent().unwrap().display()
        );
        let removal = postrm.find(&block).unwrap_or_else(|| panic!("postrm removes the drop-in on a removal only:\n{block}\nin\n{postrm}"));
        assert_eq!(postrm.matches(&format!("rm -f {STOP_LIMIT_DROPIN}")).count(), 1, "nowhere else");
        assert!(removal < postrm.find("systemctl daemon-reload").unwrap(), "before the reload");
        // #1414 (F1): the helper's own restart, the same way.
        let helper = "/etc/systemd/system/lgr-server-update.service.d/restart.conf";
        #[cfg(target_os = "linux")]
        assert_eq!(helper, crate::pointer::HELPER_RESTART_DROPIN);
        assert!(uninstall.contains("super::remove_stop_limit(Path::new(crate::pointer::HELPER_RESTART_DROPIN));"), "{uninstall}");
        let block = format!("if [ \"$1\" = remove ] || [ \"$1\" = purge ] || [ \"$1\" = 0 ]; then\n  rm -f {helper}\n  rmdir {} 2>/dev/null || true\nfi\n", Path::new(helper).parent().unwrap().display());
        let removal = postrm.find(&block).unwrap_or_else(|| panic!("postrm removes the helper's drop-in on a removal only:\n{block}\nin\n{postrm}"));
        assert!(removal < postrm.find("systemctl daemon-reload").unwrap(), "before the reload");
    }

    /// B44 W5: a stopping service on Windows says so again every 5 s with the next checkpoint, its
    /// wait hint the time left to its limit, so no controller judges a stop that waits for a Z report
    /// hung; it says nothing past its limit, nor once STOPPED was said (a fake SCM reporter).
    #[test]
    fn a_long_stop_is_reported_with_rising_checkpoints_until_its_limit() {
        use crate::helper::Clock;
        #[derive(Clone, Default)]
        struct Fake(std::rc::Rc<std::cell::Cell<Duration>>);
        impl Clock for Fake {
            fn elapsed(&self) -> Duration {
                self.0.get()
            }
            fn sleep(&mut self, d: Duration) {
                self.0.set(self.0.get() + d);
            }
        }
        // A stop that never ends (it deadlocked): reported until its limit, then no more.
        let clock = Fake::default();
        let mut said: Vec<(Duration, u32, Duration)> = Vec::new();
        report_stop(&mut |checkpoint, hint| {
            said.push((clock.elapsed(), checkpoint, hint));
            true
        }, &mut clock.clone());
        let limit = SCM_STOP_LIMIT;
        assert_eq!(said.first(), Some(&(Duration::ZERO, 1, limit)), "said at once, with the whole limit");
        assert_eq!(said.len() as u64, limit.as_secs() / STOP_REPORT_EVERY.as_secs());
        for (i, pair) in said.windows(2).enumerate() {
            let ((at, checkpoint, hint), (next_at, next_checkpoint, next_hint)) = (pair[0], pair[1]);
            assert_eq!(next_checkpoint, checkpoint + 1, "a new checkpoint each time ({i})");
            assert!(next_at - at < hint, "said again before its hint ran out ({i})");
            assert_eq!(at + hint, limit, "each hint is the time left to the limit ({i})");
            assert_eq!(next_at + next_hint, limit);
        }
        let (last_at, _, last_hint) = *said.last().unwrap();
        assert_eq!(last_at + last_hint, limit, "the last hint runs out at the limit");
        assert!(clock.elapsed() >= limit);

        // A stop that ends at 12 s: nothing said after STOPPED.
        let clock = Fake::default();
        let mut checkpoints = Vec::new();
        report_stop(&mut |checkpoint, _| {
            if clock.elapsed() >= Duration::from_secs(12) {
                return false;
            }
            checkpoints.push(checkpoint);
            true
        }, &mut clock.clone());
        assert_eq!(checkpoints, [1, 2, 3]);
    }

    #[test]
    fn the_unit_grants_no_capability_and_honours_the_binarys() {
        // #356: CAP_NET_RAW is the supervisor binary's FILE capability (`arp::grant_file_capability`). An
        // ambient one here would reach the API and mongod through any version that never drops it, and
        // NoNewPrivileges= (or a directive that implies it) would turn the file's off.
        let unit = systemd_unit(&PathBuf::from("/opt/lgr-server/current/lgr-server"), "lgr", &PathBuf::from("/var/lib/lgr"));
        for word in ["Capabilit", "NoNewPrivileges", "SystemCallFilter", "RestrictAddressFamilies", "MemoryDenyWriteExecute"] {
            assert!(!unit.contains(word), "{word} in the unit:\n{unit}");
        }
    }

    #[test]
    fn launchd_keeps_it_alive_as_its_own_user() {
        let plist = launchd_plist(&PathBuf::from("/Applications/LGR Server/lgr-server"), "_lgrserver", &PathBuf::from("/Library/Application Support/LGR"));
        assert!(plist.contains("<key>KeepAlive</key><true/>"));
        assert!(plist.contains("<key>UserName</key><string>_lgrserver</string>"));
        assert!(plist.contains("<string>service</string><string>run</string>"));
        assert_eq!(plist.matches("<key>NumberOfFiles</key><integer>65536</integer>").count(), 2);
        assert!(plist.contains("<key>ExitTimeOut</key><integer>60</integer>"), "what launchd caps it at");
        // FR-20.149: without it no PDF prints on macOS 15 while somebody else is signed in at the Mac.
        assert!(plist.contains("<key>SessionCreate</key><true/>"));
    }

    /// The two LaunchDaemons the package carries are the ones `service install` writes.
    #[test]
    fn the_packaged_launch_daemons_are_the_ones_install_writes() {
        let (root, data) = (Path::new("/opt/lgr-server"), Path::new("/Library/Application Support/LGR"));
        let server = include_str!("../packaging/macos/ai.lgrai.server.plist").replace("\r\n", "\n");
        assert_eq!(server, launchd_plist(Path::new("/opt/lgr-server/current/lgr-server"), "_lgrserver", data));
        let helper = include_str!("../packaging/macos/ai.lgrai.server.update.plist").replace("\r\n", "\n");
        assert_eq!(helper, crate::launchd::helper_plist(Path::new("/opt/lgr-server/lkg/lgr-server"), root, data));
    }
}
