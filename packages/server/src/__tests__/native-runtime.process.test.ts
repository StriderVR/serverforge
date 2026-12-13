import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GameTemplateSchema, type GameTemplate, type ServerInstance } from '@serverforge/shared';
import { QueryService } from '../query/query-service.js';
import { NativeProcessRuntimeAdapter } from '../runtimes/native-runtime.js';

function makeNativeStubTemplate(argsTemplate: string, gracefulStopTimeoutSeconds = 5): GameTemplate {
  return GameTemplateSchema.parse({
    id: 'native-stub-game',
    name: 'Native Stub Game',
    shortName: 'Stub',
    category: 'sandbox',
    description: 'Cross-platform Node child-process stub for NativeProcessRuntimeAdapter lifecycle tests',
    icon: 'terminal',
    defaultRuntime: 'native',
    resources: { minRamGb: 1, recommendedRamGb: 2, minDiskGb: 1 },
    ports: [{ key: 'game', label: 'Game', defaultPort: 29998, protocol: 'tcp', primary: true }],
    runtimes: {
      preferred: 'native',
      native: {
        installer: 'custom',
        executableWindows: process.execPath,
        executableLinux: process.execPath,
        argsTemplate,
        envTemplate: {
          STUB_GREETING: '{{GREETING}}',
        },
        saveSubdir: 'data',
      },
    },
    query: { protocol: 'none' },
    lifecycle: {
      bootGraceSeconds: 15,
      gracefulStopTimeoutSeconds,
      saveMethod: 'stdin',
      stopCommand: 'stop',
    },
    maintenance: {
      broadcastCommand: 'unsupported',
      playerCount: 'unsupported',
    },
    configFields: [],
  });
}

