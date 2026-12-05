import dgram from 'node:dgram';

export interface A2sInfoResult {
  name: string;
  map: string;
  folder: string;
  game: string;
  appId: number;
  players: number;
  maxPlayers: number;
  bots: number;
}

const A2S_INFO_HEADER = Buffer.concat([
  Buffer.from([0xff, 0xff, 0xff, 0xff, 0x54]),
  Buffer.from('Source Engine Query\0', 'ascii'),
]);

function readNullTerminatedUtf8(buf: Buffer, offset: number): { value: string; nextOffset: number } | null {
  if (offset >= buf.length) return null;
  const zeroIdx = buf.indexOf(0x00, offset);
  if (zeroIdx === -1) return null;
  return {
    value: buf.subarray(offset, zeroIdx).toString('utf8'),
    nextOffset: zeroIdx + 1,
  };
}

/**
 * Parses a Valve Source Engine `A2S_INFO` (`0x49`) response packet into server name,
 * map, player count, and max players. Returns `null` if the buffer is malformed.
 */
export function parseA2sInfoPacket(buf: Buffer): A2sInfoResult | null {
  // Minimum header: 4-byte 0xFFFFFFFF + 1-byte type (0x49) + 1-byte protocol version
  if (buf.length < 10) return null;
  if (buf.readInt32LE(0) !== -1) return null;
  if (buf[4] !== 0x49) return null;

  let offset = 6; // skip 4-byte header + 0x49 + protocol byte
  const nameRes = readNullTerminatedUtf8(buf, offset);
  if (!nameRes) return null;
  offset = nameRes.nextOffset;

  const mapRes = readNullTerminatedUtf8(buf, offset);
  if (!mapRes) return null;
  offset = mapRes.nextOffset;

  const folderRes = readNullTerminatedUtf8(buf, offset);
  if (!folderRes) return null;
  offset = folderRes.nextOffset;

  const gameRes = readNullTerminatedUtf8(buf, offset);
  if (!gameRes) return null;
  offset = gameRes.nextOffset;

  // Need 2-byte AppID + players (1) + maxPlayers (1) + bots (1)
  if (offset + 5 > buf.length) return null;
  const appId = buf.readUInt16LE(offset);
  offset += 2;
  const players = buf[offset];
  const maxPlayers = buf[offset + 1];
  const bots = buf[offset + 2];

  return {
    name: nameRes.value,
    map: mapRes.value,
    folder: folderRes.value,
    game: gameRes.value,
    appId,
    players,
    maxPlayers,
    bots,
  };
}

/**
 * Queries a Valve Source / Steam A2S_INFO UDP query port (used by Valheim, V Rising, Rust, etc.),
 * automatically completing the modern 4-byte `S2C_CHALLENGE` (`0x41`) handshake when requested.
 */
export function querySourceA2sInfo(
  host: string,
  port: number,
  timeoutMs = 3000
): Promise<A2sInfoResult> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    let challengeRetried = false;

    const finish = (err: Error | null, res?: A2sInfoResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // ignore close error
      }
      if (err) reject(err);
      else resolve(res!);
    };

    const timer = setTimeout(() => {
      finish(new Error(`A2S_INFO UDP query to ${host}:${port} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.on('error', (err) => finish(err));

    socket.on('message', (msg) => {
      if (msg.length >= 9 && msg.readInt32LE(0) === -1 && msg[4] === 0x41) {
        if (challengeRetried) {
          finish(new Error('A2S_INFO server rejected challenge response'));
          return;
        }
        challengeRetried = true;
        const challenge = msg.subarray(5, 9);
        const retryPacket = Buffer.concat([A2S_INFO_HEADER, challenge]);
        socket.send(retryPacket, port, host, (sendErr) => {
          if (sendErr) finish(sendErr);
        });
        return;
      }

      const parsed = parseA2sInfoPacket(msg);
      if (!parsed) {
        finish(new Error(`Invalid A2S_INFO response from ${host}:${port}`));
        return;
      }
      finish(null, parsed);
    });

    socket.send(A2S_INFO_HEADER, port, host, (err) => {
      if (err) finish(err);
    });
  });
}
