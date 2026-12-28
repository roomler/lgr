use super::*;

const S: fn(u64) -> Duration = Duration::from_secs;

/// The keeper over a script of (at, installer, till): every act that is not a wait, and when.
fn acts(script: &[(u64, bool, bool)]) -> Vec<(u64, Act)> {
    let mut w = Watch::default();
    script.iter().map(|&(at, installer, till)| (at, w.step(installer, till, S(at)))).filter(|(_, a)| *a != Act::Wait).collect()
}

/// Every second up to `to`, as `see` says.
fn seconds(to: u64, see: impl Fn(u64) -> (bool, bool)) -> Vec<(u64, Act)> {
    acts(&(0..=to).map(|at| (at, see(at).0, see(at).1)).collect::<Vec<_>>())
}

#[test]
fn the_keeper_waits_for_the_installer_and_then_for_the_till() {
    // The installer 4 s, its restart of the app 2 s later. A till seen beside the installer ends nothing: it may still hang.
    assert_eq!(seconds(6, |at| (at < 4, at >= 6)), [(6, Act::Done)]);
    assert_eq!(seconds(6, |at| (at < 6, at >= 3)), [(6, Act::Done)]);
}

#[test]
fn an_installer_that_ends_with_no_till_gets_one_once() {
    // Ended by itself at 3 s: the till it starts has 10 s; then the keeper's own; then the person is told.
    assert_eq!(seconds(13, |at| (at < 3, false)), [(13, Act::StartTill)]);
    assert_eq!(seconds(43, |at| (at < 3, false)), [(13, Act::StartTill), (43, Act::Say)]);
    assert_eq!(seconds(15, |at| (at < 3, at >= 15)), [(13, Act::StartTill), (15, Act::Done)]);
}

#[test]
fn an_installer_that_hangs_is_ended_and_a_till_started_at_once() {
    assert_eq!(seconds(121, |at| (at <= 120, false)), [(120, Act::EndInstaller), (121, Act::StartTill)]);
    // With the new version open already, nothing is started beside it.
    assert_eq!(seconds(121, |at| (at <= 120, true)), [(120, Act::EndInstaller), (121, Act::Done)]);
    // One that cannot be ended: said, not waited for.
    assert_eq!(seconds(125, |_| (true, false)), [(120, Act::EndInstaller), (125, Act::Say)]);
}

