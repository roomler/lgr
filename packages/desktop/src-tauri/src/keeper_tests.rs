use super::*;

const S: fn(u64) -> Duration = Duration::from_secs;

/// The keeper every second up to `to`, with (installer, till) as `see` says and each try at a till as `open` does:
/// every act that is not a wait, and when.
fn watched(to: u64, see: impl Fn(u64) -> (bool, bool), mut open: impl FnMut(u64) -> bool) -> Vec<(u64, Act)> {
    let (mut w, mut acts) = (Watch::default(), vec![]);
    for at in 0..=to {
        let act = w.step(see(at).0, see(at).1, S(at));
        if act == Act::StartTill {
            w.tried(open(at), S(at));
        }
        if act != Act::Wait {
            acts.push((at, act));
        }
    }
    acts
}

fn seconds(to: u64, see: impl Fn(u64) -> (bool, bool)) -> Vec<(u64, Act)> {
    watched(to, see, |_| true)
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
    // One that cannot be ended: said once. It goes in the end, and a till is started then.
    assert_eq!(seconds(140, |at| (at < 140, false)), [(120, Act::EndInstaller), (125, Act::Say), (140, Act::StartTill)]);
}

/// Begun before its installer: the till that is open is the shell that starts it, and no reason to leave.
#[test]
fn a_keeper_begun_ahead_waits_for_its_installer_beside_the_open_shell() {
    let run = |to: u64, see: fn(u64) -> (bool, bool)| {
        let mut w = Watch::begun(true);
        (0..=to).map(|at| (at, w.step(see(at).0, see(at).1, S(at)))).filter(|(_, a)| *a != Act::Wait).collect::<Vec<_>>()
    };
    // One that a press begins has no such till to wait beside.
    assert_eq!(Watch::begun(false).step(false, true, S(0)), Act::Done);
    // The installer at 3 s closes the shell, ends at 8 s, and its own start of the app is there at 9 s.
    assert_eq!(run(9, |at| ((3..8).contains(&at), !(4..9).contains(&at))), [(9, Act::Done)]);
    // None comes and the shell stays open (it could not end its keeper): not for ever.
    assert_eq!(run(60, |_| (false, true)), [(60, Act::Done)]);
    // None comes and the shell is gone: a till is started, as after any installer.
    assert_eq!(run(12, |at| (false, at < 2)).first(), Some(&(12, Act::StartTill)));
    // And another till came by itself: that is the end of it, or its person's closing it at 40 s would open one more.
    assert_eq!(run(3, |at| (false, at != 2)), [(3, Act::Done)]);
    // Its shell gone a moment before it was seen: the till it starts has its 10 s from its own end.
    assert_eq!(run(18, |at| ((3..8).contains(&at), at < 2)), [(18, Act::StartTill)]);
    // ⚠ The installer's 2 minutes are its own, however late it came.
    for came in [0, 50, 59] {
        let mut w = Watch::begun(true);
        let end = (0..).find(|at| w.step(*at >= came, *at < came, S(*at)) == Act::EndInstaller);
        assert_eq!(end, Some(came + 120), "one that came at {came} s");
    }
}

/// Nobody is told of an update before its installer is there, which may be called off. From then on the window stays.
#[test]
fn a_keeper_begun_ahead_tells_nobody_before_it_sees_the_installer() {
    let mut w = Watch::begun(true);
    w.step(false, true, S(1));
    assert!(!w.tells(false) && w.tells(true));
    w.step(true, true, S(2));
    assert!(w.tells(false));
    assert!(Watch::begun(false).tells(false), "begun by a press: the person is there");
    let run = include_str!("keeper.rs").replace("\r\n", "\n");
    let run = &run[run.find("\npub fn run(").unwrap()..];
    assert!(run.contains("Watch::begun(ahead)") && run.contains("let mut ui = None;"));
    assert!(run.contains("if ui.is_none() && watch.tells(!work.is_empty()) {\n            ui = Some(open());"));
}

