/** ISOLATED world: request a registration prompt or relay a selected sign-in. */
(() => {
  const LOADED = Symbol.for("nako.pk.bridge.loaded");
  const INIT = Symbol.for("nako.pk.bridge.init");
  if (globalThis[LOADED]) return;
  globalThis[LOADED] = true;

  // The site can request a prompt, but only the extension popup can approve one.
  let pending;
  window.addEventListener("nakopass:create", (event) => {
    if (!chrome.runtime?.id || !event.cancelable || !navigator.userActivation.isActive ||
        document.hidden || !document.hasFocus()) return;
    let request;
    try {
      request = JSON.parse(event.detail);
    } catch {
      return;
    }
    if (typeof request?.id !== "string" || !request.publicKey ||
        document.featurePolicy?.allowsFeature("publickey-credentials-create") === false) return;
    event.preventDefault();
    function reply(result) {
      window.dispatchEvent(new CustomEvent(`nakopass:result:${request.id}`, { detail: JSON.stringify(result) }));
    }
    if (pending) return reply({});
    forward({ id: request.id, publicKey: request.publicKey }, reply);
  });
  function forward(request, reply) {
    const port = chrome.runtime.connect({ name: "registration" });
    pending = { id: request.id, port };
    port.onMessage.addListener((result) => {
      pending = null;
      port.disconnect();
      reply(result);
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
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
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
