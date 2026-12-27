package bot.nako.pass

import android.app.Activity
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.text.SpannableString
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.autofill.AutofillManager
import android.view.inputmethod.InputMethodManager
import android.widget.*
import android.widget.LinearLayout.LayoutParams as Params

class SetupActivity : Activity() {
    private val prefs by lazy { getSharedPreferences("setup", MODE_PRIVATE) }
    private val manager by lazy { getSystemService(AutofillManager::class.java) }
    private val dark by lazy { resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES }
    private val ink by lazy { Color.parseColor(if (dark) "#ececef" else "#18181b") }
    private val muted by lazy { Color.parseColor(if (dark) "#9999a5" else "#686873") }
    private val surface by lazy { Color.parseColor(if (dark) "#17171b" else "#f1f1f4") }
    private val line by lazy { if (dark) 0x22ffffff else 0x16000000 }
    private val accent by lazy { Color.parseColor(if (dark) "#ec4899" else "#db2777") }
    private var page = 0
    private var awaitingSettings = false

    private fun dp(n: Int) = (n * resources.displayMetrics.density + .5f).toInt()
    private fun pill(color: Int) = GradientDrawable().apply { setColor(color); cornerRadius = dp(28).toFloat() }
    private fun label(value: String, size: Int, color: Int = ink, medium: Boolean = false) = TextView(this).apply {
        text = value
        textSize = size.toFloat()
        setTextColor(color)
        if (medium) typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        setLineSpacing(dp(3).toFloat(), 1f)
    }
    private fun button(value: String, primary: Boolean = false, action: () -> Unit) = Button(this).apply {
        text = value
        textSize = 15f
        isAllCaps = false
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        stateListAnimator = null
        background = if (primary) pill(Color.parseColor("#db2777")) else null
        setTextColor(if (primary) Color.WHITE else muted)
        setPadding(dp(12), 0, dp(12), 0)
        minimumWidth = 0
        minHeight = dp(48)
        setOnClickListener { action() }
    }

