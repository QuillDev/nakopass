use super::*;
use nako_client_api as api;
use nako_client_contracts::{AgentPasskeyInfo, PortalRole};
use reqwest::{
    Client,
    header::{COOKIE, ORIGIN},
    redirect::Policy,
};
use rune::credentials::Credentials;
use std::time::Duration;

const SERVICE: &str = "bot.nako.pass.portal";
const STORAGE: &str = "Could not access Android secure storage.";
const NETWORK: &str = "Could not reach portal. Check your connection and retry.";

pub(super) fn request(handle: AppHandle<State>, action: Action) {
    std::thread::spawn(move || {
        let result = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| "Could not start portal connection.")
            .and_then(|rt| rt.block_on(run(&handle, action)));
        handle.update(move |s, _| {
            if result.is_err() {
                s.vault.keys.clear();
                s.vault.connected = false;
            }
            s.finish(result.map_err(String::from));
        });
    });
}

async fn run(handle: &AppHandle<State>, action: Action) -> Result<Vault, &'static str> {
    let store = Credentials::system();
    if matches!(action, Action::Disconnect) {
        store.delete(SERVICE).map_err(|_| STORAGE)?;
        return Ok(Vault::default());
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
            return Ok(Vault::default());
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
    let me = call(&client, &origin, &session, api::get_me()).await?;
    if !me.signed_in || me.role != Some(PortalRole::Owner) {
        store.delete(SERVICE).map_err(|_| STORAGE)?;
        return Err("Sign in as the portal owner to manage passkeys.");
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
        return Ok(vault);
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
    vault.connected = true;
    Ok(vault)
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
