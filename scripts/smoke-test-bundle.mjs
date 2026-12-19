#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const BUNDLE_PATH = path.join(ROOT, 'dist-exe', 'serverforge.cjs');
const HEALTH_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 250;
const SHUTDOWN_TIMEOUT_MS = 5_000;

function runStep(command, args, label) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32' && command.toLowerCase().startsWith('pnpm'),
  });
  if (result.error) {
    throw new Error(`${label} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${label} exited with code ${result.status ?? 'unknown'}`);
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to resolve ephemeral port')));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => {
    child.once('exit', () => resolve());
  });

  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }

  const finishedGracefully = await Promise.race([
    exited.then(() => true),
    sleep(SHUTDOWN_TIMEOUT_MS).then(() => false),
  ]);

  if (!finishedGracefully && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    await Promise.race([exited, sleep(2_000)]);
  }
}

async function main() {
  const skipBuild = process.argv.includes('--skip-build') || process.env.SMOKE_SKIP_BUILD === '1';

  if (!skipBuild) {
    const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    console.log('[smoke:bundle] Building workspace packages...');
    runStep(pnpmCmd, ['build'], 'pnpm build');
  }

  console.log('[smoke:bundle] Building standalone bundle via scripts/build-exe-bundle.mjs...');
  runStep(process.execPath, [path.join(ROOT, 'scripts', 'build-exe-bundle.mjs')], 'build-exe-bundle');

  if (!fs.existsSync(BUNDLE_PATH)) {
    throw new Error(`Expected built bundle at ${BUNDLE_PATH}`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'serverforge-bundle-smoke-'));
  const dataDir = path.join(tempDir, 'data');
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const healthUrl = `${baseUrl}/api/health`;

  let stdout = '';
  let stderr = '';
  let childExitInfo = null;
  let child = null;

  try {
    console.log(`[smoke:bundle] Launching ${path.relative(ROOT, BUNDLE_PATH)} on ${baseUrl} (temp dir: ${tempDir})`);
    child = spawn(process.execPath, [BUNDLE_PATH], {
      cwd: tempDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        SERVERFORGE_HOME: tempDir,
        DATA_DIR: dataDir,
        HOST: '127.0.0.1',
        PORT: String(port),
        PUBLIC_HOST: '127.0.0.1',
        RUNTIME_MODE: 'mock',
        NO_OPEN_BROWSER: '1',
        DISCORD_TOKEN: '',
        DISCORD_CLIENT_ID: '',
        DISCORD_GUILD_ID: '',
      },
    });

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('exit', (code, signal) => {
      childExitInfo = { code, signal };
    });
    child.on('error', (err) => {
      childExitInfo = { error: err.message };
    });

    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    let lastError = 'No response received';
    let healthPayload = null;

    while (Date.now() < deadline) {
      if (childExitInfo) {
        throw new Error(
          `Bundled server exited prematurely (${JSON.stringify(childExitInfo)}) before /api/health returned 200.`
        );
      }

      try {
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2_000) });
        if (res.status === 200) {
          healthPayload = await res.json();
          if (healthPayload?.status === 'ok') {
            break;
          }
          lastError = `Unexpected /api/health body: ${JSON.stringify(healthPayload)}`;
        } else {
          lastError = `HTTP ${res.status} from ${healthUrl}`;
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }

      await sleep(POLL_INTERVAL_MS);
    }

    if (!healthPayload || healthPayload.status !== 'ok') {
      throw new Error(
        `Timed out after ${HEALTH_TIMEOUT_MS}ms waiting for ${healthUrl} to return HTTP 200 (last error: ${lastError}).`
      );
    }

    const indexRes = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(2_000) });
    if (indexRes.status !== 200) {
      throw new Error(`Expected HTTP 200 from embedded web UI at ${baseUrl}/, got HTTP ${indexRes.status}`);
    }
    const indexHtml = await indexRes.text();
    if (!indexHtml.includes('ServerForge')) {
      throw new Error(`Embedded web UI response at ${baseUrl}/ did not contain expected "ServerForge" marker.`);
    }

    console.log(
      `[smoke:bundle] PASS: /api/health returned 200 (v${healthPayload.version}, runtimeMode=${healthPayload.runtimeMode}) and embedded Web UI served cleanly.`
    );
  } catch (err) {
    console.error(`[smoke:bundle] FAIL: ${err instanceof Error ? err.message : String(err)}`);
    if (stdout.trim()) {
      console.error('--- captured stdout ---\n' + stdout.trim());
    }
    if (stderr.trim()) {
      console.error('--- captured stderr ---\n' + stderr.trim());
    }
    process.exitCode = 1;
  } finally {
    await stopChild(child);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

await main();
