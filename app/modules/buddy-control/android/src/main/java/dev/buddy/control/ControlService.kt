package dev.buddy.control

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Path
import android.os.Build
import android.os.Bundle
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Buddy's hands on the phone: taps, swipes, typing and screenshots. It does
 * nothing on its own; BuddyControlModule calls it only to carry out steps you
 * approved in the app.
 */
class ControlService : AccessibilityService() {
  companion object {
    @Volatile
    var instance: ControlService? = null
      private set
  }

  override fun onServiceConnected() {
    instance = this
  }

  override fun onUnbind(intent: Intent?): Boolean {
    instance = null
    return super.onUnbind(intent)
  }

  override fun onDestroy() {
    instance = null
    super.onDestroy()
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) {}

  override fun onInterrupt() {}

  /** Runs a gesture and waits for it to finish. */
  private fun perform(vararg strokes: GestureDescription.StrokeDescription): Boolean {
    val builder = GestureDescription.Builder()
    strokes.forEach { builder.addStroke(it) }
    val done = CountDownLatch(1)
    var ok = false
    val sent = dispatchGesture(builder.build(), object : GestureResultCallback() {
      override fun onCompleted(gestureDescription: GestureDescription?) {
        ok = true
        done.countDown()
      }

      override fun onCancelled(gestureDescription: GestureDescription?) {
        done.countDown()
      }
    }, null)
    if (!sent) return false
    done.await(5, TimeUnit.SECONDS)
    return ok
  }

  private fun point(x: Float, y: Float) = Path().apply { moveTo(x, y) }

  fun tap(x: Float, y: Float) = perform(GestureDescription.StrokeDescription(point(x, y), 0, 60))

  fun longPress(x: Float, y: Float) = perform(GestureDescription.StrokeDescription(point(x, y), 0, 800))

  fun doubleTap(x: Float, y: Float) = perform(
    GestureDescription.StrokeDescription(point(x, y), 0, 50),
    GestureDescription.StrokeDescription(point(x, y), 140, 50),
  )

  fun swipe(x1: Float, y1: Float, x2: Float, y2: Float, ms: Long = 350): Boolean {
    val path = Path().apply {
      moveTo(x1, y1)
      lineTo(x2, y2)
    }
    return perform(GestureDescription.StrokeDescription(path, 0, ms))
  }

  private fun focusedInput(): AccessibilityNodeInfo? =
    rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: findFocus(AccessibilityNodeInfo.FOCUS_INPUT)

  /** Adds text to the text field that has focus. */
  fun type(text: String): Boolean {
    val node = focusedInput() ?: return false
    val showingHint = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && node.isShowingHintText
    val existing = if (showingHint) "" else node.text?.toString() ?: ""
    val args = Bundle().apply {
      putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, existing + text)
    }
    return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
  }

  fun key(name: String): Boolean = when (name.lowercase()) {
    "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
    "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
    "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
    "notifications" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
    "enter" -> Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
      (focusedInput()?.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id) ?: false)
    else -> false
  }

  /** The whole screen as a normal bitmap, or the reason there isn't one. */
  fun screenshot(): Pair<Bitmap?, String?> {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null to "Screenshots need Android 11 or newer"
    repeat(2) { attempt ->
      val done = CountDownLatch(1)
      var bitmap: Bitmap? = null
      var error: Int? = null
      takeScreenshot(Display.DEFAULT_DISPLAY, mainExecutor, object : TakeScreenshotCallback {
        override fun onSuccess(result: ScreenshotResult) {
          val buffer = result.hardwareBuffer
          bitmap = Bitmap.wrapHardwareBuffer(buffer, result.colorSpace)?.copy(Bitmap.Config.ARGB_8888, false)
          buffer.close()
          done.countDown()
        }

        override fun onFailure(errorCode: Int) {
          error = errorCode
          done.countDown()
        }
      })
      done.await(5, TimeUnit.SECONDS)
      bitmap?.let { return it to null }
      // Android allows about one screenshot a second.
      if (error == ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT && attempt == 0) Thread.sleep(1100) else return null to "Screenshot failed (code ${error ?: "timeout"})"
    }
    return null to "Screenshot failed"
  }
}
