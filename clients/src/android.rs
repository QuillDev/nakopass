use super::*;
use nako_client_api as api;
use nako_client_contracts::{AgentPasskeyInfo, VaultLoginInfo};
use nako_client_updater::CheckOutcome;
use reqwest::{Client, header::ORIGIN, redirect::Policy};
use rune::credentials::Credentials;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

#[path = "kept.rs"]
mod kept;

const SERVICE: &str = "bot.nako.pass.portal";
const STORAGE: &str = "Could not access Android secure storage.";
const NETWORK: &str = "Could not reach portal. Check your connection and retry.";
const MANIFEST_URL: &str =
    "https://github.com/QuillDev/nakopass/releases/download/android-latest/latest.json";
const UPDATER_PUBKEY: &str = include_str!("../pubkey.txt");

static UPDATE_CHECKING: AtomicBool = AtomicBool::new(false);

struct CheckingGuard;
impl Drop for CheckingGuard {
    fn drop(&mut self) {
        UPDATE_CHECKING.store(false, Ordering::Release);
    }
}

fn current_version() -> &'static str {
    option_env!("NAKOPASS_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

pub(super) fn version() -> String {
    current_version().to_owned()
}

pub(super) fn check_update(handle: AppHandle<State>) {
    if matches!(
        std::env::var("NAKOPASS_NO_AUTO_UPDATE").as_deref(),
        Ok("1" | "true" | "TRUE")
    ) {
        return;
    }
    let Some(platform) = nako_client_updater::current_platform() else {
        return;
    };
    if UPDATE_CHECKING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    std::thread::spawn(move || {
        let _guard = CheckingGuard;
        let Ok(rt) = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        else {
            return;
        };
        let url = std::env::var("NAKOPASS_UPDATE_URL")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| MANIFEST_URL.to_owned());
        let Ok(client) = Client::builder()
            .user_agent(format!("nakopass/{}", current_version()))
            .timeout(Duration::from_secs(120))
            .build()
        else {
            return;
        };
        let target_apk = std::env::temp_dir().join("update.apk");
        if let Ok(CheckOutcome::Ready { version, .. }) =
            rt.block_on(nako_client_updater::check_and_stage_for(
                &client,
                &url,
                UPDATER_PUBKEY,
                platform,
                current_version(),
                &target_apk,
                "nakopass",
                None,
                |_| {},
            ))
        {
            handle.update(move |s, _| {
                s.update_ready = Some(version);
            });
        }
    });
}

pub(super) fn install_update(version: &str) -> Result<(), String> {
    std::fs::write(std::env::temp_dir().join("install.request"), version)
        .map_err(|_| "Could not start the Android installer.".to_owned())
}

pub(super) fn setup(state: &mut State, request: &str) {
    if std::fs::write(std::env::temp_dir().join("setup.request"), request).is_err() {
        state.error = "Could not open autofill setup.".into();
    }
}

pub(super) fn request(handle: AppHandle<State>, action: Action) {
    std::thread::spawn(move || {
        let result = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| "Could not start portal connection.")
            .and_then(|rt| rt.block_on(run(action)));
        let result = match result {
            Err(LOCKED) => {
                if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    rt.block_on(kept::clear());
                }
                lock_stored_session()
            }
            other => other,
        };
        handle.update(move |s, tx| {
            // An expired vault must not reopen when an earlier read completes.
            if s.vault.prompt.is_some()
                && matches!(result, Ok(Reply::Secret { .. } | Reply::Totp { .. }))
            {
                s.busy = false;
                return;
            }
            let fresh = matches!(result, Ok(Reply::Secret { .. } | Reply::Totp { .. }));
            s.finish(result.map_err(String::from));
            if fresh {
                let code = s.revealed.as_ref().and_then(|r| r.totp.as_ref());
                s.code_ends = code.map(|t| tx.clock() + t.remaining_ms.max(0) as f64 / 1000.);
                if s.code_ends.is_some() {
                    tx.wake_at(tx.clock() + 1.);
                }
            }
            expire(s, 0., tx);
            if s.vault.connected {
                tx.wake_at(tx.clock() + s.vault.expires.saturating_sub(now()) as f64);
            }
        });
    });
}

const LOCKED: &str = "Unlock nakopass";
fn lock_stored_session() -> Result<Reply, &'static str> {
    let store = Credentials::system();
    let entry = store.read(SERVICE).map_err(|_| STORAGE)?.ok_or(STORAGE)?;
    let origin = entry.account().to_owned();
    store.write(SERVICE, &origin, b"").map_err(|_| STORAGE)?;
    Ok(Reply::Vault {
        vault: unlock::locked(origin),
    })
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub(super) fn poll(s: &mut State, clock: f64, tx: &mut rune::Tx) -> bool {
    let expired = expire(s, clock, tx);
    count_down(s, clock, tx) || expired
}

