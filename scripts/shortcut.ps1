# Puts a shortcut on the desktop that starts the app without a console window.
$name = -join [char[]](0x7A4D, 0x307F, 0x304F, 0x305A, 0x3057)
$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) "$name.lnk"
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$s.TargetPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
$s.Arguments = '"' + (Join-Path $PSScriptRoot 'run-hidden.vbs') + '" --open'
$s.WorkingDirectory = Split-Path $PSScriptRoot
$s.IconLocation = (Join-Path $PSScriptRoot 'icon.ico') + ',0'
$s.Save()
Write-Host 'Desktop shortcut: created'
