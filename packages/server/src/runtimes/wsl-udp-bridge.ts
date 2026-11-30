import dgram from 'node:dgram';
import os from 'node:os';
import { defaultWslExec, type WslExecFn } from './factorio-helper.js';

export interface WslUdpTargetResolution {
  targetHost: string;
  mode: 'mirrored' | 'nat';
}

export interface WslUdpBridgeOptions {
  publicPort: number;
  internalPort: number;
  targetHost: string;
  mode: 'mirrored' | 'nat';
  bindHost?: string;
  lanBroadcastPort?: number;
  onLog?: (line: string) => void;
}

interface PeerEntry {
  sock: dgram.Socket;
  lastSeenMs: number;
}

const MAX_PEERS = 512;
const PEER_IDLE_TIMEOUT_MS = 120_000;
const PEER_SWEEP_INTERVAL_MS = 30_000;

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return null;
  }
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function uint32ToIpv4(num: number): string {
  return [(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255].join('.');
}

/**
 * Returns all non-internal IPv4 addresses assigned to the host OS.
 */
export function getHostIpv4Addresses(): Set<string> {
  const ips = new Set<string>();
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && entry.address) {
        ips.add(entry.address);
      }
    }
  }
  return ips;
}

/**
 * Computes directed LAN broadcast addresses for every active non-internal IPv4 interface
 * (e.g. `192.168.1.255`) plus global `255.255.255.255`.
 */
export function computeLanBroadcastAddresses(): string[] {
  const targets = new Set<string>(['255.255.255.255']);
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal || !entry.address || !entry.netmask) continue;
      const ipInt = ipv4ToUint32(entry.address);
      const maskInt = ipv4ToUint32(entry.netmask);
      if (ipInt === null || maskInt === null) continue;
      const bcast = ((ipInt | (~maskInt >>> 0)) >>> 0);
      targets.add(uint32ToIpv4(bcast));
    }
  }
  return [...targets];
}

/**
 * Picks a free local UDP port distinct from `publicPort` for the WSL2 backend process to bind on,
 * avoiding port conflicts with the Windows-side `WslUdpBridge` in mirrored networking mode.
 */
export async function pickInternalUdpPort(publicPort: number): Promise<number> {
  const preferred = publicPort < 55000 ? publicPort + 10000 : publicPort - 10000;

  const tryBind = (port: number): Promise<number | null> =>
    new Promise((resolve) => {
      const sock = dgram.createSocket('udp4');
      sock.once('error', () => {
        try {
          sock.close();
        } catch {
          // ignore
        }
        resolve(null);
      });
      sock.bind(port, '127.0.0.1', () => {
        const assigned = sock.address().port;
        sock.close(() => resolve(assigned));
      });
    });

  if (preferred > 1024 && preferred < 65535 && preferred !== publicPort) {
    const ok = await tryBind(preferred);
    if (ok !== null) return ok;
  }

  const ephemeral = await tryBind(0);
  if (ephemeral !== null && ephemeral !== publicPort) {
    return ephemeral;
  }
  return preferred > 1024 && preferred < 65535 ? preferred : 44197;
}

/**
 * Determines the best host-to-WSL2 UDP destination address:
 * - In WSL2 `mirrored` networking mode (WSL shares Windows NIC IPv4s): uses `127.0.0.1`
 *   (always allowed by Hyper-V Firewall via `AllowLocalhost=True` with zero admin rules).
 * - In WSL2 `nat` networking mode (WSL has a private `172.x.x.x` vEthernet IP): uses that WSL IP directly.
 */