fn folder(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("lgr-1752-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn the_apps_file_is_left_whole_whatever_the_installer_left() {
    let d = folder("mend");
    let (app, mine) = (d.join("app.exe"), d.join("mine.exe"));
    let put = |bytes: &[u8]| std::fs::write(&app, bytes).unwrap();
    std::fs::write(&mine, b"before").unwrap();
    let is_new = |p: &Path| std::fs::read(p).unwrap() == b"the new one";

    put(b"before");
    assert_eq!(mend(&app, &mine, |_| panic!("nothing to prove")), Ok(Put::Before));
    put(b"the new one");
    assert_eq!(mend(&app, &mine, is_new), Ok(Put::New));
    // Torn, of the same length too, or gone.
    for torn in [&b"the n"[..], b"befXXX", b""] {
        put(torn);
        assert_eq!(mend(&app, &mine, is_new), Ok(Put::Back), "{torn:?}");
        assert_eq!(std::fs::read(&app).unwrap(), b"before");
    }
    std::fs::remove_file(&app).unwrap();
    assert_eq!(mend(&app, &mine, is_new), Ok(Put::Back));
    assert_eq!(std::fs::read(&app).unwrap(), b"before");
    assert!(mend(&app, &d.join("none.exe"), is_new).is_err());
    assert_eq!(std::fs::read_dir(&d).unwrap().count(), 2, "nothing left behind");
    std::fs::remove_dir_all(&d).unwrap();
}

#[test]
fn only_the_installers_this_shell_keeps_are_its_own() {
    let tail = crate::install::rollback_tail().unwrap();
    assert_eq!(installs(&format!("candidate_0.1.1014{tail}")), Some("0.1.1014"));
    assert_eq!(installs(&format!("last-good_0.1.18{tail}")), Some("0.1.18"));
    for other in ["LGR.Desktop_0.1.1014_x64-setup.exe", "candidate_x_x64-setup.exe", "candidate_0.1.1014_x64-setup.exe.part", "lgr-desktop.exe", EXE] {
        assert_eq!(installs(other), None, "{other}");
    }
    // ⚠ The installer closes the app by its file's name, whatever its folder.
    assert_ne!(EXE, format!("{}.exe", env!("CARGO_PKG_NAME")));
}

/// A program of this PC under an installer's name: found by its folder and its name alone, and ended.
#[test]
fn an_installer_at_work_is_found_and_can_be_ended() {
    let (d, other) = (folder("work"), folder("other"));
    let name = format!("candidate_9.9.9{}", crate::install::rollback_tail().unwrap());
    let ping = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/PING.EXE");
    std::fs::copy(ping, d.join(&name)).unwrap();
    assert_eq!(at_work(&d), []);
    let mut child = std::process::Command::new(d.join(&name)).args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
    assert_eq!(at_work(&d), [(child.id(), "9.9.9".to_string())]);
    assert_eq!(at_work(&other), [], "a person's own, from another folder");
    assert!(procs::age(child.id()).unwrap() < S(20));
    // ⚠ The version it installs stays, whatever else holds: its file is in place.
    let log = Logger::new(d.join("logs"));
    assert!(!leaves(&d, "9.9.9", &log));
    procs::end(child.id());
    child.wait().unwrap();
    assert_eq!(at_work(&d), []);
    assert!(!leaves(&d, "1.0.0", &log), "none runs: the start goes on");
    for d in [d, other] {
        std::fs::remove_dir_all(d).unwrap();
    }
}

#[test]
fn the_keeper_speaks_the_four_languages() {
    let all = ["en", "bg", "de", "mk"].map(|l| words(l, "en"));
    for (i, w) in all.iter().enumerate() {
        for text in [&w.title, &w.text, &w.stuck] {
            assert!(text.contains("LGR Desktop") && !["title", "text", "stuck"].contains(&text.as_str()), "{text}");
        }
        assert!(all[..i].iter().all(|o| o != w));
    }
    assert_eq!(words("", "bg"), all[1]);
}

/// Where the pieces above stand. ⚠ Each order is the mend: an installer never starts without its keeper made, and
/// a shell looks for an installer before it counts as a start, waits for another, or opens anything.
#[test]
fn a_shell_leaves_before_it_is_a_start_and_every_installer_has_its_keeper() {
    let main = include_str!("main.rs").replace("\r\n", "\n");
    let body = &main[main.find("\nfn main() {").unwrap()..];
    let at = |s: &str, what: &str| s.find(what).unwrap_or_else(|| panic!("{what}"));
    let look = at(body, "if leaves_for_an_installer() || (keeper::alone() && leaves_for_an_installer()) {\n            return;");
    assert!(at(body, "std::process::exit(keeper::run(&own[1..]))") < look && look < at(body, "\n    start_guard();"));
    let setup = &body[at(body, ".setup(move |app| {")..];
    let again = at(setup, "if leaves_for_an_installer() {\n                std::process::exit(0);");
    for later in ["restore_refusal(", "start_install::begin(", "open_the_till(", "restore_master_pin("] {
        assert!(again < at(setup, later), "{later}");
    }
    let install = include_str!("install.rs").replace("\r\n", "\n");
    let spawn = &install[at(&install, "pub fn spawn_installer_if(")..];
    assert!(at(spawn, "keeper::prepare(dir)") < at(spawn, "command.spawn()") && at(spawn, "if !mine() {") < at(spawn, "keeper::begin("));
    let guard = &main[at(&main, "\nfn start_guard_inner() {")..];
    assert!(at(guard, "keeper::prepare(&dir)") < at(guard, "rollback::run_installer(") && at(guard, "rollback::run_installer(") < at(guard, "keeper::begin("));
}

/// ⚠ A second start may reach the first before `setup` has made its state: asked for there, the first one ends.
#[test]
fn a_second_start_that_comes_before_the_state_waits_for_it() {
    let main = include_str!("main.rs").replace("\r\n", "\n");
    assert!(main.contains("init(|app, argv, _cwd| second_start(app, argv))"));
    let second = &main[main.find("\nfn second_start(").unwrap()..];
    let second = &second[..second.find("\n}\n").unwrap()];
    assert!(second.contains("let Some(st) = app.try_state::<AppState>() else {") && !second.contains("app.state::<"));
    let setup = &main[main.find(".setup(move |app| {").unwrap()..];
    assert!(setup.find("app.manage(st);").unwrap() < setup.find("second_start(&handle, argv);").unwrap());
}

/// The installer's own guard: in the package, before the template's close and copy, and never left on.
#[test]
fn the_installer_guards_the_apps_file_before_it_closes_the_app() {
    let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    assert_eq!(conf["bundle"]["windows"]["nsis"]["installerHooks"], "windows/installer-hooks.nsh");
    let hooks = include_str!("../windows/installer-hooks.nsh").replace("\r\n", "\n");
    let part = |from: &str, to: &str| {
        let a = hooks.find(from).unwrap();
        hooks[a..a + hooks[a..].find(to).unwrap()].to_string()
    };
    let pre = part("!macro NSIS_HOOK_PREINSTALL", "!macroend");
    assert!(pre.find("LGR_TAKE_GUARD").unwrap() < pre.find("KillProcessCurrentUser").unwrap());
    assert!(part("!macro LGR_TAKE_GUARD", "!macroend").contains("i 0x80000000, i 2, p 0, i 3,"), "reads, and lets others only write");
    for end in [part("!macro NSIS_HOOK_POSTINSTALL", "!macroend"), part("Function .onInstFailed", "FunctionEnd"), pre] {
        assert!(end.contains("LGR_LET_GO"));
    }
}
