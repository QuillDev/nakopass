/** Popup controller for nakopass. */
import { normalizePortalOrigin, rpIdMatchesHost } from "./webauthn.js";

const $ = (id) => document.getElementById(id);

const els = {
  dot: $("dot"),
  viewSetup: $("view-setup"),
  viewAuth: $("view-auth"),
  viewMain: $("view-main"),
  portalInput: $("portal-input"),
  connectBtn: $("connect-btn"),
  cancelSetupBtn: $("cancel-setup-btn"),
  setupError: $("setup-error"),
  authMessage: $("auth-message"),
  signinBtn: $("signin-btn"),
  retryBtn: $("retry-btn"),
  portal: $("portal"),
  search: $("search"),
  searchRow: $("search-row"),
  empty: $("empty"),
  newBtn: $("new-btn"),
  siteRow: $("site-row"),
  saveRow: $("save-row"),
  labelInput: $("label-input"),
  armBtn: $("arm-btn"),
  disarmBtn: $("disarm-btn"),
  armed: $("armed"),
  armedTitle: $("armed-title"),
  armedAccount: $("armed-account"),
  armedNote: $("armed-note"),
  statusMsg: $("status-msg"),
  passkeysList: $("passkeys-list"),
  portalHost: $("portal-host"),
  toggleAllBtn: $("toggle-all-btn"),
  changePortalBtn: $("change-portal-btn"),
};

let currentTab = null;
let currentState = null;
let editingPortal = false;
let showAll = false;
let adding = false;
let confirmingDelete = null;

function showView(name) {
  els.portal.classList.toggle("hidden", name === "setup");
  els.newBtn.classList.add("hidden");
  els.viewSetup.classList.toggle("hidden", name !== "setup");
  els.viewAuth.classList.toggle("hidden", name !== "auth");
  els.viewMain.classList.toggle("hidden", name !== "main");
}

function setDot(kind, title) {
  els.dot.className = `dot${kind ? ` ${kind}` : ""}`;
  els.dot.title = title;
}

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

function showSetupError(text) {
  els.setupError.textContent = text || "";
  els.setupError.classList.toggle("hidden", !text);
}

function showStatusError(text) {
  els.statusMsg.textContent = text;
  els.statusMsg.className = "msg error";
  els.statusMsg.classList.remove("hidden");
}

async function armSignIn(item) {
  if (!currentTab || typeof currentTab.id !== "number") return;
  confirmingDelete = null;
  els.statusMsg.classList.add("hidden");
  const res = await send({
    type: "arm_tab",
    mode: "assert",
    tabId: currentTab.id,
    tabUrl: currentTab.url || "",
    passkeyName: item.name,
  });
  if (!res?.ok) {
    showStatusError(res?.error || "Could not arm sign-in on this tab");
    return;
  }
  await refresh();
}

async function deletePasskey(item) {
  if (confirmingDelete !== item.name) {
    confirmingDelete = item.name;
    if (currentState) renderMain(currentState);
    return;
  }
  confirmingDelete = null;
  const res = await send({
    type: "remove_passkey",
    name: item.name,
    tabId: currentTab?.id ?? null,
  });
  if (!res?.ok) {
    showStatusError(res?.error || "Could not delete passkey");
    return;
  }
  await refresh();
}

function renderPasskeyRow(item, { showHost, canSignIn }) {
  const row = $("passkey-row").content.firstElementChild.cloneNode(true);
  const account = item.account || item.rp_id;
  const title = item.label || account;
  const detail = showHost && item.account ? `${item.account} · ${item.rp_id}` : account;
  const initial = row.querySelector(".initial");
  initial.textContent = Array.from(title)[0]?.toUpperCase() || "?";
  initial.dataset.color = String(title.charCodeAt(0) % 3);
  row.querySelector(".pk-acct").textContent = title;
  row.querySelector(".muted").textContent = detail;
  row.querySelector(".pk-info").title = `${title} · ${detail}`;

  const useBtn = row.querySelector(".primary");
  useBtn.hidden = !canSignIn || confirmingDelete === item.name;
  useBtn.setAttribute("aria-label", `Sign in as ${account} on ${item.rp_id}`);
  useBtn.addEventListener("click", () => { void armSignIn(item); });

  const delBtn = row.querySelector(".del");
  const isConfirm = confirmingDelete === item.name;
  if (isConfirm) {
    delBtn.classList.add("confirm");
    delBtn.textContent = "Delete";
    const cancel = document.createElement("button");
    cancel.className = "link";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => {
      confirmingDelete = null;
      renderPasskeys(currentState);
    });
    delBtn.before(cancel);
  }
  delBtn.title = `${isConfirm ? "Confirm deletion of" : "Delete"} ${account} from nakopass`;
  delBtn.setAttribute("aria-label", delBtn.title);
  delBtn.addEventListener("click", () => { void deletePasskey(item); });
  return row;
}

