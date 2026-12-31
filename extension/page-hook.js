/** MAIN world: offer passkeys on active top-level requests. */
(() => {
  const LOADED = Symbol.for("nako.pk.hook.loaded");
  const INIT = Symbol.for("nako.pk.hook.init");
  if (globalThis[LOADED]) return;
  globalThis[LOADED] = true;

  let restoreHandler = null;
  let activeChannel = null;
  let onRes = null;
  let onDisarm = null;
  let nextReqId = 1;
  const pending = new Map();

  function bufToB64Url(source) {
    if (!source) return "";
    let bytes;
    if (source instanceof ArrayBuffer) {
      bytes = new Uint8Array(source);
    } else if (ArrayBuffer.isView(source)) {
      bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    } else {
      return "";
    }
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function b64UrlToBuf(text) {
    const padded = String(text || "").replace(/-/g, "+").replace(/_/g, "/");
    const mod = padded.length % 4;
    const bin = atob(mod ? padded + "=".repeat(4 - mod) : padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function buildAttestationCredential(pub, checkedAppId) {
    const rawIdBuf = b64UrlToBuf(pub.rawId);
    const clientDataBuf = b64UrlToBuf(pub.clientDataJSON);
    const attestationBuf = b64UrlToBuf(pub.attestationObject);
    const authDataBuf = b64UrlToBuf(pub.authenticatorData);
    const spkiBuf = b64UrlToBuf(pub.publicKey);
    const transports = Array.isArray(pub.transports) ? pub.transports.slice() : ["internal"];
    // nakopass only stores RP-scoped WebAuthn keys, not U2F handles. The worker
    // checks every excluded ID against this vault before returning a credential.
    const extResults = { ...pub.clientExtensionResults };
    if (checkedAppId) extResults.appidExclude = true;

    const response = Object.create(AuthenticatorAttestationResponse.prototype);
    Object.defineProperties(response, {
      clientDataJSON: { value: clientDataBuf, enumerable: true, configurable: true },
      attestationObject: { value: attestationBuf, enumerable: true, configurable: true },
      getTransports: { value: () => transports.slice(), enumerable: true, configurable: true, writable: true },
      getAuthenticatorData: { value: () => authDataBuf.slice(0), enumerable: true, configurable: true, writable: true },
      getPublicKey: { value: () => spkiBuf.slice(0), enumerable: true, configurable: true, writable: true },
      getPublicKeyAlgorithm: { value: () => pub.publicKeyAlgorithm ?? -7, enumerable: true, configurable: true, writable: true },
    });

    const jsonValue = {
      id: pub.id,
      rawId: pub.rawId,
      type: "public-key",
      authenticatorAttachment: pub.authenticatorAttachment,
      response: {
        clientDataJSON: pub.clientDataJSON,
        attestationObject: pub.attestationObject,
        transports,
        publicKeyAlgorithm: pub.publicKeyAlgorithm ?? -7,
        publicKey: pub.publicKey,
        authenticatorData: pub.authenticatorData,
      },
      clientExtensionResults: extResults,
    };

    const cred = Object.create(PublicKeyCredential.prototype);
    Object.defineProperties(cred, {
      id: { value: pub.id, enumerable: true, configurable: true },
      rawId: { value: rawIdBuf, enumerable: true, configurable: true },
      type: { value: "public-key", enumerable: true, configurable: true },
      authenticatorAttachment: { value: pub.authenticatorAttachment, enumerable: true, configurable: true },
      response: { value: response, enumerable: true, configurable: true },
      getClientExtensionResults: { value: () => JSON.parse(JSON.stringify(extResults)), enumerable: true, configurable: true, writable: true },
      toJSON: { value: () => JSON.parse(JSON.stringify(jsonValue)), enumerable: true, configurable: true, writable: true },
    });
    return cred;
  }

  function buildAssertionCredential(pub, requestedAppId) {
    // A selected vault passkey always signs for the RP ID, never the legacy AppID.
    const extResults = requestedAppId ? { appid: false } : {};
    const rawIdBuf = b64UrlToBuf(pub.rawId);
    const clientDataBuf = b64UrlToBuf(pub.clientDataJSON);
    const authDataBuf = b64UrlToBuf(pub.authenticatorData);
    const signatureBuf = b64UrlToBuf(pub.signature);
    const userHandleBuf = pub.userHandle ? b64UrlToBuf(pub.userHandle) : null;

    const response = Object.create(AuthenticatorAssertionResponse.prototype);
    Object.defineProperties(response, {
      clientDataJSON: { value: clientDataBuf, enumerable: true, configurable: true },
      authenticatorData: { value: authDataBuf, enumerable: true, configurable: true },
      signature: { value: signatureBuf, enumerable: true, configurable: true },
      userHandle: { value: userHandleBuf, enumerable: true, configurable: true },
    });

    const jsonResponse = {
      clientDataJSON: pub.clientDataJSON,
      authenticatorData: pub.authenticatorData,
      signature: pub.signature,
      ...(pub.userHandle ? { userHandle: pub.userHandle } : {}),
    };
    const jsonValue = {
      id: pub.id,
      rawId: pub.rawId,
      type: "public-key",
      authenticatorAttachment: pub.authenticatorAttachment || "platform",
      response: jsonResponse,
      clientExtensionResults: extResults,
    };

    const cred = Object.create(PublicKeyCredential.prototype);
    Object.defineProperties(cred, {
      id: { value: pub.id, enumerable: true, configurable: true },
      rawId: { value: rawIdBuf, enumerable: true, configurable: true },
      type: { value: "public-key", enumerable: true, configurable: true },
      authenticatorAttachment: { value: pub.authenticatorAttachment || "platform", enumerable: true, configurable: true },
      response: { value: response, enumerable: true, configurable: true },
      getClientExtensionResults: { value: () => ({ ...extResults }), enumerable: true, configurable: true, writable: true },
      toJSON: { value: () => JSON.parse(JSON.stringify(jsonValue)), enumerable: true, configurable: true, writable: true },
    });
    return cred;
  }

  function disarmLocal() {
    restoreHandler?.();
    restoreHandler = null;
    if (activeChannel) {
      if (onRes) window.removeEventListener(`${activeChannel}:res`, onRes);
      if (onDisarm) window.removeEventListener(`${activeChannel}:disarm`, onDisarm);
    }
    activeChannel = null;
    onRes = null;
    onDisarm = null;
  }

  function serializeCreatePublicKey(pk) {
    return {
      challenge: bufToB64Url(pk.challenge),
      rp: pk.rp ? { id: pk.rp.id, name: pk.rp.name } : {},
      user: pk.user
        ? {
            id: bufToB64Url(pk.user.id),
            name: pk.user.name,
            displayName: pk.user.displayName,
          }
        : {},
      pubKeyCredParams: Array.isArray(pk.pubKeyCredParams)
        ? pk.pubKeyCredParams.map((p) => ({ type: p.type, alg: p.alg }))
        : [],
      authenticatorSelection: pk.authenticatorSelection
        ? {
            authenticatorAttachment: pk.authenticatorSelection.authenticatorAttachment,
            residentKey: pk.authenticatorSelection.residentKey,
            requireResidentKey: pk.authenticatorSelection.requireResidentKey,
            userVerification: pk.authenticatorSelection.userVerification,
          }
        : {},
      excludeCredentials: (pk.excludeCredentials || []).map(c => bufToB64Url(c.id)),
      extensions: pk.extensions ? { credProps: Boolean(pk.extensions.credProps) } : {},
    };
  }

  // Chrome recognizes this exact legacy AppID for Google. Never fetch it or use it as the RP ID.
  function allowedAppId(value, googleRequest) {
    if (googleRequest && value === "https://www.gstatic.com/securitykey/origins.json") return true;
    if (typeof value !== "string") return false;
    const url = URL.parse(value);
    return url?.protocol === "https:" && !url.username && !url.password && url.origin === location.origin;
  }

  // Chrome's JSON parsers add false defaults even for an empty extensions object.
  function extensionReason(extensions, creating, googleRequest = false) {
    const legacy = creating ? "appidExclude" : "appid";
    if (extensions?.[legacy] !== undefined && !allowedAppId(extensions[legacy], googleRequest)) return "appid";
    for (const [key, value] of Object.entries(extensions || {})) {
      if (key === legacy) continue;
      if (googleRequest && key === "googleLegacyAppidSupport" && value === false) continue;
      if (key === "credProps" && (creating || value === false)) continue;
      if (key === "enforceCredentialProtectionPolicy" && value === false) continue;
      return "extensions";
    }
  }

  function signInReason(pk, conditional = false) {
    if (document.featurePolicy?.allowsFeature("publickey-credentials-get") === false) return "policy";
    if (pk.rpId && !`.${location.hostname}`.endsWith(`.${pk.rpId}`)) return "request";
    if (pk.allowCredentials && (!Array.isArray(pk.allowCredentials) || pk.allowCredentials.length > 128 ||
        pk.allowCredentials.some(c => c.type !== "public-key" || !c.id?.byteLength || c.id.byteLength > 1024))) return "request";
    const googleSignIn = conditional && pk.rpId === "google.com" && location.origin === "https://accounts.google.com";
    return extensionReason(pk.extensions, false, googleSignIn);
  }

  function browserReason(pk, signIn) {
    if (!document.hasFocus() || !navigator.userActivation.isActive || document.hidden) return "activation";
    if (signIn) return signInReason(pk);
    if (document.featurePolicy?.allowsFeature("publickey-credentials-create") === false) return "policy";
    if (pk.authenticatorSelection?.authenticatorAttachment === "cross-platform") return "external";
    const googleRegistration = pk.rp?.id === "google.com" &&
      (location.origin === "https://myaccount.google.com" || location.origin === "https://accounts.google.com");
    // Direct asks for the authenticator's own statement. Ours is still "none" (WebAuthn §8.7).
    if (pk.attestation && pk.attestation !== "none" && !(googleRegistration && pk.attestation === "direct")) return "attestation";
    if (pk.excludeCredentials?.length > 128 ||
        pk.excludeCredentials?.some(c => c.type !== "public-key" || !c.id?.byteLength || c.id.byteLength > 1024)) {
      return "exclusions";
    }
    return extensionReason(pk.extensions, true, googleRegistration);
  }

  let nativeGet;

  // Conditional requests start before a gesture. Leave Chrome's picker live until
  // either it finishes or the user confirms an inline choice in the extension.
  async function conditionalGet(options) {
    const id = crypto.randomUUID();
    const publicKey = serializeGetPublicKey(options.publicKey);
    const appId = !!options.publicKey.extensions?.appid;
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const native = nativeGet({ ...options, signal });
    const selected = new Promise(resolve => {
      window.addEventListener(`nakopass:result:${id}`, ({ detail }) => {
        const { publicResponse } = JSON.parse(detail);
        if (publicResponse) resolve(buildAssertionCredential(publicResponse, appId));
      }, { signal });
    });
    window.addEventListener("pagehide", () => controller.abort(), { signal });
    signal.addEventListener("abort", () => {
      window.dispatchEvent(new CustomEvent("nakopass:abort", { detail: id }));
    }, { once: true });
    try {
      window.dispatchEvent(new CustomEvent("nakopass:conditional", { detail: JSON.stringify({ id, publicKey }) }));
      return await Promise.race([native, selected]);
    } finally {
      controller.abort();
    }
  }

  function offerPasskeys() {
    if (window.top !== window || !isSecureContext || location.protocol !== "https:" || !navigator.credentials) return;
    const credentials = navigator.credentials;
    const nativeCreate = credentials.create.bind(credentials);
    nativeGet = credentials.get.bind(credentials);
    let busy = false;
    async function offer(options, signIn) {
      const native = signIn ? nativeGet : nativeCreate;
      const pk = options?.publicKey;
      if (!pk || options.signal?.aborted || options.mediation === "silent") return native(options);
      if (options.mediation === "conditional") {
        return signIn && !signInReason(pk, true) ? conditionalGet(options) : native(options);
      }
      const reason = browserReason(pk, signIn);
      if (reason) {
        window.dispatchEvent(new CustomEvent("nakopass:handoff", { detail: reason }));
        return native(options);
      }
      if (busy) throw new DOMException("Passkey request already open", "NotAllowedError");
      const checkedAppId = !!pk.extensions?.appidExclude;
      const publicKey = signIn ? serializeGetPublicKey(pk) : serializeCreatePublicKey(pk);
      const id = crypto.randomUUID();
      const signal = options.signal;
      const timeout = Math.min(pk.timeout || 60000, 120000);
      busy = true;
      try {
        const result = await new Promise((resolve, reject) => {
          function done() {
            clearTimeout(timer);
            window.removeEventListener(`nakopass:result:${id}`, receive);
            signal?.removeEventListener("abort", abort);
            window.removeEventListener("pagehide", abort);
          }
          function abort() {
            done();
            window.dispatchEvent(new CustomEvent("nakopass:abort", { detail: id }));
            reject(new DOMException("Passkey request ended", "AbortError"));
          }
          function receive(event) {
            const response = JSON.parse(event.detail);
            done();
            resolve(response);
          }
          const timer = setTimeout(abort, timeout);
          window.addEventListener(`nakopass:result:${id}`, receive);
          signal?.addEventListener("abort", abort, { once: true });
          window.addEventListener("pagehide", abort, { once: true });
          const request = new CustomEvent("nakopass:create", {
            cancelable: true, detail: JSON.stringify({ id, publicKey, signIn }),
          });
          if (window.dispatchEvent(request)) {
            done();
            resolve({ native: true });
          }
        });
        if (result.native) return native(options);
        if (result.duplicate) throw new DOMException("Passkey already saved", "InvalidStateError");
        if (!result.publicResponse) throw new DOMException("Passkey request canceled", "NotAllowedError");
        if (signIn) return buildAssertionCredential(result.publicResponse, !!pk.extensions?.appid);
        return buildAttestationCredential(result.publicResponse, checkedAppId);
      } finally {
        busy = false;
      }
    }
    Object.defineProperty(credentials, "create", { value: options => offer(options, false), configurable: true, writable: true });
    Object.defineProperty(credentials, "get", { value: options => offer(options, true), configurable: true, writable: true });
  }
  offerPasskeys();

  function serializeGetPublicKey(pk) {
    return {
      challenge: bufToB64Url(pk.challenge),
      userVerification: pk.userVerification,
      rpId: typeof pk.rpId === "string" ? pk.rpId : undefined,
      allowCredentials: Array.isArray(pk.allowCredentials)
        ? pk.allowCredentials
            .filter((c) => c && c.type === "public-key" && c.id)
            .map((c) => bufToB64Url(c.id))
            .filter(Boolean)
        : [],
    };
  }

  function dispatchBridgeRequest(action, publicKey, signal, buildCred, native) {
    if (signal?.aborted) {
      return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
    }

    const channel = activeChannel;
    restoreHandler?.();
    restoreHandler = null;
    const reqId = `r${nextReqId++}`;

    return new Promise((resolve, reject) => {
      const cleanupAbort = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        pending.delete(reqId);
        window.dispatchEvent(new CustomEvent("nakopass:abort", { detail: reqId }));
        cleanupAbort();
        disarmLocal();
        reject(new DOMException("The operation was aborted.", "AbortError"));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      pending.set(reqId, {
        native: () => {
          cleanupAbort();
          disarmLocal();
          resolve(native());
        },
        resolve: (pub) => {
          cleanupAbort();
          disarmLocal();
          resolve(buildCred(pub));
        },
        reject: (err) => {
          cleanupAbort();
          disarmLocal();
          reject(err);
        },
      });

      const detail = JSON.stringify({
        reqId,
        action,
        publicKey,
        crossOrigin: window.top !== window.self,
      });
      window.dispatchEvent(new CustomEvent(`${channel}:req`, { detail }));
    });
  }

  // An armed sign-in is one-shot, even when an unsupported request goes to Chrome.
  function handOffToBrowser() {
    const channel = activeChannel;
    disarmLocal();
    window.dispatchEvent(new CustomEvent(`${channel}:req`, { detail: JSON.stringify({ action: "native" }) }));
  }

  globalThis[INIT] = (channel) => {
    disarmLocal();
    const credentials = navigator.credentials;
    const browserGet = nativeGet || credentials.get.bind(credentials);
    const previous = Object.getOwnPropertyDescriptor(navigator, "credentials");
    if (previous && !previous.configurable) return false;

    function handlePasskey(options) {
      const pk = options?.publicKey;
      if (activeChannel !== channel || !restoreHandler || !pk || options.mediation === "conditional") {
        return credentials.get(options);
      }
      const appId = pk.extensions?.appid;
      if ((pk.userVerification === "required" || appId !== undefined) && (
          window.top !== window || document.hidden || !document.hasFocus() ||
          document.featurePolicy?.allowsFeature("publickey-credentials-get") === false || options.mediation === "silent" ||
          extensionReason(pk.extensions, false))) {
        handOffToBrowser();
        return browserGet(options);
      }
      return dispatchBridgeRequest("get", serializeGetPublicKey(pk), options.signal,
        pub => buildAssertionCredential(pub, !!appId), () => browserGet(options));
    }
    // Leave the installed providers untouched. Only route the chosen action for this page.
    const selected = new Proxy(credentials, {
      get(target, key) {
        if (key === "get") return handlePasskey;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    restoreHandler = () => {
      if (navigator.credentials !== selected) return;
      if (previous) Object.defineProperty(navigator, "credentials", previous);
      else delete navigator.credentials;
    };
    try {
      Object.defineProperty(navigator, "credentials", { configurable: true, value: selected });
      if (navigator.credentials.get !== handlePasskey) throw new Error("Provider unavailable");
    } catch {
      disarmLocal();
      return false;
    }
    activeChannel = channel;
    onRes = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.detail);
      } catch {
        return;
      }
      const entry = pending.get(msg.reqId);
      if (!entry) return;
      pending.delete(msg.reqId);
      if (msg.native) {
        entry.native();
      } else if (msg.ok && msg.publicResponse) {
        entry.resolve(msg.publicResponse);
      } else {
        entry.reject(new DOMException(msg.error || "nakopass request failed", "NotAllowedError"));
      }
    };
    onDisarm = () => {
      for (const [, entry] of pending) {
        entry.reject(new DOMException("nakopass was disarmed", "AbortError"));
      }
      pending.clear();
      disarmLocal();
    };
    window.addEventListener(`${channel}:res`, onRes);
    window.addEventListener(`${channel}:disarm`, onDisarm);
    return true;
  };
})();
