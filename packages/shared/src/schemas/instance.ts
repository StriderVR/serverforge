import { z } from 'zod';
import { RuntimeKindSchema, type RuntimeKind } from './game-template.js';

export const InstanceStatusSchema = z.enum(['stopped', 'installing', 'starting', 'running', 'stopping', 'error']);
export type InstanceStatus = z.infer<typeof InstanceStatusSchema>;

export const ConnectionModeKindSchema = z.enum(['direct', 'invite_code', 'crossplay']);
export type ConnectionModeKind = z.infer<typeof ConnectionModeKindSchema>;

export const ServerLeaseSchema = z.object({
  id: z.string(),
  instanceId: z.string(),
  requestedBy: z.string(),
  requestedById: z.string().nullable(),
  source: z.enum(['discord', 'web']),
  channelId: z.string().nullable(),
  startedAt: z.string(),
  expiresAt: z.string(),
  maxExpiresAt: z.string(),
  idleTimeoutMinutes: z.number().int().min(0),
  emptySince: z.string().nullable(),
  warningSentAt: z.string().nullable(),
  active: z.boolean(),
});
export type ServerLease = z.infer<typeof ServerLeaseSchema>;

export const SatisfactoryTelemetrySchema = z.object({
  sessionName: z.string().nullable().default(null),
  tickRate: z.number().nullable().default(null),
  gamePhase: z.string().nullable().default(null),
  isGamePaused: z.boolean().nullable().default(null),
  techTier: z.number().int().nullable().default(null),
  totalDurationSeconds: z.number().int().nullable().default(null),
  autoLoadSessionName: z.string().nullable().default(null),
});
export type SatisfactoryTelemetry = z.infer<typeof SatisfactoryTelemetrySchema>;

export const InstanceRuntimeStatsSchema = z.object({
  cpuPercent: z.number(),
  memoryMb: z.number(),
  memoryCacheMb: z.number().nonnegative().optional(),
  playerCount: z.number().int().nullable(),
  maxPlayers: z.number().int().nullable(),
  players: z.array(z.string()).default([]),
  uptimeSeconds: z.number().int().nullable(),
  satisfactory: SatisfactoryTelemetrySchema.nullable().optional(),
});
export type InstanceRuntimeStats = z.infer<typeof InstanceRuntimeStatsSchema>;

export interface RamRecommendation {
  currentLimitMb: number;
  recommendedLimitMb: number;
  needsIncrease: boolean;
  canLower?: boolean;
  suggestedLowerLimitMb?: number | null;
  severity: 'ok' | 'advisory' | 'high' | 'critical';
  headline: string;
  reasons: string[];
  signals: {
    currentMemoryMb: number;
    peakMemoryMb: number;
    usagePercent: number;
    modCount: number | null;
    worldSizeMb: number | null;
    activePlayers: number;
    peakPlayers: number;
    overloadWarningsRecent: number;
    oomDetected: boolean;
    hostMaxSafeMb: number;
    javaGcWarning: boolean;
  };
}

export const IncreaseRamInputSchema = z.object({
  memoryLimitMb: z.number().int().min(512).max(131072),
  restartIfRunning: z.boolean().default(true),
});
export type IncreaseRamInput = z.input<typeof IncreaseRamInputSchema>;

export const PendingRamInputSchema = z.object({
  memoryLimitMb: z.number().int().min(512).max(131072),
});
export type PendingRamInput = z.input<typeof PendingRamInputSchema>;

export const BackupPolicySchema = z.object({
  enabled: z.boolean().default(false),
  scheduleMode: z.enum(['interval', 'daily']).default('daily'),
  intervalHours: z.number().int().min(1).max(168).default(6),
  dailyTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:MM (24-hour)')
    .default('03:00'),
  onlyWhenRunning: z.boolean().default(true),
  maxCount: z.number().int().min(1).max(200).default(10),
  maxTotalGb: z.number().min(0).max(500).default(0),
  lastAutoBackupAt: z.string().nullable().default(null),
});
export type BackupPolicy = z.infer<typeof BackupPolicySchema>;

export const MinecraftCrashCategorySchema = z.enum([
  'missing_dependency',
  'client_only_mod',
  'java_version_mismatch',
  'out_of_memory',
  'port_in_use',
  'mod_error',
  'plugin_error',
  'unknown',
]);
export type MinecraftCrashCategory = z.infer<typeof MinecraftCrashCategorySchema>;

export const MinecraftCrashSuspectedModSchema = z.object({
  modId: z.string().optional(),
  modName: z.string().optional(),
  jarFile: z.string().optional(),
  reason: z.string().optional(),
});
export type MinecraftCrashSuspectedMod = z.infer<typeof MinecraftCrashSuspectedModSchema>;

export const MinecraftCrashMissingDependencySchema = z.object({
  modId: z.string(),
  requiredBy: z.string().optional(),
  versionRange: z.string().optional(),
});
export type MinecraftCrashMissingDependency = z.infer<typeof MinecraftCrashMissingDependencySchema>;

export const MinecraftCrashAnalysisSchema = z.object({
  category: MinecraftCrashCategorySchema,
  headline: z.string(),
  summary: z.string(),
  recommendedFix: z.string(),
  suspectedMods: z.array(MinecraftCrashSuspectedModSchema).default([]),
  missingDependencies: z.array(MinecraftCrashMissingDependencySchema).default([]),
  requiredJavaMajor: z.number().int().nullable().optional(),
  crashReportFile: z.string().nullable().optional(),
  evidenceLines: z.array(z.string()).default([]),
});
export type MinecraftCrashAnalysis = z.infer<typeof MinecraftCrashAnalysisSchema>;

export const CrashSummarySchema = z.object({
  crashedAt: z.string(),
  exitCode: z.number().int().nullable(),
  attemptCount: z.number().int().min(0),
  maxAttempts: z.number().int().min(1),
  nextRestartAt: z.string().nullable(),
  halted: z.boolean().default(false),
  reason: z.string(),
  logTail: z.array(z.string()).default([]),
  analysis: MinecraftCrashAnalysisSchema.nullable().optional(),
});
export type CrashSummary = z.infer<typeof CrashSummarySchema>;

export const UpnpModeSchema = z.enum(['inherit', 'enabled', 'disabled']);
export type UpnpMode = z.infer<typeof UpnpModeSchema>;

export const ServerFlagInfoSchema = z.object({
  reason: z.string().min(1).max(500),
  flaggedBy: z.string(),
  flaggedById: z.string(),
  flaggedAt: z.string(),
});
export type ServerFlagInfo = z.infer<typeof ServerFlagInfoSchema>;

export const CpuPrioritySchema = z.enum(['low', 'normal', 'high']);
export type CpuPriority = z.infer<typeof CpuPrioritySchema>;

export const CPU_PRIORITY_SHARES: Record<CpuPriority, number> = {
  low: 512,
  normal: 1024,
  high: 2048,
};

export const CPU_PRIORITY_LABELS: Record<CpuPriority, string> = {
  low: 'Low',
  normal: 'Normal',
  high: 'High',
};

export const DOCKER_CPU_PERIOD_US = 100_000;

export const CpuLimitCoresSchema = z
  .number()
  .finite()
  .min(0.25)
  .max(128)
  .transform((v) => Math.round(v * 100) / 100);

export const UpdateInstanceCpuInputSchema = z
  .object({
    cpuLimitCores: CpuLimitCoresSchema.nullable().optional(),
    cpuPriority: CpuPrioritySchema.optional(),
  })
  .refine((data) => data.cpuLimitCores !== undefined || data.cpuPriority !== undefined, {
    message: 'At least one of cpuLimitCores or cpuPriority must be provided',
  });
export type UpdateInstanceCpuInput = z.input<typeof UpdateInstanceCpuInputSchema>;

export const ServerInstanceSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  gameId: z.string(),
  runtime: RuntimeKindSchema,
  status: InstanceStatusSchema,
  ports: z.record(z.string(), z.number().int()),
  config: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  memoryLimitMb: z.number().int().positive(),
  pendingMemoryMb: z.number().int().min(512).max(131072).nullable().optional(),
  cpuLimitCores: CpuLimitCoresSchema.nullable().optional(),
  cpuPriority: CpuPrioritySchema.optional(),
  autoStart: z.boolean().default(false),
  autoRestartOnCrash: z.boolean().optional().default(true),
  discordEnabled: z.boolean().default(true),
  upnpMode: UpnpModeSchema.optional(),
  containerId: z.string().nullable(),
  externalDir: z.string().nullable().optional().default(null),
  launchScript: z.string().nullable().optional().default(null),
  lastError: z.string().nullable(),
  lastCrash: CrashSummarySchema.nullable().optional().default(null),
  flag: ServerFlagInfoSchema.nullable().optional(),
  backupPolicy: BackupPolicySchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastStartedAt: z.string().nullable(),
  activeLease: ServerLeaseSchema.nullable().optional(),
  stats: InstanceRuntimeStatsSchema.nullable().optional(),
});
export type ServerInstance = z.infer<typeof ServerInstanceSchema>;

