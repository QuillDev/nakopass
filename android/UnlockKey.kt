package bot.nako.pass

import android.app.Activity
import android.content.Context
import android.os.CancellationSignal
import android.util.Base64
import moe.quill.platform.FingerprintKey

/** The vault unlock kept behind a fingerprint. */
internal object UnlockKey {
    private val key = FingerprintKey("bot.nako.pass.unlock.v1")

    sealed interface Opened {
        class Yes(val session: PortalSession) : Opened
        /** The user backed out, or the reader is busy. The unlock is still there. */
        object No : Opened
        /** The unlock can't be opened again, so the master password is needed. */
        object Gone : Opened
    }

    private fun prefs(context: Context) = context.getSharedPreferences("unlock", Context.MODE_PRIVATE)

    fun available(context: Context) = FingerprintKey.available(context)

    /** The portal this phone holds an unlock for. */
    fun origin(context: Context): String? = prefs(context).getString("origin", null)

    fun clear(context: Context) {
        prefs(context).edit().clear().commit()
        key.clear()
    }

    fun seal(context: Context, origin: String, token: String): Boolean {
        if (!available(context)) return false
        return runCatching {
            clear(context)
            val sealed = Base64.encodeToString(key.seal(token.toByteArray()), Base64.NO_WRAP)
            check(prefs(context).edit().putString("origin", origin).putString("sealed", sealed).commit())
        }.onFailure { clear(context) }.isSuccess
    }

    fun open(activity: Activity, title: String, cancel: CancellationSignal, done: (Opened) -> Unit) {
        val origin = origin(activity)
        val sealed = prefs(activity).getString("sealed", null)
        if (origin == null || sealed == null) return done(Opened.Gone)
        key.open(activity, title, Base64.decode(sealed, Base64.NO_WRAP), cancel, object : FingerprintKey.Opened {
            override fun yes(secret: ByteArray) = done(Opened.Yes(PortalSession(origin, String(secret))))
            override fun no() = done(Opened.No)
            override fun gone() { clear(activity); done(Opened.Gone) }
        })
    }
}
