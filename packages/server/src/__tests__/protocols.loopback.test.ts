import dgram from 'node:dgram';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { querySourceA2sInfo } from '../query/a2s-query.js';
import { queryMinecraftSlp, readVarInt, writeVarInt } from '../query/minecraft-slp.js';
import { queryPalworldRestPlayers, saveAndShutdownPalworldRest } from '../query/palworld-rest.js';
import { QueryService } from '../query/query-service.js';
import {
  decodeRconPackets,
  encodeRconPacket,
  RCON_TYPE_AUTH,
  RCON_TYPE_AUTH_RESPONSE,
  RCON_TYPE_EXEC,
  RCON_TYPE_RESPONSE,
  sendSourceRconCommand,
} from '../query/rcon-client.js';
import { querySatisfactoryLightweight } from '../query/satisfactory-query.js';

describe('Loopback Game Query & Control Protocols (TCP / UDP / HTTP)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  describe('Source RCON (TCP)', () => {
    async function startStubRconServer(validPassword: string, handler: (cmd: string) => string[]) {
      const server = net.createServer((socket) => {
        let buf: Buffer = Buffer.alloc(0);
        let authed = false;
        socket.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          const { packets, remainder } = decodeRconPackets(buf);
          buf = remainder;
          for (const pkt of packets) {
            if (pkt.type === RCON_TYPE_AUTH) {
              if (pkt.body === validPassword) {
                authed = true;
                socket.write(encodeRconPacket(pkt.id, RCON_TYPE_AUTH_RESPONSE, ''));
              } else {
                socket.write(encodeRconPacket(-1, RCON_TYPE_AUTH_RESPONSE, ''));
              }
            } else if (pkt.type === RCON_TYPE_EXEC && authed) {
              for (const part of handler(pkt.body)) {
                socket.write(encodeRconPacket(pkt.id, RCON_TYPE_RESPONSE, part));
              }
            }
          }
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const { port } = server.address() as AddressInfo;
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      return port;
    }

    it('authenticates and reassembles multi-packet RCON command responses', async () => {
      const port = await startStubRconServer('secret-rcon', (cmd) => {
        if (cmd === 'list') {
          return ['There are 2 of a max of 20 players online: ', 'Alex, Steve'];
        }
        return [`Executed: ${cmd}`];
      });

      const reply = await sendSourceRconCommand({
        host: '127.0.0.1',
        port,
        password: 'secret-rcon',
        command: 'list',
      });
      expect(reply).toBe('There are 2 of a max of 20 players online: Alex, Steve');
    });

    it('rejects with authentication error on invalid password', async () => {
      const port = await startStubRconServer('correct-pass', () => ['ok']);
      await expect(
        sendSourceRconCommand({
          host: '127.0.0.1',
          port,
          password: 'wrong-pass',
          command: 'list',
        })
      ).rejects.toThrow(/authentication failed/i);
    });

    it('times out cleanly when RCON server stops responding', async () => {
      const sockets = new Set<net.Socket>();
      const silentServer = net.createServer((sock) => {
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
      });
      await new Promise<void>((resolve) => silentServer.listen(0, '127.0.0.1', () => resolve()));
      const { port } = silentServer.address() as AddressInfo;
      cleanups.push(async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((resolve) => silentServer.close(() => resolve()));
      });

      await expect(
        sendSourceRconCommand({
          host: '127.0.0.1',
          port,
          password: 'any',
          command: 'list',
          timeoutMs: 150,
        })
      ).rejects.toThrow(/timeout/i);
    });
  });

  describe('Minecraft Server List Ping (TCP VarInt)', () => {
    it('completes handshake + status request and parses online players & version', async () => {
      const server = net.createServer((socket) => {
        let received = Buffer.alloc(0);
        socket.on('data', (chunk) => {
          received = Buffer.concat([received, chunk]);
          // Validate we received at least the handshake VarInt frame
          const firstLen = readVarInt(received, 0);
          if (!firstLen || received.length < firstLen.bytesRead + firstLen.value + 2) return;

          const json = JSON.stringify({
            version: { name: 'Paper 1.21.4', protocol: 769 },
            players: {
              max: 20,
              online: 2,
              sample: [
                { name: 'Notch', id: '069a79f4-44e9-4726-a5be-fca90e38aaf5' },
                { name: 'Jeb_', id: '853c80ef-3c37-49fd-aa49-938b674adae6' },
              ],
            },
          });
          const jsonBuf = Buffer.from(json, 'utf8');
          const body = Buffer.concat([writeVarInt(0x00), writeVarInt(jsonBuf.length), jsonBuf]);
          const frame = Buffer.concat([writeVarInt(body.length), body]);
          socket.write(frame);
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const { port } = server.address() as AddressInfo;
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

      const res = await queryMinecraftSlp('127.0.0.1', port, 2000);
      expect(res).toEqual({
        online: 2,
        max: 20,
        players: ['Notch', 'Jeb_'],
        version: 'Paper 1.21.4',
      });
    });
  });

  describe('Palworld REST API (HTTP)', () => {
    it('queries players with Basic Auth and executes save + shutdown endpoints', async () => {
      const calls: Array<{ method: string; url: string; auth?: string; body?: string }> = [];
      const expectedAuth = `Basic ${Buffer.from('admin:pal-secret').toString('base64')}`;

      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          calls.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });

          if (req.headers.authorization !== expectedAuth) {
            res.writeHead(401);
            res.end('Unauthorized');
            return;
          }
          if (req.url === '/v1/api/players') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ players: [{ name: 'PalTamer1' }, { name: 'PalTamer2' }] }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const { port } = server.address() as AddressInfo;
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

      const players = await queryPalworldRestPlayers({
        host: '127.0.0.1',
        port,
        password: 'pal-secret',
      });
      expect(players).toEqual({ count: 2, players: ['PalTamer1', 'PalTamer2'] });

      await expect(
        queryPalworldRestPlayers({ host: '127.0.0.1', port, password: 'wrong' })
      ).rejects.toThrow(/HTTP 401/);

      await saveAndShutdownPalworldRest({
        host: '127.0.0.1',
        port,
        password: 'pal-secret',
        waittimeSeconds: 3,
      });

      const urls = calls.map((c) => `${c.method} ${c.url}`);
      expect(urls).toContain('POST /v1/api/save');
      expect(urls).toContain('POST /v1/api/shutdown');
      const shutdownCall = calls.find((c) => c.url === '/v1/api/shutdown');
      expect(JSON.parse(shutdownCall!.body!).waittime).toBe(3);
    });
  });

  describe('Satisfactory Lightweight Query (UDP)', () => {
    it('parses PollServerState UDP response and handles timeouts', async () => {
      const udpServer = dgram.createSocket('udp4');
      udpServer.on('message', (msg, rinfo) => {
        if (msg.length >= 13 && msg.readUInt16LE(0) === 0xf6d5 && msg.readUInt8(2) === 0) {
          const reply = Buffer.alloc(14);
          reply.writeUInt16LE(0xf6d5, 0);
          reply.writeUInt8(1, 2); // ServerStateResponse
          reply.writeUInt8(1, 3);
          reply.writeUInt8(3, 12); // GameRunning = 3
          reply.writeUInt8(1, 13);
          udpServer.send(reply, rinfo.port, rinfo.address);
        }
      });

      await new Promise<void>((resolve) => udpServer.bind(0, '127.0.0.1', () => resolve()));
      const { port } = udpServer.address();
      cleanups.push(() => new Promise<void>((resolve) => udpServer.close(() => resolve())));

      const res = await querySatisfactoryLightweight('127.0.0.1', port, 1500);
      expect(res).toEqual({ online: true, serverState: 3 });

      // Silent UDP socket should time out cleanly
      const silentUdp = dgram.createSocket('udp4');
      await new Promise<void>((resolve) => silentUdp.bind(0, '127.0.0.1', () => resolve()));
      const silentPort = silentUdp.address().port;
      cleanups.push(() => new Promise<void>((resolve) => silentUdp.close(() => resolve())));

      await expect(querySatisfactoryLightweight('127.0.0.1', silentPort, 150)).rejects.toThrow(/timeout/i);
    });
  });

  describe('Steam Source A2S_INFO Query (UDP with S2C_CHALLENGE) & RCON rconPortKey Fallback', () => {
    it('completes A2S_INFO 0x41 challenge handshake over real UDP loopback', async () => {
      const challengeToken = Buffer.from([0x12, 0x34, 0x56, 0x78]);
      const udpServer = dgram.createSocket('udp4');
      udpServer.on('message', (msg, rinfo) => {
        if (msg.length < 25 || msg.readInt32LE(0) !== -1 || msg[4] !== 0x54) return;
        // First request (no challenge) -> send 0x41 S2C_CHALLENGE
        if (msg.length === 25) {
          const chall = Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff, 0x41]), challengeToken]);
          udpServer.send(chall, rinfo.port, rinfo.address);
          return;
        }
        // Second request with matching 4-byte challenge -> send 0x49 A2S_INFO
        if (msg.length === 29 && msg.subarray(25, 29).equals(challengeToken)) {
          const info = Buffer.concat([
            Buffer.from([0xff, 0xff, 0xff, 0xff, 0x49, 0x11]),
            Buffer.from('ServerForge V Rising\0', 'utf8'),
            Buffer.from('Vardoran\0', 'utf8'),
            Buffer.from('vrising\0', 'utf8'),
            Buffer.from('V Rising\0', 'utf8'),
            Buffer.from([0x80, 0x06]),
            Buffer.from([4, 10, 0]),
          ]);
          udpServer.send(info, rinfo.port, rinfo.address);
        }
      });

      await new Promise<void>((resolve) => udpServer.bind(0, '127.0.0.1', () => resolve()));
      const { port } = udpServer.address();
      cleanups.push(() => new Promise<void>((resolve) => udpServer.close(() => resolve())));

      const res = await querySourceA2sInfo('127.0.0.1', port, 1500);
      expect(res.players).toBe(4);
      expect(res.maxPlayers).toBe(10);
      expect(res.name).toBe('ServerForge V Rising');
    });

    it('QueryService.queryPlayers falls back to rconPortKey when portKey is omitted (Project Zomboid)', async () => {
      const server = net.createServer((socket) => {
        let buffer: Buffer = Buffer.alloc(0);
        socket.on('data', (chunk) => {
          buffer = Buffer.concat([buffer, chunk]);
          const { packets, remainder } = decodeRconPackets(buffer);
          buffer = remainder;
          for (const pkt of packets) {
            if (pkt.type === RCON_TYPE_AUTH) {
              socket.write(encodeRconPacket(pkt.id, RCON_TYPE_AUTH_RESPONSE, ''));
            } else if (pkt.type === RCON_TYPE_EXEC && pkt.body === 'players') {
              socket.write(
                encodeRconPacket(pkt.id, RCON_TYPE_RESPONSE, 'Players connected (2):\n-Alice\n-Bob\n')
              );
            }
          }
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const { port } = server.address() as AddressInfo;
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

      const qs = new QueryService();
      const result = await qs.queryPlayers(
        {
          id: 'pz-test',
          slug: 'pz-test',
          name: 'PZ Test',
          gameId: 'project-zomboid',
          runtime: 'native',
          status: 'running',
          ports: { game: 16261, udp: 16262, rcon: port },
          config: { RCON_PASSWORD: 'secret', MAX_PLAYERS: 16 },
          memoryLimitMb: 8192,
          autoStart: false,
          autoRestartOnCrash: true,
          discordEnabled: true,
          containerId: null,
          externalDir: null,
          launchScript: null,
          lastError: null,
          lastCrash: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          lastStartedAt: null,
        } as any,
        {
          query: {
            protocol: 'rcon',
            rconPortKey: 'rcon',
            passwordField: 'RCON_PASSWORD',
            listPlayersCommand: 'players',
            listPlayersCountRegex: 'Players connected \\((\\d+)\\)',
            listPlayersNameRegex: '^-([A-Za-z0-9_ .-]+)$',
          },
        } as any
      );
      expect(result).toEqual({ playerCount: 2, maxPlayers: 16, players: ['Alice', 'Bob'] });
    });
  });
});
