//! The System keychain on macOS (FR-20.2, B26): what the node key's file is sealed with (`node_key.rs`).
//!
//! A secret of 32 random bytes, made once by `service install` as root (only root may write the System
//! keychain) and bound to the service's own user id (`SecAccessCreateWithOwnerAndACL`,
//! `kSecUseOnlyUID`): the system hands it to a process of that user and to no other, whatever program
//! asks. Measured on macOS 26.7 (2026-12-29): `nobody` is refused with -25293, and another build of the
//! same program still reads it, so an update signed ad hoc keeps the key.
//!
//! The key itself stays in `keys/node.key`, as on Windows, sealed: another user reads neither, and the
//! file alone (a copied disk, a backup) opens nowhere else.
//!
//! What a real signing identity would add: the item bound to the identity too, so that another program
//! running as the service's user is refused as well.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use anyhow::{bail, Result};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};

pub const SECRET_LEN: usize = 32;
pub type Secret = [u8; SECRET_LEN];
/// Bound into every seal, so what was sealed for another purpose does not open as a key.
const PURPOSE: &[u8] = b"lgr-server node key v1";

fn key(secret: &Secret) -> LessSafeKey {
    LessSafeKey::new(UnboundKey::new(&AES_256_GCM, secret).expect("32 bytes are an AES-256 key"))
}

pub fn seal(secret: &Secret, plain: &[u8]) -> Result<Vec<u8>> {
    let mut nonce = [0u8; NONCE_LEN];
    SystemRandom::new().fill(&mut nonce).map_err(|_| anyhow::anyhow!("no randomness to seal with"))?;
    let mut sealed = plain.to_vec();
    key(secret).seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(PURPOSE), &mut sealed).map_err(|_| anyhow::anyhow!("it could not be sealed"))?;
    Ok([nonce.as_slice(), &sealed].concat())
}

pub fn open(secret: &Secret, sealed: &[u8]) -> Result<Vec<u8>> {
    if sealed.len() < NONCE_LEN {
        bail!("it is too short to be a sealed key");
    }
    let (nonce, body) = sealed.split_at(NONCE_LEN);
    let mut body = body.to_vec();
    let nonce = Nonce::try_assume_unique_for_key(nonce).expect("its length was cut to size");
    let plain = key(secret).open_in_place(nonce, Aad::from(PURPOSE), &mut body).map_err(|_| anyhow::anyhow!("the secret in this Mac's keychain did not seal it"))?;
    Ok(plain.to_vec())
}

/// The secret, for the service's user. `None`: none was made (a server run by hand), or not a Mac.
#[cfg(not(target_os = "macos"))]
pub fn secret() -> Result<Option<Secret>> {
    Ok(None)
}

