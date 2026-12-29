param([int]$ParentId, [int]$Interval = 15, [switch]$Once)
# Prints running processes as one JSON array per line (UTF-8).
$ErrorActionPreference = 'SilentlyContinue'
$out = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object System.Text.UTF8Encoding($false)))
$out.AutoFlush = $true
$win = $env:SystemRoot + '\'
while ($true) {
  $list = @(Get-Process | ForEach-Object {
    $path = $_.Path
    $title = $_.MainWindowTitle
    if (($path -and -not $path.StartsWith($win, 'OrdinalIgnoreCase')) -or $title) {
      [pscustomobject]@{ pid = $_.Id; name = $_.ProcessName; path = $path; title = $title }
    }
  })
  $out.WriteLine((ConvertTo-Json -InputObject $list -Compress))
  if ($Once) { break }
  Start-Sleep -Seconds $Interval
  if (-not (Get-Process -Id $ParentId)) { break }
}
