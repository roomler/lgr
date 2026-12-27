//! #1671: every way a person closes, on a double of the window, its page and the clock.

use super::*;
use std::cell::{Cell, RefCell};

const STEP: Duration = Duration::from_millis(100);

/// What the page does with the asking.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Page {
    /// Nothing in hand: it leaves.
    Clean,
    /// A cart: its question stands until the person answers.
    Cart,
    Hangs,
    /// Its process is gone: a script comes back with nothing.
    Dead,
    /// An error page of the webview: it lives, asks nothing, and does not leave.
    Error,
}

/// What happens at a moment, in steps since the first press.
type Then<'a> = (u32, Box<dyn Fn(&Till) + 'a>);

struct Till<'a> {
    page: Cell<Page>,
    /// The LGR window there is, by its number.
    window: Cell<Option<u64>>,
    ask: PageAsk,
    /// The platform cannot say whether a question stands.
    blind: bool,
    /// The scripts the page holds: the id of its asking, and whether it is `LEAVE`.
    script: RefCell<Vec<(u64, bool)>>,
    asked: Cell<u32>,
    question: Cell<bool>,
    /// The shell's own question stands since that step.
    shells: Cell<Option<u32>>,
    /// The person answers it after so many steps; None: never.
    answers_after: Option<u32>,
    /// For how many steps the two questions stood side by side.
    beside: Cell<u32>,
    stops: Cell<bool>,
    closing: &'a Closing,
    then: Vec<Then<'a>>,
    steps: Cell<u32>,
    start: Instant,
    /// The answer to the shell's own question.
    yes: bool,
    log: RefCell<Vec<String>>,
}

impl<'a> Till<'a> {
    fn new(closing: &'a Closing, page: Page) -> Self {
        Self {
            page: Cell::new(page),
            window: Cell::new(Some(1)),
            ask: PageAsk::new(),
            blind: false,
            script: RefCell::new(vec![]),
            asked: Cell::new(0),
            question: Cell::new(false),
            shells: Cell::new(None),
            answers_after: Some(1),
            beside: Cell::new(0),
            stops: Cell::new(false),
            closing,
            then: vec![],
            steps: Cell::new(0),
            start: Instant::now(),
            yes: true,
            log: RefCell::new(vec![]),
        }
    }
    fn then(mut self, at: u32, f: impl Fn(&Till) + 'a) -> Self {
        self.then.push((at, Box::new(f)));
        self
    }
    fn say(&self, what: &str) {
        self.log.borrow_mut().push(what.into());
    }
    /// The page runs what it holds, one script after the other, as `web.rs#ask_page` sends them.
    fn page_runs(&self) {
        while !self.question.get() && self.window.get().is_some() && self.page.get() != Page::Hangs {
            let Some((id, leave)) = self.script.borrow_mut().pop() else { return };
            let page = self.page.get();
            if !leave {
                if self.ask.lives(id, if page == Page::Dead { "null" } else { "2" }) {
                    self.script.borrow_mut().push((id, true));
                }
                continue;
            }
            match page {
                Page::Cart => {
                    self.asked.set(self.asked.get() + 1);
                    self.question.set(true);
                    self.script.borrow_mut().push((id, true));
                }
                Page::Clean => self.answers(id, false, true),
                _ => self.answers(id, false, false),
            }
        }
    }
    fn answers(&self, id: u64, asked: bool, leaves: bool) {
        if leaves && self.ask.leaves() {
            self.window.set(None);
        }
        self.ask.came_back(id, if asked { "true" } else { "false" }, self.now());
    }
    /// The person answers the page's question.
    fn answer(&self, leaves: bool) {
        assert!(self.question.replace(false), "no question stands");
        let (id, _) = self.script.borrow_mut().pop().unwrap();
        self.answers(id, true, leaves);
    }
    /// Another way closes the window, as `web.rs#close_it` does.
    fn closed_elsewhere(&self) {
        self.ask.going();
        self.window.set(None);
        self.question.set(false);
    }
    fn press(&self, what: What) {
        person_closes(self.closing, self, what);
    }
    fn count(&self, what: &str) -> usize {
        self.log.borrow().iter().filter(|x| *x == what).count()
    }
    /// What was closed, and after how many steps.
    fn end(&self) -> (Option<String>, u32) {
        assert!(self.closing.lock().is_none(), "the next press begins another");
        assert_eq!(self.shells.get(), None, "no question of the shell outlives the close");
        (self.log.borrow().iter().find(|x| x.starts_with("finish")).cloned(), self.steps.get())
    }
}

