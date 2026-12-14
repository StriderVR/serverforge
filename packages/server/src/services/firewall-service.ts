import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ConnectionModeKind,
  FirewallApplyResult,
  FirewallPortStatus,
  FirewallRemoveResult,
  FirewallStatus,
  GameTemplate,
  PortProtocol,
  ServerInstance,
  WindowsNetworkProfileKind,
} from '@serverforge/shared';
import { encodePowerShellCommand } from './import-service.js';

export interface FirewallExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type FirewallExecFn = (
  file: string,
  args: string[],
  timeoutMs?: number
) => Promise<FirewallExecResult>;

export interface FirewallServiceOptions {
  platform?: NodeJS.Platform;
  tmpDir?: string;
  execImpl?: FirewallExecFn;
  disableOsExec?: boolean;
}

export interface ResolvedInstancePort {
  key: string;
  label: string;
  port: number;
  defaultPort: number;
  protocol: PortProtocol;
  internalOnly: boolean;
  primary: boolean;
  requiredForWan?: boolean;
  relativeToPrimaryOffset?: number;
  alternatePortHint?: number;
  notes?: string;
}

/**
 * Resolves whether an instance uses Direct WAN connection, an invite relay (Windrose),
 * or PlayFab crossplay relay (Valheim).
 */
export function getInstanceConnectionMode(
  instance: ServerInstance,
  _template?: GameTemplate | null
): ConnectionModeKind {
  if (instance.gameId === 'windrose') {
    const raw = String(instance.config.CONNECTION_MODE ?? 'invite').trim().toLowerCase();
    return raw === 'direct' ? 'direct' : 'invite_code';
  }
  if (instance.gameId === 'valheim') {
    const raw = instance.config.CROSSPLAY;
    const enabled = raw === true || String(raw ?? '').trim().toLowerCase() === 'true';
    return enabled ? 'crossplay' : 'direct';
  }
  return 'direct';
}

const SAFE_LABEL_RE = /[^a-zA-Z0-9 _()-]/g;

/**
 * Strictly sanitizes any label embedded into Windows Firewall rule display names
 * or PowerShell scripts so arbitrary characters can never break out or inject commands.
 */
export function sanitizeFirewallLabel(raw: string): string {
  const cleaned = raw.replace(SAFE_LABEL_RE, '').replace(/\s+/g, ' ').trim();
  return (cleaned || 'server').slice(0, 60);
}

/**
 * Escapes a string for safe embedding inside a single-quoted PowerShell literal ('...').
 * In PowerShell, single-quoted strings treat $, `, and " literally; only ' needs doubling.
 */
export function escapePsSingleQuoted(raw: string): string {
  return raw.replace(/'/g, "''");
}

export function validatePortNumber(port: number): number {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid port number: ${port}. Must be an integer between 1024 and 65535.`);
  }
  return port;
}

export function buildManagedRulePrefix(slug: string): string {
  return `ServerForge - ${sanitizeFirewallLabel(slug)}`;
}

/**
 * Resolves all configured ports for an instance using its game template metadata.
 */
export function resolveInstancePorts(
  instance: ServerInstance,
  template: GameTemplate | null
): ResolvedInstancePort[] {
  const resolved: ResolvedInstancePort[] = [];
  const seen = new Set<string>();
  const connectionMode = getInstanceConnectionMode(instance, template);

  for (const spec of template?.ports ?? []) {
    const port = instance.ports[spec.key] ?? spec.defaultPort;
    let requiredForWan = spec.requiredForWan;
    if (instance.gameId === 'windrose' && spec.key === 'game') {
      requiredForWan = connectionMode === 'direct';
    } else if (instance.gameId === 'valheim' && !spec.internalOnly && connectionMode === 'crossplay') {
      requiredForWan = false;
    }

    resolved.push({
      key: spec.key,
      label: spec.label,
      port,
      defaultPort: spec.defaultPort,
      protocol: spec.protocol,
      internalOnly: Boolean(spec.internalOnly),
      primary: Boolean(spec.primary),
      requiredForWan,
      relativeToPrimaryOffset: spec.relativeToPrimaryOffset,
      alternatePortHint: spec.alternatePortHint,
      notes: spec.notes,
    });
    seen.add(spec.key);
  }

  for (const [key, port] of Object.entries(instance.ports)) {
    if (seen.has(key)) continue;
    const isInternal = key === 'rcon' || key === 'rest';
    resolved.push({
      key,
      label: key.toUpperCase(),
      port,
      defaultPort: port,
      protocol: 'tcp',
      internalOnly: isInternal,
      primary: key === 'game',
    });
  }

  return resolved;
}

/**
 * Returns ONLY external-facing ports (!internalOnly).
 * Internal management ports (RCON, Palworld REST, etc.) are strictly excluded so
 * ServerForge never opens them in Windows Firewall or router forwarding guides.
 */
export function getExternalPortSpecs(
  instance: ServerInstance,
  template: GameTemplate | null
): ResolvedInstancePort[] {
  return resolveInstancePorts(instance, template).filter((p) => !p.internalOnly);
}

/**
 * Returns ONLY active external-facing ports required or usable for this instance's current
 * connection mode. Skips Windrose ports in invite_code relay mode; filters out optional
 * (`requiredForWan === false`) ports when `includeOptional` is false.
 */
export function getActiveExternalPortSpecs(
  instance: ServerInstance,
  template: GameTemplate | null,
  options: { includeOptional?: boolean } = {}
): ResolvedInstancePort[] {
  const mode = getInstanceConnectionMode(instance, template);
  const external = resolveInstancePorts(instance, template).filter((p) => !p.internalOnly);
  if (instance.gameId === 'windrose' && mode === 'invite_code') {
    return [];
  }
  if (options.includeOptional === false) {
    return external.filter((p) => p.requiredForWan !== false);
  }
  return external;
}

/**
 * Returns ONLY internal management ports (internalOnly === true, such as RCON or REST API).
 */
export function getInternalPortSpecs(
  instance: ServerInstance,
  template: GameTemplate | null
): ResolvedInstancePort[] {
  return resolveInstancePorts(instance, template).filter((p) => p.internalOnly);
}

const UNSAFE_WIN_PATH_RE = /[;$`'"|&<>\r\n\0]/;

/**
 * Validates and normalizes an absolute Windows `.exe` path so it can be safely embedded
 * in a single-quoted PowerShell `-Program '...'` parameter without command injection risk.
 */
export function sanitizeWindowsExecutablePath(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 320 || UNSAFE_WIN_PATH_RE.test(trimmed)) return null;
  const normalized = trimmed.replace(/\//g, '\\');
  if (!/^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\)/.test(normalized)) return null;
  if (!/\.exe$/i.test(normalized)) return null;
  return normalized;
}

/**
 * Resolves the concrete Windows server executable path on disk for an instance (if installed),
 * used to scope Windows Firewall inbound Allow rules strictly to that exact binary (`-Program`).
 */
export function resolveInstanceExecutablePath(
  serverDir: string,
  toolsDir: string,
  instance: ServerInstance,
  template: GameTemplate | null
): string | null {
  if (instance.runtime !== 'native') return null;

  const candidates: string[] = [];
  if (instance.gameId === 'satisfactory') {
    candidates.push(
      path.join(serverDir, 'Engine', 'Binaries', 'Win64', 'FactoryServer-Win64-Shipping-Cmd.exe'),
      path.join(serverDir, 'FactoryServer.exe')
    );
  } else if (instance.gameId === 'palworld') {
    candidates.push(
      path.join(serverDir, 'Pal', 'Binaries', 'Win64', 'PalServer-Win64-Shipping-Cmd.exe'),
      path.join(serverDir, 'Pal', 'Binaries', 'Win64', 'PalServer-Win64-Shipping-Test-Cmd.exe'),
      path.join(serverDir, 'PalServer.exe')
    );
  } else if (instance.gameId === 'ark-survival-ascended') {
    candidates.push(path.join(serverDir, 'ShooterGame', 'Binaries', 'Win64', 'ArkAscendedServer.exe'));
  } else if (instance.gameId === 'rust') {
    candidates.push(path.join(serverDir, 'RustDedicated.exe'));
  } else if (instance.gameId === 'windrose') {
    candidates.push(
      path.join(serverDir, 'R5', 'Binaries', 'Win64', 'WindroseServer-Win64-Shipping.exe'),
      path.join(serverDir, 'WindroseServer.exe')
    );
  } else if (instance.gameId === 'valheim') {
    candidates.push(path.join(serverDir, 'valheim_server.exe'));
  } else if (instance.gameId === 'v-rising') {
    candidates.push(path.join(serverDir, 'VRisingServer.exe'));
  } else if (instance.gameId === 'project-zomboid') {
    candidates.push(
      path.join(serverDir, 'jre64', 'bin', 'java.exe'),
      path.join(serverDir, 'ProjectZomboid64.exe')
    );
  } else if (instance.gameId === 'factorio') {
    candidates.push(path.join(serverDir, 'bin', 'x64', 'factorio.exe'));
    if (fs.existsSync(path.join(serverDir, 'bin', 'x64', 'factorio'))) {
      candidates.push(process.execPath);
    }
  } else if (
    instance.gameId === 'minecraft' ||
    instance.gameId === 'minecraft-curseforge' ||
    instance.gameId === 'minecraft-modrinth' ||
    instance.gameId === 'minecraft-custom'
  ) {
    const javaRoot = path.join(toolsDir, 'java');
    const tag = String(instance.config.JAVA_IMAGE_TAG ?? '').toLowerCase();
    const preferredMajor = tag.match(/java(\d+)/)?.[1];
    if (preferredMajor) {
      candidates.push(path.join(javaRoot, `jre-${preferredMajor}`, 'bin', 'java.exe'));
    }
    for (const major of ['25', '21', '17', '8']) {
      candidates.push(path.join(javaRoot, `jre-${major}`, 'bin', 'java.exe'));
    }
  } else if (template?.runtimes.native?.executableWindows?.toLowerCase().endsWith('.exe')) {
    candidates.push(path.join(serverDir, template.runtimes.native.executableWindows));
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const safe = sanitizeWindowsExecutablePath(path.resolve(candidate));
      if (safe) return safe;
    }
  }
  return null;
}

