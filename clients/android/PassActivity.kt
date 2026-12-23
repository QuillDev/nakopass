package bot.nako.pass

import android.content.Intent
import android.os.Bundle
import android.system.Os
import android.view.WindowManager
import dev.rune.RuneActivity
import java.io.File

class PassActivity : RuneActivity() {
    private var updates: AppUpdate? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        // Point Rust temp_dir() at Android's private cache before Rune loads the cdylib.
        Os.setenv("TMPDIR", cacheDir.absolutePath, true)
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        updates = AppUpdate(this).apply { startWatching() }
    }

    // Sign-in can finish while the browser is still in front. Keep the request until resume.
    private var resumed = false

    override fun onResume() {
        super.onResume()
        resumed = true
        showSetupIfReady()
    }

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
            startActivity(Intent(this, SetupActivity::class.java))
        }
    }

    override fun onDestroy() {
        updates?.stopWatching()
        updates = null
        super.onDestroy()
    }
}
