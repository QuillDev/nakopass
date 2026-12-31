/** Which saved logins a page may use: only an explicit HTTPS address with the same host and port. */
export function loginOrigin(raw) {
  if (typeof raw !== "string" || !/^https:\/\/[^/\\]/i.test(raw)) return null;
  const url = URL.parse(raw);
  return url?.protocol === "https:" && !url.username && !url.password ? url.origin : null;
}

export function matchingLogins(logins, origin) {
  if (!origin) return [];
  return logins.filter((login) => Array.isArray(login.uris) &&
    login.uris.some((uri) => loginOrigin(uri) === origin));
}
