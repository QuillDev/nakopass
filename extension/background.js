/** MV3 background service worker for nakopass (click-to-arm passkey saver & browser sign-in). */
import { createPasskeyCredential, isAllowedPasskeyUrl, normalizePortalOrigin, rpIdMatchesHost } from "./webauthn.js";
import {
  checkPortal,
  listPasskeys,
  savePasskey,
  assertPasskey,
  deletePasskey,
  listLogins,
  revealLogin,
  saveLogin,
  getLoginTotp,
  deleteLogin,
  importBitwarden,
} from "./portal.js";

const LOGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const LOGINS_CACHE_TTL_MS = 15_000;
const PENDING_SAVE_TTL_MS = 90_000;
let loginsCache = { portalUrl: "", at: 0, logins: [] };
const shortcutCycle = new Map();

function invalidateLoginsCache() {
  loginsCache = { portalUrl: "", at: 0, logins: [] };
}

async function getCachedLogins(portalUrl, force = false) {
  const now = Date.now();
  if (!force && loginsCache.portalUrl === portalUrl && now - loginsCache.at < LOGINS_CACHE_TTL_MS) {
    return loginsCache.logins;
  }
  const logins = await listLogins(portalUrl);
  loginsCache = { portalUrl, at: now, logins };
  return logins;
}

function isAllowedAutofillUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid page URL" };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    return { ok: false, reason: "Autofill requires an HTTPS page (or localhost)" };
  }
  return { ok: true, url: parsed };
}

