import type {
  AddonUpdateCandidate,
  AppDiagnosticEvent,
  ArkClusterSummary,
  ArkCurseForgeModSummary,
  ArkModsResponse,
  ArkModsUpdateInput,
  ArkSettingsResponse,
  ArkSettingsUpdateInput,
  AuditLogEntry,
  AuditLogQueryResult,
  AuthSessionSummary,
  BackupPolicy,
  BackupRecord,
  BugReportInput,
  BugReportPreviewResult,
  BugReportSubmitResult,
  ConnectionModeKind,
  ConsolidatedPortMapEntry,
  CreateInstanceInput,
  CurseForgeModpackFile,
  CurseForgeModpackSummary,
  CustomModpackApplyMode,
  CustomModpackApplyResult,
  CustomModpackInstalledInfo,
  DiagnosticLevel,
  DiscordCreateRequest,
  DiscoveredProcess,
  DockerReadinessStatus,
  DockerSetupActionResult,
  FactorioCreateMapInput,
  FactorioModEntry,
  FactorioModInstallInput,
  FactorioModsResponse,
  FactorioPortalSearchResponse,
  FactorioReadinessInput,
  FactorioReadinessResult,
  FactorioRuntimeInstallResult,
  FactorioSaveEntry,
  FactorioSavesResponse,
  FactorioServerSettingsResponse,
  FactorioServerSettingsUpdateInput,
  FirewallApplyResult,
  FirewallRemoveResult,
  FirewallStatus,
  FolderBrowseResult,
  FolderPickResult,
  GameTemplate,
  HostMetrics,
  ImportInspectionResult,
  ImportServerInput,
  InstalledAddonEntry,
  InstalledAddonsResponse,
  InstanceConnectivityReport,
  InstanceDebugReport,
  InstanceFileContent,
  InstanceFileEntry,
  InstanceFileListing,
  InstanceNetworkGuide,
  InstanceUpdateCheckResult,
  InstanceUpdateResult,
  MaintenanceStatus,
  MinecraftCrashAnalysis,
  MinecraftLoaderKind,
  MinecraftLoaderVersionsResponse,
  MinecraftPropertiesResponse,
  MinecraftWorldInfoResponse,
  MinecraftWorldRegenScope,
  ModrinthProjectSummary,
  ModrinthVersionSummary,
  NetworkStatus,
  PalworldImportSaveInput,
  PalworldImportSaveResult,
  PalworldLiveStatusResponse,
  PalworldLocalSavesResponse,
  PalworldSettingsResponse,
  PalworldSettingsUpdateInput,
  PendingUpdateCountdown,
  PublicHostSource,
  RamRecommendation,
  RegenerateMinecraftWorldResponse,
  SatisfactoryApiStatusResponse,
  SatisfactoryBranchSwitchInput,
  SatisfactoryBranchSwitchResult,
  SatisfactoryPairInput,
  SatisfactorySaveEntry,
  SatisfactorySavesResponse,
  SatisfactorySettingsResponse,
  SatisfactorySettingsUpdateInput,
  SchemaConfigReadResponse,
  SchemaConfigUpdateInput,
  SecurityHealthReport,
  ServerInstance,
  ServerLease,
  SleepGuardStatus,
  StagedModpackUploadResult,
  StartInstanceInput,
  SwitchMinecraftLoaderInput,
  SwitchMinecraftLoaderResult,
  SystemDiagnosticsReport,
  VintageStoryInstalledModsResponse,
  VintageStoryModDbDetail,
  VintageStoryModDbInstallRequest,
  VintageStoryModDbSummary,
  VintageStoryModInstallResult,
  SystemSettings,
  SystemSettingsResponse,
  SystemSettingsUpdatePayload,
  TlsStatus,
  TotpEnrollmentPayload,
  TotpStatus,
  UpdateInstanceConfigInput,
  UpdateInstanceCpuInput,
  UpdaterReleaseOption,
  UpdaterStatus,
  UpnpInstanceStatus,
  UpnpMappingRecord,
  WindowsToastTestResult,
  UpnpMode,
  UpnpRouterInfo,
  WindowsAutostartStatus,
  WindowsRebootInspection,
  RimWorldFetchMissingResponse,
  RimWorldModsResponse,
  RimWorldResolveWorkshopResponse,
  RimWorldUpdateModsRequest,
  ZomboidFetchMissingResponse,
  ZomboidModsResponse,
  ZomboidResolveWorkshopResponse,
  ZomboidUpdateModsRequest,
} from '@serverforge/shared';

export interface InstanceWithJoin extends ServerInstance {
  joinAddress: string;
  localJoinAddress?: string | null;
  publicHost?: string;
  publicHostSource?: PublicHostSource;
  connectionMode?: ConnectionModeKind;
  liveJoinCode?: string | null;
  joinCodeLabel?: string | null;
}

export interface InstanceDetail extends InstanceWithJoin {
  logs: Array<{ timestamp: string; line: string }>;
  backups: BackupRecord[];
}

export interface AuthState {
  needsSetup: boolean;
  authenticated: boolean;
  user: { id: string; username: string; role: string } | null;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: {
      ...headers,
      ...(init?.headers as Record<string, string> | undefined),
    },
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const parsed = data as {
      error?: string;
      message?: string;
      issues?: Array<{ path?: (string | number)[]; message?: string }>;
    };
    let msg = parsed.error || parsed.message || `Request failed (${res.status})`;
    if (Array.isArray(parsed.issues) && parsed.issues.length > 0 && !msg.includes(':')) {
      const details = parsed.issues
        .slice(0, 3)
        .map((i) => (i.path && i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message))
        .filter(Boolean)
        .join('; ');
      if (details) msg = `${msg}: ${details}`;
    }
    throw new Error(msg);
  }
  return data as T;
}

