//! Which version the service runs, and which the helper runs (FR-20.20, plan step P1-8b): the two
//! pointers of a versioned install, moved only by SYSTEM or root.
//!
//! - **Windows:** the pointers ARE the services' configuration. `LGRServer`'s image is
//!   `versions\<v>\lgr-server.exe service run`; `LGRServerUpdate` (the helper, LocalSystem, delayed
//!   automatic start) runs `versions\<lkg>\lgr-server.exe update-helper`. Moving one is one
//!   `ChangeServiceConfig`. The service account may START the helper and nothing else (its DACL):
//!   it asks for an update, it never names one.
//! - **Linux:** `current` and `lkg` are symlinks under the root, renamed over atomically; the units
//!   the package ships name them (`/opt/lgr-server/current/lgr-server service run`).
//! - **macOS:** the same two links; the LaunchDaemons name them (`launchd.rs`).
//! - **The firewall rule** "LGR Server (LAN)" follows the service's image on Windows (FR-20.92): a
//!   rule naming a program path would otherwise admit the tills to the first version only.

use crate::install::Root;
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};

/// What the service is doing, as the OS reports it.
///
/// ⚠ A restart is not a crash. An administrator restarts the service, and on Ubuntu so does
/// needrestart after every library upgrade unattended-upgrades installs (the first update lane
/// saw it three times in a minute and a half, and the helper took a good version back for good).
/// So the helper counts only what the OS says was a crash, never a new process as such.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Observed {
    pub running: bool,
    pub pid: Option<u32>,
    /// Linux: how many times systemd started the service again by itself after its main process
    /// ended (`NRestarts`, the `Restart=` policy at work). A restart someone asks for does not move
    /// it, and an explicit start resets it. `None` where the OS keeps no such count (Windows).
    pub auto_restarts: Option<u32>,
    /// Windows: STOPPED with an error, what a process that died leaves behind (the SCM's 1067, or
    /// our own refusals). `None` where the OS does not say (Linux).
    ///
    /// ⚠ The evidence of a crash, never of an orderly stop: our own stop is over in a second, so a
    /// look once a second may never see one, while the SCM's recovery waits at least 5 s before it
    /// starts a crashed service again (`service.rs`), so a crash is always seen.
    pub crashed: Option<bool>,
    /// B44: the service is stopping (systemd's `deactivating`, the SCM's STOP_PENDING): not running,
    /// and never a failing version. A stop waits for each fiscal operation in flight (up to 1710 s,
    /// `graceful-stop.ts`), and the update helper's watch counts nothing until
    /// it has ended (`helper.rs#Watch`). ⚠ Never the evidence of an
    /// orderly stop either: systemd passes `deactivating` too while it clears a crashed process's
    /// children, and a crash is counted by `auto_restarts` and `crashed`, never by this.
    pub stopping: bool,
    /// B44 W5: while the SCM says STOP_PENDING (Windows), the service's checkpoint and its wait hint
    /// in seconds: how long its stop may still take from the time the checkpoint last moved. A stop
    /// that is not ours (an operator's `Stop-Service`, a version whose own stop hangs) is bounded by
    /// it in the helper's watch (`helper.rs#Watch`), never only by `LONGEST_STOP_SECS`. `None` on
    /// Linux, and whenever the service is not stopping.
    pub stop_hint: Option<(u32, u64)>,
}

/// B44 W5: the helper's own wait for a stop of the service it asked on Windows (`stop_for_switch`,
/// `restart`), after which it ends the service's process. Above the service's own limit,
/// `service::SCM_STOP_LIMIT` (1800 s), which is above the whole stop the supervisor makes under the
/// SCM (1765 s): a stop that waits for a Z report is never cut by the helper. Two minutes until B44,
/// which cut such a stop at 120 s.
#[cfg_attr(not(windows), allow(dead_code))]
pub const HELPER_STOP_WAIT: std::time::Duration = std::time::Duration::from_secs(1860);

/// B44 W6: the helper's wait for a stop it asked on Windows (`stop_and_wait`): `stopped` asked every
/// half second, for [`HELPER_STOP_WAIT`] at most. Whether it stopped. Here, on `clock`, so the tests
/// run on every OS.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn wait_for_stop(clock: &mut dyn crate::helper::Clock, stopped: &mut dyn FnMut() -> Result<bool>) -> Result<bool> {
    while clock.elapsed() < HELPER_STOP_WAIT {
        clock.sleep(std::time::Duration::from_millis(500));
        if stopped()? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// FR-20.156: the process of a service that did not stop, to be ended: its id and a handle of it. `held`: the one that ran when the stop
/// was asked; `named`: the id the service manager says now; `hold`: opens the process that has an id.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn to_end<H>(mut held: Option<(u32, H)>, named: &mut dyn FnMut() -> Result<Option<u32>>, hold: &mut dyn FnMut(u32) -> Option<H>) -> Result<Option<(u32, H)>> {
    // The first is held already, as a rule. Started again meanwhile, or not to be opened then: the one named now is opened, and is the
    // service's while it is named still.
    for _ in 0..4 {
        let Some(pid) = named()? else { return Ok(None) };
        if held.as_ref().is_some_and(|h| h.0 == pid) {
            return Ok(held);
        }
        held = hold(pid).map(|process| (pid, process));
    }
    Ok(None)
}