/**
 * Generates an idempotent, least-privilege Windows PowerShell script that:
 * 1. Removes stale ServerForge-managed rules for this instance (revoking old ports).
 * 2. Optionally switches the home network adapter from Public -> Private (when explicitly requested).
 * 3. Optionally silences interactive desktop firewall popups across Domain/Private/Public profiles
 *    (`NotifyOnListen False`), keeping Windows Defender Firewall 100% enabled with default-block inbound
 *    and opening zero ports on Public/Domain profiles.
 * 4. When an exact server `.exe` path is known, removes stale Windows auto-generated Inbound Block rules
 *    strictly matching that exact path and scopes Allow rules to BOTH `-Program` and `-LocalPort`; for Docker,
 *    removes stale Inbound Block rules blocking Docker Desktop / WSL2 port-forwarding binaries.
 * 5. Explicitly blocks inbound WAN/LAN access to `internalOnly` ports (RCON/REST) and never uses `-Profile Any` or `Public` for Allow rules.
 */
export function buildWindowsFirewallScript(
  instance: ServerInstance,
  template: GameTemplate | null,
  options: {
    switchProfileToPrivate?: boolean;
    profileName?: string | null;
    programPath?: string | null;
    suppressPopups?: boolean;
  } = {}
): string {
  const prefix = buildManagedRulePrefix(instance.slug);
  const externalPorts = getActiveExternalPortSpecs(instance, template, { includeOptional: true });
  const internalPorts = getInternalPortSpecs(instance, template);
  const safeProgram = sanitizeWindowsExecutablePath(options.programPath);
  const lines: string[] = [
    `# ServerForge Least-Privilege Windows Firewall Script`,
    `# Server: ${sanitizeFirewallLabel(instance.name)} (${sanitizeFirewallLabel(instance.slug)})`,
    `# Security: Scoped strictly to Private network profile; internal-only ports (RCON/REST) are explicitly blocked.`,
    `$ErrorActionPreference = 'Stop'`,
    ``,
    `# 1. Remove any previous ServerForge-managed rules for this server so old ports stay locked down`,
    `Get-NetFirewallRule -DisplayName '${escapePsSingleQuoted(prefix)}*' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue`,
    ``,
  ];

  if (options.switchProfileToPrivate && options.profileName) {
    const safeProfile = sanitizeFirewallLabel(options.profileName);
    lines.push(
      `# 2. Switch home network profile from Public to Private`,
      `Set-NetConnectionProfile -Name '${escapePsSingleQuoted(safeProfile)}' -NetworkCategory Private`,
      ``
    );
  }

  if (options.suppressPopups) {
    lines.push(
      `# Silence interactive Windows Firewall desktop popups across all profiles (Firewall stays ON, default-block inbound; zero Public/Domain ports opened)`,
      `Set-NetFirewallProfile -Profile Domain,Private,Public -NotifyOnListen False`,
      ``
    );
  }

  if (safeProgram) {
    const escapedProgram = escapePsSingleQuoted(safeProgram);
    lines.push(
      `# Remove any stale Windows auto-generated Inbound Block rules strictly matching this exact server binary`,
      `Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object { $_.Program -eq '${escapedProgram}' } | ForEach-Object { Get-NetFirewallRule -AssociatedNetFirewallApplicationFilter $_ -ErrorAction SilentlyContinue } | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' } | Remove-NetFirewallRule -ErrorAction SilentlyContinue`,
      ``
    );
  } else if (instance.runtime === 'docker') {
    lines.push(
      `# Remove any stale Windows auto-generated Inbound Block rules blocking Docker Desktop or WSL2 port forwarding`,
      `Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object { $_.Program -and ($_.Program -ilike '*\\com.docker.backend.exe' -or $_.Program -ilike '*\\vpnkit.exe' -or $_.Program -ilike '*\\wslrelay.exe' -or $_.Program -ilike '*\\Docker Desktop.exe' -or $_.Program -ilike '*\\com.docker.proxy.exe') } | ForEach-Object { Get-NetFirewallRule -AssociatedNetFirewallApplicationFilter $_ -ErrorAction SilentlyContinue } | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' } | Remove-NetFirewallRule -ErrorAction SilentlyContinue`,
      `Get-NetFirewallRule -Direction Inbound -Action Block -ErrorAction SilentlyContinue | Where-Object { ($_.DisplayName -notlike 'ServerForge - * BLOCK Internal*') -and ($_.DisplayName -ilike '*Docker Desktop*' -or $_.DisplayName -ilike '*com.docker.backend*' -or $_.DisplayName -ilike '*vpnkit*' -or $_.DisplayName -ilike '*wslrelay*' -or $_.DisplayName -ilike '*com.docker.proxy*') } | Remove-NetFirewallRule -ErrorAction SilentlyContinue`,
      ``
    );
  }

  if (externalPorts.length > 0) {
    lines.push(
      safeProgram
        ? `# Create exact program- and port-scoped Private-profile rules for required external game ports only`
        : `# Create exact inbound Private-profile rules for required external game ports only`
    );
    for (const p of externalPorts) {
      const validPort = validatePortNumber(p.port);
      const protos: Array<'TCP' | 'UDP'> =
        p.protocol === 'both' ? ['TCP', 'UDP'] : [p.protocol === 'udp' ? 'UDP' : 'TCP'];

      for (const proto of protos) {
        const ruleName = `${prefix} (${validPort}/${proto})`;
        const programArg = safeProgram ? ` -Program '${escapePsSingleQuoted(safeProgram)}'` : '';
        lines.push(
          `New-NetFirewallRule -DisplayName '${escapePsSingleQuoted(ruleName)}' -Direction Inbound${programArg} -Protocol ${proto} -LocalPort ${validPort} -Profile Private -Action Allow | Out-Null`
        );
      }
    }
  } else {
    lines.push(`# No external game port Allow rules required (relay/invite mode active)`);
  }

  if (internalPorts.length > 0) {
    lines.push(
      ``,
      `# Defense-in-depth: explicitly block inbound WAN/LAN access to internal-only management ports (RCON/REST)`
    );
    for (const p of internalPorts) {
      const validPort = validatePortNumber(p.port);
      const protos: Array<'TCP' | 'UDP'> =
        p.protocol === 'both' ? ['TCP', 'UDP'] : [p.protocol === 'udp' ? 'UDP' : 'TCP'];

      for (const proto of protos) {
        const ruleName = `${prefix} BLOCK Internal (${validPort}/${proto})`;
        lines.push(
          `New-NetFirewallRule -DisplayName '${escapePsSingleQuoted(ruleName)}' -Direction Inbound -Protocol ${proto} -LocalPort ${validPort} -Profile Any -Action Block | Out-Null`
        );
      }
    }
  }

  if ((instance.gameId === 'factorio' || instance.runtime === 'docker') && externalPorts.length > 0) {
    const hvPrefix = sanitizeFirewallLabel(`ServerForge-WSL-${instance.slug}`);
    lines.push(
      ``,
      `# Also allow Private-profile WSL2 Hyper-V Firewall rules when WSL2/Docker Desktop mirrored networking is active`,
      `if (Get-Command New-NetFirewallHyperVRule -ErrorAction SilentlyContinue) {`,
      `  Get-NetFirewallHyperVRule -Name '${escapePsSingleQuoted(hvPrefix)}*' -ErrorAction SilentlyContinue | Remove-NetFirewallHyperVRule -ErrorAction SilentlyContinue`
    );
    for (const p of externalPorts) {
      const validPort = validatePortNumber(p.port);
      const protos: Array<'TCP' | 'UDP'> =
        p.protocol === 'both' ? ['TCP', 'UDP'] : [p.protocol === 'udp' ? 'UDP' : 'TCP'];
      for (const proto of protos) {
        const hvName = `${hvPrefix}-${validPort}-${proto}`;
        const ruleName = `${prefix} WSL (${validPort}/${proto})`;
        lines.push(
          `  New-NetFirewallHyperVRule -Name '${escapePsSingleQuoted(hvName)}' -DisplayName '${escapePsSingleQuoted(ruleName)}' -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol ${proto} -LocalPorts ${validPort} -Profiles Private -Action Allow -ErrorAction SilentlyContinue | Out-Null`
        );
      }
    }
    lines.push(`}`);
  }

  lines.push(``, `Write-Host '[ServerForge] Private-profile firewall rules applied cleanly.'`);
  return lines.join('\r\n') + '\r\n';
}

