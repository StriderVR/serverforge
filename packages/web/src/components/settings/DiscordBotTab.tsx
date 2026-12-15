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
  Sliders,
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

type DiscordSubTab = 'roles' | 'channels' | 'guardrails' | 'approvals';
type TesterAction = 'launch' | 'create' | 'refresh' | 'page' | 'slash_list';
type CommandRoleFilter = 'All' | 'Any Role' | 'Launch' | 'Extend' | 'Create' | 'Stop' | 'Admin';

const PERMISSION_COLUMNS: Array<{
  key: DiscordPermissionKey;
  label: string;
  hint: string;
}> = [
  { key: 'launch', label: 'Launch', hint: 'Open Launch Server & boot offline servers or /server start' },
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
  role: Exclude<CommandRoleFilter, 'All'>;
}> = [
  {
    cmd: '/server list',
    desc: 'List all Discord-enabled servers, join info & slots (private reply)',
    role: 'Any Role',
  },
  {
    cmd: '/server status <name>',
    desc: 'Check live players, memory & idle auto-shutdown state',
    role: 'Any Role',
  },
  {
    cmd: '/server guide <name>',
    desc: 'Show live status, copyable join address, modpack & game-specific connect steps',
    role: 'Any Role',
  },
  {
    cmd: '/server start <name> [idle_minutes]',
    desc: 'Boot a server (stays up while players are connected; auto-stops once empty)',
    role: 'Launch',
  },
  {
    cmd: '/server extend <name> [minutes]',
    desc: 'Add extra empty-server idle grace time (default +30m)',
    role: 'Extend',
  },
  {
    cmd: '/server stop <name>',
    desc: 'Gracefully save & stop a running server',
    role: 'Stop',
  },
  {
    cmd: '/server create <game> <name> [modpack]',
    desc: 'Instant-deploy with defaults or queue Admin approval (for authorized Create roles)',
    role: 'Create',
  },
  {
    cmd: '/server panel',
    desc: 'Post or re-anchor the updating App Splash Screen in this channel',
    role: 'Admin',
  },
  {
    cmd: '/server status-panel',
    desc: 'Post or refresh the buttonless Read-Only Status Embed in this channel',
    role: 'Admin',
  },
  {
    cmd: '/server admin-panel',
    desc: 'Post or re-anchor the unified Admin Control Hub in this channel',
    role: 'Admin',
  },
  {
    cmd: '/server backup <name> [note]',
    desc: 'Create a world backup snapshot ZIP from Discord',
    role: 'Admin',
  },
  {
    cmd: '/server say <name> <message>',
    desc: 'Broadcast an in-game announcement via RCON/REST',
    role: 'Admin',
  },
  {
    cmd: '/server whitelist <name> <action> [player]',
    desc: 'Add, remove, or list Minecraft whitelist players',
    role: 'Admin',
  },
];

const COMMAND_FILTERS: CommandRoleFilter[] = [
  'All',
  'Any Role',
  'Launch',
  'Extend',
  'Create',
  'Stop',
  'Admin',
];