impl Shell for Till<'_> {
    fn window(&self) -> Option<u64> {
        self.window.get()
    }
    fn ask(&self) {
        if let Some(id) = self.ask.begin() {
            self.script.borrow_mut().insert(0, (id, false));
        }
        self.page_runs();
    }
    fn look(&self) -> Look {
        self.ask.look(self.now(), (!self.blind).then(|| self.question.get()))
    }
    fn front(&self) {
        self.say("front");
    }
    fn forget(&self) {
        self.ask.over();
    }
    fn destroy(&self, window: u64) -> bool {
        self.say(&format!("destroy {window}"));
        let there = self.window.get() == Some(window);
        if there {
            self.closed_elsewhere();
        }
        there
    }
    fn show(&self) {
        self.say("shell asks");
        assert!(self.shells.replace(Some(self.steps.get())).is_none(), "one at a time");
    }
    fn answer(&self) -> Option<bool> {
        let since = self.steps.get() - self.shells.get().expect("a question of the shell stands");
        self.answers_after.is_some_and(|n| since >= n).then_some(self.yes)
    }
    fn withdraw(&self) {
        self.shells.set(None);
    }
    fn finish(&self, what: What) {
        self.say(&format!("finish {what:?}"));
    }
    fn now(&self) -> Instant {
        self.start + STEP * self.steps.get()
    }
    fn pause(&self) -> bool {
        let n = self.steps.get() + 1;
        self.steps.set(n);
        assert!(n < 2000, "it never ends: {:?}", self.log.borrow());
        if self.question.get() && self.shells.get().is_some() {
            self.beside.set(self.beside.get() + 1);
        }
        self.then.iter().filter(|(at, _)| *at == n).for_each(|(_, f)| f(self));
        self.page_runs();
        !self.stops.get()
    }
    fn note(&self, _: &str) {}
}

const ALL: [What; 3] = [What::Lgr, What::Main, What::Quit];

#[test]
fn with_nothing_in_hand_each_way_closes_at_once_and_nothing_flashes_up() {
    for what in ALL {
        let c = Closing::new();
        let t = Till::new(&c, Page::Clean);
        t.press(what);
        assert_eq!(t.end(), (Some(format!("finish {what:?}")), 0));
        assert_eq!(*t.log.borrow(), [format!("finish {what:?}")], "no question, not brought to the front, not destroyed");
        // No LGR window at all.
        let t = Till::new(&c, Page::Cart);
        t.window.set(None);
        t.press(what);
        assert_eq!((t.end(), t.asked.get()), ((Some(format!("finish {what:?}")), 0), 0));
    }
}

#[test]
fn a_page_that_is_a_moment_slow_does_not_flash_up_and_a_later_one_is_shown_once() {
    for (at, shown) in [(2, 0), (4, 1), (40, 1)] {
        let c = Closing::new();
        let t = Till::new(&c, Page::Hangs).then(at, |t| t.page.set(Page::Clean));
        t.press(What::Main);
        assert_eq!((t.count("front"), t.end()), (shown, (Some("finish Main".into()), at)));
    }
}

#[test]
fn a_cart_asks_once_and_the_person_rules_however_long_they_read() {
    for what in ALL {
        for (leaves, at) in [(true, 3), (true, 900), (false, 3), (false, 900)] {
            let c = Closing::new();
            let t = Till::new(&c, Page::Cart).then(at, move |t| t.answer(leaves));
            t.press(what);
            let (closed, _) = t.end();
            assert_eq!(closed, leaves.then(|| format!("finish {what:?}")), "{what:?} {leaves} {at}");
            assert_eq!((t.asked.get(), t.count("shell asks"), t.count("destroy 1")), (1, 0, 0), "{what:?} {leaves} {at}");
            assert_eq!(t.window.get().is_none(), leaves);
            // They stayed: the next press asks again.
            if !leaves {
                assert!(t.ask.begin().is_some(), "no asking is left behind");
            }
        }
    }
}

