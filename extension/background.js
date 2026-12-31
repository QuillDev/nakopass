/** MV3 background service worker for nakopass (passkey registration & browser sign-in). */
import { fromBase64Url, toBase64Url, createPasskeyCredential, validateCreateRequest, isAllowedPasskeyUrl, normalizePortalOrigin, rpIdMatchesHost } from "./webauthn.js";
import {
  siteDigest,
  lock,
  checkPortal,
  listPasskeys,
  savePasskey,
  assertPasskey,
  deletePasskey,
  listLogins,
  revealLogin,
  getLoginTotp,
  deleteLogin,
  saveLogin,
  importBitwarden,
} from "./portal.js";

void chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });

const LOGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function loginOrigin(raw) {
  if (typeof raw !== "string" || !/^https:\/\/[^/\\]/i.test(raw)) return null;
  const url = URL.parse(raw);
  return url?.protocol === "https:" && !url.username && !url.password ? url.origin : null;
}

function matchingLogins(logins, origin) {
  if (!origin) return [];
  return logins.filter((login) => Array.isArray(login.uris) &&
    login.uris.some((uri) => loginOrigin(uri) === origin));
}

// A reply travels back to the requesting document, never to a tab that might have navigated.
async function autofill(msg, sender) {
  const origin = loginOrigin(sender.url);
  if (!origin || sender.origin !== origin || sender.frameId !== 0 || !sender.tab?.active) return null;
  const conn = await requireConnectedPortal();
  if (!conn.ok) return null;
  const { portalUrl } = conn;
  const matches = async () => matchingLogins(await listLogins(portalUrl), origin);
  if (msg.type === "fill_choices") {
    const [logins, passkeys] = await Promise.all([
      matches(), inlineKeys(msg.publicKey, origin, portalUrl).catch(() => []),
    ]);
    return { portalUrl, passkeys, logins: logins.map(({ id, username, label, has_password, has_totp }) =>
      ({ id, username, label, has_password, has_totp })) };
  }
  if (msg.portalUrl !== portalUrl || typeof msg.id !== "string" || !LOGIN_ID_RE.test(msg.id)) return null;
  const login = (await matches()).find((item) => item.id === msg.id);
  if (!login) return null;
  if (msg.kind === "username") return { username: login.username };
  const otp = msg.kind === "otp";
  if (otp ? !login.has_totp : msg.kind !== "login" || !login.has_password) return null;
  const result = await (otp ? getLoginTotp : revealLogin)(portalUrl, login.id);
  if (!result.ok || !result.data) return null;
  const current = (await matches()).find((item) => item.id === login.id);
  if (!current || current.updated_at !== login.updated_at || (await readLocal()).portalUrl !== portalUrl) return null;
  if (otp) return { code: result.data.code };
  if (result.data.id !== login.id || result.data.username !== login.username) return null;
  return { username: login.username, password: result.data.password };
}

// A submitted password waits here, in memory, for the owner's answer. No page ever gets it back.
const OFFER_TTL_MS = 2 * 60 * 1000;
const OFFER_ALARM_PREFIX = "nako-offer-";
const newestOffer = new Map();

async function readOffer(tabId) {
  const key = `offer:${tabId}`;
  const offer = (await chrome.storage.session.get(key))[key];
  return offer?.expires > Date.now() ? offer : null;
}

async function dropOffer(tabId) {
  newestOffer.delete(tabId);
  await chrome.storage.session.remove(`offer:${tabId}`);
  await chrome.alarms.clear(`${OFFER_ALARM_PREFIX}${tabId}`);
}

async function dropOffers() {
  newestOffer.clear();
  const keys = Object.keys(await chrome.storage.session.get()).filter((key) => key.startsWith("offer:"));
  await chrome.storage.session.remove(keys);
}

async function showOffer(tabId) {
  const offer = await readOffer(tabId);
  if (!offer) return;
  const { id, origin, username, loginId, isNew, expires } = offer;
  await chrome.tabs.sendMessage(tabId, {
    type: "offer_login", id, host: new URL(origin).host, username, update: Boolean(loginId), isNew, expires,
  }, { frameId: 0 }).catch(() => undefined);
}