/// A till that could not be started is tried again each second for 30 s; then the person is told, once, and it is tried on.
#[test]
fn a_till_that_cannot_be_started_is_tried_again_and_goes_on_behind_the_word() {
    let acts = watched(200, |at| (at < 3, at > 180), |at| at >= 170);
    let tries: Vec<u64> = acts.iter().filter(|(_, a)| *a == Act::StartTill).map(|(at, _)| *at).collect();
    let said: Vec<u64> = acts.iter().filter(|(_, a)| *a == Act::Say).map(|(at, _)| *at).collect();
    assert_eq!(tries[..30], (13..43).collect::<Vec<_>>());
    assert_eq!(said, [43]);
    assert_eq!(tries[30..], (52..=172).step_by(10).collect::<Vec<_>>());
    assert_eq!(acts.iter().find(|(_, a)| *a == Act::Done), Some(&(181, Act::Done)));
}

/// The installer hangs with the app's file torn, and another program holds that file for 8 s around its end.
#[test]
fn a_file_that_another_program_holds_for_8_s_is_put_right_as_it_is_let_go() {
    use std::os::windows::fs::OpenOptionsExt;
    let d = folder("held");
    let (app, mine) = (d.join("app.exe"), d.join("mine.exe"));
    std::fs::write(&app, b"the n").unwrap();
    std::fs::write(&mine, b"before").unwrap();
    // It lets others read alone, as a backup does.
    let mut holder = Some(std::fs::OpenOptions::new().read(true).share_mode(1).open(&app).unwrap());
    // ⚠ Found held before a copy is begun: a sharing violation, not that there is nothing to copy.
    let held = mend(&app, &d.join("none.exe"), |_| false).unwrap_err();
    assert!(held.contains("os error 32"), "{held}");
    let mut puts = vec![];
    let acts = watched(130, |at| (at <= 120, false), |at| {
        if at == 129 {
            holder = None;
        }
        let put = mend(&app, &mine, |_| false);
        puts.push((at, put.is_ok()));
        put.is_ok()
    });
    assert_eq!(puts, (121..=129).map(|at| (at, at == 129)).collect::<Vec<_>>());
    assert!(acts.iter().all(|(_, a)| *a != Act::Say));
    assert_eq!(std::fs::read(&app).unwrap(), b"before");
    std::fs::remove_dir_all(&d).unwrap();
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
    assert!(!leaves(&d, "9.9.9", true, &log));
    // ⚠ A build that installs nothing by itself (a machine-wide one) starts no program from this folder.
    assert!(!leaves(&d, "1.0.0", false, &log));
    assert!(!d.join(EXE).exists());
    procs::end(child.id());
    child.wait().unwrap();
    assert_eq!(at_work(&d), []);
    assert!(!leaves(&d, "1.0.0", true, &log), "none runs: the start goes on");
    for d in [d, other] {
        std::fs::remove_dir_all(d).unwrap();
    }
}

/// Remove `d`, once the program in it that was just ended lets go of its file.
pub fn remove_soon(d: &Path) {
    let gone = (0..100).any(|_| std::fs::remove_dir_all(d).is_ok() || { std::thread::sleep(Duration::from_millis(100)); !d.exists() });
    assert!(gone, "{}", d.display());
}

/// The keeper itself, twice. ⚠ Two at work would be two windows, and two that start a till.
#[test]
fn a_keeper_stays_until_a_till_runs_and_is_the_only_one() {
    let d = folder("run");
    // (a program that can be neither put right nor started, whatever happens)
    let args = [d.join("none").join("app.exe").into_os_string(), d.clone().into_os_string()];
    let begin = || {
        let (args, (tx, ended)) = (args.clone(), std::sync::mpsc::channel());
        std::thread::spawn(move || tx.send(run(&args, false)));
        ended
    };
    let log = Logger::new(d.join("logs")).path();
    let said = |what: &str| std::fs::read_to_string(&log).unwrap_or_default().matches(what).count();
    let first = begin();
    assert!((0..200).any(|_| said("waiting for its installer") == 1 || { std::thread::sleep(Duration::from_millis(50)); false }));
    assert!(first.recv_timeout(Duration::from_millis(500)).is_err(), "no till runs");
    assert_eq!(begin().recv_timeout(S(10)), Ok(0), "one is at work: the second leaves");
    assert_eq!(said("waiting for its installer"), 1);
    assert!(win::take(&named("one")), "a till");
    assert_eq!(first.recv_timeout(S(10)), Ok(0));
    assert_eq!(said("a till runs"), 1);
    std::fs::remove_dir_all(&d).unwrap();
}

/// A keeper's program that says with which flag it was begun, for which program and which folder, and leaves.
fn says_and_leaves(d: &Path) -> PathBuf {
    let k = d.join("keeper.cmd");
    std::fs::write(&k, "@echo %~1,%~2,%~3>>\"%~dp0begun.txt\"\r\n").unwrap();
    k
}

