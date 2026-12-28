package com.example.zcode_mobile

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.example.zcode_mobile.remote.RemoteControlUrlPolicy

import org.junit.Test
import org.junit.runner.RunWith

import org.junit.Assert.*

/**
 * Instrumented test, which will execute on an Android device.
 *
 * See [testing documentation](http://d.android.com/tools/testing).
 */
@RunWith(AndroidJUnit4::class)
class ExampleInstrumentedTest {
    @Test
    fun useAppContext() {
        // Context of the app under test.
        val appContext = InstrumentationRegistry.getInstrumentation().targetContext
        assertEquals("com.example.zcode_mobile", appContext.packageName)
    }

    @Test
    fun legacyLinksKeepTheirRemoteDestinationAndEncoding() {
        val suffix = "?name=Device%20A&sid=sample%2B1#part%2F2"
        for (path in listOf("/remote", "/remote/", "/remote/v4", "/remote/v4/")) {
            val url = "https://zcode.z.ai$path$suffix"
            assertEquals(url, RemoteControlUrlPolicy.resolve(url))
        }
        assertEquals(
            "https://zcode.z.ai/remote$suffix",
            RemoteControlUrlPolicy.resolve("zcode://remote$suffix"),
        )
        assertEquals(
            "http://192.168.1.2:5173/remote/v4".takeIf { BuildConfig.DEBUG },
            RemoteControlUrlPolicy.resolve("http://192.168.1.2:5173/remote/v4"),
        )
    }

    @Test
    fun standaloneWebIsLimitedToExplicitDebugRoots() {
        for (host in listOf("localhost", "127.0.0.1", "10.0.2.2")) {
            for (port in listOf(3030, 5173)) {
                val url = "http://$host:$port"
                val expected = "$url/".takeIf { BuildConfig.DEBUG }
                assertEquals(expected, RemoteControlUrlPolicy.resolve(url))
                assertEquals(expected, RemoteControlUrlPolicy.resolve(Uri.parse("$url/")))
            }
        }
    }

    @Test
    fun standaloneObservationIsAnExactDebugEntryNotAnOriginGrant() {
        for (root in listOf("http://10.0.2.2:3030/", "http://localhost:5173/", "http://127.0.0.1:3030/")) {
            val url = "${root}?attach=sess_A-1"
            assertEquals(url.takeIf { BuildConfig.DEBUG }, RemoteControlUrlPolicy.resolve(url))
            assertEquals(url.takeIf { BuildConfig.DEBUG }, RemoteControlUrlPolicy.resolveNavigation(url, Uri.parse(url)))
            for (other in listOf(root, "${root}?attach=sess_B", "${root}remote", "http://localhost:3030/?attach=sess_A-1")) {
                assertNull(RemoteControlUrlPolicy.resolveNavigation(url, Uri.parse(other)))
                assertNull(RemoteControlUrlPolicy.resolveNavigation(other, Uri.parse(url)))
            }
            for (suffix in listOf("", "A%2FB", "%41", "A+B", "A/", "A#part", "A&mode=interactive",
                "A&attach=B", "A&workspace=other", "A&sid=other", "x".repeat(257))) {
                assertNull(RemoteControlUrlPolicy.resolve("${root}?attach=$suffix"))
            }
        }
        assertNull(RemoteControlUrlPolicy.resolve("http://192.168.1.2:3030/?attach=A"))
        assertNull(RemoteControlUrlPolicy.resolve("https://zcode.z.ai/?attach=A"))
    }

    @Test
    fun standaloneObservationCannotRestoreOrRetryAsAWorkbench() {
        if (!BuildConfig.DEBUG) return
        val root = "http://localhost:3030/"
        val url = "${root}?attach=sess_A"
        val attachment = RemoteAttachment()
        val first = requireNotNull(attachment.open(url))
        assertSame(first, attachment.open(url))
        assertTrue(first.retry())
        val state = Bundle()
        requireNotNull(attachment.current).save(state)
        val restored = requireNotNull(RemoteAttachment().restore(state))
        assertEquals(url, restored.url)
        state.putString("remoteUrl", root)
        assertNull(RemoteAttachment().restore(state))
        restored.recordLocation(root)
        assertFalse(restored.canInteract)
        assertFalse(restored.retry())
        assertNull(restored.location)
    }

