package bot.nako.pass

import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.PersistableBundle
import android.service.autofill.Dataset
import android.text.Editable
import android.text.SpannableString
import android.text.Spanned
import android.text.TextWatcher
import android.text.style.ForegroundColorSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.Window
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.view.autofill.AutofillId
import android.view.autofill.AutofillManager
import android.view.autofill.AutofillValue
import android.widget.BaseAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.ProgressBar
import android.widget.RemoteViews
import android.widget.TextView
import android.widget.Toast
import java.util.concurrent.Executors

class AutofillAuthActivity : Activity() {
    companion object {
        private const val EXTRA_MODE = "mode"
        private const val EXTRA_LOGIN_ID = "login_id"
        private const val EXTRA_USERNAME_ID = "username_id"
        private const val EXTRA_PASSWORD_ID = "password_id"
        private const val EXTRA_OTP_ID = "otp_id"
        private const val EXTRA_OTP_FOCUSED = "otp_focused"
        private const val EXTRA_WEB_DOMAIN = "web_domain"
        private const val EXTRA_PACKAGE_NAME = "package_name"
        private const val MODE_FILL = "fill"
        private const val MODE_PICK = "pick"

        fun fillIntent(context: Context, loginId: String, parsed: ParsedScreen): Intent =
            Intent(context, AutofillAuthActivity::class.java).apply {
                putExtra(EXTRA_MODE, MODE_FILL)
                putExtra(EXTRA_LOGIN_ID, loginId)
                putTargetExtras(parsed)
            }

        fun pickIntent(context: Context, parsed: ParsedScreen): Intent =
            Intent(context, AutofillAuthActivity::class.java).apply {
                putExtra(EXTRA_MODE, MODE_PICK)
                putTargetExtras(parsed)
            }

        private fun Intent.putTargetExtras(parsed: ParsedScreen) {
            parsed.usernameId?.let { putExtra(EXTRA_USERNAME_ID, it) }
            parsed.passwordId?.let { putExtra(EXTRA_PASSWORD_ID, it) }
            parsed.otpId?.let { putExtra(EXTRA_OTP_ID, it) }
            putExtra(EXTRA_OTP_FOCUSED, parsed.isOtpFocused)
            parsed.webDomain?.let { putExtra(EXTRA_WEB_DOMAIN, it) }
            parsed.packageName?.let { putExtra(EXTRA_PACKAGE_NAME, it) }
        }
    }

    private val executor = Executors.newSingleThreadExecutor()
    private var usernameId: AutofillId? = null
    private var passwordId: AutofillId? = null
    private var otpId: AutofillId? = null
    private var otpFocused: Boolean = false
    private var webDomain: String? = null
    private var targetPkg: String? = null

    @Suppress("DEPRECATION")
    private fun getAutofillIdExtra(key: String): AutofillId? =
        if (Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableExtra(key, AutofillId::class.java)
        } else {
            intent.getParcelableExtra(key)
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestWindowFeature(Window.FEATURE_NO_TITLE)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)

        usernameId = getAutofillIdExtra(EXTRA_USERNAME_ID)
        passwordId = getAutofillIdExtra(EXTRA_PASSWORD_ID)
        otpId = getAutofillIdExtra(EXTRA_OTP_ID)
        otpFocused = intent.getBooleanExtra(EXTRA_OTP_FOCUSED, false)
        webDomain = intent.getStringExtra(EXTRA_WEB_DOMAIN)
        targetPkg = intent.getStringExtra(EXTRA_PACKAGE_NAME)

