package bot.nako.pass

import android.content.Context
import android.util.Base64
import dev.rune.RuneCredentials
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets

data class VaultLogin(
    val id: String,
    val label: String,
    val username: String?,
    val uris: List<String>,
    val folder: String?,
    val hasPassword: Boolean,
    val hasTotp: Boolean,
) {
    fun primarySite(): String? = uris.firstOrNull()?.let { raw ->
        raw.removePrefix("https://")
            .removePrefix("http://")
            .removePrefix("androidapp://")
            .substringBefore('/')
            .ifBlank { null }
    }
}

data class RevealedSecret(
    val id: String,
    val username: String?,
    val password: String?,
    val notes: String?,
    val hasTotp: Boolean,
    val totpCode: String?,
)

data class PortalSession(val origin: String, val cookie: String)

object PortalClient {
    private const val SERVICE = "bot.nako.pass.portal"
    private const val KEY_VERSION = "v1"
    private val AAD_DOMAIN = "rune:credentials:android:aad:v1\u0000".toByteArray(StandardCharsets.UTF_8)
    private const val TIMEOUT_MS = 8_000
    private const val CACHE_TTL_MS = 20_000L

    private val IPV4_RE = Regex("^\\d{1,3}(?:\\.\\d{1,3}){3}$")
    private val TWO_PART_TLD_RE = Regex("^(?:co|com|org|net|gov|edu)\\.[a-z]{2}$")
    private val GENERIC_PKG_PARTS = setOf("android", "app", "apps", "mobile", "client", "main", "release", "beta", "dev", "google", "play")

    private val BROWSER_PACKAGES = setOf(
        "com.android.chrome",
        "com.chrome.beta",
        "com.chrome.dev",
        "com.chrome.canary",
        "org.chromium.chrome",
        "org.mozilla.firefox",
        "org.mozilla.firefox_beta",
        "org.mozilla.fenix",
        "org.mozilla.focus",
        "com.brave.browser",
        "com.microsoft.emmx",
        "com.sec.android.app.sbrowser",
        "com.opera.browser",
        "com.opera.mini.native",
        "com.duckduckgo.mobile.android",
        "com.vivaldi.browser",
        "com.kiwibrowser.browser",
    )

    private val cacheLock = Any()
    private var cachedOrigin: String = ""
    private var cachedAtMs: Long = 0L
    private var cachedLogins: List<VaultLogin> = emptyList()

    fun isBrowserPackage(packageName: String?): Boolean =
        packageName != null && BROWSER_PACKAGES.contains(packageName.lowercase())

    fun invalidateCache() {
        synchronized(cacheLock) {
            cachedOrigin = ""
            cachedAtMs = 0L
            cachedLogins = emptyList()
        }
    }