/// `systemctl show`'s answer, read (Linux; here so the tests run on every OS).
///
/// `NRestarts` exists since systemd 235 (2017). An older one leaves it out, and the helper then
/// counts every new process, as it always did: ⚠ never `ActiveState=deactivating` as "stopped in
/// order", which systemd also passes through while it clears a crashed process's children.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn observed_from_show(text: &str) -> Observed {
    let get = |k: &str| text.lines().find_map(|l| l.strip_prefix(&format!("{k}="))).unwrap_or("").trim().to_string();
    let pid = get("MainPID").parse::<u32>().ok().filter(|&p| p != 0);
    let running = get("ActiveState") == "active" && get("SubState") == "running";
    Observed { running, pid, auto_restarts: get("NRestarts").parse::<u32>().ok(), crashed: None, stopping: get("ActiveState") == "deactivating", stop_hint: None }
}

/// The service SID Windows gives `NT SERVICE\<name>`: `S-1-5-80-` and the SHA-1 of the upper-case
/// name in UTF-16LE, as five little-endian sub-authorities. Computed, so the helper's DACL can be
/// written whether or not the service exists yet.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn service_sid(name: &str) -> String {
    let utf16: Vec<u8> = name.to_uppercase().encode_utf16().flat_map(u16::to_le_bytes).collect();
    let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, &utf16);
    let subs: Vec<String> = digest.as_ref().chunks(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]).to_string()).collect();
    format!("S-1-5-80-{}", subs.join("-"))
}

/// The helper service's DACL: Windows' default for a service, plus START (and status) for the
/// service account. ⚠ Nothing more: not stop, not configure. The SACL is left as it is.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn helper_sddl(service_sid: &str) -> String {
    format!(
        "D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)(A;;LCRP;;;{service_sid})"
    )
}

/// The version a service command line runs, if it is one of `root`'s.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn version_in(command_line: &str, root: &Root) -> Option<String> {
    let exe = match command_line.trim().strip_prefix('"') {
        Some(rest) => rest.split('"').next()?,
        None => command_line.split_whitespace().next()?,
    };
    let exe = PathBuf::from(exe);
    let dir = exe.parent()?;
    let versions = root.versions();
    let same = |a: &Path, b: &Path| a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy());
    (dir.parent().is_some_and(|p| same(p, &versions)) && exe.file_name().is_some_and(|n| n.eq_ignore_ascii_case(crate::install::exe_name())))
        .then(|| dir.file_name().map(|v| v.to_string_lossy().into_owned()))
        .flatten()
}

/// What moving the service's pointer does to the Windows firewall rule "LGR Server (LAN)" (#590).
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuleChange {
    /// The server is stopped: the one rule now names the new version only.
    Replace,
    /// The server runs: the rule it runs under stays, and the new version's is added beside it. The
    /// next switch, made with the server stopped, replaces both.
    Add,
}

/// ⚠ #590. A rule is never taken from under a running server. The update used to move it first and
/// stop the server second, and on soak-t2's Windows master every till's connection went silent
/// instead of closing: presence noticed only by its own deadline, and the fiscal bridge, which had
/// none (#591), never did. So a switch stops the server first (`stop_for_switch`), and a pointer
/// moved under a running one (an install for its next start) only adds.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn rule_change(server_running: bool) -> RuleChange {
    if server_running {
        RuleChange::Add
    } else {
        RuleChange::Replace
    }
}

/// B47 mend 5 (F3): a span as `systemctl show` writes it (`10h`, `45min`, `1h 30min`, `90s`,
/// `500ms`), in whole seconds; None for `infinity`, nothing, or what it cannot read.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn timespan_secs(text: &str) -> Option<u64> {
    let mut total = 0f64;
    let mut any = false;
    for word in text.split_whitespace() {
        let split = word.find(|c: char| !(c.is_ascii_digit() || c == '.'))?;
        let (n, unit) = word.split_at(split);
        let n: f64 = n.parse().ok()?;
        let secs = match unit {
            "us" | "usec" => 1e-6,
            "ms" | "msec" => 1e-3,
            "s" | "sec" => 1.0,
            "m" | "min" => 60.0,
            "h" | "hr" => 3600.0,
            "d" => 86_400.0,
            "w" => 604_800.0,
            "M" => 2_629_800.0,
            "y" => 31_557_600.0,
            _ => return None,
        };
        total += n * secs;
        any = true;
    }
    any.then_some(total as u64)
}

/// #1414 (F1): the systemd release from which a `Type=oneshot` unit may say `Restart=on-failure`. An
/// older one refuses to load such a unit at all, and the helper would then never run again: the
/// drop-in is written only from it on ([`helper_can_restart`]).
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub const SYSTEMD_ONESHOT_RESTART: u32 = 244;

/// #1414 (F1): how long after a run of the helper ended abnormally (killed, out of memory, its unit's
/// limit, an error) while the update state marks what a run must take up, its own service manager
/// starts it again: a minute, as the supervisor's wake (`updates.rs#MARK_WAKE_EVERY`), on both.
pub const HELPER_RESTART_AFTER: std::time::Duration = std::time::Duration::from_secs(60);

/// #1414 (F1): systemd's release, from `systemctl --version`'s first line (`systemd 255 (255.4-1ubuntu8)`).
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn systemd_release(text: &str) -> Option<u32> {
    text.lines().next()?.strip_prefix("systemd ")?.split_whitespace().next()?.parse().ok()
}

/// #1414 (F1): the drop-in the helper writes beside its own unit while the update state marks what a
/// run must take up ([`HELPER_RESTART_AFTER`]). Its default start limit (5 in 10 s) is never reached a
/// minute apart.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn helper_restart_dropin() -> String {
    format!(
        "# Written by the LGR Server update helper (#1414) while a switch, a way back, a return or a start of\n\
         # the service is marked: a run that ends abnormally inside its watch is started again, whatever\n\
         # supervisor runs (one before 0.1.17 does not wake the helper). Taken away once nothing is marked.\n\
         [Service]\n\
         Restart=on-failure\n\
         RestartSec={}\n",
        HELPER_RESTART_AFTER.as_secs()
    )
}

