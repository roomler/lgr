use super::*;
use crate::update::{Next, WordAck, WordStep};
use ask::{answer, change, Clock, State};
use std::cell::{Cell, RefCell};
use std::sync::atomic::AtomicU32;

const X: &str = "1.2.2";
const Y: &str = "1.2.3";
const Q: &str = "00000000000000000000000000000001";

struct Still;
impl Clock for Still {
    fn now(&self) -> Duration {
        Duration::ZERO
    }
    fn sleep(&self, _: Duration) {}
}

/// A till with a hub that says what it is told to, a real bridge and a real file.
struct Till {
    path: PathBuf,
    bridge: BridgeState,
    word: AtomicU32,
    yes: Option<bool>,
    /// The name its yes carries.
    named: &'static str,
    ack: bool,
    /// The installer gives up while the hub is told `installing`.
    gives_up: bool,
    kept_at_question: Cell<Option<HeldStep>>,
    said: RefCell<Vec<WordStep>>,
}
impl Till {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("lgr-outside-{}", crate::check::new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        Till {
            path: update::turn_path(&dir), bridge: BridgeState::default(), word: AtomicU32::new(State::Asked as u32),
            yes: Some(true), named: Q, ack: true, gives_up: false, kept_at_question: Cell::new(None), said: RefCell::default(),
        }
    }
    fn answers(&self, registered: bool) -> Answered {
        let desk = Desk { path: self.path.clone(), bridge: &self.bridge, hub: self, registered, window: None, uptime: crate::install::procs::uptime, warn: &|_| {} };
        answer(&self.word, Y, Q, &desk, &desk, &Still)
    }
    fn held(&self) -> Option<HeldTurn> {
        update::read_turn(&self.path).held
    }
    /// The word the reporter decides, by the version that runs.
    fn word(&self, running: &str, refused: &str, over: bool) -> Next {
        update::change_turn_at(&self.path, |t| t.decide(running, refused, |_| over, 0)).0
    }
    fn state(&self) -> u32 {
        self.word.load(Ordering::SeqCst)
    }
}
impl Drop for Till {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(self.path.parent().unwrap());
    }
}
impl TurnHub for Till {
    fn ask(&self, _: &Question) -> Result<TurnAnswer, String> {
        panic!("a till that somebody else installs takes no turn")
    }
    fn confirm(&self, q: &Question) -> Result<TurnAnswer, String> {
        let sent = serde_json::to_value(q).unwrap();
        assert_eq!((sent["step"].as_str(), sent["question"].as_str(), sent.get("turn")), (Some("confirm"), Some(Q), None));
        self.kept_at_question.set(self.held().map(|h| h.step));
        assert!(self.bridge.command_runs(), "nothing is refused while the question is asked: a receipt is a dozen commands");
        match self.yes {
            Some(true) => Ok(TurnAnswer::Yes { turn: self.named.into(), not_made: false }),
            Some(false) => Ok(TurnAnswer::No { reason: "sells".into(), why: vec![], retry_after_secs: 60 }),
            None => Err("no answer".into()),
        }
    }
    fn say(&self, word: &TurnWord, _: Duration) -> Result<Option<WordAck>, String> {
        self.said.borrow_mut().push(word.step);
        assert!(!self.bridge.command_runs(), "refused before `installing` is said");
        if self.gives_up {
            change(&self.word, State::Acknowledged, State::GaveUp).unwrap();
        }
        Ok(Some(WordAck { step: word.step, turn: word.turn.clone(), ack: self.ack, acted: self.ack }))
    }
}

#[test]
fn it_goes_on_only_with_installing_on_disk_and_the_devices_refused_until_the_next_shell_says_started() {
    let t = Till::new();
    assert_eq!(t.answers(true), Answered::GoOn);
    assert_eq!(t.kept_at_question.get(), Some(HeldStep::Asked), "on disk before the question is sent");
    assert_eq!(t.held().map(|h| h.step), Some(HeldStep::Installing));
    assert!(!t.bridge.command_runs());
    // The installer is at work, whichever shell looks: nothing is said, and nothing printed.
    assert_eq!(t.word(X, "", false), Next::Nothing);
    assert_eq!(t.word(Y, "", false), Next::Nothing);
    assert!(update::read_turn(&t.path).refuses());
    // Y runs: its one word, and nothing is kept after it.
    let Next::Say(started) = t.word(Y, "", true) else { panic!("it says started") };
    assert_eq!(started.step, WordStep::Started);
    let ack = WordAck { step: started.step, turn: Q.into(), ack: true, acted: true };
    update::change_turn_at(&t.path, |s| s.heard(&started, &ack)).1.unwrap();
    assert_eq!(t.held(), None);
}

