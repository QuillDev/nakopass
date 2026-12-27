package bot.nako.pass

import android.app.Activity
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
import android.widget.TextView
import android.widget.Toast
import java.util.concurrent.Executors

internal fun Context.acceptsSigner(pkg: String, signer: String): Boolean {
    val known = getSharedPreferences("trusted-apps", Context.MODE_PRIVATE).getString(pkg, null)
    return known == null || known == signer
}

@Suppress("DEPRECATION")
class AutofillAuthActivity : Activity() {
    private val executor = Executors.newSingleThreadExecutor()
    private lateinit var target: FillTarget
    private lateinit var signingKey: String
    @Volatile private var opened: PortalSession? = null
    private val cancel = android.os.CancellationSignal()
    private val userId by lazy { intent.getParcelableExtra<AutofillId>("user") }
    private val passwordId by lazy { intent.getParcelableExtra<AutofillId>("password") }
    private val otpId by lazy { intent.getParcelableExtra<AutofillId>("otp") }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        target = FillTarget(intent.getStringExtra("package") ?: return finish())
        signingKey = intent.getStringExtra("signer") ?: return finish()
        if (PortalClient.readSession(this) != null) return buildPickerUi()
        UnlockKey.open(this, "Fill with nakopass", cancel) { result ->
            if (isDestroyed || isFinishing) return@open
            when (result) {
                is UnlockKey.Opened.Yes -> { opened = result.session; buildPickerUi() }
                UnlockKey.Opened.No -> finish()
                // Only the master password helps now, and the app asks for that.
                UnlockKey.Opened.Gone -> { startActivity(Intent(this, PassActivity::class.java)); finish() }
            }
        }
    }

    private fun session(): PortalSession {
        check(signer(target.pkg) == signingKey && acceptsSigner(target.pkg, signingKey))
        val session = requireNotNull(opened ?: PortalClient.readSession(this))
        check(session.origin == intent.getStringExtra("origin"))
        return session
    }

    override fun onDestroy() {
        cancel.cancel()
        opened = null
        executor.shutdownNow()
        super.onDestroy()
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    private fun isDark(): Boolean =
        (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    private fun buildPickerUi() {
        val dark = isDark()
        val bgColor = if (dark) Color.parseColor("#09090B") else Color.parseColor("#FBFBFC")
        val surfaceColor = if (dark) Color.parseColor("#17171B") else Color.parseColor("#F1F1F4")
        val textColor = if (dark) Color.parseColor("#ECECEF") else Color.parseColor("#18181B")
        val mutedColor = if (dark) Color.parseColor("#8E8E99") else Color.parseColor("#6B6B76")
        val borderColor = if (dark) Color.argb(20, 255, 255, 255) else Color.argb(20, 0, 0, 0)
        val borderStrongColor = if (dark) Color.argb(36, 255, 255, 255) else Color.argb(36, 0, 0, 0)
        val pinkColor = Color.parseColor("#DB2777")
        val mediumTypeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)

        val root = LinearLayout(this).apply {
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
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

        root.addView(TextView(this).apply {
            text = "Fill in ${target.pkg}"
            setTextColor(textColor)
            textSize = 16f
            setPadding(0, dp(4), 0, dp(16))
        })
        val searchBox = EditText(this).apply {
            hint = "Search matching logins"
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
                item.folder?.let { parts.add(it) }
                if (otpId != null) parts.add("OTP")
                subTv.text = parts.joinToString(" · ").ifBlank { "Saved login" }
                return row
            }
        }

        val listView = ListView(this).apply {
            filterTouchesWhenObscured = true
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
                choose(chosen)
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
            val logins = runCatching {
                session().matches(target, otpId != null, passwordId != null)
            }.getOrNull()
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                spinner.visibility = View.GONE
                if (logins == null) {
                    statusView.text = "Could not load matches. Open nakopass and try again."
                    return@runOnUiThread
                }
                allItems = logins
                applyFilter(searchBox.text.toString())
            }
        }
    }

    private fun choose(login: VaultLogin) {
        val pins = getSharedPreferences("trusted-apps", Context.MODE_PRIVATE)
        if (pins.getString(target.pkg, null) == signingKey) {
            fill(login)
            return
        }
        android.app.AlertDialog.Builder(this)
            .setTitle("Trust this app?")
            .setMessage("Only continue if you recognize ${target.pkg}. nakopass will remember its signing key and fill this login.")
            .setPositiveButton("Trust and fill") { _, _ -> fill(login) }
            .setNegativeButton("Cancel") { _, _ -> finish() }
            .setOnCancelListener { finish() }
            .show()
    }

    private fun fill(login: VaultLogin) {
        executor.execute {
            val data = runCatching {
                val session = session()
                val otp = otpId != null
                check(login in session.matches(target, otp, passwordId != null))
                val result = Dataset.Builder(presentation("nakopass", target.pkg))
                if (otp) {
                    val code = requireNotNull(session.reveal(login.id, true)?.stringOrNull("code"))
                    result.setValue(otpId!!, AutofillValue.forText(code))
                } else {
                    userId?.let { id -> login.username?.let { result.setValue(id, AutofillValue.forText(it)) } }
                    passwordId?.let { id ->
                        val row = requireNotNull(session.reveal(login.id, false))
                        check(row.stringOrNull("username") == login.username)
                        val value = requireNotNull(row.stringOrNull("password"))
                        result.setValue(id, AutofillValue.forText(value))
                    }
                }
                if (passwordId != null || otp) check(login in session.matches(target, otp, passwordId != null))
                check(session.sameAccount(session()))
                result.build()
            }.getOrNull()
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                if (data == null || signer(target.pkg) != signingKey || !acceptsSigner(target.pkg, signingKey)) {
                    Toast.makeText(this, "Could not verify this login. Try again.", Toast.LENGTH_SHORT).show()
                } else {
                    getSharedPreferences("trusted-apps", MODE_PRIVATE).edit().putString(target.pkg, signingKey).apply()
                    setResult(RESULT_OK, Intent().putExtra(AutofillManager.EXTRA_AUTHENTICATION_RESULT, data))
                }
                finish()
            }
        }
    }
}
