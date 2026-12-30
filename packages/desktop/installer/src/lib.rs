//! What the per-machine MSI of LGR Desktop does of its own (FR-20 B59, #1290): the installer of a version Y keeps the
//! version X it replaces in `previous\`, so that Y's start guard has something to go back to with a standard user's
//! rights. `wix/keep-previous.wxs` says when each action runs, and why there.
#![cfg_attr(not(windows), allow(dead_code))]

mod ask;
mod folder;
mod in_use;
mod keep;
#[cfg(windows)]
mod msi;
mod net;