function extractHost(raw) {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean || clean.startsWith("androidapp://")) return null;
  try {
    const parsed = new URL(clean.includes("://") ? clean : `https://${clean}`);
    return parsed.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

function isExactHostOnly(host) {
  return host === "localhost" || IPV4_RE.test(host) || host.includes(":");
}

function baseDomain(host) {
  const clean = host.replace(/^www\./, "");
  if (isExactHostOnly(clean)) return clean;
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const tail = parts.slice(-2).join(".");
  if (/^(?:co|com|org|net|gov|edu)\.[a-z]{2}$/.test(tail) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return tail;
}

function loginMatchesHost(uris, tabHost) {
  if (!tabHost || !Array.isArray(uris)) return false;
  const exactOnly = isExactHostOnly(tabHost);
  const tabBase = baseDomain(tabHost);
  return uris.some((raw) => {
    const host = extractHost(raw);
    if (!host) return false;
    if (exactOnly || isExactHostOnly(host)) return host === tabHost;
    return host === tabHost || tabHost.endsWith(`.${host}`) || host.endsWith(`.${tabHost}`) || baseDomain(host) === tabBase;
  });
}

const ARM_TTL_MS = 3 * 60 * 1000;
const DISARM_ALARM_PREFIX = "nako-disarm-";
const EXPIRED = "No passkey request reached nakopass in 3 minutes. Try again on the passkey page.";
const NAVIGATED = "The previous page closed before nakopass received a request. Select the passkey action again on this page.";

async function readLocal() {
  return chrome.storage.local.get({
    portalUrl: "",
    defaultLabel: "nako agent",
    lastResult: null,
  });
}

async function readArmedTabs() {
  const { armedTabs } = await chrome.storage.session.get({ armedTabs: {} });
  return armedTabs && typeof armedTabs === "object" ? armedTabs : {};
}

async function writeArmedTabs(armedTabs) {
  await chrome.storage.session.set({ armedTabs });
}

async function setBadge(tabId, text, color, title = "nakopass") {
  try {
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setTitle({ tabId, title });
    if (color) await chrome.action.setBadgeBackgroundColor({ tabId, color });
  } catch {
    /* tab may already be closed */
  }
}

async function showNotice(tabId, message) {
  await chrome.storage.session.set({ [`notice:${tabId}`]: { message, at: Date.now() } });
  await setBadge(tabId, "!", "#b45309", message);
}

async function disarmTab(tabId, { clearBadge = true, notice, channel } = {}) {
  const key = String(tabId);
  const armedTabs = await readArmedTabs();
  if (channel && armedTabs[key]?.channel !== channel) return;
  const existed = Boolean(armedTabs[key]);
  if (!existed && notice) return;
  if (existed) {
    delete armedTabs[key];
    await writeArmedTabs(armedTabs);
  }
  await chrome.alarms.clear(`${DISARM_ALARM_PREFIX}${tabId}`).catch(() => undefined);
  if (notice) await showNotice(tabId, notice);
  else if (clearBadge) await setBadge(tabId, "", null);
  if (existed) {
    await chrome.tabs.sendMessage(tabId, { type: "nako_disarm" }).catch(() => undefined);
  }
}

async function installPasskeyHandler(tabId, channel, armMode) {
  const target = { tabId };

  await chrome.scripting.executeScript({ target, world: "ISOLATED", files: ["bridge.js"] });
  await chrome.scripting.executeScript({
    target,
    world: "ISOLATED",
    func: (ch, m) => { globalThis[Symbol.for("nako.pk.bridge.init")]?.(ch, m); },
    args: [channel, armMode],
  });
  await chrome.scripting.executeScript({ target, world: "MAIN", files: ["page-hook.js"] });
  const [hook] = await chrome.scripting.executeScript({
    target,
    world: "MAIN",
    func: (ch, m) => globalThis[Symbol.for("nako.pk.hook.init")]?.(ch, m),
    args: [channel, armMode],
  });
  if (hook?.result !== true) throw new Error("nakopass couldn’t take the next passkey request on this page.");
}

async function armTab(tabId, tabUrl, { mode = "create", label, passkeyName } = {}) {
  const { portalUrl, defaultLabel, lastResult } = await readLocal();
  const portal = await checkPortal(portalUrl);
  if (portal.status !== "connected") {
    const msg = portal.message || (portal.status === "signed_out"
      ? "Sign in to Nako Portal first"
      : "Connect your Nako Portal first");
    return { ok: false, error: msg };
  }

  const allowed = isAllowedPasskeyUrl(tabUrl);
  if (!allowed.ok) return { ok: false, error: allowed.reason };

  const armMode = mode === "assert" ? "assert" : "create";
  const tabHost = allowed.url.hostname.toLowerCase();
  let armDetails;

  if (armMode === "assert") {
    const all = await listPasskeys(portalUrl);
    const chosen = all.find((p) => p && p.name === passkeyName);
    if (!chosen) return { ok: false, error: "Passkey not found in Nako" };
    if (!rpIdMatchesHost(chosen.rp_id, tabHost)) {
      return { ok: false, error: `Passkey for ${chosen.rp_id} does not match ${tabHost}` };
    }
    armDetails = {
      passkeyName: chosen.name,
      passkeyRpId: chosen.rp_id,
      passkeyAccount: chosen.account || null,
      passkeyLabel: chosen.label || "",
    };
  } else {
    const cleanLabel = String(label ?? defaultLabel ?? "nako agent").trim().slice(0, 100) || "nako agent";
    await chrome.storage.local.set({ defaultLabel: cleanLabel });
    armDetails = { label: cleanLabel };
  }

  const channel = `nako-pk-${crypto.randomUUID()}`;
  try {
    await installPasskeyHandler(tabId, channel, armMode);
  } catch (err) {
    await chrome.tabs.sendMessage(tabId, { type: "nako_disarm" }).catch(() => undefined);
    return { ok: false, error: err instanceof Error ? err.message : "Could not arm this tab" };
  }

  const now = Date.now();
  const armedTabs = await readArmedTabs();
  armedTabs[String(tabId)] = {
    mode: armMode,
    portalUrl,
    channel,
    origin: allowed.url.origin,
    host: tabHost,
    ...armDetails,
    armedAt: now,
    expiresAt: now + ARM_TTL_MS,
  };
  await writeArmedTabs(armedTabs);
  await chrome.alarms.create(`${DISARM_ALARM_PREFIX}${tabId}`, { delayInMinutes: 3 });
  await chrome.storage.session.remove(`notice:${tabId}`);
  if (lastResult?.tabId === tabId) await chrome.storage.local.remove("lastResult");
  await setBadge(tabId, "ON", "#16a34a", "Waiting for a passkey request on this page");

  return { ok: true, armed: armedTabs[String(tabId)] };
}

async function recordFailure(tabId, message) {
  await chrome.storage.local.set({ lastResult: { ok: false, message, at: Date.now(), tabId } });
  await setBadge(tabId, "!", "#dc2626");
  return { ok: false, error: message };
}

async function recordSuccess(tabId, message, passkey) {
  await chrome.storage.local.set({
    lastResult: { ok: true, message, passkey, at: Date.now(), tabId },
  });
  await setBadge(tabId, "OK", "#16a34a");
  setTimeout(async () => {
    const latest = await readArmedTabs();
    if (!latest[String(tabId)]) await setBadge(tabId, "", null);
  }, 5000);
}

async function consumeArm(tabId, channel, expectedMode) {
  const armedTabs = await readArmedTabs();
  const armed = armedTabs[String(tabId)];
  if (!armed || armed.channel !== channel || armed.mode !== expectedMode) return null;
  if (armed.expiresAt < Date.now()) {
    await disarmTab(tabId, { notice: EXPIRED });
    return null;
  }
  delete armedTabs[String(tabId)];
  await writeArmedTabs(armedTabs);
  await chrome.alarms.clear(`${DISARM_ALARM_PREFIX}${tabId}`).catch(() => undefined);
  return armed;
}

async function handleWebAuthnCreate(msg, sender) {
  const tabId = sender.tab?.id;
  if (typeof tabId !== "number") return { ok: false, error: "Missing tab context" };

  const armed = await consumeArm(tabId, msg.channel, "create");
  if (!armed) return { ok: false, error: "nakopass is not armed to save on this tab" };

  const allowed = isAllowedPasskeyUrl(sender.url || sender.tab?.url || "");
  if (!allowed.ok) return recordFailure(tabId, allowed.reason);

  const { portalUrl } = await readLocal();
  if (allowed.url.origin !== armed.origin || portalUrl !== armed.portalUrl) {
    return recordFailure(tabId, "Site or Portal changed. Select the passkey action again.");
  }

  let created;
  try {
    created = await createPasskeyCredential({
      origin: allowed.url.origin,
      hostname: allowed.url.hostname.toLowerCase(),
      publicKey: msg.publicKey,
      crossOrigin: Boolean(msg.crossOrigin),
      label: armed.label,
    });
  } catch (err) {
    return recordFailure(tabId, err instanceof Error ? err.message : "Could not create passkey");
  }

  const savedRes = await savePasskey(portalUrl, created.vaultPayload);
  if (!savedRes.ok) return recordFailure(tabId, savedRes.error);

  const saved = savedRes.data;
  const who = saved?.account ? ` (${saved.account})` : "";
  await recordSuccess(tabId, `Saved ${saved?.rp_id || allowed.url.hostname}${who}`, saved);

  // Return ONLY the public WebAuthn response to the page; the private key goes only to the configured vault.
  return { ok: true, publicResponse: created.publicResponse, passkey: saved };
}

function buildAssertPayload(armed, origin, msg) {
  const pk = msg.publicKey || {};
  const payload = {
    name: armed.passkeyName,
    origin,
    challenge: typeof pk.challenge === "string" ? pk.challenge : "",
    cross_origin: Boolean(msg.crossOrigin),
  };
  if (typeof pk.rpId === "string" && pk.rpId) payload.rp_id = pk.rpId;
  if (Array.isArray(pk.allowCredentials) && pk.allowCredentials.length) {
    payload.allow_credentials = pk.allowCredentials;
  }
  return payload;
}

async function handleWebAuthnGet(msg, sender) {
  const tabId = sender.tab?.id;
  if (typeof tabId !== "number") return { ok: false, error: "Missing tab context" };

  const armed = await consumeArm(tabId, msg.channel, "assert");
  if (!armed) return { ok: false, error: "nakopass is not armed to sign in on this tab" };

  const allowed = isAllowedPasskeyUrl(sender.url || sender.tab?.url || "");
  if (!allowed.ok) return recordFailure(tabId, allowed.reason);

  const { portalUrl } = await readLocal();
  if (allowed.url.origin !== armed.origin || portalUrl !== armed.portalUrl) {
    return recordFailure(tabId, "Site or Portal changed. Select the passkey action again.");
  }

  const assertedRes = await assertPasskey(portalUrl, buildAssertPayload(armed, allowed.url.origin, msg));
  if (!assertedRes.ok) return recordFailure(tabId, assertedRes.error);

  const data = assertedRes.data;
  const saved = data?.passkey;
  const who = saved?.account ? ` (${saved.account})` : "";
  await recordSuccess(tabId, `Signed in to ${saved?.rp_id || allowed.url.hostname}${who}`, saved);

  const publicResponse = {
    id: data.credential_id,
    rawId: data.credential_id,
    authenticatorAttachment: data.authenticator_attachment || "platform",
    clientDataJSON: data.client_data_json,
    authenticatorData: data.authenticator_data,
    signature: data.signature,
    userHandle: data.user_handle ?? null,
  };
  return { ok: true, publicResponse, passkey: saved };
}

async function requireConnectedPortal() {
  const { portalUrl } = await readLocal();
  const portal = await checkPortal(portalUrl);
  if (portal.status !== "connected") {
    return { ok: false, error: portal.message || "Connect your Nako Portal first" };
  }
  return { ok: true, portalUrl };
}

async function removeLogin(id, tabId) {
  const clean = String(id || "").trim();
  if (!LOGIN_ID_RE.test(clean)) return { ok: false, error: "Invalid login ID" };
  const conn = await requireConnectedPortal();
  if (!conn.ok) return conn;
  const res = await deleteLogin(conn.portalUrl, clean);
  if (!res.ok) return res;
  invalidateLoginsCache();
  await chrome.storage.local.set({
    lastResult: { ok: true, message: res.data?.removed ? "Deleted login" : "Login already removed", at: Date.now(), tabId: tabId ?? null },
  });
  return { ok: true, removed: Boolean(res.data?.removed) };
}

async function runBitwardenImport(rawJson, tabId) {
  if (typeof rawJson !== "string" || !rawJson.trim()) return { ok: false, error: "Select a Bitwarden JSON export" };
  const conn = await requireConnectedPortal();
  if (!conn.ok) return conn;
  const res = await importBitwarden(conn.portalUrl, rawJson);
  if (!res.ok) return res;
  invalidateLoginsCache();
  const d = res.data || {};
  const totalLogins = (d.logins_imported || 0) + (d.logins_updated || 0);
  const totalPasskeys = (d.passkeys_imported || 0) + (d.passkeys_updated || 0);
  await chrome.storage.local.set({
    lastResult: { ok: true, message: `Imported ${totalLogins} logins and ${totalPasskeys} passkeys`, at: Date.now(), tabId: tabId ?? null },
  });
  return { ok: true, data: d };
}

async function sendFillToTab(tabId, payload) {
  const sendTop = async () => {
    try {
      return await chrome.tabs.sendMessage(tabId, { type: "nako_apply_fill", ...payload }, { frameId: 0 });
    } catch {
      return null;
    }
  };
  const sendSubframes = async () => {
    try {
      return await chrome.tabs.sendMessage(tabId, { type: "nako_apply_fill", subframesOnly: true, ...payload });
    } catch {
      return null;
    }
  };

  let reply = await sendTop();
  if (!reply) {
    try {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["autofill.js"] });
      reply = await sendTop();
    } catch {
      return { ok: false, error: "Could not access login fields on this page" };
    }
  }
  if (!reply?.filled) {
    const subReply = await sendSubframes();
    if (subReply?.filled || subReply?.copiedTotp) reply = subReply;
  }
  if (!reply?.filled && !reply?.copiedTotp) {
    return { ok: false, error: "No visible login or OTP field found on this page" };
  }
  return { ok: true, filled: Boolean(reply.filled), copiedTotp: Boolean(reply.copiedTotp) };
}

