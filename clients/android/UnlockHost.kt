package bot.nako.pass

import android.os.CancellationSignal
import java.io.File

/** Answers what the Rust app asks about the sealed unlock. Tokens pass through secure storage and are deleted once read. */
internal class UnlockHost(private val activity: PassActivity) {
    private var cancel: CancellationSignal? = null
    private var waiting: String? = null

    private fun reply(id: String, answer: String) {
        val part = File(activity.cacheDir, "unlock.part")
        part.writeText("$id $answer")
        part.renameTo(File(activity.cacheDir, "unlock.reply"))
    }

    /** A request is "id action". Opening waits until the app is in front. */
    fun take() {
        val file = File(activity.cacheDir, "unlock.request")
        val request = runCatching { file.readText() }.getOrNull() ?: return
        file.delete()
        val id = request.substringBefore(' ')
        when (request.substringAfter(' ')) {
            "available" -> reply(id, if (UnlockKey.available(activity)) "yes" else "no")
            "kept" -> reply(id, if (UnlockKey.origin(activity) != null) "yes" else "no")
            "clear" -> { UnlockKey.clear(activity); reply(id, "yes") }
            "seal" -> {
                val session = PortalClient.takeHandoff(activity)
                reply(id, if (session != null && session.seal(activity)) "yes" else "no")
            }
            "open" -> { waiting = id; resume() }
        }
    }

    fun resume() {
        if (!activity.inFront) return
        val id = waiting ?: return
        waiting = null
        cancel?.cancel()
        val signal = CancellationSignal().also { cancel = it }
        UnlockKey.open(activity, "Unlock nakopass", signal) { opened ->
            reply(id, when (opened) {
                is UnlockKey.Opened.Yes -> if (PortalClient.handOff(activity, opened.session)) "yes" else "no"
                UnlockKey.Opened.No -> "no"
                UnlockKey.Opened.Gone -> "gone"
            })
        }
    }

    fun close() { cancel?.cancel(); cancel = null }
}