function makeInstance(id: string): ServerInstance {
  const now = new Date().toISOString();
  return {
    id,
    slug: id,
    name: `Stub ${id}`,
    gameId: 'native-stub-game',
    runtime: 'native',
    status: 'stopped',
    ports: {},
    config: { GREETING: 'HELLO_NATIVE' },
    memoryLimitMb: 512,
    autoStart: false,
    autoRestartOnCrash: false,
    discordEnabled: false,
    containerId: null,
    externalDir: null,
    launchScript: null,
    lastError: null,
    lastCrash: null,
    backupPolicy: {
      enabled: false,
      scheduleMode: 'daily',
      intervalHours: 6,
      dailyTime: '03:00',
      onlyWhenRunning: true,
      maxCount: 10,
      maxTotalGb: 0,
      lastAutoBackupAt: null,
    },
    createdAt: now,
    updatedAt: now,
    lastStartedAt: null,
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 8_000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('NativeProcessRuntimeAdapter Real Child Process Lifecycle', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('spawns real child process, streams stdout & stderr, delivers stdin commands, and stops gracefully', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-native-proc-'));
    const serverDir = path.join(tmpDir, 'server');
    fs.mkdirSync(serverDir, { recursive: true });

    const stubPath = path.join(serverDir, 'stub-server.mjs');
    fs.writeFileSync(
      stubPath,
      [
        `import readline from 'node:readline';`,
        `console.log('BOOT_OK:' + process.env.STUB_GREETING);`,
        `console.error('STDERR_NOTICE:ready');`,
        `const rl = readline.createInterface({ input: process.stdin });`,
        `rl.on('line', (line) => {`,
        `  const cmd = line.trim();`,
        `  if (cmd === 'stop') {`,
        `    console.log('SAVED_AND_STOPPING');`,
        `    process.exit(0);`,
        `  }`,
        `  console.log('CMD_ACK:' + cmd);`,
        `});`,
        `process.on('SIGTERM', () => {`,
        `  console.log('SIGTERM_RECEIVED');`,
        `  process.exit(0);`,
        `});`,
      ].join('\n'),
      'utf8'
    );

    const adapter = new NativeProcessRuntimeAdapter(path.join(tmpDir, 'tools'), new QueryService());
    const instance = makeInstance('native-graceful');
    const template = makeNativeStubTemplate('stub-server.mjs', 5);

    cleanups.push(async () => {
      await adapter.remove(instance).catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const logs: string[] = [];
    let exitCode: number | null | undefined;

    const res = await adapter.start(
      instance,
      template,
      tmpDir,
      (line) => logs.push(line),
      (code) => {
        exitCode = code;
      }
    );

    expect(Number(res.externalId)).toBeGreaterThan(0);
    await waitFor(() => logs.some((l) => l.includes('BOOT_OK:HELLO_NATIVE')));
    await waitFor(() => logs.some((l) => l.includes('STDERR_NOTICE:ready')));
    expect(await adapter.isRunning(instance)).toBe(true);

    // Send command over stdin
    const reply = await adapter.sendCommand(instance, template, 'say hello world');
    expect(reply).toContain('stdin');
    await waitFor(() => logs.some((l) => l.includes('CMD_ACK:say hello world')));

    // Stats report non-negative uptime while running
    const stats = await adapter.getStats(instance, template);
    expect(stats).not.toBeNull();
    expect(stats!.uptimeSeconds).toBeGreaterThanOrEqual(0);

    // Graceful stop sends 'stop' via stdin and exits cleanly
    await adapter.stop(instance, template, (line) => logs.push(line));
    await waitFor(() => exitCode !== undefined);
    expect(exitCode).toBe(0);
    expect(await adapter.isRunning(instance)).toBe(false);
  });

  it('detects unexpected non-zero crash exit and cleans up tracked process', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-native-crash-'));
    const serverDir = path.join(tmpDir, 'server');
    fs.mkdirSync(serverDir, { recursive: true });

    fs.writeFileSync(
      path.join(serverDir, 'crash-server.mjs'),
      `console.error('FATAL: simulated crash'); setTimeout(() => process.exit(42), 80);`,
      'utf8'
    );

    const adapter = new NativeProcessRuntimeAdapter(path.join(tmpDir, 'tools'), new QueryService());
    const instance = makeInstance('native-crash');
    const template = makeNativeStubTemplate('crash-server.mjs', 5);

    cleanups.push(async () => {
      await adapter.remove(instance).catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const logs: string[] = [];
    let exitCode: number | null | undefined;

    await adapter.start(
      instance,
      template,
      tmpDir,
      (line) => logs.push(line),
      (code) => {
        exitCode = code;
      }
    );

    await waitFor(() => exitCode !== undefined, 5_000);
    expect(exitCode).toBe(42);
    expect(logs.some((l) => l.includes('FATAL: simulated crash'))).toBe(true);
    expect(await adapter.isRunning(instance)).toBe(false);
  });

  it('force-kills stubborn process when graceful stop times out', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-native-stubborn-'));
    const serverDir = path.join(tmpDir, 'server');
    fs.mkdirSync(serverDir, { recursive: true });

    fs.writeFileSync(
      path.join(serverDir, 'stubborn-server.mjs'),
      [
        `process.on('SIGTERM', () => console.log('IGNORING_SIGTERM'));`,
        `console.log('STUBBORN_READY');`,
        `setInterval(() => {}, 1000);`,
      ].join('\n'),
      'utf8'
    );

    const adapter = new NativeProcessRuntimeAdapter(path.join(tmpDir, 'tools'), new QueryService());
    const instance = makeInstance('native-stubborn');
    // Bypass schema min(5) only in-memory or use 5s — 5s is fast and schema-valid
    const template = makeNativeStubTemplate('stubborn-server.mjs', 5);
    template.lifecycle.saveMethod = 'none';

    cleanups.push(async () => {
      await adapter.remove(instance).catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const logs: string[] = [];
    let exitSeen = false;

    await adapter.start(
      instance,
      template,
      tmpDir,
      (line) => logs.push(line),
      () => {
        exitSeen = true;
      }
    );

    await waitFor(() => logs.some((l) => l.includes('STUBBORN_READY')));
    await adapter.stop(instance, template, (line) => logs.push(line));
    await waitFor(() => exitSeen, 5_000);
    expect(logs.some((l) => l.includes('Graceful shutdown timed out; terminating process tree'))).toBe(true);
    expect(await adapter.isRunning(instance)).toBe(false);
  }, 15_000);

  it.runIf(process.platform !== 'win32')(
    'kills shell-wrapper grandchild processes cleanly on stop without leaving orphans',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-native-pgid-'));
      const serverDir = path.join(tmpDir, 'server');
      fs.mkdirSync(serverDir, { recursive: true });

      const grandchildPidFile = path.join(serverDir, 'grandchild.pid');
      const grandchildScript = path.join(serverDir, 'grandchild.mjs');
      fs.writeFileSync(
        grandchildScript,
        [
          `import fs from 'node:fs';`,
          `fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid), 'utf8');`,
          `console.log('GRANDCHILD_READY');`,
          `setInterval(() => {}, 1000);`,
        ].join('\n'),
        'utf8'
      );

      const wrapperScript = path.join(serverDir, 'wrapper.sh');
      fs.writeFileSync(
        wrapperScript,
        [
          '#!/bin/sh',
          `node ${JSON.stringify(grandchildScript)} &`,
          'wait',
        ].join('\n'),
        { encoding: 'utf8', mode: 0o755 }
      );

      const adapter = new NativeProcessRuntimeAdapter(path.join(tmpDir, 'tools'), new QueryService());
      const instance = makeInstance('native-wrapper-pgid');
      const template = makeNativeStubTemplate('wrapper.sh', 5);
      template.runtimes.native!.executableLinux = '/bin/sh';
      template.runtimes.native!.argsTemplate = wrapperScript;
      template.lifecycle.saveMethod = 'none';

      cleanups.push(async () => {
        if (fs.existsSync(grandchildPidFile)) {
          const gpid = Number.parseInt(fs.readFileSync(grandchildPidFile, 'utf8').trim(), 10);
          if (Number.isFinite(gpid) && gpid > 0) {
            try {
              process.kill(gpid, 'SIGKILL');
            } catch {
              // already gone
            }
          }
        }
        await adapter.remove(instance).catch(() => {});
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });

      const logs: string[] = [];
      await adapter.start(instance, template, tmpDir, (l) => logs.push(l), () => {});
      await waitFor(() => logs.some((l) => l.includes('GRANDCHILD_READY')) && fs.existsSync(grandchildPidFile), 8_000);
      const grandchildPid = Number.parseInt(fs.readFileSync(grandchildPidFile, 'utf8').trim(), 10);
      expect(grandchildPid).toBeGreaterThan(0);

      await adapter.stop(instance, template, (l) => logs.push(l));

      const isAlive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      await waitFor(() => !isAlive(grandchildPid), 5_000);
      expect(isAlive(grandchildPid)).toBe(false);
    },
    15_000
  );
});
