/** Vault-only access. Never use the browser's Portal login, even when unlocked. */
import { toBase64Url } from "./webauthn.js";

export async function sessionFor(url) {
  const { vaultSession } = await chrome.storage.session.get("vaultSession");
  return vaultSession?.url === url && vaultSession.expires > Date.now() ? vaultSession.token : null;
}

export async function checkPortal(portalUrl) {
  if (!portalUrl) return { status: "unconfigured" };
  return { status: await sessionFor(portalUrl) ? "connected" : "locked", portalUrl };
}

// Only the extension popup submits passwords. Never forward one to a page or a redirect.
export async function unlock(url, password) {
  if (!url.startsWith("https://") || (await chrome.storage.local.get("portalUrl")).portalUrl !== url) {
    throw new Error("Check your HTTPS Portal URL.");
  }
  if (!password) throw new Error("Enter your master password.");
  const expires = Date.now() + 86_400_000;
  const previous = await sessionFor(url);
  const result = await vaultRequest(url, "nakopass/unlock", { password });
  if (!result.ok || !result.data?.token) throw new Error(result.error || "Could not unlock nakopass.");
  await chrome.storage.session.set({ vaultSession: { token: result.data.token, url, expires } });
  if (previous) void vaultRequest(url, "nakopass/lock", {}, previous);
}

async function vaultRequest(url, path, payload, token) {
  let response;
  try {
    response = await fetch(`${url}/api/${path}`, {
      method: payload === undefined ? "GET" : "POST", credentials: "omit", redirect: "error", cache: "no-store",
      headers: {
        "X-Nako-Extension": "1",
        ...(token && { "X-Nako-Vault": token }),
        ...(payload !== undefined && { "Content-Type": "application/json" }),
      },
      body: JSON.stringify(payload),
    });
  } catch {
    return { ok: false, error: "Could not reach Nako Portal" };
  }
  if (response.status === 401 && token && await sessionFor(url) === token) {
    await chrome.storage.session.remove("vaultSession");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) return { ok: false, status: response.status, error: data?.error || `Portal returned HTTP ${response.status}` };
  return { ok: true, data };
}

async function vault(url, path, payload, expectedToken) {
  const token = await sessionFor(url);
  if (!token || (expectedToken !== undefined && token !== expectedToken)) return { ok: false, error: "Unlock nakopass" };
  return vaultRequest(url, path, payload, token);
}

export async function lock(url) {
  const token = await sessionFor(url);
  await chrome.storage.session.remove(["vaultSession", "armedTabs", "lastResult"]);
  if (token) await vaultRequest(url, "nakopass/lock", {}, token);
}

export async function siteDigest(host) {
  return toBase64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(host)));
}

export async function listPasskeys(url, fallback = []) {
  const { data } = await vault(url, "agent-passkeys");
  if (!Array.isArray(data)) return fallback;
  // Locked suggestions need no account, label, login or plaintext site list.
  const keys = await Promise.all(data.map(async key => ({
    site: await siteDigest(key.rp_id), credential_digest: key.credential_digest, is_resident: key.is_resident,
  })));
  await chrome.storage.local.set({ hints: { url, keys } });
  return data;
}

export function savePasskey(url, payload, verified) {
  return vault(url, verified ? "nakopass/save" : "agent-passkeys", payload);
}

export function assertPasskey(url, payload, verified) {
  return vault(url, verified ? "nakopass/assert" : "agent-passkeys/assert", payload);
}

export function deletePasskey(url, name) {
  return vault(url, `agent-passkeys/${encodeURIComponent(name)}/remove`, {});
}

export async function listLogins(url) {
  const { data } = await vault(url, "vault-logins");
  return Array.isArray(data) ? data : [];
}

export function revealLogin(url, id) {
  return vault(url, `vault-logins/${encodeURIComponent(id)}/secret`, {});
}

export function getLoginTotp(url, id) {
  return vault(url, `vault-logins/${encodeURIComponent(id)}/totp`, {});
}

export function saveLogin(url, id, login) {
  return vault(url, id ? `vault-logins/${encodeURIComponent(id)}/edit` : "vault-logins", login);
}

export function deleteLogin(url, id) {
  return vault(url, `vault-logins/${encodeURIComponent(id)}/remove`, {});
}

export function importBitwarden(url, json, expectedToken) {
  return vault(url, "vault-logins/import/bitwarden", { json }, expectedToken);
}