#[test]
fn a_page_that_says_nothing_is_closed_by_a_yes_to_the_shell_and_never_asks_later() {
    for page in [Page::Hangs, Page::Dead] {
        for what in ALL {
            let c = Closing::new();
            let t = Till::new(&c, page);
            t.press(what);
            assert_eq!(t.end(), (Some(format!("finish {what:?}")), 51), "{page:?}: five seconds, and the person's own");
            assert_eq!((t.count("shell asks"), t.count("destroy 1")), (1, 1));

            let t = Till { yes: false, ..Till::new(&c, page) };
            t.press(what);
            assert_eq!((t.end().0, t.window.get(), t.count("shell asks")), (None, Some(1), 1));
            // It wakes up: nobody asked for its question any more.
            t.page.set(Page::Cart);
            t.page_runs();
            assert_eq!(t.asked.get(), 0, "one question for one press");
        }
    }
}

#[test]
fn a_page_that_wakes_while_the_shell_asks_does_not_ask_beside_it() {
    let c = Closing::new();
    let t = Till { yes: false, ..Till::new(&c, Page::Hangs) }.then(51, |t| t.page.set(Page::Cart));
    t.press(What::Lgr);
    t.page_runs();
    assert_eq!((t.asked.get(), t.end().0, t.count("shell asks")), (0, None, 1));
}

#[test]
fn a_page_that_lived_and_then_hangs_is_silent_from_then_on() {
    // It answers the first script, and hangs in the second.
    let c = Closing::new();
    let t = Till::new(&c, Page::Hangs);
    let id = t.ask.begin().unwrap();
    assert!(t.ask.lives(id, "2"));
    t.press(What::Main);
    assert_eq!((t.end().0.as_deref(), t.count("shell asks")), (Some("finish Main"), 1));
}

#[test]
fn a_question_read_for_long_leaves_the_page_its_time_after_it() {
    // Answered after a minute: the question is gone, and its script comes back two looks later.
    let c = Closing::new();
    let t = Till::new(&c, Page::Cart).then(600, |t| t.question.set(false)).then(602, |t| {
        t.question.set(true);
        t.answer(false);
    });
    // (between the two the page runs nothing more)
    let t = t.then(600, |t| t.page.set(Page::Hangs));
    t.press(What::Lgr);
    assert_eq!((t.count("shell asks"), t.end().0), (0, None));
}

#[test]
fn an_error_page_that_neither_asks_nor_leaves_is_the_shells_to_ask_about() {
    let c = Closing::new();
    let t = Till::new(&c, Page::Error);
    t.press(What::Lgr);
    assert_eq!((t.end(), t.count("shell asks")), ((Some("finish Lgr".into()), 11), 1), "a second, and no five");
}

#[test]
fn a_press_while_a_question_stands_shows_it_and_the_widest_wish_counts() {
    let c = Closing::new();
    let t = Till::new(&c, Page::Cart).then(10, |t| t.press(What::Lgr)).then(80, |t| t.press(What::Quit)).then(90, |t| t.press(What::Main)).then(100, |t| t.answer(true));
    t.press(What::Lgr);
    assert_eq!((t.asked.get(), t.count("shell asks"), t.count("front")), (1, 0, 4), "one of its own, and one for each press");
    assert_eq!(t.end().0.as_deref(), Some("finish Quit"));

    // While the shell's own question stands too.
    let t = Till::new(&c, Page::Hangs).then(51, |t| t.press(What::Lgr));
    t.press(What::Lgr);
    assert_eq!((t.count("shell asks"), t.end().0.as_deref()), (1, Some("finish Lgr")));
}

#[test]
fn a_press_right_after_the_person_stayed_asks_again() {
    let c = Closing::new();
    // Stay at 10, the X again at 13 (the shell still waits whether the page leaves), leave at 40.
    let t = Till::new(&c, Page::Cart).then(10, |t| t.answer(false)).then(13, |t| t.press(What::Lgr)).then(40, |t| t.answer(true));
    t.press(What::Lgr);
    assert_eq!((t.asked.get(), t.end().0.as_deref()), (2, Some("finish Lgr")));
}

