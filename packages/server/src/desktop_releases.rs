//! The desktop release a master keeps for its tills (FR-20.56, plan step P2-7).
//!
//! Every 6 hours, and as soon as the master is registered, the supervisor asks global which desktop
//! release is current (`/api/node/v1/desktop-release`, with its node token). It downloads the files
//! it does not have yet through the public download endpoint, into
//! `<data>/desktop-releases/<version>/`, and writes that version's `release.json`. `current.json`
//! names the version only once every file of it is whole. The API (`release-cache.ts`) serves the
//! tills from there, so they stay current with the internet down, and the GitHub token never leaves
//! global.
//!
//! #1471 (item 2): beside it, the ways back global names (`wayBack`: the published releases before the
//! offered one, the Windows updater installer and its signature), each in its own version's
//! directory with its own `release.json`, and named in `current.json` (`wayBack`). A till fetches the
//! installer of the version it runs from here by version before it installs (`keep_the_way_back`):
//! before, a master served only the version it offered, and that fetch was answered 404.
//!
//! ⚠ Nothing here is a trust boundary. Each till verifies the updater signature against a key pinned
//! in its own binary, whoever served the file. What this module guards is the shop's disk: names,
//! sizes and paths are checked before anything is written.

use anyhow::{bail, Context, Result};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::https::Https;
use crate::node_key::NodeKey;
use crate::register;
use crate::supervisor::Registrar;
use crate::uplink::Status;

/// No desktop release file is larger; one that is, is not a desktop release file.
const MAX_FILE: u64 = 512 << 20;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
pub const EVERY: Duration = Duration::from_secs(6 * 60 * 60);

/// #1471, mend 1: how long the ways back may hold the switch to the offered release. They are kept before it, so that
/// no till is offered a version while the way back it fetches by version is not here; but one download that stalls
/// would otherwise hold every till off the offered release for the 15 minutes a file may take
/// (`DOWNLOAD_TIMEOUT`), each, on every look. Two Windows installers come down a slow shop line well within this; what
/// is not kept by then is fetched right after the switch, and `current.json` names it once it is whole.
const WAY_BACK_BEFORE_SWITCH: Duration = Duration::from_secs(3 * 60);

/// #1471, mend 1: at most this many ways back are kept, whatever global names. Mirrors `DESKTOP_WAY_BACK_KEPT`
/// (`packages/services/src/biz/desktop/release-download.ts`): change both together.
const WAY_BACK_KEPT: usize = 2;

/// #1471, mend 1: the targets whose way back a master keeps: only where a till's crash loop re-runs a kept installer,
/// Windows' per-user NSIS installer (`packages/desktop/src-tauri/src/install.rs#rollback_tail`, `None` elsewhere: a
/// macOS till never fetches one). Mirrors `DESKTOP_WAY_BACK_TARGETS` in `release-download.ts`: change both together.
const WAY_BACK_TARGETS: &[&str] = &["windows-x86_64"];

pub fn root(data: &Path) -> PathBuf {
    data.join("desktop-releases")
}

fn valid_version(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3 && parts.iter().all(|p| (1..=4).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()))
}

fn valid_name(n: &str) -> bool {
    (1..=200).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) && n != "." && n != ".."
}

fn write_atomic(file: &Path, text: &str) -> Result<()> {
    crate::config::write_durable(file, text.as_bytes(), 0o644)
}

/// One look: `Some(version)` when that release is now whole on disk, `None` when global offers none.
pub async fn sync_once(data: &Path, client: &Https, server: &str, token: &str) -> Result<Option<String>> {
    sync_within(data, client, server, token, WAY_BACK_BEFORE_SWITCH).await
}

