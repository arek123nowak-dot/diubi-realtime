package com.diubi.app

import android.content.Context

// Where to point the WebView. DIUBI is now deployed at a fixed production
// URL, so a real (Play Store) user should never see the address-entry
// dialog this was originally built for during local-network dev testing -
// getUrl falls back to DEFAULT_URL instead of null, so MainActivity's
// first-run check just loads it straight away. The override still exists
// for Arek's own testing (set via MainActivity's error-path dialog, or
// manually through adb/shared prefs) - nothing here removes that, it only
// changes what an unconfigured install does.
object ServerConfig {
    private const val PREFS = "diubi_prefs"
    private const val KEY_URL = "server_url"
    const val DEFAULT_URL = "https://diubi.app"

    fun getUrl(context: Context): String =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_URL, null) ?: DEFAULT_URL

    fun setUrl(context: Context, url: String) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY_URL, url).apply()
    }

    fun clear(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(KEY_URL).apply()
    }
}
