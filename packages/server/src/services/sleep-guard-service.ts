import { spawn, type ChildProcess } from 'node:child_process';
import type { SleepGuardStatus } from '@serverforge/shared';
import { encodePowerShellCommand } from './import-service.js';

export interface SleepGuardWorker {
  kill(): void;
  closeStdin(): void;
  onExit(cb: (code: number | null) => void): void;
}

export type SleepGuardSpawnFn = (encodedScript: string) => SleepGuardWorker;

export interface SleepGuardServiceOptions {
  platform?: NodeJS.Platform;
  disableOsExec?: boolean;
  spawnWorker?: SleepGuardSpawnFn;
}

/**
 * PowerShell worker script that acquires Win32 SetThreadExecutionState
 * (ES_CONTINUOUS | ES_SYSTEM_REQUIRED = 0x80000001) and holds the wake-lock
 * on its thread until stdin is closed, then cleanly releases (ES_CONTINUOUS = 0x80000000).
 */
export const WINDOWS_SLEEP_GUARD_SCRIPT = `
Add-Type -Namespace ServerForgeWin32 -Name Power -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
public static extern uint SetThreadExecutionState(uint esFlags);
"@
$ES_CONTINUOUS = [uint32]0x80000000
$ES_SYSTEM_REQUIRED = [uint32]0x00000001
[void][ServerForgeWin32.Power]::SetThreadExecutionState($ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED)
try {
  while ($null -ne [Console]::In.ReadLine()) {}
} finally {
  [void][ServerForgeWin32.Power]::SetThreadExecutionState($ES_CONTINUOUS)
}
`.trim();

function defaultSpawnWorker(encodedScript: string): SleepGuardWorker {
  const child: ChildProcess = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encodedScript],
    {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    }
  );
  child.unref?.();
  return {
    kill: () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    },
    closeStdin: () => {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
    },
    onExit: (cb) => {
      child.once('exit', (code) => cb(code));
      child.once('error', () => cb(1));
    },
  };
}

/**
 * Pure Windows 11 Sleep & Hibernation Guard (#95).
 * Acquires ES_CONTINUOUS | ES_SYSTEM_REQUIRED whenever runningServerCount > 0
 * and sleepGuardEnabled is true, releasing immediately when all servers stop
 * or ServerForge shuts down. Safe no-op on Linux/macOS.
 */
export class SleepGuardService {
  private readonly platform: NodeJS.Platform;
  private readonly disableOsExec: boolean;
  private readonly spawnWorker: SleepGuardSpawnFn;

  private enabled = true;
  private runningServerCount = 0;
  private active = false;
  private lastError: string | null = null;
  private worker: SleepGuardWorker | null = null;
  private closed = false;

  constructor(options: SleepGuardServiceOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.disableOsExec = options.disableOsExec ?? false;
    this.spawnWorker = options.spawnWorker ?? defaultSpawnWorker;
  }

  isSupported(): boolean {
    return this.platform === 'win32';
  }

  getStatus(): SleepGuardStatus {
    return {
      platform: this.platform,
      supported: this.isSupported(),
      enabled: this.enabled,
      active: this.active,
      runningServerCount: this.runningServerCount,
      lastError: this.lastError,
    };
  }

  sync(runningServerCount: number, enabled: boolean): SleepGuardStatus {
    if (this.closed) return this.getStatus();
    this.runningServerCount = Math.max(0, Math.floor(runningServerCount));
    this.enabled = enabled;

    const shouldBeActive = this.isSupported() && this.enabled && this.runningServerCount > 0;
    if (shouldBeActive && !this.active) {
      this.acquire();
    } else if (!shouldBeActive && this.active) {
      this.release();
    }

    return this.getStatus();
  }

  private acquire(): void {
    this.lastError = null;
    if (!this.isSupported()) return;
    if (this.disableOsExec) {
      this.active = true;
      return;
    }

    try {
      const encoded = encodePowerShellCommand(WINDOWS_SLEEP_GUARD_SCRIPT);
      const worker = this.spawnWorker(encoded);
      this.worker = worker;
      this.active = true;
      worker.onExit(() => {
        if (this.worker === worker) {
          this.worker = null;
          this.active = false;
        }
      });
    } catch (err) {
      this.active = false;
      this.worker = null;
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  private release(): void {
    const current = this.worker;
    this.worker = null;
    this.active = false;
    if (current) {
      current.closeStdin();
      setTimeout(() => {
        try {
          current.kill();
        } catch {
          // ignore
        }
      }, 400).unref?.();
    }
  }

  close(): void {
    this.closed = true;
    this.release();
  }
}
