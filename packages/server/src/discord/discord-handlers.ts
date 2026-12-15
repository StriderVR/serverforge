import crypto from 'node:crypto';
import os from 'node:os';
import {
  buildConnectStepsForDisplay,
  computeCpuUsageMetrics,
  CPU_PRIORITY_LABELS,
  DEFAULT_DISCORD_EVERYONE_PERMISSIONS,
  formatCpuLimitSummary,
  isMinecraftGameId,
  type ConnectionModeKind,
  type CurseForgeModpackSummary,
  type DiscordCreateRequest,
  type DiscordCreateRequestReason,
  type DiscordPermissionKey,
  type DiscordRolePermissionFlags,
  type GameTemplate,
  type HostMetrics,
  type InstanceRuntimeStats,
  type MinecraftCrashAnalysis,
  type PublicHostSource,
  type RamRecommendation,
  type ServerInstance,
  type SystemSettings,
} from '@serverforge/shared';
import type { CatalogService } from '../catalog/catalog-service.js';
import type { AppConfig } from '../config.js';
import type { AppDatabase, InstanceActivityLogRecord } from '../db/database.js';
import type { CleanupScanResult } from '../services/crash-cleanup-service.js';
import type { CurseForgeService } from '../services/curseforge-service.js';
import { redactSecrets } from '../services/diagnostics-service.js';
import { isLocalOrPrivateHost } from '../services/network-service.js';
import { GuardrailError, type ServerOrchestrator } from '../services/orchestrator.js';
import {
  formatDownloadCountCompact,
  resolveDiscordModpackInput,
} from './modpack-resolver.js';

function formatDiscordCpuField(inst: ServerInstance, stats: InstanceRuntimeStats | null | undefined): string {
  if (stats && inst.status === 'running') {
    const metrics = computeCpuUsageMetrics({
      cpuPercent: stats.cpuPercent,
      cpuLimitCores: inst.cpuLimitCores,
      effectiveHostCores: Math.max(1, os.cpus().length),
      runtime: inst.runtime,
    });
    if (inst.runtime === 'docker') {
      const prioritySuffix =
        inst.cpuPriority && inst.cpuPriority !== 'normal' ? ` • ${CPU_PRIORITY_LABELS[inst.cpuPriority]}` : '';
      return inst.cpuLimitCores != null
        ? `${metrics.headline} (${metrics.barPercent}%)${prioritySuffix}`
        : `${metrics.headline} (Unlimited)${prioritySuffix}`;
    }
    return metrics.headline;
  }
  return inst.runtime === 'docker'
    ? formatCpuLimitSummary(inst.cpuLimitCores, inst.cpuPriority)
    : 'Unbounded (Native)';
}

export interface DiscordActorContext {
  userId: string;
  username: string;
  roleIds: string[];
  isGuildAdmin: boolean;
  channelId: string | null;
}

export interface CommandOutcome {
  ok: boolean;
  title: string;
  description: string;
  color: number;
  ephemeral?: boolean;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
  instanceIdForButtons?: string;
  guideInstanceId?: string;
}

const COLOR_GREEN = 0x10b981;
const COLOR_AMBER = 0xf59e0b;
const COLOR_RED = 0xef4444;
const COLOR_SLATE = 0x475569;

const DISCORD_EMBED_TITLE_MAX = 256;
const DISCORD_EMBED_DESC_MAX = 4096;
const DISCORD_FIELD_NAME_MAX = 256;
const DISCORD_FIELD_VALUE_MAX = 1024;
const DISCORD_EMBED_TOTAL_MAX = 6000;

const SECRET_KEY_RE = /(?:SERVER_PASS\b|PASSWORD|PASSWD|SECRET|TOKEN|API_KEY)/i;

export interface GuideInterpolationContext {
  address: string;
  host: string;
  primaryPort: string;
  publicPorts: Record<string, number>;
  safeConfig: Record<string, string>;
  joinCode?: string | null;
}

export function hasConfiguredPublicHost(publicHost: string, publicHostSource: PublicHostSource): boolean {
  const trimmed = publicHost.trim();
  if (!trimmed) return false;
  if (publicHostSource === 'fallback' || publicHostSource === 'lan') return false;
  if (isLocalOrPrivateHost(trimmed)) return false;
  return true;
}

export function truncateDiscordText(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (maxLen === 1) return '…';
  return `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

function getSecretConfigKeys(template: GameTemplate | null): Set<string> {
  const keys = new Set<string>([
    'RCON_PASSWORD',
    'ADMIN_PASSWORD',
    'SERVER_PASSWORD',
    'SERVER_PASS',
    'FACTORIO_TOKEN',
    'CF_API_KEY',
  ]);
  if (template) {
    for (const field of template.configFields) {
      if (field.type === 'secret' || SECRET_KEY_RE.test(field.key)) {
        keys.add(field.key);
      }
    }
  }
  return keys;
}

function redactInstanceSecrets(text: string, inst: ServerInstance, template: GameTemplate | null): string {
  const secretKeys = getSecretConfigKeys(template);
  let out = text;
  for (const [key, rawVal] of Object.entries(inst.config)) {
    if (!secretKeys.has(key) && !SECRET_KEY_RE.test(key)) continue;
    const val = String(rawVal ?? '').trim();
    if (val.length >= 3) {
      out = out.split(val).join('[REDACTED]');
    }
  }
  return out;
}

export function interpolateGuideText(text: string, ctx: GuideInterpolationContext): string {
  // Replace double-brace placeholders FIRST so {{HOST}} is never partially consumed by {host}.
  const afterDouble = text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_match, rawKey: string) => {
    const upper = rawKey.toUpperCase();
    if (upper === 'ADDRESS') return ctx.address;
    if (upper === 'HOST') return ctx.host;
    if (upper === 'PORT' || upper === 'PORT_PRIMARY') return ctx.primaryPort;
    if (upper === 'JOIN_CODE' || upper === 'JOINCODE') return ctx.joinCode?.trim() || '<check-console-for-code>';
    if (upper.startsWith('PORT_')) {
      const portKey = upper.slice(5).toLowerCase();
      if (portKey in ctx.publicPorts) return String(ctx.publicPorts[portKey]);
      if (portKey === 'game') return ctx.primaryPort;
      return '';
    }
    if (upper in ctx.safeConfig) return ctx.safeConfig[upper] ?? '';
    return '';
  });

  // Replace single-brace placeholders SECOND ({address}, {host}, {port}, {joinCode}, {port_<name>}).
  return afterDouble.replace(/\{\s*([A-Za-z0-9_]+)\s*\}/g, (match, rawKey: string) => {
    const lower = rawKey.toLowerCase();
    if (lower === 'address') return ctx.address;
    if (lower === 'host') return ctx.host;
    if (lower === 'port') return ctx.primaryPort;
    if (lower === 'joincode' || lower === 'join_code') return ctx.joinCode?.trim() || '<check-console-for-code>';
    if (lower.startsWith('port_')) {
      const portKey = lower.slice(5);
      if (portKey in ctx.publicPorts) return String(ctx.publicPorts[portKey]);
      if (portKey === 'game') return ctx.primaryPort;
      return '';
    }
    return match;
  });
}

function sanitizePublicUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (isLocalOrPrivateHost(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function buildGuideModpackInfo(inst: ServerInstance): { name: string; value: string } | null {
  if (inst.gameId === 'minecraft-curseforge') {
    const slug = String(inst.config.CF_SLUG ?? '').trim();
    const fileId = String(inst.config.CF_FILE_ID ?? '').trim();
    const safePageUrl = sanitizePublicUrl(String(inst.config.CF_PAGE_URL ?? ''));
    const parts: string[] = ['CurseForge'];
    if (slug) parts.push(`Pack: \`${slug}\``);
    if (fileId) parts.push(`File ID: \`${fileId}\``);
    if (safePageUrl) parts.push(`[Modpack Page](${safePageUrl})`);
    return { name: 'Modpack', value: parts.join(' • ') };
  }

  if (inst.gameId === 'minecraft-modrinth') {
    const projectId = String(inst.config.MR_PROJECT_ID ?? '').trim();
    const versionId = String(inst.config.MR_VERSION_ID ?? '').trim();
    const parts: string[] = ['Modrinth'];
    if (projectId) parts.push(`Pack: \`${projectId}\``);
    if (versionId) parts.push(`Version: \`${versionId}\``);
    return { name: 'Modpack', value: parts.join(' • ') };
  }

  if (inst.gameId === 'minecraft' || inst.gameId === 'minecraft-custom') {
    const serverType = String(inst.config.SERVER_TYPE ?? '').trim();
    const mcVersion = String(inst.config.MC_VERSION ?? '').trim();
    const loaderVersion = String(inst.config.LOADER_VERSION ?? '').trim();
    const modpackSlug = String(inst.config.MODPACK_SLUG ?? '').trim();
    const parts: string[] = [];
    if (inst.gameId === 'minecraft-custom') {
      parts.push('Custom Modpack');
    }
    if (serverType && serverType !== 'AUTO_DETECT') {
      parts.push(loaderVersion ? `Loader: **${serverType}** (\`${loaderVersion}\`)` : `Loader: **${serverType}**`);
    }
    if (mcVersion) parts.push(`Minecraft: \`${mcVersion}\``);
    if (modpackSlug) parts.push(`Modpack: \`${modpackSlug}\``);
    if (parts.length === 0) return null;
    return {
      name: inst.gameId === 'minecraft-custom' || modpackSlug ? 'Modpack & Loader' : 'Loader & Version',
      value: parts.join(' • '),
    };
  }

  return null;
}

function hasInstanceJoinPassword(inst: ServerInstance): boolean {
  return Boolean(
    String(inst.config.SERVER_PASSWORD ?? '').trim() ||
    String(inst.config.SERVER_PASS ?? '').trim()
  );
}

function formatJoinSummaryField(joinInfo: {
  joinAddress: string;
  connectionMode?: ConnectionModeKind;
  liveJoinCode?: string | null;
  joinCodeLabel?: string | null;
}): { name: string; value: string; inlineValue: string } {
  if (joinInfo.connectionMode === 'invite_code') {
    const label = joinInfo.joinCodeLabel ?? 'Invite Code';
    if (joinInfo.liveJoinCode) {
      return {
        name: label,
        value: `\`${joinInfo.liveJoinCode}\``,
        inlineValue: `${label}: \`${joinInfo.liveJoinCode}\``,
      };
    }
    return {
      name: label,
      value: '_Generating on boot — run `/server guide` once ready_',
      inlineValue: `${label}: _boot to reveal_`,
    };
  }

  if (joinInfo.connectionMode === 'crossplay') {
    const label = joinInfo.joinCodeLabel ?? 'Crossplay Join Code';
    if (joinInfo.liveJoinCode) {
      return {
        name: label,
        value: `\`${joinInfo.liveJoinCode}\` (PC Direct: \`${joinInfo.joinAddress}\`)`,
        inlineValue: `${label}: \`${joinInfo.liveJoinCode}\``,
      };
    }
    return {
      name: label,
      value: `_Pending PlayFab registration_ (PC Direct: \`${joinInfo.joinAddress}\`)`,
      inlineValue: `${label}: _pending_`,
    };
  }

  return {
    name: 'Join Address',
    value: `\`${joinInfo.joinAddress}\``,
    inlineValue: `Join: \`${joinInfo.joinAddress}\``,
  };
}

function formatGuidePorts(
  inst: ServerInstance,
  template: GameTemplate | null,
  connectionMode: ConnectionModeKind = 'direct'
): string {
  if (connectionMode === 'invite_code') {
    return 'No router port forwarding required (Windrose Invite Code NAT relay active)';
  }
  if (template) {
    const publicSpecs = template.ports.filter((p) => !p.internalOnly);
    if (publicSpecs.length > 0) {
      return publicSpecs
        .map((p) => {
          const allocated = inst.ports[p.key] ?? p.defaultPort;
          const proto = p.protocol === 'both' ? 'TCP/UDP' : p.protocol.toUpperCase();
          return `${p.label}: \`${allocated}\` (${proto})`;
        })
        .join('\n');
    }
  } else {
    const entries = Object.entries(inst.ports).filter(
      ([key]) => key.toLowerCase() !== 'rcon' && key.toLowerCase() !== 'rest'
    );
    if (entries.length > 0) {
      return entries.map(([key, port]) => `${key}: \`${port}\``).join('\n');
    }
  }
  return 'No public game ports configured';
}

function buildGuideSteps(
  inst: ServerInstance,
  template: GameTemplate | null,
  ctx: GuideInterpolationContext,
  hasPublicHost: boolean,
  hasJoinPassword: boolean,
  connectionMode: ConnectionModeKind = 'direct',
  liveJoinCode?: string | null
): string {
  if (connectionMode === 'invite_code' || connectionMode === 'crossplay') {
    return buildConnectStepsForDisplay({
      gameName: template?.name ?? inst.gameId,
      connectSteps: template?.connectSteps,
      joinHint: template?.joinHint,
      address: ctx.address,
      host: ctx.host,
      port: ctx.primaryPort,
      hasPublicHost,
      hasJoinPassword,
      connectionMode,
      liveJoinCode,
    })
      .map((step, idx) => `${idx + 1}. ${redactInstanceSecrets(step, inst, template)}`)
      .join('\n');
  }

  const rawSteps = template?.connectSteps?.map((s) => s.trim()).filter(Boolean) ?? [];
  if (rawSteps.length > 0) {
    return rawSteps
      .map((step, idx) => `${idx + 1}. ${redactInstanceSecrets(interpolateGuideText(step, ctx), inst, template)}`)
      .join('\n');
  }

  const gameName = template?.name ?? inst.gameId;
  const rawHint = template?.joinHint?.trim() ?? '';
  if (rawHint) {
    const interpolatedHint = redactInstanceSecrets(interpolateGuideText(rawHint, ctx), inst, template);
    const lines = [`1. Launch **${gameName}**.`, `2. ${interpolatedHint}`];
    if (hasJoinPassword) {
      lines.push('3. Enter the server password (ask the host).');
    }
    return lines.join('\n');
  }

  const lines = hasPublicHost
    ? [
        `1. Launch **${gameName}**.`,
        '2. Open the multiplayer / direct connect menu.',
        `3. Connect to \`${ctx.address}\`.`,
      ]
    : [
        '1. Ask the server host for the public server address (DuckDNS / Public Host is not configured yet).',
        `2. Launch **${gameName}** and open the multiplayer / direct connect menu.`,
        `3. Connect using the host's address on port \`${ctx.primaryPort}\`.`,
      ];

  if (hasJoinPassword) {
    lines.push('4. Enter the server password (ask the host).');
  }
  return lines.join('\n');
}

const ALL_DISCORD_PERMISSIONS: DiscordRolePermissionFlags = {
  launch: true,
  extend: true,
  create: true,
  stop: true,
  flag: true,
  admin: true,
};

export function resolveDiscordPermissions(
  actor: DiscordActorContext,
  settings: SystemSettings
): DiscordRolePermissionFlags {
  if (actor.isGuildAdmin) {
    return { ...ALL_DISCORD_PERMISSIONS };
  }
  const base = settings.discordEveryonePermissions ?? DEFAULT_DISCORD_EVERYONE_PERMISSIONS;
  const eff: DiscordRolePermissionFlags = {
    launch: Boolean(base.launch),
    extend: Boolean(base.extend),
    create: Boolean(base.create),
    stop: Boolean(base.stop),
    flag: Boolean(base.flag),
    admin: Boolean(base.admin),
  };
  if (eff.admin || (settings.discordAdminRoleIds ?? []).some((r) => actor.roleIds.includes(r))) {
    return { ...ALL_DISCORD_PERMISSIONS };
  }
  for (const entry of settings.discordRolePermissions ?? []) {
    if (!actor.roleIds.includes(entry.roleId)) continue;
    if (entry.permissions.admin) {
      return { ...ALL_DISCORD_PERMISSIONS };
    }
    if (entry.permissions.launch) eff.launch = true;
    if (entry.permissions.extend) eff.extend = true;
    if (entry.permissions.create) eff.create = true;
    if (entry.permissions.stop) eff.stop = true;
    if (entry.permissions.flag) eff.flag = true;
  }
  return eff;
}

export function hasDiscordPermission(
  actor: DiscordActorContext,
  permission: DiscordPermissionKey,
  settings: SystemSettings
): boolean {
  const perms = resolveDiscordPermissions(actor, settings);
  return perms.admin || Boolean(perms[permission]);
}

export function hasDiscordAdminAccess(actor: DiscordActorContext, settings: SystemSettings): boolean {
  return hasDiscordPermission(actor, 'admin', settings);
}

export function hasDiscordBootAccess(actor: DiscordActorContext, settings: SystemSettings): boolean {
  return hasDiscordPermission(actor, 'launch', settings);
}

export function hasDiscordExtendAccess(actor: DiscordActorContext, settings: SystemSettings): boolean {
  return hasDiscordPermission(actor, 'extend', settings);
}

export function hasDiscordCreateAccess(actor: DiscordActorContext, settings: SystemSettings): boolean {
  return hasDiscordPermission(actor, 'create', settings);
}

export function hasDiscordFlagAccess(actor: DiscordActorContext, settings: SystemSettings): boolean {
  return hasDiscordPermission(actor, 'flag', settings);
}

export type DiscordDeniedTarget = DiscordPermissionKey | 'interact' | 'server_card';

export function hasAnyDiscordInteractionAccess(
  actor: DiscordActorContext,
  settings: SystemSettings
): boolean {
  const perms = resolveDiscordPermissions(actor, settings);
  return (
    perms.admin ||
    perms.launch ||
    perms.extend ||
    perms.create ||
    perms.stop ||
    perms.flag
  );
}

export function hasDiscordServerCardAccess(
  actor: DiscordActorContext,
  settings: SystemSettings
): boolean {
  const perms = resolveDiscordPermissions(actor, settings);
  return perms.admin || perms.launch || perms.extend || perms.stop || perms.flag;
}

export function getDiscordRoleIdsForPermission(
  permission: DiscordDeniedTarget,
  settings: SystemSettings
): string[] {
  const ids = new Set<string>();
  for (const entry of settings.discordRolePermissions ?? []) {
    const id = entry.roleId.trim();
    if (!id) continue;
    const grants =
      permission === 'interact'
        ? entry.permissions.admin ||
          entry.permissions.launch ||
          entry.permissions.extend ||
          entry.permissions.create ||
          entry.permissions.stop ||
          entry.permissions.flag
        : permission === 'server_card'
          ? entry.permissions.admin ||
            entry.permissions.launch ||
            entry.permissions.extend ||
            entry.permissions.stop ||
            entry.permissions.flag
          : entry.permissions[permission] || entry.permissions.admin;
    if (grants) {
      ids.add(id);
    }
  }
  for (const adminId of settings.discordAdminRoleIds ?? []) {
    const id = adminId.trim();
    if (id) ids.add(id);
  }
  return Array.from(ids);
}

export function buildPermissionDeniedOutcome(
  permission: DiscordDeniedTarget,
  actionLabel: string,
  settings: SystemSettings
): CommandOutcome {
  const allowedRoleIds = getDiscordRoleIdsForPermission(permission, settings);
  const roleHint =
    allowedRoleIds.length > 0
      ? ` Required role: ${allowedRoleIds
          .slice(0, 5)
          .map((id) => `<@&${id}>`)
          .join(', ')} (or Discord Admin).`
      : ' Only Discord Server Administrators or roles configured in ServerForge Settings can perform this action.';
  return {
    ok: false,
    title: 'Permission Denied',
    description: `You do not have permission to ${actionLabel}.${roleHint}`,
    color: COLOR_RED,
    ephemeral: true,
  };
}

/**
 * Returns true if the Discord user is allowed to view/control the given server instance.
 * Servers listed in `settings.discordRestrictedInstanceIds` are locked to Discord Admins only (#221).
 */
export function canAccessDiscordInstance(
  actor: DiscordActorContext,
  instanceId: string,
  settings: SystemSettings
): boolean {
  if (hasDiscordAdminAccess(actor, settings)) return true;
  return !(settings.discordRestrictedInstanceIds ?? []).includes(instanceId);
}

export function canStopFromDiscord(
  actor: DiscordActorContext,
  _instance: ServerInstance,
  settings: SystemSettings
): boolean {
  return hasDiscordPermission(actor, 'stop', settings);
}

/**
 * Parses a Discord Extend Idle Grace text input accepting whole numbers with `m` (minutes)
 * or `h` (hours), e.g. `30m`, `90m`, `2h`, `4h` (bare whole numbers default to minutes) (#238).
 */
