//! FR-20.138 and FR-20.140 (B53): the helper's own order against a supervisor that runs, over its real endpoint, a named
//! pipe or a unix socket, with two real processes for APIs (`standby.rs#DOUBLE`). Of the machine only the service's pointer
//! and its stop are doubles: `asked` shows that nothing was stopped.

use super::*;
use crate::standby::tests::{until, version, Shop, QUICKLY};
use crate::supervisor::{Supervisor, API_CHILD};
use std::sync::Arc;

const BEFORE: &str = "1.0.0";
const NEW: &str = "2.0.0";

struct Served {
    shop: Shop,
    root: Root,
    at: String,
    _tasks: tokio::task::JoinSet<()>,
}

/// Version 1.0.0 as `main.rs` starts it, its endpoint open, with 2.0.0 installed beside it and prepared for a handover.
async fn served() -> Served {
    served_by(QUICKLY).await
}

async fn served_by(policy: crate::backoff::Policy) -> Served {
    let dir = tempfile::tempdir().unwrap();
    let root = Root(dir.path().into());
    let bun = std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|p| p.join(if cfg!(windows) { "bun.exe" } else { "bun" })).find(|p| p.is_file()).expect("Bun on the PATH");
    let homes: Vec<_> = [(BEFORE, "stands by"), (NEW, "stands by")].map(|(v, does)| {
        let paths = version(&root.versions(), v, does);
        let bin = paths.home.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let to = bin.join(bun.file_name().unwrap());
        std::fs::hard_link(&bun, &to).or_else(|_| std::fs::copy(&bun, &to).map(|_| ())).unwrap();
        crate::config::Paths { data: root.0.join("data"), bun: to, ..paths }
    }).into();
    let own = homes[0].clone();
    let preparing = Some(install::Preparing { version: NEW.into(), handover: true, ..Default::default() });
    UpdateState { preparing, ..runs(BEFORE) }.save(&root).unwrap();

    let sup = Arc::new(Supervisor::new(policy));
    sup.set_home(BEFORE.into(), Some(root.clone()));
    let serving = crate::front::prepare(&own, &Default::default()).unwrap();
    let mut spec = crate::config::api_spec(&sup.serving().begin(&own), None, Some(&serving)).unwrap();
    let first = sup.serving().first(&serving, &mut spec.env, None);
    sup.set_way(crate::ingress::Upstream { port: serving.port, secret: serving.secret.clone() }.way());
    sup.serving().started(first);
    sup.set_beside(crate::switch_asks::Beside { sup: Arc::downgrade(&sup), root: root.clone(), data: own.data.clone(), supervisor: own.home.clone(), mongo_uri: None, window: (0, 24 * 60) });
    sup.set_front_info(serde_json::json!({}));
    sup.add(spec);

    #[cfg(windows)]
    let at = format!(r"\\.\pipe\lgr-server-by-handover-{}", serving.port);
    #[cfg(unix)]
    let at = dir.path().join("c.sock").to_string_lossy().into_owned();
    let (calls, asked) = tokio::sync::mpsc::channel(16);
    let mut tasks = tokio::task::JoinSet::new();
    let (endpoint, answers) = (at.clone(), sup.clone());
    tasks.spawn(async move { crate::ipc::serve(&endpoint, calls).await.unwrap() });
    tasks.spawn(async move {
        let mut starting = tokio::spawn(async { Ok(()) });
        answers.serve(asked, std::future::pending(), &mut starting).await;
    });
    tasks.spawn(crate::supervisor::look_at_each_api(sup.clone()));
    let shop = Shop { dir, sup, serving };
    until("the first API answers", || async { shop.first().await.is_some() }).await;
    Served { shop, root, at, _tasks: tasks }
}