/// Keeps an open login's one-time code current.
fn count_down(s: &mut State, clock: f64, tx: &mut rune::Tx) -> bool {
    let Some(ends) = s.code_ends else {
        return false;
    };
    let Some(revealed) = &mut s.revealed else {
        return false;
    };
    let id = revealed.id.clone();
    let Some(code) = &mut revealed.totp else {
        return false;
    };
    let left = ((ends - clock) * 1000.).ceil() as i64;
    if left <= 0 {
        if s.busy {
            tx.wake_at(clock + 1.);
            return false;
        }
        revealed.totp = None;
        s.code_ends = None;
        s.run(Action::Totp(id));
        return true;
    }
    let changed = (left + 999) / 1000 != (code.remaining_ms + 999) / 1000;
    code.remaining_ms = left;
    tx.wake_at(clock + 1.);
    changed
}

fn expire(s: &mut State, _: f64, _: &mut rune::Tx) -> bool {
    let left = kept::left();
    if !s.vault.connected || (s.vault.expires > now() && !left) {
        return false;
    }
    kept::close();
    let pending = s.busy;
    s.finish(Ok(Reply::Vault {
        vault: unlock::locked(s.vault.origin.clone()),
    }));
    s.busy = pending;
    if !pending {
        s.run(Action::Refresh);
    }
    true
}

#[derive(Deserialize)]
struct Session {
    token: String,
}

