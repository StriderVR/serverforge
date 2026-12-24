import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ServerInstance, ServerInstanceSchema } from '@serverforge/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CatalogService } from '../catalog/catalog-service.js';
import { prepareWave2DockerFiles, prepareWave2NativeLaunch } from '../runtimes/wave2-games-helper.js';
import { ConfigEngineService, ConfigValidationError } from '../services/config-engine/index.js';

const WORKSPACE_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeInst(
  gameId: string,
  ports: Record<string, number>,
  config: Record<string, string | number | boolean> = {}
): ServerInstance {
  const now = new Date().toISOString();
  return ServerInstanceSchema.parse({
    id: `w2-${gameId}`,
    slug: `w2-${gameId}`,
    name: `Test ${gameId}`,
    gameId,
    runtime: 'native',
    status: 'stopped',
    ports,
    config,
    memoryLimitMb: 4096,
    containerId: null,
    lastError: null,
    lastStartedAt: null,
    discordEnabled: false,
    autoSleepMinutes: null,
    createdAt: now,
    updatedAt: now,
  });
}

describe('Wave 2 native config writers, launch plans, and Docker file sync', () => {
  it('writes configs and builds native launch plans for all 9 Wave 2 games', () => {
    const logs: string[] = [];

    // 1. Astro Colony (including fallback AstroColonyServer.exe detection)
    const acDir = makeTempDir('sf-w2-ac-');
    fs.writeFileSync(path.join(acDir, 'AstroColonyServer.exe'), 'stub', 'utf8');
    const acPlan = prepareWave2NativeLaunch(
      'astro-colony',
      acDir,
      makeInst(
        'astro-colony',
        { game: 7797, query: 27035 },
        { SERVER_NAME: 'Orbit Factory', MAX_PLAYERS: 12, SEED: 42 }
      ),
      (l) => logs.push(l)
    );
    expect(acPlan?.exe).toBe(path.join(acDir, 'AstroColonyServer.exe'));
    expect(acPlan?.args).toEqual(['-Port=7797', '-QueryPort=27035', '-log']);
    const acIni = fs.readFileSync(
      path.join(acDir, 'AstroColony', 'Saved', 'Config', 'WindowsServer', 'ServerSettings.ini'),
      'utf8'
    );
    expect(acIni).toContain('ServerName=Orbit Factory');
    expect(acIni).toContain('Port=7797');
    expect(acIni).toContain('Seed=42');

    // 2. Don't Starve Together (with token + blank token warning)
    const dstDir = makeTempDir('sf-w2-dst-');
    const dstLogs: string[] = [];
    const dstPlan = prepareWave2NativeLaunch(
      'dont-starve-together',
      dstDir,
      makeInst(
        'dont-starve-together',
        { game: 11009, caves: 11008 },
        { SERVER_NAME: 'Constant Camp', CLUSTER_TOKEN: 'pds-g^KU_testtoken', GAME_MODE: 'endless', PVP: true }
      ),
      (l) => dstLogs.push(l)
    );
    expect(dstPlan?.args).toContain('Cluster_1');
    expect(dstPlan?.args).toContain('Master');
    expect(
      fs.readFileSync(path.join(dstDir, 'DoNotStarveTogether', 'Cluster_1', 'cluster_token.txt'), 'utf8').trim()
    ).toBe('pds-g^KU_testtoken');
    expect(
      fs.readFileSync(path.join(dstDir, 'DoNotStarveTogether', 'Cluster_1', 'Master', 'server.ini'), 'utf8')
    ).toContain('server_port=11009');
    expect(
      fs.readFileSync(path.join(dstDir, 'DoNotStarveTogether', 'Cluster_1', 'Caves', 'server.ini'), 'utf8')
    ).toContain('server_port=11008');

    const dstBlankLogs: string[] = [];
    prepareWave2NativeLaunch(
      'dont-starve-together',
      makeTempDir('sf-w2-dst-blank-'),
      makeInst('dont-starve-together', { game: 10999, caves: 10998 }, { CLUSTER_TOKEN: '' }),
      (l) => dstBlankLogs.push(l)
    );
    expect(dstBlankLogs.some((l) => l.includes('CLUSTER_TOKEN is blank'))).toBe(true);

    // 3. Barotrauma (verifies XML escaping)
    const baroDir = makeTempDir('sf-w2-baro-');
    const baroPlan = prepareWave2NativeLaunch(
      'barotrauma',
      baroDir,
      makeInst(
        'barotrauma',
        { game: 27045, query: 27046 },
        { SERVER_NAME: 'Europa <Sub> & "Crew"', SERVER_MESSAGE: "Don't sink!", DIFFICULTY: 55 }
      ),
      (l) => logs.push(l)
    );
    expect(baroPlan?.args).toEqual(['-port', '27045', '-queryport', '27046']);
    const baroXml = fs.readFileSync(path.join(baroDir, 'serversettings.xml'), 'utf8');
    expect(baroXml).toContain('name="Europa &lt;Sub&gt; &amp; &quot;Crew&quot;"');
    expect(baroXml).toContain('servermessage="Don&apos;t sink!"');
    expect(baroXml).toContain('port="27045"');

    // 4. Icarus
    const icDir = makeTempDir('sf-w2-ic-');
    const icPlan = prepareWave2NativeLaunch(
      'icarus',
      icDir,
      makeInst('icarus', { game: 17787, query: 27055 }, { SERVER_NAME: 'Olympus Base', LOAD_PROSPECT: 'StyxOpen' }),
      (l) => logs.push(l)
    );
    expect(icPlan?.args).toEqual(['-Port=17787', '-QueryPort=27055', '-SteamServerName=Olympus Base', '-Log']);
    const icIni = fs.readFileSync(
      path.join(icDir, 'Icarus', 'Saved', 'Config', 'WindowsServer', 'ServerSettings.ini'),
      'utf8'
    );
    expect(icIni).toContain('SessionName=Olympus Base');
    expect(icIni).toContain('LoadProspect=StyxOpen');

    // 5. ARK: Survival Evolved (RCON + Workshop mod IDs)
    const arkDir = makeTempDir('sf-w2-ark-');
    const arkPlan = prepareWave2NativeLaunch(
      'ark-survival-evolved',
      arkDir,
      makeInst(
        'ark-survival-evolved',
        { game: 7797, peer: 7798, query: 27065, rcon: 27020 },
        {
          SESSION_NAME: 'Classic Island',
          MAP: 'Ragnarok',
          RCON_PASSWORD: 'AdminSecret99!',
          SERVER_PASSWORD: 'JoinSecret!',
          WORKSHOP_MOD_IDS: '731604991, 821530042',
          MAX_PLAYERS: 16,
          TAMING_MULTIPLIER: 5,
        }
      ),
      (l) => logs.push(l)
    );
    expect(arkPlan?.args[0]).toContain('Ragnarok?listen?SessionName=Classic Island');
    expect(arkPlan?.args[0]).toContain('RCONEnabled=True?RCONPort=27020');
    expect(arkPlan?.args[0]).toContain('GameModIds=731604991,821530042');
    expect(arkPlan?.args).toContain('-MaxPlayers=16');
    const arkIni = fs.readFileSync(
      path.join(arkDir, 'ShooterGame', 'Saved', 'Config', 'WindowsServer', 'GameUserSettings.ini'),
      'utf8'
    );
    expect(arkIni).toContain('RCONPort=27020');
    expect(arkIni).toContain('TamingSpeedMultiplier=5');

    // 6. Space Engineers (XML escaping + -path Instance)
    const seDir = makeTempDir('sf-w2-se-');
    const sePlan = prepareWave2NativeLaunch(
      'space-engineers',
      seDir,
      makeInst('space-engineers', { game: 27076 }, { SERVER_NAME: 'Clang & <Co>', WORLD_NAME: 'Mars Base' }),
      (l) => logs.push(l)
    );
    expect(sePlan?.args).toEqual(['-noconsole', '-ignorelastsession', '-path', path.join(seDir, 'Instance')]);
    const seXml = fs.readFileSync(path.join(seDir, 'Instance', 'SpaceEngineers-Dedicated.cfg'), 'utf8');
    expect(seXml).toContain('<ServerName>Clang &amp; &lt;Co&gt;</ServerName>');
    expect(seXml).toContain('<ServerPort>27076</ServerPort>');

    // 7. Colony Survival
    const csDir = makeTempDir('sf-w2-cs-');
    const csPlan = prepareWave2NativeLaunch(
      'colony-survival',
      csDir,
      makeInst('colony-survival', { game: 27086 }, { SERVER_NAME: 'Keep Wall', WORLD_NAME: 'Bastion' }),
      (l) => logs.push(l)
    );
    expect(csPlan?.args).toEqual([
      '-batchmode',
      '-nographics',
      '+server.world',
      'Bastion',
      '+server.name',
      'Keep Wall',
      '+server.port',
      '27086',
    ]);
    const csJson = JSON.parse(fs.readFileSync(path.join(csDir, 'gamedata', 'savegames', 'server.json'), 'utf8'));
    expect(csJson.ServerPort).toBe(27086);

    // 8. ASTRONEER (AstroServerSettings.ini + Engine.ini + blank PUBLIC_IP note)
    const astroDir = makeTempDir('sf-w2-astro-');
    const astroLogs: string[] = [];
    const astroPlan = prepareWave2NativeLaunch(
      'astroneer',
      astroDir,
      makeInst('astroneer', { game: 8787 }, { SERVER_NAME: 'Sylva Hub', DISABLE_ENCRYPTION: true }),
      (l) => astroLogs.push(l)
    );
    expect(astroPlan?.args).toEqual(['-log']);
    expect(astroLogs.some((l) => l.includes('PUBLIC_IP is blank'))).toBe(true);
    const astroEngine = fs.readFileSync(
      path.join(astroDir, 'Astro', 'Saved', 'Config', 'WindowsServer', 'Engine.ini'),
      'utf8'
    );
    expect(astroEngine).toContain('Port=8787');
    expect(astroEngine).toContain('net.AllowEncryption=False');

    // 9. Starbound
    const sbDir = makeTempDir('sf-w2-sb-');
    const sbPlan = prepareWave2NativeLaunch(
      'starbound',
      sbDir,
      makeInst('starbound', { game: 21035 }, { SERVER_NAME: 'Outpost Alpha', MAX_PLAYERS: 12 }),
      (l) => logs.push(l)
    );
    expect(sbPlan?.args).toEqual([]);
    const sbJson = JSON.parse(fs.readFileSync(path.join(sbDir, 'storage', 'starbound_server.config'), 'utf8'));
    expect(sbJson.gameServerPort).toBe(21035);
    expect(sbJson.rconServerBind).toBe('127.0.0.1');
    expect(sbJson.runRconServer).toBe(false);

    expect(prepareWave2NativeLaunch('unknown-game', sbDir, makeInst('unknown-game', {}), () => {})).toBeNull();
  });

  it('syncs Docker pre-boot files and enforces ConfigEngineService bindSystem locks for Wave 2 templates', () => {
    const customDir = makeTempDir('sf-w2-cat-');
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), customDir);
    const engine = new ConfigEngineService(catalog);

    // Docker file prep for DST & Starbound
    const dstDkDir = makeTempDir('sf-w2-dk-dst-');
    expect(
      prepareWave2DockerFiles(
        'dont-starve-together',
        dstDkDir,
        makeInst('dont-starve-together', { game: 10999, caves: 10998 }, { CLUSTER_TOKEN: 'tok-123' }),
        () => {}
      )
    ).toBe(true);
    expect(fs.existsSync(path.join(dstDkDir, 'dst', 'DoNotStarveTogether', 'Cluster_1', 'cluster.ini'))).toBe(true);

    const sbDkDir = makeTempDir('sf-w2-dk-sb-');
    expect(prepareWave2DockerFiles('starbound', sbDkDir, makeInst('starbound', { game: 21025 }), () => {})).toBe(true);
    expect(fs.existsSync(path.join(sbDkDir, 'starbound', 'starbound_server.config'))).toBe(true);
    expect(prepareWave2DockerFiles('astro-colony', sbDkDir, makeInst('astro-colony', {}), () => {})).toBe(false);

    // ConfigEngine bindSystem port locks & round-trips
    const acDir = makeTempDir('sf-w2-ce-ac-');
    const acInst = makeInst('astro-colony', { game: 7797, query: 27035 });
    expect(() =>
      engine.writeConfig(acDir, acInst, 'server-settings', {
        values: { '[/Script/AstroColony.EHServerSettings]Port': 9999 },
        createIfMissing: true,
      })
    ).toThrowError(ConfigValidationError);
    engine.writeConfig(acDir, acInst, 'server-settings', {
      values: { '[/Script/AstroColony.EHServerSettings]ServerName': 'Orbit II' },
      createIfMissing: true,
    });
    const acRead = engine.readConfig(acDir, acInst, 'server-settings');
    expect(acRead.values['[/Script/AstroColony.EHServerSettings]ServerName']).toBe('Orbit II');
    expect(acRead.values['[/Script/AstroColony.EHServerSettings]Port']).toBe(7797);

    const arkDir = makeTempDir('sf-w2-ce-ark-');
    const arkInst = makeInst('ark-survival-evolved', { game: 7777, peer: 7778, query: 27015, rcon: 27025 });
    expect(() =>
      engine.writeConfig(arkDir, arkInst, 'game-user-settings', {
        values: { '[ServerSettings]RCONPort': 1111 },
        createIfMissing: true,
      })
    ).toThrowError(ConfigValidationError);
    engine.writeConfig(arkDir, arkInst, 'game-user-settings', {
      values: { '[SessionSettings]SessionName': 'Ragnarok Prime' },
      createIfMissing: true,
    });
    const arkRead = engine.readConfig(arkDir, arkInst, 'game-user-settings');
    expect(arkRead.values['[SessionSettings]SessionName']).toBe('Ragnarok Prime');
    expect(arkRead.values['[ServerSettings]RCONPort']).toBe(27025);

    const csDir = makeTempDir('sf-w2-ce-cs-');
    const csInst = makeInst('colony-survival', { game: 27086 });
    expect(() =>
      engine.writeConfig(csDir, csInst, 'server-json', { values: { ServerPort: 1234 }, createIfMissing: true })
    ).toThrowError(ConfigValidationError);

    const astroDir = makeTempDir('sf-w2-ce-astro-');
    const astroInst = makeInst('astroneer', { game: 8787 });
    engine.writeConfig(astroDir, astroInst, 'astro-server-settings', {
      values: { '[/Script/Astro.AstroServerSettings]ServerName': 'Glacio Station' },
      createIfMissing: true,
    });
    const astroRead = engine.readConfig(astroDir, astroInst, 'astro-server-settings');
    expect(astroRead.values['[/Script/Astro.AstroServerSettings]ServerName']).toBe('Glacio Station');
    expect(astroRead.values['[/Script/Astro.AstroServerSettings]Port']).toBe(8787);

    const sbDir = makeTempDir('sf-w2-ce-sb-');
    const sbInst = makeInst('starbound', { game: 21035 });
    engine.writeConfig(sbDir, sbInst, 'starbound-server', {
      values: { serverName: 'Protectorate' },
      createIfMissing: true,
    });
    const sbRead = engine.readConfig(sbDir, sbInst, 'starbound-server');
    expect(sbRead.values.serverName).toBe('Protectorate');
    expect(sbRead.values.gameServerPort).toBe(21035);
  });
});
