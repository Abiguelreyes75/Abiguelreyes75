# MTX Music para Android

La app MTX Music del apex_phone convertida en app de Android (APK). Es la misma interfaz y el mismo
reproductor; lo que antes hacía el servidor de FiveM (búsqueda en YouTube, elegir el video de cada
canción) ahora lo hace el propio teléfono.

## Qué tiene

- Buscar cualquier canción (o pegar un link de YouTube), cola, aleatorio, repetir, volumen.
- Me gusta, playlists y escuchado recientemente (se guardan en el teléfono).
- Sigue sonando con la app en segundo plano o la pantalla apagada.
- Notificación con anterior / pausa / siguiente, controles en la pantalla de bloqueo y en los audífonos Bluetooth.
- Botón Atrás: cierra el reproductor o el menú abierto; en Inicio manda la app al fondo sin cortar la música.
- Compartir playlist: la manda como texto con links (WhatsApp, Telegram, etc.).

Lo que era exclusivo del juego no está: el altavoz para jugadores cercanos, compartir con otro
jugador por número, el comando /musica y las páginas de artista del catálogo de mtx_sound_player.

## Compilar el APK con GitHub (gratis, sin instalar nada)

1. Crea un repositorio en GitHub (puede ser privado) y sube TODO el contenido de esta carpeta,
   incluida la carpeta oculta `.github`.
2. Al subirlo, GitHub compila solo (pestaña **Actions** → "Compilar APK", tarda unos 3–5 min).
3. Descarga `MTX-Music.apk` desde **Releases** (o desde el run de Actions, viene en un zip).
4. En el teléfono, abre el APK y permite "Instalar apps desconocidas" para tu navegador o el gestor de archivos.

Cada vez que cambies algo y lo subas, sale un APK nuevo que se instala encima del anterior sin
perder tus playlists (todos se firman con la misma llave: `app/mtx.keystore`).

## Compilar con Android Studio (si tienes PC)

Abre esta carpeta en Android Studio → Build → Build APK(s). Sale en `app/build/outputs/apk/`.

## Archivos

- `app/src/main/assets/www/` — la app web: `mtxmusic.js` y `app-mtxmusic.css` (los tuyos, con
  pequeños cambios) y `platform.js` (reemplaza al teléfono y al servidor de FiveM).
- `app/src/main/java/com/mtx/music/` — la parte de Android: `MainActivity` (WebView y búsquedas),
  `PlaybackService` (notificación y segundo plano), `KeepAliveWebView` (que YouTube no se pause).

Es para uso personal: reproducir YouTube en segundo plano va contra las reglas de YouTube, así que
no se podría publicar en Play Store.
