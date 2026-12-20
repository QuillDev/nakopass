# nakopass

An independent password manager project. The Chrome client currently handles **passkeys** using the existing Nako Portal integration. The password storage library is separate and experimental. No password sync, autofill, account migration, or agent access to passwords is enabled.

## Chrome

Use the `extension` directory with **Load unpacked** in `chrome://extensions`. For an existing installation, replace the contents of its directory, reload the extension and refresh open sites. The manifest retains the existing public key and extension ID. Do not install a second copy.

Connect the trusted Portal origin and sign in to Portal as owner. Search matches parts of a label, account or domain across the vault. Only matching sites can use a passkey. Select **New** to label and arm a save, or **Sign in** for a specific account, then start the action on that page. Chrome handles requests that require user verification. Cancel, expiry or leaving the document ends the choice.

`extension/portal.js` handles Portal sessions, listing, saving, signing and removing passkeys. The browser supplies the existing session. The configured Portal receives new passkey material and remains the storage authority. No copy of the live vault is moved into this checkout. Signing out of Portal blocks subsequent vault operations.

## Development

Use Bun, `zip` and `unzip`. Run `bun install --frozen-lockfile`, `bun run check` and `bun run package:chrome`. The archive in `dist/` contains only the unpacked Chrome client. No build or checkout of Portal is needed.

To verify compatibility from the Portal server checkout, set `NAKOPASS_EXTENSION_DIR` to the absolute path of this checkout’s `extension` directory and run `bun test gateway/tests/passkey-extension.test.ts` in an isolated test environment. It uses a temporary Portal, vault and Chrome profiles. Do not use a live account for tests.

## Password vault library

`vault/passwords.ts` is an in-process, single-owner SQLite store for development. It has no network listener or access to the Portal database. It requires a separate, externally managed random 32-byte key, not a password or session token. The caller is responsible for isolating the database, key custody and backups. Each record uses libsodium authenticated encryption with its id as additional data. The file exposes record sizes and count. Search decrypts records in process and returns only label, account, origin and id. The owner read method must not be exposed as an agent tool.

Use synthetic records only until unlock, recovery and access policies have been reviewed. Never commit databases, keys, login dumps or real account fixtures.