export function parseExtendDurationInput(
  raw: string
): { ok: true; minutes: number; formatted: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(\d+)\s*([mh])?$/i);
  if (!match) {
    return {
      ok: false,
      error: 'Enter a whole number with `m` for minutes or `h` for hours (for example: `30m`, `90m`, `2h`, or `4h`).',
    };
  }
  const qty = Number.parseInt(match[1], 10);
  const unit = (match[2] ?? 'm').toLowerCase() as 'm' | 'h';
  if (!Number.isInteger(qty) || qty <= 0) {
    return {
      ok: false,
      error: 'Extension amount must be a positive whole number (for example: `30m` or `2h`).',
    };
  }
  const rawMinutes = unit === 'h' ? qty * 60 : qty;
  const clampedMinutes = Math.min(1440, rawMinutes);
  const formatted =
    unit === 'h'
      ? clampedMinutes < rawMinutes
        ? `+${clampedMinutes}m (capped at 24h)`
        : `+${qty}h (+${clampedMinutes}m)`
      : `+${clampedMinutes}m`;
  return { ok: true, minutes: clampedMinutes, formatted };
}

export interface DiscordRamDropdownOption {
  gb: number;
  label: string;
  description: string;
  isDefault: boolean;
  requiresApproval: boolean;
}

/**
 * Builds clean RAM dropdown options bounded by [discordUserMinRamGb, discordUserMaxRamGb]
 * (and optional host safe RAM cap), pre-selecting the game's Recommended RAM as default (#222).
 */
export function buildDiscordRamDropdownOptions(
  template: GameTemplate,
  settings: SystemSettings,
  hostSafeMaxGb?: number | null
): {
  options: DiscordRamDropdownOption[];
  defaultGb: number;
  minGb: number;
  maxGb: number;
} {
  const cfgMin = Math.max(1, Math.round(settings.discordUserMinRamGb ?? 2));
  const cfgMax = Math.max(cfgMin, Math.round(settings.discordUserMaxRamGb ?? 32));
  const boundedMax =
    hostSafeMaxGb && Number.isFinite(hostSafeMaxGb) && hostSafeMaxGb >= 1
      ? Math.max(cfgMin, Math.min(cfgMax, Math.floor(hostSafeMaxGb)))
      : cfgMax;
  const minGb = Math.min(boundedMax, Math.max(cfgMin, template.resources.minRamGb));
  const maxGb = Math.max(minGb, boundedMax);
  const recommendedGb = Math.min(maxGb, Math.max(minGb, template.resources.recommendedRamGb));

  const standardSteps = [2, 4, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64, 96, 128];
  const stepSet = new Set<number>(standardSteps.filter((gb) => gb >= minGb && gb <= maxGb));
  stepSet.add(minGb);
  stepSet.add(maxGb);
  stepSet.add(recommendedGb);

  const sorted = Array.from(stepSet)
    .sort((a, b) => a - b)
    .slice(0, 25);

  const options: DiscordRamDropdownOption[] = sorted.map((gb) => {
    const isDefault = gb === recommendedGb;
    const requiresApproval = gb > template.resources.recommendedRamGb;
    return {
      gb,
      label: isDefault ? `${gb} GB (Recommended)` : `${gb} GB`,
      description: isDefault
        ? 'Default recommended RAM — instant deploy'
        : requiresApproval
          ? 'Above game default — requires Admin approval'
          : 'Below game default — instant deploy',
      isDefault,
      requiresApproval,
    };
  });

  return { options, defaultGb: recommendedGb, minGb, maxGb };
}

