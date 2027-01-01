//! FR-14.28 — the step `update.rs` stops short of: download an update, prove it is ours, run it.
//!
//! ⚠ **An updater that accepts an artifact it should not is remote code execution on every till
//! in the fleet.** So nothing here runs an installer until BOTH of these pass, each against an
//! anchor compiled into this binary — never one the hub, the manifest or a setting supplies:
//!
//!   1. **minisign**, against `updater.pub`. The plugin checks it while downloading; it is checked
//!      again here, together with the version binding below, because the plugin's own version
//!      binding cannot be used (see `signed_file_matches`).
//!   2. **The platform's own signature**, against roomler's identity:
//!      - Windows: Authenticode — a valid chain to a root the OS trusts AND the publisher CN
//!        exactly `G ROX LTD`;
//!      - macOS: Developer ID — `codesign --verify --deep --strict`, Team ID exactly `4TG7586MY5`,
//!        AND Gatekeeper's verdict `source=Notarized Developer ID`.
//!
//!   A leaked minisign key alone therefore installs nothing.
//!
//! ⚠ Every check fails closed. An empty `updater.pub` is `updater_not_configured`; an unreadable
//! signature is a refusal, not a skipped check.
//!
//! ⚠ Covered: Windows per-user (NSIS) and macOS where the user can write the app's folder. The
//! MSI is per-machine and never self-installs; a macOS app the user cannot write would make the
//! plugin ask for an admin password, which the shell never does (`update::detect_install_kind_here`);
//! Linux deb/rpm would need elevation too. The hub offers no manifest for Linux.

use base64::Engine;
use tauri::Manager;

/// The updater's public key, from the file the release pipeline signs against.
///
/// ⚠ `include_str!`, so it is fixed at COMPILE time. A key read at runtime — from settings, the
/// environment or the hub — would be a key an attacker could replace.
const UPDATER_PUBKEY: &str = include_str!("../updater.pub");

/// The Authenticode publisher every LGR Desktop Windows installer is signed by (FR-14.3, roomler's
/// Azure Trusted Signing profile). Compared against the certificate subject's CN, exactly.
// ⚠ Each platform's helpers are compiled — and unit-tested — on EVERY platform, so a parsing bug in
// the macOS checks shows up in Windows/Linux CI too; only the OS that calls them uses them.
#[cfg_attr(not(windows), allow(dead_code))]
pub const EXPECTED_PUBLISHER: &str = "G ROX LTD";

/// roomler's Apple Developer Team ID: `Developer ID Application: G ROX EOOD (4TG7586MY5)`, as the
/// release logs show it signing every `.app`. ⚠ The Team ID, never the organisation name: anyone
/// can call their company "G ROX EOOD", but Apple issues a Team ID to exactly one account.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const EXPECTED_TEAM_ID: &str = "4TG7586MY5";

/// The pinned key, or `None` while none has been generated (FR-14.28's one-time setup).
pub fn pubkey() -> Option<&'static str> {
    let k = UPDATER_PUBKEY.trim();
    (!k.is_empty()).then_some(k)
}

/// The Tauri `<target>-<arch>` this build can self-install on, as the hub's `/update` names it.
pub fn platform() -> Option<&'static str> {
    if cfg!(all(windows, target_arch = "x86_64")) {
        Some("windows-x86_64")
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("darwin-aarch64")
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        Some("darwin-x86_64")
    } else {
        None
    }
}

/// What follows the version in the name of the update file for `platform`.
pub fn artifact_tail(platform: &str) -> Option<&'static str> {
    match platform {
        "windows-x86_64" => Some("_x64-setup.exe"),
        "darwin-aarch64" => Some("_aarch64.app.tar.gz"),
        "darwin-x86_64" => Some("_x64.app.tar.gz"),
        _ => None,
    }
}

/// How the release names the update file of `version` for `platform`. The hub's
/// `UPDATER_INSTALLERS` matches the same suffixes, and the release pipeline produces them.
///
/// ⚠ The version sits between `_` and `_`, so `0.1.6` can never match a file of `10.1.6` or `0.1.60`.
pub fn artifact_suffix(platform: &str, version: &str) -> Option<String> {
    artifact_tail(platform).map(|tail| format!("_{version}{tail}"))
}

/// lgr#999 — the tail of a kept installer's name on the one platform whose installer a crash loop
/// re-runs: Windows' per-user NSIS installer, with no question and without elevating
/// (`rollback::INSTALLER_ARGS`). `None` elsewhere, where a crash loop is reported instead.
pub fn rollback_tail() -> Option<&'static str> {
    platform().filter(|p| *p == "windows-x86_64").and_then(artifact_tail)
}

/// Check `data` against `signature` (the `.sig` file's base64) with the pinned `pubkey`, and that
/// the signature was made for a file whose name ends with `expected_suffix` (which carries the
/// version — `artifact_suffix`).
///
/// ⚠ **The version binding is ours, not the plugin's.** Its `requireSignedVersion` reads a
/// `version:` field from the trusted comment, and the Tauri CLI the release pipeline pins (2.10.1)
/// writes none — its `signer sign` records `timestamp:` and `file:`. Without SOME binding, a
/// tampered manifest could pair "version 9.9.9" with an OLDER genuine installer and its genuine
/// signature, and every till would downgrade to a build with known bugs. The file name carries the
/// version, and the trusted comment is covered by minisign's global signature, so it serves.
pub fn verify_minisign(data: &[u8], signature: &str, pubkey: &str, expected_suffix: &str) -> Result<(), String> {
    use minisign_verify::{PublicKey, Signature};
    let b64 = base64::engine::general_purpose::STANDARD;
    let decode = |s: &str| -> Result<String, String> {
        let bytes = b64.decode(s.trim()).map_err(|_| "signature_unreadable".to_string())?;
        String::from_utf8(bytes).map_err(|_| "signature_unreadable".to_string())
    };
    let pk = PublicKey::decode(&decode(pubkey)?).map_err(|_| "updater_key_unreadable".to_string())?;
    let sig = Signature::decode(&decode(signature)?).map_err(|_| "signature_unreadable".to_string())?;
    // ⚠ `allow_legacy = false`: Tauri signs prehashed (`ED`) signatures, and accepting the legacy
    // non-prehashed form would only widen what a forged file could be.
    pk.verify(data, &sig, false).map_err(|_| "minisign_invalid".to_string())?;
    // Only NOW is the trusted comment trustworthy: `verify` is what checked the signature over it.
    if !signed_file_matches(sig.trusted_comment(), expected_suffix) {
        return Err("signed_for_another_version".into());
    }
    Ok(())
}

/// Does the trusted comment's `file:` end with `suffix`?
fn signed_file_matches(trusted_comment: &str, suffix: &str) -> bool {
    trusted_comment
        .split('\t')
        .find_map(|f| f.strip_prefix("file:"))
        .is_some_and(|file| file.ends_with(suffix))
}

// ── Windows: Authenticode ────────────────────────────────────────────────────────────────────

/// The CN of an X.500 subject as Windows prints it: `CN=G ROX LTD, O=G ROX LTD, L=London, C=GB`.
///
/// ⚠ Exact component, never a substring of the whole subject. `O=G ROX LTD` on an attacker's own
/// certificate, or `CN=G ROX LTD Impersonations`, must not pass.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn subject_cn(subject: &str) -> Option<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    for c in subject.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                cur.push(c);
            }
            ',' if !quoted => parts.push(std::mem::take(&mut cur)),
            _ => cur.push(c),
        }
    }
    parts.push(cur);
    parts.iter().find_map(|p| {
        let v = p.trim().strip_prefix("CN=")?;
        Some(v.trim().trim_matches('"').to_string())
    })
}

/// What Windows says about a file's Authenticode signature.
#[derive(Debug, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct Authenticode {
    /// `Valid` | `NotSigned` | `HashMismatch` | `UnknownError` | …
    pub status: String,
    pub subject: String,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl Authenticode {
    /// ⚠ BOTH: a valid chain AND the pinned publisher. Valid alone accepts anyone's certificate.
    pub fn trusted(&self) -> bool {
        self.status == "Valid" && subject_cn(&self.subject).as_deref() == Some(EXPECTED_PUBLISHER)
    }
}

/// The longest Windows may take to answer about a signature: a cold PowerShell on a slow till takes seconds.
#[cfg(windows)]
const AUTHENTICODE_LIMIT: std::time::Duration = std::time::Duration::from_secs(60);

/// Ask Windows (WinVerifyTrust, through `Get-AuthenticodeSignature`) about `path`.
///
/// ⚠ PowerShell rather than raw WinVerifyTrust FFI: it is the exact check the release pipeline
/// runs on the same file (`desktop-release.yml`), so CI and the till cannot disagree about what
/// "signed" means. The path travels in an environment variable, never in the script text.
///
/// ⚠ **`PSModulePath` is removed for the child.** Started from a PowerShell 7 session (the release
/// pipeline's `pwsh`, or an IT script on a till), this process inherits PS7's module path, and
/// Windows PowerShell 5.1 then tries to load PS7's `Microsoft.PowerShell.Security` and fails:
/// "the module could not be loaded". That is a NON-terminating error, so the script used to exit 0
/// with empty output — 0.1.6's release read `status= subject=`. (PS7 itself scrubs the variable
/// when IT starts `powershell.exe`, which is why running the same command from pwsh by hand
/// works.) Without the variable, 5.1 builds its own default.
///
/// ⚠ And no result is ever silent again: `$ErrorActionPreference = 'Stop'` turns any failure into
/// a non-zero exit, an empty status is an error, and both carry PowerShell's own message.
#[cfg(windows)]
pub fn authenticode(path: &std::path::Path) -> Result<Authenticode, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let script = "$ErrorActionPreference = 'Stop'; \
                  $s = Get-AuthenticodeSignature -LiteralPath $env:LGR_VERIFY_PATH; \
                  [Console]::Out.WriteLine([string]$s.Status); \
                  [Console]::Out.WriteLine([string]$s.SignerCertificate.Subject)";
    let failed = |e: std::io::Error| format!("authenticode_check_failed: {e}");
    let mut child = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script])
        .env("LGR_VERIFY_PATH", path)
        .env_remove("PSModulePath")
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(failed)?;
    // ⚠ Ended after `AUTHENTICODE_LIMIT`: a PowerShell that hangs would hold the start of the till, and the keeper.
    let began = std::time::Instant::now();
    while child.try_wait().map_err(failed)?.is_none() {
        if began.elapsed() >= AUTHENTICODE_LIMIT {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("authenticode_check_failed: no answer in {} s", AUTHENTICODE_LIMIT.as_secs()));
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let out = child.wait_with_output().map_err(failed)?;
    let stderr = || {
        let s = String::from_utf8_lossy(&out.stderr);
        let first = s.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("no message");
        first.chars().take(300).collect::<String>()
    };
    if !out.status.success() {
        return Err(format!("authenticode_check_failed: {}", stderr()));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let status = lines.next().unwrap_or_default().trim().to_string();
    let subject = lines.next().unwrap_or_default().trim().to_string();
    if status.is_empty() {
        return Err(format!("authenticode_check_failed: no status ({})", stderr()));
    }
    Ok(Authenticode { status, subject })
}

// ── macOS: Developer ID + notarisation ───────────────────────────────────────────────────────

/// The `TeamIdentifier=` line of `codesign -dv --verbose=2` (which codesign prints to STDERR).
///
/// ⚠ A whole line, compared exactly by the caller. `TeamIdentifier=not set` is what an ad-hoc
/// signed app prints, and must read as "not 4TG7586MY5", not as a parse error to skip past.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn codesign_team_id(codesign_dv_output: &str) -> Option<&str> {
    codesign_dv_output.lines().find_map(|l| l.trim().strip_prefix("TeamIdentifier="))
}

/// Did `spctl --assess --type execute -vv` accept the app as NOTARISED?
///
/// ⚠ `accepted` alone is not enough: a Developer ID app that was never notarised is "accepted"
/// on a machine with Gatekeeper relaxed, with `source=Developer ID` — and refused on every
/// customer Mac. Only `source=Notarized Developer ID` is the real verdict (the release pipeline
/// greps for the same line).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn spctl_notarized(spctl_output: &str) -> bool {
    let accepted = spctl_output.lines().any(|l| l.trim_end().ends_with(": accepted"));
    let notarized = spctl_output.lines().any(|l| l.trim() == "source=Notarized Developer ID");
    accepted && notarized
}

/// What macOS says about an `.app`.
#[derive(Debug, PartialEq, Eq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct DeveloperId {
    /// `codesign --verify --deep --strict` succeeded.
    pub signature_valid: bool,
    pub team_id: Option<String>,
    pub notarized: bool,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl DeveloperId {
    /// ⚠ ALL THREE. A valid signature by another team, or roomler's team without notarisation,
    /// is not something to put on a customer's machine.
    pub fn trusted(&self) -> bool {
        self.signature_valid && self.team_id.as_deref() == Some(EXPECTED_TEAM_ID) && self.notarized
    }
}

#[cfg(target_os = "macos")]
fn developer_id(app: &std::path::Path) -> Result<DeveloperId, String> {
    use std::process::Command;
    let run = |cmd: &str, args: &[&std::ffi::OsStr]| {
        Command::new(cmd).args(args).output().map_err(|e| format!("{cmd}_failed: {e}"))
    };
    let p = app.as_os_str();
    let verify = run("/usr/bin/codesign", &["--verify".as_ref(), "--deep".as_ref(), "--strict".as_ref(), p])?;
    let display = run("/usr/bin/codesign", &["-dv".as_ref(), "--verbose=2".as_ref(), p])?;
    let assess = run("/usr/sbin/spctl", &["--assess".as_ref(), "--type".as_ref(), "execute".as_ref(), "-vv".as_ref(), p])?;
    // codesign and spctl both report on STDERR.
    let dv = String::from_utf8_lossy(&display.stderr);
    let sp = format!("{}{}", String::from_utf8_lossy(&assess.stdout), String::from_utf8_lossy(&assess.stderr));
    Ok(DeveloperId {
        signature_valid: verify.status.success(),
        team_id: codesign_team_id(&dv).map(str::to_string),
        notarized: assess.status.success() && spctl_notarized(&sp),
    })
}

