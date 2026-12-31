# nakopass

An agent-first password and passkey manager built for the [Nako](https://github.com/QuillDev/nako) suite. Keep your passkeys, logins, and live one-time codes in one encrypted vault synced through your Nako Portal, so both you and your assistant can sign in cleanly without ever putting passwords into chat.

## Why nakopass

- **Passkeys, logins, and 2FA in one vault.** Browse, search, and fill credentials and live TOTP codes from Chrome or Android.
- **Built for AI workflows.** Lets Nako sign into sites on your behalf through your encrypted vault without exposing raw secrets in model context.
- **Native autofill.** Inline autofill suggestions, quick save prompts, and keyboard shortcuts in Chrome and Android.
- **Easy migration.** Import an existing vault from Bitwarden JSON.
- **Self-hosted sync.** Connects straight to your own Nako Portal instead of a third-party cloud.

## Preview releases

- **Chrome extension:** [chrome-latest](https://github.com/QuillDev/nakopass/releases/tag/chrome-latest)
- **Android app (self-updating):** [android-latest](https://github.com/QuillDev/nakopass/releases/tag/android-latest)

## How it works

The Chrome popup uses Blood (`blood/popup/`) compiled to WebAssembly. Android uses Rune (`clients/`). Both handle **passkeys, passwords, and TOTP codes** synced through Nako Portal, including unencrypted Bitwarden JSON import from the Chrome extension. Android can fill linked native apps. Chrome can fill matching HTTPS logins. Chrome can add and edit logins. No password generation or OS passkey provider is enabled yet.

Search the whole vault by label, account, folder or domain. Tap a login to open it. The gear opens **Settings** to lock or refresh the vault, change the portal, or copy the full installed version from the bottom row.

## Chrome

Extract the Chrome ZIP, or build `extension/blood/` with `bun run package:chrome` as described below. Select the folder containing `manifest.json` with **Load unpacked** in `chrome://extensions`. For an existing installation, replace the contents of its directory, reload the extension and refresh open sites. The manifest retains the existing public key and extension ID. Do not install a second copy.

Matches for the current site appear first, with **Sign in** for passkeys and **Fill** for logins. If a passkey request opens in Chrome instead, check the extension on the same tab before reloading for a handoff reason.

Update Portal first. As the owner, open **Settings → Account → Nakopass → Set up** and choose one master password of at least 15 characters. Use the same password on every Chrome profile and Android device. **Change** requires the current password and locks all clients. Keep a separate way to sign in to Portal for initial setup.

Connect the extension to your trusted HTTPS Portal origin, check the address and unlock. No signed-in Portal tab or pairing code is needed. Portal checks the password over HTTPS and stores a salted Argon2id hash, not the password. This is access control, not end-to-end encryption.

Start sign-in or passkey creation on the site, including Portal itself. For supported top-level HTTPS requests the extension offers matching passkeys or asks to save a new one. Choose **Use browser** to use another provider. Closing the popup cancels the request. If more than one passkey matches, choose an account. When names match, check the saved time. Unlock once with your master password to use passkeys for up to 24 hours without re-entering it; while unlocked, nakopass sets the WebAuthn user-verification flag unless the site discourages it. You can still preselect a specific passkey in the vault. Open a login to reveal passwords, copy live one-time codes or edit it. **Add login** beside the search box saves a new one. Use **Settings → Import Bitwarden JSON** for unencrypted Bitwarden JSON.

In the Chrome extension, choose **Settings → Import Google Authenticator**. On your phone, select **Transfer accounts → Export accounts**. Start the camera and show each QR code. Video stays on the computer. Review the accounts and Portal address before importing. Time-based codes are separate vault entries, not linked to passwords for autofill. Keep the originals until you verify the codes.

The Chrome extension does not automatically clear copied passwords, one-time codes or notes. Clear your clipboard and any clipboard history after pasting.

Chrome needs permission to run the inline picker on HTTPS pages. Reload existing tabs after updating. Click a sign-in or one-time code field and choose a login, or open the extension (Ctrl+Shift+L) and select **Fill**. Only an explicit HTTPS URL with the same host and port matches. Add each sign-in origin to the saved login separately. Autofill skips frames and ambiguous forms, never submits and never copies codes to the clipboard.

After you sign in, sign up or change a password, Chrome offers to save the login, or to update the saved one. When you submit a form, the extension reads its username and password and compares them with your vault. Nothing is saved until you choose **Save** or **Update**. An unanswered password stays in extension memory for up to two minutes, or until you dismiss it, lock the vault or close the tab. There is no offer while the vault is locked, inside frames or on Portal itself.

Chrome sends the master password only to the configured Portal, never to the requesting website. It uses a vault-only session instead of a Portal browser cookie. With an updated Portal, Chrome vault access lasts up to 24 hours. Locking the vault, changing the master password or restarting Chrome or Portal ends access sooner. Signing out of Portal is separate. The agent retains its own vault access. Chrome remembers site and credential digests locally to suggest matches while locked.

## Android

Run `bun run package:android` (default `arm64-v8a`, or pass `x86_64` for an emulator) with `ANDROID_HOME`, the Android NDK, `kotlinc`, and JDK `keytool` available. The script compiles `clients/` for Android, verifies `JNI_OnLoad`, and writes a locally signed preview APK to `dist/nakopass-<abi>.apk`.

To build a release-signed APK and publish an auto-update to GitHub Releases (`android-latest`), run `scripts/release-android.sh` (pass `--dry-run` to build and verify signing locally). It pulls the dedicated Android keystore (`NAKOPASS_ANDROID_KEYSTORE`, `NAKOPASS_ANDROID_KEYSTORE_PASSWORD`) and minisign updater key (`NAKOPASS_UPDATER_KEY`, `NAKOPASS_UPDATER_KEY_PASSWORD`) from the Nako vault, verifies the minisign signature against `clients/pubkey.txt`, uploads the versioned APK, and atomically updates `latest.json`.

Check your trusted HTTPS Portal under **Advanced**, choose **Continue**, and enter the same master password. Select nakopass in Android settings, return to the app, and select **Demo login** to test with sample data. Skip setup or reopen **Settings → Set up autofill** at any time.

Android autofill only offers logins with a saved `androidapp://` URI naming that exact app package. A website URL alone never matches a native app. Check the package before trusting it on first use. That choice pins its signing identity on this device. Select a matching login to fill; web forms, unlinked apps and ambiguous fields are not supported. The service does not save entered passwords.

On Android 11 or later with a fingerprint enrolled, the master password is needed once. The app keeps its unlock sealed by an Android Keystore key that only a fingerprint can use, and asks for one each time it opens or fills. Locking, a new master password or a newly added fingerprint ends it. This needs a Portal that supports kept unlocks. Without a fingerprint the app keeps a 15-minute session in Android Keystore.

The Android app disables backup and screen capture (`FLAG_SECURE`), checks `android-latest/latest.json` for signed APK updates (showing an **Install update** action in Settings that hands the verified APK to Android's installer), and lets you browse, search, open logins (copy username, copy/reveal password, copy live OTP), refresh, and delete items.

## Development

Run `bun install --frozen-lockfile` and `bun run check` from the project root. `bun run test:android` checks which Android apps may be offered a login and needs only `kotlinc` and Java. Use a fresh Chrome profile and synthetic vault records for local testing, never a live account.

For Chrome, install Blood 0.0.27, Clang 16+, `wasm-ld`, `zip` and `unzip`. The script uses `~/.blood/toolchains/v0.0.27/blood` unless you set `BLOOD` to another path. From the project root:

```sh
git submodule update --init --recursive
(cd blood && blood pkg fetch && blood check popup)
bun run package:chrome
```

This writes the unpacked client to `extension/` and a Chrome-only ZIP to `dist/`. No Rust toolchain or Portal checkout is needed for Chrome. Use `bun run dev:chrome` for a faster development build.

For Android, install Rust with the Android target and the tools listed above. Use `bun run dev:android` (optionally `x86_64`) for a preview without release signing credentials. `bun run dev:all` and `bun run package:all` build both clients.

## Password vault library

`vault/passwords.ts` is an in-process, single-owner SQLite store for development. It has no network listener or access to the Portal database. It requires a separate, externally managed random 32-byte key, not a password or session token. The caller is responsible for isolating the database, key custody and backups. Each record uses libsodium authenticated encryption with its id as additional data. The file exposes record sizes and count. Search decrypts records in process and returns only label, account, origin and id. The owner read method must not be exposed as an agent tool.

Use synthetic records only until unlock, recovery and access policies have been reviewed. Never commit databases, keys, login dumps or real account fixtures.
