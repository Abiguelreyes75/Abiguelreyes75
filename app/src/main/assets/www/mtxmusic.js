/* ===================== MTX MUSIC - música personal (audífonos), se descarga desde la AppShop =====================
   · Búsqueda: catálogo Spotify de mtx_sound_player (portadas, artistas) y, si no hay, YouTube (client/mtxmusic.lua).
   · Reproducción: un iframe de YouTube FUERA del <body> (igual que la app Música: guardar el teléfono pone el body
     en display:none y el Chromium estrangula los iframes de dentro). Por eso sigue sonando con el teléfono cerrado,
     caminando o en el carro. Solo la escucha el jugador.
   · Se habla con el iframe por el protocolo postMessage del embed (sin window.YT ni onYouTubeIframeAPIReady, que son
     de la app Música): nunca se pisan.
   · Config: config_mtxmusic.lua. Comando /musica (Lua) llega como SendNUIMessage({ mtxm = 'toggle' | ... }). */
(() => {
  'use strict';

  // Versión Android: no hay servidor de FiveM, todo lo resuelve platform.js (MtxBackend)
  const nui = (name, data) => Promise.resolve().then(() => window.MtxBackend.call(name, data || {})).catch(e => { console.error('[mtxmusic]', name, e); return null; });

  const store = (key, fallback) => { try { const v = JSON.parse(localStorage.getItem('mtxm.' + key)); return v == null ? fallback : v; } catch (e) { return fallback; } };
  const save = (key, value) => { try { localStorage.setItem('mtxm.' + key, JSON.stringify(value)); } catch (e) {} };
  const safeImg = url => typeof url === 'string' && /^https:\/\//i.test(url);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function cleanTrack(t) {
    if (!t || typeof t !== 'object' || !t.title) return null;
    return {
      id: String(t.id || t.videoId || t.title).slice(0, 80),
      title: String(t.title).slice(0, 200),
      artist: String(t.artist || '').slice(0, 200),
      thumbnail: safeImg(t.thumbnail) ? t.thumbnail : '',
      duration: Number(t.duration) || 0,
      videoId: typeof t.videoId === 'string' && t.videoId.length === 11 ? t.videoId : undefined,
      explicit: t.explicit === true || undefined,
      queued: t.queued === true || undefined,
    };
  }

  const say = msg => { if (window.UI && UI.toast) UI.toast(msg); };

  /* ================================================================ EMBED DE YOUTUBE (postMessage)
     Lo usan el reproductor propio y los altavoces de los jugadores cercanos. */

  const embeds = new Map();   // contentWindow -> manejador
  window.addEventListener('message', e => {
    const fn = e.source && embeds.get(e.source);
    if (!fn) return;
    let m;
    try { m = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch (err) { return; }
    if (m && typeof m.event === 'string') fn(m);
  });

  const ytHost = () => {
    let h = document.getElementById('mtxmHost');
    if (!h) {
      h = document.createElement('div');
      h.id = 'mtxmHost';
      h.style.cssText = 'position:fixed;left:-10000px;top:0;width:320px;height:180px;opacity:0;pointer-events:none';
      document.documentElement.appendChild(h);
    }
    return h;
  };

  let embedSeq = 0;
  function createEmbed(vid, start, onMessage) {
    const key = ++embedSeq;
    const f = document.createElement('iframe');
    f.setAttribute('allow', 'autoplay; encrypted-media');
    f.width = '320'; f.height = '180';
    const from = start > 1 ? `&start=${Math.floor(start)}` : '';
    f.src = `https://www.youtube.com/embed/${encodeURIComponent(vid)}?enablejsapi=1&autoplay=1&controls=0&disablekb=1&fs=0&rel=0&playsinline=1&iv_load_policy=3&widgetid=${key}${from}&origin=${encodeURIComponent(location.origin)}`;
    let listenTimer = null, alive = true;
    const raw = msg => { try { f.contentWindow.postMessage(JSON.stringify(Object.assign({ id: key, channel: 'widget' }, msg)), '*'); } catch (e) {} };
    f.onload = () => {
      let n = 0;
      clearInterval(listenTimer);
      listenTimer = setInterval(() => {
        if (!alive || n++ > 40) { clearInterval(listenTimer); return; }
        raw({ event: 'listening' });
      }, 250);
    };
    ytHost().appendChild(f);
    const win = f.contentWindow;
    embeds.set(win, m => { clearInterval(listenTimer); onMessage(m); }); // el embed ya nos escucha
    return {
      cmd: (func, args) => raw({ event: 'command', func, args: args || [] }),
      destroy() { alive = false; clearInterval(listenTimer); embeds.delete(win); try { f.remove(); } catch (e) {} },
    };
  }

  /* ================================================================ REPRODUCTOR (vive aunque se cierre la app) */

  const Player = (() => {
    const MAX_QUEUE = 150;
    const S = { queue: [], index: -1, playing: false, loading: false, position: 0, duration: 0, volume: store('volume', 60), shuffle: false, repeat: 'off', videoId: null, mode: 'earbuds' };
    const subs = new Set();
    let sampledAt = performance.now();
    let original = null;      // orden de la cola antes de mezclar
    let embed = null, lastState = null, mutedTimer = null, triedMuted = false;
    let candidates = [], attempt = 0, loadToken = 0, failStreak = 0;

    const current = () => S.queue[S.index] || null;

    let emitTimer = null, lastReport = '';
    function emit() {
      if (emitTimer) return;
      emitTimer = setTimeout(() => {
        emitTimer = null;
        subs.forEach(fn => { try { fn(); } catch (e) { console.error('[mtxmusic]', e); } });
        const t = current();
        const report = JSON.stringify([S.playing, t && t.id]);
        if (report !== lastReport) { lastReport = report; nui('state', { playing: S.playing, track: t }); }
      }, 0);
    }

    const position = () => {
      let p = S.position;
      if (S.playing && !S.loading) p += (performance.now() - sampledAt) / 1000;
      return S.duration ? Math.min(p, S.duration) : p;
    };

    // ---------------------------------------------------------- iframe de YouTube
    const yt = (func, args) => { if (embed) embed.cmd(func, args); };

    function closeFrame() {
      clearTimeout(mutedTimer);
      if (embed) embed.destroy();
      embed = null;
      lastState = null;
    }

    function openVideo(vid) {
      closeFrame();
      triedMuted = false;
      const mine = embed = createEmbed(vid, 0, onYtMessage);
      // si el autoplay con sonido no arranca, se arranca en silencio y se quita el silencio al sonar
      mutedTimer = setTimeout(() => {
        if (embed === mine && !S.playing && S.loading && !triedMuted) { triedMuted = true; yt('mute'); yt('playVideo'); }
      }, 3500);
    }

    // altavoz: el cliente decide si se publica (sin audífonos) o no
    let reportTimer = null;
    function reportSpeaker() {
      clearTimeout(reportTimer);
      reportTimer = setTimeout(() => {
        nui('speaker', S.videoId && current() ? { videoId: S.videoId, position: position(), playing: S.playing, volume: S.volume } : {});
      }, 150);
    }
    setInterval(() => { if (S.playing && S.videoId) reportSpeaker(); }, 10000);

    function onYtState(st) {
      if (st === lastState) return;
      lastState = st;
      switch (st) {
        case 1: // sonando
          S.playing = true; S.loading = false; failStreak = 0;
          S.videoId = candidates[attempt] || S.videoId;
          if (triedMuted) { yt('unMute'); triedMuted = false; }
          yt('setVolume', [S.volume]);
          reportSpeaker();
          break;
        case 2: S.playing = false; reportSpeaker(); break;
        case 3: S.loading = true; break;
        case 0: // terminó
          S.playing = false;
          if (S.repeat === 'one') { lastState = null; yt('seekTo', [0, true]); yt('playVideo'); }
          else next(true);
          break;
      }
      emit();
    }

    function onYtError() {
      // 100/101/150/153: borrado o no se deja incrustar → siguiente candidato
      attempt++;
      if (attempt < candidates.length) { openVideo(candidates[attempt]); return; }
      failed();
    }

    function onYtMessage(m) {
      const info = m.info;
      switch (m.event) {
        case 'onReady': yt('setVolume', [S.volume]); yt('playVideo'); break;
        case 'onError': onYtError(info); break;
        case 'onStateChange': onYtState(Number(info)); break;
        case 'initialDelivery':
        case 'infoDelivery':
          if (!info || typeof info !== 'object') break;
          if (typeof info.currentTime === 'number') { S.position = info.currentTime; sampledAt = performance.now(); }
          if (info.duration > 0 && Math.abs(info.duration - S.duration) > 0.5) { S.duration = info.duration; emit(); }
          if (typeof info.playerState === 'number') onYtState(info.playerState);
          break;
      }
    }

    // ---------------------------------------------------------- carga y cola
    function failed() {
      S.loading = false; S.playing = false; failStreak++;
      say('No se pudo reproducir esta canción');
      if (failStreak < 4 && S.index < S.queue.length - 1) setTimeout(() => next(true), 900);
      emit();
    }

    async function load(index) {
      const track = S.queue[index];
      if (!track) return;
      S.index = index; S.position = 0; S.duration = track.duration || 0;
      S.loading = true; S.playing = false; S.videoId = null; sampledAt = performance.now();
      const token = ++loadToken;
      closeFrame();
      reportSpeaker();
      emit();
      const res = await nui('resolve', track);
      if (token !== loadToken) return; // ya eligió otra
      candidates = (res && Array.isArray(res.ids)) ? res.ids.filter(id => typeof id === 'string' && id.length === 11) : [];
      attempt = 0;
      if (!candidates.length) { failed(); return; }
      openVideo(candidates[0]);
    }

    function shuffleAfterCurrent() {
      const head = S.queue.slice(0, S.index + 1), tail = S.queue.slice(S.index + 1);
      for (let i = tail.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [tail[i], tail[j]] = [tail[j], tail[i]]; }
      S.queue = head.concat(tail);
    }

    function playTrack(t, list) {
      const track = cleanTrack(t);
      if (!track) return;
      let q = Array.isArray(list) ? list.map(cleanTrack).filter(Boolean) : [];
      let index = q.findIndex(x => x.id === track.id);
      if (index < 0) { q = [track]; index = 0; }
      if (q.length > MAX_QUEUE) { // ventana alrededor de la elegida
        const start = Math.max(0, Math.min(index - 20, q.length - MAX_QUEUE));
        q = q.slice(start, start + MAX_QUEUE); index -= start;
      }
      S.queue = q; S.index = index; original = null;
      if (S.shuffle) { original = q.slice(); shuffleAfterCurrent(); }
      load(S.index);
    }

    function addQueue(t) {
      const track = cleanTrack(t);
      if (!track) return;
      track.queued = true;
      if (!current()) { S.queue = [track]; load(0); return; }
      if (S.queue.length >= MAX_QUEUE) { say('La cola está llena'); return; }
      // después de lo que ya agregó el jugador, antes del resto de la lista
      let pos = S.index + 1;
      while (S.queue[pos] && S.queue[pos].queued) pos++;
      S.queue.splice(pos, 0, track);
      if (original) original.push(track);
      say('Agregada a la cola');
      emit();
    }

    function removeQueue(i) {
      if (!(i > S.index && i < S.queue.length)) return;
      const [removed] = S.queue.splice(i, 1);
      if (original) original = original.filter(x => x !== removed);
      emit();
    }

    function next(auto) {
      if (!S.queue.length) return;
      if (S.index < S.queue.length - 1) load(S.index + 1);
      else if (S.repeat === 'all' || !auto) load(0);
      else { S.playing = false; emit(); }
    }

    function prev() {
      if (position() > 3 || S.index <= 0) { seek(0); return; }
      load(S.index - 1);
    }

    function seek(t) {
      S.position = clamp(Number(t) || 0, 0, S.duration || 1e6);
      sampledAt = performance.now();
      yt('seekTo', [S.position, true]);
      reportSpeaker();
      emit();
    }

    function toggle() {
      if (!current()) return;
      if (!embed) { load(S.index); return; }
      if (S.playing) { yt('pauseVideo'); S.playing = false; }
      else { yt('playVideo'); S.playing = true; }
      sampledAt = performance.now();
      emit();
    }

    function pause() { if (S.playing) toggle(); }

    function setVolume(v) {
      S.volume = clamp(Math.round(Number(v) || 0), 0, 100);
      yt('setVolume', [S.volume]);
      save('volume', S.volume);
      reportSpeaker();
      emit();
    }

    function setShuffle() {
      S.shuffle = !S.shuffle;
      if (S.shuffle) { original = S.queue.slice(); shuffleAfterCurrent(); }
      else if (original) { const playing = current(); S.queue = original; S.index = Math.max(0, S.queue.indexOf(playing)); original = null; }
      emit();
    }

    function cycleRepeat() {
      S.repeat = S.repeat === 'off' ? 'all' : S.repeat === 'all' ? 'one' : 'off';
      emit();
    }

    function stop() {
      loadToken++;
      closeFrame();
      Object.assign(S, { queue: [], index: -1, playing: false, loading: false, position: 0, duration: 0, videoId: null });
      original = null;
      reportSpeaker();
      emit();
    }

    function playIndex(i) { if (S.queue[i]) load(i); }

    // comandos desde Lua (/musica, pausa al morir)
    window.addEventListener('message', e => {
      const m = e.data;
      if (!m || typeof m.mtxm !== 'string' || m.action) return;
      switch (m.mtxm) {
        case 'toggle': toggle(); break;
        case 'pause': pause(); break;
        case 'next': next(false); break;
        case 'prev': prev(); break;
        case 'stop': stop(); break;
        case 'volume': setVolume(m.data); break;
        case 'mode': setMode(m.data); break;
      }
    });

    function setMode(mode) {
      mode = mode === 'speaker' ? 'speaker' : 'earbuds';
      if (S.mode === mode) return;
      S.mode = mode;
      emit();
    }
    nui('mode').then(r => { if (r && r.mode) setMode(r.mode); });

    return {
      S, current, position, playTrack, addQueue, removeQueue, playIndex, next, prev, seek, toggle, setVolume, setShuffle, cycleRepeat, stop,
      on(fn) { subs.add(fn); return () => subs.delete(fn); },
    };
  })();

  /* ================================================================ ALTAVOCES CERCANOS
     client/mtxmusic.lua manda cada 300 ms lo que suena en los teléfonos (sin audífonos) que están cerca:
     { id, videoId, pos, playing, vol }. Aquí se reproduce cada uno con su volumen y se mantiene sincronizado. */

  const Speakers = (() => {
    const list = new Map();   // serverId -> estado

    function stop(id) {
      const s = list.get(id);
      if (!s) return;
      s.embed.destroy();
      list.delete(id);
    }

    function onMsg(s, m) {
      const info = m.info;
      if (m.event === 'onReady') { s.ready = true; apply(s, true); }
      else if (m.event === 'onStateChange') s.state = Number(info);
      else if ((m.event === 'infoDelivery' || m.event === 'initialDelivery') && info && typeof info === 'object') {
        if (typeof info.playerState === 'number') s.state = info.playerState;
        if (typeof info.currentTime === 'number') { s.cur = info.currentTime; s.curAt = performance.now(); }
      }
    }

    function apply(s, fresh) {
      if (!s.ready) return;
      const d = s.want;
      if (s.vol !== d.vol) { s.vol = d.vol; s.embed.cmd('setVolume', [d.vol]); }
      if (d.playing) {
        if (s.state !== 1 && s.state !== 3) s.embed.cmd('playVideo');
        const local = s.cur + (s.state === 1 ? (performance.now() - s.curAt) / 1000 : 0);
        const now = performance.now();
        // corrige si se desfasa más de 2.5 s (sin saltar cada vez)
        if ((fresh || Math.abs(local - d.pos) > 2.5) && now - s.lastSeek > 4000) {
          s.lastSeek = now;
          s.embed.cmd('seekTo', [Math.max(0, d.pos), true]);
        }
      } else if (s.state === 1 || s.state === 3) {
        s.embed.cmd('pauseVideo');
      }
    }

    function update(d) {
      if (!d || d.id == null || typeof d.videoId !== 'string' || d.videoId.length !== 11) return;
      d.vol = clamp(Math.round(Number(d.vol) || 0), 0, 100);
      d.pos = Number(d.pos) || 0;
      let s = list.get(d.id);
      if (s && s.vid !== d.videoId) { stop(d.id); s = null; }
      if (!s) {
        s = { vid: d.videoId, state: -1, cur: 0, curAt: 0, lastSeek: 0, ready: false, vol: null, want: d };
        s.embed = createEmbed(d.videoId, d.pos, m => onMsg(s, m));
        list.set(d.id, s);
      }
      s.want = d;
      apply(s, false);
    }

    window.addEventListener('message', e => {
      const m = e.data;
      if (!m || m.action || (m.mtxm !== 'spk' && m.mtxm !== 'spkStop')) return;
      if (m.mtxm === 'spk') update(m.data);
      else if (m.data) stop(m.data.id);
    });

    return { update, stop };
  })();

  /* ================================================================ DATOS DEL JUGADOR */

  let liked = store('liked', []);
  let recents = store('recent', []);
  let searches = store('searches', []);
  const likeSubs = new Set();
  const isLiked = t => !!t && liked.some(x => x.id === t.id);

  function toggleLike(t) {
    if (!t) return;
    if (isLiked(t)) { liked = liked.filter(x => x.id !== t.id); say('Quitada de tus Me gusta'); }
    else { liked.unshift(cleanTrack(t)); liked = liked.slice(0, 300); say('Agregada a tus Me gusta'); }
    save('liked', liked);
    likeSubs.forEach(fn => fn());
  }

  let lastRecent = null;
  Player.on(() => {
    const t = Player.current();
    if (t && t.id !== lastRecent && Player.S.playing) {
      lastRecent = t.id;
      recents = [cleanTrack(t)].concat(recents.filter(x => x.id !== t.id)).slice(0, 20);
      save('recent', recents);
    }
  });

  /* ---------------------------------------------------------------- PLAYLISTS
     Se guardan en este teléfono (localStorage, igual que los Me gusta). Cada una: { id, name, tracks[], created, updated } */
  const MAX_PLAYLISTS = 60, MAX_PL_TRACKS = 500;
  let playlists = store('playlists', []);
  if (!Array.isArray(playlists)) playlists = [];
  playlists = playlists.filter(p => p && typeof p.id === 'string' && Array.isArray(p.tracks));
  const plSubs = new Set();
  const savePlaylists = () => { save('playlists', playlists); plSubs.forEach(fn => { try { fn(); } catch (e) { console.error('[mtxmusic]', e); } }); };
  const findPlaylist = id => playlists.find(p => p.id === id) || null;
  const plTrack = t => { const c = cleanTrack(t); if (c) delete c.queued; return c; };

  function createPlaylist(name, first) {
    if (playlists.length >= MAX_PLAYLISTS) { say('Ya tienes demasiadas playlists'); return null; }
    const pl = { id: 'pl' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: String(name || '').trim().slice(0, 60) || `Mi playlist n.º ${playlists.length + 1}`, tracks: [], created: Date.now(), updated: Date.now() };
    const t = first && plTrack(first);
    if (t) pl.tracks.push(t);
    playlists.unshift(pl);
    savePlaylists();
    say(t ? `Creada "${pl.name}" con la canción` : `Creada "${pl.name}"`);
    return pl;
  }
  function addToPlaylist(pl, t) {
    const track = plTrack(t);
    if (!pl || !track) return;
    if (pl.tracks.some(x => x.id === track.id)) { say(`Ya está en "${pl.name}"`); return; }
    if (pl.tracks.length >= MAX_PL_TRACKS) { say('La playlist está llena'); return; }
    pl.tracks.push(track); pl.updated = Date.now();
    savePlaylists();
    say(`Agregada a "${pl.name}"`);
  }
  function removeFromPlaylist(pl, id) { if (!pl) return; pl.tracks = pl.tracks.filter(x => x.id !== id); pl.updated = Date.now(); savePlaylists(); say('Quitada de la playlist'); }
  function renamePlaylist(pl, name) { name = String(name || '').trim().slice(0, 60); if (!pl || !name) return; pl.name = name; pl.updated = Date.now(); savePlaylists(); }
  function deletePlaylist(pl) { playlists = playlists.filter(x => x !== pl); savePlaylists(); say('Playlist eliminada'); }

  /* ---------------------------------------------------------------- COMPARTIDAS CONTIGO
     Otro jugador te manda una playlist (server/mtxmusic.lua). Queda aquí hasta que la guardes o la descartes. */
  let inbox = store('inbox', []);
  if (!Array.isArray(inbox)) inbox = [];
  inbox = inbox.filter(x => x && Array.isArray(x.tracks));
  const saveInbox = () => { save('inbox', inbox); plSubs.forEach(fn => { try { fn(); } catch (e) { console.error('[mtxmusic]', e); } }); };
  window.addEventListener('message', e => {
    const m = e.data;
    if (!m || m.action || m.mtxm !== 'shared' || !m.data || typeof m.data !== 'object') return;
    const d = m.data;
    const tracks = Array.isArray(d.tracks) ? d.tracks.map(plTrack).filter(Boolean).slice(0, MAX_PL_TRACKS) : [];
    if (!tracks.length) return;
    const sh = {
      id: String(d.id || ('sh' + Date.now())), name: String(d.name || 'Playlist').slice(0, 60),
      from: String(d.from || 'Alguien').slice(0, 60), fromNumber: d.fromNumber ? String(d.fromNumber).slice(0, 20) : '',
      tracks, at: Date.now(),
    };
    inbox = [sh].concat(inbox.filter(x => x.id !== sh.id)).slice(0, 20);
    saveInbox();
    say(`${sh.from} te compartió la playlist "${sh.name}"`);
  });
  function dropShare(sh) { inbox = inbox.filter(x => x !== sh && x.id !== sh.id); saveInbox(); }
  function acceptShare(sh) {
    const pl = createPlaylist(sh.name, null);
    if (!pl) return null;
    pl.tracks = sh.tracks.slice(0, MAX_PL_TRACKS);
    pl.sharedBy = sh.from;
    savePlaylists();
    dropShare(sh);
    return pl;
  }

  function addSearch(q) {
    searches = [q].concat(searches.filter(x => x.toLowerCase() !== q.toLowerCase())).slice(0, 8);
    save('searches', searches);
  }

  const GENRES = [
    ['Reggaetón', '#e13300'], ['Corridos tumbados', '#8d67ab'], ['Pop latino', '#1e3264'],
    ['Hip hop', '#ba5d07'], ['Bachata', '#e8115b'], ['Rock en español', '#477d95'],
    ['Electrónica', '#0d73ec'], ['Regional mexicano', '#27856a'], ['Trap', '#503750'], ['Lo-fi', '#7358ff'],
  ];

  /* ================================================================ ICONOS (estáticos) */

  const P = {
    home: 'M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z',
    search: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
    library: 'M20 2H8a2 2 0 00-2 2v12a2 2 0 002 2h12a2 2 0 002-2V4a2 2 0 00-2-2zm-2 5h-3v5.5a2.5 2.5 0 11-2.5-2.5c.57 0 1.08.19 1.5.51V5h4v2zM4 6H2v14a2 2 0 002 2h14v-2H4V6z',
    play: 'M8 5v14l11-7z',
    pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
    next: 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z',
    prev: 'M6 6h2v12H6zm3.5 6l8.5 6V6z',
    shuffle: 'M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z',
    repeat: 'M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z',
    repeatOne: 'M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4zm-4-2V9h-1l-2 1v1h1.5v4H13z',
    heart: 'M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z',
    heartO: 'M16.5 3c-1.74 0-3.41.81-4.5 2.09C10.91 3.81 9.24 3 7.5 3 4.42 3 2 5.42 2 8.5c0 3.78 3.4 6.86 8.55 11.54L12 21.35l1.45-1.32C18.6 15.36 22 12.28 22 8.5 22 5.42 19.58 3 16.5 3zm-4.4 15.55l-.1.1-.1-.1C7.14 14.24 4 11.39 4 8.5 4 6.5 5.5 5 7.5 5c1.54 0 3.04.99 3.57 2.36h1.87C13.46 5.99 14.96 5 16.5 5c2 0 3.5 1.5 3.5 3.5 0 2.89-3.14 5.74-7.9 10.05z',
    down: 'M16.59 8.59L12 13.17 7.41 8.59 6 10l6 6 6-6z',
    back: 'M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z',
    queue: 'M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18A3 3 0 1019 17V8h3V6h-5z',
    add: 'M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z',
    close: 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
    volLow: 'M18.5 12A4.5 4.5 0 0016 7.97v8.05A4.5 4.5 0 0018.5 12zM5 9v6h4l5 5V4L9 9H5z',
    volHigh: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0014 7.97v8.05A4.47 4.47 0 0016.5 12zM14 3.23v2.06a7.007 7.007 0 010 13.42v2.06A8.99 8.99 0 0021 12a8.99 8.99 0 00-7-8.77z',
    note: 'M12 3v10.55A4 4 0 1014 17V7h4V3h-6z',
    more: 'M12 8a2 2 0 100-4 2 2 0 000 4zm0 2a2 2 0 100 4 2 2 0 000-4zm0 6a2 2 0 100 4 2 2 0 000-4z',
    plus: 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z',
    edit: 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z',
    trash: 'M6 19a2 2 0 002 2h8a2 2 0 002-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z',
    minus: 'M7 11v2h10v-2H7zm5-9C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8z',
    share: 'M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11A2.99 2.99 0 0021 5a3 3 0 10-5.91.7L8.04 9.81A3 3 0 105 15c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65A2.92 2.92 0 1018 16.08z',
  };
  const icon = name => `<svg class="mm-i" viewBox="0 0 24 24"><path d="${P[name]}"/></svg>`;

  // Ícono de la app (home y AppShop): SVG cuadrado, el teléfono le pone la máscara
  const APP_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="mmGi" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2ef07a"/><stop offset="1" stop-color="#0f9d47"/></linearGradient></defs><rect width="100" height="100" fill="url(#mmGi)"/><circle cx="50" cy="50" r="30" fill="#0b0b0e"/><path d="M55 31v24.5a7.5 7.5 0 1 1-5-7V37h-4v-6z" fill="#2ef07a"/><path d="M59 36a12 12 0 0 1 0 19" stroke="#2ef07a" stroke-width="3.5" fill="none" stroke-linecap="round"/><path d="M64.5 31a19.5 19.5 0 0 1 0 29" stroke="#2ef07a" stroke-width="3.5" fill="none" stroke-linecap="round" opacity=".6"/></svg>';

  /* ================================================================ INTERFAZ */

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'icon') el.innerHTML = icon(v);
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v);
      }
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  function paintCover(el, url) {
    el.innerHTML = icon('note');
    if (safeImg(url)) {
      const img = new Image();
      img.alt = '';
      img.onerror = () => img.remove();
      img.src = url;
      el.append(img);
    }
    return el;
  }
  const cover = (url, cls) => paintCover(h('div', { class: 'mm-cover ' + (cls || '') }), url);

  // Portada de playlist: mosaico 2x2 con 4 portadas distintas (como Spotify), una sola si hay menos, o una nota
  function playlistCover(pl, cls) {
    const thumbs = [...new Set(pl.tracks.map(t => t.thumbnail).filter(safeImg))];
    if (thumbs.length >= 4) {
      const el = h('div', { class: 'mm-cover mm-mosaic ' + (cls || '') });
      thumbs.slice(0, 4).forEach(u => { const img = new Image(); img.alt = ''; img.onerror = () => { img.style.visibility = 'hidden'; }; img.src = u; el.append(img); });
      return el;
    }
    const el = cover(thumbs[0], 'mm-plcover ' + (cls || ''));
    return el;
  }

  const fmt = s => { s = Math.max(0, Math.floor(Number(s) || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const greeting = () => { const hr = new Date().getHours(); return hr < 12 ? 'Buenos días' : hr < 19 ? 'Buenas tardes' : 'Buenas noches'; };

  function buildApp(win) {
    const root = h('div', { class: 'mm' });
    root.innerHTML = `
      <main class="mm-view"></main>
      <div class="mm-mini mm-hide">
        <div class="mm-cover"></div>
        <div class="mm-mtext"><div class="mm-m1"></div><div class="mm-m2"></div></div>
        <button class="mm-btn mm-mlike"></button>
        <button class="mm-btn mm-mplay"></button>
        <div class="mm-mbar"><span></span></div>
      </div>
      <nav class="mm-tabs">
        <button data-tab="home">${icon('home')}<span>Inicio</span></button>
        <button data-tab="search">${icon('search')}<span>Buscar</span></button>
        <button data-tab="library">${icon('library')}<span>Biblioteca</span></button>
      </nav>
      <section class="mm-np">
        <div class="mm-npbg"></div>
        <div class="mm-npin">
          <header class="mm-nphead">
            <button class="mm-btn mm-npclose">${icon('down')}</button>
            <div><span>REPRODUCIENDO</span><strong class="mm-npctx"></strong></div>
            <button class="mm-btn mm-npqueue">${icon('queue')}</button>
          </header>
          <div class="mm-cover mm-npcover"></div>
          <div class="mm-npmeta">
            <div class="mm-nptext"><div class="mm-np1"></div><div class="mm-np2"></div></div>
            <button class="mm-btn mm-npadd" title="Agregar a playlist">${icon('plus')}</button>
            <button class="mm-btn mm-nplike"></button>
          </div>
          <div class="mm-npprog">
            <input type="range" class="mm-range mm-seek" min="0" max="100" step="0.1" value="0">
            <div class="mm-times"><span class="mm-tpos">0:00</span><span class="mm-tdur">0:00</span></div>
          </div>
          <div class="mm-ctrls">
            <button class="mm-btn mm-cshuffle">${icon('shuffle')}</button>
            <button class="mm-btn mm-big mm-cprev">${icon('prev')}</button>
            <button class="mm-play mm-cplay"></button>
            <button class="mm-btn mm-big mm-cnext">${icon('next')}</button>
            <button class="mm-btn mm-crepeat"></button>
          </div>
          <div class="mm-vol">${icon('volLow')}<input type="range" class="mm-range mm-volume" min="0" max="100" step="1" value="60">${icon('volHigh')}</div>
          <div class="mm-npstatus"></div>
        </div>
      </section>
      <section class="mm-sheet">
        <header class="mm-sheethead"><strong>Cola de reproducción</strong><button class="mm-btn mm-sheetclose">${icon('close')}</button></header>
        <div class="mm-sheetbody"></div>
      </section>`;

    const $ = s => root.querySelector(s);
    const view = $('.mm-view'), mini = $('.mm-mini'), np = $('.mm-np'), sheet = $('.mm-sheet');
    const seekEl = $('.mm-seek'), volEl = $('.mm-volume');
    const S = Player.S;

    let tab = 'home', stack = [], searchQuery = '', searchResult = null, searchToken = 0;
    let seeking = false, changingVolume = false, shownCover = null, alive = true;

    // -------------------------------------------------------- filas
    function likeButton(t) {
      const on = isLiked(t);
      const b = h('button', { class: 'mm-btn' + (on ? ' mm-liked' : ''), icon: on ? 'heart' : 'heartO', onclick: e => { e.stopPropagation(); toggleLike(t); } });
      b.dataset.like = t.id;
      return b;
    }

    // -------------------------------------------------------- ventanas (menú, elegir playlist, escribir nombre)
    let modalEl = null;
    function closeModal() {
      if (!modalEl) return;
      const m = modalEl; modalEl = null;
      m.classList.remove('mm-open');
      setTimeout(() => m.remove(), 220);
      if (m._onClose) m._onClose();
    }
    function openModal(content, kind, onClose) {
      closeModal();
      const m = h('div', { class: 'mm-modal mm-modal-' + (kind || 'sheet') });
      const box = h('div', { class: kind === 'dialog' ? 'mm-dialog' : 'mm-msheet' });
      if (kind !== 'dialog') box.append(h('div', { class: 'mm-grab' }));
      box.append(...[].concat(content));
      m.append(box);
      m.addEventListener('click', e => { if (e.target === m) closeModal(); });
      m._onClose = onClose;
      root.append(m);
      modalEl = m;
      requestAnimationFrame(() => m.classList.add('mm-open'));
      return m;
    }
    const menuRow = (ic, label, onTap, danger) => h('button', { class: 'mm-mrow' + (danger ? ' mm-danger' : ''), onclick: () => { closeModal(); onTap(); } }, h('span', { icon: ic }), h('span', { text: label }));

    // Pide un nombre (crear / renombrar playlist). Devuelve el texto o null.
    function askName(title, value, okLabel, placeholder) {
      return new Promise(resolve => {
        let done = false;
        const finish = v => { if (done) return; done = true; resolve(v); closeModal(); };
        const input = h('input', { type: 'text', maxlength: '60', placeholder: placeholder || 'Nombre de la playlist', spellcheck: 'false', class: 'mm-dinput' });
        input.value = value || '';
        const ok = h('button', { class: 'mm-pill mm-pill-on', text: okLabel || 'Crear', onclick: () => finish(input.value.trim() || null) });
        input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); finish(input.value.trim() || null); } else if (e.key === 'Escape') finish(null); });
        openModal([
          h('div', { class: 'mm-dtitle', text: title }),
          input,
          h('div', { class: 'mm-dbtns' }, h('button', { class: 'mm-pill', text: 'Cancelar', onclick: () => finish(null) }), ok),
        ], 'dialog', () => { if (!done) { done = true; resolve(null); } });
        setTimeout(() => { try { input.focus(); input.select(); } catch (e) {} }, 260);
      });
    }

    async function newPlaylistFlow(first) {
      const name = await askName('Ponle nombre a tu playlist', `Mi playlist n.º ${playlists.length + 1}`, 'Crear');
      if (name == null) return null;
      const pl = createPlaylist(name, first);
      return pl;
    }

    // "Agregar a playlist": nueva playlist arriba y luego las que ya tienes
    function playlistPicker(t) {
      if (!t) return;
      const rows = [h('button', { class: 'mm-prow mm-prow-new', onclick: async () => { closeModal(); const pl = await newPlaylistFlow(t); if (pl) openPlaylist(pl.id); } },
        h('div', { class: 'mm-cover mm-newtile', icon: 'plus' }), h('div', { class: 'mm-tt' }, h('div', { class: 'mm-t1', text: 'Nueva playlist' })))];
      playlists.forEach(pl => {
        const has = pl.tracks.some(x => x.id === t.id);
        rows.push(h('button', { class: 'mm-prow' + (has ? ' mm-has' : ''), onclick: () => { closeModal(); addToPlaylist(pl, t); } },
          playlistCover(pl),
          h('div', { class: 'mm-tt' }, h('div', { class: 'mm-t1', text: pl.name }), h('div', { class: 'mm-t2' }, h('span', { text: has ? 'Ya está aquí' : `${pl.tracks.length} canciones` })))));
      });
      openModal([h('div', { class: 'mm-mhead' }, h('strong', { text: 'Agregar a playlist' })), h('div', { class: 'mm-mlist' }, rows)], 'sheet');
    }

    // Menú de una canción (botón ⋯)
    function trackMenu(t, ctx) {
      const on = isLiked(t);
      const head = h('div', { class: 'mm-mtrack' }, cover(t.thumbnail), h('div', { class: 'mm-tt' }, h('div', { class: 'mm-t1', text: t.title }), h('div', { class: 'mm-t2' }, h('span', { text: t.artist }))));
      const rows = [
        menuRow('plus', 'Agregar a playlist', () => playlistPicker(t)),
        menuRow('queue', 'Agregar a la cola', () => Player.addQueue(t)),
        menuRow(on ? 'heart' : 'heartO', on ? 'Quitar de Me gusta' : 'Agregar a Me gusta', () => toggleLike(t)),
      ];
      if (ctx && ctx.pl) rows.push(menuRow('minus', 'Quitar de esta playlist', () => removeFromPlaylist(findPlaylist(ctx.pl), t.id), true));
      openModal([head, h('div', { class: 'mm-mlist' }, rows)], 'sheet');
    }

    function trackRow(t, list, ctx) {
      const row = h('div', { class: 'mm-track', onclick: () => play(t, list) },
        cover(t.thumbnail),
        h('div', { class: 'mm-tt' },
          h('div', { class: 'mm-t1', text: t.title }),
          h('div', { class: 'mm-t2' },
            t.explicit ? h('i', { class: 'mm-badge', text: 'E' }) : null,
            h('span', { text: t.artist + (t.duration ? ' · ' + fmt(t.duration) : '') }))),
        h('div', { class: 'mm-ta' },
          likeButton(t),
          h('button', { class: 'mm-btn', icon: 'more', title: 'Más opciones', onclick: e => { e.stopPropagation(); trackMenu(t, ctx); } })));
      row.dataset.id = t.id;
      return row;
    }
    const trackList = (list, ctx) => h('div', { class: 'mm-tracks' }, list.map(t => trackRow(t, list, ctx)));

    function play(t, list) { Player.playTrack(t, list || [t]); }

    function markActive() {
      const t = Player.current(), id = t && t.id;
      view.querySelectorAll('.mm-track').forEach(r => r.classList.toggle('mm-on', r.dataset.id === id));
    }

    // -------------------------------------------------------- pantallas
    function genreGrid() {
      return h('div', { class: 'mm-genres' }, GENRES.map(([name, color]) => {
        const b = h('button', { class: 'mm-genre', text: name, onclick: () => goSearch(name) });
        b.style.background = color;
        return b;
      }));
    }

    function renderHome() {
      const shortcuts = [h('button', { class: 'mm-shortcut', onclick: () => openLiked() },
        h('div', { class: 'mm-cover mm-liked-tile', icon: 'heart' }), h('span', { text: 'Tus Me gusta' }))];
      playlists.slice(0, 3).forEach(pl => shortcuts.push(h('button', { class: 'mm-shortcut', onclick: () => openPlaylist(pl.id) }, playlistCover(pl), h('span', { text: pl.name }))));
      recents.slice(0, Math.max(0, 7 - shortcuts.length)).forEach(t => shortcuts.push(h('button', { class: 'mm-shortcut', onclick: () => play(t, recents) }, cover(t.thumbnail), h('span', { text: t.title }))));

      const parts = [
        h('div', { class: 'mm-head' }, h('h1', { text: greeting() }), h('div', { class: 'mm-logo', icon: 'note' })),
        h('div', { class: 'mm-shortcuts' }, shortcuts),
      ];
      if (playlists.length) {
        parts.push(h('h2', { class: 'mm-sec', text: 'Tus playlists' }), h('div', { class: 'mm-cards' }, playlists.map(pl =>
          h('button', { class: 'mm-card', onclick: () => openPlaylist(pl.id) }, playlistCover(pl), h('div', { class: 'mm-ct', text: pl.name }), h('div', { class: 'mm-cs', text: `Playlist · ${pl.tracks.length} canciones` })))));
      }
      if (recents.length) {
        parts.push(h('h2', { class: 'mm-sec', text: 'Escuchado recientemente' }), h('div', { class: 'mm-cards' }, recents.map(t =>
          h('button', { class: 'mm-card', onclick: () => play(t, recents) }, cover(t.thumbnail), h('div', { class: 'mm-ct', text: t.title }), h('div', { class: 'mm-cs', text: t.artist })))));
      }
      parts.push(h('h2', { class: 'mm-sec', text: 'Explorar géneros' }), genreGrid());
      view.replaceChildren(...parts);
    }

    function renderSearch() {
      const input = h('input', { type: 'text', placeholder: '¿Qué quieres escuchar?', maxlength: '120', spellcheck: 'false' });
      input.value = searchQuery;
      const clear = h('button', { class: 'mm-btn mm-clear', icon: 'close' });
      clear.style.visibility = searchQuery ? 'visible' : 'hidden';
      const results = h('div');
      let debounce = null;
      input.addEventListener('input', () => {
        clear.style.visibility = input.value ? 'visible' : 'hidden';
        clearTimeout(debounce);
        debounce = setTimeout(() => runSearch(input.value, results), 650);
      });
      input.addEventListener('keydown', e => {
        if (e.key === 'Enter') { clearTimeout(debounce); runSearch(input.value, results, true); input.blur(); }
      });
      clear.addEventListener('click', () => { input.value = ''; clear.style.visibility = 'hidden'; runSearch('', results); input.focus(); });

      view.replaceChildren(
        h('div', { class: 'mm-head' }, h('h1', { text: 'Buscar' })),
        h('div', { class: 'mm-searchbar' }, h('label', { class: 'mm-searchbox', icon: 'search' }, input, clear)),
        results);
      paintResults(results);
    }

    function paintResults(box) {
      if (!searchQuery) {
        const parts = [];
        if (searches.length) {
          parts.push(h('h2', { class: 'mm-sec', text: 'Búsquedas recientes' }),
            h('div', { class: 'mm-chips' }, searches.map(q => h('button', { class: 'mm-chip', text: q, onclick: () => goSearch(q) }))));
        }
        parts.push(h('h2', { class: 'mm-sec', text: 'Explorar todo' }), genreGrid());
        box.replaceChildren(...parts);
        return;
      }
      if (!searchResult) { box.replaceChildren(h('div', { class: 'mm-spinner' })); return; }
      if (!searchResult.tracks.length) {
        const empty = h('div', { class: 'mm-empty', icon: 'search' });
        empty.append(h('div', { text: `No encontramos resultados para "${searchQuery}"` }));
        box.replaceChildren(empty);
        return;
      }
      const parts = [];
      const a = searchResult.artist;
      if (a && a.id && a.title) {
        parts.push(h('button', { class: 'mm-artist', onclick: () => openArtist(a.id, a.title, a.image) },
          cover(a.image), h('div', null, h('strong', { text: a.title }), h('small', { text: 'Artista' }))));
      }
      parts.push(trackList(searchResult.tracks));
      box.replaceChildren(...parts);
      markActive();
    }

    async function runSearch(q, box, remember) {
      q = String(q || '').trim();
      searchQuery = q; searchResult = null;
      const token = ++searchToken;
      paintResults(box);
      if (!q) return;
      const res = await nui('search', { q });
      if (token !== searchToken || !alive) return;
      searchResult = {
        tracks: (res && Array.isArray(res.tracks)) ? res.tracks.map(cleanTrack).filter(Boolean) : [],
        artist: res && res.artist,
      };
      if (remember || searchResult.tracks.length) addSearch(q);
      if (tab === 'search' && !stack.length) paintResults(box);
    }

    function goSearch(q) {
      stack = []; tab = 'search'; searchQuery = q; searchResult = null;
      render();
      runSearch(q, view.lastElementChild, true);
    }

    function libHead(art, kicker, title, sub, list, extra) {
      const btns = [];
      if (list.length) {
        btns.push(h('button', { class: 'mm-btn', icon: 'shuffle', title: 'Aleatorio', onclick: () => {
          if (!S.shuffle) Player.setShuffle();
          play(list[Math.floor(Math.random() * list.length)], list);
        } }));
      }
      if (extra) btns.push(...[].concat(extra));
      if (list.length) btns.push(h('span', { class: 'mm-grow' }), h('button', { class: 'mm-playbig', icon: 'play', title: 'Reproducir', onclick: () => play(list[0], list) }));
      return [
        h('div', { class: 'mm-libhead' }, art, h('div', { class: 'mm-libinfo' }, h('small', { text: kicker }), h('h2', { text: title }), h('p', { text: sub }))),
        btns.length ? h('div', { class: 'mm-playrow' }, btns) : null,
      ].filter(Boolean); // sin canciones no hay botones (un null aquí se pintaba como texto "null")
    }

    const totalTime = list => { const s = list.reduce((a, t) => a + (Number(t.duration) || 0), 0); if (!s) return ''; const m = Math.round(s / 60); return m >= 60 ? ` · ${Math.floor(m / 60)} h ${m % 60} min` : ` · ${m} min`; };

    function libRow(art, title, sub, onclick) {
      return h('button', { class: 'mm-librow', onclick }, art, h('div', { class: 'mm-tt' }, h('div', { class: 'mm-t1', text: title }), h('div', { class: 'mm-t2' }, h('span', { text: sub }))));
    }

    function renderLibrary() {
      const parts = [h('div', { class: 'mm-head' }, h('h1', { text: 'Tu biblioteca' }),
        h('button', { class: 'mm-btn mm-headbtn', icon: 'plus', title: 'Crear playlist', onclick: async () => { const pl = await newPlaylistFlow(); if (pl) openPlaylist(pl.id); } }))];
      const rows = [libRow(h('div', { class: 'mm-cover mm-liked-tile', icon: 'heart' }), 'Tus Me gusta', `Playlist · ${liked.length} canciones`, () => openLiked())];
      playlists.forEach(pl => rows.push(libRow(playlistCover(pl), pl.name, `Playlist · ${pl.tracks.length} canciones`, () => openPlaylist(pl.id))));
      parts.push(h('div', { class: 'mm-librows' }, rows));
      if (inbox.length) {
        parts.push(h('h2', { class: 'mm-sec', text: 'Compartidas contigo' }),
          h('div', { class: 'mm-librows' }, inbox.map(sh => libRow(playlistCover(sh), sh.name, `De ${sh.from} · ${sh.tracks.length} canciones`, () => shareMenu(sh)))));
      }
      if (!playlists.length) {
        parts.push(h('div', { class: 'mm-cta' },
          h('strong', { text: 'Crea tu primera playlist' }),
          h('p', { text: 'Es fácil: dale un nombre y agrega canciones con el botón ⋯ de cada canción.' }),
          h('button', { class: 'mm-pill mm-pill-white', text: 'Crear playlist', onclick: async () => { const pl = await newPlaylistFlow(); if (pl) openPlaylist(pl.id); } })));
      }
      if (recents.length) parts.push(h('h2', { class: 'mm-sec', text: 'Escuchado recientemente' }), trackList(recents));
      view.replaceChildren(...parts);
    }

    const backBtn = () => h('button', { class: 'mm-back', onclick: () => { stack.pop(); render(); } }, h('span', { icon: 'back' }), 'Volver');

    function openLiked() { stack.push({ type: 'liked' }); render(); view.scrollTop = 0; }
    function openPlaylist(id) { if (!findPlaylist(id)) return; stack.push({ type: 'playlist', id }); render(); view.scrollTop = 0; }

    function renderLiked() {
      const parts = [backBtn(), ...libHead(h('div', { class: 'mm-cover mm-libart mm-liked-tile', icon: 'heart' }), 'PLAYLIST', 'Tus Me gusta', `${liked.length} canciones${totalTime(liked)}`, liked)];
      if (liked.length) parts.push(trackList(liked));
      else {
        const empty = h('div', { class: 'mm-empty', icon: 'heartO' });
        empty.append(h('div', { text: 'Las canciones que marques con el corazón aparecen aquí.' }));
        parts.push(empty);
      }
      view.replaceChildren(...parts);
    }

    // -------------------------------------------------------- compartir
    const SHARE_ERR = {
      offline: 'Esa persona no está conectada ahora mismo.', self: 'No puedes compartirla contigo.',
      empty: 'La playlist está vacía.', ratelimit: 'Espera unos segundos antes de compartir otra vez.',
      invalid: 'Ese número no es válido.', timeout: 'El servidor no respondió. Inténtalo de nuevo.',
    };
    async function sharePlaylist(pl) {
      if (!pl || !pl.tracks.length) { say('Agrega canciones antes de compartirla'); return; }
      const lines = pl.tracks.slice(0, 200).map((t, i) => `${i + 1}. ${t.artist ? t.artist + ' – ' : ''}${t.title}${t.videoId ? ' https://youtu.be/' + t.videoId : ''}`);
      const text = `🎵 ${pl.name} (MTX Music)\n\n${lines.join('\n')}`;
      if (window.MtxNative && MtxNative.shareText) MtxNative.shareText(pl.name, text);
      else if (navigator.share) navigator.share({ title: pl.name, text }).catch(() => {});
      else { try { await navigator.clipboard.writeText(text); say('Playlist copiada'); } catch (e) { say('No se pudo compartir'); } }
    }

    function shareMenu(sh) {
      openModal([
        h('div', { class: 'mm-mtrack' }, playlistCover(sh), h('div', { class: 'mm-tt' }, h('div', { class: 'mm-t1', text: sh.name }),
          h('div', { class: 'mm-t2' }, h('span', { text: `De ${sh.from}${sh.fromNumber ? ' (' + sh.fromNumber + ')' : ''} · ${sh.tracks.length} canciones` })))),
        h('div', { class: 'mm-mlist' },
          menuRow('plus', 'Guardar en mi biblioteca', () => { const pl = acceptShare(sh); if (pl) openPlaylist(pl.id); }),
          menuRow('play', 'Escuchar ahora', () => play(sh.tracks[0], sh.tracks)),
          menuRow('trash', 'Descartar', () => { dropShare(sh); say('Playlist descartada'); }, true)),
      ], 'sheet');
    }

    function playlistMenu(pl) {
      openModal([
        h('div', { class: 'mm-mtrack' }, playlistCover(pl), h('div', { class: 'mm-tt' }, h('div', { class: 'mm-t1', text: pl.name }), h('div', { class: 'mm-t2' }, h('span', { text: `${pl.tracks.length} canciones` })))),
        h('div', { class: 'mm-mlist' },
          pl.tracks.length ? menuRow('share', 'Compartir', () => sharePlaylist(pl)) : null,
          menuRow('edit', 'Cambiar nombre', async () => { const n = await askName('Cambiar nombre', pl.name, 'Guardar'); if (n) renamePlaylist(pl, n); }),
          pl.tracks.length ? menuRow('queue', 'Agregar todo a la cola', () => { pl.tracks.forEach(t => Player.addQueue(t)); }) : null,
          menuRow('trash', 'Eliminar playlist', () => {
            openModal([
              h('div', { class: 'mm-dtitle', text: `¿Eliminar "${pl.name}"?` }),
              h('p', { class: 'mm-dtext', text: 'Se borrará de tu biblioteca. Las canciones no se borran de Me gusta.' }),
              h('div', { class: 'mm-dbtns' }, h('button', { class: 'mm-pill', text: 'Cancelar', onclick: () => closeModal() }),
                h('button', { class: 'mm-pill mm-pill-danger', text: 'Eliminar', onclick: () => { closeModal(); deletePlaylist(pl); if (stack.length && stack[stack.length - 1].id === pl.id) stack.pop(); render(); } })),
            ], 'dialog');
          }, true)),
      ], 'sheet');
    }

    function renderPlaylist(page) {
      const pl = findPlaylist(page.id);
      if (!pl) { stack.pop(); render(); return; }
      const sub = `${pl.sharedBy ? 'Compartida por ' + pl.sharedBy + ' · ' : ''}${pl.tracks.length} canciones${totalTime(pl.tracks)}`;
      const parts = [backBtn(), ...libHead(playlistCover(pl, 'mm-libart'), 'PLAYLIST', pl.name, sub, pl.tracks, [
        pl.tracks.length ? h('button', { class: 'mm-btn', icon: 'share', title: 'Compartir', onclick: () => sharePlaylist(pl) }) : null,
        h('button', { class: 'mm-btn', icon: 'more', title: 'Más opciones', onclick: () => playlistMenu(pl) })].filter(Boolean))];
      if (pl.tracks.length) parts.push(trackList(pl.tracks, { pl: pl.id }));
      else {
        const empty = h('div', { class: 'mm-empty', icon: 'note' });
        empty.append(h('div', { text: 'Esta playlist está vacía. Busca canciones y agrégalas con el botón ⋯.' }),
          h('button', { class: 'mm-pill mm-pill-white', text: 'Buscar canciones', onclick: () => setTab('search') }));
        parts.push(empty);
      }
      view.replaceChildren(...parts);
    }

    async function openArtist(id, name, image) {
      const page = { id, name, image, tracks: null };
      stack.push(page);
      render();
      const res = await nui('artist', { id });
      page.tracks = (res && res.success && Array.isArray(res.tracks)) ? res.tracks.map(cleanTrack).filter(Boolean) : [];
      if (res && res.header && safeImg(res.header.profile)) page.image = res.header.profile;
      if (alive && stack[stack.length - 1] === page) render();
    }

    function renderArtist(page) {
      const parts = [h('button', { class: 'mm-back', onclick: () => { stack.pop(); render(); } }, h('span', { icon: 'back' }), 'Volver')];
      const art = cover(page.image, 'mm-libart mm-round');
      if (!page.tracks) parts.push(...libHead(art, 'ARTISTA', page.name, 'Cargando…', []), h('div', { class: 'mm-spinner' }));
      else parts.push(...libHead(art, 'ARTISTA', page.name, `${page.tracks.length} canciones populares`, page.tracks), h('h2', { class: 'mm-sec', text: 'Populares' }), trackList(page.tracks));
      view.replaceChildren(...parts);
    }

    function render() {
      root.querySelectorAll('.mm-tabs button').forEach(b => b.classList.toggle('mm-on', b.dataset.tab === tab));
      const top = stack[stack.length - 1];
      if (top && top.type === 'playlist') renderPlaylist(top);
      else if (top && top.type === 'liked') renderLiked();
      else if (top) renderArtist(top);
      else if (tab === 'home') renderHome();
      else if (tab === 'search') renderSearch();
      else renderLibrary();
      markActive();
    }

    function setTab(name) {
      if (tab === name && !stack.length) { view.scrollTo({ top: 0, behavior: 'smooth' }); return; }
      tab = name; stack = [];
      render();
      view.scrollTop = 0;
    }

    // -------------------------------------------------------- reproductor
    const fill = r => r.style.setProperty('--fill', `${(Number(r.value) / (Number(r.max) || 1)) * 100}%`);

    function paintLikes() {
      root.querySelectorAll('[data-like]').forEach(b => {
        const on = liked.some(x => x.id === b.dataset.like);
        b.classList.toggle('mm-liked', on);
        b.innerHTML = icon(on ? 'heart' : 'heartO');
      });
      const t = Player.current(), on = isLiked(t);
      for (const b of [$('.mm-mlike'), $('.mm-nplike')]) { b.classList.toggle('mm-liked', on); b.innerHTML = icon(on ? 'heart' : 'heartO'); }
      refreshLists();
    }

    // Vuelve a pintar las pantallas que muestran Me gusta o playlists, sin perder el scroll
    function refreshLists() {
      if (!alive) return;
      const top = stack[stack.length - 1];
      const listy = top ? (top.type === 'playlist' || top.type === 'liked') : (tab === 'library' || tab === 'home');
      if (!listy) return;
      const y = view.scrollTop;
      render();
      view.scrollTop = y;
    }

    function paintPlayer() {
      const t = Player.current();
      mini.classList.toggle('mm-hide', !t);
      if (!t) { np.classList.remove('mm-open'); sheet.classList.remove('mm-open'); return; }
      if (shownCover !== t.id) {
        shownCover = t.id;
        paintCover($('.mm-mini .mm-cover'), t.thumbnail);
        paintCover($('.mm-npcover'), t.thumbnail);
        $('.mm-npbg').style.backgroundImage = safeImg(t.thumbnail) ? `url("${t.thumbnail.replace(/["\\\n\r]/g, '')}")` : 'none';
      }
      $('.mm-m1').textContent = t.title;
      $('.mm-m2').textContent = t.artist;
      $('.mm-np1').textContent = t.title;
      $('.mm-np2').textContent = t.artist;
      const playIcon = icon(S.playing || S.loading ? 'pause' : 'play');
      $('.mm-mplay').innerHTML = playIcon;
      $('.mm-cplay').innerHTML = playIcon;
      np.classList.toggle('mm-paused', !S.playing);
      $('.mm-cshuffle').classList.toggle('mm-act', S.shuffle);
      $('.mm-crepeat').classList.toggle('mm-act', S.repeat !== 'off');
      $('.mm-crepeat').innerHTML = icon(S.repeat === 'one' ? 'repeatOne' : 'repeat');
      if (!changingVolume) { volEl.value = S.volume; fill(volEl); }
      const ahead = Math.max(0, S.queue.length - (S.index + 1));
      $('.mm-npctx').textContent = ahead ? `${ahead} en la cola` : (cfgName || 'MTX Music');
      $('.mm-npstatus').textContent = S.loading ? 'Cargando…'
        : '';
      const on = isLiked(t);
      for (const b of [$('.mm-mlike'), $('.mm-nplike')]) { b.classList.toggle('mm-liked', on); b.innerHTML = icon(on ? 'heart' : 'heartO'); }
      markActive();
      if (sheet.classList.contains('mm-open')) renderQueue();
    }

    function renderQueue() {
      const t = Player.current();
      const parts = [];
      if (t) {
        parts.push(h('h3', { text: 'Sonando ahora' }), h('div', { class: 'mm-track mm-on' }, cover(t.thumbnail),
          h('div', { class: 'mm-tt' }, h('div', { class: 'mm-t1', text: t.title }), h('div', { class: 'mm-t2' }, h('span', { text: t.artist })))));
      }
      const upcoming = S.queue.map((q, i) => [q, i]).filter(([, i]) => i > S.index);
      parts.push(h('h3', { text: upcoming.length ? 'A continuación' : 'No hay más canciones en la cola' }));
      upcoming.forEach(([q, i]) => parts.push(h('div', { class: 'mm-track', onclick: () => Player.playIndex(i) },
        cover(q.thumbnail),
        h('div', { class: 'mm-tt' }, h('div', { class: 'mm-t1', text: q.title }), h('div', { class: 'mm-t2' }, h('span', { text: (q.queued ? 'En cola · ' : '') + q.artist }))),
        h('div', { class: 'mm-ta' }, h('button', { class: 'mm-btn', icon: 'close', onclick: e => { e.stopPropagation(); Player.removeQueue(i); } })))));
      $('.mm-sheetbody').replaceChildren(...parts);
    }

    function tick() {
      if (!alive) return;
      const t = Player.current();
      if (t) {
        const dur = S.duration || 0, pos = Player.position();
        $('.mm-mbar span').style.width = dur ? `${(pos / dur) * 100}%` : '0%';
        if (!seeking) { seekEl.max = dur || 100; seekEl.value = pos; fill(seekEl); $('.mm-tpos').textContent = fmt(pos); }
        $('.mm-tdur').textContent = fmt(dur);
      }
      requestAnimationFrame(tick);
    }

    seekEl.addEventListener('input', () => { seeking = true; fill(seekEl); $('.mm-tpos').textContent = fmt(seekEl.value); });
    seekEl.addEventListener('change', () => { Player.seek(Number(seekEl.value)); seeking = false; });
    let volTimer = null;
    volEl.addEventListener('input', () => {
      changingVolume = true; fill(volEl);
      clearTimeout(volTimer);
      volTimer = setTimeout(() => Player.setVolume(volEl.value), 80);
    });
    volEl.addEventListener('change', () => { Player.setVolume(volEl.value); setTimeout(() => { changingVolume = false; }, 600); });

    mini.addEventListener('click', () => np.classList.add('mm-open'));
    $('.mm-mplay').addEventListener('click', e => { e.stopPropagation(); Player.toggle(); });
    $('.mm-mlike').addEventListener('click', e => { e.stopPropagation(); toggleLike(Player.current()); });
    $('.mm-nplike').addEventListener('click', () => toggleLike(Player.current()));
    $('.mm-npadd').addEventListener('click', () => playlistPicker(Player.current()));
    $('.mm-npclose').addEventListener('click', () => np.classList.remove('mm-open'));
    $('.mm-cplay').addEventListener('click', () => Player.toggle());
    $('.mm-cnext').addEventListener('click', () => Player.next(false));
    $('.mm-cprev').addEventListener('click', () => Player.prev());
    $('.mm-cshuffle').addEventListener('click', () => Player.setShuffle());
    $('.mm-crepeat').addEventListener('click', () => Player.cycleRepeat());
    $('.mm-npqueue').addEventListener('click', () => { renderQueue(); sheet.classList.add('mm-open'); });
    $('.mm-sheetclose').addEventListener('click', () => sheet.classList.remove('mm-open'));
    root.querySelectorAll('.mm-tabs button').forEach(b => b.addEventListener('click', () => setTab(b.dataset.tab)));

    const offPlayer = Player.on(paintPlayer);
    likeSubs.add(paintLikes);
    plSubs.add(refreshLists);
    const prevClose = win.onClose;
    win.onClose = () => { alive = false; offPlayer(); likeSubs.delete(paintLikes); plSubs.delete(refreshLists); if (prevClose) prevClose(); };

    render();
    paintPlayer();
    requestAnimationFrame(tick);
    return root;
  }

  /* ================================================================ REGISTRO EN EL TELÉFONO */

  let cfgName = 'MTX Music';
  const DESCRIPTION = 'Tu música con audífonos: busca cualquier canción, arma tu cola y escúchala caminando, en el carro o donde sea. Solo la escuchas tú.';

  App.define('mtxmusic', {
    name: cfgName, category: 'Entretenimento', statusBar: 'dark', author: 'MTX',
    description: DESCRIPTION, icon: APP_ICON,
    open(win) {
      win.querySelector('.nav-stack').appendChild(buildApp(win));
    },
  });

  nui('config').then(cfg => {
    if (!cfg) return;
    const m = /^#?([0-9a-f]{6})$/i.exec(String(cfg.accent || ''));
    if (m) {
      const n = parseInt(m[1], 16), rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
      const st = document.documentElement.style;
      st.setProperty('--mm-accent', '#' + m[1]);
      st.setProperty('--mm-glow', `rgba(${rgb.join(',')},0.22)`);
      st.setProperty('--mm-mini', `rgb(${rgb.map((c, i) => Math.round(c * 0.18 + [38, 38, 44][i] * 0.82)).join(',')})`);
    }
    if (typeof cfg.name === 'string' && cfg.name && cfg.name !== cfgName) {
      cfgName = cfg.name;
      App.define('mtxmusic', { name: cfgName });
    }
    if (store('volume', null) == null && typeof cfg.defaultVolume === 'number') Player.setVolume(cfg.defaultVolume);
  });
})();