/// #1414 (F1): `file` made to say `wanted` (None: taken away, and its folder when nothing else is in
/// it), and systemd made to read it again (`reload`) when it changed. `true` when it changed. A reload
/// that fails puts back what was there, so the next run writes and reloads once more.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn keep_dropin(file: &Path, wanted: Option<&str>, reload: &mut dyn FnMut() -> Result<()>) -> Result<bool> {
    let was = std::fs::read_to_string(file).ok();
    if was.as_deref() == wanted {
        return Ok(false);
    }
    match wanted {
        Some(text) => {
            if let Some(dir) = file.parent() {
                std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
            }
            let incoming = file.with_extension("conf.incoming");
            std::fs::write(&incoming, text).with_context(|| format!("writing {}", incoming.display()))?;
            std::fs::rename(&incoming, file).with_context(|| format!("writing {}", file.display()))?;
        }
        None => std::fs::remove_file(file).with_context(|| format!("removing {}", file.display()))?,
    }
    if let Err(e) = reload() {
        match &was {
            Some(text) => {
                let _ = std::fs::write(file, text);
            }
            None => {
                let _ = std::fs::remove_file(file);
            }
        }
        return Err(e.context("systemd did not read the unit again"));
    }
    if wanted.is_none() {
        if let Some(dir) = file.parent() {
            let _ = std::fs::remove_dir(dir);
        }
    }
    Ok(true)
}

#[cfg(windows)]
pub use self::windows::*;
#[cfg(unix)]
pub use self::unix::*;