/// `sync_once`, with the time the ways back may hold the switch (tests shorten it).
async fn sync_within(data: &Path, client: &Https, server: &str, token: &str, before_switch: Duration) -> Result<Option<String>> {
    let (status, release) = client.json("GET", &format!("{server}/api/node/v1/desktop-release"), Some(token), None).await?;
    if status == 204 {
        return Ok(None);
    }
    if status != 200 {
        bail!("global answered {status} for the desktop release");
    }
    let version = release["version"].as_str().unwrap_or_default().to_string();
    if !valid_version(&version) {
        bail!("global named no valid desktop version ({version:?})");
    }
    let files = listed_files(&release["files"])?;
    let base = root(data);
    let dir = base.join(&version);
    fetch_files(client, server, &version, &dir, &files, None).await?;
    // The manifest of this version, then the switch: `current.json` names only a version that is whole.
    let manifest = serde_json::json!({
        "version": version,
        "notes": release["notes"],
        "minVersion": release["minVersion"],
        "files": files.iter().map(|(n, s)| serde_json::json!({ "name": n, "size": s })).collect::<Vec<_>>(),
        "updater": release["updater"],
        "fetchedAt": now_rfc3339(),
    });
    write_atomic(&dir.join("release.json"), &serde_json::to_string_pretty(&manifest)?)?;
    let current = base.join("current.json");
    let before = std::fs::read_to_string(&current).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()).unwrap_or_default();
    // The version this one replaces stays one round, for a till still downloading it.
    let previous = match before["version"].as_str() {
        Some(v) if v != version => Some(v.to_string()),
        _ => before["previous"].as_str().map(String::from),
    };
    // #1471 (item 2): the ways back, kept BEFORE the switch, so that no till is offered `version` while the installer
    // of the version it runs, which it fetches from here by version before it installs, is not here yet. One that
    // cannot be kept is logged and does not hold the switch. Global leaving `wayBack` out (it could not ask GitHub)
    // keeps the ways back kept before.
    let kept_before: Vec<String> = before["wayBack"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str())
        .filter(|v| valid_version(v) && *v != version && base.join(v).join("release.json").is_file())
        .take(WAY_BACK_KEPT)
        .map(String::from)
        .collect();
    // A way back kept whole before stays named, through a failed look and while it is fetched again after the switch.
    let was_kept = |wb: &serde_json::Value| kept_before.iter().find(|v| Some(v.as_str()) == wb["version"].as_str()).cloned();
    let listed: Option<Vec<serde_json::Value>> = release["wayBack"].as_array().map(|l| l.iter().take(WAY_BACK_KEPT).cloned().collect());
    // Per way back, the version `current.json` names for it; and those the switch did not wait for.
    let mut named: Vec<Option<String>> = vec![];
    let mut after_switch: Vec<usize> = vec![];
    match &listed {
        None => named = kept_before.iter().cloned().map(Some).collect(),
        Some(list) => {
            // #1471, mend 1: the switch waits for them only so long; what is not kept by then comes after it.
            let deadline = tokio::time::Instant::now() + before_switch;
            for (i, wb) in list.iter().enumerate() {
                if tokio::time::Instant::now() >= deadline {
                    after_switch.push(i);
                    named.push(was_kept(wb));
                    continue;
                }
                match keep_way_back(client, server, &base, &version, wb, Some(deadline)).await {
                    Ok(v) => named.push(Some(v)),
                    Err(_) if tokio::time::Instant::now() >= deadline => {
                        after_switch.push(i);
                        named.push(was_kept(wb));
                    }
                    Err(e) => {
                        tracing::warn!("a desktop way back could not be kept: {e:#}");
                        named.push(was_kept(wb));
                    }
                }
            }
        }
    }
    let switch = |named: &[Option<String>]| -> Result<Vec<String>> {
        let way_back: Vec<String> = named.iter().flatten().cloned().collect();
        write_atomic(&current, &serde_json::json!({ "version": version, "previous": previous, "wayBack": way_back }).to_string())?;
        Ok(way_back)
    };
    let mut way_back = switch(&named)?;
    if let (Some(list), false) = (&listed, after_switch.is_empty()) {
        tracing::info!("desktop {version} is offered; {} way(s) back are fetched after the switch", after_switch.len());
        for i in after_switch {
            match keep_way_back(client, server, &base, &version, &list[i], None).await {
                Ok(v) => named[i] = Some(v),
                Err(e) => tracing::warn!("a desktop way back could not be kept: {e:#}"),
            }
        }
        // Named once it is whole: `current.json` again, with the offered release unchanged.
        way_back = switch(&named)?;
    }
    let mut keep: Vec<&str> = way_back.iter().map(String::as_str).collect();
    keep.extend(previous.as_deref());
    prune(&base, &version, &keep);
    Ok(Some(version))
}