async fn run(action: Action) -> Result<Reply, &'static str> {
    let store = Credentials::system();
    let change = if let Action::Connect(ref raw) | Action::ChangePortal(ref raw) = action {
        let url = url::Url::parse(raw).map_err(|_| "Enter a full HTTPS portal address.")?;
        if url.scheme() != "https"
            || url.origin().ascii_serialization() != raw.trim_end_matches('/')
        {
            return Err("Enter just the HTTPS origin, without a path.");
        }
        let origin = url.origin().ascii_serialization();
        if matches!(action, Action::Connect(_)) {
            return Ok(Reply::Vault {
                vault: unlock::locked(origin),
            });
        }
        Some(origin)
    } else {
        None
    };
    let client = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| NETWORK)?;
    let (origin, expires, session) = if let Action::Unlock(ref origin, ref password) = action {
        if password.is_empty() {
            return Err("Enter your master password.");
        }
        let keep = kept::available().await;
        let expires = now() + 900;
        let response = client
            .post(format!("{origin}/api/nakopass/unlock"))
            .header(ORIGIN, origin)
            .header("X-Nako-Client", "android")
            .json(&serde_json::json!({ "password": password, "keep": keep }))
            .send()
            .await
            .map_err(|_| NETWORK)?;
        match response.status().as_u16() {
            200 => {}
            403 => return Err("Incorrect master password. Try again."),
            409 => return Err("Set your master password in Portal → Settings → Account first."),
            429 => return Err("Too many attempts. Try again in a minute."),
            _ => return Err("Could not unlock nakopass. Check your Portal version."),
        }
        let Session { token } = response.json().await.map_err(|_| NETWORK)?;
        if keep {
            let Some(open) = kept::seal(&store, origin, &token).await else {
                lock_on_portal(&client, origin, &token).await;
                return Err("Could not save this unlock behind your fingerprint. Try again.");
            };
            // Autofill reads this entry, so a kept unlock never goes in it.
            store.write(SERVICE, origin, b"").map_err(|_| STORAGE)?;
            (open.origin, open.expires, open.token)
        } else {
            store
                .write(SERVICE, origin, format!("{expires}:{token}").as_bytes())
                .map_err(|_| STORAGE)?;
            (origin.clone(), expires, token)
        }
    } else if change.is_none()
        && !matches!(action, Action::Disconnect)
        && let Some(open) = kept::current()
    {
        (open.origin, open.expires, open.token)
    } else if change.is_none() && !matches!(action, Action::Disconnect) && kept::exists().await {
        let Some(open) = kept::open(&store).await else {
            let origin = store
                .read(SERVICE)
                .map_err(|_| STORAGE)?
                .map(|entry| entry.account().to_owned())
                .unwrap_or_default();
            let mut vault = unlock::locked(origin);
            vault.kept = kept::exists().await;
            return Ok(Reply::Vault { vault });
        };
        (open.origin, open.expires, open.token)
    } else {
        // Only locking or changing portal gets here with a kept unlock.
        if let Some(open) = kept::current() {
            lock_on_portal(&client, &open.origin, &open.token).await;
        }
        if change.is_some() || matches!(action, Action::Disconnect) {
            kept::clear().await;
        }
        let Some(entry) = store.read(SERVICE).map_err(|_| STORAGE)? else {
            return Ok(Reply::Vault {
                vault: change.map(unlock::locked).unwrap_or_default(),
            });
        };
        let origin = entry.account().to_owned();
        let stored = std::str::from_utf8(entry.secret()).map_err(|_| STORAGE)?;
        // Never reuse a legacy Portal cookie as a vault session.
        let (expires, token) = stored.split_once(':').unwrap_or_default();
        let expires = expires.parse::<u64>().unwrap_or_default();
        let active = expires > now() && !token.is_empty();
        if !active || change.is_some() || matches!(action, Action::Disconnect) {
            let next = change.unwrap_or_else(|| origin.clone());
            if !stored.is_empty() || next != origin {
                store.write(SERVICE, &next, b"").map_err(|_| STORAGE)?;
            }
            if active {
                lock_on_portal(&client, &origin, token).await;
            }
            return Ok(Reply::Vault {
                vault: unlock::locked(next),
            });
        }
        (origin, expires, token.to_owned())
    };

    if let Action::RevealLogin(id) = action {
        let secret = call(&client, &origin, &session, api::reveal_vault_login(&id)).await?;
        return Ok(Reply::Secret {
            secret: RevealedLogin {
                id: secret.id,
                username: secret.username,
                password: secret.password,
                notes: secret.notes,
                has_totp: secret.has_totp,
                totp: secret.totp.map(|t| TotpCode {
                    code: t.code,
                    remaining_ms: t.remaining_ms,
                    period_ms: t.period_ms,
                }),
            },
        });
    }
    if let Action::Totp(id) = action {
        let totp = call(&client, &origin, &session, api::vault_login_totp(&id)).await?;
        return Ok(Reply::Totp {
            id,
            totp: TotpCode {
                code: totp.code,
                remaining_ms: totp.remaining_ms,
                period_ms: totp.period_ms,
            },
        });
    }

    let mut vault = Vault {
        origin,
        expires,
        ..Default::default()
    };
    if let Action::Remove(id) = action {
        let removed = call(
            &client,
            &vault.origin,
            &session,
            api::remove_agent_passkey(&id),
        )
        .await?;
        vault.message = if removed.removed {
            "Passkey deleted"
        } else {
            "Passkey already removed"
        }
        .into();
    } else if let Action::RemoveLogin(id) = action {
        let removed = call(
            &client,
            &vault.origin,
            &session,
            api::remove_vault_login(&id),
        )
        .await?;
        vault.message = if removed.removed {
            "Login deleted"
        } else {
            "Login already removed"
        }
        .into();
    }
    let rows = call(&client, &vault.origin, &session, api::list_agent_passkeys()).await?;
    vault.keys = rows
        .into_iter()
        .map(
            |AgentPasskeyInfo {
                 name,
                 label,
                 rp_id,
                 account,
                 ..
             }| Passkey {
                name,
                label,
                rp_id,
                account,
                here: false,
            },
        )
        .collect();
    let login_rows = call(&client, &vault.origin, &session, api::list_vault_logins()).await?;
    vault.logins = login_rows
        .into_iter()
        .map(
            |VaultLoginInfo {
                 id,
                 label,
                 username,
                 uris,
                 folder,
                 has_password,
                 has_totp,
                 ..
             }| Login {
                id,
                label,
                username,
                uris,
                folder,
                has_password,
                has_totp,
                here: false,
            },
        )
        .collect();
    vault.connected = true;
    Ok(Reply::Vault { vault })
}

async fn lock_on_portal(client: &Client, origin: &str, token: &str) {
    let _ = client
        .post(format!("{origin}/api/nakopass/lock"))
        .header(ORIGIN, origin)
        .header("X-Nako-Client", "android")
        .header("X-Nako-Vault", token)
        .timeout(Duration::from_secs(3))
        .send()
        .await;
}

async fn call<T: serde::de::DeserializeOwned>(
    client: &Client,
    origin: &str,
    session: &str,
    call: api::Call<T>,
) -> Result<T, &'static str> {
    let response = call
        .request(client, origin)
        .map_err(|_| NETWORK)?
        .header("X-Nako-Client", "android")
        .header("X-Nako-Vault", session)
        .header(ORIGIN, origin)
        .send()
        .await
        .map_err(|_| NETWORK)?;
    if response.status().as_u16() == 401 {
        return Err(LOCKED);
    }
    if !response.status().is_success() {
        return Err("Portal rejected this request. Reconnect if your session expired.");
    }
    response
        .json()
        .await
        .map_err(|_| "Unexpected portal response.")
}
