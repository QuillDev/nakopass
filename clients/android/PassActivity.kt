package bot.nako.pass

import android.os.Bundle
import android.system.Os
import android.view.WindowManager
import android.view.autofill.AutofillManager
import dev.rune.RuneActivity
import java.io.File

class PassActivity : RuneActivity() {
    private var updates: AppUpdate? = null

    private fun syncAutofillStatus() {
        val enabled = runCatching {
            val mgr = getSystemService(AutofillManager::class.java)
            mgr == null || !mgr.isAutofillSupported || mgr.hasEnabledAutofillServices()
        }.getOrDefault(true)
        try {
            File(cacheDir, "autofill.enabled").writeText(if (enabled) "1" else "0")
        } catch (_: Exception) {
            /* ignore cache write failure */
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        // Point Rust temp_dir() at Android's private cache before Rune loads the cdylib.
        Os.setenv("TMPDIR", cacheDir.absolutePath, true)
        syncAutofillStatus()
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        updates = AppUpdate(this).apply { startWatching() }
    }

    override fun onResume() {
        super.onResume()
        syncAutofillStatus()
    }

    override fun onDestroy() {
        updates?.stopWatching()
        updates = null
        super.onDestroy()
    }
}