fn now_rfc3339() -> String {
    time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339).unwrap_or_default()
}

/// The files global lists for a release, each name and size checked before anything is written.
fn listed_files(list: &serde_json::Value) -> Result<Vec<(String, u64)>> {
    let mut files = vec![];
    for f in list.as_array().into_iter().flatten() {
        let name = f["name"].as_str().unwrap_or_default();
        let size = f["size"].as_u64().unwrap_or(u64::MAX);
        if !valid_name(name) || size > MAX_FILE {
            bail!("global listed a file this master will not keep: {name:?} ({size} bytes)");
        }
        files.push((name.to_string(), size));
    }
    Ok(files)
}

/// Each file not on disk at its listed size yet, from global's public download page (no token goes with it). By
/// `deadline` when one is set: a download still running then is ended, its part-file removed.
async fn fetch_files(client: &Https, server: &str, version: &str, dir: &Path, files: &[(String, u64)], deadline: Option<tokio::time::Instant>) -> Result<()> {
    std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    for (name, size) in files {
        let dest = dir.join(name);
        if std::fs::metadata(&dest).map(|m| m.len()).ok() == Some(*size) {
            continue;
        }
        let timeout = match deadline {
            Some(d) => {
                let left = d.saturating_duration_since(tokio::time::Instant::now());
                if left.is_zero() {
                    bail!("no time was left for {name}");
                }
                left.min(DOWNLOAD_TIMEOUT)
            }
            None => DOWNLOAD_TIMEOUT,
        };
        let got = client.download(&format!("{server}/api/desktop/download/{version}/{name}"), None, &dest, *size, timeout).await?;
        if got != *size {
            let _ = std::fs::remove_file(&dest);
            bail!("{name} came as {got} bytes, not the {size} global listed");
        }
    }
    Ok(())
}

/// #1471 (item 2): one way back global names, whole on disk: its files fetched (the updater installer of each target in
/// `WAY_BACK_TARGETS` and its signature, the release's bytes unchanged) and its `release.json` written once they are. A
/// version kept already, the one offered before with every file of it, keeps what its manifest lists, and gains what it
/// lacked.
async fn keep_way_back(client: &Https, server: &str, base: &Path, current: &str, wb: &serde_json::Value, deadline: Option<tokio::time::Instant>) -> Result<String> {
    let version = wb["version"].as_str().unwrap_or_default().to_string();
    if !valid_version(&version) || version == current {
        bail!("global named no valid way back ({version:?})");
    }
    // Mend 1: only a target that goes back, and only its installer and that installer's signature.
    let targets: Vec<(&String, &serde_json::Value)> = wb["updater"].as_object().into_iter().flatten().filter(|(p, _)| WAY_BACK_TARGETS.contains(&p.as_str())).collect();
    let wanted: Vec<String> = targets.iter().filter_map(|(_, u)| u["file"].as_str()).flat_map(|f| [f.to_string(), format!("{f}.sig")]).collect();
    let files: Vec<(String, u64)> = listed_files(&wb["files"])?.into_iter().filter(|(n, _)| wanted.contains(n)).collect();
    if files.is_empty() {
        bail!("global named no file of {version} for a target that goes back");
    }
    let dir = base.join(&version);
    fetch_files(client, server, &version, &dir, &files, deadline).await?;
    let manifest_path = dir.join("release.json");
    let mut manifest = std::fs::read_to_string(&manifest_path)
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .filter(|m| m["version"].as_str() == Some(version.as_str()))
        .unwrap_or_else(|| serde_json::json!({ "version": version, "notes": null, "minVersion": null, "files": [], "updater": {} }));
    let mut listed: Vec<serde_json::Value> = manifest["files"].as_array().cloned().unwrap_or_default();
    for (name, size) in &files {
        listed.retain(|f| f["name"].as_str() != Some(name.as_str()));
        listed.push(serde_json::json!({ "name": name, "size": size }));
    }
    manifest["files"] = listed.into();
    if !manifest["updater"].is_object() {
        manifest["updater"] = serde_json::json!({});
    }
    for (platform, u) in targets {
        manifest["updater"][platform] = u.clone();
    }
    manifest["fetchedAt"] = now_rfc3339().into();
    write_atomic(&manifest_path, &serde_json::to_string_pretty(&manifest)?)?;
    Ok(version)
}