#[cfg(windows)]
mod windows {
    use super::*;
    use std::ffi::OsString;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::time::Duration;
    use windows_service::service::{ServiceAccess, ServiceErrorControl, ServiceInfo, ServiceStartType, ServiceState, ServiceType};
    use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};

    pub const HELPER: &str = "LGRServerUpdate";
    pub const HELPER_DISPLAY: &str = "LGR Server Update";
    const HELPER_DESCRIPTION: &str = "Installs LGR Server updates, and switches back to the last version that ran if one fails";
    pub const FIREWALL_RULE: &str = "LGR Server (LAN)";

    fn manager() -> Result<ServiceManager> {
        ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE)
            .context("opening the service manager (as an administrator)")
    }

    /// Point `LGRServer` at `version` (creating it on a first install, with its data directory's ACL).
    /// The firewall rule follows as `rule_change` says: replaced while the server is stopped, added
    /// beside while it runs (#590).
    pub fn point_service(root: &Root, version: &str, data: &Path, first: bool) -> Result<()> {
        let exe = root.exe_of(version);
        crate::service::platform::install_at(&exe, data, false, first)?;
        match rule_change(observe().map(|o| o.running).unwrap_or(false)) {
            RuleChange::Replace => firewall(&exe),
            RuleChange::Add => add_firewall_rule(&exe),
        }
    }

    /// Point the helper at `version`, the last known good.
    pub fn point_helper(root: &Root, version: &str) -> Result<()> {
        let m = manager()?;
        let info = ServiceInfo {
            name: OsString::from(HELPER),
            display_name: OsString::from(HELPER_DISPLAY),
            service_type: ServiceType::OWN_PROCESS,
            // Delayed automatic: at every boot it finishes an update a power cut interrupted.
            start_type: ServiceStartType::AutoStart,
            error_control: ServiceErrorControl::Normal,
            executable_path: root.exe_of(version),
            launch_arguments: vec![OsString::from("update-helper")],
            dependencies: vec![],
            // LocalSystem: it switches the service and writes Program Files.
            account_name: None,
            account_password: None,
        };
        let service = match m.create_service(&info, ServiceAccess::ALL_ACCESS) {
            Ok(s) => s,
            // ERROR_SERVICE_EXISTS
            Err(windows_service::Error::Winapi(e)) if e.raw_os_error() == Some(1073) => {
                let s = m.open_service(HELPER, ServiceAccess::ALL_ACCESS).context("opening the helper service")?;
                s.change_config(&info).context("pointing the helper at its version")?;
                s
            }
            Err(e) => return Err(anyhow::Error::from(e).context("creating the helper service")),
        };
        service.set_description(HELPER_DESCRIPTION)?;
        service.set_delayed_auto_start(true)?;
        set_dacl(&service, &helper_sddl(&service_sid(crate::service::NAME)))
    }

    fn set_dacl(service: &windows_service::service::Service, sddl: &str) -> Result<()> {
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
        use windows_sys::Win32::Security::{DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR};
        use windows_sys::Win32::System::Services::SetServiceObjectSecurity;
        let wide: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();
        let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        // SAFETY: `wide` is NUL-terminated; `sd` is freed with LocalFree once used.
        unsafe {
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(wide.as_ptr(), SDDL_REVISION_1, &mut sd, std::ptr::null_mut()) == 0 {
                return Err(std::io::Error::last_os_error()).context("reading the helper's security descriptor");
            }
            // windows-service is on an older windows-sys, whose SC_HANDLE is an isize.
            let ok = SetServiceObjectSecurity(service.raw_handle() as *mut std::ffi::c_void, DACL_SECURITY_INFORMATION, sd);
            let err = std::io::Error::last_os_error();
            LocalFree(sd as _);
            if ok == 0 {
                return Err(err).context("letting the service start the helper");
            }
        }
        Ok(())
    }

    /// The inbound rule for the LAN ingress, on `exe`: from the local subnet, on every profile
    /// (FR-20.92: Windows calls a new network Public). Replaced, so it never names an old version.
    /// ⚠ Only with the server stopped (`rule_change`, #590): every rule of the name goes first.
    pub fn firewall(exe: &Path) -> Result<()> {
        use std::os::windows::process::CommandExt;
        let netsh = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows")).join("System32").join("netsh.exe");
        // "No rules match": there was none to replace.
        let _ = std::process::Command::new(&netsh).raw_arg(format!("advfirewall firewall delete rule name=\"{FIREWALL_RULE}\"")).output();
        add_firewall_rule(exe)
    }

    /// One more rule of the name, on `exe`, the ones there already kept: for a running server (#590).
    fn add_firewall_rule(exe: &Path) -> Result<()> {
        use std::os::windows::process::CommandExt;
        let netsh = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows")).join("System32").join("netsh.exe");
        let out = std::process::Command::new(&netsh)
            .raw_arg(format!(
                "advfirewall firewall add rule name=\"{FIREWALL_RULE}\" dir=in action=allow enable=yes profile=any remoteip=localsubnet program=\"{}\"",
                exe.display()
            ))
            .output()
            .context("running netsh")?;
        if !out.status.success() {
            anyhow::bail!("netsh could not add the firewall rule: {}", String::from_utf8_lossy(&out.stdout).trim());
        }
        Ok(())
    }

    pub fn remove_firewall() {
        use std::os::windows::process::CommandExt;
        let netsh = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows")).join("System32").join("netsh.exe");
        let _ = std::process::Command::new(netsh).raw_arg(format!("advfirewall firewall delete rule name=\"{FIREWALL_RULE}\"")).output();
    }

    /// The version `LGRServer` is configured to run, read from the service itself.
    pub fn service_version(root: &Root) -> Option<String> {
        let m = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT).ok()?;
        let s = m.open_service(crate::service::NAME, ServiceAccess::QUERY_CONFIG).ok()?;
        let config = s.query_config().ok()?;
        version_in(&config.executable_path.to_string_lossy(), root)
    }

    pub fn observe() -> Result<Observed> {
        let m = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)?;
        let s = m.open_service(crate::service::NAME, ServiceAccess::QUERY_STATUS)?;
        Ok(observed_from_scm(&s.query_status()?))
    }

    /// The SCM's answer, read.
    pub fn observed_from_scm(st: &windows_service::service::ServiceStatus) -> Observed {
        // Our own stop reports STOPPED with no error (`service::exit_code(0)`); a process that died
        // leaves the SCM's error (1067), and a refusal its own code.
        let crashed = st.current_state == ServiceState::Stopped && st.exit_code != windows_service::service::ServiceExitCode::Win32(0);
        let stopping = st.current_state == ServiceState::StopPending;
        let stop_hint = stopping.then_some((st.checkpoint, st.wait_hint.as_secs()));
        Observed { running: st.current_state == ServiceState::Running, pid: st.process_id, auto_restarts: None, crashed: Some(crashed), stopping, stop_hint }
    }

    /// Stop the service, and start it again: what makes a pointer change take effect.
    pub fn restart() -> Result<()> {
        let m = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)?;
        let s = m.open_service(crate::service::NAME, ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::START)?;
        stop_and_wait(&s)?;
        s.start::<&str>(&[]).context("starting the service")?;
        Ok(())
    }

    /// Stop the server before its pointer moves, and wait until it has (#590): its connections close
    /// under the rule that admitted them, and `point_service` then replaces the rule. `restart` only
    /// starts it after that.
    pub fn stop_for_switch() -> Result<()> {
        let m = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)?;
        // A first install has no service yet: nothing to stop.
        let Ok(s) = m.open_service(crate::service::NAME, ServiceAccess::QUERY_STATUS | ServiceAccess::STOP) else {
            return Ok(());
        };
        stop_and_wait(&s)
    }

    fn stop_and_wait(s: &windows_service::service::Service) -> Result<()> {
        let status = s.query_status()?;
        if status.current_state != ServiceState::Stopped {
            let held = status.process_id.and_then(|pid| Some((pid, hold(pid)?)));
            let _ = s.stop();
            // B44 W5: the API's stop waits for each fiscal operation in flight (a Z report owing its
            // float, up to 1710 s), then the database shuts down cleanly: up to 1765 s under the SCM.
            // The helper waits HELPER_STOP_WAIT, above the limit the service itself reports.
            let stopped = super::wait_for_stop(&mut crate::helper::Wall(std::time::Instant::now()), &mut || Ok(s.query_status()?.current_state == ServiceState::Stopped))?;
            if !stopped {
                if let Some((pid, process)) = super::to_end(held, &mut || Ok(s.query_status()?.process_id), &mut hold)? {
                    tracing::warn!(pid, secs = HELPER_STOP_WAIT.as_secs(), "the service did not stop within the helper's wait: ending it");
                    // SAFETY: the handle is open, with the right to end its process.
                    unsafe { windows_sys::Win32::System::Threading::TerminateProcess(process.as_raw_handle(), 1) };
                    std::thread::sleep(Duration::from_secs(2));
                }
            }
        }
        Ok(())
    }

    /// The process that has the id `pid`, to be ended. ⚠ Windows gives the id to no other while this is open.
    pub(super) fn hold(pid: u32) -> Option<OwnedHandle> {
        use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_TERMINATE};
        // SAFETY: a handle opened here is this one's own.
        let process = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
        if process.is_null() {
            tracing::warn!(pid, error = %std::io::Error::last_os_error(), "the service's process cannot be opened, to be ended if it does not stop");
            return None;
        }
        // SAFETY: as above.
        Some(unsafe { OwnedHandle::from_raw_handle(process) })
    }

    /// Start the helper if it is not running already. #1414 (F2): a run that is ending (STOP_PENDING)
    /// is waited for, ten seconds at most, and the helper then started: a start asked while a run ends
    /// started nothing. A person's command checks afterwards that a run took its mark up
    /// (`helper.rs#handed_over`).
    pub fn start_helper() -> Result<()> {
        let m = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)?;
        let s = m.open_service(HELPER, ServiceAccess::QUERY_STATUS | ServiceAccess::START)?;
        for _ in 0..20 {
            if s.query_status()?.current_state != ServiceState::StopPending {
                break;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        if s.query_status()?.current_state == ServiceState::Stopped {
            s.start::<&str>(&[])?;
        }
        Ok(())
    }

    /// B47 mend 5 (F3): the SCM sets no limit on a service that runs: a run of the helper ends with the
    /// machine, or when it is stopped.
    pub fn helper_run_limit() -> Option<Duration> {
        None
    }

    /// Wake the helper, as the service account may (its DACL): it asks the supervisor itself what to do.
    /// Never waits for a run that is ending (the supervisor's wake looks again 15 s later).
    pub fn wake_helper(_data: &Path) -> Result<()> {
        let m = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)?;
        let s = m.open_service(HELPER, ServiceAccess::QUERY_STATUS | ServiceAccess::START)?;
        if s.query_status()?.current_state == ServiceState::Stopped {
            s.start::<&str>(&[])?;
        }
        Ok(())
    }

    /// #1414 (F1): the SCM's failure actions start a service whose process ends without reporting
    /// STOPPED (killed, out of memory) and, with the non-crash flag, one that reports STOPPED with an
    /// error: always, on every Windows.
    pub fn helper_can_restart() -> bool {
        true
    }

    /// #1414 (F1): the helper's failure actions: `on`, restarted [`super::HELPER_RESTART_AFTER`] after
    /// each abnormal end (the last action repeats for every failure after the third); off, none.
    pub fn helper_failure_actions(on: bool) -> windows_service::service::ServiceFailureActions {
        use windows_service::service::{ServiceAction, ServiceActionType, ServiceFailureActions, ServiceFailureResetPeriod};
        let restart = ServiceAction { action_type: ServiceActionType::Restart, delay: super::HELPER_RESTART_AFTER };
        ServiceFailureActions {
            reset_period: ServiceFailureResetPeriod::After(Duration::from_secs(24 * 3600)),
            reboot_msg: None,
            command: None,
            actions: Some(if on { vec![restart.clone(), restart.clone(), restart] } else { vec![] }),
        }
    }

    /// #1414 (F1): the helper's own service started again by the SCM after an abnormal end (`on`), or
    /// not; written only when it says otherwise. `true` when it was written. A stop asked of it (a
    /// person's `Stop-Service`, the MSI's) ends its run with no error, and starts nothing again.
    pub fn keep_helper_restart(on: bool) -> Result<bool> {
        let m = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)?;
        let s = m.open_service(HELPER, ServiceAccess::QUERY_CONFIG | ServiceAccess::CHANGE_CONFIG | ServiceAccess::START).context("opening the helper service")?;
        let wanted = helper_failure_actions(on);
        let has = s.get_failure_actions().ok().and_then(|a| a.actions).unwrap_or_default();
        if Some(&has) == wanted.actions.as_ref() && (!on || s.get_failure_actions_on_non_crash_failures().unwrap_or(false)) {
            return Ok(false);
        }
        s.update_failure_actions(wanted).context("setting the helper's failure actions")?;
        if on {
            s.set_failure_actions_on_non_crash_failures(true).context("setting the helper's failure actions")?;
        }
        Ok(true)
    }

    /// #1414 (F1): whether the SCM starts the helper again after an abnormal end now.
    pub fn helper_restart_in_force() -> bool {
        (|| -> Option<bool> {
            let m = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT).ok()?;
            let s = m.open_service(HELPER, ServiceAccess::QUERY_CONFIG).ok()?;
            Some(s.get_failure_actions().ok()?.actions?.iter().any(|a| a.action_type == windows_service::service::ServiceActionType::Restart))
        })()
        .unwrap_or(false)
    }

    /// Remove the helper service (the package's removal).
    pub fn remove_helper() -> Result<()> {
        let m = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)?;
        let s = match m.open_service(HELPER, ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::DELETE) {
            Ok(s) => s,
            Err(windows_service::Error::Winapi(e)) if e.raw_os_error() == Some(1060) => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        if s.query_status()?.current_state != ServiceState::Stopped {
            let _ = s.stop();
            for _ in 0..60 {
                std::thread::sleep(Duration::from_millis(500));
                if s.query_status()?.current_state == ServiceState::Stopped {
                    break;
                }
            }
        }
        s.delete()?;
        Ok(())
    }
}

