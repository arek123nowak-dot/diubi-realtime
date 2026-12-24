package com.diubi.app

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat

// Thin native shell: a full-screen WebView showing the existing DIUBI web
// app (zero changes needed there beyond the small bridge in public/app.js),
// plus the native MediaProjection audio capture a browser can't do on
// Android. The web app drives everything else exactly as it already does
// on desktop - Pamietnik, Powtorka, Moja nauka, confidence warnings.
class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView

    // Set when a share (e.g. "Udostepnij" on a YouTube video -> DIUBI) comes
    // in before the page has finished loading - diubiSetSourceUrl() isn't
    // defined yet at that point, so it's flushed from onPageFinished instead.
    private var pendingSharedText: String? = null
    private var pageLoaded = false

    // Guards against the error dialog stacking twice if onReceivedError
    // fires more than once for the same failed load (WebView does this
    // sometimes) - reset once a new attempt is actually submitted.
    private var errorDialogShowing = false

    private val requestNotificationPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    // WebView's getUserMedia({audio: true}) - used by both the existing
    // "Cwicz wymowe" pronunciation practice and the new "D" voice assistant
    // (public/app.js) - needs its OWN runtime grant on top of the manifest
    // declaration; without it onPermissionRequest below has nothing to
    // grant and WebChromeClient's default behaviour is to silently deny
    // every request.
    //
    // Confirmed in testing: asking for RECORD_AUDIO lazily, from INSIDE
    // onPermissionRequest, fails with "NotAllowedError: Permission
    // dismissed" even when the user taps Allow - WebView's PermissionRequest
    // apparently doesn't survive the async round trip through the system
    // permission dialog (the Activity losing foreground focus while that
    // dialog is up seems to be enough for WebView to consider the original
    // request abandoned). The fix is to ask BEFORE the WebView ever needs
    // it - at app startup, same as the existing POST_NOTIFICATIONS request
    // below - so that by the time a page calls getUserMedia,
    // checkSelfPermission is already GRANTED and onPermissionRequest can
    // resolve it immediately, with no async detour in between.
    private val requestRecordAudioPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    private val projectionLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            if (result.resultCode == Activity.RESULT_OK && result.data != null) {
                CaptureService.onAudioChunk = { base64 ->
                    runOnUiThread { webView.evaluateJavascript("diubiFeedAudioChunk('$base64')", null) }
                }
                val intent = Intent(this, CaptureService::class.java).apply {
                    putExtra(CaptureService.EXTRA_RESULT_CODE, result.resultCode)
                    putExtra(CaptureService.EXTRA_RESULT_DATA, result.data)
                }
                ContextCompat.startForegroundService(this, intent)
                runOnUiThread { webView.evaluateJavascript("diubiCaptureStarted()", null) }
            } else {
                runOnUiThread {
                    webView.evaluateJavascript(
                        "diubiCaptureError('Brak zgody na przechwytywanie dzwieku.')",
                        null
                    )
                }
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this)
        webView.layoutParams =
            ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        setContentView(webView)

        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.settings.mediaPlaybackRequiresUserGesture = false
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                pageLoaded = true
                flushPendingSharedText()
            }

            // A stale/wrong server IP (the PC's LAN IP changes often -
            // DHCP lease renewal, reconnecting to Wi-Fi...) used to leave
            // the WebView stuck on a dead browser error page with no way
            // back to the "enter server address" dialog, which only ever
            // showed on first run. Any main-frame load failure reopens it
            // instead, pre-filled with the old value to edit. Sub-resource
            // failures (an image, a font) are ignored - only the main page
            // failing means "wrong server address".
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                super.onReceivedError(view, request, error)
                if (request.isForMainFrame && !errorDialogShowing) {
                    showServerUrlDialog(error = true)
                }
            }
        }
        // Surfaces page-side console.log/console.error (and JS exceptions
        // thrown by our evaluateJavascript-injected calls) to Logcat - the
        // WebView swallows these silently otherwise. Filter Logcat on
        // "DiubiWebView" while debugging the native bridge.
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                Log.d(
                    "DiubiWebView",
                    "${message.message()} (${message.sourceId()}:${message.lineNumber()})"
                )
                return true
            }

            // The WebView's own getUserMedia({audio: true}) request lands
            // here, separate from (and in addition to) the app's own
            // RECORD_AUDIO runtime permission - both have to be granted, or
            // this silently denies it by default. Resolved synchronously,
            // on the spot, against whatever RECORD_AUDIO's state already is
            // - see requestRecordAudioPermission above for why this must
            // NOT try to request the permission lazily from here.
            override fun onPermissionRequest(request: PermissionRequest) {
                val wantsAudio = request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                val alreadyGranted = ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    android.Manifest.permission.RECORD_AUDIO
                ) == android.content.pm.PackageManager.PERMISSION_GRANTED
                // TEMPORARY: getUserMedia keeps failing with NotReadableError
                // on a real device even with RECORD_AUDIO granted and nothing
                // else using the mic - need to see in Logcat whether this is
                // even reached, what resources the WebView actually asked
                // for, and whether grant()/deny() throws anything.
                Log.d(
                    "DiubiWebView",
                    "onPermissionRequest resources=${request.resources.toList()} " +
                        "wantsAudio=$wantsAudio alreadyGranted=$alreadyGranted"
                )
                try {
                    if (wantsAudio && alreadyGranted) {
                        request.grant(request.resources)
                        Log.d("DiubiWebView", "onPermissionRequest: granted")
                    } else {
                        request.deny()
                        Log.d("DiubiWebView", "onPermissionRequest: denied")
                    }
                } catch (e: Exception) {
                    Log.e("DiubiWebView", "onPermissionRequest threw: ${e.message}", e)
                }
            }
        }
        webView.addJavascriptInterface(JsBridge(), "DiubiNative")

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requestNotificationPermission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
        }
        if (ContextCompat.checkSelfPermission(this, android.Manifest.permission.RECORD_AUDIO) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            requestRecordAudioPermission.launch(android.Manifest.permission.RECORD_AUDIO)
        }

        val savedUrl = ServerConfig.getUrl(this)
        if (savedUrl != null) {
            webView.loadUrl(appUrl(savedUrl))
        } else {
            showServerUrlDialog()
        }

        handleIncomingIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    // Two ways a link reaches DIUBI from another app: "Udostepnij" (SEND,
    // raw shared text) or "Otworz za pomoca" on an actual youtube.com/
    // open.spotify.com link (VIEW, intent.data). See both intent-filters
    // on this activity in the manifest.
    private fun handleIncomingIntent(intent: Intent) {
        val sharedText = when (intent.action) {
            Intent.ACTION_SEND -> if (intent.type == "text/plain") intent.getStringExtra(Intent.EXTRA_TEXT) else null
            Intent.ACTION_VIEW -> intent.data?.toString()
            else -> null
        } ?: return
        pendingSharedText = sharedText
        if (pageLoaded) flushPendingSharedText()
    }

    private fun flushPendingSharedText() {
        val text = pendingSharedText ?: return
        pendingSharedText = null
        // extractYouTubeId() in public/app.js searches anywhere in the
        // string, so raw share text (which often has extra words around the
        // link) works fine without trimming it down here first.
        val escaped = text.replace("\\", "\\\\").replace("'", "\\'").replace("\n", " ")
        webView.evaluateJavascript("diubiSetSourceUrl('$escaped')", null)
    }

    private fun showServerUrlDialog(error: Boolean = false) {
        errorDialogShowing = true
        val input = EditText(this)
        input.hint = "np. http://192.168.1.23:3000"
        input.setText(ServerConfig.getUrl(this) ?: "")
        AlertDialog.Builder(this)
            .setTitle(if (error) "Nie udalo sie polaczyc z serwerem" else "Adres serwera DIUBI")
            .setMessage(
                if (error)
                    "Sprawdz, czy serwer dziala i czy telefon jest w tej samej sieci Wi-Fi co " +
                        "komputer, a nastepnie popraw adres ponizej - zwykle zmienia sie tylko " +
                        "koncowka adresu IP."
                else
                    "Podaj adres, pod ktorym dziala serwer Node.js - lokalny adres IP " +
                        "komputera w tej samej sieci Wi-Fi podczas testow, albo adres " +
                        "wdrozenia (Render) pozniej."
            )
            .setView(input)
            .setCancelable(false)
            .setPositiveButton("OK") { _, _ ->
                errorDialogShowing = false
                val url = input.text.toString().trim()
                if (url.isNotEmpty()) {
                    ServerConfig.setUrl(this, url)
                    webView.loadUrl(appUrl(url))
                } else {
                    showServerUrlDialog()
                }
            }
            .show()
    }

    // The server now serves a public landing/onboarding page at its bare
    // root (see server.js) - the actual app the native shell wraps lives at
    // /app instead, same as it always has under the hood. This is the only
    // place that distinction needs to exist: ServerConfig keeps storing and
    // displaying the plain address the user actually typed (e.g.
    // https://diubi.app), so nobody has to retype anything after this
    // update - only where we actually load it gets /app appended.
    private fun appUrl(base: String): String {
        val trimmed = base.trimEnd('/')
        return if (trimmed.endsWith("/app")) trimmed else "$trimmed/app"
    }

    inner class JsBridge {
        @JavascriptInterface
        fun requestAudioCapture() {
            runOnUiThread {
                val projectionManager =
                    getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
                projectionLauncher.launch(projectionManager.createScreenCaptureIntent())
            }
        }

        @JavascriptInterface
        fun stopAudioCapture() {
            stopService(Intent(this@MainActivity, CaptureService::class.java))
        }

        // Confirmed on a real device: some phones refuse to open the
        // microphone at all while CaptureService's own AudioRecord (system-
        // audio capture) is still active, failing getUserMedia with
        // NotReadableError. public/app.js calls these around the "D"
        // assistant's recording window so the two capture sessions are
        // never open at the same time - CaptureService.pauseForMic()/
        // resumeForMic() keep the underlying MediaProjection grant alive
        // throughout, so this never re-triggers the screen-recording
        // consent dialog.
        @JavascriptInterface
        fun pauseAudioCaptureForMic() {
            CaptureService.instance?.pauseForMic()
        }

        @JavascriptInterface
        fun resumeAudioCaptureAfterMic() {
            CaptureService.instance?.resumeForMic()
        }

        // The WebView has no multi-window support configured (no
        // onCreateWindow override), so window.open() from public/app.js is
        // a silent no-op here - this is what Facebook/"other" sources call
        // instead, handing the link to whatever app the OS resolves it to
        // (the Facebook app if installed, otherwise a browser). Capture
        // itself doesn't care which app ends up playing it - CaptureService
        // records system audio output, not a specific app's.
        // Returns whether startActivity actually succeeded - a JS caller
        // (see openExternally() in public/app.js) used to always show
        // "Otworzylem material..." regardless, because this used to swallow
        // the exception silently. A shared/pasted Facebook link with no app
        // registered to open it (confirmed as a real failure mode, not just
        // theoretical) threw ActivityNotFoundException here every time,
        // which the user only ever saw as "nothing happened" despite DIUBI
        // claiming success. @JavascriptInterface methods return their value
        // synchronously to the JS caller, no callback needed.
        @JavascriptInterface
        fun openExternalUrl(url: String): Boolean {
            return try {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                true
            } catch (e: Exception) {
                Log.w("DiubiWebView", "openExternalUrl failed for $url: ${e.message}")
                false
            }
        }
    }

    override fun onDestroy() {
        stopService(Intent(this, CaptureService::class.java))
        super.onDestroy()
    }
}