export function formatRemainingMinutes(isoDate: string): string {
  const diffMin = Math.max(0, Math.round((new Date(isoDate).getTime() - Date.now()) / 60_000));
  if (diffMin >= 60) {
    const h = Math.floor(diffMin / 60);
    const m = diffMin % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  return `${diffMin}m`;
}

/**
 * Returns remaining minutes until idle auto-shutdown when an empty countdown is active, or null.
 */
export function getEmptyStopMinutesRemaining(inst: ServerInstance, nowMs = Date.now()): number | null {
  const lease = inst.activeLease;
  if (!lease || !lease.emptySince || lease.idleTimeoutMinutes <= 0) return null;
  const deadlineMs = new Date(lease.emptySince).getTime() + lease.idleTimeoutMinutes * 60_000;
  return Math.max(0, Math.ceil((deadlineMs - nowMs) / 60_000));
}

/**
 * Formats a concise human-readable auto-shutdown status label for player-driven temp boots (#184).
 */
export function formatLeaseStatusLabel(
  inst: ServerInstance,
  template?: GameTemplate | null,
  nowMs = Date.now()
): string | null {
  const lease = inst.activeLease;
  if (!lease) return null;

  const emptyRemaining = getEmptyStopMinutesRemaining(inst, nowMs);
  if (emptyRemaining !== null) {
    return emptyRemaining <= 0 ? 'Empty — stopping soon' : `Empty — stopping in ${emptyRemaining}m`;
  }

  const supportsCount =
    template?.query.protocol !== 'none' &&
    !(template?.query.protocol === 'satisfactory-api' && !String(inst.config.SATISFACTORY_API_TOKEN ?? '').trim());

  if (!supportsCount || lease.idleTimeoutMinutes <= 0) {
    return 'Temp boot — stops at nightly reboot';
  }
  return `Auto-stop: ${lease.idleTimeoutMinutes}m after empty`;
}

export type CreatePermissionDecision =
  | { mode: 'instant_admin' }
  | { mode: 'instant_user_first' }
  | { mode: 'approval_required'; reason: DiscordCreateRequestReason };

/**
 * Evaluates whether a Discord user can instant-create a server of `gameId` or needs Admin Approval (#46, #87, #223):
 * - Admins & Admin Roles: always instant.
 * - Regular users: instant when self-service is enabled, game is permitted, no duplicate (if duplicate approval is ON),
 *   running servers are below the online threshold, and defaults weren't overridden; otherwise routed to Admin Approval.
 */
export function canUserInstantCreateGame(
  actor: DiscordActorContext,
  gameId: string,
  settings: SystemSettings,
  existingInstances: ServerInstance[],
  options: { runningServerCount?: number; changedDefaults?: boolean } = {}
): CreatePermissionDecision {
  if (hasDiscordAdminAccess(actor, settings)) {
    return { mode: 'instant_admin' };
  }
  if (!hasDiscordCreateAccess(actor, settings)) {
    return { mode: 'approval_required', reason: 'non_allowed_role' };
  }
  if (!settings.discordAllowUserFirstCreate) {
    return { mode: 'approval_required', reason: 'self_service_disabled' };
  }
  if (
    settings.discordUserCreateAllowedGames.length > 0 &&
    !settings.discordUserCreateAllowedGames.includes(gameId)
  ) {
    return { mode: 'approval_required', reason: 'restricted_game' };
  }
  if (
    settings.discordRequireApprovalForDuplicates !== false &&
    existingInstances.some((inst) => inst.gameId === gameId)
  ) {
    return { mode: 'approval_required', reason: 'duplicate_game' };
  }
  const activeOnline =
    options.runningServerCount ??
    existingInstances.filter(
      (i) => i.status === 'running' || i.status === 'starting' || i.status === 'installing'
    ).length;
  const threshold = settings.discordApprovalOnlineServerThreshold ?? 2;
  if (threshold > 0 && activeOnline >= threshold) {
    return { mode: 'approval_required', reason: 'online_server_limit' };
  }
  if (options.changedDefaults) {
    return { mode: 'approval_required', reason: 'custom_defaults' };
  }
  return { mode: 'instant_user_first' };
}

export interface ModpackCreateDraft {
  id: string;
  userId: string;
  username: string;
  gameId: string;
  serverName: string;
  baseConfig: Record<string, string | number | boolean>;
  memoryLimitMb?: number;
  candidates: CurseForgeModpackSummary[];
  expiresAtMs: number;
}

const MAX_PENDING_REQUESTS_PER_USER = 3;
const MODPACK_DRAFT_TTL_MS = 10 * 60_000;

export class DiscordCommandHandler {
  private readonly modpackDrafts = new Map<string, ModpackCreateDraft>();
  private readonly bootingCreatedInstanceByUser = new Map<string, string>();
  private readonly createInFlightByUser = new Set<string>();
  private readonly requestTimestampsByUser = new Map<string, number[]>();

  constructor(
    private readonly config: AppConfig,
    private readonly db: AppDatabase,
    private readonly catalog: CatalogService,
    private readonly orchestrator: ServerOrchestrator,
    private readonly curseforge?: CurseForgeService
  ) {}

  getAutocompleteChoices(query: string): Array<{ name: string; value: string }> {
    const q = query.trim().toLowerCase();
    return this.orchestrator
      .listInstances()
      .filter((inst) => inst.discordEnabled)
      .filter((inst) => !q || inst.name.toLowerCase().includes(q) || inst.slug.toLowerCase().includes(q))
      .slice(0, 25)
      .map((inst) => ({
        name: `${inst.name} [${inst.status}]`,
        value: inst.slug,
      }));
  }

  getGameAutocompleteChoices(query: string): Array<{ name: string; value: string }> {
    const q = query.trim().toLowerCase();
    return this.catalog
      .listTemplates()
      .filter(
        (tpl) =>
          !q ||
          tpl.name.toLowerCase().includes(q) ||
          tpl.shortName.toLowerCase().includes(q) ||
          tpl.id.toLowerCase().includes(q)
      )
      .slice(0, 25)
      .map((tpl) => ({
        name: truncateDiscordText(`${tpl.name} (${tpl.resources.minRamGb} GB RAM)`, 100),
        value: tpl.id,
      }));
  }

  handleList(): CommandOutcome {
    const settings = this.db.getSettings(this.config.publicHost);
    const instances = this.orchestrator.listInstances().filter((i) => i.discordEnabled);
    const running = this.orchestrator.getRunningCount();

    if (instances.length === 0) {
      return {
        ok: true,
        title: 'ServerForge — Game Servers',
        description:
          'No Discord-enabled game servers have been deployed yet. Click **+ New Server** on the App Splash Screen or run `/server create`.',
        color: COLOR_SLATE,
        ephemeral: true,
      };
    }

    const fields = instances.slice(0, 25).map((inst) => {
      const tpl = this.catalog.getTemplate(inst.gameId);
      const joinSummary = formatJoinSummaryField(this.orchestrator.getJoinAddressInfo(inst));
      const statusBadge =
        inst.status === 'running'
          ? '🟢 ONLINE'
          : inst.status === 'starting' || inst.status === 'installing'
            ? `🟡 ${inst.status.toUpperCase()}`
            : inst.status === 'error'
              ? '🔴 ERROR'
              : '⚫ OFFLINE';

      const parts = [statusBadge];
      if (inst.status === 'running') {
        parts.push(joinSummary.inlineValue);
        if (inst.stats?.playerCount !== null && inst.stats?.playerCount !== undefined) {
          parts.push(`Players: **${inst.stats.playerCount}/${inst.stats.maxPlayers ?? '?'}**`);
        }
        const leaseLabel = formatLeaseStatusLabel(inst, tpl);
        if (leaseLabel) {
          parts.push(leaseLabel);
        }
      } else {
        parts.push(`${tpl?.shortName ?? inst.gameId} • ${tpl?.resources.minRamGb ?? '?'} GB RAM`);
      }

      return {
        name: `${inst.name} (\`${inst.slug}\`)`,
        value: parts.join(' • '),
        inline: false,
      };
    });

    return {
      ok: true,
      title: `ServerForge — Game Servers (${running}/${settings.maxConcurrentServers} Running)`,
      description:
        'Pick a server from the App Splash Screen dropdown, or use `/server start <name>` and `/server guide <name>`.',
      color: COLOR_GREEN,
      fields,
      ephemeral: true,
    };
  }

  async handleStart(
    actor: DiscordActorContext,
    serverIdentifier: string,
    idleTimeoutMinutesOverride?: number
  ): Promise<CommandOutcome> {
    const settings = this.db.getSettings(this.config.publicHost);
    if (!hasDiscordBootAccess(actor, settings)) {
      return buildPermissionDeniedOutcome('launch', 'start game servers', settings);
    }

    const existing = this.orchestrator.getInstance(serverIdentifier);
    if (!existing) {
      return {
        ok: false,
        title: 'Server Not Found',
        description: `Could not find a server named \`${serverIdentifier}\`. Run \`/server list\` to see available servers.`,
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    if (!existing.discordEnabled) {
      return {
        ok: false,
        title: 'Discord Boot Disabled',
        description: `\`${existing.name}\` is restricted to Web Dashboard management only.`,
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    if (!canAccessDiscordInstance(actor, existing.id, settings)) {
      return {
        ok: false,
        title: 'Restricted Server',
        description: `\`${existing.name}\` is restricted to Discord Admins only.`,
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    const idleMinutes =
      idleTimeoutMinutesOverride !== undefined
        ? Math.max(0, Math.min(1440, Math.round(idleTimeoutMinutesOverride)))
        : settings.defaultIdleTimeoutMinutes;

    try {
      const started = await this.orchestrator.startInstance(existing.id, {
        temporary: true,
        idleTimeoutMinutes: idleMinutes,
        requestedBy: actor.username,
        requestedById: actor.userId,
        source: 'discord',
      });

      const template = this.catalog.getTemplate(started.gameId);
      const joinSummary = formatJoinSummaryField(this.orchestrator.getJoinAddressInfo(started));
      const leaseLabel = formatLeaseStatusLabel(started, template) ?? 'Active';

      return {
        ok: true,
        title: `${started.name} is Online`,
        description: `Booted by **${actor.username}**. The server stays online as long as players are connected and saves & stops cleanly once empty.`,
        color: COLOR_GREEN,
        ephemeral: true,
        fields: [
          { name: joinSummary.name, value: joinSummary.value, inline: true },
          { name: 'Auto-Shutdown', value: leaseLabel, inline: true },
        ],
        instanceIdForButtons: started.id,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        title: err instanceof GuardrailError ? 'Server Guardrail Blocked Boot' : 'Failed to Boot Server',
        description: message,
        color: COLOR_AMBER,
        ephemeral: true,
      };
    }
  }

  handleExtend(actor: DiscordActorContext, serverIdentifier: string, extraMinutes = 30): CommandOutcome {
    const settings = this.db.getSettings(this.config.publicHost);
    if (!hasDiscordExtendAccess(actor, settings)) {
      return buildPermissionDeniedOutcome('extend', 'extend server idle timers', settings);
    }

    const inst = this.orchestrator.getInstance(serverIdentifier);
    if (!inst) {
      return {
        ok: false,
        title: 'Server Not Found',
        description: `Could not find \`${serverIdentifier}\`.`,
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    try {
      const lease = this.orchestrator.extendLease(inst.id, extraMinutes, actor.username, 'discord');
      return {
        ok: true,
        title: `Idle Grace Extended — ${inst.name}`,
        description: `**${actor.username}** extended the empty-server auto-shutdown grace to **${lease.idleTimeoutMinutes}m** after empty.`,
        color: COLOR_GREEN,
        ephemeral: true,
        instanceIdForButtons: inst.id,
      };
    } catch (err) {
      return {
        ok: false,
        title: 'Could Not Extend Idle Grace',
        description: err instanceof Error ? err.message : String(err),
        color: COLOR_AMBER,
        ephemeral: true,
      };
    }
  }

  handleMakePermanent(actor: DiscordActorContext, serverIdentifier: string): CommandOutcome {
    const settings = this.db.getSettings(this.config.publicHost);
    if (!hasDiscordAdminAccess(actor, settings)) {
      return {
        ok: false,
        title: 'Admin Permission Required',
        description: 'Only Discord admins or configured Admin Roles can promote a server to permanent.',
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    const inst = this.orchestrator.getInstance(serverIdentifier);
    if (!inst) {
      return {
        ok: false,
        title: 'Server Not Found',
        description: `Could not find \`${serverIdentifier}\`.`,
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    this.orchestrator.promoteToPermanent(inst.id, actor.username, 'discord');
    return {
      ok: true,
      title: `Promoted to Permanent — ${inst.name}`,
      description: `**${actor.username}** removed idle auto-shutdown for **${inst.name}**. It will stay online until manually stopped.`,
      color: COLOR_GREEN,
      ephemeral: true,
    };
  }

  async handleStop(actor: DiscordActorContext, serverIdentifier: string): Promise<CommandOutcome> {
    const settings = this.db.getSettings(this.config.publicHost);
    const inst = this.orchestrator.getInstance(serverIdentifier);
    if (!inst) {
      return {
        ok: false,
        title: 'Server Not Found',
        description: `Could not find \`${serverIdentifier}\`.`,
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    if (!canStopFromDiscord(actor, inst, settings)) {
      const stopRoleIds = getDiscordRoleIdsForPermission('stop', settings);
      if (stopRoleIds.length > 0) {
        const denied = buildPermissionDeniedOutcome('stop', 'stop running servers', settings);
        return {
          ...denied,
          description: `${denied.description} If there is an issue, click **🚩 Flag** to alert an Admin.`,
        };
      }
      return {
        ok: false,
        title: 'Permission Denied',
        description:
          'Only Discord Admins can stop a running server unless granted Stop permission in ServerForge Settings. If there is an issue, click **🚩 Flag** to alert an Admin.',
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    if (inst.status === 'stopped') {
      return {
        ok: true,
        title: `${inst.name} is Already Stopped`,
        description: 'No action needed.',
        color: COLOR_SLATE,
        ephemeral: true,
      };
    }

    await this.orchestrator.stopInstance(inst.id, actor.username, 'discord', 'Stopped via Discord');
    return {
      ok: true,
      title: `${inst.name} Saved & Stopped`,
      description: `Gracefully saved and shut down by **${actor.username}**.`,
      color: COLOR_SLATE,
      ephemeral: true,
    };
  }

  async handleStatus(serverIdentifier: string): Promise<CommandOutcome> {
    const inst = this.orchestrator.getInstance(serverIdentifier);
    if (!inst) {
      return {
        ok: false,
        title: 'Server Not Found',
        description: `Could not find \`${serverIdentifier}\`.`,
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    const template = this.catalog.getTemplate(inst.gameId);
    const stats = inst.status === 'running' ? await this.orchestrator.refreshInstanceStats(inst.id) : null;
    const joinSummary = formatJoinSummaryField(this.orchestrator.getJoinAddressInfo(inst));
    const fields: Array<{ name: string; value: string; inline?: boolean }> = [
      { name: 'Status', value: `\`${inst.status.toUpperCase()}\``, inline: true },
      { name: joinSummary.name, value: joinSummary.value, inline: true },
    ];

    if (stats) {
      fields.push({
        name: 'Players',
        value:
          stats.playerCount !== null ? `${stats.playerCount}/${stats.maxPlayers ?? '?'}` : 'Query unavailable',
        inline: true,
      });
      fields.push({
        name: 'Memory',
        value: stats.memoryMb > 0 ? `${stats.memoryMb} MB` : `${inst.memoryLimitMb} MB cap`,
        inline: true,
      });
      fields.push({
        name: 'CPU',
        value: formatDiscordCpuField(inst, stats),
        inline: true,
      });
    } else if (inst.runtime === 'docker') {
      fields.push({
        name: 'CPU Cap',
        value: formatCpuLimitSummary(inst.cpuLimitCores, inst.cpuPriority),
        inline: true,
      });
    }

    const leaseLabel = formatLeaseStatusLabel(inst, template);
    if (leaseLabel && inst.activeLease) {
      fields.push({
        name: 'Auto-Shutdown',
        value: `${leaseLabel} (started by ${inst.activeLease.requestedBy})`,
        inline: false,
      });
    }

    return {
      ok: true,
      title: `Status — ${inst.name}`,
      description: inst.lastError ? `Last error: ${inst.lastError}` : `Runtime: \`${inst.runtime}\``,
      color: inst.status === 'running' ? COLOR_GREEN : COLOR_SLATE,
      fields,
      ephemeral: true,
      instanceIdForButtons: inst.status === 'running' ? inst.id : undefined,
      guideInstanceId: inst.discordEnabled ? inst.id : undefined,
    };
  }

  /**
   * Public friend-facing command: returns live Online/Offline status, player count, copyable WAN/DuckDNS
   * join address & public ports, modpack/loader details, and interpolated per-game connect steps.
   */
  async handleGuide(serverIdentifier: string): Promise<CommandOutcome> {
    const query = serverIdentifier.trim();
    const inst = this.orchestrator.getInstance(query);
    if (!inst) {
      return {
        ok: false,
        title: 'Server Not Found',
        description: `Could not find a server named \`${query || serverIdentifier}\`. Run \`/server list\` to see available servers.`,
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    if (!inst.discordEnabled) {
      return {
        ok: false,
        title: 'Discord Guide Disabled',
        description: `\`${inst.name}\` is restricted to Web Dashboard management only.`,
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    const template = this.catalog.getTemplate(inst.gameId);
    let stats = inst.status === 'running' ? (inst.stats ?? null) : null;
    if (inst.status === 'running') {
      try {
        const fresh = await this.orchestrator.refreshInstanceStats(inst.id);
        if (fresh) stats = fresh;
      } catch {
        // Keep cached stats or null — never fail guide generation on query timeout/error
      }
    }

    const joinInfo = this.orchestrator.getJoinAddressInfo(inst);
    const connectionMode = joinInfo.connectionMode;
    const liveJoinCode = joinInfo.liveJoinCode;
    const joinCodeLabel = joinInfo.joinCodeLabel;
    const hasPublicHost = hasConfiguredPublicHost(joinInfo.publicHost, joinInfo.publicHostSource);
    const primarySpec = template?.ports.find((p) => p.primary) ?? template?.ports[0];
    const primaryPortNum = primarySpec
      ? (inst.ports[primarySpec.key] ?? primarySpec.defaultPort)
      : Object.values(inst.ports)[0];
    const primaryPort = primaryPortNum !== undefined ? String(primaryPortNum) : 'default';
    const publicAddress = hasPublicHost
      ? primaryPortNum !== undefined
        ? `${joinInfo.publicHost}:${primaryPortNum}`
        : joinInfo.publicHost
      : '';

    const publicPorts: Record<string, number> = {};
    if (template) {
      for (const p of template.ports) {
        if (p.internalOnly) continue;
        const allocated = inst.ports[p.key] ?? p.defaultPort;
        publicPorts[p.key.toLowerCase()] = allocated;
      }
    } else {
      for (const [key, port] of Object.entries(inst.ports)) {
        const lower = key.toLowerCase();
        if (lower === 'rcon' || lower === 'rest') continue;
        publicPorts[lower] = port;
      }
    }

    const secretKeys = getSecretConfigKeys(template);
    const safeConfig: Record<string, string> = {};
    for (const [key, rawVal] of Object.entries(inst.config)) {
      if (secretKeys.has(key) || SECRET_KEY_RE.test(key)) continue;
      safeConfig[key.toUpperCase()] = String(rawVal ?? '').trim();
    }

    const ctx: GuideInterpolationContext = {
      address: hasPublicHost ? publicAddress : '<ask-host-for-address>',
      host: hasPublicHost ? joinInfo.publicHost : '<ask-host-for-host>',
      primaryPort,
      publicPorts,
      safeConfig,
      joinCode: liveJoinCode,
    };

    const hasJoinPassword = hasInstanceJoinPassword(inst);

    const statusValue =
      inst.status === 'running'
        ? '🟢 ONLINE'
        : inst.status === 'starting' || inst.status === 'installing'
          ? `🟡 ${inst.status.toUpperCase()}`
          : inst.status === 'error'
            ? '🔴 ERROR'
            : '⚫ OFFLINE';

    const playersValue =
      inst.status === 'running'
        ? stats && stats.playerCount !== null && stats.playerCount !== undefined
          ? `${stats.playerCount}/${stats.maxPlayers ?? '?'}`
          : 'Query unavailable'
        : 'Offline (0 online)';

    const duckDnsNote =
      joinInfo.publicHostSource === 'duckdns' || joinInfo.publicHostSource === 'detected_duckdns'
        ? '\n*(via DuckDNS)*'
        : '';

    const joinAddressValue = hasPublicHost
      ? `\`\`\`\n${publicAddress}\n\`\`\`${duckDnsNote}`
      : '⚠️ Public join address is not configured yet. Ask the host to configure **DuckDNS** or a **Public Host** in ServerForge (**Settings → Networking**).';

    const fields: Array<{ name: string; value: string; inline?: boolean }> = [
      { name: 'Status', value: statusValue, inline: true },
      { name: 'Players', value: playersValue, inline: true },
    ];

    if (hasJoinPassword) {
      fields.push({
        name: 'Join Password',
        value: 'Password required — ask the host',
        inline: true,
      });
    }

    if (connectionMode === 'invite_code') {
      const label = joinCodeLabel ?? 'Invite Code';
      const codeValue = liveJoinCode
        ? `\`\`\`\n${liveJoinCode}\n\`\`\`\n*(Windrose NAT punch-through relay — no router port forwarding required)*`
        : '⚠️ Invite Code not detected yet — start the server and run `/server guide` again once booted (or check Live Console).';
      fields.push({ name: label, value: codeValue, inline: false });
    } else if (connectionMode === 'crossplay') {
      const label = joinCodeLabel ?? 'Crossplay Join Code';
      const codeValue = liveJoinCode
        ? `\`\`\`\n${liveJoinCode}\n\`\`\`\n*(Valheim Crossplay via PlayFab${hasPublicHost ? ` • PC Direct: \`${publicAddress}\`` : ''})*`
        : `⚠️ Crossplay Join Code is still generating — run \`/server guide\` once PlayFab registers.${hasPublicHost ? `\nPC Direct Address: \`${publicAddress}\`` : ''}`;
      fields.push({ name: label, value: codeValue, inline: false });
    } else {
      fields.push({ name: 'Join Address', value: joinAddressValue, inline: false });
    }

    fields.push({ name: 'Ports', value: formatGuidePorts(inst, template, connectionMode), inline: false });

    const modpackInfo = buildGuideModpackInfo(inst);
    if (modpackInfo) {
      fields.push({
        name: modpackInfo.name,
        value: redactInstanceSecrets(modpackInfo.value, inst, template),
        inline: false,
      });
    }

    const stepsFieldIndex = fields.length;
    fields.push({
      name: 'How to Connect',
      value: buildGuideSteps(inst, template, ctx, hasPublicHost, hasJoinPassword, connectionMode, liveJoinCode),
      inline: false,
    });

    if (inst.status === 'running' && inst.activeLease) {
      const leaseLabel = formatLeaseStatusLabel(inst, template) ?? 'Active';
      fields.push({
        name: 'Auto-Shutdown',
        value: `${leaseLabel} (started by ${inst.activeLease.requestedBy})`,
        inline: false,
      });
    }

    const gameName = template?.name ?? inst.gameId;
    const rawDescription =
      inst.status === 'running'
        ? `**${gameName}** is currently **online** and ready to join.`
        : inst.status === 'starting' || inst.status === 'installing'
          ? `**${gameName}** is currently **${inst.status}** — you can copy the connection details below while it finishes booting.`
          : `**${gameName}** is currently **offline**. Use the App Splash Screen or \`/server start ${inst.slug}\` to boot it when you're ready to play.`;

    const title = truncateDiscordText(`How to Connect — ${inst.name}`, DISCORD_EMBED_TITLE_MAX);
    const description = truncateDiscordText(rawDescription, DISCORD_EMBED_DESC_MAX);

    const boundedFields = fields.map((f) => ({
      ...f,
      name: truncateDiscordText(f.name, DISCORD_FIELD_NAME_MAX),
      value: truncateDiscordText(f.value, DISCORD_FIELD_VALUE_MAX),
    }));

    const calcTotal = () =>
      title.length + description.length + boundedFields.reduce((acc, f) => acc + f.name.length + f.value.length, 0);

    let overflow = calcTotal() - DISCORD_EMBED_TOTAL_MAX;
    if (overflow > 0 && boundedFields[stepsFieldIndex]) {
      const targetMax = Math.max(32, boundedFields[stepsFieldIndex].value.length - overflow);
      boundedFields[stepsFieldIndex] = {
        ...boundedFields[stepsFieldIndex],
        value: truncateDiscordText(boundedFields[stepsFieldIndex].value, targetMax),
      };
      overflow = calcTotal() - DISCORD_EMBED_TOTAL_MAX;
    }
    if (overflow > 0) {
      const indices = boundedFields.map((_, idx) => idx).sort((a, b) => boundedFields[b].value.length - boundedFields[a].value.length);
      for (const idx of indices) {
        if (overflow <= 0) break;
        const curLen = boundedFields[idx].value.length;
        if (curLen <= 16) continue;
        const targetMax = Math.max(16, curLen - overflow);
        boundedFields[idx] = {
          ...boundedFields[idx],
          value: truncateDiscordText(boundedFields[idx].value, targetMax),
        };
        overflow = calcTotal() - DISCORD_EMBED_TOTAL_MAX;
      }
    }

    const color =
      inst.status === 'running'
        ? COLOR_GREEN
        : inst.status === 'starting' || inst.status === 'installing'
          ? COLOR_AMBER
          : inst.status === 'error'
            ? COLOR_RED
            : COLOR_SLATE;

    return {
      ok: true,
      title,
      description,
      color,
      fields: boundedFields,
      ephemeral: true,
    };
  }

  /**
   * Admin command: triggers a world backup snapshot for a server from Discord.
   */
  async handleBackup(
    actor: DiscordActorContext,
    serverIdentifier: string,
    note?: string
  ): Promise<CommandOutcome> {
    const settings = this.db.getSettings(this.config.publicHost);
    if (!hasDiscordAdminAccess(actor, settings)) {
      return {
        ok: false,
        title: 'Admin Permission Required',
        description: 'Only Discord admins or configured Admin Roles can trigger backups from Discord.',
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    const inst = this.orchestrator.getInstance(serverIdentifier);
    if (!inst) {
      return {
        ok: false,
        title: 'Server Not Found',
        description: `Could not find a server named \`${serverIdentifier}\`.`,
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    try {
      const backup = await this.orchestrator.createBackup(
        inst.id,
        note?.trim() || `Discord backup by ${actor.username}`,
        actor.username
      );
      const sizeMb = (backup.sizeBytes / (1024 * 1024)).toFixed(2);
      this.orchestrator.emit('instance:audit', {
        action: 'backup',
        instance: inst,
        actor: actor.username,
        source: 'discord',
        summary: `Created backup \`${backup.filename}\` (${sizeMb} MB) for **${inst.name}**`,
      });
      return {
        ok: true,
        title: `Backup Created — ${inst.name}`,
        description: `World snapshot saved by **${actor.username}**.`,
        color: COLOR_GREEN,
        ephemeral: true,
        fields: [
          { name: 'Archive', value: `\`${backup.filename}\``, inline: true },
          { name: 'Size', value: `${sizeMb} MB`, inline: true },
          { name: 'Note', value: backup.note || '—', inline: false },
        ],
      };
    } catch (err) {
      return {
        ok: false,
        title: 'Backup Failed',
        description: err instanceof Error ? err.message : String(err),
        color: COLOR_RED,
        ephemeral: true,
      };
    }
  }

  /**
   * Admin command: broadcasts an in-game announcement to a running server via RCON/stdin.
   */
  async handleSay(
    actor: DiscordActorContext,
    serverIdentifier: string,
    message: string
  ): Promise<CommandOutcome> {
    const settings = this.db.getSettings(this.config.publicHost);
    if (!hasDiscordAdminAccess(actor, settings)) {
      return {
        ok: false,
        title: 'Admin Permission Required',
        description: 'Only Discord admins or configured Admin Roles can broadcast announcements.',
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    const cleanMessage = message.replace(/[\r\n\0\x00-\x1f\x7f]+/g, ' ').trim();
    if (!cleanMessage) {
      return {
        ok: false,
        title: 'Empty Message',
        description: 'Provide a non-empty message to broadcast.',
        color: COLOR_AMBER,
        ephemeral: true,
      };
    }

    const inst = this.orchestrator.getInstance(serverIdentifier);
    if (!inst) {
      return {
        ok: false,
        title: 'Server Not Found',
        description: `Could not find a server named \`${serverIdentifier}\`.`,
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    if (inst.status !== 'running') {
      return {
        ok: false,
        title: 'Server Offline',
        description: `**${inst.name}** must be running to broadcast an in-game message.`,
        color: COLOR_AMBER,
        ephemeral: true,
      };
    }

    const isMinecraft =
      inst.gameId === 'minecraft' ||
      inst.gameId === 'minecraft-curseforge' ||
      inst.gameId === 'minecraft-modrinth' ||
      inst.gameId === 'minecraft-custom';
    const taggedMessage = `[Discord/${actor.username}] ${cleanMessage}`;
    const command = isMinecraft
      ? `tellraw @a ${JSON.stringify({ text: taggedMessage })}`
      : inst.gameId === 'ark-survival-ascended' || inst.gameId === 'palworld'
        ? `Broadcast ${taggedMessage}`
        : inst.gameId === 'factorio'
          ? taggedMessage
          : `say ${taggedMessage}`;

    try {
      const reply = await this.orchestrator.sendCommand(inst.id, command, actor.username);
      this.orchestrator.emit('instance:audit', {
        action: 'say',
        instance: inst,
        actor: actor.username,
        source: 'discord',
        summary: `Broadcasted to **${inst.name}**: "${cleanMessage.slice(0, 120)}"`,
      });
      return {
        ok: true,
        title: `Announcement Sent — ${inst.name}`,
        description: `> ${cleanMessage}`,
        color: COLOR_GREEN,
        ephemeral: true,
        fields: [
          { name: 'Sent By', value: actor.username, inline: true },
          ...(reply ? [{ name: 'Server Reply', value: `\`${reply.slice(0, 180)}\``, inline: false }] : []),
        ],
      };
    } catch (err) {
      return {
        ok: false,
        title: 'Broadcast Failed',
        description: err instanceof Error ? err.message : String(err),
        color: COLOR_RED,
        ephemeral: true,
      };
    }
  }

  /**
   * Admin command: manages Minecraft server whitelists (`add`, `remove`, `list`) via RCON.
   */
  async handleWhitelist(
    actor: DiscordActorContext,
    serverIdentifier: string,
    action: 'add' | 'remove' | 'list',
    player?: string
  ): Promise<CommandOutcome> {
    const settings = this.db.getSettings(this.config.publicHost);
    if (!hasDiscordAdminAccess(actor, settings)) {
      return {
        ok: false,
        title: 'Admin Permission Required',
        description: 'Only Discord admins or configured Admin Roles can manage whitelists.',
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    const inst = this.orchestrator.getInstance(serverIdentifier);
    if (!inst) {
      return {
        ok: false,
        title: 'Server Not Found',
        description: `Could not find a server named \`${serverIdentifier}\`.`,
        color: COLOR_RED,
        ephemeral: true,
      };
    }

    if (
      inst.gameId !== 'minecraft' &&
      inst.gameId !== 'minecraft-curseforge' &&
      inst.gameId !== 'minecraft-modrinth' &&
      inst.gameId !== 'minecraft-custom'
    ) {
      return {
        ok: false,
        title: 'Unsupported Game',
        description: `\`/server whitelist\` is currently supported for Minecraft servers (**${inst.name}** is \`${inst.gameId}\`).`,
        color: COLOR_AMBER,
        ephemeral: true,
      };
    }

    if (inst.status !== 'running') {
      return {
        ok: false,
        title: 'Server Offline',
        description: `**${inst.name}** must be running to update its whitelist via RCON.`,
        color: COLOR_AMBER,
        ephemeral: true,
      };
    }

    const safePlayer = (player ?? '').trim();
    if (action !== 'list') {
      if (!safePlayer || !/^[A-Za-z0-9_]{2,32}$/.test(safePlayer)) {
        return {
          ok: false,
          title: 'Invalid Player Name',
          description: 'Provide a valid Minecraft username (2–32 letters, numbers, or underscores).',
          color: COLOR_AMBER,
          ephemeral: true,
        };
      }
    }

    const cmd = action === 'list' ? 'whitelist list' : `whitelist ${action} ${safePlayer}`;
    try {
      const reply = await this.orchestrator.sendCommand(inst.id, cmd, actor.username);
      if (action !== 'list') {
        this.orchestrator.emit('instance:audit', {
          action: 'whitelist',
          instance: inst,
          actor: actor.username,
          source: 'discord',
          summary: `Whitelist ${action} \`${safePlayer}\` on **${inst.name}**`,
        });
      }
      return {
        ok: true,
        title: `Whitelist Updated — ${inst.name}`,
        description: reply ? `\`${reply.slice(0, 500)}\`` : `Executed \`${cmd}\`.`,
        color: COLOR_GREEN,
        ephemeral: true,
        fields: [
          { name: 'Action', value: action.toUpperCase(), inline: true },
          ...(safePlayer ? [{ name: 'Player', value: `\`${safePlayer}\``, inline: true }] : []),
        ],
      };
    } catch (err) {
      return {
        ok: false,
        title: 'Whitelist Command Failed',
        description: err instanceof Error ? err.message : String(err),
        color: COLOR_RED,
        ephemeral: true,
      };
    }
  }

  /**
   * Builds the persistent, auto-updating two-button App Splash Screen (#191, #224).
   * Displays live server status without a public dropdown — "Launch Server" and "Create New Server"
   * each open private ephemeral UIs. Restricted servers are omitted from the public summary.
   */
  buildStatusPanelPayload(page = 0, maintenanceBanner?: string | null): StatusPanelPayload {
    const settings = this.db.getSettings(this.config.publicHost);
    const restrictedIds = new Set(settings.discordRestrictedInstanceIds ?? []);
    const instances = this.orchestrator
      .listInstances()
      .filter((i) => i.discordEnabled && !restrictedIds.has(i.id));
    const running = this.orchestrator.getRunningCount();

    const bannerLines: string[] = [];
    if (maintenanceBanner && maintenanceBanner.trim()) {
      bannerLines.push(`⚠️ **Host Notice:** ${maintenanceBanner.trim()}`);
    }

    if (instances.length === 0) {
      const desc = [
        ...bannerLines,
        'No public Discord-enabled game servers have been deployed yet. Click **➕ Create New Server** below or use `/server create` to deploy one.',
      ].join('\n\n');
      return {
        title: 'ServerForge — Game Server Hub',
        description: desc,
        color: COLOR_SLATE,
        fields: [],
        selectMenu: null,
        buttonRows: [
          [
            { customId: 'sf:create_open', label: '➕ Create New Server', style: 'primary' },
            { customId: 'sf:panel_refresh', label: 'Refresh', style: 'secondary' },
          ],
        ],
        page: 0,
        totalPages: 1,
      };
    }

    // Group & order: Running -> Starting/Installing -> Error -> Offline
    const rank = (s: ServerInstance['status']) =>
      s === 'running' ? 0 : s === 'starting' || s === 'installing' ? 1 : s === 'error' ? 2 : 3;
    const prioritized = [...instances].sort((a, b) => {
      const diff = rank(a.status) - rank(b.status);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    });

    // Surface active empty-server countdown warnings right inside the splash banner (#184 + #191)
    const activeCountdowns: string[] = [];
    for (const inst of prioritized) {
      if (inst.status === 'running' && inst.activeLease?.emptySince) {
        const mins = getEmptyStopMinutesRemaining(inst);
        if (mins !== null && mins <= settings.warningBeforeStopMinutes) {
          activeCountdowns.push(
            `⏳ **${inst.name}** is empty — auto-stopping in **${Math.max(1, mins)}m**`
          );
        }
      }
    }
    if (activeCountdowns.length > 0) {
      bannerLines.push(...activeCountdowns.slice(0, 3));
    }

    const pageSize = 25;
    const totalPages = Math.max(1, Math.ceil(prioritized.length / pageSize));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    const pageItems = prioritized.slice(safePage * pageSize, (safePage + 1) * pageSize);

    const fields = pageItems.map((inst) => {
      const tpl = this.catalog.getTemplate(inst.gameId);
      const joinSummary = formatJoinSummaryField(this.orchestrator.getJoinAddressInfo(inst));
      const statusLabel =
        inst.status === 'running'
          ? '🟢 ONLINE'
          : inst.status === 'starting' || inst.status === 'installing'
            ? `🟡 ${inst.status.toUpperCase()}`
            : inst.status === 'error'
              ? '🔴 ERROR'
              : '⚫ OFFLINE';

      const details: string[] = [statusLabel];
      if (inst.status === 'running') {
        details.push(joinSummary.inlineValue);
        if (inst.stats?.playerCount !== null && inst.stats?.playerCount !== undefined) {
          details.push(`Players: **${inst.stats.playerCount}/${inst.stats.maxPlayers ?? '?'}**`);
        }
        const leaseLabel = formatLeaseStatusLabel(inst, tpl);
        if (leaseLabel) {
          details.push(leaseLabel);
        }
      } else if (inst.status === 'error' && inst.lastError) {
        details.push(truncateDiscordText(inst.lastError, 90));
      } else {
        const cpuSuffix =
          inst.runtime === 'docker' &&
          (inst.cpuLimitCores != null || (inst.cpuPriority && inst.cpuPriority !== 'normal'))
            ? ` • CPU: ${formatCpuLimitSummary(inst.cpuLimitCores, inst.cpuPriority)}`
            : '';
        details.push(`${tpl?.shortName ?? inst.gameId} • ${Math.round(inst.memoryLimitMb / 1024)} GB RAM${cpuSuffix}`);
      }

      return {
        name: truncateDiscordText(`${inst.name} (\`${inst.slug}\`)`, DISCORD_FIELD_NAME_MAX),
        value: truncateDiscordText(details.join(' • '), DISCORD_FIELD_VALUE_MAX),
        inline: false,
      };
    });

    const buttonRows: StatusPanelButtonSpec[][] = [];
    if (totalPages > 1) {
      buttonRows.push([
        {
          customId: `sf:panel_page:${Math.max(0, safePage - 1)}`,
          label: '◀ Prev',
          style: 'secondary',
          disabled: safePage <= 0,
        },
        {
          customId: `sf:panel_page_info:${safePage}`,
          label: `Page ${safePage + 1}/${totalPages}`,
          style: 'secondary',
          disabled: true,
        },
        {
          customId: `sf:panel_page:${Math.min(totalPages - 1, safePage + 1)}`,
          label: 'Next ▶',
          style: 'secondary',
          disabled: safePage >= totalPages - 1,
        },
      ]);
    }

    buttonRows.push([
      { customId: 'sf:launch_open', label: '▶ Launch Server', style: 'success' },
      { customId: 'sf:create_open', label: '➕ Create New Server', style: 'primary' },
      { customId: 'sf:panel_refresh', label: 'Refresh', style: 'secondary' },
    ]);

    const everyoneOpen = Object.values(
      settings.discordEveryonePermissions ?? DEFAULT_DISCORD_EVERYONE_PERMISSIONS
    ).some(Boolean);
    const descParts = [
      ...bannerLines,
      everyoneOpen
        ? 'Click **▶ Launch Server** to start or connect to an existing server, or **➕ Create New Server** to deploy a new one. All controls open privately for you.'
        : 'Click **▶ Launch Server** to start or connect to an existing server, or **➕ Create New Server** to deploy a new one (authorized roles only). All controls open privately for you.',
    ];

    return {
      title: `ServerForge — Game Server Hub (${running}/${settings.maxConcurrentServers} Online)`,
      description: truncateDiscordText(descParts.join('\n\n'), DISCORD_EMBED_DESC_MAX),
      color: running > 0 ? COLOR_GREEN : COLOR_SLATE,
      fields,
      selectMenu: null,
      buttonRows,
      page: safePage,
      totalPages,
    };
  }

  /**
   * Builds a strictly buttonless read-only status embed for an optional public status channel (#245).
   * Restricted servers are omitted.
   */
  buildReadOnlyStatusEmbedPayload(maintenanceBanner?: string | null): ReadOnlyStatusEmbedPayload {
    const settings = this.db.getSettings(this.config.publicHost);
    const restrictedIds = new Set(settings.discordRestrictedInstanceIds ?? []);
    const instances = this.orchestrator
      .listInstances()
      .filter((i) => i.discordEnabled && !restrictedIds.has(i.id));
    const running = this.orchestrator.getRunningCount();

    const bannerLines: string[] = [];
    if (maintenanceBanner && maintenanceBanner.trim()) {
      bannerLines.push(`⚠️ **Host Notice:** ${maintenanceBanner.trim()}`);
    }

    if (instances.length === 0) {
      return {
        title: `ServerForge — Live Server Status (${running}/${settings.maxConcurrentServers} Online)`,
        description: truncateDiscordText(
          [...bannerLines, 'No public Discord-enabled game servers are currently deployed.'].join('\n\n'),
          DISCORD_EMBED_DESC_MAX
        ),
        color: COLOR_SLATE,
        fields: [],
        footerText: `ServerForge v${this.config.appVersion} • Auto-updates live • Read-only status`,
      };
    }

    const rank = (s: ServerInstance['status']) =>
      s === 'running' ? 0 : s === 'starting' || s === 'installing' ? 1 : s === 'error' ? 2 : 3;
    const prioritized = [...instances].sort((a, b) => {
      const diff = rank(a.status) - rank(b.status);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    });

    const activeCountdowns: string[] = [];
    for (const inst of prioritized) {
      if (inst.status === 'running' && inst.activeLease?.emptySince) {
        const mins = getEmptyStopMinutesRemaining(inst);
        if (mins !== null && mins <= settings.warningBeforeStopMinutes) {
          activeCountdowns.push(
            `⏳ **${inst.name}** is empty — auto-stopping in **${Math.max(1, mins)}m**`
          );
        }
      }
    }
    if (activeCountdowns.length > 0) {
      bannerLines.push(...activeCountdowns.slice(0, 3));
    }

    const shown = prioritized.slice(0, 25);
    const fields = shown.map((inst) => {
      const tpl = this.catalog.getTemplate(inst.gameId);
      const joinSummary = formatJoinSummaryField(this.orchestrator.getJoinAddressInfo(inst));
      const statusLabel =
        inst.status === 'running'
          ? '🟢 ONLINE'
          : inst.status === 'starting' || inst.status === 'installing'
            ? `🟡 ${inst.status.toUpperCase()}`
            : inst.status === 'error'
              ? '🔴 ERROR'
              : '⚫ OFFLINE';

      const details: string[] = [statusLabel];
      if (inst.status === 'running') {
        details.push(joinSummary.inlineValue);
        if (inst.stats?.playerCount !== null && inst.stats?.playerCount !== undefined) {
          details.push(`Players: **${inst.stats.playerCount}/${inst.stats.maxPlayers ?? '?'}**`);
        }
        const leaseLabel = formatLeaseStatusLabel(inst, tpl);
        if (leaseLabel) {
          details.push(leaseLabel);
        }
      } else if (inst.status === 'error' && inst.lastError) {
        details.push(truncateDiscordText(inst.lastError, 90));
      } else {
        const cpuSuffix =
          inst.runtime === 'docker' &&
          (inst.cpuLimitCores != null || (inst.cpuPriority && inst.cpuPriority !== 'normal'))
            ? ` • CPU: ${formatCpuLimitSummary(inst.cpuLimitCores, inst.cpuPriority)}`
            : '';
        details.push(`${tpl?.shortName ?? inst.gameId} • ${Math.round(inst.memoryLimitMb / 1024)} GB RAM${cpuSuffix}`);
      }

      return {
        name: truncateDiscordText(`${inst.name} (\`${inst.slug}\`)`, DISCORD_FIELD_NAME_MAX),
        value: truncateDiscordText(details.join(' • '), DISCORD_FIELD_VALUE_MAX),
        inline: false,
      };
    });

    const overflowNote =
      prioritized.length > 25 ? `Showing top 25 of ${prioritized.length} servers.` : null;
    const descParts = [
      ...bannerLines,
      'Live read-only server status and join details. Use the Game Server Hub channel or `/server` commands to interact.',
      ...(overflowNote ? [overflowNote] : []),
    ];

    return {
      title: `ServerForge — Live Server Status (${running}/${settings.maxConcurrentServers} Online)`,
      description: truncateDiscordText(descParts.join('\n\n'), DISCORD_EMBED_DESC_MAX),
      color: running > 0 ? COLOR_GREEN : COLOR_SLATE,
      fields,
      footerText: `ServerForge v${this.config.appVersion} • Auto-updates live • Read-only status`,
    };
  }

  /**
   * Builds the private ephemeral server picker opened when a user clicks "▶ Launch Server" (#224).
   * Filters out Restricted Servers for non-Admin users (#221).
   */
  buildLaunchPickerPayload(actor: DiscordActorContext, page = 0): StatusPanelPayload {
    const settings = this.db.getSettings(this.config.publicHost);
    const instances = this.orchestrator
      .listInstances()
      .filter((i) => i.discordEnabled && canAccessDiscordInstance(actor, i.id, settings));

    if (instances.length === 0) {
      const canCreate = hasDiscordCreateAccess(actor, settings);
      return {
        title: 'Launch an Existing Server',
        description: canCreate
          ? 'No servers are currently available to launch. Click **➕ Create New Server** to deploy one.'
          : 'No servers are currently available to launch. Ask an authorized server creator or admin to deploy one.',
        color: COLOR_SLATE,
        fields: [],
        selectMenu: null,
        buttonRows: canCreate
          ? [[{ customId: 'sf:create_open', label: '➕ Create New Server', style: 'primary' }]]
          : [],
        page: 0,
        totalPages: 1,
      };
    }

    const rank = (s: ServerInstance['status']) =>
      s === 'running' ? 0 : s === 'starting' || s === 'installing' ? 1 : s === 'error' ? 2 : 3;
    const prioritized = [...instances].sort((a, b) => {
      const diff = rank(a.status) - rank(b.status);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    });

    const pageSize = 25;
    const totalPages = Math.max(1, Math.ceil(prioritized.length / pageSize));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    const pageItems = prioritized.slice(safePage * pageSize, (safePage + 1) * pageSize);

    const selectOptions: StatusPanelSelectOption[] = pageItems.map((inst) => {
      const tpl = this.catalog.getTemplate(inst.gameId);
      const emoji =
        inst.status === 'running'
          ? '🟢'
          : inst.status === 'starting' || inst.status === 'installing'
            ? '🟡'
            : inst.status === 'error'
              ? '🔴'
              : '⚫';
      const descParts: string[] = [tpl?.shortName ?? inst.gameId];
      if (inst.status === 'running') {
        if (inst.stats?.playerCount !== null && inst.stats?.playerCount !== undefined) {
          descParts.push(`${inst.stats.playerCount}/${inst.stats.maxPlayers ?? '?'} players`);
        } else {
          descParts.push('Online');
        }
      } else {
        descParts.push(inst.status === 'error' ? 'Error — select to inspect' : 'Offline — select to start');
      }
      return {
        label: truncateDiscordText(`${emoji} ${inst.name}`, 100),
        value: inst.id,
        description: truncateDiscordText(descParts.join(' • '), 100),
      };
    });

    const buttonRows: StatusPanelButtonSpec[][] = [];
    if (totalPages > 1) {
      buttonRows.push([
        {
          customId: `sf:launch_page:${Math.max(0, safePage - 1)}`,
          label: '◀ Prev',
          style: 'secondary',
          disabled: safePage <= 0,
        },
        {
          customId: `sf:launch_page_info:${safePage}`,
          label: `Page ${safePage + 1}/${totalPages}`,
          style: 'secondary',
          disabled: true,
        },
        {
          customId: `sf:launch_page:${Math.min(totalPages - 1, safePage + 1)}`,
          label: 'Next ▶',
          style: 'secondary',
          disabled: safePage >= totalPages - 1,
        },
      ]);
    }

    return {
      title: 'Launch an Existing Server',
      description: 'Choose a deployed server below to start it, stop it, or view connection instructions.',
      color: COLOR_GREEN,
      fields: [],
      selectMenu: {
        customId: 'sf:select_server',
        placeholder: 'Choose an existing server…',
        options: selectOptions,
      },
      buttonRows,
      page: safePage,
      totalPages,
    };
  }

  /**
   * Builds Step 1 of the private Create New Server Wizard with Search Game modal + pagination (#224).
   */
  buildCreateGamePickerPayload(
    actor: DiscordActorContext,
    options: { searchQuery?: string; page?: number } = {}
  ): StatusPanelPayload {
    const settings = this.db.getSettings(this.config.publicHost);
    const isAdmin = hasDiscordAdminAccess(actor, settings);
    const existingInstances = this.orchestrator.listInstances();
    const allTemplates = this.catalog.listTemplates().filter((tpl) => {
      if (isAdmin) return true;
      if (settings.discordUserCreateAllowedGames.length === 0) return true;
      return settings.discordUserCreateAllowedGames.includes(tpl.id);
    });

    const q = (options.searchQuery ?? '').trim().toLowerCase();
    const filtered = q
      ? allTemplates.filter(
          (t) =>
            t.name.toLowerCase().includes(q) ||
            t.shortName.toLowerCase().includes(q) ||
            t.id.toLowerCase().includes(q)
        )
      : allTemplates;

    const pageSize = 25;
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    const safePage = Math.max(0, Math.min(options.page ?? 0, totalPages - 1));
    const pageItems = filtered.slice(safePage * pageSize, (safePage + 1) * pageSize);

    const selectOptions: StatusPanelSelectOption[] = pageItems.map((tpl) => {
      const count = existingInstances.filter((i) => i.gameId === tpl.id).length;
      const existingTag = count > 0 ? ` • ⚠️ ${count} already exists` : '';
      return {
        label: truncateDiscordText(tpl.name, 100),
        value: tpl.id,
        description: truncateDiscordText(`Default ${tpl.resources.recommendedRamGb} GB RAM${existingTag}`, 100),
      };
    });

    const buttonRows: StatusPanelButtonSpec[][] = [];
    const navRow: StatusPanelButtonSpec[] = [
      { customId: 'sf:create_game_search_modal', label: '🔍 Search Game', style: 'secondary' },
    ];
    if (q) {
      navRow.push({ customId: 'sf:create_game_clear_search', label: 'Clear Search', style: 'secondary' });
    }
    if (totalPages > 1) {
      navRow.push(
        {
          customId: `sf:create_game_page:${Math.max(0, safePage - 1)}:${encodeURIComponent(q)}`,
          label: '◀ Prev',
          style: 'secondary',
          disabled: safePage <= 0,
        },
        {
          customId: `sf:create_game_page:${Math.min(totalPages - 1, safePage + 1)}:${encodeURIComponent(q)}`,
          label: 'Next ▶',
          style: 'secondary',
          disabled: safePage >= totalPages - 1,
        }
      );
    }
    buttonRows.push(navRow);

    const threshold = settings.discordApprovalOnlineServerThreshold ?? 2;
    const filterNote = q ? `Showing **${filtered.length}** match(es) for \`${options.searchQuery?.trim()}\`.` : `Showing **${filtered.length}** available game(s).`;

    return {
      title: 'Create a New Server — Step 1 of 2',
      description: `${filterNote}\nPick a game below (or click **🔍 Search Game**). Using defaults deploys & boots immediately unless a server of that game already exists or **${threshold}+** servers are online.`,
      color: 0x0ea5e9,
      fields: [],
      selectMenu:
        selectOptions.length > 0
          ? {
              customId: 'sf:create_game_pick',
              placeholder: `Choose a game (${selectOptions.length} shown)…`,
              options: selectOptions,
            }
          : null,
      buttonRows,
      page: safePage,
      totalPages,
    };
  }

  /**
   * Builds a single private (ephemeral) in-place Server Card for a user who selected a server (#191, #192).
   * Admins automatically receive an extra Admin Actions button row (Backup, Broadcast, Whitelist, Make Permanent).
   */
  buildServerCardPayload(
    actor: DiscordActorContext,
    instanceId: string,
    options: { notice?: string; noticeTone?: 'info' | 'success' | 'warn' | 'error'; isBooting?: boolean } = {}
  ): ServerCardPayload {
    const settings = this.db.getSettings(this.config.publicHost);
    const inst = this.orchestrator.getInstance(instanceId);
    if (!inst || !inst.discordEnabled || !canAccessDiscordInstance(actor, inst.id, settings)) {
      return {
        ok: false,
        title: 'Server Unavailable',
        description:
          inst && !canAccessDiscordInstance(actor, inst.id, settings)
            ? `**${inst.name}** is restricted to Discord Admins only.`
            : 'This server could not be found or is disabled for Discord.',
        color: COLOR_RED,
        fields: [],
        buttonRows: [],
      };
    }

    const template = this.catalog.getTemplate(inst.gameId);
    const isAdmin = hasDiscordAdminAccess(actor, settings);
    const canBoot = hasDiscordBootAccess(actor, settings);
    const canExtend = hasDiscordExtendAccess(actor, settings);
    const canStop = canStopFromDiscord(actor, inst, settings);
    const canFlag = hasDiscordFlagAccess(actor, settings);
    const joinSummary = formatJoinSummaryField(this.orchestrator.getJoinAddressInfo(inst));
    const effectiveStatus = options.isBooting ? 'starting' : inst.status;

    const statusBadge =
      effectiveStatus === 'running'
        ? '🟢 ONLINE'
        : effectiveStatus === 'starting' || effectiveStatus === 'installing'
          ? `🟡 ${effectiveStatus.toUpperCase()}`
          : effectiveStatus === 'error'
            ? '🔴 ERROR'
            : '⚫ OFFLINE';

    const fields: Array<{ name: string; value: string; inline?: boolean }> = [
      { name: 'Status', value: statusBadge, inline: true },
      { name: 'Game', value: template?.name ?? inst.gameId, inline: true },
    ];

    if (effectiveStatus === 'running') {
      const stats = inst.stats;
      const playersStr =
        stats && stats.playerCount !== null && stats.playerCount !== undefined
          ? stats.players && stats.players.length > 0
            ? `${stats.playerCount}/${stats.maxPlayers ?? '?'} (${stats.players.slice(0, 6).join(', ')}${stats.players.length > 6 ? '…' : ''})`
            : `${stats.playerCount}/${stats.maxPlayers ?? '?'}`
          : 'Query unavailable';
      fields.push({ name: 'Players', value: playersStr, inline: true });
      fields.push({ name: 'CPU', value: formatDiscordCpuField(inst, stats), inline: true });
      fields.push({ name: joinSummary.name, value: joinSummary.value, inline: false });

      const leaseLabel = formatLeaseStatusLabel(inst, template);
      if (leaseLabel) {
        fields.push({
          name: 'Auto-Shutdown',
          value: `${leaseLabel}${inst.activeLease?.requestedBy ? ` • booted by **${inst.activeLease.requestedBy}**` : ''}`,
          inline: false,
        });
      }
    } else if (effectiveStatus === 'error' && inst.lastError) {
      fields.push({ name: 'Last Error', value: truncateDiscordText(inst.lastError, 500), inline: false });
    } else {
      const cpuSuffix =
        inst.runtime === 'docker' ? ` • CPU: ${formatCpuLimitSummary(inst.cpuLimitCores, inst.cpuPriority)}` : '';
      fields.push({
        name: 'Resources',
        value: `${template?.resources.minRamGb ?? '?'} GB min RAM • ${inst.memoryLimitMb} MB cap${cpuSuffix}`,
        inline: true,
      });
    }

    if (inst.flag) {
      fields.push({
        name: '🚩 Flagged for Admin Review',
        value: truncateDiscordText(`Reported by **${inst.flag.flaggedBy}**: ${inst.flag.reason}`, 300),
        inline: false,
      });
    }

    const descriptionLines: string[] = [];
    if (options.notice) {
      const icon =
        options.noticeTone === 'success'
          ? '✅'
          : options.noticeTone === 'error'
            ? '❌'
            : options.noticeTone === 'warn'
              ? '⚠️'
              : 'ℹ️';
      descriptionLines.push(`${icon} ${options.notice}`);
    } else if (effectiveStatus === 'starting' || effectiveStatus === 'installing') {
      descriptionLines.push('Server is booting up — this card will update automatically once ready.');
    } else if (effectiveStatus === 'running') {
      descriptionLines.push('Server is live and ready to join.');
    } else {
      descriptionLines.push(
        canBoot
          ? 'Click **Start Server** to boot it with 1 click (stays up while anyone is playing).'
          : 'This server is offline. Ask an authorized member or admin to start it.'
      );
    }

    // Row 1: Player-facing controls (up to 5 buttons max)
    const playerRow: StatusPanelButtonSpec[] = [];
    if (effectiveStatus === 'stopped' || effectiveStatus === 'error') {
      if (canBoot) {
        playerRow.push({
          customId: `sf:card_start:${inst.id}`,
          label: 'Start Server',
          style: 'success',
          disabled: Boolean(options.isBooting),
        });
      }
    } else if (effectiveStatus === 'running') {
      if (inst.activeLease && canExtend) {
        playerRow.push({
          customId: `sf:card_extend_modal:${inst.id}`,
          label: '⏱️ Extend Idle Grace',
          style: 'primary',
        });
      }
      if (canStop) {
        playerRow.push({
          customId: `sf:card_stop:${inst.id}`,
          label: 'Save & Stop',
          style: 'danger',
        });
      }
    }

    playerRow.push({
      customId: `sf:card_guide:${inst.id}`,
      label: 'How to Connect',
      style: 'secondary',
    });
    playerRow.push({
      customId: `sf:card_refresh:${inst.id}`,
      label: 'Refresh',
      style: 'secondary',
      disabled: Boolean(options.isBooting),
    });
    if (playerRow.length < 5 && (inst.flag || canFlag)) {
      playerRow.push(
        inst.flag
          ? {
              customId: `sf:card_flag_modal:${inst.id}`,
              label: '🚩 Flagged',
              style: 'secondary',
              disabled: true,
            }
          : {
              customId: `sf:card_flag_modal:${inst.id}`,
              label: '🚩 Flag',
              style: 'danger',
              disabled: Boolean(options.isBooting),
            }
      );
    }

    const buttonRows: StatusPanelButtonSpec[][] = [playerRow];

    // Row 2: Role-aware Admin Controls (#192, #232) — ONLY rendered for Guild Admins / configured Admin Roles
    if (isAdmin && !options.isBooting) {
      const adminRow: StatusPanelButtonSpec[] = [
        { customId: `sf:card_backup:${inst.id}`, label: 'Backup Now', style: 'secondary' },
      ];
      if (effectiveStatus === 'running') {
        adminRow.push({ customId: `sf:card_say_modal:${inst.id}`, label: 'Broadcast', style: 'secondary' });
        if (
          inst.gameId === 'minecraft' ||
          inst.gameId === 'minecraft-curseforge' ||
          inst.gameId === 'minecraft-modrinth' ||
          inst.gameId === 'minecraft-custom'
        ) {
          adminRow.push({
            customId: `sf:card_whitelist_modal:${inst.id}`,
            label: 'Whitelist',
            style: 'secondary',
          });
        }
        if (inst.activeLease) {
          adminRow.push({
            customId: `sf:card_permanent:${inst.id}`,
            label: 'Make Permanent',
            style: 'primary',
          });
        }
      }
      if (inst.flag && adminRow.length < 5) {
        adminRow.push({
          customId: `sf:card_unflag:${inst.id}`,
          label: '✅ Unflag',
          style: 'success',
        });
      }
      buttonRows.push(adminRow);
    }

    const color =
      options.noticeTone === 'error'
        ? COLOR_RED
        : options.noticeTone === 'warn'
          ? COLOR_AMBER
          : effectiveStatus === 'running'
            ? COLOR_GREEN
            : effectiveStatus === 'starting' || effectiveStatus === 'installing'
              ? COLOR_AMBER
              : effectiveStatus === 'error'
                ? COLOR_RED
                : COLOR_SLATE;

    return {
      ok: true,
      title: truncateDiscordText(`${inst.name} — Server Controls`, DISCORD_EMBED_TITLE_MAX),
      description: truncateDiscordText(descriptionLines.join('\n\n'), DISCORD_EMBED_DESC_MAX),
      color,
      fields,
      buttonRows,
    };
  }

  /**
   * Handles a Discord user submitting the Flag Issue modal (#232).
   */
  handleFlagSubmission(
    actor: DiscordActorContext,
    instanceId: string,
    reason: string
  ): { ok: boolean; instance: ServerInstance | null; message: string } {
    const settings = this.db.getSettings(this.config.publicHost);
    if (!hasDiscordFlagAccess(actor, settings)) {
      return {
        ok: false,
        instance: null,
        message: buildPermissionDeniedOutcome('flag', 'flag server issues', settings).description,
      };
    }
    const inst = this.orchestrator.getInstance(instanceId);
    if (!inst || !inst.discordEnabled || !canAccessDiscordInstance(actor, inst.id, settings)) {
      return { ok: false, instance: null, message: 'Server not found or unavailable.' };
    }
    try {
      const flagged = this.orchestrator.flagInstance(
        inst.id,
        { reason, flaggedBy: actor.username, flaggedById: actor.userId },
        'discord'
      );
      return {
        ok: true,
        instance: flagged,
        message: `Flagged **${flagged.name}** for Admin review. Admins have been notified.`,
      };
    } catch (err) {
      return {
        ok: false,
        instance: inst,
        message: err instanceof Error ? err.message : 'Unable to flag server.',
      };
    }
  }

  /**
   * Handles Admin quick action buttons on a Flagged Server alert card in the Admin Channel (#232).
   */
  async handleAdminFlagAction(
    actor: DiscordActorContext,
    action: 'restart' | 'stop' | 'restrict' | 'unflag',
    instanceId: string
  ): Promise<{ ok: boolean; instance: ServerInstance | null; summary: string; resolved: boolean }> {
    const settings = this.db.getSettings(this.config.publicHost);
    if (!hasDiscordAdminAccess(actor, settings)) {
      return {
        ok: false,
        instance: null,
        summary: 'Only Discord Admins can act on flagged servers.',
        resolved: false,
      };
    }
    const inst = this.orchestrator.getInstance(instanceId);
    if (!inst) {
      return { ok: false, instance: null, summary: 'Server instance no longer exists.', resolved: true };
    }

    try {
      if (action === 'unflag') {
        const updated = this.orchestrator.unflagInstance(inst.id, actor.username, 'discord');
        return {
          ok: true,
          instance: updated,
          summary: `Unflagged and resolved by **${actor.username}**.`,
          resolved: true,
        };
      }
      if (action === 'stop') {
        if (inst.status !== 'stopped') {
          await this.orchestrator.stopInstance(inst.id, actor.username, 'discord', 'Stopped from Flagged Alert');
        }
        const updated = this.orchestrator.unflagInstance(inst.id, actor.username, 'discord');
        return {
          ok: true,
          instance: updated,
          summary: `Saved, stopped, and unflagged by **${actor.username}**.`,
          resolved: true,
        };
      }
      if (action === 'restart') {
        if (inst.status === 'running') {
          await this.orchestrator.restartInstance(inst.id, actor.username);
        }
        const updated = this.orchestrator.unflagInstance(inst.id, actor.username, 'discord');
        return {
          ok: true,
          instance: updated,
          summary: `Restarted and unflagged by **${actor.username}**.`,
          resolved: true,
        };
      }
      // action === 'restrict'
      const curRestricted = new Set(settings.discordRestrictedInstanceIds ?? []);
      curRestricted.add(inst.id);
      this.db.saveSettings(
        { discordRestrictedInstanceIds: Array.from(curRestricted) },
        this.config.publicHost
      );
      const updated = this.orchestrator.unflagInstance(inst.id, actor.username, 'discord');
      return {
        ok: true,
        instance: updated,
        summary: `Restricted to Admins only and unflagged by **${actor.username}**.`,
        resolved: true,
      };
    } catch (err) {
      return {
        ok: false,
        instance: this.orchestrator.getInstance(instanceId),
        summary: err instanceof Error ? err.message : 'Admin action failed.',
        resolved: false,
      };
    }
  }

  /**
   * Builds the Admin Channel alert card for a flagged server (and its resolved state once acted on, #232).
   */
  buildFlagAlertCardPayload(
    inst: ServerInstance,
    resolvedSummary?: string
  ): {
    title: string;
    description: string;
    color: number;
    fields: Array<{ name: string; value: string; inline?: boolean }>;
    buttonRows: StatusPanelButtonSpec[][];
  } {
    const template = this.catalog.getTemplate(inst.gameId);
    const settings = this.db.getSettings(this.config.publicHost);
    const isRestricted = (settings.discordRestrictedInstanceIds ?? []).includes(inst.id);
    const flag = inst.flag;

    const fields: Array<{ name: string; value: string; inline?: boolean }> = [
      { name: 'Server', value: `**${inst.name}**`, inline: true },
      { name: 'Game', value: template?.name ?? inst.gameId, inline: true },
      { name: 'Status', value: inst.status.toUpperCase(), inline: true },
    ];
    if (flag) {
      fields.push({ name: 'Reported By', value: `**${flag.flaggedBy}**`, inline: true });
      fields.push({ name: 'Reason', value: truncateDiscordText(flag.reason, 450), inline: false });
    }

    if (resolvedSummary || !flag) {
      return {
        title: truncateDiscordText(`✅ Flag Resolved — ${inst.name}`, DISCORD_EMBED_TITLE_MAX),
        description: resolvedSummary ?? 'This server flag has been cleared.',
        color: COLOR_GREEN,
        fields,
        buttonRows: [],
      };
    }

    const row: StatusPanelButtonSpec[] = [];
    if (inst.status === 'running') {
      row.push({ customId: `sf:flag_restart:${inst.id}`, label: '🔄 Restart', style: 'primary' });
      row.push({ customId: `sf:flag_stop:${inst.id}`, label: '⏹ Save & Stop', style: 'danger' });
    }
    if (!isRestricted) {
      row.push({ customId: `sf:flag_restrict:${inst.id}`, label: '🔒 Restrict', style: 'secondary' });
    }
    row.push({ customId: `sf:flag_unflag:${inst.id}`, label: '✅ Unflag / Resolve', style: 'success' });
    if (row.length < 5) {
      row.push({ customId: `sf:admin_inspect:${inst.id}:overview`, label: '🔍 Inspect Server', style: 'secondary' });
    }

    return {
      title: truncateDiscordText(`🚩 Flagged Server — ${inst.name}`, DISCORD_EMBED_TITLE_MAX),
      description: 'A Discord user flagged this server for Admin review. Re-flagging is locked until an Admin unflags it.',
      color: COLOR_AMBER,
      fields,
      buttonRows: [row],
    };
  }

  /**
   * Builds the ephemeral Game Picker dropdown for `+ New Server` (#46, #87),
   * labeling each game clearly as Instant Deploy vs Needs Admin Approval for the caller.
   */
  buildGamePickerPayload(actor: DiscordActorContext): GamePickerPayload {
    const settings = this.db.getSettings(this.config.publicHost);
    const templates = this.catalog.listTemplates();
    const existing = this.orchestrator.listInstances();
    const isAdmin = hasDiscordAdminAccess(actor, settings);

    const options: StatusPanelSelectOption[] = templates.slice(0, 25).map((tpl) => {
      const perm = canUserInstantCreateGame(actor, tpl.id, settings, existing);
      const badge =
        perm.mode === 'instant_admin'
          ? '⚡ Instant Deploy'
          : perm.mode === 'instant_user_first'
            ? '✨ Instant Deploy (not created yet)'
            : perm.reason === 'duplicate_game'
              ? '🔒 Needs Admin Approval (already exists)'
              : '🔒 Needs Admin Approval';
      return {
        label: truncateDiscordText(tpl.name, 100),
        value: tpl.id,
        description: truncateDiscordText(`${badge} • ${tpl.resources.minRamGb} GB RAM`, 100),
      };
    });

    return {
      title: 'Deploy a New Game Server',
      description: isAdmin
        ? 'Pick any game below to configure and deploy a new server immediately.'
        : 'Pick a game below. If no server of that game exists yet (and it is allowed), it deploys immediately; additional servers of an existing game go to Admin Approval.',
      color: COLOR_GREEN,
      selectMenu: {
        customId: 'sf:create_pick_game',
        placeholder: 'Choose a game to deploy…',
        options,
      },
    };
  }

  private getEffectiveCurseForgeApiKey(): string {
    const settings = this.db.getSettings(this.config.publicHost);
    return (settings.curseforgeApiKey || this.config.curseforgeApiKey || '').trim();
  }

  private pruneExpiredModpackDrafts(): void {
    const now = Date.now();
    for (const [id, draft] of this.modpackDrafts.entries()) {
      if (draft.expiresAtMs <= now) {
        this.modpackDrafts.delete(id);
      }
    }
  }

  /**
   * Handles both `/server create` and `+ New Server` Modal submissions (#46, #87, #89).
   * - Resolves CurseForge modpacks (expanding shorthands/typos -> ephemeral picker dropdown if ambiguous).
   * - Instant-deploys for Admins and eligible Allowed-Role first-of-type requests (checking free disk guardrail).
   * - Queues a persistent approval request in SQLite for duplicates/restricted/non-allowed users (max 3 pending).
   */
  async handleCreateSubmission(
    actor: DiscordActorContext,
    input: {
      gameId: string;
      name: string;
      modpack?: string;
      ramGb?: number;
      maxPlayers?: number;
      version?: string;
      password?: string;
      skipModpackResolution?: boolean;
      resolvedConfigPatch?: Record<string, string | number | boolean>;
    }
  ): Promise<CreateSubmissionOutcome> {
    if (this.createInFlightByUser.has(actor.userId)) {
      return {
        kind: 'error',
        outcome: {
          ok: false,
          title: 'Creation Already in Progress',
          description:
            'A server creation is already being processed for your account. Please wait a moment before submitting again.',
          color: COLOR_AMBER,
          ephemeral: true,
        },
      };
    }

    this.createInFlightByUser.add(actor.userId);
    try {
      return await this.handleCreateSubmissionInner(actor, input);
    } finally {
      this.createInFlightByUser.delete(actor.userId);
    }
  }

  private async handleCreateSubmissionInner(
    actor: DiscordActorContext,
    input: {
      gameId: string;
      name: string;
      modpack?: string;
      ramGb?: number;
      maxPlayers?: number;
      version?: string;
      password?: string;
      skipModpackResolution?: boolean;
      resolvedConfigPatch?: Record<string, string | number | boolean>;
    }
  ): Promise<CreateSubmissionOutcome> {
    const settings = this.db.getSettings(this.config.publicHost);
    if (!hasDiscordCreateAccess(actor, settings)) {
      return {
        kind: 'error',
        outcome: buildPermissionDeniedOutcome('create', 'create new servers', settings),
      };
    }
    const isAdminEarly = hasDiscordAdminAccess(actor, settings);
    if (!isAdminEarly) {
      const bootingId = this.bootingCreatedInstanceByUser.get(actor.userId);
      if (bootingId) {
        const bootingInst = this.orchestrator.getInstance(bootingId);
        if (bootingInst && (bootingInst.status === 'installing' || bootingInst.status === 'starting')) {
          return {
            kind: 'error',
            outcome: {
              ok: false,
              title: 'Wait for Current Server to Finish Booting',
              description: `Your newly created server **${bootingInst.name}** is still ${bootingInst.status} for the first time. Please wait until it finishes booting before creating another server.`,
              color: COLOR_AMBER,
              ephemeral: true,
            },
          };
        }
        this.bootingCreatedInstanceByUser.delete(actor.userId);
      }
    }

    const template = this.catalog.getTemplate(input.gameId.trim());
    if (!template) {
      return {
        kind: 'error',
        outcome: {
          ok: false,
          title: 'Unknown Game Template',
          description: `Could not find a game template matching \`${input.gameId}\`.`,
          color: COLOR_RED,
          ephemeral: true,
        },
      };
    }

    const cleanName = input.name.trim();
    if (cleanName.length < 2 || cleanName.length > 50) {
      return {
        kind: 'error',
        outcome: {
          ok: false,
          title: 'Invalid Server Name',
          description: 'Server name must be between 2 and 50 characters.',
          color: COLOR_AMBER,
          ephemeral: true,
        },
      };
    }

    const config: Record<string, string | number | boolean> = { ...(input.resolvedConfigPatch ?? {}) };
    if (input.maxPlayers !== undefined && Number.isFinite(input.maxPlayers)) {
      config.MAX_PLAYERS = Math.max(1, Math.min(200, Math.round(input.maxPlayers)));
    }
    if (input.version?.trim()) {
      if (template.id === 'minecraft') {
        config.MC_VERSION = input.version.trim();
      } else {
        config.VERSION = input.version.trim();
      }
    }
    if (input.password?.trim()) {
      config.SERVER_PASSWORD = input.password.trim();
    }

    const isAdmin = hasDiscordAdminAccess(actor, settings);
    const ramBounds = buildDiscordRamDropdownOptions(template, settings);
    let requestedRamGb: number | undefined;
    if (input.ramGb !== undefined) {
      if (!Number.isFinite(input.ramGb) || input.ramGb <= 0) {
        return {
          kind: 'error',
          outcome: {
            ok: false,
            title: 'Invalid RAM Selection',
            description: `Please select a valid RAM value between **${ramBounds.minGb} GB** and **${ramBounds.maxGb} GB**.`,
            color: COLOR_AMBER,
            ephemeral: true,
          },
        };
      }
      const roundedGb = Math.round(input.ramGb);
      const minAllowedGb = isAdmin ? 1 : ramBounds.minGb;
      const maxAllowedGb = isAdmin ? 128 : ramBounds.maxGb;
      if (roundedGb < minAllowedGb || roundedGb > maxAllowedGb) {
        return {
          kind: 'error',
          outcome: {
            ok: false,
            title: 'RAM Outside Allowed Range',
            description: `Requested **${roundedGb} GB** RAM is outside the allowed range (**${minAllowedGb}–${maxAllowedGb} GB**). Pick a value within range or ask an admin to adjust Discord RAM limits in Settings.`,
            color: COLOR_AMBER,
            ephemeral: true,
          },
        };
      }
      requestedRamGb = roundedGb;
    }

    const memoryLimitMb = requestedRamGb !== undefined ? requestedRamGb * 1024 : undefined;
    const changedDefaults = Boolean(
      (requestedRamGb !== undefined && requestedRamGb > template.resources.recommendedRamGb) ||
        input.version?.trim() ||
        input.maxPlayers !== undefined
    );

    // Smart CurseForge Modpack Resolver (#89)
    if (template.id === 'minecraft-curseforge' && input.modpack?.trim() && !input.skipModpackResolution) {
      const apiKey = this.getEffectiveCurseForgeApiKey();
      const searchFn =
        this.curseforge && apiKey
          ? (q: string, pageSize?: number) => this.curseforge!.searchModpacks(q, apiKey, pageSize)
          : null;

      try {
        const resolved = await resolveDiscordModpackInput(input.modpack, searchFn);
        if (resolved.kind === 'not_found') {
          return {
            kind: 'error',
            outcome: {
              ok: false,
              title: 'Modpack Not Found',
              description: resolved.message,
              color: COLOR_AMBER,
              ephemeral: true,
            },
          };
        }
        if (resolved.kind === 'disambiguate') {
          this.pruneExpiredModpackDrafts();
          const draftId = crypto.randomBytes(6).toString('hex');
          this.modpackDrafts.set(draftId, {
            id: draftId,
            userId: actor.userId,
            username: actor.username,
            gameId: template.id,
            serverName: cleanName,
            baseConfig: config,
            memoryLimitMb,
            candidates: resolved.candidates,
            expiresAtMs: Date.now() + MODPACK_DRAFT_TTL_MS,
          });
          return {
            kind: 'disambiguate_modpack',
            draftId,
            originalQuery: resolved.originalQuery,
            expandedQuery: resolved.expandedQuery,
            fuzzyMatched: resolved.fuzzyMatched,
            candidates: resolved.candidates,
            selectMenu: {
              customId: `sf:modpack_pick:${draftId}`,
              placeholder: 'Pick the exact CurseForge modpack…',
              options: resolved.candidates.slice(0, 25).map((pack) => {
                const mcVers = pack.latestGameVersions.slice(0, 2).join(', ') || 'MC';
                return {
                  label: truncateDiscordText(pack.name, 100),
                  value: pack.slug,
                  description: truncateDiscordText(
                    `${mcVers} • ${formatDownloadCountCompact(pack.downloadCount)} DLs • ${pack.slug}`,
                    100
                  ),
                };
              }),
            },
          };
        }
        Object.assign(config, resolved.configPatch);
      } catch (err) {
        return {
          kind: 'error',
          outcome: {
            ok: false,
            title: 'Modpack Lookup Failed',
            description: err instanceof Error ? err.message : String(err),
            color: COLOR_RED,
            ephemeral: true,
          },
        };
      }
    } else if (template.id === 'minecraft-modrinth' && input.modpack?.trim()) {
      config.MR_PROJECT_ID = input.modpack.trim();
    }

    const existingInstances = this.orchestrator.listInstances();
    const runningServerCount = this.orchestrator.getRunningCount();
    const perm = canUserInstantCreateGame(actor, template.id, settings, existingInstances, {
      runningServerCount,
      changedDefaults,
    });

    // Path A: Instant deploy + auto-boot (Admin OR self-service defaults) (#46, #223)
    if (perm.mode === 'instant_admin' || perm.mode === 'instant_user_first') {
      if (perm.mode === 'instant_user_first' && settings.discordUserCreateMinFreeDiskGb > 0) {
        const freeDiskGb = await this.orchestrator.getHostFreeDiskGb();
        const requiredGb = Math.max(settings.discordUserCreateMinFreeDiskGb, template.resources.minDiskGb);
        if (freeDiskGb > 0 && freeDiskGb < requiredGb) {
          return {
            kind: 'error',
            outcome: {
              ok: false,
              title: 'Insufficient Host Disk Space',
              description: `Creating **${template.name}** requires at least **${requiredGb} GB** free disk space (host currently has **${freeDiskGb.toFixed(1)} GB** free). Ask an admin to free space or create it from the Web Dashboard.`,
              color: COLOR_AMBER,
              ephemeral: true,
            },
          };
        }
      }

      try {
        const created = this.orchestrator.createInstance(
          {
            name: cleanName,
            gameId: template.id,
            memoryLimitMb,
            config,
            discordEnabled: true,
            startImmediately: false,
          },
          actor.username,
          'discord'
        );

        // Track newly created instance while it performs its initial boot (#235)
        if (!isAdmin) {
          this.bootingCreatedInstanceByUser.set(actor.userId, created.id);
        }

        // Auto-boot newly deployed server so first-time setup/downloads run immediately (#223)
        let booted = created;
        let bootError: string | null = null;
        try {
          booted = await this.orchestrator.startInstance(created.id, {
            temporary: perm.mode !== 'instant_admin',
            idleTimeoutMinutes: settings.defaultIdleTimeoutMinutes,
            requestedBy: actor.username,
            requestedById: actor.userId,
            source: 'discord',
          });
        } catch (err) {
          bootError = err instanceof Error ? err.message : String(err);
        } finally {
          const latest = this.orchestrator.getInstance(created.id);
          if (!latest || (latest.status !== 'installing' && latest.status !== 'starting')) {
            this.bootingCreatedInstanceByUser.delete(actor.userId);
          }
        }

        const roleNote =
          perm.mode === 'instant_user_first'
            ? 'Deployed automatically with default settings!'
            : 'Deployed instantly by Admin.';
        const joinSummary = formatJoinSummaryField(this.orchestrator.getJoinAddressInfo(booted));
        const statusDesc = bootError
          ? `**${booted.name}** (\`${booted.slug}\`) was created, but auto-boot was skipped: ${bootError}`
          : `**${booted.name}** (\`${booted.slug}\`) is now **${booted.status.toUpperCase()}**! ${joinSummary.inlineValue}`;

        return {
          kind: 'created',
          instance: booted,
          outcome: {
            ok: true,
            title: bootError ? `Server Created — ${booted.name}` : `Server Deployed & Booting — ${booted.name}`,
            description: `${roleNote}\n${statusDesc}`,
            color: COLOR_GREEN,
            ephemeral: true,
            fields: [
              { name: 'Game', value: template.name, inline: true },
              { name: 'Memory Cap', value: `${Math.round(booted.memoryLimitMb / 1024)} GB`, inline: true },
              ...(booted.runtime === 'docker'
                ? [
                    {
                      name: 'CPU Cap',
                      value: formatCpuLimitSummary(booted.cpuLimitCores, booted.cpuPriority),
                      inline: true,
                    },
                  ]
                : []),
              { name: 'Status', value: bootError ? '⚫ OFFLINE' : '🟢 ONLINE', inline: true },
            ],
          },
        };
      } catch (err) {
        return {
          kind: 'error',
          outcome: {
            ok: false,
            title: 'Server Creation Failed',
            description: err instanceof Error ? err.message : String(err),
            color: COLOR_RED,
            ephemeral: true,
          },
        };
      }
    }

    // Path B: Approval Queue (#87, #223, #235)
    const pendingCount = this.db.countPendingDiscordCreateRequestsByUser(actor.userId);
    if (pendingCount >= MAX_PENDING_REQUESTS_PER_USER) {
      return {
        kind: 'error',
        outcome: {
          ok: false,
          title: 'Too Many Pending Requests',
          description: `You already have **${pendingCount}** pending server creation requests (max ${MAX_PENDING_REQUESTS_PER_USER}). Please wait for an admin to review them before submitting another.`,
          color: COLOR_AMBER,
          ephemeral: true,
        },
      };
    }

    const reqCooldownMins = Math.max(0, settings.discordRequestCooldownMinutes ?? 5);
    if (!isAdmin && reqCooldownMins > 0) {
      const nowMs = Date.now();
      const windowMs = reqCooldownMins * 60_000;
      const recent = (this.requestTimestampsByUser.get(actor.userId) ?? []).filter((ts) => nowMs - ts < windowMs);
      if (recent.length >= MAX_PENDING_REQUESTS_PER_USER) {
        const oldestMs = recent[0];
        const remainingMins = Math.max(1, Math.ceil((windowMs - (nowMs - oldestMs)) / 60_000));
        this.requestTimestampsByUser.set(actor.userId, recent);
        return {
          kind: 'error',
          outcome: {
            ok: false,
            title: 'Request Timeout Active',
            description: `You have reached the limit of **${MAX_PENDING_REQUESTS_PER_USER}** server creation requests. Please wait **${remainingMins} more minute(s)** before submitting another request.`,
            color: COLOR_AMBER,
            ephemeral: true,
          },
        };
      }
      recent.push(nowMs);
      this.requestTimestampsByUser.set(actor.userId, recent);
    }

    const request = this.db.createDiscordCreateRequest({
      requestedBy: actor.username,
      requestedById: actor.userId,
      gameId: template.id,
      gameName: template.name,
      serverName: cleanName,
      config,
      memoryLimitMb: memoryLimitMb ?? null,
      reason: perm.reason,
      discordChannelId: null,
      discordMessageId: null,
    });

    const reasonTextMap: Record<DiscordCreateRequestReason, string> = {
      duplicate_game: `A **${template.name}** server already exists, so additional instances require Admin approval.`,
      restricted_game: `**${template.name}** requires Admin approval before deploying.`,
      self_service_disabled: 'Self-service server creation is currently set to Admin approval.',
      non_allowed_role: 'Your Discord role requires Admin approval to deploy new servers.',
      custom_defaults: `Custom settings (such as **${requestedRamGb ?? template.resources.recommendedRamGb} GB** RAM above the ${template.resources.recommendedRamGb} GB default) require Admin approval.`,
      online_server_limit: `**${runningServerCount}** server(s) are already online (approval threshold: ${settings.discordApprovalOnlineServerThreshold ?? 2}), so new servers require Admin approval.`,
    };

    const reqFields = [
      { name: 'Game', value: template.name, inline: true },
      {
        name: 'Requested RAM',
        value: `${Math.round((request.memoryLimitMb ?? template.resources.recommendedRamGb * 1024) / 1024)} GB`,
        inline: true,
      },
      { name: 'Status', value: '⏳ Pending Admin Approval', inline: true },
      { name: 'Request ID', value: `\`${request.id.slice(0, 8)}\``, inline: true },
    ];

    return {
      kind: 'queued_approval',
      request,
      outcome: {
        ok: true,
        title: `Request Submitted — ${cleanName}`,
        description: `${reasonTextMap[perm.reason]}\n\nYour request for **${cleanName}** (${template.name}) has been sent to the Admin review queue.`,
        color: COLOR_AMBER,
        ephemeral: true,
        fields: reqFields,
      },
    };
  }

  async handleModpackDraftSelection(
    actor: DiscordActorContext,
    draftId: string,
    selectedSlug: string
  ): Promise<CreateSubmissionOutcome> {
    this.pruneExpiredModpackDrafts();
    const draft = this.modpackDrafts.get(draftId);
    if (!draft) {
      return {
        kind: 'error',
        outcome: {
          ok: false,
          title: 'Selection Expired',
          description: 'This modpack picker expired after 10 minutes. Run `/server create` or click **+ New Server** again.',
          color: COLOR_AMBER,
          ephemeral: true,
        },
      };
    }
    if (draft.userId !== actor.userId) {
      return {
        kind: 'error',
        outcome: {
          ok: false,
          title: 'Not Your Draft',
          description: 'Only the user who started this server creation flow can pick the modpack.',
          color: COLOR_RED,
          ephemeral: true,
        },
      };
    }

    const chosen = draft.candidates.find((c) => c.slug === selectedSlug);
    if (!chosen) {
      return {
        kind: 'error',
        outcome: {
          ok: false,
          title: 'Invalid Selection',
          description: 'Could not find that modpack in the picker list.',
          color: COLOR_RED,
          ephemeral: true,
        },
      };
    }

    this.modpackDrafts.delete(draftId);
    return this.handleCreateSubmission(actor, {
      gameId: draft.gameId,
      name: draft.serverName,
      ramGb: draft.memoryLimitMb ? draft.memoryLimitMb / 1024 : undefined,
      skipModpackResolution: true,
      resolvedConfigPatch: {
        ...draft.baseConfig,
        CF_SLUG: chosen.slug,
        CF_PAGE_URL: chosen.websiteUrl ?? `https://www.curseforge.com/minecraft/modpacks/${chosen.slug}`,
        JAVA_IMAGE_TAG: chosen.recommendedJavaTag,
      },
    });
  }

  cancelModpackDraft(actor: DiscordActorContext, draftId: string): CommandOutcome {
    const draft = this.modpackDrafts.get(draftId);
    if (draft && draft.userId !== actor.userId) {
      return {
        ok: false,
        title: 'Not Your Draft',
        description: 'Only the requester can cancel this draft.',
        color: COLOR_RED,
        ephemeral: true,
      };
    }
    this.modpackDrafts.delete(draftId);
    return {
      ok: true,
      title: 'Server Creation Cancelled',
      description: 'No server was created.',
      color: COLOR_SLATE,
      ephemeral: true,
    };
  }

  /**
   * Atomically approves a pending Discord creation request and deploys the server (#87).
   * Safe against double-clicks and concurrent Discord + Web UI approvals.
   */
  approveCreateRequest(
    requestId: string,
    resolvedBy: string,
    source: 'web' | 'discord' = 'discord'
  ): { ok: boolean; error?: string; request?: DiscordCreateRequest; instance?: ServerInstance } {
    const existing = this.db.getDiscordCreateRequestById(requestId);
    if (!existing) {
      return { ok: false, error: 'Creation request not found.' };
    }
    if (existing.status !== 'pending') {
      return {
        ok: false,
        error: `Request was already ${existing.status}${existing.resolvedBy ? ` by ${existing.resolvedBy}` : ''}.`,
        request: existing,
      };
    }

    // Atomically claim the pending row BEFORE creating the instance to prevent double deploys
    const claimed = this.db.resolveDiscordCreateRequest(requestId, 'approved', resolvedBy);
    if (!claimed) {
      return { ok: false, error: 'Request was already resolved by another admin.' };
    }

    try {
      const created = this.orchestrator.createInstance(
        {
          name: claimed.serverName,
          gameId: claimed.gameId,
          memoryLimitMb: claimed.memoryLimitMb ?? undefined,
          config: claimed.config,
          discordEnabled: true,
          startImmediately: false,
        },
        `${resolvedBy} (for ${claimed.requestedBy})`,
        source
      );
      const finalReq = this.db.setDiscordCreateRequestInstanceId(requestId, created.id) ?? claimed;
      return { ok: true, request: finalReq, instance: created };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        request: claimed,
      };
    }
  }

  /**
   * Atomically denies a pending Discord creation request (#87).
   */
  denyCreateRequest(
    requestId: string,
    resolvedBy: string,
    denialReason?: string
  ): { ok: boolean; error?: string; request?: DiscordCreateRequest } {
    const existing = this.db.getDiscordCreateRequestById(requestId);
    if (!existing) {
      return { ok: false, error: 'Creation request not found.' };
    }
    if (existing.status !== 'pending') {
      return {
        ok: false,
        error: `Request was already ${existing.status}${existing.resolvedBy ? ` by ${existing.resolvedBy}` : ''}.`,
        request: existing,
      };
    }
    const resolved = this.db.resolveDiscordCreateRequest(requestId, 'denied', resolvedBy, {
      denialReason: denialReason?.trim() || null,
    });
    if (!resolved) {
      return { ok: false, error: 'Request was already resolved by another admin.' };
    }
    return { ok: true, request: resolved };
  }

  /**
   * Builds the Admin Channel embed + interactive Approve/Deny (or Start Now) buttons for a creation request (#87).
   */
  buildApprovalCardPayload(req: DiscordCreateRequest): ApprovalCardPayload {
    const reasonLabels: Record<DiscordCreateRequestReason, string> = {
      duplicate_game: 'Additional instance of existing game',
      restricted_game: 'Game requires admin approval',
      self_service_disabled: 'Self-service creation disabled',
      non_allowed_role: 'Requester lacks Allowed Role',
      custom_defaults: 'Custom settings / RAM above game default',
      online_server_limit: 'Online server threshold reached',
    };

    const fields: Array<{ name: string; value: string; inline?: boolean }> = [
      { name: 'Requested By', value: `**${req.requestedBy}**`, inline: true },
      { name: 'Game', value: req.gameName, inline: true },
      { name: 'Server Name', value: `**${req.serverName}**`, inline: true },
      { name: 'Reason', value: reasonLabels[req.reason] ?? req.reason, inline: false },
    ];

    if (req.config.CF_SLUG) {
      fields.push({ name: 'Modpack', value: `\`${String(req.config.CF_SLUG)}\``, inline: true });
    }
    if (req.memoryLimitMb) {
      fields.push({ name: 'RAM', value: `${Math.round(req.memoryLimitMb / 1024)} GB`, inline: true });
    }

    if (req.status === 'pending') {
      return {
        title: `Server Creation Request — ${req.serverName}`,
        description: `**${req.requestedBy}** requested a new **${req.gameName}** server.`,
        color: COLOR_AMBER,
        fields,
        buttonRows: [
          [
            { customId: `sf:req_approve:${req.id}`, label: 'Approve & Create', style: 'success' },
            { customId: `sf:req_deny:${req.id}`, label: 'Deny', style: 'danger' },
          ],
        ],
      };
    }

    if (req.status === 'approved') {
      fields.push({
        name: 'Resolution',
        value: `✅ Approved & created by **${req.resolvedBy ?? 'Admin'}**`,
        inline: false,
      });
      return {
        title: `Request Approved — ${req.serverName}`,
        description: `**${req.serverName}** (${req.gameName}) has been created and added to the App Splash Screen.`,
        color: COLOR_GREEN,
        fields,
        buttonRows: req.createdInstanceId
          ? [[{ customId: `sf:card_start:${req.createdInstanceId}`, label: 'Start Now', style: 'success' }]]
          : [],
      };
    }

    fields.push({
      name: 'Resolution',
      value: `❌ Denied by **${req.resolvedBy ?? 'Admin'}**${req.denialReason ? ` — ${req.denialReason}` : ''}`,
      inline: false,
    });
    return {
      title: `Request Denied — ${req.serverName}`,
      description: `Request by **${req.requestedBy}** for **${req.serverName}** was denied.`,
      color: COLOR_SLATE,
      fields,
      buttonRows: [],
    };
  }

  /**
   * Toggles whether a server instance is restricted to Discord Admins only (#admin-hub).
   */
  toggleInstanceDiscordRestriction(
    actor: DiscordActorContext,
    instanceId: string
  ): { ok: boolean; restricted: boolean; instance: ServerInstance | null; message: string } {
    const settings = this.db.getSettings(this.config.publicHost);
    if (!hasDiscordAdminAccess(actor, settings)) {
      return {
        ok: false,
        restricted: false,
        instance: null,
        message: 'Only Discord Admins can restrict or unrestrict servers.',
      };
    }

    const inst = this.orchestrator.getInstance(instanceId);
    if (!inst) {
      return { ok: false, restricted: false, instance: null, message: 'Server instance not found.' };
    }

    const restrictedSet = new Set(settings.discordRestrictedInstanceIds ?? []);
    const willRestrict = !restrictedSet.has(inst.id);
    if (willRestrict) {
      restrictedSet.add(inst.id);
    } else {
      restrictedSet.delete(inst.id);
    }

    this.db.saveSettings(
      { discordRestrictedInstanceIds: Array.from(restrictedSet) },
      this.config.publicHost
    );
    this.db.addAuditLog({
      actor: actor.username,
      source: 'discord',
      action: willRestrict ? 'instance.restrict' : 'instance.unrestrict',
      instanceId: inst.id,
      details: `${willRestrict ? 'Restricted' : 'Unrestricted'} "${inst.name}" via Discord Admin Hub`,
    });
    this.db.appendInstanceActivityLog({
      instanceId: inst.id,
      category: 'audit',
      icon: willRestrict ? '🔒' : '🔓',
      summary: willRestrict
        ? 'Restricted to Discord Admins only (hidden from Player App Hub).'
        : 'Unrestricted from Admin-only lock (visible on Player App Hub).',
      actor: actor.username,
      source: 'discord',
    });

    return {
      ok: true,
      restricted: willRestrict,
      instance: this.orchestrator.getInstance(inst.id),
      message: willRestrict
        ? `Locked **${inst.name}** to Discord Admins only.`
        : `Unlocked **${inst.name}** — visible on the Player App Hub again.`,
    };
  }

  /**
   * Builds the unified, single-message Admin Hub Splash Screen for `#admin-logs`.
   * Displays ALL deployed servers (including Restricted & Web-only), host health metrics,
   * prioritized visual flags/crash-loops/RAM alerts, and direct 1-click server inspector buttons.
   */
  buildAdminHubPayload(options: {
    page?: number;
    hostMetrics?: HostMetrics | null;
    maintenanceBanner?: string | null;
    appVersion?: string;
  } = {}): AdminHubPayload {
    const settings = this.db.getSettings(this.config.publicHost);
    const restrictedSet = new Set(settings.discordRestrictedInstanceIds ?? []);
    const allInstances = this.orchestrator.listInstances();
    const pendingApprovals = this.db.listDiscordCreateRequests('pending', 50);
    const pendingApprovalCount = pendingApprovals.length;
    const version = options.appVersion ?? this.config.appVersion;

    const evaluated = allInstances.map((inst) => ({
      inst,
      health: getInstanceHealthFlags(inst),
    }));

    evaluated.sort((a, b) => {
      if (a.health.priorityRank !== b.health.priorityRank) {
        return a.health.priorityRank - b.health.priorityRank;
      }
      return a.inst.name.localeCompare(b.inst.name);
    });

    const runningCount = allInstances.filter((i) => i.status === 'running').length;
    const errorCount = evaluated.filter((e) => e.health.isError).length;
    const flagCount = evaluated.filter((e) => e.health.isFlagged).length;
    const warnCount = evaluated.filter(
      (e) => !e.health.isError && !e.health.isFlagged && (e.health.isOomOrHighRam || e.health.hasRecoveredCrash)
    ).length;
    const issueCount = errorCount + flagCount + warnCount;

    const color =
      errorCount > 0
        ? COLOR_RED
        : flagCount > 0 || warnCount > 0 || pendingApprovalCount > 0 || Boolean(options.maintenanceBanner?.trim())
          ? COLOR_AMBER
          : runningCount > 0
            ? COLOR_GREEN
            : COLOR_SLATE;

    const descLines: string[] = [];
    if (options.hostMetrics) {
      const hm = options.hostMetrics;
      descLines.push(
        `🖥️ **Host:** ${hm.cpuLoadPercent.toFixed(0)}% CPU • ${hm.memoryUsedGb.toFixed(1)}/${hm.memoryTotalGb.toFixed(1)} GB RAM • ${hm.diskFreeGb.toFixed(1)} GB Free • v${version}`
      );
    } else {
      descLines.push(`🖥️ **Host:** ServerForge v${version} • Fleet Control & Diagnostics`);
    }

    if (options.maintenanceBanner && options.maintenanceBanner.trim()) {
      descLines.push(`🛠️ **Host Notice:** ${options.maintenanceBanner.trim()}`);
    }

    const attentionParts: string[] = [];
    if (errorCount > 0) attentionParts.push(`🔴 **${errorCount}** Error`);
    if (flagCount > 0) attentionParts.push(`🚩 **${flagCount}** Flagged`);
    if (warnCount > 0) attentionParts.push(`⚠️ **${warnCount}** High RAM / Crash`);
    if (pendingApprovalCount > 0) attentionParts.push(`📥 **${pendingApprovalCount}** Pending Approval`);

    if (attentionParts.length > 0) {
      descLines.push(`⚠️ **Attention:** ${attentionParts.join(' • ')}`);
    } else if (allInstances.length > 0) {
      descLines.push('✅ **All systems healthy** — no active flags, crash-loops, or pending approvals.');
    }

    if (allInstances.length === 0) {
      descLines.push(
        'No game servers have been deployed yet. Servers created via Web Dashboard or Discord will appear here automatically.'
      );
      const utilRow: StatusPanelButtonSpec[] = [];
      if (pendingApprovalCount > 0) {
        utilRow.push({
          customId: 'sf:admin_approvals:0',
          label: `📥 Pending Approvals (${pendingApprovalCount})`,
          style: 'primary',
        });
      }
      utilRow.push({ customId: 'sf:admin_hub_refresh', label: '🔄 Refresh Hub', style: 'secondary' });
      return {
        title: `ServerForge — Admin Control Hub (0/0 Online)`,
        description: truncateDiscordText(descLines.join('\n'), DISCORD_EMBED_DESC_MAX),
        color,
        fields: [],
        selectMenu: null,
        buttonRows: [utilRow],
        page: 0,
        totalPages: 1,
        issueCount,
        pendingApprovalCount,
      };
    }

    descLines.push(
      'Click any server button below to inspect live stats, activity logs, console tail & admin controls privately.'
    );

    const pageSize = 15;
    const totalPages = Math.max(1, Math.ceil(evaluated.length / pageSize));
    const safePage = Math.max(0, Math.min(options.page ?? 0, totalPages - 1));
    const pageItems = evaluated.slice(safePage * pageSize, (safePage + 1) * pageSize);

    const fields = pageItems.map(({ inst, health }) => {
      const tpl = this.catalog.getTemplate(inst.gameId);
      const isRestricted = restrictedSet.has(inst.id);
      const latestLog = this.db.listInstanceActivityLogs(inst.id, { limit: 1 })[0] ?? null;

      const statusBadge =
        inst.status === 'running'
          ? '🟢 ONLINE'
          : inst.status === 'starting' || inst.status === 'installing' || inst.status === 'stopping'
            ? `🟡 ${inst.status.toUpperCase()}`
            : inst.status === 'error'
              ? '🔴 ERROR'
              : '⚫ OFFLINE';

      const accessTags: string[] = [];
      if (isRestricted) accessTags.push('🔒');
      if (!inst.discordEnabled) accessTags.push('🌐');
      const accessSuffix = accessTags.length > 0 ? ` ${accessTags.join(' ')}` : '';
      const namePrefix = health.isError
        ? '🔴'
        : health.isFlagged
          ? '🚩'
          : health.isOomOrHighRam || health.hasRecoveredCrash
            ? '⚠️'
            : inst.status === 'running'
              ? '🟢'
              : inst.status === 'starting' || inst.status === 'installing' || inst.status === 'stopping'
                ? '🟡'
                : '⚫';

      const detailParts: string[] = [statusBadge];
      if (inst.status === 'running') {
        const playersText =
          inst.stats?.playerCount !== null && inst.stats?.playerCount !== undefined
            ? `${inst.stats.playerCount}/${inst.stats.maxPlayers ?? '?'}`
            : '—';
        detailParts.push(`Players: **${playersText}**`);
        if (inst.stats && inst.memoryLimitMb > 0) {
          const ramUsedGb = (inst.stats.memoryMb / 1024).toFixed(1);
          const ramCapGb = (inst.memoryLimitMb / 1024).toFixed(inst.memoryLimitMb % 1024 === 0 ? 0 : 1);
          detailParts.push(`RAM: ${ramUsedGb}/${ramCapGb} GB (${health.usagePercent}%)`);
        }
      } else {
        detailParts.push(`${tpl?.shortName ?? inst.gameId} • ${Math.round(inst.memoryLimitMb / 1024)} GB`);
      }

      if (health.isFlagged && inst.flag) {
        detailParts.push(
          `🚩 Flagged by **${inst.flag.flaggedBy}**: ${truncateDiscordText(inst.flag.reason, 65)}`
        );
      }
      if (inst.lastCrash?.halted) {
        const headline = inst.lastCrash.analysis?.headline || inst.lastCrash.reason || 'Crash-loop halted';
        detailParts.push(
          `💥 ${truncateDiscordText(headline, 75)} (${inst.lastCrash.attemptCount}/${inst.lastCrash.maxAttempts})`
        );
      } else if (inst.status === 'error' && inst.lastError) {
        detailParts.push(`❌ ${truncateDiscordText(inst.lastError, 75)}`);
      } else if (health.isOomOrHighRam && inst.status === 'running') {
        detailParts.push(`⚠️ High RAM (${health.usagePercent}%)`);
      }

      if (latestLog && !health.isFlagged && !inst.lastCrash?.halted) {
        detailParts.push(`${latestLog.icon} ${truncateDiscordText(latestLog.summary, 65)} (${formatDiscordUnixTs(latestLog.timestamp)})`);
      }

      return {
        name: truncateDiscordText(`${namePrefix} ${inst.name}${accessSuffix}`, 80),
        value: truncateDiscordText(detailParts.join(' • '), 220),
        inline: false,
      };
    });

    const title = truncateDiscordText(
      `ServerForge — Admin Control Hub (${runningCount}/${allInstances.length} Online)`,
      DISCORD_EMBED_TITLE_MAX
    );
    const description = truncateDiscordText(descLines.join('\n'), DISCORD_EMBED_DESC_MAX);

    // Safety cap across total embed character count (<= 6000)
    const calcTotal = () =>
      title.length + description.length + fields.reduce((acc, f) => acc + f.name.length + f.value.length, 0);
    if (calcTotal() > DISCORD_EMBED_TOTAL_MAX - 100) {
      for (let i = 0; i < fields.length && calcTotal() > DISCORD_EMBED_TOTAL_MAX - 100; i++) {
        fields[i] = { ...fields[i], value: truncateDiscordText(fields[i].value, 130) };
      }
    }

    // Build 1-click direct server buttons (max 3 rows x 5 buttons = 15 servers/page)
    const buttonRows: StatusPanelButtonSpec[][] = [];
    for (let i = 0; i < pageItems.length; i += 5) {
      const chunk = pageItems.slice(i, i + 5);
      buttonRows.push(
        chunk.map(({ inst, health }) => {
          const isRestricted = restrictedSet.has(inst.id);
          const icon = health.isError
            ? '🔴'
            : health.isFlagged
              ? '🚩'
              : health.isOomOrHighRam || health.hasRecoveredCrash
                ? '⚠️'
                : inst.status === 'running'
                  ? '🟢'
                  : inst.status === 'starting' || inst.status === 'installing' || inst.status === 'stopping'
                    ? '🟡'
                    : '⚫';
          const badgeSuffix = isRestricted ? ' 🔒' : !inst.discordEnabled ? ' 🌐' : '';
          const style: StatusPanelButtonSpec['style'] =
            health.isError || health.isFlagged
              ? 'danger'
              : inst.status === 'starting' ||
                  inst.status === 'installing' ||
                  inst.status === 'stopping' ||
                  (inst.status === 'running' && (health.isOomOrHighRam || health.hasRecoveredCrash))
                ? 'primary'
                : inst.status === 'running'
                  ? 'success'
                  : 'secondary';
          return {
            customId: `sf:admin_inspect:${inst.id}:overview`,
            label: truncateDiscordText(`${icon} ${truncateDiscordText(inst.name, 22)}${badgeSuffix}`, 80),
            style,
          };
        })
      );
    }

    if (totalPages > 1) {
      buttonRows.push([
        {
          customId: `sf:admin_hub_page:${Math.max(0, safePage - 1)}`,
          label: '◀ Prev',
          style: 'secondary',
          disabled: safePage <= 0,
        },
        {
          customId: `sf:admin_hub_page_info:${safePage}`,
          label: `Page ${safePage + 1}/${totalPages}`,
          style: 'secondary',
          disabled: true,
        },
        {
          customId: `sf:admin_hub_page:${Math.min(totalPages - 1, safePage + 1)}`,
          label: 'Next ▶',
          style: 'secondary',
          disabled: safePage >= totalPages - 1,
        },
      ]);
    }

    const utilRow: StatusPanelButtonSpec[] = [];
    if (pendingApprovalCount > 0) {
      utilRow.push({
        customId: 'sf:admin_approvals:0',
        label: `📥 Pending Approvals (${pendingApprovalCount})`,
        style: 'primary',
      });
    }
    utilRow.push({ customId: 'sf:admin_hub_refresh', label: '🔄 Refresh Hub', style: 'secondary' });
    buttonRows.push(utilRow);

    return {
      title,
      description,
      color,
      fields,
      selectMenu: null,
      buttonRows,
      page: safePage,
      totalPages,
      issueCount,
      pendingApprovalCount,
    };
  }

  /**
   * Builds the private ephemeral 4-tab Admin Server Inspector opened when an Admin clicks
   * any server button on the Admin Control Hub or an alert card.
   */
  buildAdminServerInspectorPayload(
    actor: DiscordActorContext,
    instanceId: string,
    options: {
      tab: AdminInspectorTab;
      logCategory?: AdminLogFilterCategory;
      logPage?: number;
      consoleLines?: string[];
      crashAnalysis?: MinecraftCrashAnalysis | null;
      ramRecommendation?: RamRecommendation | null;
      garbageScan?: CleanupScanResult | null;
      notice?: string;
      noticeTone?: 'info' | 'success' | 'warn' | 'error';
    } = { tab: 'overview' }
  ): AdminInspectorPayload {
    const settings = this.db.getSettings(this.config.publicHost);
    if (!hasDiscordAdminAccess(actor, settings)) {
      return {
        title: 'Admin Permission Required',
        description: 'Only Discord Admins or configured Admin Roles can open the Admin Server Inspector.',
        color: COLOR_RED,
        fields: [],
        buttonRows: [],
      };
    }

    const inst = this.orchestrator.getInstance(instanceId);
    if (!inst) {
      return {
        title: 'Server Not Found',
        description: `This server instance (\`${instanceId}\`) no longer exists.`,
        color: COLOR_RED,
        fields: [],
        buttonRows: [],
      };
    }

    const tpl = this.catalog.getTemplate(inst.gameId);
    const restrictedSet = new Set(settings.discordRestrictedInstanceIds ?? []);
    const isRestricted = restrictedSet.has(inst.id);
    const health = getInstanceHealthFlags(inst);
    const tab = options.tab;

    const noticePrefix = options.notice
      ? `${
          options.noticeTone === 'success'
            ? '✅'
            : options.noticeTone === 'error'
              ? '❌'
              : options.noticeTone === 'warn'
                ? '⚠️'
                : 'ℹ️'
        } ${options.notice}\n\n`
      : '';

    const tabRow: StatusPanelButtonSpec[] = [
      {
        customId: `sf:admin_inspect:${inst.id}:overview`,
        label: '📊 Overview',
        style: tab === 'overview' ? 'primary' : 'secondary',
        disabled: tab === 'overview',
      },
      {
        customId: `sf:admin_inspect:${inst.id}:logs`,
        label: '📋 Logs',
        style: tab === 'logs' ? 'primary' : 'secondary',
        disabled: tab === 'logs',
      },
      {
        customId: `sf:admin_inspect:${inst.id}:console`,
        label: '💻 Console',
        style: tab === 'console' ? 'primary' : 'secondary',
        disabled: tab === 'console',
      },
      {
        customId: `sf:admin_inspect:${inst.id}:controls`,
        label: '🛠️ Controls',
        style: tab === 'controls' ? 'primary' : 'secondary',
        disabled: tab === 'controls',
      },
    ];

    const baseColor =
      options.noticeTone === 'error' || health.isError
        ? COLOR_RED
        : options.noticeTone === 'warn' || health.isFlagged || health.isOomOrHighRam
          ? COLOR_AMBER
          : inst.status === 'running'
            ? COLOR_GREEN
            : COLOR_SLATE;

    if (tab === 'logs') {
      const category: AdminLogFilterCategory = options.logCategory ?? 'all';
      const pageSize = 8;
      const totalCount = this.db.countInstanceActivityLogs(inst.id, category);
      const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
      const safePage = Math.max(0, Math.min(options.logPage ?? 0, totalPages - 1));
      const logs = this.db.listInstanceActivityLogs(inst.id, {
        category,
        limit: pageSize,
        offset: safePage * pageSize,
      });

      const catLabelMap: Record<AdminLogFilterCategory, string> = {
        all: 'All',
        audit: 'Server',
        player: 'Players',
        crash: 'Crashes/Flags',
      };
      const lines =
        logs.length === 0
          ? ['_No logged events in this category yet._']
          : logs.map((entry) => {
              const ts = formatDiscordUnixTs(entry.timestamp);
              const actorSuffix = entry.actor ? ` • **${entry.actor}**` : '';
              return `${ts} ${entry.icon} ${truncateDiscordText(entry.summary, 220)}${actorSuffix}`;
            });

      const start = safePage * pageSize;
      const end = Math.min(totalCount, start + logs.length);
      const rangeNote =
        totalCount === 0
          ? `Filter: **${catLabelMap[category]}** • 0 entries`
          : `Filter: **${catLabelMap[category]}** • Showing **${start + 1}–${end}** of **${totalCount}**`;

      const filterRow: StatusPanelButtonSpec[] = (['all', 'audit', 'player', 'crash'] as AdminLogFilterCategory[]).map(
        (cat) => ({
          customId: `sf:admin_inspect:${inst.id}:logs:${cat}:0:f`,
          label: catLabelMap[cat],
          style: category === cat ? 'primary' : 'secondary',
          disabled: category === cat,
        })
      );

      const navRow: StatusPanelButtonSpec[] = [
        {
          customId: `sf:admin_inspect:${inst.id}:logs:${category}:${Math.max(0, safePage - 1)}:prev`,
          label: '◀ Newer',
          style: 'secondary',
          disabled: safePage <= 0,
        },
        {
          customId: `sf:admin_inspect:${inst.id}:logs_page:${safePage}`,
          label: `Page ${safePage + 1}/${totalPages}`,
          style: 'secondary',
          disabled: true,
        },
        {
          customId: `sf:admin_inspect:${inst.id}:logs:${category}:${safePage + 1}:next`,
          label: 'Older ▶',
          style: 'secondary',
          disabled: safePage >= totalPages - 1,
        },
        {
          customId: `sf:admin_inspect:${inst.id}:logs:${category}:${safePage}:ref`,
          label: '🔄 Refresh',
          style: 'secondary',
        },
      ];

      return {
        title: truncateDiscordText(`📋 ${inst.name} — Activity Logs`, DISCORD_EMBED_TITLE_MAX),
        description: truncateDiscordText(`${noticePrefix}${rangeNote}\n\n${lines.join('\n')}`, DISCORD_EMBED_DESC_MAX),
        color: baseColor,
        fields: [],
        buttonRows: [tabRow, filterRow, navRow],
        footer: `Slug: ${inst.slug} • Private Admin Inspector`,
      };
    }

    if (tab === 'console') {
      const rawLines =
        options.consoleLines && options.consoleLines.length > 0
          ? options.consoleLines
          : inst.lastCrash?.logTail ?? [];
      const sanitizedLines = rawLines.map((line) =>
        sanitizeConsoleLineForDiscord(line, inst, tpl)
      );
      const tailSlice = sanitizedLines.slice(-28);
      let bodyText = tailSlice.length > 0 ? tailSlice.join('\n') : '(no console output captured in memory yet)';
      if (bodyText.length > 3200) {
        bodyText = '...\n' + bodyText.slice(-3190);
      }

      const actionRow: StatusPanelButtonSpec[] = [
        {
          customId: `sf:admin_act:${inst.id}:refresh_console:console`,
          label: '🔄 Refresh Tail',
          style: 'secondary',
        },
        {
          customId: `sf:admin_act:${inst.id}:export_logs:console`,
          label: '📎 Export Full Log (.txt)',
          style: 'primary',
        },
      ];

      return {
        title: truncateDiscordText(`💻 ${inst.name} — Live Console Tail`, DISCORD_EMBED_TITLE_MAX),
        description: truncateDiscordText(
          `${noticePrefix}Redacted live stdout/stderr tail (secrets stripped automatically):\n\`\`\`text\n${bodyText}\n\`\`\``,
          DISCORD_EMBED_DESC_MAX
        ),
        color: baseColor,
        fields: [],
        buttonRows: [tabRow, actionRow],
        footer: `Showing last ${tailSlice.length} line(s) • Click Export for up to 500 lines + activity log`,
      };
    }

    if (tab === 'controls') {
      const isRunning = inst.status === 'running';
      const isBusy = inst.status === 'starting' || inst.status === 'installing' || inst.status === 'stopping';
      const accessLabel = isRestricted
        ? '🔒 Admin-Only (hidden from Player Hub)'
        : !inst.discordEnabled
          ? '🌐 Web-Only (Discord Boot Disabled)'
          : '🟢 Public on Player Hub';

      const fields: Array<{ name: string; value: string; inline?: boolean }> = [
        { name: 'Power State', value: `\`${inst.status.toUpperCase()}\``, inline: true },
        { name: 'Discord Visibility', value: accessLabel, inline: true },
        {
          name: 'Watchdog Auto-Restart',
          value: inst.autoRestartOnCrash !== false ? 'Enabled' : 'Disabled',
          inline: true,
        },
      ];

      if (inst.flag) {
        fields.push({
          name: '🚩 Active Flag',
          value: truncateDiscordText(`Reported by **${inst.flag.flaggedBy}**: ${inst.flag.reason}`, 300),
          inline: false,
        });
      }

      if (!isRunning && !isBusy && options.garbageScan && options.garbageScan.fileCount > 0) {
        const mb = (options.garbageScan.totalBytes / (1024 * 1024)).toFixed(2);
        fields.push({
          name: '🧹 Reclaimable Crash / Temp Files',
          value: `${options.garbageScan.fileCount} file(s) (${mb} MB) safe to clean without touching worlds/configs.`,
          inline: false,
        });
      }

      const powerRow: StatusPanelButtonSpec[] = [];
      if (inst.status === 'stopped' || inst.status === 'error') {
        powerRow.push({
          customId: `sf:admin_act:${inst.id}:start:controls`,
          label: '▶ Start Server',
          style: 'success',
        });
      } else if (isRunning) {
        powerRow.push({
          customId: `sf:admin_act:${inst.id}:restart:controls`,
          label: '🔄 Restart',
          style: 'primary',
        });
        powerRow.push({
          customId: `sf:admin_act:${inst.id}:stop:controls`,
          label: '⏹ Save & Stop',
          style: 'danger',
        });
      }
      powerRow.push({
        customId: `sf:admin_act:${inst.id}:backup:controls`,
        label: '💾 Backup Now',
        style: 'secondary',
      });
      if (!isRunning && !isBusy && powerRow.length < 5) {
        powerRow.push({
          customId: `sf:admin_act:${inst.id}:cleanup:controls`,
          label: '🧹 Clean Crash Files',
          style: 'secondary',
        });
      }

      const adminRow: StatusPanelButtonSpec[] = [
        {
          customId: `sf:admin_act:${inst.id}:toggle_restrict:controls`,
          label: isRestricted ? '🔓 Unrestrict' : '🔒 Restrict to Admins',
          style: 'secondary',
        },
      ];
      if (isRunning) {
        adminRow.push({
          customId: `sf:card_say_modal:${inst.id}`,
          label: '📢 Broadcast',
          style: 'secondary',
        });
        if (
          inst.gameId === 'minecraft' ||
          inst.gameId === 'minecraft-curseforge' ||
          inst.gameId === 'minecraft-modrinth' ||
          inst.gameId === 'minecraft-custom'
        ) {
          adminRow.push({
            customId: `sf:card_whitelist_modal:${inst.id}`,
            label: '📋 Whitelist',
            style: 'secondary',
          });
        }
        if (inst.activeLease && adminRow.length < 5) {
          adminRow.push({
            customId: `sf:admin_act:${inst.id}:permanent:controls`,
            label: '📌 Make Permanent',
            style: 'primary',
          });
        }
      }
      if (inst.flag && adminRow.length < 5) {
        adminRow.push({
          customId: `sf:admin_act:${inst.id}:unflag:controls`,
          label: '✅ Unflag',
          style: 'success',
        });
      }

      return {
        title: truncateDiscordText(`🛠️ ${inst.name} — Admin Controls`, DISCORD_EMBED_TITLE_MAX),
        description: truncateDiscordText(
          `${noticePrefix}Execute server power, access, backup, and cleanup actions directly from Discord.`,
          DISCORD_EMBED_DESC_MAX
        ),
        color: baseColor,
        fields,
        buttonRows: [tabRow, powerRow, adminRow],
        footer: `Slug: ${inst.slug} • Changes sync live to both hubs`,
      };
    }

    // Default: Overview Tab
    const joinSummary = formatJoinSummaryField(this.orchestrator.getJoinAddressInfo(inst));
    const statusBadge =
      inst.status === 'running'
        ? '🟢 ONLINE'
        : inst.status === 'starting' || inst.status === 'installing' || inst.status === 'stopping'
          ? `🟡 ${inst.status.toUpperCase()}`
          : inst.status === 'error'
            ? '🔴 ERROR'
            : '⚫ OFFLINE';

    const accessBadge = isRestricted ? '🔒 Admin-Only' : !inst.discordEnabled ? '🌐 Web-Only' : 'Public';
    const ramUsedStr =
      inst.status === 'running' && inst.stats
        ? `${(inst.stats.memoryMb / 1024).toFixed(1)}/${(inst.memoryLimitMb / 1024).toFixed(1)} GB (${health.usagePercent}%)${
            inst.runtime === 'docker' && (inst.stats.memoryCacheMb ?? 0) > 0
              ? ` (+${((inst.stats.memoryCacheMb ?? 0) / 1024).toFixed(1)} GB cache excl.)`
              : ''
          }`
        : `${Math.round(inst.memoryLimitMb / 1024)} GB cap`;
    const cpuStr =
      inst.runtime === 'docker'
        ? formatDiscordCpuField(inst, inst.stats)
        : inst.status === 'running' && inst.stats
          ? `${inst.stats.cpuPercent.toFixed(1)}%`
          : '0%';
    const playersStr =
      inst.status === 'running' && inst.stats
        ? inst.stats.playerCount !== null && inst.stats.playerCount !== undefined
          ? `${inst.stats.playerCount}/${inst.stats.maxPlayers ?? '?'}${inst.stats.players.length > 0 ? ` (${inst.stats.players.slice(0, 6).join(', ')}${inst.stats.players.length > 6 ? '…' : ''})` : ''}`
          : 'Query unavailable'
        : 'Offline';
    const uptimeStr = inst.status === 'running' ? formatUptimeCompact(inst.stats?.uptimeSeconds) : '—';

    const fields: Array<{ name: string; value: string; inline?: boolean }> = [
      { name: 'Status', value: statusBadge, inline: true },
      { name: 'Game', value: tpl?.name ?? inst.gameId, inline: true },
      { name: 'Runtime & Access', value: `\`${inst.runtime}\` • ${accessBadge}`, inline: true },
      { name: 'CPU / RAM', value: `${cpuStr} • ${ramUsedStr}`, inline: true },
      { name: 'Players', value: playersStr, inline: true },
      { name: 'Uptime', value: uptimeStr, inline: true },
      { name: joinSummary.name, value: joinSummary.value, inline: false },
    ];

    const modpackInfo = buildGuideModpackInfo(inst);
    if (modpackInfo) {
      fields.push({
        name: modpackInfo.name,
        value: truncateDiscordText(redactInstanceSecrets(modpackInfo.value, inst, tpl), 250),
        inline: false,
      });
    }

    const leaseLabel = inst.status === 'running' ? formatLeaseStatusLabel(inst, tpl) : null;
    if (leaseLabel) {
      fields.push({
        name: 'Session Lease',
        value: `${leaseLabel}${inst.activeLease?.requestedBy ? ` • started by **${inst.activeLease.requestedBy}**` : ''}`,
        inline: false,
      });
    } else if (inst.status === 'running') {
      fields.push({ name: 'Session Lease', value: 'Permanent (no idle auto-shutdown)', inline: false });
    }

    if (inst.flag) {
      fields.push({
        name: `🚩 Flagged by ${inst.flag.flaggedBy} (${formatDiscordUnixTs(inst.flag.flaggedAt)})`,
        value: truncateDiscordText(inst.flag.reason, 450),
        inline: false,
      });
    }

    const analysis = options.crashAnalysis ?? inst.lastCrash?.analysis ?? null;
    if (inst.lastCrash || analysis) {
      const crashLines: string[] = [];
      if (inst.lastCrash) {
        const stateText = inst.lastCrash.halted
          ? 'Watchdog Halted'
          : inst.lastCrash.nextRestartAt
            ? 'Auto-Restart Scheduled'
            : 'Recovered';
        crashLines.push(
          `Exit \`${inst.lastCrash.exitCode ?? 'unknown'}\` • Attempts: **${inst.lastCrash.attemptCount}/${inst.lastCrash.maxAttempts}** (${stateText}) • ${formatDiscordUnixTs(inst.lastCrash.crashedAt)}`
        );
      }
      if (analysis) {
        crashLines.push(`**Cause:** ${truncateDiscordText(analysis.headline, 180)}`);
        if (analysis.missingDependencies.length > 0) {
          crashLines.push(
            `**Missing Mods:** ${analysis.missingDependencies.slice(0, 4).map((d) => `\`${d.modId}\``).join(', ')}`
          );
        } else if (analysis.suspectedMods.length > 0) {
          crashLines.push(
            `**Suspected Mods:** ${analysis.suspectedMods.slice(0, 4).map((m) => `\`${m.modName || m.modId || m.jarFile}\``).join(', ')}`
          );
        }
        crashLines.push(`**Fix:** ${truncateDiscordText(analysis.recommendedFix, 240)}`);
      } else if (inst.lastCrash?.reason) {
        crashLines.push(`**Reason:** ${truncateDiscordText(inst.lastCrash.reason, 220)}`);
      }
      fields.push({
        name: '💥 Crash Diagnostics',
        value: truncateDiscordText(crashLines.join('\n'), 950),
        inline: false,
      });
    } else if (inst.status === 'error' && inst.lastError) {
      fields.push({
        name: '❌ Last Error',
        value: truncateDiscordText(inst.lastError, 450),
        inline: false,
      });
    }

    if (options.ramRecommendation && options.ramRecommendation.severity !== 'ok') {
      const rec = options.ramRecommendation;
      const recGb = (rec.recommendedLimitMb / 1024).toFixed(rec.recommendedLimitMb % 1024 === 0 ? 0 : 1);
      fields.push({
        name: `⚠️ RAM Advisor (${rec.severity.toUpperCase()})`,
        value: truncateDiscordText(`${rec.headline} — recommended **${recGb} GB**.`, 350),
        inline: false,
      });
    } else if (options.ramRecommendation?.canLower && options.ramRecommendation.suggestedLowerLimitMb) {
      const rec = options.ramRecommendation;
      const savedGb = Math.max(0, (inst.memoryLimitMb - rec.suggestedLowerLimitMb!) / 1024);
      fields.push({
        name: '💡 RAM Tip',
        value: truncateDiscordText(
          `${rec.headline} (frees **${savedGb.toFixed(savedGb % 1 === 0 ? 0 : 1)} GB** host RAM)`,
          350
        ),
        inline: false,
      });
    }

    const latestLog = this.db.listInstanceActivityLogs(inst.id, { limit: 1 })[0] ?? null;
    const totalLogs = this.db.countInstanceActivityLogs(inst.id);
    fields.push({
      name: `Latest Activity (${totalLogs} total)`,
      value: latestLog
        ? truncateDiscordText(
            `${latestLog.icon} ${latestLog.summary}${latestLog.actor ? ` — **${latestLog.actor}**` : ''} (${formatDiscordUnixTs(latestLog.timestamp)})`,
            300
          )
        : 'No activity logged yet.',
      inline: false,
    });

    const buttonRows: StatusPanelButtonSpec[][] = [tabRow];
    if (inst.flag) {
      const flagRow: StatusPanelButtonSpec[] = [
        { customId: `sf:admin_act:${inst.id}:unflag:overview`, label: '✅ Unflag', style: 'success' },
        { customId: `sf:admin_act:${inst.id}:restart_unflag:overview`, label: '🔄 Restart & Unflag', style: 'primary' },
      ];
      if (inst.status === 'running') {
        flagRow.push({
          customId: `sf:admin_act:${inst.id}:stop_unflag:overview`,
          label: '⏹ Stop & Unflag',
          style: 'danger',
        });
      }
      if (!isRestricted && flagRow.length < 5) {
        flagRow.push({
          customId: `sf:admin_act:${inst.id}:restrict_unflag:overview`,
          label: '🔒 Restrict & Unflag',
          style: 'secondary',
        });
      }
      buttonRows.push(flagRow);
    }

    buttonRows.push([
      { customId: `sf:admin_act:${inst.id}:refresh:overview`, label: '🔄 Refresh', style: 'secondary' },
    ]);

    return {
      title: truncateDiscordText(`${inst.name} — Admin Inspector`, DISCORD_EMBED_TITLE_MAX),
      description: truncateDiscordText(
        `${noticePrefix}Live overview, crash diagnostics & fleet state for **${inst.name}** (\`${inst.slug}\`).`,
        DISCORD_EMBED_DESC_MAX
      ),
      color: baseColor,
      fields,
      buttonRows,
      footer: `Private Admin Inspector • Click tabs above for Logs, Console Tail & Controls`,
    };
  }

  /**
   * Builds the ephemeral Pending Server Creation Approvals queue opened from the Admin Control Hub.
   */
  buildAdminApprovalsQueuePayload(
    actor: DiscordActorContext,
    page = 0,
    notice?: string,
    noticeTone: 'info' | 'success' | 'error' = 'info'
  ): AdminInspectorPayload {
    const settings = this.db.getSettings(this.config.publicHost);
    if (!hasDiscordAdminAccess(actor, settings)) {
      return {
        title: 'Admin Permission Required',
        description: 'Only Discord Admins or configured Admin Roles can review creation requests.',
        color: COLOR_RED,
        fields: [],
        buttonRows: [],
      };
    }

    const pending = this.db.listDiscordCreateRequests('pending', 50);
    const noticeLine = notice
      ? `${noticeTone === 'success' ? '✅' : noticeTone === 'error' ? '❌' : 'ℹ️'} ${notice}\n\n`
      : '';

    if (pending.length === 0) {
      return {
        title: '📥 Pending Server Creation Requests (0)',
        description: `${noticeLine}All server creation requests have been reviewed!`,
        color: COLOR_GREEN,
        fields: [],
        buttonRows: [[{ customId: 'sf:admin_approvals:0:ref', label: '🔄 Refresh Queue', style: 'secondary' }]],
      };
    }

    const safePage = Math.max(0, Math.min(page, pending.length - 1));
    const req = pending[safePage];
    const card = this.buildApprovalCardPayload(req);

    const actionRow: StatusPanelButtonSpec[] = [
      {
        customId: `sf:admin_appr_approve:${req.id}:${safePage}`,
        label: '✅ Approve & Create',
        style: 'success',
      },
      {
        customId: `sf:admin_appr_deny:${req.id}:${safePage}`,
        label: '❌ Deny',
        style: 'danger',
      },
    ];

    const navRow: StatusPanelButtonSpec[] = [];
    if (pending.length > 1) {
      navRow.push(
        {
          customId: `sf:admin_approvals:${Math.max(0, safePage - 1)}:prev`,
          label: '◀ Prev',
          style: 'secondary',
          disabled: safePage <= 0,
        },
        {
          customId: `sf:admin_approvals_info:${safePage}`,
          label: `Request ${safePage + 1}/${pending.length}`,
          style: 'secondary',
          disabled: true,
        },
        {
          customId: `sf:admin_approvals:${Math.min(pending.length - 1, safePage + 1)}:next`,
          label: 'Next ▶',
          style: 'secondary',
          disabled: safePage >= pending.length - 1,
        }
      );
    }
    navRow.push({
      customId: `sf:admin_approvals:${safePage}:ref`,
      label: '🔄 Refresh',
      style: 'secondary',
    });

    return {
      title: truncateDiscordText(`📥 Pending Approvals (${safePage + 1}/${pending.length}) — ${req.serverName}`, DISCORD_EMBED_TITLE_MAX),
      description: truncateDiscordText(`${noticeLine}${card.description}`, DISCORD_EMBED_DESC_MAX),
      color: COLOR_AMBER,
      fields: card.fields,
      buttonRows: [actionRow, navRow],
      footer: `Submitted ${formatDiscordUnixTs(req.createdAt)} • Private Admin Queue`,
    };
  }
}

export type AdminInspectorTab = 'overview' | 'logs' | 'console' | 'controls';

export interface AdminHubPayload {
  title: string;
  description: string;
  color: number;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
  selectMenu: StatusPanelSelectSpec | null;
  buttonRows: StatusPanelButtonSpec[][];
  page: number;
  totalPages: number;
  issueCount: number;
  pendingApprovalCount: number;
}

export interface AdminInspectorPayload {
  title: string;
  description: string;
  color: number;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
  buttonRows: StatusPanelButtonSpec[][];
  footer?: string;
}

export interface InstanceHealthFlags {
  isError: boolean;
  isFlagged: boolean;
  isOomOrHighRam: boolean;
  hasRecoveredCrash: boolean;
  priorityRank: number;
  usagePercent: number;
}

export function getInstanceHealthFlags(inst: ServerInstance): InstanceHealthFlags {
  const isError = inst.status === 'error' || Boolean(inst.lastCrash?.halted);
  const isFlagged = Boolean(inst.flag);
  const oomCrash = Boolean(
    inst.lastCrash &&
      (inst.lastCrash.analysis?.category === 'out_of_memory' ||
        inst.lastCrash.exitCode === 137 ||
        /OutOfMemoryError|Java heap space|\bOOM\b/i.test(inst.lastCrash.reason))
  );
  const usagePercent =
    inst.status === 'running' && inst.stats && inst.memoryLimitMb > 0
      ? Math.round((inst.stats.memoryMb / inst.memoryLimitMb) * 100)
      : 0;
  const highRamThreshold = isMinecraftGameId(inst.gameId) ? 95 : 85;
  const isOomOrHighRam = oomCrash || (inst.status === 'running' && usagePercent >= highRamThreshold);
  const hasRecoveredCrash = Boolean(inst.lastCrash && !inst.lastCrash.halted);

  const priorityRank = isError
    ? 0
    : isFlagged
      ? 1
      : isOomOrHighRam || hasRecoveredCrash
        ? 2
        : inst.status === 'starting' || inst.status === 'installing' || inst.status === 'stopping'
          ? 3
          : inst.status === 'running'
            ? 4
            : 5;

  return {
    isError,
    isFlagged,
    isOomOrHighRam,
    hasRecoveredCrash,
    priorityRank,
    usagePercent,
  };
}

export function sanitizeConsoleLineForDiscord(
  line: string,
  inst: ServerInstance,
  template: GameTemplate | null
): string {
  return redactSecrets(redactInstanceSecrets(line, inst, template));
}

function formatUptimeCompact(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return '—';
  }
  const s = Math.floor(seconds);
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${Math.max(1, mins)}m`;
}

export interface StatusPanelSelectOption {
  label: string;
  value: string;
  description?: string;
}

export interface StatusPanelSelectSpec {
  customId: string;
  placeholder: string;
  options: StatusPanelSelectOption[];
}

export interface StatusPanelButtonSpec {
  customId: string;
  label: string;
  style: 'primary' | 'secondary' | 'success' | 'danger';
  disabled?: boolean;
}

export interface StatusPanelPayload {
  title: string;
  description: string;
  color: number;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
  selectMenu: StatusPanelSelectSpec | null;
  buttonRows: StatusPanelButtonSpec[][];
  page: number;
  totalPages: number;
}

export interface ReadOnlyStatusEmbedPayload {
  title: string;
  description: string;
  color: number;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
  footerText: string;
}

export interface ServerCardPayload {
  ok: boolean;
  title: string;
  description: string;
  color: number;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
  buttonRows: StatusPanelButtonSpec[][];
}

export interface GamePickerPayload {
  title: string;
  description: string;
  color: number;
  selectMenu: StatusPanelSelectSpec;
}

export interface ApprovalCardPayload {
  title: string;
  description: string;
  color: number;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
  buttonRows: StatusPanelButtonSpec[][];
}

export type CreateSubmissionOutcome =
  | { kind: 'created'; instance: ServerInstance; outcome: CommandOutcome }
  | { kind: 'queued_approval'; request: DiscordCreateRequest; outcome: CommandOutcome }
  | {
      kind: 'disambiguate_modpack';
      draftId: string;
      originalQuery: string;
      expandedQuery: string;
      fuzzyMatched: boolean;
      candidates: CurseForgeModpackSummary[];
      selectMenu: StatusPanelSelectSpec;
    }
  | { kind: 'error'; outcome: CommandOutcome };

/**
 * Formats a compact Discord activity embed payload when players join or leave a server (#193).
 * Supports both named players (Minecraft, Palworld, Factorio, ARK) and count-only deltas (Satisfactory).
 */
export function formatPlayerActivityMessage(
  instanceName: string,
  joined: string[],
  left: string[],
  playerCount: number | null,
  maxPlayers: number | null,
  countDelta = 0
): { title: string; description: string; color: number } | null {
  const lines: string[] = [];
  for (const p of joined) {
    lines.push(`🟢 **${p}** joined **${instanceName}**`);
  }
  for (const p of left) {
    lines.push(`⚪ **${p}** left **${instanceName}**`);
  }

  if (lines.length === 0 && countDelta !== 0) {
    const abs = Math.abs(countDelta);
    const noun = abs === 1 ? 'player' : 'players';
    if (countDelta > 0) {
      lines.push(`🟢 **${abs} ${noun}** joined **${instanceName}**`);
    } else {
      lines.push(`⚪ **${abs} ${noun}** left **${instanceName}**`);
    }
  }

  if (lines.length === 0) return null;

  const countSuffix =
    playerCount !== null ? ` (${playerCount}${maxPlayers !== null ? `/${maxPlayers}` : ''} online)` : '';

  return {
    title: `Player Activity — ${instanceName}${countSuffix}`,
    description: lines.join('\n'),
    color: joined.length > 0 || countDelta > 0 ? COLOR_GREEN : COLOR_SLATE,
  };
}

export type AdminLogFilterCategory = 'all' | 'audit' | 'player' | 'crash';

function formatDiscordUnixTs(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return `<t:${Math.floor(ms / 1000)}:R>`;
}

/**
 * Builds a single live-updating Splash Card for one server inside `#admin-logs` (#239).
 * Shows live status, latest log entry, total event count, and a `📋 View Full Logs` button.
 */
export function buildAdminServerSplashCardPayload(
  inst: ServerInstance,
  templateName: string,
  latestLog: InstanceActivityLogRecord | null,
  totalLogCount: number
): {
  title: string;
  description: string;
  color: number;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
  buttonRows: StatusPanelButtonSpec[][];
} {
  const statusBadge =
    inst.status === 'running'
      ? '🟢 ONLINE'
      : inst.status === 'starting' || inst.status === 'installing'
        ? `🟡 ${inst.status.toUpperCase()}`
        : inst.status === 'error'
          ? '🔴 ERROR'
          : '⚫ OFFLINE';

  const color =
    inst.status === 'running'
      ? COLOR_GREEN
      : inst.status === 'starting' || inst.status === 'installing'
        ? COLOR_AMBER
        : inst.status === 'error'
          ? COLOR_RED
          : COLOR_SLATE;

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    { name: 'Status', value: statusBadge, inline: true },
    { name: 'Game', value: templateName, inline: true },
  ];

  if (inst.status === 'running' && inst.stats?.playerCount !== null && inst.stats?.playerCount !== undefined) {
    fields.push({
      name: 'Players',
      value: `${inst.stats.playerCount}/${inst.stats.maxPlayers ?? '?'}`,
      inline: true,
    });
  } else {
    fields.push({ name: 'Logged Events', value: String(totalLogCount), inline: true });
  }

  const latestText = latestLog
    ? `${latestLog.icon} ${truncateDiscordText(latestLog.summary, 350)}${latestLog.actor ? ` — **${latestLog.actor}**` : ''} (${formatDiscordUnixTs(latestLog.timestamp)})`
    : 'No activity logged yet.';

  fields.push({ name: 'Latest Log', value: latestText, inline: false });

  return {
    title: truncateDiscordText(`${inst.name} — Server Log Feed`, DISCORD_EMBED_TITLE_MAX),
    description: `Live activity summary for **${inst.name}** (${totalLogCount} total logged event${totalLogCount === 1 ? '' : 's'}). Click **View Full Logs** for the complete searchable history.`,
    color,
    fields,
    buttonRows: [
      [
        {
          customId: `sf:admin_logs_view:${inst.id}:all:0`,
          label: '📋 View Full Logs',
          style: 'secondary',
        },
      ],
    ],
  };
}

/**
 * Builds a clean ephemeral paginated Full Logs viewer for a server inside `#admin-logs` (#239).
 */
export function buildAdminFullLogsPayload(
  inst: ServerInstance,
  logs: InstanceActivityLogRecord[],
  options: { category: AdminLogFilterCategory; page: number; totalCount: number; pageSize?: number }
): {
  title: string;
  description: string;
  color: number;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
  buttonRows: StatusPanelButtonSpec[][];
} {
  const pageSize = options.pageSize ?? 8;
  const page = Math.max(0, options.page);
  const start = page * pageSize;
  const end = Math.min(options.totalCount, start + logs.length);
  const hasPrev = page > 0;
  const hasNext = end < options.totalCount;

  const lines =
    logs.length === 0
      ? ['_No logged events in this category yet._']
      : logs.map((entry) => {
          const ts = formatDiscordUnixTs(entry.timestamp);
          const actorSuffix = entry.actor ? ` • **${entry.actor}**` : '';
          return `${ts} ${entry.icon} ${truncateDiscordText(entry.summary, 220)}${actorSuffix}`;
        });

  const catLabelMap: Record<AdminLogFilterCategory, string> = {
    all: 'All Categories',
    audit: 'Server Activity',
    player: 'Player Activity',
    crash: 'Crashes & Flags',
  };

  const filterRow: StatusPanelButtonSpec[] = (['all', 'audit', 'player', 'crash'] as AdminLogFilterCategory[]).map(
    (cat) => ({
      customId: `sf:admin_logs_view:${inst.id}:${cat}:0`,
      label: catLabelMap[cat],
      style: options.category === cat ? 'primary' : 'secondary',
      disabled: options.category === cat,
    })
  );

  const navRow: StatusPanelButtonSpec[] = [
    {
      customId: `sf:admin_logs_view:${inst.id}:${options.category}:${Math.max(0, page - 1)}`,
      label: '◀ Newer',
      style: 'secondary',
      disabled: !hasPrev,
    },
    {
      customId: `sf:admin_logs_view:${inst.id}:${options.category}:${page + 1}`,
      label: 'Older ▶',
      style: 'secondary',
      disabled: !hasNext,
    },
  ];

  const footerNote =
    options.totalCount === 0
      ? `Filter: **${catLabelMap[options.category]}** • 0 entries`
      : `Filter: **${catLabelMap[options.category]}** • Showing **${start + 1}–${end}** of **${options.totalCount}**`;

  return {
    title: truncateDiscordText(`📋 ${inst.name} — Full Activity Logs`, DISCORD_EMBED_TITLE_MAX),
    description: truncateDiscordText(`${footerNote}\n\n${lines.join('\n')}`, DISCORD_EMBED_DESC_MAX),
    color: 0x3b82f6,
    fields: [],
    buttonRows: [filterRow, navRow],
  };
}