#[test]
fn an_install_that_failed_or_a_version_gone_back_from_is_said_and_the_till_carries_again() {
    let t = Till::new();
    t.answers(true);
    assert!(matches!(t.word(X, "", true), Next::Say(w) if w.step == WordStep::GiveBack));
    assert!(!update::read_turn(&t.path).refuses());
    let t = Till::new();
    t.answers(true);
    assert!(matches!(t.word(X, Y, true), Next::Say(w) if w.step == WordStep::Verdict));
}

#[test]
fn no_yes_no_answer_no_acknowledgement_or_an_installer_that_gave_up_is_try_later_and_given_back() {
    for (yes, ack, gives_up) in [(Some(false), true, false), (None, true, false), (Some(true), false, false), (Some(true), true, true)] {
        let mut t = Till::new();
        (t.yes, t.ack, t.gives_up) = (yes, ack, gives_up);
        assert!(matches!(t.answers(true), Answered::TryLater(_)), "{yes:?} {ack} {gives_up}");
        assert_ne!(t.state(), State::GoOn as u32);
        assert!(t.bridge.command_runs(), "{yes:?} {ack} {gives_up}: it carries commands at once");
        // ⚠ At once too, whatever is at work.
        assert!(matches!(t.word(X, "", false), Next::Say(w) if w.step == WordStep::GiveBack), "{yes:?} {ack} {gives_up}");
    }
}

#[test]
fn a_yes_of_another_name_is_no_yes() {
    let mut t = Till::new();
    t.named = "another";
    assert_eq!(t.answers(true), Answered::TryLater("the hub gave no yes"));
    assert!(t.said.borrow().is_empty());
}

#[test]
fn a_command_in_flight_ends_it_and_is_not_cut_off() {
    let t = Till::new();
    struct Busy<'a>(&'a Till);
    impl TurnHub for Busy<'_> {
        fn ask(&self, q: &Question) -> Result<TurnAnswer, String> {
            self.0.ask(q)
        }
        fn confirm(&self, q: &Question) -> Result<TurnAnswer, String> {
            let yes = self.0.confirm(q);
            self.0.bridge.hold_command();
            yes
        }
        fn say(&self, _: &TurnWord, _: Duration) -> Result<Option<WordAck>, String> {
            panic!("`installing` with a command in flight")
        }
    }
    let desk = Desk { path: t.path.clone(), bridge: &t.bridge, hub: &Busy(&t), registered: true, window: None, uptime: crate::install::procs::uptime, warn: &|_| {} };
    assert_eq!(answer(&t.word, Y, Q, &desk, &desk, &Still), Answered::TryLater("a command still runs"));
    assert!(t.bridge.is_busy() && t.bridge.command_runs());
}

#[test]
fn a_question_or_a_turn_kept_already_is_not_asked_over() {
    let t = Till::new();
    update::change_turn_at(&t.path, |s| s.held = Some(HeldTurn::outside("another", X, HeldStep::Installing, 0))).1.unwrap();
    assert!(matches!(t.answers(true), Answered::TryLater(_)));
    assert_eq!((t.held().map(|h| (h.turn, h.step)), t.kept_at_question.get()), (Some(("another".into(), HeldStep::Installing)), None));
}

#[test]
fn a_pc_no_hub_knows_lets_the_installer_go_on_and_asks_nobody() {
    let mut t = Till::new();
    t.yes = None;
    assert_eq!(t.answers(false), Answered::GoOn);
    assert_eq!((t.held(), t.said.borrow().len(), t.bridge.command_runs()), (None, 0, false));
}