/// Unpack an update archive into `dir` and return the `.app` at its root.
///
/// ⚠ Only ever called AFTER minisign has accepted the bytes, so the archive is one the release
/// pipeline produced, not something a hub or a network path chose.
#[cfg(target_os = "macos")]
fn unpack_app(archive: &std::path::Path, dir: &std::path::Path) -> Result<std::path::PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let out = std::process::Command::new("/usr/bin/tar")
        .arg("-xzf")
        .arg(archive)
        .arg("-C")
        .arg(dir)
        .output()
        .map_err(|e| format!("tar_failed: {e}"))?;
    if !out.status.success() {
        return Err("update_archive_unreadable".into());
    }
    let apps: Vec<_> = std::fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "app"))
        .collect();
    match apps.as_slice() {
        [one] => Ok(one.clone()),
        _ => Err(format!("update_archive_unexpected: {} .app bundles at the root", apps.len())),
    }
}

// ── Both checks ──────────────────────────────────────────────────────────────────────────────

/// The platform signature check on bytes minisign has already accepted. Returns what was proven,
/// for the log.
fn platform_signature(bytes: &[u8], suffix: &str, scratch: &std::path::Path) -> Result<String, String> {
    // The check needs the bytes on disk. ⚠ The plugin installs from the SAME in-memory bytes (it
    // writes or unpacks its own copy), so nothing can swap the file between this check and the run.
    let path = scratch.join(format!("lgr-desktop-update{suffix}"));
    std::fs::write(&path, bytes).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    let result = platform_signature_of(&path, scratch);
    let _ = std::fs::remove_file(&path);
    result
}

/// The platform signature check on the file at `path`, as it is on disk: a copy of bytes about
/// to be installed (`platform_signature`), or the kept installer a rollback is about to run.
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
fn platform_signature_of(path: &std::path::Path, scratch: &std::path::Path) -> Result<String, String> {
    #[cfg(windows)]
    let result = {
        let sig = authenticode(path)?;
        if !sig.trusted() {
            return Err(format!("authenticode_untrusted: status={} subject={}", sig.status, sig.subject));
        }
        Ok(format!("Authenticode {}", sig.subject))
    };

    #[cfg(target_os = "macos")]
    let result = {
        let dir = scratch.join("lgr-desktop-update-unpacked");
        let _ = std::fs::remove_dir_all(&dir);
        let r = unpack_app(path, &dir).and_then(|app| developer_id(&app));
        let _ = std::fs::remove_dir_all(&dir);
        let id = r?;
        if !id.trusted() {
            return Err(format!(
                "developer_id_untrusted: signature_valid={} team={:?} notarized={}",
                id.signature_valid, id.team_id, id.notarized
            ));
        }
        Ok(format!("Developer ID team {EXPECTED_TEAM_ID}, notarised"))
    };

    #[cfg(not(any(windows, target_os = "macos")))]
    let result = Err("updater_unsupported_platform".to_string());

    result
}

/// minisign against the pinned key, bound to `version` for THIS build's platform. Returns the
/// suffix it bound the signature to.
fn signed_here(bytes: &[u8], signature: &str, version: &str) -> Result<String, String> {
    let key = pubkey().ok_or("updater_not_configured")?;
    let platform = platform().ok_or("updater_unsupported_platform")?;
    let suffix = artifact_suffix(platform, version).ok_or("updater_unsupported_platform")?;
    verify_minisign(bytes, signature, key, &suffix)?;
    Ok(suffix)
}

/// Both checks on bytes already in hand, for THIS build's platform. Shared by the install path
/// and `--verify-update`, so the release pipeline runs exactly what a till will.
pub fn verify_installer(
    bytes: &[u8],
    signature: &str,
    version: &str,
    scratch: &std::path::Path,
) -> Result<String, String> {
    let suffix = signed_here(bytes, signature, version)?;
    platform_signature(bytes, &suffix, scratch)
}

/// lgr#999 — both checks on a file on disk: the kept installer a rollback is about to run. The
/// platform's check reads that very file, so what passed is what runs.
pub fn verify_installer_file(
    path: &std::path::Path,
    signature: &str,
    version: &str,
    scratch: &std::path::Path,
) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    signed_here(&bytes, signature, version)?;
    platform_signature_of(path, scratch)
}

/// lgr#999 — the checks a kept installer is held to: an update's own, against the anchors compiled
/// into this binary, never anything the hub or a file beside the installer says.
pub struct Pinned {
    /// Where a check may put what it needs on disk.
    pub scratch: std::path::PathBuf,
}

impl crate::rollback::Verify for Pinned {
    fn signed(&self, bytes: &[u8], signature: &str, version: &str) -> Result<(), String> {
        signed_here(bytes, signature, version).map(|_| ())
    }
    fn bytes(&self, bytes: &[u8], signature: &str, version: &str) -> Result<String, String> {
        verify_installer(bytes, signature, version, &self.scratch)
    }
    fn file(&self, path: &std::path::Path, signature: &str, version: &str) -> Result<String, String> {
        verify_installer_file(path, signature, version, &self.scratch)
    }
}

/// The largest installer a fetch accepts. A release's NSIS installer is a few tens of MB.
const INSTALLER_MAX_BYTES: u64 = 512 * 1024 * 1024;
/// A minisign signature file is a few hundred bytes of base64 (the hub's `SIG_MAX_BYTES`).
const SIGNATURE_MAX_BYTES: u64 = 4096;

/// lgr#999 — one file of a published release, from the hub this desktop is registered with, with
/// the same trust as every other request to it (`trust::client_for`).
fn fetch_release_file(server_url: &str, token: &str, url: &str, cap: u64) -> Result<Vec<u8>, crate::rollback::FetchError> {
    use crate::rollback::FetchError;
    use std::io::Read;
    let client = crate::trust::client_for(server_url, std::time::Duration::from_secs(300)).map_err(FetchError::Failed)?;
    let res = crate::trust::desktop_headers(client.get(url), server_url, token)
        .send()
        .map_err(|e| FetchError::Failed(e.to_string()))?;
    let status = res.status();
    if !status.is_success() {
        let said = format!("HTTP {} for {url}", status.as_u16());
        // 404: not a published release there (or a master, which serves only the one it keeps);
        // 503: downloads are not configured on that server.
        return Err(match status.as_u16() {
            404 | 503 => FetchError::NotServed(said),
            _ => FetchError::Failed(said),
        });
    }
    if res.content_length().is_some_and(|n| n > cap) {
        return Err(FetchError::Failed(format!("{url} is larger than {cap} bytes")));
    }
    let mut body = Vec::new();
    res.take(cap + 1).read_to_end(&mut body).map_err(|e| FetchError::Failed(e.to_string()))?;
    if body.len() as u64 > cap {
        return Err(FetchError::Failed(format!("{url} is larger than {cap} bytes")));
    }
    Ok(body)
}

/// lgr#999 — before installing `update`: keep the installer of `fallback`, the last known good
/// version, as the way back (fetched from the hub and verified when it is not kept already), and
/// `update`'s own verified bytes as the candidate, which becomes the way back once it reaches the
/// UI. The version kept, or why none could be.
///
/// ⚠ Never stops the update: without a kept installer a crash loop is reported instead, which is
/// where every till stood before #999.
fn keep_the_way_back(
    app: &tauri::AppHandle,
    server_url: &str,
    token: &str,
    tail: &'static str,
    fallback: &str,
    update: &tauri_plugin_updater::Update,
    bytes: &[u8],
) -> Result<String, crate::rollback::NotKept> {
    use crate::rollback::{self, not_kept, FetchError, Kept, NotKept, Role};
    let dir = crate::paths::local_dir(app).map_err(|e| NotKept::new(not_kept::CANNOT_STORE, e))?;
    let kept = Kept::new(dir.clone(), tail);
    let way_back = rollback::ensure_last_good(&kept, fallback, &Pinned { scratch: dir }, || {
        let offered = update.download_url.as_str();
        let url = rollback::fallback_installer_url(server_url, offered, &update.version, fallback, tail)
            .ok_or_else(|| FetchError::NotServed(format!("no release file name to go by in {offered}")))?;
        let installer = fetch_release_file(server_url, token, &url, INSTALLER_MAX_BYTES)?;
        let signature = fetch_release_file(server_url, token, &format!("{url}.sig"), SIGNATURE_MAX_BYTES)?;
        let signature = String::from_utf8(signature).map_err(|_| FetchError::Failed("signature_unreadable".into()))?;
        Ok((installer, signature.trim().to_string()))
    });
    if let Err(e) = kept.store(Role::Candidate, &update.version, bytes, &update.signature) {
        // Then the next update fetches this version's installer from the hub instead.
        app.state::<crate::AppState>()
            .logger
            .warn(&format!("update: {} not kept as the next way back: {e}", update.version));
    }
    way_back.map(|k| k.version)
}

/// Download `version` through the hub, verify it, and install it (FR-14.28).
///
/// On Windows a successful call does not return: the plugin starts the installer and exits this
/// process, and the installer restarts the app. On macOS the plugin swaps the `.app` in place and
/// returns; this then restarts into the new version.
///
/// `origin` names who asked in the log: `update:` for a press of Install, `auto-update:` for the
/// background loop (lgr#976).
///
/// B56 (#1287): the shell fetches once and keeps (a later attempt verifies the kept bytes again and
/// does not download again), then takes its turn (`update::take_turn`): the installer starts only on
/// the hub's acknowledgement of `installing`. A hub with no turn to give is answered as built.
pub fn install(
    app: &tauri::AppHandle,
    server_url: &str,
    version: &str,
    origin: crate::update::Origin,
) -> Result<crate::update::TurnOutcome, String> {
    let log = origin.log_prefix();
    let running = app.package_info().version.to_string();
    let Some(Fetched { update, bytes, unkept }) = fetch(app, server_url, version, log)? else {
        return Ok(crate::update::TurnOutcome::Waits { reason: "turn_kept".into(), retry_after_secs: crate::update::SAY_AGAIN_SECS });
    };
    let logger = &app.state::<crate::AppState>().logger;
    let scratch = crate::paths::local_dir(app)?;
    let unkept_here = unkept.is_some();
    let till = TillHere {
        app,
        version,
        way_back: rollback_tail().is_some() && unkept.is_none(),
        back_to: None,
        handover: std::cell::RefCell::new(Some((update, bytes, unkept))),
        log,
    };
    // The turn's reporter decides no word while the turn is in hand here (`update::TURN_IN_HAND`).
    let in_hand = crate::update::InHand::take();
    let outcome = crate::update::take_turn(&HubHere { server_url, version: &running, dir: scratch.clone() }, &till, version)?;
    drop(in_hand);
    if outcome != crate::update::TurnOutcome::NoTurn {
        return Ok(outcome);
    }
    // No turn on this hub (one from before the turn, or the cloud asked not at its start): as built.
    logger.info(&format!("{log}: the hub gives no turn; {version} installs as built{}", if unkept_here { ", with no rollback kept: a crash loop of it is only reported" } else { "" }));
    // ⚠ lgr#1000 — the bridge's bounded wait, as a quit's (`prepare_exit`), right before the
    // installer replaces the app. The decision refused a command in flight, but the download took
    // time, and a sale may have started since. Unlike a quit, an update past the bound does NOT go
    // ahead: it is never worth a fiscal command cut short. Not a final error, so a promise retries.
    if !app.state::<crate::AppState>().bridge.wait_until_idle(crate::bridge::EXIT_WAIT) {
        return Err(crate::update::FISCAL_COMMAND_IN_FLIGHT.into());
    }
    let (update, bytes, unkept) = till.handover.take().ok_or("install_in_progress")?;
    hand_over(app, None, update, bytes, unkept, version, log).map(|()| crate::update::TurnOutcome::Installed)
}

/// A version on this machine, proven: the plugin's update, its bytes, and what it owes the hub.
struct Fetched {
    update: tauri_plugin_updater::Update,
    bytes: Vec<u8>,
    unkept: Option<crate::update::RecoveryReport>,
}

/// FR-20.131: `version` fetched, proven and kept with its way back while the till works, so that a till that
/// never gets free has it at its next start. `Ok(true)`: it is kept now, and the way back with it, as found on
/// the disk: what could not be stored, or is gone again, is a failure. `Ok(false)`: a turn is kept.
pub fn fetch_ahead(app: &tauri::AppHandle, server_url: &str, version: &str, log: &'static str) -> Result<bool, String> {
    let Some(fetched) = fetch(app, server_url, version, log)? else { return Ok(false) };
    let kept = crate::rollback::Kept::new(crate::paths::local_dir(app)?, rollback_tail().ok_or("updater_unsupported_platform")?);
    let why = fetched.unkept.map(|r| format!(" ({r:?})")).unwrap_or_default();
    crate::start_install::kept_whole(&kept, version, &app.package_info().version.to_string()).map(|()| true).map_err(|e| format!("{e}{why}"))
}

/// Why `bytes` are not the installer that was signed as `version`, if they are not. ⚠ By our own signature alone:
/// Windows' check may only have failed to run, and the same bytes fetched again would say the same there.
fn damaged(bytes: &[u8], signature: &str, version: &str) -> Option<String> {
    pubkey().and(platform())?;
    signed_here(bytes, signature, version).err()
}

/// The installer kept as `role` for `version`, with its signature. ⚠ One that is `damaged` is thrown away: it would
/// fail every start, and the loop fetches only what is not kept.
fn kept_sound(kept: &crate::rollback::Kept, role: crate::rollback::Role, version: &str, damaged: impl Fn(&[u8], &str, &str) -> Option<String>) -> Result<(crate::rollback::KeptInstaller, String), String> {
    let not_kept = |e: std::io::Error| format!("installer_not_kept: {e}");
    let k = kept.find(role).filter(|k| crate::update::same_version(&k.version, version)).ok_or("installer_not_kept")?;
    let signature = std::fs::read_to_string(&k.signature).map_err(not_kept)?.trim().to_string();
    let bytes = std::fs::read(&k.installer).map_err(not_kept)?;
    if let Some(why) = damaged(&bytes, &signature, &k.version) {
        kept.discard(role);
        return Err(format!("{}: {role:?} {version} ({why}), thrown away", crate::update::INSTALLER_DAMAGED));
    }
    Ok((k, signature))
}

/// The bytes to install: the kept ones, or downloaded. ⚠ Kept ones that are `damaged` are thrown away and
/// downloaded once in the same go (a cut of power after they were written); a second damaged one is the answer.
fn sound_bytes(kept: Option<Vec<u8>>, damaged: impl Fn(&[u8]) -> Option<String>, thrown_away: impl FnOnce(&str), download: impl FnOnce() -> Result<Vec<u8>, String>) -> Result<Vec<u8>, String> {
    if let Some(bytes) = kept {
        match damaged(&bytes) {
            None => return Ok(bytes),
            Some(why) => thrown_away(&why),
        }
    }
    let bytes = download()?;
    match damaged(&bytes) {
        None => Ok(bytes),
        Some(why) => Err(format!("{}: {why}", crate::update::INSTALLER_DAMAGED)),
    }
}

