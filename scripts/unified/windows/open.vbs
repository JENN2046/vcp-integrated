Option Explicit
Dim sh, fso, dir, q, node, cmd
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
q = Chr(34)
node = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe"
sh.CurrentDirectory = fso.GetAbsolutePathName(dir & "\..\..\..\..")
cmd = "cmd.exe /d /s /c " & q & q & node & q & " " & q & dir & "\start.cjs" & q & " >> launcher.log 2>&1" & q
sh.Run cmd, 0, False