function renderPasskeys(state) {
  els.passkeysList.replaceChildren();
  const browsing = !state.armed && !adding;
  const query = els.search.value.trim().toLowerCase();
  const all = state.allPasskeys;
  const site = state.sitePasskeys;
  const showHost = Boolean(query || showAll || !state.tabAllowed);
  els.searchRow.hidden = !browsing || !all.length;
  els.toggleAllBtn.hidden = !browsing || !state.tabAllowed || Boolean(query) || (!showAll && all.length === site.length);
  els.toggleAllBtn.textContent = showAll ? "This site" : "All passkeys";
  els.siteRow.textContent = browsing && showHost ? "All passkeys" : state.tabHost;
  els.empty.classList.add("hidden");
  els.passkeysList.classList.add("hidden");
  if (!browsing) return;

  const items = showHost ? all.filter((item) => [item.label, item.account, item.rp_id]
    .some((field) => field?.toLowerCase().includes(query))) : site;
  if (!items.length) {
    els.empty.textContent = query ? "No matching passkeys" : state.tabAllowed ? "No passkeys for this site" : "No saved passkeys";
    els.empty.classList.remove("hidden");
    return;
  }
  for (const item of items) {
    const canSignIn = Boolean(state.tabAllowed && state.tabHost && rpIdMatchesHost(item.rp_id, state.tabHost));
    els.passkeysList.append(renderPasskeyRow(item, { showHost, canSignIn }));
  }
  els.passkeysList.classList.remove("hidden");
}

function renderSetup(state) {
  setDot("", "Not connected");
  showView("setup");
  if (!els.portalInput.value && state.portalUrl) els.portalInput.value = state.portalUrl;
  els.cancelSetupBtn.classList.toggle("hidden", !state.portalUrl || state.portal.status === "permission_required");
  if (state.portal.status === "permission_required") {
    showSetupError("Grant access to your Nako Portal origin to connect.");
  }
}

function renderAuth(state) {
  const isWarn = state.portal.status === "signed_out" || state.portal.status === "offline";
  setDot(isWarn ? "warn" : "err", state.portal.status);
  showView("auth");
  if (state.portal.status === "signed_out") {
    els.authMessage.textContent = "Sign in to Nako Portal in this browser, then click Retry.";
    els.signinBtn.classList.remove("hidden");
    return;
  }
  els.authMessage.textContent = state.portal.message || "Could not connect to Nako Portal.";
  els.signinBtn.classList.toggle("hidden", state.portal.status !== "not_owner");
}

function renderMain(state) {
  setDot("ok", "Connected");
  showView("main");
  if (!els.labelInput.value) els.labelInput.value = state.defaultLabel || "nako agent";

  const isArmed = Boolean(state.armed);
  if (isArmed || !state.tabAllowed) adding = false;
  renderPasskeys(state);
  els.newBtn.classList.toggle("hidden", !state.tabAllowed || isArmed);
  els.newBtn.classList.toggle("primary", !adding);
  els.newBtn.querySelector("svg").classList.toggle("hidden", adding);
  els.newBtn.querySelector("span").textContent = adding ? "Cancel" : "New";
  els.saveRow.classList.toggle("hidden", !adding);
  els.armed.classList.toggle("hidden", !isArmed);
  if (isArmed) {
    const signIn = state.armed.mode === "assert";
    els.armedTitle.textContent = signIn ? "Waiting for a sign-in request" : "Waiting for a new passkey";
    els.armedAccount.textContent = signIn
      ? state.armed.passkeyAccount || state.armed.passkeyLabel
      : state.armed.label;
    els.armedNote.textContent = signIn
      ? "Choose “Sign in with a passkey” on this page."
      : "Choose “Create a passkey” on this page.";
  }

  const recent = state.notice ?? state.lastResult;
  if (recent && !isArmed && !adding && !els.search.value && Date.now() - recent.at < 5 * 60 * 1000) {
    els.statusMsg.textContent = recent.message;
    els.statusMsg.className = state.notice ? "msg" : `msg ${recent.ok ? "ok" : "error"}`;
    els.statusMsg.classList.remove("hidden");
  } else {
    els.statusMsg.classList.add("hidden");
  }
}

