package bot.nako.pass

import android.app.assist.AssistStructure
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.text.InputType
import android.view.View
import android.view.autofill.AutofillId
import java.security.MessageDigest

@Suppress("DEPRECATION")
internal fun Context.signer(pkg: String): String? = runCatching {
    val info = packageManager.getPackageInfo(pkg, PackageManager.GET_SIGNATURES)
    val cert = info.signatures?.singleOrNull() ?: return null
    MessageDigest.getInstance("SHA-256").digest(cert.toByteArray()).joinToString("") { "%02x".format(it) }
}.getOrNull()

internal data class FillForm(
    val target: FillTarget,
    val username: AutofillId?,
    val password: AutofillId?,
    val otp: AutofillId?,
    val demo: Boolean,
) {
    val ids get() = listOfNotNull(username, password, otp)
}

internal object AssistParser {
    private enum class Kind { USER, PASSWORD, CODE }
    private data class Field(val id: AutofillId, val kind: Kind, val focused: Boolean)

    fun parse(context: Context, structure: AssistStructure): FillForm? {
        val component = structure.activityComponent ?: return null
        val pkg = component.packageName
        val demo = component == ComponentName(context, SetupActivity::class.java)
        if (pkg == context.packageName && !demo) return null
        if (structure.windowNodeCount != 1) return null
        val fields = mutableListOf<Field>()
        fun visit(node: AssistStructure.ViewNode): Boolean {
            // A web form needs a verified origin, never the browser or host app's login.
            if (node.webDomain != null || node.htmlInfo != null || node.className?.endsWith("WebView") == true) return false
            val id = node.autofillId
            if (id != null && node.visibility == View.VISIBLE && node.isEnabled) {
                classify(node)?.let { fields.add(Field(id, it, node.isFocused)) }
            }
            for (i in 0 until node.childCount) if (!visit(node.getChildAt(i))) return false
            return true
        }
        if (!visit(structure.getWindowNodeAt(0).rootViewNode)) return null
        val focus = fields.singleOrNull { it.focused } ?: return null
        val target = FillTarget(pkg)
        if (focus.kind == Kind.CODE) return FillForm(target, null, null, focus.id, demo)
        val users = fields.filter { it.kind == Kind.USER }
        val passwords = fields.filter { it.kind == Kind.PASSWORD }
        if (users.size > 1 || passwords.size > 1 || fields.distinctBy { it.id }.size != fields.size) return null
        return FillForm(target, users.singleOrNull()?.id, passwords.singleOrNull()?.id, null, demo)
    }

    private fun classify(node: AssistStructure.ViewNode): Kind? {
        if (node.autofillType != View.AUTOFILL_TYPE_TEXT) return null
        val hints = node.autofillHints.orEmpty().map { it.lowercase() }
        val input = node.inputType and (InputType.TYPE_MASK_CLASS or InputType.TYPE_MASK_VARIATION)
        return when {
            hints.any { it in setOf("newpassword", "new-password", "newusername", "off") } -> null
            hints.any { it in setOf("onetimecode", "one-time-code", "smsotpcode", "otp", "totp") } -> Kind.CODE
            hints.any { it == "password" || it == "current-password" } ||
                input == (InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD) ||
                input == (InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD) -> Kind.PASSWORD
            hints.any { it == "username" || it == "emailaddress" || it == "email" } ||
                input == (InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS) -> Kind.USER
            else -> null
        }
    }
}
