import { spawn, type ChildProcess } from 'node:child_process';
import EventEmitter from 'node:events';
import readline from 'node:readline';
import { encodePowerShellCommand } from './import-service.js';

export interface TrayCliFlags {
  noTray: boolean;
  showConsole: boolean;
  noBrowser: boolean;
}

export interface WindowsTrayOptions {
  platform?: NodeJS.Platform;
  dashboardUrl: string;
  initialRunningCount?: number;
  hideConsoleOnStart?: boolean;
  parentPid?: number;
  disableOsExec?: boolean;
}

export function parseTrayCliFlags(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): TrayCliFlags {
  const flags = new Set(argv.map((a) => a.trim().toLowerCase()));
  return {
    noTray: flags.has('--no-tray') || env.SERVERFORGE_NO_TRAY === '1',
    showConsole: flags.has('--console') || env.SERVERFORGE_CONSOLE === '1',
    noBrowser:
      flags.has('--no-browser') ||
      env.SERVERFORGE_NO_BROWSER === '1' ||
      env.NO_OPEN_BROWSER === '1',
  };
}

export function shouldStartWindowsTray(options: {
  platform?: NodeJS.Platform;
  trayFlags: Pick<TrayCliFlags, 'noTray'>;
  env?: NodeJS.ProcessEnv;
  runtimeMode: string;
}): boolean {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  return (
    platform === 'win32' &&
    !options.trayFlags.noTray &&
    env.NO_OPEN_BROWSER !== '1' &&
    options.runtimeMode !== 'mock'
  );
}

export function shouldAutoOpenBrowserOnLaunch(options: {
  platform?: NodeJS.Platform;
  isSea: boolean;
  trayFlags: Pick<TrayCliFlags, 'noBrowser'>;
  openBrowserOnLaunchSetting: boolean;
}): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return false;
  if (!options.isSea) return false;
  if (options.trayFlags.noBrowser) return false;
  if (!options.openBrowserOnLaunchSetting) return false;
  return true;
}

/**
 * Formats a Windows NotifyIcon tooltip cleanly within the 63-character Win32 limit.
 */