#[test]
fn a_sale_that_ends_while_the_question_stands_changes_no_answer() {
    // The lines are in the cart until the sale is printed: the page asks. It is printed meanwhile, and they stay.
    let c = Closing::new();
    let t = Till::new(&c, Page::Cart).then(20, |t| t.page.set(Page::Clean)).then(30, |t| t.answer(false));
    t.press(What::Lgr);
    assert_eq!((t.end().0, t.window.get()), (None, Some(1)));
    t.press(What::Lgr);
    assert_eq!((t.end().0.as_deref(), t.asked.get()), (Some("finish Lgr"), 1));
}

#[test]
fn where_the_screen_cannot_tell_only_a_second_press_brings_the_shells_question() {
    let c = Closing::new();
    let t = Till { blind: true, ..Till::new(&c, Page::Cart) }.then(20, |t| t.press(What::Lgr)).then(300, |t| t.answer(false));
    t.press(What::Lgr);
    assert_eq!((t.count("shell asks"), t.end().0), (0, None), "a press within the page's time only shows it");
    let t = Till { blind: true, yes: false, ..Till::new(&c, Page::Cart) }.then(60, |t| t.press(What::Lgr)).then(300, |t| t.answer(true));
    t.press(What::Lgr);
    assert_eq!((t.count("shell asks"), t.end().0.as_deref()), (1, Some("finish Lgr")), "after a no the page's question still counts");
    let t = Till { blind: true, ..Till::new(&c, Page::Cart) }.then(60, |t| t.press(What::Lgr));
    t.press(What::Lgr);
    assert_eq!((t.end().0.as_deref(), t.steps.get()), (Some("finish Lgr"), 61));
}

/// A way back asked the page first (`back_desk::close_window`): the X joins that asking.
#[test]
fn one_asking_of_the_page_whoever_began_it() {
    let c = Closing::new();
    let t = Till::new(&c, Page::Cart).then(5, |t| t.answer(true));
    t.ask();
    t.press(What::Lgr);
    assert_eq!((t.asked.get(), t.end().0.as_deref()), (1, Some("finish Lgr")));
}

#[test]
fn a_window_that_goes_in_a_moment_is_no_person_who_stays() {
    let c = Closing::new();
    // It was left, or closed from the way back's card; its window goes three steps later.
    let left = |t: &Till| assert!(t.ask.leaves());
    let closed = |t: &Till| t.ask.going();
    for how in [&left as &dyn Fn(&Till), &closed] {
        let t = Till::new(&c, Page::Cart).then(5, how).then(8, |t| t.window.set(None));
        t.press(What::Main);
        assert_eq!(t.end().0.as_deref(), Some("finish Main"));
    }
}

/// Review of #1680, F1: the page hangs, the shell asks, nobody answers, and the window goes another way.
#[test]
fn the_shells_question_goes_with_its_window_and_the_next_x_works() {
    // The way back's close: the page wakes up and leaves, or "Close it all the same" on its card.
    let left = |t: &Till| {
        t.ask.going();
        t.window.set(None);
    };
    // It says that it goes, the question is ended by that (a no), and the window goes three steps later.
    let ended_first = |t: &Till| t.ask.going();
    // *Set up* anew.
    let set_up = |t: &Till| t.closed_elsewhere();
    for (how, gone_at) in [(&left as &dyn Fn(&Till), 80), (&ended_first, 83), (&set_up, 80)] {
        for what in ALL {
            let c = Closing::new();
            let t = Till { answers_after: None, ..Till::new(&c, Page::Hangs) }.then(80, how).then(83, |t| t.window.set(None));
            t.press(what);
            assert_eq!(t.end(), (Some(format!("finish {what:?}")), gone_at), "the wish is carried out");
            assert_eq!((t.count("shell asks"), t.count("destroy 1")), (1, 0));
            // LGR is opened again, with a cart: its X asks, and closes.
            let t = Till::new(&c, Page::Cart).then(5, |t| t.answer(true));
            t.window.set(Some(2));
            t.press(What::Lgr);
            assert_eq!((t.asked.get(), t.count("shell asks"), t.end().0.as_deref()), (1, 0, Some("finish Lgr")));
        }
    }
}

