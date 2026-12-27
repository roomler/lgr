//! A till's sale whose answer has not come, on disk (FR-20.135, B50 step 2).
//!
//! The page puts it here before it sends the sale and takes it away at a final answer, through the
//! proxy (`proxy.rs`, [`PATH`]). So a window that closes, a shell that starts again and a proxy that
//! takes another port lose nothing: the page's own storage is kept by address, and the address changes.
//!
//! ⚠ The shell never reads what a sale says and never throws one away by itself, however old it is:
//! only the page knows that it was answered, and a sale lost here is rung up a second time.
//!
//! ⚠ And one that ended is never offered again: a sale refused for good would be made then, beside the
//! one its cashier rang up instead. An antivirus that holds the file refuses its removal, so the end is
//! written beside the sale instead ([`KeptSales::remove`]), and the file goes at a later read.

use std::collections::HashSet;
use std::io;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// Where the page asks: `GET` for all of them, `PUT` and `DELETE` with the sale's key after it.
pub const PATH: &str = "/__lgr/kept-sale";
/// The most of one sale. A basket of a thousand lines is under half of it.
pub const MAX_BYTES: usize = 1024 * 1024;
/// The most sales at once. A till has one, or one for each cashier who left with an answer owed.
pub const MAX_SALES: usize = 50;

/// How often a file that something else holds is asked for again, 30 ms apart.
const TRIES: u32 = 10;

pub struct KeptSales {
    dir: PathBuf,
    /// The sales this process was told the end of. Held over every step here, so that a sale the page
    /// gave up keeping (its 2 seconds) cannot land after its own end.
    ended: Mutex<HashSet<String>>,
}

/// What is kept, as the page wrote it, and the keys of what is there and cannot be read.
#[derive(Debug, Default, PartialEq)]
pub struct Kept {
    pub sales: Vec<serde_json::Value>,
    pub unreadable: Vec<String>,
}

/// Windows refuses a file that another process holds (an antivirus, a backup tool), at once.
fn again<T>(mut step: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut tries = 1;
    loop {
        match step() {
            Err(e) if e.kind() != io::ErrorKind::NotFound && tries < TRIES => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(30));
            }
            done => return done,
        }
    }
}

/// Whether it is gone, by this call or before it.
fn gone(done: io::Result<()>) -> io::Result<()> {
    match done {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// The sale's `Idempotency-Key` as the web app makes it (`newIdempotencyKey`). It names the file, so
/// nothing else is a name.
pub fn key_ok(key: &str) -> bool {
    key.len() == 32 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

impl KeptSales {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir, ended: Mutex::default() }
    }

    fn ended(&self) -> MutexGuard<'_, HashSet<String>> {
        self.ended.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn file(&self, key: &str) -> PathBuf {
        self.dir.join(format!("{key}.json"))
    }

    /// Beside a sale that ended and could not be removed.
    fn mark(&self, key: &str) -> PathBuf {
        self.dir.join(format!("{key}.ended"))
    }

    fn keys(&self) -> io::Result<Vec<String>> {
        let entries = match std::fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let mut keys = Vec::new();
        for entry in entries {
            let name = entry?.file_name();
            if let Some(key) = name.to_str().and_then(|n| n.strip_suffix(".json")).filter(|k| key_ok(k)) {
                keys.push(key.to_string());
            }
        }
        Ok(keys)
    }

    /// Every sale kept that has not ended. ⚠ One that cannot be read hides no other, and is named: never one sale fewer
    /// without a word. One that ended is removed here, if its file lets go by now.
    pub fn all(&self) -> io::Result<Kept> {
        let ended = self.ended();
        let mut kept = Kept::default();
        for key in self.keys()? {
            if ended.contains(&key) || self.mark(&key).exists() {
                if gone(std::fs::remove_file(self.file(&key))).is_ok() {
                    let _ = std::fs::remove_file(self.mark(&key));
                }
                continue;
            }
            match again(|| std::fs::read(self.file(&key))).map(|bytes| serde_json::from_slice(&bytes)) {
                Ok(Ok(sale)) => kept.sales.push(sale),
                Err(e) if e.kind() == io::ErrorKind::NotFound => {} // taken away meanwhile
                _ => kept.unreadable.push(key),
            }
        }
        Ok(kept)
    }

    /// Keeps it, flushed to the disk before this returns: the sale is sent after it.
    pub fn put(&self, key: &str, sale: &[u8]) -> io::Result<()> {
        let said: serde_json::Value = serde_json::from_slice(sale)?;
        if !key_ok(key) || said.get("key").and_then(|k| k.as_str()) != Some(key) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a sale with this key"));
        }
        let ended = self.ended();
        if ended.contains(key) || self.mark(key).exists() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "this sale has ended"));
        }
        std::fs::create_dir_all(&self.dir)?;
        if !self.file(key).exists() && self.keys()?.len() >= MAX_SALES {
            return Err(io::Error::other("too many sales are kept"));
        }
        crate::keystore::write_atomically(&self.file(key), sale)
    }

    /// Its answer is known. ⚠ A file that does not go gets its end written beside it, which every later read
    /// goes by. An error: neither could be done, and the next shell would offer the sale again.
    pub fn remove(&self, key: &str) -> io::Result<()> {
        if !key_ok(key) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a key"));
        }
        self.ended().insert(key.to_string());
        match gone(again(|| std::fs::remove_file(self.file(key)))) {
            Ok(()) => {
                let _ = std::fs::remove_file(self.mark(key));
                Ok(())
            }
            Err(_) => std::fs::File::create(self.mark(key))?.sync_all(),
        }
    }

    /// One that cannot be read, once a person has looked for its sale: out of the way, and still on the disk.
    pub fn put_aside(&self, key: &str) -> io::Result<()> {
        if !key_ok(key) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a key"));
        }
        let _one_at_a_time = self.ended();
        gone(again(|| std::fs::rename(self.file(key), self.dir.join(format!("{key}.unreadable")))))
    }
}