async function handleAutofillCandidates(sender) {
  const allowed = isAllowedAutofillUrl(sender.url || sender.tab?.url || "");
  if (!allowed.ok) return { ok: false, logins: [] };
  const conn = await requireConnectedPortal();
  if (!conn.ok) return { ok: false, logins: [] };
  const host = allowed.url.hostname.toLowerCase();
  const all = await getCachedLogins(conn.portalUrl);
  const matching = all
    .filter((l) => loginMatchesHost(l.uris, host))
    .map(({ id, label, username, has_password, has_totp }) => ({
      id,
      label,
      username: username || null,
      has_password: Boolean(has_password),
      has_totp: Boolean(has_totp),
    }));
  return { ok: true, logins: matching };
}

async function handleInlineAutofillFill(msg, sender) {
  const clean = String(msg.id || "").trim();
  if (!LOGIN_ID_RE.test(clean)) return { ok: false, error: "Invalid login ID" };
  const allowed = isAllowedAutofillUrl(sender.url || sender.tab?.url || "");
  if (!allowed.ok) return { ok: false, error: allowed.reason };
  const conn = await requireConnectedPortal();
  if (!conn.ok) return conn;

  const host = allowed.url.hostname.toLowerCase();
  const all = await getCachedLogins(conn.portalUrl);
  const chosen = all.find((l) => l.id === clean);
  if (!chosen || !loginMatchesHost(chosen.uris, host)) {
    return { ok: false, error: "Login does not match this site" };
  }
  if (msg.mode === "totp") {
    const totpRes = await getLoginTotp(conn.portalUrl, clean);
    if (!totpRes.ok) return totpRes;
    return { ok: true, totp: totpRes.data?.code || null };
  }
  const secretRes = await revealLogin(conn.portalUrl, clean);
  if (!secretRes.ok) return secretRes;
  const s = secretRes.data || {};
  return {
    ok: true,
    username: s.username || "",
    password: s.password || "",
    totp: s.totp?.code || null,
  };
}

