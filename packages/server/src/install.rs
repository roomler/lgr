//! Versioned installs (FR-20.20, plan step P1-8b): every version of the server in its own directory,
//! and the service pointed at one of them.
//!
//! ```text
//! <root>/                  C:\Program Files\LGR Server\  ·  /opt/lgr-server/
//!   installer/             the package's own (MSI, .deb): the bootstrap lgr-server and the bundle it delivered
//!   versions/<v>/          one complete home per version, made only by `update install-bundle`
//!   update/                the helper's: state.json, helper.log, staging/
//!   current -> versions/v  Linux: what the service runs (Windows: the service's ImagePath)
//!   lkg -> versions/v      Linux: what the helper runs (Windows: the helper service's ImagePath)
//! ```
//!
//! - **A version is installed from a bundle**, the package's or a downloaded one, by the same code:
//!   extracted beside `versions/`, checked against its own `HOME.json` (name, target, version, and
//!   every file and byte it says it carries), and renamed into place. A directory under `versions/`
//!   is therefore complete, or it is not there.
//! - **The package never owns a version.** A package upgrade replaces `installer/` and hands its
//!   bundle to `install-bundle`; the version that ran before stays on disk, which is what a failed
//!   update goes back to, offline (FR-20.20). dpkg and Windows Installer never delete one.
//! - **Switching is a pointer change and a restart** (FR-20.20): no file is replaced under a running
//!   service, and a failed install leaves the running version untouched.
//! - **The helper runs the last known good version, never the attempt.** A new build that cannot
//!   start must not be what decides to roll itself back.
//! - `update/` is SYSTEM's or root's alone to write: the service account reads `state.json` (its
//!   status shows it) and can change nothing there. Nothing the helper acts on is read from a place
//!   the service can write (AC 59).

use crate::version;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// The update state's file under `update/`.
pub const STATE_FILE: &str = "state.json";
/// The helper's last attempt at an update under `update/` (#952).
pub const LAST_ATTEMPT_FILE: &str = "last-attempt.json";

/// A start of the service that the helper owes (`update/start-owed`): there from before each stop or restart of its own until the
/// service is started. Where the restart is a stop and then a start (Windows), a helper killed in between leaves a stopped
/// service that nothing starts, and its next run would watch it and fail a version that ran well. ⚠ Beside the update state and
/// never in it: a run compares that state whole with the one it decided on.
pub struct StartOwed;

/// How long a start stays owed. The run that makes it comes a minute after the one that was killed, or with the computer's next
/// start; a server that is down a day later was stopped by a person.
const START_OWED_FOR: i64 = 24 * 3600;

impl StartOwed {
    fn file(root: &Root) -> PathBuf {
        root.update().join("start-owed")
    }
    /// Lost, it changes nothing about the stop: without it the next run does what it did before.
    pub fn note(root: &Root) {
        if let Err(e) = std::fs::create_dir_all(root.update()).and_then(|()| std::fs::write(Self::file(root), now_secs().to_string())) {
            tracing::warn!(error = %e, "that a start of the service is owed could not be written");
        }
    }
    pub fn is_there(root: &Root) -> bool {
        Self::file(root).exists()
    }
    /// It is there, and no older than [`START_OWED_FOR`]; one with no time in it (the power went) is as old as its file.
    pub fn is_owed(root: &Root) -> bool {
        let written = std::fs::read_to_string(Self::file(root)).ok().and_then(|t| t.trim().parse::<i64>().ok());
        let file = || std::fs::metadata(Self::file(root)).ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok().map(|d| d.as_secs() as i64);
        written.or_else(file).is_some_and(|at| now_secs().saturating_sub(at).saturating_abs() < START_OWED_FOR)
    }
    pub fn made(root: &Root) {
        if let Err(e) = std::fs::remove_file(Self::file(root)) {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(error = %e, "that the service was started could not be written");
            }
        }
    }
}
/// What the package installs the bootstrap and its bundle into.
pub const INSTALLER_DIR: &str = "installer";
pub const VERSIONS_DIR: &str = "versions";
pub const UPDATE_DIR: &str = "update";
/// The package's bundle, under `installer/` (a fixed name: the version is read from inside it).
pub const PACKAGE_BUNDLE: &str = if cfg!(windows) { "lgr-server-bundle.zip" } else { "lgr-server-bundle.tar.gz" };
/// Failed versions remembered (never switched to again); the oldest are forgotten.
const FAILED_KEPT: usize = 10;

/// This machine's target, as `scripts/assemble-server-home.ts` names it in `HOME.json`.
pub fn this_target() -> &'static str {
    if cfg!(all(windows, target_arch = "x86_64")) {
        "windows-x64"
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        "linux-x64"
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        "linux-arm64"
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "macos-arm64"
    } else {
        "unsupported"
    }
}

/// This program's own file, inside its `versions/<v>`. ⚠ macOS answers with the path it was started by,
/// `current/lgr-server`: a link, which a switch moves under a process that still runs. Linux's
/// `/proc/self/exe` has followed it. So there the link is followed once, by `main`'s first line, and that
/// answer stands for the process: a reload in place after a switch stays in the version that runs.
pub fn this_exe() -> std::io::Result<PathBuf> {
    static STARTED_AS: OnceLock<PathBuf> = OnceLock::new();
    if cfg!(target_os = "macos") { kept(&STARTED_AS, || std::env::current_exe()?.canonicalize()) } else { std::env::current_exe() }
}

/// The first answer of `ask`, whatever it would say later. One that failed is asked again.
fn kept(first: &OnceLock<PathBuf>, ask: impl FnOnce() -> std::io::Result<PathBuf>) -> std::io::Result<PathBuf> {
    if let Some(p) = first.get() {
        return Ok(p.clone());
    }
    let p = ask()?;
    Ok(first.get_or_init(|| p).clone())
}

pub fn exe_name() -> &'static str {
    if cfg!(windows) {
        "lgr-server.exe"
    } else {
        "lgr-server"
    }
}

/// A versioned install's root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Root(pub PathBuf);

impl Root {
    pub fn versions(&self) -> PathBuf {
        self.0.join(VERSIONS_DIR)
    }
    pub fn version_dir(&self, v: &str) -> PathBuf {
        self.versions().join(v)
    }
    pub fn exe_of(&self, v: &str) -> PathBuf {
        self.version_dir(v).join(exe_name())
    }
    pub fn update(&self) -> PathBuf {
        self.0.join(UPDATE_DIR)
    }
    pub fn state_file(&self) -> PathBuf {
        self.update().join(STATE_FILE)
    }
    pub fn installer(&self) -> PathBuf {
        self.0.join(INSTALLER_DIR)
    }
    /// Where an update is copied before anything reads it: SYSTEM's or root's to write, so nothing
    /// can change it between its signatures being checked and its being unpacked.
    pub fn staging(&self) -> PathBuf {
        self.update().join("staging")
    }

    /// The root `exe` belongs to: `<root>/versions/<v>/lgr-server` or `<root>/installer/lgr-server`.
    /// `None` for anything else (a development build, a hand-unpacked home).
    pub fn of_exe(exe: &Path) -> Option<Root> {
        let dir = exe.parent()?;
        let parent = dir.parent()?;
        if dir.file_name()? == INSTALLER_DIR {
            return Some(Root(parent.to_path_buf()));
        }
        if parent.file_name()? == VERSIONS_DIR && version::parse(&dir.file_name()?.to_string_lossy()).is_some() {
            return parent.parent().map(|r| Root(r.to_path_buf()));
        }
        None
    }

    /// The root this process runs from, or `LGR_SERVER_ROOT` (tests, a second install).
    pub fn here() -> Option<Root> {
        if let Some(r) = std::env::var_os("LGR_SERVER_ROOT") {
            return Some(Root(PathBuf::from(r)));
        }
        Root::of_exe(&this_exe().ok()?)
    }

    /// The version directories that are complete installs, newest first.
    pub fn installed(&self) -> Vec<String> {
        let names: Vec<String> = std::fs::read_dir(self.versions())
            .map(|d| d.filter_map(|e| e.ok()).filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
            .unwrap_or_default();
        version::newest_first(names.iter().map(String::as_str))
    }
}

/// The `bin` whose `mongod` a home runs, for the preflight's runtime check. Run from the installer's
/// copy (`installer/`, which has no `bin/`: how an operator runs `lgr-server preflight`), that is
/// the newest version installed beside it.
pub fn runtime_bin(home: &Path) -> PathBuf {
    let bin = home.join("bin");
    if !bin.is_dir() && home.file_name().is_some_and(|n| n == INSTALLER_DIR) {
        if let Some(root) = home.parent().map(|p| Root(p.to_path_buf())) {
            if let Some(newest) = root.installed().first() {
                return root.version_dir(newest).join("bin");
            }
        }
    }
    bin
}

/// `HOME.json`: what a home is (`scripts/assemble-server-home.ts`). Its `files` counts itself; its
/// `bytes` are everything else's.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HomeManifest {
    pub name: String,
    pub version: String,
    pub target: String,
    #[serde(default)]
    pub commit: Option<String>,
    /// FR-20.50 (P3-8c): the SUPTO version the home implements; none in a home from before it.
    #[serde(default)]
    pub supto: Option<String>,
    /// FR-20 P1-2: the version of the mongod it carries ("7.0.30"), and the compatibility versions
    /// that mongod opens ("6.0", "7.0"): what `fcv.rs` judges a bundle by before it is switched to.
    /// The first is in every released home; the list is in none from before the routine.
    #[serde(default)]
    pub mongod: Option<String>,
    #[serde(default, deserialize_with = "one_or_many")]
    pub mongod_opens: Option<Vec<String>>,
    pub files: u64,
    pub bytes: u64,
}

/// A list, or the bare value a JSON round trip through PowerShell may make of a list of one (the
/// release rewrites `HOME.json` that way for a bundle under another version). ⚠ Without it such a
/// home would not read at all, and a field that only `fcv.rs` uses would refuse every bundle.
fn one_or_many<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<Vec<String>>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum OneOrMany {
        One(String),
        Many(Vec<String>),
    }
    Ok(Option::<OneOrMany>::deserialize(d)?.map(|v| match v {
        OneOrMany::One(one) => vec![one],
        OneOrMany::Many(many) => many,
    }))
}

pub const MANIFEST: &str = "HOME.json";

impl HomeManifest {
    pub fn read(home: &Path) -> Result<Self> {
        let file = home.join(MANIFEST);
        let text = std::fs::read_to_string(&file).with_context(|| format!("reading {}", file.display()))?;
        serde_json::from_str(&text).with_context(|| format!("{} is not a home manifest", file.display()))
    }

    /// Is this a home this machine can run? The version is the one the package names in its own
    /// signed bytes (FR-20.20), and nothing outside the bundle decides it.
    pub fn check(&self) -> Result<()> {
        if self.name != "lgr-server" {
            anyhow::bail!("this is not an LGR Server home: it calls itself {:?}", self.name);
        }
        if self.target != this_target() {
            anyhow::bail!("this home is for {}, and this machine is {}", self.target, this_target());
        }
        if version::parse(&self.version).is_none() {
            anyhow::bail!("this home's version {:?} is not one", self.version);
        }
        Ok(())
    }
}

/// B47 (FR-20.126): the five lines of a release, in its signed `HOME.json` beside what
/// [`HomeManifest`] reads (`scripts/assemble-server-home.ts` writes them from
/// `packages/server/release.json`). Each is `None` in a home from before B47, which said none of them.
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct ReleaseLines {
    /// Its API knows standby: it can start beside the API that runs (B51). False for every release
    /// before that block.
    pub api_knows_standby: Option<bool>,
    /// The oldest supervisor its API runs under.
    pub oldest_supervisor: Option<String>,
    /// The oldest API its supervisor starts.
    pub oldest_api: Option<String>,
    /// The oldest version that reads what it writes while it is not settled: a person's way back to
    /// an older one is refused (the design's rows 13, 14, 25), and the update says so before it installs.
    pub reads_back: Option<String>,
    /// The oldest desktop app it needs: the gate holds the update while a till registered to the
    /// server and not revoked runs below it, and `update apply` refuses, naming the till (row 30).
    /// `None` written as `null`: it needs none in particular.
    pub oldest_desktop: Option<String>,
}

impl ReleaseLines {
    pub fn read(home: &Path) -> Result<Self> {
        let file = home.join(MANIFEST);
        let text = std::fs::read_to_string(&file).with_context(|| format!("reading {}", file.display()))?;
        serde_json::from_str(&text).with_context(|| format!("{} is not a home manifest", file.display()))
    }

    /// Why the API of this release, `version`, cannot stand by at all, by its first line.
    pub fn no_standby(&self, version: &str) -> Option<String> {
        (self.api_knows_standby != Some(true)).then(|| format!("version {version} does not know how to stand by: it is switched to by a restart"))
    }

    /// Why the API of this release, `version`, and the supervisor whose home is `supervisor` do not know each other, by both
    /// releases' own lines: the oldest supervisor that API runs under, and the oldest API this supervisor starts. One rule for
    /// the helper's choice (`helper.rs#choose`) and for the standby's start (`standby.rs`). ⚠ A line that is missing or
    /// cannot be read is a no. `Err`: the supervisor's own home cannot be read.
    pub fn unknown_to(&self, supervisor: &Path, version: &str) -> Result<Option<String>> {
        let running = HomeManifest::read(supervisor)?.version;
        let own = Self::read(supervisor)?;
        let reaches = |version: &str, oldest: &Option<String>| {
            let oldest = oldest.as_deref().and_then(version::parse);
            version::parse(version).zip(oldest).is_some_and(|(v, oldest)| version::compare(&v, &oldest).is_ge())
        };
        let or = |line: &Option<String>| line.clone().unwrap_or("none it names".into());
        if !reaches(&running, &self.oldest_supervisor) {
            return Ok(Some(format!("the API of version {version} runs under a supervisor of {} at the oldest, and this one is {running}: it is switched to by a restart", or(&self.oldest_supervisor))));
        }
        if !reaches(version, &own.oldest_api) {
            return Ok(Some(format!("this supervisor, version {running}, starts an API of {} at the oldest, and that one is {version}: it is switched to by a restart", or(&own.oldest_api))));
        }
        Ok(None)
    }

    /// Why a person's way back from this release to `to` is refused, by its fourth line: `to` is older
    /// than the oldest version that reads what this release writes. None when it reads it, or when
    /// the release says nothing (a home from before B47, whose way back is as built).
    pub fn back_refused(&self, version: &str, to: &str) -> Option<String> {
        let oldest = self.reads_back.as_deref()?;
        version::is_upgrade(to, oldest).then(|| {
            format!("{version} writes what versions older than {oldest} cannot read, and {to} is older: going back to it would leave it data it misreads, with no error (its release says so in its HOME.json)")
        })
    }
}

/// Count what `dir` holds the way the assembler counted it (`sizeOf`): every entry that is not a
/// directory is a file, a link counted with what it points at, and every file's size but the
/// manifest's. ⚠ A link that leaves the directory refuses the whole tree: a version is everything it
/// runs, inside it.
pub fn measure(dir: &Path) -> Result<(u64, u64)> {
    fn walk(top: &Path, dir: &Path, files: &mut u64, bytes: &mut u64) -> Result<()> {
        for entry in std::fs::read_dir(dir).with_context(|| format!("reading {}", dir.display()))? {
            let entry = entry?;
            let path = entry.path();
            let meta = std::fs::symlink_metadata(&path)?;
            let size = if is_link(&meta) {
                let target = std::fs::canonicalize(&path).with_context(|| format!("{} is a dangling link", path.display()))?;
                if !target.starts_with(std::fs::canonicalize(top)?) {
                    anyhow::bail!("{} links outside the version ({})", path.display(), target.display());
                }
                std::fs::metadata(&path)?.len()
            } else if meta.is_dir() {
                walk(top, &path, files, bytes)?;
                continue;
            } else {
                meta.len()
            };
            *files += 1;
            if entry.file_name() != MANIFEST || dir != top {
                *bytes += size;
            }
        }
        Ok(())
    }
    let (mut files, mut bytes) = (0, 0);
    walk(dir, dir, &mut files, &mut bytes)?;
    Ok((files, bytes))
}

