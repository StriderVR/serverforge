import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import archiver from 'archiver';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerInstance } from '@serverforge/shared';
import { BackupPolicySchema } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import { QueryService } from '../query/query-service.js';
import { NativeProcessRuntimeAdapter } from '../runtimes/native-runtime.js';
import {
  CustomModpackSecurityError,
  CustomModpackTooLargeError,
  CustomModpackValidationError,
  inspectModpackZip,
  resolveStagedModpackPath,
  streamZipUploadToDisk,
} from '../services/custom-modpack-service.js';

async function createZipBuffer(entries: Record<string, string | Buffer>): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 6 } });
    const chunks: Buffer[] = [];
    archive.on('data', (c: Buffer) => chunks.push(c));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    for (const [name, content] of Object.entries(entries)) {
      archive.append(content, { name });
    }
    void archive.finalize();
  });
}

async function createZipSlipBuffer(extraEntries: Record<string, string | Buffer> = {}): Promise<Buffer> {
  const placeholder = 'xx/escaped.jar';
  const target = '../escaped.jar';
  const buf = Buffer.from(await createZipBuffer({ ...extraEntries, [placeholder]: 'pwned' }));
  let idx = buf.indexOf(Buffer.from(placeholder, 'utf8'));
  while (idx !== -1) {
    buf.write(target, idx, 'utf8');
    idx = buf.indexOf(Buffer.from(placeholder, 'utf8'), idx + target.length);
  }
  return buf;
}

function makeInstance(overrides: Partial<ServerInstance> = {}): ServerInstance {
  const now = new Date().toISOString();
  return {
    id: 'inst-custom-test',
    slug: 'custom-pack-test',
    name: 'Friend Custom Pack',
    gameId: 'minecraft-custom',
    runtime: 'native',
    status: 'stopped',
    ports: { game: 25565, rcon: 25575 },
    config: {
      SERVER_TYPE: 'FABRIC',
      MC_VERSION: '1.21.1',
      LOADER_VERSION: '',
      CUSTOM_PACK_SOURCE: '',
      JAVA_IMAGE_TAG: 'latest',
      MOTD: 'Friend Custom Pack',
      MAX_PLAYERS: 8,
      RCON_PASSWORD: 'test-rcon-password',
    },
    memoryLimitMb: 6144,
    autoStart: false,
    autoRestartOnCrash: true,
    discordEnabled: true,
    containerId: null,
    externalDir: null,
    launchScript: null,
    lastError: null,
    lastCrash: null,
    backupPolicy: BackupPolicySchema.parse({}),
    createdAt: now,
    updatedAt: now,
    lastStartedAt: null,
    ...overrides,
  };
}

