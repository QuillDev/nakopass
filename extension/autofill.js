// Isolated world, top document only. The page never receives a list of vault entries.
(() => {
  if (window !== window.top || location.protocol !== "https:" || !isSecureContext) return;
  const pageOrigin = location.origin;
  const inline = globalThis[Symbol.for("nako.pk.inline")];
  const documentKey = crypto.randomUUID();
  let dropdownHost = null;
  let dropdownShadow = null;
  let activeInput = null;
  let activeCandidates = [];
  let highlightedIndex = -1;
  let keyboardSelection = false;
  let sequence = 0;
  let runeGesture = null;
  let runeAnchor = null;

  function visible(input) {
    if (!input.isConnected || input.matches(":disabled, [readonly]") || input.closest("[inert]")) return false;
    if (!input.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const box = input.getBoundingClientRect();
    return box.width > 1 && box.height > 1 && box.right > 0 && box.bottom > 0 &&
      box.left < innerWidth && box.top < innerHeight;
  }

  function kind(input) {
    const hint = [input.autocomplete, input.id, input.name, input.placeholder, input.getAttribute("aria-label")].join(" ");
    if (/\bnew-password\b/i.test(input.autocomplete)) return "new";
    if (/^(text|tel|number|password)$/.test(input.type) &&
        /\b(one-time-code|otp|totp|verification[-_ ]?code|authenticator[-_ ]?code)\b/i.test(hint)) return "otp";
    if (input.type === "password") return "login";
    if (input.type === "email" || (/^(text|tel)$/.test(input.type) &&
        /\b(username|user|e-?mail|login|identifier)\b/i.test(hint))) return "username";
    return null;
  }

  function hits(rect, event) {
    return event.clientX >= rect.left && event.clientX <= rect.right &&
      event.clientY >= rect.top && event.clientY <= rect.bottom;
  }

  // Rune removes the focused textbox from its accessibility mirror. Save the
  // drawn bounds before the canvas moves focus to its transparent inputs.
  function captureRuneGesture(event) {
    runeGesture = null;
    const tab = event.key === "Tab";
    const canvas = tab && event.target === runeAnchor?.input ? runeAnchor.canvas : event.target;
    if (!(canvas instanceof HTMLCanvasElement) || !canvas.hasAttribute("data-rune-canvas")) return;
    const mirrors = document.querySelectorAll("[data-rune-a11y]");
    const mirror = mirrors[0];
    const form = mirror?.previousElementSibling;
    if (mirrors.length !== 1 || !(form instanceof HTMLFormElement) || form.elements.length !== 2 || !visible(mirror)) return;
    const [user, password] = form.elements;
    const boxes = [];
    for (const box of mirror.querySelectorAll('[role="textbox"][aria-label]')) {
      if (!box.ariaLabel || !visible(box)) continue;
      const { x, y, width, height } = box.getBoundingClientRect();
      // The mirror covers only the text line. Include the surrounding padding.
      boxes.push({ label: box.ariaLabel, rect: new DOMRect(x - 14, y - 14, width + 28, height + 28) });
    }
    // On a repeat click or a quick Shift+Tab, the mirror can still be missing a row.
    if (boxes.length === 1 && runeAnchor?.input === document.activeElement && runeAnchor.canvas === canvas &&
        runeAnchor.mirror === mirror && runeAnchor.form === form && runeAnchor.user === user && runeAnchor.password === password) {
      for (const box of runeAnchor.boxes) {
        if (!boxes.some(b => b.label === box.label)) boxes.push(box);
      }
    }
    if (boxes.length !== 2 || boxes[0].label === boxes[1].label) return;
    const candidates = tab ? boxes : boxes.filter(box => hits(box.rect, event));
    if (!tab && candidates.length !== 1) return;
    runeGesture = { canvas, mirror, form, user, password, boxes, tab, candidates };
  }

  function runeInputs(input, rune) {
    const { canvas, mirror, form, user, password, label, rect } = rune;
    if (input !== document.activeElement || input.ariaLabel !== label || input.hasAttribute("aria-hidden") ||
        form.nextElementSibling !== mirror || !visible(mirror) || !mirror.hasAttribute("data-rune-a11y") ||
        !canvas.hasAttribute("data-rune-canvas") ||
        document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) !== canvas) return null;
    // In software rendering mode the event canvas sits over a separate drawing canvas.
    const underlay = canvas.previousElementSibling;
    if (!visible(canvas) && !(underlay?.matches("canvas[data-rune-cpu]") && visible(underlay))) return null;
    const inputs = Array.from(form.elements);
    if (inputs.length !== 2 || inputs[0] !== user || inputs[1] !== password || !inputs.includes(input) ||
        !inputs.every(el => el instanceof HTMLInputElement && el.parentElement === form && el.tabIndex === -1 &&
          !el.closest("[inert]") && !el.matches(":disabled, [readonly]") &&
          el.checkVisibility({ visibilityProperty: true }) && getComputedStyle(el).opacity === "0")) return null;
    if (!/^(text|email)$/.test(user.type) || !/^(username|email)$/.test(user.autocomplete) ||
        password.type !== "password" || password.autocomplete !== "current-password" ||
        kind(user) !== "username" || kind(password) !== "login" ||
        (input === user ? password : user).ariaHidden !== "true") return null;
    return inputs;
  }

  function fields(anchor) {
    if (anchor && (!(anchor instanceof HTMLInputElement) || (!kind(anchor) && anchor.maxLength !== 1))) return null;
    const rune = anchor === runeAnchor?.input ? runeAnchor : null;
    const inputs = rune ? runeInputs(anchor, rune) : Array.from(document.querySelectorAll("input")).filter(visible);
    if (!inputs) return null;
    const relevant = inputs.filter(kind);
    const first = anchor || relevant[0];
    if (!first || !inputs.includes(first)) return null;
    const form = first.form;
    if (!anchor && relevant.some((input) => input.form !== form)) return null;
    if (form) {
      const destinations = [form.getAttribute("action"), ...Array.from(form.elements)
        .filter((el) => el.hasAttribute("formaction")).map((el) => el.getAttribute("formaction"))];
      if (destinations.some((url) => url && URL.parse(url, document.baseURI)?.origin !== pageOrigin)) return null;
    }
    const group = inputs.filter((input) => input.form === form);
    if (group.some((input) => kind(input) === "new")) return null;
    const codes = group.filter((input) => kind(input) === "otp");
    if (kind(first) === "otp" || first.maxLength === 1) {
      if (!codes.length) return null;
      const boxes = first.maxLength === 1 ? group.filter((el) => el.maxLength === 1 &&
        el.parentElement === first.parentElement && /^(text|tel|number)$/.test(el.type)) : codes;
      if (first.maxLength === 1 && (boxes.length < 4 || boxes.length > 8)) return null;
      if (!boxes.includes(first) || codes.some((box) => !boxes.includes(box))) return null;
      if (first.maxLength !== 1 && boxes.length !== 1) return null;
      return { kind: "otp", boxes };
    }
    const users = group.filter((input) => kind(input) === "username");
    const passwords = group.filter((input) => kind(input) === "login");
    if (users.length > 1 || passwords.length > 1) return null;
    const user = users[0];
    const password = passwords[0];
    if (!password && !user) return null;
    return { kind: password ? "login" : "username", user, password, boxes: [], rune };
  }

  async function fill(anchor, id, portalUrl, inlineTarget) {
    const target = inlineTarget || fields(anchor);
    if (!target || (inlineTarget?.rune && fields(anchor)?.rune !== target.rune)) return false;
    const request = ++sequence;
    const result = await chrome.runtime.sendMessage({ type: "fill_choice", id, portalUrl, kind: target.kind });
    if (!result || request !== sequence || document.hidden || location.origin !== pageOrigin) return false;
    if (inlineTarget && (!document.hasFocus() || document.activeElement !== anchor)) return false;
    const now = fields(anchor);
    if (!now || now.rune !== target.rune || now.kind !== target.kind ||
        now.password !== target.password || now.user !== target.user ||
        now.boxes.length !== target.boxes.length || now.boxes.some((box, i) => box !== target.boxes[i])) return false;
    const writes = [];
    if (now.kind === "otp") {
      if (!/^\d{4,10}$/.test(result.code) || (now.boxes.length > 1 && now.boxes.length !== result.code.length)) return false;
      now.boxes.forEach((box, i) => writes.push([box, now.boxes.length === 1 ? result.code : result.code[i]]));
    } else {
      if (now.password && !result.password) return false;
      if (now.user && result.username) writes.push([now.user, result.username]);
      if (now.password) writes.push([now.password, result.password]);
    }
    if (!writes.length) return false;
    // Editing the focused Rune field clears its peer. Notify the peer first.
    if (now.rune && anchor === now.user) writes.reverse();
    // Set all values before input handlers can rerender or repurpose a field.
    for (const [input, value] of writes) input.value = value;
    for (const [input] of writes) {
      input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    }
    return true;
  }

  function closeDropdown() {
    sequence++;
    dropdownHost?.remove();
    dropdownHost = null;
    dropdownShadow = null;
    activeCandidates = [];
    activeInput = null;
    highlightedIndex = -1;
    keyboardSelection = false;
  }

  function selectCandidate(candidate) {
    const anchor = activeInput;
    const button = dropdownShadow?.querySelectorAll(".item")[activeCandidates.indexOf(candidate)];
    const shown = button && dropdownHost.matches(":popover-open") && visible(button);
    closeDropdown();
    if (!anchor || !shown) return;
    if (candidate.request) {
      if (document.activeElement === anchor && fields(anchor)?.user === anchor) {
        candidate.request.choose(candidate);
      }
      return;
    }
    void fill(anchor, candidate.id, candidate.portalUrl, candidate.target).catch(() => {});
  }

  const ICON_URL = chrome.runtime.getURL("icons/icon-48.png");
  const THEME_CSS = `
    :host {
      all: initial;
      --np-font: "Inter Variable", "Inter", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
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

    if (kind === "key") {
      add("path", { d: "M7 17h3v-3h3l1-1a6 6 0 1 0-4-4l-8 8v5h5zM17 7h.2" });
    } else if (kind === "lock") {
      add("rect", { width: "18", height: "11", x: "3", y: "11", rx: "2", ry: "2" });
      add("path", { d: "M7 11V7a5 5 0 0 1 10 0v4" });
    } else if (kind === "clock") {
      add("circle", { cx: "12", cy: "12", r: "10" });
      add("path", { d: "M12 6v6l4 2" });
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

  function positionDropdown() {
    if (!dropdownHost || !activeInput || !activeInput.isConnected) {
      closeDropdown();
      return;
    }
    const rect = runeAnchor?.rect ?? activeInput.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) {
      closeDropdown();
      return;
    }
    const width = Math.min(Math.max(264, rect.width), 352, window.innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    dropdownHost.style.setProperty("width", `${Math.round(width)}px`, "important");
    const below = window.innerHeight - rect.bottom - 14;
    const above = rect.top - 14;
    const menu = dropdownShadow.querySelector(".menu");
    menu.style.maxHeight = "";
    const openAbove = menu.offsetHeight > below && above > below;
    menu.style.maxHeight = `${Math.max(0, openAbove ? above : below)}px`;
    const top = openAbove ? rect.top - menu.offsetHeight - 6 : rect.bottom + 6;
    dropdownHost.style.setProperty("left", `${Math.round(left)}px`, "important");
    dropdownHost.style.setProperty("top", `${Math.round(top)}px`, "important");
  }

  function renderDropdown(candidates, activeFieldKind) {
    activeCandidates = candidates;
    highlightedIndex = -1;

    dropdownHost = document.createElement("div");
    dropdownHost.setAttribute("data-nakopass-dropdown", "");
    dropdownHost.popover = "manual";
    dropdownHost.style.cssText = "all:initial;position:fixed!important;inset:auto!important;color-scheme:light dark;";
    dropdownShadow = dropdownHost.attachShadow({ mode: "closed" });
    document.documentElement.append(dropdownHost);
    const style = document.createElement("style");
    style.textContent = `
      ${THEME_CSS}
      .menu {
        font: 13px/1.3 var(--np-font);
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
      .hint { font-size: 12px; color: var(--np-muted); }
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
      glyph.append(makeIcon(item.request ? "key" : iconKind, 16));
      btn.append(glyph);

      const meta = document.createElement("div");
      meta.className = "meta";
      const label = document.createElement("div");
      label.className = "label";
      label.textContent = item.label || item.username || "Saved login";
      meta.append(label);
      const detail = item.request ? item.detail : [item.label && item.username, item.has_totp && "OTP"].filter(Boolean).join(" · ");
      if (detail) {
        const sub = document.createElement("div");
        sub.className = "sub";
        sub.textContent = detail;
        meta.append(sub);
      }
      btn.append(meta);
      btn.addEventListener("mousemove", (ev) => {
        if (ev.isTrusted && idx !== highlightedIndex) updateHighlight(idx);
      });
      btn.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        if (ev.isTrusted && ev.button === 0 && activeCandidates.includes(item)) selectCandidate(item);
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
    hint.textContent = candidates[0].request ? "↑ ↓  select     ↵  use" : "↑ ↓  select     ↵  fill";
    foot.append(brand, hint);

    menu.append(list, foot);
    dropdownShadow.append(style, menu);
    dropdownHost.showPopover();
    positionDropdown();
  }

  // Offers to save a login after it is submitted. The password goes only to the extension, which asks its Portal
  // what is already saved and sends back an offer without it.
  const typedPasswords = new WeakSet();
  let typedUser = "";
  let submitted = null;
  let offerHost = null;
  let offerId = null;
  let offerTimer = null;

  function submittedLogin(anchor) {
    const form = anchor.form ?? anchor.closest("form");
    const inputs = Array.from(form ? form.elements : document.querySelectorAll("input"))
      .filter((el) => el instanceof HTMLInputElement && (form || !el.form));
    // A shown password is a text field, so remember which ones hold one.
    const passwords = inputs.filter((el) => (el.type === "password" || typedPasswords.has(el)) && el.value && visible(el) &&
      kind(el) !== "otp" && !/\b(cc-csc|cvc|cvv|csc)\b/i.test(`${el.autocomplete} ${el.id} ${el.name}`));
    const users = inputs.filter((el) => !passwords.includes(el) && el.value && kind(el) === "username");
    if (!passwords.length) {
      if (users.length === 1) typedUser = users[0].value;
      return null;
    }
    const marked = passwords.filter((el) => kind(el) === "new");
    const [password, ...repeats] = marked.length ? marked : passwords.length === 3 ? passwords.slice(1) : passwords;
    if (repeats.some((el) => el.value !== password.value)) return null;
    const before = inputs.slice(0, inputs.indexOf(password))
      .filter((el) => /^(text|email|tel)$/.test(el.type) && !passwords.includes(el) && el.value && visible(el));
    return {
      input: password, password: password.value, username: users[0]?.value || before.at(-1)?.value || typedUser,
      isNew: marked.length > 0 || passwords.length > 1,
    };
  }

  function noticeSubmit(anchor) {
    if (!navigator.userActivation.isActive || !chrome.runtime?.id) return;
    const login = submittedLogin(anchor);
    // A click and the submit it causes are one sign-in.
    if (!login || (submitted?.password === login.password && submitted.username === login.username &&
        submitted.input === login.input && Date.now() - submitted.at < 1000)) return;
    closeOffer();
    const { password, username, isNew } = login;
    submitted = { ...login, id: crypto.randomUUID(), at: Date.now() };
    void chrome.runtime.sendMessage({ type: "submitted_login", id: submitted.id, username, password, isNew }).catch(() => {});
  }

  function closeOffer() {
    clearTimeout(offerTimer);
    offerHost?.remove();
    offerHost = null;
    offerId = null;
  }

  function answerOffer(id, save) {
    return chrome.runtime.sendMessage({ type: "answer_offer", id, save });
  }

  // A form that is still there usually means the site refused the login.
  function considerOffer(offer) {
    if (offerId === offer.id && offerHost) return;
    if (offer.expires <= Date.now()) return closeOffer();
    if (submitted) {
      if (submitted.id !== offer.id) return;
      const { input, password } = submitted;
      const gone = !input.isConnected || !input.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      if (!gone && !(offer.isNew && input.value !== password)) {
        clearTimeout(offerTimer);
        offerTimer = setTimeout(considerOffer, 400, offer);
        return;
      }
    } else if (!offer.isNew && Array.from(document.querySelectorAll("input")).some((el) => kind(el) === "login" && visible(el))) {
      void answerOffer(offer.id, false).catch(() => {});
      return;
    }
    renderOffer(offer);
  }

  function renderOffer(offer) {
    closeOffer();
    offerId = offer.id;
    offerHost = document.createElement("div");
    offerHost.setAttribute("data-nakopass-offer", "");
    offerHost.popover = "manual";
    offerHost.style.cssText = "all:initial;position:fixed!important;inset:16px 16px auto auto!important;width:min(320px,calc(100vw - 32px))!important;color-scheme:light dark;";
    const shadow = offerHost.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      ${THEME_CSS}
      .card {
        font: 13px/1.3 var(--np-font); box-sizing: border-box; padding: 14px; display: flex; flex-direction: column; gap: 12px;
        background: var(--np-popover); color: var(--np-fg); border: 1px solid var(--np-border-strong);
        border-radius: 20px; box-shadow: var(--np-shadow);
      }
      .brand { display: flex; align-items: center; gap: 7px; font-size: 12px; }
      .title { font-size: 14px; font-weight: 600; letter-spacing: -0.01em; }
      .who { margin-top: 3px; color: var(--np-muted); overflow-wrap: anywhere; }
      .error { color: light-dark(#dc2626, #f87171); }
      .error:empty { display: none; }
      .actions { display: flex; justify-content: flex-end; gap: 8px; }
      button {
        height: 32px; padding: 0 14px; border: 0; border-radius: 16px; font: 500 13px var(--np-font);
        background: transparent; color: var(--np-fg); cursor: pointer;
      }
      button:hover { background: var(--np-hover); }
      .save { background: var(--np-pink); color: #fff; }
      .save:hover { background: #c8236b; }
      button:disabled { opacity: 0.6; cursor: default; }
    `;
    const add = (parent, tag, name, text = "") => {
      const el = document.createElement(tag);
      el.className = name;
      el.textContent = text;
      parent.append(el);
      return el;
    };
    const card = document.createElement("div");
    card.className = "card";
    card.setAttribute("role", "dialog");
    const title = offer.update ? "Update this password?" : "Save this login?";
    card.setAttribute("aria-label", title);
    add(card, "div", "brand").append(makeLogoImg(18, 5), wordmark());
    const words = add(card, "div", "words");
    add(words, "div", "title", title);
    add(words, "div", "who", [offer.username, offer.host].filter(Boolean).join(" · "));
    const error = add(card, "div", "error");
    error.setAttribute("role", "alert");
    const actions = add(card, "div", "actions");
    const later = add(actions, "button", "later", "Not now");
    const save = add(actions, "button", "save", offer.update ? "Update" : "Save");
    later.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      closeOffer();
      void answerOffer(offer.id, false).catch(() => {});
    });
    save.addEventListener("click", async (event) => {
      if (!event.isTrusted) return;
      save.disabled = later.disabled = true;
      error.textContent = "";
      const result = await answerOffer(offer.id, true).catch(() => null);
      if (offerId !== offer.id) return;
      if (result?.ok) return closeOffer();
      error.textContent = result?.error || "Could not save this login.";
      save.disabled = later.disabled = false;
    });
    shadow.append(style, card);
    document.documentElement.append(offerHost);
    offerHost.showPopover();
    offerTimer = setTimeout(closeOffer, offer.expires - Date.now());
  }

  function updateHighlight(nextIdx, keyboard = false) {
    if (!dropdownShadow || !activeCandidates.length) return;
    keyboardSelection = keyboard;
    highlightedIndex = (nextIdx + activeCandidates.length) % activeCandidates.length;
    const buttons = dropdownShadow.querySelectorAll(".item");
    buttons.forEach((btn, idx) => {
      btn.setAttribute("aria-selected", String(idx === highlightedIndex));
    });
    if (keyboard) buttons[highlightedIndex].scrollIntoView({ block: "nearest", container: "nearest" });
  }

  async function suggest(input) {
    closeDropdown();
    const target = fields(input);
    if (!target || document.hidden || !document.hasFocus() || !navigator.userActivation.isActive) return;
    const request = sequence;
    const username = input === target.user && !target.rune;
    const conditional = username && inline?.request;
    if (username) activeInput = input;
    const choices = await chrome.runtime.sendMessage({ type: "fill_choices", publicKey: conditional?.publicKey });
    if (!choices || request !== sequence || document.activeElement !== input) return;
    if (target.rune ? fields(input)?.rune !== target.rune : !visible(input)) return;
    const byAccount = Map.groupBy(choices.passkeys, key => key.label);
    const passkeys = choices.passkeys.map(key => {
      const group = byAccount.get(key.label);
      const detail = group.length === 1 ? "Passkey" : `Passkey ${group.indexOf(key) + 1} · ${new Date(key.saved).toLocaleString()}`;
      return { ...key, detail, request: conditional, portalUrl: choices.portalUrl };
    });
    const logins = choices.logins.filter((item) => {
      if (target.kind === "otp") return item.has_totp;
      return target.kind === "login" ? item.has_password : item.username;
    }).map((item) => ({ ...item, portalUrl: choices.portalUrl, target }));
    const candidates = [...passkeys, ...logins];
    if (candidates.length) {
      activeInput = input;
      renderDropdown(candidates, target.kind);
    }
  }

  // A request may arrive or end while a trusted click's suggestions are open.
  if (inline) inline.changed = () => {
    if (activeInput && !runeAnchor && kind(activeInput) === "username") void suggest(activeInput).catch(closeDropdown);
  };

  // A page can focus a field on load. Wait for a real click or keyboard navigation.
  function suggestAfterGesture(event) {
    if (!event.isTrusted) return;
    const input = document.activeElement;
    const gesture = runeGesture;
    runeGesture = null;
    if (!(input instanceof HTMLInputElement)) return;
    if (gesture && gesture.tab === (event.key === "Tab") && input.form === gesture.form) {
      const box = gesture.candidates.find(box => box.label === input.ariaLabel);
      if (!box || event.target !== (gesture.tab ? input : gesture.canvas)) return;
      if (!gesture.tab && !hits(box.rect, event)) return;
      runeAnchor = { ...gesture, input, ...box };
    } else if (event.target !== input) return;
    void suggest(input).catch(closeDropdown);
  }
  document.addEventListener("click", suggestAfterGesture, true);
  document.addEventListener("keyup", (event) => {
    if (event.key === "Tab") suggestAfterGesture(event);
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.isTrusted && event.key === "Tab") captureRuneGesture(event);
    if (!dropdownHost || !event.isTrusted || event.target !== activeInput) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const down = event.key === "ArrowDown";
      updateHighlight(highlightedIndex < 0 ? (down ? 0 : -1) : highlightedIndex + (down ? 1 : -1), true);
    } else if (event.key === "Enter" && keyboardSelection && highlightedIndex >= 0) {
      selectCandidate(activeCandidates[highlightedIndex]);
    } else if (event.key === "Escape") {
      closeDropdown();
    } else return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  document.addEventListener("pointerdown", (event) => {
    if (event.isTrusted && event.button === 0) captureRuneGesture(event);
    if (event.target !== activeInput && event.target !== dropdownHost) closeDropdown();
  }, true);
  document.addEventListener("focusout", () => {
    // Opening the extension popup blurs the page but keeps the field active.
    if (document.activeElement !== runeAnchor?.input) runeAnchor = null;
    closeDropdown();
  }, true);
  document.addEventListener("input", (event) => {
    if (event.target instanceof HTMLInputElement && event.target.type === "password") typedPasswords.add(event.target);
    closeDropdown();
  }, true);

  document.addEventListener("submit", (event) => {
    const field = event.isTrusted && Array.from(event.target.elements).find((el) => el instanceof HTMLInputElement);
    if (field) noticeSubmit(field);
  }, true);
  // Many sites sign in without ever submitting a form.
  document.addEventListener("click", (event) => {
    const button = event.isTrusted && event.target instanceof Element &&
      event.target.closest("button, input[type=submit], input[type=button], [role=button]");
    if (!button) return;
    const words = `${button.textContent} ${button.value || ""} ${button.ariaLabel || ""}`;
    if ((button.form && button.type === "submit") ||
        /\b(sign[- ]?(in|up)|log[- ]?(in|on)|register|join|create|continue|next|submit|(change|update|save|reset)( your)? password)\b/i.test(words)) noticeSubmit(button);
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.isTrusted && event.key === "Enter" && event.target instanceof HTMLInputElement &&
        (kind(event.target) || typedPasswords.has(event.target))) noticeSubmit(event.target);
  }, true);
  window.addEventListener("blur", closeDropdown);

  function resetPosition() {
    runeGesture = null;
    runeAnchor = null;
    closeDropdown();
  }
  window.addEventListener("pagehide", resetPosition);
  window.addEventListener("resize", resetPosition);
  window.addEventListener("scroll", (event) => {
    if (runeAnchor || runeGesture) {
      if (!(event.target instanceof HTMLInputElement)) resetPosition();
    } else if (dropdownHost) positionDropdown();
  }, true);

  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg.type === "offer_login" && !sender.tab) {
      considerOffer(msg);
      return false;
    }
    if (sender.url !== chrome.runtime.getURL("popup.html")) return false;
    if (msg.type === "fill_document") {
      respond({ documentKey, origin: pageOrigin });
      return false;
    }
    if (msg.type !== "popup_fill" || msg.origin !== pageOrigin || msg.documentKey !== documentKey) return false;
    const focused = document.activeElement;
    const anchor = focused instanceof HTMLInputElement ? focused : null;
    closeDropdown();
    fill(anchor, msg.id, msg.portalUrl, null).then(respond, () => respond(false));
    return true;
  });
})();