async function considerLogin(msg, sender) {
  const origin = loginOrigin(sender.url);
  const tabId = sender.tab?.id;
  if (!origin || sender.origin !== origin || sender.frameId !== 0 || typeof tabId !== "number") return;
  const { id, password, isNew } = msg;
  let username = typeof msg.username === "string" ? msg.username.trim() : "";
  if (typeof id !== "string" || typeof password !== "string" || !password) return;
  await dropOffer(tabId);
  newestOffer.set(tabId, id);
  const conn = await requireConnectedPortal();
  // Never offer to save what is typed into Portal itself.
  if (!conn.ok || conn.portalUrl === origin) return;
  const { portalUrl } = conn;
  const saved = matchingLogins(await listLogins(portalUrl), origin);
  const same = username ? saved.filter((login) => login.username?.toLowerCase() === username.toLowerCase()) : saved;
  for (const login of same.filter((item) => item.has_password)) {
    const secret = await revealLogin(portalUrl, login.id);
    // Without knowing what is saved, an offer could be wrong.
    if (!secret.ok || secret.data?.password === password) return;
  }
  const login = same.length === 1 ? same[0] : null;
  if (login) username = login.username || "";
  if (newestOffer.get(tabId) !== id) return;
  const expires = Date.now() + OFFER_TTL_MS;
  await chrome.storage.session.set({
    [`offer:${tabId}`]: { id, origin, portalUrl, username, password, loginId: login?.id ?? null, isNew: isNew === true, expires },
  });
  await chrome.alarms.create(`${OFFER_ALARM_PREFIX}${tabId}`, { when: expires });
  await showOffer(tabId);
}

async function answerOffer(msg, sender) {
  const tabId = sender.tab?.id;
  if (typeof tabId !== "number" || sender.frameId !== 0) return { ok: false };
  const offer = await readOffer(tabId);
  if (!offer || offer.id !== msg.id) return { ok: false, error: "This offer has expired." };
  if (msg.save === true) {
    const conn = await requireConnectedPortal();
    if (!conn.ok || conn.portalUrl !== offer.portalUrl) return { ok: false, error: "Unlock nakopass and sign in again." };
    const { origin, username, password, loginId } = offer;
    const login = loginId ? { password }
      : { label: new URL(origin).host, password, uris: [origin], ...(username && { username }) };
    const saved = await saveLogin(offer.portalUrl, loginId, login);
    if (!saved.ok) return { ok: false, error: saved.error };
  }
  await dropOffer(tabId);
  return { ok: true };
}

// The manifest's icon is the locked one, so a browser restart starts out right.
const LOCK_ALARM = "nako-lock-icon";

async function showLock() {
  const { portalUrl } = await readLocal();
  const open = (await checkPortal(portalUrl)).status === "connected";
  const name = open ? "icon" : "locked";
  await chrome.action.setIcon({ path: Object.fromEntries([16, 32, 48, 128].map((size) => [size, `icons/${name}-${size}.png`])) });
  await chrome.action.setTitle({ title: open ? "nakopass" : "nakopass (locked)" });
  if (!open) return void await chrome.alarms.clear(LOCK_ALARM);
  const { vaultSession } = await chrome.storage.session.get("vaultSession");
  if (vaultSession) await chrome.alarms.create(LOCK_ALARM, { when: vaultSession.expires });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === "session" && changes.vaultSession) || (area === "local" && changes.portalUrl)) void showLock();
});
void showLock();

const ARM_TTL_MS = 3 * 60 * 1000;
const DISARM_ALARM_PREFIX = "nako-disarm-";
const EXPIRED = "No passkey request reached nakopass in 3 minutes. Try again on the passkey page.";
const NAVIGATED = "The previous page closed before nakopass received a request. Select the passkey action again on this page.";

