import { describe, expect, it } from 'vitest';
import { parseA2sInfoPacket } from '../query/a2s-query.js';
import { readVarInt, writeVarInt } from '../query/minecraft-slp.js';
import {
  decodeRconPackets,
  encodeRconPacket,
  parseRconPlayerCount,
  RCON_TYPE_EXEC,
} from '../query/rcon-client.js';
import { splitArgs } from '../runtimes/runtime-adapter.js';

describe('Protocol Parsers & RCON Framing', () => {
  it('encodes and decodes multiple Source RCON packets cleanly', () => {
    const p1 = encodeRconPacket(10, RCON_TYPE_EXEC, 'SaveWorld');
    const p2 = encodeRconPacket(11, RCON_TYPE_EXEC, 'ListPlayers');
    const combined = Buffer.concat([p1, p2]);

    const { packets, remainder } = decodeRconPackets(combined);
    expect(remainder.length).toBe(0);
    expect(packets).toHaveLength(2);
    expect(packets[0]).toEqual({ id: 10, type: RCON_TYPE_EXEC, body: 'SaveWorld' });
    expect(packets[1]).toEqual({ id: 11, type: RCON_TYPE_EXEC, body: 'ListPlayers' });
  });

  it('parses player counts and clean usernames for Ark ASA, Factorio, Minecraft, Project Zomboid, and Rust RCON responses', () => {
    const asaOutput = '0. Alex, 00024a8bc1234\n1. Jordan, 00024a8bc9999\n';
    // With listPlayersNameRegex (as configured in ark-survival-ascended.yaml), strips index and EOS ID
    expect(
      parseRconPlayerCount(asaOutput, {
        listPlayersPattern: '^\\d+\\.\\s+([^,]+),',
        listPlayersNameRegex: '^\\d+\\.\\s+([^,]+),',
      })
    ).toEqual({
      count: 2,
      players: ['Alex', 'Jordan'],
    });

    // Without capture group, falls back to raw matched lines
    expect(
      parseRconPlayerCount(asaOutput, { listPlayersPattern: '^\\d+\\.\\s+.+,' })
    ).toEqual({
      count: 2,
      players: ['0. Alex, 00024a8bc1234', '1. Jordan, 00024a8bc9999'],
    });

    expect(
      parseRconPlayerCount('No Players Connected', {
        listPlayersPattern: '^\\d+\\.\\s+([^,]+),',
        listPlayersNameRegex: '^\\d+\\.\\s+([^,]+),',
      })
    ).toEqual({ count: 0, players: [] });

    // Factorio /players online response (with optional "(online)" suffix)
    expect(
      parseRconPlayerCount(
        'Online players (3):\n  Engineer1 (online)\n  Engineer2 (online)\n  Engineer3',
        {
          listPlayersCountRegex: 'Online players \\((\\d+)\\)',
          listPlayersNameRegex: '^\\s+(.+?)(?:\\s+\\(online\\))?$',
        }
      )
    ).toEqual({ count: 3, players: ['Engineer1', 'Engineer2', 'Engineer3'] });

    expect(
      parseRconPlayerCount('Online players (0):\n', {
        listPlayersCountRegex: 'Online players \\((\\d+)\\)',
        listPlayersNameRegex: '^\\s+(.+?)(?:\\s+\\(online\\))?$',
      })
    ).toEqual({ count: 0, players: [] });

    // Minecraft RCON `list` command comma-separated fallback extraction
    expect(
      parseRconPlayerCount('There are 4 of a max of 20 players online: Alex, Jordan, Sam, Riley', {
        listPlayersCountRegex: 'There are (\\d+) of a max',
      })
    ).toEqual({ count: 4, players: ['Alex', 'Jordan', 'Sam', 'Riley'] });

    expect(
      parseRconPlayerCount('There are 0 of a max of 20 players online:', {
        listPlayersCountRegex: 'There are (\\d+) of a max',
      })
    ).toEqual({ count: 0, players: [] });

    // Project Zomboid RCON `players` command
    expect(
      parseRconPlayerCount('Players connected (2):\n-Strider\n-USFriend\n', {
        listPlayersCountRegex: 'Players connected \\((\\d+)\\)',
        listPlayersNameRegex: '^-([A-Za-z0-9_ .-]+)$',
      })
    ).toEqual({ count: 2, players: ['Strider', 'USFriend'] });

    // Rust RCON `status` command
    const rustStatus = [
      'hostname: ServerForge Rust',
      'version : 2540 secure (secure mode enabled, connected to Steam3)',
      'map     : Procedural Map',
      'players : 2 (20 max) (0 queued) (0 joining)',
      '',
      'id                name            ping connected addr',
      '76561198000000001 "Strider"       18ms 452s      192.168.1.50:55123 0.0 0',
      '76561198000000002 "RaiderTwo"     64ms 120s      203.0.113.10:49100 0.0 0',
    ].join('\n');
    expect(
      parseRconPlayerCount(rustStatus, {
        listPlayersCountRegex: 'players\\s*:\\s*(\\d+)',
        listPlayersNameRegex: '^\\d{17}\\s+"([^"]+)"',
      })
    ).toEqual({ count: 2, players: ['Strider', 'RaiderTwo'] });
  });

  it('parses Steam Source A2S_INFO response packets cleanly', () => {
    const packet = Buffer.concat([
      Buffer.from([0xff, 0xff, 0xff, 0xff, 0x49, 0x11]),
      Buffer.from('ServerForge Valheim\0', 'utf8'),
      Buffer.from('Midgard\0', 'utf8'),
      Buffer.from('valheim\0', 'utf8'),
      Buffer.from('Valheim\0', 'utf8'),
      Buffer.from([0x6c, 0xd8]), // appId uint16LE
      Buffer.from([3, 10, 0]), // players=3, maxPlayers=10, bots=0
    ]);
    expect(parseA2sInfoPacket(packet)).toEqual({
      name: 'ServerForge Valheim',
      map: 'Midgard',
      folder: 'valheim',
      game: 'Valheim',
      appId: 0xd86c,
      players: 3,
      maxPlayers: 10,
      bots: 0,
    });
    expect(parseA2sInfoPacket(Buffer.from([0x00, 0x01]))).toBeNull();
  });

  it('encodes and decodes Minecraft VarInts accurately', () => {
    for (const value of [0, 1, 127, 128, 765, 25565, 2097151]) {
      const encoded = writeVarInt(value);
      const decoded = readVarInt(encoded, 0);
      expect(decoded?.value).toBe(value);
      expect(decoded?.bytesRead).toBe(encoded.length);
    }
  });

  it('splits Windows/Linux launch arguments while preserving quoted strings', () => {
    const args = splitArgs('TheIsland_WP?SessionName="My Dino Server" -WinLiveMaxPlayers=10 -NoBattlEye');
    expect(args).toEqual([
      'TheIsland_WP?SessionName=My Dino Server',
      '-WinLiveMaxPlayers=10',
      '-NoBattlEye',
    ]);
  });
});
