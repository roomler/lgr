//! What says that a till runs the kept version (FR-20 B59, #1290), compiled into the installer's DLL and the shell.
//!
//! A till that went back runs X from `previous\` while Y, the version that failed there, is the one installed. The next
//! installer would keep Y, as every version it replaces, and X, the one that works, would be gone. So whoever starts X
//! writes this file first, and the installer then leaves `previous\` as it is.
//!
//! In `%ProgramData%`: the till's user may write there and nowhere in Program Files, and the installer, SYSTEM, finds it
//! whether a shell runs or not. ⚠ Anybody may write it, so it is read as a hint and never followed: it holds the length
//! of the file it speaks of, and one that fits no longer says nothing. All it can do is keep a version longer.
#![allow(dead_code)]

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

fn file(program_data: &Path) -> PathBuf {
    program_data.join("LGR Desktop").join("runs-previous")
}

pub fn program_data() -> Option<PathBuf> {
    std::env::var_os("ProgramData").map(PathBuf::from).filter(|p| p.is_absolute())
}

/// `kept`, the program in `previous\`, is the one this till runs.
pub fn say(program_data: &Path, kept: &Path) -> io::Result<()> {
    let length = fs::metadata(kept)?.len();
    let file = file(program_data);
    fs::create_dir_all(file.parent().expect("it has a folder"))?;
    fs::write(&file, length.to_string())?;
    if says(program_data, kept) { Ok(()) } else { Err(io::Error::other("it reads back otherwise")) }
}

/// ⚠ Anything that cannot be read is no.
pub fn says(program_data: &Path, kept: &Path) -> bool {
    let file = file(program_data);
    let small = fs::symlink_metadata(&file).is_ok_and(|m| m.is_file() && m.len() <= 20);
    let said = small.then(|| fs::read_to_string(&file).ok()).flatten().and_then(|t| t.trim().parse::<u64>().ok());
    said.is_some() && said == fs::metadata(kept).ok().map(|m| m.len())
}

/// The installed version is proven: the next one keeps it.
pub fn over(program_data: &Path) -> io::Result<()> {
    match fs::remove_file(file(program_data)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}
