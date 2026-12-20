/** Content script for nakopass inline autofill, shortcut/popup fill, and save prompts. */
(() => {
  const LOADED = Symbol.for("nako.autofill.loaded");
  if (globalThis[LOADED]) return;
  globalThis[LOADED] = true;

  const isTopFrame = window.top === window.self;
  const OTP_RE = /(?:^|[^a-z])(otp|totp|2fa|mfa|passcode|one[-_\s]?time|verification[-_\s]?code|auth(?:enticator)?[-_\s]?code|security[-_\s]?code|sms[-_\s]?code)(?:$|[^a-z])/i;
  const OTP_EXCLUDE_RE = /(?:zip|postal|coupon|promo|referral|discount|gift|cvv|cvc|card|country|area|phone|invite)/i;
  const USER_RE = /(?:user(?:name)?|e-?mail|login|account|identifier|member|sign[-_\s]?in|acct|userid)/i;
  const SEARCH_RE = /(?:search|query|filter|find|lookup|keyword)/i;

  let focusingForFill = false;
  let activeInput = null;
  let activeFieldKind = null;
  let activeCandidates = [];
  let highlightedIndex = -1;
  let dropdownHost = null;
  let dropdownShadow = null;
  let bannerHost = null;
  let toastHost = null;
  let toastTimer = null;
  let lastFilled = null;
  let candidateFetchSeq = 0;

  function isVisible(el) {
    if (!el || !el.isConnected || el.disabled || el.readOnly) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  }

  function collectInputs(root = document, depth = 0, out = []) {
    if (!root || depth > 4 || out.length >= 200) return out;
    const nodes = root.querySelectorAll("input");
    for (const node of nodes) {
      if (out.length >= 200) break;
      out.push(node);
    }
    if (depth < 4) {
      const elements = root.querySelectorAll("*");
      for (const el of elements) {
        if (el.shadowRoot) collectInputs(el.shadowRoot, depth + 1, out);
        if (out.length >= 200) break;
      }
    }
    return out;
  }

  function fieldHints(el) {
    const parts = [
      el.name || "",
      el.id || "",
      el.placeholder || "",
      el.getAttribute("aria-label") || "",
      el.getAttribute("data-testid") || "",
      el.autocomplete || "",
    ];
    if (el.labels) {
      for (const lbl of el.labels) parts.push(lbl.textContent || "");
    }
    return parts.join(" ");
  }

  function isPasswordInput(el) {
    if (!el || el.tagName !== "INPUT") return false;
    const type = (el.type || "text").toLowerCase();
    if (type === "password") return true;
    const ac = (el.autocomplete || "").toLowerCase();
    return /\b(current-password|new-password)\b/.test(ac);
  }

  function isOtpInput(el) {
    if (!el || el.tagName !== "INPUT") return false;
    const type = (el.type || "text").toLowerCase();
    if (!["text", "tel", "number", "password", ""].includes(type)) return false;
    const ac = (el.autocomplete || "").toLowerCase();
    if (/\bone-time-code\b/.test(ac)) return true;
    if (type === "password" && el.maxLength !== 1 && el.maxLength !== 6) return false;
    const hints = fieldHints(el);
    if (OTP_EXCLUDE_RE.test(hints)) return false;
    return OTP_RE.test(hints);
  }

  function isSplitOtpGroup(el) {
    if (!el || el.tagName !== "INPUT" || el.maxLength !== 1) return null;
    const container = el.parentElement?.parentElement || el.parentElement;
    if (!container) return null;
    const boxes = Array.from(container.querySelectorAll("input")).filter((input) => {
      if (!isVisible(input)) return false;
      const t = (input.type || "text").toLowerCase();
      return input.maxLength === 1 && ["text", "tel", "number", "password", ""].includes(t);
    });
    return boxes.length >= 4 && boxes.length <= 8 && boxes.includes(el) ? boxes : null;
  }

  function isTextLikeUsernameCandidate(el) {
    if (!el || el.tagName !== "INPUT") return false;
    const type = (el.type || "text").toLowerCase();
    if (!["text", "email", "tel", ""].includes(type)) return false;
    if (el.getAttribute("role") === "searchbox" || el.getAttribute("role") === "combobox") return false;
    if (isOtpInput(el)) return false;
    const hints = fieldHints(el);
    if (SEARCH_RE.test(hints)) return false;
    return true;
  }

  function isExplicitUsernameInput(el) {
    if (!isTextLikeUsernameCandidate(el)) return false;
    const type = (el.type || "text").toLowerCase();
    if (type === "email") return true;
    const ac = (el.autocomplete || "").toLowerCase();
    if (/\b(username|email|webauthn)\b/.test(ac)) return true;
    return USER_RE.test(fieldHints(el));
  }

  function findScopeInputs(anchor) {
    if (anchor?.form) {
      return Array.from(anchor.form.querySelectorAll("input")).filter(isVisible);
    }
    let container = anchor?.parentElement || null;
    for (let i = 0; i < 6 && container && container !== document.body; i++) {
      const inputs = Array.from(container.querySelectorAll("input")).filter(isVisible);
      if (inputs.some(isPasswordInput) || inputs.length >= 2) return inputs;
      container = container.parentElement;
    }
    return collectInputs().filter(isVisible);
  }

  function classifyInput(el) {
    if (!isVisible(el)) return null;
    if (isOtpInput(el) || isSplitOtpGroup(el)) return "otp";
    if (isPasswordInput(el)) return "password";
    if (isExplicitUsernameInput(el)) return "username";
    if (isTextLikeUsernameCandidate(el)) {
      const scope = findScopeInputs(el);
      const pwIdx = scope.findIndex(isPasswordInput);
      const myIdx = scope.indexOf(el);
      if (pwIdx > 0 && myIdx >= 0 && myIdx < pwIdx) return "username";
    }
    return null;
  }

  function findTargetFields(anchor) {
    const scope = anchor ? findScopeInputs(anchor) : collectInputs().filter(isVisible);
    const allVisible = scope.length ? scope : collectInputs().filter(isVisible);

    let otpEls = [];
    if (anchor && (isOtpInput(anchor) || isSplitOtpGroup(anchor))) {
      otpEls = isSplitOtpGroup(anchor) || [anchor];
    } else {
      const firstOtp = allVisible.find((el) => isOtpInput(el) || Boolean(isSplitOtpGroup(el)));
      if (firstOtp) otpEls = isSplitOtpGroup(firstOtp) || [firstOtp];
    }

    const passwordEl =
      (anchor && isPasswordInput(anchor) ? anchor : null) ||
      allVisible.find((el) => isPasswordInput(el) && !otpEls.includes(el)) ||
      null;

    let usernameEl = null;
    if (anchor && classifyInput(anchor) === "username") {
      usernameEl = anchor;
    } else if (passwordEl) {
      const pwIdx = allVisible.indexOf(passwordEl);
      for (let i = pwIdx - 1; i >= 0; i--) {
        if (isTextLikeUsernameCandidate(allVisible[i])) {
          usernameEl = allVisible[i];
          break;
        }
      }
    }
    if (!usernameEl) {
      usernameEl = allVisible.find((el) => isExplicitUsernameInput(el) && !otpEls.includes(el)) || null;
    }

    return { usernameEl, passwordEl, otpEls };
  }

  const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;

  function setInputValue(el, value) {
    if (!el || typeof value !== "string") return false;
    focusingForFill = true;
    try {
      el.focus({ preventScroll: true });
    } finally {
      focusingForFill = false;
    }
    if (nativeInputSetter) {
      nativeInputSetter.call(el, value);
    } else {
      el.value = value;
    }
    try {
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, data: value, inputType: "insertText" }));
    } catch {
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    }
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    return true;
  }

  function fillOtpFields(otpEls, code) {
    if (!otpEls.length || !code) return false;
    const clean = String(code).replace(/\s+/g, "");
    if (!clean) return false;
    if (otpEls.length > 1) {
      for (let i = 0; i < otpEls.length && i < clean.length; i++) {
        setInputValue(otpEls[i], clean[i]);
      }
      return true;
    }
    return setInputValue(otpEls[0], clean);
  }

  async function copyText(text) {
    if (!text) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  async function applyFill({ username, password, totp, mode = "login" }, anchor = activeInput) {
    const { usernameEl, passwordEl, otpEls } = findTargetFields(anchor);
    const filledFields = [];

    if (mode === "totp") {
      if (totp && fillOtpFields(otpEls, totp)) {
        filledFields.push("otp");
      } else if (totp) {
        const copied = await copyText(totp);
        if (copied) showToast("OTP copied");
        return { filled: false, filledFields, copiedTotp: copied };
      }
      return { filled: filledFields.length > 0, filledFields, copiedTotp: false };
    }

    const focusedOtp = anchor && (isOtpInput(anchor) || Boolean(isSplitOtpGroup(anchor)));
    if (focusedOtp && totp && fillOtpFields(otpEls, totp)) {
      filledFields.push("otp");
      return { filled: true, filledFields, copiedTotp: false };
    }

    if (username && usernameEl) {
      setInputValue(usernameEl, username);
      filledFields.push("username");
    }
    if (password && passwordEl) {
      setInputValue(passwordEl, password);
      filledFields.push("password");
    }
    let copiedTotp = false;
    if (totp) {
      if (otpEls.length && fillOtpFields(otpEls, totp)) {
        filledFields.push("otp");
      } else if (filledFields.length > 0) {
        copiedTotp = await copyText(totp);
        if (copiedTotp) showToast("OTP copied");
      }
    }

    if (filledFields.length > 0 && password) {
      lastFilled = {
        host: location.hostname.toLowerCase(),
        username: username || "",
        password,
        at: Date.now(),
      };
    }

    return { filled: filledFields.length > 0, filledFields, copiedTotp };
  }

  const ICON_URL = chrome.runtime.getURL("icons/icon-48.png");
  const THEME_CSS = `
    :host {
      all: initial;
      --np-font: "Inter Variable", "Inter", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --np-card: light-dark(#fff, #111114);
      --np-popover: light-dark(#fff, #131317);
      --np-hover: light-dark(#ededf0, #1b1b20);
      --np-fg: light-dark(#18181b, #ececef);
      --np-muted: light-dark(#6b6b76, #8e8e99);
      --np-border: light-dark(rgb(0 0 0 / 8%), rgb(255 255 255 / 8%));
      --np-border-strong: light-dark(rgb(0 0 0 / 14%), rgb(255 255 255 / 14%));
      --np-pink: #db2777;
      --np-shadow: 0 12px 32px light-dark(rgb(0 0 0 / 12%), rgb(0 0 0 / 50%)), 0 2px 6px var(--np-border);
      color-scheme: light dark;
      font: 13px/1.3 var(--np-font);
      -webkit-font-smoothing: antialiased;
    }
    button:focus-visible { outline: 2px solid var(--np-muted); outline-offset: -2px; }
    .wordmark { font-weight: 600; letter-spacing: -0.025em; color: var(--np-fg); }
    .wordmark span { color: light-dark(#db2777, #ec4899); }
  `;

  function wordmark() {
    const name = document.createElement("span");
    name.className = "wordmark";
    const prefix = document.createElement("span");
    prefix.textContent = "na";
    name.append(prefix, "kopass");
    return name;
  }

  const SVG_NS = "http://www.w3.org/2000/svg";

  function makeIcon(kind, size = 16) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.style.display = "block";
    svg.style.flexShrink = "0";

    const add = (tag, attrs) => {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      svg.append(node);
    };

    if (kind === "lock") {
      add("rect", { width: "18", height: "11", x: "3", y: "11", rx: "2", ry: "2" });
      add("path", { d: "M7 11V7a5 5 0 0 1 10 0v4" });
    } else if (kind === "clock") {
      add("circle", { cx: "12", cy: "12", r: "10" });
      add("path", { d: "M12 6v6l4 2" });
    } else if (kind === "close") {
      add("path", { d: "M18 6 6 18" });
      add("path", { d: "m6 6 12 12" });
    }
    return svg;
  }

  function makeLogoImg(size, radius) {
    const img = document.createElement("img");
    img.src = ICON_URL;
    img.alt = "";
    img.width = size;
    img.height = size;
    img.style.cssText = `border-radius:${radius}px;flex-shrink:0;`;
    return img;
  }

  function showToast(message) {
    if (!isTopFrame || !message) return;
    if (toastTimer) clearTimeout(toastTimer);
    if (toastHost) toastHost.remove();

    const host = document.createElement("div");
    host.setAttribute("data-nakopass-toast", "");
    host.style.cssText = "position:fixed;bottom:16px;right:16px;z-index:2147483647;pointer-events:none;";
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      ${THEME_CSS}
      .toast {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        font: 500 12.5px/1.2 var(--np-font);
        padding: 7px 13px 7px 9px;
        border-radius: 9999px;
        background: var(--np-popover);
        color: var(--np-fg);
        border: 1px solid var(--np-border-strong);
        box-shadow: var(--np-shadow);
      }
    `;
    const box = document.createElement("div");
    box.className = "toast";
    box.setAttribute("role", "status");
    box.append(makeLogoImg(18, 5), message);
    shadow.append(style, box);
    document.documentElement.append(host);
    toastHost = host;
    toastTimer = setTimeout(() => {
      host.remove();
      if (toastHost === host) toastHost = null;
    }, 2400);
  }

  function closeDropdown() {
    if (dropdownHost) {
      dropdownHost.remove();
      dropdownHost = null;
      dropdownShadow = null;
    }
    highlightedIndex = -1;
  }

  function positionDropdown() {
    if (!dropdownHost || !activeInput || !activeInput.isConnected) {
      closeDropdown();
      return;
    }
    const rect = activeInput.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) {
      closeDropdown();
      return;
    }
    const width = Math.min(Math.max(264, rect.width), 352, window.innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    dropdownHost.style.width = `${Math.round(width)}px`;
    const below = window.innerHeight - rect.bottom - 14;
    const above = rect.top - 14;
    const menu = dropdownShadow.querySelector(".menu");
    menu.style.maxHeight = "";
    const openAbove = menu.offsetHeight > below && above > below;
    menu.style.maxHeight = `${Math.max(0, openAbove ? above : below)}px`;
    const top = openAbove ? rect.top - menu.offsetHeight - 6 : rect.bottom + 6;
    dropdownHost.style.left = `${Math.round(left)}px`;
    dropdownHost.style.top = `${Math.round(top)}px`;
  }

  async function selectCandidate(candidate) {
    if (!candidate) return;
    const anchor = activeInput;
    const kind = activeFieldKind;
    closeDropdown();
    try {
      const reply = await chrome.runtime.sendMessage({
        type: "autofill_fill",
        id: candidate.id,
        mode: kind === "otp" ? "totp" : "login",
      });
      if (!reply?.ok) return;
      await applyFill(
        {
          username: reply.username,
          password: reply.password,
          totp: reply.totp,
          mode: kind === "otp" ? "totp" : "login",
        },
        anchor,
      );
    } catch {
      /* extension reloaded or disconnected */
    }
  }

  function renderDropdown(candidates) {
    if (!activeInput || !candidates.length) {
      closeDropdown();
      return;
    }
    activeCandidates = candidates;
    highlightedIndex = 0;

    if (!dropdownHost) {
      dropdownHost = document.createElement("div");
      dropdownHost.setAttribute("data-nakopass-dropdown", "");
      dropdownHost.style.cssText = "position:fixed;z-index:2147483647;margin:0;padding:0;";
      dropdownShadow = dropdownHost.attachShadow({ mode: "closed" });
      document.documentElement.append(dropdownHost);
    }

    dropdownShadow.textContent = "";
    const style = document.createElement("style");
    style.textContent = `
      ${THEME_CSS}
      .menu {
        display: flex;
        flex-direction: column;
        background: var(--np-popover);
        color: var(--np-fg);
        border: 1px solid var(--np-border-strong);
        border-radius: 16px;
        box-shadow: var(--np-shadow);
        overflow: hidden;
        box-sizing: border-box;
      }
      .list {
        padding: 5px;
        max-height: 236px;
        overflow-y: auto;
        overscroll-behavior: contain;
        scrollbar-width: thin;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      /* Concentric corners: outer 16px - 1px border - 5px inset = 10px inner radius */
      .item {
        display: flex;
        align-items: center;
        gap: 10px;
        width: 100%;
        box-sizing: border-box;
        border: 0;
        background: transparent;
        color: inherit;
        font-family: var(--np-font);
        text-align: left;
        padding: 8px 10px;
        border-radius: 10px;
        cursor: pointer;
        flex-shrink: 0;
        transition: background-color 90ms ease;
      }
      .item[aria-selected="true"] {
        background: var(--np-hover);
      }
      .glyph {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 18px;
        height: 18px;
        color: var(--np-muted);
        flex-shrink: 0;
        transition: color 90ms ease;
      }
      .item[aria-selected="true"] .glyph {
        color: var(--np-pink);
      }
      .meta {
        min-width: 0;
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .label {
        font-size: 13px;
        font-weight: 500;
        line-height: 1.25;
        letter-spacing: -0.01em;
        color: var(--np-fg);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .sub {
        font-size: 12px;
        font-weight: 400;
        color: var(--np-muted);
        line-height: 1.25;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 16px;
        flex-shrink: 0;
        border-top: 1px solid var(--np-border);
      }
      .brand {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        font-size: 12px;
      }
      .hint { font-size: 11px; color: var(--np-muted); }
    `;
    const menu = document.createElement("div");
    menu.className = "menu";

    const list = document.createElement("div");
    list.className = "list";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", "nakopass saved logins");

    candidates.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "item";
      btn.setAttribute("role", "option");
      btn.tabIndex = -1;
      btn.setAttribute("aria-selected", String(idx === highlightedIndex));

      const glyph = document.createElement("span");
      glyph.className = "glyph";
      const iconKind = activeFieldKind === "otp" || (!item.has_password && item.has_totp) ? "clock" : "lock";
      glyph.append(makeIcon(iconKind, 16));
      btn.append(glyph);

      const meta = document.createElement("div");
      meta.className = "meta";
      const label = document.createElement("div");
      label.className = "label";
      label.textContent = item.label || item.username || "Saved login";
      meta.append(label);
      const detail = [item.label && item.username, item.has_totp && "OTP"].filter(Boolean).join(" · ");
      if (detail) {
        const sub = document.createElement("div");
        sub.className = "sub";
        sub.textContent = detail;
        meta.append(sub);
      }
      btn.append(meta);
      btn.addEventListener("mousemove", () => {
        if (idx !== highlightedIndex) updateHighlight(idx);
      });
      btn.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        void selectCandidate(item);
      });
      list.append(btn);
    });

    const foot = document.createElement("div");
    foot.className = "foot";
    const brand = document.createElement("span");
    brand.className = "brand";
    brand.append(makeLogoImg(18, 5), wordmark());
    const hint = document.createElement("span");
    hint.className = "hint";
    hint.textContent = activeFieldKind === "otp" ? "↵ fill code" : "↵ fill";
    foot.append(brand, hint);

    menu.append(list, foot);
    dropdownShadow.append(style, menu);
    positionDropdown();
  }

  function updateHighlight(nextIdx, keyboard = false) {
    if (!dropdownShadow || !activeCandidates.length) return;
    highlightedIndex = (nextIdx + activeCandidates.length) % activeCandidates.length;
    const buttons = dropdownShadow.querySelectorAll(".item");
    buttons.forEach((btn, idx) => {
      btn.setAttribute("aria-selected", String(idx === highlightedIndex));
    });
    if (keyboard) buttons[highlightedIndex].scrollIntoView({ block: "nearest", container: "nearest" });
  }

  async function onFieldFocused(el) {
    const kind = classifyInput(el);
    if (!kind) {
      if (el !== activeInput) closeDropdown();
      return;
    }
    activeInput = el;
    activeFieldKind = kind;
    const seq = ++candidateFetchSeq;
    try {
      const res = await chrome.runtime.sendMessage({ type: "autofill_candidates" });
      if (seq !== candidateFetchSeq || activeInput !== el) return;
      if (!res?.ok || !Array.isArray(res.logins) || !res.logins.length) {
        closeDropdown();
        return;
      }
      const list = kind === "otp" ? res.logins.filter((l) => l.has_totp) : res.logins;
      if (!list.length) {
        closeDropdown();
        return;
      }
      renderDropdown(list);
    } catch {
      closeDropdown();
    }
  }

  function closeSaveBanner() {
    if (bannerHost) {
      bannerHost.remove();
      bannerHost = null;
    }
  }

  function renderSaveBanner(pending) {
    if (!isTopFrame || !pending) return;
    closeSaveBanner();

    const host = document.createElement("div");
    host.setAttribute("data-nakopass-save", "");
    host.style.cssText = "position:fixed;top:16px;right:16px;z-index:2147483647;margin:0;padding:0;";
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      ${THEME_CSS}
      .bar {
        width: min(328px, calc(100vw - 32px));
        max-height: calc(100vh - 32px);
        overflow: auto;
        box-sizing: border-box;
        background: var(--np-card);
        color: var(--np-fg);
        border: 1px solid var(--np-border-strong);
        border-radius: 20px;
        box-shadow: var(--np-shadow);
        padding: 15px 16px 14px;
        display: flex;
        flex-direction: column;
        gap: 13px;
      }
      .top {
        display: flex;
        align-items: center;
        gap: 10px;
      }
      .copy {
        min-width: 0;
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      .head {
        overflow-wrap: anywhere;
        font-size: 14px;
        font-weight: 500;
        line-height: 1.3;
        letter-spacing: -0.01em;
        color: var(--np-fg);
      }
      .sub {
        font-size: 12px;
        color: var(--np-muted);
        line-height: 1.3;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .close {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 24px;
        padding: 0;
        margin-left: auto;
        border: 0;
        border-radius: 9999px;
        background: transparent;
        color: var(--np-muted);
        cursor: pointer;
        flex-shrink: 0;
        transition: background-color 90ms ease, color 90ms ease;
      }
      .close:hover {
        background: var(--np-hover);
        color: var(--np-fg);
      }
      .actions {
        display: flex;
        justify-content: flex-end;
        align-items: center;
        gap: 8px;
      }
      .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 28px;
        padding: 0 14px;
        border-radius: 9999px;
        font: 500 12.5px/1 var(--np-font);
        cursor: pointer;
        transition: background-color 90ms ease, color 90ms ease;
      }
      .btn:disabled {
        opacity: 0.55;
        cursor: default;
      }
      .outline {
        background: var(--np-card);
        color: var(--np-fg);
        border: 1px solid var(--np-border-strong);
        box-shadow: 0 2px 5px rgb(0 0 0 / 14%);
      }
      .outline:hover {
        background: var(--np-hover);
      }
      .primary {
        background: var(--np-pink);
        color: #ffffff;
        border: 1px solid transparent;
        padding: 0 16px;
      }
      .primary:hover:not(:disabled) {
        background: #be185d;
      }
    `;

    const dismiss = () => {
      closeSaveBanner();
      void chrome.runtime.sendMessage({ type: "autofill_dismiss_save" }).catch(() => undefined);
    };

    const bar = document.createElement("div");
    bar.className = "bar";
    bar.setAttribute("role", "dialog");
    bar.setAttribute("aria-label", pending.existingId ? "nakopass update password" : "nakopass save login");

    const top = document.createElement("div");
    top.className = "top";
    top.append(makeLogoImg(28, 7), wordmark());

    const copy = document.createElement("div");
    copy.className = "copy";
    const head = document.createElement("div");
    head.className = "head";
    head.textContent = pending.existingId
      ? `Update password for ${pending.host}?`
      : `Save login for ${pending.host}?`;
    copy.append(head);
    if (pending.username) {
      const sub = document.createElement("div");
      sub.className = "sub";
      sub.textContent = pending.username;
      copy.append(sub);
    }

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "close";
    closeBtn.setAttribute("aria-label", "Dismiss");
    closeBtn.append(makeIcon("close", 14));
    closeBtn.addEventListener("click", dismiss);

    top.append(closeBtn);

    const actions = document.createElement("div");
    actions.className = "actions";
    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "btn outline";
    dismissBtn.textContent = "Not now";
    dismissBtn.addEventListener("click", dismiss);

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "btn primary";
    saveBtn.textContent = pending.existingId ? "Update" : "Save";
    saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      try {
        const res = await chrome.runtime.sendMessage({ type: "autofill_commit_save" });
        closeSaveBanner();
        if (res?.ok) showToast(pending.existingId ? "Updated in nakopass" : "Saved to nakopass");
      } catch {
        closeSaveBanner();
      }
    });

    actions.append(dismissBtn, saveBtn);
    bar.append(top, copy, actions);
    shadow.append(style, bar);
    document.documentElement.append(host);
    bannerHost = host;
  }

  let lastSubmitAt = 0;
  function captureSubmittedCredentials(anchor) {
    const now = Date.now();
    if (now - lastSubmitAt < 500) return;
    const { usernameEl, passwordEl } = findTargetFields(anchor);
    if (!passwordEl || !passwordEl.value) return;
    const password = passwordEl.value;
    const username = usernameEl?.value?.trim() || "";
    const host = location.hostname.toLowerCase();
    if (
      lastFilled &&
      now - lastFilled.at < 60_000 &&
      lastFilled.host === host &&
      lastFilled.password === password &&
      (!lastFilled.username || lastFilled.username === username)
    ) {
      return;
    }
    lastSubmitAt = now;
    void chrome.runtime
      .sendMessage({
        type: "autofill_check_save",
        username,
        password,
        url: location.href,
        title: document.title || host,
      })
      .then((res) => {
        if (res?.ok && res.shouldPrompt && res.pending && isTopFrame) {
          renderSaveBanner(res.pending);
        }
      })
      .catch(() => undefined);
  }

  document.addEventListener(
    "focusin",
    (ev) => {
      const target = ev.composedPath?.()[0] || ev.target;
      if (!focusingForFill && target instanceof HTMLInputElement) void onFieldFocused(target);
    },
    true,
  );

  document.addEventListener(
    "click",
    (ev) => {
      const target = ev.composedPath?.()[0] || ev.target;
      if (target instanceof HTMLInputElement && target === activeInput && !dropdownHost) {
        void onFieldFocused(target);
        return;
      }
      if (dropdownHost && !ev.composedPath?.().includes(dropdownHost) && target !== activeInput) {
        closeDropdown();
      }
      if (target instanceof HTMLElement) {
        const btn = target.closest?.("button, input[type='submit'], [role='button']");
        if (btn) {
          const isSubmit = btn.tagName === "INPUT" || btn.type === "submit";
          const text = `${btn.textContent || ""} ${btn.getAttribute("aria-label") || ""}`;
          const looksLikeAuthAction = /\b(sign\s*in|log\s*in|continue|next|submit|verify)\b/i.test(text);
          if (isSubmit || looksLikeAuthAction) {
            captureSubmittedCredentials(btn.closest?.("form")?.querySelector("input[type='password']") || null);
          }
        }
      }
    },
    true,
  );

  document.addEventListener(
    "keydown",
    (ev) => {
      if (dropdownHost && activeCandidates.length) {
        if (ev.key === "ArrowDown") {
          ev.preventDefault();
          updateHighlight(highlightedIndex + 1, true);
          return;
        }
        if (ev.key === "ArrowUp") {
          ev.preventDefault();
          updateHighlight(highlightedIndex - 1, true);
          return;
        }
        if (ev.key === "Enter" && highlightedIndex >= 0) {
          ev.preventDefault();
          void selectCandidate(activeCandidates[highlightedIndex]);
          return;
        }
        if (ev.key === "Escape") {
          closeDropdown();
          return;
        }
      }
      if (ev.key === "Enter" && ev.target instanceof HTMLInputElement && isPasswordInput(ev.target)) {
        captureSubmittedCredentials(ev.target);
      }
    },
    true,
  );

  document.addEventListener(
    "submit",
    (ev) => {
      const form = ev.target;
      if (form instanceof HTMLFormElement) {
        const pw = form.querySelector("input[type='password']");
        if (pw) captureSubmittedCredentials(pw);
      }
    },
    true,
  );

  window.addEventListener("scroll", positionDropdown, true);
  window.addEventListener("resize", positionDropdown, true);
  window.addEventListener("blur", closeDropdown);

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;
    if (msg.type === "nako_apply_fill") {
      if (msg.subframesOnly && isTopFrame) return false;
      closeDropdown();
      const { usernameEl, passwordEl, otpEls } = findTargetFields(activeInput);
      const hasTargets = Boolean(usernameEl || passwordEl || otpEls.length);
      if (msg.subframesOnly && !hasTargets) return false;
      applyFill(
        {
          username: msg.username,
          password: msg.password,
          totp: msg.totp,
          mode: msg.mode || "login",
        },
        activeInput,
      ).then(sendResponse);
      return true;
    }
    if (msg.type === "nako_show_save_banner" && isTopFrame && msg.pending) {
      renderSaveBanner(msg.pending);
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  if (isTopFrame) {
    void chrome.runtime
      .sendMessage({ type: "autofill_get_pending_save" })
      .then((res) => {
        if (res?.ok && res.pending) renderSaveBanner(res.pending);
      })
      .catch(() => undefined);
  }
})();
