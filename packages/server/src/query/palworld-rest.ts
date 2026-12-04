import type { PalworldLivePlayer, PalworldServerInfo } from '@serverforge/shared';

export interface PalworldRestAuthOptions {
  host: string;
  port: number;
  username?: string;
  password: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface PalworldPlayerInfo {
  name: string;
  accountName?: string;
  playerId?: string;
  userId?: string;
  ip?: string;
  ping?: number;
  location_x?: number;
  location_y?: number;
  level?: number;
  building_count?: number;
}

function buildBasicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

async function palworldRestFetch(
  options: PalworldRestAuthOptions,
  endpointPath: string,
  init: { method: 'GET' | 'POST'; body?: Record<string, unknown> }
): Promise<Response> {
  const fetchFn = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5000);
  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: buildBasicAuthHeader(options.username || 'admin', options.password),
    };
    let bodyStr: string | undefined;
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyStr = JSON.stringify(init.body);
    }
    const res = await fetchFn(`http://${options.host}:${options.port}${endpointPath}`, {
      method: init.method,
      headers,
      body: bodyStr,
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Palworld REST API ${endpointPath} returned HTTP ${res.status}${errText ? `: ${errText.slice(0, 140)}` : ''}`
      );
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

export async function getPalworldServerInfo(options: PalworldRestAuthOptions): Promise<PalworldServerInfo> {
  const res = await palworldRestFetch(options, '/v1/api/info', { method: 'GET' });
  const data = (await res.json()) as Partial<PalworldServerInfo>;
  return {
    version: String(data.version ?? ''),
    servername: String(data.servername ?? ''),
    description: String(data.description ?? ''),
    worldguid: data.worldguid ? String(data.worldguid) : undefined,
  };
}

export async function getPalworldRestPlayers(options: PalworldRestAuthOptions): Promise<PalworldLivePlayer[]> {
  const res = await palworldRestFetch(options, '/v1/api/players', { method: 'GET' });
  const data = (await res.json()) as { players?: PalworldPlayerInfo[] };
  return (data.players ?? [])
    .filter((p) => Boolean(p && (p.name || p.userId || p.playerId)))
    .map((p) => ({
      name: String(p.name ?? p.accountName ?? 'Unknown'),
      accountName: String(p.accountName ?? p.name ?? ''),
      playerId: String(p.playerId ?? ''),
      userId: String(p.userId ?? ''),
      ip: String(p.ip ?? ''),
      ping: Number(p.ping ?? 0) || 0,
      level: Number(p.level ?? 0) || 0,
      buildingCount: Number(p.building_count ?? 0) || 0,
      locationX: typeof p.location_x === 'number' ? p.location_x : undefined,
      locationY: typeof p.location_y === 'number' ? p.location_y : undefined,
    }));
}

export async function queryPalworldRestPlayers(options: PalworldRestAuthOptions): Promise<{
  count: number;
  players: string[];
}> {
  const detailed = await getPalworldRestPlayers(options);
  const players = detailed.map((p) => p.name).filter(Boolean);
  return { count: players.length, players };
}

export async function announcePalworldRest(options: PalworldRestAuthOptions, message: string): Promise<void> {
  const cleaned = message.replace(/[\r\n]+/g, ' ').trim();
  if (!cleaned) throw new Error('Broadcast message cannot be empty.');
  await palworldRestFetch(options, '/v1/api/announce', {
    method: 'POST',
    body: { message: cleaned },
  });
}

export async function kickPalworldRest(
  options: PalworldRestAuthOptions,
  userId: string,
  message = 'Kicked by server administrator.'
): Promise<void> {
  const cleanId = userId.trim();
  if (!cleanId) throw new Error('Player SteamID / userId is required.');
  await palworldRestFetch(options, '/v1/api/kick', {
    method: 'POST',
    body: { userid: cleanId, message },
  });
}

export async function banPalworldRest(
  options: PalworldRestAuthOptions,
  userId: string,
  message = 'Banned by server administrator.'
): Promise<void> {
  const cleanId = userId.trim();
  if (!cleanId) throw new Error('Player SteamID / userId is required.');
  await palworldRestFetch(options, '/v1/api/ban', {
    method: 'POST',
    body: { userid: cleanId, message },
  });
}

export async function savePalworldRest(options: PalworldRestAuthOptions): Promise<void> {
  await palworldRestFetch(
    { ...options, timeoutMs: options.timeoutMs ?? 10_000 },
    '/v1/api/save',
    { method: 'POST' }
  );
}

export async function shutdownPalworldRest(
  options: PalworldRestAuthOptions,
  waittimeSeconds = 10,
  message = 'ServerForge is saving and shutting down the server.'
): Promise<void> {
  await palworldRestFetch(
    { ...options, timeoutMs: options.timeoutMs ?? 10_000 },
    '/v1/api/shutdown',
    {
      method: 'POST',
      body: {
        waittime: Math.max(1, Math.min(300, Math.round(waittimeSeconds))),
        message,
      },
    }
  );
}

export async function saveAndShutdownPalworldRest(
  options: PalworldRestAuthOptions & { waittimeSeconds?: number }
): Promise<void> {
  await savePalworldRest(options);
  await shutdownPalworldRest(
    options,
    options.waittimeSeconds ?? 5,
    'ServerForge is saving and shutting down the server.'
  );
}
