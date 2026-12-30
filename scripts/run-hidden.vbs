' Starts the server without a console window. "--open" also opens the browser.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
args = ""
For Each a In WScript.Arguments
  args = args & " " & a
Next
started = Now
code = 1
On Error Resume Next
code = sh.Run("node --disable-warning=ExperimentalWarning src\index.mjs" & args, 0, True)
On Error Goto 0
' If it could not start, run it again in a visible window so the reason can be read.
If code <> 0 And DateDiff("s", started, Now) < 15 And args <> "" Then sh.Run """" & sh.CurrentDirectory & "\start.bat""", 1, False