export async function resolveWslUdpTargetHost(
  distro: string | null,
  options: { execWsl?: WslExecFn; hostIps?: Set<string> } = {}
): Promise<WslUdpTargetResolution> {
  const execWsl = options.execWsl ?? defaultWslExec;
  const hostIps = options.hostIps ?? getHostIpv4Addresses();
  const args = distro ? ['-d', distro, '-e', 'sh', '-c', 'hostname -I'] : ['-e', 'sh', '-c', 'hostname -I'];

  try {
    const res = await execWsl('wsl.exe', args, 5000);
    if (res.exitCode === 0 && res.stdout) {
      const wslIpv4s = res.stdout
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(token) && !token.startsWith('127.'));

      if (wslIpv4s.some((ip) => hostIps.has(ip))) {
        return { targetHost: '127.0.0.1', mode: 'mirrored' };
      }
      if (wslIpv4s.length > 0) {
        return { targetHost: wslIpv4s[0], mode: 'nat' };
      }
    }
  } catch {
    // Fall back to loopback
  }

  return { targetHost: '127.0.0.1', mode: 'mirrored' };
}

/**
 * Replaces the 2-byte `fromPort` occurrence (LE first, then BE) inside a small LAN discovery packet
 * with `toPort`. Returns null if `fromPort` is not present (preventing self-relay loops).
 */
export function rewritePortBytesInPayload(payload: Buffer, fromPort: number, toPort: number): Buffer | null {
  if (fromPort === toPort || payload.length < 2) return null;

  const fromLe = Buffer.allocUnsafe(2);
  fromLe.writeUInt16LE(fromPort, 0);
  const idxLe = payload.indexOf(fromLe);
  if (idxLe !== -1) {
    const next = Buffer.from(payload);
    next.writeUInt16LE(toPort, idxLe);
    return next;
  }

  const fromBe = Buffer.allocUnsafe(2);
  fromBe.writeUInt16BE(fromPort, 0);
  const idxBe = payload.indexOf(fromBe);
  if (idxBe !== -1) {
    const next = Buffer.from(payload);
    next.writeUInt16BE(toPort, idxBe);
    return next;
  }

  return null;
}

/**
 * Lightweight native Windows UDP bridge for WSL2-hosted game servers (e.g. Factorio).
 *
 * Binds directly on Windows (`0.0.0.0:<publicPort>`) and relays each client's UDP datagrams 1:1
 * through a dedicated per-peer socket to the WSL2 process (`127.0.0.1:<internalPort>` in mirrored mode,
 * or `<wslVmIp>:<internalPort>` in NAT mode). This completely bypasses Windows 11's Hyper-V Firewall
 * (`DefaultInboundAction=Block`) so LAN and WAN players can connect immediately without Hyper-V rules.
 */
export class WslUdpBridge {
  private frontend: dgram.Socket | null = null;
  private lanListener: dgram.Socket | null = null;
  private lanSender: dgram.Socket | null = null;
  private readonly peers = new Map<string, PeerEntry>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private boundPublicPort = 0;

  constructor(private readonly options: WslUdpBridgeOptions) {}

  get publicPort(): number {
    return this.boundPublicPort || this.options.publicPort;
  }

  get internalPort(): number {
    return this.options.internalPort;
  }

  get targetHost(): string {
    return this.options.targetHost;
  }