async function handlePopupFill(msg) {
  const clean = String(msg.id || "").trim();
  if (!LOGIN_ID_RE.test(clean)) return { ok: false, error: "Invalid login ID" };
  const tabId = typeof msg.tabId === "number" ? msg.tabId : null;
  if (tabId === null) return { ok: false, error: "No active tab" };
  const allowed = isAllowedAutofillUrl(msg.tabUrl || "");
  if (!allowed.ok) return { ok: false, error: allowed.reason };
  const conn = await requireConnectedPortal();
  if (!conn.ok) return conn;

  const mode = msg.mode === "totp" ? "totp" : "login";
  let payload;
  if (mode === "totp") {
    const totpRes = await getLoginTotp(conn.portalUrl, clean);
    if (!totpRes.ok) return totpRes;
    payload = { mode, totp: totpRes.data?.code || null };
  } else {
    const secretRes = await revealLogin(conn.portalUrl, clean);
    if (!secretRes.ok) return secretRes;
    const s = secretRes.data || {};
    payload = {
      mode,
      username: s.username || "",
      password: s.password || "",
      totp: s.totp?.code || null,
    };
  }
  const filled = await sendFillToTab(tabId, payload);
  if (!filled.ok) return filled;
  const note = filled.copiedTotp ? "Filled login (OTP copied)" : mode === "totp" ? "Filled OTP" : "Filled login";
  await chrome.storage.local.set({ lastResult: { ok: true, message: note, at: Date.now(), tabId } });
  return filled;
}