function hasAnyPermFlag(perms: DiscordRolePermissionFlags): boolean {
  return Boolean(
    perms.admin || perms.launch || perms.extend || perms.create || perms.stop || perms.flag
  );
}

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
  const [activeSubTab, setActiveSubTab] = useState<DiscordSubTab>('roles');
  const [testerActorKey, setTesterActorKey] = useState<string>('none');
  const [testerAction, setTesterAction] = useState<TesterAction>('launch');
  const [cmdFilter, setCmdFilter] = useState<CommandRoleFilter>('All');

  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [syncingCommands, setSyncingCommands] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [postingPanel, setPostingPanel] = useState(false);
  const [postingReadOnly, setPostingReadOnly] = useState(false);
  const [syncingAdminCards, setSyncingAdminCards] = useState(false);
  const [selectedRoleToAdd, setSelectedRoleToAdd] = useState('');
  const [manualRoleId, setManualRoleId] = useState('');
  const [manualRoleName, setManualRoleName] = useState('');
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [catalogGames, setCatalogGames] = useState<GameTemplate[]>([]);
  const [deployedInstances, setDeployedInstances] = useState<
    Array<{ id: string; name: string; gameId: string; status: string }>
  >([]);
  const [createRequests, setCreateRequests] = useState<DiscordCreateRequest[]>([]);
  const [loadingRequests, setLoadingRequests] = useState(false);
  const [resolvingReqId, setResolvingReqId] = useState<string | null>(null);

  useEffect(() => {
    setTokenInput(settings.discordBotToken ?? '');
  }, [settings.discordBotToken]);

  // Keep Setup & Token drawer open while user still needs to connect or invite the bot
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
      .then((list) =>
        setDeployedInstances(
          list.map((i) => ({ id: i.id, name: i.name, gameId: i.gameId, status: i.status }))
        )
      )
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
  const everyoneHasAnyPerm = hasAnyPermFlag(everyonePerms);
  const rolePermissions: DiscordRolePermissionEntry[] = settings.discordRolePermissions ?? [];
  const configuredRoleIds = new Set(rolePermissions.map((r) => r.roleId));
  const availableRolesToAdd = roles.filter((r) => !configuredRoleIds.has(r.id));
  const effectiveRoleToAdd = availableRolesToAdd.some((r) => r.id === selectedRoleToAdd)
    ? selectedRoleToAdd
    : (availableRolesToAdd[0]?.id ?? '');

  // Keep tester actor selection valid if a role is removed from the matrix
  const effectiveTesterActorKey =
    testerActorKey === 'none' ||
    testerActorKey === 'admin' ||
    rolePermissions.some((r) => r.roleId === testerActorKey)
      ? testerActorKey
      : 'none';

  const toggleEveryonePermission = (key: DiscordPermissionKey) => {
    onChange({
      discordEveryonePermissions: {
        ...everyonePerms,
        [key]: !everyonePerms[key],
      },
    });
  };

  const lockDownEveryone = () => {
    onChange({
      discordEveryonePermissions: { ...DEFAULT_DISCORD_EVERYONE_PERMISSIONS },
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
            launch: true,
            extend: true,
            create: false,
            stop: false,
            flag: true,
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

  // --- Live Discord Splash Screen Tester Computation ---
  const resolveTesterPermissions = (): DiscordRolePermissionFlags => {
    if (effectiveTesterActorKey === 'admin') {
      return { launch: true, extend: true, create: true, stop: true, flag: true, admin: true };
    }
    const eff: DiscordRolePermissionFlags = { ...everyonePerms };
    if (eff.admin) {
      return { launch: true, extend: true, create: true, stop: true, flag: true, admin: true };
    }
    if (effectiveTesterActorKey !== 'none') {
      const match = rolePermissions.find((r) => r.roleId === effectiveTesterActorKey);
      if (match) {
        if (match.permissions.admin) {
          return { launch: true, extend: true, create: true, stop: true, flag: true, admin: true };
        }
        for (const col of PERMISSION_COLUMNS) {
          if (match.permissions[col.key]) eff[col.key] = true;
        }
      }
    }
    return eff;
  };

  const getTesterRoleDisplayName = (entry: DiscordRolePermissionEntry): string => {
    const liveRole = roles.find((r) => r.id === entry.roleId);
    const name = liveRole?.name ?? entry.roleName;
    return name ? `@${name}` : entry.roleId;
  };

  const testerPerms = resolveTesterPermissions();
  const testerActorLabel = (() => {
    if (effectiveTesterActorKey === 'none') return 'No Role (@everyone only)';
    if (effectiveTesterActorKey === 'admin') return 'Discord Server Administrator';
    const match = rolePermissions.find((r) => r.roleId === effectiveTesterActorKey);
    return match ? getTesterRoleDisplayName(match) : 'Selected Role';
  })();

  const evaluateTesterOutcome = () => {
    let target: 'server_card' | 'create' | 'interact' = 'interact';
    let actionLabel = 'use ServerForge Discord controls';
    let allowed = false;

    if (testerAction === 'launch') {
      target = 'server_card';
      actionLabel = 'launch or view existing servers';
      allowed =
        testerPerms.admin ||
        testerPerms.launch ||
        testerPerms.extend ||
        testerPerms.stop ||
        testerPerms.flag;
    } else if (testerAction === 'create') {
      target = 'create';
      actionLabel = 'create new servers';
      allowed = testerPerms.admin || testerPerms.create;
    } else if (testerAction === 'refresh') {
      target = 'interact';
      actionLabel = 'refresh the Game Server Hub';
      allowed = hasAnyPermFlag(testerPerms);
    } else if (testerAction === 'page') {
      target = 'interact';
      actionLabel = 'navigate Game Server Hub pages';
      allowed = hasAnyPermFlag(testerPerms);
    } else {
      target = 'interact';
      actionLabel = 'view the server list';
      allowed = hasAnyPermFlag(testerPerms);
    }

    if (!allowed) {
      const requiredRoles = rolePermissions
        .filter((entry) => {
          if (entry.permissions.admin) return true;
          if (target === 'interact') return hasAnyPermFlag(entry.permissions);
          if (target === 'server_card') {
            return (
              entry.permissions.launch ||
              entry.permissions.extend ||
              entry.permissions.stop ||
              entry.permissions.flag
            );
          }
          return Boolean(entry.permissions.create);
        })
        .slice(0, 5)
        .map(getTesterRoleDisplayName);
      const roleHint =
        requiredRoles.length > 0
          ? `Required role: ${requiredRoles.join(', ')} (or Discord Admin).`
          : 'Only Discord Server Administrators or roles configured above can perform this action.';
      return {
        allowed: false,
        title: 'Permission Denied',
        description: `You do not have permission to ${actionLabel}. ${roleHint}`,
        grantedLabels: [] as string[],
      };
    }

    const grantedLabels = PERMISSION_COLUMNS.filter((c) => testerPerms.admin || testerPerms[c.key]).map(
      (c) => c.label
    );
    let description = '';
    if (testerAction === 'launch') {
      const cardControls = ['How to Connect', 'Refresh'];
      if (testerPerms.admin || testerPerms.launch) cardControls.unshift('Start Server');
      if (testerPerms.admin || testerPerms.extend) cardControls.push('Extend Idle Grace');
      if (testerPerms.admin || testerPerms.stop) cardControls.push('Save & Stop');
      if (testerPerms.admin || testerPerms.flag) cardControls.push('Flag');
      description = `Opens private Launch Picker and Server Card controls (${cardControls.join(', ')}).`;
    } else if (testerAction === 'create') {
      description = testerPerms.admin
        ? 'Opens Create a New Server — Step 1 of 2 with instant Admin deployment.'
        : 'Opens Create a New Server — Step 1 of 2 (subject to your Creation Guardrails & Approval triggers).';
    } else if (testerAction === 'refresh') {
      description = 'Refreshes live server stats & player counts on the Game Server Hub embed.';
    } else if (testerAction === 'page') {
      description = 'Updates the Game Server Hub page in place.';
    } else {
      description = 'Replies ephemerally with all non-restricted Discord servers and join addresses.';
    }

    return {
      allowed: true,
      title: 'Interaction Allowed',
      description,
      grantedLabels,
    };
  };

  const testerOutcome = evaluateTesterOutcome();
  const visibleCommands =
    cmdFilter === 'All' ? SLASH_COMMANDS : SLASH_COMMANDS.filter((c) => c.role === cmdFilter);
  const restrictedList = settings.discordRestrictedInstanceIds ?? [];
  const testerPreviewServers =
    deployedInstances.length > 0
      ? deployedInstances
          .filter((i) => !restrictedList.includes(i.id))
          .slice(0, 2)
      : [
          { id: 'sample-1', name: 'Community SMP', gameId: 'minecraft', status: 'running' },
          { id: 'sample-2', name: 'Weekend Valheim', gameId: 'valheim', status: 'stopped' },
        ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Top Compact Connection Bar + Collapsible Setup & Token Drawer */}
      <section className="panel">
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="discord-conn-bar-top">
            <div className="discord-conn-identity">
              <span className="discord-conn-icon" aria-hidden="true">
                <Bot size={16} />
              </span>
              <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Discord Bot</h2>
                  <span className={`badge ${isConnected ? 'badge-running' : 'badge-stopped'}`}>
                    <span className="badge-dot" />
                    {isConnected ? `CONNECTED${botTag ? `: ${botTag}` : ''}` : 'OFFLINE'}
                  </span>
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
                  {discordStatus?.adminPanelActive && (
                    <span className="badge" style={{ borderColor: 'hsla(34, 92%, 54%, 0.4)', color: 'var(--accent)' }}>
                      ADMIN HUB LIVE
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="discord-conn-actions">
              {guilds.length > 0 ? (
                <select
                  id="set-discord-guild"
                  aria-label="Discord Server (Guild)"
                  className="select"
                  style={{ width: 'auto', minWidth: 190, maxWidth: 260 }}
                  value={effectiveGuildId}
                  onChange={(e) => onChange({ discordGuildId: e.target.value })}
                >
                  <option value="">All servers (global commands)</option>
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
                  aria-label="Discord Server (Guild) ID"
                  className="input mono"
                  style={{ width: 210 }}
                  value={settings.discordGuildId}
                  onChange={(e) => onChange({ discordGuildId: e.target.value })}
                  placeholder="Guild ID (auto once joined)"
                />
              )}
              <button
                type="button"
                className="btn btn-sm"
                disabled={refreshing}
                onClick={() => void refreshStatus(false)}
              >
                <RefreshCw size={12} className={refreshing ? 'spin' : ''} /> Refresh
              </button>
              {isConnected && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={syncingCommands}
                  onClick={() => void handleSyncCommands()}
                >
                  <Sparkles size={12} /> {syncingCommands ? 'Syncing...' : 'Sync Commands'}
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                aria-expanded={showWizard}
                onClick={() => setShowWizard((v) => !v)}
              >
                {showWizard ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                {showWizard ? 'Hide Setup' : 'Setup & Token'}
              </button>
            </div>
          </div>

          {(actionError || discordStatus?.lastError) && (
            <div className="alert alert-error" style={{ marginBottom: 0 }}>
              <strong>Discord Connection Error:</strong> {actionError ?? discordStatus?.lastError}
            </div>
          )}

          {showWizard && (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
                paddingTop: 14,
                borderTop: '1px solid var(--border-subtle)',
              }}
            >
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))',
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
                        fontSize: 12,
                      }}
                    >
                      {isConnected ? <Check size={12} /> : '1'}
                    </span>
                    Create Bot in Discord Portal
                  </div>
                  <ol style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                    <li>Click <strong>New Application</strong> (name it <code className="mono">ServerForge</code>).</li>
                    <li>Open the <strong>Bot</strong> tab, click <strong>Reset Token</strong>, and copy it.</li>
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
                        fontSize: 12,
                      }}
                    >
                      {isConnected ? <Check size={12} /> : '2'}
                    </span>
                    Paste Token &amp; Connect Live
                  </div>
                  <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                    Paste your Bot Token below and click <strong>Connect Bot</strong>. ServerForge stores it encrypted in
                    SQLite and connects immediately without editing <code className="mono">.env</code> or restarting.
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
                        fontSize: 12,
                      }}
                    >
                      {hasGuilds ? <Check size={12} /> : '3'}
                    </span>
                    Invite Bot to Your Server
                  </div>
                  <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                    {discordStatus?.inviteUrl
                      ? 'Invite with standard channel permissions or grant Private Channel Access for private Admin channels.'
                      : 'Connect your bot in Step 2 first — your personalized 1-click Invite URL will appear here.'}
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
                          title="Grants Administrator so the bot can view & post in private Admin channels without manual channel overrides."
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
                    style={{ flex: 1, minWidth: 220 }}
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
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={disconnecting}
                      onClick={() => void handleDisconnect(false)}
                    >
                      <Unplug size={13} /> {disconnecting ? 'Stopping...' : 'Disconnect'}
                    </button>
                  )}
                </div>
                <span className="field-hint">
                  Stored locally in ServerForge&apos;s SQLite database and automatically redacted from all diagnostic &amp; debug reports.
                </span>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 4-Tab Segmented Navigation */}
      <div className="discord-subtabs" role="tablist" aria-label="Discord Bot configuration sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'roles'}
          className={`discord-subtab-btn ${activeSubTab === 'roles' ? 'active' : ''}`}
          onClick={() => setActiveSubTab('roles')}
        >
          <Shield size={14} />
          <span>Roles &amp; Access</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'channels'}
          className={`discord-subtab-btn ${activeSubTab === 'channels' ? 'active' : ''}`}
          onClick={() => setActiveSubTab('channels')}
        >
          <LayoutGrid size={14} />
          <span>Channels &amp; Panels</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'guardrails'}
          className={`discord-subtab-btn ${activeSubTab === 'guardrails' ? 'active' : ''}`}
          onClick={() => setActiveSubTab('guardrails')}
        >
          <Sliders size={14} />
          <span>Creation Guardrails</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'approvals'}
          className={`discord-subtab-btn ${activeSubTab === 'approvals' ? 'active' : ''}`}
          onClick={() => setActiveSubTab('approvals')}
        >
          <Inbox size={14} />
          <span>Approvals &amp; Commands</span>
          {pendingRequests.length > 0 && (
            <span className="tab-pill tab-pill-warn">{pendingRequests.length}</span>
          )}
        </button>
      </div>

      {/* SUB-TAB 1: ROLES & ACCESS */}
      {activeSubTab === 'roles' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Full-Width Role-to-Permissions Matrix */}
          <section className="panel">
            <div className="panel-header" style={{ flexWrap: 'wrap', gap: 10 }}>
              <div>
                <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Shield size={16} /> Role Permissions Matrix
                </h2>
              </div>
              <span className={`badge ${everyoneHasAnyPerm ? 'badge-warning' : 'badge-running'}`}>
                <span className="badge-dot" />
                {everyoneHasAnyPerm ? '@everyone Has Open Permissions' : '@everyone Locked Down'}
              </span>
            </div>

            <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <p className="settings-card-desc" style={{ marginBottom: 0 }}>
                All Game Server Hub buttons and <code className="mono">/server</code> commands require a configured role
                permission by default (live server status stays readable in the channel). Permissions combine additively
                across <code className="mono">@everyone</code> and all roles a member holds. Discord Server
                Administrators always retain full Admin access.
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
                      <th style={{ width: 40 }} aria-label="Remove role" />
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="discord-perm-everyone-row">
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600, flexWrap: 'wrap' }}>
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
                          <span
                            className={`badge ${everyoneHasAnyPerm ? 'badge-warning' : 'badge-stopped'}`}
                            style={{ fontSize: 12, padding: '1px 7px' }}
                          >
                            {everyoneHasAnyPerm ? 'Open' : 'Locked — role required'}
                          </span>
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
                            <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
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
                                <span className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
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

              {everyoneHasAnyPerm && (
                <div
                  className="alert alert-info"
                  style={{
                    marginBottom: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ fontSize: 12.5 }}>
                    <strong>Public @everyone permissions are enabled.</strong> Any member without a configured role can
                    click the checked buttons above.
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={lockDownEveryone}
                  >
                    <Lock size={12} /> Lock Down @everyone
                  </button>
                </div>
              )}

              {rolePermissions.length === 0 && (
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  No custom Discord roles linked yet. Add a player role below (or a role like{' '}
                  <code className="mono">@Server Forger</code> with <strong>Create</strong> checked) so members can
                  interact with the Splash Screen.
                </div>
              )}

              {/* Add Discord Role from Guild Discovery */}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                {roles.length > 0 ? (
                  availableRolesToAdd.length > 0 ? (
                    <>
                      <select
                        aria-label="Select Discord role to add"
                        className="select"
                        style={{ flex: '1 1 200px', minWidth: 0, maxWidth: 300 }}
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
                      <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                        New roles start with Launch, Extend &amp; Flag enabled.
                      </span>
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

              <details style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                <summary style={{ cursor: 'pointer', color: 'var(--text-muted)' }}>Add Role by Raw ID</summary>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                  <input
                    className="input mono"
                    style={{ flex: '1 1 180px', minWidth: 0 }}
                    value={manualRoleId}
                    onChange={(e) => setManualRoleId(e.target.value)}
                    placeholder="Discord Role ID (e.g. 123456789012345678)"
                  />
                  <input
                    className="input"
                    style={{ flex: '1 1 150px', minWidth: 0 }}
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
            </div>
          </section>

          {/* Lower Split: Live Splash Screen Permission Tester + Restricted Servers */}
          <div className="discord-roles-lower-grid">
            <section className="panel" style={{ minWidth: 0 }}>
              <div className="panel-header" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <h2 style={{ margin: 0 }}>Live Discord Splash Screen Tester</h2>
                </div>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                  <span style={{ color: 'var(--text-muted)' }}>Test as:</span>
                  <select
                    aria-label="Test Splash Screen permissions as role"
                    className="select"
                    style={{ width: 'auto', minWidth: 165 }}
                    value={effectiveTesterActorKey}
                    onChange={(e) => setTesterActorKey(e.target.value)}
                  >
                    <option value="none">No Role (@everyone)</option>
                    {rolePermissions.map((entry) => (
                      <option key={`tester-${entry.roleId}`} value={entry.roleId}>
                        {getTesterRoleDisplayName(entry)}
                      </option>
                    ))}
                    <option value="admin">Discord Admin</option>
                  </select>
                </label>
              </div>

              <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="discord-tester-embed">
                  <div className="discord-tester-embed-inner">
                    <div style={{ fontWeight: 600, fontSize: 13.5 }}>ServerForge — Game Server Hub</div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      {everyoneHasAnyPerm
                        ? 'Click ▶ Launch Server to join or start an existing server, or ➕ Create New Server to deploy a new one.'
                        : 'Live status stays visible to channel viewers. Interactive buttons require an authorized role (locked for @everyone).'}
                    </div>
                    <div className="discord-tester-servers">
                      {testerPreviewServers.map((srv) => (
                        <div key={`preview-${srv.id}`} className="discord-tester-server-item">
                          <div style={{ fontWeight: 600 }}>{srv.name}</div>
                          <div style={{ color: 'var(--text-muted)' }}>
                            {srv.status === 'running' ? '🟢 ONLINE' : '⚫ OFFLINE'} · {srv.gameId}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    <button
                      type="button"
                      className={`btn btn-sm ${testerAction === 'launch' ? 'btn-primary' : ''}`}
                      onClick={() => setTesterAction('launch')}
                    >
                      ▶ Launch Server
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${testerAction === 'create' ? 'btn-primary' : ''}`}
                      onClick={() => setTesterAction('create')}
                    >
                      ➕ Create New Server
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${testerAction === 'refresh' ? 'btn-primary' : ''}`}
                      onClick={() => setTesterAction('refresh')}
                    >
                      Refresh
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${testerAction === 'page' ? 'btn-primary' : ''}`}
                      onClick={() => setTesterAction('page')}
                    >
                      ◀ Prev / Next ▶
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm mono ${testerAction === 'slash_list' ? 'btn-primary' : ''}`}
                      onClick={() => setTesterAction('slash_list')}
                    >
                      /server list
                    </button>
                  </div>
                </div>

                <div
                  className={`discord-tester-reply ${
                    testerOutcome.allowed ? 'discord-tester-reply-allowed' : 'discord-tester-reply-denied'
                  }`}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ color: testerOutcome.allowed ? 'var(--status-online)' : 'var(--status-danger)' }}>
                      {testerOutcome.allowed ? '✅' : '❌'} {testerOutcome.title}
                    </strong>
                    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      Ephemeral reply to {testerActorLabel}
                    </span>
                  </div>
                  <div>{testerOutcome.description}</div>
                  {testerOutcome.grantedLabels.length > 0 && (
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      Effective permissions: <strong>{testerOutcome.grantedLabels.join(', ')}</strong>
                    </div>
                  )}
                </div>
              </div>
            </section>

            {/* Restricted Servers (Admin-Only in Discord) */}
            <section className="panel" style={{ minWidth: 0 }}>
              <div className="panel-header" style={{ flexWrap: 'wrap', gap: 8 }}>
                <h2>
                  Restricted Servers{' '}
                  <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                    ({restrictedList.length} Admin-only)
                  </span>
                </h2>
                {restrictedList.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onChange({ discordRestrictedInstanceIds: [] })}
                  >
                    Clear List
                  </button>
                )}
              </div>
              <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <p className="settings-card-desc" style={{ marginBottom: 0 }}>
                  Hide selected servers from the public Splash Screen &amp; Read-Only Status Embed and lock them to
                  Discord Admins only.
                </p>

                {deployedInstances.length > 0 ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {deployedInstances.map((inst) => {
                      const restricted = restrictedList.includes(inst.id);
                      const toggleRestricted = () => {
                        const next = restricted
                          ? restrictedList.filter((id) => id !== inst.id)
                          : [...restrictedList, inst.id];
                        onChange({ discordRestrictedInstanceIds: next });
                      };
                      return (
                        <button
                          key={`restrict-${inst.id}`}
                          type="button"
                          onClick={toggleRestricted}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            padding: '5px 10px',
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
                ) : (
                  <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                    No servers deployed yet. Once you deploy servers, you can lock specific ones to Admins here.
                  </div>
                )}

                <div className="alert alert-info" style={{ marginBottom: 0, fontSize: 12 }}>
                  <strong>Note on Discord buttons &amp; testing:</strong> Discord always shows buttons on public channel
                  messages to everyone who can read the channel — ServerForge enforces roles when buttons are clicked.
                  Discord&apos;s <em>&ldquo;View Server as Role&rdquo;</em> also keeps your real Administrator permission,
                  so test denials using a non-Admin account.
                </div>
              </div>
            </section>
          </div>
        </div>
      )}

      {/* SUB-TAB 2: CHANNELS & PANELS */}
      {activeSubTab === 'channels' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {isConnected && guilds.length === 0 && (
            <div className="alert alert-info" style={{ marginBottom: 0 }}>
              Your bot is online, but hasn&apos;t joined a Discord server yet. Open <strong>Setup &amp; Token</strong>{' '}
              above, click <strong>Invite Bot</strong>, authorize your server, then click <strong>Refresh</strong>.
            </div>
          )}

          <div className="settings-grid-two">
            {/* Card 1: Game Server Hub (Updating Splash Screen) */}
            <section className="panel">
              <div className="panel-header" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <h2>1. Game Server Hub</h2>
                </div>
                <span className={`badge ${discordStatus?.statusPanelActive ? 'badge-running' : 'badge-stopped'}`}>
                  <span className="badge-dot" />
                  {discordStatus?.statusPanelActive ? 'SPLASH LIVE' : 'NOT POSTED'}
                </span>
              </div>
              <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="field full" style={{ marginBottom: 0 }}>
                  <label htmlFor="set-panel-channel">Player App Channel (Updating Splash Screen)</label>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {channels.length > 0 ? (
                      <select
                        id="set-panel-channel"
                        className="select"
                        style={{ flex: '1 1 180px', minWidth: 0 }}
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
                        style={{ flex: '1 1 180px', minWidth: 0 }}
                        value={settings.discordStatusPanelChannelId}
                        onChange={(e) => onChange({ discordStatusPanelChannelId: e.target.value })}
                        placeholder="Channel ID for Game Server Hub"
                      />
                    )}
                  </div>
                  <span className="field-hint">
                    Maintains one auto-updating Splash Screen opening private ephemeral Server Cards. Never receives
                    crash, warning, or shutdown posts.
                  </span>
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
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

                {selectedAppChannel && selectedAppChannel.everyoneCanSend === false && (
                  <div
                    className="alert alert-success"
                    style={{ marginBottom: 0, display: 'flex', alignItems: 'center', gap: 7, fontSize: 12 }}
                  >
                    <Lock size={12} />
                    <span>
                      <strong>#{selectedAppChannel.name}</strong> is read-only for <code className="mono">@everyone</code>{' '}
                      — ideal zero-clutter App Channel setup.
                    </span>
                  </div>
                )}
                {selectedAppChannel && selectedAppChannel.everyoneCanSend === true && (
                  <div className="alert alert-info" style={{ marginBottom: 0, fontSize: 12 }}>
                    <strong>Zero-clutter tip:</strong> Deny <em>Send Messages</em> for{' '}
                    <code className="mono">@everyone</code> on <strong>#{selectedAppChannel.name}</strong> so only the
                    updating Splash Screen stays visible while authorized roles can still click buttons.
                  </div>
                )}
              </div>
            </section>

            {/* Card 2: Read-Only Status Channel */}
            <section className="panel">
              <div className="panel-header" style={{ flexWrap: 'wrap', gap: 8 }}>
                <h2>2. Optional Read-Only Status Channel</h2>
                <span className={`badge ${discordStatus?.readOnlyStatusActive ? 'badge-running' : 'badge-stopped'}`}>
                  <span className="badge-dot" />
                  {discordStatus?.readOnlyStatusActive ? 'READ-ONLY LIVE' : 'NOT POSTED'}
                </span>
              </div>
              <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="field full" style={{ marginBottom: 0 }}>
                  <label htmlFor="set-readonly-channel">Buttonless Live Status Channel</label>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {channels.length > 0 ? (
                      <select
                        id="set-readonly-channel"
                        className="select"
                        style={{ flex: '1 1 180px', minWidth: 0 }}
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
                        style={{ flex: '1 1 180px', minWidth: 0 }}
                        value={settings.discordReadOnlyStatusChannelId}
                        onChange={(e) => onChange({ discordReadOnlyStatusChannelId: e.target.value })}
                        placeholder="Optional Read-Only Status Channel ID"
                      />
                    )}
                  </div>
                  <span className="field-hint">
                    Maintains a strictly buttonless, auto-updating live status &amp; join-address embed for public
                    view-only channels.
                  </span>
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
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
              </div>
            </section>
          </div>

          {/* Card 3: Admin Control Hub & Event Feeds */}
          <section className="panel">
            <div className="panel-header" style={{ flexWrap: 'wrap', gap: 8 }}>
              <h2>3. Optional Admin Channel (Admin Control Hub &amp; Feeds)</h2>
              <span className={`badge ${discordStatus?.adminPanelActive ? 'badge-running' : 'badge-stopped'}`}>
                <span className="badge-dot" />
                {discordStatus?.adminPanelActive ? 'ADMIN HUB LIVE' : 'NOT POSTED'}
              </span>
            </div>
            <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div className="field full" style={{ marginBottom: 0 }}>
                <label htmlFor="set-admin-channel">Private Admin Channel</label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {channels.length > 0 ? (
                    <select
                      id="set-admin-channel"
                      className="select"
                      style={{ flex: '1 1 200px', minWidth: 0 }}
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
                      style={{ flex: '1 1 200px', minWidth: 0 }}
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
                  Hosts the Admin Control Hub, 4-tab Server Inspector, urgent crash/flag alerts, and approval cards.
                </span>
              </div>

              {channels.some((c) => !c.canSend) && (discordStatus?.inviteUrl || discordStatus?.adminInviteUrl) && (
                <div className="alert alert-info" style={{ marginBottom: 0, fontSize: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <span>
                    <strong>Missing channel permissions?</strong> Add your bot&apos;s role to private Admin channels (View
                    Channel, Send Messages, Embed Links, Read Message History) or grant Private Channel Access:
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

              <div className="discord-feeds-grid" style={{ opacity: effectiveAdminChannelId ? 1 : 0.72 }}>
                <ToggleSwitch
                  id="toggle-admin-feed-player"
                  checked={settings.discordAdminFeedPlayerActivity}
                  label="Player Join & Leave Activity"
                  description="Real-time player joins/leaves detected via RCON, query polling, and console logs."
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
                  description="Logs who started, stopped, extended idle grace, promoted, or created servers."
                  onChange={(checked) => onChange({ discordAdminFeedServerAudit: checked })}
                />

                <ToggleSwitch
                  id="toggle-admin-feed-crashes"
                  checked={settings.discordAdminFeedCrashes}
                  label="Crashes & Idle Auto-Shutdowns"
                  description="Unexpected server crashes, exit codes, and empty-server idle auto-stop notices."
                  onChange={(checked) => onChange({ discordAdminFeedCrashes: checked })}
                />

                <ToggleSwitch
                  id="toggle-admin-feed-security"
                  checked={settings.discordAdminFeedSecurityMaintenance}
                  label="Security Alerts & Maintenance"
                  description="Login lockouts, dashboard logins, nightly reboot windows, and self-updates."
                  onChange={(checked) =>
                    onChange({
                      discordAdminFeedSecurityMaintenance: checked,
                      discordSecurityAlertsEnabled: checked,
                    })
                  }
                />
              </div>
            </div>
          </section>
        </div>
      )}

      {/* SUB-TAB 3: CREATION GUARDRAILS */}
      {activeSubTab === 'guardrails' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <section className="panel">
            <div className="panel-header">
              <h2>Self-Service Approval Policy</h2>
            </div>
            <div className="panel-body">
              <div className="discord-guardrail-toggles">
                <ToggleSwitch
                  id="toggle-user-first-create"
                  checked={settings.discordAllowUserFirstCreate}
                  label="Allow Self-Service Instant Deploy & Auto-Boot"
                  description="Non-admin roles granted Create permission can instantly deploy & boot new servers with game defaults. Turn off to require Admin approval for every request."
                  onChange={(checked) => onChange({ discordAllowUserFirstCreate: checked })}
                />

                <ToggleSwitch
                  id="toggle-duplicate-approval"
                  checked={settings.discordRequireApprovalForDuplicates !== false}
                  label="Require Admin Approval for Duplicate Games"
                  description="Requesting another server of a game that already exists always routes to Admin Approval with a 1-click Open Existing Server shortcut."
                  onChange={(checked) => onChange({ discordRequireApprovalForDuplicates: checked })}
                />
              </div>
            </div>
          </section>

          <section className="panel">
            <div className="panel-header">
              <h2>Resource, Cooldown &amp; Concurrency Limits</h2>
            </div>
            <div className="panel-body">
              <div className="discord-guardrail-numbers">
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
                  <span className="field-hint">Lowest RAM choice in Discord&apos;s dropdown (default 2 GB).</span>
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
                        ...(nextMax < curMin ? { discordUserMaxRamGb: nextMax } : {}),
                      });
                    }}
                  />
                  <span className="field-hint">
                    Max RAM for non-admins (default 32 GB; above Recommended requires approval).
                  </span>
                </div>

                <div className="field" style={{ marginBottom: 0 }}>
                  <label htmlFor="set-discord-online-threshold">Require Approval When Online ≥</label>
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
                    Routes non-admin creations to Admin Approval once this many servers are running.
                  </span>
                </div>

                <div className="field" style={{ marginBottom: 0 }}>
                  <label htmlFor="set-discord-request-cooldown">Request Timeout (Minutes, after 3 requests)</label>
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
                    Cooldown after 3 non-admin creation requests (0 = disabled, Admins bypass).
                  </span>
                </div>

                <div className="field" style={{ marginBottom: 0 }}>
                  <label htmlFor="set-user-create-min-disk">Minimum Free Disk Guardrail (GB)</label>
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
                    Blocks non-admin instant deploys if free disk drops below this threshold (0 = off).
                  </span>
                </div>
              </div>
            </div>
          </section>

          {catalogGames.length > 0 && (
            <section className="panel">
              <div className="panel-header" style={{ flexWrap: 'wrap', gap: 8 }}>
                <h2>
                  Allowed Games for Non-Admin Instant Deploy{' '}
                  <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                    ({allowedGamesList.length === 0 ? 'All Games' : `${allowedGamesList.length} selected`})
                  </span>
                </h2>
                {allowedGamesList.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onChange({ discordUserCreateAllowedGames: [] })}
                  >
                    Allow All Games
                  </button>
                )}
              </div>
              <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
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
                          padding: '5px 10px',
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
                <span className="field-hint">
                  Leave unselected to permit all catalog games for first-of-type deploys, or choose an explicit allowlist.
                </span>
              </div>
            </section>
          )}
        </div>
      )}

      {/* SUB-TAB 4: APPROVALS & COMMANDS */}
      {activeSubTab === 'approvals' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Creation Approval Queue */}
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
                  No pending server creation requests. When authorized non-admin creators trigger a guardrail (such as a
                  duplicate game or custom RAM), approval cards appear right here and in your Admin Channel.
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

          {/* Filterable Slash Commands Reference Table */}
          <section className="panel">
            <div className="panel-header" style={{ flexWrap: 'wrap', gap: 10 }}>
              <div>
                <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Sparkles size={16} /> Available Slash Commands
                </h2>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {COMMAND_FILTERS.map((filterKey) => (
                  <button
                    key={filterKey}
                    type="button"
                    className={`btn btn-sm ${cmdFilter === filterKey ? 'btn-primary' : ''}`}
                    style={{ padding: '4px 10px', fontSize: 12 }}
                    onClick={() => setCmdFilter(filterKey)}
                  >
                    {filterKey}
                  </button>
                ))}
              </div>
            </div>
            <div className="table-scroll">
              <table className="discord-cmd-table" aria-label="Discord slash commands reference">
                <thead>
                  <tr>
                    <th>Command</th>
                    <th>Required Permission</th>
                    <th>Description</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleCommands.map((item) => (
                    <tr key={item.cmd}>
                      <td>
                        <code className="mono" style={{ color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
                          {item.cmd}
                        </code>
                      </td>
                      <td>
                        <span
                          style={{
                            fontSize: 12,
                            fontWeight: 600,
                            padding: '2px 8px',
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
                      </td>
                      <td style={{ color: 'var(--text-secondary)' }}>{item.desc}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
