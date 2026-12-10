' Twitch Plus: arranca el servidor sin ventana.
'   wscript twitch-plus.vbs         -> arranca el servidor
'   wscript twitch-plus.vbs /instalar  -> crea el acceso directo en Inicio y arranca
'   wscript twitch-plus.vbs /quitar    -> borra el acceso directo de Inicio
Option Explicit
Dim fso, sh, proj, lnkPath, oldLnk, lnk, node, arg
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
proj = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
lnkPath = sh.SpecialFolders("Startup") & "\Twitch Plus.lnk"
oldLnk = sh.SpecialFolders("Startup") & "\Parrilla Twitch.lnk"

arg = ""
If WScript.Arguments.Count > 0 Then arg = LCase(WScript.Arguments(0))

If arg = "/quitar" Then
  If fso.FileExists(lnkPath) Then fso.DeleteFile lnkPath
  If fso.FileExists(oldLnk) Then fso.DeleteFile oldLnk
  WScript.Quit 0
End If

If arg = "/instalar" Then
  If fso.FileExists(oldLnk) Then fso.DeleteFile oldLnk
  Set lnk = sh.CreateShortcut(lnkPath)
  lnk.TargetPath = sh.ExpandEnvironmentStrings("%SystemRoot%\System32\wscript.exe")
  lnk.Arguments = """" & WScript.ScriptFullName & """"
  lnk.WorkingDirectory = proj
  lnk.Description = "Twitch Plus"
  lnk.Save
End If

node = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe"
If Not fso.FileExists(node) Then node = "node"
sh.CurrentDirectory = proj
sh.Run """" & node & """ server.js", 0, False
