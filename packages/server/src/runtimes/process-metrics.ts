import { execFile } from 'node:child_process';
import os from 'node:os';
import si from 'systeminformation';

export interface ProcessMetricEntry {
  pid: number;
  parentPid: number;
  cpu: number;
  memRss: number;
}

export interface ProcessTreeUsage {
  cpuPercent: number;
  memoryMb: number;
}

interface WinRawProcessSample {
  pid: number;
  parentPid: number;
  workingSetBytes: number;
  cpuTime100ns: number;
}

const SNAPSHOT_TTL_MS = 4_000;

let cachedSnapshot: { timestampMs: number; list: ProcessMetricEntry[] } | null = null;
let inFlightSnapshot: Promise<ProcessMetricEntry[]> | null = null;
let lastWinCpuSample: { timestampMs: number; byPid: Map<number, number> } | null = null;

/**
 * Pure parser for our compact Windows PowerShell `Win32_Process` output:
 * each line is `ProcessId,ParentProcessId,WorkingSetSize,UserModeTime,KernelModeTime`.
 * Avoids `CommandLine` / `ConvertTo-Json` truncation and quoting errors on Windows hosts.
 */
export function parseWindowsProcessCsv(
  stdout: string,
  prevSample: { timestampMs: number; byPid: Map<number, number> } | null,
  nowMs: number,
  cpuCount: number
): {
  entries: ProcessMetricEntry[];
  nextSample: { timestampMs: number; byPid: Map<number, number> };
} {
  const raw: WinRawProcessSample[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(',');
    if (parts.length < 5) continue;
    const pid = Number.parseInt(parts[0], 10);
    const parentPid = Number.parseInt(parts[1], 10) || 0;
    const workingSetBytes = Number(parts[2]) || 0;
    const user100ns = Number(parts[3]) || 0;
    const kernel100ns = Number(parts[4]) || 0;
    if (!Number.isInteger(pid) || pid <= 0) continue;
    raw.push({
      pid,
      parentPid,
      workingSetBytes: Math.max(0, workingSetBytes),
      cpuTime100ns: Math.max(0, user100ns + kernel100ns),
    });
  }

  const nextByPid = new Map<number, number>();
  const elapsedMs = prevSample ? nowMs - prevSample.timestampMs : 0;
  // Total available CPU time across all logical cores in 100ns ticks (1 ms = 10,000 ticks)
  const totalAvailable100ns = elapsedMs > 200 ? elapsedMs * 10_000 * Math.max(1, cpuCount) : 0;

  const entries: ProcessMetricEntry[] = raw.map((p) => {
    nextByPid.set(p.pid, p.cpuTime100ns);
    let cpu = 0;
    if (totalAvailable100ns > 0 && prevSample) {
      const prevTicks = prevSample.byPid.get(p.pid);
      if (prevTicks !== undefined && p.cpuTime100ns >= prevTicks) {
        cpu = ((p.cpuTime100ns - prevTicks) / totalAvailable100ns) * 100;
      }
    }
    return {
      pid: p.pid,
      parentPid: p.parentPid,
      cpu: Number.isFinite(cpu) ? Math.max(0, Math.min(100, cpu)) : 0,
      memRss: Math.floor(p.workingSetBytes / 1024),
    };
  });

  return {
    entries,
    nextSample: { timestampMs: nowMs, byPid: nextByPid },
  };
}

function queryWindowsProcessesFast(): Promise<ProcessMetricEntry[]> {
  return new Promise((resolve, reject) => {
    const script =
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$($_.WorkingSetSize),$($_.UserModeTime),$($_.KernelModeTime)" }';
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 8_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout || !stdout.trim()) {
          reject(err ?? new Error('Empty Win32_Process output'));
          return;
        }
        const { entries, nextSample } = parseWindowsProcessCsv(
          stdout,
          lastWinCpuSample,
          Date.now(),
          os.cpus().length || 1
        );
        lastWinCpuSample = nextSample;
        resolve(entries);
      }
    );
  });
}

/**
 * Pure helper that sums RSS memory (in MB) and CPU% across a root PID and all
 * of its descendant child processes (e.g., `run.bat` -> `java.exe`, `PalServer.exe` -> `PalServer-Win64-Shipping-Cmd.exe`).
 */