/// Fetch `version` once and keep it, and the way back before it. `None`: a turn is kept, so nothing is
/// fetched for another.
fn fetch(app: &tauri::AppHandle, server_url: &str, version: &str, log: &'static str) -> Result<Option<Fetched>, String> {
    use tauri_plugin_updater::UpdaterExt;

    let key = pubkey().ok_or("updater_not_configured")?;
    let target = platform().ok_or("updater_unsupported_platform")?;
    let running = app.package_info().version.to_string();

    // ⚠ Re-checked HERE, right before the plugin runs, not only in `try_install`. On macOS the
    // plugin's answer to a folder it cannot write is an administrator password prompt — the one
    // thing the shell never does — so this must hold at the moment of installing.
    if !crate::update::detect_install_kind_here().may_self_install() {
        return Err("managed".into());
    }

    // B56 (the protocol's section 6): no new turn while one is kept, so nothing is fetched for one.
    if crate::update::change_turn(app, |t| t.held.is_some()) {
        return Ok(None);
    }

    let token = crate::enroll::mint_token(server_url).map_err(|e| e.to_string())?;
    // B56: `turn=1` says this shell asks for its turn before it installs. Without it the hub takes it
    // for a shell from before the turn, and this very request would take the turn for it (row 71).
    let url = url::Url::parse(&format!(
        "{}/api/desktop/v1/update?platform={target}&current={running}&turn=1",
        server_url.trim_end_matches('/'),
    ))
    .map_err(|e| e.to_string())?;

    let logger = app.clone();
    let mut builder = app
        .updater_builder()
        .pubkey(key)
        .endpoints(vec![url])
        .map_err(|e| e.to_string())?
        .header("Authorization", format!("Bearer {token}"))
        .map_err(|e| e.to_string())?;
    // FR-20.31 — the plugin builds its own client, for the manifest AND the bytes, so a master's pin
    // goes in through `configure_client`: its CA alone, no proxy, and its LAN's credential header.
    // Anything else takes the machine's proxy (lgr#1014): the plugin's own reading of it is only the
    // user's Internet Options, never the machine's or a PAC script.
    // ⚠ The two signature checks below are untouched by this: a pin decides who the bytes come
    // from, the minisign key and the platform signature decide whether they run.
    if let Some(tls) = crate::trust::pinned_tls(server_url)? {
        builder = builder
            .no_proxy()
            .configure_client(move |client| client.use_preconfigured_tls(tls.clone()))
            .header(crate::trust::DESKTOP_TOKEN_HEADER, token.clone())
            .map_err(|e| e.to_string())?;
    } else if !crate::sysproxy::reqwest_decides() {
        // lgr#1014 — the machine's proxy, as for every other call to the hub. The manifest and the
        // installer both come from the hub (`/api/desktop/download/*`), so its route serves both.
        builder = match crate::sysproxy::checked_route(server_url) {
            crate::sysproxy::Route::Via(proxy) => builder.proxy(url::Url::parse(&proxy.url()).map_err(|e| e.to_string())?),
            crate::sysproxy::Route::Direct => builder.no_proxy(),
        };
    }
    let updater = builder
        // ⚠ Our rule, not the plugin's: one definition of "newer" (`update::is_upgrade`, which
        // mirrors the hub's), refusing equality, downgrades and unparseable versions.
        .version_comparator(|current, remote| update_is_upgrade(&current.to_string(), &remote.version.to_string()))
        .timeout(std::time::Duration::from_secs(300))
        // Only the log line: the bridge's wait runs before `update.install` (below), where a command
        // still in flight can stop the install rather than be cut short by the exit (lgr#1000).
        .on_before_exit(move || {
            logger
                .state::<crate::AppState>()
                .logger
                .info(&format!("{log}: installer started, exiting for it"));
        })
        .build()
        .map_err(|e| e.to_string())?;

    let update = wait_for(updater.check())
        .map_err(|e| format!("update_check_failed: {e}"))?
        .ok_or("no_update_offered")?;
    // ⚠ Install what was DECIDED on. If the hub moved on between the decision and now, the next
    // check decides again — with the till state and deferral count that go with it.
    if update.version != version {
        return Err(format!("offer_changed: decided {version}, hub now offers {}", update.version));
    }

    let scratch = crate::paths::local_dir(app)?;
    let logger = &app.state::<crate::AppState>().logger;
    // B56: fetched once and kept; verified again, not downloaded again.
    let kept = kept_fetch(&scratch, target, version);
    if kept.is_some() {
        logger.info(&format!("{log}: {version} was fetched before; its kept bytes are verified again"));
    }
    let thrown_away = |why: &str| {
        logger.warn(&format!("{log}: the kept installer of {version} is damaged ({why}): thrown away, and downloaded once more"));
        if let Some(tail) = artifact_tail(target) {
            crate::rollback::Kept::new(scratch.clone(), tail).discard(crate::rollback::Role::Candidate);
        }
    };
    // The plugin verifies minisign here too (its error says so); `verify_installer` repeats it with the version binding.
    let download = || {
        wait_for(update.download(|_, _| {}, || {})).map_err(|e| match e {
            tauri_plugin_updater::Error::Minisign(e) => format!("{}: {e}", crate::update::INSTALLER_DAMAGED),
            e => format!("download_failed: {e}"),
        })
    };
    let bytes = sound_bytes(kept, |b| damaged(b, &update.signature, version), thrown_away, download)?;
    let proven = verify_installer(&bytes, &update.signature, version, &scratch)?;
    logger.info(&format!("{log}: {version} verified (minisign + {proven})"));

    // lgr#999 — the way back, kept before the way forward. `begin_attempt` has run, so the last
    // known good version is the one this goes back to: the running one, unless it is itself on
    // trial. Only where a crash loop can re-run a kept installer (`rollback_tail`).
    let fallback = crate::update::load_state(app).last_known_good;
    let unkept = match rollback_tail().map(|tail| keep_the_way_back(app, server_url, &token, tail, &fallback, &update, &bytes)) {
        Some(Ok(kept)) => {
            logger.info(&format!("{log}: {kept}'s installer is kept, to go back to if {version} crash-loops"));
            None
        }
        Some(Err(why)) => {
            logger.warn(&format!(
                "{log}: no rollback kept for {version}: {} ({}); the hub decides at the turn's question whether it installs without one",
                why.reason, why.detail
            ));
            Some(crate::update::RecoveryReport::no_rollback_kept(version, &fallback, why.reason, crate::update::now_unix()))
        }
        None => None,
    };
    // B56: kept where no rollback keeps it (macOS), so a later attempt does not download again.
    if rollback_tail().is_none() {
        if let Some(tail) = artifact_tail(target) {
            let _ = crate::rollback::Kept::new(scratch.clone(), tail).store(crate::rollback::Role::Candidate, version, &bytes, &update.signature);
        }
    }

    Ok(Some(Fetched { update, bytes, unkept }))
}

/// The one way this file waits for the updater plugin's futures: `block_on` on Tauri's runtime.
///
/// ⚠ #1470: never from a task of that runtime (a tokio worker: an `async` command's own body, a
/// `#[tauri::command(async)]` plain `fn`'s), where it panics ("Cannot start a runtime from within a
/// runtime"). Its callers run on a thread of their own (the update loop) or the blocking pool
/// (`main.rs#install_update`, through `off_the_runtime`).
pub(crate) fn wait_for<F: std::future::Future>(f: F) -> F::Output {
    tauri::async_runtime::block_on(f)
}

/// B56: the bytes of `version` fetched before and kept (`candidate_<version>…`), if they are there.
/// ⚠ Read only: the caller verifies them again exactly as fresh bytes.
fn kept_fetch(dir: &std::path::Path, target: &str, version: &str) -> Option<Vec<u8>> {
    let kept = crate::rollback::Kept::new(dir.to_path_buf(), artifact_tail(target)?).find(crate::rollback::Role::Candidate)?;
    if !crate::update::same_version(&kept.version, version) {
        return None;
    }
    std::fs::read(&kept.installer).ok()
}

/// The hub, as the turn asks it: `POST /turn`, and a word on `PUT /self`.
pub struct HubHere<'a> {
    pub server_url: &'a str,
    pub version: &'a str,
    /// Where the report counter is kept.
    pub dir: std::path::PathBuf,
}

/// The waits table: the shell waits 10 seconds for an answer to a question (its credential minted
/// before, on its own deadline).
const QUESTION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(crate::update::QUESTION_SECS);

impl HubHere<'_> {
    /// #1540: a question with its number, of the reports' counter: a copy that comes late says it is older.
    fn numbered(&self, q: &crate::update::Question) -> crate::update::Question {
        crate::update::Question { seq: Some(crate::update::next_seq_at(&self.dir)), ..q.clone() }
    }
}

impl crate::update::TurnHub for HubHere<'_> {
    /// A 404 is a hub from before the turn (`NoTurn`), except after a yes in the same go, where
    /// `update::take_turn` reads it as no answer (#1418 mend 1, ruling 3).
    fn ask(&self, q: &crate::update::Question) -> Result<crate::update::TurnAnswer, String> {
        crate::enroll::turn_question(self.server_url, &self.numbered(q), QUESTION_TIMEOUT)
            .map(|a| a.unwrap_or(crate::update::TurnAnswer::NoTurn))
            .map_err(|e| e.to_string())
    }

    fn confirm(&self, q: &crate::update::Question) -> Result<crate::update::TurnAnswer, String> {
        // ⚠ A route that is gone between the two questions is no answer, never a "no turn".
        match crate::enroll::turn_question(self.server_url, &self.numbered(q), QUESTION_TIMEOUT) {
            Ok(Some(a)) => Ok(a),
            Ok(None) => Err("turn_route_gone".into()),
            Err(e) => Err(e.to_string()),
        }
    }

    fn say(&self, word: &crate::update::TurnWord, within: std::time::Duration) -> Result<Option<crate::update::WordAck>, String> {
        // #1740: it says that nothing waits. Not installed after all, the reporter says the wait again.
        let (extras, n) = crate::told::HERE.compose(crate::told::now, || crate::update::ReportExtras {
            seq: crate::update::next_seq_at(&self.dir),
            window: crate::presence::window_word(),
            turn: Some(word.clone()),
            update_wait: None,
            check: None,
            trial: crate::check::trial_word_in(&self.dir, self.version, crate::update::now_unix()),
            way_back_to: crate::way_back::offered_in(&self.dir, self.version).ok(),
            back_answer: crate::update::read_turn(&crate::update::turn_path(&self.dir)).back_answer_to_say(),
        });
        // The word's own 10 seconds after a credential minted as built (20 s, twice at most): 50 in all.
        let put = within.saturating_sub(std::time::Duration::from_secs(40)).max(std::time::Duration::from_secs(1));
        let answer = crate::enroll::report_self_within(self.server_url, self.version, &crate::bridge::visible_ports(), None, &extras, put);
        crate::told::HERE.ends(n, answer.is_ok(), crate::told::now());
        answer.map(|r| r.turn).map_err(|e| e.to_string())
    }
}

/// What the installer is handed: the plugin's update, its verified bytes, and what it owes the hub.
type Handover = (tauri_plugin_updater::Update, Vec<u8>, Option<crate::update::RecoveryReport>);

/// The till, as the turn uses it.
pub struct TillHere<'a> {
    pub app: &'a tauri::AppHandle,
    pub version: &'a str,
    way_back: bool,
    /// The version a way back goes to, for the notice.
    back_to: Option<&'a str>,
    handover: std::cell::RefCell<Option<Handover>>,
    pub log: &'static str,
}

impl<'a> TillHere<'a> {
    /// The till for a way back (section 3): nothing to hand over but the kept installer.
    pub fn for_way_back(app: &'a tauri::AppHandle, version: &'a str, back_to: &'a str) -> Self {
        Self { app, version, way_back: true, back_to: Some(back_to), handover: std::cell::RefCell::new(None), log: "update" }
    }

    /// Change the turn `turn` kept. `Err` when it is not kept, or the change is not on disk.
    fn change_held(&self, turn: &str, change: impl FnOnce(&mut crate::update::HeldTurn)) -> Result<(), String> {
        let dir = crate::paths::local_dir(self.app)?;
        crate::update::change_held_at(&crate::update::turn_path(&dir), turn, change).inspect_err(|e| self.warn(&format!("turn {turn}: {e}; nothing acts on it")))
    }

    /// Start the installer of `back_to` and exit for it.
    fn go(&self, turn: Option<&str>, back_to: &str) -> Result<(), String> {
        if let Some(kept) = crate::beside::here() {
            return self.go_beside(turn, back_to, &kept);
        }
        let (installer, _) = way_back_installer(self.app, back_to)?;
        let dir = crate::paths::local_dir(self.app)?;
        // B57: the version it goes back from is not installed here again until a newer one appears, as
        // after a crash loop. Kept before the installer, which ends this process.
        // ⚠ Its trial stands, with its verdict, until the version before has started: were it over here, an
        // installer that did not take would let this one be proven, and the way back deleted.
        let from = crate::update::TurnTill::runs(self);
        crate::update::change_state(self.app, |s| s.refused = from);
        crate::RESTARTING.store(true, std::sync::atomic::Ordering::SeqCst);
        match spawn_installer(&dir, turn, &installer, &|m| self.warn(m)) {
            Ok(run) => {
                self.info(&format!("the installer of {back_to} runs (pid {}), {}: exiting for it", run.pid, turn.map_or("with no turn".into(), |t| format!("turn {t}"))));
                std::process::exit(0);
            }
            Err(e) => {
                crate::RESTARTING.store(false, std::sync::atomic::Ordering::SeqCst);
                Err(e)
            }
        }
    }

    /// FR-20 B59: the per-machine build. This shell starts itself again and leaves; its start guard starts the version
    /// before. ⚠ Never that version from here (`beside.rs`).
    fn go_beside(&self, turn: Option<&str>, back_to: &str, kept: &std::path::Path) -> Result<(), String> {
        use std::sync::atomic::Ordering::SeqCst;
        crate::beside::proven_here(kept, back_to).map_err(|e| format!("{e:?}"))?;
        let (from, was) = (crate::update::TurnTill::runs(self), crate::update::load_state(self.app).refused);
        crate::update::change_state(self.app, |s| s.refused = from);
        crate::RESTARTING.store(true, SeqCst);
        self.info(&format!("{}: starting again, to leave for {back_to}", turn.map_or("no turn".into(), |t| format!("turn {t}"))));
        let e = match crate::outside::start_again(self.app) {
            Ok(never) => match never {},
            Err(e) => e,
        };
        crate::RESTARTING.store(false, SeqCst);
        crate::update::change_state(self.app, |s| s.refused = was);
        Err(e)
    }

