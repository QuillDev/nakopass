package bot.nako.pass

import android.app.assist.AssistStructure
import android.os.Build
import android.text.InputType
import android.view.View
import android.view.autofill.AutofillId
import java.net.URI

data class ParsedScreen(
    val packageName: String?,
    val webDomain: String?,
    val usernameId: AutofillId?,
    val passwordId: AutofillId?,
    val otpId: AutofillId?,
    val focusedId: AutofillId?,
    val isOtpFocused: Boolean,
    val usernameValue: String?,
    val passwordValue: String?,
) {
    fun allTargetIds(): List<AutofillId> = listOfNotNull(usernameId, passwordId, otpId).distinct()
    fun hasFillableFields(): Boolean = usernameId != null || passwordId != null || otpId != null
}

object AssistParser {
    private val OTP_RE = Regex(
        "(?:^|[^a-z])(otp|totp|2fa|mfa|passcode|one[-_\\s]?time|verification[-_\\s]?code|auth(?:enticator)?[-_\\s]?code|security[-_\\s]?code|sms[-_\\s]?code)(?:$|[^a-z])",
        RegexOption.IGNORE_CASE,
    )
    private val OTP_EXCLUDE_RE = Regex("(?:zip|postal|coupon|promo|referral|discount|gift|cvv|cvc|card|country|area|phone|invite)", RegexOption.IGNORE_CASE)
    private val USER_RE = Regex("(?:user(?:name)?|e-?mail|login|account|identifier|member|sign[-_\\s]?in|acct|userid)", RegexOption.IGNORE_CASE)
    private val PASS_RE = Regex("(?:pass(?:word|phrase)?|pwd|current-password|new-password)", RegexOption.IGNORE_CASE)
    private val SEARCH_RE = Regex("(?:search|query|filter|find|url_bar|location_bar|omnibox)", RegexOption.IGNORE_CASE)
    private val URL_BAR_RE = Regex("(?:url_bar|url_field|mozac_browser_toolbar_url_view|location_bar|omnibox|address_bar)", RegexOption.IGNORE_CASE)

    private data class CandidateField(
        val id: AutofillId,
        val kind: Kind,
        val focused: Boolean,
        val value: String?,
    )

    private enum class Kind { USERNAME, PASSWORD, OTP, TEXT }

    fun parse(structure: AssistStructure): ParsedScreen {
        val activityPkg = structure.activityComponent?.packageName?.ifBlank { null }
        var fallbackPkg: String? = null
        var webDomain: String? = null
        var urlBarDomain: String? = null
        val fields = ArrayList<CandidateField>()

        fun visit(node: AssistStructure.ViewNode) {
            if (fallbackPkg == null && !node.idPackage.isNullOrBlank()) {
                fallbackPkg = node.idPackage
            }
            if (!node.webDomain.isNullOrBlank()) {
                webDomain = node.webDomain!!.trim().lowercase()
            }
            if (urlBarDomain == null && node.idEntry != null && URL_BAR_RE.containsMatchIn(node.idEntry!!)) {
                val rawUrl = node.text?.toString()?.trim() ?: node.autofillValue?.takeIf { it.isText }?.textValue?.toString()?.trim()
                if (!rawUrl.isNullOrBlank()) {
                    urlBarDomain = extractDomainFromUrlBar(rawUrl)
                }
            }

            val id = node.autofillId
            if (id != null && node.visibility == View.VISIBLE && node.isEnabled) {
                val kind = classifyNode(node)
                if (kind != null) {
                    val value = readNodeText(node)
                    fields.add(CandidateField(id, kind, node.isFocused, value))
                }
            }

            val count = node.childCount
            for (i in 0 until count) {
                visit(node.getChildAt(i))
            }
        }

        for (i in 0 until structure.windowNodeCount) {
            val root = structure.getWindowNodeAt(i).rootViewNode ?: continue
            visit(root)
        }

        val pkg = activityPkg ?: fallbackPkg
        val resolvedDomain = webDomain ?: if (PortalClient.isBrowserPackage(pkg)) urlBarDomain else null

        val focusedField = fields.firstOrNull { it.focused }
        val otpField = fields.firstOrNull { it.kind == Kind.OTP && it.focused }
            ?: fields.firstOrNull { it.kind == Kind.OTP }
        val passwordField = fields.firstOrNull { it.kind == Kind.PASSWORD && it.focused }
            ?: fields.firstOrNull { it.kind == Kind.PASSWORD }

        var usernameField = fields.firstOrNull { it.kind == Kind.USERNAME && it.focused }
            ?: fields.firstOrNull { it.kind == Kind.USERNAME }
        if (usernameField == null && passwordField != null) {
            val pwIdx = fields.indexOf(passwordField)
            for (i in pwIdx - 1 downTo 0) {
                if (fields[i].kind == Kind.TEXT) {
                    usernameField = fields[i]
                    break
                }
            }
        }

        val isOtpFocused = focusedField != null && focusedField.id == otpField?.id
        return ParsedScreen(
            packageName = pkg,
            webDomain = resolvedDomain,
            usernameId = usernameField?.id,
            passwordId = passwordField?.id,
            otpId = otpField?.id,
            focusedId = focusedField?.id,
            isOtpFocused = isOtpFocused,
            usernameValue = usernameField?.value?.trim()?.ifEmpty { null },
            passwordValue = passwordField?.value?.ifEmpty { null },
        )
    }

