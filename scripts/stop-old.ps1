param([int]$Port)
# Stops an older instance of this app that is still listening on the port. Never touches other programs.
$ErrorActionPreference = 'SilentlyContinue'
$ids = @(Get-NetTCPConnection -LocalPort $Port -State Listen | Select-Object -ExpandProperty OwningProcess -Unique)
foreach ($id in $ids) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId = $id"
  if ($p.Name -eq 'node.exe' -and $p.CommandLine -match 'src[\\/]index\.mjs') { Stop-Process -Id $id -Force }
}
