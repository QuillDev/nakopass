/** ISOLATED world: request a passkey prompt or relay a selected sign-in. */
(() => {
  const LOADED = Symbol.for("nako.pk.bridge.loaded");
  const INIT = Symbol.for("nako.pk.bridge.init");
  if (globalThis[LOADED]) return;
  globalThis[LOADED] = true;

  // Only a short, fixed explanation lives in this document. Never display site-provided text.
  const reasons = new Map([
    ["activation", "The page was inactive or the click expired."],
    ["policy", "The page blocks passkeys."],
    ["external", "The site requested an external authenticator."],
    ["attestation", "The site requested device attestation."],
    ["appid", "The site asked Chrome to check older security keys."],
    ["extensions", "The site requested an unsupported passkey extension."],
    ["exclusions", "The site's list of existing keys is unsupported."],
    ["request", "The site or account didn't match a supported request."],
    ["portal", "Check your Portal connection and active tab."],
    ["verification", "Portal verification was unavailable."],
    ["popup", "Chrome couldn't open the nakopass popup."],
  ]);
  let handoff;
  window.addEventListener("nakopass:handoff", ({ detail }) => {
    handoff = reasons.get(detail);
  });

  // The site can request a prompt, but only the extension popup can approve one.
  let pending;
  function readRequest(event) {
    try {
      const request = JSON.parse(event.detail);
      if (typeof request?.id === "string" && request.publicKey) return request;
    } catch {
      return null;
    }
  }
  function reply(id, result) {
    window.dispatchEvent(new CustomEvent(`nakopass:result:${id}`, { detail: JSON.stringify(result) }));
  }

  // Shared only with autofill.js in the isolated world. Neither the choices nor
  // the selected digest travel through a page event.
  const inline = { request: null };
  globalThis[Symbol.for("nako.pk.inline")] = inline;
  window.addEventListener("nakopass:conditional", (event) => {
    if (inline.request || !chrome.runtime?.id) return;
    const request = readRequest(event);
    if (!request) return;
    const { id, publicKey } = request;
    inline.request = {
      id, publicKey,
      choose({ digest, name, portalUrl }) {
        if (this !== inline.request || pending || !navigator.userActivation.isActive || document.hidden ||
            !document.hasFocus() || document.featurePolicy?.allowsFeature("publickey-credentials-get") === false) return;
        forward({ id, publicKey, signIn: true, selection: { digest, name, portalUrl } }, result => {
          if (result.publicResponse) reply(id, result);
        });
      },
    };
    inline.changed?.();
  });

  window.addEventListener("nakopass:create", (event) => {
    if (!chrome.runtime?.id || !event.cancelable || !navigator.userActivation.isActive ||
        document.hidden || !document.hasFocus()) return;
    const request = readRequest(event);
    if (!request ||
        document.featurePolicy?.allowsFeature(request.signIn ? "publickey-credentials-get" : "publickey-credentials-create") === false) return;
    event.preventDefault();
    if (pending) return reply(request.id, {});
    forward({ id: request.id, publicKey: request.publicKey, signIn: request.signIn === true }, result => reply(request.id, result));
  });
  function forward(request, reply) {
    handoff = null;
    const port = chrome.runtime.connect({ name: "registration" });
    pending = { id: request.id, port };
    port.onMessage.addListener((result) => {
      if (result.native) handoff = reasons.get(result.reason);
      pending = null;
      port.disconnect();
      reply(result.native ? { native: true } : result);
    });
    port.onDisconnect.addListener(() => {
      pending = null;
      reply({});
    });
    port.postMessage(request);
  }
  function cancelPrompt() {
    pending?.port.disconnect();
    pending = null;
  }
  window.addEventListener("nakopass:abort", (event) => {
    if (pending?.id === event.detail) cancelPrompt();
    if (inline.request && inline.request.id === event.detail) {
      inline.request = null;
      inline.changed?.();
    }
  });
  window.addEventListener("pagehide", cancelPrompt);

  let activeChannel = null;
  let onReq = null;

  function teardown() {
    if (activeChannel && onReq) {
      window.removeEventListener(`${activeChannel}:req`, onReq);
    }
    const prev = activeChannel;
    activeChannel = null;
    onReq = null;
    if (prev) {
      window.dispatchEvent(new CustomEvent(`${prev}:disarm`));
    }
  }

  window.addEventListener("pagehide", teardown);
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === "passkey_status" && sender.url === chrome.runtime.getURL("popup.html")) {
      sendResponse({ handoff });
    }
    if (msg?.type === "nako_check_arm") sendResponse(activeChannel === msg.channel);
    if (msg && msg.type === "nako_disarm") teardown();
  });

  globalThis[INIT] = (channel) => {
    teardown();
    activeChannel = channel;
    onReq = (event) => {
      let payload;
      try {
        payload = JSON.parse(event.detail);
      } catch {
        return;
      }
      if (payload.action === "native") {
        teardown();
        void chrome.runtime.sendMessage({ type: "webauthn_native", channel });
        return;
      }
      const reqId = payload.reqId;
      if (payload.action !== "get") return;
      // Consume the one-shot listener before the worker starts asynchronous vault work.
      window.removeEventListener(`${channel}:req`, onReq);
      if (payload.publicKey?.userVerification === "required") {
        const reply = (result) => {
          window.dispatchEvent(new CustomEvent(`${channel}:res`, { detail: JSON.stringify({ reqId, ...result }) }));
          if (activeChannel === channel) teardown();
        };
        if (pending) return reply({});
        forward({ id: reqId, publicKey: payload.publicKey, channel }, reply);
        return;
      }
      chrome.runtime.sendMessage(
        {
          type: "webauthn_get",
          channel,
          publicKey: payload.publicKey,
          crossOrigin: Boolean(payload.crossOrigin),
        },
        (reply) => {
          const err = chrome.runtime.lastError;
          const result = err
            ? { reqId, ok: false, error: err.message || "Extension unavailable" }
            : { reqId, ...(reply || { ok: false, error: "No response from nakopass" }) };
          window.dispatchEvent(new CustomEvent(`${channel}:res`, { detail: JSON.stringify(result) }));
          if (activeChannel === channel) teardown();
        },
      );
    };
    window.addEventListener(`${channel}:req`, onReq);
  };
})();
