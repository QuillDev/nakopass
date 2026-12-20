import init from "./rune/app.js";
import { normalizePortalOrigin } from "./webauthn.js";

// Bind every action to the tab that opened this popup, even after an async permission prompt.
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const tabId = tab?.id ?? null;
// Programmatically opened popups may not have activeTab. Ask only the top document.
const page = tabId === null ? null : await chrome.tabs.sendMessage(tabId,
  { type: "fill_document" }, { frameId: 0 }).catch(() => null);
const target = { tabId, tabUrl: tab?.url || page?.origin || "" };
const origin = URL.parse(target.tabUrl)?.origin;
const documentKey = page?.origin === origin && page?.documentKey;

async function send(message) {
  const result = await chrome.runtime.sendMessage({ ...target, ...message });
  if (!result?.ok) throw new Error(result?.error || "Could not reach nakopass");
  return result;
}

async function verifyOwner(options) {
  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options.publicKey);
  const assertion = await navigator.credentials.get({ publicKey });
  const { id, response } = assertion.toJSON();
  const { clientDataJSON, authenticatorData, signature } = response;
  return { challenge_id: options.challenge_id, credential: { id, clientDataJSON, authenticatorData, signature } };
}

// A dedicated extension port keeps the decision out of the site's DOM.
function confirmPasskey() {
  return new Promise((resolve) => {
    const port = chrome.runtime.connect({ name: "confirmation" });
    const offer = document.querySelector("#offer");
    let heartbeat;
    port.onDisconnect.addListener(() => {
      clearInterval(heartbeat);
      if (offer.hidden) resolve(false);
      else window.close();
    });
    port.onMessage.addListener((message) => {
      if (message.signIn) {
        offer.querySelector("h1").textContent = "Sign in with passkey?";
        document.querySelector("#save").textContent = "Sign in";
      }
      document.querySelector("#host").textContent = message.host;
      document.querySelector("#account").textContent = message.account;
      document.querySelector("#status").remove();
      offer.hidden = false;
      heartbeat = setInterval(() => port.postMessage({}), 20000);
      for (const button of offer.querySelectorAll("button")) {
        button.addEventListener("click", async (event) => {
          if (!event.isTrusted) return;
          for (const item of offer.querySelectorAll("button")) item.disabled = true;
          if (button.id !== "save") return port.postMessage({ choice: button.id });
          try {
            button.textContent = message.options ? "Verifying…" : "Saving…";
            const proof = message.options ? await verifyOwner(message.options) : undefined;
            port.postMessage({ choice: "save", proof });
          } catch {
            window.close();
          }
        });
      }
      resolve(true);
    });
    port.postMessage({ tabId });
  });
}

let connectedPortal;

async function snapshot() {
  const state = await chrome.runtime.sendMessage({ type: "get_state", ...target });
  const { portal, armed, allPasskeys, sitePasskeys, allLogins = [], siteLogins = [] } = state;
  connectedPortal = state.portalUrl;
  const localKeys = new Set(sitePasskeys.map((p) => p.name));
  const localLogins = new Set(siteLogins.map((l) => l.id));
  const recent = state.notice ?? state.lastResult;
  const connected = portal.status === "connected";
  const signIn = portal.status === "signed_out" || portal.status === "not_owner";
  let message = connected ? (recent && Date.now() - recent.at < 300000 ? recent.message : "")
    : portal.message || (signIn ? "Sign in to Nako Portal in this browser." : "Connect to Nako Portal.");
  if (connected && state.tabAllowed && tabId !== null) {
    const status = await chrome.tabs.sendMessage(tabId, { type: "passkey_status" }, { frameId: 0 }).catch(() => null);
    if (!status) message = "nakopass isn't running on this page. Check site access and reload the tab.";
    else if (status.handoff) message = `Sent to Chrome. ${status.handoff}`;
  }
  let pending = null;
  if (armed) {
    pending = `Choose “Sign in with a passkey” on this page for ${armed.passkeyAccount || armed.passkeyLabel}.`;
  }
  return {
    origin: state.portalUrl || "", connected, message, needs_login: signIn,
    site: state.tabAllowed ? state.tabHost : null, armed: pending,
    keys: allPasskeys.map(({ name, rp_id, label, account }) => ({
      name, rp_id, label, account, here: state.tabAllowed && localKeys.has(name),
    })),
    logins: allLogins.map(({ id, label, username, uris, folder, has_password, has_totp, has_notes }) => ({
      id, label, username, uris, folder, has_password, has_totp, has_notes, here: state.tabAllowed && localLogins.has(id),
    })),
  };
}

async function command(action, value) {
  if (action === "reveal_login") {
    const res = await send({ type: "reveal_login", id: value });
    return JSON.stringify({ kind: "secret", secret: res.data });
  }
  if (action === "totp_login") {
    const res = await send({ type: "totp_login", id: value });
    return JSON.stringify({ kind: "totp", id: value, totp: res.data });
  }
  switch (action) {
    case "connect": {
      const url = normalizePortalOrigin(value);
      if (!url.ok) throw new Error(url.reason);
      if (!url.isLoopback && !await chrome.permissions.request({ origins: [`${url.origin}/*`] })) {
        throw new Error("Allow access to your portal to connect.");
      }
      await send({ type: "set_portal", url: url.origin });
      break;
    }
    case "fill_login": {
      const filled = documentKey && await chrome.tabs.sendMessage(target.tabId, {
        type: "popup_fill", id: value, origin, documentKey, portalUrl: connectedPortal,
      }, { frameId: 0 }).catch(() => false);
      if (!filled) throw new Error("Focus a matching sign-in field and try again. Reload the page if you just updated.");
      window.close();
      break;
    }
    case "login": await chrome.tabs.create({ url: value }); break;
    case "open_import": await chrome.tabs.create({ url: chrome.runtime.getURL("import.html") }); break;
    case "use": await send({ type: "arm_tab", passkeyName: value }); break;
    case "cancel": await send({ type: "disarm_tab" }); break;
    case "remove": await send({ type: "remove_passkey", name: value }); break;
    case "remove_login": await send({ type: "remove_login", id: value }); break;
    case "refresh": break;
    default: throw new Error("Unknown action");
  }
  return JSON.stringify({ kind: "vault", vault: await snapshot() });
}

if (!await confirmPasskey()) {
  globalThis.nakopassCommand = (action, value) => command(action, value).catch((error) => Promise.reject(error.message));
  try {
    await init();
    document.querySelector("#status").remove();
  } catch {
    document.querySelector("#status").textContent = "Could not start nakopass. Reload the extension.";
  }
}
