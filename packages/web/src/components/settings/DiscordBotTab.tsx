import React, { useCallback, useEffect, useState } from 'react';
import {
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Inbox,
  LayoutGrid,
  Lock,
  Plug,
  Plus,
  RefreshCw,
  Send,
  Shield,
  Sparkles,
  Trash2,
  Unplug,
  X,
} from 'lucide-react';
import {
  DEFAULT_DISCORD_EVERYONE_PERMISSIONS,
  type DiscordCreateRequest,
  type DiscordDiscoveryStatus,
  type DiscordPermissionKey,
  type DiscordRolePermissionEntry,
  type DiscordRolePermissionFlags,
  type GameTemplate,
  type HostMetrics,
  type SystemSettings,
  type SystemSettingsResponse,
} from '@serverforge/shared';
import { api } from '../../api';
import { copyTextToClipboard } from '../../utils/clipboard';
import type { PushToastFn } from '../ToastStack';
import { ToggleSwitch } from '../ToggleSwitch';

interface DiscordBotTabProps {
  metrics: HostMetrics | null;
  settings: SystemSettingsResponse;
  discordStatus: DiscordDiscoveryStatus | null;
  onChange: (patch: Partial<SystemSettings>) => void;
  onSyncSavedSetting: (patch: Partial<SystemSettingsResponse>) => void;
  onDiscordStatusUpdated: (status: DiscordDiscoveryStatus) => void;
  onToast: PushToastFn;
}

const PERMISSION_COLUMNS: Array<{
  key: DiscordPermissionKey;
  label: string;
  hint: string;
}> = [
  { key: 'launch', label: 'Launch', hint: 'Boot offline servers from Launch Server or /server start' },
  { key: 'extend', label: 'Extend', hint: 'Extend empty-server idle grace timer (+30m / modal / /server extend)' },
  { key: 'create', label: 'Create', hint: 'Click Create New Server or run /server create (subject to guardrails)' },
  { key: 'stop', label: 'Stop', hint: 'Save & Stop running servers from Server Card or /server stop' },
  { key: 'flag', label: 'Flag', hint: 'Flag broken or misbehaving servers for Admin review' },
  {
    key: 'admin',
    label: 'Admin',
    hint: 'Full control: all permissions above + Backup, Broadcast, Whitelist, Approvals & Admin Hub',
  },
];

const SLASH_COMMANDS: Array<{
  cmd: string;
  desc: string;
  role: 'Everyone' | 'Launch' | 'Extend' | 'Stop' | 'Create' | 'Admin';
}> = [
  { cmd: '/server list', desc: 'List all Discord-enabled servers, join info & slots (private reply)', role: 'Everyone' },
  { cmd: '/server status <name>', desc: 'Check live players, memory & idle auto-shutdown state', role: 'Everyone' },
  {
    cmd: '/server guide <name>',
    desc: 'Show live status, copyable join address, modpack & game-specific connect steps',
    role: 'Everyone',
  },
  {
    cmd: '/server start <name> [idle_minutes]',
    desc: 'Boot a server (stays up while players are connected; auto-stops once empty)',
    role: 'Launch',
  },
  { cmd: '/server extend <name> [minutes]', desc: 'Add extra empty-server idle grace time (default +30m)', role: 'Extend' },
  { cmd: '/server stop <name>', desc: 'Gracefully save & stop a running server', role: 'Stop' },
  {
    cmd: '/server create <game> <name> [modpack]',
    desc: 'Instant-deploy with defaults or queue Admin approval (for authorized Create roles)',
    role: 'Create',
  },
  { cmd: '/server panel', desc: 'Post or re-anchor the updating App Splash Screen in this channel', role: 'Admin' },
  { cmd: '/server status-panel', desc: 'Post or refresh the buttonless Read-Only Status Embed in this channel', role: 'Admin' },
  { cmd: '/server admin-panel', desc: 'Post or re-anchor the unified Admin Control Hub in this channel', role: 'Admin' },
  { cmd: '/server backup <name> [note]', desc: 'Create a world backup snapshot ZIP from Discord', role: 'Admin' },
  { cmd: '/server say <name> <message>', desc: 'Broadcast an in-game announcement via RCON/REST', role: 'Admin' },
  { cmd: '/server whitelist <name> <action> [player]', desc: 'Add, remove, or list Minecraft whitelist players', role: 'Admin' },
];

