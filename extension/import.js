const fileInput = document.querySelector("#file");
const drop = document.querySelector("#drop");
const filename = document.querySelector("#filename");
const runBtn = document.querySelector("#run");
const statusEl = document.querySelector("#status");

let selectedFile = null;

function setStatus(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = kind;
}

function pickFile(file) {
  selectedFile = file || null;
  filename.textContent = selectedFile ? selectedFile.name : "Click to choose a Bitwarden .json file or drop it here";
  runBtn.disabled = !selectedFile;
  setStatus("");
}

fileInput.addEventListener("change", () => pickFile(fileInput.files?.[0] ?? null));

drop.addEventListener("dragover", (event) => {
  event.preventDefault();
  drop.classList.add("over");
});
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (event) => {
  event.preventDefault();
  drop.classList.remove("over");
  pickFile(event.dataTransfer?.files?.[0] ?? null);
});

runBtn.addEventListener("click", async () => {
  if (!selectedFile) return;
  runBtn.disabled = true;
  setStatus("Importing…");
  try {
    const raw = await selectedFile.text();
    const res = await chrome.runtime.sendMessage({ type: "import_bitwarden", json: raw });
    if (!res?.ok) throw new Error(res?.error || "Import failed");
    const d = res.data || {};
    const parts = [
      `${d.logins_imported || 0} logins added`,
      ...(d.logins_updated ? [`${d.logins_updated} updated`] : []),
      `${d.passkeys_imported || 0} passkeys added`,
      ...(d.passkeys_updated ? [`${d.passkeys_updated} updated`] : []),
      ...(d.skipped_other ? [`${d.skipped_other} non-login items skipped`] : []),
    ];
    setStatus(`Done: ${parts.join(", ")}.`, "ok");
  } catch (err) {
    setStatus(err instanceof Error ? err.message : "Import failed", "err");
  } finally {
    runBtn.disabled = !selectedFile;
  }
});