    @Test
    fun otherOriginsPathsAndPairingParametersNeverSelectStandaloneWeb() {
        for (url in listOf(
            "https://zcode.z.ai/", "http://zcode.z.ai/remote", "https://zcode.z.ai:8443/remote",
            "https://user@zcode.z.ai/remote", "https://zcode.z.ai.example/remote",
            "https://zcode.z.ai/remote-other", "https://zcode.z.ai/remote%2Fv4",
            "https://zcode.z.ai/remote/../", "https://zcode.z.ai/remote/v4/extra",
            "zcode://user@remote", "zcode://remote:3030", "zcode://remote/other",
            "http://localhost:3030/?remote=sample", "http://localhost:3030/?sid=sample",
            "http://localhost:3030/#fragment", "http://localhost:3030/ws", "http://localhost:3030//",
            "http://localhost:8080/", "http://user@localhost:5173/", "http://desktop.local:5173/",
            "http://192.168.1.2:5173/", "http://10.0.2.2.example:3030/", "http://10.example/remote",
        )) {
            assertNull(url, RemoteControlUrlPolicy.resolve(url))
        }
    }

    @Test
    fun sameEntryWakeRetainsThePageButRetryRetiresEveryOldCallback() {
        val remote = "https://zcode.z.ai/remote"
        val entry = "$remote?sid=sample#part"
        val attachment = RemoteAttachment()
        val first = requireNotNull(attachment.open(entry))
        first.recordLocation("$remote/v4")
        assertSame(first, attachment.open(entry))
        assertNull(attachment.open("https://zcode.z.ai/"))
        assertTrue(first.retry())
        val next = requireNotNull(attachment.current)
        assertNotSame(first, next)
        assertEquals("$remote/v4", next.url)
        assertFalse(first.canInteract)
        first.fail(PageFailure.Load)
        first.networkChanged(false)
        assertFalse(first.retry())
        assertFalse(first.close())
        assertSame(next, attachment.current)
        assertTrue(next.canInteract)
        assertTrue(next.retry())
        assertNotSame(next, attachment.current)
        assertEquals(next.url, attachment.current?.url)
    }

    @Test
    fun switchingBackOrClosingCannotReviveAnOldPage() {
        val attachment = RemoteAttachment()
        val entry = "https://zcode.z.ai/remote"
        val first = requireNotNull(attachment.open(entry))
        val second = requireNotNull(attachment.open("$entry/v4"))
        val third = requireNotNull(attachment.open(entry))
        assertFalse(first.close())
        assertFalse(second.retry())
        assertTrue(third.canInteract)
        third.recordLocation("http://localhost:3030/")
        assertFalse(third.retry())
        assertTrue(third.close())
        assertFalse(third.retry())
        assertNull(attachment.current)
    }

    @Test
    fun networkReturnRequiresReviewAndDoesNotReopenADeniedPage() {
        val attachment = RemoteAttachment()
        val page = requireNotNull(attachment.open("https://zcode.z.ai/remote"))
        page.networkChanged(false)
        page.returnToPage(page.network)
        assertFalse(page.canInteract)
        assertFalse(page.retry())
        page.networkChanged(true)
        page.networkChanged(true)
        assertFalse(page.canInteract)
        assertSame(page, attachment.current)
        page.returnToPage(page.network)
        assertTrue(page.canInteract)
        page.fail(PageFailure.AccessDenied)
        page.fail(PageFailure.Load)
        page.networkChanged(false)
        page.networkChanged(true)
        page.returnToPage(page.network)
        assertFalse(page.canInteract)
        assertFalse(page.retry())
        assertEquals(PageFailure.AccessDenied, page.failure)
        assertTrue(page.close())
    }

    @Test
    fun staleNetworkReviewCannotUnlockTheNextOutageOnTheSamePage() {
        val attachment = RemoteAttachment()
        val page = requireNotNull(attachment.open("https://zcode.z.ai/remote"))
        page.networkChanged(false)
        page.networkChanged(true)
        val first = page.network
        page.networkChanged(true)
        assertSame(first, page.network)
        page.networkChanged(false)
        page.networkChanged(true)
        val second = page.network
        assertNotSame(first, second)
        page.returnToPage(first)
        assertSame(second, page.network)
        assertFalse(page.canInteract)
        assertFalse(page.retry())
        assertSame(page, attachment.current)

        val saved = Bundle()
        page.save(saved)
        page.returnToPage(second)
        assertTrue(page.canInteract)
        assertTrue(page.close())
        val restored = requireNotNull(attachment.restore(saved))
        restored.returnToPage(second)
        assertFalse(restored.canInteract)
        restored.returnToPage(restored.network)
        assertTrue(restored.canInteract)
    }