/// Keep the current version, the one before it and the ways back; anything else in the directory goes.
fn prune(base: &Path, current: &str, keep: &[&str]) {
    let Ok(entries) = std::fs::read_dir(base) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if e.path().is_dir() && valid_version(&name) && name != current && !keep.contains(&name.as_str()) {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// For as long as the supervisor runs: a look every 6 hours, and as soon as a registration wakes it.
pub async fn run(registrar: Arc<Registrar>, status: Status, every: Duration) {
    loop {
        if let Some(reg) = register::current(&registrar.data) {
            let result = async {
                let key = NodeKey::load_or_create(&registrar.data)?;
                let token = register::fetch_token(&reg.server, &reg.node_id, &key, &registrar.client).await?;
                sync_once(&registrar.data, &registrar.client, &reg.server, &token).await
            }
            .await;
            let now = time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339).unwrap_or_default();
            let value = match result {
                Ok(Some(version)) => serde_json::json!({ "version": version, "checkedAt": now }),
                Ok(None) => serde_json::json!({ "version": null, "checkedAt": now, "note": "global offers no desktop release" }),
                Err(e) => {
                    tracing::warn!("the desktop release could not be fetched: {e:#}");
                    let mut v = status.lock().unwrap().clone();
                    v["error"] = format!("{e:#}").into();
                    v["checkedAt"] = now.into();
                    v
                }
            };
            *status.lock().unwrap() = value;
        }
        tokio::select! {
            _ = tokio::time::sleep(every) => {}
            _ = registrar.wake.notified() => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::https::testkit;

    #[test]
    fn names_and_versions_are_checked_before_anything_is_written() {
        assert!(valid_version("0.1.6") && valid_version("10.20.3000"));
        assert!(!valid_version("0.1") && !valid_version("0.1.6-beta") && !valid_version("../1.2"));
        assert!(valid_name("LGR.Desktop_0.1.6_x64-setup.exe") && valid_name("LGR.Desktop_0.1.6_x64-setup.exe.sig"));
        assert!(!valid_name("..") && !valid_name("a/b") && !valid_name("a\\b") && !valid_name(""));
    }

    fn release(version: &str, setup_size: u64) -> serde_json::Value {
        serde_json::json!({
            "version": version,
            "notes": "fixes",
            "minVersion": null,
            "files": [{ "name": format!("LGR.Desktop_{version}_x64-setup.exe"), "size": setup_size }, { "name": format!("LGR.Desktop_{version}_x64-setup.exe.sig"), "size": 4 }],
            "updater": { "windows-x86_64": { "file": format!("LGR.Desktop_{version}_x64-setup.exe"), "signature": "c2ln" } },
        })
    }

    #[tokio::test]
    async fn a_release_is_kept_whole_once_and_only_the_last_two_stay() {
        let dir = tempfile::tempdir().unwrap();
        let offered = Arc::new(std::sync::Mutex::new(release("1.2.3", 10)));
        let downloads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (o, d) = (offered.clone(), downloads.clone());
        let server = testkit::global(move |method, path| {
            if path == "/api/node/v1/desktop-release" {
                return (200, o.lock().unwrap().to_string().into_bytes());
            }
            if method == "GET" && path.starts_with("/api/desktop/download/") {
                d.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let n = if path.ends_with(".sig") { 4 } else { 10 };
                return (200, vec![b'x'; n]);
            }
            (404, b"{}".to_vec())
        })
        .await;
        let got = sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap();
        assert_eq!(got.as_deref(), Some("1.2.3"));
        let base = root(dir.path());
        assert_eq!(std::fs::metadata(base.join("1.2.3").join("LGR.Desktop_1.2.3_x64-setup.exe")).unwrap().len(), 10);
        let current: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(base.join("current.json")).unwrap()).unwrap();
        assert_eq!(current["version"], "1.2.3");
        let manifest: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(base.join("1.2.3").join("release.json")).unwrap()).unwrap();
        assert_eq!(manifest["updater"]["windows-x86_64"]["signature"], "c2ln");
        assert_eq!(downloads.load(std::sync::atomic::Ordering::SeqCst), 2);

        // Nothing is fetched twice.
        sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap();
        assert_eq!(downloads.load(std::sync::atomic::Ordering::SeqCst), 2);

        // Two newer versions: the oldest goes, the previous stays.
        *offered.lock().unwrap() = release("1.2.4", 10);
        sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap();
        *offered.lock().unwrap() = release("1.2.5", 10);
        sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap();
        let mut kept: Vec<String> = std::fs::read_dir(&base).unwrap().flatten().filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().to_string()).collect();
        kept.sort();
        assert_eq!(kept, vec!["1.2.4".to_string(), "1.2.5".to_string()]);
    }

    fn way_back(version: &str) -> serde_json::Value {
        let setup = format!("LGR.Desktop_{version}_x64-setup.exe");
        serde_json::json!({
            "version": version,
            "files": [{ "name": setup, "size": 7 }, { "name": format!("{setup}.sig"), "size": 4 }],
            "updater": { "windows-x86_64": { "file": setup, "signature": "b2xk" } },
        })
    }

    fn current_json(base: &Path) -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(base.join("current.json")).unwrap()).unwrap()
    }

    /// #1471 (item 2): a till fetches the installer of the version it runs from its master by version.
    #[tokio::test]
    async fn the_ways_back_global_names_are_kept_whole_beside_the_release_and_named_in_current() {
        let dir = tempfile::tempdir().unwrap();
        let offered = Arc::new(std::sync::Mutex::new(release("1.2.5", 10)));
        let fail_old = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (o, f) = (offered.clone(), fail_old.clone());
        let server = testkit::global(move |method, path| {
            if path == "/api/node/v1/desktop-release" {
                return (200, o.lock().unwrap().to_string().into_bytes());
            }
            if method == "GET" && path.starts_with("/api/desktop/download/1.2.3/") && f.load(std::sync::atomic::Ordering::SeqCst) {
                return (502, b"{}".to_vec());
            }
            if method == "GET" && path.starts_with("/api/desktop/download/") {
                // The releases offered are 10 bytes, the older ways back 7.
                let n = if path.ends_with(".sig") { 4 } else if path.contains("/1.2.5/") || path.contains("/1.2.6/") { 10 } else { 7 };
                return (200, vec![b'x'; n]);
            }
            (404, b"{}".to_vec())
        })
        .await;
        let base = root(dir.path());

        // Global names two ways back: each is whole on disk, with its manifest, and named in `current.json`.
        offered.lock().unwrap()["wayBack"] = serde_json::json!([way_back("1.2.4"), way_back("1.2.3")]);
        sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap();
        for v in ["1.2.4", "1.2.3"] {
            let setup = format!("LGR.Desktop_{v}_x64-setup.exe");
            assert_eq!(std::fs::metadata(base.join(v).join(&setup)).unwrap().len(), 7);
            assert_eq!(std::fs::metadata(base.join(v).join(format!("{setup}.sig"))).unwrap().len(), 4);
            let m: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(base.join(v).join("release.json")).unwrap()).unwrap();
            assert_eq!(m["version"], v);
            assert_eq!(m["files"].as_array().unwrap().len(), 2);
            assert_eq!(m["updater"]["windows-x86_64"]["signature"], "b2xk");
        }
        assert_eq!(current_json(&base), serde_json::json!({ "version": "1.2.5", "previous": null, "wayBack": ["1.2.4", "1.2.3"] }));

        // Global could not list them (`wayBack` left out): the ways back kept stay.
        offered.lock().unwrap().as_object_mut().unwrap().remove("wayBack");
        sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap();
        assert_eq!(current_json(&base)["wayBack"], serde_json::json!(["1.2.4", "1.2.3"]));

        // A way back whose files cannot be fetched now stays, when it was kept whole before.
        fail_old.store(true, std::sync::atomic::Ordering::SeqCst);
        std::fs::remove_file(base.join("1.2.3").join("LGR.Desktop_1.2.3_x64-setup.exe.sig")).unwrap();
        offered.lock().unwrap()["wayBack"] = serde_json::json!([way_back("1.2.4"), way_back("1.2.3")]);
        sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap();
        assert_eq!(current_json(&base)["wayBack"], serde_json::json!(["1.2.4", "1.2.3"]));
        fail_old.store(false, std::sync::atomic::Ordering::SeqCst);

        // A newer release: the one offered before keeps every file it had and gains what the way back lists; a way
        // back global no longer names goes.
        *offered.lock().unwrap() = release("1.2.6", 10);
        offered.lock().unwrap()["wayBack"] = serde_json::json!([way_back("1.2.5"), way_back("1.2.4")]);
        // The way back of 1.2.5 is its own installer at its own size.
        offered.lock().unwrap()["wayBack"][0]["files"][0]["size"] = 10.into();
        sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap();
        assert_eq!(current_json(&base), serde_json::json!({ "version": "1.2.6", "previous": "1.2.5", "wayBack": ["1.2.5", "1.2.4"] }));
        let m: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(base.join("1.2.5").join("release.json")).unwrap()).unwrap();
        assert_eq!(m["notes"], "fixes");
        assert_eq!(m["files"].as_array().unwrap().len(), 2);
        let mut kept: Vec<String> = std::fs::read_dir(&base).unwrap().flatten().filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().to_string()).collect();
        kept.sort();
        assert_eq!(kept, vec!["1.2.4".to_string(), "1.2.5".to_string(), "1.2.6".to_string()]);
    }

    /// What `current.json` named when a request came: its version and its ways back.
    fn named_now(base: &Path) -> (String, serde_json::Value) {
        let c: serde_json::Value = std::fs::read_to_string(base.join("current.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        (c["version"].as_str().unwrap_or_default().to_string(), c["wayBack"].clone())
    }

    /// #1471, mend 1: the order is the point. A till offered the new version fetches the installer of the one it runs
    /// from here by version; if `current.json` named the new version first, that fetch could come before it is here.
    #[tokio::test]
    async fn the_ways_back_are_kept_before_current_json_names_the_new_version() {
        let dir = tempfile::tempdir().unwrap();
        let base = root(dir.path());
        let offered = Arc::new(std::sync::Mutex::new(release("1.2.3", 10)));
        let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let (o, s, b) = (offered.clone(), seen.clone(), base.clone());
        let server = testkit::global(move |method, path| {
            if path == "/api/node/v1/desktop-release" {
                return (200, o.lock().unwrap().to_string().into_bytes());
            }
            if method == "GET" && path.starts_with("/api/desktop/download/1.2.2/") {
                s.lock().unwrap().push(named_now(&b).0);
            }
            if method == "GET" && path.starts_with("/api/desktop/download/") {
                let n = if path.ends_with(".sig") { 4 } else if path.contains("/1.2.2/") { 7 } else { 10 };
                return (200, vec![b'x'; n]);
            }
            (404, b"{}".to_vec())
        })
        .await;
        sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap();
        *offered.lock().unwrap() = release("1.2.4", 10);
        offered.lock().unwrap()["wayBack"] = serde_json::json!([way_back("1.2.2")]);
        sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap();
        // Its installer and its signature were fetched while `current.json` still offered 1.2.3.
        assert_eq!(*seen.lock().unwrap(), vec!["1.2.3".to_string(), "1.2.3".to_string()]);
        assert_eq!(current_json(&base), serde_json::json!({ "version": "1.2.4", "previous": "1.2.3", "wayBack": ["1.2.2"] }));
    }

    /// #1471, mend 1: a way back that stalls holds the switch only `before_switch`; it is fetched after the switch and
    /// named once whole, and a way back kept before stays named throughout.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_way_back_that_stalls_holds_the_switch_only_so_long_and_is_named_once_whole() {
        let dir = tempfile::tempdir().unwrap();
        let base = root(dir.path());
        let offered = Arc::new(std::sync::Mutex::new(release("1.2.3", 10)));
        offered.lock().unwrap()["wayBack"] = serde_json::json!([way_back("1.2.1")]);
        let stall = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let seen = Arc::new(std::sync::Mutex::new(Vec::<(String, serde_json::Value)>::new()));
        let (o, st, s, b) = (offered.clone(), stall.clone(), seen.clone(), base.clone());
        let server = testkit::global(move |method, path| {
            if path == "/api/node/v1/desktop-release" {
                return (200, o.lock().unwrap().to_string().into_bytes());
            }
            if method == "GET" && path == "/api/desktop/download/1.2.2/LGR.Desktop_1.2.2_x64-setup.exe" {
                s.lock().unwrap().push(named_now(&b));
                // The first time, the line stalls far past the time the switch waits.
                if st.swap(false, std::sync::atomic::Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(2_000));
                }
            }
            if method == "GET" && path.starts_with("/api/desktop/download/") {
                let n = if path.ends_with(".sig") { 4 } else if path.contains("/1.2.3/") || path.contains("/1.2.4/") { 10 } else { 7 };
                return (200, vec![b'x'; n]);
            }
            (404, b"{}".to_vec())
        })
        .await;
        let budget = Duration::from_millis(300);
        sync_within(dir.path(), &server.client, &server.url, "tok", budget).await.unwrap();
        assert_eq!(current_json(&base)["wayBack"], serde_json::json!(["1.2.1"]));

        *offered.lock().unwrap() = release("1.2.4", 10);
        offered.lock().unwrap()["wayBack"] = serde_json::json!([way_back("1.2.2"), way_back("1.2.1")]);
        sync_within(dir.path(), &server.client, &server.url, "tok", budget).await.unwrap();
        // First before the switch, cut at the budget; then after it, while `current.json` offered 1.2.4 and still
        // named the way back kept before.
        assert_eq!(
            *seen.lock().unwrap(),
            vec![("1.2.3".to_string(), serde_json::json!(["1.2.1"])), ("1.2.4".to_string(), serde_json::json!(["1.2.1"]))]
        );
        assert_eq!(current_json(&base), serde_json::json!({ "version": "1.2.4", "previous": "1.2.3", "wayBack": ["1.2.2", "1.2.1"] }));
        assert_eq!(std::fs::metadata(base.join("1.2.2").join("LGR.Desktop_1.2.2_x64-setup.exe")).unwrap().len(), 7);
        assert!(!base.join("1.2.2").join("LGR.Desktop_1.2.2_x64-setup.exe.part").exists());
    }

    /// #1471, mend 1: whatever global names, two ways back at most, and of each only the target that goes back after a
    /// crash loop (`install.rs#rollback_tail`: Windows' per-user installer).
    #[tokio::test]
    async fn at_most_two_ways_back_and_only_their_windows_installer_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let mut offered = release("1.2.5", 10);
        let mut first = way_back("1.2.4");
        first["files"].as_array_mut().unwrap().extend([
            serde_json::json!({ "name": "LGR.Desktop_1.2.4_aarch64.app.tar.gz", "size": 7 }),
            serde_json::json!({ "name": "LGR.Desktop_1.2.4_aarch64.app.tar.gz.sig", "size": 4 }),
        ]);
        first["updater"]["darwin-aarch64"] = serde_json::json!({ "file": "LGR.Desktop_1.2.4_aarch64.app.tar.gz", "signature": "bWFj" });
        offered["wayBack"] = serde_json::json!([first, way_back("1.2.3"), way_back("1.2.2")]);
        let body = offered.to_string();
        let asked = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let a = asked.clone();
        let server = testkit::global(move |_, path| {
            if path == "/api/node/v1/desktop-release" {
                return (200, body.clone().into_bytes());
            }
            a.lock().unwrap().push(path.to_string());
            (200, vec![b'x'; if path.ends_with(".sig") { 4 } else if path.contains("/1.2.5/") { 10 } else { 7 }])
        })
        .await;
        sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap();
        let base = root(dir.path());
        assert_eq!(current_json(&base)["wayBack"], serde_json::json!(["1.2.4", "1.2.3"]));
        assert!(!base.join("1.2.2").exists());
        assert!(asked.lock().unwrap().iter().all(|p| !p.contains("aarch64") && !p.contains("/1.2.2/")));
        assert!(!base.join("1.2.4").join("LGR.Desktop_1.2.4_aarch64.app.tar.gz").exists());
        let m: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(base.join("1.2.4").join("release.json")).unwrap()).unwrap();
        assert_eq!(m["files"].as_array().unwrap().len(), 2);
        assert_eq!(m["updater"].as_object().unwrap().keys().collect::<Vec<_>>(), vec!["windows-x86_64"]);
    }

    #[tokio::test]
    async fn a_way_back_global_names_badly_is_not_kept_and_holds_nothing_up() {
        let dir = tempfile::tempdir().unwrap();
        let mut offered = release("2.0.0", 10);
        let mut bad = way_back("1.9.9");
        bad["files"][0]["name"] = "../evil.exe".into();
        offered["wayBack"] = serde_json::json!([bad, { "version": "../1.0.0", "files": [] }, way_back("2.0.0")]);
        let body = offered.to_string();
        let server = testkit::global(move |_, path| {
            if path == "/api/node/v1/desktop-release" {
                return (200, body.clone().into_bytes());
            }
            (200, vec![b'x'; if path.ends_with(".sig") { 4 } else { 10 }])
        })
        .await;
        assert_eq!(sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap().as_deref(), Some("2.0.0"));
        let base = root(dir.path());
        assert_eq!(current_json(&base), serde_json::json!({ "version": "2.0.0", "previous": null, "wayBack": [] }));
        assert!(!base.join("1.9.9").join("release.json").exists());
        assert!(!dir.path().join("evil.exe").exists());
    }

    #[tokio::test]
    async fn a_file_that_does_not_match_its_size_never_becomes_current() {
        let dir = tempfile::tempdir().unwrap();
        let server = testkit::global(|_, path| {
            if path == "/api/node/v1/desktop-release" {
                // It claims 10 bytes and sends 11: more than the listed size is refused mid-stream.
                return (200, release("2.0.0", 10).to_string().into_bytes());
            }
            (200, vec![b'x'; 11])
        })
        .await;
        assert!(sync_once(dir.path(), &server.client, &server.url, "tok").await.is_err());
        assert!(!root(dir.path()).join("current.json").exists());
        assert!(!root(dir.path()).join("2.0.0").join("LGR.Desktop_2.0.0_x64-setup.exe").exists());
    }

    #[tokio::test]
    async fn no_release_offered_is_nothing_to_do() {
        let dir = tempfile::tempdir().unwrap();
        let server = testkit::global(|_, _| (204, vec![])).await;
        assert_eq!(sync_once(dir.path(), &server.client, &server.url, "tok").await.unwrap(), None);
    }
}