export const CreateInstanceInputSchema = z.object({
  name: z.string().min(2).max(60),
  gameId: z.string().min(1),
  runtime: RuntimeKindSchema.optional(),
  memoryLimitMb: z.number().int().min(512).max(131072).optional(),
  cpuLimitCores: CpuLimitCoresSchema.nullable().optional(),
  cpuPriority: CpuPrioritySchema.optional(),
  ports: z.record(z.string(), z.number().int().min(1024).max(65535)).optional(),
  config: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  autoStart: z.boolean().optional().default(false),
  autoRestartOnCrash: z.boolean().optional().default(true),
  discordEnabled: z.boolean().optional().default(true),
  upnpMode: UpnpModeSchema.optional().default('inherit'),
  startImmediately: z.boolean().optional().default(false),
});
export type CreateInstanceInput = z.input<typeof CreateInstanceInputSchema>;

export const UpdateInstanceConfigInputSchema = z.object({
  name: z.string().min(2).max(60).optional(),
  memoryLimitMb: z.number().int().min(512).max(131072).optional(),
  cpuLimitCores: CpuLimitCoresSchema.nullable().optional(),
  cpuPriority: CpuPrioritySchema.optional(),
  ports: z.record(z.string(), z.number().int().min(1024).max(65535)).optional(),
  runtime: RuntimeKindSchema.optional(),
  autoStart: z.boolean().optional(),
  autoRestartOnCrash: z.boolean().optional(),
  discordEnabled: z.boolean().optional(),
  upnpMode: UpnpModeSchema.optional(),
  launchScript: z.string().nullable().optional(),
  config: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  backupPolicy: BackupPolicySchema.partial().optional(),
});
export type UpdateInstanceConfigInput = z.infer<typeof UpdateInstanceConfigInputSchema>;

export const StartInstanceInputSchema = z.object({
  temporary: z.boolean().optional().default(false),
  durationMinutes: z.number().int().min(15).max(1440).optional(),
  idleTimeoutMinutes: z.number().int().min(0).max(1440).optional(),
  requestedBy: z.string().optional(),
  requestedById: z.string().optional(),
  source: z.enum(['web', 'discord']).optional().default('web'),
  channelId: z.string().optional(),
});
export type StartInstanceInput = z.input<typeof StartInstanceInputSchema>;

export const PublicHostModeSchema = z.enum(['auto', 'manual', 'duckdns']);
export type PublicHostMode = z.infer<typeof PublicHostModeSchema>;

export type PublicHostSource = 'duckdns' | 'detected_duckdns' | 'public_ip' | 'manual' | 'env' | 'lan' | 'fallback';

export interface NetworkStatus {
  effectiveHost: string;
  effectiveHostSource: PublicHostSource;
  publicIp: string | null;
  lanIp: string | null;
  detectedDuckDnsDomains: string[];
  duckdnsDomain: string;
  duckdnsConfigured: boolean;
  duckdnsLastUpdateAt: string | null;
  duckdnsLastStatus: string | null;
  lastCheckedAt: string | null;
}

export const DashboardAccessModeSchema = z.enum(['lan_and_tailscale', 'localhost_only', 'custom']);
export type DashboardAccessMode = z.infer<typeof DashboardAccessModeSchema>;

export const DEFAULT_DAILY_REBOOT_TIME = '06:00';
export const DEFAULT_DAILY_REBOOT_WARNING_MINUTES = [15, 5, 1] as const;
export const DEFAULT_DAILY_REBOOT_MAX_GRACE_MINUTES = 60;
export const DEFAULT_DAILY_REBOOT_WARNING_MESSAGE = 'SERVER RESTART IN {minutes} MINUTE(S) at {time}.';
export const DEFAULT_DAILY_REBOOT_DELAYED_MESSAGE =
  'Players are still online - Restart delayed until {time}. Please finish up and log out.';
export const DEFAULT_DAILY_REBOOT_FINAL_MESSAGE = 'RESTARTING IN 1 MINUTE.';
export const DEFAULT_DAILY_REBOOT_NOW_MESSAGE = "RESTARTING NOW. We'll be back in a few minutes!";

export const DiscordRolePermissionFlagsSchema = z.object({
  launch: z.boolean().default(false),
  extend: z.boolean().default(false),
  create: z.boolean().default(false),
  stop: z.boolean().default(false),
  flag: z.boolean().default(false),
  admin: z.boolean().default(false),
});
export type DiscordRolePermissionFlags = z.infer<typeof DiscordRolePermissionFlagsSchema>;
export type DiscordPermissionKey = keyof DiscordRolePermissionFlags;

export const DEFAULT_DISCORD_EVERYONE_PERMISSIONS: DiscordRolePermissionFlags = {
  launch: false,
  extend: false,
  create: false,
  stop: false,
  flag: false,
  admin: false,
};

export const DiscordRolePermissionEntrySchema = z.object({
  roleId: z.string().trim().min(1),
  roleName: z.string().trim().max(100).optional(),
  permissions: DiscordRolePermissionFlagsSchema,
});
export type DiscordRolePermissionEntry = z.infer<typeof DiscordRolePermissionEntrySchema>;

export const SystemSettingsSchema = z.object({
  publicHost: z.string().default('localhost'),
  publicHostMode: PublicHostModeSchema.default('auto'),
  duckdnsDomain: z.string().default(''),
  duckdnsToken: z.string().default(''),
  duckdnsAutoUpdate: z.boolean().default(false),
  maxConcurrentServers: z.number().int().min(1).max(32).default(2),
  hostRamReserveGb: z.number().min(1).max(64).default(4),
  defaultLeaseMinutes: z.number().int().min(15).max(1440).default(180),
  maxLeaseMinutes: z.number().int().min(30).max(2880).default(480),
  defaultIdleTimeoutMinutes: z.number().int().min(0).max(240).default(30),
  warningBeforeStopMinutes: z.number().int().min(1).max(60).default(10),
  discordBotToken: z.string().default(''),
  discordGuildId: z.string().default(''),
  discordAllowedRoleIds: z.array(z.string()).default([]),
  discordAdminRoleIds: z.array(z.string()).default([]),
  discordEveryonePermissions: DiscordRolePermissionFlagsSchema.default({
    ...DEFAULT_DISCORD_EVERYONE_PERMISSIONS,
  }),
  discordRolePermissions: z.array(DiscordRolePermissionEntrySchema).default([]),
  discordNotifyChannelId: z.string().default(''),
  discordAdminChannelId: z.string().default(''),
  discordAdminPanelMessageId: z.string().default(''),
  discordStatusPanelChannelId: z.string().default(''),
  discordStatusPanelMessageId: z.string().default(''),
  discordReadOnlyStatusChannelId: z.string().default(''),
  discordReadOnlyStatusMessageId: z.string().default(''),
  discordPlayerActivityEnabled: z.boolean().default(true),
  discordAdminFeedPlayerActivity: z.boolean().default(true),
  discordAdminFeedServerAudit: z.boolean().default(true),
  discordAdminFeedCrashes: z.boolean().default(true),
  discordAdminFeedSecurityMaintenance: z.boolean().default(true),
  discordAllowUserFirstCreate: z.boolean().default(true),
  discordRequireApprovalForDuplicates: z.boolean().default(true),
  discordUserCreateAllowedGames: z.array(z.string()).default([]),
  discordUserCreateMinFreeDiskGb: z.number().min(0).max(2000).default(10),
  discordUserMinRamGb: z.number().int().min(1).max(64).default(2),
  discordUserMaxRamGb: z.number().int().min(2).max(128).default(32),
  discordApprovalOnlineServerThreshold: z.number().int().min(1).max(20).default(2),
  discordRestrictedInstanceIds: z.array(z.string()).default([]),
  githubRepo: z.string().default('StriderVR/serverforge'),
  autoUpdateOnBoot: z.boolean().default(false),
  dailyRebootEnabled: z.boolean().default(false),
  dailyRebootTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:MM (24-hour)')
    .default(DEFAULT_DAILY_REBOOT_TIME),
  dailyRebootDelayIfPlayersOnline: z.boolean().default(true),
  dailyRebootResumePolicy: z.enum(['resume_running', 'autostart_only']).default('resume_running'),
  dailyRebootWarningMinutes: z
    .array(z.number().int().min(1).max(240))
    .max(10)
    .transform((arr) => Array.from(new Set(arr)).sort((a, b) => b - a))
    .default([...DEFAULT_DAILY_REBOOT_WARNING_MINUTES]),
  dailyRebootMaxGraceMinutes: z.number().int().min(0).max(240).default(DEFAULT_DAILY_REBOOT_MAX_GRACE_MINUTES),
  dailyRebootWarningMessage: z
    .string()
    .trim()
    .max(200)
    .transform((v) => v || DEFAULT_DAILY_REBOOT_WARNING_MESSAGE)
    .default(DEFAULT_DAILY_REBOOT_WARNING_MESSAGE),
  dailyRebootDelayedMessage: z
    .string()
    .trim()
    .max(200)
    .transform((v) => v || DEFAULT_DAILY_REBOOT_DELAYED_MESSAGE)
    .default(DEFAULT_DAILY_REBOOT_DELAYED_MESSAGE),
  dailyRebootFinalMessage: z
    .string()
    .trim()
    .max(200)
    .transform((v) => v || DEFAULT_DAILY_REBOOT_FINAL_MESSAGE)
    .default(DEFAULT_DAILY_REBOOT_FINAL_MESSAGE),
  dailyRebootNowMessage: z
    .string()
    .trim()
    .max(200)
    .transform((v) => v || DEFAULT_DAILY_REBOOT_NOW_MESSAGE)
    .default(DEFAULT_DAILY_REBOOT_NOW_MESSAGE),
  curseforgeApiKey: z.string().default(''),
  lastSeenReleaseVersion: z.string().default(''),
  lastKnownLanIp: z.string().default(''),
  upnpEnabled: z.boolean().default(false),
  dashboardAccessMode: DashboardAccessModeSchema.default('lan_and_tailscale'),
  trustedCidrs: z.array(z.string()).default([]),
  discordSecurityAlertsEnabled: z.boolean().default(true),
  lockHostFsBrowsing: z.boolean().default(false),
  blockExecutableUploads: z.boolean().default(false),
  httpsEnabled: z.boolean().default(false),
  httpsCertMode: z.enum(['self_signed', 'custom']).default('self_signed'),
  httpsCertPath: z.string().default(''),
  httpsKeyPath: z.string().default(''),
  updateChannel: z.enum(['stable', 'experimental']).default('stable'),
  githubIssueToken: z.string().default(''),
  sleepGuardEnabled: z.boolean().default(true),
  openBrowserOnLaunch: z.boolean().default(true),
  windowsToastEnabled: z.boolean().default(false),
  windowsToastOnCrash: z.boolean().default(true),
  windowsToastOnLowDisk: z.boolean().default(true),
  windowsToastOnUpdateReady: z.boolean().default(true),
  windowsToastOnRebootWarning: z.boolean().default(true),
  maxModpackUploadMb: z.number().int().min(100).max(16384).default(2048),
  discordRequestCooldownMinutes: z.number().int().min(0).max(1440).default(5),
  defaultRuntime: RuntimeKindSchema.default('docker'),
  hostCpuReserveCores: z.number().min(0).max(64).default(1),
  defaultCpuLimitCores: CpuLimitCoresSchema.nullable().default(null),
  defaultCpuPriority: CpuPrioritySchema.default('normal'),
  enforceCpuReserveGuardrail: z.boolean().default(false),
});
export type SystemSettings = z.infer<typeof SystemSettingsSchema>;

