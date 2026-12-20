/** MV3 background service worker for nakopass (passkey registration & browser sign-in). */
import { fromBase64Url, toBase64, toBase64Url, createPasskeyCredential, validateCreateRequest, isAllowedPasskeyUrl, normalizePortalOrigin, rpIdMatchesHost } from "./webauthn.js";
import {
  verificationOptions,
  checkPortal,
  listPasskeys,
  savePasskey,
  assertPasskey,
  deletePasskey,
  listLogins,
  revealLogin,
  getLoginTotp,
  deleteLogin,
  importBitwarden,
} from "./portal.js";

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
  const logins = await matches();
  if (msg.type === "fill_choices") {
    return { portalUrl, logins: logins.map(({ id, username, label, has_password, has_totp }) =>
      ({ id, username, label, has_password, has_totp })) };
  }
  if (msg.portalUrl !== portalUrl || typeof msg.id !== "string" || !LOGIN_ID_RE.test(msg.id)) return null;
  const login = logins.find((item) => item.id === msg.id);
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

const ARM_TTL_MS = 3 * 60 * 1000;
const DISARM_ALARM_PREFIX = "nako-disarm-";
const EXPIRED = "No passkey request reached nakopass in 3 minutes. Try again on the passkey page.";
const NAVIGATED = "The previous page closed before nakopass received a request. Select the passkey action again on this page.";