fn is_link(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // FILE_ATTRIBUTE_REPARSE_POINT: a symlink, a junction or a mount point. None belongs in a home.
        meta.file_type().is_symlink() || meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Is `dir` the complete home its manifest describes? The manifest, the files, the bytes.
pub fn verify_home(dir: &Path) -> Result<HomeManifest> {
    let m = HomeManifest::read(dir)?;
    m.check()?;
    if cfg!(windows) {
        // Windows: no link of any kind in a home (it was built without any).
        refuse_reparse_points(dir)?;
    }
    let (files, bytes) = measure(dir)?;
    if (files, bytes) != (m.files, m.bytes) {
        anyhow::bail!(
            "{} is incomplete: its manifest says {} files and {} bytes, and it holds {} files and {} bytes",
            dir.display(),
            m.files,
            m.bytes,
            files,
            bytes
        );
    }
    if !dir.join(exe_name()).is_file() {
        anyhow::bail!("{} has no {}", dir.display(), exe_name());
    }
    Ok(m)
}

fn refuse_reparse_points(dir: &Path) -> Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let meta = std::fs::symlink_metadata(entry.path())?;
        if is_link(&meta) {
            anyhow::bail!("{} is a link: a Windows home has none", entry.path().display());
        }
        if meta.is_dir() {
            refuse_reparse_points(&entry.path())?;
        }
    }
    Ok(())
}

/// The OS's own tar, by absolute path: never one found on `PATH`, which the account running the
/// package's action or the helper does not decide. Windows 10 1803+ and Server 2019+ carry bsdtar,
/// which reads the zip; every Linux this ships to has GNU tar.
pub(crate) fn system_tar() -> Result<PathBuf> {
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let tar = root.join("System32").join("tar.exe");
        if tar.is_file() {
            return Ok(tar);
        }
        anyhow::bail!("{} is missing: this Windows is older than LGR Server supports", tar.display())
    }
    #[cfg(not(windows))]
    {
        for t in ["/usr/bin/tar", "/bin/tar"] {
            if Path::new(t).is_file() {
                return Ok(PathBuf::from(t));
            }
        }
        anyhow::bail!("no tar in /usr/bin or /bin")
    }
}

/// Whether `a` and `b`, or what is there of their paths, lie on one disk (a volume, on Windows). Unknown is yes.
pub fn same_disk(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    fn disk(p: &Path) -> Option<u64> {
        use std::os::unix::fs::MetadataExt;
        p.ancestors().find_map(|p| std::fs::metadata(p).ok()).map(|m| m.dev())
    }
    #[cfg(windows)]
    fn disk(p: &Path) -> Option<Vec<u16>> {
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<u16> = p.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut volume = vec![0u16; 1024];
        // SAFETY: both buffers live through the call, and the second's length is the one given.
        (unsafe { windows_sys::Win32::Storage::FileSystem::GetVolumePathNameW(wide.as_ptr(), volume.as_mut_ptr(), volume.len() as u32) } != 0).then_some(volume)
    }
    match (disk(a), disk(b)) {
        (Some(a), Some(b)) => a == b,
        _ => true,
    }
}

/// Unpack `bundle` into `into` (a fresh directory). GNU tar and bsdtar both refuse a member that is
/// absolute or climbs out with `..`; what they let through is checked by [`verify_home`] anyway.
fn unpack(bundle: &Path, into: &Path) -> Result<()> {
    let tar = system_tar()?;
    let mut cmd = std::process::Command::new(&tar);
    cmd.arg("-x");
    // ⚠ The modes the release gave it (-p), never the umask of whoever runs this: a root umask of 077
    // would leave the service user unable to run its own binaries. The owner is the archive's too
    // (0:0) when root unpacks it.
    #[cfg(not(windows))]
    cmd.arg("-z").arg("-p");
    cmd.arg("-f").arg(bundle).arg("-C").arg(into);
    let out = cmd.output().with_context(|| format!("running {}", tar.display()))?;
    if !out.status.success() {
        anyhow::bail!("unpacking {} failed ({}): {}", bundle.display(), out.status, String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(())
}

/// A directory the service account may read and never write: 0755 on Unix whatever the umask (a
/// root umask of 077 would hide the update state from the service's own status); on Windows it
/// inherits Program Files' ACL, which lets users read and only administrators and SYSTEM write.
fn readable_dir(dir: &Path) -> Result<()> {
    std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

/// What installing a bundle did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Installed {
    /// A new version directory.
    New(String),
    /// That version was installed and complete already (a repair, the same package again).
    Already(String),
}

impl Installed {
    pub fn version(&self) -> &str {
        match self {
            Installed::New(v) | Installed::Already(v) => v,
        }
    }
}

/// Install `bundle` as a version under `root`: unpacked beside `versions/`, checked, and renamed
/// into place. Switches nothing.
pub fn install_bundle(root: &Root, bundle: &Path) -> Result<Installed> {
    install_bundle_checked(root, bundle, &|_| Ok(()))
}

/// [`install_bundle`], with `check` run on the unpacked home before it is renamed into place: what
/// an update's platform signature is checked by (an exe's Authenticode is read off the unpacked file).
pub fn install_bundle_checked(root: &Root, bundle: &Path, check: &dyn Fn(&Path) -> Result<()>) -> Result<Installed> {
    let versions = root.versions();
    readable_dir(&versions)?;
    // Room for it unpacked, with margin: a bundle unpacks to about three times its size.
    let size = std::fs::metadata(bundle).with_context(|| format!("reading {}", bundle.display()))?.len();
    if let Some(free) = crate::preflight::free_disk(&versions) {
        if free < size.saturating_mul(4) {
            anyhow::bail!("{} has {} MB free, and this bundle needs about {} MB", versions.display(), free / 1_000_000, size * 4 / 1_000_000);
        }
    }
    let incoming = versions.join(format!(".incoming-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&incoming);
    std::fs::create_dir_all(&incoming)?;
    let result = (|| {
        unpack(bundle, &incoming)?;
        // One directory at the top, named for the bundle.
        let tops: Vec<_> = std::fs::read_dir(&incoming)?.filter_map(|e| e.ok()).collect();
        if tops.len() != 1 || !tops[0].path().is_dir() {
            anyhow::bail!("{} does not hold one home at its top ({} entries)", bundle.display(), tops.len());
        }
        let home = tops[0].path();
        let m = verify_home(&home).with_context(|| format!("{} is not a complete home", bundle.display()))?;
        check(&home)?;
        let dest = root.version_dir(&m.version);
        if dest.exists() {
            if verify_home(&dest).is_ok() {
                return Ok(Installed::Already(m.version));
            }
            // Damaged (a disk error, an antivirus): replaced by the copy just checked.
            tracing::warn!(dir = %dest.display(), "an installed version is damaged: replacing it");
            remove_tree(&dest)?;
        }
        std::fs::rename(&home, &dest).with_context(|| format!("moving the new version into {}", dest.display()))?;
        Ok(Installed::New(m.version))
    })();
    let _ = remove_tree(&incoming);
    // #356: the supervisor's CAP_NET_RAW, as a file capability, on a new version and on one installed
    // already (a version an installer from before #356 put there gets it here). Last: a write to the
    // file, or a chown, clears it. Not a file byte, so `verify_home` reads the same.
    if let Ok(installed) = &result {
        crate::arp::grant_file_capability(&root.exe_of(installed.version()));
    }
    result
}

/// Remove a directory tree, clearing read-only attributes on Windows (the MSI's files carry none,
/// a zip's may).
pub fn remove_tree(dir: &Path) -> Result<()> {
    match std::fs::remove_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(first) => {
            #[cfg(windows)]
            {
                let _ = first;
                fn writable(dir: &Path) {
                    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                        let p = e.path();
                        if let Ok(meta) = std::fs::symlink_metadata(&p) {
                            let mut perm = meta.permissions();
                            #[allow(clippy::permissions_set_readonly_false)]
                            perm.set_readonly(false);
                            let _ = std::fs::set_permissions(&p, perm);
                            if meta.is_dir() {
                                writable(&p);
                            }
                        }
                    }
                }
                writable(dir);
                std::fs::remove_dir_all(dir).with_context(|| format!("removing {}", dir.display()))
            }
            #[cfg(not(windows))]
            {
                Err(first).with_context(|| format!("removing {}", dir.display()))
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// The update state

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct UpdateState {
    /// What the service is pointed at.
    pub current: String,
    /// The newest version that ran cleanly through its confirmation: what a failed update goes back
    /// to, and what the helper runs.
    pub last_known_good: String,
    /// The known good version before it: the second of the two versions FR-20.20 keeps.
    pub previous: String,
    /// A switch not yet confirmed. Written BEFORE the pointer moves (FR-20.20: the attempt is
    /// marked before it is made), so a power cut mid-switch still knows where to go back to.
    pub attempting: Option<Attempt>,
    /// Versions that failed their confirmation, newest last: never switched to again.
    pub failed: Vec<Failure>,
    /// B46 (FR-20.123): since when the last known good version is confirmed, the days it has run on
    /// since, and whether it is settled. Written in the same save that makes a version the last
    /// known good one. ⚠ None (a state a helper from before B46 wrote) is settled, as every confirmed
    /// version was before B46: B46 protects a switch once a B46 version is the known good one, whose
    /// helper writes it ([`UpdateState::way_back`]).
    pub confirmation: Option<Confirmation>,
    /// B47 (FR-20.126): a way back a person asked, by a restart, after the confirmation: written
    /// BEFORE it is made, and standing until the watch of the version gone back to has passed or the
    /// return to the version left is made (the design's rows 21 and 65). While it stands the version
    /// left stays on disk ([`UpdateState::keep`]), the helper that runs is the version left's (it
    /// stays `last_known_good`), no newer version is switched to ([`plan`]), and the supervisor wakes
    /// the helper whenever none runs (`updates.rs#mark_wake_due`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub going_back: Option<GoingBack>,
    /// B47: the last return to the version left, after the version a person went back to failed the
    /// watch's numbers: the way back failed, and the status says so loudly.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub returned: Option<Returned>,
    /// B47 (row 91): the names of the asks for a way back that the helper has taken, kept after the
    /// mark has ended, the newest last ([`ASKS_KEPT`] of them): a copy is acknowledged, never acted on.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub asks_taken: Vec<String>,
    /// B47 (row 91): how many ways back this state has recorded, the helper's own and a person's: a
    /// settle asked before a way back names fewer, and is refused after it (B48).
    #[serde(skip_serializing_if = "is_zero")]
    pub ways_back: u32,
    /// FR-20.153: whether the last way back counted in `ways_back` was the server's own, after a failed watch, or a person's: lgrai.app's
    /// alarm is for a person's alone. None: none yet, or the last one was counted by a helper from before this, which drops the word.
    /// ⚠ Written wherever `ways_back` is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_back_own: Option<bool>,
    /// B47 mend 6: what a stop or restart of the helper's own left that it could not make right at
    /// once, until it is (`helper.rs#ensure_serving`): a start refused, the service's pointer not moved
    /// to `current`. Said by `update status`; the supervisor's wake waits for the pointing's next try.
    /// None once `current` runs and the service names it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub serving: Option<ServingFault>,
    /// FR-20.137: how the version being prepared is switched to. None under every supervisor that does
    /// not know the restart that follows a handover (`updates.rs#RESTART_THAT_FOLLOWS`): a restart then.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preparing: Option<Preparing>,
    /// FR-20.140: versions that served, or may have, before a handover to them was gone back from through no fault of theirs.
    /// The version before has sold since, so their steps are applied again at the next start that knows them, their own too
    /// (`migration_hold.rs#decide_after`). Each until the service names it, all until a version is confirmed.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub served_and_left: Vec<String>,
    /// FR-20.140 (row 56): until the next way back is marked, or a version confirmed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub back_not_made: Option<BackNotMade>,
    /// FR-20.152: the last ask for a way back from the server's page or the cloud that was taken, and what came of it: the
    /// page says it. Kept after its mark has ended, as the names in `asks_taken` are.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_ask: Option<AskAnswered>,
}

/// FR-20.137: the kind of switch the helper chose for a version, once its bundle was unpacked. It stands
/// until that version is switched to, or another one is prepared.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Preparing {
    pub version: String,
    /// By a handover, or else by a restart. ⚠ No list of words: one that an older helper did not know would
    /// make the whole state unreadable to it.
    pub handover: bool,
    /// Why by a restart, or what the last try of the handover came to.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub why: String,
    /// How many tries by a handover failed.
    #[serde(skip_serializing_if = "is_zero")]
    pub tries: u32,
    /// FR-20.138: what held the last try, and since when it runs.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub held: Vec<Held>,
    /// FR-20.140 (row 60): when the last try that something held was called off, and the update window it was in, by the
    /// day that began on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub held_at: Option<i64>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub held_in: String,
    /// What began by then held a whole window: this window's drains do not count it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub passes: Option<i64>,
    /// How many times it exited or fell silent once told to serve.
    #[serde(skip_serializing_if = "is_zero")]
    pub failed_to_serve: u32,
    /// The handover is made and the service names the version: it stands beside the attempt's mark until its end.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub switched: bool,
}

/// What was at work when a handover was called off, as the API names it (`GET /work`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Held {
    pub what: String,
    pub name: String,
    /// Unix seconds; None where the API gives it no time.
    pub since: Option<i64>,
}

/// How the helper says that a handover was not made (`helper/by_handover.rs`), and what follows is why.
pub const NOT_HANDED_OVER: &str = "was not handed over to: ";

/// FR-20.150: the API's names (`GET /work`) of what it counts as a backup at work (`backups-in-work.ts`): the night's, one that a
/// person asked for, an upload, a restore, and `lgr-server backup now`.
/// ⚠ These and no other: a try that one of them held is made again at the first look after it, which only the gate can find. Work
/// that the gate does not know would be tried at each look. `unit/backups-an-update-waits-for.test.ts` holds the two together.
pub const BACKUPS: [(&str, &str); 7] = [
    ("run", "backup"),
    ("task", "backup-create"),
    ("request", "POST /api/org/:id/backup/run"),
    ("request", "POST /api/org/:id/backup/upload"),
    ("request", "POST /api/org/:id/backup/restore/inspect"),
    ("request", "POST /api/org/:id/backup/restore/apply"),
    ("control", "/backup"),
];

/// #1883: how the API says that a backup failed because its folder did not answer (`backup-folder.ts`), the folder behind it. The unit
/// test above holds the two together.
pub const FOLDER_SILENT: &str = "the backup folder does not answer: ";

/// Whether work of this name is one of [`BACKUPS`].
pub fn is_a_backup(what: &str, name: &str) -> bool {
    BACKUPS.contains(&(what, name))
}

impl Preparing {
    /// FR-20.150: whether a backup held the last try, and since when it runs.
    pub fn held_by_a_backup(&self) -> Option<Option<i64>> {
        self.held.iter().find(|h| is_a_backup(&h.what, &h.name)).map(|h| h.since)
    }

    /// FR-20.140 (row 60): a try in the update window of `day` begins. What was still at work at the last call-off of a
    /// window before is not waited for any more, in every try of this one.
    pub fn in_window(mut self, day: Option<&str>) -> Self {
        if day.is_some_and(|day| !self.held_in.is_empty() && self.held_in != day) {
            (self.passes, self.held_at, self.held_in) = (self.held_at, None, String::new());
        }
        self
    }
}

impl UpdateState {
    /// FR-20.137: what was chosen for `version`, if anything was.
    pub fn prepared(&self, version: &str) -> Option<&Preparing> {
        self.preparing.as_ref().filter(|p| p.version == version)
    }

    /// FR-20.138: an attempt by a handover is marked, and its pointer is not known to be moved.
    pub fn handover_unsettled(&self) -> bool {
        self.attempting.as_ref().and_then(|a| self.prepared(&a.version)).is_some_and(|p| p.handover && !p.switched)
    }

    /// FR-20.140 (row 56): the attempt at a version handed over to, which the service names and which is watched.
    pub fn watched_after_a_handover(&self) -> Option<&Attempt> {
        self.attempting.as_ref().filter(|a| self.going_back.is_none() && self.prepared(&a.version).is_some_and(|p| p.handover && p.switched))
    }

    /// FR-20.140 (row 56): a person's way back from a version handed over to and not confirmed, marked before it is made
    /// ([`GoingBack::over`]). ⚠ The supervisor hands back only to a version the state names with nothing attempted, and the
    /// version left is on the failed list by then: the version before lists the steps it may misread by it.
    ///
    /// By a restart nothing of the handover stays: the attempt a return puts back is one by a restart.
    pub fn back_from_attempt_marked(&self, mark: GoingBack) -> UpdateState {
        let mut s = self.going_back_marked(mark);
        s.attempting = None;
        s.back_not_made = None;
        if let Some(m) = s.going_back.as_ref().filter(|m| m.by_restart) {
            s.preparing = s.preparing.filter(|p| p.version != m.left);
            s.serving = s.serving.and_then(ServingFault::decided_again);
        }
        s
    }

    /// It is made: the version before serves, and is the known good one, as it was all along.
    pub fn back_by_handover_made(&self, mark: &GoingBack) -> UpdateState {
        let mut s = self.clone();
        s.going_back = None;
        s.preparing = s.preparing.filter(|p| p.version != mark.left);
        s
    }

    /// It is not: the version left serves on, attempted and watched as before the ask, and off the failed list. `served`: the
    /// version before did meanwhile, or may have, and wrote in its own shape: the marked steps of the version left are applied again.
    pub fn back_by_handover_not_made(&self, mark: &GoingBack, not: BackNotMade, served: bool) -> UpdateState {
        let mut s = self.clone();
        if served && !s.served_and_left.contains(&mark.left) {
            s.served_and_left.push(mark.left.clone());
        }
        s.going_back = None;
        s.current = mark.left.clone();
        s.attempting = mark.over.clone();
        s.failed.retain(|f| f.version != mark.left);
        s.ways_back = s.ways_back.saturating_sub(1);
        s.last_back_own = None;
        s.back_not_made = Some(BackNotMade { asked_at: mark.at, to: mark.to.clone(), ..not });
        s.ask_ended_as(mark, ASK_NOT_MADE);
        s
    }

    /// FR-20.140: nothing is attempted, and the state names another version than the one whose API serves: it went back
    /// from that one, and the version it names is handed over to in reverse.
    pub fn went_back_from(&self, serving: &str) -> bool {
        self.attempting.is_none() && !self.current.is_empty() && !serving.is_empty() && self.current != serving
    }
}

/// B47 mend 6 ([`UpdateState::serving`]): what is wrong with what the service runs, after a stop or
/// restart of the helper's own.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct ServingFault {
    /// What ran at the last look when it was not `current`: another version; empty when nothing ran.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub runs: String,
    /// The starts or restarts of the service refused in a row (`systemctl`, the SCM).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refused: Option<Tries>,
    /// The pointings of the service at `current` that failed in a row. ⚠ While it stands the service
    /// is never restarted (it would start the version it still names again), and the pointing is tried
    /// again only once [`Tries::next_at`] has passed, with no stop.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pointing: Option<Tries>,
    /// B47 mend 7 (F3): the pointings that moved the service's pointer to `current` and failed after
    /// it (on Windows the firewall rule beside the service, #590): the service names `current`, so
    /// nothing is held for it; the rest is tried again once [`Tries::next_at`] has passed, with no
    /// stop and no restart. Never a [`ServingFault::pointing`], which means the pointer names another.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rest: Option<Tries>,
    /// B47 mend 7 (F2): the restarts OWED to `current`: a later look found another version still
    /// running with the service already pointed at `current` (a restart accepted and then lost,
    /// #1062). Each is made again, through `helper.rs#ensure_serving`, once [`Tries::next_at`] has
    /// passed (a minute, doubled, 16 minutes at most); `error` says what ran. Ends once `current` runs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restarted: Option<Tries>,
}

/// B47 mend 6: tries that failed in a row: how many, the last one's error and time, and, while
/// nothing runs, the end of the run that tries again (its unit's limit on Linux; None: none known).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Tries {
    pub times: u32,
    pub error: String,
    /// Unix seconds: the last.
    pub at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub until: Option<i64>,
}

impl Tries {
    /// One more after `before`, failed now with `error`.
    pub fn again(before: Option<&Tries>, error: &str, now: i64) -> Tries {
        Tries { times: before.map_or(0, |t| t.times).saturating_add(1), error: error.to_string(), at: now, until: None }
    }

    /// When the next try is due: a minute after the first, doubled each time, 16 minutes at most
    /// ([`return_restart_wait`]).
    pub fn next_at(&self) -> i64 {
        self.at.saturating_add(return_restart_wait(self.times.saturating_sub(1)))
    }
}

/// B47 mend 6: a unix second as `update status` writes it.
fn rfc3339(t: i64) -> String {
    time::OffsetDateTime::from_unix_timestamp(t).ok().and_then(|t| t.format(&time::format_description::well_known::Rfc3339).ok()).unwrap_or_default()
}

impl ServingFault {
    /// Whether there is anything to say: a refusal or a pointing that failed (what runs alone is not
    /// kept).
    pub fn stands(&self) -> bool {
        self.refused.is_some() || self.pointing.is_some() || self.rest.is_some() || self.restarted.is_some()
    }

    /// B47 mend 7 (F3): what is kept once another version is decided to run (a mark of a way back, a
    /// switch by hand, a package's switch, a switch not made): only a start refused while nothing
    /// runs, which the helper still owes. A pointing, its rest and a restart owed were the old
    /// `current`'s. None when nothing is left.
    pub fn decided_again(self) -> Option<ServingFault> {
        Some(ServingFault { refused: self.refused.filter(|_| self.runs.is_empty()), ..ServingFault::default() }).filter(ServingFault::stands)
    }

    /// B47 mend 6: the lines `update status` prints, loudly and truthfully: what runs, and what the
    /// helper does about it. `current` is the version the state names; `by_hand` how a person starts
    /// the service on this platform.
    #[cfg(test)]
    pub fn said(&self, current: &str, by_hand: &str) -> Vec<String> {
        self.said_at(current, None, by_hand)
    }

    /// [`ServingFault::said`], knowing what the service's pointer names (`pointer`, None: not known).
    /// B47 mend 7 (F3): never "POINTING FAILED … not `current`" while the pointer names `current`:
    /// such a record is stale (`reconcile` drops it at its next run).
    pub fn said_at(&self, current: &str, pointer: Option<&str>, by_hand: &str) -> Vec<String> {
        let mut lines = vec![];
        if let Some(p) = self.pointing.as_ref().filter(|_| pointer != Some(current)) {
            let runs = if self.runs.is_empty() { "nothing (see below)".to_string() } else { self.runs.clone() };
            lines.push(format!(
                "POINTING FAILED {} time(s): {}; the server keeps running {runs}, not {current}. The update helper tries again at {}, with no stop, and restarts the service only once it names {current}",
                p.times,
                p.error,
                rfc3339(p.next_at())
            ));
        }
        if let Some(r) = &self.refused {
            if self.runs.is_empty() {
                let until = match r.until {
                    Some(t) => format!(", until {} (the end of its run), and after that only at the next start of the service: a restart of the machine, or a person's {by_hand}", rfc3339(t)),
                    None => String::new(),
                };
                lines.push(format!(
                    "THE SERVICE DOES NOT RUN: its start was refused {} time(s) ({}). The update helper starts it again, 16 minutes apart at most{until}. To start it by hand: {by_hand}",
                    r.times, r.error
                ));
            } else {
                lines.push(format!(
                    "RESTART REFUSED {} time(s) ({}): the server still runs {}, not {current}; the update helper restarts it again, 16 minutes apart at most",
                    r.times, r.error, self.runs
                ));
            }
        }
        if let Some(r) = &self.rest {
            lines.push(format!(
                "POINTING NOT FINISHED {} time(s): {}; the service is pointed at {current}, and the rest of its pointing (on Windows the firewall rule that lets the tills on the LAN reach it) is tried again at {}, with no stop and no restart",
                r.times,
                r.error,
                rfc3339(r.next_at())
            ));
        }
        if let Some(r) = self.restarted.as_ref().filter(|_| self.refused.is_none()) {
            lines.push(format!(
                "RESTART LOST {} time(s): {}, though the service is pointed at {current}; the update helper restarts it again at {}, 16 minutes apart at most",
                r.times,
                r.error,
                rfc3339(r.next_at())
            ));
        }
        lines
    }
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// B47: how many names of asks taken the state keeps.
pub const ASKS_KEPT: usize = 20;

/// FR-20.152: what the helper did with an ask ([`UpdateState::last_ask`]).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct AskAnswered {
    pub ask: String,
    /// Unix seconds. Of an ask that was marked, the mark's own ([`GoingBack::at`]), by which [`BackNotMade::asked_at`] is its.
    pub at: i64,
    /// [`ASK_MARKED`], what came of that mark ([`ASK_NOT_MADE`], [`ASK_RETURNED`]), or why nothing was marked ([`NotGoneBack::code`]).
    pub code: String,
    /// The refusal in full, for whoever reads the update state; the page has its own words for the code.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub said: String,
}

/// A copy of an ask taken before ([`UpdateState::ask_verdict`]).
pub const ASK_TAKEN: &str = "taken";

/// The ask was marked, and the way back is made.
pub const ASK_MARKED: &str = "marked";

/// FR-20.153: the ask was a settle, and the version is settled by it.
pub const ASK_SETTLED: &str = "settled_now";

/// It was marked, and its handover was not made.
pub const ASK_NOT_MADE: &str = "not_made";

/// It was marked and made, and the server returned by itself.
pub const ASK_RETURNED: &str = "returned";

/// Why a person's way back is not made, at whichever door it was asked: the code the server's page has words for, and the
/// sentence the command says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotGoneBack {
    pub code: &'static str,
    pub said: String,
}

impl NotGoneBack {
    pub fn new(code: &'static str, said: impl Into<String>) -> Self {
        Self { code, said: said.into() }
    }
}

impl std::fmt::Display for NotGoneBack {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.said)
    }
}

