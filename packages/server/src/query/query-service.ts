import type { GameTemplate, SatisfactoryTelemetry, ServerInstance } from '@serverforge/shared';
import { SatisfactoryApiClient } from '../services/satisfactory-api-client.js';
import { querySourceA2sInfo } from './a2s-query.js';
import { queryMinecraftSlp } from './minecraft-slp.js';
import { queryPalworldRestPlayers, saveAndShutdownPalworldRest } from './palworld-rest.js';
import { parseRconPlayerCount, sendSourceRconCommand } from './rcon-client.js';
import { querySatisfactoryLightweight } from './satisfactory-query.js';

export interface PlayerQueryResult {
  playerCount: number | null;
  maxPlayers: number | null;
  players: string[];
  satisfactory?: SatisfactoryTelemetry | null;
}

export class QueryService {
  async queryPlayers(instance: ServerInstance, template: GameTemplate): Promise<PlayerQueryResult> {
    const query = template.query;
    const maxPlayers =
      typeof instance.config.MAX_PLAYERS === 'number'
        ? instance.config.MAX_PLAYERS
        : Number(instance.config.MAX_PLAYERS) || null;

    if (!query || query.protocol === 'none') {
      return { playerCount: null, maxPlayers, players: [] };
    }

    const host = '127.0.0.1';
    const effectivePortKey =
      query.portKey || (query.protocol === 'rcon' ? query.rconPortKey : undefined);
    const port = effectivePortKey ? instance.ports[effectivePortKey] : undefined;
    if (!port) {
      return { playerCount: null, maxPlayers, players: [] };
    }

    try {
      if (query.protocol === 'minecraft-slp') {
        try {
          const res = await queryMinecraftSlp(host, port);
          let players = Array.from(
            new Set(
              res.players
                .map((p) => p.trim())
                .filter((p) => p.length > 0 && p.toLowerCase() !== 'anonymous player')
            )
          );
          if (res.online > 0 && players.length < res.online && query.listPlayersCommand) {
            try {
              const rconOut = await this.sendRcon(instance, template, query.listPlayersCommand);
              if (rconOut) {
                const parsed = parseRconPlayerCount(rconOut, {
                  listPlayersCountRegex: query.listPlayersCountRegex,
                  listPlayersPattern: query.listPlayersPattern,
                  listPlayersNameRegex: query.listPlayersNameRegex,
                });
                if (parsed.players.length > players.length) {
                  players = parsed.players;
                }
              }
            } catch {
              // Non-fatal: keep SLP count & sample players if RCON is unavailable
            }
          }
          return {
            playerCount: res.online,
            maxPlayers: res.max || maxPlayers,
            players,
          };
        } catch {
          // Fallback to RCON `list` if Minecraft SLP is unavailable (e.g. enable-status=false)
          if (query.listPlayersCommand) {
            try {
              const rconOut = await this.sendRcon(instance, template, query.listPlayersCommand);
              if (rconOut) {
                const parsed = parseRconPlayerCount(rconOut, {
                  listPlayersCountRegex: query.listPlayersCountRegex,
                  listPlayersPattern: query.listPlayersPattern,
                  listPlayersNameRegex: query.listPlayersNameRegex,
                });
                return {
                  playerCount: parsed.count,
                  maxPlayers,
                  players: parsed.players,
                };
              }
            } catch {
              // Both SLP and RCON failed
            }
          }
          return { playerCount: null, maxPlayers, players: [] };
        }
      }

      if (query.protocol === 'palworld-rest') {
        const password = query.passwordField ? String(instance.config[query.passwordField] ?? '') : '';
        if (!password) return { playerCount: null, maxPlayers, players: [] };
        const res = await queryPalworldRestPlayers({
          host,
          port,
          username: query.username || 'admin',
          password,
        });
        const players = Array.from(new Set(res.players.map((p) => p.trim()).filter(Boolean)));
        return { playerCount: res.count, maxPlayers, players };
      }

      if (query.protocol === 'a2s') {
        const info = await querySourceA2sInfo(host, port);
        return {
          playerCount: info.players,
          maxPlayers: info.maxPlayers || maxPlayers,
          players: [],
        };
      }

      if (query.protocol === 'rcon') {
        const password = query.passwordField ? String(instance.config[query.passwordField] ?? '') : '';
        if (!password || !query.listPlayersCommand) {
          return { playerCount: null, maxPlayers, players: [] };
        }
        const output = await sendSourceRconCommand({
          host,
          port,
          password,
          command: query.listPlayersCommand,
        });
        const parsed = parseRconPlayerCount(output, {
          listPlayersCountRegex: query.listPlayersCountRegex,
          listPlayersPattern: query.listPlayersPattern,
          listPlayersNameRegex: query.listPlayersNameRegex,
        });
        return { playerCount: parsed.count, maxPlayers, players: parsed.players };
      }

      if (query.protocol === 'satisfactory-api') {
        const apiToken = String(instance.config.SATISFACTORY_API_TOKEN ?? '').trim();
        const certFingerprint = String(instance.config.SATISFACTORY_CERT_FINGERPRINT ?? '').trim() || null;
        if (apiToken) {
          try {
            const client = new SatisfactoryApiClient({
              host,
              port,
              token: apiToken,
              expectedCertFingerprint: certFingerprint,
              timeoutMs: 4000,
            });
            const { state } = await client.queryServerState();
            return {
              playerCount: state.numConnectedPlayers,
              maxPlayers: state.playerLimit || maxPlayers,
              players: [],
              satisfactory: {
                sessionName: state.activeSessionName || null,
                tickRate: Number.isFinite(state.averageTickRate)
                  ? Number(state.averageTickRate.toFixed(1))
                  : null,
                gamePhase: state.gamePhase || null,
                isGamePaused: state.isGamePaused,
                techTier: state.techTier,
                totalDurationSeconds: state.totalGameDuration,
                autoLoadSessionName: state.autoLoadSessionName || null,
              },
            };
          } catch {
            // Fall back to UDP lightweight query if HTTPS API is temporarily unreachable
          }
        }
        await querySatisfactoryLightweight(host, port);
        return { playerCount: null, maxPlayers, players: [] };
      }
    } catch {
      return { playerCount: null, maxPlayers, players: [] };
    }

    return { playerCount: null, maxPlayers, players: [] };
  }

