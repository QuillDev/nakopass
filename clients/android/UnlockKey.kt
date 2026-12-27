package bot.nako.pass

import android.app.Activity
import android.content.Context
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.spec.MGF1ParameterSpec
import java.security.spec.X509EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.spec.OAEPParameterSpec
import javax.crypto.spec.PSource

/** Keeps the vault unlock sealed. Android opens it only for a fingerprint, and never after a new one is added. */
internal object UnlockKey {
    private const val ALIAS = "bot.nako.pass.unlock.v1"
    private const val STORE = "AndroidKeyStore"
    private const val CIPHER = "RSA/ECB/OAEPWithSHA-256AndMGF1Padding"
    // Android Keystore only supports SHA-1 here for the mask.
    private val padding = OAEPParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA1, PSource.PSpecified.DEFAULT)

    sealed interface Opened {
        class Yes(val session: PortalSession) : Opened
        /** The user backed out, or the reader is busy. The unlock is still there. */
        object No : Opened
        /** The unlock can't be opened again, so the master password is needed. */
        object Gone : Opened
    }

    private fun prefs(context: Context) = context.getSharedPreferences("unlock", Context.MODE_PRIVATE)
    private fun store() = KeyStore.getInstance(STORE).apply { load(null) }

    fun available(context: Context) = Build.VERSION.SDK_INT >= 30 &&
        context.getSystemService(BiometricManager::class.java)?.canAuthenticate(BIOMETRIC_STRONG) == BiometricManager.BIOMETRIC_SUCCESS

    /** The portal this phone holds an unlock for. */
    fun origin(context: Context): String? = prefs(context).getString("origin", null)

    fun clear(context: Context) {
        prefs(context).edit().clear().commit()
        runCatching { store().deleteEntry(ALIAS) }
    }

    /** Sealing needs only the public half, so it doesn't ask for a finger. */
    fun seal(context: Context, origin: String, token: String): Boolean {
        if (Build.VERSION.SDK_INT < 30 || !available(context)) return false
        return runCatching {
            clear(context)
            val made = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, STORE).run {
                initialize(
                    KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_DECRYPT)
                        .setKeySize(2048)
                        .setDigests(KeyProperties.DIGEST_SHA256)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_RSA_OAEP)
                        .setUserAuthenticationRequired(true)
                        .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
                        .setInvalidatedByBiometricEnrollment(true)
                        .build(),
                )
                generateKeyPair()
            }
            val public = KeyFactory.getInstance("RSA").generatePublic(X509EncodedKeySpec(made.public.encoded))
            val cipher = Cipher.getInstance(CIPHER).apply { init(Cipher.ENCRYPT_MODE, public, padding) }
            val sealed = Base64.encodeToString(cipher.doFinal(token.toByteArray()), Base64.NO_WRAP)
            check(prefs(context).edit().putString("origin", origin).putString("sealed", sealed).commit())
        }.onFailure { clear(context) }.isSuccess
    }

    fun open(activity: Activity, title: String, cancel: CancellationSignal, done: (Opened) -> Unit) {
        val origin = origin(activity)
        val sealed = prefs(activity).getString("sealed", null)
        if (Build.VERSION.SDK_INT < 30 || origin == null || sealed == null) return done(Opened.Gone)
        val cipher = try {
            val key = store().getKey(ALIAS, null) ?: throw KeyPermanentlyInvalidatedException()
            Cipher.getInstance(CIPHER).apply { init(Cipher.DECRYPT_MODE, key, padding) }
        } catch (_: KeyPermanentlyInvalidatedException) {
            clear(activity)
            return done(Opened.Gone)
        } catch (_: Exception) {
            return done(Opened.No)
        }
        val prompt = BiometricPrompt.Builder(activity)
            .setTitle(title)
            .setAllowedAuthenticators(BIOMETRIC_STRONG)
            .setConfirmationRequired(false)
            .setNegativeButton("Cancel", activity.mainExecutor) { _, _ -> done(Opened.No) }
            .build()
        prompt.authenticate(BiometricPrompt.CryptoObject(cipher), cancel, activity.mainExecutor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    val token = runCatching {
                        String(result.cryptoObject!!.cipher!!.doFinal(Base64.decode(sealed, Base64.NO_WRAP)))
                    }.getOrNull()
                    done(if (token.isNullOrBlank()) Opened.No else Opened.Yes(PortalSession(origin, token)))
                }
                override fun onAuthenticationError(code: Int, message: CharSequence) = done(Opened.No)
            })
    }
}
