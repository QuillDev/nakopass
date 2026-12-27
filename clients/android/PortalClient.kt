package bot.nako.pass

import android.content.Context
import android.util.Base64
import dev.rune.RuneCredentials
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.net.URL
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets

internal data class VaultLogin(val id: String, val label: String, val username: String?, val folder: String?)

internal class PortalSession(val origin: String, private val token: String) {
    fun seal(context: Context) = UnlockKey.seal(context, origin, token)
    fun handOff(write: (String, String) -> Boolean) = write(origin, token)
    fun sameAccount(other: PortalSession) = origin == other.origin && token == other.token

    private fun request(path: String, post: Boolean = false): String? {
        val conn = URL("$origin$path").openConnection() as javax.net.ssl.HttpsURLConnection
        return try {
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 3000
            conn.readTimeout = 3000
            conn.useCaches = false
            conn.setRequestProperty("X-Nako-Vault", token)
            conn.setRequestProperty("X-Nako-Client", "android")
            conn.setRequestProperty("Origin", origin)
            conn.setRequestProperty("Accept", "application/json")
            if (post) {
                conn.requestMethod = "POST"
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write("{}".toByteArray()) }
            }
            if (conn.responseCode != 200) return null
            conn.inputStream.bufferedReader().use { it.readText() }
        } finally {
            conn.disconnect()
        }
    }

    fun matches(target: FillTarget, otp: Boolean, password: Boolean): List<VaultLogin> {
        val rows = JSONArray(request("/api/vault-logins") ?: return emptyList())
        return buildList {
            for (index in 0 until rows.length()) {
                val row = rows.getJSONObject(index)
                val uris = row.getJSONArray("uris")
                if ((0 until uris.length()).none { target.matches(uris.getString(it)) }) continue
                if (otp && !row.getBoolean("has_totp")) continue
                if (password && !row.getBoolean("has_password")) continue
                val user = row.stringOrNull("username")
                if (!password && !otp && user == null) continue
                add(VaultLogin(row.getString("id"), row.getString("label"), user, row.stringOrNull("folder")))
            }
        }
    }

    fun reveal(id: String, otp: Boolean): JSONObject? {
        require(id.matches(Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,127}")))
        val action = if (otp) "totp" else "secret"
        val data = JSONObject(request("/api/vault-logins/$id/$action", true) ?: return null)
        return data.takeIf { otp || it.getString("id") == id }
    }
}

internal fun JSONObject.stringOrNull(key: String) = if (isNull(key)) null else getString(key).ifEmpty { null }

internal object PortalClient {
    private const val SERVICE = "bot.nako.pass.portal"
    private const val HANDOFF = "bot.nako.pass.handoff"
    private const val KEY_VERSION = "v1"
    private val AAD_DOMAIN = "rune:credentials:android:aad:v1\u0000".toByteArray(StandardCharsets.UTF_8)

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

    private fun prefix(service: String) = "$KEY_VERSION:${encodeB64Url(service.toByteArray(StandardCharsets.UTF_8))}:"

    fun handOff(context: Context, session: PortalSession) = session.handOff { origin, token ->
        val key = prefix(HANDOFF) + encodeB64Url(origin.toByteArray(StandardCharsets.UTF_8))
        val soon = System.currentTimeMillis() / 1000 + 30
        RuneCredentials.getOrCreate(context.applicationContext)
            .set(key, buildAad(HANDOFF, origin), "$soon:$token".toByteArray(), prefix(HANDOFF)) == null
    }

    fun takeHandoff(context: Context): PortalSession? = read(context, HANDOFF).also {
        RuneCredentials.getOrCreate(context.applicationContext).deletePrefix(prefix(HANDOFF))
    }

    fun readSession(context: Context) = read(context, SERVICE)

    private fun read(context: Context, service: String): PortalSession? {
        val creds = RuneCredentials.getOrCreate(context.applicationContext)
        val listed = creds.list(prefix(service))
        if (listed.size < 2 || listed[0] != "ok") return null
        @Suppress("UNCHECKED_CAST")
        val keys = listed[1] as? Array<String> ?: return null
        val key = keys.singleOrNull() ?: return null
        val parts = key.split(':')
        if (parts.size != 3 || parts[0] != KEY_VERSION) return null
        val origin = runCatching {
            String(decodeB64Url(parts[2]), StandardCharsets.UTF_8)
        }.getOrNull() ?: return null
        val url = URI(origin)
        if (url.scheme != "https" || url.host == null || url.rawUserInfo != null ||
            url.rawPath != "" || url.rawQuery != null || url.rawFragment != null) return null

        val result = creds.get(key, buildAad(service, origin))
        if (result.size < 2 || result[0] != "ok") return null
        val secretBytes = result[1] as? ByteArray ?: return null
        val stored = String(secretBytes, StandardCharsets.UTF_8)
        val expires = stored.substringBefore(':').toLongOrNull() ?: return null
        if (expires <= System.currentTimeMillis() / 1000) return null
        val token = stored.substringAfter(':', "")
        if (token.isBlank()) return null
        return PortalSession(origin.trimEnd('/'), token)
    }
}
