use super::*;
use crate::update::{self, HeldStep, HeldTurn};

const DIR: &str = "LGR Desktop";

#[test]
fn the_version_before_is_beside_the_installed_one_and_has_none_beside_itself() {
    let here = Path::new(DIR).join("lgr-desktop.exe");
    let kept = Path::new(DIR).join("previous").join("lgr-desktop.exe");
    assert_eq!(of(&here), Some(kept.clone()));
    assert_eq!(of(&kept), None);
}

#[cfg(windows)]
#[test]
fn the_kept_version_says_rightly_which_kind_of_install_it_is_and_registers_the_installed_program() {
    let kept = r"C:\Program Files\LGR Desktop\previous\lgr-desktop.exe";
    assert_eq!(update::detect_install_kind(kept), update::InstallKind::PerMachine);
    assert_eq!(login_line(Path::new(kept)), r"C:\Program Files\LGR Desktop\lgr-desktop.exe ");
    assert_eq!(login_line(Path::new(r"C:\Program Files\LGR Desktop\lgr-desktop.exe")), r"C:\Program Files\LGR Desktop\lgr-desktop.exe ");
}

#[test]
fn only_the_last_good_version_of_its_publisher_is_started() {
    let kept = Path::new("kept");
    let says = |v: &'static str| move |_: &Path| Some(v.to_string());
    let unasked = |_: &Path| -> Result<bool, String> { panic!("another version's signature is not asked for") };
    assert_eq!(proven(kept, "1.0.0-rc.1", says("1.0.0"), |_| Ok(true)), Ok(()));
    assert_eq!(proven(kept, "1.0.0", says("0.9.0"), unasked), Err(KeptError::Missing));
    assert_eq!(proven(kept, "1.0.0", |_| None, unasked), Err(KeptError::Missing));
    assert_eq!(proven(kept, "", |_| None, unasked), Err(KeptError::Missing));
    assert!(matches!(proven(kept, "1.0.0", says("1.0.0"), |_| Ok(false)), Err(KeptError::Invalid(_))));
    assert!(matches!(proven(kept, "1.0.0", says("1.0.0"), |_| Err("no answer".into())), Err(KeptError::Invalid(_))));
}

#[test]
fn it_is_offered_only_from_a_newer_version_and_only_when_it_is_the_one_kept() {
    let state = UpdateState { last_known_good: "1.0.0".into(), ..Default::default() };
    assert_eq!(offered(&state, "1.1.0", Some("1.0.0")).as_deref(), Some("1.0.0"));
    for (running, kept) in [("1.1.0", None), ("1.1.0", Some("0.9.0")), ("1.0.0", Some("1.0.0"))] {
        assert_eq!(offered(&state, running, kept), None, "{running} {kept:?}");
    }
    assert_eq!(offered(&UpdateState::default(), "1.1.0", Some("1.0.0")), None);
}

/// ⚠ Else the way back is asked, let go and ends at the same place, for ever.
#[test]
fn a_way_back_that_does_not_start_is_said_and_never_asked_again_by_itself() {
    let dir = std::env::temp_dir().join(format!("lgr-beside-{}", crate::check::new_id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = update::turn_path(&dir);
    for knows in [true, false] {
        let held = HeldTurn { not_made_ok: knows, check_failed: true, ..HeldTurn::confirmed("T1", "1.1.0", 0) }.with_step(HeldStep::GoingBack);
        update::change_turn_at(&path, |t| *t = update::TurnState { held: Some(held), ..Default::default() }).1.unwrap();
        not_gone(&path, "1.0.0", "x");
        assert!(!update::read_turn(&path).held.unwrap().way_back_stuck, "another version's");
        not_gone(&path, "1.1.0", "not_started");
        let state = update::read_turn(&path);
        let held = state.held.clone().unwrap();
        assert_eq!((held.way_back_stuck, held.not_made.is_some()), (!knows, knows));
        assert_eq!(state.stay_on.as_deref(), knows.then_some("1.1.0"));
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

/// What a start of a version gone back from costs, on this PC.
#[cfg(windows)]
#[test]
fn a_file_with_no_signature_is_not_started() {
    let began = std::time::Instant::now();
    let me = std::env::current_exe().unwrap();
    let said = proven_here(&me, env!("CARGO_PKG_VERSION"));
    println!("asked for its signature in {:.2} s", began.elapsed().as_secs_f32());
    assert!(matches!(said, Err(KeptError::Invalid(_))), "{said:?}");
}

/// Windows' own `cmd` in the kept program's place: it sees what was written down before it was started, and ends as told.
#[cfg(windows)]
#[test]
fn the_kept_program_is_started_after_the_next_installer_was_told_and_one_that_ends_with_an_error_did_not_start() {
    let data = std::env::temp_dir().join(format!("lgr-beside-{}", crate::check::new_id()));
    let said = data.join("LGR Desktop").join("runs-previous");
    let cmd = Path::new(r"C:\Windows\System32\cmd.exe");
    let run = |args: &[&str]| start(cmd, Some(data.clone()), args.iter().map(std::ffi::OsString::from), |e| panic!("{e}"));
    assert_eq!(run(&["/d", "/c", "if", "exist", &said.display().to_string(), "(exit", "0)", "else", "(exit", "3)"]), Ok(()));
    assert!(run(&["/d", "/c", "exit 3"]).unwrap_err().contains("it ended at once"));
    // The shell it would wait for is this one, which leaves.
    assert_eq!(run(&["/d", "/c", "--after=1", "exit", "0"]), Ok(()));
    assert!(start(&data.join("none.exe"), Some(data.clone()), std::iter::empty(), |_| {}).unwrap_err().contains("not_started"));
    std::fs::remove_dir_all(&data).unwrap();
}