/// The no that a close by another way answers it with is no person who stays.
#[test]
fn a_question_ended_by_another_close_is_no_answer_of_the_person() {
    let c = Closing::new();
    // (the same moment: it goes, and the answer is there; the window is there for three steps more)
    let t = Till { yes: false, answers_after: Some(30), ..Till::new(&c, Page::Hangs) }.then(80, |t| t.ask.going()).then(83, |t| t.window.set(None));
    t.press(What::Quit);
    assert_eq!(t.end().0.as_deref(), Some("finish Quit"));
}

/// An update or a way back that has its turn, a signal: the shell stops under the question, or ends with it.
#[test]
fn a_shell_that_stops_takes_its_question_along_and_closes_nothing() {
    for page in [Page::Hangs, Page::Error] {
        let c = Closing::new();
        let t = Till { answers_after: None, ..Till::new(&c, page) }.then(80, |t| t.stops.set(true));
        t.press(What::Quit);
        assert_eq!((t.end(), t.window.get(), t.count("shell asks")), ((None, 80), Some(1), 1));
    }
}

/// A second start of the program, or *Open LGR*: the window went and another came between two looks.
#[test]
fn what_is_said_about_one_window_is_never_done_to_the_next() {
    for (answer, page) in [(None, Page::Hangs), (Some(30), Page::Hangs), (None, Page::Cart)] {
        for what in ALL {
            let c = Closing::new();
            let t = Till { answers_after: answer, ..Till::new(&c, page) }.then(80, |t| {
                t.closed_elsewhere();
                t.window.set(Some(2));
            });
            t.press(what);
            assert_eq!((t.end().0, t.window.get()), (None, Some(2)), "{answer:?} {page:?} {what:?}: not closed, nor the app quit over it");
        }
    }
    // The next one is being asked already, for a way back.
    let c = Closing::new();
    let t = Till { answers_after: None, ..Till::new(&c, Page::Hangs) }.then(80, |t| {
        t.closed_elsewhere();
        t.window.set(Some(2));
        t.ask();
    });
    t.press(What::Quit);
    assert_eq!((t.end(), t.window.get()), ((None, 80), Some(2)));
    // A second start alone opens nothing and closes nothing: the question stands, and its answer counts.
    let c = Closing::new();
    let t = Till { answers_after: Some(30), ..Till::new(&c, Page::Hangs) }.then(60, |t| t.front());
    t.press(What::Lgr);
    assert_eq!((t.count("shell asks"), t.end().0.as_deref()), (1, Some("finish Lgr")));
}

/// Review of #1680, F3.
#[test]
fn the_two_questions_never_stand_side_by_side() {
    // The page answers `LIVES` just before its five seconds are over, and hangs a moment more in `LEAVE`.
    let c = Closing::new();
    let lives_at = |n: u32| {
        move |t: &Till| {
            let id = t.script.borrow_mut().pop().unwrap().0;
            assert!(t.ask.lives(id, "2"), "at {n}");
            t.script.borrow_mut().push((id, true));
        }
    };
    let t = Till::new(&c, Page::Hangs).then(49, lives_at(49)).then(60, |t| t.page.set(Page::Cart)).then(90, |t| t.answer(false));
    t.press(What::Lgr);
    assert_eq!((t.asked.get(), t.count("shell asks"), t.end().0), (1, 0, None));
    // It hangs on for longer than that: the shell asks, and its question goes as the page's comes.
    for (leaves, closed) in [(true, Some("finish Quit")), (false, None)] {
        let t = Till { answers_after: None, ..Till::new(&c, Page::Hangs) }.then(10, lives_at(10)).then(90, |t| t.page.set(Page::Cart)).then(300, move |t| t.answer(leaves));
        t.press(What::Quit);
        assert_eq!((t.asked.get(), t.count("shell asks"), t.beside.get(), t.end().0.as_deref()), (1, 1, 0, closed));
        assert_eq!(t.log.borrow().iter().filter(|l| !l.starts_with("finish")).collect::<Vec<_>>(), ["front", "shell asks", "front"], "the page's has the keyboard");
    }
    // A way back asks the page meanwhile ("Close the LGR window"), and it wakes up to that.
    let t = Till { answers_after: None, ..Till::new(&c, Page::Hangs) }.then(80, |t| t.ask()).then(120, |t| t.page.set(Page::Cart)).then(300, |t| t.answer(true));
    t.press(What::Lgr);
    assert_eq!((t.asked.get(), t.count("shell asks"), t.beside.get(), t.end().0.as_deref()), (1, 1, 0, Some("finish Lgr")));
    // With nothing in hand it leaves after all, and nobody has to answer.
    let t = Till { answers_after: None, ..Till::new(&c, Page::Hangs) }.then(10, lives_at(10)).then(90, |t| t.page.set(Page::Clean));
    t.press(What::Main);
    assert_eq!((t.count("shell asks"), t.end()), (1, (Some("finish Main".into()), 90)));
    // Where the screen cannot tell: they answer the page's question, and the shell's goes.
    let t = Till { blind: true, answers_after: None, ..Till::new(&c, Page::Cart) }.then(60, |t| t.press(What::Lgr)).then(300, |t| t.answer(false));
    t.press(What::Lgr);
    assert_eq!((t.count("shell asks"), t.end().0), (1, None));
    // A no to the shell's question ends the asking.
    let t = Till { yes: false, ..Till::new(&c, Page::Hangs) }.then(10, lives_at(10));
    t.press(What::Main);
    assert_eq!((t.count("shell asks"), t.end().0), (1, None));
    assert_eq!(t.ask.look(t.now(), Some(false)), Look::Stays);
}

