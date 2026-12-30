//! What says that a till runs the kept version (FR-20 B59, #1290), compiled into the installer's DLL and the shell.
//!
//! A till that went back runs X from `previous\` while Y, the version that failed there, is the one installed. The next
//! installer would keep Y, as every version it replaces, and X, the one that works, would be gone. So whoever starts X
//! writes this file first, and the installer then leaves `previous\` as it is.
//!
//! In `%ProgramData%`: the till's user may write there and nowhere in Program Files, and the installer, SYSTEM, finds it
//! whether a shell runs or not. ⚠ Anybody may write it, so it is read as a hint and never followed: it holds the length
//! of the file it speaks of, and one that fits no longer says nothing. All it can do is keep a version longer. The
//! installer only ever reads it: it is written, and removed once the installed version is proven, by the shell.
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
    let said = read(&file(program_data)).ok().and_then(|t| t.trim().parse::<u64>().ok());
    said.is_some() && said == fs::metadata(kept).ok().map(|m| m.len())
}

/// A small plain file in a plain folder: no link of either is followed, and nothing but a file on a disk is read.
fn read(file: &Path) -> io::Result<String> {
    use std::io::Read;
    // Held until the file is read, so that the folder stays the one that was looked at.
    let folder = open(file.parent().expect("it has a folder"))?;
    if !folder.metadata()?.is_dir() {
        return Err(io::Error::other("its folder is none"));
    }
    let file = open(file)?;
    let what = file.metadata()?;
    if !what.is_file() || what.len() > 20 {
        return Err(io::Error::other("it is no small file"));
    }
    let mut text = String::new();
    file.take(20).read_to_string(&mut text)?;
    Ok(text)
}

/// A link is opened itself, and then is neither a file nor a folder. ⚠ A pipe is not let act as whoever opens it.
#[cfg(windows)]
pub(crate) fn open(path: &Path) -> io::Result<fs::File> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem as w;
    let file = fs::File::options()
        .read(true)
        .share_mode(w::FILE_SHARE_READ | w::FILE_SHARE_WRITE)
        .custom_flags(w::FILE_FLAG_OPEN_REPARSE_POINT | w::FILE_FLAG_BACKUP_SEMANTICS)
        .security_qos_flags(w::SECURITY_ANONYMOUS)
        .open(path)?;
    match unsafe { w::GetFileType(file.as_raw_handle().cast()) } {
        w::FILE_TYPE_DISK => Ok(file),
        _ => Err(io::Error::other("it is not on a disk")),
    }
}
#[cfg(not(windows))]
pub(crate) fn open(path: &Path) -> io::Result<fs::File> {
    if fs::symlink_metadata(path)?.is_symlink() { Err(io::Error::other("it is a link")) } else { fs::File::open(path) }
}

/// The installed version is proven: the next one keeps it. ⚠ The shell's alone, with the rights of who is signed in.
pub fn over(program_data: &Path) -> io::Result<()> {
    match fs::remove_file(file(program_data)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}