async function readLocal() {
  return chrome.storage.local.get({
    portalUrl: "",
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
    const msg = portal.message || (portal.status === "signed_out"
      ? "Sign in to Nako Portal first"
      : "Connect your Nako Portal first");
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

// Keep requests only for the lifetime of their source document and confirmation popup.
let pendingPrompt = null;

async function canProceed(request) {
  const { portalUrl, tabId, windowId } = request;
  if (!portalUrl) return false;
  const portal = await checkPortal(portalUrl);
  if (portal.status !== "connected" || portal.portalUrl !== portalUrl) return false;
  const [tab] = await chrome.tabs.query({ windowId, active: true });
  return tab?.id === tabId && (await chrome.windows.getLastFocused()).id === windowId &&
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
  const { rpId } = validateCreateRequest({ publicKey, origin, hostname: host });
  const account = typeof publicKey.user.name === "string" && publicKey.user.name.trim();
  if (rpId !== host || !account || account.length > 200 || !publicKey.rp?.name ||
      /[\u202a-\u202e\u2066-\u2069]/u.test(account) ||
      publicKey.authenticatorSelection?.authenticatorAttachment === "cross-platform") return null;
  return account;
}

async function offerPasskey(source, { publicKey, channel }) {
  const sender = source.sender;
  const origin = loginOrigin(sender.url);
  const native = () => source.postMessage({ native: true, reason: "request" });
  if (!origin || sender.origin !== origin || sender.frameId !== 0 || !sender.tab?.active) return native();
  if (pendingPrompt) return source.postMessage({});
  if (!publicKey?.challenge || publicKey.challenge.length > 2048 || publicKey.excludeCredentials?.length > 128) return native();
  const { hostname: host } = new URL(origin);
  const request = {
    source, origin, host, publicKey, tabId: sender.tab.id, windowId: sender.tab.windowId,
  };
  pendingPrompt = request;
  request.deadline = setTimeout(() => finishPrompt(request, {}), 120000);
  source.onDisconnect.addListener(() => finishPrompt(request));
  let reason = "portal";
  const fallback = () => finishPrompt(request, { native: true, reason });
  try {
    request.portalUrl = (await readLocal()).portalUrl;
    if (!await canProceed(request)) return fallback();
    const portalHost = new URL(request.portalUrl).hostname;

    reason = "request";
    if (channel) {
      const armed = await consumeArm(request.tabId, channel, "assert");
      if (!armed || armed.origin !== origin || armed.portalUrl !== request.portalUrl || armed.passkeyRpId !== host ||
          (publicKey.rpId && publicKey.rpId !== host)) return fallback();
      request.assertion = buildAssertPayload(armed, origin, { publicKey });
      request.assertion.rp_id = host;
      request.account = armed.passkeyAccount || armed.passkeyLabel;
    } else {
      request.account = registrationAccount(origin, host, publicKey);
      if (!request.account) return fallback();
      request.credentialId = crypto.getRandomValues(new Uint8Array(32));
    }
    if (request.assertion || publicKey.authenticatorSelection?.userVerification === "required") {
      reason = "verification";
      if (portalHost === host) return fallback();
      const { ok, data } = await verificationOptions(request.portalUrl, {
        action: request.assertion ? "assert" : "save", origin, rp_id: host, challenge: publicKey.challenge,
        target: request.assertion?.name ?? toBase64(request.credentialId),
      });
      if (!ok || !data?.challenge_id || data.publicKey?.rpId !== portalHost ||
          data.publicKey.userVerification !== "required" || !data.publicKey.allowCredentials?.length) {
        return fallback();
      }
      // Do not let unrelated response fields change the WebAuthn request.
      const { challenge, rpId, userVerification, allowCredentials, timeout } = data.publicKey;
      request.options = { challenge_id: data.challenge_id, publicKey: { challenge, rpId, userVerification, allowCredentials, timeout } };
    }
    if (request.options && !await canProceed(request)) return finishPrompt(request, {});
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

async function confirmPasskey(request, proof) {
  const { origin, host, portalUrl, tabId, publicKey, credentialId, assertion, options } = request;
  if (options && proof?.challenge_id !== options.challenge_id) throw new Error("Verification required");
  if (assertion) {
    if (!await canProceed(request) || pendingPrompt !== request) return finishPrompt(request, {});
    const result = await signIn(tabId, portalUrl, assertion, proof);
    return finishPrompt(request, result.ok ? { ok: true, publicResponse: result.publicResponse } : {});
  }
  // Match excluded IDs, not every account on the site. Older agents lack the digest.
  if (publicKey.excludeCredentials?.length) {
    const keys = await listPasskeys(portalUrl, null);
    const digests = new Set(await Promise.all(publicKey.excludeCredentials.map(async id =>
      toBase64Url(await crypto.subtle.digest("SHA-256", fromBase64Url(id))))));
    const local = keys?.filter(key => key.rp_id === host);
    if (local?.some(key => digests.has(key.credential_digest))) {
      return finishPrompt(request, { duplicate: true });
    }
    if (!local || local.some(key => !key.credential_digest)) {
      return finishPrompt(request, { native: true });
    }
  }
  const created = await createPasskeyCredential({ origin, hostname: host, publicKey, label: host, credentialId });
  if (!await canProceed(request)) throw new Error("Site or Portal changed");
  if (pendingPrompt !== request) return;
  const verification = options ? { proof, challenge: publicKey.challenge } : null;
  const saved = await savePasskey(portalUrl, created.vaultPayload, verification);
  if (!saved.ok || saved.data?.rp_id !== host) throw new Error("Could not save passkey");
  finishPrompt(request, { publicResponse: await created.attest(Boolean(verification)) });
  await recordSuccess(tabId, `Saved ${host} (${request.account})`, saved.data);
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
    if (request.decided) return;
    if (!request.popup) {
      if (message.tabId !== request.tabId) return port.disconnect();
      request.popup = port;
      port.postMessage({
        host: new URL(request.origin).host, account: request.account,
        signIn: Boolean(request.assertion), options: request.options,
      });
      return;
    }
    if (!message.choice) return;
    request.decided = true;
    if (message.choice !== "save") return finishPrompt(request, { native: message.choice === "browser" });
    void confirmPasskey(request, message.proof).catch(() => {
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

async function signIn(tabId, portalUrl, payload, proof) {
  const assertedRes = await assertPasskey(portalUrl, payload, proof);
  if (!assertedRes.ok) return recordFailure(tabId, assertedRes.error);

  const data = assertedRes.data;
  if (proof && !(fromBase64Url(data?.authenticator_data)[32] & 0x04)) {
    return recordFailure(tabId, "Update Nako to use verified passkeys.");
  }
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
  const d = res.data || {};
  const totalLogins = (d.logins_imported || 0) + (d.logins_updated || 0);
  const totalPasskeys = (d.passkeys_imported || 0) + (d.passkeys_updated || 0);
  await chrome.storage.local.set({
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

chrome.tabs.onRemoved.addListener((tabId) => {
  void chrome.storage.session.remove(`notice:${tabId}`);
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

  // Never expose general vault commands or search results to page content scripts.
  if (sender.url !== chrome.runtime.getURL("popup.html") && sender.url !== chrome.runtime.getURL("import.html")) return false;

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

      const portal = await checkPortal(portalUrl);
      let allPasskeys = [];
      let sitePasskeys = [];
      let allLogins = [];
      let siteLogins = [];
      if (portal.status === "connected") {
        [allPasskeys, allLogins] = await Promise.all([listPasskeys(portalUrl), listLogins(portalUrl)]);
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