/**
 * Generates copyable least-privilege Linux UFW commands for external game ports only,
 * plus explicit UFW deny rules for internal management ports.
 */
export function buildLinuxUfwScript(
  instance: ServerInstance,
  template: GameTemplate | null
): string {
  const externalPorts = getActiveExternalPortSpecs(instance, template, { includeOptional: true });
  const internalPorts = getInternalPortSpecs(instance, template);
  const lines: string[] = [
    `# ServerForge Linux Firewall (UFW) Commands — External game ports only`,
    `# Internal management ports (RCON/REST) are explicitly denied from external access.`,
  ];

  if (externalPorts.length > 0) {
    for (const p of externalPorts) {
      const validPort = validatePortNumber(p.port);
      const comment = sanitizeFirewallLabel(`ServerForge ${instance.slug} ${p.key}`);
      if (p.protocol === 'both') {
        lines.push(`sudo ufw allow ${validPort}/tcp comment '${comment}'`);
        lines.push(`sudo ufw allow ${validPort}/udp comment '${comment}'`);
      } else {
        lines.push(`sudo ufw allow ${validPort}/${p.protocol} comment '${comment}'`);
      }
    }
  } else {
    lines.push(`# No external game ports require UFW Allow rules (relay/invite mode active).`);
  }

  if (internalPorts.length > 0) {
    lines.push(`# Explicitly deny inbound access to internal-only management ports (RCON/REST)`);
    for (const p of internalPorts) {
      const validPort = validatePortNumber(p.port);
      const comment = sanitizeFirewallLabel(`ServerForge ${instance.slug} block ${p.key}`);
      if (p.protocol === 'both') {
        lines.push(`sudo ufw deny ${validPort}/tcp comment '${comment}'`);
        lines.push(`sudo ufw deny ${validPort}/udp comment '${comment}'`);
      } else {
        lines.push(`sudo ufw deny ${validPort}/${p.protocol} comment '${comment}'`);
      }
    }
  }

  return lines.join('\n') + '\n';
}

function getGameExecutableHint(gameId: string, template: GameTemplate | null): string {
  if (gameId === 'satisfactory') return 'FactoryServer';
  if (gameId === 'palworld') return 'PalServer';
  if (gameId === 'ark-survival-ascended') return 'ArkAscendedServer';
  if (gameId === 'rust') return 'RustDedicated';
  if (gameId === 'windrose') return 'WindroseServer';
  if (gameId === 'valheim') return 'valheim_server';
  if (gameId === 'v-rising') return 'VRisingServer';
  if (gameId === 'project-zomboid') return 'java';
  if (gameId === 'factorio') return 'factorio';
  if (gameId.startsWith('minecraft')) return 'java';
  const winExe = template?.runtimes.native?.executableWindows ?? '';
  const base = path.basename(winExe, path.extname(winExe));
  return sanitizeFirewallLabel(base);
}

export const DOCKER_WINDOWS_EXECUTABLES = [
  'com.docker.backend.exe',
  'vpnkit.exe',
  'wslrelay.exe',
  'Docker Desktop.exe',
  'com.docker.proxy.exe',
] as const;

export const DOCKER_WINDOWS_BLOCK_HINTS = [
  'com.docker.backend',
  'vpnkit',
  'wslrelay',
  'Docker Desktop',
  'com.docker.proxy',
] as const;

function getExecutableBlockHints(instance: ServerInstance, template: GameTemplate | null): string[] {
  if (instance.runtime === 'docker') {
    return [...DOCKER_WINDOWS_BLOCK_HINTS];
  }
  const single = getGameExecutableHint(instance.gameId, template);
  return single ? [single] : [];
}

/**
 * Checks whether a Windows Firewall Allow rule's ApplicationFilter program permits traffic for
 * the target instance runtime and binary (preventing stale Native rules from masking Docker rules
 * or vice versa).
 */
