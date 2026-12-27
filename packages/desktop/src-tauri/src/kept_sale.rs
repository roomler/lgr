//! A till's sale whose answer has not come, on disk (FR-20.135, B50 step 2).
//!
//! The page puts it here before it sends the sale and takes it away at a final answer, through the
//! proxy (`proxy.rs`, [`PATH`]). So a window that closes, a shell that starts again and a proxy that
//! takes another port lose nothing: the page's own storage is kept by address, and the address changes.
//!
//! ⚠ The shell never reads what a sale says and never throws one away by itself, however old it is:
//! only the page knows that it was answered, and a sale lost here is rung up a second time.

use std::io;
use std::path::PathBuf;

/// Where the page asks: `GET` for all of them, `PUT` and `DELETE` with the sale's key after it.
pub const PATH: &str = "/__lgr/kept-sale";
/// The most of one sale. A basket of a thousand lines is under half of it.
pub const MAX_BYTES: usize = 1024 * 1024;
/// The most sales at once. A till has one, or one for each cashier who left with an answer owed.
pub const MAX_SALES: usize = 50;

pub struct KeptSales {
    dir: PathBuf,
}

/// The sale's `Idempotency-Key` as the web app makes it (`newIdempotencyKey`). It names the file, so
/// nothing else is a name.
pub fn key_ok(key: &str) -> bool {
    key.len() == 32 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

impl KeptSales {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn file(&self, key: &str) -> PathBuf {
        self.dir.join(format!("{key}.json"))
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

    /// Every sale kept, as the page wrote it. A file that cannot be read is an error, never one sale fewer.
    pub fn all(&self) -> io::Result<Vec<serde_json::Value>> {
        let mut sales = Vec::new();
        for key in self.keys()? {
            match std::fs::read(self.file(&key)) {
                Ok(bytes) => sales.push(serde_json::from_slice(&bytes)?),
                Err(e) if e.kind() == io::ErrorKind::NotFound => {} // taken away meanwhile
                Err(e) => return Err(e),
            }
        }
        Ok(sales)
    }

    /// Keeps it, flushed to the disk before this returns: the sale is sent after it.
    pub fn put(&self, key: &str, sale: &[u8]) -> io::Result<()> {
        let said: serde_json::Value = serde_json::from_slice(sale)?;
        if !key_ok(key) || said.get("key").and_then(|k| k.as_str()) != Some(key) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a sale with this key"));
        }
        std::fs::create_dir_all(&self.dir)?;
        if !self.file(key).exists() && self.keys()?.len() >= MAX_SALES {
            return Err(io::Error::other("too many sales are kept"));
        }
        crate::keystore::write_atomically(&self.file(key), sale)
    }

    pub fn remove(&self, key: &str) -> io::Result<()> {
        if !key_ok(key) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a key"));
        }
        match std::fs::remove_file(self.file(key)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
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
        assert!(kept.all().unwrap().is_empty(), "no directory yet is no sale");
        kept.put(&a, &sale(&a)).unwrap();
        kept.put(&a, &sale(&a)).unwrap();
        kept.put(&b, &sale(&b)).unwrap();
        let next = KeptSales::new(dir.path().join("kept-sales"));
        assert_eq!(next.all().unwrap().len(), 2);
        next.remove(&a).unwrap();
        next.remove(&a).unwrap();
        assert_eq!(next.all().unwrap(), vec![serde_json::json!({ "key": b, "total": 24 })]);
    }

    #[test]
    fn a_name_that_is_no_key_reaches_no_file() {
        let (dir, kept) = kept();
        std::fs::write(dir.path().join("settings.json"), "{}").unwrap();
        for bad in ["../settings", "", "A0000000000000000000000000000000", "a", &"a".repeat(33)] {
            assert!(kept.put(bad, &sale(bad)).is_err(), "{bad}");
            assert!(kept.remove(bad).is_err(), "{bad}");
        }
        assert!(dir.path().join("settings.json").exists());
        assert!(kept.put(&"a".repeat(32), &sale(&"b".repeat(32))).is_err(), "another sale's key");
        assert!(kept.put(&"a".repeat(32), b"{").is_err());
    }

    #[test]
    fn a_disk_that_does_not_take_it_is_an_error_and_so_is_a_file_that_cannot_be_read() {
        let (dir, _) = kept();
        std::fs::write(dir.path().join("file"), "").unwrap();
        let on_a_file = KeptSales::new(dir.path().join("file"));
        let key = "c".repeat(32);
        assert!(on_a_file.put(&key, &sale(&key)).is_err());
        let kept = KeptSales::new(dir.path().to_path_buf());
        std::fs::write(dir.path().join(format!("{key}.json")), "{").unwrap();
        assert!(kept.all().is_err());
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
        assert_eq!(kept.all().unwrap().len(), MAX_SALES);
    }
}