impl Served {
    /// What the helper does to it, on a thread of its own as the helper's process is.
    async fn helper<T: Send + 'static>(&self, does: impl FnOnce(&Root, &Recorded) -> T + Send + 'static) -> (T, Vec<String>) {
        let (root, at) = (self.root.clone(), self.at.clone());
        tokio::task::spawn_blocking(move || {
            let service = UpdateState::load(&root).unwrap().current;
            let w = Recorded { pipe: Some(at), service: Some(service), ..Recorded::on(&root) };
            let done = does(&root, &w);
            (done, w.asked())
        }).await.unwrap()
    }

    async fn updates(&self) -> Vec<String> {
        let (made, asked) = self.helper(|root, w| {
            let lock = Lock::take(root, LET_GO).unwrap();
            by_handover::switch(root, UpdateState::load(root).unwrap(), &Plan::Attempt { from: BEFORE.into() }, NEW, w, lock).map_err(|e| format!("{e:#}"))
        }).await;
        assert_eq!(made, Ok(Switch::Made));
        self.serves(NEW).await;
        asked
    }

    /// As `go_back` does after its look at the version's files, which a double's are not.
    async fn goes_back(&self) -> (bool, Vec<String>) {
        self.helper(|root, w| {
            let state = UpdateState::load(root).unwrap();
            let next = install::rolled_back(&state, state.attempting.as_ref().unwrap(), "it exited 3 times");
            next.save(root).unwrap();
            let Ok(pointed) = by_handover::back(root, &next.current, NEW, w) else {
                eprintln!("not handed back: {:#}", w.says());
                return false;
            };
            by_handover::handed_back(root, NEW, pointed, w).unwrap() == Ensured::Serves { started: false }
        }).await
    }

    async fn serves(&self, v: &str) {
        until(v, || async {
            let s = self.shop.sup.status_with_api().await;
            s["apiVersion"] == v && s["api"]["as"][0] == v
        }).await;
        assert!(!self.root.versions().join("two.txt").exists(), "never two at once: {:?}", std::fs::read_to_string(self.root.versions().join("two.txt")));
    }

    fn tells(&self, v: &str, what: serde_json::Value) {
        let package = self.root.version_dir(v).join("package");
        std::fs::write(package.join("tells.tmp"), what.to_string()).unwrap();
        std::fs::rename(package.join("tells.tmp"), package.join("tells.json")).unwrap();
    }

    fn starts(&self, v: &str) -> usize {
        std::fs::read_to_string(self.root.version_dir(v).join("package").join("starts.txt")).unwrap_or_default().split_whitespace().count()
    }
}

/// The page's steps 1 to 12, and then its handover in reverse: the version before's API stands by, serves, and the service
/// names it, with nothing stopped but the two APIs.
#[tokio::test(flavor = "multi_thread")]
async fn two_processes_an_update_and_its_way_back_over_the_pipe_stop_nothing() {
    let s = served().await;
    let asked = s.updates().await;
    assert_eq!(asked, ["stand-by 2.0.0", "handover-gate", "state: 2.0.0 watched, back to 1.0.0", "hand-over", "point-service 2.0.0", "state: 2.0.0 watched, back to 1.0.0"]);
    let (made, asked) = s.goes_back().await;
    assert!(made);
    assert_eq!(asked, ["state: 1.0.0 runs", "stand-by 1.0.0", "hand-over", "point-service 1.0.0"]);
    assert!(s.shop.sup.status()["errorAnswers"].is_null(), "its own version serves again");
    s.serves(BEFORE).await;
    assert_eq!((s.starts(BEFORE), s.starts(NEW)), (2, 1));
    s.shop.sup.shutdown().await;
}

