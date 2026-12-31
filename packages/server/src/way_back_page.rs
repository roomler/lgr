//! FR-20.152 (B48): the server's status page and the way back. What the page is told of it before it asks and after
//! ([`said`], in the status file), and the wake of the update helper while an ask stands in the API's status ([`wake_due`]).
//! The helper takes the ask (`helper/page_ask.rs`).

use crate::helper::page_ask::{name_of, named};
use crate::install::{self, NotGoneBack, Root, UpdateState};
use crate::serving::Serving;
use crate::updates::{rfc3339, MARK_WAKE_EVERY};
use std::time::Duration;

/// The name of the ask the API that serves says, if any.
pub async fn ask_of(serving: &Serving) -> Option<String> {
    let (socket, secret) = serving.control()?;
    match crate::control::call(&socket, &secret, "GET", "/status", Duration::from_secs(2)).await {
        Ok((200, body)) => name_of(&serde_json::from_str(&body).ok()?),
        _ => None,
    }
}

/// The API's word on the ask the helper is about to mark: `{ stands }`. Whatever else it answers is an error, and marks nothing.
pub async fn take_up(api: Option<(std::path::PathBuf, String)>, ask: &str) -> crate::ipc::Response {
    let Some((socket, secret)) = api else { return crate::ipc::Response::error("the API is not running") };
    if !named(ask) {
        return crate::ipc::Response::error("that is no ask's name");
    }
    match crate::control::call(&socket, &secret, "POST", &format!("/way-back/take-up?ask={ask}"), Duration::from_secs(2)).await {
        Ok((200, body)) => crate::ipc::Response::status(serde_json::from_str(&body).unwrap_or_default()),
        Ok((code, _)) => crate::ipc::Response::error(format!("the API does not say whether the ask stands ({code})")),
        Err(e) => crate::ipc::Response::error(format!("{e:#}")),
    }
}

/// FR-20.153: an ask lgrai.app said down the link, handed to the API, which judges it and keeps it; and its answer for the way up,
/// rebuilt from what it may hold. None: no API answered, or it knows no such ask. lgrai.app says it again.
pub async fn from_the_cloud(serving: &Serving, frame: &serde_json::Value) -> Option<serde_json::Value> {
    let (socket, secret) = serving.control()?;
    let body = serde_json::to_vec(frame).ok()?;
    let reply = crate::control::call_with(&socket, &secret, "POST", "/way-back/cloud", Some(&body), Duration::from_secs(5), crate::control::JSON_MAX).await;
    let said: serde_json::Value = match reply {
        Ok(r) if r.code == 200 => serde_json::from_slice(&r.body).ok()?,
        Ok(r) => {
            tracing::warn!(code = r.code, "the API did not take the ask lgrai.app said");
            return None;
        }
        Err(e) => {
            tracing::warn!(error = %format!("{e:#}"), "the ask lgrai.app said did not reach the API: it is said again");
            return None;
        }
    };
    let (ask, state) = (said["ask"].as_str().filter(|a| named(a))?, said["state"].as_str()?);
    let mut answer = serde_json::json!({ "t": "server-ask-answer", "ask": ask, "state": state });
    if let Some(code) = said["code"].as_str() {
        answer["code"] = code.into();
    }
    Some(answer)
}

/// Whether the helper is woken for an ask: while it stands and the state has not taken it, a minute apart. ⚠ One that names a
/// version that does not run too: only the helper acknowledges it, and the API says it until then.
pub fn wake_due(ask: Option<&str>, state: Option<&UpdateState>, since_last: Option<Duration>) -> bool {
    let (Some(ask), Some(state)) = (ask, state) else { return false };
    !state.asks_taken.iter().any(|a| a == ask) && since_last.is_none_or(|d| d >= MARK_WAKE_EVERY)
}

