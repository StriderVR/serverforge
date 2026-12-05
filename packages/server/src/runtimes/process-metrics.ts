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

const SNAPSHOT_TTL_MS = 4_000;

let cachedSnapshot: { timestampMs: number; list: ProcessMetricEntry[] } | null = null;
let inFlightSnapshot: Promise<ProcessMetricEntry[]> | null = null;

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

  inFlightSnapshot = si
    .processes()
    .then((res) => {
      const list: ProcessMetricEntry[] = (res.list ?? []).map((p) => ({
        pid: Number(p.pid) || 0,
        parentPid: Number(p.parentPid) || 0,
        cpu: Number(p.cpu) || 0,
        memRss: Number(p.memRss) || 0,
      }));
      cachedSnapshot = { timestampMs: Date.now(), list };
      return list;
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
}
