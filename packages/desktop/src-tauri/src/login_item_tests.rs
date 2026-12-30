use super::*;

const ON: [u8; 12] = [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
/// As Task Manager writes it: 3, and when.
const OFF: [u8; 12] = [3, 0, 0, 0, 0x4a, 0x1c, 0x5e, 0x0b, 0x21, 0x7a, 0xdc, 0x01];

#[test]
fn it_is_written_only_where_it_is_missing_and_nobody_switched_it_off() {
    let has = |v: &[u8]| Has::Value(v.to_vec());
    let none = [Has::Nothing, Has::Nothing];
    // As the per-user uninstaller leaves it: the entry gone, the switch as it was.
    assert!(missing(true, &Has::Nothing, &has(&ON), &none));
    assert!(missing(true, &Has::Nothing, &Has::Nothing, &none));
    assert!(missing(true, &Has::Nothing, &has(&[6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), &[has(&[0; 4]), Has::Nothing]));

    assert!(!missing(false, &Has::Nothing, &has(&ON), &none), "the settings do not ask for it");
    for line in [has(b"another program"), has(b""), Has::Unread] {
        assert!(!missing(true, &line, &has(&ON), &none), "{line:?}");
    }
    let late = [2, 0, 0, 0, 0x4a, 0x1c, 0x5e, 0x0b, 0x21, 0x7a, 0xdc, 0x01];
    for switch in [has(&OFF), has(&[1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), has(&late), has(&[2]), has(&[]), Has::Unread] {
        assert!(!missing(true, &Has::Nothing, &switch, &none), "{switch:?}");
    }
    for policy in [has(&[1, 0, 0, 0]), Has::Unread] {
        assert!(!missing(true, &Has::Nothing, &has(&ON), &[policy.clone(), Has::Nothing]), "the machine's {policy:?}");
        assert!(!missing(true, &Has::Nothing, &has(&ON), &[Has::Nothing, policy.clone()]), "the user's {policy:?}");
    }
}

/// In a key of its own, never Windows' own one.
#[cfg(windows)]
#[test]
fn a_start_writes_the_entry_and_leaves_windows_own_switch_alone() {
    use super::here::*;
    use std::path::Path;
    use windows_sys::Win32::System::Registry::{RegDeleteTreeW, HKEY_CURRENT_USER, REG_BINARY, REG_DWORD};
    let under = format!(r"SOFTWARE\lgr-login-item-test-{}", crate::check::new_id());
    let name = "LGR Desktop";
    let (run, switch) = (format!(r"{under}\{RUN}"), format!(r"{under}\{SWITCH}"));
    let kept = Path::new(r"C:\Program Files\LGR Desktop\previous\lgr-desktop.exe");
    let line = Has::Value("C:\\Program Files\\LGR Desktop\\lgr-desktop.exe \0".encode_utf16().flat_map(u16::to_le_bytes).collect());
    let forget = |key: &str| {
        let key: Vec<u16> = key.encode_utf16().chain(Some(0)).collect();
        // SAFETY: the name ends in NUL and outlives the call.
        unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, key.as_ptr()) }
    };

    assert_eq!(restore(&under, name, kept, false), Ok(false));
    assert_eq!(read(HKEY_CURRENT_USER, &run, name), Has::Nothing);
    assert_eq!(restore(&under, name, kept, true), Ok(true));
    assert_eq!(read(HKEY_CURRENT_USER, &run, name), line, "the installed program, also from previous");
    assert_eq!(read(HKEY_CURRENT_USER, &switch, name), Has::Nothing, "Windows' switch is not touched");
    assert_eq!(restore(&under, name, kept, true), Ok(false), "it is there now");

    forget(&run);
    set(&switch, name, REG_BINARY, &OFF).unwrap();
    assert_eq!(restore(&under, name, kept, true), Ok(false), "a person switched it off");
    assert_eq!((read(HKEY_CURRENT_USER, &run, name), read(HKEY_CURRENT_USER, &switch, name)), (Has::Nothing, Has::Value(OFF.to_vec())));

    // The same person saves the settings with it on.
    enable(&under, name, kept).unwrap();
    assert_eq!((read(HKEY_CURRENT_USER, &run, name), read(HKEY_CURRENT_USER, &switch, name)), (line, Has::Value(ON.to_vec())));

    forget(&run);
    set(&format!(r"{under}\{}", POLICY.0), POLICY.1, REG_DWORD, &1u32.to_le_bytes()).unwrap();
    assert_eq!(restore(&under, name, kept, true), Ok(false), "a policy switched it off");
    assert_eq!(forget(&under), 0);
}
