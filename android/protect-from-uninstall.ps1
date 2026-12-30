# Run once per phone, connected by USB with USB debugging on and DeviceTrack installed and set up.
# Makes DeviceTrack the phone's "device owner", so nobody can uninstall it (and from Android 11, force stop it or clear
# its data). Android only allows this on a phone without any account: remove Google and other accounts first
# (Settings > Accounts), run this, then add them again.
#
# Undo: remove the phone on the dashboard, then open DeviceTrack on it and tap "Let this phone be uninstalled".
param([string]$Serial, [string]$Adb = 'D:\Apps\Android\platform-tools\adb.exe')

$app = 'com.devicetrack'
if (-not (Test-Path $Adb)) { $Adb = 'adb' }
$phones = @(& $Adb devices | Select-Object -Skip 1 | Where-Object { $_ -match '^(\S+)\s+device$' } | ForEach-Object { ($_ -split '\s+')[0] })
if ($Serial) { $phones = @($phones | Where-Object { $_ -eq $Serial }) }
if (-not $phones) { Write-Host 'No phone found. Connect it by USB, unlock it and allow USB debugging.'; exit 1 }

$anyFailed = $false
foreach ($p in $phones) {
    $name = & $Adb -s $p shell getprop ro.product.model
    # Not "dpm list-owners": Android 11 and older don't have it.
    if ("$(& $Adb -s $p shell dumpsys device_policy)" -match "Device Owner:.{0,200}$([regex]::Escape($app))") { Write-Host "$name ($p): already protected"; continue }
    if (-not (& $Adb -s $p shell pm path $app)) { Write-Host "$name ($p): install DeviceTrack first."; $anyFailed = $true; continue }
    $out = "$(& $Adb -s $p shell "dpm set-device-owner $app/.LockAdminReceiver 2>&1")"
    if ($out -match 'Success') { Write-Host "$name ($p): protected"; continue }
    $anyFailed = $true
    if ($out -match 'account') { Write-Host "$name ($p): remove all accounts first (Settings > Accounts), then run this again. You can add them back afterwards." }
    elseif ($out -match 'several users|users on the device') { Write-Host "$name ($p): remove extra users, work profiles or a cloned-apps space first." }
    elseif ($out -match 'MANAGE_DEVICE_ADMINS|SecurityException') { Write-Host "$name ($p): on Xiaomi, Oppo and Realme also turn on 'USB debugging (Security settings)' or 'Disable permission monitoring' in Developer options." }
    else { Write-Host "$name ($p): didn't work. $out" }
}
exit [int]$anyFailed
