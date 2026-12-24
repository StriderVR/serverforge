import fs from 'node:fs';
import path from 'node:path';
import type { ServerInstance } from '@serverforge/shared';
import type { SteamNativeLaunchPlan } from './steamcmd-helper.js';
import { parseSteamWorkshopModIds } from './steamcmd-workshop-helper.js';
import {
  writeArkEvolvedConfig,
  writeAstroColonyConfig,
  writeAstroneerConfigs,
  writeBarotraumaServerSettingsXml,
  writeColonySurvivalConfig,
  writeDstClusterFiles,
  writeIcarusConfig,
  writeSpaceEngineersConfigXml,
  writeStarboundConfig,
} from './wave2-config-writers.js';

function cleanLine(val: unknown): string {
  return String(val ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

export function prepareWave2NativeLaunch(
  templateId: string,
  serverDir: string,
  instance: ServerInstance,
  onLog: (line: string) => void
): SteamNativeLaunchPlan | null {
  const isWin = process.platform === 'win32';
  const cfg = instance.config ?? {};

  switch (templateId) {
    case 'astro-colony': {
      writeAstroColonyConfig(serverDir, instance);
      onLog('[Astro Colony] Synced ServerSettings.ini.');
      const primaryExe = path.join(
        serverDir,
        'AstroColony',
        'Binaries',
        'Win64',
        'AstroColonyServer-Win64-Shipping.exe'
      );
      const fallbackExe = path.join(serverDir, 'AstroColonyServer.exe');
      const exe = fs.existsSync(primaryExe) ? primaryExe : fs.existsSync(fallbackExe) ? fallbackExe : primaryExe;
      return {
        exe,
        args: [`-Port=${instance.ports.game ?? 7777}`, `-QueryPort=${instance.ports.query ?? 27015}`, '-log'],
      };
    }

    case 'dont-starve-together': {
      writeDstClusterFiles(serverDir, instance, onLog);
      onLog("[Don't Starve Together] Synced Cluster_1/cluster.ini and shard server.ini files.");
      const binName = isWin
        ? 'dontstarve_dedicated_server_nullrenderer.exe'
        : 'dontstarve_dedicated_server_nullrenderer';
      return {
        exe: path.join(serverDir, 'bin', binName),
        args: [
          '-persistent_storage_root',
          serverDir,
          '-conf_dir',
          'DoNotStarveTogether',
          '-cluster',
          'Cluster_1',
          '-shard',
          'Master',
        ],
      };
    }

    case 'barotrauma': {
      writeBarotraumaServerSettingsXml(serverDir, instance);
      onLog('[Barotrauma] Synced serversettings.xml.');
      return {
        exe: path.join(serverDir, isWin ? 'DedicatedServer.exe' : 'DedicatedServer'),
        args: ['-port', String(instance.ports.game ?? 27015), '-queryport', String(instance.ports.query ?? 27016)],
      };
    }

    case 'icarus': {
      writeIcarusConfig(serverDir, instance);
      onLog('[Icarus] Synced ServerSettings.ini.');
      const serverName = cleanLine(cfg.SERVER_NAME ?? instance.name ?? 'ServerForge Icarus');
      return {
        exe: path.join(serverDir, 'Icarus', 'Binaries', 'Win64', 'IcarusServer-Win64-Shipping.exe'),
        args: [
          `-Port=${instance.ports.game ?? 17777}`,
          `-QueryPort=${instance.ports.query ?? 27015}`,
          `-SteamServerName=${serverName}`,
          '-Log',
        ],
      };
    }

    case 'ark-survival-evolved': {
      writeArkEvolvedConfig(serverDir, instance);
      onLog('[ARK: SE] Synced GameUserSettings.ini (RCON & gameplay rates).');
      const mapName = cleanLine(cfg.MAP ?? 'TheIsland') || 'TheIsland';
      const sessionName = cleanLine(cfg.SESSION_NAME ?? instance.name ?? 'ServerForge ARK SE').replace(/[?"]/g, '');
      const rconPass = cleanLine(cfg.RCON_PASSWORD ?? '');
      const serverPass = cleanLine(cfg.SERVER_PASSWORD ?? '');
      const maxPlayers = Math.max(2, Math.min(70, Math.round(Number(cfg.MAX_PLAYERS ?? 10) || 10)));
      const { validIds: modIds } = parseSteamWorkshopModIds(cfg.WORKSHOP_MOD_IDS);

      const urlParts = [
        mapName,
        'listen',
        `SessionName=${sessionName}`,
        `Port=${instance.ports.game ?? 7777}`,
        `QueryPort=${instance.ports.query ?? 27015}`,
        'RCONEnabled=True',
        `RCONPort=${instance.ports.rcon ?? 27020}`,
        `ServerAdminPassword=${rconPass}`,
      ];
      if (serverPass) {
        urlParts.push(`ServerPassword=${serverPass}`);
      }
      if (modIds.length > 0) {
        urlParts.push(`GameModIds=${modIds.join(',')}`);
      }

      const exe = isWin
        ? path.join(serverDir, 'ShooterGame', 'Binaries', 'Win64', 'ShooterGameServer.exe')
        : path.join(serverDir, 'ShooterGame', 'Binaries', 'Linux', 'ShooterGameServer');

      return {
        exe,
        args: [urlParts.join('?'), `-MaxPlayers=${maxPlayers}`, '-NoBattlEye'],
      };
    }

    case 'space-engineers': {
      writeSpaceEngineersConfigXml(serverDir, instance);
      onLog('[Space Engineers] Synced Instance/SpaceEngineers-Dedicated.cfg.');
      return {
        exe: path.join(serverDir, 'DedicatedServer64', 'SpaceEngineersDedicated.exe'),
        args: ['-noconsole', '-ignorelastsession', '-path', path.join(serverDir, 'Instance')],
      };
    }

    case 'colony-survival': {
      writeColonySurvivalConfig(serverDir, instance);
      onLog('[Colony Survival] Synced gamedata/savegames/server.json.');
      const worldName = cleanLine(cfg.WORLD_NAME ?? 'ColonyWorld') || 'ColonyWorld';
      const serverName = cleanLine(cfg.SERVER_NAME ?? instance.name ?? 'ServerForge Colony');
      return {
        exe: path.join(serverDir, isWin ? 'colonyserver.exe' : 'colonyserver.x86_64'),
        args: [
          '-batchmode',
          '-nographics',
          '+server.world',
          worldName,
          '+server.name',
          serverName,
          '+server.port',
          String(instance.ports.game ?? 27016),
        ],
      };
    }

    case 'astroneer': {
      writeAstroneerConfigs(serverDir, instance);
      onLog('[ASTRONEER] Synced AstroServerSettings.ini and Engine.ini.');
      if (!cleanLine(cfg.PUBLIC_IP ?? '')) {
        onLog(
          '[ASTRONEER] Note: PUBLIC_IP is blank — set your public IPv4 in Server Configuration for external WAN joins.'
        );
      }
      return {
        exe: path.join(serverDir, 'AstroServer.exe'),
        args: ['-log'],
      };
    }

    case 'starbound': {
      writeStarboundConfig(serverDir, instance);
      onLog('[Starbound] Synced storage/starbound_server.config.');
      const exe = isWin
        ? path.join(serverDir, 'win64', 'starbound_server.exe')
        : path.join(serverDir, 'linux', 'starbound_server');
      return {
        exe,
        args: [],
      };
    }

    default:
      return null;
  }
}

export function prepareWave2DockerFiles(
  templateId: string,
  instanceDir: string,
  instance: ServerInstance,
  onLog: (line: string) => void
): boolean {
  if (templateId === 'dont-starve-together') {
    writeDstClusterFiles(path.join(instanceDir, 'dst'), instance, onLog);
    onLog("[Don't Starve Together] Synced Cluster_1 config files for Docker.");
    return true;
  }
  if (templateId === 'starbound') {
    writeStarboundConfig(instanceDir, instance, { directStorageDir: path.join(instanceDir, 'starbound') });
    onLog('[Starbound] Synced starbound_server.config for Docker.');
    return true;
  }
  return false;
}