async function readLocal() {
  const { portalUrl } = await chrome.storage.local.get({ portalUrl: "" });
  const { lastResult } = await chrome.storage.session.get({ lastResult: null });
  return { portalUrl, lastResult };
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

async function installPasskeyHandler(tabId, channel) {
  const target = { tabId };

  await chrome.scripting.executeScript({ target, world: "ISOLATED", files: ["bridge.js"] });
  await chrome.scripting.executeScript({
    target,
    world: "ISOLATED",
    func: (ch) => { globalThis[Symbol.for("nako.pk.bridge.init")]?.(ch); },
    args: [channel],
  });
  await chrome.scripting.executeScript({ target, world: "MAIN", files: ["page-hook.js"] });
  const [hook] = await chrome.scripting.executeScript({
    target,
    world: "MAIN",
    func: (ch) => globalThis[Symbol.for("nako.pk.hook.init")]?.(ch),
    args: [channel],
  });
  if (hook?.result !== true) throw new Error("nakopass couldn’t take the next passkey request on this page.");
}

async function armTab(tabId, tabUrl, passkeyName) {
  const { portalUrl, lastResult } = await readLocal();
  const portal = await checkPortal(portalUrl);
  if (portal.status !== "connected") {
    const msg = "Unlock nakopass first";
    return { ok: false, error: msg };
  }

  const allowed = isAllowedPasskeyUrl(tabUrl);
  if (!allowed.ok) return { ok: false, error: allowed.reason };

  const tabHost = allowed.url.hostname.toLowerCase();
  const all = await listPasskeys(portalUrl);
  const chosen = all.find((p) => p && p.name === passkeyName);
  if (!chosen) return { ok: false, error: "Passkey not found in Nako" };
  if (!rpIdMatchesHost(chosen.rp_id, tabHost)) {
    return { ok: false, error: `Passkey for ${chosen.rp_id} does not match ${tabHost}` };
  }

  const channel = `nako-pk-${crypto.randomUUID()}`;
  try {
    await installPasskeyHandler(tabId, channel);
  } catch (err) {
    await chrome.tabs.sendMessage(tabId, { type: "nako_disarm" }).catch(() => undefined);
    return { ok: false, error: err instanceof Error ? err.message : "Could not arm this tab" };
  }

  const now = Date.now();
  const armedTabs = await readArmedTabs();
  armedTabs[String(tabId)] = {
    mode: "assert",
    portalUrl,
    channel,
    origin: allowed.url.origin,
    host: tabHost,
    passkeyName: chosen.name,
    passkeyRpId: chosen.rp_id,
    passkeyAccount: chosen.account || null,
    passkeyLabel: chosen.label || "",
    armedAt: now,
    expiresAt: now + ARM_TTL_MS,
  };
  await writeArmedTabs(armedTabs);
  await chrome.alarms.create(`${DISARM_ALARM_PREFIX}${tabId}`, { delayInMinutes: 3 });
  await chrome.storage.session.remove(`notice:${tabId}`);
  if (lastResult?.tabId === tabId) await chrome.storage.session.remove("lastResult");
  await setBadge(tabId, "ON", "#16a34a", "Waiting for a passkey request on this page");

  return { ok: true, armed: armedTabs[String(tabId)] };
}

async function recordFailure(tabId, message) {
  await chrome.storage.session.set({ lastResult: { ok: false, message, at: Date.now(), tabId } });
  await setBadge(tabId, "!", "#dc2626");
  return { ok: false, error: message };
}

async function recordSuccess(tabId, message, passkey) {
  await chrome.storage.session.set({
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

// Keep requests only for the lifetime of their source document and confirmation popup.
let pendingPrompt = null;

async function canProceed(request) {
  const { portalUrl, tabId, windowId } = request;
  if (!portalUrl) return false;
  const [tab] = await chrome.tabs.query({ windowId, active: true });
  return tab?.id === tabId && (!tab.url || loginOrigin(tab.url) === request.origin) && (await chrome.windows.getLastFocused()).id === windowId &&
    (await readLocal()).portalUrl === portalUrl;
}

function finishPrompt(request, result) {
  if (pendingPrompt !== request) return;
  pendingPrompt = null;
  clearTimeout(request.deadline);
  request.popup?.disconnect();
  if (result) request.source.postMessage(result);
}

function registrationAccount(origin, host, publicKey) {
  validateCreateRequest({ publicKey, origin, hostname: host });
  const account = typeof publicKey.user.name === "string" && publicKey.user.name.trim();
  if (!account || account.length > 200 || !publicKey.rp?.name ||
      /[\u202a-\u202e\u2066-\u2069]/u.test(account) ||
      publicKey.authenticatorSelection?.authenticatorAttachment === "cross-platform") return null;
  return account;
}

async function matchingKeys(request, locked) {
  const { publicKey, rpId, portalUrl } = request;
  const allowed = new Set(await Promise.all((publicKey.allowCredentials || []).map(async id =>
    toBase64Url(await crypto.subtle.digest("SHA-256", fromBase64Url(id))))));
  let keys;
  if (locked) {
    const { hints } = await chrome.storage.local.get("hints");
    const site = await siteDigest(rpId);
    keys = hints?.url === portalUrl ? hints.keys.filter(key => key.site === site) : [];
  } else {
    keys = (await listPasskeys(portalUrl)).filter(key => key.rp_id === rpId);
  }
  return keys.filter(key => allowed.size ? allowed.has(key.credential_digest) : key.is_resident);
}

async function inlineKeys(publicKey, origin, portalUrl) {
  if (typeof publicKey?.challenge !== "string" || !publicKey.challenge || publicKey.challenge.length > 65536 ||
      !Array.isArray(publicKey.allowCredentials) || publicKey.allowCredentials.length > 64 ||
      publicKey.allowCredentials.some(id => typeof id !== "string" || !id || id.length > 2048)) return [];
  const { hostname } = new URL(origin);
  const rpId = publicKey.rpId || hostname;
  if (!rpIdMatchesHost(rpId, hostname) || (new URL(portalUrl).hostname === rpId && portalUrl !== origin)) return [];
  const keys = await matchingKeys({ publicKey, rpId, portalUrl }, false);
  return keys.filter(k => k.credential_digest).sort((a, b) => b.created_at - a.created_at)
    .map(k => ({ name: k.name, digest: k.credential_digest, label: k.account || k.label, saved: k.created_at }));
}

async function offerPasskey(source, { publicKey, channel, signIn, selection }) {
  const sender = source.sender;
  const origin = loginOrigin(sender.url);
  const native = () => source.postMessage({ native: true, reason: "request" });
  if (!origin || sender.origin !== origin || sender.frameId !== 0 || !sender.tab?.active) return native();
  if (pendingPrompt) return source.postMessage({});
  if (!publicKey?.challenge || publicKey.challenge.length > 65536 || publicKey.excludeCredentials?.length > 128 ||
      publicKey.allowCredentials?.length > 128) return native();
  const { hostname: host } = new URL(origin);
  const rpId = (channel || signIn ? publicKey.rpId : publicKey.rp?.id?.toLowerCase()) || host;
  const request = {
    source, origin, host, rpId, publicKey, tabId: sender.tab.id, windowId: sender.tab.windowId,
    signIn: Boolean(channel || signIn),
  };
  pendingPrompt = request;
  request.deadline = setTimeout(() => finishPrompt(request, {}), 120000);
  source.onDisconnect.addListener(() => finishPrompt(request));
  let reason = "portal";
  const fallback = () => finishPrompt(request, { native: true, reason });
  try {
    request.portalUrl = (await readLocal()).portalUrl;
    const portal = await checkPortal(request.portalUrl);
    request.locked = portal.status === "locked";
    if ((!request.locked && portal.status !== "connected") || !await canProceed(request)) return fallback();
    if (new URL(request.portalUrl).hostname === rpId && request.portalUrl !== origin) return fallback();
    reason = "request";
    if (request.signIn) {
      if (!rpIdMatchesHost(rpId, host)) return fallback();
      if (channel) {
        const armed = await consumeArm(request.tabId, channel, "assert");
        if (!armed || armed.origin !== origin || armed.portalUrl !== request.portalUrl || armed.passkeyRpId !== rpId) return fallback();
        request.selected = armed.passkeyName;
      }
      request.keys = await matchingKeys(request, request.locked);
      // A Portal restart can invalidate a session before Chrome's local expiry.
      if (!request.locked && !request.keys.length && (await checkPortal(request.portalUrl)).status === "locked") {
        request.locked = true;
        request.keys = await matchingKeys(request, true);
      }
      if (selection) {
        if (request.locked || selection.portalUrl !== request.portalUrl) return fallback();
        if (!request.keys.some(k => k.name === selection.name && k.credential_digest === selection.digest)) return fallback();
        request.selected = selection.name;
      }
      if (!request.keys.length && !(request.locked && origin === request.portalUrl)) return fallback();
      if (request.selected && !request.keys.some(k => k.name === request.selected)) return fallback();
      request.verified = publicKey.userVerification !== "discouraged";
    } else {
      request.account = registrationAccount(origin, host, publicKey);
      if (!request.account) return fallback();
      request.verified = publicKey.authenticatorSelection?.userVerification !== "discouraged";
    }
    if (pendingPrompt !== request) return;
    reason = "popup";
    request.ready = true;
    await chrome.action.openPopup({ windowId: request.windowId });
    setTimeout(() => {
      if (!request.popup) finishPrompt(request, {});
    }, 3000);
  } catch {
    fallback();
  }
}

function showPrompt(request) {
  const accounts = request.signIn && !request.locked
    ? request.keys.filter(k => !request.selected || k.name === request.selected)
      .sort((a, b) => b.created_at - a.created_at)
      .map(k => ({ name: k.name, label: k.account || k.label, saved: k.created_at })) : [];
  request.popup.postMessage({
    host: new URL(request.origin).host, account: request.account, accounts, url: request.portalUrl,
    signIn: request.signIn, password: request.locked,
  });
}

async function prepare(request, selected) {
  const { origin, host, portalUrl, publicKey } = request;
  if (request.signIn) {
    const keys = await matchingKeys(request, false);
    const name = request.selected || selected;
    if (!keys.length) return finishPrompt(request, { native: true });
    if (!name && (keys.length > 1 || !request.keys.some(k => k.credential_digest && k.credential_digest === keys[0].credential_digest))) {
      if (pendingPrompt !== request) return;
      request.keys = keys;
      request.locked = false;
      request.decided = false;
      return showPrompt(request);
    }
    const key = name ? keys.find(k => k.name === name) : keys[0];
    if (!key || (name && !request.keys.some(k => k.name === name && k.credential_digest === key.credential_digest))) {
      return finishPrompt(request, {});
    }
    request.body = buildAssertPayload({ passkeyName: key.name }, origin, { publicKey });
    request.body.rp_id = request.rpId;
  } else {
    if (publicKey.excludeCredentials?.length) {
      const keys = await listPasskeys(portalUrl, null);
      const digests = new Set(await Promise.all(publicKey.excludeCredentials.map(async id =>
        toBase64Url(await crypto.subtle.digest("SHA-256", fromBase64Url(id))))));
      const local = keys?.filter(key => key.rp_id === request.rpId);
      if (local?.some(key => digests.has(key.credential_digest))) return finishPrompt(request, { duplicate: true });
      if (!local || local.some(key => !key.credential_digest)) return finishPrompt(request, { native: true });
    }
    request.created = await createPasskeyCredential({ origin, hostname: host, publicKey, label: host, credentialId: crypto.getRandomValues(new Uint8Array(32)) });
    const passkey = request.created.vaultPayload;
    request.body = request.verified ? { passkey, challenge: publicKey.challenge } : passkey;
  }
  const { tabId, body, verified } = request;
  if (!await canProceed(request) || pendingPrompt !== request) return finishPrompt(request, {});
  if (request.signIn) {
    const result = await signIn(tabId, portalUrl, body, verified);
    return finishPrompt(request, result.ok ? { ok: true, publicResponse: result.publicResponse } : {});
  }
  const saved = await savePasskey(portalUrl, body, verified);
  if (!saved.ok || saved.data?.rp_id !== request.rpId) throw new Error("Could not save passkey");
  finishPrompt(request, { publicResponse: await request.created.attest(request.verified) });
  await listPasskeys(portalUrl);
  await recordSuccess(tabId, `Saved ${request.host} (${request.account})`, saved.data);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "registration") {
    const receive = (message) => {
      port.onMessage.removeListener(receive);
      void offerPasskey(port, message).catch(() => port.disconnect());
    };
    port.onMessage.addListener(receive);
    return;
  }
  if (port.name !== "confirmation" || port.sender.url !== chrome.runtime.getURL("popup.html") || port.sender.tab) {
    return port.disconnect();
  }
  const request = pendingPrompt;
  if (!request?.ready || request.popup) return port.disconnect();
  port.onDisconnect.addListener(() => {
    if (request.popup === port) {
      request.popup = null;
      finishPrompt(request, {});
    }
  });
  port.onMessage.addListener((message) => {
    if (pendingPrompt !== request || (request.popup && request.popup !== port)) return port.disconnect();
    if (!request.popup) {
      if (message.tabId !== request.tabId) return port.disconnect();
      request.popup = port;
      showPrompt(request);
      return;
    }
    if (!message.choice) return;
    if (message.choice === "cancel" || message.choice === "browser") {
      return finishPrompt(request, { native: message.choice === "browser" });
    }
    if (request.decided || message.choice !== "save") return;
    request.decided = true;
    void prepare(request, message.selected).catch(() => {
      finishPrompt(request, {});
      void recordFailure(request.tabId, "Could not use this passkey. Try again on the site.");
    });
  });
});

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

  return signIn(tabId, portalUrl, buildAssertPayload(armed, allowed.url.origin, msg));
}

async function signIn(tabId, portalUrl, payload, verified) {
  const assertedRes = await assertPasskey(portalUrl, payload, verified);
  if (!assertedRes.ok) return recordFailure(tabId, assertedRes.error);

  const data = assertedRes.data;
  if (verified && !(fromBase64Url(data?.authenticator_data)[32] & 0x04)) {
    return recordFailure(tabId, "Update Nako to use verified passkeys.");
  }
  const saved = data?.passkey;
  const who = saved?.account ? ` (${saved.account})` : "";
  await recordSuccess(tabId, `Sent passkey to ${saved?.rp_id || payload.rp_id}${who}`, saved);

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
  await chrome.storage.session.set({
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
  const d = res.data || {};
  const totalLogins = (d.logins_imported || 0) + (d.logins_updated || 0);
  const totalPasskeys = (d.passkeys_imported || 0) + (d.passkeys_updated || 0);
  await chrome.storage.session.set({
    lastResult: { ok: true, message: `Imported ${totalLogins} logins and ${totalPasskeys} passkeys`, at: Date.now(), tabId: tabId ?? null },
  });
  return { ok: true, data: d };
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
  await chrome.storage.session.set({
    lastResult: { ok: true, message: res.data?.removed ? "Deleted passkey" : "Passkey already removed", at: Date.now(), tabId: tabId ?? null },
  });
  return { ok: true, removed: Boolean(res.data?.removed) };
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === LOCK_ALARM) return void showLock();
  if (alarm.name.startsWith(OFFER_ALARM_PREFIX)) return void dropOffer(Number(alarm.name.slice(OFFER_ALARM_PREFIX.length)));
  if (!alarm.name.startsWith(DISARM_ALARM_PREFIX)) return;
  const tabId = Number(alarm.name.slice(DISARM_ALARM_PREFIX.length));
  if (Number.isInteger(tabId)) void disarmTab(tabId, { notice: EXPIRED });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void chrome.storage.session.remove(`notice:${tabId}`);
  void dropOffer(tabId);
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
  if (changeInfo.status !== "complete") return;
  void checkArmedPage(tabId);
  void showOffer(tabId);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.type === "webauthn_native") {
    const tabId = sender.tab?.id;
    if (typeof tabId !== "number") return false;
    consumeArm(tabId, msg.channel, "assert").then(async armed => {
      if (armed) {
        await showNotice(tabId, "The site requires verification, so nakopass handed sign-in back to your browser.");
      }
      return sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === "webauthn_get") {
    handleWebAuthnGet(msg, sender).then(sendResponse);
    return true;
  }

  if (msg.type === "fill_choices" || msg.type === "fill_choice") {
    autofill(msg, sender).then(sendResponse, () => sendResponse(null));
    return true;
  }

  if (msg.type === "submitted_login") {
    void considerLogin(msg, sender).catch(() => undefined);
    return false;
  }

  if (msg.type === "answer_offer") {
    answerOffer(msg, sender).then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  }

  // Never expose general vault commands or search results to page content scripts.
  if (sender.url !== chrome.runtime.getURL("popup.html") && sender.url !== chrome.runtime.getURL("import.html")) return false;

  if (msg.type === "lock") {
    readLocal().then(({ portalUrl }) => Promise.all([lock(portalUrl), dropOffers()])).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "get_state") {
    (async () => {
      const { portalUrl, lastResult } = await readLocal();
      const tabId = typeof msg.tabId === "number" ? msg.tabId : null;
      const tabUrl = typeof msg.tabUrl === "string" ? msg.tabUrl : "";
      const allowed = isAllowedPasskeyUrl(tabUrl);
      const tabHost = allowed.ok ? allowed.url.hostname.toLowerCase() : null;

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

      let portal = await checkPortal(portalUrl);
      let allPasskeys = [];
      let sitePasskeys = [];
      let allLogins = [];
      let siteLogins = [];
      if (portal.status === "connected") {
        [allPasskeys, allLogins] = await Promise.all([listPasskeys(portalUrl), listLogins(portalUrl)]);
        portal = await checkPortal(portalUrl);
        sitePasskeys = tabHost ? allPasskeys.filter((p) => rpIdMatchesHost(p.rp_id, tabHost)) : allPasskeys;
        siteLogins = matchingLogins(allLogins, loginOrigin(tabUrl));
      }

      const key = `notice:${tabId}`;
      const notice = (await chrome.storage.session.get(key))[key];
      if (notice && !armed) {
        await setBadge(tabId, "", null);
        await chrome.storage.session.remove(key);
      }
      sendResponse({
        portalUrl,
        notice,
        lastResult: lastResult?.tabId === tabId ? lastResult : null,
        armed,
        tabAllowed: allowed.ok,
        tabReason: allowed.ok ? null : allowed.reason,
        tabHost: allowed.ok ? allowed.url.host : null,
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
      const { portalUrl } = await readLocal();
      if (portalUrl && normalized.origin !== portalUrl) await lock(portalUrl);
      await chrome.storage.local.set({ portalUrl: normalized.origin, lastResult: null });
      const portal = await checkPortal(normalized.origin);
      sendResponse({ ok: true, portalUrl: normalized.origin, portal });
    })();
    return true;
  }

  if (msg.type === "arm_tab") {
    armTab(msg.tabId, msg.tabUrl, msg.passkeyName).then(sendResponse);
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

  if (msg.type === "save_login") {
    (async () => {
      if (msg.id !== null && !LOGIN_ID_RE.test(msg.id)) return sendResponse({ ok: false, error: "Invalid login ID" });
      const conn = await requireConnectedPortal();
      if (!conn.ok) return sendResponse(conn);
      const res = await saveLogin(conn.portalUrl, msg.id, msg.login);
      if (res.ok) await chrome.storage.session.set({ lastResult: { ok: true, message: "Saved login", at: Date.now(), tabId: msg.tabId } });
      sendResponse(res);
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

  return false;
});
