package io.github.bnny5985.wasummary

import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/**
 * Replaces the activity that `cargo tauri android init` generates (see mobile/README.md). Two things only:
 *
 * 1. The page stays between the status bar, the navigation bar and the keyboard. Many WebView versions report
 *    env(safe-area-inset-*) as 0 for the status bar, and then the close button of a window lies under it.
 * 2. Back (button or gesture) goes back in the page. The dashboard keeps one history entry for every open window
 *    (public/back.js), so Back closes that window. With nothing open the app goes to the background: it is not
 *    closed, and the pairing and the connection stay.
 */
class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge(SystemBarStyle.dark(BACKGROUND), SystemBarStyle.dark(BACKGROUND))
    super.onCreate(savedInstanceState)

    val content = findViewById<View>(android.R.id.content)
    content.setBackgroundColor(BACKGROUND)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val i = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
      )
      view.setPadding(i.left, i.top, i.right, i.bottom)
      // Consumed: a WebView that does know the insets must not add them a second time.
      WindowInsetsCompat.CONSUMED
    }

    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val page = findWebView(window.decorView)
        if (page != null && page.canGoBack()) page.goBack() else moveTaskToBack(true)
      }
    })
  }

  private fun findWebView(view: View): WebView? {
    if (view is WebView) return view
    if (view is ViewGroup) {
      for (n in 0 until view.childCount) findWebView(view.getChildAt(n))?.let { return it }
    }
    return null
  }

  private companion object {
    /** The dashboard's own background colour (--bg in public/wb-cast-v3.css). */
    val BACKGROUND: Int = Color.parseColor("#0B261C")
  }
}
