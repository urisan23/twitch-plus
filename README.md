# Twitch Plus

Twitch Plus es una parrilla tipo guía de TV con los VODs de tus canales favoritos de Twitch.

- **Vista Día**: una fila por canal y un eje de horas que se ajusta a las horas con directos. El día va de 4:00 a 4:00 del día siguiente, así que los directos de madrugada cuentan en el día en que empezaron. Cada directo es un bloque con su título, dividido en segmentos de color según el juego o la categoría. Al hacer clic en un segmento se abre el VOD en otra pestaña **justo en el minuto en que empieza ese juego**. Si el directo tiene clips, un botón junto al título muestra cuántos hay y abre la lista ordenada por visualizaciones, con la duración y el enlace a cada clip.
- **Otros directos con el mismo juego**: la lupa de la esquina superior derecha de cada categoría abre los demás directos de ese streamer con ese juego en las últimas 2 semanas, en orden y con el que has elegido resaltado. Cada uno enlaza al VOD en el momento en que empieza el juego, y la fecha abre ese día en la parrilla.
- **Check VIPs**: un botón abajo a la derecha de cada directo abre los mensajes que han escrito en el chat las cuentas verificadas (normalmente otros streamers; los bots verificados no cuentan). En los directos en curso, el servidor escucha el chat de tus canales en tiempo real. En los ya terminados, el chat del VOD se revisa al pulsar el botón: un directo largo tarda unos 2 minutos (va a un ritmo moderado, para no saturar a Twitch) y la ventana muestra el progreso. La segunda vez ya sale al momento. Los mensajes se guardan en `vips.json`, que no se sube a git.
- **Vista Últimas 2 semanas**: tabla de canales × días con las horas emitidas, una minifranja de 4:00 a 4:00 coloreada por categoría y la categoría principal. Al hacer clic en una celda vas a ese día en la parrilla.

## Requisitos

Node.js 18 o superior. No hace falta `npm install` porque no tiene dependencias.

## Uso

```bash
cd twitch-plus
node server.js          # datos reales de Twitch
# abre http://localhost:5173
```

Para probar sin conexión: `node server.js --demo`

## Elegir tus canales

Pulsa **«Canales»** en la barra de arriba. Desde ahí puedes añadir canales (escribe o pega el enlace o el nombre; puedes pegar varios a la vez), quitarlos, cambiar el orden y ponerles un color propio. Al guardar, los cambios se escriben en `channels.json` y la parrilla se recarga. Solo se puede guardar desde el propio PC (`http://localhost:5173`), no desde otros dispositivos de la red.

Tu lista se guarda en `channels.json`. Ese archivo no se sube a git: la primera vez que arranca el servidor, se crea copiando `channels.example.json`.

También puedes editar `channels.json` a mano. Es una lista con los enlaces de los canales:

```json
[
  "https://www.twitch.tv/ibai",
  "https://www.twitch.tv/illojuan"
]
```

También admite objetos con un color propio: `{ "url": "https://www.twitch.tv/ibai", "color": "#1e90ff" }`.
El color propio solo se ve cuando el canal no tiene foto. Si editas el archivo a mano, pulsa «Actualizar» después.

## De dónde salen los datos

1. **Por defecto** se usa la API GraphQL interna de la web de Twitch (`gql.twitch.tv`). No necesita credenciales y es la única que da los **capítulos** (los cambios de juego dentro de un VOD). Pero no es oficial: Twitch puede cambiarla o limitarla.
2. **Respaldo con la API oficial (Helix)**: crea una aplicación en https://dev.twitch.tv/console/apps y arranca así:
   ```bash
   TWITCH_CLIENT_ID=tu_id TWITCH_CLIENT_SECRET=tu_secreto node server.js
   ```
   (En Windows PowerShell: `$env:TWITCH_CLIENT_ID="..."; $env:TWITCH_CLIENT_SECRET="..."; node server.js`)
   Helix da los VODs pero **no la categoría**, así que el servidor sigue intentando obtener los capítulos por GraphQL.

Los datos se guardan en caché 10 minutos. El botón «Actualizar» fuerza una recarga.

## Limitaciones

- Solo aparecen los directos que tienen VOD guardado. Si un streamer tiene los VODs desactivados o ya han caducado (Twitch los guarda unos 7 días en cuentas normales y unos 60 en afiliados o socios con Turbo/Prime), no saldrán.
- Twitch solo deja ver, sin iniciar sesión, los 100 clips más vistos del canal en el último día, semana y mes, más hasta 100 clips de cada VOD. En directos con muchísimos clips puede faltar alguno de los menos vistos.
- Si un VOD no tiene capítulos, se muestra entero con la categoría principal del vídeo.
- Las horas se muestran en la zona horaria de tu navegador. Un directo que sigue después de las 4:00 aparece partido entre los dos días, marcado con ↤ / ↦.
- Puedes cambiar de día con Alt + ← / →.

## Abrirla desde un marcador

Un marcador no puede arrancar el servidor, así que lo mejor es que el servidor arranque solo al iniciar sesión (apenas consume nada mientras espera). Después guarda `http://localhost:5173` en marcadores. Al abrir la página se usan los datos de los últimos 10 minutos si los hay; «Actualizar» los descarga de nuevo. El servidor solo acepta conexiones desde este PC (para abrirlo a la red local: variable `HOST=0.0.0.0`).

- **Windows:** doble clic en `arranque\windows-instalar.bat` (usa `twitch-plus.vbs`, que debe estar en la misma carpeta). Para quitarlo: `arranque\windows-desinstalar.bat`. Más detalles en [arranque/README.md](arranque/README.md).

No muevas la carpeta del proyecto después de instalarlo. Si la mueves, vuelve a ejecutar el instalador. Si cambias `server.js`, reinicia sesión (o desinstala y vuelve a instalar) para que el servidor use la versión nueva. Para cambios en `index.html` o `channels.json` basta con recargar la página.