#[cfg(unix)]
mod unix {
    use super::*;
    #[cfg(target_os = "macos")]
    pub use crate::launchd::live::{helper_can_restart, helper_restart_in_force, helper_run_limit, keep_helper_restart, observe, remove_helper, restart, start_helper};

    #[cfg(target_os = "linux")]
    pub const UNIT: &str = "lgr-server.service";
    #[cfg(target_os = "linux")]
    pub const HELPER_UNIT: &str = "lgr-server-update.service";

    /// Point `<root>/<name>` at `versions/<version>`: a new link renamed over the old one.
    fn relink(root: &Root, name: &str, version: &str) -> Result<()> {
        let link = root.0.join(name);
        let tmp = root.0.join(format!(".{name}.tmp"));
        let _ = std::fs::remove_file(&tmp);
        std::os::unix::fs::symlink(Path::new(crate::install::VERSIONS_DIR).join(version), &tmp).with_context(|| format!("linking {}", tmp.display()))?;
        std::fs::rename(&tmp, &link).with_context(|| format!("pointing {} at {version}", link.display()))?;
        // The switch is the rename: flushed, a power cut after it cannot point back.
        crate::config::sync_dir(&root.0)
    }

    pub fn point_service(root: &Root, version: &str, _data: &Path, _first: bool) -> Result<()> {
        relink(root, "current", version)
    }

