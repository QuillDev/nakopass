package bot.nako.pass

import android.content.Intent
import android.os.Bundle
import android.system.Os
import android.view.WindowManager
import dev.rune.RuneActivity
import java.io.File

class PassActivity : RuneActivity() {
    private var updates: AppUpdate? = null
    private val unlock = UnlockHost(this)
    internal val inFront get() = resumed && !isFinishing && !isDestroyed

    override fun onCreate(savedInstanceState: Bundle?) {
        // Point Rust temp_dir() at Android's private cache before Rune loads the cdylib.
        Os.setenv("TMPDIR", cacheDir.absolutePath, true)
        super.onCreate(savedInstanceState)
        // Left behind if the app died between writing and reading it.
        PortalClient.takeHandoff(this)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        updates = AppUpdate(this).apply { startWatching() }
        // The app may have asked before this started watching.
        unlock.take()
    }

    // Sign-in can finish while the browser is still in front. Keep the request until resume.
    private var resumed = false
    private var inSetup = false

    override fun onResume() {
        super.onResume()
        resumed = true
        inSetup = false
        showSetupIfReady()
        unlock.resume()
    }

    fun answerUnlock() { if (!isDestroyed) unlock.take() }

    override fun onPause() {
        resumed = false
        super.onPause()
    }

    fun showSetupIfReady() {
        if (!resumed || isFinishing || isDestroyed) return
        val file = File(cacheDir, "setup.request")
        if (!file.isFile) return
        val request = runCatching { file.readText() }.getOrNull() ?: return
        if (!file.delete()) return
        val prefs = getSharedPreferences("setup", MODE_PRIVATE)
        if (request == "reset") {
            prefs.edit().clear().apply()
            return
        }
        if (request == "manual" || !prefs.getBoolean("done", false)) {
            inSetup = true
            startActivity(Intent(this, SetupActivity::class.java))
        }
    }

    // Coming back asks for a fingerprint again.
    override fun onStop() {
        // Setup is part of the app, and notes for itself when it is left.
        if (!isChangingConfigurations && !inSetup) File(cacheDir, "unlock.away").writeText("")
        super.onStop()
    }

    override fun onDestroy() {
        unlock.close()
        updates?.stopWatching()
        updates = null
        super.onDestroy()
    }
}
