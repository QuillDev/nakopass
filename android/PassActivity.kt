package bot.nako.pass

import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.os.SystemClock
import android.util.Base64
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.widget.FrameLayout
import android.window.OnBackInvokedDispatcher
import moe.quill.nativeui.BloodView
import moe.quill.platform.ApkInstaller
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

/** Holds the nakopass window and answers what the shared app in blood/app asks. */
class PassActivity : Activity() {
    private lateinit var view: BloodView
    private lateinit var root: FrameLayout
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private var cancel: CancellationSignal? = null
    private var resumed = false
    private var asking = false
    private var inSetup = false
    private var ticking: Runnable? = null

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val dark = isDark(resources.configuration)
        val fonts = File(filesDir, "fonts").apply { mkdirs() }
        for (name in listOf("Regular", "Medium", "SemiBold")) {
            assets.open("fonts/Inter-$name.ttf").use { from -> File(fonts, "Inter-$name.ttf").outputStream().use { from.copyTo(it) } }
        }
        view = BloodView(this, { bytes -> take(JSONObject(String(bytes))) }, false)
        val icon = assets.open("icon.png").use { Base64.encodeToString(it.readBytes(), Base64.NO_WRAP) }
        val version = packageManager.getPackageInfo(packageName, 0).versionName
        send(JSONObject().put("kind", "hello").put("version", version).put("icon", icon).put("fonts", fonts.path).put("dark", dark).put("cache", cacheDir.path))
        root = FrameLayout(this).apply {
            addView(view)
            setOnApplyWindowInsetsListener { v, insets ->
                if (Build.VERSION.SDK_INT >= 30) {
                    val edge = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                    v.setPadding(edge.left, edge.top, edge.right, edge.bottom)
                }
                insets
            }
        }
        setContentView(root)
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { back() }
        }
        if (Build.VERSION.SDK_INT >= 30) window.setDecorFitsSystemWindows(false)
        paint(dark)
    }

    private fun isDark(config: Configuration) = config.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES

    /** Colors what Android draws around the app. */
    private fun paint(dark: Boolean) {
        root.setBackgroundColor(Color.parseColor(if (dark) "#09090b" else "#fbfbfc"))
        if (Build.VERSION.SDK_INT >= 30) {
            val bars = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            window.insetsController?.setSystemBarsAppearance(if (dark) 0 else bars, bars)
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = if (dark) 0 else View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        }
    }

    override fun onConfigurationChanged(config: Configuration) {
        super.onConfigurationChanged(config)
        paint(isDark(config))
        send(JSONObject().put("kind", "theme").put("dark", isDark(config)))
    }

    private fun send(reply: JSONObject) = view.send(reply.toString().toByteArray())

    override fun onResume() {
        super.onResume()
        resumed = true
        inSetup = false
        refresh()
    }
    override fun onPause() { resumed = false; super.onPause() }

    // Coming back asks for a fingerprint again.
    override fun onStop() {
        if (!isChangingConfigurations && !inSetup) OpenVault.close()
        stopTicking()
        super.onStop()
    }
    override fun onDestroy() {
        cancel?.cancel()
        worker.shutdown()
        super.onDestroy()
    }

    /** The app decides what Back does. Android 16 no longer calls onBackPressed. */
    private fun back() = send(JSONObject().put("kind", "back"))
    @Deprecated("Only called before Android 13.")
    override fun onBackPressed() = back()

    /** Runs off the main thread. Losing the unlock always ends at the unlock screen. */
    private fun work(action: () -> JSONObject) {
        worker.execute {
            val reply = try { action() } catch (_: Locked) {
                OpenVault.close()
                OpenVault.locked(this)
            } catch (e: Refused) { JSONObject().put("kind", "error").put("error", e.message) } catch (_: Exception) {
                JSONObject().put("kind", "error").put("error", "Unexpected portal response.")
            }
            main.post { if (!isDestroyed) { send(reply); follow(reply) } }
        }
    }

    private fun refresh() {
        if (OpenVault.current(this) != null || UnlockKey.origin(this) == null) {
            return work { if (OpenVault.current(this) == null) OpenVault.locked(this) else OpenVault.list(this) }
        }
        if (!resumed || asking) return
        asking = true
        cancel = CancellationSignal().also { signal ->
            UnlockKey.open(this, "Unlock nakopass", signal) { opened ->
                asking = false
                if (opened is UnlockKey.Opened.Yes) OpenVault.hold(opened.session)
                work { if (OpenVault.current(this) == null) OpenVault.locked(this) else OpenVault.list(this) }
            }
        }
    }

    private fun take(ask: JSONObject) {
        val value = ask.getString("value")
        val selected = ask.getString("selected")
        val action = ask.getString("action")
        if (action != "copy") stopTicking()
        when (action) {
            "refresh" -> refresh()
            "submit" -> work { OpenVault.unlock(this, value); OpenVault.list(this).also { main.post { setup(false) } } }
            "connect" -> work {
                val origin = PortalClient.origin(value) ?: throw Refused("Enter a full HTTPS portal address.")
                if (origin != OpenVault.origin(this)) OpenVault.lock(this, origin)
                if (OpenVault.current(this) == null) OpenVault.locked(this) else OpenVault.list(this)
            }
            "lock" -> work { OpenVault.lock(this); OpenVault.locked(this) }
            "reveal_login" -> work { OpenVault.reveal(this, value) }
            "totp_login" -> work { JSONObject().put("kind", "totp").put("id", value).put("totp", OpenVault.code(this, value)) }
            "save_login" -> work { OpenVault.save(this, selected, JSONObject(value)); OpenVault.list(this, "Saved login") }
            "remove_login" -> work { OpenVault.removeLogin(this, value); OpenVault.list(this, "Deleted login") }
            "remove" -> work { OpenVault.removeKey(this, value); OpenVault.list(this, "Deleted passkey") }
            "copy" -> { copy(value); send(JSONObject().put("kind", "copied")) }
            "setup" -> { setup(true); send(JSONObject().put("kind", "copied")) }
            "install" -> worker.execute {
                val trouble = when (ApkInstaller.open(this, File(cacheDir, "update.apk"), value)) {
                    ApkInstaller.Result.OPENED -> null
                    ApkInstaller.Result.UNVERIFIED -> "Can't verify this update."
                    ApkInstaller.Result.NO_INSTALLER -> "Couldn't open the Android installer."
                }
                main.post { if (!isDestroyed) send(if (trouble == null) JSONObject().put("kind", "copied") else JSONObject().put("kind", "error").put("error", trouble)) }
            }
            "leave", "close" -> moveTaskToBack(true)
            else -> send(JSONObject().put("kind", "error").put("error", "That isn't available on Android."))
        }
    }

    private fun setup(asked: Boolean) {
        if (isDestroyed || (!asked && getSharedPreferences("setup", MODE_PRIVATE).getBoolean("done", false))) return
        inSetup = true
        startActivity(Intent(this, SetupActivity::class.java))
    }

    private fun copy(text: String) {
        val board = getSystemService(ClipboardManager::class.java)
        val clip = ClipData.newPlainText("", text)
        if (Build.VERSION.SDK_INT >= 33) clip.description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
        board.setPrimaryClip(clip)
        main.postDelayed({
            val now = board.primaryClip
            // Another app may own it by now, and Android hides it from us in the background.
            if (now != null && now.itemCount > 0 && now.getItemAt(0).text?.toString() == text) board.clearPrimaryClip()
        }, 30_000)
    }

    private fun stopTicking() { ticking?.let(main::removeCallbacks); ticking = null }

    /** Keeps an open login's one-time code current. */
    private fun follow(reply: JSONObject) {
        val secret = reply.optJSONObject("secret")
        val code = (secret ?: reply).optJSONObject("totp") ?: return
        countDown(secret?.getString("id") ?: reply.getString("id"), code)
    }
    private fun countDown(login: String, code: JSONObject) {
        stopTicking()
        val ends = SystemClock.elapsedRealtime() + code.getLong("remaining_ms")
        val tick = object : Runnable {
            override fun run() {
                val left = ends - SystemClock.elapsedRealtime()
                if (left > 0) {
                    send(JSONObject().put("kind", "tick").put("id", login).put("totp", code.put("remaining_ms", left)))
                    main.postDelayed(this, 1000)
                    return
                }
                val mine = this
                worker.execute {
                    val next = runCatching { OpenVault.code(this@PassActivity, login) }.getOrNull()
                    main.post {
                        if (ticking !== mine || isDestroyed) return@post
                        send(JSONObject().put("kind", "tick").put("id", login).put("totp", next ?: JSONObject.NULL))
                        if (next != null) countDown(login, next) else ticking = null
                    }
                }
            }
        }
        ticking = tick
        main.postDelayed(tick, 1000)
    }
}
