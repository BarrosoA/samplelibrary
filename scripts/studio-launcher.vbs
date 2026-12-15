Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = "node """ & scriptDir & "\studio-start.cjs"""
shell.Run cmd, 0, False
