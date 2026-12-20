package bot.nako.pass

import android.os.Bundle
import android.view.WindowManager
import dev.rune.RuneActivity

class PassActivity : RuneActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    }
}