impl std::error::Error for NotGoneBack {}

/// B47 (FR-20.126): a way back a person asked ([`UpdateState::going_back`]).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct GoingBack {
    /// The version left: confirmed, kept on disk, and the one whose helper runs while the mark stands.
    pub left: String,
    /// The version gone back to.
    pub to: String,
    /// Unix seconds: when it was marked.
    pub at: i64,
    /// Who asked: `person:<OS user>` at the server.
    pub by: String,
    /// Why, in the person's words.
    pub reason: String,
    /// The ask from the shop's page or the cloud it answers, by its name (B48); none at the server.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ask: Option<String>,
    /// FR-20.140 (row 56): asked inside the watch of a handover, so it is made by the handover in reverse: the attempt it
    /// leaves, put back when it cannot be made so ([`UpdateState::back_not_made`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub over: Option<Attempt>,
    /// And that person said yes to a restart after it: made and watched as any other person's way back, and returned from once
    /// (row 65).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub by_restart: bool,
}

impl GoingBack {
    /// Made by the handover in reverse, with nothing stopped.
    pub fn by_handover(&self) -> bool {
        self.over.is_some() && !self.by_restart
    }
}

/// FR-20.140 (row 56): a person's way back by a handover that was not made. The version it was to leave serves on.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct BackNotMade {
    /// The mark's own time ([`GoingBack::at`]): which ask it answers.
    pub asked_at: i64,
    pub to: String,
    pub why: String,
    /// What was still at work at the last try.
    pub held: Vec<Held>,
    /// The version before stood beside it at the last try, proven, and never failed the word to serve.
    pub proven: bool,
}

/// B47 (FR-20.126): the return to the version left ([`UpdateState::returned`]).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Returned {
    /// The version returned to: the one the person left.
    pub version: String,
    /// The version gone back to, which did not run.
    pub from: String,
    /// Unix seconds.
    pub at: i64,
    /// What the watch of the version gone back to saw.
    pub reason: String,
    /// The steps `version` had applied are applied again at the first start after the return
    /// (`migration_hold::decide` names it), until the helper's watch of that start has CONFIRMED it
    /// (B47 mend 3, F-A: never a watch that failed, or a start that never came), or the supervisor has
    /// recorded that start's API serving with them applied (`migration_hold::AgainDone`).
    pub steps_again: bool,
    /// FR-20.140 (rows 65 and 69): `version` was not confirmed when the person left it, and is not since. Its start's clean run
    /// confirms it; when it fails too, the server stays on it ([`UpdateState::return_unconfirmed`]).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unconfirmed: bool,
    /// B47 mend 3 (F-F, row 73): the return's own start, as its watch judged it. None while it is not
    /// judged: the return is still being made ([`UpdateState::return_pending`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verdict: Option<ReturnVerdict>,
    /// B47 mend 3 (F-A): the restarts later runs of the helper made for the return, the version
    /// returned to not running (its restart refused while systemd's bus was away, #1062, or lost),
    /// each [`return_restart_wait`] after the last. B47 mend 4 (finding 3): never a cap: a restart
    /// refused or lost says nothing of the version returned to, and is tried again, 16 minutes apart
    /// at most, for as long as it takes; only that version's own start failing its watch judges it.
    #[serde(skip_serializing_if = "is_zero")]
    pub restarts: u32,
    /// Unix seconds: when the return's last restart was asked, its own or a later run's.
    pub restarted_at: i64,
    /// B47 mend 4 (finding 3): what the last look of a run saw while the return is not judged: what
    /// runs instead of the version returned to, and whether the restart for it was refused. Empty
    /// until a run has looked. Said by [`Returned::said`], so the status says truthfully what runs.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub seen: String,
    /// B47 mend 4 (finding 2): when the record ended, and why: a later version confirmed, or, after
    /// a failed verdict, the version returned to seen serving (a person restarted it). Kept as
    /// history; the status, the alarm and the wake read only a record that has not ended
    /// ([`UpdateState::return_live`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended: Option<ReturnEnded>,
    /// B47 mend 5 (F3): while nothing runs and the run that waits to restart it has an end (the
    /// helper's unit on Linux, `TimeoutStartSec`), that end in unix seconds: no supervisor wakes a
    /// later run, so after it the restart comes only at the next start of the service. None while
    /// another version runs (its supervisor wakes the helper), or where the run has no end (Windows).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retried_until: Option<i64>,
}

/// B47 mend 5 (F1): one run of the supervisor, as the helper tells it from another: its process,
/// and its start in unix seconds by its own account (`uptimeSecs` taken from the time it answered),
/// None when it gave no answer and only the service manager named its process.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct SupervisorRun {
    pub pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started: Option<i64>,
    /// FR-20.156: when that process began, in the system's own count (`birth.rs`). None: it cannot be read, or a helper from before it wrote
    /// this, or wrote the state again. ⚠ Never put into `started`: a supervisor that starts anew in its own process (Linux) is a later run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub born: Option<u64>,
}

/// B47 mend 5 (F1): how far apart two accounts of one supervisor's start may be (whole seconds, and
/// the moment between its start and its wake's first look). Its process is what tells two runs apart;
/// the start keeps a process id used again (another boot, a wrap) from passing for the one judged.
pub const SAME_RUN_SECS: i64 = 120;

