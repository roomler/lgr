//! FR-20.156 (#1911): one process told from the next one that is given its id. Windows gives an id out again within seconds; Linux and
//! macOS do once their numbers have gone round. So a process is its id and the moment it began, as the system itself says it.

use std::sync::atomic::{AtomicU32, Ordering};

/// A process: its id, and when it began in the system's own count. None: the system did not say.
#[derive(Debug, Clone, Copy)]
pub struct Process {
    pub pid: u32,
    pub born: Option<u64>,
}

impl Process {
    #[cfg(any(unix, test))]
    pub fn of(pid: u32) -> Self {
        Self { pid, born: born(pid) }
    }

    /// Whether `other` is this same process. ⚠ Where the start of either is not known the id alone tells, as it did before
    /// FR-20.156, and the log says so.
    pub fn is(&self, other: &Self) -> bool {
        static SAID: AtomicU32 = AtomicU32::new(0);
        if self.pid == other.pid && (self.born.is_none() || other.born.is_none()) && SAID.swap(self.pid, Ordering::Relaxed) != self.pid {
            tracing::warn!(pid = self.pid, "when this process began cannot be read: it is told from another by its id alone");
        }
        self.pid == other.pid && !self.given_out_again(other.born)
    }

    /// The process that has this one's id now, begun at `now`, is another one. ⚠ Never on a start that is not known: what hangs must
    /// still be ended.
    pub fn given_out_again(&self, now: Option<u64>) -> bool {
        self.born.zip(now).is_some_and(|(before, now)| before != now)
    }
}

/// When the process began that has the id `pid`, in the system's own count: fit to compare with another answer of this, no more.
pub fn born(pid: u32) -> Option<u64> {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
        use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        // SAFETY: a handle opened here is closed here.
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let (mut at, mut unused): (FILETIME, [FILETIME; 3]) = std::mem::zeroed();
        let [exit, kernel, user] = &mut unused;
        let read = GetProcessTimes(process, &mut at, exit, kernel, user) != 0;
        CloseHandle(process);
        read.then(|| u64::from(at.dwHighDateTime) << 32 | u64::from(at.dwLowDateTime))
    }
    #[cfg(target_os = "linux")]
    {
        born_in(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
    }
    #[cfg(target_os = "macos")]
    unsafe {
        // SAFETY: the kernel writes no more than the size it is given.
        let (mut info, size): (libc::proc_bsdinfo, _) = (std::mem::zeroed(), std::mem::size_of::<libc::proc_bsdinfo>() as i32);
        let read = libc::proc_pidinfo(pid as i32, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size) == size;
        read.then(|| info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
    }
}

/// The start in `/proc/<pid>/stat`, in clock ticks since the machine's: the 22nd field, counted from after the program's name, which may
/// hold spaces and brackets.
#[cfg(any(target_os = "linux", test))]
fn born_in(stat: &str) -> Option<u64> {
    stat.rsplit_once(')')?.1.split_whitespace().nth(19)?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_process_is_its_id_and_its_start() {
        let p = |pid, born| Process { pid, born };
        assert!(p(41, Some(1)).is(&p(41, Some(1))));
        assert!(!p(41, Some(1)).is(&p(41, Some(2))), "the id given out again");
        assert!(!p(41, Some(1)).is(&p(42, Some(1))));
        for (a, b) in [(None, Some(1)), (Some(1), None), (None, None)] {
            assert!(p(41, a).is(&p(41, b)), "a start that is not known: by the id alone");
        }
    }

    /// The system says the start of a process, the same at each look, and another one of one that began later.
    #[test]
    fn the_system_says_when_a_process_began() {
        let me = Process::of(std::process::id());
        assert!(me.born.is_some() && me.born == born(me.pid));
        std::thread::sleep(std::time::Duration::from_millis(30));
        let mut later = std::process::Command::new(std::env::current_exe().unwrap()).arg("--list").stdout(std::process::Stdio::null()).spawn().unwrap();
        let began = born(later.id());
        later.wait().unwrap();
        assert!(began > me.born, "{began:?} {me:?}");
        assert_eq!(born(u32::MAX - 7), None);
        assert_eq!(born_in("7 (a b) c) S 1 7 7 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 98765 1 2"), Some(98765));
    }
}