/// FR-20.152: the API's word on the ask that is about to be marked, as the helper has it over the pipe and the control socket: one
/// that was taken back or has ended is told as that, and what the API cannot read, or an API that is away, is no answer.
#[tokio::test(flavor = "multi_thread")]
async fn two_processes_the_apis_word_on_an_ask_comes_whole_to_the_helper() {
    let s = served().await;
    let words = || async {
        let at = s.at.clone();
        s.helper(move |_, _| ["ask-stands-1", "ask-ended-1", "no name"].map(|ask| page_ask::take_up_at(&at, ask))).await.0
    };
    assert_eq!(words().await, [None, None, None], "it cannot read them");
    s.tells(BEFORE, serde_json::json!({ "standing": ["ask-stands-1"] }));
    assert_eq!(words().await, [Some(true), Some(false), None]);
    s.shop.sup.shutdown().await;
    assert_eq!(words().await, [None, None, None], "no API");
}

/// Row 11: the new API exits again and again, so at the way back it runs, or waits for its next start, or answers nothing.
#[tokio::test(flavor = "multi_thread")]
async fn two_processes_an_api_that_exits_again_and_again_is_handed_back_from() {
    let s = served().await;
    s.updates().await;
    std::fs::write(s.root.version_dir(NEW).join("package").join("dies.txt"), "").unwrap();
    until("it exits again and again", || async { s.starts(NEW) > 3 }).await;
    // The supervisor's own verdict, as the run it wakes reads it.
    until("the supervisor says that it failed", || async { s.shop.sup.status()["apiWatch"]["failed"].is_string() }).await;
    let said = health_from(&s.shop.sup.status()).unwrap();
    assert!(matches!(Watch::new(NEW).step(0, up(7), Some(said), &Tuning::default()), Verdict::Failed(why) if why.contains("exited")));
    assert!(s.goes_back().await.0);
    s.serves(BEFORE).await;
    let was = s.starts(NEW);
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!((s.starts(NEW), s.shop.sup.child_now(API_CHILD).map(|(runs, _)| runs)), (was, Some(true)), "started no more");
    s.shop.sup.shutdown().await;
}