export interface SleepGuardStatus {
  platform: string;
  supported: boolean;
  enabled: boolean;
  active: boolean;
  runningServerCount: number;
  lastError: string | null;
}

export interface WindowsToastTestResult {
  ok: boolean;
  supported: boolean;
  message: string;
}

export type BugReportCategory =
  'networking' | 'game_template' | 'updater' | 'web_ui' | 'discord' | 'security' | 'other';

export interface BugReportInput {
  title: string;
  category: BugReportCategory;
  description: string;
  stepsToReproduce?: string;
  instanceId?: string | null;
  includeDiagnostics?: boolean;
}

export interface BugReportPreviewResult {
  title: string;
  labels: string[];
  markdown: string;
  githubNewIssueUrl: string;
  truncatedForUrl: boolean;
  hasDirectToken: boolean;
  githubRepo: string;
}

export interface BugReportSubmitResult {
  ok: boolean;
  issueNumber: number;
  issueUrl: string;
  title: string;
}

export interface TlsStatus {
  enabled: boolean;
  active: boolean;
  mode: 'self_signed' | 'custom';
  certPath: string | null;
  keyPath: string | null;
  fingerprint256: string | null;
  validFrom: string | null;
  validTo: string | null;
  sans: string[];
  fallbackReason: string | null;
  restartRequired: boolean;
}

export interface SecurityHealthCheckItem {
  id: string;
  title: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
  recommendation?: string;
}

export interface SecurityHealthReport {
  score: number;
  maxScore: number;
  isElevatedAdmin: boolean;
  platform: string;
  httpsEnabled: boolean;
  recentFailedLogins24h: number;
  checks: SecurityHealthCheckItem[];
}

export interface AuditLogQueryResult {
  items: AuditLogEntry[];
  total: number;
  limit: number;
  offset: number;
}

export const SECRET_MASK_SENTINEL = '••••••••';

export interface SecretVaultStatus {
  encrypted: boolean;
  keyProtection: 'dpapi' | 'keyfile';
  undecryptableFields: string[];
}

export interface SystemSettingsResponse extends SystemSettings {
  hasDiscordBotToken?: boolean;
  discordBotTokenPreview?: string;
  hasDuckdnsToken?: boolean;
  duckdnsTokenPreview?: string;
  hasCurseforgeApiKey?: boolean;
  curseforgeApiKeyPreview?: string;
  hasGithubIssueToken?: boolean;
  githubIssueTokenPreview?: string;
  secretVaultStatus?: SecretVaultStatus;
}

export type SystemSettingsUpdatePayload = Partial<SystemSettings> & {
  clearDiscordBotToken?: boolean;
  clearDuckdnsToken?: boolean;
  clearCurseforgeApiKey?: boolean;
  clearGithubIssueToken?: boolean;
};

export interface AuthSessionSummary {
  id: string;
  ip: string;
  userAgent: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  isCurrent: boolean;
}

export interface TotpStatus {
  enabled: boolean;
  recoveryCodesRemaining: number;
}

export interface TotpEnrollmentPayload {
  secret: string;
  otpAuthUri: string;
  recoveryCodes: string[];
}

export interface DiscordGuildSummary {
  id: string;
  name: string;
  iconUrl: string | null;
  memberCount: number | null;
}

export interface DiscordChannelSummary {
  id: string;
  name: string;
  categoryName: string | null;
  canSend: boolean;
  everyoneCanSend?: boolean;
  missingPermissions?: string[];
}

export interface DiscordRoleSummary {
  id: string;
  name: string;
  colorHex: string;
  position: number;
}

export type DiscordAdminFeedCategory =
  'player_activity' | 'server_audit' | 'crashes' | 'security_maintenance' | 'approvals';

export interface PlayerActivityEvent {
  instanceId: string;
  instanceName: string;
  joined: string[];
  left: string[];
  countDelta: number;
  playerCount: number | null;
  maxPlayers: number | null;
  source: 'log' | 'query';
}

export const DiscordCreateRequestStatusSchema = z.enum(['pending', 'approved', 'denied']);
export type DiscordCreateRequestStatus = z.infer<typeof DiscordCreateRequestStatusSchema>;

export const DiscordCreateRequestReasonSchema = z.enum([
  'duplicate_game',
  'restricted_game',
  'self_service_disabled',
  'non_allowed_role',
  'custom_defaults',
  'online_server_limit',
]);
export type DiscordCreateRequestReason = z.infer<typeof DiscordCreateRequestReasonSchema>;

export const DiscordCreateRequestSchema = z.object({
  id: z.string(),
  requestedBy: z.string(),
  requestedById: z.string(),
  gameId: z.string(),
  gameName: z.string(),
  serverName: z.string(),
  config: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  memoryLimitMb: z.number().int().positive().nullable().default(null),
  reason: DiscordCreateRequestReasonSchema.default('duplicate_game'),
  status: DiscordCreateRequestStatusSchema.default('pending'),
  discordChannelId: z.string().nullable().default(null),
  discordMessageId: z.string().nullable().default(null),
  resolvedBy: z.string().nullable().default(null),
  resolvedAt: z.string().nullable().default(null),
  createdInstanceId: z.string().nullable().default(null),
  denialReason: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DiscordCreateRequest = z.infer<typeof DiscordCreateRequestSchema>;

export interface DiscordDiscoveryStatus {
  connected: boolean;
  connecting: boolean;
  hasToken: boolean;
  tokenSource: 'settings' | 'env' | 'none';
  botTag: string | null;
  botId: string | null;
  applicationId: string | null;
  inviteUrl: string | null;
  adminInviteUrl?: string | null;
  lastError: string | null;
  selectedGuildId: string;
  guilds: DiscordGuildSummary[];
  channels: DiscordChannelSummary[];
  roles: DiscordRoleSummary[];
  statusPanelActive: boolean;
  adminPanelActive?: boolean;
  readOnlyStatusActive?: boolean;
}

export const HostMetricsSchema = z.object({
  hostname: z.string(),
  platform: z.string(),
  osDistro: z.string(),
  cpuLoadPercent: z.number(),
  cpuCores: z.number().int(),
  memoryTotalGb: z.number(),
  memoryUsedGb: z.number(),
  memoryFreeGb: z.number(),
  memoryReservedForOsGb: z.number(),
  diskTotalGb: z.number(),
  diskUsedGb: z.number(),
  diskFreeGb: z.number(),
  uptimeSeconds: z.number(),
  runningServers: z.number().int(),
  maxConcurrentServers: z.number().int(),
  committedRamGb: z.number().optional(),
  usableRamBudgetGb: z.number().optional(),
  smartMaxConcurrentServers: z.number().int().optional(),
  capacityBottleneck: z.enum(['ok', 'ram', 'limit']).optional(),
  dockerCpuCores: z.number().int().nullable().optional(),
  cpuReservedForOsCores: z.number().optional(),
  committedCpuCores: z.number().optional(),
  usableCpuBudgetCores: z.number().optional(),
  cpuOvercommitted: z.boolean().optional(),
  runtimesAvailable: z.object({
    docker: z.boolean(),
    native: z.boolean(),
    mock: z.boolean(),
  }),
  discordConnected: z.boolean(),
  discordBotTag: z.string().nullable(),
});
export type HostMetrics = z.infer<typeof HostMetricsSchema>;

export const BackupRecordSchema = z.object({
  id: z.string(),
  instanceId: z.string(),
  filename: z.string(),
  sizeBytes: z.number().int(),
  createdAt: z.string(),
  note: z.string().nullable(),
});
export type BackupRecord = z.infer<typeof BackupRecordSchema>;

export const AuditLogEntrySchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  actor: z.string(),
  source: z.enum(['web', 'discord', 'system']),
  action: z.string(),
  instanceId: z.string().nullable(),
  details: z.string().nullable(),
});
export type AuditLogEntry = z.infer<typeof AuditLogEntrySchema>;

