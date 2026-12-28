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
    Renderer(R.string.remote_renderer_gone);

    companion object {
        fun fromHttp(status: Int) = when (status) {
            401, 403 -> AccessDenied
            404, 410 -> Unavailable
            else -> Load
        }
    }
}

internal sealed class PageNetwork(val name: String) {
    object Available : PageNetwork("Available")
    object Offline : PageNetwork("Offline")
    // 同一页面能连续断网；每次恢复独立持有提示，不能用枚举单例代表不同轮次。
    class Review : PageNetwork("Review")

    companion object {
        fun restore(name: String?): PageNetwork = when (name) {
            Offline.name -> Offline
            "Review" -> Review()
            else -> Available
        }
    }
}

/** 只管本 Activity 的页面代，不持有 socket、会话或审批状态。所有变更都在主线程。 */
internal class RemoteAttachment {
    var current by mutableStateOf<Page?>(null)
        private set

    fun open(raw: String): Page? {
        val entry = RemoteControlUrlPolicy.resolve(raw) ?: return null
        // 同一入口的重复 Intent 不应打断页面内的重连或重新提交配对参数。
        current?.takeIf { RemoteControlUrlPolicy.sameEntry(it.entryUrl, entry) }?.let { return it }
        return Page(entry).also { current = it }
    }

    fun restore(state: Bundle): Page? {
        if (current != null) return null
        // 修复原因（2026-12-28）：保存值已是获准的 Web 地址，恢复不是新的深链入口。
        // 不接受 trim、深链改写或切换观察目标后才匹配的地址，也不能把未知网络提示当作已联网。
        val entryUrl = state.getString(KEY_REMOTE_ENTRY_URL) ?: return null
        if (RemoteControlUrlPolicy.resolve(entryUrl) != entryUrl) return null
        val failure = state.getString(KEY_FAILURE)?.let { name ->
            PageFailure.entries.find { it.name == name } ?: return null
        }
        val location = state.getString(KEY_REMOTE_URL)
        if (location == null && failure == null) return null
        if (location != null && RemoteControlUrlPolicy.resolveNavigation(entryUrl, Uri.parse(location)) != location) {
            return null
        }
        val networkName = state.getString(KEY_NETWORK)
        val network = PageNetwork.restore(networkName)
        if (network.name != networkName) return null
        return Page(entryUrl, location, failure, network).also { current = it }
    }

    inner class Page(
        val entryUrl: String,
        private val initialLocation: String? = entryUrl,
        initialFailure: PageFailure? = null,
        initialNetwork: PageNetwork = PageNetwork.Available,
    ) {
        // 仅活动页创建 WebView；无位置的失败页没有可加载地址，不能回退到 entryUrl。
        val url get() = checkNotNull(initialLocation) { "No approved location for this page" }
        var location by mutableStateOf(initialLocation)
            private set
        var failure by mutableStateOf(initialFailure)
            private set
        var network by mutableStateOf(initialNetwork)
            private set

        fun save(state: Bundle) {
            if (current !== this) return
            // 旋转不能跳过错误页重新提交已拒绝的请求，也不能恢复已清除的配对参数。
            state.putString(KEY_REMOTE_ENTRY_URL, entryUrl)
            state.putString(KEY_REMOTE_URL, location)
            state.putString(KEY_FAILURE, failure?.name)
            state.putString(KEY_NETWORK, network.name)
        }

        // 同址重试及 A → B → A 都不能只比 URL。先撤旧代，再由 Compose 释放对应视图。
        val isLive get() = current === this && failure == null
        val canInteract get() = isLive && network == PageNetwork.Available
        val canRetry get() = current === this && location != null && failure?.retryable != false &&
            (network == PageNetwork.Available || (network is PageNetwork.Review && failure != null))

        fun recordLocation(raw: String) {
            if (!isLive) return
            // 配对后页面可通过 replaceState 清除参数；失去合法当前位置时不能回退原链接。
            location = RemoteControlUrlPolicy.resolveNavigation(entryUrl, Uri.parse(raw))
            // 曾经仅把重试地址清空，导致越界文档仍能获得输入；失去当前位置后本代永久失效。
            if (location == null) fail(PageFailure.Unavailable)
        }

        fun networkChanged(available: Boolean) {
            if (current !== this) return
            if (!available) network = PageNetwork.Offline
            else if (network == PageNetwork.Offline) network = PageNetwork.Review()
        }

        fun returnToPage(expected: PageNetwork) {
            if (isLive && expected is PageNetwork.Review && network === expected) {
                network = PageNetwork.Available
            }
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

    private companion object {
        const val KEY_REMOTE_ENTRY_URL = "remoteEntryUrl"
        const val KEY_REMOTE_URL = "remoteUrl"
        const val KEY_FAILURE = "remotePageFailure"
        const val KEY_NETWORK = "remotePageNetwork"
    }
}

internal fun resolveRemoteUrlFromIntent(intent: Intent?): String? {
    // 修复原因（2026-12-28）：最近任务可能重放最初的 VIEW 或分享，和保活通知一样只唤回，不重新选目标。
    if (intent == null || intent.action == Intent.ACTION_MAIN ||
        (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
    ) return null
    intent.data?.let { return RemoteControlUrlPolicy.resolve(it) }
    return RemoteControlUrlPolicy.resolve(intent.getStringExtra(Intent.EXTRA_TEXT))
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
        if (savedInstanceState == null) {
            resolveRemoteUrlFromIntent(intent)?.let { openRemoteUrl(it) }
        } else if (attachment.restore(savedInstanceState) != null) {
            activatePage()
        } else {
            // 当前位置已失效，不留下能唤回旧页面的保活通知。
            RemoteControlKeepAliveService.stop(this)
        }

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
        attachment.current?.save(outState)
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
        activatePage()
        return true
    }

    private fun activatePage() {
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        requestNotificationPermissionIfNeeded()
        RemoteControlKeepAliveService.start(this)
    }

    private fun closeRemote(page: RemoteAttachment.Page) {
        if (!page.close()) return
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        RemoteControlKeepAliveService.stop(this)
    }

    private fun clearRecentLinks() {
        recentLinks = RemoteControlRecentLinksStore.clear(this)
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
        private const val REQUEST_NOTIFICATIONS = 4001
    }
}