        val mode = intent.getStringExtra(EXTRA_MODE)
        val loginId = intent.getStringExtra(EXTRA_LOGIN_ID)
        if (mode == MODE_FILL && !loginId.isNullOrBlank()) {
            window.setBackgroundDrawableResource(android.R.color.transparent)
            revealAndReturn(loginId)
        } else {
            buildPickerUi()
        }
    }

    override fun onDestroy() {
        executor.shutdownNow()
        super.onDestroy()
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    private fun isDark(): Boolean =
        (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    @Suppress("DEPRECATION")
    private fun buildPickerUi() {
        val dark = isDark()
        // Exact nako-rune-ui palette tokens (theme.rs)
        val bgColor = if (dark) Color.parseColor("#09090B") else Color.parseColor("#FBFBFC")
        val surfaceColor = if (dark) Color.parseColor("#17171B") else Color.parseColor("#F1F1F4")
        val textColor = if (dark) Color.parseColor("#ECECEF") else Color.parseColor("#18181B")
        val mutedColor = if (dark) Color.parseColor("#8E8E99") else Color.parseColor("#6B6B76")
        val borderColor = if (dark) Color.argb(20, 255, 255, 255) else Color.argb(20, 0, 0, 0)
        val borderStrongColor = if (dark) Color.argb(36, 255, 255, 255) else Color.argb(36, 0, 0, 0)
        val pinkColor = Color.parseColor("#DB2777")
        val mediumTypeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(bgColor)
            setPadding(dp(18), dp(16), dp(18), dp(12))
            if (Build.VERSION.SDK_INT >= 35) {
                setOnApplyWindowInsetsListener { view, insets ->
                    val safe = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                    view.setPadding(safe.left + dp(18), safe.top + dp(16), safe.right + dp(18), safe.bottom + dp(12))
                    insets
                }
            }
        }

        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, 0, 0, dp(14))
        }
        val logoView = ImageView(this).apply {
            setImageResource(R.drawable.icon)
            background = GradientDrawable().apply {
                setColor(bgColor)
                cornerRadius = dp(9).toFloat()
            }
            clipToOutline = true
            layoutParams = LinearLayout.LayoutParams(dp(34), dp(34)).apply {
                marginEnd = dp(10)
            }
        }
        val titleView = TextView(this).apply {
            text = SpannableString("nakopass").apply {
                setSpan(ForegroundColorSpan(Color.parseColor("#EC4899")), 0, 2, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            setTextColor(textColor)
            textSize = 16f
            typeface = mediumTypeface
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val cancelBtn = Button(this).apply {
            text = "Cancel"
            isAllCaps = false
            textSize = 13f
            typeface = mediumTypeface
            setTextColor(textColor)
            minimumHeight = dp(40)
            minimumWidth = 0
            setPadding(dp(14), dp(7), dp(14), dp(7))
            stateListAnimator = null
            background = GradientDrawable().apply {
                setColor(surfaceColor)
                setStroke(dp(1), borderStrongColor)
                cornerRadius = dp(999).toFloat()
            }
            setOnClickListener {
                setResult(RESULT_CANCELED)
                finish()
            }
        }
        header.addView(logoView)
        header.addView(titleView)
        header.addView(cancelBtn)
        root.addView(header)

        val searchBox = EditText(this).apply {
            hint = "Search logins"
            setCompoundDrawablesRelativeWithIntrinsicBounds(R.drawable.search, 0, 0, 0)
            compoundDrawableTintList = ColorStateList.valueOf(mutedColor)
            compoundDrawablePadding = dp(9)
            setTextColor(textColor)
            setHintTextColor(mutedColor)
            textSize = 14f
            isSingleLine = true
            setPadding(dp(16), dp(10), dp(16), dp(10))
            background = GradientDrawable().apply {
                setColor(surfaceColor)
                setStroke(dp(1), borderColor)
                cornerRadius = dp(999).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                bottomMargin = dp(12)
            }
        }
        root.addView(searchBox)

        val statusView = TextView(this).apply {
            text = "Loading logins…"
            setTextColor(mutedColor)
            textSize = 13f
            setPadding(dp(4), dp(8), dp(4), dp(8))
        }
        root.addView(statusView)

        val spinner = ProgressBar(this).apply {
            indeterminateTintList = ColorStateList.valueOf(pinkColor)
            layoutParams = LinearLayout.LayoutParams(dp(26), dp(26)).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                topMargin = dp(12)
            }
        }
        root.addView(spinner)

        var allItems: List<VaultLogin> = emptyList()
        var shownItems: List<VaultLogin> = emptyList()

        val adapter = object : BaseAdapter() {
            override fun getCount(): Int = shownItems.size
            override fun getItem(position: Int): VaultLogin = shownItems[position]
            override fun getItemId(position: Int): Long = position.toLong()
            override fun getView(position: Int, convertView: View?, parent: ViewGroup?): View {
                val item = shownItems[position]
                val row = convertView ?: layoutInflater.inflate(R.layout.autofill_item, parent, false).apply {
                    setPadding(0, dp(8), 0, dp(8))
                    minimumHeight = dp(58)
                    findViewById<ImageView>(R.id.autofill_icon).apply {
                        setImageResource(R.drawable.lock)
                        imageTintList = ColorStateList.valueOf(mutedColor)
                        contentDescription = null
                        layoutParams = LinearLayout.LayoutParams(dp(18), dp(18)).apply { marginEnd = dp(9) }
                    }
                }
                val titleTv = row.findViewById<TextView>(R.id.autofill_title)
                val subTv = row.findViewById<TextView>(R.id.autofill_subtitle)
                titleTv.setTextColor(textColor)
                subTv.setTextColor(mutedColor)
                subTv.alpha = 1f
                titleTv.text = item.label
                val parts = ArrayList<String>(3)
                item.username?.takeIf { it.isNotBlank() }?.let { parts.add(it) }
                item.primarySite()?.let { parts.add(it) }
                if (item.hasTotp) parts.add("OTP")
                subTv.text = parts.joinToString(" · ").ifBlank { "Saved login" }
                return row
            }
        }

        val listView = ListView(this).apply {
            this.adapter = adapter
            divider = ColorDrawable(borderColor)
            dividerHeight = 1
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
            setOnItemClickListener { _, _, position, _ ->
                val chosen = shownItems.getOrNull(position) ?: return@setOnItemClickListener
                statusView.visibility = View.VISIBLE
                statusView.text = "Filling ${chosen.label}…"
                spinner.visibility = View.VISIBLE
                isEnabled = false
                revealAndReturn(chosen.id)
            }
        }
        root.addView(listView)
        setContentView(root)
        if (Build.VERSION.SDK_INT >= 30) {
            val bars = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            window.insetsController?.setSystemBarsAppearance(if (dark) 0 else bars, bars)
        } else {
            window.statusBarColor = bgColor
            window.navigationBarColor = bgColor
            if (!dark) window.decorView.systemUiVisibility =
                View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        }

        fun applyFilter(rawQuery: String) {
            val q = rawQuery.trim().lowercase()
            shownItems = if (q.isEmpty()) {
                allItems
            } else {
                allItems.filter { login ->
                    login.label.lowercase().contains(q) ||
                        (login.username?.lowercase()?.contains(q) == true) ||
                        login.uris.any { it.lowercase().contains(q) } ||
                        (login.folder?.lowercase()?.contains(q) == true)
                }
            }
            adapter.notifyDataSetChanged()
            statusView.visibility = if (shownItems.isEmpty()) View.VISIBLE else View.GONE
            if (shownItems.isEmpty()) statusView.text = "No matching logins"
        }

        searchBox.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = applyFilter(s?.toString().orEmpty())
            override fun afterTextChanged(s: Editable?) = Unit
        })

        executor.execute {
            val logins = PortalClient.listLogins(this)
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                spinner.visibility = View.GONE
                if (logins == null) {
                    statusView.text = "Could not load logins from portal. Open nakopass to reconnect."
                    return@runOnUiThread
                }
                val matchedIds = PortalClient.matchLogins(logins, webDomain, targetPkg).map { it.id }.toSet()
                allItems = logins.sortedWith(compareByDescending<VaultLogin> { matchedIds.contains(it.id) }.thenBy { it.label.lowercase() })
                applyFilter(searchBox.text?.toString().orEmpty())
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun revealAndReturn(loginId: String) {
        executor.execute {
            val secret = PortalClient.revealLogin(this, loginId)
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                if (secret == null) {
                    Toast.makeText(this, "Could not load login from nakopass", Toast.LENGTH_SHORT).show()
                    setResult(RESULT_CANCELED)
                    finish()
                    return@runOnUiThread
                }

                val presentation = RemoteViews(packageName, R.layout.autofill_item).apply {
                    setTextViewText(R.id.autofill_title, secret.username ?: "nakopass")
                    setTextViewText(R.id.autofill_subtitle, "Filled by nakopass")
                }
                val datasetBuilder = Dataset.Builder(presentation)
                var hasAnyValue = false

                if (otpFocused && otpId != null && !secret.totpCode.isNullOrBlank()) {
                    datasetBuilder.setValue(otpId!!, AutofillValue.forText(secret.totpCode))
                    hasAnyValue = true
                } else {
                    if (usernameId != null && !secret.username.isNullOrBlank()) {
                        datasetBuilder.setValue(usernameId!!, AutofillValue.forText(secret.username))
                        hasAnyValue = true
                    }
                    if (passwordId != null && !secret.password.isNullOrEmpty()) {
                        datasetBuilder.setValue(passwordId!!, AutofillValue.forText(secret.password))
                        hasAnyValue = true
                    }
                    if (otpId != null && !secret.totpCode.isNullOrBlank()) {
                        datasetBuilder.setValue(otpId!!, AutofillValue.forText(secret.totpCode))
                        hasAnyValue = true
                    } else if (!secret.totpCode.isNullOrBlank()) {
                        copySensitiveOtp(secret.totpCode)
                    }
                }

                if (!hasAnyValue) {
                    setResult(RESULT_CANCELED)
                    finish()
                    return@runOnUiThread
                }

                val reply = Intent().putExtra(AutofillManager.EXTRA_AUTHENTICATION_RESULT, datasetBuilder.build())
                setResult(RESULT_OK, reply)
                finish()
            }
        }
    }

    private fun copySensitiveOtp(code: String) {
        try {
            val clipboard = getSystemService(ClipboardManager::class.java) ?: return
            val clip = ClipData.newPlainText("OTP", code)
            if (Build.VERSION.SDK_INT >= 33) {
                clip.description.extras = PersistableBundle().apply {
                    putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                }
            }
            clipboard.setPrimaryClip(clip)
            Toast.makeText(this, "OTP copied", Toast.LENGTH_SHORT).show()
        } catch (_: Exception) {
            /* ignore clipboard failure */
        }
    }
}