async function handleAutofillCheckSave(msg, sender) {
  const tabId = sender.tab?.id;
  if (typeof tabId !== "number") return { ok: false, shouldPrompt: false };
  const allowed = isAllowedAutofillUrl(msg.url || sender.url || "");
  if (!allowed.ok) return { ok: false, shouldPrompt: false };
  const password = typeof msg.password === "string" ? msg.password : "";
  const username = typeof msg.username === "string" ? msg.username.trim() : "";
  if (!password) return { ok: true, shouldPrompt: false };

  const conn = await requireConnectedPortal();
  if (!conn.ok) return { ok: false, shouldPrompt: false };

  const host = allowed.url.hostname.toLowerCase();
  const all = await getCachedLogins(conn.portalUrl);
  const siteMatches = all.filter((l) => loginMatchesHost(l.uris, host));
  const existing = siteMatches.find((l) => {
    const u = (l.username || "").trim().toLowerCase();
    return username ? u === username.toLowerCase() : !u;
  });

  let existingNotes = null;
  if (existing) {
    const secretRes = await revealLogin(conn.portalUrl, existing.id);
    if (secretRes.ok && secretRes.data?.password === password) {
      return { ok: true, shouldPrompt: false };
    }
    existingNotes = secretRes.ok ? (secretRes.data?.notes ?? null) : null;
  }

  // Never overwrite an entry that holds a TOTP secret (POST /api/vault-logins replaces omitted fields).
  const canUpdateInPlace = Boolean(existing && !existing.has_totp);
  const pending = {
    host,
    origin: allowed.url.origin,
    username,
    password,
    label: existing?.label || host,
    existingId: canUpdateInPlace ? existing.id : null,
    existingUris: canUpdateInPlace ? existing.uris : null,
    existingFolder: canUpdateInPlace ? (existing.folder ?? null) : null,
    existingNotes: canUpdateInPlace ? existingNotes : null,
    at: Date.now(),
  };
  await chrome.storage.session.set({ [`pendingSave:${tabId}`]: pending });
  const publicPending = { host: pending.host, username: pending.username, existingId: pending.existingId };
  if (sender.frameId && sender.frameId !== 0) {
    void chrome.tabs.sendMessage(tabId, { type: "nako_show_save_banner", pending: publicPending }, { frameId: 0 }).catch(() => undefined);
  }
  return { ok: true, shouldPrompt: true, pending: publicPending };
}

