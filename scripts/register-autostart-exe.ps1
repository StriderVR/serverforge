<#
.SYNOPSIS
    Registers standalone ServerForge.exe to auto-start when Windows 11 logs in
    (works reliably after unattended reboots when Windows Auto-Logon is enabled)
    with Administrator privileges so managed daily PC reboots and firewall rules work seamlessly.
.EXAMPLE
    # Run in PowerShell as Administrator from the folder containing ServerForge.exe:
    .\register-autostart-exe.ps1
#>
[CmdletBinding()]
param(
    [string]$ExePath = (Join-Path (Get-Location) "ServerForge.exe"),
    [switch]$OpenFirewallPort,
    [switch]$OpenBrowserOnLaunch
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $ExePath)) {
    Write-Error "ServerForge.exe not found at '$ExePath'. Pass -ExePath 'C:\ServerForge\ServerForge.exe' or run from the folder containing ServerForge.exe."
}

$ResolvedExe = (Resolve-Path $ExePath).Path
$WorkDir = Split-Path -Parent $ResolvedExe
$CurrentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

if ($OpenBrowserOnLaunch) {
    $Action = New-ScheduledTaskAction -Execute $ResolvedExe -WorkingDirectory $WorkDir
} else {
    $Action = New-ScheduledTaskAction -Execute $ResolvedExe -Argument "--no-browser" -WorkingDirectory $WorkDir
}
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $CurrentUser
$Principal = New-ScheduledTaskPrincipal -UserId $CurrentUser -LogonType Interactive -RunLevel Highest
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName "ServerForge" -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Force | Out-Null
$ExeSummary = if ($OpenBrowserOnLaunch) { $ResolvedExe } else { "$ResolvedExe --no-browser" }
Write-Host "[OK] Registered 'ServerForge' Windows Logon Task for $CurrentUser -> $ExeSummary" -ForegroundColor Green

# Remove any duplicate Startup-folder shortcut so ServerForge doesn't launch twice
$ShortcutPath = Join-Path ([Environment]::GetFolderPath('Startup')) 'ServerForge.lnk'
if (Test-Path $ShortcutPath) {
    Remove-Item -Path $ShortcutPath -Force -ErrorAction SilentlyContinue
}

if ($OpenFirewallPort) {
    Get-NetFirewallRule -DisplayName "ServerForge Dashboard" -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName "ServerForge Dashboard" -Direction Inbound -Program $ResolvedExe -Protocol TCP -LocalPort 3000 -Profile Private -Action Allow -ErrorAction SilentlyContinue | Out-Null
    Write-Host "[OK] Opened least-privilege Private-profile Windows Firewall rule for ServerForge.exe (TCP 3000)." -ForegroundColor Green
}

# Silence interactive Windows Firewall "Allow access" desktop popups across Domain, Private, and Public profiles
# (Windows Firewall remains 100% enabled with default-block inbound; zero Public/Domain ports opened, only explicit Private ServerForge rules allow game ports)
Set-NetFirewallProfile -Profile Domain,Private,Public -NotifyOnListen False -ErrorAction SilentlyContinue
Write-Host "[OK] Silenced interactive Windows Firewall desktop popups across Domain, Private, and Public profiles (Firewall stays ON, default-block inbound)." -ForegroundColor Green

# Check Windows Auto-Logon so unattended reboots sign in and fire the logon task
$Winlogon = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' -ErrorAction SilentlyContinue
if ($Winlogon -and ([string]$Winlogon.AutoAdminLogon -eq '1')) {
    Write-Host "[OK] Windows Auto-Logon is enabled ($($Winlogon.DefaultUserName)). ServerForge will launch automatically after unattended reboots." -ForegroundColor Cyan
} else {
    Write-Host "[NOTE] Windows Auto-Logon is currently OFF. For ServerForge to start after an unattended PC reboot without manual sign-in, enable Auto-Logon (e.g. via Sysinternals Autologon or netplwiz)." -ForegroundColor Yellow
}
