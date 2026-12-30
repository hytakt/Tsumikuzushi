param([switch]$VersionInfo)
# Collects installed-software hints as one JSON object (UTF-8). Read-only.
$ErrorActionPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$out = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$out.AutoFlush = $true

if ($VersionInfo) {
  $in = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
  $list = @()
  while ($null -ne ($p = $in.ReadLine())) {
    if (-not $p) { continue }
    $v = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($p)
    $list += [pscustomobject]@{ path = $p; product = $v.ProductName; description = $v.FileDescription }
  }
  $out.WriteLine((ConvertTo-Json -InputObject @($list) -Compress))
  exit 0
}

$sh = New-Object -ComObject WScript.Shell
$places = 'Desktop', 'CommonDesktopDirectory', 'StartMenu', 'CommonStartMenu' | ForEach-Object { [Environment]::GetFolderPath($_) } | Where-Object { $_ } | Select-Object -Unique
$shortcuts = @(foreach ($d in $places) {
  Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -File | ForEach-Object {
    $l = $sh.CreateShortcut($_.FullName)
    if ($l.TargetPath -like '*.exe') { [pscustomobject]@{ name = $_.BaseName; lnk = $_.FullName; target = $l.TargetPath } }
  }
})

$keys = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
$uninstall = @(Get-ItemProperty $keys | Where-Object { $_.DisplayName -and -not $_.SystemComponent } | ForEach-Object {
  [pscustomobject]@{ name = [string]$_.DisplayName; location = [string]$_.InstallLocation; icon = [string]$_.DisplayIcon }
})

# Launch counts and foreground time that Windows keeps per program (names are ROT13).
$history = @(Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\UserAssist' | ForEach-Object {
  $k = Get-Item -LiteralPath ($_.PSPath + '\Count')
  foreach ($n in $k.GetValueNames()) {
    $b = $k.GetValue($n)
    if ($b -isnot [byte[]] -or $b.Length -lt 68) { continue }
    $c = $n.ToCharArray()
    for ($i = 0; $i -lt $c.Length; $i++) {
      $x = [int]$c[$i]
      if ($x -ge 65 -and $x -le 90) { $c[$i] = [char](($x - 65 + 13) % 26 + 65) }
      elseif ($x -ge 97 -and $x -le 122) { $c[$i] = [char](($x - 97 + 13) % 26 + 97) }
    }
    $path = -join $c
    if ($path -notmatch '\.(exe|lnk)$') { continue }
    $ft = [BitConverter]::ToInt64($b, 60)
    $last = $null
    if ($ft -gt 0) { $last = [DateTime]::FromFileTimeUtc($ft).ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }
    [pscustomobject]@{ path = $path; runs = [BitConverter]::ToUInt32($b, 4); seconds = [math]::Floor([BitConverter]::ToUInt32($b, 12) / 1000); last = $last }
  }
})

# Friendly names and paths of programs that were run before, even if they are gone now.
$k = Get-Item 'HKCU:\Software\Classes\Local Settings\Software\Microsoft\Windows\Shell\MuiCache'
$mui = @(foreach ($n in $k.GetValueNames()) { if ($n -like '*.exe.FriendlyAppName') { [pscustomobject]@{ path = $n -replace '\.FriendlyAppName$', ''; name = [string]$k.GetValue($n) } } })
$k = Get-Item 'HKCU:\Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Compatibility Assistant\Store'
$compat = @(foreach ($n in $k.GetValueNames()) { if ($n -like '*.exe') { $n } })

$cnf = Join-Path $env:APPDATA 'dmmgameplayer5\dmmgame.cnf'
$dmm = $null
if (Test-Path -LiteralPath $cnf) { $dmm = [IO.File]::ReadAllText($cnf, $utf8) }

$result = [pscustomobject]@{
  shortcuts = $shortcuts; uninstall = $uninstall; history = $history; mui = $mui; compat = $compat
  saveBases = @([Environment]::GetFolderPath('MyDocuments'), $env:APPDATA, (Join-Path $env:USERPROFILE 'Saved Games') | Where-Object { $_ })
  dmm = $dmm
  drives = @([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { $_.RootDirectory.FullName })
  places = @('Desktop', 'MyDocuments' | ForEach-Object { [Environment]::GetFolderPath($_) } | Where-Object { $_ })
  home = $env:USERPROFILE; windows = $env:SystemRoot
  known = [pscustomobject]@{
    '{6D809377-6AF0-444B-8957-A3773F02200E}' = $env:ProgramW6432
    '{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}' = ${env:ProgramFiles(x86)}
    '{0139D44E-6AFE-49F2-8690-3DAFCAE6FFB8}' = [Environment]::GetFolderPath('CommonPrograms')
    '{A77F5D77-2E2B-44C3-A6A2-ABA601054A51}' = [Environment]::GetFolderPath('Programs')
  }
}
$out.WriteLine((ConvertTo-Json -InputObject $result -Depth 4 -Compress))