export interface UpdaterReleaseOption {
  tag: string;
  version: string;
  name: string;
  prerelease: boolean;
  publishedAt: string | null;
  releaseUrl: string | null;
  releaseNotes: string | null;
  hasExeAsset: boolean;
  exeDownloadUrl: string | null;
  exeSizeBytes: number | null;
  isCurrent: boolean;
}

export interface UpdaterStatus {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  channel?: 'stable' | 'experimental';
  targetTag?: string | null;
  isPrerelease?: boolean;
  pendingExeBuild?: boolean;
  pendingVersion?: string | null;
  releaseName: string | null;
  releaseNotes: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  exeDownloadUrl: string | null;
  exeSizeBytes: number | null;
  installMode: 'exe' | 'source';
  githubRepo: string;
  runningServers: Array<{ id: string; name: string; runtime: RuntimeKind }>;
  error: string | null;
}

export interface MaintenanceServerCapability {
  id: string;
  name: string;
  gameName: string;
  inGameWarningsSupported: boolean;
  playerCountSupported: boolean;
}

export interface MaintenanceStatus {
  enabled: boolean;
  dailyRebootTime: string;
  nextRebootAt: string | null;
  plannedWarningTimes: Array<{ minutesBefore: number; at: string }>;
  warningMinutes: number[];
  maxGraceMinutes: number;
  delayIfPlayersOnline: boolean;
  resumePolicy: 'resume_running' | 'autostart_only';
  deferredUntil: string | null;
  graceDeadlineAt: string | null;
  lastRebootTriggeredAt: string | null;
  runningServerCapabilities: MaintenanceServerCapability[];
}

export type WindowsAutostartMethod =
  'logon_task' | 'startup_shortcut' | 'xdg_autostart' | 'legacy_startup_task' | 'none';

export interface WindowsAutostartStatus {
  platform: string;
  supported: boolean;
  enabled: boolean;
  method: WindowsAutostartMethod;
  targetCommand: string | null;
  legacyAtStartupTaskDetected: boolean;
  autoLogonEnabled: boolean | null;
  autoLogonUser: string | null;
  notes: string[];
}

export interface WindowsRebootEvent {
  timestamp: string;
  process: string;
  reason: string;
  message: string;
}

export interface WindowsScheduledRebootTask {
  taskPath: string;
  taskName: string;
  state: string;
  command: string;
  nextRunTime: string | null;
}

export interface WindowsRebootInspection {
  platform: string;
  supported: boolean;
  recentRestarts: WindowsRebootEvent[];
  scheduledRebootTasks: WindowsScheduledRebootTask[];
  notes: string[];
}

export interface CurseForgeModpackSummary {
  id: number;
  name: string;
  slug: string;
  summary: string;
  downloadCount: number;
  logoUrl: string | null;
  websiteUrl: string | null;
  latestGameVersions: string[];
  recommendedJavaTag: 'java25' | 'java21' | 'java17' | 'java8' | 'latest';
}

export interface CurseForgeModpackFile {
  id: number;
  displayName: string;
  fileName: string;
  fileDate: string;
  gameVersions: string[];
  isServerPack: boolean;
  serverPackFileId: number | null;
  downloadUrl: string | null;
  recommendedJavaTag: 'java25' | 'java21' | 'java17' | 'java8' | 'latest';
}

export interface DiscoveredProcess {
  pid: number;
  processName: string;
  detectedGameId: string;
  workingDir: string | null;
  commandLine: string;
}

export interface FolderPickResult {
  supported: boolean;
  cancelled: boolean;
  folderPath: string | null;
  reason?: string;
}

export interface FolderBrowseEntry {
  name: string;
  path: string;
  isServerFolder?: boolean;
  serverHint?: string;
}

export interface FolderBrowseResult {
  currentPath: string;
  parentPath: string | null;
  directories: FolderBrowseEntry[];
  currentFolderHint?: string | null;
  previewFiles?: string[];
}

export interface ImportLaunchCandidate {
  label: string;
  script: string;
  recommended: boolean;
  containsPause?: boolean;
}

export interface DetectedServerSubfolder {
  name: string;
  relativePath: string;
  path: string;
  summary: string;
}

export interface ImportInspectionResult {
  folderPath: string;
  suggestedName: string;
  detectedGameId: string;
  detectedGameName: string;
  modloader: string | null;
  modCount: number;
  worldFolders: string[];
  hasServerProperties: boolean;
  rconCurrentlyEnabled: boolean;
  launchCandidates: ImportLaunchCandidate[];
  detectedPorts: Record<string, number>;
  detectedMemoryMb: number;
  detectedConfig: Record<string, string | number | boolean>;
  warnings: string[];
  autoResolvedFrom?: string | null;
  detectedSubfolders?: DetectedServerSubfolder[];
}

export const ImportServerInputSchema = z.object({
  folderPath: z.string().min(1),
  mode: z.enum(['link', 'copy']).default('link'),
  name: z.string().min(2).max(60),
  gameId: z.string().min(1),
  runtime: RuntimeKindSchema.default('native'),
  launchScript: z.string().nullable().optional(),
  ports: z.record(z.string(), z.number().int().min(1024).max(65535)).optional(),
  memoryLimitMb: z.number().int().min(512).max(131072).optional(),
  cpuLimitCores: CpuLimitCoresSchema.nullable().optional(),
  cpuPriority: CpuPrioritySchema.optional(),
  config: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  enableRcon: z.boolean().optional().default(true),
  autoStart: z.boolean().optional().default(false),
  autoRestartOnCrash: z.boolean().optional().default(true),
  discordEnabled: z.boolean().optional().default(true),
});
export type ImportServerInput = z.input<typeof ImportServerInputSchema>;

export type DiagnosticLevel = 'info' | 'warn' | 'error';
export type DiagnosticSource = 'api' | 'orchestrator' | 'runtime' | 'discord' | 'updater' | 'backup' | 'system';

export interface AppDiagnosticEvent {
  id: string;
  timestamp: string;
  level: DiagnosticLevel;
  source: DiagnosticSource;
  message: string;
  statusCode?: number | null;
  method?: string | null;
  path?: string | null;
  instanceId?: string | null;
  details?: string | null;
}

export interface SystemDiagnosticsReport {
  generatedAt: string;
  markdown: string;
  errorCount: number;
  warnCount: number;
}

export interface InstanceDebugReport {
  generatedAt: string;
  filename: string;
  markdown: string;
}

export interface InstanceFileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  sizeBytes: number;
  updatedAt: string;
  editable: boolean;
}

export interface InstanceQuickFile {
  label: string;
  path: string;
  exists: boolean;
}

export interface InstanceFileListing {
  currentPath: string;
  parentPath: string | null;
  entries: InstanceFileEntry[];
  quickFiles: InstanceQuickFile[];
}

