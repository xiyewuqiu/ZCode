package com.example.zcode_mobile.remote

import android.net.Uri
import com.example.zcode_mobile.BuildConfig
import java.net.URI

private const val ZCODE_REMOTE_SCHEME = "zcode"
private const val ZCODE_REMOTE_HOST = "remote"

object RemoteControlUrlPolicy {
    private val remotePaths = setOf("/remote", "/remote/", "/remote/v4", "/remote/v4/")

    // 独立 Web 只在根路径挂接同源 /ws。旧局域网远控白名单不能用作开放根路径的依据。
    private val debugWebRoots = setOf(
        "http://localhost:3030/", "http://localhost:5173/",
        "http://127.0.0.1:3030/", "http://127.0.0.1:5173/",
        "http://10.0.2.2:3030/", "http://10.0.2.2:5173/",
    )

    // 整串匹配原始查询；不解码、不允许多个目标，也不接受网页请求交互权限。
    private val observationQuery = Regex("attach=[A-Za-z0-9_-]{1,256}")

    internal fun isObservation(url: String): Boolean = BuildConfig.DEBUG &&
        url.substringBefore('?') in debugWebRoots && observationQuery.matches(url.substringAfter('?', ""))

    fun resolve(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        return resolve(Uri.parse(trimmed))
    }

    fun resolve(uri: Uri?): String? {
        if (uri == null || !uri.isHierarchical) return null
        if (uri.scheme == ZCODE_REMOTE_SCHEME) {
            if (uri.encodedAuthority != ZCODE_REMOTE_HOST ||
                uri.encodedPath.orEmpty().let { it.isNotEmpty() && it != "/" }
            ) return null
            // 配对参数只交给固定的旧远控页，绝不拼到独立 Web 或从参数读取目标。
            val base = Uri.parse(BuildConfig.REMOTE_CONTROL_DEFAULT_URL).buildUpon()
            uri.encodedQuery?.let { base.encodedQuery(it) }
            uri.encodedFragment?.let { base.encodedFragment(it) }
            return base.build().toString().takeIf(::isHostedRemote)
        }
        return resolveWebUrl(uri.toString())
    }

    fun isAllowedRemoteUrl(raw: String?): Boolean = raw?.trim()?.let(::resolveWebUrl) != null

    /** 只有原生入口能选择另一条线路；页面跳转不能把旧配对切换到本机服务。 */
    fun resolveNavigation(entryUrl: String, uri: Uri): String? {
        val entry = resolveWebUrl(entryUrl) ?: return null
        val next = resolve(uri) ?: return null
        // 修复原因（2026-12-27）：同源跳转也能剥掉观察条件；独立页的入口和目标必须整串相等。
        if (entry in debugWebRoots || next in debugWebRoots || isObservation(entry) || isObservation(next)) {
            return next.takeIf { it == entry }
        }
        return next.takeIf { sameOrigin(Uri.parse(entry), Uri.parse(next)) }
    }

    /** 仅比较已通过 resolve 的原生入口；省略默认端口不能让已清理的配对参数再次加载。 */
    internal fun sameEntry(first: String, second: String): Boolean {
        val source = Uri.parse(first)
        val target = Uri.parse(second)
        return sameOrigin(source, target) && source.encodedPath == target.encodedPath &&
            source.encodedQuery == target.encodedQuery && source.encodedFragment == target.encodedFragment
    }

    // WebView 会省略默认端口，按实际 origin 比较；不改变获准地址中的配对参数。
    private fun sameOrigin(source: Uri, target: Uri): Boolean =
        source.scheme.equals(target.scheme, ignoreCase = true) &&
            source.host.equals(target.host, ignoreCase = true) &&
            effectivePort(source) == effectivePort(target)

    private fun effectivePort(uri: Uri): Int = when {
        uri.port != -1 -> uri.port
        uri.scheme.equals("https", ignoreCase = true) -> 443
        else -> 80
    }

    private fun resolveWebUrl(raw: String): String? {
        if (BuildConfig.DEBUG) {
            // 整串匹配，不丢弃 query、fragment 或 userinfo 后再放行。
            val root = raw.removeSuffix("/") + "/"
            if (root in debugWebRoots) return root
            if (isObservation(raw)) return raw
        }
        return raw.takeIf(::isHostedRemote)
    }

    private fun isHostedRemote(raw: String): Boolean {
        // Android Uri 容许非标准 authority；仅按 host 和 startsWith("/remote") 判断会
        // 放入带凭据、编码路径或相似前缀的地址。严格检查原始结构，不解码重写配对数据。
        val uri = runCatching { URI(raw) }.getOrNull() ?: return false
        val host = uri.host?.lowercase() ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (uri.rawPath.orEmpty() !in remotePaths || uri.rawUserInfo != null) return false
        val port = uri.port
        if (port != -1 && port !in 1..65535) return false
        val authority = if (port == -1) host else "$host:$port"
        if (!authority.equals(uri.rawAuthority, ignoreCase = true)) return false
        if (host == "zcode.z.ai") return scheme == "https" && (port == -1 || port == 443)
        return BuildConfig.DEBUG && (scheme == "http" || scheme == "https") && isDebugHost(host)
    }

    private fun isDebugHost(host: String): Boolean {
        if (host == "localhost" || host == "127.0.0.1" || host.endsWith(".local")) return true
        // 直接匹配 "10." 等前缀也会命中公网域名，必须确认四段都是合法的十进制地址。
        val parts = host.split('.')
        if (parts.size != 4) return false
        val octets = parts.map { part ->
            val value = part.toIntOrNull() ?: return false
            if (value !in 0..255 || value.toString() != part) return false
            value
        }
        return octets[0] == 10 || (octets[0] == 192 && octets[1] == 168) ||
            (octets[0] == 172 && octets[1] in 16..31)
    }
}
