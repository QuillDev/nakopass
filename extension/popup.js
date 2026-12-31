import { unlock } from "./portal.js";
import { createWindow } from "./blood/native.js";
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

// Only the isolated extension popup receives the operation and the master password.
let prompt;
let pending;
const port = chrome.runtime.connect({ name: "confirmation" });
const ready = new Promise(resolve => {
  const heartbeat = setInterval(() => port.postMessage({}), 20000);
  port.onDisconnect.addListener(() => {
    clearInterval(heartbeat);
    if (prompt) window.close();
    resolve();
  });
  port.onMessage.addListener(message => {
    prompt = message;
    if (pending) {
      pending();
      pending = null;
    }
    resolve();
  });
  port.postMessage({ tabId });
});

function form() {
  const accounts = prompt.accounts.map(account => ({ ...account }));
  const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
  for (const group of Map.groupBy(accounts, a => a.label).values()) {
    if (group.length === 1) continue;
    const saved = a => Number.isFinite(a.saved) ? `Saved ${dates.format(a.saved)}` : null;
    for (const [date, keys] of Map.groupBy(group, saved)) {
      keys.forEach((key, i) => {
        key.detail = date && keys.length === 1 ? date : `Passkey ${i + 1}${date ? ` · ${date}` : ""}`;
      });
    }
  }
  const picker = accounts.length > 1 ? accounts.reduce((h, a) => h + (a.detail ? 61 : 48), 187) : 0;
  const height = Math.max(picker, prompt.password ? 342 : 246) + (prompt.host.length > 32 ? 64 : 0);
  document.documentElement.style.height = document.body.style.height = `${Math.min(560, height)}px`;
  return JSON.stringify({ kind: "vault", vault: { origin: prompt.url, prompt: { ...prompt, accounts } } });
}

async function submit(password, selected) {
  if (!prompt) return unlock(connectedPortal, password);
  if (prompt.password) await unlock(prompt.url, password);
  await new Promise(resolve => {
    pending = resolve;
    port.postMessage({ choice: "save", selected });
  });
  return form();
}

let connectedPortal;
let expiry;

async function snapshot() {
  const state = await chrome.runtime.sendMessage({ type: "get_state", ...target });
  const { portal, armed, allPasskeys, sitePasskeys, allLogins = [], siteLogins = [] } = state;
  connectedPortal = state.portalUrl;
  const localKeys = new Set(sitePasskeys.map((p) => p.name));
  const localLogins = new Set(siteLogins.map((l) => l.id));
  const recent = state.notice ?? state.lastResult;
  const connected = portal.status === "connected";
  clearTimeout(expiry);
  if (connected) {
    // Don't leave a revealed login visible past the vault session.
    const { vaultSession } = await chrome.storage.session.get("vaultSession");
    expiry = setTimeout(() => window.close(), (vaultSession?.expires || 0) - Date.now());
  }
  if (portal.status === "locked") {
    return { origin: connectedPortal, prompt: { host: new URL(connectedPortal).host, password: true } };
  }
  let message = connected ? (recent && (!recent.ok || !recent.passkey) && Date.now() - recent.at < 300000 ? recent.message : "")
    : portal.message || "Connect to Nako Portal.";
  if (connected && state.tabAllowed && tabId !== null) {
    const status = await chrome.tabs.sendMessage(tabId, { type: "passkey_status" }, { frameId: 0 }).catch(() => null);
    if (!status) message = "nakopass isn't running on this page. Check site access and reload the tab.";
    else if (status.handoff) message = `Sent to Chrome. ${status.handoff}`;
  }
  let armedNote = null;
  if (armed) {
    armedNote = `Choose “Sign in with a passkey” on this page for ${armed.passkeyAccount || armed.passkeyLabel}.`;
  }
  return {
    origin: state.portalUrl || "", connected, message,
    site: state.tabAllowed ? state.tabHost : null, armed: armedNote,
    keys: allPasskeys.map(({ name, rp_id, label, account }) => ({
      name, rp_id, label, account, here: state.tabAllowed && localKeys.has(name),
    })),
    logins: allLogins.map(({ id, label, username, uris, folder, has_password, has_totp, has_notes }) => ({
      id, label, username, uris, folder, has_password, has_totp, has_notes, here: state.tabAllowed && localLogins.has(id),
    })),
  };
}

