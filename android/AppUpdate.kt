package bot.nako.pass

import android.app.Activity
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.database.Cursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import java.io.File
import java.io.FileNotFoundException

private const val APK_TYPE = "application/vnd.android.package-archive"
private val updateUri = Uri.parse("content://bot.nako.pass.update/update.apk")

/** Opens Android's installer for the downloaded update. Returns what went wrong, if anything. */
@Suppress("DEPRECATION")
fun installUpdate(activity: Activity, version: String): String? {
    val apk = File(activity.cacheDir, "install.apk")
    val pm = activity.packageManager
    val ready = runCatching {
        // A later automatic download can replace update.apk during the permission prompt.
        File(activity.cacheDir, "update.apk").copyTo(apk, overwrite = true)
        val update = pm.getPackageArchiveInfo(apk.path, PackageManager.GET_SIGNATURES)
        val installed = pm.getPackageInfo(activity.packageName, PackageManager.GET_SIGNATURES)
        update != null && update.packageName == installed.packageName &&
            update.versionName == version && update.versionCode >= installed.versionCode &&
            !update.signatures.isNullOrEmpty() && update.signatures.contentEquals(installed.signatures)
    }.getOrDefault(false)
    if (!ready) return "Can't verify this update."
    // Android handles the per-source permission, confirmation and cancellation.
    val install = Intent(Intent.ACTION_VIEW)
        .setDataAndType(updateUri, APK_TYPE)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    return if (runCatching { activity.startActivity(install) }.isSuccess) null else "Couldn't open the Android installer."
}

/** Grant the installer read access to the verified APK, never the rest of the cache. */
class UpdateProvider : ContentProvider() {
    override fun onCreate() = true
    override fun getType(uri: Uri) = if (uri == updateUri) APK_TYPE else null

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (uri != updateUri || mode != "r") throw FileNotFoundException()
        return ParcelFileDescriptor.open(File(context!!.cacheDir, "install.apk"), ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
}
