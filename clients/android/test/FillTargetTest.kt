package bot.nako.pass

import kotlin.test.assertEquals

private val bank = FillTarget("com.bank")
private fun saved(vararg uris: String, username: String? = "ann", password: Boolean = true, totp: Boolean = true) =
    SavedLogin(uris.toList(), username, password, totp)

/** Which apps may be offered a saved login. Runs without a device. */
fun main() {
    for ((uri, expected) in listOf(
        "androidapp://com.bank" to true, "androidapp://com.bank/" to true,
        "androidapp://com.bank.evil" to false, "androidapp://com.ban" to false, "androidapp://com.bank/x" to false,
        "androidapp://COM.BANK" to false, "https://com.bank" to false, "com.bank" to false,
    )) assertEquals(expected, bank.offers(saved(uri), otp = false, password = true), uri)

    // One matching link is enough, and a login without any is never offered.
    assertEquals(true, bank.offers(saved("https://bank.com", "androidapp://com.bank"), otp = false, password = true))
    assertEquals(false, bank.offers(saved(), otp = false, password = true))

    // Only logins that can fill the form's fields.
    val link = "androidapp://com.bank"
    assertEquals(false, bank.offers(saved(link, totp = false), otp = true, password = false))
    assertEquals(false, bank.offers(saved(link, password = false), otp = false, password = true))
    assertEquals(false, bank.offers(saved(link, username = null), otp = false, password = false))
    assertEquals(true, bank.offers(saved(link, password = false, totp = false), otp = false, password = false))

    // A look-alike app signed with another key is refused once the real one is trusted.
    assertEquals(true, trustsSigner(null, "real"))
    assertEquals(true, trustsSigner("real", "real"))
    assertEquals(false, trustsSigner("real", "other"))
    println("android fill rules ok")
}