impl SupervisorRun {
    /// Whether `other` is this same run of the supervisor.
    pub fn is(&self, other: &SupervisorRun) -> bool {
        let process = |r: &SupervisorRun| crate::birth::Process { pid: r.pid, born: r.born };
        process(self).is(&process(other)) && self.started.zip(other.started).is_none_or(|(a, b)| (a - b).abs() <= SAME_RUN_SECS)
    }
}

/// B47 mend 4 (finding 2): how a return's record ended ([`Returned::ended`]).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct ReturnEnded {
    /// Unix seconds.
    pub at: i64,
    pub why: String,
}

/// B47 mend 3 (F-F): how the start of the version returned to was judged ([`Returned::verdict`]).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct ReturnVerdict {
    /// It ran through its watch: it runs again, with the fault it was left for.
    pub ran: bool,
    /// Unix seconds.
    pub at: i64,
    /// Why not, when it did not run.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reason: String,
    /// B47 mend 5 (F1): the run of the supervisor that ran the version when it was judged not to run
    /// (its API exited, or did not serve, under it); None when none ran. That supervisor runs on (its
    /// API restarted with no end, `Restart=always`), and only a start AFTER it is woken for and watched
    /// ([`Returned::started_after_verdict`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub judged: Option<SupervisorRun>,
}

/// B47 mend 3 (F-A): how long after the return's last restart the next is made, `made` restarts in:
/// a minute, doubled each time, 16 minutes at most. B47 mend 4 (finding 3): and then every 16
/// minutes, with no end, while the restart is refused or another version answers.
pub fn return_restart_wait(made: u32) -> i64 {
    60 << made.min(4)
}

impl Returned {
    /// B47 mend 3 (F-A): when the next restart for the return is due, while another version answers.
    /// B47 mend 4 (finding 3): always one; a service that runs nothing is restarted at once
    /// (`helper.rs#return_watch`).
    pub fn next_restart_at(&self) -> i64 {
        self.restarted_at.saturating_add(return_restart_wait(self.restarts))
    }

    /// B47 mend 3 (F-F, row 73): the return failed too: no version serves, and a person must act.
    /// B47 mend 4 (finding 2): not once the record has ended.
    pub fn person_needed(&self) -> bool {
        self.ended.is_none() && self.verdict.as_ref().is_some_and(|v| !v.ran)
    }

    /// B47 mend 5 (F1): whether `run`, a supervisor that runs the version now, was started after the
    /// failed verdict: never the run judged ([`ReturnVerdict::judged`]); any run when none ran then.
    pub fn started_after_verdict(&self, run: &SupervisorRun) -> bool {
        self.person_needed() && !self.verdict.as_ref().and_then(|v| v.judged.as_ref()).is_some_and(|j| j.is(run))
    }

    /// B47 mend 3 (F-F): the return in words, as `update status` and the API's status say it: being
    /// made, made, or failed too. B47 mend 4 (finding 3): while it is being made, what a run saw
    /// running instead, once one has looked. B47 mend 5 (F3): while nothing runs and the run that
    /// restarts it has an end, until when, and what comes after.
    pub fn said(&self) -> String {
        match &self.verdict {
            None if !self.seen.is_empty() && self.retried_until.is_some() => format!(
                "{} did not run ({}): the server is returning to {} by itself, and does not run it yet: {}; the update helper restarts the service for it, every 16 minutes at most, until {} (the end of its run), and after that only at the next start of the service: a restart of the machine, or a person's `sudo systemctl start lgr-server` ({} restart(s) so far)",
                self.from,
                self.reason,
                self.version,
                self.seen,
                self.retried_until.and_then(|t| time::OffsetDateTime::from_unix_timestamp(t).ok()).and_then(|t| t.format(&time::format_description::well_known::Rfc3339).ok()).unwrap_or_default(),
                self.restarts
            ),
            None if !self.seen.is_empty() => format!(
                "{} did not run ({}): the server is returning to {} by itself, and does not run it yet: {}; the service is restarted for it again, every 16 minutes at most ({} restart(s) so far)",
                self.from, self.reason, self.version, self.seen, self.restarts
            ),
            None => format!("{} did not run ({}): the server is returning to {} by itself, and watches its start", self.from, self.reason, self.version),
            Some(v) if v.ran => format!("{} did not run ({}): the server returned to {}, and runs it with the fault it was left for", self.from, self.reason, self.version),
            // It may serve between its exits, so never "no version serves".
            Some(v) if self.unconfirmed => format!(
                "{from} did not run ({}), and {version}, returned to, failed its watch too ({}): the server stays on {version}, which may serve between its faults, and goes to neither by itself; both stay on disk. A person decides, at the machine: mend what stops it and restart the service ({RESTART_BY_HAND}), and {version} is confirmed when that start runs clean; or install a newer version (`lgr-server update apply`)",
                self.reason,
                v.reason,
                from = self.from,
                version = self.version,
            ),
            Some(v) => format!(
                "{} did not run ({}), and {}, returned to, did not run either ({}): no version serves, and a person must act at the machine",
                self.from, self.reason, self.version, v.reason
            ),
        }
    }
}

/// How a person restarts the service by hand, on this platform.
pub const RESTART_BY_HAND: &str = if cfg!(windows) { "`Restart-Service LGRServer` in an administrator's PowerShell" } else { "`sudo systemctl restart lgr-server`" };

/// B47 mend 4 (finding 4): why `update settle` and `update back` refuse while a return is not judged.
struct ReturnPending<'a>(&'a Returned);

impl std::fmt::Display for ReturnPending<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let r = self.0;
        write!(
            f,
            "the way back to {} failed, and the server is returning to {} by itself: its start is not yet judged, and nothing is settled or gone back from until it is (`lgr-server update status` says how it stands)",
            r.from, r.version
        )
    }
}

/// B46 (FR-20.123): the way back from a confirmed version stays open for [`SETTLE_DAYS`] days on
/// which it ran, or until a person settles it (`lgr-server update settle`), and never before its
/// confirmation. While it is open the contract steps stay held (`migration_hold.rs`), the database's
/// compatibility version is not raised (`fcv.rs`), a unique index that waits is not built
/// (`packages/db/src/indexes/verify.ts`), and no newer version is switched to ([`plan`]).
pub const SETTLE_DAYS: usize = 7;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Confirmation {
    /// The version it speaks for: only the last known good one's is read.
    pub version: String,
    /// Unix seconds: when it was confirmed.
    pub at: i64,
    /// The dates it ran on (`YYYY-MM-DD`, the machine's own clock and zone), each once: a clock that
    /// jumps, forwards or backwards, adds the one date it jumped to, one day at most.
    pub days: Vec<String>,
    /// Unix seconds: when it was settled. None while the way back is open.
    pub settled_at: Option<i64>,
    /// `days` (the last day counted), `person:<user>` (`update settle`, with the OS user who asked) or
    /// `install` (a first install, which has nothing to go back to).
    pub settled_by: Option<String>,
    /// B46-W3: settled by `update settle` from a missing state: no watch confirmed this version, and
    /// nothing proves it but the clean minutes its API had served when a person settled it. Written
    /// only when true.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unproven: bool,
}

/// B46: where a version stands after its confirmation ([`UpdateState::way_back`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WayBack {
    /// It is not the confirmed version: watched, or not the one the state names (why).
    NotConfirmed(String),
    /// Confirmed, and the way back to the version before is still open: these days are counted.
    Open { days: Vec<String> },
    /// Confirmed and settled: the version before can no longer be gone back to.
    Settled,
}

/// What counting a day did ([`UpdateState::count_day`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Counted {
    /// Nothing to count: the version is not confirmed, or it is settled already.
    Nothing,
    /// The date was counted before: a day is counted once.
    Already(usize),
    /// A new day: this many are counted now.
    Day(usize),
    /// The last day counted: the version is settled now.
    Settled,
}

/// What `update settle` did ([`UpdateState::settle`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Settle {
    /// Settled now.
    Now,
    /// It was settled already (by its days, a person, or before B46).
    Already,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
    pub version: String,
    /// What it goes back to.
    pub from: String,
    /// Unix seconds.
    pub at: i64,
    /// `package`, `helper` or `operator` (`update apply`).
    pub by: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    pub version: String,
    pub at: i64,
    pub reason: String,
}

pub fn now_secs() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// B46 (FR-20.123): no `state.json` on a root that has versions on disk. Not read as a state with
/// nothing installed: that would tell the API `try` (its contract steps would run while a way back
/// may be open) and let a newer version in as a first install. It is held as a state that cannot be
/// read is, until a person's `lgr-server update settle` writes one for the version that serves, which it
/// does only once that version's API has served the watch's clean minutes and no helper run, watch
/// or install is in progress (`helper::settle_missing`), and marks `unproven`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateMissing {
    pub file: PathBuf,
    /// The versions on disk, newest first.
    pub on_disk: Vec<String>,
}

impl std::fmt::Display for StateMissing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} is missing while {} is on disk: held as a state that cannot be read (contract steps held, no update). `lgr-server update settle` writes it for the version that serves, once its API has served the watch's clean minutes (5 unless tuned) and no update runs; that version is then settled with no proven confirmation",
            self.file.display(),
            self.on_disk.join(", ")
        )
    }
}

impl std::error::Error for StateMissing {}

/// B46: the status's short word for a missing state (what global keeps of a reason: 160 characters).
pub const STATE_MISSING_REASON: &str = "update state missing: contract steps held, no update; `lgr-server update settle` writes it once the version that serves ran 5 clean minutes and no update runs";

impl UpdateState {
    /// The state, or an error when it cannot be read. ⚠ B46: a missing file is a state with nothing
    /// installed only where no version is on disk; on a root that has one it is [`StateMissing`].
    pub fn load(root: &Root) -> Result<Self> {
        Self::load_beside(root, None)
    }

    /// [`UpdateState::load`] for a package's install, right after it unpacked `unpacked` new: that
    /// version alone on disk is a first install, not a lost state.
    pub fn load_for_install(root: &Root, unpacked: Option<&str>) -> Result<Self> {
        Self::load_beside(root, unpacked)
    }

