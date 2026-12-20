/** Nako Portal adapter. The browser owns the session; never copy its cookie into extension storage. */
async function hasPortalPermission(portalOrigin) {
  try {
    return await chrome.permissions.contains({ origins: [`${portalOrigin}/*`] });
  } catch {
    return false;
  }
}

export async function checkPortal(portalUrl) {
  if (!portalUrl) return { status: "unconfigured" };
  const permitted = await hasPortalPermission(portalUrl);
  if (!permitted) return { status: "permission_required", portalUrl };

  try {
    const res = await fetch(`${portalUrl}/api/me`, {
      method: "GET",
      credentials: "include",
      redirect: "error",
      cache: "no-store",
    });
    if (!res.ok) return { status: "error", message: `Portal returned HTTP ${res.status}` };
    const me = await res.json();
    if (!me || typeof me !== "object") return { status: "error", message: "Unexpected reply from Portal" };
    if (!me.signed_in) {
      if (typeof me.origin === "string" && me.origin && me.origin !== portalUrl) {
        return { status: "wrong_origin", portalUrl, message: `This Portal lives at ${me.origin}. Click Change and use that URL.` };
      }
      return { status: "signed_out", portalUrl };
    }
    if (me.role !== "owner") return { status: "not_owner", message: "Sign in as the Nako owner to use nakopass" };
    if (!me.connected) return { status: "offline", message: "Nako agent is offline right now" };
    return { status: "connected", portalUrl: me.origin || portalUrl };
  } catch {
    return { status: "unreachable", message: `Could not reach ${portalUrl}` };
  }
}

export async function listPasskeys(portalUrl, fallback = []) {
  try {
    const res = await fetch(`${portalUrl}/api/agent-passkeys`, {
      method: "GET",
      credentials: "include",
      redirect: "error",
      cache: "no-store",
    });
    if (!res.ok) return fallback;
    const data = await res.json();
    return Array.isArray(data) ? data : fallback;
  } catch {
    return fallback;
  }
}

async function portalPost(portalUrl, path, payload) {
  let res;
  try {
    res = await fetch(`${portalUrl}${path}`, {
      method: "POST",
      credentials: "include",
      redirect: "error",
      headers: {
        ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
        "X-Nako-Extension": "1",
      },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    });
  } catch {
    return { ok: false, error: `Could not reach Nako Portal at ${portalUrl}` };
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = body && typeof body.error === "string" ? body.error : `Portal returned HTTP ${res.status}`;
    return { ok: false, error: res.status === 401 ? "Sign in to Nako Portal and try again" : detail };
  }
  return { ok: true, data: body };
}

export function verificationOptions(url, scope) {
  return portalPost(url, "/api/agent-passkeys/verify/options", scope);
}

export function savePasskey(url, payload, verification) {
  if (verification) return portalPost(url, "/api/agent-passkeys/verify/save", { passkey: payload, ...verification });
  return portalPost(url, "/api/agent-passkeys", payload);
}

export function assertPasskey(url, payload, proof) {
  if (proof) return portalPost(url, "/api/agent-passkeys/verify/assert", { assertion: payload, proof });
  return portalPost(url, "/api/agent-passkeys/assert", payload);
}

export function deletePasskey(url, name) {
  return portalPost(url, `/api/agent-passkeys/${encodeURIComponent(name)}/remove`);
}

export async function listLogins(portalUrl) {
  try {
    const res = await fetch(`${portalUrl}/api/vault-logins`, {
      method: "GET",
      credentials: "include",
      redirect: "error",
      cache: "no-store",
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export function revealLogin(url, id) {
  return portalPost(url, `/api/vault-logins/${encodeURIComponent(id)}/secret`, {});
}

export function getLoginTotp(url, id) {
  return portalPost(url, `/api/vault-logins/${encodeURIComponent(id)}/totp`, {});
}

export function deleteLogin(url, id) {
  return portalPost(url, `/api/vault-logins/${encodeURIComponent(id)}/remove`, {});
}

export function importBitwarden(url, json) {
  return portalPost(url, "/api/vault-logins/import/bitwarden", { json });
}