export interface InstanceFileContent {
  path: string;
  name: string;
  content: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface MinecraftPropertiesResponse {
  exists: boolean;
  path: string;
  properties: Record<string, string>;
  rawContent: string;
  managedKeys: string[];
  restartRequired: boolean;
}

export const MinecraftWorldRegenScopeSchema = z.enum(['full', 'nether', 'end']);
export type MinecraftWorldRegenScope = z.infer<typeof MinecraftWorldRegenScopeSchema>;

export const RegenerateMinecraftWorldInputSchema = z.object({
  scope: MinecraftWorldRegenScopeSchema.default('full'),
  seed: z.string().max(256).optional(),
  autoStart: z.boolean().default(true),
});
export type RegenerateMinecraftWorldInput = z.infer<typeof RegenerateMinecraftWorldInputSchema>;

export interface MinecraftWorldDimensionInfo {
  exists: boolean;
  paths: string[];
  sizeBytes: number;
}

export interface MinecraftWorldInfoResponse {
  worldName: string;
  currentSeed: string;
  exists: boolean;
  totalSizeBytes: number;
  dimensions: {
    overworld: MinecraftWorldDimensionInfo;
    nether: MinecraftWorldDimensionInfo;
    end: MinecraftWorldDimensionInfo;
  };
  isRunning: boolean;
}

export interface RegenerateMinecraftWorldResponse {
  ok: boolean;
  scope: MinecraftWorldRegenScope;
  worldName: string;
  removedPaths: string[];
  preservedDatapacks: boolean;
  seedUpdated: boolean;
  seedValue: string;
  stoppedServer: boolean;
  startedServer: boolean;
  message: string;
  worldInfo: MinecraftWorldInfoResponse;
}

export type ModrinthProjectType = 'modpack' | 'mod' | 'plugin' | 'datapack';
export type AddonFolder = 'mods' | 'plugins' | 'datapacks';

export interface ModrinthProjectSummary {
  projectId: string;
  slug: string;
  title: string;
  description: string;
  projectType: ModrinthProjectType;
  iconUrl: string | null;
  downloads: number;
  categories: string[];
  loaders: string[];
  gameVersions: string[];
  websiteUrl: string;
  recommendedJavaTag: 'java25' | 'java21' | 'java17' | 'java8' | 'latest';
}

export interface ModrinthVersionDependency {
  projectId: string | null;
  versionId: string | null;
  dependencyType: 'required' | 'optional' | 'incompatible' | 'embedded';
}

export interface ModrinthVersionSummary {
  id: string;
  projectId: string;
  name: string;
  versionNumber: string;
  datePublished: string;
  gameVersions: string[];
  loaders: string[];
  primaryFile: {
    url: string;
    filename: string;
    size: number;
  } | null;
  dependencies: ModrinthVersionDependency[];
  recommendedJavaTag: 'java25' | 'java21' | 'java17' | 'java8' | 'latest';
}

export interface InstalledAddonEntry {
  filename: string;
  baseName: string;
  folder: AddonFolder;
  enabled: boolean;
  sizeBytes: number;
  updatedAt: string;
  modrinthProjectId?: string | null;
  modrinthVersionId?: string | null;
  modrinthTitle?: string | null;
  modrinthVersionNumber?: string | null;
}

export interface InstalledAddonsResponse {
  defaultFolder: AddonFolder;
  availableFolders: AddonFolder[];
  detectedLoader: string | null;
  detectedMcVersion: string | null;
  worldName?: string;
  datapacksRelDir?: string;
  addons: InstalledAddonEntry[];
}

export interface AddonUpdateCandidate {
  filename: string;
  folder: AddonFolder;
  projectId: string;
  title: string;
  currentVersionId: string;
  currentVersionNumber: string;
  latestVersionId: string;
  latestVersionNumber: string;
  latestVersionName: string;
}

export const MinecraftLoaderKindSchema = z.enum(['VANILLA', 'PAPER', 'FABRIC', 'FORGE', 'NEOFORGE']);
export type MinecraftLoaderKind = z.infer<typeof MinecraftLoaderKindSchema>;

export interface MinecraftLoaderVersionsResponse {
  loader: MinecraftLoaderKind;
  mcVersion: string | null;
  mcVersions: string[];
  loaderVersions: string[];
  recommendedJavaMajor: number;
}

export interface SwitchMinecraftLoaderInput {
  loader: MinecraftLoaderKind;
  mcVersion: string;
  loaderVersion?: string;
  createBackup?: boolean;
}

export interface SwitchMinecraftLoaderResult {
  ok: boolean;
  instance: ServerInstance;
  loader: MinecraftLoaderKind;
  mcVersion: string;
  loaderVersion: string | null;
  requiredJavaMajor: number;
  backupFilename: string | null;
  removedArtifacts: string[];
  summary: string;
}

export interface InstanceUpdateOption {
  id: string;
  label: string;
  date: string;
  gameVersions: string[];
  recommendedJavaTag?: string;
}

export interface InstanceUpdateCheckResult {
  supported: boolean;
  kind:
    | 'steamcmd'
    | 'curseforge'
    | 'modrinth'
    | 'minecraft_loader'
    | 'github_release'
    | 'vintagestory_cdn'
    | 'unsupported';
  message: string;
  updateAvailable: boolean;
  currentVersionId: string | null;
  latestVersionId: string | null;
  latestVersionLabel: string | null;
  availableVersions: InstanceUpdateOption[];
  appId?: number | null;
  branch?: string | null;
}

export interface InstanceUpdateResult {
  ok: boolean;
  kind: 'steamcmd' | 'curseforge' | 'modrinth' | 'minecraft_loader' | 'github_release' | 'vintagestory_cdn';
  summary: string;
  backupCreated: string | null;
  restarted: boolean;
  newVersionId?: string | null;
}

export const FactorioEditionSchema = z.enum(['alpha', 'expansion']);
export type FactorioEdition = z.infer<typeof FactorioEditionSchema>;

export const FactorioReadinessInputSchema = z.object({
  instanceId: z.string().optional(),
  sourceOverride: z.string().optional(),
  username: z.string().optional(),
  token: z.string().optional(),
  edition: FactorioEditionSchema.optional(),
});
export type FactorioReadinessInput = z.input<typeof FactorioReadinessInputSchema>;

export interface FactorioSourceValidation {
  valid: boolean;
  kind?: 'directory' | 'executable' | 'archive' | 'url';
  resolvedPath?: string;
  message: string;
}

export type FactorioWslState = 'ready' | 'engine_ready_no_distro' | 'needs_enable' | 'needs_reboot' | 'unsupported';

export interface FactorioReadinessResult {
  platform: string;
  ready: boolean;
  source: 'instance' | 'local' | 'override' | 'credentials' | 'wsl' | 'linux_headless' | 'none';
  detectedPath?: string;
  detectedOrigin?: 'instance' | 'steam' | 'registry' | 'gog' | 'standalone' | 'override';
  wslAvailable: boolean;
  wslState?: FactorioWslState;
  wslDistro?: string | null;
  canAutoEnableSilently?: boolean;
  dockerAvailable: boolean;
  sourceValidation?: FactorioSourceValidation;
  summary: string;
}

export interface FactorioRuntimeInstallResult {
  ok: boolean;
  needsReboot: boolean;
  method: 'already_ready' | 'direct' | 'uac' | 'manual';
  wslState: FactorioWslState;
  message: string;
  details?: string;
}

export const FactorioMapGenPresetIdSchema = z.enum([
  'default',
  'rich-resources',
  'marathon',
  'death-world',
  'death-world-marathon',
  'rail-world',
  'ribbon-world',
  'lakes',
  'island',
]);
export type FactorioMapGenPresetId = z.infer<typeof FactorioMapGenPresetIdSchema>;

export interface FactorioMapGenPresetInfo {
  id: FactorioMapGenPresetId;
  name: string;
  description: string;
}

export const FactorioServerSettingsDataSchema = z.object({
  name: z.string().max(120).default('ServerForge Factorio'),
  description: z.string().max(500).default('Hosted on demand via ServerForge'),
  tags: z.array(z.string().max(64)).max(20).default(['serverforge']),
  max_players: z.number().int().min(0).max(65535).default(10),
  visibility: z
    .object({
      public: z.boolean().default(false),
      lan: z.boolean().default(true),
    })
    .default({ public: false, lan: true }),
  game_password: z.string().max(128).default(''),
  require_user_verification: z.boolean().default(true),
  max_upload_in_kilobytes_per_second: z.number().int().min(0).max(1_000_000).default(0),
  auto_pause: z.boolean().default(true),
  only_admins_can_pause_the_game: z.boolean().default(true),
  autosave_interval: z.number().int().min(0).max(1440).default(10),
  autosave_slots: z.number().int().min(1).max(50).default(5),
  autosave_only_on_server: z.boolean().default(true),
  non_blocking_saving: z.boolean().default(false),
  afk_autokick_interval: z.number().int().min(0).max(1440).default(0),
  admins: z.array(z.string().trim().min(1).max(64)).max(100).default([]),
});
export type FactorioServerSettingsData = z.infer<typeof FactorioServerSettingsDataSchema>;

export const FactorioServerSettingsUpdateSchema = z.object({
  settings: FactorioServerSettingsDataSchema.partial().optional(),
  rawContent: z.string().optional(),
  restartAfterSave: z.boolean().optional().default(false),
});
export type FactorioServerSettingsUpdateInput = z.input<typeof FactorioServerSettingsUpdateSchema>;

export interface FactorioServerSettingsResponse {
  exists: boolean;
  filePath: string;
  settings: FactorioServerSettingsData;
  extraFields: Record<string, unknown>;
  rawContent: string;
  mapGenPresets: FactorioMapGenPresetInfo[];
  restarted?: boolean;
}

export interface FactorioSaveEntry {
  filename: string;
  sizeBytes: number;
  modifiedAt: string;
  isActive: boolean;
  isPinned: boolean;
}

export interface FactorioSavesResponse {
  savesDir: string;
  activeSave: string | null;
  pinnedSave: string | null;
  saves: FactorioSaveEntry[];
  mapGenPresets: FactorioMapGenPresetInfo[];
}

export const FactorioCreateMapInputSchema = z.object({
  saveName: z.string().trim().min(1).max(80),
  preset: FactorioMapGenPresetIdSchema.optional().default('default'),
  seed: z.number().int().min(0).max(4294967295).nullable().optional(),
  setAsActive: z.boolean().optional().default(true),
});
export type FactorioCreateMapInput = z.input<typeof FactorioCreateMapInputSchema>;

export interface FactorioModEntry {
  name: string;
  enabled: boolean;
  builtin: boolean;
  installed: boolean;
  filename: string | null;
  version: string | null;
  sizeBytes: number | null;
}

export interface FactorioModsResponse {
  modsDir: string;
  hasPortalCredentials: boolean;
  hasSpaceAgeData: boolean;
  mods: FactorioModEntry[];
}

export interface FactorioPortalModRelease {
  version: string;
  factorioVersion: string;
  fileName: string;
  downloadUrl: string;
  releasedAt: string | null;
  sha1?: string;
}

export interface FactorioPortalModSummary {
  name: string;
  title: string;
  owner: string;
  summary: string;
  downloadsCount: number;
  category: string;
  thumbnail: string | null;
  latestRelease: FactorioPortalModRelease | null;
}

export interface FactorioPortalSearchResponse {
  query: string;
  page: number;
  pageCount: number;
  results: FactorioPortalModSummary[];
}

export const FactorioModToggleInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean(),
});
export type FactorioModToggleInput = z.input<typeof FactorioModToggleInputSchema>;