    @Test
    fun failedDocumentWaitsForExplicitRetryEvenWhenNetworkReturns() {
        val attachment = RemoteAttachment()
        val page = requireNotNull(attachment.open("https://zcode.z.ai/remote"))
        page.networkChanged(false)
        page.fail(PageFailure.Load)
        assertFalse(page.retry())
        page.networkChanged(true)
        assertSame(page, attachment.current)
        assertFalse(page.canInteract)
        assertTrue(page.retry())
        assertNull(attachment.current?.failure)
    }

    @Test
    fun restoringFailureDoesNotResendTheEntryOrBypassRecovery() {
        val entry = "https://zcode.z.ai/remote"
        for (code in listOf(401, 403, 404, 410, 503)) {
            val page = requireNotNull(RemoteAttachment().open("$entry?sid=sample"))
            page.recordLocation(entry)
            page.fail(PageFailure.fromHttp(code))
            page.networkChanged(false)
            val saved = Bundle()
            page.save(saved)
            page.close()
            val restored = requireNotNull(RemoteAttachment().restore(saved))
            assertEquals(entry, restored.url)
            assertFalse(restored.isLive)
            assertFalse(restored.retry())
            restored.networkChanged(true)
            assertEquals(code == 503, restored.retry())
        }
        assertNull(RemoteAttachment().restore(Bundle()))
    }

    @Test
    fun normalizedOriginWakeCannotReopenClearedPairingParameters() {
        val attachment = RemoteAttachment()
        val remote = "https://zcode.z.ai/remote"
        val suffix = "?sid=sample%2B1#first"
        val page = requireNotNull(attachment.open("https://ZCODE.Z.AI:443/remote$suffix"))
        page.recordLocation(remote)
        assertSame(page, attachment.open("$remote$suffix"))
        assertEquals(remote, page.location)
        val next = requireNotNull(attachment.open("$remote?sid=other#first"))
        assertFalse(page.canInteract)
        assertTrue(next.canInteract)
        val last = requireNotNull(attachment.open("$remote?sid=other#second"))
        assertFalse(next.canInteract)
        assertTrue(last.canInteract)
    }

    @Test
    fun invalidMainDocumentCannotKeepInteractingOrRestoreThePairingUrl() {
        val entry = "https://zcode.z.ai:443/remote?sid=sample"
        val attachment = RemoteAttachment()
        val page = requireNotNull(attachment.open(entry))
        page.recordLocation("https://zcode.z.ai/remote/v4")
        assertTrue(page.canInteract)
        assertEquals("https://zcode.z.ai/remote/v4", page.location)
        page.recordLocation("https://zcode.z.ai/")
        page.networkChanged(false)
        page.networkChanged(true)
        page.returnToPage(page.network)
        assertNull(page.location)
        assertFalse(page.canInteract)
        assertFalse(page.retry())
        assertEquals(PageFailure.Unavailable, page.failure)
        var saved = Bundle()
        page.save(saved)
        // 修复原因（2026-12-27）：失败页可恢复提示，但不能恢复已撤销的位置或生成可加载的页面。
        repeat(2) {
            val restored = requireNotNull(RemoteAttachment().restore(saved))
            assertEquals(PageFailure.Unavailable, restored.failure)
            assertNull(restored.location)
            assertFalse(restored.isLive)
            assertFalse(restored.canInteract)
            assertFalse(restored.canRetry)
            assertFalse(restored.retry())
            saved = Bundle().also { restored.save(it) }
            assertNull(saved.getString("remoteUrl"))
        }
    }

    @Test
    fun unrecognizedFailureOrMissingTargetCannotRestoreAnActivePage() {
        val saved = Bundle()
        val page = requireNotNull(RemoteAttachment().open("https://zcode.z.ai/remote"))
        page.save(saved)
        saved.putString("remotePageFailure", "unknown")
        assertNull(RemoteAttachment().restore(saved))
        saved.remove("remotePageFailure")
        saved.remove("remoteUrl")
        assertNull(RemoteAttachment().restore(saved))
    }