export function ruleAppliesToInstanceProgram(
  ruleProgram: string | undefined,
  runtime: 'docker' | 'native',
  expectedProgramPath: string | null
): boolean {
  const raw = (ruleProgram ?? '').trim();
  const lower = raw.toLowerCase();
  if (!lower || lower === 'any' || lower === '*') {
    return true;
  }

  const norm = raw.replace(/\//g, '\\').toLowerCase();
  const isDockerBackend =
    /(?:^|\\)(?:com\.docker\.backend|vpnkit|wslrelay|docker desktop|com\.docker\.proxy)\.exe$/i.test(norm);

  if (runtime === 'docker') {
    return isDockerBackend;
  }

  if (isDockerBackend) {
    return false;
  }

  if (expectedProgramPath) {
    const expectedNorm = expectedProgramPath.replace(/\//g, '\\').toLowerCase();
    return (
      norm === expectedNorm ||
      (norm.includes('%') && path.win32.basename(norm) === path.win32.basename(expectedNorm))
    );
  }

  return true;
}

export interface ParsedWindowsFirewallProbe {
  isAdmin: boolean;
  networkProfile: WindowsNetworkProfileKind;
  profileName: string | null;
  notifyOnListenEnabled: boolean | null;
  allowLocalFirewallRules: boolean | null;
  allowInboundRules: boolean | null;
  otherPublicAdapters: string[];
  allowRules: Array<{
    displayName: string;
    protocol: string;
    localPorts: string[];
    profile: string;
    program: string;
  }>;
  appBlockRules: Array<{
    displayName: string;
    profile: string;
  }>;
}

function parseTriStateBool(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') {
    return raw;
  }
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    if (norm === 'true') return true;
    if (norm === 'false') return false;
  }
  return null;
}

/**
 * Parses the JSON stdout produced by the Windows firewall inspection script.
 */
export function parseWindowsFirewallProbeOutput(stdout: string): ParsedWindowsFirewallProbe {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return {
      isAdmin: false,
      networkProfile: 'Unknown',
      profileName: null,
      notifyOnListenEnabled: null,
      allowLocalFirewallRules: null,
      allowInboundRules: null,
      otherPublicAdapters: [],
      allowRules: [],
      appBlockRules: [],
    };
  }

  const parsed = JSON.parse(trimmed) as {
    isAdmin?: boolean;
    profileCategory?: string;
    profileName?: string;
    notifyOnListen?: boolean | string | null;
    allowLocalFirewallRules?: boolean | string | null;
    allowInboundRules?: boolean | string | null;
    otherPublicAdapters?: string | string[] | null;
    allowRules?: Array<{
      displayName?: string;
      protocol?: string;
      localPort?: string | string[];
      profile?: string;
      program?: string;
    }>;
    appBlockRules?: Array<{ displayName?: string; profile?: string }>;
  };

  const catRaw = String(parsed.profileCategory ?? '');
  let networkProfile: WindowsNetworkProfileKind = 'Unknown';
  if (catRaw === 'Private') networkProfile = 'Private';
  else if (catRaw === 'Public') networkProfile = 'Public';
  else if (catRaw === 'DomainAuthenticated') networkProfile = 'DomainAuthenticated';

  const notifyOnListenEnabled = parseTriStateBool(parsed.notifyOnListen);
  const allowLocalFirewallRules = parseTriStateBool(parsed.allowLocalFirewallRules);
  const allowInboundRules = parseTriStateBool(parsed.allowInboundRules);

  const rawOtherPublic = Array.isArray(parsed.otherPublicAdapters)
    ? parsed.otherPublicAdapters
    : parsed.otherPublicAdapters
      ? [parsed.otherPublicAdapters]
      : [];
  const otherPublicAdapters = rawOtherPublic.map((s) => String(s ?? '').trim()).filter(Boolean);

  const rawAllow = Array.isArray(parsed.allowRules)
    ? parsed.allowRules
    : parsed.allowRules
      ? [parsed.allowRules]
      : [];

  const allowRules = rawAllow.map((r) => {
    const ports = Array.isArray(r.localPort)
      ? r.localPort.map(String)
      : r.localPort !== undefined && r.localPort !== null
        ? [String(r.localPort)]
        : [];
    return {
      displayName: String(r.displayName ?? ''),
      protocol: String(r.protocol ?? 'Any').toUpperCase(),
      localPorts: ports,
      profile: String(r.profile ?? 'Any'),
      program: r.program ? String(r.program) : 'Any',
    };
  });

  const rawBlock = Array.isArray(parsed.appBlockRules)
    ? parsed.appBlockRules
    : parsed.appBlockRules
      ? [parsed.appBlockRules]
      : [];

  const appBlockRules = rawBlock.map((r) => ({
    displayName: String(r.displayName ?? ''),
    profile: String(r.profile ?? 'Any'),
  }));

  return {
    isAdmin: Boolean(parsed.isAdmin),
    networkProfile,
    profileName: parsed.profileName ? String(parsed.profileName) : null,
    notifyOnListenEnabled,
    allowLocalFirewallRules,
    allowInboundRules,
    otherPublicAdapters,
    allowRules,
    appBlockRules,
  };
}

function ruleMatchesPort(localPorts: string[], targetPort: number): boolean {
  const targetStr = String(targetPort);
  for (const entry of localPorts) {
    const clean = entry.trim();
    if (clean === targetStr) return true;
    const rangeMatch = /^(\d+)-(\d+)$/.exec(clean);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (targetPort >= start && targetPort <= end) return true;
    }
  }
  return false;
}

function ruleAppliesToProfile(ruleProfile: string, activeProfile: WindowsNetworkProfileKind): boolean {
  const lower = ruleProfile.toLowerCase();
  if (lower.includes('any')) return true;
  if (activeProfile === 'Unknown') return true;
  if (activeProfile === 'Private') return lower.includes('private');
  if (activeProfile === 'Public') return lower.includes('public');
  if (activeProfile === 'DomainAuthenticated') return lower.includes('domain');
  return true;
}

function defaultExec(file: string, args: string[], timeoutMs = 12_000): Promise<FirewallExecResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
          ? Number((err as NodeJS.ErrnoException & { code?: unknown }).code)
          : err
            ? 1
            : 0;
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode: code,
        });
      }
    );
  });
}

export class FirewallService {
  private readonly platform: NodeJS.Platform;
  private readonly tmpDir: string;
  private readonly execImpl: FirewallExecFn;
  private readonly disableOsExec: boolean;

  constructor(options: FirewallServiceOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.tmpDir = options.tmpDir ?? os.tmpdir();
    this.execImpl = options.execImpl ?? defaultExec;
    this.disableOsExec = Boolean(options.disableOsExec);
  }

