//! Stands in for the shell in the CI job's test installers (`test-installers.ps1`), with the shell's own end of the
//! question (`ask.rs`) around a hub that is not there.
//!
//!   stand-in [<seconds>]          runs, and knows nothing of an installer: a shell from before this block
//!   stand-in sells <log>          holds the shell's object, until it is ended
//!   stand-in yes|no <log>         waits for an installer, answers it, and writes down when that installer is over
//!   stand-in takes-back <log>     says yes, and takes it back 5 seconds later
#[cfg(windows)]
mod ask;

#[cfg(windows)]
mod shell {
    use super::ask::{self, windows as object, Clock};
    use std::io::Write;
    use std::time::{Duration, Instant};

    struct Steady(Instant);
    impl Clock for Steady {
        fn now(&self) -> Duration {
            self.0.elapsed()
        }
        fn sleep(&self, d: Duration) {
            std::thread::sleep(d);
        }
    }
    /// Its yes takes 7 seconds: longer than an installer waits for a shell that is not there.
    struct Hub(bool);
    impl ask::Hub for Hub {
        fn may_install(&self, _: &str, _: &str, _: Duration) -> bool {
            std::thread::sleep(Duration::from_secs(7));
            self.0
        }
        fn installing(&self, _: &str, _: &str, _: Duration) -> bool {
            true
        }
        fn give_back(&self, _: &str) {}
    }
    impl ask::Till for Hub {
        fn stops_commands(&self, _: Duration) -> bool {
            true
        }
        fn carry_on(&self) {}
    }

    /// What the test wrote at the end of the program that is on the disk now, under the name this one was started by.
    fn on_disk() -> String {
        let bytes = std::env::current_exe().and_then(std::fs::read).unwrap_or_default();
        String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(12)..]).into_owned()
    }

    pub fn run(what: &str, log: &str) {
        let clock = Steady(Instant::now());
        let say = |text: String| {
            let mut file = std::fs::OpenOptions::new().create(true).append(true).open(log).expect("its log");
            writeln!(file, "{:>6.1} s  {text}", clock.now().as_secs_f32()).expect("its log");
        };
        if what == "sells" {
            let held = object::Selling::hold();
            say(format!("holds {}: {:?}", object::SELLS, held.as_ref().err()));
            std::thread::sleep(Duration::from_secs(600));
            return;
        }
        say(format!("runs, and {:?} is on the disk", on_disk()));
        loop {
            if let Some(installer) = object::Ask::open() {
                let version = installer.version();
                let hub = Hub(what != "no");
                let answered = ask::answer(installer.word(), &version, "stand-in", &hub, &hub, &clock);
                say(format!("answered the installer of {version}: {answered:?}"));
                break;
            }
            clock.sleep(ask::LOOK_EVERY);
        }
        let let_on = clock.now();
        let mut last = 0;
        while let Some(installer) = object::Ask::open() {
            if what == "takes-back" && clock.now() - let_on >= Duration::from_secs(5) && ask::take_back(installer.word()).is_ok() {
                say("took it back".into());
            }
            let word = installer.word().load(std::sync::atomic::Ordering::SeqCst);
            drop(installer);
            if word != last {
                last = word;
                say(format!("the word is {word}, {:.1} s after the answer", (clock.now() - let_on).as_secs_f32()));
            }
            clock.sleep(Duration::from_millis(50));
        }
        say(format!("the installer is over, this still runs, and {:?} is on the disk", on_disk()));
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    #[cfg(windows)]
    if let [what, log] = &args[..] {
        return shell::run(what, log);
    }
    let seconds = args.first().and_then(|s| s.parse().ok()).unwrap_or(60);
    std::thread::sleep(std::time::Duration::from_secs(seconds));
}