  async start(): Promise<{ publicPort: number; internalPort: number; targetHost: string; mode: 'mirrored' | 'nat' }> {
    if (this.closed) {
      throw new Error('WslUdpBridge has already been closed.');
    }

    const bindHost = this.options.bindHost ?? '0.0.0.0';
    const frontend = dgram.createSocket('udp4');
    this.frontend = frontend;

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        reject(err);
      };
      frontend.once('error', onErr);
      frontend.bind(this.options.publicPort, bindHost, () => {
        frontend.off('error', onErr);
        this.boundPublicPort = frontend.address().port;
        resolve();
      });
    });

    frontend.on('error', (err) => {
      this.options.onLog?.(`[Factorio] UDP bridge socket error: ${err.message}`);
    });

    frontend.on('message', (msg, rinfo) => {
      if (this.closed) return;
      const key = `${rinfo.address}:${rinfo.port}`;
      let entry = this.peers.get(key);

      if (!entry) {
        if (this.peers.size >= MAX_PEERS) {
          let oldestKey: string | null = null;
          let oldestMs = Infinity;
          for (const [k, v] of this.peers.entries()) {
            if (v.lastSeenMs < oldestMs) {
              oldestMs = v.lastSeenMs;
              oldestKey = k;
            }
          }
          if (oldestKey) {
            this.removePeer(oldestKey);
          }
        }

        const peerSock = dgram.createSocket('udp4');
        entry = { sock: peerSock, lastSeenMs: Date.now() };
        this.peers.set(key, entry);

        peerSock.on('message', (reply) => {
          if (this.closed || !this.frontend) return;
          if (entry) entry.lastSeenMs = Date.now();
          this.frontend.send(reply, rinfo.port, rinfo.address, () => {
            // ignore transient UDP send errors
          });
        });

        peerSock.on('error', () => {
          this.removePeer(key);
        });
      } else {
        entry.lastSeenMs = Date.now();
      }

      entry.sock.send(msg, this.options.internalPort, this.options.targetHost, () => {
        // ignore transient UDP send errors
      });
    });

    this.sweepTimer = setInterval(() => {
      const cutoff = Date.now() - PEER_IDLE_TIMEOUT_MS;
      for (const [k, v] of this.peers.entries()) {
        if (v.lastSeenMs < cutoff) {
          this.removePeer(k);
        }
      }
    }, PEER_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();

    this.options.onLog?.(
      `[Factorio] Windows UDP bridge active: ${bindHost}:${this.boundPublicPort} -> ${this.options.targetHost}:${this.options.internalPort} (WSL2 ${this.options.mode} mode).`
    );

    return {
      publicPort: this.boundPublicPort,
      internalPort: this.options.internalPort,
      targetHost: this.options.targetHost,
      mode: this.options.mode,
    };
  }

  /**
   * Best-effort LAN discovery broadcast rewriter on UDP 34196:
   * catches Factorio's local broadcast advertising `internalPort`, swaps the 2-byte port to `publicPort`,
   * and rebroadcasts onto the Windows LAN subnet so clients find the server under Browse LAN Games.
   */
  async startLanBroadcastRelay(): Promise<boolean> {
    if (this.closed || this.lanListener) return false;
    const broadcastPort = this.options.lanBroadcastPort ?? 34196;

    try {
      const listener = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      const sender = dgram.createSocket('udp4');

      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.bind(broadcastPort, '0.0.0.0', () => {
          listener.off('error', reject);
          resolve();
        });
      });

      await new Promise<void>((resolve, reject) => {
        sender.once('error', reject);
        sender.bind(0, '0.0.0.0', () => {
          sender.off('error', reject);
          try {
            sender.setBroadcast(true);
          } catch {
            // ignore
          }
          resolve();
        });
      });

      const localIps = getHostIpv4Addresses();
      localIps.add('127.0.0.1');
      localIps.add(this.options.targetHost);
      const broadcastTargets = computeLanBroadcastAddresses();

      listener.on('error', () => {
        // non-fatal best-effort relay
      });
      sender.on('error', () => {
        // non-fatal best-effort relay
      });

      listener.on('message', (msg, rinfo) => {
        if (this.closed || msg.length < 2 || msg.length > 256) return;
        if (!localIps.has(rinfo.address)) return;
        const rewritten = rewritePortBytesInPayload(msg, this.options.internalPort, this.publicPort);
        if (!rewritten) return;
        for (const target of broadcastTargets) {
          sender.send(rewritten, broadcastPort, target, () => {
            // ignore transient broadcast errors
          });
        }
      });

      this.lanListener = listener;
      this.lanSender = sender;
      return true;
    } catch {
      return false;
    }
  }

  private removePeer(key: string): void {
    const entry = this.peers.get(key);
    if (!entry) return;
    this.peers.delete(key);
    try {
      entry.sock.close();
    } catch {
      // ignore
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;

    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const key of [...this.peers.keys()]) {
      this.removePeer(key);
    }
    for (const sock of [this.frontend, this.lanListener, this.lanSender]) {
      if (sock) {
        try {
          sock.close();
        } catch {
          // ignore
        }
      }
    }
    this.frontend = null;
    this.lanListener = null;
    this.lanSender = null;
  }
}