#[cfg(target_os = "macos")]
pub use mac::{make, secret};

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use std::ffi::{c_char, c_void};
    use std::ptr::{null, null_mut};

    const KEYCHAIN: &[u8] = b"/Library/Keychains/System.keychain\0";
    const SERVICE: &[u8] = b"ai.lgrai.server.node-key";
    const ACCOUNT: &[u8] = b"_lgrserver";
    const NOT_FOUND: i32 = -25300;
    const GENERIC_PASSWORD: u32 = u32::from_be_bytes(*b"genp");
    const USE_ONLY_UID: u32 = 1;

    #[repr(C)]
    struct Attribute {
        tag: u32,
        length: u32,
        data: *const c_void,
    }
    #[repr(C)]
    struct AttributeList {
        count: u32,
        attr: *const Attribute,
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
    }
    #[link(name = "Security", kind = "framework")]
    extern "C" {
        fn SecKeychainSetUserInteractionAllowed(state: u8) -> i32;
        fn SecKeychainOpen(path: *const c_char, keychain: *mut *const c_void) -> i32;
        fn SecKeychainFindGenericPassword(keychain: *const c_void, service_len: u32, service: *const c_char, account_len: u32, account: *const c_char, len: *mut u32, data: *mut *mut c_void, item: *mut *const c_void) -> i32;
        fn SecKeychainItemFreeContent(attrs: *const c_void, data: *mut c_void) -> i32;
        fn SecKeychainItemCreateFromContent(class: u32, attrs: *const AttributeList, len: u32, data: *const c_void, keychain: *const c_void, access: *const c_void, item: *mut *const c_void) -> i32;
        fn SecAccessCreateWithOwnerAndACL(user: u32, group: u32, owner: u32, acls: *const c_void, error: *mut *const c_void) -> *const c_void;
    }

    /// The System keychain, open; released when it goes. Never a prompt: a daemon has nobody to ask.
    struct Keychain(*const c_void);
    impl Drop for Keychain {
        fn drop(&mut self) {
            // SAFETY: what SecKeychainOpen gave, released once.
            unsafe { CFRelease(self.0) }
        }
    }
    fn system() -> Result<Keychain> {
        let mut k = null();
        // SAFETY: the path is NUL-terminated and `k` is written on success.
        let rc = unsafe {
            SecKeychainSetUserInteractionAllowed(0);
            SecKeychainOpen(KEYCHAIN.as_ptr().cast(), &mut k)
        };
        if rc != 0 || k.is_null() {
            bail!("the System keychain does not open ({rc})");
        }
        Ok(Keychain(k))
    }

    pub fn secret() -> Result<Option<Secret>> {
        let k = system()?;
        let (mut len, mut data) = (0u32, null_mut());
        // SAFETY: the names carry their lengths; `data` is freed below, once, after it was copied.
        let rc = unsafe {
            SecKeychainFindGenericPassword(k.0, SERVICE.len() as u32, SERVICE.as_ptr().cast(), ACCOUNT.len() as u32, ACCOUNT.as_ptr().cast(), &mut len, &mut data, null_mut())
        };
        match rc {
            0 => {
                let bytes = unsafe { std::slice::from_raw_parts(data.cast::<u8>(), len as usize) }.to_vec();
                unsafe { SecKeychainItemFreeContent(null(), data) };
                Ok(Some(bytes.try_into().map_err(|_| anyhow::anyhow!("the keychain's secret for the node key is not {SECRET_LEN} bytes"))?))
            }
            NOT_FOUND => Ok(None),
            rc => bail!("the System keychain does not hand out the node key's secret ({rc})"),
        }
    }

    /// Made once, as root, for the user `uid` alone. One that is there stays: a new one would open no
    /// key sealed before.
    pub fn make(uid: u32) -> Result<()> {
        let k = system()?;
        let mut item = null();
        // SAFETY: asks for the item, never for what it holds, which root may not read either.
        let there = unsafe {
            SecKeychainFindGenericPassword(k.0, SERVICE.len() as u32, SERVICE.as_ptr().cast(), ACCOUNT.len() as u32, ACCOUNT.as_ptr().cast(), null_mut(), null_mut(), &mut item)
        };
        if there == 0 {
            unsafe { CFRelease(item) };
            return Ok(());
        }
        if there != NOT_FOUND {
            bail!("the System keychain could not be searched ({there})");
        }
        let mut secret: Secret = [0; SECRET_LEN];
        SystemRandom::new().fill(&mut secret).map_err(|_| anyhow::anyhow!("no randomness for the node key's secret"))?;
        let attr = |tag: &[u8; 4], value: &'static [u8]| Attribute { tag: u32::from_be_bytes(*tag), length: value.len() as u32, data: value.as_ptr().cast() };
        let attrs = [attr(b"svce", SERVICE), attr(b"acct", ACCOUNT), attr(b"labl", b"LGR Server node key")];
        let list = AttributeList { count: attrs.len() as u32, attr: attrs.as_ptr() };
        // SAFETY: every pointer is to a live local; `access` is released once it was used.
        let rc = unsafe {
            let access = SecAccessCreateWithOwnerAndACL(uid, 0, USE_ONLY_UID, null(), null_mut());
            if access.is_null() {
                bail!("no access list for the node key's secret");
            }
            let rc = SecKeychainItemCreateFromContent(GENERIC_PASSWORD, &list, SECRET_LEN as u32, secret.as_ptr().cast(), k.0, access, null_mut());
            CFRelease(access);
            rc
        };
        if rc != 0 {
            bail!("the node key's secret could not be put in the System keychain ({rc})");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seal_opens_with_its_own_secret_and_whole_only() {
        let sealed = seal(&[1; 32], b"the key").unwrap();
        assert_eq!(open(&[1; 32], &sealed).unwrap(), b"the key");
        assert_ne!(sealed, seal(&[1; 32], b"the key").unwrap(), "a nonce of its own each time");
        let mut cut = sealed.clone();
        *cut.last_mut().unwrap() ^= 1;
        for (secret, bytes) in [([2; 32], &sealed[..]), ([1; 32], &cut[..]), ([1; 32], &sealed[..5]), ([1; 32], b"")] {
            assert!(open(&secret, bytes).is_err());
        }
    }

    /// Run by `scripts/macos-service-lane.sh` as each user in turn, after `service install`: this is not
    /// the program that made the secret, so what it is told turns on the user alone.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "asks the real System keychain; the lane runs it"]
    fn whether_the_keychain_hands_out_the_secret() {
        println!("the secret: {}", match secret() {
            Ok(Some(_)) => "handed out".to_string(),
            Ok(None) => "none".to_string(),
            Err(e) => format!("refused: {e}"),
        });
    }
}