export const FactorioModInstallInputSchema = z.object({
  modName: z.string().trim().min(1).max(120),
  version: z.string().trim().max(40).optional(),
  username: z.string().trim().max(120).optional(),
  token: z.string().trim().max(256).optional(),
  saveCredentials: z.boolean().optional().default(true),
});
export type FactorioModInstallInput = z.input<typeof FactorioModInstallInputSchema>;

// --- Satisfactory Deep Integration Schemas (M18: #114, #115, #116, #117) ---

export const SatisfactoryBranchSchema = z.enum(['public', 'experimental']);
export type SatisfactoryBranch = z.infer<typeof SatisfactoryBranchSchema>;

export const SatisfactoryPairInputSchema = z
  .object({
    mode: z.enum(['password', 'token']).default('password'),
    password: z.string().max(256).optional(),
    token: z.string().max(2048).optional(),
    trustNewCertificate: z.boolean().optional().default(true),
  })
  .refine(
    (v) => (v.mode === 'password' && Boolean(v.password?.trim())) || (v.mode === 'token' && Boolean(v.token?.trim())),
    { message: 'Provide either the server Admin Password or an API Token.' }
  );
export type SatisfactoryPairInput = z.input<typeof SatisfactoryPairInputSchema>;

export interface SatisfactoryServerState {
  activeSessionName: string;
  numConnectedPlayers: number;
  playerLimit: number;
  techTier: number;
  activeSchematic: string;
  gamePhase: string;
  isGameRunning: boolean;
  totalGameDuration: number;
  isGamePaused: boolean;
  averageTickRate: number;
  autoLoadSessionName: string;
}

export interface SatisfactoryApiStatusResponse {
  paired: boolean;
  tokenPreview: string;
  certFingerprint: string | null;
  branch: SatisfactoryBranch;
  apiPort: number;
  serverRunning: boolean;
  reachable: boolean;
  certMismatch?: {
    expected: string;
    received: string;
  } | null;
  liveState: SatisfactoryServerState | null;
  error?: string | null;
}

export const SatisfactoryServerOptionsSchema = z.object({
  autoPause: z.boolean().default(true),
  autosaveOnDisconnect: z.boolean().default(true),
  autosaveIntervalSeconds: z.number().int().min(0).max(86400).default(300),
  autosaveCount: z.number().int().min(1).max(20).default(5),
  networkQuality: z.number().int().min(0).max(3).default(3),
  disableSeasonalEvents: z.boolean().default(false),
  sendGameplayData: z.boolean().default(true),
  maxPlayers: z.number().int().min(1).max(32).default(8),
  serverName: z.string().max(120).default('ServerForge Satisfactory'),
  joinPassword: z.string().max(128).optional(),
  clearJoinPassword: z.boolean().optional().default(false),
});
export type SatisfactoryServerOptions = z.infer<typeof SatisfactoryServerOptionsSchema>;

export const SatisfactoryAdvancedGameSettingsSchema = z.object({
  noPower: z.boolean().default(false),
  noCost: z.boolean().default(false),
  noUnlockCost: z.boolean().default(false),
  flightMode: z.boolean().default(false),
  godMode: z.boolean().default(false),
  disableArachnidCreatures: z.boolean().default(false),
  keepInventoryMode: z.enum(['KeepNothing', 'KeepEquipment', 'KeepEverything']).default('KeepEquipment'),
  giveAllTiers: z.boolean().default(false),
  unlockAllResearchSchematics: z.boolean().default(false),
  unlockInstantAltRecipes: z.boolean().default(false),
  unlockAllResourceSinkSchematics: z.boolean().default(false),
  setGamePhase: z.number().int().min(0).max(6).default(0),
});
export type SatisfactoryAdvancedGameSettings = z.infer<typeof SatisfactoryAdvancedGameSettingsSchema>;

export const SatisfactorySettingsUpdateInputSchema = z.object({
  serverOptions: SatisfactoryServerOptionsSchema.partial().optional(),
  advancedGameSettings: SatisfactoryAdvancedGameSettingsSchema.partial().optional(),
  enableAdvancedGameSettings: z.boolean().optional(),
  restartAfterSave: z.boolean().optional().default(false),
});
export type SatisfactorySettingsUpdateInput = z.input<typeof SatisfactorySettingsUpdateInputSchema>;

export interface SatisfactorySettingsResponse {
  source: 'api' | 'ini' | 'hybrid';
  paired: boolean;
  serverRunning: boolean;
  serverOptions: SatisfactoryServerOptions;
  advancedGameSettings: SatisfactoryAdvancedGameSettings;
  agsCreativeEnabled: boolean;
  hasJoinPassword: boolean;
  iniPaths: {
    gameUserSettings: string;
    engine: string;
    game: string;
  };
  apiWarning?: string | null;
  restarted?: boolean;
}

export interface SatisfactorySaveEntry {
  saveName: string;
  filename: string;
  sessionName: string;
  sizeBytes: number;
  modifiedAt: string;
  playDurationSeconds: number | null;
  isActive: boolean;
  source: 'api' | 'disk' | 'both';
}

export interface SatisfactorySavesResponse {
  savesDir: string;
  source: 'api' | 'disk' | 'hybrid';
  paired: boolean;
  serverRunning: boolean;
  activeSessionName: string | null;
  saves: SatisfactorySaveEntry[];
  apiWarning?: string | null;
}

export const SatisfactoryCreateSaveInputSchema = z.object({
  saveName: z.string().trim().min(1).max(80),
});
export type SatisfactoryCreateSaveInput = z.input<typeof SatisfactoryCreateSaveInputSchema>;

export const SatisfactoryLoadSaveInputSchema = z.object({
  enableAdvancedGameSettings: z.boolean().optional().default(false),
});
export type SatisfactoryLoadSaveInput = z.input<typeof SatisfactoryLoadSaveInputSchema>;

export const SatisfactoryBranchSwitchInputSchema = z.object({
  branch: SatisfactoryBranchSchema,
  confirmDowngrade: z.boolean().optional().default(false),
  restartIfRunning: z.boolean().optional().default(true),
});
export type SatisfactoryBranchSwitchInput = z.input<typeof SatisfactoryBranchSwitchInputSchema>;

export interface SatisfactoryBranchSwitchResult {
  ok: boolean;
  previousBranch: SatisfactoryBranch;
  branch: SatisfactoryBranch;
  backupCreated: string;
  restarted: boolean;
  summary: string;
}

// --- Palworld Deep Integration Schemas (M19: #118, #119, #120) ---

export const PalworldDeathPenaltySchema = z.enum(['None', 'Item', 'ItemAndEquipment', 'All']);
export type PalworldDeathPenalty = z.infer<typeof PalworldDeathPenaltySchema>;

export const PalworldPresetIdSchema = z.enum(['casual', 'normal', 'hard']);
export type PalworldPresetId = z.infer<typeof PalworldPresetIdSchema>;

export interface PalworldPresetInfo {
  id: PalworldPresetId;
  name: string;
  description: string;
}

