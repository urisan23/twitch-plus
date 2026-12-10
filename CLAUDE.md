# Twitch Plus

Repositorio `twitch-plus` en GitHub (https://github.com/urisan23/twitch-plus, rama `main`) (antes se llamaba «Parrilla Twitch»). Web local para ver los VODs de unos canales de Twitch como una parrilla de programación de TV. El usuario habla español: responde siempre en español.

## Estructura

- `server.js`: servidor Node 18+ sin dependencias, en el puerto 5173 (variable `PORT`). Sirve `index.html`, `GET /api/schedule` (`?refresh=1` salta la caché, que dura 10 min) y `GET`/`PUT /api/channels`, que lee y guarda `channels.json`. El `PUT` valida los nombres, quita duplicados, escribe con el mismo formato y vacía la caché. Solo se acepta desde el propio PC: la conexión debe ser de loopback, el Host debe ser localhost y el Origin debe coincidir, para que no puedan escribir otras webs ni otros equipos de la red. Con `--demo` genera datos de ejemplo. Si el puerto ya está ocupado, sale con código 0 (así el autoarranque no da error si ya hay un servidor).
- `index.html`: toda la interfaz, en un solo archivo (CSS y JS en línea, sin librerías). Al abrirla siempre pide `/api/schedule?refresh=1`.
- `channels.json`: la lista personal de canales del usuario. Está en `.gitignore` y no va al repo. Si no existe, `readChannels()` la crea copiando `channels.example.json`, que es la que sí está en el repo (3 canales de ejemplo). Es una lista de URLs de canales (`"https://www.twitch.tv/login"`). También admite `{ "url": ..., "color": "#hex" }`. Es del usuario: no la cambies sin que lo pida. El usuario la edita desde la web, con el botón «Canales».
- `arranque/`: autoarranque en Windows. `twitch-plus.vbs` se sitúa solo (usa `ScriptFullName`), arranca `node server.js` sin ventana y, con `/instalar` o `/quitar`, crea o borra el acceso directo «Twitch Plus.lnk» en la carpeta de Inicio. Los `.bat` lo llaman.

## Datos de Twitch

- Fuente principal: la GQL interna de Twitch (`https://gql.twitch.tv/gql`), con el Client-ID público de la web `kimne78kx3ncx6brgo4mv6wki5h1ko` (ya hubo un bug por un Client-ID mal escrito, que daba HTTP 400). Se usan consultas en bruto: `user(login){ displayName profileImageURL primaryColorHex stream{id} videos(first:60,type:ARCHIVE,sort:TIME){ ... game{...} moments(momentRequestType: VIDEO_CHAPTER_MARKERS){...} } }`. Los `moments` con `GameChangeMomentDetails` dan los cambios de juego dentro de un VOD. Si la consulta con `moments` falla, se repite sin ellos y los capítulos se piden aparte con alias.
- Respaldo: Helix oficial si existen las variables `TWITCH_CLIENT_ID` y `TWITCH_CLIENT_SECRET` (client credentials). Helix no da la categoría, así que los capítulos se intentan obtener igualmente por GQL.
- Clips (`clipsFor`): Twitch no deja paginar clips sin token de integridad (da «failed integrity check»), así que se juntan, sin repetir, dos fuentes. La primera son los `user.clips(first:100, criteria:{period: LAST_DAY|LAST_WEEK|LAST_MONTH, sort: VIEWS_DESC})`, pedidos en una sola consulta con alias. La segunda son hasta 100 clips de cada VOD con `video(id){ clips(first:100) }` (ese campo no admite `criteria`). Solo se guardan los clips de los VODs de la lista y se ordenan por visualizaciones. Si falla, el VOD se queda sin clips, pero el resto sigue. `gql(q, vars, loose=true)` devuelve los datos parciales aunque haya errores.
- Forma de los datos que recibe el frontend: `{generatedAt, source, days:14, channels:[{login,url,displayName,avatar,color,live,error?,videos:[{id,title,start(ISO),length(s),url,segments:[{offset(s),duration(s),game:{name,box}|null}],clips:[{title,url,views,duration(s),created,offset(s)|null,thumb,by}]}]}]}`.

## Funcionamiento de la interfaz

- El «día» va de 04:00 a 04:00 del día siguiente (`DAY_H = 4`), para que los directos de madrugada cuenten en el día en que empezaron. El botón «Hoy» usa `logicalToday()`, que resta 4 h a la hora actual.
- Vista Día (`#dAAAA-MM-DD`): una fila por canal, ordenadas por la hora de su primer directo del día; los canales sin VOD van al final, en el orden de `channels.json`. El eje horizontal se recorta al rango con VODs, con 1–2 h de margen, y se estira si sobra ancho. En el día de hoy, el rango también incluye la hora actual. Las etiquetas de hora salen de la hora real, así que los días de cambio de hora (23 o 25 h) se ven bien. Cada directo es un bloque con su título y segmentos coloreados por juego. Cada segmento enlaza a `…/videos/ID?t=XhYmZs`, en el minuto en que empieza ese juego. Si hay clips que empiezan dentro de un bloque (solo cuenta la parte del directo que cae en ese día), aparece un botón morado a la derecha del título con el número de clips. Abre `#clipDlg`, la lista ordenada por visualizaciones, con miniatura, duración, visualizaciones, hora, autor, enlace al clip y enlace «ver en el VOD» (`?t=`). Hay una línea roja con la hora actual y zoom (se guarda en localStorage). Alt+←/→ cambia de día.
- Vista 2 semanas (`#semanas`): tabla de canales × 14 días con una minifranja de 4:00 a 4:00 por categoría, las horas emitidas y el juego principal. Al hacer clic en una celda se abre ese día.
- Editor de canales: un `<dialog>` que se abre con el botón «Canales». Permite añadir (enlace, @login o login; se pueden pegar varios), quitar, reordenar con ↑/↓ y poner un color propio. Al guardar hace `PUT /api/channels` y después `load(true)`.
- Colores por juego: un hash sobre una paleta fija. «Just Chatting» tiene un color fijo.

## Entorno del usuario

- Windows, con Node en `C:\Program Files\nodejs\node.exe`.
- El proyecto está en `C:\Users\Uriel Sánchez\Documents\Proyectos\twitch-plus` (antes, `...\twitch-parrilla\twitch-parrilla`). Si se mueve la carpeta, hay que reinstalar el autoarranque, porque el acceso directo guarda la ruta del `.vbs`.
- La ruta del proyecto lleva una «á» (`C:\Users\Uriel Sánchez\...`). Ya causó un bug: un `.bat` escribía la ruta dentro de un `.vbs` con `echo`, y la codificación OEM/ANSI la estropeaba. Nunca escribas rutas en archivos desde `.bat`: deja que el script las calcule solo. Mantén `.bat` y `.vbs` en ASCII y con saltos de línea CRLF.
- El autoarranque está instalado. Tras cambiar `server.js` hay que reiniciar el servidor: `arranque\windows-desinstalar.bat` y luego `arranque\windows-instalar.bat`, o cerrar la sesión.

## Pruebas

- `node server.js --demo` y abrir `http://localhost:5173`. Los datos de ejemplo son deterministas.
- Las llamadas reales a Twitch solo se han verificado en el PC del usuario.

## Descartado

- Versión como artifact de claude.ai: se probó y se eliminó el 10-12-2026. Un artifact no puede pedir datos a Twitch (la política de seguridad bloquea las peticiones a otros dominios), así que había que ejecutar un script a mano en twitch.tv y pegar los datos. El usuario prefiere solo la versión local; no la propongas de nuevo.
