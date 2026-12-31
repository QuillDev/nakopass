import { Database } from "bun:sqlite";
import sodium from "libsodium-wrappers";

await sodium.ready;

type Password = { origin: string; label: string; account: string; password: string };
type Summary = Omit<Password, "password"> & { id: string };
type Row = { id: string; nonce: Uint8Array; ciphertext: Uint8Array };
const HEADER = "nakopass:passwords:v1";

// One owner's local database. Key custody and owner authentication belong to the host.
export class PasswordVault {
  readonly #db: Database;
  readonly #key: Uint8Array;

  constructor(path: string, key: Uint8Array) {
    if (key.byteLength !== sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES) throw new Error("Invalid vault key");
    this.#db = new Database(path, { create: true, strict: true });
    this.#key = new Uint8Array(key);
    try {
      this.#db.transaction(() => {
        this.#db.run("CREATE TABLE IF NOT EXISTS entries(id TEXT PRIMARY KEY, nonce BLOB NOT NULL, ciphertext BLOB NOT NULL) STRICT");
        const header = this.#row(HEADER);
        if (!header && !this.#db.query("SELECT 1 FROM entries LIMIT 1").get()) this.#insert(HEADER, HEADER);
        else if (!header || this.#open(header) !== HEADER) throw new Error("Cannot unlock vault");
      }).immediate();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #row(id: string) {
    return this.#db.query<Row, [string]>("SELECT * FROM entries WHERE id = ?").get(id);
  }

  #insert(id: string, value: string) {
    const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
    const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(value, id, null, nonce, this.#key);
    this.#db.run("INSERT INTO entries(id, nonce, ciphertext) VALUES (?, ?, ?)", [id, nonce, ciphertext]);
  }

  #open(row: Row) {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, row.ciphertext, row.id, row.nonce, this.#key, "text");
  }

  add({ origin, label, account, password }: Password): string {
    const url = URL.parse(origin);
    if (!url || url.protocol !== "https:" || url.origin !== origin) throw new Error("Expected an HTTPS origin");
    if (!label.trim() || !account.trim() || !password) throw new Error("Incomplete login");
    const id = crypto.randomUUID();
    this.#insert(id, JSON.stringify({ origin, label, account, password }));
    return id;
  }

  search(query: string): Summary[] {
    const term = query.trim().toLowerCase();
    const results: Summary[] = [];
    for (const row of this.#db.query<Row, [string]>("SELECT * FROM entries WHERE id != ?").iterate(HEADER)) {
      const { origin, label, account } = JSON.parse(this.#open(row)) as Password;
      if ([origin, label, account].some(value => value.toLowerCase().includes(term))) {
        results.push({ id: row.id, origin, label, account });
      }
    }
    return results;
  }

  read(id: string): Password | null {
    if (id === HEADER) return null;
    const row = this.#row(id);
    return row ? JSON.parse(this.#open(row)) as Password : null;
  }

  remove(id: string): boolean {
    if (id === HEADER) return false;
    return this.#db.run("DELETE FROM entries WHERE id = ?", [id]).changes === 1;
  }

  close() {
    sodium.memzero(this.#key);
    this.#db.close();
  }
}
