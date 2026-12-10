@echo off
rem Quita el arranque automatico y para el servidor.
wscript "%~dp0twitch-plus.vbs" /quitar
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\parrilla-twitch.vbs" 2>nul
for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":5173" ^| findstr "LISTENING"') do taskkill /PID %%P /F >nul 2>nul
echo Arranque automatico eliminado y servidor detenido.
pause
