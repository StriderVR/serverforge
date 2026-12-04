import { spawn } from 'node:child_process';
import type { SystemSettings, WindowsToastTestResult } from '@serverforge/shared';
import { encodePowerShellCommand } from './import-service.js';

export type WindowsToastEventKind = 'crash' | 'low_disk' | 'update_ready' | 'reboot_warning' | 'test';

export type WindowsToastExecFn = (encodedScript: string) => void;

export interface WindowsToastServiceOptions {
  platform?: NodeJS.Platform;
  disableOsExec?: boolean;
  execImpl?: WindowsToastExecFn;
}

export function escapeXmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Builds a pure Windows 11 PowerShell / WinRT toast script with zero external dependencies.
 * Falls back gracefully to a Windows Forms NotifyIcon balloon if WinRT toast APIs are unavailable.
 */
export function buildWindowsToastScript(title: string, body: string): string {
  const safeTitle = escapeXmlText(title.slice(0, 120));
  const safeBody = escapeXmlText(body.slice(0, 320));
  const psTitle = safeTitle.replace(/'/g, "''");
  const psBody = safeBody.replace(/'/g, "''");

  return `
$ErrorActionPreference = 'SilentlyContinue'
$title = '${psTitle}'
$body = '${psBody}'
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $template = "<toast><visual><binding template='ToastGeneric'><text>$title</text><text>$body</text></binding></visual></toast>"
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml($template)
  $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
} catch {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $n = New-Object System.Windows.Forms.NotifyIcon
    $n.Icon = [System.Drawing.SystemIcons]::Information
    $n.Visible = $true
    $n.ShowBalloonTip(5000, $title, $body, [System.Windows.Forms.ToolTipIcon]::Info)
    Start-Sleep -Milliseconds 5200
    $n.Dispose()
  } catch {}
}
`.trim();
}

function defaultSpawnToast(encodedScript: string): void {
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encodedScript],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }
  );
  child.unref();
}

/**
 * Opt-In Native Windows 11 Desktop Toast Notifications (#96).
 * Non-blocking, zero extra npm dependencies, zero visible terminal flashes, safe no-op on Linux.
 */
export class WindowsToastService {
  private readonly platform: NodeJS.Platform;
  private readonly disableOsExec: boolean;
  private readonly execImpl: WindowsToastExecFn;
  private readonly sentUpdateVersions = new Set<string>();
  private lastLowDiskToastAt = 0;

  constructor(options: WindowsToastServiceOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.disableOsExec = options.disableOsExec ?? false;
    this.execImpl = options.execImpl ?? defaultSpawnToast;
  }

  isSupported(): boolean {
    return this.platform === 'win32';
  }

  shouldNotify(kind: WindowsToastEventKind, settings: SystemSettings): boolean {
    if (kind === 'test') return true;
    if (!settings.windowsToastEnabled) return false;
    switch (kind) {
      case 'crash':
        return settings.windowsToastOnCrash;
      case 'low_disk':
        return settings.windowsToastOnLowDisk;
      case 'update_ready':
        return settings.windowsToastOnUpdateReady;
      case 'reboot_warning':
        return settings.windowsToastOnRebootWarning;
      default:
        return false;
    }
  }

  notify(
    kind: WindowsToastEventKind,
    title: string,
    body: string,
    settings: SystemSettings,
    dedupeKey?: string
  ): boolean {
    if (!this.isSupported()) return false;
    if (!this.shouldNotify(kind, settings)) return false;

    if (kind === 'update_ready' && dedupeKey) {
      if (this.sentUpdateVersions.has(dedupeKey)) return false;
      this.sentUpdateVersions.add(dedupeKey);
    }

    if (kind === 'low_disk') {
      const now = Date.now();
      if (now - this.lastLowDiskToastAt < 6 * 60 * 60 * 1000) return false;
      this.lastLowDiskToastAt = now;
    }

    if (this.disableOsExec) return true;

    try {
      const script = buildWindowsToastScript(title, body);
      const encoded = encodePowerShellCommand(script);
      this.execImpl(encoded);
      return true;
    } catch {
      return false;
    }
  }

  sendTestToast(): WindowsToastTestResult {
    if (!this.isSupported()) {
      return {
        ok: false,
        supported: false,
        message: 'Native Windows Desktop Toast notifications are only available on Windows 11/10.',
      };
    }

    if (!this.disableOsExec) {
      try {
        const script = buildWindowsToastScript(
          'ServerForge Desktop Notifications Active',
          'Test notification from ServerForge — crash, low disk, update, and reboot alerts will appear here.'
        );
        this.execImpl(encodePowerShellCommand(script));
      } catch (err) {
        return {
          ok: false,
          supported: true,
          message: err instanceof Error ? err.message : 'Failed to trigger Windows Desktop Toast.',
        };
      }
    }

    return {
      ok: true,
      supported: true,
      message: 'Test Windows Desktop Toast sent! Check your Windows notification area.',
    };
  }
}