export const api = {
  getHealth: () =>
    request<{ status: string; version: string; runtimeMode: string; needsSetup: boolean }>('/api/health'),
  getAuthMe: () => request<AuthState>('/api/auth/me'),
  setupAdmin: (username: string, password: string) =>
    request<{ user: { id: string; username: string } }>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  login: (username: string, password: string, totpCode?: string) =>
    request<{
      user?: { id: string; username: string };
      requiresTotp?: boolean;
      usedRecoveryCode?: boolean;
      recoveryCodesRemaining?: number;
    }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password, ...(totpCode ? { totpCode } : {}) }),
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  getAuthSessions: () => request<AuthSessionSummary[]>('/api/auth/sessions'),
  revokeAuthSession: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),
  revokeAllAuthSessions: (keepCurrent = false) =>
    request<{ ok: boolean; revokedCount: number }>('/api/auth/sessions/revoke-all', {
      method: 'POST',
      body: JSON.stringify({ keepCurrent }),
    }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean; revokedOtherSessions: number }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  getTotpStatus: () => request<TotpStatus>('/api/auth/totp/status'),
  beginTotpEnrollment: () =>
    request<TotpEnrollmentPayload>('/api/auth/totp/enroll', {
      method: 'POST',
      body: '{}',
    }),
  enableTotp: (code: string) =>
    request<TotpStatus>('/api/auth/totp/enable', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  disableTotp: (currentPassword: string) =>
    request<TotpStatus>('/api/auth/totp/disable', {
      method: 'POST',
      body: JSON.stringify({ currentPassword }),
    }),

  getHostMetrics: () => request<HostMetrics>('/api/host/metrics'),
  getSettings: () => request<SystemSettingsResponse>('/api/settings'),
  saveSettings: (patch: SystemSettingsUpdatePayload) =>
    request<SystemSettingsResponse>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  getNetworkStatus: (refresh = false) => request<NetworkStatus>(`/api/network/status${refresh ? '?refresh=1' : ''}`),
  detectNetwork: () =>
    request<NetworkStatus>('/api/network/detect', {
      method: 'POST',
      body: '{}',
    }),
  updateDuckDns: (payload: { domain?: string; token?: string; saveOnSuccess?: boolean; autoUpdate?: boolean } = {}) =>
    request<{
      ok: boolean;
      saved: boolean;
      message: string;
      domain: string;
      ip: string | null;
      status: NetworkStatus;
    }>('/api/network/duckdns/update', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getAuditLogs: (limit = 60) => request<AuditLogEntry[]>(`/api/audit?limit=${limit}`),
  queryAuditLogs: (
    params: {
      action?: string;
      actor?: string;
      source?: 'web' | 'discord' | 'system' | '';
      q?: string;
      limit?: number;
      offset?: number;
    } = {}
  ) => {
    const qs = new URLSearchParams();
    if (params.action) qs.set('action', params.action);
    if (params.actor) qs.set('actor', params.actor);
    if (params.source) qs.set('source', params.source);
    if (params.q) qs.set('q', params.q);
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));
    const query = qs.toString();
    return request<AuditLogQueryResult>(`/api/audit-logs${query ? `?${query}` : ''}`);
  },
  getSecurityHealth: () => request<SecurityHealthReport>('/api/security/health'),
  updateSecurityLockdown: (payload: {
    currentPassword: string;
    lockHostFsBrowsing?: boolean;
    blockExecutableUploads?: boolean;
  }) =>
    request<SystemSettingsResponse>('/api/security/lockdown', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getTlsStatus: () => request<TlsStatus>('/api/security/tls/status'),
  regenerateTlsCert: () =>
    request<TlsStatus>('/api/security/tls/regenerate', {
      method: 'POST',
      body: '{}',
    }),

  // Updater
  getUpdaterStatus: (refresh = false) => request<UpdaterStatus>(`/api/updater/status${refresh ? '?refresh=1' : ''}`),
  getUpdaterReleases: (refresh = false) =>
    request<UpdaterReleaseOption[]>(`/api/updater/releases${refresh ? '?refresh=1' : ''}`),
  getUpdaterLog: () => request<{ log: string | null }>('/api/updater/log'),
  applyUpdate: (resumeRunningServers = true, targetTag?: string, warnPlayers = false) =>
    request<{
      ok: boolean;
      accepted?: boolean;
      restarting: boolean;
      scheduled?: boolean;
      countdown?: PendingUpdateCountdown;
      targetVersion: string;
      rememberedServers: number;
    }>('/api/updater/apply', {
      method: 'POST',
      body: JSON.stringify({
        resumeRunningServers,
        warnPlayers,
        ...(targetTag ? { targetTag } : {}),
      }),
    }),
  getUpdateCountdowns: () => request<{ countdowns: PendingUpdateCountdown[] }>('/api/updates/countdowns'),
  cancelUpdateCountdown: (id: string) =>
    request<{ ok: boolean; countdown: PendingUpdateCountdown }>(
      `/api/updates/countdowns/${encodeURIComponent(id)}/cancel`,
      { method: 'POST', body: '{}' }
    ),
  executeUpdateCountdownNow: (id: string) =>
    request<{ ok: boolean; executing: boolean; countdown: PendingUpdateCountdown }>(
      `/api/updates/countdowns/${encodeURIComponent(id)}/execute-now`,
      { method: 'POST', body: '{}' }
    ),
  previewBugReport: (input: BugReportInput) =>
    request<BugReportPreviewResult>('/api/diagnostics/bug-report/preview', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  submitBugReport: (input: BugReportInput) =>
    request<BugReportSubmitResult>('/api/diagnostics/bug-report/submit', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  // Maintenance & Daily Reboot
  getMaintenanceStatus: () => request<MaintenanceStatus>('/api/maintenance/status'),
  triggerPcReboot: (resumeRunningServers = true, reason?: string, extraInstanceIds?: string[]) =>
    request<{ ok: boolean; rebooting: boolean; stoppedServers: number; rememberedServers: number }>(
      '/api/maintenance/reboot',
      {
        method: 'POST',
        body: JSON.stringify({ resumeRunningServers, reason, extraInstanceIds }),
      }
    ),
  inspectWindowsReboots: () => request<WindowsRebootInspection>('/api/maintenance/inspect-reboots'),
  disableWindowsTask: (taskPath: string, taskName: string) =>
    request<{ ok: boolean }>('/api/maintenance/disable-task', {
      method: 'POST',
      body: JSON.stringify({ taskPath, taskName }),
    }),
  getWindowsAutostartStatus: () => request<WindowsAutostartStatus>('/api/maintenance/autostart'),
  setWindowsAutostart: (enabled: boolean, method: 'logon_task' | 'startup_shortcut' = 'logon_task') =>
    request<WindowsAutostartStatus>('/api/maintenance/autostart', {
      method: 'POST',
      body: JSON.stringify({ enabled, method }),
    }),

  // CurseForge
  getCurseForgeStatus: () => request<{ configured: boolean }>('/api/curseforge/status'),
  testCurseForgeKey: (apiKey?: string) =>
    request<{ ok: boolean; saved?: boolean; message: string; normalizedKey: string; keyPreview?: string }>(
      '/api/curseforge/test',
      {
        method: 'POST',
        body: JSON.stringify(apiKey !== undefined ? { apiKey, saveOnSuccess: true } : { saveOnSuccess: true }),
      }
    ),
  searchCurseForge: (q: string) =>
    request<CurseForgeModpackSummary[]>(`/api/curseforge/search?q=${encodeURIComponent(q)}`),
  getCurseForgeFiles: (modId: number) => request<CurseForgeModpackFile[]>(`/api/curseforge/mods/${modId}/files`),
  getCurseForgeServerPackUrl: (modId: number, fileId: number) =>
    request<{ url: string | null }>(`/api/curseforge/mods/${modId}/files/${fileId}/download-url`),

  // Discord Bot Setup, Discovery & Live Status Panel
  getDiscordStatus: () => request<import('@serverforge/shared').DiscordDiscoveryStatus>('/api/discord/status'),
  connectDiscord: (token?: string) =>
    request<import('@serverforge/shared').DiscordDiscoveryStatus>('/api/discord/connect', {
      method: 'POST',
      body: JSON.stringify(token !== undefined ? { token } : {}),
    }),
  disconnectDiscord: (clearToken = false) =>
    request<import('@serverforge/shared').DiscordDiscoveryStatus>('/api/discord/disconnect', {
      method: 'POST',
      body: JSON.stringify({ clearToken }),
    }),
  syncDiscordCommands: () =>
    request<{ ok: boolean; scope: string }>('/api/discord/sync-commands', {
      method: 'POST',
      body: '{}',
    }),
  sendDiscordTestMessage: (channelId?: string) =>
    request<{ ok: boolean; channelName: string }>('/api/discord/test-message', {
      method: 'POST',
      body: JSON.stringify(channelId ? { channelId } : {}),
    }),
  postDiscordStatusPanel: (channelId?: string, repost = false) =>
    request<{ ok: boolean; channelId: string; messageId: string; updatedExisting: boolean }>('/api/discord/panel', {
      method: 'POST',
      body: JSON.stringify({ ...(channelId ? { channelId } : {}), repost }),
    }),
  postDiscordReadOnlyPanel: (channelId?: string, repost = false) =>
    request<{ ok: boolean; channelId: string; messageId: string; updatedExisting: boolean }>(
      '/api/discord/readonly-panel',
      {
        method: 'POST',
        body: JSON.stringify({ ...(channelId ? { channelId } : {}), repost }),
      }
    ),
  syncDiscordAdminLogCards: (channelId?: string, repost = false) =>
    request<{
      ok: boolean;
      channelId: string;
      messageId?: string;
      updatedExisting?: boolean;
      syncedCount: number;
      totalInstances: number;
      cleanedLegacyCount?: number;
      errors: string[];
    }>('/api/discord/admin-log-cards', {
      method: 'POST',
      body: JSON.stringify({ ...(channelId ? { channelId } : {}), repost }),
    }),
  listDiscordRequests: (status?: 'pending' | 'approved' | 'denied') =>
    request<{ requests: DiscordCreateRequest[] }>(
      `/api/discord/requests${status ? `?status=${encodeURIComponent(status)}` : ''}`
    ),
  approveDiscordRequest: (id: string) =>
    request<{ ok: boolean; request: DiscordCreateRequest; instance: ServerInstance | null }>(
      `/api/discord/requests/${encodeURIComponent(id)}/approve`,
      { method: 'POST', body: '{}' }
    ),
  denyDiscordRequest: (id: string, reason?: string) =>
    request<{ ok: boolean; request: DiscordCreateRequest }>(`/api/discord/requests/${encodeURIComponent(id)}/deny`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    }),

  // Smart Server Import
  discoverRunningServers: () => request<DiscoveredProcess[]>('/api/import/discover'),
  pickImportFolder: (initialDir?: string) =>
    request<FolderPickResult>('/api/import/pick-folder', {
      method: 'POST',
      body: JSON.stringify({ initialDir }),
    }),
  browseFolders: (dir?: string) =>
    request<FolderBrowseResult>(`/api/import/browse${dir !== undefined ? `?dir=${encodeURIComponent(dir)}` : ''}`),
  inspectImportFolder: (folderPath: string) =>
    request<ImportInspectionResult>('/api/import/inspect', {
      method: 'POST',
      body: JSON.stringify({ folderPath }),
    }),
  executeImport: (input: ImportServerInput) =>
    request<InstanceWithJoin>('/api/import/execute', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  getCatalog: () => request<GameTemplate[]>('/api/catalog'),
  getTemplateYaml: (id: string) => request<{ id: string; yaml: string }>(`/api/catalog/${id}/yaml`),
  validateTemplateYaml: (yaml: string) =>
    request<{ valid: boolean; template?: GameTemplate; errors?: string[] }>('/api/catalog/validate', {
      method: 'POST',
      body: JSON.stringify({ yaml }),
    }),
  importTemplateYaml: (yaml: string) =>
    request<GameTemplate>('/api/catalog/import', {
      method: 'POST',
      body: JSON.stringify({ yaml }),
    }),
  deleteCustomTemplate: (id: string) => request<{ ok: boolean }>(`/api/catalog/${id}`, { method: 'DELETE' }),

  getInstances: () => request<InstanceWithJoin[]>('/api/instances'),
  getInstance: (id: string) => request<InstanceDetail>(`/api/instances/${id}`),
  getRamAdvisor: (id: string) => request<RamRecommendation>(`/api/instances/${id}/ram-advisor`),
  increaseInstanceRam: (id: string, memoryLimitMb: number, restartIfRunning = true) =>
    request<{ ok: boolean; restarted: boolean; instance: InstanceWithJoin }>(`/api/instances/${id}/increase-ram`, {
      method: 'POST',
      body: JSON.stringify({ memoryLimitMb, restartIfRunning }),
    }),
  queuePendingRam: (id: string, memoryLimitMb: number) =>
    request<{ ok: boolean; instance: InstanceWithJoin }>(`/api/instances/${id}/pending-ram`, {
      method: 'PUT',
      body: JSON.stringify({ memoryLimitMb }),
    }),
  cancelPendingRam: (id: string) =>
    request<{ ok: boolean; instance: InstanceWithJoin }>(`/api/instances/${id}/pending-ram`, {
      method: 'DELETE',
    }),
  getConsolidatedPortMap: () =>
    request<{ lanIp: string | null; entries: ConsolidatedPortMapEntry[] }>('/api/network/port-map'),
  getInstanceNetworkGuide: (id: string) => request<InstanceNetworkGuide>(`/api/instances/${id}/network-guide`),
  getInstanceFirewall: (id: string) => request<FirewallStatus>(`/api/instances/${id}/firewall`),
  applyInstanceFirewall: (id: string, switchProfileToPrivate = false, suppressFirewallPopups = true) =>
    request<FirewallApplyResult>(`/api/instances/${id}/firewall/apply`, {
      method: 'POST',
      body: JSON.stringify({ switchProfileToPrivate, suppressFirewallPopups }),
    }),
  removeInstanceFirewall: (id: string) =>
    request<FirewallRemoveResult>(`/api/instances/${id}/firewall`, {
      method: 'DELETE',
    }),
  runInstanceNetworkCheck: (id: string) =>
    request<InstanceConnectivityReport>(`/api/instances/${id}/network-check`, {
      method: 'POST',
      body: '{}',
    }),
  getUpnpStatus: () =>
    request<{ globalEnabled: boolean; router: UpnpRouterInfo | null; activeMappings: UpnpMappingRecord[] }>(
      '/api/network/upnp/status'
    ),
  discoverUpnpRouter: () =>
    request<{ globalEnabled: boolean; router: UpnpRouterInfo; activeMappings: UpnpMappingRecord[] }>(
      '/api/network/upnp/discover',
      { method: 'POST', body: '{}' }
    ),
  getInstanceUpnp: (id: string) => request<UpnpInstanceStatus>(`/api/instances/${id}/upnp`),
  setInstanceUpnpMode: (id: string, upnpMode: UpnpMode) =>
    request<UpnpInstanceStatus>(`/api/instances/${id}/upnp`, {
      method: 'PATCH',
      body: JSON.stringify({ upnpMode }),
    }),
  mapInstanceUpnp: (id: string) =>
    request<UpnpInstanceStatus>(`/api/instances/${id}/upnp/map`, {
      method: 'POST',
      body: '{}',
    }),
  unmapInstanceUpnp: (id: string) =>
    request<{ ok: boolean; removed: number; status: UpnpInstanceStatus }>(`/api/instances/${id}/upnp`, {
      method: 'DELETE',
    }),
  createInstance: (input: CreateInstanceInput) =>
    request<InstanceWithJoin>('/api/instances', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateInstanceConfig: (id: string, input: UpdateInstanceConfigInput) =>
    request<InstanceWithJoin>(`/api/instances/${id}/config`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  updateInstanceCpu: (id: string, input: UpdateInstanceCpuInput) =>
    request<{ ok: boolean; appliedLive: boolean; warning: string | null; instance: InstanceWithJoin }>(
      `/api/instances/${id}/cpu`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      }
    ),
  startInstance: (id: string, input: Partial<StartInstanceInput> = {}) =>
    request<InstanceWithJoin>(`/api/instances/${id}/start`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  stopInstance: (id: string) => request<InstanceWithJoin>(`/api/instances/${id}/stop`, { method: 'POST', body: '{}' }),
  restartInstance: (id: string) =>
    request<InstanceWithJoin>(`/api/instances/${id}/restart`, { method: 'POST', body: '{}' }),
  unflagInstance: (id: string) =>
    request<InstanceWithJoin>(`/api/instances/${id}/unflag`, { method: 'POST', body: '{}' }),
  scanCleanup: (id: string) =>
    request<{
      fileCount: number;
      totalBytes: number;
      files: Array<{ relativePath: string; sizeBytes: number; category: string }>;
    }>(`/api/instances/${id}/cleanup`),
  runCleanup: (id: string) =>
    request<{ removedCount: number; reclaimedBytes: number; removedFiles: string[] }>(`/api/instances/${id}/cleanup`, {
      method: 'POST',
      body: '{}',
    }),
  sendCommand: (id: string, command: string) =>
    request<{ ok: boolean; response: string | null }>(`/api/instances/${id}/command`, {
      method: 'POST',
      body: JSON.stringify({ command }),
    }),
  extendLease: (id: string, minutes = 60) =>
    request<ServerLease>(`/api/instances/${id}/lease/extend`, {
      method: 'POST',
      body: JSON.stringify({ minutes }),
    }),
  promoteLease: (id: string) =>
    request<ServerInstance>(`/api/instances/${id}/lease/promote`, { method: 'POST', body: '{}' }),
  createBackup: (id: string, note?: string) =>
    request<BackupRecord>(`/api/instances/${id}/backups`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    }),
  getBackupDownloadUrl: (id: string, backupId: string) =>
    `/api/instances/${encodeURIComponent(id)}/backups/${encodeURIComponent(backupId)}/download`,
  restoreBackup: (id: string, backupId: string) =>
    request<{ ok: boolean; restoredBackup: BackupRecord; safetyBackup: BackupRecord; extractedFiles: number }>(
      `/api/instances/${encodeURIComponent(id)}/backups/${encodeURIComponent(backupId)}/restore`,
      { method: 'POST', body: '{}' }
    ),
  deleteBackup: (id: string, backupId: string) =>
    request<{ ok: boolean; deleted: BackupRecord }>(
      `/api/instances/${encodeURIComponent(id)}/backups/${encodeURIComponent(backupId)}`,
      { method: 'DELETE' }
    ),
  updateBackupPolicy: (id: string, policy: Partial<BackupPolicy>) =>
    request<{ policy: BackupPolicy; instance: InstanceWithJoin }>(
      `/api/instances/${encodeURIComponent(id)}/backups/policy`,
      {
        method: 'PUT',
        body: JSON.stringify(policy),
      }
    ),

  // Diagnostics & Logs
  getInstanceLogDownloadUrl: (id: string) => `/api/instances/${encodeURIComponent(id)}/logs/download`,
  getInstanceDebugReport: (id: string) =>
    request<InstanceDebugReport>(`/api/instances/${encodeURIComponent(id)}/debug-report`),
  getDiagnosticLogs: (level?: DiagnosticLevel, limit = 100) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (level) params.set('level', level);
    return request<AppDiagnosticEvent[]>(`/api/diagnostics/logs?${params.toString()}`);
  },
  clearDiagnosticLogs: () => request<{ ok: boolean }>('/api/diagnostics/logs', { method: 'DELETE' }),
  getSystemDiagnosticsReport: () => request<SystemDiagnosticsReport>('/api/diagnostics/report'),

  // In-Browser File Manager (#12)
  listInstanceFiles: (id: string, dirPath = '') =>
    request<InstanceFileListing>(`/api/instances/${encodeURIComponent(id)}/files?path=${encodeURIComponent(dirPath)}`),
  readInstanceFile: (id: string, relPath: string) =>
    request<InstanceFileContent>(
      `/api/instances/${encodeURIComponent(id)}/files/content?path=${encodeURIComponent(relPath)}`
    ),
  writeInstanceFile: (id: string, relPath: string, content: string) =>
    request<InstanceFileContent>(`/api/instances/${encodeURIComponent(id)}/files/content`, {
      method: 'PUT',
      body: JSON.stringify({ path: relPath, content }),
    }),
  mkdirInstanceDir: (id: string, relPath: string) =>
    request<{ path: string }>(`/api/instances/${encodeURIComponent(id)}/files/mkdir`, {
      method: 'POST',
      body: JSON.stringify({ path: relPath }),
    }),
  uploadInstanceFile: (
    id: string,
    dir: string,
    file: File,
    onProgress?: (percent: number) => void
  ): Promise<InstanceFileEntry> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const params = new URLSearchParams({ dir, filename: file.name });
      xhr.open('POST', `/api/instances/${encodeURIComponent(id)}/files/upload?${params.toString()}`);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onload = () => {
        try {
          const parsed = JSON.parse(xhr.responseText || '{}') as InstanceFileEntry & { error?: string };
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error || `Upload failed (HTTP ${xhr.status})`));
          }
        } catch {
          reject(new Error(`Upload failed (HTTP ${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error('Network error while uploading file.'));
      xhr.send(file);
    }),
  getInstanceFileDownloadUrl: (id: string, relPath: string) =>
    `/api/instances/${encodeURIComponent(id)}/files/download?path=${encodeURIComponent(relPath)}`,
  renameInstanceFile: (id: string, relPath: string, newName: string) =>
    request<{ fromPath: string; toPath: string }>(`/api/instances/${encodeURIComponent(id)}/files/rename`, {
      method: 'POST',
      body: JSON.stringify({ path: relPath, newName }),
    }),
  deleteInstanceFile: (id: string, relPath: string) =>
    request<{ ok: boolean; deletedPath: string }>(
      `/api/instances/${encodeURIComponent(id)}/files?path=${encodeURIComponent(relPath)}`,
      { method: 'DELETE' }
    ),

  // Minecraft server.properties Editor (#36)
  getMinecraftProperties: (id: string) =>
    request<MinecraftPropertiesResponse>(`/api/instances/${encodeURIComponent(id)}/minecraft/properties`),
  saveMinecraftProperties: (
    id: string,
    payload: {
      properties?: Record<string, string>;
      rawContent?: string;
      createIfMissing?: boolean;
      allowManagedOverride?: boolean;
      restartAfterSave?: boolean;
    }
  ) =>
    request<MinecraftPropertiesResponse & { restarted?: boolean }>(
      `/api/instances/${encodeURIComponent(id)}/minecraft/properties`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    ),
  getMinecraftWorldInfo: (id: string) =>
    request<MinecraftWorldInfoResponse>(`/api/instances/${encodeURIComponent(id)}/minecraft/world`),
  regenerateMinecraftWorld: (
    id: string,
    payload: {
      scope: MinecraftWorldRegenScope;
      seed?: string;
      autoStart?: boolean;
    }
  ) =>
    request<RegenerateMinecraftWorldResponse>(`/api/instances/${encodeURIComponent(id)}/minecraft/world/regenerate`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Modrinth & Mods/Plugins/Datapacks Manager (#14, #128)
  searchModrinth: (opts: {
    q?: string;
    type: 'modpack' | 'mod' | 'plugin' | 'datapack';
    loader?: string;
    version?: string;
    limit?: number;
  }) => {
    const params = new URLSearchParams({ type: opts.type });
    if (opts.q) params.set('q', opts.q);
    if (opts.loader) params.set('loader', opts.loader);
    if (opts.version) params.set('version', opts.version);
    if (opts.limit) params.set('limit', String(opts.limit));
    return request<{ results: ModrinthProjectSummary[] }>(`/api/modrinth/search?${params.toString()}`);
  },
  getModrinthVersions: (projectId: string, opts?: { loader?: string; version?: string }) => {
    const params = new URLSearchParams();
    if (opts?.loader) params.set('loader', opts.loader);
    if (opts?.version) params.set('version', opts.version);
    const qs = params.toString();
    return request<{ versions: ModrinthVersionSummary[] }>(
      `/api/modrinth/projects/${encodeURIComponent(projectId)}/versions${qs ? `?${qs}` : ''}`
    );
  },
  listInstanceAddons: (id: string) =>
    request<InstalledAddonsResponse>(`/api/instances/${encodeURIComponent(id)}/addons`),
  installInstanceAddon: (
    id: string,
    payload: {
      projectId: string;
      versionId?: string;
      folder?: 'mods' | 'plugins' | 'datapacks';
      loader?: string;
      gameVersion?: string;
    }
  ) =>
    request<{ ok: boolean; installed: InstalledAddonEntry[]; dependenciesInstalled: string[] }>(
      `/api/instances/${encodeURIComponent(id)}/addons/install`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
  toggleInstanceAddon: (id: string, folder: 'mods' | 'plugins' | 'datapacks', filename: string) =>
    request<{ ok: boolean; filename: string; enabled: boolean }>(
      `/api/instances/${encodeURIComponent(id)}/addons/toggle`,
      {
        method: 'POST',
        body: JSON.stringify({ folder, filename }),
      }
    ),
  deleteInstanceAddon: (id: string, folder: 'mods' | 'plugins' | 'datapacks', filename: string) =>
    request<{ ok: boolean }>(
      `/api/instances/${encodeURIComponent(id)}/addons?folder=${encodeURIComponent(folder)}&filename=${encodeURIComponent(filename)}`,
      { method: 'DELETE' }
    ),
  uploadInstanceDatapack: async (id: string, file: File): Promise<InstanceFileEntry> => {
    const params = new URLSearchParams({ filename: file.name });
    const res = await fetch(`/api/instances/${encodeURIComponent(id)}/addons/datapacks/upload?${params.toString()}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `Upload failed (${res.status})`);
    }
    return data as InstanceFileEntry;
  },
  checkInstanceAddonUpdates: (id: string) =>
    request<{ updates: AddonUpdateCandidate[] }>(`/api/instances/${encodeURIComponent(id)}/addons/updates`),

  // Custom / Private Minecraft Modpack Upload & Safe Apply
  uploadStagedModpack: (
    file: File,
    onProgress?: (loaded: number, total: number, percent: number) => void
  ): Promise<StagedModpackUploadResult> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const params = new URLSearchParams({ filename: file.name });
      xhr.open('POST', `/api/uploads/modpack?${params.toString()}`);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(ev.loaded, ev.total, Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onload = () => {
        try {
          const parsed = JSON.parse(xhr.responseText || '{}') as StagedModpackUploadResult & { error?: string };
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error || `Upload failed (HTTP ${xhr.status})`));
          }
        } catch {
          reject(new Error(`Upload failed (HTTP ${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error('Network error during modpack upload.'));
      xhr.send(file);
    }),
  deleteStagedModpack: (uploadId: string) =>
    request<{ ok: boolean; removed: boolean }>(`/api/uploads/modpack/${encodeURIComponent(uploadId)}`, {
      method: 'DELETE',
    }),
  getInstanceCustomModpackInfo: (id: string) =>
    request<{ installed: CustomModpackInstalledInfo | null; maxModpackUploadMb: number }>(
      `/api/instances/${encodeURIComponent(id)}/custom-modpack`
    ),
  applyInstanceCustomModpack: (
    id: string,
    file: File,
    mode: CustomModpackApplyMode,
    onProgress?: (loaded: number, total: number, percent: number) => void
  ): Promise<CustomModpackApplyResult> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const params = new URLSearchParams({ filename: file.name, mode });
      xhr.open('POST', `/api/instances/${encodeURIComponent(id)}/custom-modpack/apply?${params.toString()}`);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(ev.loaded, ev.total, Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onload = () => {
        try {
          const parsed = JSON.parse(xhr.responseText || '{}') as CustomModpackApplyResult & { error?: string };
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error || `Modpack apply failed (HTTP ${xhr.status})`));
          }
        } catch {
          reject(new Error(`Modpack apply failed (HTTP ${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error('Network error during custom modpack upload.'));
      xhr.send(file);
    }),

  // One-Click Game Server & Modpack Updates (#13)
  checkInstanceUpdate: (id: string) =>
    request<InstanceUpdateCheckResult>(`/api/instances/${encodeURIComponent(id)}/update-check`),
  updateInstance: (
    id: string,
    payload: {
      createBackup?: boolean;
      targetVersionId?: string;
      restartIfRunning?: boolean;
      warnPlayers?: boolean;
    }
  ) =>
    request<
      InstanceUpdateResult & {
        scheduled?: boolean;
        countdown?: PendingUpdateCountdown;
      }
    >(`/api/instances/${encodeURIComponent(id)}/update`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getMinecraftCrashAnalysis: (id: string) =>
    request<{ analysis: MinecraftCrashAnalysis | null }>(
      `/api/instances/${encodeURIComponent(id)}/minecraft/crash-analysis`
    ),

  getMinecraftLoaderVersions: (loader: MinecraftLoaderKind, mcVersion?: string) => {
    const params = new URLSearchParams({ loader });
    if (mcVersion) params.set('mcVersion', mcVersion);
    return request<MinecraftLoaderVersionsResponse>(`/api/minecraft/loaders/versions?${params.toString()}`);
  },

  switchMinecraftLoader: (id: string, payload: SwitchMinecraftLoaderInput) =>
    request<SwitchMinecraftLoaderResult>(`/api/instances/${encodeURIComponent(id)}/minecraft/loader/switch`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  checkFactorioReadiness: (payload: FactorioReadinessInput = {}) =>
    request<FactorioReadinessResult>('/api/games/factorio/readiness', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  installFactorioRuntime: () =>
    request<FactorioRuntimeInstallResult>('/api/games/factorio/install-runtime', {
      method: 'POST',
      body: '{}',
    }),

  // Factorio Deep Integration (v1.6.0: #121, #122, #123)
  getFactorioSettings: (id: string) =>
    request<FactorioServerSettingsResponse>(`/api/instances/${encodeURIComponent(id)}/factorio/settings`),

  saveFactorioSettings: (id: string, payload: FactorioServerSettingsUpdateInput) =>
    request<FactorioServerSettingsResponse>(`/api/instances/${encodeURIComponent(id)}/factorio/settings`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  getFactorioSaves: (id: string) =>
    request<FactorioSavesResponse>(`/api/instances/${encodeURIComponent(id)}/factorio/saves`),

  uploadFactorioSave: (
    id: string,
    file: File,
    setAsActive = true,
    onProgress?: (percent: number) => void
  ): Promise<{ uploaded: FactorioSaveEntry; saves: FactorioSavesResponse }> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const params = new URLSearchParams({
        filename: file.name,
        setAsActive: setAsActive ? 'true' : 'false',
      });
      xhr.open('POST', `/api/instances/${encodeURIComponent(id)}/factorio/saves/upload?${params.toString()}`);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onload = () => {
        try {
          const parsed = JSON.parse(xhr.responseText || '{}') as {
            uploaded: FactorioSaveEntry;
            saves: FactorioSavesResponse;
            error?: string;
          };
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error || `Save upload failed (HTTP ${xhr.status})`));
          }
        } catch {
          reject(new Error(`Save upload failed (HTTP ${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error('Network error while uploading save file.'));
      xhr.send(file);
    }),

  getFactorioSaveDownloadUrl: (id: string, filename: string) =>
    `/api/instances/${encodeURIComponent(id)}/factorio/saves/${encodeURIComponent(filename)}/download`,

  selectFactorioSave: (id: string, filename: string) =>
    request<FactorioSavesResponse>(
      `/api/instances/${encodeURIComponent(id)}/factorio/saves/${encodeURIComponent(filename)}/select`,
      { method: 'POST', body: '{}' }
    ),

  deleteFactorioSave: (id: string, filename: string) =>
    request<FactorioSavesResponse>(
      `/api/instances/${encodeURIComponent(id)}/factorio/saves/${encodeURIComponent(filename)}`,
      { method: 'DELETE' }
    ),

  createFactorioMap: (id: string, payload: FactorioCreateMapInput) =>
    request<{
      created: { filename: string; preset: string; seed: number | null; output: string };
      saves: FactorioSavesResponse;
    }>(`/api/instances/${encodeURIComponent(id)}/factorio/saves/create`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getFactorioMods: (id: string) =>
    request<FactorioModsResponse>(`/api/instances/${encodeURIComponent(id)}/factorio/mods`),

  toggleFactorioMod: (id: string, name: string, enabled: boolean) =>
    request<FactorioModsResponse>(`/api/instances/${encodeURIComponent(id)}/factorio/mods/toggle`, {
      method: 'PUT',
      body: JSON.stringify({ name, enabled }),
    }),

  deleteFactorioMod: (id: string, filename: string) =>
    request<FactorioModsResponse>(
      `/api/instances/${encodeURIComponent(id)}/factorio/mods/${encodeURIComponent(filename)}`,
      { method: 'DELETE' }
    ),

  searchFactorioPortalMods: (query: string, page = 1) => {
    const params = new URLSearchParams({ q: query, page: String(page) });
    return request<FactorioPortalSearchResponse>(`/api/factorio/mods/search?${params.toString()}`);
  },

  installFactorioPortalMod: (id: string, payload: FactorioModInstallInput) =>
    request<{ installed: FactorioModEntry; response: FactorioModsResponse }>(
      `/api/instances/${encodeURIComponent(id)}/factorio/mods/install`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  // Satisfactory Deep Integration (v1.8.2: #114, #115, #116, #117)
  getSatisfactoryStatus: (id: string) =>
    request<SatisfactoryApiStatusResponse>(`/api/instances/${encodeURIComponent(id)}/satisfactory/status`),

  pairSatisfactoryApi: (id: string, payload: SatisfactoryPairInput) =>
    request<SatisfactoryApiStatusResponse>(`/api/instances/${encodeURIComponent(id)}/satisfactory/pair`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  unpairSatisfactoryApi: (id: string) =>
    request<{ ok: boolean }>(`/api/instances/${encodeURIComponent(id)}/satisfactory/pair`, {
      method: 'DELETE',
    }),

  getSatisfactorySettings: (id: string) =>
    request<SatisfactorySettingsResponse>(`/api/instances/${encodeURIComponent(id)}/satisfactory/settings`),

  saveSatisfactorySettings: (id: string, payload: SatisfactorySettingsUpdateInput) =>
    request<SatisfactorySettingsResponse>(`/api/instances/${encodeURIComponent(id)}/satisfactory/settings`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  getSatisfactorySaves: (id: string) =>
    request<SatisfactorySavesResponse>(`/api/instances/${encodeURIComponent(id)}/satisfactory/saves`),

  uploadSatisfactorySave: (
    id: string,
    file: File,
    loadImmediately = false,
    onProgress?: (percent: number) => void
  ): Promise<{
    uploaded: SatisfactorySaveEntry;
    backupFile: string | null;
    loadedViaApi: boolean;
    saves: SatisfactorySavesResponse;
  }> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const params = new URLSearchParams({
        filename: file.name,
        loadImmediately: loadImmediately ? 'true' : 'false',
      });
      xhr.open('POST', `/api/instances/${encodeURIComponent(id)}/satisfactory/saves/upload?${params.toString()}`);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onload = () => {
        try {
          const parsed = JSON.parse(xhr.responseText || '{}') as {
            uploaded: SatisfactorySaveEntry;
            backupFile: string | null;
            loadedViaApi: boolean;
            saves: SatisfactorySavesResponse;
            error?: string;
          };
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error || `Save upload failed (HTTP ${xhr.status})`));
          }
        } catch {
          reject(new Error(`Save upload failed (HTTP ${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error('Network error while uploading .sav file.'));
      xhr.send(file);
    }),

  getSatisfactorySaveDownloadUrl: (id: string, saveName: string) =>
    `/api/instances/${encodeURIComponent(id)}/satisfactory/saves/${encodeURIComponent(saveName)}/download`,

  createSatisfactorySave: (id: string, saveName: string) =>
    request<{ created: { saveName: string }; saves: SatisfactorySavesResponse }>(
      `/api/instances/${encodeURIComponent(id)}/satisfactory/saves/create`,
      {
        method: 'POST',
        body: JSON.stringify({ saveName }),
      }
    ),

  loadSatisfactorySave: (id: string, saveName: string, enableAdvancedGameSettings = false) =>
    request<{ loaded: { saveName: string }; saves: SatisfactorySavesResponse }>(
      `/api/instances/${encodeURIComponent(id)}/satisfactory/saves/${encodeURIComponent(saveName)}/load`,
      {
        method: 'POST',
        body: JSON.stringify({ enableAdvancedGameSettings }),
      }
    ),

  switchSatisfactoryBranch: (id: string, payload: SatisfactoryBranchSwitchInput) =>
    request<SatisfactoryBranchSwitchResult>(`/api/instances/${encodeURIComponent(id)}/satisfactory/branch`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Palworld Deep Integration (v1.8.2: #118, #119, #120)
  getPalworldSettings: (id: string) =>
    request<PalworldSettingsResponse>(`/api/instances/${encodeURIComponent(id)}/palworld/settings`),

  savePalworldSettings: (id: string, payload: PalworldSettingsUpdateInput) =>
    request<PalworldSettingsResponse>(`/api/instances/${encodeURIComponent(id)}/palworld/settings`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  getPalworldLive: (id: string) =>
    request<PalworldLiveStatusResponse>(`/api/instances/${encodeURIComponent(id)}/palworld/live`),

  announcePalworld: (id: string, message: string) =>
    request<{ ok: boolean }>(`/api/instances/${encodeURIComponent(id)}/palworld/announce`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    }),

  kickPalworldPlayer: (id: string, userId: string, message?: string) =>
    request<{ ok: boolean }>(`/api/instances/${encodeURIComponent(id)}/palworld/kick`, {
      method: 'POST',
      body: JSON.stringify({ userId, message }),
    }),

  banPalworldPlayer: (id: string, userId: string, message?: string) =>
    request<{ ok: boolean }>(`/api/instances/${encodeURIComponent(id)}/palworld/ban`, {
      method: 'POST',
      body: JSON.stringify({ userId, message }),
    }),

  savePalworldWorld: (id: string) =>
    request<{ ok: boolean }>(`/api/instances/${encodeURIComponent(id)}/palworld/save`, {
      method: 'POST',
      body: '{}',
    }),

  shutdownPalworld: (id: string, waittimeSeconds: number, message?: string) =>
    request<{ ok: boolean; waittimeSeconds: number }>(`/api/instances/${encodeURIComponent(id)}/palworld/shutdown`, {
      method: 'POST',
      body: JSON.stringify({ waittimeSeconds, message }),
    }),

  getPalworldLocalSaves: (id: string) =>
    request<PalworldLocalSavesResponse>(`/api/instances/${encodeURIComponent(id)}/palworld/saves/local`),

  importPalworldSaveFolder: (id: string, payload: PalworldImportSaveInput) =>
    request<PalworldImportSaveResult>(`/api/instances/${encodeURIComponent(id)}/palworld/saves/import`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  importPalworldSaveZip: (
    id: string,
    file: File,
    dedicatedServerName?: string,
    onProgress?: (percent: number) => void
  ): Promise<PalworldImportSaveResult> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const params = new URLSearchParams({ filename: file.name });
      if (dedicatedServerName?.trim()) {
        params.set('dedicatedServerName', dedicatedServerName.trim());
      }
      xhr.open('POST', `/api/instances/${encodeURIComponent(id)}/palworld/saves/import-zip?${params.toString()}`);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onload = () => {
        try {
          const parsed = JSON.parse(xhr.responseText || '{}') as PalworldImportSaveResult & { error?: string };
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error || `ZIP save import failed (HTTP ${xhr.status})`));
          }
        } catch {
          reject(new Error(`ZIP save import failed (HTTP ${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error('Network error while uploading Palworld save ZIP.'));
      xhr.send(file);
    }),

  // ARK: Survival Ascended Deep Integration (v1.8.2: #124, #125, #126)
  getArkSettings: (id: string) => request<ArkSettingsResponse>(`/api/instances/${encodeURIComponent(id)}/ark/settings`),

  saveArkSettings: (id: string, payload: ArkSettingsUpdateInput) =>
    request<ArkSettingsResponse>(`/api/instances/${encodeURIComponent(id)}/ark/settings`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  getArkClusters: (id: string) =>
    request<{ clusters: ArkClusterSummary[] }>(`/api/instances/${encodeURIComponent(id)}/ark/clusters`),

  getArkMods: (id: string) => request<ArkModsResponse>(`/api/instances/${encodeURIComponent(id)}/ark/mods`),

  saveArkMods: (id: string, payload: ArkModsUpdateInput) =>
    request<ArkModsResponse>(`/api/instances/${encodeURIComponent(id)}/ark/mods`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  searchArkMods: (query: string, pageSize = 15) => {
    const params = new URLSearchParams({ q: query, pageSize: String(pageSize) });
    return request<{ query: string; results: ArkCurseForgeModSummary[] }>(`/api/ark/mods/search?${params.toString()}`);
  },

  // RimWorld Together Steam Workshop Mod Enforcement Manager
  resolveRimWorldWorkshop: (input: string) =>
    request<RimWorldResolveWorkshopResponse>('/api/rimworld/workshop/resolve', {
      method: 'POST',
      body: JSON.stringify({ input }),
    }),
  getRimWorldMods: (id: string) =>
    request<RimWorldModsResponse>(`/api/instances/${encodeURIComponent(id)}/rimworld/mods`),
  resolveInstanceRimWorldMods: (id: string, input: string) =>
    request<RimWorldResolveWorkshopResponse>(`/api/instances/${encodeURIComponent(id)}/rimworld/mods/resolve`, {
      method: 'POST',
      body: JSON.stringify({ input }),
    }),
  fetchMissingRimWorldMods: (id: string, workshopIds: string[]) =>
    request<RimWorldFetchMissingResponse>(`/api/instances/${encodeURIComponent(id)}/rimworld/mods/fetch-missing`, {
      method: 'POST',
      body: JSON.stringify({ workshopIds }),
    }),
  updateRimWorldMods: (id: string, payload: RimWorldUpdateModsRequest) =>
    request<RimWorldModsResponse>(`/api/instances/${encodeURIComponent(id)}/rimworld/mods`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  // Vintage Story Mods & ModDB Manager
  getVintageStoryModDbGameVersions: () => request<{ versions: string[] }>('/api/vintagestory/moddb/gameversions'),
  searchVintageStoryModDb: (params: { q?: string; gameVersion?: string; orderBy?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.gameVersion) qs.set('gameVersion', params.gameVersion);
    if (params.orderBy) qs.set('orderBy', params.orderBy);
    if (params.limit) qs.set('limit', String(params.limit));
    return request<{ mods: VintageStoryModDbSummary[] }>(`/api/vintagestory/moddb/search?${qs.toString()}`);
  },
  getVintageStoryModDbDetail: (modId: string | number) =>
    request<VintageStoryModDbDetail>(`/api/vintagestory/moddb/mods/${encodeURIComponent(String(modId))}`),
  getVintageStoryMods: (id: string) =>
    request<VintageStoryInstalledModsResponse>(`/api/instances/${encodeURIComponent(id)}/vintagestory/mods`),
  installVintageStoryMod: (id: string, payload: VintageStoryModDbInstallRequest) =>
    request<VintageStoryModInstallResult>(`/api/instances/${encodeURIComponent(id)}/vintagestory/mods/install`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  uploadVintageStoryMod: async (id: string, file: File): Promise<InstanceFileEntry> => {
    const params = new URLSearchParams({ filename: file.name });
    const res = await fetch(`/api/instances/${encodeURIComponent(id)}/vintagestory/mods/upload?${params.toString()}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `Upload failed (${res.status})`);
    }
    return data as InstanceFileEntry;
  },
  toggleVintageStoryMod: (id: string, filename: string) =>
    request<{ ok: boolean; filename: string; enabled: boolean }>(
      `/api/instances/${encodeURIComponent(id)}/vintagestory/mods/toggle`,
      {
        method: 'POST',
        body: JSON.stringify({ filename }),
      }
    ),
  deleteVintageStoryMod: (id: string, filename: string) =>
    request<{ ok: boolean }>(
      `/api/instances/${encodeURIComponent(id)}/vintagestory/mods?filename=${encodeURIComponent(filename)}`,
      { method: 'DELETE' }
    ),

  // Project Zomboid Steam Workshop Mod & Collection Manager
  resolveZomboidWorkshopStandalone: (input: string) =>
    request<ZomboidResolveWorkshopResponse>('/api/zomboid/workshop/resolve', {
      method: 'POST',
      body: JSON.stringify({ input }),
    }),
  getZomboidMods: (id: string) => request<ZomboidModsResponse>(`/api/instances/${encodeURIComponent(id)}/zomboid/mods`),
  resolveZomboidWorkshop: (id: string, input: string) =>
    request<ZomboidResolveWorkshopResponse>(`/api/instances/${encodeURIComponent(id)}/zomboid/mods/resolve`, {
      method: 'POST',
      body: JSON.stringify({ input }),
    }),
  fetchMissingZomboidMods: (id: string, workshopIds: string[]) =>
    request<ZomboidFetchMissingResponse>(`/api/instances/${encodeURIComponent(id)}/zomboid/mods/fetch-missing`, {
      method: 'POST',
      body: JSON.stringify({ workshopIds }),
    }),
  saveZomboidMods: (id: string, payload: ZomboidUpdateModsRequest) =>
    request<ZomboidModsResponse>(`/api/instances/${encodeURIComponent(id)}/zomboid/mods`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  // Windows Always-On Host: Sleep Guard (#95) & Desktop Toasts (#96)
  getSleepGuardStatus: () => request<SleepGuardStatus>('/api/host/sleep-guard'),
  sendTestToast: () =>
    request<WindowsToastTestResult>('/api/settings/toast/test', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  // Docker Engine / Docker Desktop Auto-Setup
  getDockerStatus: () => request<DockerReadinessStatus>('/api/system/docker/status'),
  startDockerRuntime: () =>
    request<DockerSetupActionResult>('/api/system/docker/start', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  installDockerRuntime: () =>
    request<DockerSetupActionResult>('/api/system/docker/install', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  fixDockerNetworking: () =>
    request<DockerSetupActionResult>('/api/system/docker/fix-networking', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getInstanceSchemaConfig: (id: string, fileId: string, options?: { revealSecrets?: boolean }) => {
    const query = options?.revealSecrets ? '?revealSecrets=true' : '';
    return request<SchemaConfigReadResponse>(
      `/api/instances/${encodeURIComponent(id)}/config/${encodeURIComponent(fileId)}${query}`
    );
  },

  updateInstanceSchemaConfig: (id: string, fileId: string, payload: SchemaConfigUpdateInput) =>
    request<SchemaConfigReadResponse>(`/api/instances/${encodeURIComponent(id)}/config/${encodeURIComponent(fileId)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  deleteInstance: (id: string) => request<{ ok: boolean }>(`/api/instances/${id}`, { method: 'DELETE' }),
};

export function formatRemaining(isoDate: string): string {
  const diffMin = Math.max(0, Math.round((new Date(isoDate).getTime() - Date.now()) / 60_000));
  if (diffMin >= 60) {
    const h = Math.floor(diffMin / 60);
    const m = diffMin % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  return `${diffMin}m`;
}

export function formatIdleLeaseBadge(
  inst: Pick<ServerInstance, 'activeLease' | 'config'>,
  template?: GameTemplate | null
): string | null {
  const lease = inst.activeLease;
  if (!lease) return null;
  if (lease.emptySince && lease.idleTimeoutMinutes > 0) {
    const deadlineMs = new Date(lease.emptySince).getTime() + lease.idleTimeoutMinutes * 60_000;
    const remMin = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 60_000));
    return remMin <= 0 ? 'Empty — stopping soon' : `Empty — stopping in ${remMin}m`;
  }
  const supportsCount =
    template?.query.protocol !== 'none' &&
    !(template?.query.protocol === 'satisfactory-api' && !String(inst.config.SATISFACTORY_API_TOKEN ?? '').trim());
  if (!supportsCount || lease.idleTimeoutMinutes <= 0) {
    return 'Temp boot — stops at nightly reboot';
  }
  return `Auto-stop: ${lease.idleTimeoutMinutes}m after empty`;
}

export function formatHostSourceLabel(source?: PublicHostSource): string {
  switch (source) {
    case 'duckdns':
    case 'detected_duckdns':
      return 'DuckDNS';
    case 'public_ip':
      return 'Public IP';
    case 'manual':
    case 'env':
      return 'Custom';
    case 'lan':
      return 'LAN';
    default:
      return 'Local';
  }
}