export const PalworldSettingsDataSchema = z.object({
  // Rates
  ExpRate: z.number().min(0.1).max(20).default(1.0),
  PalCaptureRate: z.number().min(0.1).max(10).default(1.0),
  PalSpawnNumRate: z.number().min(0.5).max(5).default(1.0),
  CollectionDropRate: z.number().min(0.5).max(10).default(1.0),
  CollectionObjectHpRate: z.number().min(0.5).max(5).default(1.0),
  EnemyDropItemRate: z.number().min(0.5).max(10).default(1.0),
  WorkSpeedRate: z.number().min(0.1).max(10).default(1.0),
  // World & Survival
  DayTimeSpeedRate: z.number().min(0.1).max(5).default(1.0),
  NightTimeSpeedRate: z.number().min(0.1).max(5).default(1.0),
  PlayerStaminaDecreaceRate: z.number().min(0.1).max(5).default(1.0),
  PlayerStomachDecreaceRate: z.number().min(0.1).max(5).default(1.0),
  PalStaminaDecreaceRate: z.number().min(0.1).max(5).default(1.0),
  PalStomachDecreaceRate: z.number().min(0.1).max(5).default(1.0),
  DeathPenalty: PalworldDeathPenaltySchema.default('All'),
  // Bases & Breeding
  BaseCampMaxNum: z.number().int().min(1).max(1024).default(128),
  BaseCampMaxNumInGuild: z.number().int().min(1).max(10).default(4),
  BaseCampWorkerMaxNum: z.number().int().min(1).max(50).default(15),
  PalEggDefaultHatchingTime: z.number().min(0).max(240).default(72.0),
  BuildObjectDeteriorationDamageRate: z.number().min(0).max(10).default(1.0),
  DropItemMaxNum: z.number().int().min(100).max(10000).default(3000),
  // Raids & PvP
  bEnableInvaderEnemy: z.boolean().default(true),
  bIsPvP: z.boolean().default(false),
  bEnablePlayerToPlayerDamage: z.boolean().default(false),
  bEnableFriendlyFire: z.boolean().default(false),
  bEnableFastTravel: z.boolean().default(true),
  bExistPlayerAfterLogout: z.boolean().default(false),
  GuildPlayerMaxNum: z.number().int().min(1).max(100).default(20),
});
export type PalworldSettingsData = z.infer<typeof PalworldSettingsDataSchema>;

export const PalworldSettingsUpdateInputSchema = z.object({
  settings: PalworldSettingsDataSchema.partial().optional(),
  preset: PalworldPresetIdSchema.optional(),
  rawContent: z.string().optional(),
  restartAfterSave: z.boolean().optional().default(false),
});
export type PalworldSettingsUpdateInput = z.input<typeof PalworldSettingsUpdateInputSchema>;

export interface PalworldSettingsResponse {
  exists: boolean;
  filePath: string;
  settings: PalworldSettingsData;
  preservedKeyCount: number;
  rawContent: string;
  presets: PalworldPresetInfo[];
  restarted?: boolean;
}

export interface PalworldLivePlayer {
  name: string;
  accountName: string;
  playerId: string;
  userId: string;
  ip: string;
  ping: number;
  level: number;
  buildingCount: number;
  locationX?: number;
  locationY?: number;
}

export interface PalworldServerInfo {
  version: string;
  servername: string;
  description: string;
  worldguid?: string;
}

export interface PalworldLiveStatusResponse {
  online: boolean;
  restPort: number;
  serverInfo: PalworldServerInfo | null;
  players: PalworldLivePlayer[];
  error?: string | null;
}

export const PalworldAnnounceInputSchema = z.object({
  message: z.string().trim().min(1).max(300),
});
export type PalworldAnnounceInput = z.input<typeof PalworldAnnounceInputSchema>;

export const PalworldModeratePlayerInputSchema = z.object({
  userId: z.string().trim().min(1).max(120),
  message: z.string().trim().max(240).optional(),
});
export type PalworldModeratePlayerInput = z.input<typeof PalworldModeratePlayerInputSchema>;

export const PalworldShutdownInputSchema = z.object({
  waittimeSeconds: z.number().int().min(1).max(300).default(30),
  message: z.string().trim().max(240).optional(),
});
export type PalworldShutdownInput = z.input<typeof PalworldShutdownInputSchema>;

export interface PalworldLocalSaveCandidate {
  saveHash: string;
  steamUserId: string;
  fullPath: string;
  modifiedAt: string;
  sizeBytes: number;
  playerFileCount: number;
  hasLevelMeta: boolean;
}

export interface PalworldLocalSavesResponse {
  scannedRoot: string;
  currentDedicatedServerName: string | null;
  existingDedicatedSavePresent: boolean;
  hostLockdownActive: boolean;
  candidates: PalworldLocalSaveCandidate[];
}

export const PalworldImportSaveInputSchema = z.object({
  sourcePath: z.string().trim().min(1).max(500),
  dedicatedServerName: z.string().trim().min(1).max(100).optional(),
});
export type PalworldImportSaveInput = z.input<typeof PalworldImportSaveInputSchema>;

export interface PalworldImportSaveResult {
  ok: boolean;
  dedicatedServerName: string;
  targetSaveDir: string;
  gameUserSettingsPath: string;
  backupDir: string | null;
  copiedFiles: number;
  playerFileCount: number;
  guidMigrationNote: string;
}

// --- ARK: Survival Ascended Deep Integration Schemas (M21: #124, #125, #126) ---

export const ArkPresetIdSchema = z.enum(['official_1x', 'friend_group_3x', 'fast_weekend_5x']);
export type ArkPresetId = z.infer<typeof ArkPresetIdSchema>;

export interface ArkPresetInfo {
  id: ArkPresetId;
  name: string;
  description: string;
}

export const ARK_OFFICIAL_MAPS = [
  'TheIsland_WP',
  'ScorchedEarth_WP',
  'TheCenter_WP',
  'Aberration_WP',
  'Extinction_WP',
  'Ragnarok_WP',
  'Astraeos_WP',
] as const;

export const ArkSettingsDataSchema = z.object({
  // GameUserSettings.ini [ServerSettings]
  HarvestAmountMultiplier: z.number().min(0.1).max(100).default(1.0),
  TamingSpeedMultiplier: z.number().min(0.1).max(100).default(1.0),
  XPMultiplier: z.number().min(0.1).max(100).default(1.0),
  DifficultyOffset: z.number().min(0.1).max(10).default(1.0),
  OverrideOfficialDifficulty: z.number().min(1).max(20).default(5.0),
  ServerPVE: z.boolean().default(false),
  AllowFlyerCarryPvE: z.boolean().default(true),
  AllowCaveBuildingPvE: z.boolean().default(false),
  AllowCaveBuildingPvP: z.boolean().default(true),
  AllowThirdPersonPlayer: z.boolean().default(true),
  ShowMapPlayerLocation: z.boolean().default(true),
  DayCycleSpeedScale: z.number().min(0.1).max(10).default(1.0),
  NightTimeSpeedScale: z.number().min(0.1).max(10).default(1.0),
  PlayerCharacterFoodDrainMultiplier: z.number().min(0.1).max(10).default(1.0),
  PlayerCharacterWaterDrainMultiplier: z.number().min(0.1).max(10).default(1.0),
  // Game.ini [/Script/ShooterGame.ShooterGameMode]
  EggHatchSpeedMultiplier: z.number().min(0.1).max(100).default(1.0),
  BabyMatureSpeedMultiplier: z.number().min(0.1).max(100).default(1.0),
  BabyCuddleIntervalMultiplier: z.number().min(0.05).max(10).default(1.0),
  BabyImprintingStatScaleMultiplier: z.number().min(0.1).max(10).default(1.0),
  MatingIntervalMultiplier: z.number().min(0.01).max(10).default(1.0),
  SupplyCrateLootQualityMultiplier: z.number().min(0.1).max(20).default(1.0),
});
export type ArkSettingsData = z.infer<typeof ArkSettingsDataSchema>;

export const ArkSettingsUpdateInputSchema = z.object({
  settings: ArkSettingsDataSchema.partial().optional(),
  preset: ArkPresetIdSchema.optional(),
  map: z.string().trim().min(1).max(120).optional(),
  clusterId: z.string().trim().max(64).optional(),
  restartAfterSave: z.boolean().optional().default(false),
});
export type ArkSettingsUpdateInput = z.input<typeof ArkSettingsUpdateInputSchema>;

export interface ArkClusterSummary {
  clusterId: string;
  clusterDir: string;
  instances: Array<{
    id: string;
    name: string;
    map: string;
    status: InstanceStatus;
  }>;
}

export interface ArkSettingsResponse {
  gameUserSettingsPath: string;
  gameIniPath: string;
  gameUserSettingsExists: boolean;
  gameIniExists: boolean;
  settings: ArkSettingsData;
  preservedCustomSections: string[];
  map: string;
  officialMaps: string[];
  clusterId: string;
  clusterDir: string | null;
  launchArgsPreview: string[];
  presets: ArkPresetInfo[];
  restarted?: boolean;
}

export interface ArkCurseForgeModSummary {
  id: number;
  name: string;
  slug: string;
  summary: string;
  downloadCount: number;
  logoUrl: string | null;
  websiteUrl: string;
  authors: string[];
}

export interface ArkModEntry {
  id: string;
  name: string | null;
  summary: string | null;
  logoUrl: string | null;
  websiteUrl: string | null;
  downloadCount: number | null;
}

export interface ArkModsResponse {
  mods: ArkModEntry[];
  modIds: string[];
  autoManagedMods: boolean;
  hasCurseForgeApiKey: boolean;
  launchArgsPreview: string;
}

export const ArkModsUpdateInputSchema = z.object({
  modIds: z.array(z.string().trim().regex(/^\d+$/, 'Mod ID must be numeric')).max(100),
  autoManagedMods: z.boolean().optional(),
  restartAfterSave: z.boolean().optional().default(false),
});
export type ArkModsUpdateInput = z.input<typeof ArkModsUpdateInputSchema>;