async function command(action, value, selected) {
  if (action === "copy") {
    try {
      await navigator.clipboard.writeText(value);
      return JSON.stringify({ kind: "copied" });
    } catch {
      throw new Error("Could not copy. Try again.");
    }
  }
  if (action === "reveal_login") {
    const res = await send({ type: "reveal_login", id: value });
    return JSON.stringify({ kind: "secret", secret: res.data });
  }
  if (action === "totp_login") {
    const res = await send({ type: "totp_login", id: value });
    return JSON.stringify({ kind: "totp", id: value, totp: res.data });
  }
  switch (action) {
    case "refresh":
      await ready;
      if (prompt) return form();
      break;
    case "submit": {
      const next = await submit(value, selected || null);
      if (next) return next;
      break;
    }
    case "lock": await send({ type: "lock" }); break;
    case "browser": port.postMessage({ choice: "browser" }); return;
    case "close": window.close(); return;
    case "connect": {
      const url = normalizePortalOrigin(value);
      if (!url.ok) throw new Error(url.reason);
      if (!url.origin.startsWith("https://")) throw new Error("Use an HTTPS Portal URL.");
      if (!await chrome.permissions.request({ origins: [`${url.origin}/*`] })) {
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
    case "open_import": await chrome.tabs.create({ url: chrome.runtime.getURL("import.html") }); break;
    case "scan": await chrome.tabs.create({ url: chrome.runtime.getURL("scan.html") }); break;
    case "use": await send({ type: "arm_tab", passkeyName: value }); break;
    case "cancel": await send({ type: "disarm_tab" }); break;
    case "remove": await send({ type: "remove_passkey", name: value }); break;
    case "save_login": {
      const { totp_secret, ...login } = JSON.parse(value);
      if (totp_secret.trim()) login.totp_secret = totp_secret;
      await send({ type: "save_login", id: selected || null, login });
      break;
    }
    case "remove_login": await send({ type: "remove_login", id: value }); break;
    default: throw new Error("Unknown action");
  }
  return JSON.stringify({ kind: "vault", vault: await snapshot() });
}

const status = document.querySelector("#status");
function failed() {
  document.querySelector("canvas").hidden = true;
  status.hidden = false;
  status.textContent = "Could not start nakopass. Reload the extension.";
}

async function start() {
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const fonts = ["Inter-Regular", "Inter-Medium", "Inter-SemiBold"];
  const icon = fetch("icons/icon-128.png").then(r => r.bytes());
  const host = await createWindow({
    ready: Promise.all(fonts.map(name => document.fonts.load(`14px ${name}`))),
    onError: failed,
    imports: {
      popup_send(ap, an, vp, vn, sp, sn) {
        void run(read(ap, an), read(vp, vn), read(sp, sn)).catch(host.fail);
      },
    },
  });
  const { wasm, signal } = host;
  const bytes = (ptr, len) => new Uint8Array(wasm.memory.buffer, ptr >>> 0, len);
  const read = (ptr, len) => decoder.decode(bytes(ptr, len));
  function pass(data, use) {
    const size = data.length || 1;
    const ptr = wasm.blood_alloc(size, 16);
    bytes(ptr, data.length).set(data);
    let result;
    try { result = use(ptr, data.length); }
    finally { bytes(ptr, data.length).fill(0); }
    // A trap retires the instance. Wipe the input, but only free on success.
    if (!signal.aborted) wasm.blood_free(ptr, size);
    return result;
  }
  let id;
  let ticking;
  function show(reply) {
    pass(encoder.encode(reply), (p, n) => wasm.popup_reply(id, p, n));
    host.wake();
  }
  // Keeps an open login's one-time code current.
  function countDown(login, { code, remaining_ms, period_ms }) {
    const ends = performance.now() + remaining_ms;
    clearInterval(ticking);
    const timer = ticking = setInterval(async () => {
      if (signal.aborted) return clearInterval(timer);
      const left = ends - performance.now();
      if (left > 0) return show(JSON.stringify({ kind: "tick", id: login, totp: { code, period_ms, remaining_ms: Math.ceil(left) } }));
      clearInterval(timer);
      const next = await send({ type: "totp_login", id: login }).catch(() => null);
      if (ticking !== timer || signal.aborted) return;
      show(JSON.stringify({ kind: "tick", id: login, totp: next?.data ?? null }));
      if (next?.data) countDown(login, next.data);
    }, 1000);
  }
  async function run(action, value, selected) {
    if (action !== "copy") {
      clearInterval(ticking);
      ticking = null;
    }
    const reply = await command(action, value, selected).catch(error =>
      JSON.stringify({ kind: "error", error: error.message || "Could not reach the extension" }));
    if (!reply || signal.aborted) return;
    show(reply);
    const { kind, secret, totp } = JSON.parse(reply);
    if (kind === "secret" && secret.totp) countDown(secret.id, secret.totp);
    if (kind === "totp" && totp) countDown(value, totp);
  }
  try {
    const logo = await icon;
    if (signal.aborted) return;
    id = pass(encoder.encode(chrome.runtime.getManifest().version), (vp, vn) =>
      pass(logo, (p, n) => wasm.popup_open(vp, vn, p, n)));
    await run("refresh");
    if (signal.aborted) return;
    status.hidden = true;
    dark.addEventListener("change", host.wake, { signal });
    host.run(() => wasm.popup_turn(id, innerWidth, innerHeight, Number(dark.matches)));
  } catch (error) { host.fail(error); }
}

start().catch(failed);