    pub fn point_helper(root: &Root, version: &str) -> Result<()> {
        relink(root, "lkg", version)
    }

    pub fn service_version(root: &Root) -> Option<String> {
        let target = std::fs::read_link(root.0.join("current")).ok()?;
        (target.parent()? == Path::new(crate::install::VERSIONS_DIR)).then(|| target.file_name().map(|v| v.to_string_lossy().into_owned())).flatten()
    }

    /// `systemctl <args>`'s answer: also what the update helper reads the service's configuration
    /// from (`service_env.rs`).
    #[cfg(target_os = "linux")]
    pub fn systemctl(args: &[&str]) -> Result<String> {
        let out = std::process::Command::new("systemctl").args(args).output().context("running systemctl")?;
        if !out.status.success() {
            anyhow::bail!("systemctl {args:?}: {}", String::from_utf8_lossy(&out.stderr).trim());
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// Is systemd running this machine? A container may have none: nothing then watches a switch.
    pub fn has_systemd() -> bool {
        Path::new("/run/systemd/system").is_dir()
    }

    #[cfg(target_os = "linux")]
    pub fn observe() -> Result<Observed> {
        let text = systemctl(&["show", UNIT, "--property=ActiveState,SubState,MainPID,NRestarts"])?;
        Ok(super::observed_from_show(&text))
    }

    /// ⚠ `--no-block`: the unit pulls the helper in (Wants=), and the helper is what asks. Waiting for
    /// the restart's jobs would be the helper waiting for itself.
    #[cfg(target_os = "linux")]
    pub fn restart() -> Result<()> {
        systemctl(&["--no-block", "restart", UNIT]).map(|_| ())
    }

    /// Nothing to stop first: no firewall rule follows the version on Linux (#590 is Windows's), and
    /// `restart` is one systemd job.
    pub fn stop_for_switch() -> Result<()> {
        Ok(())
    }

    /// B47 mend 5 (F3): how long systemd lets a run of the helper last (its unit's `TimeoutStartSec`,
    /// 10 hours, 45 minutes on a master whose last package is older), after which it ends it; None
    /// when it sets none or cannot be asked.
    #[cfg(target_os = "linux")]
    pub fn helper_run_limit() -> Option<std::time::Duration> {
        let text = systemctl(&["show", HELPER_UNIT, "--property=TimeoutStartUSec"]).ok()?;
        let value = text.lines().find_map(|l| l.strip_prefix("TimeoutStartUSec="))?;
        super::timespan_secs(value.trim()).filter(|&s| s > 0).map(std::time::Duration::from_secs)
    }

    /// ⚠ A start asked while a run of the oneshot is ending merges into that run and starts nothing:
    /// a person's command checks afterwards that a run took its mark up (`helper.rs#handed_over`, #1414).
    #[cfg(target_os = "linux")]
    pub fn start_helper() -> Result<()> {
        systemctl(&["--no-block", "start", HELPER_UNIT]).map(|_| ())
    }

    /// #1414 (F1): where the helper writes its own restart beside its unit ([`super::helper_restart_dropin`]).
    #[cfg(target_os = "linux")]
    pub const HELPER_RESTART_DROPIN: &str = "/etc/systemd/system/lgr-server-update.service.d/restart.conf";

    /// #1414 (F1): whether systemd here may start the helper's oneshot unit again by itself
    /// (`Restart=on-failure`, systemd 244 and later; an older one refuses to load the unit at all).
    #[cfg(target_os = "linux")]
    pub fn helper_can_restart() -> bool {
        has_systemd() && systemctl(&["--version"]).ok().and_then(|t| super::systemd_release(&t)).is_some_and(|r| r >= super::SYSTEMD_ONESHOT_RESTART)
    }

    /// #1414 (F1): the helper's unit started again by systemd after an abnormal end (`on`: the drop-in
    /// written, where systemd may), or not (taken away). `true` when it changed. `systemctl stop` (a
    /// person's) is never followed by a restart: systemd restarts only a unit that was not asked to stop.
    #[cfg(target_os = "linux")]
    pub fn keep_helper_restart(on: bool) -> Result<bool> {
        let wanted = (on && helper_can_restart()).then(super::helper_restart_dropin);
        super::keep_dropin(Path::new(HELPER_RESTART_DROPIN), wanted.as_deref(), &mut || systemctl(&["daemon-reload"]).map(|_| ()))
    }

    /// #1414 (F1): whether systemd starts the helper again after an abnormal end now, by what it read.
    #[cfg(target_os = "linux")]
    pub fn helper_restart_in_force() -> bool {
        systemctl(&["show", HELPER_UNIT, "--property=Restart"]).is_ok_and(|t| t.lines().any(|l| l.trim() == "Restart=on-failure"))
    }

    #[cfg(target_os = "linux")]
    pub fn remove_helper() -> Result<()> {
        let _ = systemctl(&["stop", HELPER_UNIT]);
        Ok(())
    }

    /// The file `lgr-server-update.path` watches: the service user may touch it, and that only wakes
    /// the helper, which reads nothing from it.
    pub fn wake_file(data: &Path) -> PathBuf {
        data.join("run").join("update-wake")
    }

    /// Wake the helper: touch the file its path unit watches.
    pub fn wake_helper(data: &Path) -> Result<()> {
        let f = wake_file(data);
        if let Some(dir) = f.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(&f, crate::install::now_secs().to_string()).with_context(|| format!("writing {}", f.display()))
    }

    /// No firewall rule of ours on Linux: the distribution's firewall is the operator's.
    pub fn remove_firewall() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    /// B47 mend 5 (F3): the helper's unit's limit, as `systemctl show` writes it, read in seconds.
    #[test]
    fn a_span_systemctl_writes_is_read_in_seconds() {
        assert_eq!(timespan_secs("10h"), Some(36_000));
        assert_eq!(timespan_secs("45min"), Some(2_700));
        assert_eq!(timespan_secs("1h 30min"), Some(5_400));
        assert_eq!(timespan_secs("1min 30s"), Some(90));
        assert_eq!(timespan_secs("1.500s"), Some(1));
        assert_eq!(timespan_secs("infinity"), None);
        assert_eq!(timespan_secs(""), None);
        assert_eq!(timespan_secs("10 parsecs"), None);
    }

    /// B44 W6: the helper's wait for a stop it asked is [`HELPER_STOP_WAIT`]: a stop of 1800 s (the
    /// limit the service reports) is waited for; one that never ends is given up on at 1860 s, not
    /// sooner, and `stop_and_wait` then ends the process (a fake clock).
    #[test]
    fn the_helper_waits_helper_stop_wait_for_a_stop_it_asked() {
        use std::time::Duration;
        #[derive(Clone, Default)]
        struct Fake(std::rc::Rc<std::cell::Cell<Duration>>);
        impl crate::helper::Clock for Fake {
            fn elapsed(&self) -> Duration {
                self.0.get()
            }
            fn sleep(&mut self, d: Duration) {
                self.0.set(self.0.get() + d);
            }
        }
        // A stop that ends at the limit the service reports: waited for.
        let limit = crate::service::SCM_STOP_LIMIT;
        let clock = Fake::default();
        let now = clock.clone();
        assert!(wait_for_stop(&mut clock.clone(), &mut || Ok(now.0.get() >= limit)).unwrap());
        assert_eq!(clock.0.get(), limit);
        // A stop that never ends: given up on at HELPER_STOP_WAIT, and not before.
        let clock = Fake::default();
        assert!(!wait_for_stop(&mut clock.clone(), &mut || Ok(false)).unwrap());
        assert_eq!(clock.0.get(), HELPER_STOP_WAIT);
        assert_eq!(HELPER_STOP_WAIT, Duration::from_secs(1860));
    }

    /// B44 (the fresh review's 5a): a service that is stopping is read as stopping, on both service
    /// managers, and as neither running nor crashed: systemd's `deactivating`, the SCM's STOP_PENDING.
    #[test]
    fn a_stopping_service_is_read_as_stopping() {
        let show = |state: &str, sub: &str| observed_from_show(&format!("ActiveState={state}\nSubState={sub}\nMainPID=42\nNRestarts=0\n"));
        let o = show("deactivating", "stop-sigterm");
        assert!(o.stopping && !o.running, "{o:?}");
        assert!(!show("active", "running").stopping);
        assert!(!show("inactive", "dead").stopping);
        #[cfg(windows)]
        {
            use windows_service::service::{ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus, ServiceType};
            let scm = |state, code: u32| {
                observed_from_scm(&ServiceStatus {
                    service_type: ServiceType::OWN_PROCESS,
                    current_state: state,
                    controls_accepted: ServiceControlAccept::empty(),
                    exit_code: ServiceExitCode::Win32(code),
                    checkpoint: 1,
                    wait_hint: std::time::Duration::from_secs(180),
                    process_id: Some(42),
                })
            };
            let o = scm(ServiceState::StopPending, 0);
            assert_eq!((o.stopping, o.running, o.crashed), (true, false, Some(false)), "{o:?}");
            for state in [ServiceState::Running, ServiceState::Stopped, ServiceState::StartPending] {
                assert!(!scm(state, 0).stopping, "{state:?}");
            }
            assert_eq!(scm(ServiceState::Stopped, 1067).crashed, Some(true));
        }
    }

    /// #1414 (F1): systemd's release read off `systemctl --version`; the drop-in restarts the helper
    /// a minute after an abnormal end; it is written only from the release that may load it.
    #[test]
    fn the_helpers_own_restart_is_written_only_where_systemd_loads_it() {
        assert_eq!(systemd_release("systemd 255 (255.4-1ubuntu8)\n+PAM +AUDIT +SELINUX\n"), Some(255));
        assert_eq!(systemd_release("systemd 249 (249.11-0ubuntu3.12)"), Some(249));
        assert_eq!(systemd_release("systemd 241\n"), Some(241));
        assert_eq!(systemd_release("not systemd"), None);
        assert_eq!(SYSTEMD_ONESHOT_RESTART, 244);
        let text = helper_restart_dropin();
        assert!(text.contains("\n[Service]\nRestart=on-failure\nRestartSec=60\n"), "{text}");
        assert_eq!(HELPER_RESTART_AFTER, std::time::Duration::from_secs(60));
        #[cfg(windows)]
        {
            use windows_service::service::{ServiceActionType, ServiceFailureResetPeriod};
            let on = helper_failure_actions(true);
            let actions = on.actions.unwrap();
            assert_eq!(actions.len(), 3);
            assert!(actions.iter().all(|a| a.action_type == ServiceActionType::Restart && a.delay == HELPER_RESTART_AFTER));
            assert_eq!(on.reset_period, ServiceFailureResetPeriod::After(std::time::Duration::from_secs(24 * 3600)));
            assert_eq!(helper_failure_actions(false).actions, Some(vec![]), "off: none, deleted");
        }
    }

    /// #1414 (F1): the drop-in written and read again only when it says otherwise, taken away with its
    /// folder when nothing else is in it (an operator's drop-ins stay), and put back as it was when
    /// systemd does not read it again.
    #[test]
    fn the_helpers_drop_in_is_kept_taken_away_and_put_back() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("lgr-server-update.service.d").join("restart.conf");
        let mut reloads = 0;
        assert!(keep_dropin(&file, Some("on"), &mut || {
            reloads += 1;
            Ok(())
        })
        .unwrap());
        assert!(!keep_dropin(&file, Some("on"), &mut || {
            reloads += 1;
            Ok(())
        })
        .unwrap());
        assert_eq!((std::fs::read_to_string(&file).unwrap().as_str(), reloads), ("on", 1));
        // A reload refused: what was there is put back.
        assert!(keep_dropin(&file, None, &mut || anyhow::bail!("no bus")).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "on");
        assert!(keep_dropin(&file, Some("other"), &mut || anyhow::bail!("no bus")).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "on");
        // Taken away, and the folder with it; an operator's drop-in keeps the folder.
        assert!(keep_dropin(&file, None, &mut || Ok(())).unwrap());
        assert!(!file.exists() && !file.parent().unwrap().exists());
        assert!(!keep_dropin(&file, None, &mut || panic!("nothing to read again")).unwrap());
        keep_dropin(&file, Some("on"), &mut || Ok(())).unwrap();
        std::fs::write(file.parent().unwrap().join("override.conf"), "[Service]\n").unwrap();
        keep_dropin(&file, None, &mut || Ok(())).unwrap();
        assert!(!file.exists() && file.parent().unwrap().join("override.conf").exists());
    }

    /// FR-20.156 (#1911): the service's process alone is ended after the wait, whoever has its id by then, and one that hangs always is.
    #[test]
    fn only_the_services_own_process_is_ended_and_one_that_hangs_always_is() {
        // What has each id, and what the service manager answers, one after the other (the last one stays).
        let end = |held: Option<(u32, &'static str)>, has: &[(u32, &'static str)], says: &[Option<u32>]| {
            let mut asked = 0;
            let mut named = || {
                asked += 1;
                Ok(says[(asked - 1).min(says.len() - 1)])
            };
            to_end(held, &mut named, &mut |pid| has.iter().find(|h| h.0 == pid).map(|h| h.1)).unwrap()
        };
        assert_eq!(end(Some((8, "the service")), &[(8, "the service")], &[Some(8)]), Some((8, "the service")), "it hangs");
        assert_eq!(end(None, &[(8, "the service")], &[Some(8)]), Some((8, "the service")), "it hangs, and could not be opened before");
        assert_eq!(end(Some((8, "the service")), &[(8, "the service"), (12, "started since")], &[Some(12)]), Some((12, "started since")), "another start of it hangs");
        // It ended between the question and the opening, and its id was given out again.
        assert_eq!(end(None, &[(8, "a till's browser")], &[Some(8), None]), None);
        assert_eq!(end(Some((8, "the service")), &[(8, "the service"), (12, "a till's browser")], &[Some(12), Some(16)]), None);
        assert_eq!(end(None, &[(8, "a till's browser"), (12, "started since")], &[Some(8), Some(12)]), Some((12, "started since")), "asked again");
        assert_eq!(end(Some((8, "the service")), &[(8, "the service")], &[None]), None, "it stopped");
    }