#[test]
fn a_shell_that_stops_asks_nobody_and_a_fault_leaves_the_x_working() {
    struct Stops<'a>(Till<'a>, bool);
    impl Shell for Stops<'_> {
        fn window(&self) -> Option<u64> {
            Some(1)
        }
        fn ask(&self) {}
        fn look(&self) -> Look {
            Look::Silent
        }
        fn front(&self) {}
        fn forget(&self) {}
        fn destroy(&self, _: u64) -> bool {
            panic!("destroyed")
        }
        fn show(&self) {
            panic!("asked")
        }
        fn answer(&self) -> Option<bool> {
            None
        }
        fn withdraw(&self) {}
        fn finish(&self, _: What) {
            panic!("finished")
        }
        fn now(&self) -> Instant {
            self.0.now()
        }
        fn pause(&self) -> bool {
            assert!(!self.1, "a fault");
            false
        }
        fn note(&self, _: &str) {}
    }
    let c = Closing::new();
    person_closes(&c, &Stops(Till::new(&c, Page::Hangs), false), What::Quit);
    assert!(c.lock().is_none());
    let fault = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| person_closes(&c, &Stops(Till::new(&c, Page::Hangs), true), What::Quit)));
    assert!(fault.is_err() && c.lock().is_none());
    // A fault under the shell's own question takes that one along too.
    let t = Till { answers_after: None, ..Till::new(&c, Page::Hangs) }.then(80, |_| panic!("a fault"));
    let fault = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| t.press(What::Quit)));
    assert!(fault.is_err() && t.end().0.is_none());
}

#[test]
fn an_answer_of_an_earlier_asking_and_a_page_nobody_asked_count_for_nothing() {
    let (a, now) = (PageAsk::new(), Instant::now());
    assert!(!a.leaves(), "any page can bring that navigation");
    let old = a.begin().unwrap();
    assert!(!a.leaves(), "not before it is asked to leave");
    a.over();
    assert!(!a.lives(old, "2"));
    let new = a.begin().unwrap();
    assert!(a.begin().is_none());
    assert!(!a.lives(old, "2") && !a.lives(new, "null") && a.lives(new, "2"));
    a.came_back(old, "true", now);
    assert_eq!(a.look(now, Some(true)), Look::Asks);
    a.came_back(new, "true", now);
    assert_eq!([a.look(now, None), a.look(now + SETTLES, None)], [Look::Settling, Look::Stays]);
    assert!(a.leaves() && !a.leaves(), "once");
}