  async sendRcon(instance: ServerInstance, template: GameTemplate, command: string): Promise<string | null> {
    const rconPortKey = template.query.rconPortKey || (template.query.protocol === 'rcon' ? template.query.portKey : undefined);
    const port = rconPortKey ? instance.ports[rconPortKey] : undefined;
    const password = template.query.passwordField ? String(instance.config[template.query.passwordField] ?? '') : '';
    if (!port || !password) return null;

    return sendSourceRconCommand({
      host: '127.0.0.1',
      port,
      password,
      command,
      timeoutMs: 6000,
    });
  }

  async performGracefulSave(instance: ServerInstance, template: GameTemplate): Promise<boolean> {
    const { saveMethod, saveCommand, stopCommand } = template.lifecycle;
    if (saveMethod === 'none') return false;

    try {
      if (saveMethod === 'palworld-rest') {
        const port = template.query.portKey ? instance.ports[template.query.portKey] : undefined;
        const password = template.query.passwordField ? String(instance.config[template.query.passwordField] ?? '') : '';
        if (!port || !password) return false;
        await saveAndShutdownPalworldRest({
          host: '127.0.0.1',
          port,
          username: template.query.username || 'admin',
          password,
          waittimeSeconds: 3,
        });
        return true;
      }

      if (saveMethod === 'satisfactory-api') {
        const port = template.query.portKey ? instance.ports[template.query.portKey] : instance.ports.game;
        const apiToken = String(instance.config.SATISFACTORY_API_TOKEN ?? '').trim();
        const certFingerprint = String(instance.config.SATISFACTORY_CERT_FINGERPRINT ?? '').trim() || null;
        if (!port || !apiToken) return false;
        const client = new SatisfactoryApiClient({
          host: '127.0.0.1',
          port,
          token: apiToken,
          expectedCertFingerprint: certFingerprint,
          timeoutMs: 10_000,
        });
        try {
          await client.saveGame(`ServerForge_AutoSave_${instance.slug}`);
        } catch {
          // Proceed to API Shutdown even if no session is loaded yet
        }
        await client.shutdown();
        return true;
      }

      if (saveMethod === 'rcon') {
        if (saveCommand) {
          await this.sendRcon(instance, template, saveCommand);
          await new Promise((r) => setTimeout(r, 1500));
        }
        if (stopCommand) {
          await this.sendRcon(instance, template, stopCommand);
        }
        return true;
      }
    } catch {
      return false;
    }

    return false;
  }
}
