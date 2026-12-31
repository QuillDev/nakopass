package bot.nako.pass

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** The portal's address, and a short unlock for phones without a fingerprint. Android Keystore holds the key. */
internal object SessionStore {
    private const val ALIAS = "bot.nako.pass.session.v1"
    private const val STORE = "AndroidKeyStore"
    private const val CIPHER = "AES/GCM/NoPadding"

    private fun prefs(context: Context) = context.getSharedPreferences("session", Context.MODE_PRIVATE)

    private fun key(): SecretKey {
        val store = KeyStore.getInstance(STORE).apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE).run {
            init(
                KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .build(),
            )
            generateKey()
        }
    }

    fun origin(context: Context): String = prefs(context).getString("origin", null).orEmpty()

    /** Remembers the portal and forgets any unlock. */
    fun setOrigin(context: Context, origin: String) {
        check(prefs(context).edit().clear().putString("origin", origin).commit())
    }

    /** The origin and expiry are sealed with the token, so neither can be swapped under it. */
    fun save(context: Context, session: PortalSession, expires: Long) {
        val cipher = Cipher.getInstance(CIPHER).apply { init(Cipher.ENCRYPT_MODE, key()) }
        cipher.updateAAD("${session.origin}\n$expires".toByteArray())
        val sealed = cipher.iv + cipher.doFinal(session.token.toByteArray())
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
        val cipher = Cipher.getInstance(CIPHER).apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, sealed, 0, 12)) }
        cipher.updateAAD("$origin\n$expires".toByteArray())
        PortalSession(origin, String(cipher.doFinal(sealed, 12, sealed.size - 12))) to expires
    }.getOrNull()
}
