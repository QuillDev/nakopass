package bot.nako.pass

/** Only an explicit Android app link can authorize native autofill. */
internal data class FillTarget(val pkg: String) {
    fun matches(raw: String) = raw == "androidapp://$pkg" || raw == "androidapp://$pkg/"
}
