package com.mtx.music;

import android.media.audiofx.BassBoost;
import android.media.audiofx.Equalizer;
import android.media.audiofx.LoudnessEnhancer;
import android.media.audiofx.Virtualizer;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Ecualizador, refuerzo de bajos, sonido 3D y volumen extra sobre la salida de audio (sesión 0).
 * El sonido sale del reproductor de YouTube dentro del WebView, que no da su propia sesión de audio,
 * así que se usa la sesión global. Algunos teléfonos no la permiten: entonces supported = false
 * y la app ofrece el ecualizador del sistema.
 */
class AudioFx {

    private Equalizer eq;
    private BassBoost bass;
    private Virtualizer virt;
    private LoudnessEnhancer loud;
    private boolean created;

    private synchronized void create() {
        if (created) return;
        created = true;
        try { eq = new Equalizer(0, 0); } catch (Throwable e) { eq = null; }
        try { bass = new BassBoost(0, 0); if (!bass.getStrengthSupported()) { bass.release(); bass = null; } } catch (Throwable e) { bass = null; }
        try { virt = new Virtualizer(0, 0); if (!virt.getStrengthSupported()) { virt.release(); virt = null; } } catch (Throwable e) { virt = null; }
        try { loud = new LoudnessEnhancer(0); } catch (Throwable e) { loud = null; }
    }

    synchronized String info(boolean systemPanel) {
        create();
        JSONObject o = new JSONObject();
        try {
            o.put("supported", eq != null);
            JSONArray bands = new JSONArray();
            if (eq != null) {
                short n = eq.getNumberOfBands();
                for (short i = 0; i < n; i++) {
                    JSONObject b = new JSONObject();
                    b.put("freq", eq.getCenterFreq(i) / 1000.0);
                    bands.put(b);
                }
                short[] range = eq.getBandLevelRange();
                o.put("min", range[0]);
                o.put("max", range[1]);
            }
            o.put("bands", bands);
            o.put("bass", bass != null);
            o.put("virt", virt != null);
            o.put("loud", loud != null);
            o.put("system", systemPanel);
        } catch (Exception ignored) { }
        return o.toString();
    }

    /** {on, bands:[milibeles], bass:0..1000, virt:0..1000, loud:0..1000 (milibeles de ganancia)} */
    synchronized void apply(String json) {
        create();
        try {
            JSONObject o = new JSONObject(json);
            boolean on = o.optBoolean("on", false);
            if (eq != null) {
                JSONArray b = o.optJSONArray("bands");
                short[] range = eq.getBandLevelRange();
                if (b != null) {
                    short n = eq.getNumberOfBands();
                    for (short i = 0; i < n && i < b.length(); i++) {
                        int level = Math.max(range[0], Math.min(range[1], b.optInt(i, 0)));
                        eq.setBandLevel(i, (short) level);
                    }
                }
                eq.setEnabled(on);
            }
            int bs = clamp(o.optInt("bass", 0), 0, 1000);
            if (bass != null) { bass.setStrength((short) bs); bass.setEnabled(on && bs > 0); }
            int vs = clamp(o.optInt("virt", 0), 0, 1000);
            if (virt != null) { virt.setStrength((short) vs); virt.setEnabled(on && vs > 0); }
            int lg = clamp(o.optInt("loud", 0), 0, 1000);
            if (loud != null) { loud.setTargetGain(lg); loud.setEnabled(on && lg > 0); }
        } catch (Throwable ignored) { }
    }

    synchronized void release() {
        try { if (eq != null) eq.release(); } catch (Throwable ignored) { }
        try { if (bass != null) bass.release(); } catch (Throwable ignored) { }
        try { if (virt != null) virt.release(); } catch (Throwable ignored) { }
        try { if (loud != null) loud.release(); } catch (Throwable ignored) { }
        eq = null; bass = null; virt = null; loud = null; created = false;
    }

    private static int clamp(int v, int a, int b) { return Math.max(a, Math.min(b, v)); }
}