    private fun encodeB64Url(bytes: ByteArray): String =
        Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)

    private fun decodeB64Url(text: String): ByteArray =
        Base64.decode(text, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)

    private fun buildAad(service: String, account: String): ByteArray {
        val svc = service.toByteArray(StandardCharsets.UTF_8)
        val acct = account.toByteArray(StandardCharsets.UTF_8)
        return ByteBuffer.allocate(AAD_DOMAIN.size + 4 + svc.size + 4 + acct.size)
            .order(ByteOrder.BIG_ENDIAN)
            .put(AAD_DOMAIN)
            .putInt(svc.size)
            .put(svc)
            .putInt(acct.size)
            .put(acct)
            .array()
    }

    fun readSession(context: Context): PortalSession? {
        val creds = RuneCredentials.getOrCreate(context.applicationContext)
        val prefix = "$KEY_VERSION:${encodeB64Url(SERVICE.toByteArray(StandardCharsets.UTF_8))}:"
        val listed = creds.list(prefix)
        if (listed.size < 2 || listed[0] != "ok") return null
        @Suppress("UNCHECKED_CAST")
        val keys = listed[1] as? Array<String> ?: return null
        val key = keys.firstOrNull() ?: return null
        val parts = key.split(':')
        if (parts.size != 3 || parts[0] != KEY_VERSION) return null
        val origin = runCatching {
            String(decodeB64Url(parts[2]), StandardCharsets.UTF_8)
        }.getOrNull() ?: return null
        if (!origin.startsWith("https://")) return null

        val result = creds.get(key, buildAad(SERVICE, origin))
        if (result.size < 2 || result[0] != "ok") return null
        val secretBytes = result[1] as? ByteArray ?: return null
        val cookie = String(secretBytes, StandardCharsets.UTF_8)
        if (cookie.isBlank()) return null
        return PortalSession(origin.trimEnd('/'), cookie)
    }

    private fun request(
        session: PortalSession,
        method: String,
        path: String,
        jsonBody: String? = null,
    ): String? {
        val url = URL("${session.origin}$path")
        val conn = (url.openConnection() as? HttpURLConnection) ?: return null
        return try {
            conn.requestMethod = method
            conn.instanceFollowRedirects = false
            conn.connectTimeout = TIMEOUT_MS
            conn.readTimeout = TIMEOUT_MS
            conn.setRequestProperty("Cookie", session.cookie)
            conn.setRequestProperty("Origin", session.origin)
            conn.setRequestProperty("X-Nako-Extension", "1")
            conn.setRequestProperty("Accept", "application/json")
            if (jsonBody != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.outputStream.use { out ->
                    out.write(jsonBody.toByteArray(StandardCharsets.UTF_8))
                }
            }
            val code = conn.responseCode
            if (code !in 200..299) return null
            conn.inputStream.use { stream ->
                BufferedReader(InputStreamReader(stream, StandardCharsets.UTF_8)).readText()
            }
        } catch (_: Exception) {
            null
        } finally {
            conn.disconnect()
        }
    }

    fun listLogins(context: Context, forceRefresh: Boolean = false): List<VaultLogin>? {
        val session = readSession(context) ?: return null
        val now = System.currentTimeMillis()
        synchronized(cacheLock) {
            if (!forceRefresh && cachedOrigin == session.origin && now - cachedAtMs < CACHE_TTL_MS) {
                return cachedLogins
            }
        }
        val raw = request(session, "GET", "/api/vault-logins") ?: return null
        val parsed = runCatching {
            val arr = JSONArray(raw)
            val list = ArrayList<VaultLogin>(arr.length())
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val id = obj.optString("id", "").trim()
                if (id.isEmpty()) continue
                val urisArr = obj.optJSONArray("uris")
                val uris = ArrayList<String>()
                if (urisArr != null) {
                    for (j in 0 until urisArr.length()) {
                        val u = urisArr.optString(j, "").trim()
                        if (u.isNotEmpty()) uris.add(u)
                    }
                }
                list.add(
                    VaultLogin(
                        id = id,
                        label = obj.optString("label", "").ifBlank { id },
                        username = obj.optString("username", "").ifBlank { null },
                        uris = uris,
                        folder = obj.optString("folder", "").ifBlank { null },
                        hasPassword = obj.optBoolean("has_password", false),
                        hasTotp = obj.optBoolean("has_totp", false),
                    ),
                )
            }
            list
        }.getOrNull() ?: return null

        synchronized(cacheLock) {
            cachedOrigin = session.origin
            cachedAtMs = System.currentTimeMillis()
            cachedLogins = parsed
        }
        return parsed
    }

    fun revealLogin(context: Context, id: String): RevealedSecret? {
        val session = readSession(context) ?: return null
        val encoded = URLEncoder.encode(id, "UTF-8")
        val raw = request(session, "POST", "/api/vault-logins/$encoded/secret", "{}") ?: return null
        return runCatching {
            val obj = JSONObject(raw)
            val totpObj = obj.optJSONObject("totp")
            RevealedSecret(
                id = obj.optString("id", id),
                username = if (obj.isNull("username")) null else obj.optString("username", "").ifBlank { null },
                password = if (obj.isNull("password")) null else obj.optString("password", "").ifEmpty { null },
                notes = if (obj.isNull("notes")) null else obj.optString("notes", "").ifEmpty { null },
                hasTotp = obj.optBoolean("has_totp", false),
                totpCode = totpObj?.optString("code", "")?.ifBlank { null },
            )
        }.getOrNull()
    }

    fun saveLogin(
        context: Context,
        existingId: String?,
        label: String,
        username: String?,
        password: String,
        uris: List<String>,
        folder: String? = null,
        notes: String? = null,
    ): Boolean {
        val session = readSession(context) ?: return false
        val body = JSONObject().apply {
            if (!existingId.isNullOrBlank()) put("id", existingId)
            put("label", label)
            put("username", username ?: JSONObject.NULL)
            put("password", password)
            put("uris", JSONArray(uris))
            if (folder != null) put("folder", folder)
            if (notes != null) put("notes", notes)
        }
        val raw = request(session, "POST", "/api/vault-logins", body.toString()) ?: return false
        invalidateCache()
        return raw.isNotBlank()
    }

    fun extractHost(raw: String): String? {
        val clean = raw.trim().lowercase()
        if (clean.isEmpty() || clean.startsWith("androidapp://")) return null
        val withScheme = if (clean.contains("://")) clean else "https://$clean"
        return runCatching { URI(withScheme).host?.lowercase()?.trimEnd('.') }.getOrNull()?.ifBlank { null }
    }

    private fun isExactHostOnly(host: String): Boolean =
        host == "localhost" || IPV4_RE.matches(host) || host.contains(':')

    fun baseDomain(host: String): String {
        val clean = host.lowercase().removePrefix("www.")
        if (isExactHostOnly(clean)) return clean
        val parts = clean.split('.').filter { it.isNotEmpty() }
        if (parts.size <= 2) return parts.joinToString(".")
        val tail = parts.takeLast(2).joinToString(".")
        if (TWO_PART_TLD_RE.matches(tail) && parts.size >= 3) {
            return parts.takeLast(3).joinToString(".")
        }
        return tail
    }

    private fun packageDomainCandidates(packageName: String): List<String> {
        val parts = packageName.lowercase().split('.').filter { it.isNotEmpty() }
        if (parts.size < 2) return emptyList()
        val tld = parts[0]
        val sld = parts[1]
        if (tld.length < 2 || tld.length > 4 || sld.length < 2) return emptyList()
        if (GENERIC_PKG_PARTS.contains(sld)) return emptyList()
        val out = ArrayList<String>(2)
        out.add("$sld.$tld")
        if (parts.size >= 3 && parts[2].length >= 2 && !GENERIC_PKG_PARTS.contains(parts[2])) {
            out.add("${parts[2]}.$sld.$tld")
        }
        return out
    }

    private fun hostMatchScore(uris: List<String>, targetHost: String): Int {
        val host = targetHost.lowercase().trimEnd('.')
        val exactOnly = isExactHostOnly(host)
        val targetBase = baseDomain(host)
        var best = 0
        for (raw in uris) {
            val uriHost = extractHost(raw) ?: continue
            val score = when {
                uriHost == host -> 3
                exactOnly || isExactHostOnly(uriHost) -> 0
                host.endsWith(".$uriHost") || uriHost.endsWith(".$host") -> 2
                baseDomain(uriHost) == targetBase -> 1
                else -> 0
            }
            if (score > best) best = score
        }
        return best
    }

    fun matchLogins(
        logins: List<VaultLogin>,
        webDomain: String?,
        packageName: String?,
    ): List<VaultLogin> {
        val cleanDomain = webDomain?.trim()?.lowercase()?.trimEnd('.')?.ifBlank { null }
        val cleanPkg = packageName?.trim()?.lowercase()?.ifBlank { null }
        val isBrowser = isBrowserPackage(cleanPkg)
        val androidUri = if (!isBrowser && cleanPkg != null) "androidapp://$cleanPkg" else null
        val pkgHosts = if (!isBrowser && cleanPkg != null && cleanDomain == null) {
            packageDomainCandidates(cleanPkg)
        } else {
            emptyList()
        }

        val scored = ArrayList<Pair<Int, VaultLogin>>()
        for (login in logins) {
            var score = 0
            if (cleanDomain != null) {
                score = maxOf(score, hostMatchScore(login.uris, cleanDomain) * 10)
            }
            if (androidUri != null && login.uris.any { it.trim().equals(androidUri, ignoreCase = true) }) {
                score = maxOf(score, 40)
            }
            for (pkgHost in pkgHosts) {
                val s = hostMatchScore(login.uris, pkgHost)
                if (s > 0) score = maxOf(score, s * 5)
            }
            if (score > 0) scored.add(score to login)
        }
        scored.sortByDescending { it.first }
        return scored.map { it.second }
    }
}
