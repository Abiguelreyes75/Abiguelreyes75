/* ===================== MTX Music para Android =====================
   Hace el papel que en el juego tenían el teléfono (App.define, UI.toast) y el servidor de FiveM
   (client/mtxmusic.lua + server/mtxmusic.lua): búsqueda en YouTube sin API key y resolución de canciones.
   Las peticiones van por el puente nativo (MtxNative.http) porque el WebView no deja leer youtube.com (CORS). */
(() => {
  'use strict';

  const Native = window.MtxNative || null;

  /* ---------------------------------------------------------------- HTTP (nativo si existe) */
  const pending = new Map();
  let seq = 0;
  window.__mtxHttpDone = (id, status, body) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    p({ status, body });
  };

  function http(method, url, body, headers) {
    if (Native && Native.http) {
      return new Promise(resolve => {
        const id = 'h' + (++seq);
        pending.set(id, resolve);
        Native.http(id, method, url, body || '', JSON.stringify(headers || {}));
        setTimeout(() => window.__mtxHttpDone(id, 0, ''), 15000);
      });
    }
    // navegador de escritorio (pruebas): normalmente lo bloquea CORS
    return fetch(url, { method, body: body || undefined, headers }).then(async r => ({ status: r.status, body: await r.text() }))
      .catch(() => ({ status: 0, body: '' }));
  }
  const json = r => { try { return r && r.body ? JSON.parse(r.body) : null; } catch (e) { return null; } };

  /* ---------------------------------------------------------------- YouTube (igual que server/mtxmusic.lua) */
  const runsText = n => !n || typeof n !== 'object' ? null : n.simpleText || (Array.isArray(n.runs) && n.runs[0] ? n.runs[0].text : null);
  const parseDuration = t => { if (typeof t !== 'string') return 0; let s = 0; (t.match(/\d+/g) || []).forEach(p => { s = s * 60 + Number(p); }); return s; };

  function collectVideos(node, out, limit) {
    if (out.length >= limit || !node || typeof node !== 'object') return;
    const vr = node.videoRenderer;
    if (vr && typeof vr.videoId === 'string' && vr.videoId.length === 11) {
      const duration = parseDuration(runsText(vr.lengthText));
      if (duration > 0) {
        out.push({
          id: 'yt:' + vr.videoId, videoId: vr.videoId,
          title: runsText(vr.title) || 'YouTube',
          artist: runsText(vr.ownerText) || runsText(vr.longBylineText) || 'YouTube',
          thumbnail: `https://i.ytimg.com/vi/${vr.videoId}/hqdefault.jpg`,
          duration,
        });
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'videoRenderer') continue;
      const child = node[key];
      if (child && typeof child === 'object') collectVideos(child, out, limit);
      if (out.length >= limit) return;
    }
  }

  async function searchYoutube(query, limit) {
    const payload = JSON.stringify({
      context: { client: { hl: 'es', gl: 'MX', clientName: 'WEB', clientVersion: '2.20240101.00.00' } },
      query,
    });
    const res = await http('POST', 'https://www.youtube.com/youtubei/v1/search?prettyPrint=false', payload, {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    });
    const out = [];
    collectVideos(json(res), out, limit || 15);
    return out;
  }

  function extractYoutubeId(text) {
    const m = /[?&]v=([\w-]{11})/.exec(text) || /youtu\.be\/([\w-]{11})/.exec(text) || /\/shorts\/([\w-]{11})/.exec(text) || /\/embed\/([\w-]{11})/.exec(text);
    return m ? m[1] : null;
  }

  async function youtubeLink(videoId) {
    const watch = 'https://www.youtube.com/watch?v=' + videoId;
    const meta = json(await http('GET', 'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(watch))) || {};
    return {
      id: 'yt:' + videoId, videoId,
      title: meta.title || 'YouTube', artist: meta.author_name || 'YouTube',
      thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, duration: 0,
    };
  }

  const resolveCache = new Map();
  async function resolve(title, artist) {
    title = String(title || '').slice(0, 120); artist = String(artist || '').slice(0, 120);
    if (!title) return [];
    const key = (title + '|' + artist).toLowerCase();
    if (resolveCache.has(key)) return resolveCache.get(key);
    const rows = await searchYoutube(`${artist} ${title} audio`, 8);
    const ids = rows.filter(r => r.duration >= 45 && r.duration <= 900).map(r => r.videoId).slice(0, 5);
    if (ids.length) resolveCache.set(key, ids);
    return ids;
  }

  /* ---------------------------------------------------------------- letras (lrclib.net, gratis y sin llave) */
  // Los títulos de YouTube traen de todo: "Artista - Canción (Video Oficial) ft. Otro"
  function cleanNames(title, artist) {
    let t = String(title || ''), a = String(artist || '');
    a = a.replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').replace(/\s+(official|oficial)$/i, '').trim();
    const parts = t.split(/\s+[-–—|]\s+/);
    if (parts.length >= 2) { a = parts[0].trim(); t = parts.slice(1).join(' ').trim(); }
    t = t.replace(/[(\[][^)\]]*[)\]]/g, ' ')
      .replace(/\b(official\s+(music\s+)?video|video\s+oficial|official\s+audio|audio\s+oficial|lyric\s+video|video\s+lyrics?|letra|visualizer)\b/gi, ' ')
      .replace(/\s+(ft\.?|feat\.?|featuring)\s.*$/i, '')
      .replace(/["“”]/g, '').replace(/\s+/g, ' ').trim();
    a = a.split(/\s*,\s*|\s+&\s+|\s+x\s+|\s+(?:ft\.?|feat\.?)\s+/i)[0].trim();
    return { t, a };
  }

  function parseLrc(text) {
    const out = [];
    String(text || '').split(/\r?\n/).forEach(line => {
      const tags = [...line.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
      if (!tags.length) return;
      const s = line.replace(/\[[^\]]*\]/g, '').trim();
      tags.forEach(m => out.push({ t: Number(m[1]) * 60 + Number(m[2]), s }));
    });
    return out.sort((x, y) => x.t - y.t);
  }

  const lyricsCache = new Map();
  async function findLyrics(title, artist, duration) {
    const { t, a } = cleanNames(title, artist);
    if (!t) return null;
    const key = (t + '|' + a).toLowerCase();
    if (lyricsCache.has(key)) return lyricsCache.get(key);
    const base = 'https://lrclib.net/api/search?';
    const tries = [];
    if (a) tries.push(base + 'track_name=' + encodeURIComponent(t) + '&artist_name=' + encodeURIComponent(a));
    tries.push(base + 'q=' + encodeURIComponent((a ? a + ' ' : '') + t));
    if (a) tries.push(base + 'q=' + encodeURIComponent(t));
    // se prefiere SIEMPRE una letra sincronizada (aunque haya que buscar más); la normal queda de respaldo
    let best = null, plainOnly = null;
    const near = x => !duration || !x.duration || Math.abs(x.duration - duration) < 30;
    for (const url of tries) {
      const list = json(await http('GET', url, '', { 'User-Agent': 'MTXMusic/1.2 (Android)' }));
      if (!Array.isArray(list) || !list.length) continue;
      const dist = x => (duration && x.duration ? Math.abs(x.duration - duration) : 30);
      const ok = list.filter(x => x && !x.instrumental && (x.syncedLyrics || x.plainLyrics)).sort((x, y) => dist(x) - dist(y));
      const synced = ok.find(x => x.syncedLyrics && near(x)) || (url === tries[tries.length - 1] && ok.find(x => x.syncedLyrics));
      if (synced) { best = synced; break; }
      if (!plainOnly) plainOnly = ok.find(near) || null;
    }
    if (!best) best = plainOnly;
    const res = best ? { synced: best.syncedLyrics ? parseLrc(best.syncedLyrics) : [], plain: best.plainLyrics || '' } : null;
    if (res) lyricsCache.set(key, res);
    return res;
  }

  /* ---------------------------------------------------------------- lo que antes contestaba Lua */
  const handlers = {
    config: () => ({ name: 'MTX Music', accent: '#1ed760', defaultVolume: 60 }),
    mode: () => ({ mode: 'earbuds' }),
    speaker: () => ({}),
    artist: () => ({ success: false }),
    async search({ q }) {
      q = String(q || '').trim().slice(0, 120);
      if (!q) return { tracks: [] };
      const linkId = extractYoutubeId(q);
      return { tracks: linkId ? [await youtubeLink(linkId)] : await searchYoutube(q, 20) };
    },
    async resolve(t) {
      if (t && typeof t.videoId === 'string' && t.videoId.length === 11) return { ids: [t.videoId] };
      return { ids: await resolve(t && t.title, t && t.artist) };
    },
    lyrics: d => findLyrics(d.title, d.artist, Number(d.duration) || 0),
    state(d) {
      // notificación con controles + mantener la app viva con la pantalla apagada
      const t = d && d.track;
      if (Native && Native.setPlaying) {
        Native.setPlaying(!!(d && d.playing), t ? String(t.title || '') : '', t ? String(t.artist || '') : '', t ? String(t.thumbnail || '') : '',
          Number(d && d.position) || 0, Number(d && d.duration) || 0);
      }
      return 'ok';
    },
  };
  window.MtxBackend = { call: (name, data) => (handlers[name] ? handlers[name](data || {}) : null) };

  /* ---------------------------------------------------------------- botones de la notificación / audífonos */
  window.__mtxCmd = (cmd, data) => window.postMessage({ mtxm: cmd, data }, '*');

  /* ---------------------------------------------------------------- botón Atrás de Android
     true = lo manejó la app; false = Android manda la app al fondo (la música sigue). */
  window.__mtxBack = () => {
    const q = s => document.querySelector(s);
    const modal = q('.mm-modal.mm-open');
    if (modal) { modal.dispatchEvent(new MouseEvent('click', { bubbles: true })); return true; }
    if (q('.mm-lyr.mm-open')) { q('.mm-lyrclose').click(); return true; }
    if (q('.mm-sheet.mm-open')) { q('.mm-sheetclose').click(); return true; }
    if (q('.mm-np.mm-open')) { q('.mm-npclose').click(); return true; }
    const back = q('.mm-view .mm-back');
    if (back) { back.click(); return true; }
    const home = q('.mm-tabs button[data-tab="home"]');
    if (home && !home.classList.contains('mm-on')) { home.click(); return true; }
    return false;
  };

  /* ---------------------------------------------------------------- lo mínimo del teléfono */
  let toastTimer = null;
  window.UI = {
    toast(msg) {
      let el = document.getElementById('toast');
      if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
      el.textContent = String(msg);
      el.classList.add('on');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => el.classList.remove('on'), 2200);
    },
  };

  const win = document.createElement('div');
  win.className = 'app-window';
  win.innerHTML = '<div class="nav-stack"></div>';
  let opened = false;
  window.App = {
    define(id, def) {
      if (opened || !def || typeof def.open !== 'function') return; // la 2.ª llamada solo cambia el nombre
      opened = true;
      const start = () => { document.body.appendChild(win); def.open(win); };
      if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
    },
  };
})();