  /**
   * Builds the read-only PowerShell probe script for inspecting Windows network profile,
   * ActiveStore inbound Allow rules on the instance's configured ports (via bulk PortFilter
   * matching), policy restrictions, secondary Public adapters, and inbound Block rules
   * targeting the server executable or Docker/WSL port-forwarding binaries.
   */
  private buildWindowsInspectScript(ports: ResolvedInstancePort[], exeHints: string[]): string {
    const portNums = ports.map((p) => validatePortNumber(p.port));
    const portListLiteral = portNums.length > 0 ? portNums.join(',') : '0';
    const cleanHints = exeHints
      .map((h) => h.replace(/[^a-zA-Z0-9 _().-]/g, '').trim())
      .filter(Boolean);
    const exeHintListLiteral = cleanHints
      .map((h) => `'${escapePsSingleQuoted(h)}'`)
      .join(',');

    return `
$ErrorActionPreference = 'SilentlyContinue'
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

$profiles = @(Get-NetConnectionProfile)
$activeProfile = $profiles | Where-Object { $_.IPv4Connectivity -eq 'Internet' } | Select-Object -First 1
if (-not $activeProfile) { $activeProfile = $profiles | Where-Object { $_.IPv4Connectivity -eq 'LocalNetwork' } | Select-Object -First 1 }
if (-not $activeProfile) { $activeProfile = $profiles | Select-Object -First 1 }

$otherPublicAdapters = @()
foreach ($p in $profiles) {
  if ([string]$p.NetworkCategory -eq 'Public' -and ([string]$p.IPv4Connectivity -eq 'Internet' -or [string]$p.IPv4Connectivity -eq 'LocalNetwork') -and ([string]$p.InterfaceAlias -notlike 'vEthernet*') -and (-not $activeProfile -or $p.InterfaceIndex -ne $activeProfile.InterfaceIndex)) {
    $label = if ($p.Name) { "$([string]$p.Name) ($([string]$p.InterfaceAlias))" } else { [string]$p.InterfaceAlias }
    if ($label) { $otherPublicAdapters += $label }
  }
}

$store = 'ActiveStore'
$allPf = @(Get-NetFirewallPortFilter -PolicyStore ActiveStore)
if ($allPf.Count -eq 0) {
  $store = 'PersistentStore'
  $allPf = @(Get-NetFirewallPortFilter)
}

$targetPorts = @(${portListLiteral})
$allowRules = @()
$matchingPf = @()
foreach ($pf in $allPf) {
  $lp = @($pf.LocalPort)
  $hit = $false
  foreach ($item in $lp) {
    $s = [string]$item
    if ($s -match '^\\d+$' -and ($targetPorts -contains [int]$s)) { $hit = $true; break }
    if ($s -match '^(\\d+)-(\\d+)$') {
      $lo = [int]$Matches[1]; $hi = [int]$Matches[2]
      foreach ($tp in $targetPorts) {
        if ($tp -ge $lo -and $tp -le $hi) { $hit = $true; break }
      }
      if ($hit) { break }
    }
  }
  if ($hit) { $matchingPf += $pf }
}
foreach ($pf in $matchingPf) {
  $rules = if ($pf.InstanceID) {
    @(Get-NetFirewallRule -PolicyStore $store -Name $pf.InstanceID | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' -and $_.Enabled -eq 'True' })
  } else {
    @()
  }
  if ($rules.Count -eq 0) {
    $rules = @(Get-NetFirewallRule -PolicyStore $store -AssociatedNetFirewallPortFilter $pf | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' -and $_.Enabled -eq 'True' })
  }
  foreach ($rule in $rules) {
    $af = @(Get-NetFirewallApplicationFilter -PolicyStore $store -AssociatedNetFirewallRule $rule) | Select-Object -First 1
    if (-not $af) { $af = @(Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $rule) | Select-Object -First 1 }
    $allowRules += [PSCustomObject]@{
      displayName = [string]$rule.DisplayName
      protocol    = [string]$pf.Protocol
      localPort   = @($pf.LocalPort)
      profile     = [string]$rule.Profile
      program     = if ($af -and $af.Program) { [string]$af.Program } else { 'Any' }
    }
  }
}

$appBlockRules = @()
$seenBlocks = @{}
$exeHints = @(${exeHintListLiteral})
if ($exeHints.Count -gt 0) {
  $allAppFilters = @(Get-NetFirewallApplicationFilter -PolicyStore $store)
  if ($allAppFilters.Count -eq 0) { $allAppFilters = @(Get-NetFirewallApplicationFilter) }
  $appFilters = @()
  foreach ($af in $allAppFilters) {
    $prog = [string]$af.Program
    $matchedHint = $false
    if ($prog) {
      foreach ($h in $exeHints) {
        if ($h -and $prog.IndexOf($h, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $matchedHint = $true; break }
      }
    }
    if ($matchedHint) { $appFilters += $af }
  }
  foreach ($af in $appFilters) {
    $rList = if ($af.InstanceID) {
      @(Get-NetFirewallRule -PolicyStore $store -Name $af.InstanceID | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' -and $_.Enabled -eq 'True' })
    } else {
      @()
    }
    if ($rList.Count -eq 0) {
      $rList = @(Get-NetFirewallRule -PolicyStore $store -AssociatedNetFirewallApplicationFilter $af | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' -and $_.Enabled -eq 'True' })
    }
    foreach ($r in $rList) {
      $k = "$([string]$r.DisplayName)|$([string]$r.Profile)"
      if (-not $seenBlocks.ContainsKey($k)) {
        $seenBlocks[$k] = $true
        $appBlockRules += [PSCustomObject]@{
          displayName = [string]$r.DisplayName
          profile     = [string]$r.Profile
        }
      }
    }
  }
  $allBlockRules = @(Get-NetFirewallRule -PolicyStore $store -Direction Inbound -Action Block -Enabled True)
  if ($allBlockRules.Count -eq 0) {
    $allBlockRules = @(Get-NetFirewallRule -Direction Inbound -Action Block -Enabled True)
  }
  foreach ($r in $allBlockRules) {
    $dn = [string]$r.DisplayName
    $matchedDn = $false
    if ($dn) {
      foreach ($h in $exeHints) {
        if ($h -and $dn.IndexOf($h, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $matchedDn = $true; break }
      }
    }
    if ($matchedDn) {
      $k = "$dn|$([string]$r.Profile)"
      if (-not $seenBlocks.ContainsKey($k)) {
        $seenBlocks[$k] = $true
        $appBlockRules += [PSCustomObject]@{
          displayName = $dn
          profile     = [string]$r.Profile
        }
      }
    }
  }
}

$allFwProfiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore)
if ($allFwProfiles.Count -eq 0) { $allFwProfiles = @(Get-NetFirewallProfile) }
$privFw = $allFwProfiles | Where-Object { $_.Name -eq 'Private' } | Select-Object -First 1
$notifyOnListen = $null
if ($allFwProfiles.Count -gt 0) {
  $anyNotifyTrue = $false
  $allNotifyFalse = $true
  foreach ($fp in $allFwProfiles) {
    $nStr = if ($null -ne $fp.NotifyOnListen) { ([string]$fp.NotifyOnListen).Trim().ToLowerInvariant() } else { '' }
    if ($nStr -eq 'true') { $anyNotifyTrue = $true; $allNotifyFalse = $false }
    elseif ($nStr -ne 'false') { $allNotifyFalse = $false }
  }
  if ($anyNotifyTrue) { $notifyOnListen = 'True' }
  elseif ($allNotifyFalse) { $notifyOnListen = 'False' }
}
$allowLocalFirewallRules = if ($privFw -and $null -ne $privFw.AllowLocalFirewallRules) { [string]$privFw.AllowLocalFirewallRules } else { $null }
$allowInboundRules = if ($privFw -and $null -ne $privFw.AllowInboundRules) { [string]$privFw.AllowInboundRules } else { $null }

[PSCustomObject]@{
  isAdmin                 = $isAdmin
  profileCategory         = if ($activeProfile) { [string]$activeProfile.NetworkCategory } else { 'Unknown' }
  profileName             = if ($activeProfile) { [string]$activeProfile.Name } else { $null }
  notifyOnListen          = $notifyOnListen
  allowLocalFirewallRules = $allowLocalFirewallRules
  allowInboundRules       = $allowInboundRules
  otherPublicAdapters     = $otherPublicAdapters
  allowRules              = $allowRules
  appBlockRules           = $appBlockRules
} | ConvertTo-Json -Depth 5 -Compress
`;
  }