export function computeProcessTreeUsageFromList(
  rootPid: number,
  processes: ReadonlyArray<ProcessMetricEntry>
): ProcessTreeUsage {
  if (!Number.isInteger(rootPid) || rootPid <= 0 || processes.length === 0) {
    return { cpuPercent: 0, memoryMb: 0 };
  }

  const byPid = new Map<number, ProcessMetricEntry>();
  const childrenByParent = new Map<number, number[]>();

  for (const proc of processes) {
    byPid.set(proc.pid, proc);
    if (proc.parentPid > 0 && proc.parentPid !== proc.pid) {
      const list = childrenByParent.get(proc.parentPid);
      if (list) list.push(proc.pid);
      else childrenByParent.set(proc.parentPid, [proc.pid]);
    }
  }

  if (!byPid.has(rootPid)) {
    return { cpuPercent: 0, memoryMb: 0 };
  }

  const visited = new Set<number>([rootPid]);
  const queue: number[] = [rootPid];
  let totalRssKb = 0;
  let totalCpu = 0;

  while (queue.length > 0) {
    const pid = queue.shift()!;
    const proc = byPid.get(pid);
    if (proc) {
      if (Number.isFinite(proc.memRss) && proc.memRss > 0) {
        totalRssKb += proc.memRss;
      }
      if (Number.isFinite(proc.cpu) && proc.cpu > 0) {
        totalCpu += proc.cpu;
      }
    }
    const children = childrenByParent.get(pid);
    if (children) {
      for (const childPid of children) {
        if (!visited.has(childPid)) {
          visited.add(childPid);
          queue.push(childPid);
        }
      }
    }
  }

  return {
    cpuPercent: Number(Math.max(0, Math.min(100, totalCpu)).toFixed(1)),
    memoryMb: Math.max(0, Math.round(totalRssKb / 1024)),
  };
}

async function fetchProcessSnapshot(): Promise<ProcessMetricEntry[]> {
  const now = Date.now();
  if (cachedSnapshot && now - cachedSnapshot.timestampMs < SNAPSHOT_TTL_MS) {
    return cachedSnapshot.list;
  }
  if (inFlightSnapshot) {
    return inFlightSnapshot;
  }

  const loader: Promise<ProcessMetricEntry[]> =
    process.platform === 'win32'
      ? queryWindowsProcessesFast().catch(async () => {
          const res = await si.processes();
          return (res.list ?? []).map((p) => ({
            pid: Number(p.pid) || 0,
            parentPid: Number(p.parentPid) || 0,
            cpu: Number(p.cpu) || 0,
            memRss: Number(p.memRss) || 0,
          }));
        })
      : si.processes().then((res) =>
          (res.list ?? []).map((p) => ({
            pid: Number(p.pid) || 0,
            parentPid: Number(p.parentPid) || 0,
            cpu: Number(p.cpu) || 0,
            memRss: Number(p.memRss) || 0,
          }))
        );

  inFlightSnapshot = loader
    .then((list) => {
      if (list.length > 0) {
        cachedSnapshot = { timestampMs: Date.now(), list };
      }
      return list.length > 0 ? list : (cachedSnapshot?.list ?? []);
    })
    .catch(() => cachedSnapshot?.list ?? [])
    .finally(() => {
      inFlightSnapshot = null;
    });

  return inFlightSnapshot;
}

/**
 * Returns live RAM (MB) and CPU (%) usage for a native server's entire process tree.
 * Shares a 4-second cached OS process table across concurrent server polls.
 */
export async function getProcessTreeUsage(rootPid: number | undefined): Promise<ProcessTreeUsage> {
  if (!rootPid || rootPid <= 0) {
    return { cpuPercent: 0, memoryMb: 0 };
  }
  const snapshot = await fetchProcessSnapshot();
  return computeProcessTreeUsageFromList(rootPid, snapshot);
}

export function resetProcessMetricsCacheForTesting(): void {
  cachedSnapshot = null;
  inFlightSnapshot = null;
  lastWinCpuSample = null;
}
