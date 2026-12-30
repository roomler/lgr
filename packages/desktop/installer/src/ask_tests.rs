use super::*;
use std::cell::{Cell, RefCell};

const fn s(n: u64) -> Duration {
    Duration::from_secs(n)
}

type Act<'a> = (Duration, Box<dyn Fn() + 'a>);

/// A clock that moves when somebody sleeps on it, and lets the other end act at its moments.
struct Fake<'a> {
    now: Cell<Duration>,
    acts: RefCell<Vec<Act<'a>>>,
}
impl<'a> Fake<'a> {
    fn new() -> Self {
        Fake { now: Cell::new(s(1000)), acts: RefCell::new(vec![]) }
    }
    fn at(self, after: Duration, act: impl Fn() + 'a) -> Self {
        self.acts.borrow_mut().push((s(1000) + after, Box::new(act)));
        self
    }
    fn past(&self) -> Duration {
        self.now.get() - s(1000)
    }
}
impl Clock for Fake<'_> {
    fn now(&self) -> Duration {
        self.now.get()
    }
    fn sleep(&self, d: Duration) {
        self.now.set(self.now.get() + d);
        let now = self.now.get();
        self.acts.borrow_mut().retain(|(at, act)| {
            let due = *at <= now;
            if due {
                act();
            }
            !due
        });
    }
}

fn asked() -> AtomicU32 {
    AtomicU32::new(State::Asked as u32)
}
fn stands(word: &AtomicU32) -> State {
    State::of(word.load(Ordering::SeqCst)).unwrap()
}

// --- the installer ---------------------------------------------------------------------------------------------------

#[test]
fn it_goes_on_alone_only_when_nobody_acknowledges_in_5_seconds() {
    let word = asked();
    let clock = Fake::new();
    assert_eq!(wait(&word, &clock), Installer::GoesOn { shell: false });
    assert_eq!(clock.past(), s(5));
    assert_eq!(stands(&word), State::Alone, "a shell that comes now reads that it is too late");
}

#[test]
fn once_acknowledged_it_never_goes_on_by_itself() {
    let word = asked();
    let clock = Fake::new().at(Duration::from_millis(4900), || change(&word, State::Asked, State::Acknowledged).unwrap());
    assert!(matches!(wait(&word, &clock), Installer::TriesLater(_)));
    assert!(clock.past() >= s(144) && clock.past() < s(146), "140 s from the acknowledgement: {:?}", clock.past());
    assert_eq!(stands(&word), State::GaveUp);
}

#[test]
fn it_does_what_the_shell_says() {
    for (said, does) in [(State::GoOn, Installer::GoesOn { shell: true }), (State::TryLater, Installer::TriesLater("the till is not free"))] {
        let word = asked();
        let clock = Fake::new()
            .at(s(1), || change(&word, State::Asked, State::Acknowledged).unwrap())
            .at(s(110), || change(&word, State::Acknowledged, said).unwrap());
        assert_eq!(wait(&word, &clock), does);
        assert_eq!(clock.past(), s(110));
    }
}

#[test]
fn a_word_nobody_may_say_is_no_go_on() {
    for n in [0, 5, 6, 7, u32::MAX] {
        assert!(matches!(wait(&AtomicU32::new(n), &Fake::new()), Installer::TriesLater(_)), "{n}");
    }
}

// --- the shell -------------------------------------------------------------------------------------------------------

/// A hub and a till that take their time, and write down what they were told.
struct Shop<'a> {
    word: &'a AtomicU32,
    clock: Fake<'a>,
    yes: (bool, Duration),
    free: (bool, Duration),
    acknowledges: (bool, Duration),
    said: RefCell<Vec<&'static str>>,
}
impl<'a> Shop<'a> {
    fn new(word: &'a AtomicU32) -> Self {
        Shop { word, clock: Fake::new(), yes: (true, s(1)), free: (true, s(1)), acknowledges: (true, s(1)), said: RefCell::default() }
    }
    fn takes(&self, what: &'static str, (answer, time): (bool, Duration)) -> bool {
        assert_eq!(stands(self.word), State::Acknowledged, "{what}: acknowledged before anything else, and no word before the last answer");
        self.said.borrow_mut().push(what);
        self.clock.sleep(time);
        answer
    }
    fn answers(&self) -> Answered {
        answer(self.word, "0.2.0", "q", self, self, &self.clock)
    }
    fn said(&self) -> String {
        self.said.borrow().join(" ")
    }
}
impl Hub for Shop<'_> {
    fn may_install(&self, version: &str, question: &str, within: Duration) -> bool {
        assert_eq!((version, question, within), ("0.2.0", "q", s(50)));
        self.takes("question", self.yes)
    }
    fn installing(&self, _: &str, question: &str, within: Duration) -> bool {
        assert_eq!((question, within), ("q", s(50)));
        self.takes("installing", self.acknowledges)
    }
    fn give_back(&self, question: &str) {
        assert_eq!(question, "q");
        self.said.borrow_mut().push("give_back");
    }
}
impl Till for Shop<'_> {
    fn stops_commands(&self, within: Duration) -> bool {
        assert_eq!(within, s(10));
        self.takes("stop", self.free)
    }
    fn carry_on(&self) {
        self.said.borrow_mut().push("carry_on");
    }
}

