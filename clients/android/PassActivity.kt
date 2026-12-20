package bot.nako.pass

import android.os.Bundle
import android.system.Os
import android.view.WindowManager
import dev.rune.RuneActivity

class PassActivity : RuneActivity() {
    private var updates: AppUpdate? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        // Point Rust temp_dir() at Android's private cache before Rune loads the cdylib.
        Os.setenv("TMPDIR", cacheDir.absolutePath, true)
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        updates = AppUpdate(this).apply { startWatching() }
    }

    override fun onDestroy() {
        updates?.stopWatching()
        updates = null
        super.onDestroy()
    }
}