#[test]
fn the_shells_question_speaks_the_four_languages() {
    let all = ["en", "bg", "de", "mk"].map(|l| words(l, "en"));
    for w in &all {
        assert!([&w.title, &w.text, &w.yes, &w.no].iter().all(|s| s.chars().count() > 3 && !["title", "text", "yes", "no"].contains(&s.as_str())), "{w:?}");
    }
    let texts: std::collections::HashSet<_> = all.iter().map(|w| w.text.clone()).collect();
    assert_eq!(texts.len(), 4);
    // (an `&` in a button's word makes its letter a key, and a scanner's code has letters)
    assert!(all.iter().all(|w| !w.yes.contains('&') && !w.no.contains('&') && w.yes != w.no));
    // The setting first, then the system's language, else English.
    assert_eq!([words("", "bg"), words("de", "bg"), words("", "mk_MK.UTF-8"), words("", "fr"), words("xx", "")], [&all[1], &all[2], &all[3], &all[0], &all[0]].map(Clone::clone));
}

/// #1683: the first button has the keyboard, and a scanner's code ends with Enter.
#[test]
fn enter_escape_and_the_questions_x_keep_the_window() {
    use rfd::{MessageButtons, MessageDialogResult as Said};
    for w in ["en", "bg", "de", "mk"].map(|l| words(l, "en")) {
        let first = match buttons(&w) {
            MessageButtons::OkCancelCustom(first, second) => {
                assert!(is_yes(&Said::Custom(second), &w), "the other button closes");
                Said::Custom(first)
            }
            MessageButtons::YesNo if cfg!(target_os = "linux") => {
                assert!(is_yes(&Said::Yes, &w));
                Said::No
            }
            other => panic!("{other:?}"),
        };
        // (Escape, its X, `WM_CLOSE`, and one that could not be made: `Cancel`)
        for keeps in [first, Said::Cancel, Said::No, Said::Ok, Said::Custom(String::new())] {
            assert!(!is_yes(&keeps, &w), "{keeps:?}");
        }
    }
}

/// #1683, N1 of the review of #1680: the page hangs in `LEAVE`, the shell's question is answered no, and the X is
/// pressed again before the page wakes up with its own.
#[test]
fn the_question_of_an_earlier_x_is_the_next_ones_too() {
    let hangs = |t: &Till| {
        let id = t.script.borrow_mut().pop().unwrap().0;
        assert!(t.ask.lives(id, "2"));
        t.script.borrow_mut().push((id, true));
    };
    for (leaves, closed) in [(true, Some("finish Quit")), (false, None)] {
        let c = Closing::new();
        let t = Till { yes: false, ..Till::new(&c, Page::Hangs) }.then(10, hangs).then(80, |t| t.page.set(Page::Cart)).then(300, move |t| t.answer(leaves));
        t.press(What::Lgr);
        assert_eq!((t.steps.get(), t.end().0, t.count("shell asks")), (61, None, 1));
        t.press(What::Quit);
        assert_eq!((t.asked.get(), t.count("shell asks"), t.beside.get(), t.end().0.as_deref()), (1, 1, 0, closed), "one question, the page's");
        // They stayed: the next X asks anew.
        assert!(leaves || t.ask.begin().is_some());
    }
    // It wakes up before the second X: its question stands already, and that one counts.
    let c = Closing::new();
    let t = Till { yes: false, ..Till::new(&c, Page::Hangs) }.then(10, hangs).then(200, |t| t.answer(true));
    t.press(What::Lgr);
    t.page.set(Page::Cart);
    t.page_runs();
    t.press(What::Lgr);
    assert_eq!((t.asked.get(), t.count("shell asks"), t.beside.get(), t.end().0.as_deref()), (1, 1, 0, Some("finish Lgr")));
    // It hangs on: the shell asks once more after five seconds, and its yes closes.
    let c = Closing::new();
    let t = Till { yes: false, ..Till::new(&c, Page::Hangs) }.then(10, hangs);
    t.press(What::Lgr);
    let t = Till { yes: true, then: vec![], ..t };
    t.press(What::Lgr);
    assert_eq!((t.steps.get(), t.count("shell asks"), t.end().0.as_deref()), (61 + 51, 2, Some("finish Lgr")));
    // Another window's page has nothing of it, and neither has one whose script came back while nobody asked.
    for over in [&(|t: &Till| t.closed_elsewhere()) as &dyn Fn(&Till), &|t: &Till| t.ask.came_back(1, "null", t.now())] {
        let t = Till { yes: false, ..Till::new(&c, Page::Hangs) }.then(10, hangs);
        t.press(What::Lgr);
        over(&t);
        assert!(t.ask.begin().is_some());
    }
    let a = PageAsk::new();
    let id = a.begin().unwrap();
    assert!(a.lives(id, "2") && a.leaves());
    assert!(a.begin().is_some(), "that page was left");
}

