//! What says that a till runs the kept version (FR-20 B59, #1290), compiled into the installer's DLL and the shell.
//!
//! A till that went back runs X from `previous\` while Y, the version that failed there, is the one installed. The next
//! installer would keep Y, as every version it replaces, and X, the one that works, would be gone. So whoever starts X
//! writes this file first, and the installer then leaves `previous\` as it is.
//!
//! In `%ProgramData%`: the till's user may write there and nowhere in Program Files, and the installer, SYSTEM, finds it
//! whether a shell runs or not. ⚠ Anybody may write it, so it is read as a hint and never followed: it holds two lengths,
//! of the file it speaks of and of the installed one that failed, and says nothing once either fits no longer. All it can do is keep a version longer. The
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

/// 0: there is none, after an install that was cut off.
fn length(installed: &Path) -> u64 {
    fs::metadata(installed).map_or(0, |m| m.len())
}

/// `kept`, the program in `previous\`, is the one this till runs, in place of `installed`.
pub fn say(program_data: &Path, kept: &Path, installed: &Path) -> io::Result<()> {
    let word = format!("{} {}", fs::metadata(kept)?.len(), length(installed));
    let file = file(program_data);
    fs::create_dir_all(file.parent().expect("it has a folder"))?;
    fs::write(&file, word)?;
    if says(program_data, kept, installed) { Ok(()) } else { Err(io::Error::other("it reads back otherwise")) }
}

/// ⚠ Anything that cannot be read is no.
pub fn says(program_data: &Path, kept: &Path, installed: &Path) -> bool {
    let (Ok(said), Ok(kept)) = (read(&file(program_data)), fs::metadata(kept)) else { return false };
    let said: Vec<_> = said.split_whitespace().map(str::parse::<u64>).collect();
    said == [Ok(kept.len()), Ok(length(installed))]
}

/// Two numbers of 20 digits, and what is between them.
const LONGEST: u64 = 41;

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
    if !what.is_file() || what.len() > LONGEST {
        return Err(io::Error::other("it is no small file"));
    }
    let mut text = String::new();
    file.take(LONGEST).read_to_string(&mut text)?;
    Ok(text)
}

/// A link is opened itself, and then is neither a file nor a folder. ⚠ A pipe is not let act as whoever opens it. ⚠ One that
/// another program holds, to be asked before anybody opens it (an oplock), is an error at once: `CreateFile` waits for that
/// answer without an end, and here the till is shut meanwhile. That is why it is `NtOpenFile`.
#[cfg(windows)]
pub(crate) fn open(path: &Path) -> io::Result<fs::File> {
    use std::os::windows::{ffi::OsStrExt, io::FromRawHandle};
    use windows_sys::Wdk::{Foundation::OBJECT_ATTRIBUTES, Storage::FileSystem as nt};
    use windows_sys::Win32::Foundation::{RtlNtStatusToDosError, STATUS_OPLOCK_BREAK_IN_PROGRESS, UNICODE_STRING};
    use windows_sys::Win32::Security::{SecurityAnonymous, SECURITY_QUALITY_OF_SERVICE};
    use windows_sys::Win32::{Storage::FileSystem as w, System::IO::IO_STATUS_BLOCK};
    // What Windows itself makes of an absolute path.
    let mut name: Vec<u16> = r"\??\".encode_utf16().collect();
    name.extend(path.as_os_str().encode_wide().map(|c| if c == u16::from(b'/') { u16::from(b'\\') } else { c }));
    let bytes = u16::try_from(name.len() * 2).map_err(|_| io::Error::other("its name is too long"))?;
    let object = UNICODE_STRING { Length: bytes, MaximumLength: bytes, Buffer: name.as_mut_ptr() };
    let who = SECURITY_QUALITY_OF_SERVICE { Length: std::mem::size_of::<SECURITY_QUALITY_OF_SERVICE>() as u32, ImpersonationLevel: SecurityAnonymous, ContextTrackingMode: 0, EffectiveOnly: 1 };
    let attributes = OBJECT_ATTRIBUTES {
        Length: std::mem::size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: std::ptr::null_mut(),
        ObjectName: &object,
        // OBJ_CASE_INSENSITIVE
        Attributes: 0x40,
        SecurityDescriptor: std::ptr::null(),
        SecurityQualityOfService: std::ptr::from_ref(&who).cast(),
    };
    let mut handle = std::ptr::null_mut();
    // SAFETY: all of it outlives the call, and a handle that is given is this function's alone.
    let (said, file) = unsafe {
        let mut status: IO_STATUS_BLOCK = std::mem::zeroed();
        let options = nt::FILE_OPEN_REPARSE_POINT | nt::FILE_OPEN_FOR_BACKUP_INTENT | nt::FILE_SYNCHRONOUS_IO_NONALERT | nt::FILE_COMPLETE_IF_OPLOCKED;
        let said = nt::NtOpenFile(&mut handle, w::FILE_GENERIC_READ, &attributes, &mut status, w::FILE_SHARE_READ | w::FILE_SHARE_WRITE, options);
        if said < 0 {
            return Err(io::Error::from_raw_os_error(RtlNtStatusToDosError(said) as i32));
        }
        (said, fs::File::from_raw_handle(handle.cast()))
    };
    if said == STATUS_OPLOCK_BREAK_IN_PROGRESS {
        return Err(io::Error::other("another program holds it"));
    }
    match unsafe { w::GetFileType(handle) } {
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