export function DiscordBotTab({
  metrics,
  settings,
  discordStatus,
  onChange,
  onSyncSavedSetting,
  onDiscordStatusUpdated,
  onToast,
}: DiscordBotTabProps) {
  const isConnected = Boolean(discordStatus?.connected ?? metrics?.discordConnected);
  const hasGuilds = (discordStatus?.guilds.length ?? 0) > 0;

  const [tokenInput, setTokenInput] = useState(settings.discordBotToken ?? '');
  const [showToken, setShowToken] = useState(false);
  const [showWizard, setShowWizard] = useState(!isConnected || !hasGuilds);
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [syncingCommands, setSyncingCommands] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [postingPanel, setPostingPanel] = useState(false);
  const [postingReadOnly, setPostingReadOnly] = useState(false);
  const [selectedRoleToAdd, setSelectedRoleToAdd] = useState('');
  const [manualRoleId, setManualRoleId] = useState('');
  const [manualRoleName, setManualRoleName] = useState('');
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [catalogGames, setCatalogGames] = useState<GameTemplate[]>([]);
  const [deployedInstances, setDeployedInstances] = useState<Array<{ id: string; name: string; gameId: string }>>([]);
  const [createRequests, setCreateRequests] = useState<DiscordCreateRequest[]>([]);
  const [loadingRequests, setLoadingRequests] = useState(false);
  const [resolvingReqId, setResolvingReqId] = useState<string | null>(null);

  useEffect(() => {
    setTokenInput(settings.discordBotToken ?? '');
  }, [settings.discordBotToken]);

  // Keep wizard open while user still needs to connect or invite the bot
  useEffect(() => {
    if (!isConnected || !hasGuilds) {
      setShowWizard(true);
    }
  }, [isConnected, hasGuilds]);

  const loadCreateRequests = useCallback(async () => {
    setLoadingRequests(true);
    try {
      const res = await api.listDiscordRequests();
      setCreateRequests(res.requests ?? []);
    } catch {
      // non-fatal
    } finally {
      setLoadingRequests(false);
    }
  }, []);

  useEffect(() => {
    void api
      .getCatalog()
      .then((list) => setCatalogGames(list))
      .catch(() => {});
    void api
      .getInstances()
      .then((list) => setDeployedInstances(list.map((i) => ({ id: i.id, name: i.name, gameId: i.gameId }))))
      .catch(() => {});
    void loadCreateRequests();
  }, [loadCreateRequests]);

  const botTag = discordStatus?.botTag ?? metrics?.discordBotTag ?? null;
  const channels = discordStatus?.channels ?? [];
  const roles = discordStatus?.roles ?? [];
  const guilds = discordStatus?.guilds ?? [];
  const effectiveGuildId = settings.discordGuildId || discordStatus?.selectedGuildId || '';
  const effectiveAdminChannelId = settings.discordAdminChannelId || settings.discordNotifyChannelId || '';
  const selectedAppChannel = channels.find((c) => c.id === settings.discordStatusPanelChannelId);
  const allowedGamesList = settings.discordUserCreateAllowedGames ?? [];
  const pendingRequests = createRequests.filter((r) => r.status === 'pending');
  const resolvedRequests = createRequests.filter((r) => r.status !== 'pending');

  const everyonePerms: DiscordRolePermissionFlags =
    settings.discordEveryonePermissions ?? DEFAULT_DISCORD_EVERYONE_PERMISSIONS;
  const rolePermissions: DiscordRolePermissionEntry[] = settings.discordRolePermissions ?? [];
  const configuredRoleIds = new Set(rolePermissions.map((r) => r.roleId));
  const availableRolesToAdd = roles.filter((r) => !configuredRoleIds.has(r.id));
  const effectiveRoleToAdd = availableRolesToAdd.some((r) => r.id === selectedRoleToAdd)
    ? selectedRoleToAdd
    : (availableRolesToAdd[0]?.id ?? '');

  const toggleEveryonePermission = (key: DiscordPermissionKey) => {
    onChange({
      discordEveryonePermissions: {
        ...everyonePerms,
        [key]: !everyonePerms[key],
      },
    });
  };

  const toggleRolePermission = (roleId: string, key: DiscordPermissionKey) => {
    onChange({
      discordRolePermissions: rolePermissions.map((entry) =>
        entry.roleId === roleId
          ? {
              ...entry,
              permissions: {
                ...entry.permissions,
                [key]: !entry.permissions[key],
              },
            }
          : entry
      ),
    });
  };

  const handleAddRoleEntry = (roleId: string, roleName?: string) => {
    const cleanId = roleId.trim();
    if (!cleanId) return;
    if (rolePermissions.some((r) => r.roleId === cleanId)) {
      onToast('info', 'That Discord role is already in the permissions matrix.');
      return;
    }
    const cleanName = roleName?.trim();
    onChange({
      discordRolePermissions: [
        ...rolePermissions,
        {
          roleId: cleanId,
          ...(cleanName ? { roleName: cleanName } : {}),
          permissions: {
            launch: false,
            extend: false,
            create: true,
            stop: false,
            flag: false,
            admin: false,
          },
        },
      ],
    });
  };

  const handleRemoveRoleEntry = (roleId: string) => {
    onChange({
      discordRolePermissions: rolePermissions.filter((r) => r.roleId !== roleId),
    });
  };

  const toggleAllowedGame = (gameId: string) => {
    const exists = allowedGamesList.includes(gameId);
    const next = exists ? allowedGamesList.filter((g) => g !== gameId) : [...allowedGamesList, gameId];
    onChange({ discordUserCreateAllowedGames: next });
  };

  const handleApproveRequest = async (req: DiscordCreateRequest) => {
    setResolvingReqId(req.id);
    try {
      const res = await api.approveDiscordRequest(req.id);
      onToast('success', `Approved & created "${res.request.serverName}" (${res.request.gameName})!`);
      await loadCreateRequests();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Failed to approve request');
    } finally {
      setResolvingReqId(null);
    }
  };

  const handleDenyRequest = async (req: DiscordCreateRequest) => {
    setResolvingReqId(req.id);
    try {
      await api.denyDiscordRequest(req.id);
      onToast('info', `Denied request for "${req.serverName}".`);
      await loadCreateRequests();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Failed to deny request');
    } finally {
      setResolvingReqId(null);
    }
  };

  const refreshStatus = async (silent = false) => {
    setRefreshing(true);
    try {
      const st = await api.getDiscordStatus();
      onDiscordStatusUpdated(st);
      if (st.selectedGuildId && !settings.discordGuildId) {
        onChange({ discordGuildId: st.selectedGuildId });
      }
      if (!silent) {
        onToast(
          'info',
          st.connected
            ? `Refreshed: ${st.guilds.length} server(s), ${st.channels.length} channel(s), ${st.roles.length} role(s).`
            : 'Discord bot is currently offline.'
        );
      }
    } catch (err) {
      if (!silent) onToast('error', err instanceof Error ? err.message : 'Failed to refresh Discord status');
    } finally {
      setRefreshing(false);
    }
  };

  const handleConnect = async () => {
    setConnecting(true);
    setActionError(null);
    try {
      const trimmed = tokenInput.trim();
      const st = await api.connectDiscord(trimmed ? trimmed : undefined);
      onDiscordStatusUpdated(st);
      const patch: Partial<SystemSettingsResponse> = {};
      if (trimmed) {
        setTokenInput('');
        patch.discordBotToken = '';
        patch.hasDiscordBotToken = true;
      }
      if (st.selectedGuildId && !settings.discordGuildId) {
        patch.discordGuildId = st.selectedGuildId;
      }
      if (Object.keys(patch).length > 0) {
        onSyncSavedSetting(patch);
      }
      onToast('success', `Connected to Discord as ${st.botTag ?? 'bot'}!`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to connect Discord bot';
      setActionError(msg);
      onToast('error', msg);
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnect = async (clearToken: boolean) => {
    setDisconnecting(true);
    setActionError(null);
    try {
      const st = await api.disconnectDiscord(clearToken);
      onDiscordStatusUpdated(st);
      if (clearToken) {
        setTokenInput('');
        onSyncSavedSetting({
          discordBotToken: '',
          hasDiscordBotToken: false,
          discordBotTokenPreview: '',
        });
      }
      onToast('info', clearToken ? 'Disconnected Discord bot and cleared saved token.' : 'Disconnected Discord bot.');
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Disconnect failed');
    } finally {
      setDisconnecting(false);
    }
  };

  const handleSyncCommands = async () => {
    setSyncingCommands(true);
    try {
      const res = await api.syncDiscordCommands();
      onToast('success', `Slash commands synced (${res.scope}). They should appear in Discord immediately!`);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Failed to sync slash commands');
    } finally {
      setSyncingCommands(false);
    }
  };

  const [syncingAdminCards, setSyncingAdminCards] = useState(false);

  const handleSendTest = async () => {
    setSendingTest(true);
    try {
      const res = await api.sendDiscordTestMessage(effectiveAdminChannelId || undefined);
      onToast('success', `Test admin notice sent to ${res.channelName}!`);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Failed to send test admin notice');
    } finally {
      setSendingTest(false);
    }
  };

  const handleSyncAdminLogCards = async (repost = false) => {
    setSyncingAdminCards(true);
    try {
      const res = await api.syncDiscordAdminLogCards(effectiveAdminChannelId || undefined, repost);
      onSyncSavedSetting({
        discordAdminChannelId: res.channelId,
        discordNotifyChannelId: res.channelId,
        ...(res.messageId ? { discordAdminPanelMessageId: res.messageId } : {}),
      });
      await refreshStatus(true);
      const cleanupNote =
        res.cleanedLegacyCount && res.cleanedLegacyCount > 0
          ? ` Cleaned up ${res.cleanedLegacyCount} legacy log card(s).`
          : '';
      onToast(
        'success',
        `${res.updatedExisting ? 'Admin Control Hub refreshed in-place!' : 'Admin Control Hub posted!'}${cleanupNote}`
      );
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Failed to post Admin Control Hub');
    } finally {
      setSyncingAdminCards(false);
    }
  };

  const handlePostPanel = async (repost = false) => {
    setPostingPanel(true);
    try {
      const res = await api.postDiscordStatusPanel(settings.discordStatusPanelChannelId || undefined, repost);
      onSyncSavedSetting({
        discordStatusPanelChannelId: res.channelId,
        discordStatusPanelMessageId: res.messageId,
      });
      await refreshStatus(true);
      onToast(
        'success',
        res.updatedExisting ? 'App Splash Screen refreshed in-place!' : 'App Splash Screen posted!'
      );
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Failed to post App Splash Screen');
    } finally {
      setPostingPanel(false);
    }
  };

  const handlePostReadOnlyPanel = async (repost = false) => {
    setPostingReadOnly(true);
    try {
      const res = await api.postDiscordReadOnlyPanel(settings.discordReadOnlyStatusChannelId || undefined, repost);
      onSyncSavedSetting({
        discordReadOnlyStatusChannelId: res.channelId,
        discordReadOnlyStatusMessageId: res.messageId,
      });
      await refreshStatus(true);
      onToast(
        'success',
        res.updatedExisting ? 'Read-Only Status Embed refreshed in-place!' : 'Read-Only Status Embed posted!'
      );
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Failed to post Read-Only Status Embed');
    } finally {
      setPostingReadOnly(false);
    }
  };

  const handleCopyInvite = async () => {
    if (!discordStatus?.inviteUrl) return;
    const ok = await copyTextToClipboard(discordStatus.inviteUrl);
    if (ok) {
      setCopiedInvite(true);
      onToast('success', 'Bot invite URL copied to clipboard.');
      setTimeout(() => setCopiedInvite(false), 2000);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Panel 1: Bot Connection & Guided 3-Step Setup Wizard */}
      <section className="panel">
        <div className="panel-header" style={{ flexWrap: 'wrap', gap: 10 }}>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Bot size={16} /> Discord Bot Connection &amp; Guided Setup
          </h2>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className={`badge ${isConnected ? 'badge-running' : 'badge-stopped'}`}>
              <span className="badge-dot" />
              {isConnected ? `CONNECTED${botTag ? `: ${botTag}` : ''}` : 'OFFLINE'}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={refreshing}
              onClick={() => void refreshStatus(false)}
            >
              <RefreshCw size={12} className={refreshing ? 'spin' : ''} /> Refresh
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setShowWizard((v) => !v)}
            >
              {showWizard ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              {showWizard ? 'Hide Setup Guide' : 'Show Setup Guide'}
            </button>
          </div>
        </div>

        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {(actionError || discordStatus?.lastError) && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--radius-sm)',
                background: 'rgba(239, 68, 68, 0.12)',
                border: '1px solid rgba(239, 68, 68, 0.35)',
                color: '#fca5a5',
                fontSize: 13,
              }}
            >
              <strong>Discord Connection Error:</strong> {actionError ?? discordStatus?.lastError}
            </div>
          )}

          {showWizard && (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
                gap: 12,
                padding: 14,
                borderRadius: 'var(--radius-sm)',
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              {/* Step 1 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: 13 }}>
                  <span
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: '50%',
                      background: isConnected ? 'rgba(16, 185, 129, 0.2)' : 'rgba(99, 102, 241, 0.2)',
                      color: isConnected ? '#34d399' : '#a5b4fc',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 11.5,
                    }}
                  >
                    {isConnected ? <Check size={12} /> : '1'}
                  </span>
                  Create Bot in Discord Portal
                </div>
                <ol style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                  <li>Click <strong>New Application</strong> (name it <code className="mono">ServerForge</code>).</li>
                  <li>Open the <strong>Bot</strong> tab on the left sidebar.</li>
                  <li>Click <strong>Reset Token</strong> and copy your Bot Token.</li>
                  <li>No privileged intents needed — leave defaults as-is.</li>
                </ol>
                <a
                  href="https://discord.com/developers/applications"
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-sm"
                  style={{ alignSelf: 'flex-start', marginTop: 'auto', textDecoration: 'none' }}
                >
                  <ExternalLink size={12} /> Open Discord Developer Portal
                </a>
              </div>

              {/* Step 2 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: 13 }}>
                  <span
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: '50%',
                      background: isConnected ? 'rgba(16, 185, 129, 0.2)' : 'rgba(99, 102, 241, 0.2)',
                      color: isConnected ? '#34d399' : '#a5b4fc',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 11.5,
                    }}
                  >
                    {isConnected ? <Check size={12} /> : '2'}
                  </span>
                  Paste Token &amp; Connect Live
                </div>
                <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                  Paste your Bot Token below and click <strong>Connect Bot</strong>. ServerForge stores it securely in
                  SQLite, logs in immediately (no <code className="mono">.env</code> edit or restart), and generates your
                  1-click server invite link.
                </p>
                {isConnected && (
                  <div style={{ fontSize: 12.5, color: '#34d399', display: 'flex', alignItems: 'center', gap: 6, marginTop: 'auto' }}>
                    <CheckCircle2 size={14} /> Connected as <strong>{botTag}</strong>
                  </div>
                )}
              </div>

              {/* Step 3 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: 13 }}>
                  <span
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: '50%',
                      background: hasGuilds ? 'rgba(16, 185, 129, 0.2)' : 'rgba(99, 102, 241, 0.2)',
                      color: hasGuilds ? '#34d399' : '#a5b4fc',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 11.5,
                    }}
                  >
                    {hasGuilds ? <Check size={12} /> : '3'}
                  </span>
                  Invite Bot to Your Server
                </div>
                <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                  {discordStatus?.inviteUrl
                    ? 'Click below to invite your bot with all required permissions (Send Messages, Embed Links, Manage Messages, Read History, Threads). For private Admin Log channels, use "Invite with Private Channel Access".'
                    : 'Connect your bot in Step 2 first — your personalized 1-click Invite URL will appear right here.'}
                </p>
                {discordStatus?.inviteUrl && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 'auto' }}>
                    <a
                      href={discordStatus.inviteUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="btn btn-primary btn-sm"
                      style={{ textDecoration: 'none' }}
                    >
                      <ExternalLink size={12} /> Invite Bot (Standard)
                    </a>
                    {discordStatus.adminInviteUrl && (
                      <a
                        href={discordStatus.adminInviteUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="btn btn-sm"
                        style={{ textDecoration: 'none' }}
                        title="Grants Administrator so the bot can automatically view & post in private Admin Log channels without manual channel overrides."
                      >
                        <ExternalLink size={12} /> Private Channel Access
                      </a>
                    )}
                    <button type="button" className="btn btn-sm" onClick={() => void handleCopyInvite()}>
                      {copiedInvite ? <Check size={12} /> : <Copy size={12} />}
                      {copiedInvite ? 'Copied' : 'Copy Link'}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Token Input & Live Controls */}
          <div className="field full" style={{ marginBottom: 0 }}>
            <label htmlFor="set-discord-token">
              Discord Bot Token{' '}
              {discordStatus?.tokenSource === 'env' ? (
                <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(currently loaded from .env)</span>
              ) : settings.hasDiscordBotToken ? (
                <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                  (encrypted &amp; saved {settings.discordBotTokenPreview || '••••••••'})
                </span>
              ) : null}
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                id="set-discord-token"
                type={showToken ? 'text' : 'password'}
                className="input mono"
                style={{ flex: 1, minWidth: 240 }}
                value={tokenInput}
                onChange={(e) => {
                  setActionError(null);
                  setTokenInput(e.target.value);
                  onChange({ discordBotToken: e.target.value });
                }}
                placeholder={
                  discordStatus?.tokenSource === 'env'
                    ? 'Using DISCORD_TOKEN from .env (paste here to override)'
                    : settings.hasDiscordBotToken
                      ? `Saved (${settings.discordBotTokenPreview || '••••••••'}) — paste a new token to replace`
                      : 'Paste your Discord Bot Token from Discord Developer Portal'
                }
              />
              <button
                type="button"
                className="btn btn-sm"
                title={showToken ? 'Hide token' : 'Show token'}
                onClick={() => setShowToken((v) => !v)}
              >
                {showToken ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={connecting || (!tokenInput.trim() && !discordStatus?.hasToken)}
                onClick={() => void handleConnect()}
              >
                <Plug size={13} /> {connecting ? 'Connecting...' : isConnected ? 'Reconnect' : 'Connect Bot'}
              </button>
              {isConnected && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={syncingCommands}
                    onClick={() => void handleSyncCommands()}
                  >
                    <Sparkles size={13} /> {syncingCommands ? 'Syncing...' : 'Re-Sync Slash Commands'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={disconnecting}
                    onClick={() => void handleDisconnect(false)}
                  >
                    <Unplug size={13} /> {disconnecting ? 'Stopping...' : 'Disconnect'}
                  </button>
                </>
              )}
            </div>
            <span className="field-hint">
              Stored locally in ServerForge&apos;s SQLite database and automatically redacted from all diagnostic &amp; debug reports.
            </span>
          </div>
        </div>
      </section>

      {/* Panel 2 & 3: Two-Channel Setup + Role Permissions & Self-Service Guardrails */}
      <div className="settings-grid-two">
        {/* Left: Channel Architecture (Player App Channel, Admin Channel & Optional Read-Only Status Channel) */}
        <section className="panel">
          <div className="panel-header" style={{ flexWrap: 'wrap', gap: 8 }}>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <LayoutGrid size={16} /> Server &amp; Channel Setup
            </h2>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {discordStatus?.statusPanelActive && (
                <span className="badge badge-running">
                  <span className="badge-dot" /> SPLASH LIVE
                </span>
              )}
              {discordStatus?.readOnlyStatusActive && (
                <span className="badge badge-running">
                  <span className="badge-dot" /> READ-ONLY LIVE
                </span>
              )}
            </div>
          </div>
          <div className="panel-body">
            {isConnected && guilds.length === 0 && (
              <div
                style={{
                  marginBottom: 14,
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'rgba(245, 158, 11, 0.12)',
                  border: '1px solid rgba(245, 158, 11, 0.35)',
                  color: '#fcd34d',
                  fontSize: 12.5,
                }}
              >
                Your bot is online, but hasn&apos;t joined a Discord server yet. Click{' '}
                <strong>Invite Bot to Discord</strong> above, authorize your server, then click <strong>Refresh</strong>.
              </div>
            )}

            <div className="form-grid">
              {/* Discord Server (Guild) Picker */}
              <div className="field full">
                <label htmlFor="set-discord-guild">Discord Server (Guild)</label>
                {guilds.length > 0 ? (
                  <select
                    id="set-discord-guild"
                    className="select"
                    value={effectiveGuildId}
                    onChange={(e) => onChange({ discordGuildId: e.target.value })}
                  >
                    <option value="">All servers (global slash commands)</option>
                    {guilds.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                        {g.memberCount ? ` (${g.memberCount} members)` : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id="set-discord-guild"
                    className="input mono"
                    value={settings.discordGuildId}
                    onChange={(e) => onChange({ discordGuildId: e.target.value })}
                    placeholder="Auto-filled once bot joins your Discord server"
                  />
                )}
                <span className="field-hint">
                  Selecting your server makes <code className="mono">/server</code> slash commands appear instantly.
                </span>
              </div>

              {/* Channel 1: Player App Channel (Zero-Clutter Updating Splash Screen) */}
              <div className="field full">
                <label htmlFor="set-panel-channel">1. Player App Channel (Updating Splash Screen)</label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {channels.length > 0 ? (
                    <select
                      id="set-panel-channel"
                      className="select"
                      style={{ flex: '1 1 160px', minWidth: 0 }}
                      value={settings.discordStatusPanelChannelId}
                      onChange={(e) => onChange({ discordStatusPanelChannelId: e.target.value })}
                    >
                      <option value="">— Disabled (optional) —</option>
                      {channels.map((ch) => (
                        <option key={ch.id} value={ch.id} disabled={!ch.canSend}>
                          #{ch.name}
                          {ch.categoryName ? ` (${ch.categoryName})` : ''}
                          {!ch.canSend
                            ? ` [missing: ${ch.missingPermissions?.join(', ') || 'Send permission'}]`
                            : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="set-panel-channel"
                      className="input mono"
                      style={{ flex: '1 1 160px', minWidth: 0 }}
                      value={settings.discordStatusPanelChannelId}
                      onChange={(e) => onChange({ discordStatusPanelChannelId: e.target.value })}
                      placeholder="Channel ID for the persistent Player App Splash Screen"
                    />
                  )}
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!isConnected || postingPanel || !settings.discordStatusPanelChannelId}
                    onClick={() => void handlePostPanel(false)}
                  >
                    <LayoutGrid size={12} />{' '}
                    {postingPanel
                      ? 'Posting...'
                      : discordStatus?.statusPanelActive
                        ? 'Refresh Splash'
                        : 'Post Splash Screen'}
                  </button>
                  {discordStatus?.statusPanelActive && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!isConnected || postingPanel}
                      onClick={() => void handlePostPanel(true)}
                      title="Post a brand-new splash screen message in this channel"
                    >
                      Repost New
                    </button>
                  )}
                </div>
                <span className="field-hint">
                  Maintains a single auto-updating Splash Screen with a server selector and private ephemeral Server
                  Cards. Never receives crash, warning, or shutdown posts.
                </span>
                {selectedAppChannel && selectedAppChannel.everyoneCanSend === false && (
                  <div
                    style={{
                      marginTop: 6,
                      padding: '7px 10px',
                      borderRadius: 'var(--radius-sm)',
                      background: 'rgba(16, 185, 129, 0.12)',
                      border: '1px solid rgba(16, 185, 129, 0.3)',
                      color: '#6ee7b7',
                      fontSize: 12,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <Lock size={12} />
                    <span>
                      <strong>#{selectedAppChannel.name}</strong> is read-only for <code className="mono">@everyone</code>{' '}
                      — ideal zero-clutter App Channel setup.
                    </span>
                  </div>
                )}
                {selectedAppChannel && selectedAppChannel.everyoneCanSend === true && (
                  <div
                    style={{
                      marginTop: 6,
                      padding: '7px 10px',
                      borderRadius: 'var(--radius-sm)',
                      background: 'rgba(99, 102, 241, 0.12)',
                      border: '1px solid rgba(99, 102, 241, 0.3)',
                      color: '#c7d2fe',
                      fontSize: 12,
                    }}
                  >
                    <strong>Zero-clutter tip:</strong> Deny <em>Send Messages</em> for{' '}
                    <code className="mono">@everyone</code> on <strong>#{selectedAppChannel.name}</strong> so only the
                    updating Splash Screen stays visible. Members can still click buttons, pick servers, and run{' '}
                    <code className="mono">/server</code> commands.
                  </div>
                )}
              </div>

              {/* Channel 2: Optional Admin Channel & Categorized Feed */}
              <div
                className="field full"
                style={{
                  marginTop: 6,
                  paddingTop: 14,
                  borderTop: '1px solid var(--border-subtle)',
                }}
              >
                <label htmlFor="set-admin-channel">2. Optional Admin Channel (Admin Control Hub &amp; Alerts)</label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {channels.length > 0 ? (
                    <select
                      id="set-admin-channel"
                      className="select"
                      style={{ flex: '1 1 160px', minWidth: 0 }}
                      value={effectiveAdminChannelId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        onChange({
                          discordAdminChannelId: nextId,
                          discordNotifyChannelId: nextId,
                          ...(!effectiveAdminChannelId && nextId
                            ? {
                                discordAdminFeedPlayerActivity: true,
                                discordPlayerActivityEnabled: true,
                              }
                            : {}),
                        });
                      }}
                    >
                      <option value="">— Disabled (optional — never falls back to App Channel) —</option>
                      {channels.map((ch) => (
                        <option key={ch.id} value={ch.id} disabled={!ch.canSend}>
                          #{ch.name}
                          {ch.categoryName ? ` (${ch.categoryName})` : ''}
                          {!ch.canSend
                            ? ` [missing: ${ch.missingPermissions?.join(', ') || 'Send permission'}]`
                            : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="set-admin-channel"
                      className="input mono"
                      style={{ flex: '1 1 160px', minWidth: 0 }}
                      value={effectiveAdminChannelId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        onChange({
                          discordAdminChannelId: nextId,
                          discordNotifyChannelId: nextId,
                          ...(!effectiveAdminChannelId && nextId.trim()
                            ? {
                                discordAdminFeedPlayerActivity: true,
                                discordPlayerActivityEnabled: true,
                              }
                            : {}),
                        });
                      }}
                      placeholder="Optional private Admin Channel ID"
                    />
                  )}
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!isConnected || syncingAdminCards || !effectiveAdminChannelId}
                    onClick={() => void handleSyncAdminLogCards(false)}
                    title="Posts or refreshes the unified Admin Control Hub Splash Screen in your Admin Channel"
                  >
                    <LayoutGrid size={12} />{' '}
                    {syncingAdminCards
                      ? 'Syncing...'
                      : discordStatus?.adminPanelActive
                        ? 'Refresh Admin Hub'
                        : 'Post Admin Hub'}
                  </button>
                  {discordStatus?.adminPanelActive && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!isConnected || syncingAdminCards || !effectiveAdminChannelId}
                      onClick={() => void handleSyncAdminLogCards(true)}
                      title="Delete the old Admin Hub message and post a fresh one at the bottom"
                    >
                      Repost New
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!isConnected || sendingTest || !effectiveAdminChannelId}
                    onClick={() => void handleSendTest()}
                  >
                    <Send size={12} /> {sendingTest ? 'Sending...' : 'Send Test Notice'}
                  </button>
                </div>
                <span className="field-hint">
                  Maintains a unified Admin Control Hub Splash Screen with 1-click server buttons, visual flag, crash &amp;
                  RAM alerts, a private 4-tab Server Inspector (Overview, Logs, Console &amp; Controls), urgent alert
                  pings, and automatic post-reset re-anchoring. Leave unset to keep Discord silent for ops feeds.
                </span>
                {channels.some((c) => !c.canSend) && (discordStatus?.inviteUrl || discordStatus?.adminInviteUrl) && (
                  <div
                    className="alert alert-info"
                    style={{
                      marginTop: 8,
                      padding: '10px 12px',
                      fontSize: 12,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <span>
                      <strong>Missing channel permissions?</strong> Discord blocks bots from private Admin channels
                      until you either add the bot&apos;s role to that channel (
                      <em>Edit Channel → Permissions → Add Bot Role</em> with View Channel, Send Messages, Embed Links,
                      Read Message History) or re-authorize the bot below, then click <strong>Refresh</strong>.
                    </span>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {discordStatus.adminInviteUrl && (
                        <a
                          href={discordStatus.adminInviteUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="btn btn-primary btn-sm"
                          style={{ textDecoration: 'none' }}
                        >
                          <ExternalLink size={12} /> Grant Private Channel Access (Admin)
                        </a>
                      )}
                      {discordStatus.inviteUrl && (
                        <a
                          href={discordStatus.inviteUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="btn btn-sm"
                          style={{ textDecoration: 'none' }}
                        >
                          <ExternalLink size={12} /> Re-invite (Standard Permissions)
                        </a>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Admin Channel Event Feed Category Toggles */}
              <div
                className="field full"
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                  padding: 12,
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                  opacity: effectiveAdminChannelId ? 1 : 0.72,
                }}
              >
                <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                  Admin Channel Feed Categories
                  {!effectiveAdminChannelId && (
                    <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                      {' '}
                      (select an Admin Channel above to activate)
                    </span>
                  )}
                </div>

                <ToggleSwitch
                  id="toggle-admin-feed-player"
                  checked={settings.discordAdminFeedPlayerActivity}
                  label="Player Join & Leave Activity"
                  description="Posts real-time player joins/leaves detected via RCON, query polling, count deltas, and console log hooks."
                  onChange={(checked) =>
                    onChange({
                      discordAdminFeedPlayerActivity: checked,
                      discordPlayerActivityEnabled: checked,
                    })
                  }
                />

                <ToggleSwitch
                  id="toggle-admin-feed-audit"
                  checked={settings.discordAdminFeedServerAudit}
                  label="Server Start / Stop & User Audit"
                  description="Logs who started, stopped, extended idle grace, promoted to permanent, or created servers."
                  onChange={(checked) => onChange({ discordAdminFeedServerAudit: checked })}
                />

                <ToggleSwitch
                  id="toggle-admin-feed-crashes"
                  checked={settings.discordAdminFeedCrashes}
                  label="Crashes & Idle Auto-Shutdowns"
                  description="Posts unexpected server crashes, exit codes, and empty-server idle auto-stop notices."
                  onChange={(checked) => onChange({ discordAdminFeedCrashes: checked })}
                />

                <ToggleSwitch
                  id="toggle-admin-feed-security"
                  checked={settings.discordAdminFeedSecurityMaintenance}
                  label="Security Alerts & Maintenance / Reboots"
                  description="Posts login lockouts, new dashboard logins, nightly reboot windows, and self-update completions."
                  onChange={(checked) =>
                    onChange({
                      discordAdminFeedSecurityMaintenance: checked,
                      discordSecurityAlertsEnabled: checked,
                    })
                  }
                />
              </div>

              {/* Channel 3: Optional Read-Only Status Channel (Buttonless Live Embed) (#245) */}
              <div
                className="field full"
                style={{
                  marginTop: 6,
                  paddingTop: 14,
                  borderTop: '1px solid var(--border-subtle)',
                }}
              >
                <label htmlFor="set-readonly-channel">3. Optional Read-Only Status Channel (Buttonless Live Embed)</label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {channels.length > 0 ? (
                    <select
                      id="set-readonly-channel"
                      className="select"
                      style={{ flex: '1 1 160px', minWidth: 0 }}
                      value={settings.discordReadOnlyStatusChannelId}
                      onChange={(e) => onChange({ discordReadOnlyStatusChannelId: e.target.value })}
                    >
                      <option value="">— Disabled (optional) —</option>
                      {channels.map((ch) => (
                        <option key={`ro-${ch.id}`} value={ch.id} disabled={!ch.canSend}>
                          #{ch.name}
                          {ch.categoryName ? ` (${ch.categoryName})` : ''}
                          {!ch.canSend
                            ? ` [missing: ${ch.missingPermissions?.join(', ') || 'Send permission'}]`
                            : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="set-readonly-channel"
                      className="input mono"
                      style={{ flex: '1 1 160px', minWidth: 0 }}
                      value={settings.discordReadOnlyStatusChannelId}
                      onChange={(e) => onChange({ discordReadOnlyStatusChannelId: e.target.value })}
                      placeholder="Optional Read-Only Status Channel ID"
                    />
                  )}
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!isConnected || postingReadOnly || !settings.discordReadOnlyStatusChannelId}
                    onClick={() => void handlePostReadOnlyPanel(false)}
                  >
                    <LayoutGrid size={12} />{' '}
                    {postingReadOnly
                      ? 'Posting...'
                      : discordStatus?.readOnlyStatusActive
                        ? 'Refresh Status'
                        : 'Post Read-Only Status'}
                  </button>
                  {discordStatus?.readOnlyStatusActive && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!isConnected || postingReadOnly || !settings.discordReadOnlyStatusChannelId}
                      onClick={() => void handlePostReadOnlyPanel(true)}
                      title="Post a fresh buttonless Read-Only Status Embed in this channel"
                    >
                      Repost New
                    </button>
                  )}
                </div>
                <span className="field-hint">
                  Maintains a single auto-updating, strictly buttonless live server status &amp; join-address embed for
                  public channels where members should only view live status without interacting.
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* Right: Role Permissions Matrix & Self-Service Creation Guardrails */}
        <section className="panel">
          <div className="panel-header">
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Shield size={16} /> Role Permissions &amp; Self-Service Creation
            </h2>
          </div>
          <div className="panel-body">
            <p className="settings-card-desc">
              Link Discord roles (such as <code className="mono">@Server Forger</code>) directly to ServerForge
              actions. Permissions are additive across <code className="mono">@everyone</code> and every role a member
              holds. Viewing the Hub, clicking <strong>Refresh</strong>, and opening <strong>How to Connect</strong>{' '}
              are always open to channel members. Discord Server Administrators always have full Admin access.
            </p>

            <div className="table-scroll">
              <table className="discord-perm-matrix" aria-label="Discord role permissions matrix">
                <thead>
                  <tr>
                    <th>Discord Role</th>
                    {PERMISSION_COLUMNS.map((col) => (
                      <th key={col.key} title={col.hint}>
                        {col.label}
                      </th>
                    ))}
                    <th style={{ width: 38 }} aria-label="Remove role" />
                  </tr>
                </thead>
                <tbody>
                  <tr className="discord-perm-everyone-row">
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600 }}>
                        <span
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: '50%',
                            background: '#818cf8',
                            display: 'inline-block',
                            flexShrink: 0,
                          }}
                        />
                        <span>@everyone</span>
                        <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-muted)' }}>(Default)</span>
                      </div>
                    </td>
                    {PERMISSION_COLUMNS.map((col) => {
                      const isLockedByAdmin = col.key !== 'admin' && everyonePerms.admin;
                      const checked = isLockedByAdmin || Boolean(everyonePerms[col.key]);
                      return (
                        <td key={`everyone-${col.key}`} className="discord-perm-cell">
                          <input
                            type="checkbox"
                            aria-label={`@everyone ${col.label}`}
                            title={isLockedByAdmin ? 'Included in Admin' : col.hint}
                            checked={checked}
                            disabled={isLockedByAdmin}
                            onChange={() => toggleEveryonePermission(col.key)}
                          />
                        </td>
                      );
                    })}
                    <td className="discord-perm-cell" />
                  </tr>

                  {rolePermissions.map((entry) => {
                    const liveRole = roles.find((r) => r.id === entry.roleId);
                    const displayName = liveRole?.name ?? entry.roleName ?? entry.roleId;
                    const colorHex = liveRole?.colorHex ?? '#94a3b8';
                    return (
                      <tr key={entry.roleId}>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                            <span
                              style={{
                                width: 8,
                                height: 8,
                                borderRadius: '50%',
                                background: colorHex,
                                display: 'inline-block',
                                flexShrink: 0,
                              }}
                            />
                            <span style={{ fontWeight: 500 }}>
                              {liveRole || entry.roleName ? `@${displayName}` : displayName}
                            </span>
                            {!liveRole && (
                              <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                {entry.roleName ? `(${entry.roleId})` : '(ID)'}
                              </span>
                            )}
                          </div>
                        </td>
                        {PERMISSION_COLUMNS.map((col) => {
                          const isLockedByAdmin = col.key !== 'admin' && entry.permissions.admin;
                          const checked = isLockedByAdmin || Boolean(entry.permissions[col.key]);
                          return (
                            <td key={`${entry.roleId}-${col.key}`} className="discord-perm-cell">
                              <input
                                type="checkbox"
                                aria-label={`${displayName} ${col.label}`}
                                title={isLockedByAdmin ? 'Included in Admin' : col.hint}
                                checked={checked}
                                disabled={isLockedByAdmin}
                                onChange={() => toggleRolePermission(entry.roleId, col.key)}
                              />
                            </td>
                          );
                        })}
                        <td className="discord-perm-cell">
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ padding: '3px 6px' }}
                            title={`Remove @${displayName} from permissions matrix`}
                            aria-label={`Remove ${displayName}`}
                            onClick={() => handleRemoveRoleEntry(entry.roleId)}
                          >
                            <Trash2 size={12} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {rolePermissions.length === 0 && (
              <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text-muted)' }}>
                No custom Discord roles linked yet. Add a role below (e.g. <code className="mono">@Server Forger</code>)
                to grant <strong>Create</strong>, <strong>Stop</strong>, or <strong>Admin</strong> permissions.
              </div>
            )}

            {/* Add Discord Role from Guild Discovery */}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12, alignItems: 'center' }}>
              {roles.length > 0 ? (
                availableRolesToAdd.length > 0 ? (
                  <>
                    <select
                      aria-label="Select Discord role to add"
                      className="select"
                      style={{ flex: '1 1 200px', minWidth: 0 }}
                      value={effectiveRoleToAdd}
                      onChange={(e) => setSelectedRoleToAdd(e.target.value)}
                    >
                      {availableRolesToAdd.map((role) => (
                        <option key={role.id} value={role.id}>
                          @{role.name}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={!effectiveRoleToAdd}
                      onClick={() => {
                        const match = availableRolesToAdd.find((r) => r.id === effectiveRoleToAdd);
                        if (match) {
                          handleAddRoleEntry(match.id, match.name);
                          setSelectedRoleToAdd('');
                        }
                      }}
                    >
                      <Plus size={13} /> Add Role
                    </button>
                  </>
                ) : (
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    All non-managed Discord roles from your server are already in the matrix.
                  </span>
                )
              ) : (
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  Connect &amp; invite your bot to pick Discord roles from a dropdown, or add a Role ID manually below.
                </span>
              )}
            </div>

            <details style={{ marginTop: 10, fontSize: 12.5, color: 'var(--text-secondary)' }}>
              <summary style={{ cursor: 'pointer', color: 'var(--text-muted)' }}>Add Role by Raw ID</summary>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                <input
                  className="input mono"
                  style={{ flex: '1 1 170px', minWidth: 0 }}
                  value={manualRoleId}
                  onChange={(e) => setManualRoleId(e.target.value)}
                  placeholder="Discord Role ID (e.g. 123456789012345678)"
                />
                <input
                  className="input"
                  style={{ flex: '1 1 140px', minWidth: 0 }}
                  value={manualRoleName}
                  onChange={(e) => setManualRoleName(e.target.value)}
                  placeholder="Label (optional, e.g. Server Forger)"
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!manualRoleId.trim()}
                  onClick={() => {
                    const cleanId = manualRoleId.trim();
                    if (!cleanId) return;
                    handleAddRoleEntry(cleanId, manualRoleName.trim() || undefined);
                    setManualRoleId('');
                    setManualRoleName('');
                  }}
                >
                  <Plus size={12} /> Add ID
                </button>
              </div>
            </details>

            {/* Self-Service Server Creation Guardrails & Restricted Servers (#46, #221, #222, #223) */}
            <div
              style={{
                marginTop: 18,
                paddingTop: 16,
                borderTop: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
              }}
            >
              <div style={{ fontSize: 13, fontWeight: 600 }}>Self-Service Creation Limits &amp; Approval Policy</div>

              <ToggleSwitch
                id="toggle-user-first-create"
                checked={settings.discordAllowUserFirstCreate}
                label="Allow Self-Service Instant Deploy & Auto-Boot"
                description="Roles with Create permission above can instantly deploy & auto-boot new servers using game defaults. Turn off to route all non-admin creations to Admin Approval."
                onChange={(checked) => onChange({ discordAllowUserFirstCreate: checked })}
              />

              <ToggleSwitch
                id="toggle-duplicate-approval"
                checked={settings.discordRequireApprovalForDuplicates !== false}
                label="Require Admin Approval for Duplicate Games"
                description="When enabled, requesting another server of a game that already exists always routes to Admin Approval (even with default settings) and shows a 1-click Open Existing Server shortcut."
                onChange={(checked) => onChange({ discordRequireApprovalForDuplicates: checked })}
              />

              <div className="form-grid" style={{ marginBottom: 0 }}>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label htmlFor="set-discord-min-ram">Discord User Min RAM (GB)</label>
                  <input
                    id="set-discord-min-ram"
                    type="number"
                    min={1}
                    max={64}
                    className="input mono"
                    value={settings.discordUserMinRamGb ?? 2}
                    onChange={(e) => {
                      const nextMin = Math.max(1, Math.min(64, Math.round(Number(e.target.value) || 2)));
                      const curMax = settings.discordUserMaxRamGb ?? 32;
                      onChange({
                        discordUserMinRamGb: nextMin,
                        ...(nextMin > curMax ? { discordUserMaxRamGb: nextMin } : {}),
                      });
                    }}
                  />
                  <span className="field-hint">Lowest RAM choice in Discord&apos;s RAM dropdown (default 2 GB).</span>
                </div>

                <div className="field" style={{ marginBottom: 0 }}>
                  <label htmlFor="set-discord-max-ram">Discord User Max RAM (GB)</label>
                  <input
                    id="set-discord-max-ram"
                    type="number"
                    min={2}
                    max={128}
                    className="input mono"
                    value={settings.discordUserMaxRamGb ?? 32}
                    onChange={(e) => {
                      const nextMax = Math.max(2, Math.min(128, Math.round(Number(e.target.value) || 32)));
                      const curMin = settings.discordUserMinRamGb ?? 2;
                      onChange({
                        discordUserMaxRamGb: nextMax,
                        ...(nextMax < curMin ? { discordUserMinRamGb: nextMax } : {}),
                      });
                    }}
                  />
                  <span className="field-hint">
                    Highest RAM choice for non-admins (default 32 GB; selections above a game&apos;s Recommended RAM require Admin Approval).
                  </span>
                </div>

                <div className="field" style={{ marginBottom: 0 }}>
                  <label htmlFor="set-discord-online-threshold">Require Approval When Online Servers ≥</label>
                  <input
                    id="set-discord-online-threshold"
                    type="number"
                    min={1}
                    max={20}
                    className="input mono"
                    value={settings.discordApprovalOnlineServerThreshold ?? 2}
                    onChange={(e) =>
                      onChange({
                        discordApprovalOnlineServerThreshold: Math.max(
                          1,
                          Math.min(20, Math.round(Number(e.target.value) || 2))
                        ),
                      })
                    }
                  />
                  <span className="field-hint">
                    Routes new non-admin server creations to Admin Approval once this many servers are already running.
                  </span>
                </div>

                <div className="field" style={{ marginBottom: 0 }}>
                  <label htmlFor="set-discord-request-cooldown">Approval Request Timeout (Minutes, after 3 requests)</label>
                  <input
                    id="set-discord-request-cooldown"
                    type="number"
                    min={0}
                    max={1440}
                    className="input mono"
                    value={settings.discordRequestCooldownMinutes ?? 5}
                    onChange={(e) =>
                      onChange({
                        discordRequestCooldownMinutes: Math.max(
                          0,
                          Math.min(1440, Math.round(Number(e.target.value) || 0))
                        ),
                      })
                    }
                  />
                  <span className="field-hint">
                    After a non-admin submits 3 server creation requests, they must wait this many minutes before requesting another (default 5 min, 0 = disabled, Admins bypass).
                  </span>
                </div>

                <div className="field" style={{ marginBottom: 0 }}>
                  <label htmlFor="set-user-create-min-disk">Minimum Free Disk Space Guardrail (GB)</label>
                  <input
                    id="set-user-create-min-disk"
                    type="number"
                    min={0}
                    max={5000}
                    className="input mono"
                    value={settings.discordUserCreateMinFreeDiskGb}
                    onChange={(e) =>
                      onChange({
                        discordUserCreateMinFreeDiskGb: Math.max(0, Math.min(5000, Number(e.target.value) || 0)),
                      })
                    }
                  />
                  <span className="field-hint">
                    Blocks non-admin instant deploys if free disk drops below this threshold (0 = disabled).
                  </span>
                </div>
              </div>

              {/* Restricted Servers List (Admin-Only in Discord) (#221) */}
              {deployedInstances.length > 0 && (() => {
                const restrictedList = settings.discordRestrictedInstanceIds ?? [];
                const toggleRestricted = (instId: string) => {
                  const next = restrictedList.includes(instId)
                    ? restrictedList.filter((id) => id !== instId)
                    : [...restrictedList, instId];
                  onChange({ discordRestrictedInstanceIds: next });
                };
                return (
                  <div
                    style={{
                      paddingTop: 12,
                      borderTop: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        marginBottom: 6,
                      }}
                    >
                      <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                        Restricted Servers{' '}
                        <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                          (Admin-Only in Discord — {restrictedList.length} restricted)
                        </span>
                      </span>
                      {restrictedList.length > 0 && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ padding: '2px 8px', fontSize: 11.5 }}
                          onClick={() => onChange({ discordRestrictedInstanceIds: [] })}
                        >
                          Clear Restricted List
                        </button>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>
                      Select any server below to hide it from the public Splash Screen and block non-Admin Discord
                      members from launching or controlling it.
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {deployedInstances.map((inst) => {
                        const restricted = restrictedList.includes(inst.id);
                        return (
                          <button
                            key={`restrict-${inst.id}`}
                            type="button"
                            onClick={() => toggleRestricted(inst.id)}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                              padding: '4px 9px',
                              borderRadius: 999,
                              fontSize: 12,
                              cursor: 'pointer',
                              border: restricted
                                ? '1px solid rgba(239, 68, 68, 0.7)'
                                : '1px solid var(--border-subtle)',
                              background: restricted ? 'rgba(239, 68, 68, 0.16)' : 'var(--bg-elevated)',
                              color: restricted ? '#fca5a5' : 'var(--text-secondary)',
                            }}
                          >
                            {inst.name}
                            {restricted && <Check size={11} />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}

              {catalogGames.length > 0 && (
                <div>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      marginBottom: 8,
                    }}
                  >
                    <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                      Allowed Games for Non-Admin Instant Deploy{' '}
                      <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                        ({allowedGamesList.length === 0 ? 'All Games' : `${allowedGamesList.length} selected`})
                      </span>
                    </span>
                    {allowedGamesList.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ padding: '2px 8px', fontSize: 11.5 }}
                        onClick={() => onChange({ discordUserCreateAllowedGames: [] })}
                      >
                        Allow All Games
                      </button>
                    )}
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {catalogGames.map((game) => {
                      const active = allowedGamesList.includes(game.id);
                      return (
                        <button
                          key={`allow-game-${game.id}`}
                          type="button"
                          onClick={() => toggleAllowedGame(game.id)}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            padding: '4px 9px',
                            borderRadius: 999,
                            fontSize: 12,
                            cursor: 'pointer',
                            border: active ? '1px solid var(--accent)' : '1px solid var(--border-subtle)',
                            background: active ? 'rgba(99, 102, 241, 0.2)' : 'var(--bg-elevated)',
                            color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                          }}
                        >
                          {game.name}
                          {active && <Check size={11} />}
                        </button>
                      );
                    })}
                  </div>
                  <span className="field-hint" style={{ display: 'block', marginTop: 6 }}>
                    Leave unselected to allow all catalog games for first-of-type deploys, or pick an explicit allowlist.
                  </span>
                </div>
              )}
            </div>
          </div>
        </section>
      </div>

      {/* Panel 4: Pending Discord Server Creation Requests (#87) */}
      <section className="panel">
        <div className="panel-header" style={{ flexWrap: 'wrap', gap: 10 }}>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Inbox size={16} /> Discord Server Creation Approval Queue
            {pendingRequests.length > 0 && (
              <span className="badge badge-warning">{pendingRequests.length} PENDING</span>
            )}
          </h2>
          <button
            type="button"
            className="btn btn-sm"
            disabled={loadingRequests}
            onClick={() => void loadCreateRequests()}
          >
            <RefreshCw size={12} className={loadingRequests ? 'spin' : ''} /> Refresh Queue
          </button>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {pendingRequests.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              No pending server creation requests. When non-admin Discord members request a duplicate server or
              restricted game, approval cards appear right here and in your Admin Channel.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {pendingRequests.map((req) => {
                const busy = resolvingReqId === req.id;
                const modpackVal = String(
                  req.config.CF_SLUG || req.config.CF_PAGE_URL || req.config.MODRINTH_MODPACK || ''
                ).trim();
                const reasonLabel =
                  req.reason === 'duplicate_game'
                    ? 'Duplicate game'
                    : req.reason === 'restricted_game'
                      ? 'Restricted game'
                      : req.reason === 'self_service_disabled'
                        ? 'Self-service disabled'
                        : 'Requires Admin approval';
                return (
                  <div
                    key={req.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      flexWrap: 'wrap',
                      padding: '12px 14px',
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--bg-elevated)',
                      border: '1px solid rgba(245, 158, 11, 0.3)',
                    }}
                  >
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 220, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 13.5 }}>{req.serverName}</strong>
                        <span className="badge">{req.gameName}</span>
                        {modpackVal && (
                          <span style={{ fontSize: 12, color: '#a5b4fc' }}>Modpack: {modpackVal}</span>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        Requested by <strong>{req.requestedBy}</strong> ·{' '}
                        {new Date(req.createdAt).toLocaleString()} · {reasonLabel}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={resolvingReqId !== null}
                        onClick={() => void handleApproveRequest(req)}
                      >
                        <Check size={13} /> {busy ? 'Working...' : 'Approve & Create'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={resolvingReqId !== null}
                        onClick={() => void handleDenyRequest(req)}
                      >
                        <X size={13} /> Deny
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {resolvedRequests.length > 0 && (
            <details style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
              <summary style={{ cursor: 'pointer', color: 'var(--text-muted)' }}>
                Recent resolved requests ({resolvedRequests.length})
              </summary>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                {resolvedRequests.slice(0, 10).map((req) => (
                  <div
                    key={req.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                      padding: '8px 10px',
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border-subtle)',
                      fontSize: 12,
                    }}
                  >
                    <div>
                      <strong>{req.serverName}</strong> ({req.gameName}) — requested by {req.requestedBy}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span
                        className={`badge ${req.status === 'approved' ? 'badge-running' : 'badge-stopped'}`}
                      >
                        {req.status.toUpperCase()}
                      </span>
                      {req.resolvedBy && (
                        <span style={{ color: 'var(--text-muted)' }}>by {req.resolvedBy}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      </section>

      {/* Panel 5: Expanded Slash Commands Reference */}
      <section className="panel">
        <div className="panel-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Sparkles size={16} /> Available Slash Commands
          </h2>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            {SLASH_COMMANDS.length} commands · all replies are private (ephemeral)
          </span>
        </div>
        <div className="panel-body">
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))',
              gap: 10,
            }}
          >
            {SLASH_COMMANDS.map((item) => (
              <div
                key={item.cmd}
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <code className="mono" style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>
                    {item.cmd}
                  </code>
                  <span
                    style={{
                      fontSize: 10.5,
                      fontWeight: 600,
                      padding: '2px 7px',
                      borderRadius: 999,
                      whiteSpace: 'nowrap',
                      background:
                        item.role === 'Admin'
                          ? 'rgba(245, 158, 11, 0.16)'
                          : item.role === 'Create' || item.role === 'Stop'
                            ? 'rgba(99, 102, 241, 0.18)'
                            : item.role === 'Launch' || item.role === 'Extend'
                              ? 'rgba(16, 185, 129, 0.16)'
                              : 'rgba(148, 163, 184, 0.16)',
                      color:
                        item.role === 'Admin'
                          ? '#fcd34d'
                          : item.role === 'Create' || item.role === 'Stop'
                            ? '#a5b4fc'
                            : item.role === 'Launch' || item.role === 'Extend'
                              ? '#6ee7b7'
                              : 'var(--text-secondary)',
                    }}
                  >
                    {item.role}
                  </span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{item.desc}</div>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