/// FR-20.140 (the review's P1) in the supervisor's own loop: the machine sleeps past the deadline while the new version is under
/// watch, and that fails nothing; it then stops answering, and that does.
#[tokio::test(flavor = "multi_thread")]
async fn two_processes_a_machine_that_slept_fails_no_version_and_one_that_hangs_fails() {
    let s = served().await;
    s.updates().await;
    s.shop.sup.watch_by(Tuning { deadline_secs: 60, down_secs: 4, ..Tuning::default() }, 100);
    for _ in 0..30 {
        let w = s.shop.sup.status()["apiWatch"].clone();
        assert!(w["failed"].is_null() && w["underWatch"] == true, "{w}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    s.tells(NEW, serde_json::json!({ "hangs": ["/status"] }));
    until("the supervisor says that it failed", || async { s.shop.sup.status()["apiWatch"]["failed"].as_str().is_some_and(|why| why.contains("not served")) }).await;
    s.tells(NEW, serde_json::json!({}));
    s.shop.sup.shutdown().await;
}

/// Row 11, between two starts: nothing runs that memory could be measured by, or that a move could be asked of.
#[tokio::test(flavor = "multi_thread")]
async fn two_processes_an_api_that_waits_for_its_next_start_is_handed_back_from() {
    let s = served_by(crate::backoff::Policy { initial: Duration::from_secs(300), cap: Duration::from_secs(300), ..QUICKLY }).await;
    s.updates().await;
    std::fs::write(s.root.version_dir(NEW).join("package").join("dies.txt"), "").unwrap();
    until("it exited", || async { s.shop.sup.child_now(API_CHILD).is_some_and(|(runs, _)| !runs) }).await;
    assert!(s.goes_back().await.0);
    s.serves(BEFORE).await;
    assert_eq!(s.starts(NEW), 1);
    s.shop.sup.shutdown().await;
}

/// Row 12: the new API runs and does not answer: nothing can be waited for.
#[tokio::test(flavor = "multi_thread")]
async fn two_processes_an_api_that_answers_nothing_is_handed_back_from() {
    let s = served().await;
    s.updates().await;
    s.tells(NEW, serde_json::json!({ "hangs": ["/moves", "/drain", "/work"] }));
    let (made, asked) = s.goes_back().await;
    assert!(made, "{asked:?}");
    assert_eq!(asked.iter().filter(|a| *a == "hand-over").count(), 1);
    s.serves(BEFORE).await;
    s.shop.sup.shutdown().await;
}

/// Row 60: a run that held a window's last try is not waited for in the next one, nor by the stop; a receipt is, and what
/// began since.
#[tokio::test(flavor = "multi_thread")]
async fn two_processes_what_held_the_window_before_is_not_waited_for_in_this_one() {
    let s = served().await;
    let state = UpdateState::load(&s.root).unwrap();
    let held = install::Preparing { held_at: Some(install::now_secs() - 40_000), held_in: "2027-01-15".into(), ..state.preparing.clone().unwrap() };
    UpdateState { preparing: Some(held), ..state }.save(&s.root).unwrap();
    let old = serde_json::json!({ "what": "run", "name": "never ends", "ms": 50_000_000 });
    let new = serde_json::json!({ "what": "run", "name": "backup", "ms": 5000 });
    let receipt = serde_json::json!({ "what": "fiscal", "name": "fiscal", "ms": 50_000_000 });
    for holds in [new, receipt] {
        s.tells(BEFORE, serde_json::json!({ "work": [old, holds], "begun": [old, holds] }));
        let (made, _) = s.helper(|root, w| {
            let lock = Lock::take(root, LET_GO).unwrap();
            by_handover::switch(root, UpdateState::load(root).unwrap(), &Plan::Attempt { from: BEFORE.into() }, NEW, w, lock).map_err(|e| format!("{e:#}"))
        }).await;
        let why = made.unwrap_err();
        assert!(why.contains(holds["name"].as_str().unwrap()) && !why.contains("never ends"), "{why}");
        let p = UpdateState::load(&s.root).unwrap().preparing.unwrap();
        assert_eq!((p.held.len(), p.held[0].name.as_str(), p.passes.is_some()), (1, holds["name"].as_str().unwrap(), true));
        until("the one that stood by has ended", || async { s.shop.sup.status()["standby"]["state"] == "ended" }).await;
    }
    s.tells(BEFORE, serde_json::json!({ "work": [old], "begun": [old] }));
    s.updates().await;
    s.shop.sup.shutdown().await;
}

/// FR-20.150: a backup that hangs shut the gate until it had held a whole window, so no try was called off that could have named it:
/// the first one goes past it, by its age.
#[tokio::test(flavor = "multi_thread")]
async fn two_processes_a_backup_that_hangs_is_not_waited_for_in_the_first_try() {
    let s = served().await;
    let hangs = [("run", "backup"), ("control", "/backup")].map(|(what, name)| serde_json::json!({ "what": what, "name": name, "ms": 3 * 24 * 3600 * 1000 }));
    s.tells(BEFORE, serde_json::json!({ "work": hangs, "begun": hangs }));
    s.updates().await;
    s.shop.sup.shutdown().await;
}

/// What is at work in the version left holds a try, and the next one is made.
#[tokio::test(flavor = "multi_thread")]
async fn two_processes_a_way_back_held_by_a_run_is_tried_again() {
    let s = served().await;
    s.updates().await;
    s.tells(NEW, serde_json::json!({ "work": [{ "what": "run", "name": "backup", "ms": 5000 }] }));
    let (back, ()) = tokio::join!(s.goes_back(), async {
        until("called off", || async { s.shop.sup.status()["handover"]["held"][0]["name"] == "backup" }).await;
        s.tells(NEW, serde_json::json!({}));
    });
    assert!(back.0);
    assert_eq!(back.1.iter().filter(|a| *a == "hand-over").count(), 2, "{:?}", back.1);
    s.serves(BEFORE).await;
    s.shop.sup.shutdown().await;
}
