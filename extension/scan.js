import { openScanner } from "./scanner.js";
import { importBitwarden } from "./portal.js";

const video = document.querySelector("video");
const camera = document.querySelector("#camera");
const instruction = document.querySelector("#instruction");
const progress = document.querySelector("#progress");
const warning = document.querySelector("#warning");
const accounts = document.querySelector("#accounts");
const privacy = document.querySelector("#privacy");
const action = document.querySelector("#action");
const cancel = document.querySelector("#cancel");

let session, expiry, scan, scanner;

function stopCamera() {
  if (scan) {
    clearTimeout(scan.timer);
    scan.frame.canvas.width = 0;
  }
  scan = null;
  video.srcObject?.getTracks().forEach(track => track.stop());
  video.srcObject = null;
  camera.hidden = true;
}

function finish(message) {
  stopCamera();
  clearTimeout(expiry);
  chrome.storage.onChanged.removeListener(vaultChanged);
  scanner?.close();
  session = scanner = null;
  accounts.replaceChildren();
  accounts.hidden = action.hidden = true;
  action.onclick = null;
  progress.textContent = warning.textContent = privacy.textContent = "";
  instruction.textContent = message;
  cancel.textContent = "Close";
  cancel.disabled = false;
}

function scannerFailed() {
  finish("Couldn’t start the scanner. Reopen it from nakopass settings.");
}

function vaultChanged(changes, area) {
  if ((area === "local" && changes.portalUrl) || (area === "session" && changes.vaultSession)) {
    finish("Vault changed. Unlock nakopass and start a new import.");
  }
}

cancel.onclick = () => {
  finish("Import canceled.");
  window.close();
};
window.addEventListener("pagehide", () => finish("Import closed."));
document.addEventListener("visibilitychange", () => {
  if (document.hidden && scan) pause("Camera paused.");
});

function pause(message) {
  stopCamera();
  warning.textContent = message;
  action.textContent = "Restart camera";
  action.hidden = action.disabled = false;
}

async function save(count) {
  action.disabled = cancel.disabled = true;
  warning.textContent = "";
  action.textContent = "Importing…";
  const { portalUrl } = await chrome.storage.local.get("portalUrl").catch(() => ({}));
  if (!session || session.url !== portalUrl || session.expires <= Date.now()) {
    finish("Unlock nakopass and start a new import.");
    return;
  }
  let json;
  try { json = scanner.payload(); }
  catch { return scannerFailed(); }
  if (!json) return finish("No accounts to import.");
  const result = await importBitwarden(portalUrl, json, session.token).catch(() => ({ ok: false }));
  if (!session) return;
  const added = result.data?.logins_imported;
  const updated = result.data?.logins_updated;
  if (result.ok && Number.isInteger(added) && Number.isInteger(updated) && added + updated === count) {
    finish(`Import complete. ${added} added, ${updated} updated. Check your codes in nakopass before removing them from Google Authenticator.`);
    return;
  }
  warning.textContent = "Couldn’t confirm the whole import. Check your vault or retry.";
  action.textContent = "Retry import";
  action.disabled = cancel.disabled = false;
}

function review({ accounts: entries, supported }) {
  stopCamera();
  const skipped = entries.length - supported;
  for (const { name, username, skip } of entries) {
    const row = document.createElement("li");
    row.textContent = name;
    const detail = document.createElement("span");
    detail.textContent = [username !== name && username, skip && `Skipped: ${skip}`].filter(Boolean).join(" · ");
    row.append(detail);
    accounts.append(row);
  }
  accounts.hidden = false;
  instruction.textContent = `Review the accounts to save to ${new URL(session.url).host}.`;
  progress.textContent = "";
  warning.textContent = skipped ? `Skipping ${skipped} unsupported account${skipped === 1 ? "" : "s"}.` : "";
  privacy.textContent = supported ? "Codes are saved separately from passwords. They won’t autofill on websites." : "Choose accounts with time-based codes and start a new export.";
  action.textContent = `Import ${supported} account${supported === 1 ? "" : "s"}`;
  action.onclick = () => save(supported);
  action.disabled = false;
  action.hidden = !supported;
}

function accept(part) {
  if (!part) return;
  let message = "";
  if (part.invalid) message = "Use a QR code from Google Authenticator’s Export accounts screen.";
  if (part.conflict) message = "That code is from a different export. Continue with the original set.";
  if (warning.textContent !== message) warning.textContent = message;
  if (message) return;
  if (!part.next) return review(part);
  const text = `${part.scanned} of ${part.count} scanned. Show QR code ${part.next}.`;
  if (progress.textContent !== text) progress.textContent = text;
}

function readFrame(run) {
  if (scan !== run) return;
  try {
    const { videoWidth: width, videoHeight: height } = video;
    const crop = Math.min(width, height);
    if (crop && video.readyState >= 2) {
      const side = Math.min(crop, 1080);
      const { canvas } = run.frame;
      if (canvas.width !== side || canvas.height !== side) canvas.width = canvas.height = side;
      run.frame.drawImage(video, (width - crop) / 2, (height - crop) / 2, crop, crop, 0, 0, side, side);
      const frame = run.frame.getImageData(0, 0, side, side);
      // A failed Wasm call retires this scanner, unlike a camera interruption.
      let part;
      try { part = scanner.read(frame); }
      catch { return scannerFailed(); }
      accept(part);
    }
    if (scan === run) run.timer = setTimeout(() => readFrame(run), 160);
  } catch {
    pause("Couldn’t read the camera. Try again.");
  }
}

async function start() {
  action.disabled = true;
  warning.textContent = "";
  const run = { frame: document.createElement("canvas").getContext("2d", { willReadFrequently: true }) };
  scan = run;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false,
    });
    if (scan !== run) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    stream.getVideoTracks()[0].onended = () => {
      if (scan === run) pause("Camera disconnected.");
    };
    video.srcObject = stream;
    await video.play();
    if (scan !== run) return;
    action.hidden = true;
    camera.hidden = false;
    instruction.textContent = "Fit each QR code inside the corners, one at a time.";
    readFrame(run);
  } catch (error) {
    if (scan !== run) return;
    pause(error.name === "NotAllowedError" ? "Allow camera access in Chrome, then try again." : "Couldn’t use the camera. Check that it’s connected and available.");
  }
}

async function init() {
  const { portalUrl } = await chrome.storage.local.get("portalUrl");
  const { vaultSession } = await chrome.storage.session.get("vaultSession");
  if (!portalUrl?.startsWith("https://") || vaultSession?.url !== portalUrl || !vaultSession.token || !(vaultSession.expires > Date.now())) {
    return finish("Connect to an HTTPS portal and unlock nakopass before importing.");
  }
  const reader = await openScanner();
  if (action.hidden) return reader.close();
  scanner = reader;
  session = vaultSession;
  expiry = setTimeout(() => finish("Vault locked. Unlock nakopass and start a new import."), session.expires - Date.now());
  action.onclick = start;
  action.disabled = false;
}

chrome.storage.onChanged.addListener(vaultChanged);
init().catch(scannerFailed);