/// One begun ahead, which runs for 30 s.
fn runs_on(d: &Path) -> (Ahead, crate::update::InstallerRun) {
    let child = std::process::Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
    let run = procs::identify(child.id());
    (Ahead { dir: d.to_path_buf(), keeper: Ok((says_and_leaves(d), child)) }, run)
}

/// An installer that came after the keeper had left gets another one, and only then.
#[test]
fn a_keeper_that_left_before_its_installer_came_is_begun_again() {
    let d = folder("again");
    let begun = || std::fs::read_to_string(d.join("begun.txt")).unwrap_or_default().lines().map(str::to_string).collect::<Vec<_>>();
    let mut a = Ahead::begin(Ok(says_and_leaves(&d)), &d);
    let wait = |a: &mut Ahead| a.keeper.as_mut().unwrap().1.wait().map(drop).unwrap();
    wait(&mut a);
    // ⚠ Ahead, both times: the shell that starts the installer is still open, and another keeper would leave at once.
    let ahead = format!("{FLAG_AHEAD},{},{}", std::env::current_exe().unwrap().display(), d.display());
    assert_eq!(begun(), std::slice::from_ref(&ahead));
    a.stays();
    wait(&mut a);
    assert_eq!(begun(), [ahead.clone(), ahead]);
    std::fs::remove_file(d.join("begun.txt")).unwrap();
    // One that is there stays the only one.
    let (mut a, run) = runs_on(&d);
    a.stays();
    assert_eq!(a.keeper.as_ref().unwrap().1.id(), run.pid);
    a.settle(true);
    assert_eq!(procs::start_of(run.pid), Ok(Some(run.start)), "an installer runs: its keeper stays");
    procs::end(run.pid);
    assert_eq!(begun(), [""; 0]);
    std::fs::remove_dir_all(&d).unwrap();
}

/// No installer runs after all: its keeper is ended, and the log says so.
#[test]
fn a_keeper_that_is_called_off_ends_and_the_log_says_so() {
    let d = folder("off");
    let (a, run) = runs_on(&d);
    a.settle(false);
    let ended = |_: &u32| procs::start_of(run.pid) != Ok(Some(run.start.clone()));
    assert!((0..100).inspect(|_| std::thread::sleep(Duration::from_millis(100))).any(|i| ended(&i)), "it runs on");
    let log = std::fs::read_to_string(Logger::new(d.join("logs")).path()).unwrap();
    assert!(log.trim_end().ends_with("keeper: called off, no installer runs"), "{log}");
    assert!(!d.join("begun.txt").exists());
    std::fs::remove_dir_all(&d).unwrap();
}

#[test]
fn the_keeper_speaks_the_four_languages() {
    let all = ["en", "bg", "de", "mk"].map(|l| words(l, "en"));
    for (i, w) in all.iter().enumerate() {
        // ⚠ What helps where the file is torn, which a restart alone does not put right.
        assert!(w.stuck.contains(["server's download page", "страницата за изтегляне", "Download-Seite", "страницата за преземање"][i]), "{}", w.stuck);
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
    assert!(at(body, "std::process::exit(keeper::run(&own[1..], flag == keeper::FLAG_AHEAD))") < look && look < at(body, "\n    start_guard();"));
    assert!(main.contains("keeper::leaves(&dir, env!(\"CARGO_PKG_VERSION\"), install::can_install_at_start(), &logger)"));
    let setup = &body[at(body, ".setup(move |app| {")..];
    let again = at(setup, "if leaves_for_an_installer() {\n                std::process::exit(0);");
    for later in ["restore_refusal(", "start_install::begin(", "open_the_till(", "restore_master_pin("] {
        assert!(again < at(setup, later), "{later}");
    }
    let install = include_str!("install.rs").replace("\r\n", "\n");
    let spawn = &install[at(&install, "pub fn spawn_installer_if(")..];
    // ⚠ Begun before the installer, which closes the shell before it comes to anything else.
    assert!(at(spawn, "keeper::begin_ahead(dir)") < at(spawn, "command.spawn()"));
    let guard = &main[at(&main, "\nfn start_guard_inner() {")..];
    assert!(at(guard, "start_way_back(&dir, running, &logger, || match (&to_run, kept) {") < at(guard, "install::keep_installer("));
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
