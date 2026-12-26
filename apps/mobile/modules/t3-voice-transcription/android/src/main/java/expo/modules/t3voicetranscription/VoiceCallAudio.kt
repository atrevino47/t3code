package expo.modules.t3voicetranscription

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.annotation.RequiresApi
import expo.modules.kotlin.Promise

@Suppress("DEPRECATION")
internal class VoiceCallAudio(
  private val context: Context,
  val id: String,
  private val background: Boolean,
  val title: String,
  val endLabel: String,
  private var ready: Promise?,
  private val onInterrupted: () -> Unit
) {
  private val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
  private val main = Handler(Looper.getMainLooper())
  private val service = Intent(context, VoiceCallService::class.java).setAction(id)
  private var closed = false
  private var timeout: Promise? = null
  private val expired = Runnable {
    timeout?.resolve(true)
    timeout = null
  }
  private var previousMode: Int? = null
  private var speaker = false
  private var sco = false
  private var headset: Int? = null
  private var cancelRouteWait: (() -> Unit)? = null
  private var focus: AudioFocusRequest? = null
  private val focusListener = AudioManager.OnAudioFocusChangeListener {
    if (it == AudioManager.AUDIOFOCUS_LOSS || it == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) interrupt()
  }
  private val devices = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(addedDevices: Array<AudioDeviceInfo>) {
      if (!closed) runCatching { selectRoute() }.onFailure { interrupt() }
    }

    override fun onAudioDevicesRemoved(removedDevices: Array<AudioDeviceInfo>) {
      // Do not move private audio from a disconnected headset to the loudspeaker.
      if (removedDevices.any { it.id == headset }) interrupt()
    }
  }

  fun start() {
    runCatching {
      check(context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
      if (background) {
        check(VoiceCallService.current == null)
        VoiceCallService.current = this
        // Called from the visible activity. Await foreground promotion before starting WebRTC.
        checkNotNull(context.startService(service))
      } else {
        activate()
      }
    }.onFailure { fail(it) }
  }

  fun activate() {
    if (closed || ready == null) return
    check(audio.mode != AudioManager.MODE_IN_CALL && audio.mode != AudioManager.MODE_RINGTONE)
    val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val attributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()
      val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(attributes)
        .setOnAudioFocusChangeListener(focusListener, main)
        .build()
      focus = request
      audio.requestAudioFocus(request)
    } else {
      audio.requestAudioFocus(focusListener, AudioManager.STREAM_VOICE_CALL, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
    }
    check(result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
    previousMode = audio.mode
    speaker = audio.isSpeakerphoneOn
    audio.mode = AudioManager.MODE_IN_COMMUNICATION
    audio.registerAudioDeviceCallback(devices, main)
    selectRoute()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && headset != null) {
      awaitHeadset()
    } else {
      connected()
    }
  }

  private fun connected() {
    cancelRouteWait?.invoke()
    ready?.resolve(null)
    ready = null
  }

  @RequiresApi(31)
  private fun awaitHeadset() {
    // setCommunicationDevice accepts a request before SCO or LE audio has actually switched.
    val listener = AudioManager.OnCommunicationDeviceChangedListener { selected ->
      if (selected?.id == headset) connected()
    }
    val timeout = Runnable { fail(IllegalStateException("Headset routing timed out.")) }
    audio.addOnCommunicationDeviceChangedListener(context.mainExecutor, listener)
    cancelRouteWait = {
      cancelRouteWait = null
      main.removeCallbacks(timeout)
      audio.removeOnCommunicationDeviceChangedListener(listener)
    }
    main.postDelayed(timeout, 5000L)
    if (audio.communicationDevice?.id == headset) connected()
  }

  private fun selectRoute() {
    val modern = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
    val outputs = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      audio.availableCommunicationDevices
    } else {
      audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
    }
    val wired = outputs.firstOrNull {
      it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET || it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
        it.type == AudioDeviceInfo.TYPE_USB_HEADSET
    }
    val bluetooth = outputs.firstOrNull {
      it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || (modern && it.type == AudioDeviceInfo.TYPE_BLE_HEADSET)
    }
    val device = wired ?: bluetooth
    if (device == null) {
      if (headset != null) interrupt()
      return
    }
    if (headset == device.id) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      check(audio.setCommunicationDevice(device))
    } else {
      audio.isSpeakerphoneOn = false
      if (wired == null && !sco && !audio.isBluetoothScoOn) {
        audio.startBluetoothSco()
        audio.isBluetoothScoOn = true
        sco = true
      } else if (wired != null && sco) {
        stopSco()
      }
    }
    headset = device.id
  }

  private fun stopSco() {
    audio.isBluetoothScoOn = false
    audio.stopBluetoothSco()
    sco = false
  }

  fun setTimeout(timeoutMs: Int, promise: Promise) {
    cancelTimeout()
    if (closed || timeoutMs <= 0) {
      promise.resolve(false)
      return
    }
    timeout = promise
    main.postDelayed(expired, timeoutMs.toLong())
  }

  private fun cancelTimeout() {
    main.removeCallbacks(expired)
    timeout?.resolve(false)
    timeout = null
  }

  fun fail(error: Throwable) {
    ready?.reject("voice-audio", "Could not activate audio.", error)
    ready = null
    stop()
  }

  fun interrupt() {
    if (closed) return
    stop()
    onInterrupted()
  }

  fun stop() {
    if (closed) return
    closed = true
    cancelRouteWait?.invoke()
    cancelTimeout()
    ready?.reject("voice-stopped", "Voice conversation ended.", null)
    ready = null
    if (VoiceCallService.current === this) {
      VoiceCallService.current = null
      context.stopService(service)
    }
    previousMode?.let { mode ->
      audio.unregisterAudioDeviceCallback(devices)
      // A disappearing route can reject cleanup. Still release communication mode and focus.
      runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          if (headset != null) audio.clearCommunicationDevice()
        } else {
          if (sco) stopSco()
          audio.isSpeakerphoneOn = speaker
        }
      }
      if (audio.mode == AudioManager.MODE_IN_COMMUNICATION) audio.mode = mode
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      focus?.let { audio.abandonAudioFocusRequest(it) }
    } else {
      audio.abandonAudioFocus(focusListener)
    }
  }
}