    private fun extractDomainFromUrlBar(raw: String): String? {
        val clean = raw.trim().substringBefore(' ')
        if (clean.isEmpty() || !clean.contains('.')) return null
        val withScheme = if (clean.contains("://")) clean else "https://$clean"
        return runCatching { URI(withScheme).host?.lowercase()?.trimEnd('.') }.getOrNull()?.ifBlank { null }
    }

    private fun readNodeText(node: AssistStructure.ViewNode): String? {
        val av = node.autofillValue
        if (av != null && av.isText) return av.textValue.toString()
        return node.text?.toString()
    }

    private fun htmlAttrs(node: AssistStructure.ViewNode): Map<String, String> {
        val attrs = node.htmlInfo?.attributes ?: return emptyMap()
        val map = HashMap<String, String>(attrs.size)
        for (pair in attrs) {
            val k = pair.first?.lowercase() ?: continue
            map[k] = pair.second ?: ""
        }
        return map
    }

    private fun isEditableField(node: AssistStructure.ViewNode, htmlTag: String?, htmlType: String?): Boolean {
        if (htmlTag == "input") {
            return htmlType !in setOf("hidden", "submit", "button", "checkbox", "radio", "file", "image", "reset", "range", "color")
        }
        val cls = node.className ?: ""
        if (cls.contains("EditText", ignoreCase = true) || cls.contains("AutoCompleteTextView", ignoreCase = true)) {
            return true
        }
        return node.autofillType == View.AUTOFILL_TYPE_TEXT && (node.inputType != InputType.TYPE_NULL || !node.autofillHints.isNullOrEmpty())
    }

    private fun isPasswordInputType(inputType: Int): Boolean {
        val cls = inputType and InputType.TYPE_MASK_CLASS
        val variation = inputType and InputType.TYPE_MASK_VARIATION
        if (cls == InputType.TYPE_CLASS_TEXT) {
            return variation == InputType.TYPE_TEXT_VARIATION_PASSWORD ||
                variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD ||
                variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
        }
        if (cls == InputType.TYPE_CLASS_NUMBER) {
            return variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD
        }
        return false
    }

    private fun isEmailInputType(inputType: Int): Boolean {
        val cls = inputType and InputType.TYPE_MASK_CLASS
        val variation = inputType and InputType.TYPE_MASK_VARIATION
        return cls == InputType.TYPE_CLASS_TEXT && (
            variation == InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS ||
                variation == InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS
            )
    }

    private fun classifyNode(node: AssistStructure.ViewNode): Kind? {
        val htmlTag = node.htmlInfo?.tag?.lowercase()
        val attrs = htmlAttrs(node)
        val htmlType = attrs["type"]?.lowercase()
        if (!isEditableField(node, htmlTag, htmlType)) return null

        val hints = node.autofillHints?.map { it.lowercase() } ?: emptyList()
        val ac = attrs["autocomplete"]?.lowercase() ?: ""
        val combined = buildString {
            node.idEntry?.let { append(it).append(' ') }
            node.hint?.let { append(it).append(' ') }
            node.contentDescription?.let { append(it).append(' ') }
            attrs["name"]?.let { append(it).append(' ') }
            attrs["id"]?.let { append(it).append(' ') }
            attrs["placeholder"]?.let { append(it).append(' ') }
            attrs["aria-label"]?.let { append(it).append(' ') }
            append(ac)
        }

        if (SEARCH_RE.containsMatchIn(combined) && htmlType != "password" && !isPasswordInputType(node.inputType)) {
            return null
        }

        val isOtpHint = hints.any { it.contains("otp") || it == "one-time-code" } || ac.contains("one-time-code")
        if (isOtpHint || (!OTP_EXCLUDE_RE.containsMatchIn(combined) && OTP_RE.containsMatchIn(combined))) {
            return Kind.OTP
        }

        val isPasswordHint = hints.any {
            it == View.AUTOFILL_HINT_PASSWORD || it == "newpassword" || it == "current-password" || it == "new-password"
        } || ac.contains("password")
        if (isPasswordHint || htmlType == "password" || isPasswordInputType(node.inputType) || PASS_RE.containsMatchIn(combined)) {
            return Kind.PASSWORD
        }

        val isUsernameHint = hints.any {
            it == View.AUTOFILL_HINT_USERNAME || it == View.AUTOFILL_HINT_EMAIL_ADDRESS || it == "newusername" || it == "email"
        } || ac.contains("username") || ac.contains("email") || ac.contains("webauthn")
        if (isUsernameHint || htmlType == "email" || isEmailInputType(node.inputType) || USER_RE.containsMatchIn(combined)) {
            return Kind.USERNAME
        }

        if (Build.VERSION.SDK_INT >= 26 && node.autofillType == View.AUTOFILL_TYPE_TEXT) {
            return Kind.TEXT
        }
        return null
    }
}