  async inspectInstance(
    instance: ServerInstance,
    template: GameTemplate | null,
    options: { programPath?: string | null } = {}
  ): Promise<FirewallStatus> {
    const resolvedPorts = resolveInstancePorts(instance, template);
    const prefix = buildManagedRulePrefix(instance.slug);
    const resolvedProgramPath = sanitizeWindowsExecutablePath(options.programPath);

    if (this.platform !== 'win32' || this.disableOsExec) {
      const script =
        this.platform === 'win32'
          ? buildWindowsFirewallScript(instance, template, {
              programPath: resolvedProgramPath,
              suppressPopups: true,
            })
          : buildLinuxUfwScript(instance, template);
      return {
        platform: this.platform,
        supported: false,
        isAdmin: false,
        networkProfile: 'Unknown',
        profileName: null,
        publicProfileWarning: false,
        notifyOnListenEnabled: null,
        resolvedProgramPath,
        internalExposureWarnings: [],
        appBlockWarnings: [],
        policyWarnings: [],
        ports: resolvedPorts.map((p) => ({
          key: p.key,
          label: p.label,
          port: p.port,
          protocol: p.protocol,
          internalOnly: p.internalOnly,
          tcpAllowed: false,
          udpAllowed: false,
          ruleNames: [],
          blockedByAppRule: false,
          exposedInternalWarning: false,
        })),
        managedRulePrefix: prefix,
        scriptContent: script,
        scriptFilename:
          this.platform === 'win32'
            ? `serverforge-firewall-${sanitizeFirewallLabel(instance.slug)}.ps1`
            : `serverforge-ufw-${sanitizeFirewallLabel(instance.slug)}.sh`,
      };
    }

    const exeHints = getExecutableBlockHints(instance, template);
    const probeScript = this.buildWindowsInspectScript(resolvedPorts, exeHints);
    const encoded = encodePowerShellCommand(probeScript);
    const res = await this.execImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      25_000
    );

    let parsed: ParsedWindowsFirewallProbe;
    try {
      parsed = parseWindowsFirewallProbeOutput(res.stdout);
    } catch {
      parsed = {
        isAdmin: false,
        networkProfile: 'Unknown',
        profileName: null,
        notifyOnListenEnabled: null,
        allowLocalFirewallRules: null,
        allowInboundRules: null,
        otherPublicAdapters: [],
        allowRules: [],
        appBlockRules: [],
      };
    }

    const managedBlockPrefix = `${prefix} BLOCK Internal`;
    const activeAppBlocks = parsed.appBlockRules.filter((r) => {
      if (r.displayName.startsWith(managedBlockPrefix) || /^ServerForge - .+ BLOCK Internal\b/i.test(r.displayName)) {
        return false;
      }
      if (instance.runtime === 'docker') {
        return (
          ruleAppliesToProfile(r.profile, parsed.networkProfile) ||
          ruleAppliesToProfile(r.profile, 'Public')
        );
      }
      return ruleAppliesToProfile(r.profile, parsed.networkProfile);
    });
    const hasAppBlock = activeAppBlocks.length > 0;
    const appBlockWarnings = activeAppBlocks.map(
      (r) => `Windows Firewall has an active Inbound BLOCK rule "${r.displayName}" (${r.profile}) that overrides Allow rules.`
    );

    const policyWarnings: string[] = [];
    if (parsed.allowLocalFirewallRules === false) {
      policyWarnings.push(
        'Windows Firewall policy (AllowLocalFirewallRules=False) is ignoring local firewall rules — check Group Policy or linked work/school policies on this PC.'
      );
    }
    if (parsed.allowInboundRules === false) {
      policyWarnings.push(
        'Windows Defender Firewall has "Block all incoming connections" (ShieldsUp mode) enabled on the Private profile, which overrides all Allow rules. Disable it in Windows Security -> Firewall & network protection -> Private network.'
      );
    }
    if (parsed.otherPublicAdapters.length > 0) {
      policyWarnings.push(
        `Another active network adapter is set to Public profile (${parsed.otherPublicAdapters.join(', ')}). If traffic arrives via that adapter, Private-profile game rules will not apply.`
      );
    }

    const runtimeKind: 'docker' | 'native' = instance.runtime === 'docker' ? 'docker' : 'native';
    const internalExposureWarnings: string[] = [];
    const ports: FirewallPortStatus[] = resolvedPorts.map((p) => {
      const matching = parsed.allowRules.filter(
        (r) =>
          ruleMatchesPort(r.localPorts, p.port) &&
          ruleAppliesToProfile(r.profile, parsed.networkProfile) &&
          (p.internalOnly || ruleAppliesToInstanceProgram(r.program, runtimeKind, resolvedProgramPath))
      );
      const tcpAllowed = matching.some((r) => r.protocol === 'TCP' || r.protocol === 'ANY');
      const udpAllowed = matching.some((r) => r.protocol === 'UDP' || r.protocol === 'ANY');
      const ruleNames = Array.from(new Set(matching.map((r) => r.displayName).filter(Boolean)));
      const exposedInternalWarning = p.internalOnly && (tcpAllowed || udpAllowed);

      if (exposedInternalWarning) {
        internalExposureWarnings.push(
          `Security Warning: Internal-only port ${p.label} (${p.port}/${p.protocol.toUpperCase()}) has an active inbound Windows Firewall Allow rule (${ruleNames.join(', ')}). Keep management ports locked down to localhost.`
        );
      }

      return {
        key: p.key,
        label: p.label,
        port: p.port,
        protocol: p.protocol,
        internalOnly: p.internalOnly,
        tcpAllowed,
        udpAllowed,
        ruleNames,
        blockedByAppRule: !p.internalOnly && hasAppBlock,
        exposedInternalWarning,
      };
    });

    const publicProfileWarning = parsed.networkProfile === 'Public';
    const scriptContent = buildWindowsFirewallScript(instance, template, {
      switchProfileToPrivate: publicProfileWarning,
      profileName: parsed.profileName,
      programPath: resolvedProgramPath,
      suppressPopups: parsed.notifyOnListenEnabled !== false,
    });

