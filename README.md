# nakopass

An independent password manager project. The shared Rune client (`clients/`) drives both the Chrome extension popup (compiled to WebAssembly) and the Android app. Both handle **passkeys, passwords, and TOTP codes** synced through Nako Portal, including unencrypted Bitwarden JSON import from the Chrome extension. Android can fill linked native apps. Chrome can fill matching HTTPS logins. No password generation, editing, or OS passkey provider is enabled yet.

Search the whole vault by label, account, folder or domain. Tap a login to open it. The gear opens **Settings** to lock or refresh the vault, change the portal, or copy the full installed version from the bottom row.

## Chrome

Run `bun run package:chrome` first to build `extension/rune/` (the WebAssembly UI bundle and fonts), then use the `extension` directory with **Load unpacked** in `chrome://extensions`. For an existing installation, replace the contents of its directory, reload the extension and refresh open sites. The manifest retains the existing public key and extension ID. Do not install a second copy.

On Windows, open `nakopass-updater.exe` from the `chrome-latest` release once after loading the extension. It checks for a new release at sign-in and every 10 minutes, verifies its signature against `clients/pubkey.txt`, and replaces the files in the loaded folder. The extension then reloads itself when no prompt, passkey sign-in or extension page is open. Developer mode must stay on. A reload locks the vault, and open tabs need a refresh. The last result is in `%LOCALAPPDATA%\nakopass-updater\last-check.txt`. The updater does not update itself.

To publish, raise the version in `extension/manifest.json`, commit, and run `bun run release:chrome` (`--dry-run` only builds and signs). It needs `cargo-xwin` and `minisign`.

Matches for the current site appear first, with **Sign in** for passkeys and **Fill** for logins. If a passkey request opens in Chrome instead, check the extension on the same tab before reloading for a handoff reason.

Update Portal first. As the owner, open **Settings → Account → Nakopass → Set up** and choose one master password of at least 15 characters. Use the same password on every Chrome profile and Android device. **Change** requires the current password and locks all clients. Keep a separate way to sign in to Portal for initial setup.

Connect the extension to your trusted HTTPS Portal origin, check the address and unlock. No signed-in Portal tab or pairing code is needed. Portal checks the password over HTTPS and stores a salted Argon2id hash, not the password. This is access control, not end-to-end encryption.

Start sign-in or passkey creation on the site, including Portal itself. For supported top-level HTTPS requests the extension offers matching passkeys or asks to save a new one. Choose **Use browser** to use another provider. Closing the popup cancels the request. If more than one passkey matches, choose an account. When names match, check the saved time. Unlock once with your master password to use passkeys for up to 24 hours without re-entering it; while unlocked, nakopass sets the WebAuthn user-verification flag unless the site discourages it. You can still preselect a specific passkey in the vault. Open a login to reveal passwords or copy live one-time codes. Use **Settings → Import Bitwarden JSON** for unencrypted Bitwarden JSON.

The Chrome extension does not automatically clear copied passwords, one-time codes or notes. Clear your clipboard and any clipboard history after pasting.

Chrome needs permission to run the inline picker on HTTPS pages. Reload existing tabs after updating. Click a sign-in or one-time code field and choose a login, or open the extension (Ctrl+Shift+L) and select **Fill**. Only an explicit HTTPS URL with the same host and port matches. Add each sign-in origin to the saved login separately. Autofill skips frames and ambiguous forms, never submits, and does not capture entered passwords or copy codes to the clipboard.

Chrome sends the master password only to the configured Portal, never to the requesting website. It uses a vault-only session instead of a Portal browser cookie. With an updated Portal, Chrome vault access lasts up to 24 hours. Locking the vault, changing the master password or restarting Chrome or Portal ends access sooner. Signing out of Portal is separate. The agent retains its own vault access. Chrome remembers site and credential digests locally to suggest matches while locked.

## Android

Run `bun run package:android` (default `arm64-v8a`, or pass `x86_64` for an emulator) with `ANDROID_HOME`, the Android NDK, `kotlinc`, and JDK `keytool` available. The script compiles `clients/` for Android, verifies `JNI_OnLoad`, and writes a locally signed preview APK to `dist/nakopass-<abi>.apk`.

To build a release-signed APK and publish an auto-update to GitHub Releases (`android-latest`), run `scripts/release-android.sh` (pass `--dry-run` to build and verify signing locally). It pulls the dedicated Android keystore (`NAKOPASS_ANDROID_KEYSTORE`, `NAKOPASS_ANDROID_KEYSTORE_PASSWORD`) and minisign updater key (`NAKOPASS_UPDATER_KEY`, `NAKOPASS_UPDATER_KEY_PASSWORD`) from the Nako vault, verifies the minisign signature against `clients/pubkey.txt`, uploads the versioned APK, and atomically updates `latest.json`.

Check your trusted HTTPS Portal under **Advanced**, choose **Continue**, and enter the same master password. Select nakopass in Android settings, return to the app, and select **Demo login** to test with sample data. Skip setup or reopen **Settings → Set up autofill** at any time.

Android autofill only offers logins with a saved `androidapp://` URI naming that exact app package. A website URL alone never matches a native app. Check the package before trusting it on first use. That choice pins its signing identity on this device. Select a matching login to fill; web forms, unlinked apps and ambiguous fields are not supported. The service does not save entered passwords.

The Android app protects a 15-minute vault session with Android Keystore for the app and autofill, disables backup and screen capture (`FLAG_SECURE`), checks `android-latest/latest.json` for signed APK updates (showing an **Install update** action in Settings that hands the verified APK to Android's installer), and lets you browse, search, open logins (copy username, copy/reveal password, copy live OTP), refresh, and delete items.

## Development

For local iteration run `bun run dev:all`, `bun run dev:chrome`, or `bun run dev:android` (optionally `x86_64`). These replace the local preview files with debug builds. Install [nako-cargo](https://github.com/QuillDev/nako/blob/develop/clients/README.md#run-locally) and its nightly targets to use Kache and compile host build tools with Cranelift on Linux x86-64. LLVM still compiles the WebAssembly and Android code. Plain Cargo works without the helper. Use the `package:*` commands below for optimized builds; development builds refuse release signing keys.

Use Bun, Rust (`wasm32-unknown-unknown` and Android targets), `wasm-bindgen`, `zip` and `unzip`. Run `bun install --frozen-lockfile`, `bun run check`, and `bun run package:all` (or `bun run package:chrome` / `bun run package:android` individually). The Chrome archive in `dist/` contains only the unpacked Chrome client. No local checkout of Portal is needed.

To verify compatibility from the Portal server checkout, set `NAKOPASS_EXTENSION_DIR` to the absolute path of this checkout’s `extension` directory and run `bun test gateway/tests/passkey-extension.test.ts` in an isolated test environment. It uses a temporary Portal, vault and Chrome profiles. Do not use a live account for tests.

## Password vault library

`vault/passwords.ts` is an in-process, single-owner SQLite store for development. It has no network listener or access to the Portal database. It requires a separate, externally managed random 32-byte key, not a password or session token. The caller is responsible for isolating the database, key custody and backups. Each record uses libsodium authenticated encryption with its id as additional data. The file exposes record sizes and count. Search decrypts records in process and returns only label, account, origin and id. The owner read method must not be exposed as an agent tool.

Use synthetic records only until unlock, recovery and access policies have been reviewed. Never commit databases, keys, login dumps or real account fixtures.
