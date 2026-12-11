package dev.buddy.control

import android.accessibilityservice.AccessibilityButtonController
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

    /** Set by the module while Buddy's JS is running: true if it took the tap. */
    @Volatile
    var onButton: (() -> Boolean)? = null

    /** The button was tapped while Buddy wasn't on screen: it was opened to dictate. */
    private val dictateRequested = java.util.concurrent.atomic.AtomicBoolean(false)

    fun takeDictateRequest(): Boolean = dictateRequested.getAndSet(false)
  }

  private var buttonCallback: Any? = null

  override fun onServiceConnected() {
    instance = this
    // The accessibility button (in the nav bar, or floating) starts and stops
    // dictation from any app.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val cb = object : AccessibilityButtonController.AccessibilityButtonCallback() {
        override fun onClicked(controller: AccessibilityButtonController) = buttonTapped()
      }
      accessibilityButtonController.registerAccessibilityButtonCallback(cb)
      buttonCallback = cb
    }
  }

  private fun buttonTapped() {
    if (onButton?.invoke() == true) return
    // Buddy isn't on screen, so it can't hear you: open it, and it floats as
    // the orb and starts dictating once it's up.
    dictateRequested.set(true)
    packageManager.getLaunchIntentForPackage(packageName)?.let {
      it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
      startActivity(it)
    }
  }

  override fun onUnbind(intent: Intent?): Boolean {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      (buttonCallback as? AccessibilityButtonController.AccessibilityButtonCallback)?.let {
        accessibilityButtonController.unregisterAccessibilityButtonCallback(it)
      }
    }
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

  // ---- dictation: text goes in at the cursor, not over the whole box ----------

  private class Field(val node: AccessibilityNodeInfo, val text: String, val start: Int, val end: Int)

  private fun field(): Field? {
    val node = focusedInput() ?: return null
    if (!node.isEditable) return null
    val showingHint = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && node.isShowingHintText
    val text = if (showingHint) "" else node.text?.toString() ?: ""
    var start = node.textSelectionStart
    var end = node.textSelectionEnd
    if (start < 0 || end < 0 || start > text.length || end > text.length) {
      start = text.length
      end = text.length
    }
    return Field(node, text, minOf(start, end), maxOf(start, end))
  }

  private fun write(f: Field, text: String, cursor: Int): Boolean {
    val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
    if (!f.node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) return false
    moveCursor(f.node, cursor.coerceIn(0, text.length))
    return true
  }

  private fun moveCursor(node: AccessibilityNodeInfo, at: Int) {
    val sel = Bundle().apply {
      putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, at)
      putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, at)
    }
    node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, sel)
  }

  /** Puts text where the cursor is (replacing a selection, like typing would). */
  fun insertText(text: String): Boolean {
    val f = field() ?: return false
    val out = f.text.substring(0, f.start) + text + f.text.substring(f.end)
    return write(f, out, f.start + text.length)
  }

  /** Deletes `chars` characters before the cursor ("scratch that"). */
  fun eraseText(chars: Int): Boolean {
    val f = field() ?: return false
    if (f.start != f.end) return write(f, f.text.substring(0, f.start) + f.text.substring(f.end), f.start)
    var from = f.start
    repeat(chars.coerceIn(0, 5000)) { if (from > 0) from = f.text.offsetByCodePoints(from, -1) }
    return write(f, f.text.substring(0, from) + f.text.substring(f.end), from)
  }

  /** The few keys a phone can press for you while dictating. */
  fun dictateKey(keys: String): Boolean {
    val f = field()
    return when (keys.lowercase()) {
      "enter" -> key("enter")
      "backspace" -> eraseText(1)
      "left" -> f != null && f.start > 0 && true.also { moveCursor(f.node, f.text.offsetByCodePoints(f.start, -1)) }
      "right" -> f != null && f.end < f.text.length && true.also { moveCursor(f.node, f.text.offsetByCodePoints(f.end, 1)) }
      "home" -> f != null && true.also { moveCursor(f.node, 0) }
      "end" -> f != null && true.also { moveCursor(f.node, f.text.length) }
      else -> false
    }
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