/// The way back from `running`, the version whose API serves under a supervisor of `home`, as the status file says it
/// (`goBack`): from which version to which and how, or why there is none; and what came of the asks.
pub fn said(root: &Root, running: &str, home: &str) -> serde_json::Value {
    let state = match UpdateState::load(root) {
        Ok(s) => s,
        Err(e) => return serde_json::json!({ "from": running, "refused": if UpdateState::is_missing(&e) { "state_missing" } else { "not_known" } }),
    };
    let handed = state.watched_after_a_handover().filter(|a| home == a.from && running == a.version).map(|a| a.from.clone());
    let by = if handed.is_some() { "handover" } else { "restart" };
    let to = handed.map_or_else(|| state.back_to(), Ok).and_then(|to| readable(root, running, &to).map(|()| to));
    serde_json::json!({
        "from": running,
        "to": to.as_ref().ok(),
        "by": by,
        "confirmedAt": state.confirmation.as_ref().filter(|c| c.version == running).and_then(|c| rfc3339(c.at)),
        "refused": to.as_ref().err().map(|why| why.code),
        "goingBack": state.going_back.as_ref().map(|m| serde_json::json!({ "left": m.left, "to": m.to, "at": rfc3339(m.at), "ask": m.ask })),
        // What came of the last ask that was taken, as the state keeps it with the ask.
        "last": state.last_ask.as_ref().map(|l| serde_json::json!({ "ask": l.ask, "at": rfc3339(l.at), "code": l.code })),
        // FR-20.153: the return after a way back that failed, while the version returned to runs: lgrai.app's alarm.
        "returned": state.returned.as_ref().filter(|r| r.version == running).map(|r| serde_json::json!({ "from": r.from, "at": rfc3339(r.at) })),
        // What a settle asked on lgrai.app names (row 91).
        "waysBack": state.ways_back,
        // Every name the state keeps: by them the API ends an ask it still says.
        "asksTaken": state.asks_taken,
    })
}

/// FR-20.153: the health frame lgrai.app is sent, with the way back in it. ⚠ Whoever sends one sends this: without `goBack` lgrai.app
/// takes the server for one from before the ask, and offers no way back.
pub fn health(mut status: serde_json::Value, root: Option<&Root>, serving: &Serving, machine: crate::uplink::Machine, lan: Option<&serde_json::Value>) -> serde_json::Value {
    status["goBack"] = root.map(|r| said(r, &serving.version(), &serving.home())).into();
    crate::uplink::health_frame(&status, machine, lan)
}