    @Test
    fun wakeAndRejectedDataCannotChooseAnAlternateTextTarget() {
        val remote = "https://zcode.z.ai/remote"
        val wake = Intent(Intent.ACTION_MAIN, Uri.parse(remote)).putExtra(Intent.EXTRA_TEXT, remote)
        val rejected = Intent(Intent.ACTION_VIEW, Uri.parse("https://zcode.z.ai/"))
            .putExtra(Intent.EXTRA_TEXT, remote)
        assertNull(resolveRemoteUrlFromIntent(wake))
        assertNull(resolveRemoteUrlFromIntent(rejected))
        assertEquals(remote, resolveRemoteUrlFromIntent(Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, remote)))
        assertEquals(remote, resolveRemoteUrlFromIntent(Intent(Intent.ACTION_VIEW, Uri.parse(remote))))
    }

    @Test
    fun historyAndNotificationWakeCannotReplaceOrReviveAnObservationAcrossRotations() {
        val root = "http://localhost:3030/"
        val first = "${root}?attach=sess_A"
        val second = "${root}?attach=sess_B"
        val wake = Intent(Intent.ACTION_MAIN)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val history = Intent(Intent.ACTION_VIEW, Uri.parse(first))
            .addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)
            .putExtra(Intent.EXTRA_TEXT, "https://zcode.z.ai/remote")
        val share = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, second)
        val view = Intent(Intent.ACTION_VIEW, Uri.parse(first))
        assertNull(resolveRemoteUrlFromIntent(wake))
        assertNull(resolveRemoteUrlFromIntent(history))
        assertNull(resolveRemoteUrlFromIntent(Intent(share).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)))
        assertEquals(first.takeIf { BuildConfig.DEBUG }, resolveRemoteUrlFromIntent(view))
        assertEquals(second.takeIf { BuildConfig.DEBUG }, resolveRemoteUrlFromIntent(share))
        if (!BuildConfig.DEBUG) {
            val saved = Bundle().apply {
                putString("remoteEntryUrl", first)
                putString("remoteUrl", first)
                putString("remotePageNetwork", "Available")
            }
            assertNull(RemoteAttachment().restore(saved))
            assertNull(RemoteAttachment().open(first))
            return
        }

        var owner = RemoteAttachment()
        fun deliver(intent: Intent) {
            resolveRemoteUrlFromIntent(intent)?.let { owner.open(it) }
        }
        deliver(view)
        val old = requireNotNull(owner.current)
        deliver(share)
        old.recordLocation(first)
        assertFalse(old.close())
        val selected = requireNotNull(owner.current)
        selected.networkChanged(false)
        selected.networkChanged(true)
        repeat(2) {
            val current = requireNotNull(owner.current)
            val review = current.network
            deliver(wake)
            deliver(history)
            assertSame(current, owner.current)
            assertSame(review, current.network)
            val saved = Bundle().also { current.save(it) }
            assertTrue(current.close())
            owner = RemoteAttachment()
            val restored = requireNotNull(owner.restore(saved))
            assertEquals(second, restored.entryUrl)
            assertEquals(second, restored.location)
            assertTrue(restored.network is PageNetwork.Review)
            restored.returnToPage(review)
            assertFalse(restored.canInteract)
            assertFalse(restored.retry())
        }
        assertTrue(requireNotNull(owner.current).close())
        deliver(history)
        deliver(wake)
        assertNull(owner.current)
    }

    @Test
    fun savedPagesRejectReparsedEntryAliasesAndUnknownNetworkHints() {
        val entry = "https://zcode.z.ai/remote"
        val page = requireNotNull(RemoteAttachment().open(entry))
        val state = Bundle().also { page.save(it) }
        for ((key, value) in listOf(
            "remoteEntryUrl" to " $entry ", "remoteEntryUrl" to "zcode://remote",
            "remoteUrl" to "zcode://remote", "remotePageNetwork" to "unknown",
        )) {
            assertNull(RemoteAttachment().restore(Bundle(state).apply { putString(key, value) }))
        }
        assertEquals(entry, RemoteAttachment().restore(state)?.location)
    }

    @Test
    fun pageNavigationCannotSwitchAttachment() {
        val remote = "https://zcode.z.ai/remote"
        val local = "http://localhost:5173/"
        assertEquals(
            "$remote/v4",
            RemoteControlUrlPolicy.resolveNavigation(remote, Uri.parse("$remote/v4")),
        )
        assertNull(RemoteControlUrlPolicy.resolveNavigation(remote, Uri.parse(local)))
        assertNull(RemoteControlUrlPolicy.resolveNavigation(local, Uri.parse("http://localhost:3030/")))
        assertNull(RemoteControlUrlPolicy.resolveNavigation(local, Uri.parse("${local}remote")))
        assertNull(RemoteControlUrlPolicy.resolveNavigation("${local}remote", Uri.parse(local)))
        assertEquals(
            local.takeIf { BuildConfig.DEBUG },
            RemoteControlUrlPolicy.resolveNavigation(local, Uri.parse(local)),
        )
    }
}