async function handleAutofillGetPendingSave(sender) {
  const tabId = sender.tab?.id;
  if (typeof tabId !== "number") return { ok: true, pending: null };
  const allowed = isAllowedAutofillUrl(sender.url || sender.tab?.url || "");
  if (!allowed.ok) return { ok: true, pending: null };
  const key = `pendingSave:${tabId}`;
  const stored = (await chrome.storage.session.get(key))[key];
  if (!stored || Date.now() - stored.at > PENDING_SAVE_TTL_MS) {
    if (stored) await chrome.storage.session.remove(key);
    return { ok: true, pending: null };
  }
  const currentHost = allowed.url.hostname.toLowerCase();
  if (baseDomain(stored.host) !== baseDomain(currentHost)) {
    return { ok: true, pending: null };
  }
  return { ok: true, pending: { host: stored.host, username: stored.username, existingId: stored.existingId } };
}

async function handleAutofillCommitSave(sender) {
  const tabId = sender.tab?.id;
  if (typeof tabId !== "number") return { ok: false, error: "Missing tab" };
  const key = `pendingSave:${tabId}`;
  const stored = (await chrome.storage.session.get(key))[key];
  await chrome.storage.session.remove(key);
  if (!stored || Date.now() - stored.at > PENDING_SAVE_TTL_MS) {
    return { ok: false, error: "Save prompt expired" };
  }
  const conn = await requireConnectedPortal();
  if (!conn.ok) return conn;

  const uris = Array.isArray(stored.existingUris) && stored.existingUris.length
    ? (stored.existingUris.includes(stored.origin) ? stored.existingUris : [...stored.existingUris, stored.origin])
    : [stored.origin];
  const payload = {
    ...(stored.existingId ? { id: stored.existingId } : {}),
    label: stored.label || stored.host,
    username: stored.username || null,
    password: stored.password,
    uris,
    ...(stored.existingFolder !== undefined ? { folder: stored.existingFolder } : {}),
    ...(stored.existingNotes !== undefined ? { notes: stored.existingNotes } : {}),
  };
  const res = await saveLogin(conn.portalUrl, payload);
  if (!res.ok) return res;
  invalidateLoginsCache();
  return { ok: true, data: res.data };
}

async function handleAutofillShortcut() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) return;
  const allowed = isAllowedAutofillUrl(tab.url);
  if (!allowed.ok) return;
  const conn = await requireConnectedPortal();
  if (!conn.ok) {
    await setBadge(tab.id, "!", "#b45309", conn.error);
    return;
  }
  const host = allowed.url.hostname.toLowerCase();
  const all = await getCachedLogins(conn.portalUrl);
  const matches = all.filter((l) => loginMatchesHost(l.uris, host));
  if (!matches.length) {
    await setBadge(tab.id, "0", "#71717a", `No saved logins for ${host}`);
    setTimeout(() => void setBadge(tab.id, "", null), 2000);
    return;
  }
  const cycleKey = `${tab.id}:${host}`;
  const idx = (shortcutCycle.get(cycleKey) ?? 0) % matches.length;
  shortcutCycle.set(cycleKey, idx + 1);
  const chosen = matches[idx];
  const secretRes = await revealLogin(conn.portalUrl, chosen.id);
  if (!secretRes.ok) return;
  const s = secretRes.data || {};
  const res = await sendFillToTab(tab.id, {
    mode: "login",
    username: s.username || "",
    password: s.password || "",
    totp: s.totp?.code || null,
  });
  if (res.ok) {
    await setBadge(tab.id, "OK", "#16a34a", res.copiedTotp ? "Filled login (OTP copied)" : "Filled login");
    setTimeout(() => void setBadge(tab.id, "", null), 2500);
  }
}

