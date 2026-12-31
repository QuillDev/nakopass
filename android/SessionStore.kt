package bot.nako.pass

import android.content.Context
import android.util.Base64
import moe.quill.platform.SecretKeeper

/** The portal's address, and a short unlock for phones without a fingerprint. */
internal object SessionStore {
    private val keeper = SecretKeeper("bot.nako.pass.session.v1")

    private fun prefs(context: Context) = context.getSharedPreferences("session", Context.MODE_PRIVATE)
    /** Sealed with the token, so neither can be swapped under it. */
    private fun bound(origin: String, expires: Long) = "$origin\n$expires".toByteArray()

    fun origin(context: Context): String = prefs(context).getString("origin", null).orEmpty()

    /** Remembers the portal and forgets any unlock. */
    fun setOrigin(context: Context, origin: String) {
        check(prefs(context).edit().clear().putString("origin", origin).commit())
    }

    fun save(context: Context, session: PortalSession, expires: Long) {
        val sealed = keeper.seal(session.token.toByteArray(), bound(session.origin, expires))
        check(
            prefs(context).edit().putString("origin", session.origin).putLong("expires", expires)
                .putString("sealed", Base64.encodeToString(sealed, Base64.NO_WRAP)).commit(),
        )
    }

    fun read(context: Context): Pair<PortalSession, Long>? = runCatching {
        val saved = prefs(context)
        val origin = saved.getString("origin", null) ?: return null
        val expires = saved.getLong("expires", 0)
        if (expires <= System.currentTimeMillis()) return null
        val sealed = Base64.decode(saved.getString("sealed", null) ?: return null, Base64.NO_WRAP)
        PortalSession(origin, String(keeper.open(sealed, bound(origin, expires)))) to expires
    }.getOrNull()
}
