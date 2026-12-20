# nakopass

An independent password manager project. The shared Rune client (`clients/`) drives both the Chrome extension popup (compiled to WebAssembly) and the Android app. Both handle **passkeys, passwords, and TOTP codes** synced through Nako Portal, including unencrypted Bitwarden JSON import from the Chrome extension. Android can fill linked native apps. Chrome can fill matching HTTPS logins. No password generation, editing, or OS passkey provider is enabled yet.

## Chrome

Run `bun run package:chrome` first to build `extension/rune/` (the WebAssembly UI bundle and fonts), then use the `extension` directory with **Load unpacked** in `chrome://extensions`. For an existing installation, replace the contents of its directory, reload the extension and refresh open sites. The manifest retains the existing public key and extension ID. Do not install a second copy.

Click the version next to nakopass to copy the installed Chrome version. If a passkey request opens in Chrome instead, check the extension on the same tab before reloading for a handoff reason.

Connect the trusted Portal origin and sign in to Portal as owner. Search matches parts of a label, account, folder, or domain across logins and passkeys. Select **Open** on a login to copy usernames, copy or reveal passwords, or copy live one-time codes. Select the import button in the header to import an unencrypted Bitwarden JSON export (passwords, OTPs, and passkeys). Only matching sites can use a passkey. Start passkey creation on the site. For supported top-level HTTPS requests, nakopass opens its own Chrome popup with the site and account. Choose **Save passkey**, **Use browser**, or **Cancel**. Closing the prompt cancels it. No key is created before approval. If the site requires user verification, confirm with an existing owner passkey for the connected Portal. This checks your identity for that operation only. The site's new passkey stays in nakopass. Update both Portal and the agent before using Chrome 0.3.3. Requests for an external authenticator, unsupported options, or verification on an older Portal stay with the browser. For sign-in, select **Sign in** for a specific passkey in the extension, then start the action on that page.

Chrome needs permission to run the inline picker on HTTPS pages. Reload existing tabs after updating. Click a sign-in or one-time code field and choose a login, or open the extension (Ctrl+Shift+L) and select **Fill**. Only an explicit HTTPS URL with the same host and port matches. Add each sign-in origin to the saved login separately. Autofill skips frames and ambiguous forms, never submits, and does not capture entered passwords or copy codes to the clipboard.

`extension/portal.js` handles Portal sessions, passkeys, logins, live OTP codes, and Bitwarden imports. The browser supplies the existing session. The configured Portal receives vault data and remains the storage authority. No copy of the live vault is moved into this checkout. Signing out of Portal blocks subsequent vault operations.

## Android

Run `bun run package:android` (default `arm64-v8a`, or pass `x86_64` for an emulator) with `ANDROID_HOME`, the Android NDK, `kotlinc`, and JDK `keytool` available. The script compiles `clients/` for Android, verifies `JNI_OnLoad`, and writes a locally signed preview APK to `dist/nakopass-<abi>.apk`.

To build a release-signed APK and publish an auto-update to GitHub Releases (`android-latest`), run `scripts/release-android.sh` (pass `--dry-run` to build and verify signing locally). It pulls the dedicated Android keystore (`NAKOPASS_ANDROID_KEYSTORE`, `NAKOPASS_ANDROID_KEYSTORE_PASSWORD`) and minisign updater key (`NAKOPASS_UPDATER_KEY`, `NAKOPASS_UPDATER_KEY_PASSWORD`) from the Nako vault, verifies the minisign signature against `clients/pubkey.txt`, uploads the versioned APK, and atomically updates `latest.json`.

Choose **Sign in with Nako** (or set your trusted HTTPS Portal under **Advanced**). Select nakopass in Android settings, return to the app, and select **Demo login** to test with sample data. Skip setup or reopen **Autofill** in the vault at any time.

Android autofill only offers logins with a saved `androidapp://` URI naming that exact app package. A website URL alone never matches a native app. Check the package before trusting it on first use. That choice pins its signing identity on this device. Select a matching login to fill; web forms, unlinked apps and ambiguous fields are not supported. The service does not save entered passwords.

The Android app signs into your HTTPS Nako Portal via browser PKCE loopback handoff, stores the Portal session in Android Keystore, disables backup and screen capture (`FLAG_SECURE`), checks `android-latest/latest.json` for signed APK updates (showing an **Update** button in the header that hands the verified APK to Android's installer), and lets you browse, search, open logins (copy username, copy/reveal password, copy live OTP), refresh, and delete items.

## Development

Use Bun, Rust (`wasm32-unknown-unknown` and Android targets), `wasm-bindgen`, `zip` and `unzip`. Run `bun install --frozen-lockfile`, `bun run check`, and `bun run package:all` (or `bun run package:chrome` / `bun run package:android` individually). The Chrome archive in `dist/` contains only the unpacked Chrome client. No local checkout of Portal is needed.

To verify compatibility from the Portal server checkout, set `NAKOPASS_EXTENSION_DIR` to the absolute path of this checkout’s `extension` directory and run `bun test gateway/tests/passkey-extension.test.ts` in an isolated test environment. It uses a temporary Portal, vault and Chrome profiles. Do not use a live account for tests.

## Password vault library

`vault/passwords.ts` is an in-process, single-owner SQLite store for development. It has no network listener or access to the Portal database. It requires a separate, externally managed random 32-byte key, not a password or session token. The caller is responsible for isolating the database, key custody and backups. Each record uses libsodium authenticated encryption with its id as additional data. The file exposes record sizes and count. Search decrypts records in process and returns only label, account, origin and id. The owner read method must not be exposed as an agent tool.

Use synthetic records only until unlock, recovery and access policies have been reviewed. Never commit databases, keys, login dumps or real account fixtures.
