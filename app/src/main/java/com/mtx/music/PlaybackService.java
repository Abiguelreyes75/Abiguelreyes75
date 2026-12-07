package com.mtx.music;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.BroadcastReceiver;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioManager;
import android.os.SystemClock;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Servicio en primer plano mientras hay una canción: notificación con controles, controles en la
 * pantalla de bloqueo y botones de los audífonos (MediaSession). También evita que Android congele
 * la app con la pantalla apagada.
 */
public class PlaybackService extends Service {

    private static final String CHANNEL = "mtx_playback";
    private static final int NOTIF_ID = 7;
    private static volatile PlaybackService running;

    private MediaSession session;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private final Handler main = new Handler(Looper.getMainLooper());

    private boolean playing;
    private String title = "", artist = "", thumbUrl = "", loadedThumb = "";
    private double position, duration;
    private long posAt = SystemClock.elapsedRealtime(); // cuándo se midió position

    // audífonos desconectados → pausa (para que no suene de golpe por la bocina)
    private final BroadcastReceiver noisy = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) {
            if (playing) MainActivity.command("pause");
        }
    };
    private Bitmap art;

    /** Llamado desde la página (MainActivity.Bridge). */
    static void update(Context ctx, boolean playing, String title, String artist, String thumbnail, double position, double duration) {
        boolean hasTrack = title != null && !title.isEmpty();
        PlaybackService s = running;
        if (!hasTrack) {
            if (s != null) s.main.post(s::shutdown);
            return;
        }
        if (s != null) {
            s.main.post(() -> { s.position = position; s.posAt = SystemClock.elapsedRealtime(); s.duration = duration; s.apply(playing, title, artist, thumbnail); });
            return;
        }
        if (!playing) return; // no se arranca el servicio por una canción en pausa
        Intent i = new Intent(ctx, PlaybackService.class)
                .putExtra("playing", true).putExtra("title", title)
                .putExtra("artist", artist).putExtra("thumb", thumbnail)
                .putExtra("pos", position).putExtra("dur", duration);
        try {
            ctx.startForegroundService(i);
        } catch (Exception ignored) {
            // Android 12+ no deja arrancarlo desde segundo plano; se arranca la próxima vez con la app abierta
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        running = this;
        NotificationManager nm = getSystemService(NotificationManager.class);
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Reproducción", NotificationManager.IMPORTANCE_LOW);
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);

        session = new MediaSession(this, "MTXMusic");
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { MainActivity.command("toggle"); }
            @Override public void onPause() { MainActivity.command("toggle"); }
            @Override public void onSkipToNext() { MainActivity.command("next"); }
            @Override public void onSkipToPrevious() { MainActivity.command("prev"); }
            @Override public void onStop() { MainActivity.command("pause"); }
            @Override public void onSeekTo(long ms) {
                position = ms / 1000.0;
                posAt = SystemClock.elapsedRealtime();
                MainActivity.command("seek", position);
            }
        });
        session.setActive(true);

        IntentFilter f = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(noisy, f, Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(noisy, f);

        PowerManager pm = getSystemService(PowerManager.class);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "MTXMusic:playback");
        wakeLock.setReferenceCounted(false);
        WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        if (wm != null) {
            wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "MTXMusic:wifi");
            wifiLock.setReferenceCounted(false);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (action != null) {
            MainActivity.command(action); // botones de la notificación
        } else if (intent != null) {
            playing = intent.getBooleanExtra("playing", false);
            title = str(intent.getStringExtra("title"));
            artist = str(intent.getStringExtra("artist"));
            thumbUrl = str(intent.getStringExtra("thumb"));
            position = intent.getDoubleExtra("pos", 0);
            duration = intent.getDoubleExtra("dur", 0);
            posAt = SystemClock.elapsedRealtime();
        }
        Notification n = build();
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIF_ID, n);
            }
        } catch (Exception e) {
            stopSelf(); // Android no dejó ponerlo en primer plano (p. ej. una notificación vieja)
            return START_NOT_STICKY;
        }
        apply(playing, title, artist, thumbUrl);
        return START_NOT_STICKY;
    }

    private static String str(String s) { return s == null ? "" : s; }

    private void apply(boolean playing, String title, String artist, String thumb) {
        long now = SystemClock.elapsedRealtime();
        if (this.playing) position += (now - posAt) / 1000.0; // lo que avanzó desde la última medida
        posAt = now;
        this.playing = playing;
        this.title = str(title);
        this.artist = str(artist);
        this.thumbUrl = str(thumb);

        if (playing) {
            if (!wakeLock.isHeld()) wakeLock.acquire(6 * 60 * 60 * 1000L);
            if (wifiLock != null && !wifiLock.isHeld()) wifiLock.acquire();
        } else {
            if (wakeLock.isHeld()) wakeLock.release();
            if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        }

        session.setPlaybackState(new PlaybackState.Builder()
                .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
                        | PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SKIP_TO_PREVIOUS | PlaybackState.ACTION_STOP
                        | PlaybackState.ACTION_SEEK_TO)
                .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                        (long) (position * 1000), playing ? 1f : 0f, now)
                .build());
        MediaMetadata.Builder meta = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, this.title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, this.artist)
                .putLong(MediaMetadata.METADATA_KEY_DURATION, (long) (duration * 1000));
        if (art != null && this.thumbUrl.equals(loadedThumb)) meta.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, art);
        session.setMetadata(meta.build());

        getSystemService(NotificationManager.class).notify(NOTIF_ID, build());
        loadArt();
    }

    private void loadArt() {
        final String url = thumbUrl;
        if (url.isEmpty() || url.equals(loadedThumb) || !url.startsWith("https://")) return;
        loadedThumb = url;
        art = null;
        new Thread(() -> {
            Bitmap bmp = null;
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(8000);
                c.setReadTimeout(8000);
                try (InputStream in = c.getInputStream()) { bmp = BitmapFactory.decodeStream(in); }
                c.disconnect();
            } catch (Exception ignored) { }
            final Bitmap result = bmp;
            main.post(() -> {
                if (running != this || !url.equals(loadedThumb) || result == null) return;
                art = result;
                apply(playing, title, artist, thumbUrl);
            });
        }).start();
    }

    private PendingIntent action(String name, int code) {
        Intent i = new Intent(this, PlaybackService.class).setAction(name);
        return PendingIntent.getService(this, code, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private Notification build() {
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent content = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        Notification.Builder b = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_note)
                .setContentTitle(title.isEmpty() ? "MTX Music" : title)
                .setContentText(artist)
                .setContentIntent(content)
                .setOngoing(playing)
                .setShowWhen(false)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setColor(0xff1ed760)
                .addAction(new Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_prev), "Anterior", action("prev", 1)).build())
                .addAction(new Notification.Action.Builder(Icon.createWithResource(this, playing ? R.drawable.ic_pause : R.drawable.ic_play),
                        playing ? "Pausa" : "Reproducir", action("toggle", 2)).build())
                .addAction(new Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_next), "Siguiente", action("next", 3)).build())
                .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()).setShowActionsInCompactView(0, 1, 2));
        if (art != null) b.setLargeIcon(art);
        return b.build();
    }

    private void shutdown() {
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        shutdown(); // si cierras la app desde recientes, se detiene todo
    }

    @Override
    public void onDestroy() {
        running = null;
        try { unregisterReceiver(noisy); } catch (Exception ignored) { }
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        if (session != null) { session.setActive(false); session.release(); }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
