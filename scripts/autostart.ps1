param([switch]$Off)
$lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'tsumikuzushi.lnk'
if ($Off) {
  Remove-Item -LiteralPath $lnk -ErrorAction SilentlyContinue
  Write-Host 'Autostart: OFF'
  return
}
$vbs = Join-Path $PSScriptRoot 'run-hidden.vbs'
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$s.TargetPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
$s.Arguments = '"' + $vbs + '"'
$s.Save()
Write-Host 'Autostart: ON'
