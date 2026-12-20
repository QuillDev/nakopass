import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { PasswordVault } from "./passwords.ts";

const login = { label: "Studio", account: "alex@example.test", origin: "https://app.example.test" };

test("reopening the vault preserves logins but search never returns or matches the password", () => {
  const dir = mkdtempSync(join(tmpdir(), "nakopass-"));
  const path = join(dir, "vault.db");
  const key = randomBytes(32);
  const password = randomBytes(24).toString("base64url");
  try {
    const vault = new PasswordVault(path, key);
    const id = vault.add({ ...login, password });
    vault.close();
    const file = readFileSync(path);
    for (const value of [...Object.values(login), password]) expect(file.includes(value)).toBe(false);
    expect(() => new PasswordVault(path, randomBytes(32))).toThrow();
    const reopened = new PasswordVault(path, key);
    try {
      for (const query of ["STUD", "alex@", "app.example"]) {
        expect(reopened.search(query)).toEqual([{ id, ...login }]);
      }
      expect(reopened.search(password)).toEqual([]);
      expect(reopened.read(id)).toEqual({ ...login, password });
      expect(reopened.remove(id)).toBe(true);
      expect(reopened.read(id)).toBeNull();
      expect(reopened.search("")).toEqual([]);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only stores logins for an explicit HTTPS origin", () => {
  const vault = new PasswordVault(":memory:", randomBytes(32));
  try {
    for (const origin of ["https://app.example.test/page", "http://app.example.test", "https://user@app.example.test", "invalid"]) {
      expect(() => vault.add({ ...login, origin, password: "example" })).toThrow();
    }
    expect(vault.search("")).toEqual([]);
  } finally {
    vault.close();
  }
});
