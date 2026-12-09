import fs from 'node:fs';
import path from 'node:path';

export interface CleanupCandidate {
  relativePath: string;
  sizeBytes: number;
  category: 'locks' | 'partial_downloads' | 'installers' | 'crash_dumps' | 'old_crash_reports' | 'old_logs';
}

export interface CleanupScanResult {
  fileCount: number;
  totalBytes: number;
  categories: Record<CleanupCandidate['category'], { count: number; bytes: number }>;
  files: CleanupCandidate[];
}

export interface CleanupRunResult {
  removedCount: number;
  reclaimedBytes: number;
  removedFiles: string[];
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const KEEP_RECENT_CRASH_REPORTS = 3;

function safeStat(fullPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(fullPath);
  } catch {
    return null;
  }
}

/**
 * Scans a server directory for safe-to-delete crash dumps, stale lock files, partial downloads,
 * leftover installers, and old crash reports/logs.
 * NEVER touches worlds, saves, configs, mods, plugins, backups, or server.properties.
 */
export function scanInstanceGarbage(
  serverDir: string,
  options: { autoBootMode?: boolean; nowMs?: number } = {}
): CleanupScanResult {
  const autoBootMode = Boolean(options.autoBootMode);
  const nowMs = options.nowMs ?? Date.now();
  const files: CleanupCandidate[] = [];

  const categories: CleanupScanResult['categories'] = {
    locks: { count: 0, bytes: 0 },
    partial_downloads: { count: 0, bytes: 0 },
    installers: { count: 0, bytes: 0 },
    crash_dumps: { count: 0, bytes: 0 },
    old_crash_reports: { count: 0, bytes: 0 },
    old_logs: { count: 0, bytes: 0 },
  };

  if (!fs.existsSync(serverDir)) {
    return { fileCount: 0, totalBytes: 0, categories, files };
  }

  const addCandidate = (relPath: string, sizeBytes: number, category: CleanupCandidate['category']) => {
    files.push({ relativePath: relPath, sizeBytes, category });
    categories[category].count += 1;
    categories[category].bytes += sizeBytes;
  };

  let rootEntries: fs.Dirent[] = [];
  try {
    rootEntries = fs.readdirSync(serverDir, { withFileTypes: true });
  } catch {
    return { fileCount: 0, totalBytes: 0, categories, files };
  }

  const hasLibrariesDir = fs.existsSync(path.join(serverDir, 'libraries'));

  for (const entry of rootEntries) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    const full = path.join(serverDir, entry.name);
    const stat = safeStat(full);
    if (!stat || !stat.isFile()) continue;

    // 1. Stale lock / PID files at server root
    if (lower.endsWith('.lock') || lower.endsWith('.pid')) {
      addCandidate(entry.name, stat.size, 'locks');
      continue;
    }

    // 2. Partial / temp download archives
    if (
      lower === 'server-pack.zip' ||
      lower.endsWith('.tmp') ||
      lower.endsWith('.part') ||
      lower.endsWith('.download') ||
      lower.endsWith('.zip.tmp')
    ) {
      addCandidate(entry.name, stat.size, 'partial_downloads');
      continue;
    }

    if (autoBootMode) continue;

    // 3. Leftover Forge/NeoForge installer JARs & logs once libraries/ is provisioned
    if (
      hasLibrariesDir &&
      (/^(?:forge|neoforge)-.+-installer\.jar(?:\.log)?$/i.test(entry.name) || lower === 'installer.log')
    ) {
      addCandidate(entry.name, stat.size, 'installers');
      continue;
    }

    // 4. JVM native crash dumps (hs_err_pid*.log, replay_pid*.log)
    if (/^(?:hs_err_pid|replay_pid)\d+\.log$/i.test(entry.name)) {
      addCandidate(entry.name, stat.size, 'crash_dumps');
      continue;
    }
  }

  // 5. Stale Minecraft world/session.lock (safe when server is stopped or before boot)
  for (const worldDir of ['world', 'world_nether', 'world_the_end']) {
    const lockPath = path.join(serverDir, worldDir, 'session.lock');
    const stat = safeStat(lockPath);
    if (stat && stat.isFile()) {
      addCandidate(path.join(worldDir, 'session.lock'), stat.size, 'locks');
    }
  }

  if (!autoBootMode) {
    // 6. Old crash-reports (keep the 3 most recent for diagnostics)
    const crashReportsDir = path.join(serverDir, 'crash-reports');
    if (fs.existsSync(crashReportsDir)) {
      try {
        const reports = fs
          .readdirSync(crashReportsDir, { withFileTypes: true })
          .filter((e) => e.isFile())
          .map((e) => {
            const full = path.join(crashReportsDir, e.name);
            const st = safeStat(full);
            return st ? { name: e.name, size: st.size, mtimeMs: st.mtimeMs } : null;
          })
          .filter((r): r is { name: string; size: number; mtimeMs: number } => r !== null)
          .sort((a, b) => b.mtimeMs - a.mtimeMs);

        for (const oldReport of reports.slice(KEEP_RECENT_CRASH_REPORTS)) {
          addCandidate(path.join('crash-reports', oldReport.name), oldReport.size, 'old_crash_reports');
        }
      } catch {
        // ignore unreadable crash-reports
      }
    }

    // 7. Old rotated .log.gz archives in logs/ older than 7 days
    const logsDir = path.join(serverDir, 'logs');
    if (fs.existsSync(logsDir)) {
      try {
        for (const entry of fs.readdirSync(logsDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.log.gz')) continue;
          const full = path.join(logsDir, entry.name);
          const st = safeStat(full);
          if (st && nowMs - st.mtimeMs > SEVEN_DAYS_MS) {
            addCandidate(path.join('logs', entry.name), st.size, 'old_logs');
          }
        }
      } catch {
        // ignore unreadable logs dir
      }
    }
  }

  const totalBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0);
  return {
    fileCount: files.length,
    totalBytes,
    categories,
    files,
  };
}

/**
 * Deletes safe crash/temp garbage identified by `scanInstanceGarbage`.
 */
export function cleanInstanceGarbage(
  serverDir: string,
  options: { autoBootMode?: boolean; nowMs?: number } = {}
): CleanupRunResult {
  const scan = scanInstanceGarbage(serverDir, options);
  const removedFiles: string[] = [];
  let reclaimedBytes = 0;

  for (const item of scan.files) {
    const full = path.join(serverDir, item.relativePath);
    try {
      fs.rmSync(full, { force: true });
      removedFiles.push(item.relativePath);
      reclaimedBytes += item.sizeBytes;
    } catch {
      // skip locked/unremovable file
    }
  }

  return {
    removedCount: removedFiles.length,
    reclaimedBytes,
    removedFiles,
  };
}
