package bot.nako.pass

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.app.slice.Slice
import android.app.slice.SliceSpec
import android.content.Intent
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.service.autofill.AutofillService
import android.service.autofill.Dataset
import android.service.autofill.FillCallback
import android.service.autofill.FillRequest
import android.service.autofill.FillResponse
import android.service.autofill.InlinePresentation
import android.service.autofill.SaveCallback
import android.service.autofill.SaveInfo
import android.service.autofill.SaveRequest
import android.view.autofill.AutofillId
import android.widget.RemoteViews
import android.widget.inline.InlinePresentationSpec
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class NakopassAutofillService : AutofillService() {
    private val executor = Executors.newFixedThreadPool(2)
    private val requestCodeSeq = AtomicInteger(1000)

    override fun onDestroy() {
        executor.shutdownNow()
        super.onDestroy()
    }

    override fun onFillRequest(
        request: FillRequest,
        cancellationSignal: CancellationSignal,
        callback: FillCallback,
    ) {
        val cancelled = AtomicBoolean(false)
        cancellationSignal.setOnCancelListener { cancelled.set(true) }

        val structure = request.fillContexts.lastOrNull()?.structure
        if (structure == null) {
            callback.onSuccess(null)
            return
        }
        val parsed = AssistParser.parse(structure)
        if (!parsed.hasFillableFields()) {
            callback.onSuccess(null)
            return
        }

        executor.execute {
            if (cancelled.get()) return@execute
            try {
                if (PortalClient.readSession(this) == null) {
                    if (!cancelled.get()) callback.onSuccess(null)
                    return@execute
                }
                val allLogins = PortalClient.listLogins(this)
                if (allLogins == null || cancelled.get()) {
                    if (!cancelled.get()) callback.onSuccess(null)
                    return@execute
                }

                val matched = PortalClient.matchLogins(allLogins, parsed.webDomain, parsed.packageName)
                val ordered = if (parsed.isOtpFocused) {
                    matched.sortedByDescending { it.hasTotp }
                } else {
                    matched
                }

                val inlineSpecs = if (Build.VERSION.SDK_INT >= 30) {
                    request.inlineSuggestionsRequest?.inlinePresentationSpecs ?: emptyList()
                } else {
                    emptyList()
                }
                val maxInline = if (Build.VERSION.SDK_INT >= 30) {
                    request.inlineSuggestionsRequest?.maxSuggestionCount ?: 0
                } else {
                    0
                }

                val response = FillResponse.Builder()
                val targetIds = parsed.allTargetIds()
                var inlineIndex = 0
                val maxMatches = if (maxInline > 1) minOf(5, maxInline - 1) else 5

                for (login in ordered.take(maxMatches)) {
                    val subtitle = buildSubtitle(login)
                    val intent = AutofillAuthActivity.fillIntent(this, login.id, parsed)
                    val inlineSpec = if (inlineIndex < inlineSpecs.size && (maxInline <= 0 || inlineIndex < maxInline - 1)) {
                        inlineSpecs[inlineIndex++]
                    } else {
                        null
                    }
                    response.addDataset(buildAuthDataset(targetIds, login.label, subtitle, intent, inlineSpec, pinned = false))
                }

                val pickTitle = if (ordered.isEmpty()) "nakopass" else "Search nakopass…"
                val pickSubtitle = if (ordered.isEmpty()) "Search vault" else "All ${allLogins.size} logins"
                val pickIntent = AutofillAuthActivity.pickIntent(this, parsed)
                val pickSpec = inlineSpecs.getOrNull(inlineIndex) ?: inlineSpecs.lastOrNull()
                response.addDataset(buildAuthDataset(targetIds, pickTitle, pickSubtitle, pickIntent, pickSpec, pinned = ordered.isNotEmpty()))

                parsed.passwordId?.let { pwId ->
                    val saveTypes = SaveInfo.SAVE_DATA_TYPE_PASSWORD or
                        if (parsed.usernameId != null) SaveInfo.SAVE_DATA_TYPE_USERNAME else 0
                    val saveBuilder = SaveInfo.Builder(saveTypes, arrayOf(pwId))
                        .setFlags(SaveInfo.FLAG_SAVE_ON_ALL_VIEWS_INVISIBLE)
                    parsed.usernameId?.let { uId ->
                        if (uId != pwId) saveBuilder.setOptionalIds(arrayOf(uId))
                    }
                    response.setSaveInfo(saveBuilder.build())
                }

                if (!cancelled.get()) {
                    callback.onSuccess(response.build())
                }
            } catch (_: Exception) {
                if (!cancelled.get()) callback.onSuccess(null)
            }
        }
    }

    override fun onSaveRequest(request: SaveRequest, callback: SaveCallback) {
        val structure = request.fillContexts.lastOrNull()?.structure
        if (structure == null) {
            callback.onSuccess()
            return
        }
        val parsed = AssistParser.parse(structure)
        val password = parsed.passwordValue
        if (password.isNullOrEmpty()) {
            callback.onSuccess()
            return
        }
        val username = parsed.usernameValue
        val webDomain = parsed.webDomain
        val pkg = parsed.packageName?.takeIf { !PortalClient.isBrowserPackage(it) }
        val primaryUri = when {
            !webDomain.isNullOrBlank() -> "https://$webDomain"
            !pkg.isNullOrBlank() -> "androidapp://$pkg"
            else -> null
        }
        if (primaryUri == null) {
            callback.onSuccess()
            return
        }

        executor.execute {
            try {
                val logins = PortalClient.listLogins(this, forceRefresh = true) ?: emptyList()
                val matches = PortalClient.matchLogins(logins, webDomain, pkg)
                val existing = matches.firstOrNull { login ->
                    val u = login.username?.trim().orEmpty()
                    if (!username.isNullOrBlank()) u.equals(username, ignoreCase = true) else u.isEmpty()
                }
                val revealed = existing?.let { PortalClient.revealLogin(this, it.id) }
                if (revealed?.password == password) {
                    callback.onSuccess()
                    return@execute
                }
                // Never overwrite an entry that holds a TOTP secret (POST /api/vault-logins replaces omitted fields).
                val canUpdate = existing != null && !existing.hasTotp
                val uris = if (canUpdate) {
                    if (existing.uris.any { it.equals(primaryUri, ignoreCase = true) }) existing.uris else existing.uris + primaryUri
                } else {
                    listOf(primaryUri)
                }
                val label = existing?.label ?: webDomain ?: pkg ?: "Saved login"
                val ok = PortalClient.saveLogin(
                    context = this,
                    existingId = if (canUpdate) existing.id else null,
                    label = label,
                    username = username,
                    password = password,
                    uris = uris,
                    folder = if (canUpdate) existing.folder else null,
                    notes = if (canUpdate) revealed?.notes else null,
                )
                if (ok) callback.onSuccess() else callback.onFailure("Could not save login to nakopass")
            } catch (_: Exception) {
                callback.onFailure("Could not save login to nakopass")
            }
        }
    }

    private fun buildSubtitle(login: VaultLogin): String {
        val parts = ArrayList<String>(2)
        login.username?.takeIf { it.isNotBlank() }?.let { parts.add(it) }
        if (login.hasTotp) parts.add("OTP")
        return parts.joinToString(" · ").ifBlank { login.primarySite() ?: "Saved login" }
    }

    @Suppress("DEPRECATION")
    private fun buildAuthDataset(
        targetIds: List<AutofillId>,
        title: String,
        subtitle: String,
        authIntent: Intent,
        inlineSpec: InlinePresentationSpec?,
        pinned: Boolean,
    ): Dataset {
        val menuView = RemoteViews(packageName, R.layout.autofill_item).apply {
            setTextViewText(R.id.autofill_title, title)
            setTextViewText(R.id.autofill_subtitle, subtitle)
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val pendingIntent = PendingIntent.getActivity(
            this,
            requestCodeSeq.incrementAndGet(),
            authIntent,
            piFlags,
        )
        val inlinePresentation = if (Build.VERSION.SDK_INT >= 30 && inlineSpec != null) {
            buildInlinePresentation(title, subtitle, inlineSpec, pinned)
        } else {
            null
        }

        val builder = Dataset.Builder()
        builder.setAuthentication(pendingIntent.intentSender)
        for (id in targetIds) {
            if (Build.VERSION.SDK_INT >= 30 && inlinePresentation != null) {
                builder.setValue(id, null, menuView, inlinePresentation)
            } else {
                builder.setValue(id, null, menuView)
            }
        }
        return builder.build()
    }

    @Suppress("DEPRECATION")
    @SuppressLint("NewApi")
    private fun buildInlinePresentation(
        title: String,
        subtitle: String,
        spec: InlinePresentationSpec,
        pinned: Boolean,
    ): InlinePresentation? = runCatching {
        val attributionIntent = PendingIntent.getActivity(
            this,
            requestCodeSeq.incrementAndGet(),
            Intent(this, PassActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val sliceBuilder = Slice.Builder(
            Uri.parse("inline.slice"),
            SliceSpec("androidx.autofill.inline.ui.version:v1", 1),
        )
        val attributionSlice = Slice.Builder(sliceBuilder)
            .addHints(listOf("inline_attribution"))
            .build()
        sliceBuilder.addAction(attributionIntent, attributionSlice, null)
        sliceBuilder.addIcon(Icon.createWithResource(this, R.drawable.icon), null, listOf("inline_start_icon"))
        sliceBuilder.addText(title, null, listOf("inline_title"))
        if (subtitle.isNotBlank()) {
            sliceBuilder.addText(subtitle, null, listOf("inline_subtitle"))
        }
        sliceBuilder.addText("$title $subtitle".trim(), null, listOf("inline_content_description"))
        InlinePresentation(sliceBuilder.build(), spec, pinned)
    }.getOrNull()
}
