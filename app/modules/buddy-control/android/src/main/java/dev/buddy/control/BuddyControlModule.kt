package dev.buddy.control

import android.app.Activity
import android.app.PictureInPictureParams
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import android.util.Rational
import android.view.WindowManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class BuddyControlModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val mic = Mic { pcm -> sendEvent("onAudio", mapOf("pcm" to pcm)) }
  private val speaker = Speaker()
  private var autoPip = false
  @Volatile
  private var foreground = false

  override fun definition() = ModuleDefinition {
    Name("BuddyControl")
    Events("onAudio", "onDictate")

    OnCreate {
      // The accessibility button: Buddy takes the tap if it's on screen (in
      // front, or floating as the orb); otherwise the service opens it.
      ControlService.onButton = {
        val activity = appContext.currentActivity
        val floating = activity != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && activity.isInPictureInPictureMode
        if (foreground || floating) {
          sendEvent("onDictate", emptyMap<String, Any>())
          true
        } else {
          false
        }
      }
    }
    OnActivityEntersForeground { foreground = true }
    OnActivityEntersBackground { foreground = false }

    // ---- dictation -------------------------------------------------------------
    Function("insertText") { text: String -> ControlService.instance?.insertText(text) ?: false }
    Function("eraseText") { chars: Int -> ControlService.instance?.eraseText(chars) ?: false }
    Function("dictateKey") { keys: String -> ControlService.instance?.dictateKey(keys) ?: false }
    Function("takeDictateRequest") { ControlService.takeDictateRequest() }

    // ---- voice ---------------------------------------------------------------
    Function("startMic") { mic.start() }
    Function("stopMic") { mic.stop() }
    Function("play") { pcm: String, rate: Int -> speaker.play(pcm, rate) }
    Function("flushPlayback") { speaker.flush() }

    // ---- messages and calls: opens the app with everything filled in ----------------
    Function("compose") { kind: String, to: String, text: String, subject: String, pkg: String? ->
      val intent = when (kind) {
        "sms" -> Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + Uri.encode(to))).putExtra("sms_body", text)
        "email" -> Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:" + Uri.encode(to, "@.+-_")))
          .putExtra(Intent.EXTRA_SUBJECT, subject).putExtra(Intent.EXTRA_TEXT, text)
        "call" -> Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + Uri.encode(to, "+")))
        else -> {
          val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
          if (!pkg.isNullOrBlank()) send.setPackage(pkg) else Intent.createChooser(send, "Send with")
        }
      }
      try {
        context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        null
      } catch (e: android.content.ActivityNotFoundException) {
        "No app on this phone can do that"
      }
    }

    // ---- screen control -----------------------------------------------------------
    Function("controlEnabled") { ControlService.instance != null }
    Function("openControlSettings") {
      context.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
    // Android 13+ hides accessibility switches for sideloaded apps until you
    // tap "Allow restricted settings" in the app's info page.
    Function("openAppInfo") {
      context.startActivity(
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
      )
    }
    AsyncFunction("screen") { params: Map<String, Any?>, promise: Promise ->
      Thread({
        try {
          promise.resolve(runScreen(params))
        } catch (e: Exception) {
          promise.resolve(mapOf("ok" to false, "detail" to "Screen control failed: ${e.message}"))
        }
      }, "buddy-screen").start()
    }

    // ---- the floating orb (picture-in-picture) -----------------------------------
    Function("enterPip") { enterPip() }
    Function("setAutoPip") { on: Boolean ->
      autoPip = on
      val activity = appContext.currentActivity
      if (activity != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        activity.runOnUiThread {
          try {
            activity.setPictureInPictureParams(pipParams().setAutoEnterEnabled(on).build())
          } catch (_: Exception) {
          }
        }
      }
    }
    Function("bringToFront") {
      val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)
      intent?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
      if (intent != null) context.startActivity(intent)
    }
    OnUserLeavesActivity {
      // Android 12+ does this by itself (setAutoEnterEnabled); older ones need a nudge.
      if (autoPip && Build.VERSION.SDK_INT < Build.VERSION_CODES.S) enterPip()
    }
    OnDestroy {
      ControlService.onButton = null
      mic.stop()
      speaker.release()
    }
  }

  private fun pipParams() = PictureInPictureParams.Builder().setAspectRatio(Rational(1, 1))

  private fun enterPip(): Boolean {
    val activity = appContext.currentActivity ?: return false
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    if (activity.isInPictureInPictureMode) return true
    activity.runOnUiThread {
      try {
        activity.enterPictureInPictureMode(pipParams().build())
      } catch (_: Exception) {
        activity.moveTaskToBack(true)
      }
    }
    return true
  }

  /** Gets Buddy's own window out of the way of the screenshot and the taps. */
  private fun stepAside() {
    val activity: Activity = appContext.currentActivity ?: return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && activity.isInPictureInPictureMode) return
    if (!activity.hasWindowFocus()) return
    val done = CountDownLatch(1)
    activity.runOnUiThread {
      try {
        activity.enterPictureInPictureMode(pipParams().build())
      } catch (_: Exception) {
        activity.moveTaskToBack(true)
      }
      done.countDown()
    }
    done.await(2, TimeUnit.SECONDS)
    Thread.sleep(900) // the shrink animation
  }

  private fun runScreen(params: Map<String, Any?>): Map<String, Any?> {
    val svc = ControlService.instance
      ?: return mapOf(
        "ok" to false,
        "detail" to "Screen control is off on this phone. Turn on \"Buddy screen control\" in Settings > Accessibility.",
      )
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return mapOf("ok" to false, "detail" to "Screen control needs Android 11 or newer")

    @Suppress("UNCHECKED_CAST")
    val steps = (params["steps"] as? List<Map<String, Any?>>) ?: emptyList()
    val maxWidth = ((params["max_width"] as? Number)?.toInt() ?: 1280).coerceIn(320, 1920)
    stepAside()

    val bounds = (svc.getSystemService(Context.WINDOW_SERVICE) as WindowManager).maximumWindowMetrics.bounds
    val (sw, sh) = bounds.width() to bounds.height()
    if (steps.isEmpty()) return finish(svc, true, "Took a screenshot", maxWidth, 100)

    val space = pair(params["space"])
    val screen = pair(params["screen"])
    if (space == null || screen == null || space.first <= 0 || space.second <= 0) {
      return mapOf("ok" to false, "detail" to "No screenshot to aim by. Look at the screen first.")
    }
    if ((screen.first > screen.second) != (sw > sh)) {
      return mapOf("ok" to false, "detail" to "The phone was rotated since the last look. Look again.")
    }
    // Screenshots are in screen pixels, which is what gestures use too.
    fun x(v: Any?) = ((v as Number).toFloat() * screen.first / space.first).coerceIn(0f, screen.first - 1f)
    fun y(v: Any?) = ((v as Number).toFloat() * screen.second / space.second).coerceIn(0f, screen.second - 1f)

    for ((i, st) in steps.withIndex()) {
      val what = st["do"] as? String ?: ""
      val ok = when (what) {
        "click" -> svc.tap(x(st["x"]), y(st["y"]))
        "double_click" -> svc.doubleTap(x(st["x"]), y(st["y"]))
        "long_press" -> svc.longPress(x(st["x"]), y(st["y"]))
        "drag" -> svc.swipe(x(st["x"]), y(st["y"]), x(st["to_x"]), y(st["to_y"]))
        "scroll" -> {
          val amount = (st["amount"] as? Number)?.toInt() ?: 3
          val cx = if (st["x"] != null) x(st["x"]) else screen.first / 2f
          val cy = if (st["y"] != null) y(st["y"]) else screen.second / 2f
          val dist = (minOf(kotlin.math.abs(amount), 6) * sh * 0.1f).coerceAtLeast(sh * 0.1f)
          // Scrolling down means the content moves up: swipe upwards.
          val dy = if (amount >= 0) -dist else dist
          svc.swipe(cx, (cy - dy / 2).coerceIn(1f, sh - 2f), cx, (cy + dy / 2).coerceIn(1f, sh - 2f), 400)
        }
        "type" -> svc.type(st["text"] as? String ?: "")
        "key" -> svc.key(st["keys"] as? String ?: "")
        "wait" -> {
          Thread.sleep((((st["seconds"] as? Number)?.toDouble() ?: 1.0).coerceIn(0.1, 10.0) * 1000).toLong())
          true
        }
        else -> false
      }
      if (!ok) {
        val why = if (what == "type" || what == "enter") " (is a text field selected?)" else ""
        return finish(svc, false, "Step ${i + 1} ($what) didn't work$why", maxWidth, 400)
      }
      Thread.sleep(150)
    }
    return finish(svc, true, "Did all ${steps.size} step(s)", maxWidth, 700)
  }

  /** Takes the closing screenshot so Buddy sees how things ended up. */
  private fun finish(svc: ControlService, ok: Boolean, detail: String, maxWidth: Int, settleMs: Long): Map<String, Any?> {
    Thread.sleep(settleMs)
    val (bmp, error) = svc.screenshot()
    if (bmp == null) return mapOf("ok" to false, "detail" to if (ok) (error ?: "Screenshot failed") else "$detail. ${error ?: ""}")
    val (sw, sh) = bmp.width to bmp.height
    val small = if (sw > maxWidth) Bitmap.createScaledBitmap(bmp, maxWidth, (sh.toLong() * maxWidth / sw).toInt(), true) else bmp
    val out = ByteArrayOutputStream()
    small.compress(Bitmap.CompressFormat.JPEG, 72, out)
    return mapOf(
      "ok" to ok,
      "detail" to detail,
      "image" to Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP),
      "width" to small.width,
      "height" to small.height,
      "screen_w" to sw,
      "screen_h" to sh,
    )
  }

  private fun pair(v: Any?): Pair<Int, Int>? {
    val list = v as? List<*> ?: return null
    val a = (list.getOrNull(0) as? Number)?.toInt() ?: return null
    val b = (list.getOrNull(1) as? Number)?.toInt() ?: return null
    return a to b
  }
}
