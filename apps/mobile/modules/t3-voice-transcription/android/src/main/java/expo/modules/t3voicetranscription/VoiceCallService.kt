package expo.modules.t3voicetranscription

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

private const val CHANNEL_ID = "voice-conversation"
private const val NOTIFICATION_ID = 32063

/** Keeps an already-authorized WebRTC call alive. The service can never initiate capture. */
class VoiceCallService : Service() {
  companion object {
    // Module callbacks and service lifecycle run on the main thread. An old notification
    // or a delayed start command must never attach to the next call.
    internal var current: VoiceCallAudio? = null
  }

  private var owner: VoiceCallAudio? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val call = current
    if (call == null) {
      stopSelf(startId)
    } else if (intent != null && intent.action == call.id) {
      if (intent.getBooleanExtra("end", false)) {
        call.interrupt()
      } else {
        owner = call
        runCatching {
          val notification = buildNotification(call)
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
          } else {
            startForeground(NOTIFICATION_ID, notification)
          }
          call.activate()
        }.onFailure { call.fail(it) }
      }
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    owner?.interrupt()
    super.onDestroy()
  }

  @Suppress("DEPRECATION")
  private fun buildNotification(call: VoiceCallAudio): Notification {
    val manager = requireNotNull(getSystemService(NotificationManager::class.java))
    check(manager.areNotificationsEnabled())
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(CHANNEL_ID, call.title, NotificationManager.IMPORTANCE_LOW)
      channel.setShowBadge(false)
      manager.createNotificationChannel(channel)
      check(manager.getNotificationChannel(CHANNEL_ID)?.importance != NotificationManager.IMPORTANCE_NONE)
      Notification.Builder(this, CHANNEL_ID)
    } else {
      Notification.Builder(this)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    }
    val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    val end = Intent(this, VoiceCallService::class.java).setAction(call.id).putExtra("end", true)
    packageManager.getLaunchIntentForPackage(packageName)?.let {
      builder.setContentIntent(PendingIntent.getActivity(this, 0, it, flags))
    }
    return builder
      .setContentTitle(call.title)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setCategory(Notification.CATEGORY_SERVICE)
      .setOngoing(true)
      .setShowWhen(false)
      .addAction(
        android.R.drawable.ic_menu_close_clear_cancel,
        call.endLabel,
        PendingIntent.getService(this, 0, end, flags)
      )
      .build()
  }
}
