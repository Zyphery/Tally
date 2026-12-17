<# : batch part, PowerShell starts below
@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -Command "iex ([IO.File]::ReadAllText('%~f0'))"
echo.
pause
exit /b
#>
# Update-Tally: brings a Tally from before 0.4.0 (the zip) to the newest release.
# Old versions cannot update themselves, so this is run by hand, once. It
#   1. finds a running old Tally and waits for you to close it,
#   2. downloads the newest installer from the project's GitHub releases,
#   3. checks it against the release's checksum, and installs it,
#   4. offers to move the old folder to the Recycle Bin.
# Chats, settings and the API key are not touched: they live in %APPDATA%\Tally.

$ErrorActionPreference = 'Stop'
$Repo = 'Zyphery/Tally'
$ApiBase = 'https://api.github.com'
$InstallerArgs = @()
$InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\Tally'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = 'SilentlyContinue'

function Say($text, $color = 'White') { Write-Host $text -ForegroundColor $color }
function VersionOf($dir) {
  try { return [version]((Get-Content -Raw (Join-Path $dir 'resources\app\package.json') | ConvertFrom-Json).version) } catch { return $null }
}
function IsTallyFolder($dir) {
  try { return (Test-Path (Join-Path $dir 'Tally.exe')) -and ((Get-Content -Raw (Join-Path $dir 'resources\app\package.json') | ConvertFrom-Json).name -eq 'tally') } catch { return $false }
}
function Fail($text) { Say $text Red; exit 1 }

Say 'Tally updater for older versions' Cyan
Say ''

# 1. An old Tally that is open: remember where it lives, wait until it is closed.
$main = { Get-CimInstance Win32_Process -Filter "Name='Tally.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' -and $_.ExecutablePath } }
$oldDirs = @(& $main | ForEach-Object { Split-Path $_.ExecutablePath } | Sort-Object -Unique)
if ($oldDirs.Count) {
  Say 'Tally is open. Please close it (your chats are saved). Waiting...' Yellow
  while (@(& $main).Count) { Start-Sleep -Seconds 2 }
}

# 2. What is the newest release?
Say 'Looking for the newest version...'
$headers = @{ 'User-Agent' = 'tally-legacy-updater'; Accept = 'application/vnd.github+json' }
try { $release = Invoke-RestMethod "$ApiBase/repos/$Repo/releases/latest" -Headers $headers }
catch { Fail "Could not find a release for $Repo. The download page may be private or offline, or there is no internet connection. Nothing was changed." }
$latest = [version]($release.tag_name -replace '^v', '')
$exe = $release.assets | Where-Object { $_.name -like 'Tally-Setup-*.exe' } | Select-Object -First 1
$yml = $release.assets | Where-Object { $_.name -eq 'latest.yml' } | Select-Object -First 1
if (-not $exe -or -not $yml) { Fail 'The newest release has no installer or checksum file. Nothing was changed.' }

$have = VersionOf $InstallDir
if ($have -and $have -ge $latest) { Say "You already have Tally $have, which is the newest version." Green; exit 0 }
Say "Newest version: $latest" 

# 3. Download, verify, install.
$file = Join-Path $env:TEMP $exe.name
Say ('Downloading {0} MB...' -f [math]::Round($exe.size / 1MB))
try { Invoke-WebRequest -UseBasicParsing -Uri $exe.browser_download_url -OutFile $file -Headers @{ 'User-Agent' = 'tally-legacy-updater' } }
catch { Fail "Download failed: $($_.Exception.Message). Nothing was changed." }
$ymlText = $null
try { $ymlText = (Invoke-WebRequest -UseBasicParsing -Uri $yml.browser_download_url -Headers @{ 'User-Agent' = 'tally-legacy-updater' }).Content } catch { Remove-Item $file -Force; Fail "Could not read the checksum file: $($_.Exception.Message). Nothing was changed." }
if ($ymlText -is [byte[]]) { $ymlText = [Text.Encoding]::UTF8.GetString($ymlText) }
$expected = [regex]::Match([string]$ymlText, '(?m)^sha512:\s*(\S+)').Groups[1].Value
$stream = [IO.File]::OpenRead($file)
$actual = [Convert]::ToBase64String([Security.Cryptography.SHA512]::Create().ComputeHash($stream))
$stream.Close()
if (-not $expected -or $actual -ne $expected) { Remove-Item $file -Force; Fail 'The download does not match its checksum, so it was thrown away. Nothing was changed.' }
Say 'Download checked. Installing...'
if ($InstallerArgs.Count) { Start-Process $file -ArgumentList $InstallerArgs -Wait } else { Start-Process $file -Wait }
Remove-Item $file -Force -ErrorAction SilentlyContinue
$now = VersionOf $InstallDir
if (-not $now -or $now -lt $latest) { Fail 'The installer did not finish. Your old copy is untouched; you can run this again.' }
Say "Tally $now is installed. Your chats and settings carried over." Green

# 4. The old copy: only moved to the Recycle Bin, and only after asking.
foreach ($dir in $oldDirs) {
  if ($dir -eq $InstallDir -or -not (IsTallyFolder $dir)) { continue }
  $old = VersionOf $dir
  if (-not $old -or $old -ge $latest) { continue }
  Say ''
  Say "The old copy ($old) is still at: $dir"
  if ((Read-Host 'Move it to the Recycle Bin? You can restore it from there. (y/N)') -match '^[yY]') {
    Add-Type -AssemblyName Microsoft.VisualBasic
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($dir, 'OnlyErrorDialogs', 'SendToRecycleBin')
    Say 'Done.' Green
  }
}