    fn load_beside(root: &Root, unpacked: Option<&str>) -> Result<Self> {
        match std::fs::read_to_string(root.state_file()) {
            Ok(t) => serde_json::from_str(&t).with_context(|| format!("{} is damaged", root.state_file().display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let on_disk: Vec<String> = root.installed().into_iter().filter(|v| Some(v.as_str()) != unpacked).collect();
                if on_disk.is_empty() {
                    Ok(Self::default())
                } else {
                    Err(anyhow::Error::new(StateMissing { file: root.state_file(), on_disk }))
                }
            }
            Err(e) => Err(e).with_context(|| format!("reading {}", root.state_file().display())),
        }
    }

    /// B46: whether `e` is a [`StateMissing`].
    pub fn is_missing(e: &anyhow::Error) -> bool {
        e.downcast_ref::<StateMissing>().is_some()
    }

    /// Written beside the file, flushed and renamed over it: a crash or a power cut leaves the old
    /// state or the new one (`config::write_durable`), never a renamed file the next start finds
    /// "damaged" in the middle of a switch.
    pub fn save(&self, root: &Root) -> Result<()> {
        readable_dir(&root.update())?;
        crate::config::write_durable(&root.state_file(), (serde_json::to_string_pretty(self)? + "\n").as_bytes(), 0o644)
    }

    pub fn has_failed(&self, v: &str) -> bool {
        self.failed.iter().any(|f| f.version == v)
    }

    pub fn record_failure(&mut self, v: &str, reason: &str) {
        self.failed.retain(|f| f.version != v);
        self.failed.push(Failure { version: v.to_string(), at: now_secs(), reason: reason.to_string() });
        let excess = self.failed.len().saturating_sub(FAILED_KEPT);
        self.failed.drain(..excess);
    }

    /// B46: where `version` stands after its confirmation. A record for another version (a state
    /// someone wrote by hand) is an open way back whose days start again: never settled by default.
    pub fn way_back(&self, version: &str) -> WayBack {
        if let Some(a) = self.attempting.as_ref().filter(|a| a.version == version) {
            return WayBack::NotConfirmed(format!("{} is not confirmed yet: the watch of the update confirms it after five clean minutes", a.version));
        }
        if let Some(r) = self.return_unconfirmed().filter(|r| r.version == version) {
            return WayBack::NotConfirmed(format!("{version} is not confirmed: the server returned to it because {} did not run, and nothing goes back there (`lgr-server update status` says how it stands)", r.from));
        }
        if version.is_empty() || self.last_known_good != version {
            return WayBack::NotConfirmed(format!("the update state does not name {version} as the version known good"));
        }
        match &self.confirmation {
            None => WayBack::Settled,
            Some(c) if c.version == version && c.settled_at.is_some() => WayBack::Settled,
            Some(c) if c.version == version => WayBack::Open { days: c.days.clone() },
            Some(_) => WayBack::Open { days: vec![] },
        }
    }

    /// B46: why no newer version is switched to now, while the way back from the last known good
    /// version is open; None once it is settled.
    pub fn way_back_open(&self) -> Option<String> {
        let WayBack::Open { days } = self.way_back(&self.last_known_good) else { return None };
        let to = if self.previous.is_empty() { "the version before".to_string() } else { self.previous.clone() };
        Some(format!(
            "the way back from {} to {to} stays open for {} more day(s) on which it runs ({} of {SETTLE_DAYS} counted): `lgr-server update settle` ends it sooner",
            self.last_known_good,
            SETTLE_DAYS.saturating_sub(days.len()),
            days.len()
        ))
    }

    /// B46: count `today` as a day `version` ran on, once a date, and settle it on the last
    /// ([`SETTLE_DAYS`]). Only for the confirmed version whose way back is open.
    pub fn count_day(&mut self, version: &str, today: time::Date, now: i64) -> Counted {
        if !matches!(self.way_back(version), WayBack::Open { .. }) {
            return Counted::Nothing;
        }
        let c = self.confirmation.get_or_insert_with(Confirmation::default);
        if c.version != version {
            *c = Confirmation { version: version.to_string(), at: now, ..Default::default() };
        }
        let day = today.to_string();
        if c.days.contains(&day) {
            return Counted::Already(c.days.len());
        }
        c.days.push(day);
        if c.days.len() >= SETTLE_DAYS {
            c.settled_at = Some(now);
            c.settled_by = Some("days".into());
            return Counted::Settled;
        }
        Counted::Day(c.days.len())
    }

    /// B46: `lgr-server update settle`: the version that runs settled now, on the word of `by`
    /// (`person:<user>`). Refused, with the reason, while it is not confirmed: it may still be gone
    /// back from by itself, and once settled its contract steps run, after which the version before
    /// could not read the data (the design's row 66).
    pub fn settle(&mut self, now: i64, by: &str) -> std::result::Result<Settle, String> {
        let version = self.current.clone();
        if version.is_empty() {
            return Err("no version is installed here: there is nothing to settle".into());
        }
        if let Some(a) = &self.attempting {
            return Err(format!("{} is not confirmed yet, and is not settled: the watch of the update confirms it after five clean minutes of running, and it may be settled after that", a.version));
        }
        // B47: the person who went back still decides; nothing is settled while that way back is watched.
        if let Some(m) = &self.going_back {
            return Err(format!("a way back from {} to {} is watched: nothing is settled until it ends (`lgr-server update status` says how it stands)", m.left, m.to));
        }
        // B47 mend 4 (finding 4): nor while the return after a failed way back is not judged: as during
        // any watch (B46), and the version may yet not run.
        if let Some(r) = self.return_pending() {
            return Err(ReturnPending(r).to_string());
        }
        match self.way_back(&version) {
            WayBack::NotConfirmed(why) => Err(format!("{version} is not settled: {why}")),
            WayBack::Settled => Ok(Settle::Already),
            WayBack::Open { .. } => {
                let c = self.confirmation.get_or_insert_with(Confirmation::default);
                if c.version != version {
                    *c = Confirmation { version: version.clone(), at: now, ..Default::default() };
                }
                c.settled_at = Some(now);
                c.settled_by = Some(by.to_string());
                Ok(Settle::Now)
            }
        }
    }

    /// B47 (FR-20.126): the version a person's way back goes to now, or why there is none: it is made
    /// only after the confirmation and before the version is settled, to the version before, kept on
    /// disk, and never while another way back is watched. The release's own line is judged apart
    /// ([`ReleaseLines::back_refused`]), and the version's home on disk by the caller.
    pub fn back_to(&self) -> std::result::Result<String, NotGoneBack> {
        let no = |code, said: String| Err(NotGoneBack::new(code, said));
        if let Some(m) = self.going_back.as_ref().filter(|m| m.by_handover()) {
            return no("under_way", format!("a way back from {} to {} by a handover is under way, asked by {}", m.left, m.to, m.by));
        }
        if let Some(m) = &self.going_back {
            return no("under_way", format!("a way back from {} to {} is under way, asked by {}: the update helper watches {} and returns to {} by itself if it does not run", m.left, m.to, m.by, m.to, m.left));
        }
        if let Some(a) = &self.attempting {
            return no("watched", format!("{} is still watched: it goes back to {} by itself if it fails its watch, and a person's way back is asked once it is confirmed", a.version, a.from));
        }
        // B47 mend 4 (finding 4): the return after a failed way back, not yet judged, is a watch too.
        if let Some(r) = self.return_pending() {
            return no("returning", ReturnPending(r).to_string());
        }
        let v = self.current.clone();
        if v.is_empty() {
            return no("nothing_before", "no version is installed here: there is nothing to go back from".into());
        }
        match self.way_back(&v) {
            WayBack::NotConfirmed(why) => no("not_confirmed", format!("no way back from {v}: {why}")),
            WayBack::Settled => no("settled", format!("{v} is settled: its contract steps ran, the version before can no longer read the data, and there is no way back to it (the next release is the way forward)")),
            WayBack::Open { .. } if self.previous.is_empty() || self.previous == v => no("nothing_before", format!("no version before {v} is kept here: there is nothing to go back to")),
            WayBack::Open { .. } => Ok(self.previous.clone()),
        }
    }

    /// B47: the state with a person's way back marked, before it is made: the service is to start the
    /// version gone back to, the version left is on the failed list (never installed again by itself,
    /// `plan`), and stays the known good one, whose helper runs, until the mark ends. Counted, and the
    /// ask it answers, if any, taken.
    pub fn going_back_marked(&self, mark: GoingBack) -> UpdateState {
        let mut s = self.clone();
        s.current = mark.to.clone();
        s.record_failure(&mark.left, &format!("gone back from by {}: {}", mark.by, mark.reason));
        if let Some(ask) = &mark.ask {
            s.take_ask(ask);
            s.last_ask = Some(AskAnswered { ask: ask.clone(), at: mark.at, code: ASK_MARKED.into(), said: String::new() });
        }
        s.ways_back += 1;
        // The restart the helper owes after a way back leaves the word of that way back.
        if mark.by != crate::restart_that_follows::OWN {
            s.last_back_own = Some(false);
        }
        s.going_back = Some(mark);
        s
    }

    /// B47: the watch of the version gone back to passed: the mark ends, and that version is the known
    /// good one again, settled as it was before the update it is back from (B46 lets no newer version
    /// in before the one it replaces is settled). Nothing when `mark` is not the one that stands.
    pub fn back_made(&self, mark: &GoingBack, now: i64) -> UpdateState {
        let mut s = self.clone();
        if s.going_back.as_ref() != Some(mark) {
            return s;
        }
        s.going_back = None;
        // B47 mend 4 (finding 2): a version confirmed: an earlier return's record ends.
        s.end_return(now, &format!("{} was confirmed after a later way back", mark.to));
        s.current = mark.to.clone();
        s.last_known_good = mark.to.clone();
        s.previous = String::new();
        s.confirmation = Some(Confirmation { version: mark.to.clone(), at: now, days: vec![], settled_at: Some(now), settled_by: Some("way back".into()), unproven: false });
        s
    }

    /// B47 (row 65): the version gone back to failed the watch's numbers: the return to the version
    /// left, marked before it is made, once. The mark ends with it, the version left is taken off the
    /// failed list, and its steps are applied again at the first start after it ([`Returned`]). Its
    /// confirmation stands as it was: the way back stays open, and the person decides. Nothing when
    /// `mark` is not the one that stands.
    ///
    /// FR-20.140: one that was not confirmed is no attempt again: a failed watch would then go to the version before, which
    /// has just not run. It is a return as any other, whose watch confirms it ([`Self::return_judged`]).
    pub fn returned_to_left(&self, mark: &GoingBack, reason: &str, now: i64) -> UpdateState {
        let mut s = self.clone();
        if s.going_back.as_ref() != Some(mark) {
            return s;
        }
        s.going_back = None;
        s.current = mark.left.clone();
        s.failed.retain(|f| f.version != mark.left);
        let unconfirmed = mark.over.is_some();
        s.returned = Some(Returned { version: mark.left.clone(), from: mark.to.clone(), at: now, reason: reason.to_string(), steps_again: true, unconfirmed, restarted_at: now, ..Default::default() });
        s.ask_ended_as(mark, ASK_RETURNED);
        s
    }

    /// B47 mend 3 (F-A): the return not yet judged, while the state still names its version and marks
    /// nothing else: every run of the helper takes it up until its start is judged (`helper.rs#return_watch`).
    pub fn return_pending(&self) -> Option<&Returned> {
        if self.attempting.is_some() || self.going_back.is_some() {
            return None;
        }
        self.return_live().filter(|r| r.verdict.is_none() && r.version == self.current && !r.version.is_empty())
    }

    /// B47 mend 4 (finding 2): the return's record, while it has not ended: what `update status`, the
    /// API's `wayBack.returned` and the supervisor's wake read. An ended one is history.
    pub fn return_live(&self) -> Option<&Returned> {
        self.returned.as_ref().filter(|r| r.ended.is_none())
    }

    /// FR-20.140 (rows 65 and 69): the return to a version that is not confirmed, its start judged or not. ⚠ The version known
    /// good is then the one that did not run: it is no version to go back to ([`plan`]), and `current` need not be known good.
    /// It stands while a newer version is watched too, which goes back to `version`.
    pub fn return_unconfirmed(&self) -> Option<&Returned> {
        self.return_live().filter(|r| r.unconfirmed)
    }

    /// `version`, which took the place of `from`, ran its watch clean.
    fn known_good(&mut self, version: &str, from: &str, now: i64) {
        self.previous = from.to_string();
        self.last_known_good = version.to_string();
        self.preparing = self.preparing.take().filter(|p| p.version != version);
        self.served_and_left.clear();
        self.back_not_made = None;
        self.confirmation = Some(Confirmation { version: version.to_string(), at: now, ..Default::default() });
    }

    /// The version returned to is confirmed by its clean run, if it was not.
    fn confirm_returned(&mut self, now: i64) {
        if let Some(r) = self.returned.as_mut().filter(|r| r.unconfirmed) {
            r.unconfirmed = false;
            let (version, from) = (r.version.clone(), r.from.clone());
            self.known_good(&version, &from, now);
        }
    }

    /// B47 mend 4 (finding 2): the return's record ended now, for `why`, if it has not.
    fn end_return(&mut self, now: i64, why: &str) {
        if let Some(r) = self.returned.as_mut().filter(|r| r.ended.is_none()) {
            r.ended = Some(ReturnEnded { at: now, why: why.to_string() });
        }
    }

    /// B47 mend 4 (finding 2): after a return judged failed, the version returned to (`serving`) ran
    /// clean again, and the alarm ends. None when nothing changes. B47 mend 5 (F1): ONLY once a start
    /// after the verdict ([`Returned::started_after_verdict`]) has passed the watch's full numbers
    /// (`helper.rs#return_started_again`): never because it serves now, which the supervisor that was
    /// judged does between its API's crashes.
    pub fn return_served(&self, serving: &str, now: i64) -> Option<UpdateState> {
        let r = self.return_live().filter(|r| r.person_needed() && r.version == serving && (!r.unconfirmed || self.current == serving))?;
        let why = format!("{} was started again after the return was judged failed, and ran clean through its watch", r.version);
        let mut s = self.clone();
        s.confirm_returned(now);
        s.end_return(now, &why);
        Some(s)
    }

    /// B47 mend 5 (F1): the supervisor run (`judged`) that ran the version returned to when its return
    /// (`at`) was judged failed, so that run is never taken for a start after the verdict.
    pub fn return_judged_by(&self, at: i64, judged: Option<SupervisorRun>) -> UpdateState {
        let mut s = self.clone();
        if let Some(v) = s.returned.as_mut().filter(|r| r.at == at && r.ended.is_none()).and_then(|r| r.verdict.as_mut()).filter(|v| !v.ran) {
            v.judged = judged;
        }
        s
    }

    /// B47 mend 5 (F1): a start after the failed verdict of the return (`at`) failed the watch too:
    /// the verdict now names it (`why`, `now`, its supervisor run `judged`), so it is woken for no more.
    pub fn return_failed_again(&self, at: i64, why: &str, now: i64, judged: Option<SupervisorRun>) -> UpdateState {
        let mut s = self.clone();
        if let Some(v) = s.returned.as_mut().filter(|r| r.at == at && r.ended.is_none()).and_then(|r| r.verdict.as_mut()).filter(|v| !v.ran) {
            v.at = now;
            v.reason = why.to_string();
            v.judged = judged;
        }
        s
    }

    /// B47 mend 4 (finding 3): what a run saw running instead of the version returned to (`at`).
    pub fn return_seen(&self, at: i64, seen: &str) -> UpdateState {
        let mut s = self.clone();
        if let Some(r) = s.returned.as_mut().filter(|r| r.at == at && r.verdict.is_none()) {
            r.seen = seen.to_string();
            r.retried_until = None;
        }
        s
    }

    /// B47 mend 5 (F3): nothing runs for the return (`at`), and the run that waits to restart it ends
    /// at `until` (None: it has no end).
    pub fn return_waits(&self, at: i64, until: Option<i64>) -> UpdateState {
        let mut s = self.clone();
        if let Some(r) = s.returned.as_mut().filter(|r| r.at == at && r.verdict.is_none()) {
            r.retried_until = until;
        }
        s
    }

    /// B47 mend 3 (F-A, F-F): the start after the return (`at`) judged: ran (`Ok`), or not, and why.
    /// Only a start that ran ends `steps_again`: its steps were applied again at it and its API served.
    /// A start that failed, or never came, leaves them to the first start that serves, and the
    /// supervisor's record (`migration_hold::AgainDone`, keyed on `at`) keeps that to one start.
    /// Nothing when the return that stands is another one, or judged already.
    pub fn return_judged(&self, at: i64, ran: std::result::Result<(), String>, now: i64) -> UpdateState {
        let mut s = self.clone();
        if let Some(r) = s.returned.as_mut().filter(|r| r.at == at && r.verdict.is_none()) {
            if ran.is_ok() {
                r.steps_again = false;
            }
            let clean = ran.is_ok();
            r.verdict = Some(ReturnVerdict { ran: clean, at: now, reason: ran.err().unwrap_or_default(), judged: None });
            if clean {
                s.confirm_returned(now);
            }
        }
        s
    }

    /// B47 mend 3 (F-A): a restart for the return (`at`) asked now, counted for the wait before the
    /// next ([`return_restart_wait`]); B47 mend 4: with what was seen running instead (`seen`).
    pub fn return_restarted(&self, at: i64, now: i64, seen: &str) -> UpdateState {
        let mut s = self.clone();
        if let Some(r) = s.returned.as_mut().filter(|r| r.at == at && r.verdict.is_none()) {
            r.restarts += 1;
            r.restarted_at = now;
            r.seen = seen.to_string();
            r.retried_until = None;
        }
        s
    }

    /// B47 (row 91): whether an ask for a way back from `from` is acted on: `Err` with why when it is
    /// a copy of one taken, or names a version that does not run, which the helper acknowledges and
    /// does not act on. The asks come by the shop's page and the cloud (B48), which act on it.
    pub fn ask_verdict(&self, ask: &str, from: &str) -> std::result::Result<(), NotGoneBack> {
        if self.asks_taken.iter().any(|a| a == ask) {
            return Err(NotGoneBack::new(ASK_TAKEN, format!("the ask {ask} was taken already: acknowledged, and not acted on again")));
        }
        if from != self.current {
            return Err(NotGoneBack::new("other_version", format!("the ask {ask} goes back from {from}, and {} runs: acknowledged, and not acted on", self.current)));
        }
        Ok(())
    }

    /// FR-20.152: an ask that marks nothing, taken: it is acknowledged, with why, and a copy of it is not acted on.
    pub fn ask_refused(&self, ask: &str, now: i64, why: &NotGoneBack) -> UpdateState {
        self.ask_answered(ask, now, why.code, why.said.clone())
    }

    /// An ask taken, with what came of it.
    pub fn ask_answered(&self, ask: &str, now: i64, code: &str, said: String) -> UpdateState {
        let mut s = self.clone();
        s.take_ask(ask);
        s.last_ask = Some(AskAnswered { ask: ask.into(), at: now, code: code.into(), said });
        s
    }

    /// What came of the way back `mark`, kept with the ask that it answers. ⚠ By the ask's name, never by a time: the clock may be
    /// set back between a mark and its end, and what came of another person's way back later is not this one's.
    fn ask_ended_as(&mut self, mark: &GoingBack, code: &str) {
        if let Some(last) = self.last_ask.as_mut().filter(|l| mark.ask.as_ref() == Some(&l.ask)) {
            last.code = code.into();
        }
    }

    fn take_ask(&mut self, ask: &str) {
        self.asks_taken.retain(|a| a != ask);
        self.asks_taken.push(ask.to_string());
        let excess = self.asks_taken.len().saturating_sub(ASKS_KEPT);
        self.asks_taken.drain(..excess);
    }

    /// The versions that must stay on disk: what runs, what it goes back to, and the one before.
    /// B47: and both versions of a way back a person asked, while its mark stands.
    pub fn keep(&self) -> Vec<String> {
        let mut keep = vec![self.current.clone(), self.last_known_good.clone(), self.previous.clone()];
        if let Some(a) = &self.attempting {
            keep.push(a.version.clone());
            keep.push(a.from.clone());
        }
        if let Some(m) = &self.going_back {
            keep.push(m.left.clone());
            keep.push(m.to.clone());
        }
        // FR-20.140 (row 69): both failed, and a person decides which is mended, though a newer one is watched meanwhile.
        if let Some(r) = self.return_unconfirmed() {
            keep.push(r.version.clone());
            keep.push(r.from.clone());
        }
        // FR-20.138: tried again within hours, without its download.
        if let Some(p) = self.preparing.as_ref().filter(|p| p.handover) {
            keep.push(p.version.clone());
        }
        // B47 mend 6: a version that runs while the service could not be pointed away from it.
        if let Some(f) = &self.serving {
            keep.push(f.runs.clone());
        }
        keep.retain(|v| !v.is_empty());
        keep.sort();
        keep.dedup();
        keep
    }
}

/// The helper's last look for an update that got as far as trying (#952), `update/last-attempt.json`:
/// the version, when, and what went wrong. `failed` holds only versions switched to and rolled back;
/// a download refused, a bundle that does not verify, or no backup before the switch is said here,
/// and the supervisor's status reads it (`failing`). The next attempt writes over it.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct LastAttempt {
    /// The version offered. Empty when the attempt failed before the offer was read (global's answer
    /// for the offer itself).
    pub version: String,
    /// Unix seconds.
    pub at: i64,
    /// What went wrong, in words; none when the attempt switched, or did not switch now and nothing
    /// went wrong (a closed gate, or another install that switched first).
    pub error: Option<String>,
    /// FR-20 P1-2: the version was refused before anything was switched, because its database would
    /// not open this server's data (`fcv.rs`), and `error` is why. The status says such a refusal
    /// whether or not that version is on offer (`updates::refused_of`). A file written by a helper
    /// from before it has no such key, and reads as no refusal.
    pub refused: bool,
}