/// A directory no other test has. Nothing is made yet.
#[cfg(test)]
pub fn test_dir() -> PathBuf {
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("lgr-kept-sale-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Removed with the test.
    struct Dir(PathBuf);
    impl Dir {
        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn kept() -> (Dir, KeptSales) {
        let dir = Dir(test_dir());
        std::fs::create_dir_all(dir.path()).unwrap();
        let kept = KeptSales::new(dir.path().join("kept-sales"));
        (dir, kept)
    }
    fn sale(key: &str) -> Vec<u8> {
        serde_json::json!({ "key": key, "total": 24 }).to_string().into_bytes()
    }

    #[test]
    fn a_sale_is_there_for_the_next_shell_until_it_is_taken_away() {
        let (dir, kept) = kept();
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        assert_eq!(kept.all().unwrap(), Kept::default(), "no directory yet is no sale");
        kept.put(&a, &sale(&a)).unwrap();
        kept.put(&a, &sale(&a)).unwrap();
        kept.put(&b, &sale(&b)).unwrap();
        let next = KeptSales::new(dir.path().join("kept-sales"));
        assert_eq!(next.all().unwrap().sales.len(), 2);
        next.remove(&a).unwrap();
        next.remove(&a).unwrap();
        assert_eq!(next.all().unwrap().sales, vec![serde_json::json!({ "key": b, "total": 24 })]);
    }

    #[test]
    fn a_name_that_is_no_key_reaches_no_file() {
        let (dir, kept) = kept();
        std::fs::write(dir.path().join("settings.json"), "{}").unwrap();
        for bad in ["../settings", "", "A0000000000000000000000000000000", "a", &"a".repeat(33)] {
            assert!(kept.put(bad, &sale(bad)).is_err(), "{bad}");
            assert!(kept.remove(bad).is_err(), "{bad}");
            assert!(kept.put_aside(bad).is_err(), "{bad}");
        }
        assert!(dir.path().join("settings.json").exists());
        assert!(kept.put(&"a".repeat(32), &sale(&"b".repeat(32))).is_err(), "another sale's key");
        assert!(kept.put(&"a".repeat(32), b"{").is_err());
    }

    #[test]
    fn a_disk_that_does_not_take_it_is_an_error() {
        let (dir, _) = kept();
        std::fs::write(dir.path().join("file"), "").unwrap();
        let on_a_file = KeptSales::new(dir.path().join("file"));
        let key = "c".repeat(32);
        assert!(on_a_file.put(&key, &sale(&key)).is_err());
    }

    #[test]
    fn one_that_cannot_be_read_hides_no_other_and_is_put_aside_not_deleted() {
        let (dir, _) = kept();
        let kept = KeptSales::new(dir.path().to_path_buf());
        let (good, bad) = ("a".repeat(32), "c".repeat(32));
        kept.put(&good, &sale(&good)).unwrap();
        std::fs::write(dir.path().join(format!("{bad}.json")), "{").unwrap();
        let all = kept.all().unwrap();
        assert_eq!((all.sales.len(), all.unreadable), (1, vec![bad.clone()]));
        kept.put_aside(&bad).unwrap();
        kept.put_aside(&bad).unwrap();
        assert_eq!(kept.all().unwrap().unreadable, Vec::<String>::new());
        assert_eq!(std::fs::read(dir.path().join(format!("{bad}.unreadable"))).unwrap(), b"{");
    }

    #[test]
    fn a_sale_that_ended_is_not_kept_again_by_a_request_that_came_late() {
        let (_dir, kept) = kept();
        let key = "a".repeat(32);
        kept.remove(&key).unwrap();
        assert!(kept.put(&key, &sale(&key)).is_err());
        assert_eq!(kept.all().unwrap(), Kept::default());
    }

    /// Held as an antivirus holds it: read, and no right to delete it given to anybody.
    #[cfg(windows)]
    fn hold(path: &std::path::Path) -> std::fs::File {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new().read(true).share_mode(1).open(path).unwrap()
    }

    #[cfg(windows)]
    #[test]
    fn a_file_held_for_a_moment_is_removed_once_it_is_let_go() {
        let (dir, kept) = kept();
        let key = "a".repeat(32);
        kept.put(&key, &sale(&key)).unwrap();
        let held = hold(&kept.file(&key));
        let lets_go = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            drop(held);
        });
        kept.remove(&key).unwrap();
        lets_go.join().unwrap();
        assert!(!kept.file(&key).exists() && !kept.mark(&key).exists());
        assert_eq!(KeptSales::new(dir.path().join("kept-sales")).all().unwrap(), Kept::default());
    }

    #[cfg(windows)]
    #[test]
    fn a_file_held_for_longer_has_its_end_written_beside_it_and_no_later_shell_offers_it() {
        let (dir, kept) = kept();
        let (key, other) = ("a".repeat(32), "b".repeat(32));
        kept.put(&key, &sale(&key)).unwrap();
        kept.put(&other, &sale(&other)).unwrap();
        let held = hold(&kept.file(&key));
        kept.remove(&key).unwrap();
        let next = KeptSales::new(dir.path().join("kept-sales"));
        assert!(next.file(&key).exists(), "still held");
        assert_eq!(next.all().unwrap().sales, vec![serde_json::json!({ "key": other, "total": 24 })]);
        assert!(next.put(&key, &sale(&key)).is_err(), "it has ended");
        drop(held);
        assert_eq!(next.all().unwrap().sales.len(), 1);
        assert!(!next.file(&key).exists() && !next.mark(&key).exists());
    }

    #[cfg(windows)]
    #[test]
    fn one_that_can_be_neither_removed_nor_marked_is_an_error() {
        let (dir, kept) = kept();
        let key = "a".repeat(32);
        kept.put(&key, &sale(&key)).unwrap();
        let _held = hold(&kept.file(&key));
        std::fs::create_dir(kept.mark(&key).with_extension("ended")).unwrap();
        assert!(kept.remove(&key).is_err());
        assert_eq!(kept.all().unwrap(), Kept::default(), "this shell knows it all the same");
        drop(dir);
    }

    #[test]
    fn past_the_most_nothing_new_is_kept_and_nothing_kept_is_lost() {
        let (_dir, kept) = kept();
        for i in 0..MAX_SALES {
            let key = format!("{i:032x}");
            kept.put(&key, &sale(&key)).unwrap();
        }
        let more = "f".repeat(32);
        assert!(kept.put(&more, &sale(&more)).is_err());
        let first = format!("{:032x}", 0);
        kept.put(&first, &sale(&first)).unwrap();
        assert_eq!(kept.all().unwrap().sales.len(), MAX_SALES);
    }
}