    // Register this client before asking which provider is selected. After a cold start,
    // Android can have the setting but no cached service for hasEnabledAutofillServices().
    private fun enabled() = manager?.let { it.isEnabled && it.hasEnabledAutofillServices() } == true

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.setBackgroundDrawableResource(if (dark) android.R.color.black else android.R.color.white)
        awaitingSettings = state?.getBoolean("settings") == true
        val saved = prefs.getInt("page", 2)
        show(if (enabled()) saved.coerceIn(3, 4) else 2)
    }

    override fun onSaveInstanceState(out: Bundle) {
        out.putBoolean("settings", awaitingSettings)
        super.onSaveInstanceState(out)
    }

    override fun onResume() {
        super.onResume()
        if (!enabled() && page != 2) show(2)
        if (awaitingSettings && enabled()) show(3)
        awaitingSettings = false
    }

    override fun onStop() {
        if (!isFinishing && !isChangingConfigurations) java.io.File(cacheDir, "unlock.away").writeText("")
        super.onStop()
    }

    private fun complete() {
        manager?.cancel()
        prefs.edit().putBoolean("done", true).remove("page").apply()
        finish()
    }

    private fun openSettings() {
        if (enabled()) return show(3)
        awaitingSettings = true
        val choice = Intent(Settings.ACTION_REQUEST_SET_AUTOFILL_SERVICE, Uri.parse("package:$packageName"))
        runCatching { startActivity(choice) }.onFailure {
            Toast.makeText(this, "Choose nakopass in Settings → Autofill", Toast.LENGTH_LONG).show()
        }
    }

    private fun show(step: Int) {
        page = step
        prefs.edit().putInt("page", step).apply()
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            isFocusableInTouchMode = true
            setBackgroundColor(Color.parseColor(if (dark) "#09090b" else "#fbfbfc"))
            setPadding(dp(24), dp(12), dp(24), dp(24))
            if (Build.VERSION.SDK_INT >= 35) setOnApplyWindowInsetsListener { v, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                v.setPadding(dp(24)+bars.left, dp(12)+bars.top, dp(24)+bars.right, dp(24)+bars.bottom)
                insets
            }
        }
        val header = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        if (step == 4) {
            header.addView(ImageView(this).apply { setImageResource(R.drawable.icon) }, Params(dp(34),dp(34)).apply { marginEnd=dp(10) })
        } else {
            header.addView(button("←") { if (step == 3) show(2) else finish() }.apply {
                contentDescription = "Back"
                textSize = 22f
                setTextColor(ink)
            }, Params(dp(48),dp(48)).apply { marginStart = -dp(12) })
        }
        header.addView(label("",17,ink,true).apply {
            text = SpannableString("nakopass").apply { setSpan(ForegroundColorSpan(accent),0,2,Spanned.SPAN_EXCLUSIVE_EXCLUSIVE) }
        }, Params(0, -2, 1f))
        if (step < 4) header.addView(button("Skip") { complete() })
        root.addView(header, Params(-1,dp(48)))
        val body = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0,dp(if (resources.configuration.screenHeightDp < 730) 28 else 62),0,dp(20))
        }
        root.addView(ScrollView(this).apply { addView(body) }, Params(-1,0,1f))
        val steps = LinearLayout(this).apply { gravity = Gravity.CENTER }
        for (i in 1..4) steps.addView(View(this).apply { background = pill(if (i <= step) accent else line) },
            Params(dp(if (step == i) 22 else 6),dp(5)).apply { marginEnd=dp(5) })
        steps.contentDescription = "Step $step of 4"
        root.addView(steps, Params(-1,dp(36)))
        val title = when (step) { 2 -> "Set up autofill"; 3 -> "Try autofill"; else -> "You’re all set" }
        body.addView(label(title,30,ink,true).apply { letterSpacing = -.035f })
        val copy = label(when (step) {
            2 -> "Let nakopass suggest saved logins in linked Android apps."
            3 -> "Tap Email, then choose Demo login. This example uses made-up details."
            else -> "Tap a username or password field to see matching logins."
        },15,muted)
        body.addView(copy, Params(-1,-2).apply { topMargin=dp(12); bottomMargin=dp(24) })
        fun row(marker: String, text: String) {
            val horizontal = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
            horizontal.addView(label(marker,14,if (step==4) accent else ink,true).apply {
                gravity = Gravity.CENTER
                background = pill(surface)
            }, Params(dp(29),dp(29)).apply { marginEnd=dp(14) })
            horizontal.addView(label(text,15), Params(0,-2,1f))
            body.addView(horizontal, Params(-1,dp(72)))
        }
        fun rule() = body.addView(View(this).apply { setBackgroundColor(line) },Params(-1,1))
        when (step) {
            2 -> {
                row("1","Open the autofill settings.")
                rule()
                row("2","Select nakopass and confirm.")
                rule()
                row("3","Return here to try it out.")
                root.addView(button(if (enabled()) "Try autofill" else "Open Android settings ↗",true) { openSettings() })
            }
            3 -> {
                val next = button("Continue →",true) { show(4) }.apply { isEnabled = false; alpha = .45f }
                root.addView(next)
                fun field(name: String, hintText: String, kind: String, input: Int) = EditText(this).apply {
                    body.addView(label(name,13,ink,true))
                    hint = hintText
                    inputType = input
                    isSingleLine = true
                    isSaveEnabled = false
                    setAutofillHints(kind)
                    importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_YES
                    setTextColor(ink)
                    setHintTextColor(muted)
                    setPadding(dp(16),0,dp(16),0)
                    textSize = 14f
                    background = pill(surface)
                    body.addView(this, Params(-1,dp(48)).apply { topMargin=dp(8); bottomMargin=dp(18) })
                }
                val user = field("Email","Email address",View.AUTOFILL_HINT_USERNAME,InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS)
                val pass = field("Password","Password",View.AUTOFILL_HINT_PASSWORD,InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
                val watcher = object : android.text.TextWatcher {
                    override fun beforeTextChanged(s:CharSequence?, a:Int,b:Int,c:Int) = Unit
                    override fun onTextChanged(s:CharSequence?, a:Int,b:Int,c:Int) = Unit
                    override fun afterTextChanged(s:android.text.Editable?) {
                        if (user.text.toString()!=DEMO_EMAIL || pass.text.toString()!=DEMO_PASSWORD) return
                        copy.text = "Both fields are filled. Nothing was saved."
                        next.isEnabled = true
                        next.alpha = 1f
                        user.isEnabled = false
                        pass.isEnabled = false
                        getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(root.windowToken,0)
                    }
                }
                user.addTextChangedListener(watcher)
                pass.addTextChangedListener(watcher)
            }
            else -> {
                row("✓", "Vault connected")
                rule()
                row("✓", "Autofill enabled")
                root.addView(button("Open vault →",true) { complete() })
            }
        }
        setContentView(root)
        root.requestFocus()
        if (Build.VERSION.SDK_INT >= 30) {
            val mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            window.insetsController?.setSystemBarsAppearance(if (dark) 0 else mask,mask)
        }
    }
}