export interface PendingUpdateCountdown {
  id: string;
  kind: 'app_update' | 'instance_update';
  instanceId: string | null;
  instanceName: string | null;
  targetVersion: string | null;
  startedAt: string;
  executeAt: string;
  warningMinutes: number[];
  firedWarningMinutes: number[];
  actor: string;
  resumeRunningServers: boolean;
}

export type CustomModpackLayout = 'server_pack' | 'content_bundle' | 'flat_jars' | 'unknown';

export type CustomModpackApplyMode = 'replace' | 'merge';

export interface StagedModpackUploadResult {
  uploadId: string;
  stagedSource: string;
  filename: string;
  sizeBytes: number;
  layout: CustomModpackLayout;
  modCount: number;
  hasConfig: boolean;
  hasKubejs: boolean;
  hasDatapacks: boolean;
  hasRunScript: boolean;
  hasInstallerJar: boolean;
  detectedLoaderHint: MinecraftLoaderKind | null;
  detectedMcVersionHint: string | null;
  topLevelEntries: string[];
}

export interface CustomModpackInstalledInfo {
  filename: string;
  layout: CustomModpackLayout;
  modCount: number;
  mode: CustomModpackApplyMode;
  appliedAt: string;
  source?: string | null;
}

export interface CustomModpackApplyResult {
  applied: boolean;
  layout: CustomModpackLayout;
  mode: CustomModpackApplyMode;
  replacedCount: number;
  preservedEntries: string[];
  modCount: number;
  filename: string;
  appliedAt: string;
}

export type WsServerEvent =
  | { type: 'console:line'; instanceId: string; line: string; timestamp: string }
  | { type: 'instance:update'; instance: ServerInstance }
  | { type: 'instance:deleted'; instanceId: string }
  | { type: 'instance:crash'; instanceId: string; instanceName: string; crash: CrashSummary }
  | { type: 'host:metrics'; metrics: HostMetrics }
  | {
      type: 'lease:warning';
      lease: ServerLease;
      instanceName: string;
      reason: 'ttl' | 'idle';
      minutesRemaining: number;
    }
  | {
      type: 'updater:progress';
      stage: 'downloading' | 'stopping_servers' | 'installing' | 'restarting' | 'error';
      percent: number;
      message: string;
    }
  | { type: 'maintenance:notice'; kind: 'warning' | 'deferred' | 'rebooting' | 'online'; message: string }
  | { type: 'update:countdowns'; countdowns: PendingUpdateCountdown[] };

export type DockerSetupState =
  'ready' | 'installed_stopped' | 'needs_wsl' | 'needs_install' | 'needs_reboot' | 'disabled_by_config' | 'unsupported';

export interface DockerReadinessStatus {
  platform: string;
  runtimeMode: string;
  state: DockerSetupState;
  ready: boolean;
  installed: boolean;
  daemonRunning: boolean;
  dockerVersion: string | null;
  wslState?: 'ready' | 'engine_ready_no_distro' | 'needs_enable' | 'needs_reboot' | 'unsupported';
  wslMirroredConflict?: boolean;
  desktopExePath?: string | null;
  canAutoInstall: boolean;
  canAutoStart: boolean;
  isAdmin: boolean;
  summary: string;
  manualCommand?: string;
  manualDownloadUrl?: string;
}

export interface DockerSetupActionResult {
  ok: boolean;
  state: DockerSetupState;
  needsReboot: boolean;
  method: 'already_ready' | 'auto_start' | 'direct' | 'uac' | 'manual';
  message: string;
  details?: string;
  status?: DockerReadinessStatus;
}

export interface CpuUsageMetrics {
  usedCores: number | null;
  capCores: number | null;
  barPercent: number;
  headline: string;
  subtitle: string;
  tone: 'good' | 'warn' | 'danger';
  throttled: boolean;
}

export function formatCpuCoresValue(cores: number): string {
  const rounded = Math.round(cores * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0$/, '');
}

export function formatCpuLimitSummary(cpuLimitCores: number | null | undefined, cpuPriority?: CpuPriority): string {
  const capLabel =
    typeof cpuLimitCores === 'number' && Number.isFinite(cpuLimitCores) && cpuLimitCores > 0
      ? `${formatCpuCoresValue(cpuLimitCores)} ${cpuLimitCores === 1 ? 'core' : 'cores'}`
      : 'Unlimited';
  if (cpuPriority && cpuPriority !== 'normal') {
    return `${capLabel} (${CPU_PRIORITY_LABELS[cpuPriority]})`;
  }
  return capLabel;
}

export function computeCpuUsageMetrics(params: {
  cpuPercent: number;
  cpuLimitCores?: number | null;
  effectiveHostCores: number;
  runtime: RuntimeKind;
}): CpuUsageMetrics {
  const safeCpuPercent = Number.isFinite(params.cpuPercent) ? Math.max(0, params.cpuPercent) : 0;

  if (params.runtime === 'docker') {
    const usedCores = Math.max(0, Number((safeCpuPercent / 100).toFixed(2)));
    const cap =
      typeof params.cpuLimitCores === 'number' && Number.isFinite(params.cpuLimitCores) && params.cpuLimitCores > 0
        ? params.cpuLimitCores
        : null;

    if (cap !== null) {
      const barPercent = Math.min(100, Math.round((usedCores / cap) * 100));
      const throttled = barPercent >= 95;
      const tone: CpuUsageMetrics['tone'] = barPercent >= 90 ? 'danger' : barPercent >= 75 ? 'warn' : 'good';
      return {
        usedCores,
        capCores: cap,
        barPercent,
        headline: `${formatCpuCoresValue(usedCores)} / ${formatCpuCoresValue(cap)} ${cap === 1 ? 'core' : 'cores'}`,
        subtitle: `${barPercent}% of cap${throttled ? ' • Near/at cap' : ''}`,
        tone,
        throttled,
      };
    }

    const safeHost = Math.max(1, Math.floor(params.effectiveHostCores) || 1);
    const barPercent = Math.min(100, Math.round((usedCores / safeHost) * 100));
    const tone: CpuUsageMetrics['tone'] = barPercent >= 90 ? 'danger' : barPercent >= 75 ? 'warn' : 'good';
    return {
      usedCores,
      capCores: null,
      barPercent,
      headline: `${formatCpuCoresValue(usedCores)} ${usedCores === 1 ? 'core' : 'cores'}`,
      subtitle: `${barPercent}% of ${safeHost} cores • Unlimited`,
      tone,
      throttled: false,
    };
  }

  const barPercent = Math.min(100, Math.round(safeCpuPercent));
  const tone: CpuUsageMetrics['tone'] = barPercent >= 90 ? 'danger' : barPercent >= 75 ? 'warn' : 'good';
  return {
    usedCores: null,
    capCores: null,
    barPercent,
    headline: `${safeCpuPercent.toFixed(1)}%`,
    subtitle: 'Live process-tree usage (Native)',
    tone,
    throttled: false,
  };
}

const MINECRAFT_GAME_IDS = new Set(['minecraft', 'minecraft-curseforge', 'minecraft-modrinth', 'minecraft-custom']);

const MODDED_MINECRAFT_IDS = new Set(['minecraft-curseforge', 'minecraft-custom']);

export function isMinecraftGameId(gameId: string): boolean {
  return MINECRAFT_GAME_IDS.has(gameId) || gameId.startsWith('minecraft-');
}

export interface DockerMinecraftHeapConfig {
  initHeapMb: number;
  maxHeapMb: number;
  overheadMb: number;
}

/**
 * Computes `INIT_MEMORY` (`-Xms`) and `MAX_MEMORY` (`-Xmx`) for `itzg/minecraft-server`
 * inside a Docker container whose cgroup limit is `memoryLimitMb`.
 *
 * - Reserves ~12% (512 MB–2048 MB, rounded to 256 MB steps) inside the container cap
 *   for JVM off-heap memory (Metaspace, JIT code cache, Netty buffers, thread stacks)
 *   and container OS overhead so the Linux OOM killer does not terminate the server.
 * - Starts `-Xms` small (1024 MB for vanilla/Modrinth, 2048 MB for CurseForge/Custom,
 *   matching the native runtime) instead of pinning `-Xms == -Xmx` so `-XX:+AlwaysPreTouch`
 *   does not lock 100% of host RAM at boot and Java 17/21/25 G1GC can shrink heap when idle.
 */
export function computeDockerMinecraftHeapMb(memoryLimitMb: number, gameId: string): DockerMinecraftHeapConfig {
  const safeLimitMb = Math.max(512, Math.round(memoryLimitMb));
  const rawOverheadMb = Math.round((safeLimitMb * 0.12) / 256) * 256;
  const targetOverheadMb = Math.min(2048, Math.max(512, rawOverheadMb));
  const minHeapFloorMb = Math.min(1024, safeLimitMb);
  const maxHeapMb = Math.max(minHeapFloorMb, safeLimitMb - targetOverheadMb);
  const overheadMb = Math.max(0, safeLimitMb - maxHeapMb);
  const defaultInitMb = MODDED_MINECRAFT_IDS.has(gameId) ? 2048 : 1024;
  const initHeapMb = Math.min(defaultInitMb, maxHeapMb);
  return { initHeapMb, maxHeapMb, overheadMb };
}
