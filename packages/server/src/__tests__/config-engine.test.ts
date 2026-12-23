import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SECRET_MASK_SENTINEL,
  type ConfigFileField,
  type ConfigFileSpec,
  type ServerInstance,
} from '@serverforge/shared';
import type { CatalogService } from '../catalog/catalog-service.js';
import {
  ConfigEngineService,
  ConfigValidationError,
  IniConfigAdapter,
  JsonConfigAdapter,
  PropertiesConfigAdapter,
  TomlConfigAdapter,
  UnrealIniConfigAdapter,
  YamlConfigAdapter,
} from '../services/config-engine/index.js';
import { FileSecurityError } from '../services/file-service.js';

function makeMockInstance(overrides: Partial<ServerInstance> = {}): ServerInstance {
  return {
    id: 'inst-1',
    name: 'Test Server',
    gameId: 'test-game',
    runtime: 'native',
    status: 'stopped',
    ports: { game: 9876, query: 9877, rcon: 25575 },
    config: { SERVER_NAME: 'Test Server' },
    memoryLimitMb: 4096,
    cpuLimitCores: null,
    cpuPriority: 'normal',
    autoStart: false,
    discordEnabled: true,
    idleTimeoutMinutes: 30,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as ServerInstance;
}

describe('ConfigEngine Format Adapters', () => {
  it('JsonConfigAdapter reads and patches nested dot-paths while preserving unknown keys and indentation', () => {
    const adapter = new JsonConfigAdapter();
    const fields: ConfigFileField[] = [
      { key: 'Name', label: 'Name', category: 'General', type: 'string' },
      { key: 'Rcon.Port', label: 'RCON Port', category: 'RCON', type: 'number' },
      { key: 'Rcon.Enabled', label: 'RCON Enabled', category: 'RCON', type: 'boolean' },
      { key: 'Game.Difficulty', label: 'Difficulty', category: 'Gameplay', type: 'string' },
    ];

    const raw = JSON.stringify(
      {
        Name: 'Old Server',
        UnknownCustomFlag: 'keep-me',
        Rcon: {
          Enabled: false,
          Port: 25575,
          ExtraKey: 42,
        },
      },
      null,
      4
    );

    const parsed = adapter.parse(raw, fields);
    expect(parsed.Name).toBe('Old Server');
    expect(parsed['Rcon.Port']).toBe(25575);
    expect(parsed['Rcon.Enabled']).toBe(false);
    expect(parsed['Game.Difficulty']).toBeNull();

    const patched = adapter.patch(
      raw,
      {
        Name: 'New Server',
        'Rcon.Enabled': true,
        'Game.Difficulty': 'Brutal',
      },
      fields
    );

    // Preserves 4-space indentation
    expect(patched).toContain('\n    "Name": "New Server"');
    const obj = JSON.parse(patched);
    expect(obj.UnknownCustomFlag).toBe('keep-me');
    expect(obj.Rcon.ExtraKey).toBe(42);
    expect(obj.Rcon.Port).toBe(25575);
    expect(obj.Rcon.Enabled).toBe(true);
    expect(obj.Game.Difficulty).toBe('Brutal');
  });

  it('PropertiesConfigAdapter patches line-by-line while preserving comments, blank lines, and ordering', () => {
    const adapter = new PropertiesConfigAdapter();
    const fields: ConfigFileField[] = [
      { key: 'motd', label: 'MOTD', category: 'General', type: 'string' },
      { key: 'max-players', label: 'Max Players', category: 'General', type: 'number' },
      { key: 'pvp', label: 'PvP', category: 'Gameplay', type: 'boolean' },
      { key: 'new-key', label: 'New Key', category: 'General', type: 'string' },
    ];

    const raw = [
      '# Minecraft server properties',
      '! Keep this bang comment too',
      'motd=Original MOTD',
      '',
      '# Gameplay section',
      'pvp=true',
      'unknown-mod-setting=custom-value',
      'max-players=10',
      '',
    ].join('\n');

    const parsed = adapter.parse(raw, fields);
    expect(parsed.motd).toBe('Original MOTD');
    expect(parsed['max-players']).toBe(10);
    expect(parsed.pvp).toBe(true);

    const patched = adapter.patch(raw, { motd: 'Updated MOTD', pvp: false, 'new-key': 'added' }, fields);

    const lines = patched.trimEnd().split('\n');
    expect(lines[0]).toBe('# Minecraft server properties');
    expect(lines[1]).toBe('! Keep this bang comment too');
    expect(lines[2]).toBe('motd=Updated MOTD');
    expect(lines[3]).toBe('');
    expect(lines[4]).toBe('# Gameplay section');
    expect(lines[5]).toBe('pvp=false');
    expect(lines[6]).toBe('unknown-mod-setting=custom-value');
    expect(lines[7]).toBe('max-players=10');
    expect(lines[8]).toBe('new-key=added');
  });

  it('IniConfigAdapter patches [Section]Key while preserving comments, whitespace, and unrelated sections', () => {
    const adapter = new IniConfigAdapter();
    const fields: ConfigFileField[] = [
      { key: '[Server]MaxPlayers', label: 'Max Players', category: 'Server', type: 'number' },
      { key: '[Server]AllowPvP', label: 'PvP', category: 'Server', type: 'boolean' },
      { key: '[NewSection]Rate', label: 'Rate', category: 'Rates', type: 'number' },
    ];

    const raw = [
      '; Top-level header comment',
      '[Server]',
      '# Keep this inline section comment',
      '  MaxPlayers = 16',
      'KeepMe = untouched',
      '',
      '[ThirdPartyMod]',
      'ModEnabled=true',
      '',
    ].join('\n');

    const parsed = adapter.parse(raw, fields);
    expect(parsed['[Server]MaxPlayers']).toBe(16);

    const patched = adapter.patch(
      raw,
      {
        '[Server]MaxPlayers': 32,
        '[Server]AllowPvP': true,
        '[NewSection]Rate': 2.5,
      },
      fields
    );

    expect(patched).toContain('; Top-level header comment');
    expect(patched).toContain('# Keep this inline section comment');
    expect(patched).toContain('  MaxPlayers = 32');
    expect(patched).toContain('KeepMe = untouched');
    expect(patched).toContain('AllowPvP=true');
    expect(patched).toContain('[ThirdPartyMod]\nModEnabled=true');
    expect(patched).toContain('[NewSection]\nRate=2.5');
  });

  it('UnrealIniConfigAdapter wraps unreal-ini.ts and formats Unreal booleans/floats while preserving comments', () => {
    const adapter = new UnrealIniConfigAdapter();
    const fields: ConfigFileField[] = [
      { key: '[ServerSettings]XPMultiplier', label: 'XP', category: 'Rates', type: 'number', step: 0.1 },
      { key: '[ServerSettings]AllowThirdPerson', label: '3rd Person', category: 'Gameplay', type: 'boolean' },
    ];

    const raw = [
      '; Unreal Engine config',
      '[ServerSettings]',
      'XPMultiplier=1.000000',
      'AllowThirdPerson=False',
      '',
      '[/Script/Mod.CustomMod]',
      'ModFlag=True',
      '',
    ].join('\n');

    const parsed = adapter.parse(raw, fields);
    expect(parsed['[ServerSettings]XPMultiplier']).toBe(1);
    expect(parsed['[ServerSettings]AllowThirdPerson']).toBe(false);

    const patched = adapter.patch(
      raw,
      {
        '[ServerSettings]XPMultiplier': 2,
        '[ServerSettings]AllowThirdPerson': true,
      },
      fields
    );

    expect(patched).toContain('; Unreal Engine config');
    expect(patched).toContain('XPMultiplier=2.000000');
    expect(patched).toContain('AllowThirdPerson=True');
    expect(patched).toContain('[/Script/Mod.CustomMod]\nModFlag=True');
  });

  it('TomlConfigAdapter parses and patches dot-paths using smol-toml while preserving unknown tables', () => {
    const adapter = new TomlConfigAdapter();
    const fields: ConfigFileField[] = [
      { key: 'server.name', label: 'Name', category: 'General', type: 'string' },
      { key: 'server.max_players', label: 'Max Players', category: 'General', type: 'number' },
      { key: 'gameplay.hardcore', label: 'Hardcore', category: 'Gameplay', type: 'boolean' },
    ];

    const raw = [
      '[server]',
      'name = "Old TOML Server"',
      'max_players = 8',
      '',
      '[custom_mod]',
      'enabled = true',
      '',
    ].join('\n');

    const parsed = adapter.parse(raw, fields);
    expect(parsed['server.name']).toBe('Old TOML Server');
    expect(parsed['server.max_players']).toBe(8);

    const patched = adapter.patch(
      raw,
      {
        'server.name': 'New TOML Server',
        'gameplay.hardcore': true,
      },
      fields
    );

    const reparsed = adapter.parse(patched, fields);
    expect(reparsed['server.name']).toBe('New TOML Server');
    expect(reparsed['server.max_players']).toBe(8);
    expect(reparsed['gameplay.hardcore']).toBe(true);
    expect(patched).toContain('[custom_mod]');
    expect(patched).toContain('enabled = true');
  });

  it('YamlConfigAdapter patches dot-paths while preserving comments and unknown keys', () => {
    const adapter = new YamlConfigAdapter();
    const fields: ConfigFileField[] = [
      { key: 'world.difficulty', label: 'Difficulty', category: 'World', type: 'string' },
      { key: 'world.pvp', label: 'PvP', category: 'World', type: 'boolean' },
    ];

    const raw = [
      '# Main server YAML',
      'world:',
      '  difficulty: normal # default difficulty',
      '  pvp: false',
      '  customSeed: 4242',
      '',
    ].join('\n');

    const parsed = adapter.parse(raw, fields);
    expect(parsed['world.difficulty']).toBe('normal');
    expect(parsed['world.pvp']).toBe(false);

    const patched = adapter.patch(raw, { 'world.difficulty': 'hard', 'world.pvp': true }, fields);
    expect(patched).toContain('# Main server YAML');
    expect(patched).toContain('customSeed: 4242');
    expect(patched).toContain('difficulty: hard');
    expect(patched).toContain('pvp: true');
  });
});

describe('ConfigEngineService security & validation', () => {
  let tmpRoot: string;
  let serverDir: string;
  let outsideDir: string;
  let service: ConfigEngineService;
  let spec: ConfigFileSpec;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-config-engine-'));
    serverDir = path.join(tmpRoot, 'instance-server');
    outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(serverDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    spec = {
      id: 'host-settings',
      label: 'Host Settings',
      path: 'Settings/ServerHostSettings.json',
      format: 'json',
      restartRequired: true,
      fields: [
        { key: 'Name', label: 'Server Name', category: 'General', type: 'string', default: 'Default Name' },
        { key: 'Port', label: 'Game Port', category: 'Network', type: 'number', bindSystem: 'ports.game' },
        { key: 'MaxPlayers', label: 'Max Players', category: 'General', type: 'number', min: 1, max: 60 },
        { key: 'Password', label: 'Join Password', category: 'Security', type: 'secret' },
        { key: 'SchemaVersion', label: 'Schema Version', category: 'System', type: 'number', readOnly: true },
      ],
    };

    const mockCatalog = {
      getTemplate: (gameId: string) =>
        gameId === 'test-game'
          ? {
              id: 'test-game',
              configFiles: [spec],
            }
          : undefined,
    } as unknown as CatalogService;

    service = new ConfigEngineService(mockCatalog);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('masks secret fields on default read, reveals when requested, and preserves secrets on sentinel writes', () => {
    const filePath = path.join(serverDir, 'Settings', 'ServerHostSettings.json');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify(
        {
          Name: 'Clan Server',
          Port: 9876,
          MaxPlayers: 12,
          Password: 'super-secret-password',
          SchemaVersion: 2,
        },
        null,
        2
      ),
      'utf8'
    );

    const inst = makeMockInstance();
    const maskedRead = service.readConfig(serverDir, inst, 'host-settings');
    expect(maskedRead.values.Password).toBe(SECRET_MASK_SENTINEL);
    expect(maskedRead.secretState.Password).toEqual({ hasValue: true, revealed: false });
    expect(maskedRead.rawContent).not.toContain('super-secret-password');
    expect(maskedRead.rawContent).toContain(SECRET_MASK_SENTINEL);

    const revealedRead = service.readConfig(serverDir, inst, 'host-settings', { revealSecrets: true });
    expect(revealedRead.values.Password).toBe('super-secret-password');
    expect(revealedRead.secretState.Password).toEqual({ hasValue: true, revealed: true });
    expect(revealedRead.rawContent).toContain('super-secret-password');

    // Submitting SECRET_MASK_SENTINEL preserves existing secret on disk
    service.writeConfig(serverDir, inst, 'host-settings', {
      values: { Name: 'Renamed Clan Server', Password: SECRET_MASK_SENTINEL },
      createIfMissing: true,
    });
    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    expect(onDisk.Name).toBe('Renamed Clan Server');
    expect(onDisk.Password).toBe('super-secret-password');
  });

  it('rejects edits to bindSystem and readOnly fields, and enforces authoritative bindSystem values on raw saves', () => {
    const inst = makeMockInstance({ ports: { game: 9999 } });

    expect(() =>
      service.writeConfig(serverDir, inst, 'host-settings', {
        values: { Port: 1234 },
        createIfMissing: true,
      })
    ).toThrowError(ConfigValidationError);

    expect(() =>
      service.writeConfig(serverDir, inst, 'host-settings', {
        values: { SchemaVersion: 99 },
        createIfMissing: true,
      })
    ).toThrowError(ConfigValidationError);

    expect(() =>
      service.writeConfig(serverDir, inst, 'host-settings', {
        values: { MaxPlayers: 999 },
        createIfMissing: true,
      })
    ).toThrowError(ConfigValidationError);

    // Raw save trying to hijack Port gets overwritten with authoritative ports.game (9999)
    service.writeConfig(serverDir, inst, 'host-settings', {
      rawContent: JSON.stringify({ Name: 'Raw Edit', Port: 1111, MaxPlayers: 20 }, null, 2),
      createIfMissing: true,
    });
    const onDisk = JSON.parse(fs.readFileSync(path.join(serverDir, 'Settings', 'ServerHostSettings.json'), 'utf8'));
    expect(onDisk.Name).toBe('Raw Edit');
    expect(onDisk.Port).toBe(9999);
  });

  it('rejects path traversal via ".." and symlink escapes outside the instance directory', () => {
    const inst = makeMockInstance();

    const traversalSpec: ConfigFileSpec = {
      ...spec,
      path: '../outside/secret.json',
    };
    expect(() => service.readConfigBySpec(serverDir, inst, traversalSpec)).toThrowError(FileSecurityError);

    // Create a symlink inside serverDir pointing to outsideDir
    const outsideFile = path.join(outsideDir, 'escape.json');
    fs.writeFileSync(outsideFile, '{"Name":"Outside"}', 'utf8');
    const symlinkPath = path.join(serverDir, 'linked.json');
    fs.symlinkSync(outsideFile, symlinkPath);

    const symlinkSpec: ConfigFileSpec = {
      ...spec,
      path: 'linked.json',
    };
    expect(() => service.readConfigBySpec(serverDir, inst, symlinkSpec)).toThrowError(FileSecurityError);
    expect(() =>
      service.writeConfigBySpec(serverDir, inst, symlinkSpec, {
        values: { Name: 'Hijacked' },
        createIfMissing: true,
      })
    ).toThrowError(FileSecurityError);
  });

  it('reads and writes all 8 RimWorld Together Configs/*.json files while enforcing bindSystem Port and preserving ModConfigs', async () => {
    const { CatalogService } = await import('../catalog/catalog-service.js');
    const { WORKSPACE_ROOT } = await import('../config.js');
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-rwt-cat-'));
    try {
      const realCatalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), customDir);
      const realEngine = new ConfigEngineService(realCatalog);
      const rwInst = makeMockInstance({
        gameId: 'rimworld-together',
        ports: { game: 25565 },
      });

      const cfgDir = path.join(serverDir, 'Configs');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(
        path.join(cfgDir, 'ServerConfig.json'),
        JSON.stringify({ Name: 'Old RW', IP: '0.0.0.0', Port: 25555, UseUPnP: false, MaxPlayers: 10 }, null, 2),
        'utf8'
      );
      fs.writeFileSync(
        path.join(cfgDir, 'ModConfig.json'),
        JSON.stringify(
          {
            AllowAllMods: false,
            EnforceSettings: false,
            ModOrder: { Hash: 'ABC', DataString: 'order' },
            ModConfigs: [{ Type: 0, ModName: 'Core', ModID: 'ludeon.rimworld', Settings: null }],
          },
          null,
          2
        ),
        'utf8'
      );

      // Locked fields reject writes
      expect(() =>
        realEngine.writeConfig(serverDir, rwInst, 'server-config', { values: { Port: 9999 }, createIfMissing: true })
      ).toThrowError(ConfigValidationError);
      expect(() =>
        realEngine.writeConfig(serverDir, rwInst, 'server-config', { values: { UseUPnP: true }, createIfMissing: true })
      ).toThrowError(ConfigValidationError);
      expect(() =>
        realEngine.writeConfig(serverDir, rwInst, 'password-config', {
          values: { Password: 'plain' },
          createIfMissing: true,
        })
      ).toThrowError(ConfigValidationError);

      // Update ServerConfig & ChatConfig & ModConfig
      realEngine.writeConfig(serverDir, rwInst, 'server-config', {
        values: { Name: 'Colony Prime', MaxPlayers: 32 },
        createIfMissing: true,
      });
      const updatedServer = JSON.parse(fs.readFileSync(path.join(cfgDir, 'ServerConfig.json'), 'utf8'));
      expect(updatedServer.Name).toBe('Colony Prime');
      expect(updatedServer.MaxPlayers).toBe(32);
      expect(updatedServer.Port).toBe(25565);

      realEngine.writeConfig(serverDir, rwInst, 'chat-config', {
        values: { EnableMoTD: true, MessageOfTheDay: 'Welcome colonists' },
        createIfMissing: true,
      });
      expect(realEngine.readConfig(serverDir, rwInst, 'chat-config').values.MessageOfTheDay).toBe('Welcome colonists');

      realEngine.writeConfig(serverDir, rwInst, 'mod-config', {
        values: { EnforceSettings: true },
        createIfMissing: true,
      });
      const updatedModCfg = JSON.parse(fs.readFileSync(path.join(cfgDir, 'ModConfig.json'), 'utf8'));
      expect(updatedModCfg.EnforceSettings).toBe(true);
      expect(updatedModCfg.ModOrder).toEqual({ Hash: 'ABC', DataString: 'order' });
      expect(updatedModCfg.ModConfigs).toHaveLength(1);

      for (const fileId of ['backup-config', 'difficulty-config', 'storyteller-config', 'scenario-config']) {
        const res = realEngine.readConfig(serverDir, rwInst, fileId);
        expect(res.fileId).toBe(fileId);
      }
    } finally {
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });

  it('reads and writes Vintage Story serverconfig.json while enforcing bindSystem Port and preserving Roles', async () => {
    const { CatalogService } = await import('../catalog/catalog-service.js');
    const { WORKSPACE_ROOT } = await import('../config.js');
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-vs-cat-'));
    try {
      const realCatalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), customDir);
      const realEngine = new ConfigEngineService(realCatalog);
      const vsInst = makeMockInstance({
        gameId: 'vintage-story',
        ports: { game: 42430 },
      });

      fs.writeFileSync(
        path.join(serverDir, 'serverconfig.json'),
        JSON.stringify(
          {
            ServerName: 'Old VS',
            Port: 42420,
            Roles: [{ Code: 'suplayer', PrivilegeLevel: 0 }],
            WorldConfig: {
              WorldName: 'OldWorld',
              PlayStyle: 'surviveandbuild',
              SaveFileLocation: 'Saves/default.vcdbs',
            },
          },
          null,
          2
        ),
        'utf8'
      );

      expect(() =>
        realEngine.writeConfig(serverDir, vsInst, 'server-config', { values: { Port: 9999 }, createIfMissing: true })
      ).toThrowError(ConfigValidationError);

      realEngine.writeConfig(serverDir, vsInst, 'server-config', {
        values: {
          ServerName: 'New Homestead',
          WelcomeMessage: 'Welcome {0}!',
          WhitelistMode: 1,
          'WorldConfig.WorldName': 'NewValley',
        },
        createIfMissing: true,
      });

      const readBack = realEngine.readConfig(serverDir, vsInst, 'server-config');
      expect(readBack.values.ServerName).toBe('New Homestead');
      expect(readBack.values.Port).toBe(42430);
      expect(readBack.values.WhitelistMode).toBe(1);
      expect(readBack.values['WorldConfig.WorldName']).toBe('NewValley');

      const raw = JSON.parse(fs.readFileSync(path.join(serverDir, 'serverconfig.json'), 'utf8'));
      expect(raw.Roles).toEqual([{ Code: 'suplayer', PrivilegeLevel: 0 }]);
    } finally {
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });
});
