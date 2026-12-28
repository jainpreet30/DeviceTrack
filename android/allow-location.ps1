# Run once per phone, connected by USB with USB debugging on and DeviceTrack installed.
# Lets "Get location" on the dashboard work when nobody touched the phone: allows location all the time, and lets the
# app switch location on for an answer and off again. Undo: the same with -Undo.
param([string]$Serial, [switch]$Undo, [string]$Adb = 'D:\Apps\Android\platform-tools\adb.exe')

$app = 'com.devicetrack'
if (-not (Test-Path $Adb)) { $Adb = 'adb' }
$phones = @(& $Adb devices | Select-Object -Skip 1 | Where-Object { $_ -match '^(\S+)\s+device$' } | ForEach-Object { ($_ -split '\s+')[0] })
if ($Serial) { $phones = @($phones | Where-Object { $_ -eq $Serial }) }
if (-not $phones) { Write-Host 'No phone found. Connect it by USB, unlock it and allow USB debugging.'; exit 1 }

$verb = if ($Undo) { 'revoke' } else { 'grant' }
$anyFailed = $false
foreach ($p in $phones) {
    $failed = $false
    $name = & $Adb -s $p shell getprop ro.product.model
    foreach ($perm in 'ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION', 'ACCESS_BACKGROUND_LOCATION', 'WRITE_SECURE_SETTINGS') {
        # Android 9 and older have no separate "all the time" permission.
        if ($perm -eq 'ACCESS_BACKGROUND_LOCATION' -and [int](& $Adb -s $p shell getprop ro.build.version.sdk) -lt 29) { continue }
        & $Adb -s $p shell pm $verb $app "android.permission.$perm"
        if ($LASTEXITCODE -ne 0) { $failed = $true; Write-Host "$name ($p): $perm failed. On Xiaomi, also turn on 'USB debugging (Security settings)'." }
    }
    if ($failed) { $anyFailed = $true } else { Write-Host "$name ($p): $(if ($Undo) { 'undone' } else { 'ready' })" }
}
exit [int]$anyFailed