    fn warn(&self, msg: &str) {
        self.app.state::<crate::AppState>().logger.warn(&format!("{}: {msg}", self.log));
    }

    fn info(&self, msg: &str) {
        self.app.state::<crate::AppState>().logger.info(&format!("{}: {msg}", self.log));
    }
}

impl crate::update::TurnTill for TillHere<'_> {
    fn held(&self) -> Option<crate::update::HeldTurn> {
        crate::update::change_turn(self.app, |t| t.held.clone())
    }

    fn runs(&self) -> String {
        self.app.package_info().version.to_string()
    }

    fn window(&self) -> Option<crate::update::WindowWord> {
        crate::presence::window_word()
    }

    fn way_back(&self) -> bool {
        self.way_back
    }

    fn installs_at_start(&self, version: &str) -> bool {
        crate::update::change_turn(self.app, |t| crate::start_install::installs_at_start(can_install_at_start(), self.way_back, t, version))
    }

    fn notice(&self, version: &str) -> bool {
        use tauri::Emitter;
        // A way back's says where it goes, whichever version its turn is of.
        let version = self.back_to.unwrap_or(version);
        crate::update::NOTICE.show(version, self.back_to.is_some());
        let _ = self.app.emit_to("main", "shell:update-notice", serde_json::json!({ "version": version, "seconds": crate::update::NOTICE_SECS, "back": self.back_to.is_some() }));
        // Over the till's window: the shell's own, brought to the front.
        if let Some(w) = self.app.get_webview_window("main") {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
        let go = crate::update::NOTICE.wait(crate::update::NOTICE_SECS);
        let _ = self.app.emit_to("main", "shell:update-notice-end", go);
        self.info(&format!("the notice for {version} {}", if go { "ran out: asking again" } else { "was put off: Not now" }));
        go
    }

    fn hold_when_idle(&self) -> bool {
        let held = self.app.state::<crate::AppState>().bridge.hold_when_idle(crate::bridge::EXIT_WAIT);
        if held {
            self.info("the till is updating: new fiscal commands are refused");
        }
        held
    }

    fn keep_turn(&self, mut held: crate::update::HeldTurn) -> Result<(), String> {
        let (turn, version, step) = (held.turn.clone(), held.version.clone(), held.step);
        // The uptime it is stamped at: a lower one later proves a boot since (section 6, ruling 2).
        held.uptime = procs::uptime();
        let dir = crate::paths::local_dir(self.app)?;
        let bridge = &self.app.state::<crate::AppState>().bridge;
        let (_, saved) = crate::update::change_turn_at(&crate::update::turn_path(&dir), |t| t.keep(held, bridge));
        match &saved {
            Ok(()) => self.info(&format!("turn {turn} of {version} kept at {step:?}")),
            Err(e) => self.warn(&format!("turn {turn} of {version} at {step:?} is not kept ({e}); nothing acts on it")),
        }
        // Its word, if it has one now, at once rather than at the next 15 seconds.
        crate::update::say_now();
        saved
    }

    fn forget_asked(&self) {
        crate::update::change_turn(self.app, crate::update::TurnState::forget_asked);
    }

    fn acknowledged(&self, turn: &str) -> Result<(), String> {
        let (now, uptime) = (crate::update::now_unix(), procs::uptime());
        let path = crate::update::turn_path(&crate::paths::local_dir(self.app)?);
        crate::update::acknowledge_at(&path, &self.app.state::<crate::AppState>().bridge, turn, now, uptime)
            .inspect_err(|e| self.warn(&format!("turn {turn}: {e}; nothing is installed")))?;
        self.info(&format!("installing is acknowledged for turn {turn}, and kept"));
        Ok(())
    }

    fn install(&self, turn: &str) -> Result<(), String> {
        let (update, bytes, unkept) = self.handover.borrow_mut().take().ok_or("install_in_progress")?;
        hand_over(self.app, Some(turn), update, bytes, unkept, self.version, self.log)
    }

    fn install_not_started(&self, turn: &str) {
        // Not saved: the kept `installing` waits for the look, which finds none.
        let _ = self.change_held(turn, |h| {
            h.step = crate::update::HeldStep::Confirmed;
            h.installers.clear();
        });
        crate::update::say_now();
    }

    fn pause(&self, secs: u64) -> bool {
        let stop = self.app.state::<crate::AppState>().stop.clone();
        for _ in 0..secs.max(1) * 10 {
            if stop.load(std::sync::atomic::Ordering::SeqCst) {
                return false;
            }
            if secs == 0 {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        !stop.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn back_waits(&self) -> bool {
        crate::way_back::HERE.in_hand() || crate::update::change_turn(self.app, |t| t.back_waits())
    }

    fn person_waits(&self) -> bool {
        crate::update::change_turn(self.app, |t| t.person_waits())
    }

    fn can_go_back(&self, back_to: &str) -> bool {
        let proven = match crate::beside::here() {
            Some(kept) => crate::beside::proven_here(&kept, back_to).map_err(|e| format!("{e:?}")),
            None => way_back_installer(self.app, back_to).map(|_| ()),
        };
        match proven {
            Ok(()) => true,
            Err(e) => {
                crate::way_back::found_invalid(back_to);
                // Once, not at every tick that asks the second question again (ruling 2).
                if CANNOT_GO_BACK.first(&format!("{back_to} {e}")) {
                    self.warn(&format!(
                        "the way back to {back_to} cannot be made ({e}); its second question is not asked: the first question learns the turn's state every {}s, so an admin's End reaches this till",
                        crate::update::LEARN_SECS
                    ));
                }
                false
            }
        }
    }

    fn going_back(&self, turn: &str, not_made: bool) -> Result<(), String> {
        let (now, uptime) = (crate::update::now_unix(), procs::uptime());
        self.change_held(turn, |h| {
            h.step = crate::update::HeldStep::GoingBack;
            h.since = now;
            h.uptime = uptime;
            h.way_back_after = None;
            h.not_made_ok = not_made;
            h.back_spawned = false;
        })?;
        self.info(&format!("the way back's yes for turn {turn}, kept"));
        Ok(())
    }

    fn go_back(&self, turn: &str, back_to: &str) -> Result<(), String> {
        self.go(Some(turn), back_to)
    }

    fn hub_ended(&self, turn: &str) {
        let _ = self.change_held(turn, |h| h.hub_ended = true);
        self.info(&format!("the hub ended turn {turn}: it is kept, and its word said once no installer of it runs"));
        crate::update::say_now();
    }

    fn way_back_later(&self, turn: &str, secs: u64) {
        let at = crate::update::now_unix() + secs as i64;
        let _ = self.change_held(turn, |h| h.way_back_after = Some(at));
    }

    fn not_made(&self, turn: &str, why: &str) -> Result<(), String> {
        let path = crate::update::turn_path(&crate::paths::local_dir(self.app)?);
        crate::way_back::not_made_at(&path, &self.app.state::<crate::AppState>().bridge, &crate::way_back::HERE, turn, why)
            .inspect_err(|e| self.warn(&format!("turn {turn}: its way back was not made ({why}), and that is not kept ({e})")))?;
        self.warn(&format!("turn {turn}: its way back was not made ({why}); the till carries fiscal commands again"));
        Ok(())
    }

    fn way_back_stuck(&self, turn: &str, why: &str, not_made: bool) {
        // In this process first: the disk may be what failed.
        crate::way_back::HERE.set_stuck(Some(crate::way_back::Stuck { turn: turn.into(), why: why.into(), not_made }));
        if !not_made {
            let _ = self.change_held(turn, |h| h.way_back_stuck = true);
        }
    }

    fn is_stuck(&self, h: &crate::update::HeldTurn) -> bool {
        h.way_back_stuck || crate::way_back::HERE.is_stuck(&h.turn)
    }

    fn learn_due(&self, turn: &str) -> bool {
        let now = crate::update::now_unix();
        let mut at = LEARN_AT.lock().unwrap_or_else(|e| e.into_inner());
        // ⚠ The wall clock only paces a question here: a step makes it one ask sooner or later.
        let due = match at.as_ref() {
            Some((t, next)) if t == turn => now >= *next || *next - now > crate::update::LEARN_SECS as i64,
            _ => true,
        };
        if due {
            *at = Some((turn.to_string(), now + crate::update::LEARN_SECS as i64));
        }
        due
    }
}

/// Whether this build installs at its start (FR-20.131): it installs by itself, and a kept installer can put
/// the version before back. The per-user Windows build alone: macOS replaces its app only with an update
/// that is asked of the hub again, a per-machine build and Linux install nothing.
pub fn can_install_at_start() -> bool {
    rollback_tail().is_some() && crate::update::detect_install_kind_here().may_self_install()
}

/// The hub at a start: one credential for its question and its word, each within what is left of its wait.
pub struct StartHub {
    pub server_url: String,
    pub version: String,
    pub dir: std::path::PathBuf,
    pub token: std::sync::Mutex<Option<String>>,
}

impl crate::start_install::Hub for StartHub {
    fn ask(&self, q: &crate::update::Question) -> Result<crate::update::TurnAnswer, String> {
        let wait = crate::start_install::WAITS.ask;
        let began = std::time::Instant::now();
        let token = crate::enroll::mint_token_within(&self.server_url, wait).map_err(|e| e.to_string())?;
        // ⚠ Nobody waits any more: a yes to a question sent now would only be given back.
        let left = wait.checked_sub(began.elapsed()).ok_or("server_timeout")?;
        *self.token.lock().unwrap_or_else(|p| p.into_inner()) = Some(token.clone());
        let q = crate::update::Question { seq: Some(crate::update::next_seq_at(&self.dir)), ..q.clone() };
        crate::enroll::turn_question_as(&self.server_url, &token, &q, left)
            .map(|a| a.unwrap_or(crate::update::TurnAnswer::NoTurn))
            .map_err(|e| e.to_string())
    }

    fn installing(&self, word: &crate::update::TurnWord) -> Result<Option<crate::update::WordAck>, String> {
        let token = self.token.lock().unwrap_or_else(|p| p.into_inner()).clone().ok_or("no_credential")?;
        let (extras, n) = crate::told::HERE.compose(crate::told::now, || crate::update::ReportExtras {
            seq: crate::update::next_seq_at(&self.dir),
            window: crate::presence::window_word(),
            turn: Some(word.clone()),
            way_back_to: crate::way_back::offered_in(&self.dir, &self.version).ok(),
            ..Default::default()
        });
        let answer = crate::enroll::report_self_as(&self.server_url, &token, &self.version, &crate::bridge::visible_ports(), None, &extras, crate::start_install::WAITS.ack);
        crate::told::HERE.ends(n, answer.is_ok(), crate::told::now());
        answer.map(|r| r.turn).map_err(|e| e.to_string())
    }
}

/// The till at a start.
pub struct StartTill {
    pub app: tauri::AppHandle,
    pub dir: std::path::PathBuf,
    /// Whether this start would have opened the till's window: the next version's does then (`reopen.rs`).
    pub opens_window: bool,
    /// The installer, held open from its proof until it has started.
    pub proven: std::sync::Mutex<Option<(std::path::PathBuf, std::fs::File)>>,
    pub first: std::sync::Arc<crate::start_install::First>,
}

/// The notice of a start, in the till's place.
pub fn start_notice(app: &tauri::AppHandle, version: &str) {
    use tauri::Emitter;
    crate::update::NOTICE.at_start(version);
    let _ = app.emit_to("main", "shell:update-notice", serde_json::json!({ "version": version, "seconds": 0, "back": false, "start": true }));
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

impl crate::start_install::Till for StartTill {
    fn runs(&self) -> String {
        self.app.package_info().version.to_string()
    }

    fn prove(&self, version: &str) -> Result<(), String> {
        use crate::rollback::{Kept, Role, Verify};
        let kept = Kept::new(self.dir.clone(), rollback_tail().ok_or("updater_unsupported_platform")?);
        // The way back by its signature's hash: its platform's was read when it was kept, and is again if it runs.
        kept_sound(&kept, Role::LastGood, &self.runs(), damaged)?;
        let (new, signature) = kept_sound(&kept, Role::Candidate, version, damaged)?;
        // ⚠ Proven on the file as it is held from here on.
        let pinned = pin_installer(&new.installer)?;
        Pinned { scratch: self.dir.clone() }.file(&new.installer, &signature, version)?;
        *self.proven.lock().unwrap_or_else(|p| p.into_inner()) = Some((new.installer, pinned));
        Ok(())
    }

    fn keep(&self, mut held: crate::update::HeldTurn) -> Result<(), String> {
        held.uptime = procs::uptime();
        // ⚠ Never over a turn kept meanwhile (a yes that came late): its word goes first.
        let (kept, saved) = crate::update::change_turn_at(&turn_path_of(&self.dir), |t| {
            let free = t.held.is_none();
            if free {
                t.held = Some(held);
            }
            free
        });
        crate::update::say_now();
        if kept { saved } else { Err("another turn is kept".into()) }
    }

    fn notice(&self, version: &str) {
        start_notice(&self.app, version);
    }

    fn called_off(&self) -> Option<&'static str> {
        if self.first.till_opened() {
            return Some("the till has opened");
        }
        if self.app.state::<crate::AppState>().stop.load(std::sync::atomic::Ordering::SeqCst) {
            return Some("the shell is stopping");
        }
        let back = crate::way_back::HERE.in_hand() || crate::update::change_turn(&self.app, |t| t.back_waits());
        back.then_some("way_back_asked")
    }

    fn begins(&self, turn: &str, version: &str) -> Result<(), String> {
        let (now, uptime) = (crate::update::now_unix(), procs::uptime());
        crate::start_install::begins_at(&turn_path_of(&self.dir), turn, version, now, uptime)
    }

    fn install(&self, turn: &str, version: &str) -> Result<(), String> {
        let (installer, pinned) = self.proven.lock().unwrap_or_else(|p| p.into_inner()).take().ok_or("installer_not_kept")?;
        if self.first.till_opened() {
            return Err(TOO_LATE.into());
        }
        let running = crate::start_install::Till::runs(self);
        // Nothing is known to work at this start: the check of `version` holds nothing against what was before.
        let _ = crate::check::change(&self.app, |c| c.snapshot = Some(crate::check::Snapshot { from: running.clone(), to: version.to_string(), turn: Some(turn.to_string()), taken: crate::this_moment(), ..Default::default() }));
        if let Ok(file) = crate::update::request_file(&self.app) {
            crate::update::hand_over_request(&file, version);
        }
        let shown = crate::reopen::Shown { version: running.clone(), server: crate::settings::load(&self.app).server_url, open: self.opens_window };
        let _ = crate::reopen::keep(&crate::reopen::path_in(&self.dir), &shown);
        let was = crate::update::change_state(&self.app, |s| s.handed_over(&running, version));
        crate::RESTARTING.store(true, std::sync::atomic::Ordering::SeqCst);
        match spawn_installer_if(&self.dir, Some(turn), &installer, &|m| self.log(m), Some(&self.first)) {
            Ok(run) => {
                drop(pinned);
                self.log(&format!("the installer of {version} runs (pid {}), turn {turn}", run.pid));
                Ok(())
            }
            Err(e) => {
                crate::RESTARTING.store(false, std::sync::atomic::Ordering::SeqCst);
                crate::update::change_state(&self.app, |s| s.not_handed_over(was));
                Err(e)
            }
        }
    }

    fn not_started(&self, turn: &str) {
        // ⚠ It could not be ended, and the till is open: nothing prints until it is gone (its turn's reporter looks).
        if self.first.till_opened() && crate::update::change_turn(&self.app, |t| t.held.clone()).is_some_and(|h| h.turn == turn && !no_installer_of(&h)) {
            return self.app.state::<crate::AppState>().bridge.hold_now();
        }
        let _ = crate::update::change_held_at(&turn_path_of(&self.dir), turn, |h| {
            h.step = crate::update::HeldStep::Confirmed;
            h.installers.clear();
            h.installer_paths.clear();
        });
        crate::update::say_now();
    }

    fn log(&self, msg: &str) {
        self.app.state::<crate::AppState>().logger.info(&format!("update at the start: {msg}"));
    }
}

impl crate::way_back::BackTill for TillHere<'_> {
    fn no_installer(&self, h: &crate::update::HeldTurn) -> bool {
        no_installer_of(h)
    }

    fn stands(&self, b: &crate::way_back::AskedBack) -> bool {
        crate::update::change_turn(self.app, |t| t.stands_here(&crate::way_back::HERE, &b.id))
    }

    fn starts(&self, b: &crate::way_back::AskedBack) -> bool {
        crate::update::change_turn(self.app, |t| t.starts_here(&crate::way_back::HERE, &b.id))
    }

    fn go_in(&self, turn: &str, b: &crate::way_back::AskedBack, confirm_sent: bool) -> Result<bool, String> {
        let path = crate::update::turn_path(&crate::paths::local_dir(self.app)?);
        let uptime = procs::uptime();
        let (own, saved) = crate::update::change_turn_at(&path, |t| {
            let own = t.go_in(turn, b, confirm_sent);
            t.held.iter_mut().for_each(|h| h.uptime = uptime);
            own
        });
        crate::update::say_now();
        saved.inspect_err(|e| self.warn(&format!("turn {turn} is not kept as it goes back ({e}); nothing acts on it")))?;
        self.info(&format!("turn {turn} kept as it goes back to {}{}", b.to, if confirm_sent { ", its second question on its way" } else { "" }));
        Ok(own)
    }

    fn second_refused(&self, turn: &str, stale: bool) {
        crate::update::change_turn(self.app, |t| t.second_refused(turn, stale));
        if stale {
            self.info(&format!("turn {turn} is not one to go back in any more: the till sells on, and its check goes on where it was under way"));
            crate::update::say_now();
        }
    }

    fn heard(&self, said: &crate::update::TurnWord, ack: &crate::update::WordAck) {
        crate::heard_word(self.app, said, ack);
    }

    fn release(&self) {
        self.app.state::<crate::AppState>().bridge.release_hold();
        self.info("the way back is off: the till carries fiscal commands again");
    }

    fn go_alone(&self, turn: Option<&str>, to: &str) -> Result<(), String> {
        self.go(turn, to)
    }
}

/// Section 6, on this machine: no installer of `h` runs or can still start. A told turn's by name: its version's,
/// and at `failed` / `going_back` its way back's too (#1418 mend 1, ruling 5).
pub fn no_installer_of(h: &crate::update::HeldTurn) -> bool {
    if h.outside {
        return crate::outside::over();
    }
    let suffixes = crate::update::installer_suffixes(h, platform().and_then(artifact_tail));
    crate::update::no_installer_runs(h, &procs::Here, procs::uninstaller().as_deref(), &suffixes)
}

/// The way back that cannot be made, logged once per version and reason (ruling 2).
static CANNOT_GO_BACK: crate::update::Once = crate::update::Once::new();

/// When the first question is next asked to learn a stuck turn's state (`update::learn_turn`).
static LEARN_AT: std::sync::Mutex<Option<(String, i64)>> = std::sync::Mutex::new(None);

/// The kept installer of `back_to`, proven exactly as an update is, on the very file (row 44).
fn way_back_installer(app: &tauri::AppHandle, back_to: &str) -> Result<(std::path::PathBuf, String), String> {
    let tail = rollback_tail().ok_or("no_way_back_here")?;
    let dir = crate::paths::local_dir(app)?;
    let kept = crate::rollback::Kept::new(dir.clone(), tail);
    let k = crate::rollback::verified_for_rollback(&kept, back_to, &Pinned { scratch: dir }).map_err(|e| format!("{e:?}"))?;
    Ok((k.installer, k.version))
}

/// The NSIS installer's flags for an update the shell starts: passive (`tauri.conf.json`'s
/// `updater.windows.installMode`, as the plugin ran it), over the installed app, and the app started
/// again once installed (`rollback::INSTALLER_ARGS`'s notes hold). `nsis_args` adds `/ARGS`.
#[cfg_attr(not(windows), allow(dead_code))]
pub const INSTALL_ARGS: [&str; 3] = ["/P", "/UPDATE", "/R"];

/// The installer's command line as the plugin built it (`tauri-plugin-updater` 2.13.1,
/// `updater_parameters`, passive mode): `INSTALL_ARGS`, then `/ARGS` and the shell's own arguments,
/// with which the installer starts the app again (#1418 mend 1, ruling 7). Each argument escaped as
/// the plugin's `escape_nsis_current_exe_arg` does, so that NSIS reads none of them as its own.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn nsis_args(own: &[String]) -> Vec<String> {
    INSTALL_ARGS.iter().map(|a| a.to_string()).chain(std::iter::once("/ARGS".to_string())).chain(own.iter().map(|a| nsis_escape(a))).collect()
}

/// The plugin's `escape_nsis_current_exe_arg`: quoted when it holds a space, a tab or a `/` (or is
/// empty), a `"` inside it and the backslashes before it escaped as the C runtime reads them.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn nsis_escape(arg: &str) -> String {
    let quote = arg.is_empty() || arg.chars().any(|c| c == ' ' || c == '\t' || c == '/');
    let mut out = String::new();
    if quote {
        out.push('"');
    }
    let mut backslashes = 0usize;
    for c in arg.chars() {
        if c == '\\' {
            backslashes += 1;
        } else {
            if c == '"' {
                out.extend(std::iter::repeat_n('\\', backslashes + 1));
            }
            backslashes = 0;
        }
        out.push(c);
    }
    if quote {
        out.extend(std::iter::repeat_n('\\', backslashes));
        out.push('"');
    }
    out
}