async function removePasskey(name, tabId) {
  const clean = String(name || "").trim();
  if (!/^PASSKEY_[A-Z0-9_]+$/.test(clean)) return { ok: false, error: "Invalid passkey name" };
  const { portalUrl } = await readLocal();
  const portal = await checkPortal(portalUrl);
  if (portal.status !== "connected") {
    return { ok: false, error: portal.message || "Connect your Nako Portal first" };
  }
  const res = await deletePasskey(portalUrl, clean);
  if (!res.ok) return res;
  if (typeof tabId === "number") {
    await chrome.storage.session.remove(`notice:${tabId}`);
    const armedTabs = await readArmedTabs();
    if (armedTabs[String(tabId)]?.passkeyName === clean) await disarmTab(tabId);
  }
  await chrome.storage.local.set({
    lastResult: { ok: true, message: res.data?.removed ? "Deleted passkey" : "Passkey already removed", at: Date.now(), tabId: tabId ?? null },
  });
  return { ok: true, removed: Boolean(res.data?.removed) };
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm.name.startsWith(DISARM_ALARM_PREFIX)) return;
  const tabId = Number(alarm.name.slice(DISARM_ALARM_PREFIX.length));
  if (Number.isInteger(tabId)) void disarmTab(tabId, { notice: EXPIRED });
});

chrome.commands.onCommand.addListener((command) => {
  if (command === "autofill-login") void handleAutofillShortcut();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void chrome.storage.session.remove([`notice:${tabId}`, `pendingSave:${tabId}`]);
  for (const key of shortcutCycle.keys()) {
    if (key.startsWith(`${tabId}:`)) shortcutCycle.delete(key);
  }
  void disarmTab(tabId, { clearBadge: false });
});

