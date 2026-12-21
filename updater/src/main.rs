//! Keeps the unpacked Chrome extension current on Windows.
//! Opening it installs it for this user. Windows then runs it with `--run` at sign-in.
#![cfg_attr(windows, windows_subsystem = "windows")]

mod update;

#[cfg(windows)]
mod windows;

#[cfg(windows)]
fn main() {
    windows::main();
}

#[cfg(not(windows))]
fn main() {
    eprintln!("The nakopass updater runs on Windows.");
    std::process::exit(1);
}
