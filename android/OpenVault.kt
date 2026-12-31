package bot.nako.pass

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** Shown to the owner as it is. */
internal class Refused(message: String) : Exception(message)
internal class Locked : Exception()

/** The unlocked vault and what the app may ask of it. Call from a worker thread. */
internal object OpenVault {
    private const val FOR_MS = 900_000L
    private val id = Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
    private var kept: Pair<PortalSession, Long>? = null

    /** An unlock from a fingerprint, held only in memory. */
    @Synchronized fun hold(session: PortalSession) { kept = session to System.currentTimeMillis() + FOR_MS }
    @Synchronized fun close() { kept = null }
    @Synchronized fun current(context: Context): Pair<PortalSession, Long>? =
        kept?.takeIf { it.second > System.currentTimeMillis() } ?: SessionStore.read(context)

    fun origin(context: Context) = SessionStore.origin(context).ifEmpty { UnlockKey.origin(context).orEmpty() }

    fun locked(context: Context): JSONObject {
        val origin = origin(context)
        val vault = JSONObject().put("origin", origin)
        if (origin.isNotEmpty()) vault.put("prompt", JSONObject().put("host", origin.removePrefix("https://"))
            .put("password", true).put("kept", UnlockKey.origin(context) != null))
        return JSONObject().put("kind", "vault").put("vault", vault)
    }

    fun unlock(context: Context, password: String) {
        val origin = origin(context)
        val keep = UnlockKey.available(context)
        val answer = PortalClient.ask(origin, "/api/nakopass/unlock", null, JSONObject().put("password", password).put("keep", keep))
        when (answer.status) {
            200 -> {}
            0 -> throw Refused("Could not reach portal. Check your connection and retry.")
            403 -> throw Refused("Incorrect master password. Try again.")
            409 -> throw Refused("Set your master password in Portal → Settings → Account first.")
            429 -> throw Refused("Too many attempts. Try again in a minute.")
            else -> throw Refused("Could not unlock nakopass. Check your Portal version.")
        }
        val session = PortalSession(origin, JSONObject(answer.body).getString("token"))
        if (!keep) return SessionStore.save(context, session, System.currentTimeMillis() + FOR_MS)
        if (!UnlockKey.seal(context, origin, session.token)) {
            session.ask("/api/nakopass/lock", JSONObject())
            throw Refused("Could not save this unlock behind your fingerprint. Try again.")
        }
        // Autofill reads the stored session, so a kept unlock never goes in it.
        SessionStore.setOrigin(context, origin)
        hold(session)
    }

    fun lock(context: Context, next: String = origin(context)) {
        current(context)?.first?.ask("/api/nakopass/lock", JSONObject())
        close()
        UnlockKey.clear(context)
        SessionStore.setOrigin(context, next)
    }

    private fun call(context: Context, path: String, body: JSONObject? = null): String {
        val answer = (current(context) ?: throw Locked()).first.ask(path, body)
        if (answer.status == 200) return answer.body
        if (answer.status == 401) throw Locked()
        if (answer.status == 0) throw Refused("Could not reach portal. Check your connection and retry.")
        throw Refused(runCatching { JSONObject(answer.body).getString("error") }.getOrNull() ?: "Portal rejected this request.")
    }

    private fun path(value: String): String { if (!id.matches(value)) throw Refused("Invalid ID"); return value }
    private fun here(rows: JSONArray) = rows.also { for (i in 0 until it.length()) it.getJSONObject(i).put("here", false) }

    fun list(context: Context, message: String = ""): JSONObject {
        val keys = JSONArray(call(context, "/api/agent-passkeys"))
        val logins = JSONArray(call(context, "/api/vault-logins"))
        return JSONObject().put("kind", "vault").put("vault", JSONObject().put("origin", origin(context)).put("connected", true)
            .put("message", message).put("keys", here(keys)).put("logins", here(logins)))
    }

    fun reveal(context: Context, login: String): JSONObject =
        JSONObject().put("kind", "secret").put("secret", JSONObject(call(context, "/api/vault-logins/${path(login)}/secret", JSONObject())))
    fun code(context: Context, login: String): JSONObject =
        JSONObject(call(context, "/api/vault-logins/${path(login)}/totp", JSONObject()))
    fun save(context: Context, login: String, form: JSONObject) {
        if (form.getString("totp_secret").isBlank()) form.remove("totp_secret")
        call(context, if (login.isEmpty()) "/api/vault-logins" else "/api/vault-logins/${path(login)}/edit", form)
    }
    fun removeLogin(context: Context, login: String) { call(context, "/api/vault-logins/${path(login)}/remove", JSONObject()) }
    fun removeKey(context: Context, name: String) { call(context, "/api/agent-passkeys/${path(name)}/remove", JSONObject()) }
}