/// The longest error kept: an anyhow chain of a TLS failure can run long, and the status carries it.
const ATTEMPT_ERROR_MAX: usize = 500;

impl LastAttempt {
    pub fn file(root: &Root) -> PathBuf {
        root.update().join(LAST_ATTEMPT_FILE)
    }

    pub fn ok(version: &str) -> Self {
        Self { version: version.to_string(), at: now_secs(), error: None, refused: false }
    }

    pub fn failed(version: &str, error: &str) -> Self {
        let error = match error.char_indices().nth(ATTEMPT_ERROR_MAX) {
            Some((cut, _)) => format!("{}…", &error[..cut]),
            None => error.to_string(),
        };
        Self { version: version.to_string(), at: now_secs(), error: Some(error), refused: false }
    }

    /// A version that was refused before anything was switched, and why (`helper::judged`).
    pub fn refused(version: &str, why: &str) -> Self {
        Self { refused: true, ..Self::failed(version, why) }
    }

    /// None when there is none, or it cannot be read: the status then says what it said before #952.
    pub fn load(root: &Root) -> Option<Self> {
        serde_json::from_str(&std::fs::read_to_string(Self::file(root)).ok()?).ok()
    }

    /// Whole or not at all, like the state: the service account reads it, and never half of it.
    pub fn save(&self, root: &Root) -> Result<()> {
        readable_dir(&root.update())?;
        crate::config::write_durable(&Self::file(root), (serde_json::to_string_pretty(self)? + "\n").as_bytes(), 0o644)
    }
}

/// What a switch to `candidate` will be. Who restarts the service is the caller's business: the MSI
/// does (its upgrade stops the service anyway), the .deb never does (an upgrade must not bounce a
/// till mid-sale: the new version runs from the next start), the helper does in its window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    /// Nothing ran here before: it is current and known good at once (nothing to go back to).
    First,
    /// An update: the pointer moves, the helper watches it run, and it is confirmed or switched
    /// back to `from`.
    Attempt { from: String },
    /// It is current already: pointed at again (a repair), nothing else.
    Same,
    /// Never switched to: why.
    Refused(String),
}

/// Decide a switch. `current_exists`: whether the current version is still on disk (a damaged
/// install with nothing to run is treated as a first one).
pub fn plan(state: &UpdateState, candidate: &str, current_exists: bool) -> Plan {
    if version::parse(candidate).is_none() {
        return Plan::Refused(format!("{candidate:?} is not a version"));
    }
    // B47: while a way back a person asked is watched, nothing else is switched to: the version left
    // must stay on disk and its helper run, so the return to it can be made.
    if let Some(m) = state.going_back.as_ref().filter(|_| candidate != state.current) {
        return Plan::Refused(format!("{candidate} is not switched to while the way back from {} to {} is watched", m.left, m.to));
    }
    if state.current.is_empty() || !current_exists {
        // B46: a damaged current home is no first install while the way back is open: a newer version
        // put in its place would close it, unwatched. What repairs it is the same version's package
        // (`install_bundle` replaces the home, and the plan is then `Same`).
        if candidate != state.current {
            if let Some(why) = state.way_back_open() {
                return Plan::Refused(format!("{candidate} is not switched to while {why}; a damaged {} is repaired by its own package", state.current));
            }
        }
        return Plan::First;
    }
    if candidate == state.current {
        return Plan::Same;
    }
    if let Some(f) = state.failed.iter().find(|f| f.version == candidate) {
        return Plan::Refused(format!("{candidate} failed its confirmation before ({}): it is not switched to again", f.reason));
    }
    // ⚠ Measured against the newest of what runs and what is known good: an update in flight is not
    // a floor a package may install under, and never a version a package may go below either.
    let floor = if version::is_upgrade(&state.current, &state.last_known_good) { &state.last_known_good } else { &state.current };
    if !version::is_upgrade(floor, candidate) {
        return Plan::Refused(format!("{candidate} is not newer than {floor}: an update is never a downgrade"));
    }
    // B46: two versions are kept, and a newer one would take the place of the version before while
    // the way back to it is open. Never ended by a newer offer by itself: a person settles first.
    // FR-20.140 (row 73): but once that way back and the return both failed, a newer version is what may mend the server, and
    // `update settle` is refused while no API serves.
    if let Some(why) = state.way_back_open().filter(|_| !state.return_live().is_some_and(Returned::person_needed)) {
        return Plan::Refused(format!("{candidate} is not switched to while {why}"));
    }
    Plan::Attempt {
        // ⚠ Back to the last version KNOWN good, not to an attempt still being watched. FR-20.140 (row 69): but where that one
        // did not run after a person went back to it, to the one the server returned to.
        from: match state.return_unconfirmed() {
            Some(r) => r.version.clone(),
            None if state.last_known_good.is_empty() => state.current.clone(),
            None => state.last_known_good.clone(),
        },
    }
}

/// The state after a plan is carried out (the pointer moves right after this is saved).
pub fn apply(state: &UpdateState, candidate: &str, plan: &Plan, by: &str) -> UpdateState {
    let mut s = state.clone();
    s.preparing = s.preparing.filter(|p| p.version != candidate);
    match plan {
        Plan::First => {
            // B46: settled at once only where the state names no known good version: a real first
            // install, with nothing to go back to. Over a known good version (a damaged home planned
            // as first) its record is kept when it names the same version, and is otherwise a new one,
            // open: never settled by an install.
            let known = !s.last_known_good.is_empty();
            let same = known && s.last_known_good == candidate;
            s.current = candidate.to_string();
            s.last_known_good = candidate.to_string();
            s.attempting = None;
            let now = now_secs();
            s.end_return(now, &format!("{candidate} was installed in the place of a version that was not whole on disk"));
            if !known {
                s.confirmation = Some(Confirmation { version: candidate.to_string(), at: now, days: vec![], settled_at: Some(now), settled_by: Some("install".into()), unproven: false });
            } else if !same {
                s.confirmation = Some(Confirmation { version: candidate.to_string(), at: now, ..Default::default() });
            }
        }
        Plan::Attempt { from } => {
            s.attempting = Some(Attempt { version: candidate.to_string(), from: from.clone(), at: now_secs(), by: by.to_string() });
            s.current = candidate.to_string();
        }
        Plan::Same | Plan::Refused(_) => {}
    }
    s
}

/// The attempt ran cleanly: it is the known good version now, and the one it replaced is kept as
/// the previous. B46: confirmed now, and not settled: the way back to the previous stays open, and
/// its days are counted from here ([`UpdateState::count_day`]), in the same save.
pub fn confirmed(state: &UpdateState, attempt: &Attempt) -> UpdateState {
    let mut s = state.clone();
    if s.attempting.as_ref() == Some(attempt) {
        s.attempting = None;
        let now = now_secs();
        s.known_good(&attempt.version, &attempt.from, now);
        // B47 mend 4 (finding 2): a later version confirmed: the return's record, and its alarm, end.
        s.end_return(now, &format!("{} was confirmed after it", attempt.version));
    }
    s
}

/// The attempt failed: the service goes back to `from`, and the attempt is never made again.
pub fn rolled_back(state: &UpdateState, attempt: &Attempt, reason: &str) -> UpdateState {
    let mut s = state.clone();
    if s.attempting.as_ref() == Some(attempt) {
        s.current = attempt.from.clone();
        s.attempting = None;
        s.preparing = s.preparing.filter(|p| p.version != attempt.version);
        s.record_failure(&attempt.version, reason);
        // B47 (row 91): every way back recorded is counted.
        s.ways_back += 1;
        s.last_back_own = Some(true);
    }
    s
}

/// The version directories to remove: everything the state does not keep, and nothing it does.
/// ⚠ Nothing at all while the state names no current version (lost, or never written): an empty
/// keep list would otherwise remove the version that runs.
pub fn to_prune(installed: &[String], state: &UpdateState) -> Vec<String> {
    if state.current.is_empty() {
        return Vec::new();
    }
    let keep = state.keep();
    installed.iter().filter(|v| !keep.contains(v)).cloned().collect()
}

// ---------------------------------------------------------------------------------------------
// One at a time

/// B46-W3: the file of [`Lock::helper_run`], in `update/`.
pub const HELPER_RUN_LOCK: &str = "helper-run.lock";

/// Held while a version is installed or switched: the package's action, the helper and an operator
/// never interleave. An OS lock, released if the holder dies.
pub struct Lock(std::fs::File);

/// Unlocked at once when dropped: on Windows a lock left to the handle's close is released "when the
/// system has resources to" (LockFileEx), which let a settle's check of the run mark outlast its
/// instant and a run that started then go unmarked (B46-RV3 F1). A process that dies is still released
/// by the OS.
impl Drop for Lock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

impl Lock {
    pub fn take(root: &Root, wait: std::time::Duration) -> Result<Lock> {
        Self::take_within(root, wait)?.with_context(|| format!("another update is in progress ({} is held)", root.update().join("lock").display()))
    }

    /// [`Lock::take`], with `None` when another holder keeps the lock past `wait`: the caller then
    /// says what that means in its own words.
    pub fn take_within(root: &Root, wait: std::time::Duration) -> Result<Option<Lock>> {
        Self::take_named(root, "lock", wait)
    }

    /// B46-W3: held by the update helper's run from its start to its end (`helper::run`), its watch
    /// outside the update lock included: what tells a person's `update settle` that a run or a watch
    /// is in progress, even where the state that would name the watch is missing. An OS lock, as the
    /// update lock is: released when the run ends or dies. None when another run holds it.
    pub fn helper_run(root: &Root) -> Result<Option<Lock>> {
        Self::helper_run_within(root, std::time::Duration::ZERO)
    }

    /// [`Lock::helper_run`], waiting up to `wait` for it: a run takes its mark with a little patience,
    /// as a settle's check ([`Lock::helper_runs`]) holds it for an instant and must not leave a run
    /// that starts in that instant unmarked for its whole length (B46-RV3 F1).
    pub fn helper_run_within(root: &Root, wait: std::time::Duration) -> Result<Option<Lock>> {
        Self::take_named(root, HELPER_RUN_LOCK, wait)
    }

    /// B46-W3: whether a run of the update helper holds [`Lock::helper_run`] now.
    pub fn helper_runs(root: &Root) -> Result<bool> {
        Ok(Self::helper_run(root)?.is_none())
    }

    fn take_named(root: &Root, name: &str, wait: std::time::Duration) -> Result<Option<Lock>> {
        readable_dir(&root.update())?;
        let path = root.update().join(name);
        let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(&path).with_context(|| format!("opening {}", path.display()))?;
        let until = std::time::Instant::now() + wait;
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Some(Lock(file))),
                Err(std::fs::TryLockError::WouldBlock) if std::time::Instant::now() < until => std::thread::sleep(std::time::Duration::from_millis(250)),
                Err(std::fs::TryLockError::WouldBlock) => return Ok(None),
                Err(std::fs::TryLockError::Error(e)) => return Err(e).with_context(|| format!("locking {}", path.display())),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(current: &str, lkg: &str) -> UpdateState {
        UpdateState { current: current.into(), last_known_good: lkg.into(), ..Default::default() }
    }

