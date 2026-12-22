import { describe, expect, it } from 'vitest';
import {
  computeCpuUsageMetrics,
  computeDockerMinecraftHeapMb,
  CpuLimitCoresSchema,
  CreateInstanceInputSchema,
  formatCpuCoresValue,
  formatCpuLimitSummary,
  GameTemplateSchema,
  InstanceRuntimeStatsSchema,
  isMinecraftGameId,
  PendingRamInputSchema,
  resolveTemplateBoxArtUrl,
  ServerInstanceSchema,
  SystemSettingsSchema,
  UpdateInstanceCpuInputSchema,
} from './index.js';

describe('Shared Zod Schemas', () => {
  it('requires at least one runtime in GameTemplateSchema', () => {
    const res = GameTemplateSchema.safeParse({
      id: 'broken-game',
      name: 'Broken Game',
      shortName: 'Broken',
      description: 'Missing runtimes',
      resources: { minRamGb: 2, recommendedRamGb: 4, minDiskGb: 5 },
      ports: [{ key: 'game', label: 'Game', defaultPort: 7777, protocol: 'udp' }],
      runtimes: { preferred: 'docker' },
    });
    expect(res.success).toBe(false);
  });

  it('validates CreateInstanceInputSchema defaults cleanly', () => {
    const parsed = CreateInstanceInputSchema.parse({
      name: 'Friends Minecraft',
      gameId: 'minecraft',
    });
    expect(parsed.discordEnabled).toBe(true);
    expect(parsed.startImmediately).toBe(false);
    expect(parsed.config).toEqual({});
  });

  it('applies sensible defaults in SystemSettingsSchema', () => {
    const settings = SystemSettingsSchema.parse({});
    expect(settings.maxConcurrentServers).toBe(2);
    expect(settings.hostRamReserveGb).toBe(4);
    expect(settings.defaultIdleTimeoutMinutes).toBe(30);
    expect(settings.warningBeforeStopMinutes).toBe(10);
    expect(settings.dailyRebootTime).toBe('06:00');
    expect(settings.dailyRebootResumePolicy).toBe('resume_running');
    expect(settings.dailyRebootWarningMinutes).toEqual([15, 5, 1]);
    expect(settings.dailyRebootMaxGraceMinutes).toBe(60);
    expect(settings.dailyRebootWarningMessage).toBe('SERVER RESTART IN {minutes} MINUTE(S) at {time}.');
    expect(settings.dailyRebootDelayedMessage).toBe(
      'Players are still online - Restart delayed until {time}. Please finish up and log out.'
    );
    expect(settings.dailyRebootFinalMessage).toBe('RESTARTING IN 1 MINUTE.');
    expect(settings.dailyRebootNowMessage).toBe("RESTARTING NOW. We'll be back in a few minutes!");
    expect(settings.openBrowserOnLaunch).toBe(true);
    expect(settings.defaultRuntime).toBe('docker');
    expect(SystemSettingsSchema.parse({ openBrowserOnLaunch: false }).openBrowserOnLaunch).toBe(false);
    expect(SystemSettingsSchema.parse({ defaultRuntime: 'native' }).defaultRuntime).toBe('native');
  });

  it('deduplicates/sorts dailyRebootWarningMinutes and resets blank messages to defaults', () => {
    const settings = SystemSettingsSchema.parse({
      dailyRebootWarningMinutes: [1, 15, 5, 5, 15],
      dailyRebootWarningMessage: '   ',
      dailyRebootNowMessage: '',
    });
    expect(settings.dailyRebootWarningMinutes).toEqual([15, 5, 1]);
    expect(settings.dailyRebootWarningMessage).toBe('SERVER RESTART IN {minutes} MINUTE(S) at {time}.');
    expect(settings.dailyRebootNowMessage).toBe("RESTARTING NOW. We'll be back in a few minutes!");
  });

  it('accepts GameTemplateSchema with and without optional connectSteps', () => {
    const baseTemplate = {
      id: 'sample-game',
      name: 'Sample Game',
      shortName: 'Sample',
      description: 'Test game template',
      resources: { minRamGb: 2, recommendedRamGb: 4, minDiskGb: 5 },
      ports: [{ key: 'game', label: 'Game', defaultPort: 7777, protocol: 'udp' as const }],
      runtimes: { preferred: 'docker' as const, docker: { image: 'example/game:latest' } },
      maintenance: { broadcastCommand: 'say {message}', playerCount: 'query' as const },
    };

    const withoutSteps = GameTemplateSchema.parse(baseTemplate);
    expect(withoutSteps.connectSteps).toBeUndefined();

    const withSteps = GameTemplateSchema.parse({
      ...baseTemplate,
      connectSteps: ['  Open game  ', 'Connect to {address} (host {host}, port {port})'],
    });
    expect(withSteps.connectSteps).toEqual(['Open game', 'Connect to {address} (host {host}, port {port})']);
  });

  it('rejects invalid connectSteps entries in GameTemplateSchema', () => {
    const baseTemplate = {
      id: 'sample-game',
      name: 'Sample Game',
      shortName: 'Sample',
      description: 'Test game template',
      resources: { minRamGb: 2, recommendedRamGb: 4, minDiskGb: 5 },
      ports: [{ key: 'game', label: 'Game', defaultPort: 7777, protocol: 'udp' as const }],
      runtimes: { preferred: 'docker' as const, docker: { image: 'example/game:latest' } },
      maintenance: { broadcastCommand: 'unsupported' as const, playerCount: 'unsupported' as const },
    };

    expect(GameTemplateSchema.safeParse({ ...baseTemplate, connectSteps: ['Open game', ''] }).success).toBe(false);
    expect(GameTemplateSchema.safeParse({ ...baseTemplate, connectSteps: ['   '] }).success).toBe(false);
    expect(GameTemplateSchema.safeParse({ ...baseTemplate, connectSteps: 'Open game' }).success).toBe(false);
    expect(GameTemplateSchema.safeParse({ ...baseTemplate, connectSteps: [123] }).success).toBe(false);
  });

  it('requires mandatory maintenance block and {message} placeholder in GameTemplateSchema', () => {
    const withoutMaintenance = {
      id: 'missing-maint',
      name: 'Missing Maintenance',
      shortName: 'Missing',
      description: 'No maintenance block',
      resources: { minRamGb: 2, recommendedRamGb: 4, minDiskGb: 5 },
      ports: [{ key: 'game', label: 'Game', defaultPort: 7777, protocol: 'udp' as const }],
      runtimes: { preferred: 'docker' as const, docker: { image: 'example/game:latest' } },
    };

    expect(GameTemplateSchema.safeParse(withoutMaintenance).success).toBe(false);
    expect(
      GameTemplateSchema.safeParse({
        ...withoutMaintenance,
        maintenance: { broadcastCommand: 'say hello without placeholder', playerCount: 'query' },
      }).success
    ).toBe(false);
    expect(
      GameTemplateSchema.safeParse({
        ...withoutMaintenance,
        maintenance: { broadcastCommand: 'unsupported', playerCount: 'unsupported' },
      }).success
    ).toBe(true);
  });

  it('validates PortSpecSchema and GameTemplateSchema network metadata fields (#48)', () => {
    const baseTemplate = {
      id: 'net-meta-game',
      name: 'Net Meta Game',
      shortName: 'NetMeta',
      description: 'Test template with network metadata',
      resources: { minRamGb: 2, recommendedRamGb: 4, minDiskGb: 5 },
      networkNotes: ['  Forward 7777 TCP+UDP  ', 'Use 15777 if 7777 is busy'],
      ports: [
        {
          key: 'game',
          label: 'Game Port',
          defaultPort: 7777,
          protocol: 'both' as const,
          primary: true,
          requiredForWan: true,
          alternatePortHint: 15777,
          notes: '  Primary gameplay port  ',
        },
        {
          key: 'rcon',
          label: 'RCON Port',
          defaultPort: 27015,
          protocol: 'tcp' as const,
          internalOnly: true,
          requiredForWan: false,
          notes: 'Local only',
        },
      ],
      runtimes: { preferred: 'docker' as const, docker: { image: 'example/game:latest' } },
      maintenance: { broadcastCommand: 'unsupported' as const, playerCount: 'unsupported' as const },
    };

    const parsed = GameTemplateSchema.parse(baseTemplate);
    expect(parsed.networkNotes).toEqual(['Forward 7777 TCP+UDP', 'Use 15777 if 7777 is busy']);
    expect(parsed.ports[0].requiredForWan).toBe(true);
    expect(parsed.ports[0].alternatePortHint).toBe(15777);
    expect(parsed.ports[0].notes).toBe('Primary gameplay port');
    expect(parsed.ports[1].requiredForWan).toBe(false);

    // Reject out-of-range alternatePortHint and blank networkNotes
    expect(
      GameTemplateSchema.safeParse({
        ...baseTemplate,
        ports: [{ ...baseTemplate.ports[0], alternatePortHint: 80 }],
      }).success
    ).toBe(false);
    expect(
      GameTemplateSchema.safeParse({
        ...baseTemplate,
        networkNotes: ['   '],
      }).success
    ).toBe(false);
  });

  it('resolves online box art URLs with explicit boxArtUrl precedence and Steam CDN derivation', () => {
    expect(resolveTemplateBoxArtUrl({ steamStoreAppId: 252490 })).toBe(
      'https://cdn.cloudflare.steamstatic.com/steam/apps/252490/header.jpg'
    );
    expect(
      resolveTemplateBoxArtUrl({
        steamStoreAppId: 3041230,
        boxArtUrl: 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/3041230/abc/header.jpg',
      })
    ).toBe('https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/3041230/abc/header.jpg');
    expect(resolveTemplateBoxArtUrl({})).toBeNull();
    expect(resolveTemplateBoxArtUrl(null)).toBeNull();
  });

  it('validates CpuLimitCoresSchema and UpdateInstanceCpuInputSchema bounds', () => {
    expect(CpuLimitCoresSchema.safeParse(null).success).toBe(false);
    expect(CpuLimitCoresSchema.nullable().parse(null)).toBeNull();
    expect(CpuLimitCoresSchema.parse(0.25)).toBe(0.25);
    expect(CpuLimitCoresSchema.parse(1)).toBe(1);
    expect(CpuLimitCoresSchema.parse(2.5)).toBe(2.5);
    expect(CpuLimitCoresSchema.parse(128)).toBe(128);

    for (const invalid of [0, -1, 0.1, 129, Number.NaN]) {
      expect(CpuLimitCoresSchema.safeParse(invalid).success).toBe(false);
    }

    expect(UpdateInstanceCpuInputSchema.safeParse({}).success).toBe(false);
    expect(UpdateInstanceCpuInputSchema.safeParse({ cpuPriority: 'ultra' }).success).toBe(false);
    expect(UpdateInstanceCpuInputSchema.parse({ cpuLimitCores: 2 })).toEqual({ cpuLimitCores: 2 });
    expect(UpdateInstanceCpuInputSchema.parse({ cpuPriority: 'high' })).toEqual({ cpuPriority: 'high' });
    expect(UpdateInstanceCpuInputSchema.parse({ cpuLimitCores: null, cpuPriority: 'low' })).toEqual({
      cpuLimitCores: null,
      cpuPriority: 'low',
    });
  });

  it('provides safe host CPU defaults on SystemSettingsSchema', () => {
    const settings = SystemSettingsSchema.parse({});
    expect(settings.hostCpuReserveCores).toBe(1);
    expect(settings.defaultCpuLimitCores).toBeNull();
    expect(settings.defaultCpuPriority).toBe('normal');
    expect(settings.enforceCpuReserveGuardrail).toBe(false);
  });

  it('formats CPU limits and computes Docker capped, uncapped, and Native usage metrics', () => {
    expect(formatCpuCoresValue(2)).toBe('2');
    expect(formatCpuCoresValue(2.5)).toBe('2.5');
    expect(formatCpuCoresValue(1.25)).toBe('1.25');

    expect(formatCpuLimitSummary(null)).toBe('Unlimited');
    expect(formatCpuLimitSummary(undefined, 'normal')).toBe('Unlimited');
    expect(formatCpuLimitSummary(null, 'high')).toBe('Unlimited (High)');
    expect(formatCpuLimitSummary(1)).toBe('1 core');
    expect(formatCpuLimitSummary(2.5, 'low')).toBe('2.5 cores (Low)');

    const cappedGood = computeCpuUsageMetrics({
      cpuPercent: 120,
      cpuLimitCores: 4,
      effectiveHostCores: 8,
      runtime: 'docker',
    });
    expect(cappedGood.usedCores).toBe(1.2);
    expect(cappedGood.capCores).toBe(4);
    expect(cappedGood.barPercent).toBe(30);
    expect(cappedGood.tone).toBe('good');
    expect(cappedGood.throttled).toBe(false);
    expect(cappedGood.headline).toBe('1.2 / 4 cores');

    const cappedWarn = computeCpuUsageMetrics({
      cpuPercent: 160,
      cpuLimitCores: 2,
      effectiveHostCores: 8,
      runtime: 'docker',
    });
    expect(cappedWarn.barPercent).toBe(80);
    expect(cappedWarn.tone).toBe('warn');
    expect(cappedWarn.throttled).toBe(false);

    const cappedDanger = computeCpuUsageMetrics({
      cpuPercent: 195,
      cpuLimitCores: 2,
      effectiveHostCores: 8,
      runtime: 'docker',
    });
    expect(cappedDanger.barPercent).toBe(98);
    expect(cappedDanger.tone).toBe('danger');
    expect(cappedDanger.throttled).toBe(true);
    expect(cappedDanger.subtitle).toContain('Near/at cap');

    const uncapped = computeCpuUsageMetrics({
      cpuPercent: 300,
      cpuLimitCores: null,
      effectiveHostCores: 6,
      runtime: 'docker',
    });
    expect(uncapped.usedCores).toBe(3);
    expect(uncapped.capCores).toBeNull();
    expect(uncapped.barPercent).toBe(50);
    expect(uncapped.headline).toBe('3 cores');
    expect(uncapped.subtitle).toContain('Unlimited');

    const nativeMetrics = computeCpuUsageMetrics({
      cpuPercent: 42.3,
      cpuLimitCores: 2,
      effectiveHostCores: 8,
      runtime: 'native',
    });
    expect(nativeMetrics.usedCores).toBeNull();
    expect(nativeMetrics.capCores).toBeNull();
    expect(nativeMetrics.barPercent).toBe(42);
    expect(nativeMetrics.headline).toBe('42.3%');
  });

  it('computes dynamic Docker Minecraft JVM heap ranges and validates optional memoryCacheMb', () => {
    expect(isMinecraftGameId('minecraft')).toBe(true);
    expect(isMinecraftGameId('minecraft-curseforge')).toBe(true);
    expect(isMinecraftGameId('minecraft-custom')).toBe(true);
    expect(isMinecraftGameId('palworld')).toBe(false);

    expect(computeDockerMinecraftHeapMb(14 * 1024, 'minecraft-curseforge')).toEqual({
      initHeapMb: 2048,
      maxHeapMb: 12544,
      overheadMb: 1792,
    });
    expect(computeDockerMinecraftHeapMb(8 * 1024, 'minecraft')).toEqual({
      initHeapMb: 1024,
      maxHeapMb: 7168,
      overheadMb: 1024,
    });
    expect(computeDockerMinecraftHeapMb(4 * 1024, 'minecraft-modrinth')).toEqual({
      initHeapMb: 1024,
      maxHeapMb: 3584,
      overheadMb: 512,
    });
    expect(computeDockerMinecraftHeapMb(2 * 1024, 'minecraft-custom')).toEqual({
      initHeapMb: 1536,
      maxHeapMb: 1536,
      overheadMb: 512,
    });

    const parsedWithCache = InstanceRuntimeStatsSchema.parse({
      cpuPercent: 18.5,
      memoryMb: 3840,
      memoryCacheMb: 8900,
      playerCount: 5,
      maxPlayers: 10,
      uptimeSeconds: 1200,
    });
    expect(parsedWithCache.memoryCacheMb).toBe(8900);

    const parsedWithoutCache = InstanceRuntimeStatsSchema.parse({
      cpuPercent: 12.0,
      memoryMb: 1024,
      playerCount: 0,
      maxPlayers: 10,
      uptimeSeconds: 60,
    });
    expect(parsedWithoutCache.memoryCacheMb).toBeUndefined();
  });

  it('validates optional configFiles declarations on GameTemplateSchema', () => {
    const baseTemplate = {
      id: 'schema-config-game',
      name: 'Schema Config Game',
      shortName: 'SchemaGame',
      description: 'Template with declarative configFiles',
      resources: { minRamGb: 4, recommendedRamGb: 8, minDiskGb: 10 },
      ports: [{ key: 'game', label: 'Game', defaultPort: 9876, protocol: 'udp' as const }],
      runtimes: { preferred: 'docker' as const, docker: { image: 'example/game:latest' } },
      maintenance: { broadcastCommand: 'unsupported' as const, playerCount: 'unsupported' as const },
    };

    // Existing templates without configFiles remain valid
    const withoutConfigFiles = GameTemplateSchema.parse(baseTemplate);
    expect(withoutConfigFiles.configFiles).toBeUndefined();

    // Valid configFiles with all field types, defaults, bindings, and readOnly
    const withConfigFiles = GameTemplateSchema.parse({
      ...baseTemplate,
      configFiles: [
        {
          id: 'host-settings',
          label: 'Host Settings',
          path: 'saves/Settings/ServerHostSettings.json',
          format: 'json',
          fields: [
            { key: 'Name', label: 'Server Name', type: 'string', default: 'My Server' },
            {
              key: 'Port',
              label: 'Game Port',
              type: 'number',
              bindSystem: 'ports.game',
              min: 1024,
              max: 65535,
              step: 1,
            },
            { key: 'ListOnSteam', label: 'List on Steam', type: 'boolean', category: 'Network', default: false },
            {
              key: 'Game.Difficulty',
              label: 'Difficulty',
              type: 'select',
              category: 'Gameplay',
              default: 'Normal',
              options: [
                { label: 'Relaxed', value: 'Easy' },
                { label: 'Normal', value: 'Normal' },
                { label: 'Brutal', value: 'Hard' },
              ],
            },
            { key: 'Rcon.Password', label: 'RCON Password', type: 'secret', category: 'Security' },
            { key: 'Version', label: 'Schema Version', type: 'number', readOnly: true },
          ],
        },
        {
          id: 'engine-ini',
          label: 'Engine INI',
          path: 'Config/Engine.ini',
          format: 'unreal-ini',
          restartRequired: false,
          fields: [{ key: '[Server]MaxPlayers', label: 'Max Players', type: 'number', min: 1, max: 64 }],
        },
      ],
    });

    expect(withConfigFiles.configFiles).toHaveLength(2);
    expect(withConfigFiles.configFiles?.[0].restartRequired).toBe(true);
    expect(withConfigFiles.configFiles?.[0].fields[0].category).toBe('General');
    expect(withConfigFiles.configFiles?.[1].restartRequired).toBe(false);

    // Reject invalid format
    expect(
      GameTemplateSchema.safeParse({
        ...baseTemplate,
        configFiles: [{ id: 'bad', label: 'Bad', path: 'cfg.xml', format: 'xml', fields: [] }],
      }).success
    ).toBe(false);

    // Reject path traversal & absolute paths
    expect(
      GameTemplateSchema.safeParse({
        ...baseTemplate,
        configFiles: [{ id: 'escape', label: 'Escape', path: '../outside.json', format: 'json', fields: [] }],
      }).success
    ).toBe(false);
    expect(
      GameTemplateSchema.safeParse({
        ...baseTemplate,
        configFiles: [{ id: 'abs', label: 'Abs', path: '/etc/passwd', format: 'properties', fields: [] }],
      }).success
    ).toBe(false);

    // Reject select field without options, min > max, and duplicate configFile ids
    expect(
      GameTemplateSchema.safeParse({
        ...baseTemplate,
        configFiles: [
          {
            id: 'missing-opts',
            label: 'Missing Options',
            path: 'cfg.json',
            format: 'json',
            fields: [{ key: 'Mode', label: 'Mode', type: 'select' }],
          },
        ],
      }).success
    ).toBe(false);
    expect(
      GameTemplateSchema.safeParse({
        ...baseTemplate,
        configFiles: [
          {
            id: 'bad-range',
            label: 'Bad Range',
            path: 'cfg.json',
            format: 'json',
            fields: [{ key: 'Max', label: 'Max', type: 'number', min: 100, max: 10 }],
          },
        ],
      }).success
    ).toBe(false);
    expect(
      GameTemplateSchema.safeParse({
        ...baseTemplate,
        configFiles: [
          { id: 'dup', label: 'One', path: 'a.json', format: 'json', fields: [] },
          { id: 'dup', label: 'Two', path: 'b.json', format: 'json', fields: [] },
        ],
      }).success
    ).toBe(false);
  });

  it('validates PendingRamInputSchema and backwards-compatible pendingMemoryMb on ServerInstanceSchema', () => {
    expect(PendingRamInputSchema.parse({ memoryLimitMb: 12288 })).toEqual({ memoryLimitMb: 12288 });
    expect(PendingRamInputSchema.safeParse({ memoryLimitMb: 256 }).success).toBe(false);
    expect(PendingRamInputSchema.safeParse({ memoryLimitMb: 200000 }).success).toBe(false);
    expect(PendingRamInputSchema.safeParse({ memoryLimitMb: 4096.5 }).success).toBe(false);

    const baseInstance = {
      id: 'inst-1',
      slug: 'mc-1',
      name: 'MC 1',
      gameId: 'minecraft',
      runtime: 'docker' as const,
      status: 'running' as const,
      ports: { game: 25565 },
      config: {},
      memoryLimitMb: 8192,
      containerId: 'cid-1',
      lastError: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      lastStartedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(ServerInstanceSchema.parse(baseInstance).pendingMemoryMb).toBeUndefined();
    expect(ServerInstanceSchema.parse({ ...baseInstance, pendingMemoryMb: null }).pendingMemoryMb).toBeNull();
    expect(ServerInstanceSchema.parse({ ...baseInstance, pendingMemoryMb: 12288 }).pendingMemoryMb).toBe(12288);
  });
});