    /// FR-20.156 (#1911): a process that is held keeps its id when it has ended, so whoever has that id is it.
    #[cfg(windows)]
    #[test]
    fn a_process_that_is_held_keeps_its_id_when_it_has_ended() {
        let mut child = std::process::Command::new("cmd").args(["/c", "exit 0"]).spawn().unwrap();
        let pid = child.id();
        let (held, began) = (hold(pid).unwrap(), crate::birth::born(pid));
        child.wait().unwrap();
        drop(child);
        assert!(began.is_some() && crate::birth::born(pid) == began);
        drop(held);
    }

    #[test]
    fn a_running_servers_rule_is_never_moved_out_from_under_it() {
        // #590: soak-t2's update moved the rule while 0.1.10 still held every till's connection.
        assert_eq!(rule_change(true), RuleChange::Add);
        assert_eq!(rule_change(false), RuleChange::Replace);
    }

    #[test]
    fn a_service_sid_is_the_one_windows_computes() {
        // `sc showsid TrustedInstaller`: the same algorithm for every service.
        assert_eq!(service_sid("TrustedInstaller"), "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464");
        assert_eq!(service_sid("trustedinstaller"), service_sid("TrustedInstaller"), "the name is upper-cased first");
    }

    #[test]
    fn the_service_account_may_start_the_helper_and_nothing_more() {
        let sddl = helper_sddl("S-1-5-80-1-2-3-4-5");
        assert!(sddl.ends_with("(A;;LCRP;;;S-1-5-80-1-2-3-4-5)"));
        // Only SYSTEM and the administrators may stop, reconfigure or delete it.
        let stoppers: Vec<_> = sddl.split(")(").filter(|ace| ace.contains("WP")).collect();
        assert_eq!(stoppers.len(), 2);
        assert!(stoppers.iter().all(|a| a.ends_with(";;;SY") || a.ends_with(";;;BA")));
    }

    #[test]
    fn the_running_version_is_read_off_the_service_command_line() {
        let root = Root(PathBuf::from(if cfg!(windows) { r"C:\Program Files\LGR Server" } else { "/opt/lgr-server" }));
        let exe = root.exe_of("0.2.0");
        assert_eq!(version_in(&format!("\"{}\" service run", exe.display()), &root).as_deref(), Some("0.2.0"));
        // Another root, another program, a development build: not one of this root's versions.
        assert_eq!(version_in(&format!("\"{}\" service run", Root(PathBuf::from("/elsewhere")).exe_of("0.2.0").display()), &root), None);
        assert_eq!(version_in("\"C:\\tools\\other.exe\" run", &root), None);
    }
}
