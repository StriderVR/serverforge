import { afterEach, describe, expect, it } from 'vitest';
import {
  computeProcessTreeUsageFromList,
  getProcessTreeUsage,
  resetProcessMetricsCacheForTesting,
} from '../runtimes/process-metrics.js';

describe('Native Process-Tree RAM & CPU Telemetry (v1.9.2)', () => {
  afterEach(() => {
    resetProcessMetricsCacheForTesting();
  });

  it('aggregates RSS memory and CPU% across root process and all descendant children', () => {
    const procs = [
      // cmd.exe /c run.bat (root PID 100) -> java.exe (200) -> child helper (300)
      { pid: 100, parentPid: 1, cpu: 0.4, memRss: 12 * 1024 },
      { pid: 200, parentPid: 100, cpu: 24.4, memRss: 4096 * 1024 },
      { pid: 300, parentPid: 200, cpu: 1.2, memRss: 256 * 1024 },
      // Unrelated sibling process
      { pid: 999, parentPid: 1, cpu: 50.0, memRss: 8192 * 1024 },
    ];

    expect(computeProcessTreeUsageFromList(100, procs)).toEqual({
      cpuPercent: 26.0,
      memoryMb: 4364,
    });

    // Missing PID returns zero cleanly
    expect(computeProcessTreeUsageFromList(777, procs)).toEqual({
      cpuPercent: 0,
      memoryMb: 0,
    });
  });

  it('clamps CPU% at 100 and handles cyclic parent references safely', () => {
    const procs = [
      { pid: 10, parentPid: 20, cpu: 75.5, memRss: 512 * 1024 },
      { pid: 20, parentPid: 10, cpu: 60.0, memRss: 512 * 1024 },
    ];
    expect(computeProcessTreeUsageFromList(10, procs)).toEqual({
      cpuPercent: 100,
      memoryMb: 1024,
    });
  });

  it('queries live memory usage for the current Node.js test process', async () => {
    const usage = await getProcessTreeUsage(process.pid);
    expect(usage.memoryMb).toBeGreaterThan(0);
    expect(usage.cpuPercent).toBeGreaterThanOrEqual(0);
    expect(usage.cpuPercent).toBeLessThanOrEqual(100);
  });
});
