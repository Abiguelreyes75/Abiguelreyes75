package com.mtx.music;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.ContentObserver;
import android.media.AudioManager;
import android.media.audiofx.AudioEffect;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Pantalla única: un WebView con la app MTX Music (assets/www).
 * La página se sirve desde https://appassets.androidplatform.net para que el reproductor de YouTube
 * reciba un origen https normal (con file:// YouTube rechaza el video).
 */
public class MainActivity extends Activity {

    static final String HOST = "appassets.androidplatform.net";
    static volatile MainActivity instance;

    private KeepAliveWebView web;
    private final ExecutorService pool = Executors.newFixedThreadPool(4);
    private AudioFx fx;
    private NativeAudio player;
    private AudioManager audio;
    private ContentObserver volumeObserver;
    private int lastVolume = -1;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        instance = this;
        getWindow().setStatusBarColor(Color.parseColor("#09090b"));
        getWindow().setNavigationBarColor(Color.parseColor("#09090b"));

        // Los botones de volumen siempre mueven el volumen multimedia, y la barra de la app lo sigue
        audio = getSystemService(AudioManager.class);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        lastVolume = volumePercent();
        volumeObserver = new ContentObserver(new Handler(Looper.getMainLooper())) {
            @Override
            public void onChange(boolean selfChange) {
                int v = volumePercent();
                if (v == lastVolume) return;
                lastVolume = v;
                command("sysvol", v);
            }
        };
        getContentResolver().registerContentObserver(Settings.System.CONTENT_URI, true, volumeObserver);

        web = new KeepAliveWebView(this);
        web.setBackgroundColor(Color.parseColor("#09090b"));
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);                  // playlists, Me gusta, recientes (localStorage)
        s.setMediaPlaybackRequiresUserGesture(false);  // la siguiente canción arranca sola
        s.setAllowFileAccess(false);
        s.setUserAgentString(s.getUserAgentString().replace("; wv)", ")"));

        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (!HOST.equals(u.getHost())) return null;
                String path = u.getPath();
                if (path == null || path.equals("/") || path.isEmpty()) path = "/index.html";
                if (path.contains("..")) return null;
                try {
                    InputStream in = getAssets().open("www" + path);
                    return new WebResourceResponse(mime(path), "UTF-8", in);
                } catch (Exception e) {
                    return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", null, null);
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                if (!req.isForMainFrame()) return false;
                Uri u = req.getUrl();
                if (HOST.equals(u.getHost())) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;
            }
        });

        // reproductor propio (audio de YouTube con ExoPlayer) y sus efectos
        player = new NativeAudio(this, js -> runOnUiThread(() -> { if (web != null) web.evaluateJavascript(js, null); }));
        fx = new AudioFx(player.sessionId());
        sendBroadcast(effectSession(AudioEffect.ACTION_OPEN_AUDIO_EFFECT_CONTROL_SESSION)); // ecualizadores del sistema (Dolby, Wavelet...)

        web.addJavascriptInterface(new Bridge(), "MtxNative");
        web.loadUrl("https://" + HOST + "/index.html");

        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
        }
    }

    private static String mime(String path) {
        String p = path.toLowerCase();
        if (p.endsWith(".html")) return "text/html";
        if (p.endsWith(".js")) return "application/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".json")) return "application/json";
        return "application/octet-stream";
    }

    private int volumePercent() {
        int max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
        if (max <= 0) return 0;
        return Math.round(audio.getStreamVolume(AudioManager.STREAM_MUSIC) * 100f / max);
    }

    /** Botones de la notificación, pantalla de bloqueo y audífonos → la página. */
    static void command(String cmd) {
        command(cmd, Double.NaN);
    }

    static void command(String cmd, double value) {
        MainActivity a = instance;
        if (a == null || a.web == null) return;
        final String arg = Double.isNaN(value) ? "" : "," + value;
        final String js = "window.__mtxCmd && window.__mtxCmd(" + JSONObject.quote(cmd) + arg + ")";
        a.runOnUiThread(() -> { if (a.web != null) a.web.evaluateJavascript(js, null); });
    }

    @Override
    public void onBackPressed() {
        web.evaluateJavascript("window.__mtxBack ? window.__mtxBack() : false", v -> {
            if (!"true".equals(v)) moveTaskToBack(true); // al fondo, sin cerrar: la música sigue
        });
    }

    @Override
    protected void onPause() {
        super.onPause();
        // A propósito NO se llama web.onPause(): así el reproductor sigue sonando en segundo plano.
    }

    @Override
    protected void onDestroy() {
        instance = null;
        if (volumeObserver != null) getContentResolver().unregisterContentObserver(volumeObserver);
        if (player != null) sendBroadcast(effectSession(AudioEffect.ACTION_CLOSE_AUDIO_EFFECT_CONTROL_SESSION));
        if (fx != null) fx.release();
        if (player != null) player.release();
        stopService(new Intent(this, PlaybackService.class));
        if (web != null) { web.destroy(); web = null; }
        pool.shutdownNow();
        super.onDestroy();
    }

    private Intent effectSession(String action) {
        return new Intent(action)
                .putExtra(AudioEffect.EXTRA_AUDIO_SESSION, player.sessionId())
                .putExtra(AudioEffect.EXTRA_PACKAGE_NAME, getPackageName())
                .putExtra(AudioEffect.EXTRA_CONTENT_TYPE, AudioEffect.CONTENT_TYPE_MUSIC);
    }

    private Intent systemEqIntent() {
        return new Intent(AudioEffect.ACTION_DISPLAY_AUDIO_EFFECT_CONTROL_PANEL)
                .putExtra(AudioEffect.EXTRA_AUDIO_SESSION, player.sessionId())
                .putExtra(AudioEffect.EXTRA_PACKAGE_NAME, getPackageName())
                .putExtra(AudioEffect.EXTRA_CONTENT_TYPE, AudioEffect.CONTENT_TYPE_MUSIC);
    }

    /** Lo que la página puede pedirle a Android (window.MtxNative). */
    class Bridge {

        /** Peticiones a YouTube sin CORS. Responde con window.__mtxHttpDone(id, status, body). */
        @JavascriptInterface
        public void http(String id, String method, String url, String body, String headersJson) {
            pool.execute(() -> {
                int status = 0;
                String text = "";
                HttpURLConnection c = null;
                try {
                    URL u = new URL(url);
                    String host = u.getHost();
                    if (!"https".equals(u.getProtocol()) || !(host.equals("youtube.com") || host.endsWith(".youtube.com") || host.equals("lrclib.net"))) {
                        throw new SecurityException("host no permitido");
                    }
                    c = (HttpURLConnection) u.openConnection();
                    c.setConnectTimeout(12000);
                    c.setReadTimeout(12000);
                    c.setRequestMethod("POST".equals(method) ? "POST" : "GET");
                    JSONObject h = new JSONObject(headersJson == null || headersJson.isEmpty() ? "{}" : headersJson);
                    for (Iterator<String> it = h.keys(); it.hasNext(); ) {
                        String k = it.next();
                        c.setRequestProperty(k, h.optString(k));
                    }
                    if ("POST".equals(method) && body != null) {
                        c.setDoOutput(true);
                        try (OutputStream out = c.getOutputStream()) { out.write(body.getBytes(StandardCharsets.UTF_8)); }
                    }
                    status = c.getResponseCode();
                    InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
                    if (in != null) {
                        try (InputStream is = in) {
                            ByteArrayOutputStream buf = new ByteArrayOutputStream();
                            byte[] b = new byte[16384];
                            int n;
                            while ((n = is.read(b)) > 0) buf.write(b, 0, n);
                            text = new String(buf.toByteArray(), StandardCharsets.UTF_8);
                        }
                    }
                } catch (Exception e) {
                    status = 0;
                    text = "";
                } finally {
                    if (c != null) c.disconnect();
                }
                final String js = "window.__mtxHttpDone(" + JSONObject.quote(id) + "," + status + "," + JSONObject.quote(text) + ")";
                runOnUiThread(() -> { if (web != null) web.evaluateJavascript(js, null); });
            });
        }

        /** Estado del reproductor → notificación multimedia (y mantiene viva la app con la pantalla apagada). */
        @JavascriptInterface
        public void setPlaying(boolean playing, String title, String artist, String thumbnail, double position, double duration) {
            PlaybackService.update(MainActivity.this, playing, title, artist, thumbnail, position, duration);
        }

        /** Reproductor propio: tok identifica la canción; los eventos vuelven por window.__mtxAudio. */
        @JavascriptInterface
        public void audioLoad(int tok, String videoId, double startSec) {
            if (videoId == null || !videoId.matches("[\\w-]{11}")) return;
            runOnUiThread(() -> player.load(tok, videoId, startSec));
        }

        @JavascriptInterface
        public void audioPlay(int tok) { runOnUiThread(() -> player.play(tok)); }

        @JavascriptInterface
        public void audioPause(int tok) { runOnUiThread(() -> player.pause(tok)); }

        @JavascriptInterface
        public void audioSeek(int tok, double sec) { runOnUiThread(() -> player.seek(tok, sec)); }

        @JavascriptInterface
        public void audioStop(int tok) { runOnUiThread(() -> player.stop(tok)); }

        /** Volumen multimedia del teléfono, 0..100 (la barra de volumen de la app). */
        @JavascriptInterface
        public int getSystemVolume() {
            return volumePercent();
        }

        @JavascriptInterface
        public void setSystemVolume(int percent) {
            int max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
            int idx = Math.round(Math.max(0, Math.min(100, percent)) * max / 100f);
            if (percent > 0 && idx == 0) idx = 1;
            audio.setStreamVolume(AudioManager.STREAM_MUSIC, idx, 0);
            lastVolume = volumePercent();
        }

        /** Ecualizador: qué soporta el teléfono (bandas, bajos, 3D, volumen extra). */
        @JavascriptInterface
        public String fxInfo() {
            return fx.info(systemEqIntent().resolveActivity(getPackageManager()) != null);
        }

        @JavascriptInterface
        public void fxApply(String json) {
            fx.apply(json);
        }

        /** Abre el ecualizador del teléfono (Dolby, SoundAlive, etc.) si tiene. */
        @JavascriptInterface
        public boolean openSystemEq() {
            Intent i = systemEqIntent();
            if (i.resolveActivity(getPackageManager()) == null) return false;
            runOnUiThread(() -> { try { startActivityForResult(i, 77); } catch (Exception ignored) { } });
            return true;
        }

        /** Compartir una playlist como texto (WhatsApp, Telegram, etc.). */
        @JavascriptInterface
        public void shareText(String subject, String text) {
            Intent i = new Intent(Intent.ACTION_SEND);
            i.setType("text/plain");
            i.putExtra(Intent.EXTRA_SUBJECT, subject);
            i.putExtra(Intent.EXTRA_TEXT, text);
            runOnUiThread(() -> startActivity(Intent.createChooser(i, "Compartir playlist")));
        }
    }
}