/// The version before is on the disk, and the release that runs says that it reads what was written. ⚠ Not its files one by one,
/// which are gigabytes: the helper checks them before it marks anything.
fn readable(root: &Root, running: &str, to: &str) -> Result<(), NotGoneBack> {
    if !root.exe_of(to).is_file() {
        return Err(NotGoneBack::new("not_whole", format!("{to} is not on the disk")));
    }
    let lines = install::ReleaseLines::read(&root.version_dir(running)).map_err(|e| NotGoneBack::new("not_known", format!("{e:#}")))?;
    lines.back_refused(running, to).map_or(Ok(()), |why| Err(NotGoneBack::new("cannot_read", why)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::install::{Confirmation, GoingBack};

    fn open() -> UpdateState {
        UpdateState {
            current: "1.1.0".into(),
            last_known_good: "1.1.0".into(),
            previous: "1.0.0".into(),
            confirmation: Some(Confirmation { version: "1.1.0".into(), at: 60, ..Default::default() }),
            ..Default::default()
        }
    }

    fn on_disk(state: &UpdateState) -> (tempfile::TempDir, Root) {
        let dir = tempfile::tempdir().unwrap();
        let root = Root(dir.path().into());
        for v in ["1.0.0", "1.1.0"] {
            std::fs::create_dir_all(root.exe_of(v).parent().unwrap()).unwrap();
            std::fs::write(root.exe_of(v), "x").unwrap();
            std::fs::write(root.version_dir(v).join(install::MANIFEST), format!(r#"{{"version":"{v}"}}"#)).unwrap();
        }
        state.save(&root).unwrap();
        (dir, root)
    }

    /// Row 91: woken again while the ask stands, until the state has taken it.
    #[test]
    fn the_helper_is_woken_a_minute_apart_until_it_has_taken_the_ask() {
        let (state, first) = (open(), "ask-one-1");
        assert!(wake_due(Some(first), Some(&state), None));
        assert!(!wake_due(Some(first), Some(&state), Some(Duration::from_secs(59))));
        assert!(wake_due(Some(first), Some(&state), Some(Duration::from_secs(60))));
        assert!(!wake_due(None, Some(&state), None) && !wake_due(Some(first), None, None));
        let taken = state.ask_refused("ask-one-1", 70, &NotGoneBack::new("in_flight", "a receipt is printing"));
        assert!(!wake_due(Some(first), Some(&taken), None));
        assert!(wake_due(Some("ask-two-2"), Some(&taken), None));
    }

    #[test]
    fn the_page_is_told_from_which_version_to_which_and_why_not() {
        let (_dir, root) = on_disk(&open());
        let v = said(&root, "1.1.0", "1.1.0");
        assert_eq!((v["from"].as_str(), v["to"].as_str(), v["by"].as_str(), v["refused"].is_null()), (Some("1.1.0"), Some("1.0.0"), Some("restart"), true), "{v}");
        assert_eq!((v["confirmedAt"].as_str(), v["last"].is_null()), (Some("1970-01-01T00:01:00Z"), true));

        let mark = GoingBack { left: "1.1.0".into(), to: "1.0.0".into(), at: 65, by: "page:ivan".into(), reason: "a word of a person".into(), ask: Some("ask-one-1".into()), ..Default::default() };
        let marked = open().going_back_marked(mark.clone());
        marked.save(&root).unwrap();
        let v = said(&root, "1.1.0", "1.1.0");
        assert_eq!((v["refused"].as_str(), v["goingBack"]["to"].as_str(), v["asksTaken"][0].as_str(), v["last"]["code"].as_str()), (Some("under_way"), Some("1.0.0"), Some("ask-one-1"), Some("marked")), "{v}");
        // One server may hold several organizations: who asked, and why, is said by the API to that person's own.
        assert!(!v.to_string().contains("ivan") && !v.to_string().contains("a word"), "{v}");

        marked.returned_to_left(&mark, "it does not run", 70).save(&root).unwrap();
        assert_eq!(said(&root, "1.1.0", "1.1.0")["last"]["code"], "returned");

        open().save(&root).unwrap();
        std::fs::remove_file(root.exe_of("1.0.0")).unwrap();
        assert_eq!(said(&root, "1.1.0", "1.1.0")["refused"], "not_whole");
        std::fs::remove_file(root.state_file()).unwrap();
        assert_eq!(said(&root, "1.1.0", "1.1.0")["refused"], "state_missing");
    }

    /// By its name, and for good: not by the time of a return, which a clock set back puts before the ask, nor by what stands in
    /// the state of a way back that came later.
    #[test]
    fn what_came_of_an_ask_is_its_own_whatever_the_clock_says_and_whatever_comes_later() {
        let (_dir, root) = on_disk(&open());
        let code = |s: &UpdateState| {
            s.save(&root).unwrap();
            said(&root, "1.1.0", "1.1.0")["last"]["code"].as_str().unwrap().to_string()
        };
        let mark = GoingBack { left: "1.1.0".into(), to: "1.0.0".into(), at: 6000, ask: Some("ask-one-1".into()), ..Default::default() };
        let marked = open().going_back_marked(mark.clone());
        let at_the_command = |s: &UpdateState| {
            let later = GoingBack { ask: None, at: 7000, ..mark.clone() };
            s.going_back_marked(later.clone()).returned_to_left(&later, "it does not run", 7100)
        };
        // The clock was set back an hour between the mark and the return.
        let returned = marked.returned_to_left(&mark, "it does not run", 2500);
        assert_eq!(code(&returned), "returned");
        assert_eq!(code(&at_the_command(&marked.back_made(&mark, 6700))), "marked", "it was made, and the return is another's");
        // Not made, and what the state keeps of that goes with the next version that is confirmed.
        let not = marked.back_by_handover_not_made(&mark, Default::default(), false);
        assert_eq!(code(&not), "not_made");
        assert_eq!(code(&UpdateState { back_not_made: None, ..not }), "not_made");
    }

    #[tokio::test]
    async fn an_ask_is_taken_up_by_the_api_alone() {
        // Said of nothing: an API that is away, one that does not answer, and a name that is no name.
        let away = || Some((std::path::PathBuf::from("nowhere.sock"), "secret".to_string()));
        for (api, ask) in [(None, "ask-one-1"), (away(), "ask-one-1"), (away(), "ask one&x=1")] {
            let said = take_up(api, ask).await;
            assert!(!said.ok && said.status.is_none(), "{said:?}");
        }
    }

    #[test]
    fn the_health_says_the_way_back_of_the_version_that_serves() {
        let (_dir, root) = on_disk(&open());
        let serving = Serving::default();
        serving.started(crate::serving::Api::double("1.1.0", "nowhere.sock".into(), "secret".into()));
        let machine = || crate::uplink::Machine { disk: None, oplog_window_secs: None };
        let frame = health(serde_json::json!({}), Some(&root), &serving, machine(), None);
        assert_eq!((frame["t"].as_str(), frame["goBack"]["from"].as_str(), frame["goBack"]["waysBack"].as_u64()), (Some("health"), Some("1.1.0"), Some(0)), "{frame}");
        assert!(health(serde_json::json!({}), None, &serving, machine(), None)["goBack"].is_null(), "no versioned install");
    }

    /// FR-20.153: the API's word goes up as it was given. Whatever is no word on that ask is none, and lgrai.app says it again.
    #[tokio::test]
    async fn the_word_of_the_api_on_an_ask_goes_up_as_it_said_it() {
        let cases = [
            ("200 OK", r#"{"ask":"ask-one-1","state":"waits","code":"till_turn"}"#, Some(serde_json::json!({ "t": "server-ask-answer", "ask": "ask-one-1", "state": "waits", "code": "till_turn" }))),
            ("200 OK", r#"{"ask":"ask-one-1","state":"stands","more":"x"}"#, Some(serde_json::json!({ "t": "server-ask-answer", "ask": "ask-one-1", "state": "stands" }))),
            ("200 OK", r#"{"ask":"ask-one-1"}"#, None),
            ("400 Bad Request", r#"{"ask":"ask-one-1","state":"taken"}"#, None),
        ];
        for (status, body, up) in cases {
            let dir = tempfile::tempdir().unwrap();
            let socket = dir.path().join("api.sock");
            let answer = format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len());
            let api = crate::control::tests::serve_once(&socket, answer.into_bytes());
            let serving = Serving::default();
            serving.started(crate::serving::Api::double("1.1.0", socket, "secret".into()));
            assert_eq!(from_the_cloud(&serving, &serde_json::json!({ "t": "server-ask", "ask": "ask-one-1" })).await, up, "{status} {body}");
            let asked = String::from_utf8(api.join().unwrap()).unwrap();
            assert!(asked.starts_with("POST /way-back/cloud ") && asked.contains(r#""ask":"ask-one-1""#), "{asked}");
        }
    }

    #[tokio::test]
    async fn the_ask_is_read_from_the_api_that_serves() {
        let serving = Serving::default();
        serving.started(crate::serving::Api::double("1.1.0", "nowhere.sock".into(), "secret".into()));
        assert_eq!(ask_of(&serving).await, None, "an API that does not answer asks nothing");
    }
}
