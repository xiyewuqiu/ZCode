package com.example.zcode_mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.example.zcode_mobile.remote.RemoteControlKeepAliveService
import com.example.zcode_mobile.remote.RemoteControlRecentLink
import com.example.zcode_mobile.remote.RemoteControlRecentLinksStore
import com.example.zcode_mobile.remote.RemoteControlUrlPolicy
import com.example.zcode_mobile.ui.RemoteControlApp
import com.example.zcode_mobile.ui.theme.ZcodemobileTheme

internal enum class PageFailure(val message: Int, val retryable: Boolean = true) {
    Load(R.string.remote_load_error),
    AccessDenied(R.string.remote_access_denied, false),
    Unavailable(R.string.remote_link_unavailable, false),
    Renderer(R.string.remote_renderer_gone),
}

internal enum class PageNetwork { Available, Offline, Review }

/** 只管本 Activity 的页面代，不持有 socket、会话或审批状态。所有变更都在主线程。 */
internal class RemoteAttachment {
    var current by mutableStateOf<Page?>(null)
        private set

    fun open(raw: String): Page? {
        val entry = RemoteControlUrlPolicy.resolve(raw) ?: return null
        // 保活通知再次唤起同一入口，不应打断页面内的重连或重新提交配对参数。
        current?.takeIf { it.entryUrl == entry }?.let { return it }
        return Page(entry).also { current = it }
    }

    inner class Page(val entryUrl: String, val url: String = entryUrl) {
        var location by mutableStateOf<String?>(url)
            private set
        var failure by mutableStateOf<PageFailure?>(null)
            private set
        var network by mutableStateOf(PageNetwork.Available)
            private set

        // 同址重试及 A → B → A 都不能只比 URL。先撤旧代，再由 Compose 释放对应视图。
        val isLive get() = current === this && failure == null
        val canInteract get() = isLive && network == PageNetwork.Available
        val canRetry get() = current === this && location != null && failure?.retryable != false &&
            (network == PageNetwork.Available || (network == PageNetwork.Review && failure != null))

        fun recordLocation(raw: String) {
            if (!isLive) return
            // 配对后页面可通过 replaceState 清除参数；失去合法当前位置时不能回退原链接。
            location = RemoteControlUrlPolicy.resolveNavigation(entryUrl, Uri.parse(raw))
        }

        fun networkChanged(available: Boolean) {
            if (current !== this) return
            if (!available) network = PageNetwork.Offline
            else if (network == PageNetwork.Offline) network = PageNetwork.Review
        }

        fun returnToPage() {
            if (isLive && network == PageNetwork.Review) network = PageNetwork.Available
        }

        fun fail(reason: PageFailure) {
            if (isLive) failure = reason
        }

        fun retry(): Boolean {
            if (!canRetry) return false
            current = Page(entryUrl, location ?: return false)
            return true
        }

        fun close(): Boolean {
            if (current !== this) return false
            current = null
            return true
        }
    }
}

class MainActivity : ComponentActivity() {
    private val attachment = RemoteAttachment()
    private var recentLinks by mutableStateOf<List<RemoteControlRecentLink>>(emptyList())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (BuildConfig.DEBUG) {
            android.webkit.WebView.setWebContentsDebuggingEnabled(true)
        }
        recentLinks = RemoteControlRecentLinksStore.read(this)

        // 关闭后保存的是“无页面”，不能再从最初的深链启动一次。
        val launchRemoteUrl = if (savedInstanceState == null) {
            resolveRemoteUrlFromIntent(intent)
        } else {
            savedInstanceState.getString(KEY_REMOTE_URL)
        }
        launchRemoteUrl?.let { openRemoteUrl(it) }

        setContent {
            ZcodemobileTheme {
                RemoteControlApp(
                    page = attachment.current,
                    recentLinks = recentLinks,
                    // 扫码结果可能已投递到主线程，不能覆盖刚由 Intent 打开的页面。
                    onOpenUrl = { raw -> attachment.current == null && openRemoteUrl(raw) },
                    onCloseRemote = ::closeRemote,
                    onClearRecentLinks = ::clearRecentLinks,
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        resolveRemoteUrlFromIntent(intent)?.let { openRemoteUrl(it) }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        attachment.current?.location?.let { outState.putString(KEY_REMOTE_URL, it) }
    }

    override fun onDestroy() {
        attachment.current?.close()
        super.onDestroy()
    }

    private fun openRemoteUrl(rawUrl: String): Boolean {
        val previous = attachment.current
        val page = attachment.open(rawUrl) ?: return false
        if (page === previous) return true
        recentLinks = RemoteControlRecentLinksStore.record(this, page.entryUrl)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        requestNotificationPermissionIfNeeded()
        RemoteControlKeepAliveService.start(this, page.entryUrl)
        return true
    }

    private fun closeRemote(page: RemoteAttachment.Page) {
        if (!page.close()) return
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        RemoteControlKeepAliveService.stop(this)
    }

    private fun clearRecentLinks() {
        recentLinks = RemoteControlRecentLinksStore.clear(this)
    }

    private fun resolveRemoteUrlFromIntent(intent: Intent?): String? {
        if (intent == null) {
            return null
        }

        intent.getStringExtra(RemoteControlKeepAliveService.EXTRA_REMOTE_URL)?.let { raw ->
            RemoteControlUrlPolicy.resolve(raw)?.let { return it }
        }
        intent.data?.let { uri ->
            RemoteControlUrlPolicy.resolve(uri)?.let { return it }
        }
        intent.getStringExtra(Intent.EXTRA_TEXT)?.let { raw ->
            RemoteControlUrlPolicy.resolve(raw)?.let { return it }
        }

        return null
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return
        }
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            return
        }
        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATIONS)
    }

    companion object {
        private const val KEY_REMOTE_URL = "remoteUrl"
        private const val REQUEST_NOTIFICATIONS = 4001
    }
}
