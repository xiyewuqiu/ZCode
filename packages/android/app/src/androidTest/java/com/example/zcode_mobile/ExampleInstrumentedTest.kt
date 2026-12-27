package com.example.zcode_mobile

import android.net.Uri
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
        page.returnToPage()
        assertFalse(page.canInteract)
        assertFalse(page.retry())
        page.networkChanged(true)
        page.networkChanged(true)
        assertFalse(page.canInteract)
        assertSame(page, attachment.current)
        page.returnToPage()
        assertTrue(page.canInteract)
        page.fail(PageFailure.AccessDenied)
        page.fail(PageFailure.Load)
        page.networkChanged(false)
        page.networkChanged(true)
        page.returnToPage()
        assertFalse(page.canInteract)
        assertFalse(page.retry())
        assertEquals(PageFailure.AccessDenied, page.failure)
        assertTrue(page.close())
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