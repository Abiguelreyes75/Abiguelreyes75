package com.mtx.music;

import android.animation.ValueAnimator;
import android.content.Context;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;

import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.ProgressiveMediaSource;

import org.schabi.newpipe.extractor.NewPipe;
import org.schabi.newpipe.extractor.ServiceList;
import org.schabi.newpipe.extractor.localization.ContentCountry;
import org.schabi.newpipe.extractor.localization.Localization;
import org.schabi.newpipe.extractor.services.youtube.YoutubeParsingHelper;
import org.schabi.newpipe.extractor.stream.AudioStream;
import org.schabi.newpipe.extractor.stream.AudioTrackType;
import org.schabi.newpipe.extractor.stream.DeliveryMethod;
import org.schabi.newpipe.extractor.stream.StreamInfo;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Reproductor propio: saca el audio del video de YouTube (NewPipe Extractor) y lo toca con ExoPlayer.
 * Así la música tiene su propia sesión de audio (el ecualizador sí funciona), entra y sale con
 * fundido (sin golpe al cambiar de canción) y respeta llamadas y otras apps (foco de audio).
 *
 * La página lo usa como si fuera el reproductor de YouTube: cada canción tiene un token, y los
 * eventos vuelven con window.__mtxAudio(token, tipo, a, b).
 */
class NativeAudio {

    interface Sink { void js(String code); }

    private static final String DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0";
    private static final long URL_TTL_MS = 4L * 60 * 60 * 1000; // los links de YouTube duran ~6 h

    private static boolean newPipeReady;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService pool = Executors.newFixedThreadPool(2);
    private final Map<String, String[]> urlCache = new ConcurrentHashMap<>(); // id -> {url, expira}
    private final Sink sink;
    private final ExoPlayer player;
    private final int sessionId;

    private long token;           // canción actual (0 = ninguna)
    private ValueAnimator fade;
    private float volume = 0f;
    private boolean wantPlay;