    return {
      platform: this.platform,
      supported: true,
      isAdmin: parsed.isAdmin,
      networkProfile: parsed.networkProfile,
      profileName: parsed.profileName,
      publicProfileWarning,
      notifyOnListenEnabled: parsed.notifyOnListenEnabled,
      resolvedProgramPath,
      internalExposureWarnings,
      appBlockWarnings,
      policyWarnings,
      ports,
      managedRulePrefix: prefix,
      scriptContent,
      scriptFilename: `serverforge-firewall-${sanitizeFirewallLabel(instance.slug)}.ps1`,
    };
  }

  private verifyAppliedStatus(
    instance: ServerInstance,
    template: GameTemplate | null,
    after: FirewallStatus,
    switchProfileToPrivate: boolean
  ): string | null {
    const hardPolicyBlockers = (after.policyWarnings ?? []).filter(
      (w) => w.includes('AllowLocalFirewallRules') || w.includes('Block all incoming connections')
    );
    if (hardPolicyBlockers.length > 0) {
      return hardPolicyBlockers[0];
    }
    if (after.appBlockWarnings.length > 0) {
      return `Windows Firewall still has an active Inbound Block rule that could not be removed automatically: ${after.appBlockWarnings[0]}`;
    }
    if (switchProfileToPrivate && after.publicProfileWarning) {
      return `Network "${after.profileName ?? 'Active Network'}" is still set to Public profile, so Private-profile rules will not take effect.`;
    }

    const activeExternal = getActiveExternalPortSpecs(instance, template, { includeOptional: true });
    const activeExtKeys = new Set(activeExternal.map((p) => p.key));
    const stillMissing = after.ports
      .filter((p) => !p.internalOnly && activeExtKeys.has(p.key))
      .filter(
        (p) =>
          ((p.protocol === 'tcp' || p.protocol === 'both') && !p.tcpAllowed) ||
          ((p.protocol === 'udp' || p.protocol === 'both') && !p.udpAllowed)
      );

    if (stillMissing.length > 0) {
      if (after.publicProfileWarning) {
        return `Private-profile rules were written, but network "${after.profileName ?? 'Active Network'}" is still set to Public profile. Switch it to Private so game ports are allowed.`;
      }
      const missingDesc = stillMissing.map((p) => `${p.port}/${p.protocol.toUpperCase()}`).join(', ');
      return `Windows Firewall script ran, but port(s) ${missingDesc} still appear missing or blocked in ActiveStore. Check Windows Defender Firewall policy or run the .ps1 script as Administrator.`;
    }

    return null;
  }

  async applyInstanceRules(
    instance: ServerInstance,
    template: GameTemplate | null,
    options: {
      switchProfileToPrivate?: boolean;
      programPath?: string | null;
      suppressFirewallPopups?: boolean;
    } = {}
  ): Promise<FirewallApplyResult> {
    const resolvedProgramPath = sanitizeWindowsExecutablePath(options.programPath);
    const before = await this.inspectInstance(instance, template, { programPath: resolvedProgramPath });

    if (this.platform !== 'win32') {
      return {
        ok: false,
        method: 'manual',
        message: 'Automatic Windows Firewall configuration is only available on Windows. Use the generated UFW commands on Linux.',
        status: before,
      };
    }

    const suppressPopups = options.suppressFirewallPopups !== false;
    const switchProfileToPrivate = Boolean(options.switchProfileToPrivate && before.profileName);
    const script = buildWindowsFirewallScript(instance, template, {
      switchProfileToPrivate,
      profileName: before.profileName,
      programPath: resolvedProgramPath,
      suppressPopups,
    });

    if (before.isAdmin) {
      const encoded = encodePowerShellCommand(script);
      const res = await this.execImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        30_000
      );
      const after = await this.inspectInstance(instance, template, { programPath: resolvedProgramPath });
      if (res.exitCode === 0) {
        const verifyError = this.verifyAppliedStatus(instance, template, after, switchProfileToPrivate);
        if (verifyError) {
          return {
            ok: false,
            method: 'direct',
            message: verifyError,
            status: after,
          };
        }
        return {
          ok: true,
          method: 'direct',
          message: resolvedProgramPath
            ? `Private-profile Windows Firewall rules applied for ${path.win32.basename(resolvedProgramPath)} (external game ports only${suppressPopups ? '; popups silenced' : ''}).`
            : `Private-profile Windows Firewall rules applied for required external game ports${suppressPopups ? ' (popups silenced)' : ''}.`,
          status: after,
        };
      }
      return {
        ok: false,
        method: 'direct',
        message: `Failed to apply Windows Firewall rules: ${res.stderr.trim() || `exit code ${res.exitCode}`}`,
        status: after,
      };
    }

    // Non-Admin: write temp .ps1 and trigger UAC elevation prompt via Start-Process -Verb RunAs
    fs.mkdirSync(this.tmpDir, { recursive: true });
    const tempScriptPath = path.join(
      this.tmpDir,
      `sf-fw-${sanitizeFirewallLabel(instance.slug)}-${Date.now()}.ps1`
    );
    try {
      fs.writeFileSync(tempScriptPath, script, 'utf8');
      const launcherScript = `
$ErrorActionPreference = 'Stop'
$proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${escapePsSingleQuoted(tempScriptPath)}') -Verb RunAs -Wait -PassThru
exit $proc.ExitCode
`;
      const encoded = encodePowerShellCommand(launcherScript);
      const res = await this.execImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        60_000
      );
      const after = await this.inspectInstance(instance, template, { programPath: resolvedProgramPath });
      if (res.exitCode === 0) {
        const verifyError = this.verifyAppliedStatus(instance, template, after, switchProfileToPrivate);
        if (verifyError) {
          return {
            ok: false,
            method: 'uac',
            message: verifyError,
            status: after,
          };
        }
        return {
          ok: true,
          method: 'uac',
          message: resolvedProgramPath
            ? `Private-profile Windows Firewall rules applied for ${path.win32.basename(resolvedProgramPath)} via Administrator elevation (UAC).`
            : 'Private-profile Windows Firewall rules applied via Administrator elevation (UAC).',
          status: after,
        };
      }
      return {
        ok: false,
        method: 'manual',
        message:
          'Administrator elevation was cancelled or unavailable (e.g. if accessing remotely). Copy or download the PowerShell script and run it in an Administrator PowerShell window on the server PC.',
        status: after,
      };
    } finally {
      try {
        if (fs.existsSync(tempScriptPath)) fs.rmSync(tempScriptPath, { force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  }

  /**
   * Silently sets `Set-NetFirewallProfile -Profile Domain,Private,Public -NotifyOnListen False` on Windows
   * ONLY when ServerForge is already running elevated (zero UAC dialogs for standard users).
   *
   * Security guarantees:
   * - Opens ZERO ports and creates ZERO allow rules.
   * - Keeps Windows Defender Firewall 100% enabled (`DefaultInboundAction Block`).
   * - Never opens any port on `Public` or `Domain` firewall profiles.
   * - Prevents interactive desktop "Allow access" modals during ServerForge boot, SteamCMD
   *   downloads, Docker Desktop port binding, or first server launch on headless/dedicated Windows PCs.
   */
  async ensurePrivatePopupsSilenced(
    onLog?: (line: string) => void
  ): Promise<{ applied: boolean; skippedReason?: string }> {
    if (this.platform !== 'win32' || this.disableOsExec) {
      return { applied: false, skippedReason: 'non_windows_or_disabled' };
    }

    const probeScript = `
$ErrorActionPreference = 'SilentlyContinue'
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$profiles = @(Get-NetFirewallProfile)
$notifyOnListen = $null
if ($profiles.Count -gt 0) {
  $anyTrue = $false
  $allFalse = $true
  foreach ($fp in $profiles) {
    $nStr = if ($null -ne $fp.NotifyOnListen) { ([string]$fp.NotifyOnListen).Trim().ToLowerInvariant() } else { '' }
    if ($nStr -eq 'true') { $anyTrue = $true; $allFalse = $false }
    elseif ($nStr -ne 'false') { $allFalse = $false }
  }
  if ($anyTrue) { $notifyOnListen = 'True' }
  elseif ($allFalse) { $notifyOnListen = 'False' }
}
[PSCustomObject]@{ isAdmin = $isAdmin; notifyOnListen = $notifyOnListen } | ConvertTo-Json -Compress
`;
    try {
      const probeRes = await this.execImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(probeScript)],
        10_000
      );
      if (probeRes.exitCode !== 0 || !probeRes.stdout.trim()) {
        return { applied: false, skippedReason: 'probe_failed' };
      }

      const parsed = JSON.parse(probeRes.stdout.trim()) as {
        isAdmin?: boolean;
        notifyOnListen?: boolean | string | null;
      };
      if (!parsed.isAdmin) {
        return { applied: false, skippedReason: 'not_admin' };
      }
      const norm = parseTriStateBool(parsed.notifyOnListen);
      if (norm === false) {
        return { applied: false, skippedReason: 'already_silenced' };
      }

      const applyScript = [
        `$ErrorActionPreference = 'Stop'`,
        `Set-NetFirewallProfile -Profile Domain,Private,Public -NotifyOnListen False`,
      ].join('\r\n');
      const applyRes = await this.execImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(applyScript)],
        15_000
      );
      if (applyRes.exitCode === 0) {
        onLog?.(
          '[Firewall] Silenced interactive Windows Firewall desktop popups across all profiles (Firewall remains ON, default-block inbound; zero Public/Domain ports opened).'
        );
        return { applied: true };
      }
      return { applied: false, skippedReason: 'apply_failed' };
    } catch {
      return { applied: false, skippedReason: 'error' };
    }
  }

  /**
   * Pre-launch Windows Firewall preparation invoked immediately before spawning a native
   * game server binary so Windows Defender Firewall never pops an interactive "Allow access"
   * alert on the host desktop.
   *
   * Security guarantees:
   * - Only auto-applies silently when ServerForge is already elevated (NEVER triggers a surprise
   *   UAC dialog during boot for standard non-Admin users).
   * - Scopes rules strictly to `-Program <exePath>` (when resolved), required external game ports
   *   only, and `-Profile Private` (RCON/REST remain blocked, Public profile never opened).
   * - Sets Private-profile `NotifyOnListen False` while keeping Firewall 100% enabled & default-block.
   */
  async ensurePreLaunchRules(
    instance: ServerInstance,
    template: GameTemplate | null,
    exePath: string | null | undefined,
    onLog: (line: string) => void
  ): Promise<{ applied: boolean; skippedReason?: string }> {
    if (this.platform !== 'win32' || this.disableOsExec) {
      return { applied: false, skippedReason: 'non_windows_or_disabled' };
    }

    const safeProgram = sanitizeWindowsExecutablePath(exePath);
    const targetLabel = safeProgram ? path.win32.basename(safeProgram) : instance.name;

    try {
      const activeExternalKeys = new Set(
        getActiveExternalPortSpecs(instance, template, { includeOptional: true }).map((p) => p.key)
      );
      const before = await this.inspectInstance(instance, template, { programPath: safeProgram });
      const missingExternalPort =
        activeExternalKeys.size > 0 &&
        before.ports.some((p) => {
          if (p.internalOnly || !activeExternalKeys.has(p.key)) return false;
          if (p.blockedByAppRule) return true;
          const needsTcp = p.protocol === 'tcp' || p.protocol === 'both';
          const needsUdp = p.protocol === 'udp' || p.protocol === 'both';
          return (needsTcp && !p.tcpAllowed) || (needsUdp && !p.udpAllowed);
        });
      const needsPopupSilence = before.notifyOnListenEnabled !== false;

      if (!before.isAdmin) {
        if (missingExternalPort || needsPopupSilence) {
          onLog(
            `[Firewall] Running as standard user — open the Network & Firewall tab once to apply Private-profile rules for ${targetLabel} and silence Windows Firewall popups.`
          );
        }
        return { applied: false, skippedReason: 'not_admin' };
      }

      if (!missingExternalPort && !needsPopupSilence) {
        return { applied: false, skippedReason: 'already_configured' };
      }

      const applied = await this.applyInstanceRules(instance, template, {
        switchProfileToPrivate: false,
        programPath: safeProgram,
        suppressFirewallPopups: true,
      });

      if (applied.ok) {
        onLog(
          `[Firewall] Applied least-privilege Private-profile rules for ${targetLabel} before launch (popups silenced; RCON/REST remain locked down).`
        );
        return { applied: true };
      }

      onLog(`[Firewall] Pre-launch firewall setup skipped: ${applied.message}`);
      return { applied: false, skippedReason: 'apply_failed' };
    } catch (err) {
      onLog(`[Firewall] Pre-launch firewall check skipped: ${err instanceof Error ? err.message : String(err)}`);
      return { applied: false, skippedReason: 'error' };
    }
  }

  /**
   * Removes all ServerForge-managed firewall rules for an instance (`ServerForge - <slug>*`).
   * Used both for manual Lockdown and automatic cleanup when ports change or a server is deleted.
   */
  async removeInstanceRules(
    instance: ServerInstance,
    options: { allowUac?: boolean } = {}
  ): Promise<FirewallRemoveResult> {
    if (this.platform !== 'win32' || this.disableOsExec) {
      return {
        ok: true,
        removedCount: 0,
        message: 'No Windows Firewall rules to remove in this environment.',
      };
    }

    const prefix = buildManagedRulePrefix(instance.slug);
    const hvPrefix = sanitizeFirewallLabel(`ServerForge-WSL-${instance.slug}`);
    const removeScript = `
$ErrorActionPreference = 'Stop'
$rules = @(Get-NetFirewallRule -DisplayName '${escapePsSingleQuoted(prefix)}*' -ErrorAction SilentlyContinue)
$count = $rules.Count
if ($count -gt 0) {
  $rules | Remove-NetFirewallRule
}
if (Get-Command Get-NetFirewallHyperVRule -ErrorAction SilentlyContinue) {
  Get-NetFirewallHyperVRule -Name '${escapePsSingleQuoted(hvPrefix)}*' -ErrorAction SilentlyContinue | Remove-NetFirewallHyperVRule -ErrorAction SilentlyContinue
}
Write-Output $count
`;

    // Check elevation first so background cleanups (like deleteInstance) never hang on an unexpected UAC modal
    const checkAdminRes = await this.execImpl(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
      ],
      6000
    );
    const isAdmin = checkAdminRes.stdout.trim().toLowerCase() === 'true';

    if (isAdmin) {
      const encoded = encodePowerShellCommand(removeScript);
      const res = await this.execImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        15_000
      );
      if (res.exitCode === 0) {
        const count = Number.parseInt(res.stdout.trim(), 10) || 0;
        return {
          ok: true,
          removedCount: count,
          message:
            count > 0
              ? `Removed ${count} ServerForge-managed firewall rule(s) for "${instance.name}".`
              : `No ServerForge-managed firewall rules were active for "${instance.name}".`,
        };
      }
      return {
        ok: false,
        removedCount: 0,
        message: `Failed to remove firewall rules: ${res.stderr.trim() || `exit code ${res.exitCode}`}`,
      };
    }

    if (!options.allowUac) {
      return {
        ok: false,
        removedCount: 0,
        message:
          'Skipped automatic firewall rule removal because ServerForge is not running as Administrator.',
      };
    }

    fs.mkdirSync(this.tmpDir, { recursive: true });
    const tempScriptPath = path.join(
      this.tmpDir,
      `sf-fw-rm-${sanitizeFirewallLabel(instance.slug)}-${Date.now()}.ps1`
    );
    try {
      fs.writeFileSync(tempScriptPath, removeScript, 'utf8');
      const launcherScript = `
$ErrorActionPreference = 'Stop'
$proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${escapePsSingleQuoted(tempScriptPath)}') -Verb RunAs -Wait -PassThru
exit $proc.ExitCode
`;
      const encoded = encodePowerShellCommand(launcherScript);
      const res = await this.execImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        60_000
      );
      if (res.exitCode === 0) {
        return {
          ok: true,
          removedCount: 1,
          message: `Removed ServerForge-managed firewall rules for "${instance.name}" via Administrator elevation.`,
        };
      }
      return {
        ok: false,
        removedCount: 0,
        message: 'Administrator elevation was cancelled. Remove rules manually from Windows Defender Firewall.',
      };
    } finally {
      try {
        if (fs.existsSync(tempScriptPath)) fs.rmSync(tempScriptPath, { force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  }
}