/// Keep the file an installer of `turn` runs from, BEFORE its spawn (the window before its id), and
/// stamp the turn: from here a boot since proves it ended (`update::booted_since`). `Err` when it is
/// not on disk, and then no installer is spawned (#1418 mend 1, ruling 1).
pub fn keep_installer_path(path: &std::path::Path, turn: &str, file: &str) -> Result<(), String> {
    let (now, uptime) = (crate::update::now_unix(), procs::uptime());
    let (kept, saved) = crate::update::change_turn_at(path, |t| {
        let off = t.nobody_asks();
        let h = t.held.as_mut().filter(|h| h.turn == turn).ok_or_else(|| format!("{}: turn {turn} is not kept", crate::update::TURN_NOT_KEPT))?;
        if h.step == crate::update::HeldStep::GoingBack && !h.back_spawned {
            // ⚠ In the one write after which it is called off no more: called off before it, nothing starts.
            if off {
                return Err(crate::way_back::CALLED_OFF.to_string());
            }
            // ⚠ A way back's first: what the turn's install left says nothing of this one.
            h.back_spawned = true;
            h.installers.clear();
            h.installer_paths.clear();
        }
        if !h.installer_paths.iter().any(|p| p == file) {
            h.installer_paths.push(file.to_string());
        }
        h.since = now;
        h.uptime = uptime;
        Ok(())
    });
    kept.and(saved)
}

/// Section 6: the shell starts every installer itself. The file it runs from is kept on the turn
/// BEFORE the spawn (the window before its id), its process id and start time right AFTER it.
///
/// ⚠ Never elevated (`CreateProcess`, as `rollback::run_installer` notes). ⚠ No spawn unless the
/// file is on disk (ruling 1).
pub fn spawn_installer(dir: &std::path::Path, turn: Option<&str>, installer: &std::path::Path, warn: &dyn Fn(&str)) -> Result<crate::update::InstallerRun, String> {
    spawn_installer_if(dir, turn, installer, warn, None)
}

/// The till opened while its installer was still being started (FR-20.131).
const TOO_LATE: &str = "installer_too_late";

/// An installer that started too late, ended before it does anything.
fn end_at_once(child: &mut std::process::Child) -> String {
    too_late(child.kill().and_then(|()| child.wait()).map(drop))
}

/// What is said of it, by what ending it came to.
fn too_late(ended: std::io::Result<()>) -> String {
    match ended {
        Ok(()) => TOO_LATE.into(),
        Err(e) => format!("{TOO_LATE}: it could not be ended: {e}"),
    }
}

/// Whether an installer is at work once its spawn came to `started`. ⚠ One that started too late and could not be ended is.
#[cfg(windows)]
fn at_work<T>(started: &Result<T, String>) -> bool {
    match started {
        Ok(_) => true,
        Err(e) => e.starts_with(&format!("{TOO_LATE}:")),
    }
}

/// The installer that `spawn` starts, for a start of the shell (`first`) only where the till has not opened meanwhile.
///
/// ⚠ Before the spawn `first` is only looked at: `First::is` TAKES the machine. Taken there, with an installer that cannot be
/// started, or whose start hangs, this shell would leave for it and no till would open.
/// ⚠ Taken right after the spawn, before the disk is written, and the installer ended at once where the till was first:
/// it is never ended later, half way through.
pub fn spawn_for(first: Option<&crate::start_install::First>, spawn: impl FnOnce() -> std::io::Result<std::process::Child>) -> Result<std::process::Child, String> {
    if first.is_some_and(|f| f.till_opened()) {
        return Err(TOO_LATE.into());
    }
    let mut child = spawn().map_err(|e| format!("installer_not_started: {e}"))?;
    if first.is_none_or(|f| f.is(crate::start_install::Side::Installer)) {
        Ok(child)
    } else {
        Err(end_at_once(&mut child))
    }
}

/// `spawn_installer`, at a start of the shell (`first`, see `spawn_for`).
pub fn spawn_installer_if(dir: &std::path::Path, turn: Option<&str>, installer: &std::path::Path, warn: &dyn Fn(&str), first: Option<&crate::start_install::First>) -> Result<crate::update::InstallerRun, String> {
    let path = turn_path_of(dir);
    if let Some(turn) = turn {
        keep_installer_path(&path, turn, &installer.display().to_string()).map_err(|e| if e == crate::way_back::CALLED_OFF { e } else { format!("installer_not_started: {e}") })?;
    }
    // lgr#1752: beside the installer from its first moment, which closes this shell.
    #[cfg(windows)]
    let keeper = crate::keeper::begin_ahead(dir);
    #[cfg(windows)]
    if let Some(e) = keeper.missing() {
        warn(&format!("no keeper beside the installer ({e})"));
    }
    let mut command = std::process::Command::new(installer);
    #[cfg(windows)]
    {
        // ⚠ Raw: the plugin's own escaping, which Rust's quoting would undo (`nsis_escape`).
        use std::os::windows::process::CommandExt;
        let own: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
        for arg in nsis_args(&own) {
            command.raw_arg(arg);
        }
    }
    let started = spawn_for(first, || command.spawn());
    #[cfg(windows)]
    keeper.settle(at_work(&started));
    let child = started?;
    let run = procs::identify(child.id());
    if let Some(turn) = turn {
        // The installer runs already: its id not on disk is logged once, and the file kept before
        // the spawn still finds it (the path rule, #1418 mend 2, ruling 4).
        if let Err(e) = keep_installer(&path, turn, run.clone()) {
            installer_not_kept(warn, turn, run.pid, &e);
        }
    }
    drop(child);
    Ok(run)
}

/// An installer that runs and whose id is not on disk: logged once per turn (#1418 mend 2, ruling
/// 4). Nothing else: it runs already, and the file kept before its spawn finds it (the path rule).
pub fn installer_not_kept(warn: &dyn Fn(&str), turn: &str, pid: u32, e: &str) {
    if INSTALLER_NOT_KEPT.first(turn) {
        warn(&format!("the installer of turn {turn} runs (pid {pid}) and its id is not kept ({e}); its file, kept before the spawn, finds it"));
    }
}

/// An installer's id not kept after its spawn, logged once per turn.
static INSTALLER_NOT_KEPT: crate::update::Once = crate::update::Once::new();

/// Keep an installer's identity on the turn `turn` kept in the turn file at `path`, and stamp the
/// turn (its moment and uptime: the same boot). `Err` when the turn is not kept or the change is not
/// on disk (#1418 mend 2, ruling 4): on macOS, where the installer is this process, no install then.
pub fn keep_installer(path: &std::path::Path, turn: &str, run: crate::update::InstallerRun) -> Result<(), String> {
    let (now, uptime) = (crate::update::now_unix(), procs::uptime());
    let (found, saved) = crate::update::change_turn_at(path, |t| match t.held.as_mut().filter(|h| h.turn == turn) {
        Some(h) => {
            h.installers.push(run);
            h.since = now;
            h.uptime = uptime;
            true
        }
        None => false,
    });
    if !found {
        return Err(format!("{}: turn {turn} is not kept", crate::update::TURN_NOT_KEPT));
    }
    saved
}

fn turn_path_of(dir: &std::path::Path) -> std::path::PathBuf {
    crate::update::turn_path(dir)
}

