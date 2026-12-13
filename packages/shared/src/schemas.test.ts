import { describe, expect, it } from 'vitest';
import {
  CreateInstanceInputSchema,
  GameTemplateSchema,
  resolveTemplateBoxArtUrl,
  SystemSettingsSchema,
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
    expect(withSteps.connectSteps).toEqual([
      'Open game',
      'Connect to {address} (host {host}, port {port})',
    ]);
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
});
