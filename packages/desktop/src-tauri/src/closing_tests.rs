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
    window: Cell<bool>,
    ask: PageAsk,
    /// The platform cannot say whether a question stands.
    blind: bool,
    /// The scripts the page holds: the id of its asking, and whether it is `LEAVE`.
    script: RefCell<Vec<(u64, bool)>>,
    asked: Cell<u32>,
    question: Cell<bool>,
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
            window: Cell::new(true),
            ask: PageAsk::new(),
            blind: false,
            script: RefCell::new(vec![]),
            asked: Cell::new(0),
            question: Cell::new(false),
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
        while !self.question.get() && self.window.get() && self.page.get() != Page::Hangs {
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
            self.window.set(false);
        }
        self.ask.came_back(id, if asked { "true" } else { "false" }, self.now());
    }
    /// The person answers the page's question.
    fn answer(&self, leaves: bool) {
        assert!(self.question.replace(false), "no question stands");
        let (id, _) = self.script.borrow_mut().pop().unwrap();
        self.answers(id, true, leaves);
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
        (self.log.borrow().iter().find(|x| x.starts_with("finish")).cloned(), self.steps.get())
    }
}

impl Shell for Till<'_> {
    fn open(&self) -> bool {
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
    fn destroy(&self) {
        self.say("destroy");
        self.ask.going();
        self.window.set(false);
    }
    fn close_anyway(&self) -> bool {
        self.say("shell asks");
        // The person takes a minute, in which the page may do what it does.
        self.pause();
        self.yes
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
        self.then.iter().filter(|(at, _)| *at == n).for_each(|(_, f)| f(self));
        self.page_runs();
        true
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
        t.window.set(false);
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
            assert_eq!((t.asked.get(), t.count("shell asks"), t.count("destroy")), (1, 0, 0), "{what:?} {leaves} {at}");
            assert_eq!(t.window.get(), !leaves);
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
            assert_eq!((t.count("shell asks"), t.count("destroy")), (1, 1));

            let t = Till { yes: false, ..Till::new(&c, page) };
            t.press(what);
            assert_eq!((t.end().0, t.window.get(), t.count("shell asks")), (None, true, 1));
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
    assert_eq!((t.end().0, t.window.get()), (None, true));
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
        let t = Till::new(&c, Page::Cart).then(5, how).then(8, |t| t.window.set(false));
        t.press(What::Main);
        assert_eq!(t.end().0.as_deref(), Some("finish Main"));
    }
}

#[test]
fn a_shell_that_stops_asks_nobody_and_a_fault_leaves_the_x_working() {
    struct Stops<'a>(Till<'a>, bool);
    impl Shell for Stops<'_> {
        fn open(&self) -> bool {
            true
        }
        fn ask(&self) {}
        fn look(&self) -> Look {
            Look::Silent
        }
        fn front(&self) {}
        fn forget(&self) {}
        fn destroy(&self) {
            panic!("destroyed")
        }
        fn close_anyway(&self) -> bool {
            panic!("asked")
        }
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
    // The setting first, then the system's language, else English.
    assert_eq!([words("", "bg"), words("de", "bg"), words("", "mk_MK.UTF-8"), words("", "fr"), words("xx", "")], [&all[1], &all[2], &all[3], &all[0], &all[0]].map(Clone::clone));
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
        assert!(!alone.contains("person_closes(") && !alone.contains("close_anyway("));
    }
    let body = |src: &str, name: &str| {
        let i = src.find(&format!("fn {name}(")).unwrap_or_else(|| panic!("{name}"));
        src[i..i + src[i..].find("\n}\n").unwrap()].to_string()
    };
    assert!(!body(&main, "quit").contains("closing::") && !body(&main, "prepare_exit").contains("closing::"));
    // Off the main thread, and every way the window is destroyed says that it goes.
    assert!(body(web, "person_closes").contains("std::thread::spawn(move || closing::person_closes("));
    once(web, ".destroy();", 1);
    assert!(body(web, "close").contains("PAGE_ASK.going();\n        let _ = w.destroy();"));
    // The page is asked whether it lives before it is asked to leave, by both who ask it.
    once(web, "eval_with_callback(closing::LIVES", 1);
    once(web, "eval_with_callback(closing::LEAVE", 1);
    once(web, "self.ask_page();", 2);
}