/// The installer, with what an install owes the hub written first. On Windows a success never returns.
///
/// B56 (section 6): the shell starts the installer itself, never through the plugin's launcher, which
/// exits without saying the installer's process id. On Windows the verified candidate file is spawned
/// (`spawn_installer`) and the shell exits for it; on macOS the plugin replaces the app in place in
/// THIS process, so the installer's identity is this process's, kept before it starts.
fn hand_over(
    app: &tauri::AppHandle,
    turn: Option<&str>,
    update: tauri_plugin_updater::Update,
    bytes: Vec<u8>,
    unkept: Option<crate::update::RecoveryReport>,
    version: &str,
    log: &str,
) -> Result<(), String> {
    // lgr#999 — an update installed without the way back says so, once: written BEFORE the
    // install, because on Windows this process exits for it. The newest report is the one the hub
    // needs; if the install fails, nothing was installed without a net, and whatever was owed before
    // is owed again.
    let before = unkept.as_ref().map(|r| crate::update::change_state(app, |s| s.report.replace(r.clone())));

    // B57: what is true under this version, right before the installer: the next one is held to it.
    crate::keep_snapshot(app, turn, version);
    let running = app.package_info().version.to_string();
    let was = crate::update::change_state(app, |s| s.handed_over(&running, version));

    // ⚠ Before the install: on Windows this process exits for it, and an ephemeral desktop
    // restarting into its update must not unregister on the way (`should_unregister`).
    crate::RESTARTING.store(true, std::sync::atomic::Ordering::SeqCst);
    let started = start_installer(app, turn, &update, &bytes, version, log);
    if let Err(e) = started {
        crate::RESTARTING.store(false, std::sync::atomic::Ordering::SeqCst);
        crate::update::change_state(app, |s| s.not_handed_over(was));
        if let (Some(ours), Some(before)) = (unkept, before) {
            crate::update::change_state(app, |s| {
                if s.report.as_ref() == Some(&ours) {
                    s.report = before;
                }
            });
        }
        return Err(e);
    }

    // Only reached where the installer is this process (macOS). The new bundle is in place; the
    // running process is still the old one until it restarts.
    app.state::<crate::AppState>()
        .logger
        .info(&format!("{log}: {version} installed, restarting into it"));
    app.restart()
}

#[cfg(windows)]
fn start_installer(
    app: &tauri::AppHandle,
    turn: Option<&str>,
    update: &tauri_plugin_updater::Update,
    bytes: &[u8],
    version: &str,
    log: &str,
) -> Result<(), String> {
    use crate::rollback::{Kept, Role};
    let dir = crate::paths::local_dir(app)?;
    let tail = rollback_tail().ok_or("updater_unsupported_platform")?;
    let kept = Kept::new(dir.clone(), tail);
    let file = match kept.find(Role::Candidate).filter(|k| crate::update::same_version(&k.version, version)) {
        Some(k) => k,
        None => kept.store(Role::Candidate, version, bytes, &update.signature).map_err(|e| format!("installer_not_kept: {e}"))?,
    };
    // ⚠ The very file about to run, proven again: what passed is what runs. Held open from before the
    // proof until after the spawn, sharing reads only, so that nothing writes, renames or replaces it
    // between the two (#1418 mend 1, ruling 7). The proof's reads and the loader's share reads.
    let pinned = pin_installer(&file.installer)?;
    let signature = std::fs::read_to_string(&file.signature).map_err(|e| format!("installer_not_kept: {e}"))?;
    verify_installer_file(&file.installer, signature.trim(), version, &dir)?;
    let logger = &app.state::<crate::AppState>().logger;
    let run = spawn_installer(&dir, turn, &file.installer, &|m| logger.warn(&format!("{log}: {m}")))?;
    drop(pinned);
    app.state::<crate::AppState>()
        .logger
        .info(&format!("{log}: installer started (pid {}), exiting for it", run.pid));
    std::process::exit(0);
}

/// The installer's file opened sharing reads only (ruling 7): while the handle lives, nothing can
/// open it to write, rename or delete it; reading it, proving it and running it still can.
#[cfg(windows)]
fn pin_installer(path: &std::path::Path) -> Result<std::fs::File, String> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_READ: u32 = 0x1;
    std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)
        .map_err(|e| format!("installer_not_kept: {e}"))
}

/// Nothing to hold where no installer's file is run (`can_install_at_start`).
#[cfg(not(windows))]
fn pin_installer(path: &std::path::Path) -> Result<std::fs::File, String> {
    std::fs::File::open(path).map_err(|e| format!("installer_not_kept: {e}"))
}

#[cfg(not(windows))]
fn start_installer(
    app: &tauri::AppHandle,
    turn: Option<&str>,
    update: &tauri_plugin_updater::Update,
    bytes: &[u8],
    _version: &str,
    _log: &str,
) -> Result<(), String> {
    // The installer is this process: its identity kept before it starts (section 6, by platform), the
    // turn stamped with it (its uptime). ⚠ Fail closed (#1418 mend 2, ruling 4): not on disk, no
    // install, as a step not kept starts none on Windows (`spawn_installer`).
    if let Some(turn) = turn {
        let dir = crate::paths::local_dir(app).map_err(|e| format!("installer_not_started: {e}"))?;
        keep_installer(&crate::update::turn_path(&dir), turn, procs::identify(std::process::id())).map_err(|e| format!("installer_not_started: {e}"))?;
    }
    update.install(bytes).map_err(|e| format!("install_failed: {e}"))
}

/// Section 6, "No installer of that turn runs or can still start", by platform: a process by its id
/// and start time, the processes it started, the machine's boot, and the processes' paths.
pub mod procs {
    use crate::update::InstallerRun;

    /// The process `pid` with its start time, read right after its spawn. ⚠ A start time that cannot
    /// be read is kept empty, which `update::no_installer_runs` never counts as ended while the id runs.
    pub fn identify(pid: u32) -> InstallerRun {
        InstallerRun { pid, start: start_of(pid).ok().flatten().unwrap_or_default() }
    }

    /// `update::Procs` on this machine.
    pub struct Here;

    impl crate::update::Procs for Here {
        fn start_of(&self, pid: u32) -> Result<Option<String>, String> {
            start_of(pid)
        }
        fn children_run(&self, run: &InstallerRun) -> Result<bool, String> {
            children_run(run)
        }
        fn uptime(&self) -> Option<i64> {
            uptime()
        }
        fn runs_from(&self, paths: &[String], suffixes: &[String]) -> Result<bool, String> {
            runs_from(paths, suffixes)
        }
    }

    /// The app's uninstaller, which an NSIS update runs: `uninstall.exe` beside the app on Windows.
    pub fn uninstaller() -> Option<String> {
        if !cfg!(windows) {
            return None;
        }
        let exe = std::env::current_exe().ok()?;
        Some(exe.parent()?.join("uninstall.exe").display().to_string())
    }

    /// Whether a process whose parent id is a kept installer's counts as one it started (#1418 mend 1,
    /// ruling 6), by creation times: created after the installer started, and, when that id is held
    /// now (`holder`, its process's start), by the installer itself (the same start) or, reused, by a
    /// process created after this child (a reused id's own children are created after it).
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn started_by(child: u64, installer: u64, holder: Option<u64>) -> bool {
        child >= installer && holder.is_none_or(|h| h == installer || child < h)
    }

    /// Whether `path` is one of `paths`, or its file name is named by one of `suffixes`
    /// (`name_matches`; case aside, as Windows names files). Read on Windows only: elsewhere the
    /// paths are not read.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn matches(path: &str, paths: &[String], suffixes: &[String]) -> bool {
        let p = path.to_lowercase();
        let name = p.rsplit(['\\', '/']).next().unwrap_or(&p).to_string();
        paths.iter().any(|x| x.to_lowercase() == p) || suffixes.iter().any(|s| name_matches(&name, s))
    }

    /// Whether the file name `name` is named by `pattern` (`update::installer_suffixes`), case aside:
    /// a pattern ends the name; one with a `*` begins it with what stands before the `*` and ends it
    /// with what stands after (`last-good_*_x64-setup.exe`, #1418 mend 2, ruling 3).
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn name_matches(name: &str, pattern: &str) -> bool {
        let (name, pattern) = (name.to_lowercase(), pattern.to_lowercase());
        match pattern.split_once('*') {
            Some((head, tail)) => name.len() >= head.len() + tail.len() && name.starts_with(head) && name.ends_with(tail),
            None => name.ends_with(&pattern),
        }
    }

    #[cfg(windows)]
    mod win {
        use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, FILETIME, INVALID_HANDLE_VALUE, STILL_ACTIVE};
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
        use windows_sys::Win32::System::Threading::{GetExitCodeProcess, GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};

        /// An open process, closed on drop.
        struct Process(windows_sys::Win32::Foundation::HANDLE);

        impl Drop for Process {
            fn drop(&mut self) {
                // SAFETY: a handle this struct opened, closed once.
                unsafe { CloseHandle(self.0) };
            }
        }

        /// `Ok(None)`: no such process (or one that has exited); `Err`: it cannot be opened.
        fn open(pid: u32) -> Result<Option<Process>, String> {
            // SAFETY: plain call; a null handle is checked.
            let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if h.is_null() {
                let err = unsafe { GetLastError() };
                return if err == ERROR_INVALID_PARAMETER { Ok(None) } else { Err(format!("OpenProcess({pid}): {err}")) };
            }
            let p = Process(h);
            let mut code = 0u32;
            // SAFETY: `p.0` is open; `code` outlives the call.
            if unsafe { GetExitCodeProcess(p.0, &mut code) } == 0 {
                return Err(format!("GetExitCodeProcess({pid})"));
            }
            Ok((code == STILL_ACTIVE as u32).then_some(p))
        }

        fn created(p: &Process) -> Result<u64, String> {
            let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let (mut c, mut e, mut k, mut u) = (zero, zero, zero, zero);
            // SAFETY: `p.0` is open; the four FILETIMEs outlive the call.
            if unsafe { GetProcessTimes(p.0, &mut c, &mut e, &mut k, &mut u) } == 0 {
                return Err("GetProcessTimes".into());
            }
            Ok(((c.dwHighDateTime as u64) << 32) | c.dwLowDateTime as u64)
        }

        fn image(p: &Process) -> Result<String, String> {
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            // SAFETY: `buf` holds `len` u16s and outlives the call.
            if unsafe { QueryFullProcessImageNameW(p.0, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len) } == 0 {
                return Err("QueryFullProcessImageNameW".into());
            }
            Ok(String::from_utf16_lossy(&buf[..len as usize]))
        }

        pub fn start_of(pid: u32) -> Result<Option<String>, String> {
            match open(pid)? {
                None => Ok(None),
                Some(p) => created(&p).map(|c| Some(c.to_string())),
            }
        }

        /// Every process now: (id, parent id, file name).
        fn snapshot() -> Result<Vec<(u32, u32, String)>, String> {
            // SAFETY: plain call; checked against INVALID_HANDLE_VALUE.
            let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
            if snap == INVALID_HANDLE_VALUE {
                return Err("CreateToolhelp32Snapshot".into());
            }
            let snap = Process(snap);
            // SAFETY: a zeroed PROCESSENTRY32W is valid; `dwSize` set as the API requires.
            let mut e: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
            e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut out = Vec::new();
            // SAFETY: `snap.0` is a snapshot handle; `e` outlives each call.
            let mut more = unsafe { Process32FirstW(snap.0, &mut e) } != 0;
            while more {
                let n = e.szExeFile.iter().position(|c| *c == 0).unwrap_or(e.szExeFile.len());
                out.push((e.th32ProcessID, e.th32ParentProcessID, String::from_utf16_lossy(&e.szExeFile[..n])));
                more = unsafe { Process32NextW(snap.0, &mut e) } != 0;
            }
            Ok(out)
        }

        /// The processes `run` started, still running: found by their parent's id, and counted only
        /// as `super::started_by` says (after the installer's start, and before a process that holds
        /// its id now, when one does: a reused id's children are not its). Its id that runs and
        /// cannot be opened is not known (`Err`): the boot rule decides (`update::no_installer_runs`).
        /// A process one of them started after that one exited is not found (the page's known
        /// limit). The shell itself, and a shell started from the app's file, are not counted: the
        /// one instance once the old one exits.
        pub fn children_run(pid: u32, start: &str) -> Result<bool, String> {
            let since: u64 = start.parse().map_err(|_| "start time unknown".to_string())?;
            let holder = match open(pid)? {
                Some(p) => Some(created(&p)?),
                None => None,
            };
            let me = std::process::id();
            let app = std::env::current_exe().map(|p| p.display().to_string().to_lowercase()).unwrap_or_default();
            let all = snapshot()?;
            for (child, _, _) in all.iter().filter(|(c, parent, _)| *parent == pid && *c != pid) {
                let Some(p) = open(*child)? else { continue };
                if !super::started_by(created(&p)?, since, holder) {
                    continue;
                }
                if *child == me || image(&p).map(|i| i.to_lowercase() == app).unwrap_or(false) {
                    continue;
                }
                return Ok(true);
            }
            Ok(false)
        }

        pub fn runs_from(paths: &[String], suffixes: &[String]) -> Result<bool, String> {
            let names: Vec<String> = paths.iter().filter_map(|p| p.rsplit(['\\', '/']).next()).map(str::to_lowercase).collect();
            for (pid, _, exe) in snapshot()? {
                let exe = exe.to_lowercase();
                let candidate = names.contains(&exe) || suffixes.iter().any(|s| super::name_matches(&exe, s));
                if !candidate || pid == std::process::id() {
                    continue;
                }
                // ⚠ A file of that name: its full path decides, and one that cannot be read is not known.
                let Some(p) = open(pid)? else { continue };
                if super::matches(&image(&p)?, paths, suffixes) {
                    return Ok(true);
                }
            }
            Ok(false)
        }

        /// The processes that run from a file of the folder `dir`: (id, file name). One that cannot be read is left out.
        pub fn in_folder(dir: &std::path::Path) -> Vec<(u32, String)> {
            let of = |pid: u32| image(&open(pid).ok()??).ok();
            let here = |path: &str| std::path::Path::new(path).parent().is_some_and(|p| p.as_os_str().eq_ignore_ascii_case(dir.as_os_str()));
            let all = snapshot().unwrap_or_default();
            all.into_iter().filter(|(_, _, name)| crate::keeper::installs(name).is_some()).filter(|(pid, _, _)| of(*pid).is_some_and(|p| here(&p))).map(|(pid, _, name)| (pid, name)).collect()
        }

        /// How long the process `pid` runs.
        pub fn age(pid: u32) -> Option<std::time::Duration> {
            let began = created(&open(pid).ok()??).ok()?;
            // A FILETIME: 100 ns since 1601.
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos() as u64 / 100 + 116_444_736_000_000_000;
            Some(std::time::Duration::from_nanos(now.saturating_sub(began).saturating_mul(100)))
        }

        /// End the process `pid`.
        pub fn end(pid: u32) {
            use windows_sys::Win32::System::Threading::{TerminateProcess, PROCESS_TERMINATE};
            // SAFETY: plain calls; a null handle is checked, and an opened one closed.
            unsafe {
                let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
                if !h.is_null() {
                    TerminateProcess(h, 1);
                    CloseHandle(h);
                }
            }
        }

        /// `GetTickCount64` (milliseconds since boot, sleep and hibernation included), in seconds:
        /// monotonic, never the wall clock.
        pub fn uptime() -> Option<i64> {
            // SAFETY: plain call.
            let up = unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount64() } / 1000;
            i64::try_from(up).ok()
        }
    }

    /// Off Windows: `ps` and the uptime. macOS's installer is the shell's own process (the
    /// plugin replaces the app in place), so its id and start time are all there is to read; Linux
    /// is offered no manifest today.
    #[cfg_attr(windows, allow(dead_code))]
    mod unix {
        pub fn start_of(pid: u32) -> Result<Option<String>, String> {
            let out = std::process::Command::new("ps")
                .args(["-o", "lstart=", "-p", &pid.to_string()])
                .output()
                .map_err(|e| format!("ps: {e}"))?;
            let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
            Ok((!text.is_empty()).then_some(text))
        }

        /// Linux: `/proc/uptime`'s first field, the kernel's `CLOCK_BOOTTIME` (suspend included). ⚠
        /// Not `/proc/stat`'s `btime`, which is now − uptime and moves with a step of the wall clock.
        #[cfg(not(target_os = "macos"))]
        pub fn uptime() -> Option<i64> {
            let text = std::fs::read_to_string("/proc/uptime").ok()?;
            super::uptime_of_proc(&text)
        }

        /// macOS: `CLOCK_MONOTONIC` (`mach_continuous_time`: since boot, sleep included), read through
        /// libSystem's `clock_gettime_nsec_np`. ⚠ Not `kern.boottime`, a wall-clock moment.
        #[cfg(target_os = "macos")]
        pub fn uptime() -> Option<i64> {
            extern "C" {
                fn clock_gettime_nsec_np(clock_id: u32) -> u64;
            }
            /// `<time.h>`'s `_CLOCK_MONOTONIC`.
            const CLOCK_MONOTONIC: u32 = 6;
            // SAFETY: a plain libSystem call with no pointers; 0 is its error.
            let ns = unsafe { clock_gettime_nsec_np(CLOCK_MONOTONIC) };
            (ns != 0).then(|| (ns / 1_000_000_000) as i64)
        }
    }

    #[cfg(windows)]
    pub use win::{age, end, in_folder};

    #[cfg(windows)]
    pub fn start_of(pid: u32) -> Result<Option<String>, String> {
        win::start_of(pid)
    }

    #[cfg(not(windows))]
    pub fn start_of(pid: u32) -> Result<Option<String>, String> {
        unix::start_of(pid)
    }

    #[cfg(windows)]
    fn children_run(run: &InstallerRun) -> Result<bool, String> {
        win::children_run(run.pid, &run.start)
    }

    /// Off Windows the installer is the shell of before, which starts none of its own.
    #[cfg(not(windows))]
    fn children_run(_: &InstallerRun) -> Result<bool, String> {
        Ok(false)
    }

    /// The machine's uptime in seconds, monotonic since its boot (never the wall clock), kept at a
    /// turn's stamp: a lower one later is a boot since (`update::booted_since`, #1418 mend 2, ruling 2).
    #[cfg(windows)]
    pub fn uptime() -> Option<i64> {
        win::uptime()
    }

    #[cfg(not(windows))]
    pub fn uptime() -> Option<i64> {
        unix::uptime()
    }

    /// `/proc/uptime`'s first field, in whole seconds.
    #[cfg_attr(any(windows, target_os = "macos"), allow(dead_code))]
    pub fn uptime_of_proc(text: &str) -> Option<i64> {
        let secs: f64 = text.split_whitespace().next()?.parse().ok()?;
        (secs.is_finite() && secs >= 0.0).then_some(secs as i64)
    }

    #[cfg(windows)]
    fn runs_from(paths: &[String], suffixes: &[String]) -> Result<bool, String> {
        win::runs_from(paths, suffixes)
    }

    /// Off Windows the paths are not read: "not known" (section 6), and the boot or the kept process
    /// decides.
    #[cfg(not(windows))]
    fn runs_from(_: &[String], _: &[String]) -> Result<bool, String> {
        Err("process paths are not read here".into())
    }
}

