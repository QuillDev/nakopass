//! Finds Chrome's nakopass folders and replaces their files with a signed release.
#![cfg_attr(not(windows), allow(dead_code))]

use minisign_verify::{PublicKey, Signature};
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;
use ureq::Agent;

pub const EXTENSION_ID: &str = "cmiedggglgmacmboadhgdcainnfkiego";
const PUBKEY: &str = include_str!("../../clients/pubkey.txt");
const MAX_ZIP: u64 = 64 * 1024 * 1024;
const MAX_FILES: u64 = 256 * 1024 * 1024;

type Result<T> = std::result::Result<T, String>;

fn json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn version(raw: &str) -> Option<Vec<u32>> {
    raw.split('.').map(|part| part.parse().ok()).collect()
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .ok_or_else(|| format!("Release has no {key}"))
}

/// Folders where a Chrome profile loaded nakopass unpacked.
pub fn folders(user_data: &Path) -> BTreeSet<PathBuf> {
    let profiles = fs::read_dir(user_data).into_iter().flatten().flatten();
    profiles
        .flat_map(|profile| ["Secure Preferences", "Preferences"].map(|f| profile.path().join(f)))
        .filter_map(|file| {
            let prefs = json(&file)?;
            let entry = &prefs["extensions"]["settings"][EXTENSION_ID];
            // 4 is Chrome's location for an extension added with Load unpacked.
            (entry["location"] == 4).then(|| entry["path"].as_str().map(PathBuf::from))?
        })
        .filter(|folder| folder.join("manifest.json").is_file())
        .collect()
}

fn verify(zip: &[u8], signature: &str, expected: &str) -> Result<()> {
    let key = PublicKey::decode(PUBKEY.trim()).map_err(|e| e.to_string())?;
    let signature = Signature::decode(signature).map_err(|e| e.to_string())?;
    key.verify(zip, &signature, false)
        .map_err(|e| e.to_string())?;
    let signed = signature
        .trusted_comment()
        .split('\t')
        .find_map(|f| f.strip_prefix("version:"));
    if signed != Some(expected) {
        return Err("Signed version doesn't match the release".into());
    }
    Ok(())
}

/// Reads the whole archive before anything on disk changes. The manifest comes last.
fn unpack(zip: &[u8], expected: &str, key: &Value) -> Result<Vec<(PathBuf, Vec<u8>)>> {
    let mut archive = zip::ZipArchive::new(Cursor::new(zip)).map_err(|e| e.to_string())?;
    let mut files = Vec::new();
    let mut left = MAX_FILES;
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|e| e.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let path = entry.enclosed_name().ok_or("Release has an unsafe path")?;
        let mut data = Vec::new();
        entry
            .take(left + 1)
            .read_to_end(&mut data)
            .map_err(|e| e.to_string())?;
        left = left
            .checked_sub(data.len() as u64)
            .ok_or("Release is too large")?;
        files.push((path, data));
    }
    files.sort_by_key(|(path, _)| path == Path::new("manifest.json"));
    let manifest: Value = files
        .last()
        .filter(|(path, _)| path == Path::new("manifest.json"))
        .and_then(|(_, data)| serde_json::from_slice(data).ok())
        .ok_or("Release has no manifest")?;
    if manifest["version"] != expected || !key.is_string() || manifest["key"] != *key {
        return Err("Release isn't this extension".into());
    }
    Ok(files)
}

/// An interrupted copy keeps the old manifest version, so the next check repeats it.
fn install(folder: &Path, files: &[(PathBuf, Vec<u8>)]) -> Result<()> {
    for (path, data) in files {
        let target = folder.join(path);
        let part = folder.join(format!("{}.part", path.display()));
        fs::create_dir_all(target.parent().unwrap_or(folder))
            .and_then(|()| fs::write(&part, data))
            .and_then(|()| fs::rename(&part, &target))
            .map_err(|e| format!("Couldn't write {}: {e}", target.display()))?;
    }
    Ok(())
}

fn get(url: &str) -> Result<Vec<u8>> {
    let config = Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(120)))
        .build();
    let mut response = Agent::from(config)
        .get(url)
        .call()
        .map_err(|e| e.to_string())?;
    response
        .body_mut()
        .with_config()
        .limit(MAX_ZIP)
        .read_to_vec()
        .map_err(|e| e.to_string())
}

/// Updates every older folder and returns the version it installed.
pub fn check(manifest_url: &str, folders: &BTreeSet<PathBuf>) -> Result<Option<String>> {
    let release: Value = serde_json::from_slice(&get(manifest_url)?).map_err(|e| e.to_string())?;
    let latest = text(&release, "version")?;
    let newest = version(latest).ok_or("Release has an invalid version")?;
    let old: Vec<_> = folders
        .iter()
        .filter_map(|folder| {
            let manifest = json(&folder.join("manifest.json"))?;
            (version(manifest["version"].as_str()?)? < newest).then_some((folder, manifest))
        })
        .collect();
    if old.is_empty() {
        return Ok(None);
    }
    let zip = get(text(&release, "url")?)?;
    verify(&zip, text(&release, "signature")?, latest)?;
    for (folder, manifest) in old {
        install(folder, &unpack(&zip, latest, &manifest["key"])?)?;
    }
    Ok(Some(latest.to_owned()))
}
