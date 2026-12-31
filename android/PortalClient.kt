package bot.nako.pass

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.net.URL

internal data class VaultLogin(val id: String, val label: String, val username: String?, val folder: String?)

/** What the portal answered. `status` is 0 when it couldn't be reached. */
internal class Answer(val status: Int, val body: String)

internal class PortalSession(val origin: String, val token: String) {
    fun sameAccount(other: PortalSession) = origin == other.origin && token == other.token

    fun ask(path: String, body: JSONObject? = null) = PortalClient.ask(origin, path, token, body)

    private fun request(path: String, post: Boolean = false): String? =
        ask(path, if (post) JSONObject() else null).takeIf { it.status == 200 }?.body

    fun matches(target: FillTarget, otp: Boolean, password: Boolean): List<VaultLogin> {
        val rows = JSONArray(request("/api/vault-logins") ?: return emptyList())
        return buildList {
            for (index in 0 until rows.length()) {
                val row = rows.getJSONObject(index)
                val uris = row.getJSONArray("uris")
                val user = row.stringOrNull("username")
                val login = SavedLogin((0 until uris.length()).map(uris::getString), user, row.getBoolean("has_password"), row.getBoolean("has_totp"))
                if (!target.offers(login, otp, password)) continue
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
    /** The unlock autofill may use without a fingerprint. */
    fun readSession(context: Context): PortalSession? = SessionStore.read(context)?.first

    /** An HTTPS origin without a path, or null. */
    fun origin(raw: String): String? = runCatching {
        val url = URI(raw.trim().trimEnd('/'))
        if (url.scheme != "https" || url.host == null || url.rawUserInfo != null || url.rawPath != "" ||
            url.rawQuery != null || url.rawFragment != null) null else url.toString()
    }.getOrNull()

    fun ask(origin: String, path: String, token: String?, body: JSONObject?): Answer = runCatching {
        val conn = URL("$origin$path").openConnection() as javax.net.ssl.HttpsURLConnection
        try {
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 5000
            conn.readTimeout = 15000
            conn.useCaches = false
            if (token != null) conn.setRequestProperty("X-Nako-Vault", token)
            conn.setRequestProperty("X-Nako-Client", "android")
            conn.setRequestProperty("Origin", origin)
            conn.setRequestProperty("Accept", "application/json")
            if (body != null) {
                conn.requestMethod = "POST"
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            val status = conn.responseCode
            Answer(status, (if (status < 400) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() }.orEmpty())
        } finally {
            conn.disconnect()
        }
    }.getOrDefault(Answer(0, ""))
}