function render(state) {
  currentState = state;
  const needsSetup = editingPortal || !state.portalUrl
    || state.portal.status === "unconfigured" || state.portal.status === "permission_required";
  if (needsSetup) return renderSetup(state);
  els.portalHost.textContent = new URL(state.portalUrl).host;
  els.portalHost.title = state.portalUrl;
  if (state.portal.status !== "connected") return renderAuth(state);
  return renderMain(state);
}

async function refresh() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  const state = await send({
    type: "get_state",
    tabId: currentTab?.id ?? null,
    tabUrl: currentTab?.url ?? "",
  });
  render(state);
}

els.connectBtn.addEventListener("click", async () => {
  showSetupError("");
  const normalized = normalizePortalOrigin(els.portalInput.value);
  if (!normalized.ok) {
    showSetupError(normalized.reason);
    return;
  }

  els.connectBtn.disabled = true;
  try {
    if (!normalized.isLoopback) {
      const granted = await chrome.permissions.request({ origins: [`${normalized.origin}/*`] });
      if (!granted) {
        showSetupError("Permission is required to talk to your Nako Portal.");
        return;
      }
    }
    const res = await send({ type: "set_portal", url: normalized.origin });
    if (!res?.ok) {
      showSetupError(res?.error || "Could not save Portal URL");
      return;
    }
    editingPortal = false;
    adding = false;
    showAll = false;
    els.search.value = "";
    await refresh();
  } finally {
    els.connectBtn.disabled = false;
  }
});

els.portalInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") els.connectBtn.click();
});

els.cancelSetupBtn.addEventListener("click", () => {
  editingPortal = false;
  showSetupError("");
  if (currentState) render(currentState);
});

els.changePortalBtn.addEventListener("click", () => {
  editingPortal = true;
  confirmingDelete = null;
  showSetupError("");
  els.portalInput.value = currentState?.portalUrl || "";
  if (currentState) render(currentState);
  els.portalInput.focus();
});

els.newBtn.addEventListener("click", () => {
  adding = !adding;
  confirmingDelete = null;
  renderMain(currentState);
  if (adding) {
    els.labelInput.focus();
    els.labelInput.select();
  }
});

els.search.addEventListener("input", () => {
  confirmingDelete = null;
  els.statusMsg.classList.add("hidden");
  renderPasskeys(currentState);
  els.passkeysList.scrollTop = 0;
});

els.toggleAllBtn.addEventListener("click", () => {
  showAll = !showAll;
  confirmingDelete = null;
  if (currentState) renderMain(currentState);
});

els.signinBtn.addEventListener("click", () => {
  if (currentState?.portalUrl) chrome.tabs.create({ url: currentState.portalUrl });
});

els.retryBtn.addEventListener("click", () => {
  void refresh();
});

els.armBtn.addEventListener("click", async () => {
  if (!currentTab || typeof currentTab.id !== "number") return;
  confirmingDelete = null;
  els.armBtn.disabled = true;
  els.statusMsg.classList.add("hidden");
  try {
    const res = await send({
      type: "arm_tab",
      mode: "create",
      tabId: currentTab.id,
      tabUrl: currentTab.url || "",
      label: els.labelInput.value,
    });
    if (!res?.ok) {
      showStatusError(res?.error || "Could not arm this tab");
      return;
    }
    await refresh();
  } finally {
    els.armBtn.disabled = false;
  }
});

els.disarmBtn.addEventListener("click", async () => {
  if (!currentTab || typeof currentTab.id !== "number") return;
  confirmingDelete = null;
  await send({ type: "disarm_tab", tabId: currentTab.id });
  await refresh();
});

void refresh();
