use crate::update;
use std::error::Error;
use std::fs::{self, File};
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;
use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_ICONINFORMATION, MessageBoxW};
use winreg::{RegKey, enums::HKEY_CURRENT_USER};

const MANIFEST_URL: &str =
    "https://github.com/QuillDev/nakopass/releases/download/chrome-latest/latest.json";
const EVERY: Duration = Duration::from_secs(10 * 60);
const EXE: &str = "nakopass-updater.exe";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn local() -> Result<PathBuf, Box<dyn Error>> {
    Ok(std::env::var_os("LOCALAPPDATA")
        .ok_or("Windows has no local app folder")?
        .into())
}

fn message(text: &str, icon: u32) {
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<_>>();
    let (text, title) = (wide(text), wide("nakopass updater"));
    unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), icon) };
}

fn install() -> Result<String, Box<dyn Error>> {
    let folders = update::folders(&local()?.join("Google/Chrome/User Data"));
    if folders.is_empty() {
        return Err("Couldn't find nakopass in Chrome. Load it in chrome://extensions, then open this again.".into());
    }
    let home = local()?.join("nakopass-updater");
    let target = home.join(EXE);
    fs::create_dir_all(&home)?;
    let current = std::env::current_exe()?;
    // Stop an older copy so its file can be replaced.
    let _ = Command::new("taskkill")
        .args([
            "/F",
            "/IM",
            EXE,
            "/FI",
            &format!("PID ne {}", std::process::id()),
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .status();
    if current != target {
        std::thread::sleep(Duration::from_millis(500));
        fs::copy(&current, &target)?;
    }
    let (run, _) = RegKey::predef(HKEY_CURRENT_USER)
        .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run")?;
    run.set_value(
        "nakopass-updater",
        &format!("\"{}\" --run", target.display()),
    )?;
    Command::new(&target).arg("--run").spawn()?;
    let list: Vec<_> = folders.iter().map(|f| f.display().to_string()).collect();
    Ok(format!(
        "nakopass will now update itself in:\n\n{}",
        list.join("\n")
    ))
}

fn run() -> Result<(), Box<dyn Error>> {
    let home = local()?.join("nakopass-updater");
    let lock = File::create(home.join("lock"))?;
    if lock.try_lock().is_err() {
        return Ok(());
    }
    let url = std::env::var("NAKOPASS_UPDATE_URL").unwrap_or_else(|_| MANIFEST_URL.into());
    loop {
        // Find the folders each time, in case nakopass was loaded from somewhere else.
        let folders = update::folders(&local()?.join("Google/Chrome/User Data"));
        // The log holds only the last result.
        let result = match update::check(&url, &folders) {
            Ok(Some(version)) => format!("Installed {version}"),
            Ok(None) => format!("Up to date, {} folder(s)", folders.len()),
            Err(error) => error,
        };
        let _ = File::create(home.join("last-check.txt"))
            .and_then(|mut f| f.write_all(result.as_bytes()));
        std::thread::sleep(EVERY);
    }
}

pub fn main() {
    if std::env::args().nth(1).as_deref() == Some("--run") {
        let _ = run();
        return;
    }
    match install() {
        Ok(text) => message(&text, MB_ICONINFORMATION),
        Err(error) => message(&error.to_string(), MB_ICONERROR),
    }
}
