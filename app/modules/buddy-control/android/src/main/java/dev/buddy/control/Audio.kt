package dev.buddy.control

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.util.Base64
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** The microphone as 16 kHz mono 16-bit PCM, in 100 ms chunks. */
class Mic(private val emit: (String) -> Unit) {
  @Volatile private var running = false

  /** Returns null when it's listening, or why it couldn't. */
  fun start(): String? {
    if (running) return null
    val rate = 16_000
    val min = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
    val rec = try {
      // VOICE_COMMUNICATION turns on the phone's echo cancelling, so Buddy
      // doesn't hear itself talking.
      AudioRecord(
        MediaRecorder.AudioSource.VOICE_COMMUNICATION, rate,
        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min, 3200 * 4),
      )
    } catch (e: SecurityException) {
      return "Microphone permission is needed"
    }
    if (rec.state != AudioRecord.STATE_INITIALIZED) {
      rec.release()
      return "The microphone is busy or unavailable"
    }
    if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(rec.audioSessionId)?.enabled = true
    if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(rec.audioSessionId)?.enabled = true
    running = true
    rec.startRecording()
    Thread({
      val buf = ByteArray(3200)
      while (running) {
        var off = 0
        while (off < buf.size && running) {
          val n = rec.read(buf, off, buf.size - off)
          if (n <= 0) break
          off += n
        }
        if (off == buf.size) emit(Base64.encodeToString(buf, Base64.NO_WRAP))
        else if (running) Thread.sleep(20)
      }
      try {
        rec.stop()
      } catch (_: IllegalStateException) {
      }
      rec.release()
    }, "buddy-mic").start()
    return null
  }

  fun stop() {
    running = false
  }
}

/** Plays Buddy's live voice: 16-bit mono PCM chunks, in order. */
class Speaker {
  private val queue = LinkedBlockingQueue<ByteArray>()
  private var track: AudioTrack? = null
  private var rate = 0
  @Volatile private var generation = 0

  @Synchronized
  fun play(pcmB64: String, sampleRate: Int) {
    val bytes = Base64.decode(pcmB64, Base64.DEFAULT)
    if (track == null || rate != sampleRate) {
      generation++ // the old writer thread stops
      track?.release()
      rate = sampleRate
      track = AudioTrack.Builder()
        .setAudioAttributes(
          AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ASSISTANT)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build(),
        )
        .setAudioFormat(
          AudioFormat.Builder()
            .setSampleRate(sampleRate)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build(),
        )
        .setTransferMode(AudioTrack.MODE_STREAM)
        .setBufferSizeInBytes(sampleRate * 2)
        .build()
        .also { it.play() }
      startWriter(track!!, generation)
    }
    queue.offer(bytes)
  }

  private fun startWriter(t: AudioTrack, gen: Int) {
    Thread({
      while (gen == generation && t.playState != AudioTrack.PLAYSTATE_STOPPED) {
        val chunk = queue.poll(500, TimeUnit.MILLISECONDS) ?: continue
        try {
          t.write(chunk, 0, chunk.size)
        } catch (_: IllegalStateException) {
          return@Thread
        }
      }
    }, "buddy-speaker").start()
  }

  /** You cut in: drop what hasn't been played. */
  @Synchronized
  fun flush() {
    queue.clear()
    track?.let {
      try {
        it.pause()
        it.flush()
        it.play()
      } catch (_: IllegalStateException) {
      }
    }
  }

  @Synchronized
  fun release() {
    generation++
    queue.clear()
    track?.release()
    track = null
  }
}
