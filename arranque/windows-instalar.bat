@echo off
rem Arranca Twitch Plus al iniciar sesion en Windows, sin ventana.
setlocal
where node >nul 2>nul || (
  echo No se encuentra Node.js. Instalalo desde https://nodejs.org
  pause
  exit /b 1
)

rem Borra el script de la version anterior del instalador
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\parrilla-twitch.vbs" 2>nul

rem Para el servidor que haya en marcha (si lo hay)
for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":5173" ^| findstr "LISTENING"') do taskkill /PID %%P /F >nul 2>nul

rem Crea el acceso directo en Inicio y arranca el servidor
wscript "%~dp0twitch-plus.vbs" /instalar
timeout /t 3 >nul

echo.
netstat -ano | findstr ":5173" | findstr "LISTENING" >nul && (
  echo Listo. El servidor esta en marcha y arrancara solo cada vez que inicies sesion.
  echo Abre http://localhost:5173 y guardalo en marcadores.
) || (
  echo ATENCION: el servidor no ha arrancado. Abre una terminal en la carpeta del proyecto,
  echo ejecuta "node server.js" y copia el error que aparezca.
)
echo.
pause