    NativeAudio(Context ctx, Sink sink) {
        this.sink = sink;
        synchronized (NativeAudio.class) {
            if (!newPipeReady) {
                NewPipe.init(NewPipeDownloader.get(), new Localization("es", "MX"), new ContentCountry("MX"));
                newPipeReady = true;
            }
        }
        AudioManager am = ctx.getSystemService(AudioManager.class);
        sessionId = am.generateAudioSessionId();

        player = new ExoPlayer.Builder(ctx).build();
        player.setAudioSessionId(sessionId);
        player.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), true); // pausa en llamadas
        player.setHandleAudioBecomingNoisy(true);
        player.setWakeMode(C.WAKE_MODE_NETWORK);
        player.addListener(new Player.Listener() {
            @Override public void onPlaybackStateChanged(int state) { report(); }
            @Override public void onIsPlayingChanged(boolean isPlaying) { report(); }
            @Override public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
                if (!playWhenReady && reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS) wantPlay = false;
                if (!playWhenReady && reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY) wantPlay = false;
                report();
            }
            @Override public void onPlayerError(PlaybackException error) {
                if (token != 0) send(token, "error", "'play'", "0");
            }
        });
        main.post(ticker);
    }

    int sessionId() { return sessionId; }

    // ------------------------------------------------------------------ eventos hacia la página

    private int lastState = -2;

    private void report() {
        if (token == 0) return;
        int st;
        int ps = player.getPlaybackState();
        if (ps == Player.STATE_ENDED) st = 0;
        else if (ps == Player.STATE_BUFFERING && player.getPlayWhenReady()) st = 3;
        else if (player.isPlaying()) st = 1;
        else if (ps == Player.STATE_READY) st = 2;
        else return;
        if (st == lastState) return;
        lastState = st;
        send(token, "state", String.valueOf(st), "0");
        sendTime();
    }

    private void sendTime() {
        if (token == 0) return;
        long dur = player.getDuration();
        double d = dur == C.TIME_UNSET ? 0 : dur / 1000.0;
        send(token, "time", String.valueOf(player.getCurrentPosition() / 1000.0), String.valueOf(d));
    }

    private final Runnable ticker = new Runnable() {
        @Override public void run() {
            if (token != 0 && player.isPlaying()) sendTime();
            main.postDelayed(this, 500);
        }
    };

    private void send(long tok, String type, String a, String b) {
        sink.js("window.__mtxAudio && window.__mtxAudio(" + tok + ",'" + type + "'," + a + "," + b + ")");
    }

    // ------------------------------------------------------------------ fundidos (sin golpes)

    private void fadeTo(float target, long ms, Runnable then) {
        if (fade != null) { fade.removeAllListeners(); fade.cancel(); }
        if (Math.abs(volume - target) < 0.01f || ms <= 0) {
            volume = target;
            player.setVolume(volume);
            if (then != null) then.run();
            return;
        }
        fade = ValueAnimator.ofFloat(volume, target);
        fade.setDuration(ms);
        fade.addUpdateListener(a -> { volume = (float) a.getAnimatedValue(); player.setVolume(volume); });
        fade.addListener(new android.animation.AnimatorListenerAdapter() {
            boolean cancelled;
            @Override public void onAnimationCancel(android.animation.Animator a) { cancelled = true; }
            @Override public void onAnimationEnd(android.animation.Animator a) { if (!cancelled && then != null) then.run(); }
        });
        fade.start();
    }

    private void fadeOutThen(Runnable then) {
        if (player.isPlaying()) fadeTo(0f, 220, then);
        else { fadeTo(0f, 0, null); then.run(); }
    }

    // ------------------------------------------------------------------ comandos de la página (hilo principal)

    void load(long tok, String videoId, double startSec) {
        token = tok;
        lastState = -2;
        wantPlay = true;
        fadeOutThen(() -> { if (token == tok) { player.stop(); player.clearMediaItems(); } });
        pool.execute(() -> {
            String[] r;
            try {
                r = resolve(videoId);
            } catch (Throwable e) {
                r = null;
            }
            final String[] res = r;
            main.post(() -> {
                if (token != tok) return;
                if (res == null) { send(tok, "error", "'extract'", "0"); return; }
                Map<String, String> headers = new HashMap<>();
                if (YoutubeParsingHelper.isWebStreamingUrl(res[0])) {
                    headers.put("Origin", "https://www.youtube.com");
                    headers.put("Referer", "https://www.youtube.com/");
                }
                DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                        .setUserAgent(res[1])
                        .setDefaultRequestProperties(headers)
                        .setAllowCrossProtocolRedirects(true)
                        .setConnectTimeoutMs(15000)
                        .setReadTimeoutMs(20000);
                player.setMediaSource(new ProgressiveMediaSource.Factory(http).createMediaSource(MediaItem.fromUri(Uri.parse(res[0]))));
                volume = 0f;
                player.setVolume(0f);
                player.prepare();
                if (startSec > 1) player.seekTo((long) (startSec * 1000));
                player.setPlayWhenReady(wantPlay);
                fadeTo(1f, 450, null);
            });
        });
    }

    void play(long tok) {
        if (tok != token) return;
        wantPlay = true;
        if (player.getPlaybackState() == Player.STATE_ENDED) player.seekTo(0);
        player.setPlayWhenReady(true);
        fadeTo(1f, 300, null);
    }

    void pause(long tok) {
        if (tok != token) return;
        wantPlay = false;
        fadeOutThen(() -> { if (!wantPlay) player.setPlayWhenReady(false); });
    }

    void seek(long tok, double sec) {
        if (tok != token) return;
        player.seekTo((long) (Math.max(0, sec) * 1000));
        sendTime();
    }

    void stop(long tok) {
        if (tok != token) return;
        token = 0;
        fadeOutThen(() -> { if (token == 0) { player.stop(); player.clearMediaItems(); } });
    }

    void release() {
        main.removeCallbacks(ticker);
        pool.shutdownNow();
        player.release();
    }

    // ------------------------------------------------------------------ YouTube → link del audio

    /** {url, userAgent} del mejor audio (original, no doblado). */
    private String[] resolve(String videoId) throws Exception {
        String[] c = urlCache.get(videoId);
        if (c != null && Long.parseLong(c[2]) > System.currentTimeMillis()) return new String[]{c[0], c[1]};

        StreamInfo info = StreamInfo.getInfo(ServiceList.YouTube, "https://www.youtube.com/watch?v=" + videoId);
        List<AudioStream> list = info.getAudioStreams();
        AudioStream best = null;
        int bestScore = Integer.MIN_VALUE;
        for (AudioStream s : list) {
            if (!s.isUrl() || s.getDeliveryMethod() != DeliveryMethod.PROGRESSIVE_HTTP) continue;
            AudioTrackType tt = s.getAudioTrackType();
            int score = s.getAverageBitrate();
            if (tt != null && tt != AudioTrackType.ORIGINAL) score -= 100000; // evita doblajes automáticos
            if (score > bestScore) { bestScore = score; best = s; }
        }
        if (best == null) throw new Exception("sin audio");
        String url = best.getContent();
        String ua = YoutubeParsingHelper.isVisionOsStreamingUrl(url) ? YoutubeParsingHelper.getVisionOsUserAgent(null) : DESKTOP_UA;
        urlCache.put(videoId, new String[]{url, ua, String.valueOf(System.currentTimeMillis() + URL_TTL_MS)});
        return new String[]{url, ua};
    }
}