// Chrome also reports a load for history changes inside the same document.
async function checkArmedPage(tabId) {
  const armed = (await readArmedTabs())[String(tabId)];
  if (!armed) return;
  const active = await chrome.tabs.sendMessage(tabId, {
    type: "nako_check_arm", channel: armed.channel,
  }, { frameId: 0 }).catch(() => false);
  if (!active) await disarmTab(tabId, { notice: NAVIGATED, channel: armed.channel });
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "complete") void checkArmedPage(tabId);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.type === "webauthn_native") {
    const tabId = sender.tab?.id;
    if (typeof tabId !== "number") return false;
    consumeArm(tabId, msg.channel, msg.mode).then(async armed => {
      if (armed) {
        const outcome = armed.mode === "create" ? "nakopass didn’t save this passkey." : "nakopass didn’t sign you in.";
        await showNotice(tabId, `${outcome} The site requires verification, so nakopass handed the request back to your browser.`);
      }
      return sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === "webauthn_create") {
    handleWebAuthnCreate(msg, sender).then(sendResponse);
    return true;
  }

  if (msg.type === "webauthn_get") {
    handleWebAuthnGet(msg, sender).then(sendResponse);
    return true;
  }

  if (msg.type === "get_state") {
    (async () => {
      const { portalUrl, defaultLabel, lastResult } = await readLocal();
      const tabId = typeof msg.tabId === "number" ? msg.tabId : null;
      const tabUrl = typeof msg.tabUrl === "string" ? msg.tabUrl : "";
      const allowed = isAllowedPasskeyUrl(tabUrl);
      const autofillAllowed = isAllowedAutofillUrl(tabUrl);
      const tabHost = allowed.ok
        ? allowed.url.hostname.toLowerCase()
        : autofillAllowed.ok
          ? autofillAllowed.url.hostname.toLowerCase()
          : null;

      let armed = null;
      if (tabId !== null) {
        const armedTabs = await readArmedTabs();
        const entry = armedTabs[String(tabId)];
        if (entry && entry.expiresAt > Date.now()) {
          armed = entry;
        } else if (entry) {
          await disarmTab(tabId, { notice: EXPIRED });
        }
      }

      const portal = await checkPortal(portalUrl);
      let allPasskeys = [];
      let sitePasskeys = [];
      let allLogins = [];
      let siteLogins = [];
      if (portal.status === "connected") {
        [allPasskeys, allLogins] = await Promise.all([listPasskeys(portalUrl), getCachedLogins(portalUrl, true)]);
        sitePasskeys = allowed.ok && tabHost ? allPasskeys.filter((p) => rpIdMatchesHost(p.rp_id, tabHost)) : [];
        siteLogins = autofillAllowed.ok && tabHost ? allLogins.filter((l) => loginMatchesHost(l.uris, tabHost)) : [];
      }

      const key = `notice:${tabId}`;
      const notice = (await chrome.storage.session.get(key))[key];
      if (notice && !armed) {
        await setBadge(tabId, "", null);
        await chrome.storage.session.remove(key);
      }
      sendResponse({
        portalUrl,
        defaultLabel,
        notice,
        lastResult: lastResult?.tabId === tabId ? lastResult : null,
        armed,
        tabAllowed: allowed.ok,
        autofillAllowed: autofillAllowed.ok,
        tabReason: allowed.ok ? null : allowed.reason,
        tabHost,
        portal,
        sitePasskeys,
        allPasskeys,
        siteLogins,
        allLogins,
      });
    })();
    return true;
  }

  if (msg.type === "set_portal") {
    (async () => {
      const normalized = normalizePortalOrigin(msg.url);
      if (!normalized.ok) {
        sendResponse({ ok: false, error: normalized.reason });
        return;
      }
      invalidateLoginsCache();
      await chrome.storage.local.set({ portalUrl: normalized.origin, lastResult: null });
      const portal = await checkPortal(normalized.origin);
      sendResponse({ ok: true, portalUrl: normalized.origin, portal });
    })();
    return true;
  }

  if (msg.type === "arm_tab") {
    armTab(msg.tabId, msg.tabUrl, {
      mode: msg.mode,
      label: msg.label,
      passkeyName: msg.passkeyName,
    }).then(sendResponse);
    return true;
  }

  if (msg.type === "disarm_tab") {
    disarmTab(msg.tabId).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "remove_passkey") {
    removePasskey(msg.name, msg.tabId).then(sendResponse);
    return true;
  }

  if (msg.type === "reveal_login") {
    (async () => {
      const clean = String(msg.id || "").trim();
      if (!LOGIN_ID_RE.test(clean)) return sendResponse({ ok: false, error: "Invalid login ID" });
      const conn = await requireConnectedPortal();
      if (!conn.ok) return sendResponse(conn);
      sendResponse(await revealLogin(conn.portalUrl, clean));
    })();
    return true;
  }

  if (msg.type === "totp_login") {
    (async () => {
      const clean = String(msg.id || "").trim();
      if (!LOGIN_ID_RE.test(clean)) return sendResponse({ ok: false, error: "Invalid login ID" });
      const conn = await requireConnectedPortal();
      if (!conn.ok) return sendResponse(conn);
      sendResponse(await getLoginTotp(conn.portalUrl, clean));
    })();
    return true;
  }

  if (msg.type === "remove_login") {
    removeLogin(msg.id, msg.tabId).then(sendResponse);
    return true;
  }

  if (msg.type === "import_bitwarden") {
    runBitwardenImport(msg.json, msg.tabId).then(sendResponse);
    return true;
  }

  if (msg.type === "autofill_candidates") {
    handleAutofillCandidates(sender).then(sendResponse);
    return true;
  }

  if (msg.type === "autofill_fill") {
    handleInlineAutofillFill(msg, sender).then(sendResponse);
    return true;
  }

  if (msg.type === "fill_login") {
    handlePopupFill(msg).then(sendResponse);
    return true;
  }

  if (msg.type === "autofill_check_save") {
    handleAutofillCheckSave(msg, sender).then(sendResponse);
    return true;
  }

  if (msg.type === "autofill_get_pending_save") {
    handleAutofillGetPendingSave(sender).then(sendResponse);
    return true;
  }

  if (msg.type === "autofill_commit_save") {
    handleAutofillCommitSave(sender).then(sendResponse);
    return true;
  }

  if (msg.type === "autofill_dismiss_save") {
    const tabId = sender.tab?.id;
    if (typeof tabId === "number") {
      chrome.storage.session.remove(`pendingSave:${tabId}`).then(() => sendResponse({ ok: true }));
      return true;
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
