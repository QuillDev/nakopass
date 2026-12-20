import init from "./rune/app.js";
import { normalizePortalOrigin } from "./webauthn.js";

// Bind every action to the tab that opened this popup, even after an async permission prompt.
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const target = { tabId: tab?.id ?? null, tabUrl: tab?.url ?? "" };

async function send(message) {
  const result = await chrome.runtime.sendMessage({ ...target, ...message });
  if (!result?.ok) throw new Error(result?.error || "Could not reach nakopass");
}

async function command(action, value) {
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
    case "login": await chrome.tabs.create({ url: value }); break;
    case "save": await send({ type: "arm_tab", mode: "create", label: value }); break;
    case "use": await send({ type: "arm_tab", mode: "assert", passkeyName: value }); break;
    case "cancel": await send({ type: "disarm_tab" }); break;
    case "remove": await send({ type: "remove_passkey", name: value }); break;
    case "refresh": break;
    default: throw new Error("Unknown action");
  }
  const state = await chrome.runtime.sendMessage({ type: "get_state", ...target });
  const { portal, armed, allPasskeys, sitePasskeys } = state;
  const local = new Set(sitePasskeys.map(p => p.name));
  const recent = state.notice ?? state.lastResult;
  const connected = portal.status === "connected";
  const signIn = portal.status === "signed_out" || portal.status === "not_owner";
  const message = connected ? (recent && Date.now() - recent.at < 300000 ? recent.message : "")
    : portal.message || (signIn ? "Sign in to Nako Portal in this browser." : "Connect to Nako Portal.");
  let pending = null;
  if (armed) {
    pending = armed.mode === "assert"
      ? `Choose “Sign in with a passkey” on this page for ${armed.passkeyAccount || armed.passkeyLabel}.`
      : `Choose “Create a passkey” on this page to save ${armed.label}.`;
  }
  return JSON.stringify({
    origin: state.portalUrl || "", connected, message, needs_login: signIn,
    site: state.tabAllowed ? state.tabHost : null, label: state.defaultLabel || "nako agent", armed: pending,
    keys: allPasskeys.map(({ name, rp_id, label, account }) => ({ name, rp_id, label, account, here: state.tabAllowed && local.has(name) })),
  });
}

globalThis.nakopassCommand = (action, value) => command(action, value).catch(error => Promise.reject(error.message));
try {
  await init();
  document.querySelector("#status").remove();
} catch {
  document.querySelector("#status").textContent = "Could not start nakopass. Reload the extension.";
}
