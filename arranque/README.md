# Autoarranque en Windows

Con estos scripts, el servidor de Twitch Plus arranca solo y sin ventana cada vez que inicias sesión. Así puedes abrir `http://localhost:5173` desde un marcador.

- `windows-instalar.bat`: para el servidor que esté en marcha, crea el acceso directo «Twitch Plus» en la carpeta de Inicio y arranca el servidor.
- `windows-desinstalar.bat`: borra el acceso directo y para el servidor.
- `twitch-plus.vbs`: hace el trabajo y lo usan los dos `.bat`. Calcula solo la ruta del proyecto, así que no hay que tocar nada.

Si mueves o renombras la carpeta del proyecto, vuelve a ejecutar `windows-instalar.bat`, porque el acceso directo guarda la ruta antigua.
Si cambias `server.js`, ejecuta `windows-desinstalar.bat` y después `windows-instalar.bat`, o cierra la sesión y vuelve a entrar.