fn update_is_upgrade(current: &str, candidate: &str) -> bool {
    crate::update::is_upgrade(current, candidate)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// B56 (the turn's protocol, section 6): a process is the installer's by its full path, or, for a
    /// turn the hub told, by the version's installer name wherever it lies; case aside, as Windows.
    /// #1540: every question carries the next number of the reports' own counter, so a copy of an
    /// earlier one that comes late reads as older than the yes.
    #[test]
    fn the_questions_are_numbered_by_the_reports_counter() {
        let dir = std::env::temp_dir().join(format!("lgr-1540-seq-{}-{}", std::process::id(), crate::update::now_unix()));
        std::fs::create_dir_all(&dir).unwrap();
        let hub = HubHere { server_url: "https://localhost", version: "1.2.2", dir: dir.clone() };
        let first = crate::update::next_seq_at(&dir);
        let ask = hub.numbered(&crate::update::Question::ask("1.2.3", "1.2.2", true, None));
        let confirm = hub.numbered(&crate::update::Question::confirm("1.2.3", "T1", None));
        assert_eq!((ask.seq, confirm.seq), (Some(first + 1), Some(first + 2)));
        assert_eq!(serde_json::to_value(&ask).unwrap()["seq"], first + 1);
        assert_eq!(crate::update::next_seq_at(&dir), first + 3, "one counter for both");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_installers_process_is_matched_by_its_path_or_its_versions_file_name() {
        let paths = vec!["C:\\Users\\t\\AppData\\Local\\com.lgr.desktop\\candidate_1.2.3_x64-setup.exe".to_string()];
        let suffixes = vec!["_1.2.3_x64-setup.exe".to_string()];
        assert!(procs::matches("c:\\users\\t\\appdata\\local\\com.lgr.desktop\\CANDIDATE_1.2.3_x64-setup.exe", &paths, &[]));
        assert!(!procs::matches("C:\\Temp\\candidate_1.2.3_x64-setup.exe", &paths, &[]), "the same name elsewhere is not its file");
        assert!(procs::matches("C:\\Temp\\LGR Desktop_1.2.3_x64-setup.exe", &[], &suffixes));
        assert!(!procs::matches("C:\\Temp\\LGR Desktop_1.2.30_x64-setup.exe", &[], &suffixes), "another version");
    }

    /// #1418 mend 2, ruling 3: a turn whose way back the shell cannot name (step `unknown`, or
    /// `failed`/`going_back` told without `backTo`) looks for ANY kept installer: every name
    /// `rollback::Kept` gives, of any version, matches; another file does not.
    #[test]
    fn a_turn_of_unknown_step_matches_any_kept_installer_by_name() {
        let tail = "_x64-setup.exe";
        let dir = std::env::temp_dir().join(format!("lgr-b56-names-{}-{}", std::process::id(), crate::update::now_unix()));
        std::fs::create_dir_all(&dir).unwrap();
        let kept = crate::rollback::Kept::new(dir.clone(), tail);
        let names: Vec<String> = [(crate::rollback::Role::LastGood, "1.0.7"), (crate::rollback::Role::Candidate, "2.4.0-rc.1")]
            .iter()
            .map(|(role, v)| kept.store(*role, v, b"x", "sig").unwrap().installer.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        let _ = std::fs::remove_dir_all(&dir);
        let unknown = crate::update::HeldTurn::ended_unknown("T1", "1.2.3", 0);
        let sfx = crate::update::installer_suffixes(&unknown, Some(tail));
        for name in &names {
            assert!(sfx.iter().any(|s| procs::name_matches(name, s)), "{name} by {sfx:?}");
            assert!(procs::matches(&format!("C:\\Users\\t\\AppData\\Local\\com.lgr.desktop\\{name}"), &[], &sfx));
        }
        assert!(!sfx.iter().any(|s| procs::name_matches("notepad.exe", s) || procs::name_matches("last-good_x.txt", s)));
        assert!(!procs::name_matches("candidate_x64-setup.exe", "candidate_*candidate_x64-setup.exe"), "the two halves never overlap");
        // Told at `failed` without `backTo`: the same; with it, that version's only.
        let failed = crate::update::HeldTurn::own_turn("T1", "1.2.3", crate::update::HeldStep::Failed, false, None, 0);
        assert!(names.iter().all(|n| crate::update::installer_suffixes(&failed, Some(tail)).iter().any(|s| procs::name_matches(n, s))));
        let named = crate::update::HeldTurn::own_turn("T1", "1.2.3", crate::update::HeldStep::Failed, false, Some("1.2.2".into()), 0);
        assert_eq!(crate::update::installer_suffixes(&named, Some(tail)), ["_1.2.3_x64-setup.exe", "_1.2.2_x64-setup.exe"]);
    }

    /// #1418 mend 2, ruling 2: Linux's uptime is `/proc/uptime`'s first field (CLOCK_BOOTTIME), never
    /// `btime`; and every platform reads one here.
    #[test]
    fn the_uptime_is_read_as_seconds_since_boot() {
        assert_eq!(procs::uptime_of_proc("35296.29 140228.13\n"), Some(35_296));
        assert_eq!(procs::uptime_of_proc(""), None);
        assert_eq!(procs::uptime_of_proc("-1 0"), None);
        let up = procs::uptime().expect("an uptime on this machine");
        assert!(up > 0 && procs::uptime().unwrap() >= up, "monotonic");
    }

    /// #1418 mend 2, ruling 4: an installer's identity is kept with the turn stamped (its moment and
    /// uptime), and says when it is not on disk, so the macOS install (this process) fails closed.
    #[test]
    fn keeping_an_installer_stamps_the_turn_and_says_when_it_is_not_kept() {
        let dir = std::env::temp_dir().join(format!("lgr-b56-keep-{}-{}", std::process::id(), crate::update::now_unix()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = crate::update::turn_path(&dir);
        let run = crate::update::InstallerRun { pid: 42, start: "100".into() };
        assert!(keep_installer(&path, "T1", run.clone()).is_err(), "no turn kept");
        let (_, saved) = crate::update::change_turn_at(&path, |t| t.held = Some(crate::update::HeldTurn::confirmed("T1", "1.2.3", 0)));
        saved.unwrap();
        keep_installer(&path, "T1", run.clone()).unwrap();
        let h = crate::update::read_turn(&path).held.unwrap();
        assert_eq!(h.installers, std::slice::from_ref(&run));
        assert!(h.since > 0 && h.uptime.is_some(), "stamped: {h:?}");
        assert!(keep_installer(&path, "T2", run.clone()).is_err(), "another turn");
        let _ = std::fs::remove_dir_all(&dir);
        assert!(keep_installer(&dir.join("gone").join("turn-state.json"), "T1", run).is_err(), "not on disk");
    }

    /// #1418 mend 1, ruling 6: a process whose parent id is the installer's counts only when it was
    /// created after the installer, and, while that id is held, by the installer itself or before the
    /// process that reused it.
    #[test]
    fn a_child_counts_only_when_the_installer_itself_can_have_started_it() {
        let installer = 1_000;
        assert!(procs::started_by(1_500, installer, None), "the installer gone: its child, after its start");
        assert!(!procs::started_by(900, installer, None), "before the installer: an earlier holder's");
        assert!(procs::started_by(1_500, installer, Some(installer)), "the installer runs");
        assert!(procs::started_by(1_500, installer, Some(2_000)), "reused later: created before the reuser, the installer's");
        assert!(!procs::started_by(2_500, installer, Some(2_000)), "a reused id's own child");
        assert!(!procs::started_by(1_500, installer, Some(500)), "held by a process older than the installer: never its");
    }

    /// #1418 mend 1, ruling 7: the installer's command line is the plugin's (2.13.1, passive):
    /// `/P /UPDATE /R /ARGS` and the shell's own arguments, escaped as the plugin escapes them.
    #[test]
    fn the_installer_is_given_the_shells_own_arguments_as_the_plugin_gave_them() {
        assert_eq!(nsis_args(&[]), ["/P", "/UPDATE", "/R", "/ARGS"]);
        assert_eq!(nsis_args(&["--autostart".into()]), ["/P", "/UPDATE", "/R", "/ARGS", "--autostart"]);
        assert_eq!(nsis_escape("lgr://open/x"), "\"lgr://open/x\"", "a `/` is quoted, so NSIS reads no switch in it");
        assert_eq!(nsis_escape("a b"), "\"a b\"");
        assert_eq!(nsis_escape(""), "\"\"");
        assert_eq!(nsis_escape("say \"hi\""), "\"say \\\"hi\\\"\"");
        assert_eq!(nsis_escape("C:\\dir\\"), "C:\\dir\\", "unquoted: backslashes as they are");
        assert_eq!(nsis_escape("C:\\my dir\\"), "\"C:\\my dir\\\\\"", "quoted: a trailing backslash doubled");
    }

    /// #1418 mend 1, ruling 7: the candidate file held open from the proof to the spawn cannot be
    /// written, renamed or deleted meanwhile, and can still be read, proven and run.
    #[cfg(windows)]
    #[test]
    fn a_pinned_installer_cannot_be_swapped_and_still_runs() {
        let dir = std::env::temp_dir().join(format!("lgr-b56-pin-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("candidate_9.9.9_x64-setup.exe");
        std::fs::copy("C:\\Windows\\System32\\whoami.exe", &exe).unwrap();
        let free = authenticode(&exe).map(|a| a.status);
        let pinned = pin_installer(&exe).unwrap();
        assert_eq!(authenticode(&exe).map(|a| a.status), free, "the platform's proof reads it as before");
        assert!(std::fs::OpenOptions::new().write(true).open(&exe).is_err(), "no write");
        assert!(std::fs::rename(&exe, dir.join("other.exe")).is_err(), "no rename");
        assert!(std::fs::remove_file(&exe).is_err(), "no delete");
        assert!(!std::fs::read(&exe).unwrap().is_empty(), "the proof reads it");
        let status = std::process::Command::new(&exe).stdout(std::process::Stdio::null()).status().unwrap();
        assert!(status.success(), "and it runs");
        drop(pinned);
        assert!(std::fs::OpenOptions::new().write(true).open(&exe).is_ok(), "released after the spawn");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // A THROWAWAY key, generated for these tests and used for nothing else. Its private half was
    // discarded. `SIG` signs `PAYLOAD` as the file `LGR Desktop_9.9.9_x64-setup.exe`.
    const PUB: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDc2MTM3MDkzNjhFMEY5NzAKUldSdytlQm9rM0FUZGtYbmd3OWFQUkhISjZnOFlmblZ5R3NBNnZzVlRSY1AwMktLaXI5c0ZNb2wK";
    const SIG: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSdytlQm9rM0FUZG5QVVhLZHlZOVlHWTEzWjU5QXkzTFB3NWFmMFdBbEMrdG54U0l2cHdvSkxJUGFXdzNNVnJUaDBtVGdlRjNJQ1hwWWhKaEhCdXQxZHVvQm8vRjlnY2dNPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzkyMTc3MTg2CWZpbGU6TEdSIERlc2t0b3BfOS45LjlfeDY0LXNldHVwLmV4ZQpnT0NmdDZGWEhwdXhvSTQzZmFBZWVYVEFibUlTV3ZpWllEQjFQVmx1ZCtJbW9wc3UrVm03bFhzZFVha2pYbkEvS05qY0Q5TUJSNVhXM051d250akRDUT09Cg==";
    const PAYLOAD: &[u8] = b"lgr updater test payload";

    fn win(v: &str) -> String {
        artifact_suffix("windows-x86_64", v).unwrap()
    }

    #[test]
    fn a_genuine_signature_for_the_announced_version_passes() {
        assert_eq!(verify_minisign(PAYLOAD, SIG, PUB, &win("9.9.9")), Ok(()));
    }

    #[test]
    fn one_changed_byte_is_refused() {
        let mut tampered = PAYLOAD.to_vec();
        tampered[0] ^= 1;
        assert_eq!(verify_minisign(&tampered, SIG, PUB, &win("9.9.9")), Err("minisign_invalid".into()));
    }

    #[test]
    fn a_genuine_older_installer_under_a_newer_version_number_is_refused() {
        // ⚠ The downgrade attack: a tampered manifest announcing 10.0.0 with a real, validly
        // signed installer of another version. minisign alone accepts it.
        assert_eq!(verify_minisign(PAYLOAD, SIG, PUB, &win("10.0.0")), Err("signed_for_another_version".into()));
        // …including a version that is a SUFFIX of the signed one.
        assert_eq!(verify_minisign(PAYLOAD, SIG, PUB, &win("9.9")), Err("signed_for_another_version".into()));
    }

    #[test]
    fn a_file_for_another_platform_is_refused() {
        // The Windows installer's genuine signature, offered to a Mac.
        let mac = artifact_suffix("darwin-aarch64", "9.9.9").unwrap();
        assert_eq!(verify_minisign(PAYLOAD, SIG, PUB, &mac), Err("signed_for_another_version".into()));
    }

    #[test]
    fn every_platform_names_its_artifact_with_the_version_between_separators() {
        assert_eq!(artifact_suffix("windows-x86_64", "0.1.6").as_deref(), Some("_0.1.6_x64-setup.exe"));
        assert_eq!(artifact_suffix("darwin-aarch64", "0.1.6").as_deref(), Some("_0.1.6_aarch64.app.tar.gz"));
        assert_eq!(artifact_suffix("darwin-x86_64", "0.1.6").as_deref(), Some("_0.1.6_x64.app.tar.gz"));
        assert_eq!(artifact_suffix("linux-x86_64", "0.1.6"), None);
        // ⚠ `0.1.6` must not match the file of 10.1.6.
        assert!("LGR Desktop_10.1.6_x64-setup.exe".ends_with(&win("10.1.6")));
        assert!(!"LGR Desktop_10.1.6_x64-setup.exe".ends_with(&win("0.1.6")));
    }

    #[test]
    fn another_key_is_refused() {
        // A different (valid-shaped) public key: the signature must not verify.
        let other = base64::engine::general_purpose::STANDARD.encode(
            "untrusted comment: minisign public key: 0000000000000000\nRWQAAAAAAAAAAACU2HqoXOqzVRBmV+Ly1u9+qjXE5gBUn3cENQHlpMbAFs1CDT6KhH9x\n",
        );
        assert!(verify_minisign(PAYLOAD, SIG, &other, &win("9.9.9")).is_err());
    }

    #[test]
    fn garbage_is_a_refusal_not_a_panic() {
        for bad in ["", "not base64!", "aGVsbG8="] {
            assert!(verify_minisign(PAYLOAD, bad, PUB, &win("9.9.9")).is_err(), "sig {bad:?}");
            assert!(verify_minisign(PAYLOAD, SIG, bad, &win("9.9.9")).is_err(), "key {bad:?}");
        }
    }

    #[test]
    fn the_publisher_is_matched_on_the_cn_exactly() {
        let ok = |s: &str| Authenticode { status: "Valid".into(), subject: s.into() }.trusted();
        assert!(ok("CN=G ROX LTD, O=G ROX LTD, L=Pazardzhik, C=BG"));
        assert!(ok("CN=\"G ROX LTD\", O=G ROX LTD, C=GB"));
        // ⚠ The impersonations a substring match would let through.
        assert!(!ok("CN=G ROX LTD Impersonations, O=Evil, C=GB"));
        assert!(!ok("CN=Evil Ltd, O=G ROX LTD, C=GB"));
        assert!(!ok("CN=Evil, OU=CN=G ROX LTD"));
        assert!(!ok(""));
    }

    #[test]
    fn the_right_publisher_with_a_broken_chain_is_refused() {
        for status in ["NotSigned", "HashMismatch", "NotTrusted", "UnknownError", ""] {
            let a = Authenticode { status: status.into(), subject: "CN=G ROX LTD, C=GB".into() };
            assert!(!a.trusted(), "{status}");
        }
    }

    #[test]
    fn a_quoted_cn_may_contain_a_comma() {
        assert_eq!(subject_cn("CN=\"Acme, Inc\", O=Acme").as_deref(), Some("Acme, Inc"));
    }

    // What `codesign -dv --verbose=2` prints for a release `.app` (abridged).
    const CODESIGN_DV: &str = "Executable=/tmp/x/LGR Desktop.app/Contents/MacOS/lgr-desktop
Identifier=com.lgr.desktop
Format=app bundle with Mach-O thin (arm64)
Authority=Developer ID Application: G ROX EOOD (4TG7586MY5)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
Timestamp=16 Oct 2026 at 21:00:00
TeamIdentifier=4TG7586MY5
Runtime Version=14.0.0
";

    #[test]
    fn the_team_id_is_read_from_its_own_line() {
        assert_eq!(codesign_team_id(CODESIGN_DV), Some("4TG7586MY5"));
        // Ad-hoc signed: "not set" is a value, and it is not roomler's.
        assert_eq!(codesign_team_id("TeamIdentifier=not set\n"), Some("not set"));
        assert_eq!(codesign_team_id("Authority=Developer ID Application: X (4TG7586MY5)\n"), None);
    }

    #[test]
    fn notarisation_needs_the_notarized_source_not_just_accepted() {
        let notarized = "/tmp/x/LGR Desktop.app: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: G ROX EOOD (4TG7586MY5)\n";
        let signed_only = "/tmp/x/LGR Desktop.app: accepted\nsource=Developer ID\norigin=Developer ID Application: G ROX EOOD (4TG7586MY5)\n";
        let rejected = "/tmp/x/LGR Desktop.app: rejected\nsource=Notarized Developer ID\n";
        assert!(spctl_notarized(notarized));
        assert!(!spctl_notarized(signed_only), "a signed-but-not-notarised app is refused on customer Macs");
        assert!(!spctl_notarized(rejected));
        assert!(!spctl_notarized(""));
    }

    #[test]
    fn a_mac_app_needs_all_three() {
        let ok = DeveloperId { signature_valid: true, team_id: Some(EXPECTED_TEAM_ID.into()), notarized: true };
        assert!(ok.trusted());
        assert!(!DeveloperId { signature_valid: false, ..ok_clone(&ok) }.trusted());
        assert!(!DeveloperId { team_id: Some("ABCDE12345".into()), ..ok_clone(&ok) }.trusted());
        assert!(!DeveloperId { team_id: None, ..ok_clone(&ok) }.trusted());
        assert!(!DeveloperId { notarized: false, ..ok_clone(&ok) }.trusted());
    }

    fn ok_clone(d: &DeveloperId) -> DeveloperId {
        DeveloperId { signature_valid: d.signature_valid, team_id: d.team_id.clone(), notarized: d.notarized }
    }

    // ── FR-20.131: a kept installer that is damaged, and one that starts too late ────────────────

    const BAD: &[u8] = b"\0\0\0\0";
    fn torn(bytes: &[u8]) -> Option<String> {
        (bytes == BAD).then(|| "minisign_invalid".to_string())
    }

    #[test]
    fn a_damaged_kept_installer_is_thrown_away_and_downloaded_once_more() {
        let go = |kept: Option<&[u8]>, fresh: Result<&[u8], &str>| {
            let did = std::cell::RefCell::new(Vec::new());
            let got = sound_bytes(
                kept.map(<[u8]>::to_vec),
                torn,
                |why| did.borrow_mut().push(format!("thrown away ({why})")),
                || {
                    did.borrow_mut().push("downloaded".into());
                    fresh.map(<[u8]>::to_vec).map_err(str::to_string)
                },
            );
            (got, did.into_inner().join(", "))
        };
        let good: &[u8] = b"good";
        assert_eq!(go(Some(good), Ok(BAD)), (Ok(good.to_vec()), String::new()), "kept and sound: nothing is loaded");
        assert_eq!(go(None, Ok(good)), (Ok(good.to_vec()), "downloaded".into()));
        assert_eq!(go(Some(BAD), Ok(good)), (Ok(good.to_vec()), "thrown away (minisign_invalid), downloaded".into()));
        // The second damaged one is said, and not fetched a third time in the same go.
        let (got, did) = go(Some(BAD), Ok(BAD));
        assert_eq!((got, did.as_str()), (Err("installer_damaged: minisign_invalid".into()), "thrown away (minisign_invalid), downloaded"));
        assert_eq!(go(Some(BAD), Err("download_failed: away")).0, Err("download_failed: away".into()));
    }

    #[test]
    fn a_start_throws_a_damaged_installer_away_so_that_the_loop_fetches_it() {
        use crate::rollback::{Kept, Role};
        let dir = std::env::temp_dir().join(format!("lgr-b58-sound-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let kept = Kept::new(dir.clone(), "_x64-setup.exe");
        let sound = |role, v: &str| kept_sound(&kept, role, v, |b, _, _| torn(b)).map(|(k, s)| (k.version, s));
        for (role, v) in [(Role::LastGood, "1.0.0"), (Role::Candidate, "1.1.0")] {
            kept.store(role, v, b"good", "sig\n").unwrap();
            assert_eq!(sound(role, v), Ok((v.to_string(), "sig".into())));
            assert_eq!(sound(role, "2.0.0"), Err("installer_not_kept".into()));
            std::fs::write(kept.find(role).unwrap().installer, BAD).unwrap();
            assert!(sound(role, v).unwrap_err().starts_with("installer_damaged: "));
            assert!(kept.find(role).is_none(), "{role:?}");
        }
        let _ = std::fs::remove_dir_all(&dir);
        // By our own signature, against the key of this build; Linux is offered no update, so it has none to hold it to.
        assert!(pubkey().and(platform()).is_none() || damaged(b"x", "no signature", "1.1.0").is_some());
    }

    #[test]
    #[cfg(windows)]
    fn an_installer_that_started_too_late_is_ended_at_once() {
        let mut child = std::process::Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
        let run = procs::identify(child.id());
        assert!(!run.start.is_empty(), "it runs");
        assert_eq!(end_at_once(&mut child), "installer_too_late");
        assert_ne!(procs::start_of(run.pid), Ok(Some(run.start)), "it runs no more");
        // And it is, where the till opened while it was being started.
        let first = crate::start_install::First::default();
        let spawn = || {
            assert!(first.is(crate::start_install::Side::Till));
            std::process::Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn()
        };
        assert_eq!(spawn_for(Some(&first), spawn).map(drop), Err("installer_too_late".into()));
        // With the till open before it, none is started.
        assert_eq!(spawn_for(Some(&first), || panic!("started")).map(drop), Err("installer_too_late".into()));
    }

    /// The keeper stays for an installer that is at work, and for no other.
    #[test]
    #[cfg(windows)]
    fn an_installer_that_could_not_be_ended_is_at_work() {
        assert!(at_work(&Ok(())));
        assert!(at_work::<()>(&Err(too_late(Err(std::io::Error::other("access denied"))))));
        assert!(!at_work::<()>(&Err(too_late(Ok(())))), "ended");
        assert!(!at_work::<()>(&Err("installer_not_started: none".into())));
    }

    /// `spawn_installer_if` itself, with a keeper: this test's own program under the keeper's name, which ends by itself.
    #[test]
    #[cfg(windows)]
    fn a_keeper_is_called_off_wherever_no_installer_runs_after_all() {
        use crate::start_install::{First, Side};
        let opened = First::default();
        assert!(opened.is(Side::Till));
        let of = |name: &str, installer: &str, first: Option<&First>| {
            let d = std::env::temp_dir().join(format!("lgr-1752-settle-{name}-{}", std::process::id()));
            std::fs::create_dir_all(&d).unwrap();
            let warned = std::cell::Cell::new(0);
            let run = spawn_installer_if(&d, None, std::path::Path::new(installer), &|_| warned.set(warned.get() + 1), first);
            assert_eq!(warned.get(), 0, "there is a keeper");
            let log = std::fs::read_to_string(crate::logs::Logger::new(d.join("logs")).path()).unwrap_or_default();
            crate::keeper::remove_soon(&d);
            (run.map(drop).map_err(|e| e.split(':').next().unwrap().to_string()), log.contains("keeper: called off, no installer runs"))
        };
        assert_eq!(of("fails", "lgr-no-such-installer.exe", None), (Err("installer_not_started".into()), true));
        assert_eq!(of("late", "lgr-no-such-installer.exe", Some(&opened)), (Err("installer_too_late".into()), true));
        assert_eq!(of("runs", "ping", None), (Ok(()), false));
    }
}