#[test]
fn it_says_go_on_after_the_yes_the_wait_and_the_acknowledgement() {
    let word = asked();
    let shop = Shop { yes: (true, s(49)), free: (true, s(9)), acknowledges: (true, s(49)), ..Shop::new(&word) };
    assert_eq!(shop.answers(), Answered::GoOn);
    assert_eq!(shop.said(), "question stop installing");
    assert_eq!(stands(&word), State::GoOn);
    assert!(shop.clock.past() < NO_WORD);
}

#[test]
fn it_says_try_later_and_carries_commands_again_whatever_is_missing() {
    type Case = (fn(&mut Shop), &'static str);
    let cases: [Case; 6] = [
        (|x| x.yes = (false, s(1)), "question give_back"),
        (|x| x.yes = (true, s(51)), "question give_back"),
        (|x| x.free = (false, s(10)), "question stop carry_on give_back"),
        (|x| x.free = (true, s(11)), "question stop carry_on give_back"),
        (|x| x.acknowledges = (false, s(50)), "question stop installing carry_on give_back"),
        (|x| x.acknowledges = (true, s(51)), "question stop installing carry_on give_back"),
    ];
    for (change, said) in cases {
        let word = asked();
        let mut shop = Shop::new(&word);
        change(&mut shop);
        assert!(matches!(shop.answers(), Answered::TryLater(_)), "{said}");
        assert_eq!(shop.said(), said);
        assert_eq!(stands(&word), State::TryLater);
    }
}

#[test]
fn the_longest_answer_comes_before_the_installer_gives_up() {
    assert!(QUESTION + COMMAND + INSTALLING + LOOK_EVERY < NO_WORD);
    assert!(LOOK_EVERY < NO_SHELL);
}

#[test]
fn an_installer_that_gave_up_or_went_on_is_not_told_to_go_on() {
    let word = asked();
    let shop = Shop::new(&word);
    // It gives up in the moment before the shell's word.
    let shop = Shop { clock: Fake::new().at(s(3), || word.store(State::GaveUp as u32, Ordering::SeqCst)), ..shop };
    // The last answer is the third second's: the word has changed under it.
    assert_eq!(shop.answers(), Answered::TryLater("the installer had given up"));
    assert_eq!(shop.said(), "question stop installing carry_on give_back");
    assert_eq!(stands(&word), State::GaveUp);

    let alone = AtomicU32::new(State::Alone as u32);
    let shop = Shop::new(&alone);
    assert_eq!(shop.answers(), Answered::Missed(State::Alone));
    assert_eq!(shop.said(), "", "nothing is asked for an installer that did not wait");
}

// --- the shell's object ---------------------------------------------------------------------------------------------

#[test]
fn held_while_the_till_sells_and_75_seconds_after_a_command() {
    let mut hold = Hold::default();
    assert!(!hold.look(s(0), false, false, None), "with no word of a hub and no command, it holds nothing");
    assert!(hold.look(s(1), true, false, None));
    assert!(hold.look(s(9_000), true, false, None), "for as long as the hub's word stands");
    assert!(!hold.look(s(9_001), false, false, None), "let go with that word");

    assert!(hold.look(s(10_000), false, true, Some(s(500))), "a command in flight");
    assert!(hold.look(s(10_074), false, false, None), "its device registered again and forgot it");
    assert!(!hold.look(s(10_075), false, false, None));

    assert!(hold.look(s(20_000), false, false, Some(s(0))), "one that ended between two looks");
    assert!(hold.look(s(20_074), false, false, Some(s(74))));
    assert!(!hold.look(s(20_075), false, false, Some(s(75))));

    assert!(hold.look(s(30_000), true, true, None));
    assert!(hold.look(s(30_001), false, false, Some(s(1))), "the hub's word lets go of its own reason only");
}

#[cfg(windows)]
#[test]
fn both_ends_meet_in_the_objects() {
    use super::windows::*;
    use windows_sys::Win32::{Foundation::CloseHandle, System::Threading::CreateEventW};
    // Anybody's object of another kind under that name: no installer for the shell, and no installer goes on beside it.
    let name: Vec<u16> = INSTALLER.encode_utf16().chain(Some(0)).collect();
    let other = unsafe { CreateEventW(std::ptr::null(), 1, 0, name.as_ptr()) };
    assert!(!other.is_null());
    let (there, raised) = (Ask::there(), Ask::raise("0.2.0").map(|_| ()));
    unsafe { CloseHandle(other) };
    assert!(!there && raised.is_err(), "{there} {raised:?}");
    assert!(!Ask::there());
    // A section in Global\ needs a right that a standard user does not have: an installer has it.
    let Ok(ask) = Ask::raise("0.2.0") else { return };
    assert!(Ask::raise("0.3.0").is_err(), "never taken over");
    let shell = Ask::open().expect("the shell sees it");
    assert_eq!(shell.version(), "0.2.0");
    change(shell.word(), State::Asked, State::Acknowledged).unwrap();
    assert_eq!(stands(ask.word()), State::Acknowledged);
    drop(shell);
    drop(ask);
    assert!(Ask::open().is_none(), "gone with the installer");
}

#[test]
fn an_installer_with_no_right_to_ask_says_how_it_is_started() {
    let no_right = could_not_ask(r"Global\LgrDesktopInstaller: error 5");
    assert!(no_right.contains("A double click is not enough") && no_right.contains("Run as administrator") && !no_right.contains("Try again later"), "{no_right}");
    for other in [r"Global\LgrDesktopInstaller: error 6", r"Global\LgrDesktopInstaller is there already"] {
        assert!(could_not_ask(other).ends_with("Try again later"), "{other}");
    }
}

// --- the wait after "go on" ---

#[test]
fn an_installer_that_changes_nothing_in_its_time_is_taken_back_and_may_change_nothing_any_more() {
    for from in [State::GoOn, State::Alone] {
        let (word, mut wait) = (AtomicU32::new(from as u32), Waiting::default());
        assert_eq!(wait.look(Some(&word), s(7)), Look::Waits);
        assert_eq!(wait.look(Some(&word), s(6) + BEGINS), Look::Waits);
        assert_eq!(wait.look(Some(&word), s(7) + BEGINS), Look::TakenBack);
        assert_eq!(begins(&word), Err(State::TakenBack), "{from:?}: no file is changed under a till that sells");
    }
}

#[test]
fn once_it_changes_files_the_till_stays_shut_and_a_person_is_told_once() {
    let (word, mut wait) = (AtomicU32::new(State::GoOn as u32), Waiting::default());
    assert_eq!(wait.look(Some(&word), s(0)), Look::Waits);
    begins(&word).unwrap();
    // Its own time begins with its first change.
    assert_eq!(wait.look(Some(&word), BEGINS), Look::Waits);
    assert_eq!(wait.look(Some(&word), BEGINS + CHANGES), Look::Tells);
    for later in [1, 60, 86_400] {
        assert_eq!(wait.look(Some(&word), BEGINS + CHANGES + s(later)), Look::Waits);
    }
    assert_eq!(take_back(&word), Err(State::Changing));
}

#[test]
fn a_word_that_cannot_be_read_is_read_as_files_that_change() {
    for word in [None, Some(AtomicU32::new(0)), Some(AtomicU32::new(77))] {
        let mut wait = Waiting::default();
        assert_eq!(wait.look(word.as_ref(), s(0)), Look::Waits);
        assert_eq!(wait.look(word.as_ref(), BEGINS), Look::Waits);
        assert_eq!(wait.look(word.as_ref(), CHANGES), Look::Tells);
        assert!(!sells_beside(word.as_ref()));
    }
}

#[test]
fn a_shell_that_gave_no_word_sells_only_where_nothing_is_changed() {
    for (stands_there, sells, after) in [
        (State::Alone, true, State::TakenBack),
        (State::GoOn, true, State::TakenBack),
        (State::Changing, false, State::Changing),
        (State::Acknowledged, true, State::Acknowledged),
        (State::TryLater, true, State::TryLater),
        (State::TakenBack, true, State::TakenBack),
    ] {
        let word = AtomicU32::new(stands_there as u32);
        assert_eq!((sells_beside(Some(&word)), stands(&word)), (sells, after), "{stands_there:?}");
    }
}
