import { expect, test } from "bun:test";
import { loginOrigin, matchingLogins } from "./matching.js";

const offered = (uri, page) => matchingLogins([{ id: "saved", uris: [uri] }], loginOrigin(page)).length === 1;

test("a saved login is offered only on its own HTTPS host and port", () => {
  expect(offered("https://bank.com", "https://bank.com/login?next=/")).toBe(true);
  expect(offered("https://bank.com:8443/login", "https://bank.com:8443/")).toBe(true);
  for (const page of [
    "https://evil.bank.com", "https://bank.com.evil.net", "https://evilbank.com", "http://bank.com",
    "https://bank.com:8443", "https://user:pw@bank.com", "about:blank", "", undefined,
  ]) expect(offered("https://bank.com", page)).toBe(false);
  expect(offered("https://a.example.com", "https://b.example.com")).toBe(false);
});

test("an address that isn't plain HTTPS never makes a login available", () => {
  for (const uri of ["bank.com", "http://bank.com", "https://user:pw@bank.com", "androidapp://bank.com", "https:bank.com"]) {
    expect(offered(uri, "https://bank.com")).toBe(false);
    expect(offered(uri, uri)).toBe(false);
  }
});
