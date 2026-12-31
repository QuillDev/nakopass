package bot.nako.pass

/** Only an explicit Android app link can authorize native autofill. */
internal data class FillTarget(val pkg: String) {
    fun matches(raw: String) = raw == "androidapp://$pkg" || raw == "androidapp://$pkg/"

    /** Whether a saved login may be offered here, for the fields this form has. */
    fun offers(login: SavedLogin, otp: Boolean, password: Boolean) =
        login.uris.any(::matches) && (!otp || login.hasTotp) && (!password || login.hasPassword) &&
            (otp || password || login.username != null)
}

internal data class SavedLogin(val uris: List<String>, val username: String?, val hasPassword: Boolean, val hasTotp: Boolean)

/** An app keeps the signing key it had when it was first trusted. */
internal fun trustsSigner(known: String?, signer: String) = known == null || known == signer