    /// #952: the helper's last attempt is written whole, read back, and its error kept short.
    #[test]
    fn the_last_attempt_is_written_whole_and_read_back() {
        let t = tempfile::tempdir().unwrap();
        let root = Root(t.path().to_path_buf());
        assert_eq!(LastAttempt::load(&root), None);
        let failed = LastAttempt::failed("0.1.913", "the download failed: global answered 401 Unauthorized");
        failed.save(&root).unwrap();
        assert_eq!(LastAttempt::load(&root), Some(failed.clone()));
        let text = std::fs::read_to_string(LastAttempt::file(&root)).unwrap();
        assert!(text.contains("\"version\": \"0.1.913\"") && text.contains("\"at\"") && text.contains("401 Unauthorized"), "{text}");
        assert!(!root.update().join("last-attempt.json.tmp").exists());
        // A later attempt that went well writes over it.
        LastAttempt::ok("0.1.913").save(&root).unwrap();
        assert_eq!(LastAttempt::load(&root).unwrap().error, None);
        // FR-20 P1-2: a refusal is a failed attempt that says it was one, and neither of the others is.
        let refused = LastAttempt::refused("0.2.0", "its database is mongod 9.0.1, which opens data compatible with 8.0 and 9.0");
        refused.save(&root).unwrap();
        assert_eq!(LastAttempt::load(&root), Some(refused.clone()));
        assert!(refused.refused && refused.error.is_some() && !failed.refused && !LastAttempt::ok("0.2.0").refused);
        // A file from a helper that does not know the word reads as no refusal.
        std::fs::write(LastAttempt::file(&root), r#"{ "version": "0.2.0", "at": 1764100000, "error": "its database is mongod 9.0.1" }"#).unwrap();
        assert_eq!(LastAttempt::load(&root).map(|a| (a.refused, a.at)), Some((false, 1_764_100_000)));
        // A long error is cut, on a character.
        let long = LastAttempt::failed("", &"я".repeat(2000));
        assert_eq!(long.error.as_ref().unwrap().chars().count(), ATTEMPT_ERROR_MAX + 1);
        // A damaged file is none, never an error.
        std::fs::write(LastAttempt::file(&root), "{").unwrap();
        assert_eq!(LastAttempt::load(&root), None);
    }

    /// `installer/lgr-server preflight`: the installer's copy has no `bin/`, the version that runs
    /// mongod does.
    #[test]
    fn the_installers_copy_answers_for_the_newest_installed_version() {
        let t = tempfile::tempdir().unwrap();
        let installer = t.path().join(INSTALLER_DIR);
        std::fs::create_dir_all(&installer).unwrap();
        for v in ["0.1.0", "0.1.1"] {
            std::fs::create_dir_all(t.path().join(VERSIONS_DIR).join(v).join("bin")).unwrap();
        }
        assert_eq!(runtime_bin(&installer), t.path().join(VERSIONS_DIR).join("0.1.1").join("bin"));
        // A version's own home answers for itself, whatever else is installed.
        let old = t.path().join(VERSIONS_DIR).join("0.1.0");
        assert_eq!(runtime_bin(&old), old.join("bin"));
    }

    #[test]
    fn two_folders_of_one_disk_are_on_one_disk_there_or_not() {
        let dir = tempfile::tempdir().unwrap();
        assert!(same_disk(dir.path(), &dir.path().join("not").join("there")));
        #[cfg(target_os = "linux")]
        assert!(!same_disk(dir.path(), Path::new("/proc/self")));
    }

    #[test]
    fn a_root_is_found_from_where_its_executables_live() {
        let r = PathBuf::from(if cfg!(windows) { r"C:\Program Files\LGR Server" } else { "/opt/lgr-server" });
        assert_eq!(Root::of_exe(&r.join("versions").join("0.2.0").join(exe_name())), Some(Root(r.clone())));
        assert_eq!(Root::of_exe(&r.join("installer").join(exe_name())), Some(Root(r.clone())));
        // A development build, a hand-unpacked home, a directory that only looks like one.
        assert_eq!(Root::of_exe(&r.join("target").join("release").join(exe_name())), None);
        assert_eq!(Root::of_exe(&r.join("versions").join("latest").join(exe_name())), None);
    }

    #[test]
    fn the_first_install_is_current_and_known_good_at_once() {
        let s = UpdateState::default();
        assert_eq!(plan(&s, "0.1.0", false), Plan::First);
        let s = apply(&s, "0.1.0", &Plan::First, "package");
        assert_eq!((s.current.as_str(), s.last_known_good.as_str(), s.attempting.is_none()), ("0.1.0", "0.1.0", true));
    }

    #[test]
    fn an_update_is_an_attempt_that_goes_back_to_the_known_good_version() {
        let s = state("0.1.0", "0.1.0");
        let p = plan(&s, "0.2.0", true);
        assert_eq!(p, Plan::Attempt { from: "0.1.0".into() });
        let s = apply(&s, "0.2.0", &p, "package");
        assert_eq!(s.current, "0.2.0");
        assert_eq!(s.last_known_good, "0.1.0", "known good moves only on confirmation");
        let attempt = s.attempting.clone().unwrap();
        assert_eq!((attempt.version.as_str(), attempt.from.as_str()), ("0.2.0", "0.1.0"));

        // A newer package while 0.2.0 is still being watched goes back to 0.1.0, never to 0.2.0.
        assert_eq!(plan(&s, "0.3.0", true), Plan::Attempt { from: "0.1.0".into() });

        let good = confirmed(&s, &attempt);
        assert_eq!((good.current.as_str(), good.last_known_good.as_str(), good.previous.as_str()), ("0.2.0", "0.2.0", "0.1.0"));
        assert!(good.attempting.is_none());

        let back = rolled_back(&s, &attempt, "crashed");
        assert_eq!((back.current.as_str(), back.last_known_good.as_str()), ("0.1.0", "0.1.0"));
        assert!(back.has_failed("0.2.0") && back.attempting.is_none());
    }

    #[test]
    fn a_verdict_on_an_attempt_that_was_replaced_changes_nothing() {
        // The MSI installed 0.3.0 while the helper watched 0.2.0: its verdict on 0.2.0 is stale.
        let s = apply(&state("0.1.0", "0.1.0"), "0.2.0", &Plan::Attempt { from: "0.1.0".into() }, "helper");
        let old = s.attempting.clone().unwrap();
        let s = apply(&s, "0.3.0", &Plan::Attempt { from: "0.1.0".into() }, "package");
        assert_eq!(confirmed(&s, &old), s);
        assert_eq!(rolled_back(&s, &old, "x"), s);
    }

    #[test]
    fn never_a_downgrade_and_never_a_version_that_failed() {
        let mut s = state("0.2.0", "0.2.0");
        assert!(matches!(plan(&s, "0.1.0", true), Plan::Refused(_)));
        assert_eq!(plan(&s, "0.2.0", true), Plan::Same);
        s.record_failure("0.3.0", "crashed 3 times in 10 minutes");
        assert!(matches!(plan(&s, "0.3.0", true), Plan::Refused(r) if r.contains("failed")));
        assert_eq!(plan(&s, "0.3.1", true), Plan::Attempt { from: "0.2.0".into() });
        assert!(matches!(plan(&s, "latest", true), Plan::Refused(_)));
    }

    #[test]
    fn a_package_may_not_install_under_a_newer_known_good_version() {
        // Rolled back from 0.3.0 to 0.2.0 by hand while 0.4.0 is known good: hypothetical, refused.
        let s = state("0.2.0", "0.4.0");
        assert!(matches!(plan(&s, "0.3.0", true), Plan::Refused(_)));
    }

    #[test]
    fn nothing_kept_is_pruned_and_everything_else_is() {
        let mut s = state("0.3.0", "0.2.0");
        s.previous = "0.1.5".into();
        s.attempting = Some(Attempt { version: "0.3.0".into(), from: "0.2.0".into(), at: 0, by: "helper".into() });
        let installed = ["0.4.0", "0.3.0", "0.2.0", "0.1.5", "0.1.0"].map(String::from);
        assert_eq!(to_prune(&installed, &s), ["0.4.0", "0.1.0"]);
        // Confirmed: the attempt and the version it replaced stay, nothing older.
        let s = confirmed(&s, &s.attempting.clone().unwrap());
        assert_eq!(to_prune(&installed, &s), ["0.4.0", "0.1.5", "0.1.0"]);
        assert!(to_prune(&installed, &UpdateState::default()).is_empty(), "a lost state prunes nothing");
    }

    /// B46: a day of the fake clock, in December 2026.
    fn dec(day: u8) -> time::Date {
        time::Date::from_calendar_date(2026, time::Month::December, day).unwrap()
    }

    /// 0.2.0 confirmed over 0.1.0 by this helper: the way back is open, and no day is counted yet.
    fn just_confirmed() -> UpdateState {
        let s = apply(&state("0.1.0", "0.1.0"), "0.2.0", &Plan::Attempt { from: "0.1.0".into() }, "helper");
        confirmed(&s, &s.attempting.clone().unwrap())
    }

    #[test]
    fn the_days_are_counted_by_date_once_each_and_the_seventh_settles() {
        let mut s = just_confirmed();
        assert_eq!(s.way_back("0.2.0"), WayBack::Open { days: vec![] });
        assert_eq!(s.count_day("0.2.0", dec(1), 10), Counted::Day(1));
        // The same date again, at any hour: counted once.
        assert_eq!(s.count_day("0.2.0", dec(1), 11), Counted::Already(1));
        for day in 2..=6 {
            assert_eq!(s.count_day("0.2.0", dec(day), 10), Counted::Day(day as usize));
        }
        // The day before the last: still open.
        assert!(matches!(s.way_back("0.2.0"), WayBack::Open { days } if days.len() == 6));
        assert!(s.way_back_open().unwrap().contains("1 more day(s)"));
        // A day the machine was off is not counted: the last is the seventh day it RAN on.
        assert_eq!(s.count_day("0.2.0", dec(9), 12), Counted::Settled);
        assert_eq!(s.way_back("0.2.0"), WayBack::Settled);
        let c = s.confirmation.clone().unwrap();
        assert_eq!((c.settled_at, c.settled_by.as_deref(), c.days.len()), (Some(12), Some("days"), 7));
        assert_eq!(s.way_back_open(), None);
        // Settled: nothing more is counted.
        assert_eq!(s.count_day("0.2.0", dec(10), 13), Counted::Nothing);
    }

    #[test]
    fn a_clock_that_jumps_adds_one_day_at_most() {
        let mut s = just_confirmed();
        s.count_day("0.2.0", dec(1), 10);
        // Forwards a year, then back to the right date: the jump counted one day, the return none.
        let next_year = time::Date::from_calendar_date(2027, time::Month::December, 1).unwrap();
        assert_eq!(s.count_day("0.2.0", next_year, 11), Counted::Day(2));
        assert_eq!(s.count_day("0.2.0", dec(1), 12), Counted::Already(2));
        // Backwards a month, and back: one day again.
        assert_eq!(s.count_day("0.2.0", time::Date::from_calendar_date(2026, time::Month::November, 1).unwrap(), 13), Counted::Day(3));
        assert_eq!(s.count_day("0.2.0", dec(1), 14), Counted::Already(3));
    }

    #[test]
    fn settle_is_refused_before_the_confirmation_and_ends_the_days_sooner_after_it() {
        // Watched: refused, with the reason, and nothing changes.
        let watched = apply(&state("0.1.0", "0.1.0"), "0.2.0", &Plan::Attempt { from: "0.1.0".into() }, "helper");
        let mut s = watched.clone();
        assert!(matches!(s.settle(10, "person:goran"), Err(why) if why.contains("0.2.0 is not confirmed yet") && why.contains("it may be settled after that")));
        assert_eq!(s, watched);
        // Nothing installed: refused.
        assert!(UpdateState::default().settle(10, "person:goran").is_err());
        // Running and not the version known good (a state someone repaired by hand): refused.
        let mut repaired = state("0.2.0", "0.1.0");
        assert!(matches!(repaired.settle(10, "person:goran"), Err(why) if why.contains("does not name 0.2.0 as the version known good")));
        assert_eq!(repaired, state("0.2.0", "0.1.0"));
        // Confirmed, two days counted: settled now, on a person's word.
        let mut s = just_confirmed();
        s.count_day("0.2.0", dec(1), 10);
        s.count_day("0.2.0", dec(2), 10);
        assert_eq!(s.settle(20, "person:goran"), Ok(Settle::Now));
        assert_eq!(s.way_back("0.2.0"), WayBack::Settled);
        assert_eq!(s.confirmation.as_ref().and_then(|c| c.settled_by.clone()).as_deref(), Some("person:goran"));
        assert_eq!(s.settle(21, "person:goran"), Ok(Settle::Already));
        // A state from before B46 (no record) is settled already.
        assert_eq!(state("0.2.0", "0.2.0").settle(10, "person:goran"), Ok(Settle::Already));
    }

    #[test]
    fn no_newer_version_is_switched_to_while_the_way_back_is_open() {
        let mut s = just_confirmed();
        s.count_day("0.2.0", dec(1), 10);
        // Whoever asks: the helper, an operator's `update apply`, a package. All plan through here.
        assert!(matches!(plan(&s, "0.3.0", true), Plan::Refused(why) if why.contains("way back from 0.2.0 to 0.1.0 stays open") && why.contains("update settle")));
        // Still a repair of what runs.
        assert_eq!(plan(&s, "0.2.0", true), Plan::Same);
        // Settled: the newer version is an attempt again.
        s.settle(20, "person:goran").unwrap();
        assert_eq!(plan(&s, "0.3.0", true), Plan::Attempt { from: "0.2.0".into() });
    }

    /// B46-W2 F1: a damaged current home over an open way back is no first install. A newer version
    /// is refused, whatever `current_exists` says; the same version's package repairs it and keeps
    /// the record; and an install over a known good version never writes settled.
    #[test]
    fn a_damaged_home_lets_no_newer_version_in_while_the_way_back_is_open() {
        let mut s = just_confirmed();
        s.count_day("0.2.0", dec(1), 10);
        for whole in [true, false] {
            assert!(matches!(plan(&s, "0.3.0", whole), Plan::Refused(why) if why.contains("way back from 0.2.0 to 0.1.0 stays open")), "whole: {whole}");
        }
        // The same version: a first install of what runs, and its record, open, is kept.
        assert_eq!(plan(&s, "0.2.0", false), Plan::First);
        let repaired = apply(&s, "0.2.0", &Plan::First, "package");
        assert_eq!(repaired.confirmation, s.confirmation);
        assert!(matches!(repaired.way_back("0.2.0"), WayBack::Open { days } if days.len() == 1));
        // Settled, a damaged home takes a newer version as a first install: its way back opens, and
        // is never settled by the install.
        let mut settled = s.clone();
        settled.settle(20, "person:goran").unwrap();
        assert_eq!(plan(&settled, "0.3.0", false), Plan::First);
        let next = apply(&settled, "0.3.0", &Plan::First, "package");
        assert_eq!(next.way_back("0.3.0"), WayBack::Open { days: vec![] });
        assert!(next.way_back_open().is_some());
        // A state from before B46 (no record) over a damaged home: the same.
        assert_eq!(apply(&state("0.2.0", "0.2.0"), "0.3.0", &Plan::First, "package").way_back("0.3.0"), WayBack::Open { days: vec![] });
    }

    /// B46-W2 F2: no state on a root that has versions on disk is no state with nothing installed: it
    /// is held as a state that cannot be read. A package's first install, whose version alone is on
    /// disk, still reads an empty state.
    #[test]
    fn a_missing_state_on_a_versioned_root_is_not_read_as_nothing_installed() {
        let t = tempfile::tempdir().unwrap();
        let root = Root(t.path().to_path_buf());
        // Nothing on disk: nothing installed.
        assert_eq!(UpdateState::load(&root).unwrap(), UpdateState::default());
        std::fs::create_dir_all(root.version_dir("0.1.0")).unwrap();
        let e = UpdateState::load(&root).unwrap_err();
        assert!(UpdateState::is_missing(&e), "{e:#}");
        assert!(format!("{e:#}").contains("0.1.0 is on disk") && format!("{e:#}").contains("update settle"), "{e:#}");
        // What a package just unpacked, alone on disk: a first install.
        assert_eq!(UpdateState::load_for_install(&root, Some("0.1.0")).unwrap(), UpdateState::default());
        // Beside another version: a lost state, never a first install.
        assert!(UpdateState::is_missing(&UpdateState::load_for_install(&root, Some("0.2.0")).unwrap_err()));
        assert!(UpdateState::is_missing(&UpdateState::load_for_install(&root, None).unwrap_err()));
        // A damaged one is no missing one.
        std::fs::create_dir_all(root.update()).unwrap();
        std::fs::write(root.state_file(), "{").unwrap();
        assert!(!UpdateState::is_missing(&UpdateState::load(&root).unwrap_err()));
        assert!(STATE_MISSING_REASON.chars().count() <= 160);
    }

    #[test]
    fn a_first_install_is_settled_at_once_and_a_state_from_before_b46_is_settled() {
        assert_eq!(plan(&UpdateState::default(), "0.1.0", false), Plan::First);
        let s = apply(&UpdateState::default(), "0.1.0", &Plan::First, "package");
        assert_eq!(s.way_back("0.1.0"), WayBack::Settled);
        assert_eq!(s.confirmation.as_ref().and_then(|c| c.settled_by.clone()).as_deref(), Some("install"));
        // A state.json a helper from before B46 wrote: no record, read as settled (the known limit:
        // B46 protects a switch once a B46 version is the known good one).
        let old: UpdateState = serde_json::from_str(r#"{ "current": "0.1.0", "lastKnownGood": "0.1.0", "previous": "", "attempting": null, "failed": [] }"#).unwrap();
        assert_eq!(old.way_back("0.1.0"), WayBack::Settled);
        // A record of another version: open, and its days start again.
        let mut other = just_confirmed();
        other.confirmation.as_mut().unwrap().version = "0.1.0".into();
        assert_eq!(other.way_back("0.2.0"), WayBack::Open { days: vec![] });
        assert_eq!(other.count_day("0.2.0", dec(3), 30), Counted::Day(1));
        assert_eq!(other.confirmation.as_ref().map(|c| (c.version.as_str(), c.at)), Some(("0.2.0", 30)));
        // The record goes with the state, whole.
        let t = tempfile::tempdir().unwrap();
        let root = Root(t.path().to_path_buf());
        other.save(&root).unwrap();
        assert_eq!(UpdateState::load(&root).unwrap(), other);
    }

    #[test]
    fn failures_are_remembered_and_the_oldest_forgotten() {
        let mut s = UpdateState::default();
        for i in 0..15 {
            s.record_failure(&format!("0.{i}.0"), "x");
        }
        assert_eq!(s.failed.len(), FAILED_KEPT);
        assert!(!s.has_failed("0.0.0") && s.has_failed("0.14.0"));
    }

    fn home(dir: &Path, version: &str, files: &[(&str, &[u8])]) {
        for (name, body) in files {
            let p = dir.join(name);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, body).unwrap();
        }
        let bytes: u64 = files.iter().map(|(_, b)| b.len() as u64).sum();
        let m = HomeManifest { name: "lgr-server".into(), version: version.into(), target: this_target().into(), commit: None, supto: None, mongod: None, mongod_opens: None, files: files.len() as u64 + 1, bytes };
        std::fs::write(dir.join(MANIFEST), serde_json::to_string(&m).unwrap()).unwrap();
    }

    #[test]
    fn a_home_is_complete_or_refused() {
        let t = tempfile::tempdir().unwrap();
        let exe = exe_name();
        home(t.path(), "0.1.0", &[(exe, b"exe"), ("bin/bun", b"bun!"), ("package/app/server.js", b"js")]);
        assert_eq!(verify_home(t.path()).unwrap().version, "0.1.0");

        // A file missing, a file truncated, one too many: each refuses the home.
        std::fs::write(t.path().join("package/app/server.js"), b"j").unwrap();
        assert!(verify_home(t.path()).unwrap_err().to_string().contains("incomplete"));
        std::fs::write(t.path().join("package/app/server.js"), b"js").unwrap();
        std::fs::write(t.path().join("extra"), b"").unwrap();
        assert!(verify_home(t.path()).is_err());
        std::fs::remove_file(t.path().join("extra")).unwrap();
        assert!(verify_home(t.path()).is_ok());

        // Another machine's home, or something that is not one.
        let m = HomeManifest::read(t.path()).unwrap();
        let other = HomeManifest { target: "linux-arm64-or-windows".into(), ..m.clone() };
        assert!(other.check().is_err());
        assert!(HomeManifest { name: "something".into(), ..m }.check().is_err());
    }

    /// The real thing: a bundle made with the OS's tar, as the release makes it, installed twice.
    #[test]
    fn a_bundle_installs_into_its_version_and_a_second_time_changes_nothing() {
        let t = tempfile::tempdir().unwrap();
        let stage = t.path().join("stage");
        let top = stage.join("lgr-server-0.2.0-test");
        std::fs::create_dir_all(&top).unwrap();
        home(&top, "0.2.0", &[(exe_name(), b"exe"), ("bin/bun", b"bun!"), ("package/server-manifest.json", b"{}")]);
        let bundle = t.path().join(if cfg!(windows) { "b.zip" } else { "b.tar.gz" });
        let tar = system_tar().unwrap();
        let mut cmd = std::process::Command::new(tar);
        if cfg!(windows) {
            cmd.arg("-a");
        } else {
            cmd.arg("-z");
        }
        assert!(cmd.arg("-c").arg("-f").arg(&bundle).arg("-C").arg(&stage).arg("lgr-server-0.2.0-test").status().unwrap().success());

        let root = Root(t.path().join("root"));
        assert_eq!(install_bundle(&root, &bundle).unwrap(), Installed::New("0.2.0".into()));
        assert!(verify_home(&root.version_dir("0.2.0")).is_ok());
        assert_eq!(install_bundle(&root, &bundle).unwrap(), Installed::Already("0.2.0".into()));
        assert_eq!(root.installed(), ["0.2.0"]);
        // Nothing of the unpacking is left beside the versions.
        let left: Vec<_> = std::fs::read_dir(root.versions()).unwrap().filter_map(|e| e.ok()).map(|e| e.file_name()).collect();
        assert_eq!(left, ["0.2.0"]);

        // A damaged version is replaced by the bundle's copy.
        std::fs::remove_file(root.version_dir("0.2.0").join("bin").join("bun")).unwrap();
        assert_eq!(install_bundle(&root, &bundle).unwrap(), Installed::New("0.2.0".into()));
        assert!(verify_home(&root.version_dir("0.2.0")).is_ok());
    }

    /// macOS: a process started through `current` names the version it was started as, also after a
    /// switch has moved the link under it.
    #[test]
    fn a_process_names_the_version_it_was_started_as() {
        let first = OnceLock::new();
        assert!(kept(&first, || Err(std::io::ErrorKind::NotFound.into())).is_err());
        for now in ["versions/1.0.0/lgr-server", "versions/1.0.1/lgr-server"] {
            assert_eq!(kept(&first, || Ok(PathBuf::from(now))).unwrap(), Path::new("versions/1.0.0/lgr-server"));
        }
    }

    /// The same with a real process and a real link ([`says_what_it_runs_from`] is what it runs).
    #[cfg(unix)]
    #[test]
    fn a_link_moved_under_a_process_does_not_move_its_version() {
        use std::io::{BufRead, Write};
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().canonicalize().unwrap());
        let link = |v: &str| {
            let _ = std::fs::remove_file(root.0.join("current"));
            std::os::unix::fs::symlink(Path::new(VERSIONS_DIR).join(v), root.0.join("current")).unwrap();
        };
        for v in ["1.0.0", "1.0.1"] {
            std::fs::create_dir_all(root.version_dir(v)).unwrap();
            std::fs::copy(std::env::current_exe().unwrap(), root.exe_of(v)).unwrap();
        }
        link("1.0.0");
        let mut child = std::process::Command::new(root.0.join("current").join(exe_name()))
            .args(["--exact", "install::tests::says_what_it_runs_from", "--ignored", "--nocapture"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut said = std::io::BufReader::new(child.stdout.take().unwrap()).lines().map_while(std::result::Result::ok).filter_map(|l| l.split_once("runs from: ").map(|(_, p)| PathBuf::from(p)));
        assert_eq!(said.next().unwrap(), root.exe_of("1.0.0"));
        link("1.0.1");
        child.stdin.take().unwrap().write_all(b"moved\n").unwrap();
        assert_eq!(said.next().unwrap(), root.exe_of("1.0.0"), "the link was moved, not the process");
        assert!(child.wait().unwrap().success());
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "what a_link_moved_under_a_process_does_not_move_its_version starts"]
    fn says_what_it_runs_from() {
        println!("runs from: {}", this_exe().unwrap().display());
        std::io::stdin().read_line(&mut String::new()).unwrap();
        println!("runs from: {}", this_exe().unwrap().display());
    }

    #[test]
    fn a_bundle_that_is_not_one_complete_home_installs_nothing() {
        let t = tempfile::tempdir().unwrap();
        let stage = t.path().join("stage");
        let top = stage.join("h");
        std::fs::create_dir_all(&top).unwrap();
        home(&top, "0.2.0", &[(exe_name(), b"exe")]);
        std::fs::write(top.join("smuggled"), b"not in the manifest").unwrap();
        let bundle = t.path().join(if cfg!(windows) { "b.zip" } else { "b.tar.gz" });
        let mut cmd = std::process::Command::new(system_tar().unwrap());
        cmd.arg(if cfg!(windows) { "-a" } else { "-z" });
        assert!(cmd.arg("-c").arg("-f").arg(&bundle).arg("-C").arg(&stage).arg("h").status().unwrap().success());
        let root = Root(t.path().join("root"));
        assert!(install_bundle(&root, &bundle).is_err());
        assert!(root.installed().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_out_of_the_version_refuses_it() {
        let t = tempfile::tempdir().unwrap();
        home(t.path(), "0.1.0", &[(exe_name(), b"exe")]);
        std::os::unix::fs::symlink("/etc/passwd", t.path().join("passwd")).unwrap();
        assert!(verify_home(t.path()).unwrap_err().to_string().contains("outside"));
    }

    /// B47 (FR-20.126): the five lines are read from a home's HOME.json beside what the manifest says,
    /// none in a home from before B47; the fourth refuses a person's way back to an older version.
    #[test]
    fn the_five_lines_are_read_and_the_fourth_refuses_a_way_back_to_an_older_version() {
        let t = tempfile::tempdir().unwrap();
        let text = r#"{"name":"lgr-server","version":"1.2.0","target":"x","files":1,"bytes":0,"apiKnowsStandby":false,"oldestSupervisor":"1.2.0","oldestApi":"1.2.0","readsBack":"1.1.0","oldestDesktop":null}"#;
        std::fs::write(t.path().join(MANIFEST), text).unwrap();
        let lines = ReleaseLines::read(t.path()).unwrap();
        assert_eq!(lines, ReleaseLines { api_knows_standby: Some(false), oldest_supervisor: Some("1.2.0".into()), oldest_api: Some("1.2.0".into()), reads_back: Some("1.1.0".into()), oldest_desktop: None });
        assert_eq!(lines.back_refused("1.2.0", "1.1.0"), None);
        assert_eq!(lines.back_refused("1.2.0", "1.1.5"), None);
        assert!(lines.back_refused("1.2.0", "1.0.9").unwrap().starts_with("1.2.0 writes what versions older than 1.1.0 cannot read, and 1.0.9 is older"));
        // A home from before B47 says none: its way back is as built.
        std::fs::write(t.path().join(MANIFEST), r#"{"name":"lgr-server","version":"1.2.0","target":"x","files":1,"bytes":0}"#).unwrap();
        assert_eq!(ReleaseLines::read(t.path()).unwrap(), ReleaseLines::default());
        assert_eq!(ReleaseLines::default().back_refused("1.2.0", "0.0.1"), None);
    }

    /// B47 mend 4 (findings 4 and 2): while a return is not judged, `update settle` and `update back`
    /// refuse, as B46 refuses a settle during a watch, and `update back`'s words stay true; judged,
    /// both are open again. A later version confirmed, by an update or a later way back, ends the
    /// return's record, kept as history, and its alarm.
    #[test]
    fn a_return_not_judged_refuses_settle_and_back_and_a_later_confirmation_ends_its_record() {
        let open = UpdateState {
            current: "1.1.0".into(),
            last_known_good: "1.1.0".into(),
            previous: "1.0.0".into(),
            confirmation: Some(Confirmation { version: "1.1.0".into(), at: 5, ..Default::default() }),
            ..Default::default()
        };
        assert_eq!(open.back_to(), Ok("1.0.0".to_string()));
        let mark = GoingBack { left: "1.1.0".into(), to: "1.0.0".into(), at: 10, by: "person:x".into(), reason: "r".into(), ask: None, over: None, by_restart: false };
        let returned = open.going_back_marked(mark.clone()).returned_to_left(&mark, "its API exited 3 times within 10 minutes", 20);
        assert!(returned.return_pending().is_some());
        let back = returned.back_to().unwrap_err().said;
        assert!(back.contains("returning to 1.1.0 by itself: its start is not yet judged"), "{back}");
        let settle = returned.clone().settle(30, "person:x").unwrap_err();
        assert!(settle.contains("its start is not yet judged"), "{settle}");
        // Judged: both open again.
        let judged = returned.return_judged(20, Ok(()), 40);
        assert_eq!(judged.back_to(), Ok("1.0.0".to_string()));
        assert_eq!(judged.clone().settle(50, "person:x"), Ok(Settle::Now));
        // A later version confirmed: the record ends, kept as history, and its alarm.
        let failed = returned.return_judged(20, Err("it has not been running for 180 seconds".into()), 40);
        assert!(failed.return_live().is_some_and(Returned::person_needed));
        let attempt = Attempt { version: "1.2.0".into(), from: "1.1.0".into(), at: 60, by: "package".into() };
        let trying = UpdateState { current: "1.2.0".into(), attempting: Some(attempt.clone()), ..failed.clone() };
        assert!(trying.return_live().is_some(), "not before the confirmation");
        let after = confirmed(&trying, &attempt);
        assert!(after.return_live().is_none());
        let r = after.returned.clone().unwrap();
        assert!(!r.person_needed() && r.ended.as_ref().is_some_and(|e| e.why.contains("1.2.0 was confirmed")), "{r:?}");
        // A later way back made, the same.
        let again = GoingBack { at: 70, ..mark };
        let made = judged.going_back_marked(again.clone()).back_made(&again, 80);
        assert!(made.return_live().is_none() && made.returned.is_some());
    }

    /// B47 mend 5 (F3): while nothing runs and the run that restarts the return has an end (the helper's
    /// unit on Linux), the status says until when, and that after it only the service's next start
    /// restarts it; a new restart, or another version seen running, drops it (that version's supervisor
    /// wakes a later run, with no end); with no end it says so as before.
    #[test]
    fn a_return_retried_while_nothing_runs_says_until_when_and_what_comes_after() {
        let open = UpdateState { current: "1.1.0".into(), last_known_good: "1.1.0".into(), previous: "1.0.0".into(), ..Default::default() };
        let mark = GoingBack { left: "1.1.0".into(), to: "1.0.0".into(), at: 10, by: "person:x".into(), reason: "r".into(), ask: None, over: None, by_restart: false };
        let returned = open.going_back_marked(mark.clone()).returned_to_left(&mark, "its API exited 3 times within 10 minutes", 20);
        let refused = returned.return_restarted(20, 30, "no version runs, and the restart for it was refused (bus)");
        let waits = refused.return_waits(20, Some(1_766_224_800));
        let said = waits.return_live().unwrap().said();
        assert!(said.contains("does not run it yet: no version runs, and the restart for it was refused (bus); the update helper restarts the service for it, every 16 minutes at most, until 2025-12-20T10:00:00Z (the end of its run)"), "{said}");
        assert!(said.contains("only at the next start of the service: a restart of the machine, or a person's `sudo systemctl start lgr-server`"), "{said}");
        // A run with no end (Windows): as before.
        let said = refused.return_waits(20, None).return_live().unwrap().said();
        assert!(said.contains("the service is restarted for it again, every 16 minutes at most (1 restart(s) so far)") && !said.contains("until"), "{said}");
        // The next restart, or another version seen running, drops it.
        assert_eq!(waits.return_restarted(20, 90, "no version runs").returned.unwrap().retried_until, None);
        assert_eq!(waits.return_seen(20, "1.0.0 runs instead").returned.unwrap().retried_until, None);
    }

    /// B47 (row 91): the state counts every way back it records, the helper's own and a person's, keeps
    /// the names of the asks it took, and acknowledges a copy, or an ask that names a version that does
    /// not run, without acting on it.
    #[test]
    fn ways_back_are_counted_and_a_copy_of_an_ask_is_not_acted_on() {
        let s = apply(&state("1.0.0", "1.0.0"), "1.1.0", &Plan::Attempt { from: "1.0.0".into() }, "helper");
        let back = rolled_back(&s, s.attempting.as_ref().unwrap(), "it did not run cleanly");
        assert_eq!(back.ways_back, 1);
        let open = confirmed(&s, s.attempting.as_ref().unwrap());
        assert_eq!(open.ask_verdict("ask-1", "1.1.0"), Ok(()));
        assert!(open.ask_verdict("ask-1", "1.0.0").unwrap_err().said.contains("goes back from 1.0.0, and 1.1.0 runs"));
        let mark = GoingBack { left: "1.1.0".into(), to: "1.0.0".into(), at: 1, by: "page:admin".into(), reason: "r".into(), ask: Some("ask-1".into()), over: None, by_restart: false };
        let marked = open.going_back_marked(mark.clone());
        assert_eq!((marked.ways_back, marked.asks_taken.clone()), (1, vec!["ask-1".to_string()]));
        // The return: the mark ends, the ask's name stays, and a copy of it is acknowledged.
        let returned = marked.returned_to_left(&mark, "it did not run", 2);
        assert_eq!(returned.current, "1.1.0");
        assert!(returned.ask_verdict("ask-1", "1.1.0").unwrap_err().said.contains("taken already"));
        let mut many = open.clone();
        for n in 0..ASKS_KEPT + 3 {
            many.take_ask(&format!("a{n}"));
        }
        assert_eq!((many.asks_taken.len(), many.asks_taken[0].as_str()), (ASKS_KEPT, "a3"));
        // A state written before B47 reads with none of it, and one with none writes none of its keys.
        let old: UpdateState = serde_json::from_str(r#"{"current":"1.0.0","lastKnownGood":"1.0.0"}"#).unwrap();
        assert_eq!((old.ways_back, old.going_back.clone(), old.returned.clone(), old.asks_taken.len()), (0, None, None, 0));
        let text = serde_json::to_string(&old).unwrap();
        assert!(!text.contains("waysBack") && !text.contains("goingBack") && !text.contains("asksTaken"), "{text}");
    }

    #[test]
    fn two_updates_never_interleave() {
        let t = tempfile::tempdir().unwrap();
        let root = Root(t.path().to_path_buf());
        let held = Lock::take(&root, std::time::Duration::ZERO).unwrap();
        assert!(Lock::take(&root, std::time::Duration::from_millis(300)).is_err());
        drop(held);
        // ⚠ Not at once: on Linux a process another test starts at that moment holds the lock's
        // file until its `exec`, and the lock with it.
        assert!(Lock::take(&root, std::time::Duration::from_secs(10)).is_ok());
    }
}