describe('Custom / Private Minecraft Modpack Support', () => {
  const apps: ServerForgeApp[] = [];
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const sf of apps.splice(0)) {
      await sf.close();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function bootApp(fetchImpl?: typeof fetch): Promise<{ sf: ServerForgeApp; authHeaders: Record<string, string> }> {
    const dataDir = makeTempDir('sf-custom-pack-api-');
    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      publicHost: '127.0.0.1',
      fetchImpl,
    });
    apps.push(sf);

    const setup = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'super-secure-password' },
    });
    expect(setup.statusCode).toBe(200);
    const cookie = setup.cookies.find((c) => c.name === 'sf_token');
    return { sf, authHeaders: { cookie: `sf_token=${cookie!.value}` } };
  }

  it('classifies Full Server Pack, Content Bundle (with nested wrapper + __MACOSX), and Flat Mod JARs accurately', async () => {
    const workDir = makeTempDir('sf-inspect-');

    // 1. Full Server Pack with NeoForge args file
    const serverPackBuf = await createZipBuffer({
      'MyServerPack/libraries/net/neoforged/neoforge/21.1.110/unix_args.txt': '-Dforge=true',
      'MyServerPack/mods/create-1.21.1-neoforge.jar': 'fake-jar',
      'MyServerPack/config/create-common.toml': 'enabled = true',
      'MyServerPack/run.sh': '#!/usr/bin/env bash\njava @user_jvm_args.txt',
    });
    const serverPackZip = path.join(workDir, 'server-pack.zip');
    fs.writeFileSync(serverPackZip, serverPackBuf);
    const spInspect = inspectModpackZip(serverPackZip);
    expect(spInspect.layout).toBe('server_pack');
    expect(spInspect.hasRunScript).toBe(true);
    expect(spInspect.hasConfig).toBe(true);
    expect(spInspect.modCount).toBe(1);
    expect(spInspect.detectedLoaderHint).toBe('NEOFORGE');
    expect(spInspect.detectedMcVersionHint).toBe('1.21.1');

    // 2. Content Bundle (mods/ + config/ + kubejs/) wrapped in nested folder + macOS junk
    const bundleBuf = await createZipBuffer({
      '__MACOSX/FriendPack/._mods': 'junk',
      'FriendPack-v1/mods/fabric-api-0.100.0+1.20.1.jar': 'fake-jar-1',
      'FriendPack-v1/mods/lithium-fabric-mc1.20.1.jar': 'fake-jar-2',
      'FriendPack-v1/config/lithium.properties': 'mixin.ai=true',
      'FriendPack-v1/kubejs/server_scripts/recipes.js': '// custom recipes',
    });
    const bundleZip = path.join(workDir, 'bundle.zip');
    fs.writeFileSync(bundleZip, bundleBuf);
    const bundleInspect = inspectModpackZip(bundleZip);
    expect(bundleInspect.layout).toBe('content_bundle');
    expect(bundleInspect.modCount).toBe(2);
    expect(bundleInspect.hasConfig).toBe(true);
    expect(bundleInspect.hasKubejs).toBe(true);
    expect(bundleInspect.hasRunScript).toBe(false);
    expect(bundleInspect.detectedLoaderHint).toBe('FABRIC');
    expect(bundleInspect.detectedMcVersionHint).toBe('1.20.1');

    // 3. Flat JARs ZIP (friend zipped .jar files directly without a mods/ folder)
    const flatBuf = await createZipBuffer({
      'jei-1.20.1-forge-15.2.0.jar': 'jar-1',
      'biomesoplenty-1.20.1-forge.jar': 'jar-2',
      'waystones-forge-1.20.1.jar': 'jar-3',
    });
    const flatZip = path.join(workDir, 'flat.zip');
    fs.writeFileSync(flatZip, flatBuf);
    const flatInspect = inspectModpackZip(flatZip);
    expect(flatInspect.layout).toBe('flat_jars');
    expect(flatInspect.modCount).toBe(3);
    expect(flatInspect.detectedLoaderHint).toBe('FORGE');
    expect(flatInspect.detectedMcVersionHint).toBe('1.20.1');
  });

  it('rejects Zip-Slip traversal, blocked executables (.exe/.ps1), non-ZIP magic bytes, size limit exceeded, and bad staged IDs', async () => {
    const workDir = makeTempDir('sf-sec-');

    // Zip-Slip path traversal
    const zipSlipBuf = await createZipSlipBuffer({ 'mods/ok.jar': 'ok' });
    const zipSlipPath = path.join(workDir, 'slip.zip');
    fs.writeFileSync(zipSlipPath, zipSlipBuf);
    expect(() => inspectModpackZip(zipSlipPath)).toThrow(CustomModpackSecurityError);

    // Blocked executable inside ZIP
    const exeBuf = await createZipBuffer({
      'mods/ok.jar': 'ok',
      'tools/payload.exe': 'MZ-fake-exe',
    });
    const exeZipPath = path.join(workDir, 'exe.zip');
    fs.writeFileSync(exeZipPath, exeBuf);
    expect(() => inspectModpackZip(exeZipPath)).toThrow(CustomModpackSecurityError);

    // Invalid magic bytes rejected during streaming
    const badPath = path.join(workDir, 'not-a-zip.zip');
    await expect(
      streamZipUploadToDisk(Readable.from([Buffer.from('NOT_A_ZIP_ARCHIVE')]), badPath, 1024 * 1024, 1)
    ).rejects.toThrow(CustomModpackValidationError);
    expect(fs.existsSync(badPath)).toBe(false);

    // Byte cap enforcement during streaming deletes partial file
    const oversizedPath = path.join(workDir, 'too-big.zip');
    const fakeZipPayload = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(4096, 0x41)]);
    await expect(
      streamZipUploadToDisk(Readable.from([fakeZipPayload]), oversizedPath, 1024, 100)
    ).rejects.toThrow(CustomModpackTooLargeError);
    expect(fs.existsSync(oversizedPath)).toBe(false);

    // Staged path traversal rejected
    expect(() => resolveStagedModpackPath('staged://../../etc/passwd', workDir)).toThrow(
      CustomModpackSecurityError
    );
  });

  it('prepares a Full Server Pack custom modpack natively without downloading an upstream loader', async () => {
    const dataDir = makeTempDir('sf-native-sp-data-');
    const toolsDir = path.join(dataDir, 'tools');
    const serverDir = makeTempDir('sf-native-sp-server-');
    const zipPath = path.join(dataDir, 'friend-full-pack.zip');

    const packBuf = await createZipBuffer({
      'FriendFullPack/server.jar': 'fake-server-jar',
      'FriendFullPack/mods/custom-mod.jar': 'fake-mod',
      'FriendFullPack/config/custom.toml': 'difficulty = 3',
      'FriendFullPack/user_jvm_args.txt': '-Xmx4G\n-XX:+UseG1GC\n',
    });
    fs.writeFileSync(zipPath, packBuf);

    let fetchCalled = false;
    const mockFetch = (async () => {
      fetchCalled = true;
      return new Response('unexpected', { status: 500 });
    }) as unknown as typeof fetch;

    const adapter = new NativeProcessRuntimeAdapter(
      toolsDir,
      new QueryService(),
      undefined,
      () => ({}),
      mockFetch,
      undefined,
      dataDir
    );

    const inst = makeInstance({
      config: {
        SERVER_TYPE: 'AUTO_DETECT',
        MC_VERSION: '1.20.1',
        CUSTOM_PACK_SOURCE: zipPath,
        JAVA_IMAGE_TAG: 'java17',
        MOTD: 'Full Pack Native Test',
        MAX_PLAYERS: 12,
        RCON_PASSWORD: 'rcon-secret',
      },
      memoryLimitMb: 6144,
    });

    const logs: string[] = [];
    const plan = await adapter.prepareCustomModpack(
      inst,
      serverDir,
      (line) => logs.push(line),
      () => {},
      { javaBin: '/opt/jre-17/bin/java', javaHome: '/opt/jre-17', major: 17, source: 'managed' }
    );

    expect(fetchCalled).toBe(false);
    expect(fs.existsSync(path.join(serverDir, 'mods', 'custom-mod.jar'))).toBe(true);
    expect(fs.existsSync(path.join(serverDir, 'config', 'custom.toml'))).toBe(true);
    expect(fs.readFileSync(path.join(serverDir, 'eula.txt'), 'utf8')).toContain('eula=true');
    expect(fs.readFileSync(path.join(serverDir, 'server.properties'), 'utf8')).toContain('motd=Full Pack Native Test');
    expect(fs.readFileSync(path.join(serverDir, 'user_jvm_args.txt'), 'utf8')).toContain('-Xmx6144M');
    expect(plan.exe).toBe('/opt/jre-17/bin/java');
    expect(plan.args).toEqual(['-Xms2048M', '-Xmx6144M', '-jar', 'server.jar', 'nogui']);
  });

  it('auto-installs Fabric loader for a Content Bundle or Flat Mod JARs ZIP in prepareCustomModpack', async () => {
    const dataDir = makeTempDir('sf-native-flat-data-');
    const toolsDir = path.join(dataDir, 'tools');
    const serverDir = makeTempDir('sf-native-flat-server-');
    const zipPath = path.join(dataDir, 'friend-flat-mods.zip');

    // Flat JARs at root (no mods/ folder, no server.jar)
    const flatBuf = await createZipBuffer({
      'fabric-api-0.104.0+1.21.1.jar': 'fake-fabric-api',
      'sodium-fabric-1.21.1.jar': 'fake-sodium',
    });
    fs.writeFileSync(zipPath, flatBuf);

    const mockFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u === 'https://meta.fabricmc.net/v2/versions/game') {
        return new Response(JSON.stringify([{ version: '1.21.1', stable: true }]), { status: 200 });
      }
      if (u === 'https://meta.fabricmc.net/v2/versions/loader') {
        return new Response(JSON.stringify([{ version: '0.16.9', stable: true }]), { status: 200 });
      }
      if (u === 'https://meta.fabricmc.net/v2/versions/installer') {
        return new Response(JSON.stringify([{ version: '1.0.1', stable: true }]), { status: 200 });
      }
      if (u.includes('/versions/loader/1.21.1/0.16.9/1.0.1/server/jar')) {
        return new Response(new Uint8Array(Buffer.from('PK\x03\x04fake-fabric-server-jar')), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const adapter = new NativeProcessRuntimeAdapter(
      toolsDir,
      new QueryService(),
      undefined,
      () => ({}),
      mockFetch,
      undefined,
      dataDir
    );

    const inst = makeInstance({
      config: {
        SERVER_TYPE: 'FABRIC',
        MC_VERSION: '1.21.1',
        CUSTOM_PACK_SOURCE: zipPath,
        JAVA_IMAGE_TAG: 'latest',
        MOTD: 'Flat Fabric Pack',
        MAX_PLAYERS: 8,
        RCON_PASSWORD: 'rcon-secret',
      },
      memoryLimitMb: 4096,
    });

    const plan = await adapter.prepareCustomModpack(
      inst,
      serverDir,
      () => {},
      () => {},
      { javaBin: '/opt/jre-21/bin/java', javaHome: '/opt/jre-21', major: 21, source: 'managed' }
    );

    // Flat JARs were automatically organized into mods/
    expect(fs.existsSync(path.join(serverDir, 'mods', 'fabric-api-0.104.0+1.21.1.jar'))).toBe(true);
    expect(fs.existsSync(path.join(serverDir, 'mods', 'sodium-fabric-1.21.1.jar'))).toBe(true);
    expect(fs.existsSync(path.join(serverDir, 'server.jar'))).toBe(true);
    expect(plan.exe).toBe('/opt/jre-21/bin/java');
    expect(plan.args).toEqual(['-Xms2048M', '-Xmx4096M', '-jar', 'server.jar', 'nogui']);

    // AUTO_DETECT without a bundled launcher produces an actionable error
    const emptyServerDir = makeTempDir('sf-native-autodetect-');
    const autoInst = makeInstance({
      config: {
        SERVER_TYPE: 'AUTO_DETECT',
        MC_VERSION: '1.21.1',
        CUSTOM_PACK_SOURCE: '',
        JAVA_IMAGE_TAG: 'latest',
        RCON_PASSWORD: 'rcon',
      },
    });
    await expect(
      adapter.prepareCustomModpack(
        autoInst,
        emptyServerDir,
        () => {},
        () => {},
        { javaBin: '/opt/jre-21/bin/java', javaHome: '/opt/jre-21', major: 21, source: 'managed' }
      )
    ).rejects.toThrow(/Set Modloader/i);
  });

  it('supports end-to-end streaming staging, configurable maxModpackUploadMb, deploy materialization, and safe replace/merge updates via HTTP API', async () => {
    const { sf, authHeaders } = await bootApp();

    // 1. Default maxModpackUploadMb is 2048 MB and can be updated via PUT /api/settings
    const getSettingsRes = await sf.app.inject({
      method: 'GET',
      url: '/api/settings',
      headers: authHeaders,
    });
    expect(getSettingsRes.statusCode).toBe(200);
    expect(getSettingsRes.json().maxModpackUploadMb).toBe(2048);

    const updateSettingsRes = await sf.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: authHeaders,
      payload: { maxModpackUploadMb: 4096 },
    });
    expect(updateSettingsRes.statusCode).toBe(200);
    expect(updateSettingsRes.json().maxModpackUploadMb).toBe(4096);

    const invalidLimitRes = await sf.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: authHeaders,
      payload: { maxModpackUploadMb: 50 },
    });
    expect(invalidLimitRes.statusCode).toBe(400);

    // 2. Stage a custom modpack ZIP via POST /api/uploads/modpack
    const packV1 = await createZipBuffer({
      'FriendPack-v1/mods/mod-alpha-1.20.1-forge.jar': 'alpha-v1',
      'FriendPack-v1/mods/mod-old-1.20.1-forge.jar': 'old-v1',
      'FriendPack-v1/config/alpha.toml': 'version = 1',
      'FriendPack-v1/kubejs/startup.js': 'console.log("v1")',
    });

    const stageRes = await sf.app.inject({
      method: 'POST',
      url: '/api/uploads/modpack?filename=FriendPack-v1.zip',
      headers: {
        ...authHeaders,
        'content-type': 'application/octet-stream',
      },
      payload: packV1,
    });
    expect(stageRes.statusCode).toBe(201);
    const staged = stageRes.json();
    expect(staged.layout).toBe('content_bundle');
    expect(staged.modCount).toBe(2);
    expect(staged.hasConfig).toBe(true);
    expect(staged.hasKubejs).toBe(true);
    expect(staged.detectedLoaderHint).toBe('FORGE');
    expect(staged.detectedMcVersionHint).toBe('1.20.1');
    expect(staged.stagedSource).toBe(`staged://${staged.uploadId}`);

    // Test staging + deleting an abandoned upload
    const tempStageRes = await sf.app.inject({
      method: 'POST',
      url: '/api/uploads/modpack?filename=temp.zip',
      headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
      payload: packV1,
    });
    expect(tempStageRes.statusCode).toBe(201);
    const tempUploadId = tempStageRes.json().uploadId as string;
    const delStageRes = await sf.app.inject({
      method: 'DELETE',
      url: `/api/uploads/modpack/${tempUploadId}`,
      headers: authHeaders,
    });
    expect(delStageRes.statusCode).toBe(200);
    expect(delStageRes.json().removed).toBe(true);

    // 3. Reject dangerous Zip-Slip uploads with 403
    const evilZip = await createZipSlipBuffer();
    const evilRes = await sf.app.inject({
      method: 'POST',
      url: '/api/uploads/modpack?filename=evil.zip',
      headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
      payload: evilZip,
    });
    expect(evilRes.statusCode).toBe(403);

    // 4. Reject declared Content-Length exceeding configured limit with 413
    await sf.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: authHeaders,
      payload: { maxModpackUploadMb: 100 },
    });
    const tooBigRes = await sf.app.inject({
      method: 'POST',
      url: '/api/uploads/modpack?filename=huge.zip',
      headers: {
        ...authHeaders,
        'content-type': 'application/octet-stream',
        'content-length': String(150 * 1024 * 1024),
      },
      payload: packV1,
    });
    expect(tooBigRes.statusCode).toBe(413);
    expect(tooBigRes.json().error).toMatch(/Settings/i);

    // Restore 2048 MB limit
    await sf.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: authHeaders,
      payload: { maxModpackUploadMb: 2048 },
    });

    // 5. Deploy minecraft-custom instance with stagedSource -> materialized immediately on disk
    const createRes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: {
        name: 'Friend Private Pack',
        gameId: 'minecraft-custom',
        runtime: 'native',
        memoryLimitMb: 8192,
        config: {
          SERVER_TYPE: 'FORGE',
          MC_VERSION: '1.20.1',
          CUSTOM_PACK_SOURCE: staged.stagedSource,
        },
        startImmediately: false,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const instance = createRes.json();
    const serverDir = sf.orchestrator.getServerContentDir(instance);

    expect(fs.existsSync(path.join(serverDir, 'mods', 'mod-alpha-1.20.1-forge.jar'))).toBe(true);
    expect(fs.existsSync(path.join(serverDir, 'mods', 'mod-old-1.20.1-forge.jar'))).toBe(true);
    expect(fs.readFileSync(path.join(serverDir, 'config', 'alpha.toml'), 'utf8')).toBe('version = 1');

    // Check GET /api/instances/:id/custom-modpack returns installed metadata + configured max limit
    const infoRes = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${instance.id}/custom-modpack`,
      headers: authHeaders,
    });
    expect(infoRes.statusCode).toBe(200);
    expect(infoRes.json().maxModpackUploadMb).toBe(2048);
    expect(infoRes.json().installed).toMatchObject({
      filename: 'FriendPack-v1.zip',
      layout: 'content_bundle',
      modCount: 2,
      mode: 'replace',
    });

    // 6. Seed user world (including custom level-name), server.properties, whitelist, ops, and user_jvm_args
    fs.writeFileSync(path.join(serverDir, 'server.properties'), 'level-name=my_friend_world\nmotd=Keep Me\n', 'utf8');
    fs.mkdirSync(path.join(serverDir, 'my_friend_world'), { recursive: true });
    fs.writeFileSync(path.join(serverDir, 'my_friend_world', 'level.dat'), 'precious-world-data', 'utf8');
    fs.writeFileSync(path.join(serverDir, 'whitelist.json'), '[{"name":"Alice"}]', 'utf8');
    fs.writeFileSync(path.join(serverDir, 'ops.json'), '[{"name":"Admin"}]', 'utf8');
    fs.writeFileSync(path.join(serverDir, 'user_jvm_args.txt'), '-Xmx8192M\n', 'utf8');

    // 7. Apply updated pack v2 in REPLACE mode (even if v2 ZIP tries to ship its own server.properties or world)
    const packV2 = await createZipBuffer({
      'FriendPack-v2/mods/mod-alpha-1.20.1-forge.jar': 'alpha-v2',
      'FriendPack-v2/mods/mod-new-1.20.1-forge.jar': 'new-v2',
      'FriendPack-v2/config/alpha.toml': 'version = 2',
      'FriendPack-v2/server.properties': 'level-name=OVERWRITTEN\nmotd=BAD\n',
      'FriendPack-v2/my_friend_world/level.dat': 'WIPED',
      'FriendPack-v2/whitelist.json': '[]',
    });

    const replaceRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${instance.id}/custom-modpack/apply?filename=FriendPack-v2.zip&mode=replace`,
      headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
      payload: packV2,
    });
    expect(replaceRes.statusCode).toBe(200);
    const replaceData = replaceRes.json();
    expect(replaceData.applied).toBe(true);
    expect(replaceData.mode).toBe('replace');
    expect(replaceData.modCount).toBe(2);
    expect(replaceData.preservedEntries).toEqual(
      expect.arrayContaining(['server.properties', 'my_friend_world', 'whitelist.json'])
    );

    // Old mod removed, new mod present, config updated, user world & settings untouched!
    expect(fs.existsSync(path.join(serverDir, 'mods', 'mod-old-1.20.1-forge.jar'))).toBe(false);
    expect(fs.readFileSync(path.join(serverDir, 'mods', 'mod-alpha-1.20.1-forge.jar'), 'utf8')).toBe('alpha-v2');
    expect(fs.existsSync(path.join(serverDir, 'mods', 'mod-new-1.20.1-forge.jar'))).toBe(true);
    expect(fs.readFileSync(path.join(serverDir, 'config', 'alpha.toml'), 'utf8')).toBe('version = 2');
    expect(fs.readFileSync(path.join(serverDir, 'my_friend_world', 'level.dat'), 'utf8')).toBe('precious-world-data');
    expect(fs.readFileSync(path.join(serverDir, 'server.properties'), 'utf8')).toContain('motd=Keep Me');
    expect(fs.readFileSync(path.join(serverDir, 'whitelist.json'), 'utf8')).toBe('[{"name":"Alice"}]');
    expect(fs.readFileSync(path.join(serverDir, 'ops.json'), 'utf8')).toBe('[{"name":"Admin"}]');

    // 8. Apply an extra patch ZIP in MERGE mode -> keeps existing mods and adds extra mod
    const patchZip = await createZipBuffer({
      'extra-helper-1.20.1-forge.jar': 'helper-jar',
    });
    const mergeRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${instance.id}/custom-modpack/apply?filename=extra-patch.zip&mode=merge`,
      headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
      payload: patchZip,
    });
    expect(mergeRes.statusCode).toBe(200);
    expect(mergeRes.json().layout).toBe('flat_jars');
    expect(mergeRes.json().mode).toBe('merge');
    expect(mergeRes.json().modCount).toBe(3);
    expect(fs.existsSync(path.join(serverDir, 'mods', 'mod-alpha-1.20.1-forge.jar'))).toBe(true);
    expect(fs.existsSync(path.join(serverDir, 'mods', 'mod-new-1.20.1-forge.jar'))).toBe(true);
    expect(fs.existsSync(path.join(serverDir, 'mods', 'extra-helper-1.20.1-forge.jar'))).toBe(true);

    // 9. Refuses to apply custom modpack ZIP while server is running (HTTP 409)
    sf.db.updateInstance(instance.id, { status: 'running' });
    const runningRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${instance.id}/custom-modpack/apply?filename=FriendPack-v2.zip&mode=replace`,
      headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
      payload: packV2,
    });
    expect(runningRes.statusCode).toBe(409);
  });
});