export function formatTrayTooltip(runningCount: number, dashboardUrl: string): string {
  const countLabel = runningCount === 1 ? '1 server running' : `${runningCount} servers running`;
  const cleanUrl = dashboardUrl.replace(/^https?:\/\//i, '');
  const full = `ServerForge — ${countLabel} (${cleanUrl})`;
  return full.length <= 63 ? full : full.slice(0, 62) + '…';
}

/**
 * Pure Windows built-in System Tray helper script using .NET System.Windows.Forms.NotifyIcon
 * and Win32 ShowWindow to hide/show the parent console window. Zero Electron or npm addons.
 */
export function buildWindowsTrayScript(options: {
  parentPid: number;
  dashboardUrl: string;
  initialRunningCount: number;
  hideConsoleOnStart: boolean;
}): string {
  const safeUrl = options.dashboardUrl.replace(/'/g, "''");
  const initialTooltip = formatTrayTooltip(options.initialRunningCount, options.dashboardUrl).replace(/'/g, "''");
  const hideFlag = options.hideConsoleOnStart ? '$true' : '$false';

  return `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Namespace ServerForgeTrayWin32 -Name ConsoleHelper -MemberDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ConsoleHelper {
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);
}
"@

$parentPid = ${options.parentPid}
$dashboardUrl = '${safeUrl}'
$consoleVisible = -not ${hideFlag}

function Get-ParentWindowHandle {
  try {
    $p = Get-Process -Id $parentPid -ErrorAction SilentlyContinue
    if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) { return $p.MainWindowHandle }
  } catch {}
  return [IntPtr]::Zero
}

$cachedHwnd = Get-ParentWindowHandle
if (${hideFlag} -and $cachedHwnd -ne [IntPtr]::Zero) {
  [void][ServerForgeTrayWin32.ConsoleHelper]::ShowWindow($cachedHwnd, 0)
  $consoleVisible = $false
}

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = [System.Drawing.SystemIcons]::Application
$tray.Text = '${initialTooltip}'
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$statusItem = New-Object System.Windows.Forms.ToolStripMenuItem
$statusItem.Text = 'Running Servers: ${options.initialRunningCount}'
$statusItem.Enabled = $false

$openItem = New-Object System.Windows.Forms.ToolStripMenuItem
$openItem.Text = 'Open Dashboard'
$openItem.Add_Click({
  [Console]::Out.WriteLine('{"action":"open_dashboard"}')
  [Console]::Out.Flush()
})

$toggleConsoleItem = New-Object System.Windows.Forms.ToolStripMenuItem
$toggleConsoleItem.Text = if ($consoleVisible) { 'Hide Console Window' } else { 'Show Console Window' }
$toggleConsoleItem.Add_Click({
  if ($cachedHwnd -eq [IntPtr]::Zero) { $cachedHwnd = Get-ParentWindowHandle }
  if ($cachedHwnd -ne [IntPtr]::Zero) {
    if ($consoleVisible) {
      [void][ServerForgeTrayWin32.ConsoleHelper]::ShowWindow($cachedHwnd, 0)
      $consoleVisible = $false
      $toggleConsoleItem.Text = 'Show Console Window'
    } else {
      [void][ServerForgeTrayWin32.ConsoleHelper]::ShowWindow($cachedHwnd, 5)
      $consoleVisible = $true
      $toggleConsoleItem.Text = 'Hide Console Window'
    }
  }
})

$updateItem = New-Object System.Windows.Forms.ToolStripMenuItem
$updateItem.Text = 'Check for Updates'
$updateItem.Add_Click({
  [Console]::Out.WriteLine('{"action":"check_updates"}')
  [Console]::Out.Flush()
})

$quitItem = New-Object System.Windows.Forms.ToolStripMenuItem
$quitItem.Text = 'Quit Safely'
$quitItem.Add_Click({
  [Console]::Out.WriteLine('{"action":"quit"}')
  [Console]::Out.Flush()
})

[void]$menu.Items.Add($statusItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($openItem)
[void]$menu.Items.Add($toggleConsoleItem)
[void]$menu.Items.Add($updateItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($quitItem)

$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({
  [Console]::Out.WriteLine('{"action":"open_dashboard"}')
  [Console]::Out.Flush()
})

$queue = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()
$readerThread = [System.Threading.Thread]::new([System.Threading.ThreadStart]{
  try {
    while ($null -ne ($line = [Console]::In.ReadLine())) {
      $queue.Enqueue($line)
    }
  } catch {}
  $queue.Enqueue('{"type":"exit"}')
})
$readerThread.IsBackground = $true
$readerThread.Start()

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 350
$timer.Add_Tick({
  $msg = $null
  while ($queue.TryDequeue([ref]$msg)) {
    try {
      $obj = $msg | ConvertFrom-Json
      if ($obj.type -eq 'exit') {
        $timer.Stop()
        $tray.Visible = $false
        $tray.Dispose()
        [System.Windows.Forms.Application]::ExitThread()
        return
      }
      if ($obj.type -eq 'status') {
        $count = [int]$obj.runningCount
        $statusItem.Text = "Running Servers: $count"
        if ($obj.tooltip) {
          $t = [string]$obj.tooltip
          if ($t.Length -gt 63) { $t = $t.Substring(0, 62) + '...' }
          $tray.Text = $t
        }
      }
      if ($obj.type -eq 'balloon') {
        $tray.ShowBalloonTip(4000, [string]$obj.title, [string]$obj.body, [System.Windows.Forms.ToolTipIcon]::Info)
      }
    } catch {}
  }
  if (-not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) {
    $timer.Stop()
    $tray.Visible = $false
    $tray.Dispose()
    [System.Windows.Forms.Application]::ExitThread()
  }
})
$timer.Start()
[System.Windows.Forms.Application]::Run()
`.trim();
}

/**
 * Pure Windows 11 System Tray & Hide-to-Tray manager (#93).
 * Safe no-op on Linux/macOS or when disabled via --no-tray / mock mode.
 */
export class WindowsTrayService extends EventEmitter {
  private readonly platform: NodeJS.Platform;
  private readonly dashboardUrl: string;
  private readonly hideConsoleOnStart: boolean;
  private readonly parentPid: number;
  private readonly disableOsExec: boolean;
  private child: ChildProcess | null = null;
  private runningCount: number;
  private started = false;

  constructor(options: WindowsTrayOptions) {
    super();
    this.platform = options.platform ?? process.platform;
    this.dashboardUrl = options.dashboardUrl;
    this.runningCount = options.initialRunningCount ?? 0;
    this.hideConsoleOnStart = options.hideConsoleOnStart ?? true;
    this.parentPid = options.parentPid ?? process.pid;
    this.disableOsExec = options.disableOsExec ?? false;
  }

  isSupported(): boolean {
    return this.platform === 'win32';
  }

  start(): boolean {
    if (this.started || !this.isSupported() || this.disableOsExec) return false;
    try {
      const script = buildWindowsTrayScript({
        parentPid: this.parentPid,
        dashboardUrl: this.dashboardUrl,
        initialRunningCount: this.runningCount,
        hideConsoleOnStart: this.hideConsoleOnStart,
      });
      const encoded = encodePowerShellCommand(script);
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        {
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
        }
      );
      this.child = child;
      this.started = true;

      if (child.stdout) {
        const rl = readline.createInterface({ input: child.stdout });
        rl.on('line', (line) => {
          try {
            const parsed = JSON.parse(line.trim()) as { action?: string };
            if (parsed.action === 'open_dashboard') this.emit('open_dashboard');
            if (parsed.action === 'check_updates') this.emit('check_updates');
            if (parsed.action === 'quit') this.emit('quit');
          } catch {
            // ignore non-JSON lines
          }
        });
      }

      child.once('exit', () => {
        if (this.child === child) {
          this.child = null;
          this.started = false;
        }
      });

      return true;
    } catch {
      return false;
    }
  }

  updateStatus(runningCount: number): void {
    this.runningCount = Math.max(0, Math.floor(runningCount));
    if (!this.child?.stdin?.writable) return;
    const tooltip = formatTrayTooltip(this.runningCount, this.dashboardUrl);
    try {
      this.child.stdin.write(`${JSON.stringify({ type: 'status', runningCount: this.runningCount, tooltip })}\n`);
    } catch {
      // ignore pipe write errors during shutdown
    }
  }

  showBalloon(title: string, body: string): void {
    if (!this.child?.stdin?.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ type: 'balloon', title, body })}\n`);
    } catch {
      // ignore
    }
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    this.started = false;
    if (!child) return;
    try {
      if (child.stdin?.writable) {
        child.stdin.write(`${JSON.stringify({ type: 'exit' })}\n`);
        child.stdin.end();
      }
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, 500).unref?.();
  }
}