#[test]
fn what_the_installer_left_is_started_once_and_never_the_version_gone_back_from() {
    assert_eq!(left(X, Some(Y), "", false), Left::Start);
    for (on_disk, refused, started) in [(None, "", false), (Some(X), "", false), (Some(Y), Y, false), (Some(Y), "", true)] {
        assert!(matches!(left(X, on_disk, refused, started), Left::CarriesOn(_)), "{on_disk:?} {refused} {started}");
    }
    assert!(matches!(left("1.2.2-rc.1", Some(X), "", false), Left::CarriesOn(_)), "a file's version has no -rc.1");
}

#[test]
fn the_new_shell_waits_for_the_one_that_started_it_and_takes_no_link_over() {
    let own = ["--autostart", "lgr://login?code=a", "--view=settings", "--after=5"].map(String::from);
    assert_eq!(arguments(own.into_iter(), 7), ["--autostart", "--after=7"]);
    let looks = Cell::new(0);
    after(&["lgr".into(), "--after=7".into()], |pid| {
        looks.set(looks.get() + 1);
        pid == 7 && looks.get() < 3
    });
    assert_eq!(looks.get(), 3);
    after(&["lgr".into()], |_| panic!("no shell to wait for"));
}

#[test]
fn the_installed_program_is_beside_previous() {
    let dir = Path::new("LGR Desktop");
    assert_eq!(installed(&dir.join("lgr-desktop.exe")), dir.join("lgr-desktop.exe"));
    assert_eq!(installed(&dir.join("previous").join("lgr-desktop.exe")), dir.join("lgr-desktop.exe"));
}

#[cfg(windows)]
#[test]
fn a_programs_version_is_read_from_its_file() {
    // This very program: what the shell calls itself is what its file says.
    assert_eq!(crate::rollback::file_version(&std::env::current_exe().unwrap()).as_deref(), Some(env!("CARGO_PKG_VERSION")));
    assert_eq!(crate::rollback::file_version(Path::new(r"C:\Windows\no-such.exe")), None);
}

#[test]
fn an_installer_that_stood_still_is_called_off_and_the_till_carries_again_while_it_is_there() {
    let t = Till::new();
    assert_eq!(t.answers(true), Answered::GoOn);
    // Another question's name moves nothing.
    call_off(&t.path, Some("another"));
    assert_eq!(t.held().map(|h| h.step), Some(HeldStep::Installing));
    ask::take_back(&t.word).unwrap();
    call_off(&t.path, None);
    assert!(matches!(t.word(X, "", false), Next::Say(w) if w.step == WordStep::GiveBack), "with the installer's object still there");
    assert!(!update::read_turn(&t.path).refuses());
    assert_eq!(ask::begins(&t.word), Err(State::TakenBack));
}

/// ⚠ Windows answers a program that asks for the version at its OWN path from its image in memory: a shell whose file an
/// installer replaced would read itself there, find nothing new and never start the new one (the real shell, on a runner).
#[cfg(windows)]
#[test]
fn a_program_whose_file_was_replaced_reads_the_new_one() {
    const CHILD: &str = "LGR_B59_REPLACED";
    let here = std::env::current_exe().unwrap();
    if std::env::var_os(CHILD).is_none() {
        let dir = std::env::temp_dir().join(format!("lgr-b59-replaced-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let copy = dir.join("shell.exe");
        std::fs::copy(&here, &copy).unwrap();
        let test = "outside::tests::a_program_whose_file_was_replaced_reads_the_new_one";
        let ran = std::process::Command::new(&copy).args([test, "--exact"]).env(CHILD, "1").output().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        let said = String::from_utf8_lossy(&ran.stdout).into_owned();
        assert!(ran.status.success() && said.contains("1 passed"), "{said}");
        return;
    }
    let (cmd, own) = (Path::new(r"C:\Windows\System32\cmd.exe"), crate::rollback::file_version(&here));
    std::fs::rename(&here, here.with_extension("old")).unwrap();
    std::fs::copy(cmd, &here).unwrap();
    let on_disk = crate::rollback::file_version(&here);
    assert!(on_disk.is_some() && on_disk != own, "{on_disk:?}, itself {own:?}");
    assert_eq!(on_disk, crate::rollback::file_version(cmd));
}