/// What `web.rs` and `main.rs` do with it.
#[test]
fn the_app_only_calls() {
    let main = include_str!("main.rs").replace("\r\n", "\n");
    let web = include_str!("web.rs").replace("\r\n", "\n");
    let web = &web[..web.find("#[cfg(test)]").unwrap()];
    let once = |src: &str, call: &str, times: usize| assert_eq!(src.matches(call).count(), times, "{call}");
    let handler = &main[main.find(".on_window_event(").unwrap()..];
    let handler = &handler[..handler.find(".build(tauri::generate_context!())").unwrap()];
    assert!(handler.contains("api.prevent_close();\n                if !web::person_closes(app, what) {\n                    person_closed(app, what);"));
    assert!(!handler.contains("web::close("), "no window goes unasked for a person");
    once(&main, "\"quit\" if !web::person_closes(app, closing::What::Quit) => quit(app),", 1);
    // ⚠ Whatever ends without a person asks nobody: a signal's quit, the installers, a re-point.
    once(&main, "person_closes(", 2);
    for alone in [include_str!("install.rs"), include_str!("rollback.rs"), include_str!("update.rs"), include_str!("presence.rs")] {
        assert!(!alone.contains("person_closes(") && !alone.contains("Shell::show("));
    }
    let body = |src: &str, name: &str| {
        let i = src.find(&format!("fn {name}(")).unwrap_or_else(|| panic!("{name}"));
        src[i..i + src[i..].find("\n}\n").unwrap()].to_string()
    };
    assert!(!body(&main, "quit").contains("closing::") && !body(&main, "prepare_exit").contains("closing::"));
    // Off the main thread, and every way the window is destroyed says that it goes.
    assert!(body(web, "person_closes").contains("std::thread::spawn(move || closing::person_closes("));
    once(web, ".destroy();", 1);
    let close = body(web, "close_it");
    let at = |what: &str| close.find(what).unwrap_or_else(|| panic!("{what}"));
    assert!(at("PAGE_ASK.going();") < at("over::end_question(") && at("over::end_question(") < at("w.destroy();"));
    // The shell's question holds up nobody, and each window made has a number.
    once(web, "blocking_show()", 0);
    // Its buttons and its yes are the ones above, and no plugin stands between (`is_yes`).
    let web_show = &web[web.find("    fn show(&self) {").unwrap()..];
    let web_show = &web_show[..web_show.find("\n    }\n").unwrap()];
    assert!(web_show.contains(".set_buttons(closing::buttons(&words))") && web_show.contains("say.send(closing::is_yes(") && !web_show.contains(".dialog()"));
    once(web, "WebviewWindowBuilder::new(", 1);
    once(web, "= new_window(app, ", 2);
    assert!(body(web, "new_window").contains("WINDOW.fetch_add(1, "));
    // #1683, N3: *Open LGR* twice at once. The server takes its time, so the window is looked for again after it.
    let make = body(web, "make_or_focus");
    let at = |what: &str| make.rfind(what).unwrap_or_else(|| panic!("{what}"));
    assert!(at("presence::probe(") < at("if focus_open(app) {") && at("if focus_open(app) {") < at("= new_window(app, "));
    // And one at a time, the page for a server that cannot be reached too: two answers that come together made two windows.
    assert!(at("presence::probe(") < at("let _one = MAKING.lock()") && at("let _one = MAKING.lock()") < at("return open_unreachable("));
    // The box has our words on Windows only with this feature, whatever the plugin's own rfd is built with.
    let deps = include_str!("../Cargo.toml");
    assert!(deps.lines().any(|l| l.starts_with("rfd = ") && l.contains("\"common-controls-v6\"")));
    // The page is asked whether it lives before it is asked to leave, by both who ask it.
    once(web, "eval_with_callback(closing::LIVES", 1);
    once(web, "eval_with_callback(closing::LEAVE", 1);
    once(web, "self.ask_page();", 2);
}
