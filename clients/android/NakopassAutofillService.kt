package bot.nako.pass

import android.app.PendingIntent
import android.content.Intent
import android.os.CancellationSignal
import android.service.autofill.*
import android.view.autofill.AutofillValue
import android.widget.RemoteViews
import java.util.UUID
import java.util.concurrent.Executors

internal const val DEMO_EMAIL = "alex@example.com"
internal const val DEMO_PASSWORD = "sample-only!"

internal fun android.content.Context.presentation(title: String, subtitle: String) =
    RemoteViews(packageName, R.layout.autofill_item).apply {
        setTextViewText(R.id.autofill_title, title)
        setTextViewText(R.id.autofill_subtitle, subtitle)
    }

@Suppress("DEPRECATION")
class NakopassAutofillService : AutofillService() {
    private val worker = Executors.newFixedThreadPool(2)

    override fun onDestroy() {
        worker.shutdownNow()
        super.onDestroy()
    }

    override fun onFillRequest(request: FillRequest, cancel: CancellationSignal, callback: FillCallback) {
        worker.execute {
            val response = runCatching {
                val structure = request.fillContexts.lastOrNull()?.structure ?: return@runCatching null
                val form = AssistParser.parse(this, structure) ?: return@runCatching null
                if (cancel.isCanceled) return@runCatching null
                val dataset = if (form.demo) demo(form) else suggestion(form)
                dataset?.let { FillResponse.Builder().addDataset(it).build() }
            }.getOrNull()
            if (!cancel.isCanceled) callback.onSuccess(response)
        }
    }

    private fun demo(form: FillForm): Dataset? {
        val email = form.username ?: return null
        val password = form.password ?: return null
        return Dataset.Builder(presentation("Demo login", DEMO_EMAIL))
            .setValue(email, AutofillValue.forText(DEMO_EMAIL))
            .setValue(password, AutofillValue.forText(DEMO_PASSWORD)).build()
    }

    private fun suggestion(form: FillForm): Dataset? {
        val signer = signer(form.target.pkg) ?: return null
        if (!acceptsSigner(form.target.pkg, signer)) return null
        // While locked, the saved logins can't be read, so this offers to unlock instead.
        val session = PortalClient.readSession(this)
        val origin = session?.origin ?: UnlockKey.origin(this)
        if (session != null && session.matches(form.target, form.otp != null, form.password != null).isEmpty()) return null
        val intent = Intent(this, AutofillAuthActivity::class.java).apply {
            action = UUID.randomUUID().toString()
            putExtra("package", form.target.pkg)
            putExtra("signer", signer)
            putExtra("origin", origin)
            putExtra("user", form.username)
            putExtra("password", form.password)
            putExtra("otp", form.otp)
        }
        val auth = PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE)
        val builder = Dataset.Builder(presentation(if (session == null) "Unlock nakopass" else "nakopass", form.target.pkg))
        form.ids.forEach { builder.setValue(it, null) }
        return builder.setAuthentication(auth.intentSender).build()
    }

    override fun onSaveRequest(request: SaveRequest, callback: SaveCallback) = callback.onSuccess()
}
