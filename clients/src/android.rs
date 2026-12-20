use super::*;
use nako_client_api as api;
use nako_client_contracts::{AgentPasskeyInfo, PortalRole, VaultLoginInfo};
use nako_client_updater::CheckOutcome;
use reqwest::{
    Client,
    header::{COOKIE, ORIGIN},
    redirect::Policy,
};
use rune::credentials::Credentials;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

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
        if let Ok(CheckOutcome::Ready { version, .. }) = rt.block_on(
            nako_client_updater::check_and_stage_for(
                &client,
                &url,
                UPDATER_PUBKEY,
                platform,
                current_version(),
                &target_apk,
                "nakopass",
                None,
                |_| {},
            ),
        ) {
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

pub(super) fn autofill_enabled() -> bool {
    std::fs::read_to_string(std::env::temp_dir().join("autofill.enabled"))
        .map(|s| s.trim() == "1")
        .unwrap_or(true)
}

pub(super) fn enable_autofill() -> Result<(), String> {
    std::fs::write(std::env::temp_dir().join("autofill.request"), "1")
        .map_err(|_| "Could not open Android autofill settings.".to_owned())
}

pub(super) fn request(handle: AppHandle<State>, action: Action) {
    let resets_vault = !matches!(action, Action::RevealLogin(_) | Action::Totp(_));
    std::thread::spawn(move || {
        let result = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| "Could not start portal connection.")
            .and_then(|rt| rt.block_on(run(&handle, action)));
        handle.update(move |s, _| {
            if result.is_err() && resets_vault {
                s.vault.keys.clear();
                s.vault.logins.clear();
                s.vault.connected = false;
            }
            s.finish(result.map_err(String::from));
        });
    });
}

async fn run(handle: &AppHandle<State>, action: Action) -> Result<Reply, &'static str> {
    if matches!(action, Action::FillLogin(_) | Action::FillTotp(_)) {
        return Err("Autofill runs from Android system suggestions.");
    }
    let store = Credentials::system();
    if matches!(action, Action::Disconnect) {
        store.delete(SERVICE).map_err(|_| STORAGE)?;
        return Ok(Reply::Vault {
            vault: Vault::default(),
        });
    }
    let connecting = matches!(action, Action::Connect(_));
    let (origin, session) = if let Action::Connect(ref raw) = action {
        let url = url::Url::parse(raw).map_err(|_| "Enter a full HTTPS portal address.")?;
        if url.scheme() != "https"
            || url.origin().ascii_serialization() != raw.trim_end_matches('/')
        {
            return Err("Enter just the HTTPS origin, without a path.");
        }
        let origin = url.origin().ascii_serialization();
        let pending = nako_client_auth::native::begin_signin(&origin)
            .await
            .map_err(|_| "Could not start sign-in.")?;
        let link = pending.browser_url.clone();
        let (send, opened) = tokio::sync::oneshot::channel();
        handle.update(move |_, tx| {
            let _ = send.send(tx.open_url_redacted(&link).is_ok());
        });
        if !matches!(opened.await, Ok(true)) {
            return Err("Could not open your browser.");
        }
        let session = pending
            .finish(Duration::from_secs(120))
            .await
            .map_err(|_| "Portal sign-in did not finish. Try again.")?;
        (origin, session)
    } else {
        let Some(entry) = store.read(SERVICE).map_err(|_| STORAGE)? else {
            return Ok(Reply::Vault {
                vault: Vault::default(),
            });
        };
        (
            entry.account().to_owned(),
            std::str::from_utf8(entry.secret())
                .map_err(|_| STORAGE)?
                .to_owned(),
        )
    };
    let client = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| NETWORK)?;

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
            },
        });
    }

    let me = call(&client, &origin, &session, api::get_me()).await?;
    if !me.signed_in || me.role != Some(PortalRole::Owner) {
        store.delete(SERVICE).map_err(|_| STORAGE)?;
        return Err("Sign in as the portal owner to manage your vault.");
    }
    if connecting {
        store
            .write(SERVICE, &origin, session.as_bytes())
            .map_err(|_| STORAGE)?;
    }
    let mut vault = Vault {
        origin,
        ..Default::default()
    };
    if !me.connected {
        vault.message = "The agent is offline.".into();
        return Ok(Reply::Vault { vault });
    }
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
    let login_rows = call(&client, &vault.origin, &session, api::list_vault_logins())
        .await
        .unwrap_or_default();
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

async fn call<T: serde::de::DeserializeOwned>(
    client: &Client,
    origin: &str,
    session: &str,
    call: api::Call<T>,
) -> Result<T, &'static str> {
    let response = call
        .request(client, origin)
        .map_err(|_| NETWORK)?
        .header(COOKIE, session)
        .header(ORIGIN, origin)
        .send()
        .await
        .map_err(|_| NETWORK)?;
    if !response.status().is_success() {
        return Err("Portal rejected this request. Reconnect if your session expired.");
    }
    response
        .json()
        .await
        .map_err(|_| "Unexpected portal response.")
}
