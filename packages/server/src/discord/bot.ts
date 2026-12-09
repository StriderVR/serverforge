import crypto from 'node:crypto';
import {
  ActionRowBuilder,
  ActivityType,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  ModalBuilder,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type Interaction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type TextBasedChannel,
} from 'discord.js';
import type {
  CrashSummary,
  DiscordAdminFeedCategory,
  DiscordChannelSummary,
  DiscordCreateRequest,
  DiscordDiscoveryStatus,
  DiscordGuildSummary,
  DiscordRoleSummary,
  PlayerActivityEvent,
  ServerInstance,
} from '@serverforge/shared';
import type { CatalogService } from '../catalog/catalog-service.js';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import type { CurseForgeService } from '../services/curseforge-service.js';
import { redactSecrets } from '../services/diagnostics-service.js';
import type { InstanceAuditEvent, ServerOrchestrator } from '../services/orchestrator.js';
import {
  buildAdminFullLogsPayload,
  buildAdminServerSplashCardPayload,
  buildDiscordRamDropdownOptions,
  canUserInstantCreateGame,
  DiscordCommandHandler,
  formatPlayerActivityMessage,
  hasDiscordAdminAccess,
  parseExtendDurationInput,
  type AdminLogFilterCategory,
  type CommandOutcome,
  type CreateSubmissionOutcome,
  type DiscordActorContext,
  type ServerCardPayload,
  type StatusPanelButtonSpec,
  type StatusPanelPayload,
  type StatusPanelSelectSpec,
} from './discord-handlers.js';

/**
 * Standard Discord bot permissions for ServerForge:
 * ViewChannel + SendMessages + ManageMessages + EmbedLinks + AttachFiles
 * + ReadMessageHistory + UseExternalEmojis + UseApplicationCommands + SendMessagesInThreads
 */
export const DISCORD_BOT_PERMISSIONS_BITMASK = String(
  PermissionFlagsBits.ViewChannel |
    PermissionFlagsBits.SendMessages |
    PermissionFlagsBits.ManageMessages |
    PermissionFlagsBits.EmbedLinks |
    PermissionFlagsBits.AttachFiles |
    PermissionFlagsBits.ReadMessageHistory |
    PermissionFlagsBits.UseExternalEmojis |
    PermissionFlagsBits.UseApplicationCommands |
    PermissionFlagsBits.SendMessagesInThreads
);

/**
 * Full Administrator permission (8) so the bot can automatically view & post in
 * private Admin Log channels without manual per-channel role overrides.
 */
export const DISCORD_BOT_ADMIN_PERMISSIONS_BITMASK = String(PermissionFlagsBits.Administrator);

export interface CrashAlertEmbedPayload {
  title: string;
  description: string;
  color: number;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
}

export interface VerifiedDiscordTokenInfo {
  botId: string;
  botTag: string;
  applicationId: string;
  inviteUrl: string;
}

/**
 * Cleans up a pasted Discord Bot Token (trims whitespace, quotes, and accidental `Bot ` prefix).
 */
export function normalizeDiscordToken(raw: string): string {
  let token = raw.trim();
  if (
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
  ) {
    token = token.slice(1, -1).trim();
  }
  if (/^bot\s+/i.test(token)) {
    token = token.replace(/^bot\s+/i, '').trim();
  }
  return token;
}

/**
 * Generates a Discord OAuth2 Bot Invite URL with slash commands enabled.
 */
export function buildBotInviteUrl(
  applicationId: string,
  permissions: string = DISCORD_BOT_PERMISSIONS_BITMASK
): string {
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(applicationId)}&permissions=${permissions}&scope=bot%20applications.commands`;
}

/**
 * Validates a Discord Bot Token against Discord's REST API and extracts its Bot Tag & Application ID.
 */
export async function verifyDiscordBotToken(
  rawToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<VerifiedDiscordTokenInfo> {
  const token = normalizeDiscordToken(rawToken);
  if (!token || token.length < 30) {
    throw new Error(
      'Discord Bot Token looks empty or too short. Copy the full token from Discord Developer Portal -> Bot -> Reset Token.'
    );
  }

  const headers = {
    Authorization: `Bot ${token}`,
    'User-Agent': 'ServerForge (+https://github.com/StriderVR/serverforge)',
  };

  const userRes = await fetchImpl('https://discord.com/api/v10/users/@me', {
    headers,
    signal: AbortSignal.timeout(10_000),
  });

  if (userRes.status === 401) {
    throw new Error(
      'Invalid Discord Bot Token (HTTP 401 Unauthorized). Generate a fresh token in Discord Developer Portal -> Bot -> Reset Token.'
    );
  }
  if (!userRes.ok) {
    throw new Error(`Discord API returned HTTP ${userRes.status} while verifying the bot token.`);
  }

  const user = (await userRes.json()) as {
    id?: string;
    username?: string;
    discriminator?: string;
    bot?: boolean;
  };
  if (!user.id || !user.username) {
    throw new Error('Discord API returned an unexpected bot profile response.');
  }

  const botTag =
    user.discriminator && user.discriminator !== '0'
      ? `${user.username}#${user.discriminator}`
      : user.username;

  let applicationId = user.id;
  try {
    const appRes = await fetchImpl('https://discord.com/api/v10/oauth2/applications/@me', {
      headers,
      signal: AbortSignal.timeout(8_000),
    });
    if (appRes.ok) {
      const app = (await appRes.json()) as { id?: string };
      if (app.id) applicationId = app.id;
    }
  } catch {
    // Fallback to bot user ID (identical to Application ID on modern Discord bots)
  }

  return {
    botId: user.id,
    botTag,
    applicationId,
    inviteUrl: buildBotInviteUrl(applicationId),
  };
}

/**
 * Formats a sanitized Discord embed for unexpected server crashes and crash-loop halts.
 */
export function buildCrashAlertEmbedData(
  instance: Pick<ServerInstance, 'name' | 'slug' | 'runtime' | 'autoRestartOnCrash'>,
  crash: CrashSummary
): CrashAlertEmbedPayload {
  const title = crash.halted
    ? `Server Crash-Loop Halted — ${instance.name}`
    : `Server Crash Detected — ${instance.name}`;

  const description = crash.halted
    ? instance.autoRestartOnCrash === false
      ? `**${instance.name}** crashed unexpectedly and auto-restart is disabled. Manual review is required.`
      : `**${instance.name}** crashed repeatedly (**${crash.attemptCount}/${crash.maxAttempts}** attempts). ServerForge halted automatic restarts to prevent a crash loop.`
    : `**${instance.name}** exited unexpectedly. ServerForge is automatically restarting it (attempt **${crash.attemptCount}/${crash.maxAttempts}**).`;

  const tailLines = crash.logTail.slice(-12).map((line) => redactSecrets(line));
  let tailBlock = tailLines.length > 0 ? tailLines.join('\n') : '(no recent console lines captured)';
  if (tailBlock.length > 950) {
    tailBlock = '...\n' + tailBlock.slice(-940);
  }

  const nextAction = crash.halted
    ? 'Halted (status: ERROR)'
    : crash.nextRestartAt
      ? `Restart scheduled at ${crash.nextRestartAt.slice(11, 19)} UTC`
      : 'Restarting shortly';

  return {
    title,
    description,
    color: crash.halted ? 0xef4444 : 0xf59e0b,
    fields: [
      { name: 'Exit Code', value: `\`${crash.exitCode ?? 'unknown'}\``, inline: true },
      { name: 'Attempts', value: `${crash.attemptCount}/${crash.maxAttempts}`, inline: true },
      { name: 'Watchdog Status', value: nextAction, inline: true },
      { name: 'Recent Console Tail', value: `\`\`\`text\n${tailBlock}\n\`\`\`` },
    ],
  };
}

export function buildServerSlashCommands() {
  return [
    new SlashCommandBuilder()
      .setName('server')
      .setDescription('Manage, boot, and deploy game servers on ServerForge (replies privately)')
      .addSubcommand((sub) => sub.setName('list').setDescription('List available game servers and status'))
      .addSubcommand((sub) =>
        sub
          .setName('start')
          .setDescription('Boot a game server (stays online while players are connected; auto-stops when empty)')
          .addStringOption((opt) =>
            opt.setName('name').setDescription('Server to boot').setRequired(true).setAutocomplete(true)
          )
          .addIntegerOption((opt) =>
            opt
              .setName('idle_minutes')
              .setDescription('Optional empty-server idle grace minutes override (0 = stop at nightly reboot)')
              .setMinValue(0)
              .setMaxValue(1440)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('extend')
          .setDescription('Extend the empty-server idle grace timer on a running temporary server')
          .addStringOption((opt) =>
            opt.setName('name').setDescription('Running server').setRequired(true).setAutocomplete(true)
          )
          .addIntegerOption((opt) =>
            opt
              .setName('minutes')
              .setDescription('Extra idle grace minutes to add (default: 30)')
              .setMinValue(5)
              .setMaxValue(240)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('stop')
          .setDescription('Gracefully save and stop a running game server')
          .addStringOption((opt) =>
            opt.setName('name').setDescription('Running server').setRequired(true).setAutocomplete(true)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('status')
          .setDescription('Check live status, players, and idle auto-shutdown state for a server')
          .addStringOption((opt) =>
            opt.setName('name').setDescription('Server name').setRequired(true).setAutocomplete(true)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('guide')
          .setDescription('Show how to connect, live status, join address, and game-specific setup steps')
          .addStringOption((opt) =>
            opt.setName('name').setDescription('Server name').setRequired(true).setAutocomplete(true)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('create')
          .setDescription('Deploy a new game server (instant for Admins & first-of-type Allowed Roles, else Approval)')
          .addStringOption((opt) =>
            opt.setName('game').setDescription('Game template to deploy').setRequired(true).setAutocomplete(true)
          )
          .addStringOption((opt) =>
            opt.setName('name').setDescription('Display name for the new server (2-50 chars)').setRequired(true).setMinLength(2).setMaxLength(50)
          )
          .addStringOption((opt) =>
            opt
              .setName('modpack')
              .setDescription('Optional CurseForge/Modrinth modpack name, shorthand (e.g. ATM10), slug, or URL')
              .setMaxLength(200)
          )
          .addNumberOption((opt) =>
            opt.setName('ram_gb').setDescription('Optional memory cap in GB (subject to configured min/max limits)').setMinValue(1).setMaxValue(128)
          )
          .addIntegerOption((opt) =>
            opt.setName('max_players').setDescription('Optional max players override').setMinValue(1).setMaxValue(200)
          )
          .addStringOption((opt) =>
            opt.setName('version').setDescription('Optional game/Minecraft version override').setMaxLength(40)
          )
          .addStringOption((opt) =>
            opt.setName('password').setDescription('Optional server join password').setMaxLength(80)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('panel')
          .setDescription('Post or refresh the live auto-updating App Splash Screen in this channel (Admin)')
      )
      .addSubcommand((sub) =>
        sub
          .setName('backup')
          .setDescription('Create a world backup snapshot for a server (Admin)')
          .addStringOption((opt) =>
            opt.setName('name').setDescription('Server to back up').setRequired(true).setAutocomplete(true)
          )
          .addStringOption((opt) =>
            opt.setName('note').setDescription('Optional backup label/note').setMaxLength(120)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('say')
          .setDescription('Broadcast an in-game announcement to a running server (Admin)')
          .addStringOption((opt) =>
            opt.setName('name').setDescription('Running server').setRequired(true).setAutocomplete(true)
          )
          .addStringOption((opt) =>
            opt.setName('message').setDescription('Announcement text').setRequired(true).setMaxLength(200)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('whitelist')
          .setDescription('Manage a Minecraft server whitelist via RCON (Admin)')
          .addStringOption((opt) =>
            opt.setName('name').setDescription('Running Minecraft server').setRequired(true).setAutocomplete(true)
          )
          .addStringOption((opt) =>
            opt
              .setName('action')
              .setDescription('Whitelist action')
              .setRequired(true)
              .addChoices(
                { name: 'Add player', value: 'add' },
                { name: 'Remove player', value: 'remove' },
                { name: 'List whitelisted players', value: 'list' }
              )
          )
          .addStringOption((opt) =>
            opt.setName('player').setDescription('Minecraft username (required for add/remove)').setMaxLength(32)
          )
      )
      .toJSON(),
  ];
}

export function buildGuideActionRow(instanceId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`sf:guide:${instanceId}`)
      .setLabel('How to Connect')
      .setStyle(ButtonStyle.Secondary)
  );
}

export function buildServerActionRow(instanceId: string, includeGuide = true): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`sf:extend:${instanceId}`)
      .setLabel('+30m Idle Grace')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`sf:stop:${instanceId}`)
      .setLabel('Save & Stop')
      .setStyle(ButtonStyle.Danger)
  );
  if (includeGuide) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`sf:guide:${instanceId}`)
        .setLabel('How to Connect')
        .setStyle(ButtonStyle.Secondary)
    );
  }
  return row;
}

export class DiscordBotService {
  private createDrafts = new Map<
    string,
    { id: string; userId: string; gameId: string; ramGb: number; expiresAtMs: number }
  >();
  private client: Client | null = null;
  private connected = false;
  private connecting = false;
  private botTag: string | null = null;
  private botId: string | null = null;
  private applicationId: string | null = null;
  private lastError: string | null = null;
  private panelDebounceTimer: NodeJS.Timeout | null = null;
  private panelRefreshInterval: NodeJS.Timeout | null = null;
  private currentPanelPage = 0;
  private maintenanceBanner: string | null = null;
  public readonly handler: DiscordCommandHandler;

  constructor(
    private readonly config: AppConfig,
    private readonly db: AppDatabase,
    private readonly catalog: CatalogService,
    private readonly orchestrator: ServerOrchestrator,
    private readonly fetchImpl: typeof fetch = fetch,
    curseforge?: CurseForgeService
  ) {
    this.handler = new DiscordCommandHandler(config, db, catalog, orchestrator, curseforge);
    this.bindOrchestratorEvents();
  }

  getStatus(): { connected: boolean; botTag: string | null } {
    return { connected: this.connected, botTag: this.botTag };
  }

  /**
   * Surfaces live host notices (e.g. scheduled maintenance reboot warning) right inside
   * the updating App Splash Screen instead of posting clutter into the Player App Channel (#191).
   */
  setMaintenanceBanner(banner: string | null): void {
    const clean = banner?.trim() || null;
    if (this.maintenanceBanner === clean) return;
    this.maintenanceBanner = clean;
    this.scheduleStatusPanelUpdate();
  }

  getMaintenanceBanner(): string | null {
    return this.maintenanceBanner;
  }

  getEffectiveToken(): { token: string; source: 'settings' | 'env' | 'none' } {
    try {
      const settings = this.db.getSettings(this.config.publicHost);
      const saved = normalizeDiscordToken(settings.discordBotToken ?? '');
      if (saved) return { token: saved, source: 'settings' };
    } catch {
      // ignore if DB unavailable during teardown
    }
    const envToken = normalizeDiscordToken(this.config.discordToken ?? '');
    if (envToken) return { token: envToken, source: 'env' };
    return { token: '', source: 'none' };
  }

  getEffectiveGuildId(): string {
    try {
      const settings = this.db.getSettings(this.config.publicHost);
      if (settings.discordGuildId.trim()) return settings.discordGuildId.trim();
    } catch {
      // ignore
    }
    if (this.config.discordGuildId.trim()) return this.config.discordGuildId.trim();
    if (this.client && this.connected && this.client.guilds.cache.size === 1) {
      return this.client.guilds.cache.first()!.id;
    }
    return '';
  }

  async getDiscoveryStatus(): Promise<DiscordDiscoveryStatus> {
    const { token, source } = this.getEffectiveToken();
    const settings = this.db.getSettings(this.config.publicHost);
    const effectiveAppId = this.applicationId || this.config.discordClientId || null;

    const guilds: DiscordGuildSummary[] = [];
    let channels: DiscordChannelSummary[] = [];
    let roles: DiscordRoleSummary[] = [];
    let selectedGuildId = this.getEffectiveGuildId();

    if (this.client && this.connected) {
      const cachedGuilds = Array.from(this.client.guilds.cache.values()).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      for (const g of cachedGuilds) {
        guilds.push({
          id: g.id,
          name: g.name,
          iconUrl: g.iconURL({ size: 64 }) ?? null,
          memberCount: g.memberCount ?? null,
        });
      }

      if (!selectedGuildId && cachedGuilds.length > 0) {
        selectedGuildId = cachedGuilds[0].id;
      }

      const activeGuild: Guild | undefined =
        cachedGuilds.find((g) => g.id === selectedGuildId) ?? cachedGuilds[0];

      if (activeGuild) {
        selectedGuildId = activeGuild.id;
        try {
          const fetchedChannels = await activeGuild.channels.fetch();
          const me = activeGuild.members.me ?? (await activeGuild.members.fetchMe().catch(() => null));
          const everyoneRole = activeGuild.roles.everyone;
          const list: DiscordChannelSummary[] = [];
          for (const ch of fetchedChannels.values()) {
            if (!ch) continue;
            if (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement) continue;
            const perms = me ? ch.permissionsFor(me) : null;
            const missingPermissions: string[] = [];
            if (perms) {
              if (!perms.has(PermissionFlagsBits.ViewChannel)) missingPermissions.push('View Channel');
              if (!perms.has(PermissionFlagsBits.SendMessages)) missingPermissions.push('Send Messages');
              if (!perms.has(PermissionFlagsBits.EmbedLinks)) missingPermissions.push('Embed Links');
              if (!perms.has(PermissionFlagsBits.ReadMessageHistory)) {
                missingPermissions.push('Read Message History');
              }
            }
            const canSend = perms ? missingPermissions.length === 0 : true;
            const everyonePerms = everyoneRole ? ch.permissionsFor(everyoneRole) : null;
            const everyoneCanSend = everyonePerms
              ? everyonePerms.has(PermissionFlagsBits.SendMessages)
              : undefined;
            list.push({
              id: ch.id,
              name: ch.name,
              categoryName: ch.parent?.name ?? null,
              canSend,
              everyoneCanSend,
              ...(missingPermissions.length > 0 ? { missingPermissions } : {}),
            });
          }
          channels = list.sort((a, b) => {
            const catCmp = (a.categoryName ?? '').localeCompare(b.categoryName ?? '');
            return catCmp !== 0 ? catCmp : a.name.localeCompare(b.name);
          });
        } catch (err) {
          console.error('[DiscordBot] Failed to fetch guild channels:', err);
        }

        try {
          const fetchedRoles = await activeGuild.roles.fetch();
          const list: DiscordRoleSummary[] = [];
          for (const role of fetchedRoles.values()) {
            if (role.id === activeGuild.id) continue; // skip @everyone
            if (role.managed) continue; // skip bot-managed integration roles
            list.push({
              id: role.id,
              name: role.name,
              colorHex: role.hexColor === '#000000' ? '#94a3b8' : role.hexColor,
              position: role.position,
            });
          }
          roles = list.sort((a, b) => b.position - a.position);
        } catch (err) {
          console.error('[DiscordBot] Failed to fetch guild roles:', err);
        }
      }
    }

    return {
      connected: this.connected,
      connecting: this.connecting,
      hasToken: Boolean(token),
      tokenSource: source,
      botTag: this.botTag,
      botId: this.botId,
      applicationId: effectiveAppId,
      inviteUrl: effectiveAppId ? buildBotInviteUrl(effectiveAppId) : null,
      adminInviteUrl: effectiveAppId
        ? buildBotInviteUrl(effectiveAppId, DISCORD_BOT_ADMIN_PERMISSIONS_BITMASK)
        : null,
      lastError: this.lastError,
      selectedGuildId,
      guilds,
      channels,
      roles,
      statusPanelActive: Boolean(
        settings.discordStatusPanelChannelId && settings.discordStatusPanelMessageId
      ),
    };
  }

  /**
   * Resolves the optional Admin Channel ID. Strictly isolated: returns null if unconfigured
   * (NEVER falls back to the Player App Channel) (#191, #192).
   */
  getAdminChannelId(): string | null {
    const settings = this.db.getSettings(this.config.publicHost);
    const id = (settings.discordAdminChannelId || settings.discordNotifyChannelId || '').trim();
    if (!id) return null;
    return id;
  }

  isAdminFeedCategoryEnabled(category: DiscordAdminFeedCategory): boolean {
    const settings = this.db.getSettings(this.config.publicHost);
    switch (category) {
      case 'player_activity':
        return Boolean(settings.discordAdminFeedPlayerActivity);
      case 'server_audit':
        return Boolean(settings.discordAdminFeedServerAudit);
      case 'crashes':
        return Boolean(settings.discordAdminFeedCrashes);
      case 'security_maintenance':
        return Boolean(settings.discordAdminFeedSecurityMaintenance);
      case 'approvals':
        return true;
    }
  }

  /**
   * Dispatches a categorized embed exclusively to the optional Admin Channel (#192).
   * Silently skips if the bot is offline, no Admin Channel is configured, or the category toggle is off.
   */
  async sendAdminNotice(
    category: DiscordAdminFeedCategory,
    payload: {
      title: string;
      description: string;
      color?: number;
      fields?: Array<{ name: string; value: string; inline?: boolean }>;
      components?: ActionRowBuilder<ButtonBuilder>[];
    }
  ): Promise<{ channelId: string; messageId: string } | null> {
    if (!this.client || !this.connected) return null;
    if (!this.isAdminFeedCategoryEnabled(category)) return null;
    const targetChannelId = this.getAdminChannelId();
    if (!targetChannelId) return null;

    try {
      const ch = (await this.client.channels.fetch(targetChannelId)) as TextBasedChannel | null;
      if (!ch || !('send' in ch)) return null;
      const embed = new EmbedBuilder()
        .setTitle(payload.title)
        .setDescription(payload.description)
        .setColor(payload.color ?? 0x475569)
        .setTimestamp();
      if (payload.fields && payload.fields.length > 0) {
        embed.addFields(payload.fields);
      }
      const sent = await ch.send({
        embeds: [embed],
        ...(payload.components && payload.components.length > 0 ? { components: payload.components } : {}),
      });
      return { channelId: targetChannelId, messageId: sent.id };
    } catch (err) {
      console.error(`[DiscordBot] Failed to send admin notice (${category}):`, err);
      return null;
    }
  }

  /**
   * Backward-compatible wrapper routing notices to the optional Admin Channel under the specified category.
   */
  async sendChannelNotice(
    title: string,
    description: string,
    color = 0xf59e0b,
    category: DiscordAdminFeedCategory = 'security_maintenance'
  ): Promise<void> {
    await this.sendAdminNotice(category, { title, description, color });
  }

  async sendTestNotification(channelId?: string): Promise<{ ok: boolean; channelName: string }> {
    if (!this.client || !this.connected) {
      throw new Error('Discord bot is not connected. Connect your bot first.');
    }
    const targetId = (channelId ?? this.getAdminChannelId() ?? '').trim();
    if (!targetId) {
      throw new Error('Select an Admin Channel first before sending a test notice.');
    }

    const ch = (await this.client.channels.fetch(targetId)) as TextBasedChannel | null;
    if (!ch || !('send' in ch)) {
      throw new Error(`Channel ${targetId} was not found or cannot receive messages.`);
    }

    const embed = new EmbedBuilder()
      .setTitle('ServerForge Admin Channel Connected')
      .setDescription(
        `Test notice succeeded! **ServerForge v${this.config.appVersion}** will route enabled admin feeds (player join/leave, server audit, crashes, security, maintenance, and approval cards) here — keeping your Player App Channel completely clutter-free.`
      )
      .setColor(0x10b981)
      .addFields(
        { name: 'Bot Account', value: this.botTag ?? 'Connected', inline: true },
        { name: 'Mode', value: 'Zero-Clutter App + Optional Admin Feed', inline: true }
      )
      .setTimestamp();

    await ch.send({ embeds: [embed] });
    const channelName = 'name' in ch && typeof ch.name === 'string' ? `#${ch.name}` : targetId;
    return { ok: true, channelName };
  }

  private buildEmbed(outcome: {
    title: string;
    description: string;
    color: number;
    fields?: Array<{ name: string; value: string; inline?: boolean }>;
  }): EmbedBuilder {
    const embed = new EmbedBuilder()
      .setTitle(outcome.title)
      .setDescription(outcome.description)
      .setColor(outcome.color)
      .setTimestamp();
    if (outcome.fields && outcome.fields.length > 0) {
      embed.addFields(outcome.fields);
    }
    return embed;
  }

  private buildActionRow(instanceId: string, includeGuide = true): ActionRowBuilder<ButtonBuilder> {
    return buildServerActionRow(instanceId, includeGuide);
  }

  private buildOutcomeComponents(outcome: CommandOutcome): ActionRowBuilder<ButtonBuilder>[] {
    if (outcome.instanceIdForButtons) {
      return [this.buildActionRow(outcome.instanceIdForButtons, true)];
    }
    if (outcome.guideInstanceId) {
      return [buildGuideActionRow(outcome.guideInstanceId)];
    }
    return [];
  }

  private buildButtonRows(rows: StatusPanelButtonSpec[][]): ActionRowBuilder<ButtonBuilder>[] {
    const styleMap: Record<StatusPanelButtonSpec['style'], ButtonStyle> = {
      primary: ButtonStyle.Primary,
      secondary: ButtonStyle.Secondary,
      success: ButtonStyle.Success,
      danger: ButtonStyle.Danger,
    };

    return rows
      .filter((r) => r.length > 0)
      .slice(0, 5)
      .map((row) =>
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          ...row.slice(0, 5).map((btn) => {
            const builder = new ButtonBuilder()
              .setCustomId(btn.customId)
              .setLabel(btn.label.slice(0, 80))
              .setStyle(styleMap[btn.style]);
            if (btn.disabled) builder.setDisabled(true);
            return builder;
          })
        )
      );
  }

  private buildSelectRow(select: StatusPanelSelectSpec): ActionRowBuilder<StringSelectMenuBuilder> {
    const menu = new StringSelectMenuBuilder()
      .setCustomId(select.customId)
      .setPlaceholder(select.placeholder.slice(0, 150))
      .addOptions(
        select.options.slice(0, 25).map((opt) => {
          const item = new StringSelectMenuOptionBuilder()
            .setLabel(opt.label.slice(0, 100))
            .setValue(opt.value.slice(0, 100));
          if (opt.description) item.setDescription(opt.description.slice(0, 100));
          return item;
        })
      );
    return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
  }

  private buildStatusPanelComponents(
    selectMenu: StatusPanelSelectSpec | null,
    buttonRows: StatusPanelButtonSpec[][]
  ): Array<ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>> {
    const rows: Array<ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>> = [];
    if (selectMenu && selectMenu.options.length > 0) {
      rows.push(this.buildSelectRow(selectMenu));
    }
    const remainingSlots = Math.max(0, 5 - rows.length);
    for (const btnRow of this.buildButtonRows(buttonRows).slice(0, remainingSlots)) {
      rows.push(btnRow);
    }
    return rows;
  }

  private buildServerCardReply(card: ServerCardPayload): {
    embeds: EmbedBuilder[];
    components: ActionRowBuilder<ButtonBuilder>[];
  } {
    return {
      embeds: [this.buildEmbed(card)],
      components: this.buildButtonRows(card.buttonRows),
    };
  }

  /**
   * Updates the bot's Discord activity presence with live online servers & player counts (#191).
   */
  updateBotPresence(): void {
    if (!this.client?.user || !this.connected) return;
    try {
      const instances = this.orchestrator.listInstances().filter((i) => i.discordEnabled);
      const running = instances.filter((i) => i.status === 'running');
      const totalPlayers = running.reduce((acc, inst) => acc + (inst.stats?.playerCount ?? 0), 0);
      const activityText =
        running.length > 0
          ? `${running.length}/${instances.length} online • ${totalPlayers} player${totalPlayers === 1 ? '' : 's'}`
          : instances.length > 0
            ? `${instances.length} server${instances.length === 1 ? '' : 's'} ready`
            : 'ServerForge';
      this.client.user.setActivity(activityText, { type: ActivityType.Watching });
    } catch {
      // Non-fatal presence update error
    }
  }

  async postOrUpdateStatusPanel(
    channelIdOverride?: string,
    forceNewMessage = false,
    pageOverride?: number
  ): Promise<{ ok: boolean; channelId: string; messageId: string; updatedExisting: boolean }> {
    if (!this.client || !this.connected) {
      throw new Error('Discord bot is not connected. Connect your bot first.');
    }

    const settings = this.db.getSettings(this.config.publicHost);
    const targetChannelId = (channelIdOverride ?? settings.discordStatusPanelChannelId).trim();
    if (!targetChannelId) {
      throw new Error('Select a Player App Channel (Splash Screen) first.');
    }

    const ch = (await this.client.channels.fetch(targetChannelId)) as TextBasedChannel | null;
    if (!ch || !('send' in ch)) {
      throw new Error(`Channel ${targetChannelId} was not found or cannot receive messages.`);
    }

    if (pageOverride !== undefined) {
      this.currentPanelPage = Math.max(0, pageOverride);
    }

    const payload = this.handler.buildStatusPanelPayload(this.currentPanelPage, this.maintenanceBanner);
    this.currentPanelPage = payload.page;

    const embed = new EmbedBuilder()
      .setTitle(payload.title)
      .setDescription(payload.description)
      .setColor(payload.color)
      .setFooter({ text: `ServerForge v${this.config.appVersion} • Auto-updates live • All interactions are private` })
      .setTimestamp();
    if (payload.fields.length > 0) {
      embed.addFields(payload.fields);
    }
    const components = this.buildStatusPanelComponents(payload.selectMenu, payload.buttonRows);

    const canTryEdit =
      !forceNewMessage &&
      settings.discordStatusPanelMessageId &&
      settings.discordStatusPanelChannelId === targetChannelId &&
      'messages' in ch;

    if (canTryEdit) {
      try {
        const existingMsg = await ch.messages.fetch(settings.discordStatusPanelMessageId);
        await existingMsg.edit({ embeds: [embed], components });
        return {
          ok: true,
          channelId: targetChannelId,
          messageId: existingMsg.id,
          updatedExisting: true,
        };
      } catch {
        // Message was deleted in Discord — fall through and post a fresh splash screen
      }
    }

    const sent = await ch.send({ embeds: [embed], components });
    this.db.saveSettings(
      {
        discordStatusPanelChannelId: targetChannelId,
        discordStatusPanelMessageId: sent.id,
      },
      this.config.publicHost
    );
    return {
      ok: true,
      channelId: targetChannelId,
      messageId: sent.id,
      updatedExisting: false,
    };
  }

  scheduleStatusPanelUpdate(): void {
    this.updateBotPresence();
    if (!this.client || !this.connected) return;
    const settings = this.db.getSettings(this.config.publicHost);
    if (!settings.discordStatusPanelChannelId || !settings.discordStatusPanelMessageId) return;

    if (this.panelDebounceTimer) {
      clearTimeout(this.panelDebounceTimer);
    }
    this.panelDebounceTimer = setTimeout(() => {
      this.panelDebounceTimer = null;
      void this.postOrUpdateStatusPanel(undefined, false).catch((err) => {
        console.error('[DiscordBot] Auto-updating splash screen failed:', err);
      });
    }, 2000);
    this.panelDebounceTimer.unref?.();
  }

  /**
   * Posts a pending creation request approval card to the optional Admin Channel (#87, #192)
   * and saves its channel/message IDs so Web UI approvals sync the Discord card in-place.
   */
  async postApprovalCard(request: DiscordCreateRequest): Promise<void> {
    const card = this.handler.buildApprovalCardPayload(request);
    const sent = await this.sendAdminNotice('approvals', {
      title: card.title,
      description: card.description,
      color: card.color,
      fields: card.fields,
      components: this.buildButtonRows(card.buttonRows),
    });
    if (sent) {
      this.db.updateDiscordCreateRequestMessage(request.id, sent.channelId, sent.messageId);
    }
  }

  /**
   * Edits an existing Admin Channel approval card in-place once approved or denied (from Discord or Web UI) (#87).
   */
  async syncApprovalCard(request: DiscordCreateRequest): Promise<void> {
    this.scheduleStatusPanelUpdate();
    if (!this.client || !this.connected) return;
    if (!request.discordChannelId || !request.discordMessageId) return;
    try {
      const ch = (await this.client.channels.fetch(request.discordChannelId)) as TextBasedChannel | null;
      if (!ch || !('messages' in ch)) return;
      const msg = await ch.messages.fetch(request.discordMessageId);
      const card = this.handler.buildApprovalCardPayload(request);
      await msg.edit({
        embeds: [this.buildEmbed(card)],
        components: this.buildButtonRows(card.buttonRows),
      });
    } catch {
      // Non-fatal if original Admin Channel message was deleted
    }
  }

  /**
   * Posts a Flagged Server alert card with Admin quick action buttons to the Admin Channel (#232).
   */
  async postFlagAlertCard(inst: ServerInstance): Promise<void> {
    this.db.appendInstanceActivityLog({
      instanceId: inst.id,
      category: 'crash',
      icon: '🚩',
      summary: `Flagged: ${inst.flag?.reason ?? 'Reported by Discord user'}`,
      actor: inst.flag?.flaggedBy ?? null,
      source: 'discord',
    });
    const card = this.handler.buildFlagAlertCardPayload(inst);
    await this.sendAdminNotice('approvals', {
      title: card.title,
      description: card.description,
      color: card.color,
      fields: card.fields,
      components: this.buildButtonRows(card.buttonRows),
    });
    await this.syncAdminServerSplashCard(inst.id, 'crashes');
  }

  /**
   * Records a structured event for an instance and updates (or creates once) that server's
   * single live-updating Splash Card inside `#admin-logs` (#239) to eliminate channel spam.
   */
  async recordAndSyncAdminLogCard(params: {
    instanceId: string;
    logCategory: 'audit' | 'player' | 'crash';
    noticeCategory: DiscordAdminFeedCategory;
    icon: string;
    summary: string;
    actor?: string | null;
    source?: string | null;
  }): Promise<void> {
    this.db.appendInstanceActivityLog({
      instanceId: params.instanceId,
      category: params.logCategory,
      icon: params.icon,
      summary: params.summary,
      actor: params.actor ?? null,
      source: params.source ?? null,
    });
    await this.syncAdminServerSplashCard(params.instanceId, params.noticeCategory);
  }

  /**
   * Edits an existing per-server `#admin-logs` Splash Card in-place (or posts it once if not yet created).
   */
  async syncAdminServerSplashCard(
    instanceId: string,
    noticeCategory: DiscordAdminFeedCategory
  ): Promise<void> {
    if (!this.client || !this.connected) return;
    const settings = this.db.getSettings(this.config.publicHost);
    const channelId = (settings.discordAdminChannelId || settings.discordNotifyChannelId || '').trim();
    if (!channelId) return;

    const categoryEnabled =
      noticeCategory === 'player_activity'
        ? settings.discordAdminFeedPlayerActivity !== false
        : noticeCategory === 'server_audit'
          ? settings.discordAdminFeedServerAudit !== false
          : noticeCategory === 'crashes'
            ? settings.discordAdminFeedCrashes !== false
            : true;
    if (!categoryEnabled) return;

    const inst = this.orchestrator.getInstance(instanceId);
    if (!inst) return;
    const tpl = this.catalog.getTemplate(inst.gameId);
    const latestLogs = this.db.listInstanceActivityLogs(inst.id, { limit: 1 });
    const totalCount = this.db.countInstanceActivityLogs(inst.id);
    const card = buildAdminServerSplashCardPayload(
      inst,
      tpl?.name ?? inst.gameId,
      latestLogs[0] ?? null,
      totalCount
    );

    const embed = this.buildEmbed({
      title: card.title,
      description: card.description,
      color: card.color,
      fields: card.fields,
    });
    const components = this.buildButtonRows(card.buttonRows);

    try {
      const ch = (await this.client.channels.fetch(channelId)) as TextBasedChannel | null;
      if (!ch || !('send' in ch)) return;

      const saved = this.db.getAdminLogCardMessage(inst.id);
      if (saved && saved.channelId === channelId && 'messages' in ch) {
        try {
          const existingMsg = await ch.messages.fetch(saved.messageId);
          await existingMsg.edit({ embeds: [embed], components });
          return;
        } catch {
          // Message was deleted in Discord — fall through and post a fresh card
        }
      }

      const sent = await ch.send({ embeds: [embed], components });
      this.db.saveAdminLogCardMessage(inst.id, channelId, sent.id);
    } catch (err) {
      console.warn(
        `[DiscordBot] Failed to sync Admin Log Splash Card for "${inst.name}" in channel ${channelId}:`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  /**
   * Posts or refreshes the live per-server Splash Cards for ALL deployed servers inside `#admin-logs`.
   * Called automatically on bot startup, when saving the Admin Channel, and via the Web UI button.
   */
  async syncAllAdminServerSplashCards(
    options: { channelId?: string; repost?: boolean } = {}
  ): Promise<{ ok: true; channelId: string; syncedCount: number; totalInstances: number; errors: string[] }> {
    if (!this.client || !this.connected) {
      throw new Error('Discord bot is not connected.');
    }
    const settings = this.db.getSettings(this.config.publicHost);
    const channelId = (
      options.channelId ||
      settings.discordAdminChannelId ||
      settings.discordNotifyChannelId ||
      ''
    ).trim();
    if (!channelId) {
      throw new Error('No Admin Channel is configured. Select an Admin Channel first.');
    }

    if (options.channelId && options.channelId !== settings.discordAdminChannelId) {
      this.db.saveSettings(
        { discordAdminChannelId: channelId, discordNotifyChannelId: channelId },
        this.config.publicHost
      );
    }

    const ch = (await this.client.channels.fetch(channelId).catch(() => null)) as TextBasedChannel | null;
    if (!ch || !('send' in ch)) {
      throw new Error(
        `Cannot access Admin Channel (${channelId}). Verify the bot has View Channel, Send Messages, Embed Links, and Read Message History permissions in that channel.`
      );
    }

    const instances = this.orchestrator.listInstances();
    let syncedCount = 0;
    const errors: string[] = [];

    for (const inst of instances) {
      try {
        if (options.repost) {
          this.db.deleteAdminLogCardMessage(inst.id);
        }
        const tpl = this.catalog.getTemplate(inst.gameId);
        const latestLogs = this.db.listInstanceActivityLogs(inst.id, { limit: 1 });
        const totalCount = this.db.countInstanceActivityLogs(inst.id);
        const card = buildAdminServerSplashCardPayload(
          inst,
          tpl?.name ?? inst.gameId,
          latestLogs[0] ?? null,
          totalCount
        );
        const embed = this.buildEmbed({
          title: card.title,
          description: card.description,
          color: card.color,
          fields: card.fields,
        });
        const components = this.buildButtonRows(card.buttonRows);

        const saved = this.db.getAdminLogCardMessage(inst.id);
        let edited = false;
        if (saved && saved.channelId === channelId && 'messages' in ch) {
          try {
            const existingMsg = await ch.messages.fetch(saved.messageId);
            await existingMsg.edit({ embeds: [embed], components });
            edited = true;
          } catch {
            // Deleted in Discord — fall through and post a new card
          }
        }
        if (!edited) {
          const sent = await ch.send({ embeds: [embed], components });
          this.db.saveAdminLogCardMessage(inst.id, channelId, sent.id);
        }
        syncedCount += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${inst.name}: ${msg}`);
      }
    }

    if (instances.length > 0 && syncedCount === 0 && errors.length > 0) {
      throw new Error(`Failed to post Admin Log Splash Cards: ${errors[0]}`);
    }

    return { ok: true, channelId, syncedCount, totalInstances: instances.length, errors };
  }

  private startBackgroundTimers(): void {
    this.stopBackgroundTimers();

    // Refresh live splash screen every 60s for idle countdowns & live player counts
    this.panelRefreshInterval = setInterval(() => {
      if (!this.client || !this.connected) return;
      const settings = this.db.getSettings(this.config.publicHost);
      if (settings.discordStatusPanelChannelId && settings.discordStatusPanelMessageId) {
        void this.postOrUpdateStatusPanel(undefined, false).catch(() => {});
      }
      this.updateBotPresence();
    }, 60_000);
    this.panelRefreshInterval.unref?.();
  }

  private stopBackgroundTimers(): void {
    if (this.panelDebounceTimer) {
      clearTimeout(this.panelDebounceTimer);
      this.panelDebounceTimer = null;
    }
    if (this.panelRefreshInterval) {
      clearInterval(this.panelRefreshInterval);
      this.panelRefreshInterval = null;
    }
  }

  private extractActor(interaction: Interaction): DiscordActorContext {
    const member = interaction.member;
    let roleIds: string[] = [];
    let isGuildAdmin = false;

    if (member && 'roles' in member) {
      if (Array.isArray(member.roles)) {
        roleIds = member.roles;
      } else if ('cache' in member.roles) {
        roleIds = Array.from(member.roles.cache.keys());
      }
    }
    if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      isGuildAdmin = true;
    }

    return {
      userId: interaction.user.id,
      username: interaction.user.username,
      roleIds,
      isGuildAdmin,
      channelId: interaction.channelId,
    };
  }

  private bindOrchestratorEvents(): void {
    this.orchestrator.on('instance:update', () => {
      this.scheduleStatusPanelUpdate();
    });

    this.orchestrator.on('instance:deleted', (deletedId?: string) => {
      this.scheduleStatusPanelUpdate();
      if (deletedId) {
        this.db.deleteAdminLogCardMessage(deletedId);
      }
    });

    // Unified cross-game player activity events -> per-server #admin-logs Splash Card (#193, #239)
    this.orchestrator.on('player:activity', async (ev: PlayerActivityEvent) => {
      this.scheduleStatusPanelUpdate();
      const notice = formatPlayerActivityMessage(
        ev.instanceName,
        ev.joined,
        ev.left,
        ev.playerCount,
        ev.maxPlayers,
        ev.countDelta
      );
      if (notice) {
        await this.recordAndSyncAdminLogCard({
          instanceId: ev.instanceId,
          logCategory: 'player',
          noticeCategory: 'player_activity',
          icon: ev.joined.length > 0 || ev.countDelta > 0 ? '🎮' : '🚪',
          summary: notice.description.replace(/\n+/g, ' • '),
          source: 'game',
        });
      }
    });

    // Server lifecycle & Discord/Web user audit events -> per-server #admin-logs Splash Card (#192, #239)
    this.orchestrator.on('instance:audit', async (ev: InstanceAuditEvent) => {
      const iconMap: Record<InstanceAuditEvent['action'], string> = {
        create: '🛠️',
        start: '▶️',
        stop: '⏹️',
        backup: '💾',
        say: '📢',
        whitelist: '📋',
        promote_permanent: '📌',
      };
      await this.recordAndSyncAdminLogCard({
        instanceId: ev.instance.id,
        logCategory: 'audit',
        noticeCategory: 'server_audit',
        icon: iconMap[ev.action],
        summary: ev.summary,
        actor: ev.actor,
        source: ev.source,
      });
    });

    // Idle shutdown warnings surface inside the live App Splash Screen — NEVER post channel spam (#184, #191)
    this.orchestrator.on('lease:warning', () => {
      this.scheduleStatusPanelUpdate();
    });

    // Idle auto-shutdown completions -> per-server #admin-logs Splash Card (#184, #191, #239)
    this.orchestrator.on('lease:expired', async ({ instance, reason }) => {
      this.scheduleStatusPanelUpdate();
      await this.recordAndSyncAdminLogCard({
        instanceId: instance.id,
        logCategory: 'audit',
        noticeCategory: 'server_audit',
        icon: '⏹️',
        summary:
          reason === 'idle'
            ? 'Auto-shutdown complete (empty past idle grace timer).'
            : 'Temporary session ended; saved world and shut down.',
        source: 'system',
      });
    });

    // Crash alerts -> per-server #admin-logs Splash Card (#191, #192, #239)
    this.orchestrator.on('instance:crash', async ({ instance, crash }) => {
      this.scheduleStatusPanelUpdate();
      const headline = crash.analysis?.headline || crash.reason || `Exited unexpectedly (code ${crash.exitCode ?? '?'})`;
      await this.recordAndSyncAdminLogCard({
        instanceId: instance.id,
        logCategory: 'crash',
        noticeCategory: 'crashes',
        icon: '⚠️',
        summary: `Server crash: ${headline}`,
        source: 'watchdog',
      });
    });
  }

  private buildCommandDefinitions() {
    return buildServerSlashCommands();
  }

  private async loginClient(token: string, waitForReady = false): Promise<void> {
    await this.stop();
    this.connecting = true;
    this.lastError = null;

    const client = new Client({
      intents: [GatewayIntentBits.Guilds],
    });
    this.client = client;

    const readyPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Timed out waiting for Discord Gateway connection (15s).'));
      }, 15_000);
      timeout.unref?.();

      client.once('ready', async (readyClient) => {
        clearTimeout(timeout);
        this.connected = true;
        this.connecting = false;
        this.botTag = readyClient.user.tag;
        this.botId = readyClient.user.id;
        this.applicationId = readyClient.application?.id ?? readyClient.user.id;
        this.lastError = null;
        console.log(`[DiscordBot] Connected as ${this.botTag}`);
        this.startBackgroundTimers();
        this.updateBotPresence();
        await this.registerSlashCommands(this.applicationId, token);
        this.scheduleStatusPanelUpdate();
        void this.syncAllAdminServerSplashCards().catch(() => {});
        resolve();
      });

      client.once('error', (err) => {
        clearTimeout(timeout);
        this.lastError = err.message;
        reject(err);
      });
    });

    client.on('guildCreate', async (guild) => {
      console.log(`[DiscordBot] Joined Discord server "${guild.name}" (${guild.id})`);
      if (this.applicationId) {
        await this.registerSlashCommands(this.applicationId, token, guild.id);
      }
    });

    client.on('interactionCreate', async (interaction) => {
      try {
        if (interaction.isAutocomplete()) {
          const focused = interaction.options.getFocused(true);
          if (focused.name === 'game') {
            await interaction.respond(this.handler.getGameAutocompleteChoices(String(focused.value)));
          } else {
            await interaction.respond(this.handler.getAutocompleteChoices(String(focused.value)));
          }
          return;
        }

        if (interaction.isStringSelectMenu()) {
          await this.handleSelectMenuInteraction(interaction);
          return;
        }

        if (interaction.isModalSubmit()) {
          await this.handleModalSubmitInteraction(interaction);
          return;
        }

        if (interaction.isButton()) {
          await this.handleButtonInteraction(interaction);
          return;
        }

        if (interaction.isChatInputCommand() && interaction.commandName === 'server') {
          await this.handleSlashCommand(interaction);
        }
      } catch (err) {
        console.error('[DiscordBot] Interaction error:', err);
      }
    });

    try {
      await client.login(token);
      if (waitForReady) {
        await readyPromise;
      } else {
        void readyPromise.catch((err) => {
          this.connecting = false;
          this.lastError = err instanceof Error ? err.message : String(err);
          console.error('[DiscordBot] Gateway ready error:', err);
        });
      }
    } catch (err) {
      this.connecting = false;
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      await this.stop();
      throw err;
    }
  }

  private pruneExpiredCreateDrafts(): void {
    const now = Date.now();
    for (const [id, draft] of this.createDrafts.entries()) {
      if (draft.expiresAtMs <= now) this.createDrafts.delete(id);
    }
  }

  private buildPickerReply(payload: StatusPanelPayload): {
    embeds: EmbedBuilder[];
    components: Array<ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>>;
  } {
    const components: Array<ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>> = [];
    if (payload.selectMenu && payload.selectMenu.options.length > 0) {
      components.push(this.buildSelectRow(payload.selectMenu));
    }
    components.push(...this.buildButtonRows(payload.buttonRows));
    return {
      embeds: [this.buildEmbed(payload)],
      components,
    };
  }

  private buildGameSearchModal(): ModalBuilder {
    return new ModalBuilder()
      .setCustomId('sf:modal_game_search')
      .setTitle('Search Game Catalog')
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId('query')
            .setLabel('Game Name or Keyword')
            .setPlaceholder('e.g. Minecraft, Zomboid, Factorio, Rust, Palworld…')
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setMaxLength(60)
        )
      );
  }

  private buildCreateStep2Payload(
    actor: DiscordActorContext,
    draftId: string
  ): {
    embeds: EmbedBuilder[];
    components: Array<ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>>;
  } {
    this.pruneExpiredCreateDrafts();
    const draft = this.createDrafts.get(draftId);
    if (!draft) {
      return {
        embeds: [
          this.buildEmbed({
            title: 'Session Expired',
            description: 'This server creation session expired. Click **➕ Create New Server** to start again.',
            color: 0xf59e0b,
          }),
        ],
        components: this.buildButtonRows([
          [{ customId: 'sf:create_back_step1', label: '← Pick a Game', style: 'secondary' }],
        ]),
      };
    }

    const template = this.catalog.getTemplate(draft.gameId);
    if (!template) {
      return {
        embeds: [
          this.buildEmbed({
            title: 'Unknown Game Template',
            description: `Could not locate template \`${draft.gameId}\`.`,
            color: 0xef4444,
          }),
        ],
        components: [],
      };
    }

    const settings = this.db.getSettings(this.config.publicHost);
    const existingInstances = this.orchestrator.listInstances();
    const existingSameGame = existingInstances.filter(
      (i) => i.gameId === template.id && i.discordEnabled
    );
    const ramConfig = buildDiscordRamDropdownOptions(template, settings);
    const selectedRamGb = ramConfig.options.some((o) => o.gb === draft.ramGb)
      ? draft.ramGb
      : ramConfig.defaultGb;
    draft.ramGb = selectedRamGb;

    const runningCount = this.orchestrator.getRunningCount();
    const changedDefaults = selectedRamGb > template.resources.recommendedRamGb;
    const perm = canUserInstantCreateGame(actor, template.id, settings, existingInstances, {
      runningServerCount: runningCount,
      changedDefaults,
    });
    const needsApproval = perm.mode === 'approval_required';

    const descLines: string[] = [];
    if (existingSameGame.length > 0) {
      const listStr = existingSameGame
        .slice(0, 3)
        .map((s) => `**${s.name}** (${s.status.toUpperCase()})`)
        .join(', ');
      descLines.push(
        `⚠️ **Existing ${template.shortName} server(s) found:** ${listStr}. Click **▶ Open Existing** below to play instead of creating another.`
      );
    }

    if (needsApproval) {
      const reasonLabels: Record<string, string> = {
        duplicate_game: `A ${template.shortName} server already exists`,
        custom_defaults: `Custom RAM (${selectedRamGb} GB > ${template.resources.recommendedRamGb} GB default)`,
        online_server_limit: `${runningCount}/${settings.discordApprovalOnlineServerThreshold ?? 2} servers already online`,
        restricted_game: `${template.shortName} requires Admin approval`,
        self_service_disabled: 'Self-service creation is set to Admin approval',
        non_allowed_role: 'Your role requires Admin approval',
      };
      descLines.push(
        `⏳ **Admin Approval Required:** ${reasonLabels[perm.reason] ?? perm.reason}.`
      );
    } else {
      descLines.push(
        `⚡ **Instant Deploy & Auto-Boot:** Ready to install and boot immediately with **${selectedRamGb} GB RAM**.`
      );
    }

    const embed = new EmbedBuilder()
      .setTitle(`Configure ${template.name} — Step 2 of 2`)
      .setDescription(descLines.join('\n\n'))
      .setColor(needsApproval ? 0xf59e0b : 0x10b981)
      .addFields(
        { name: 'Selected RAM', value: `**${selectedRamGb} GB** (Allowed: ${ramConfig.minGb}–${ramConfig.maxGb} GB)`, inline: true },
        { name: 'Game Default', value: `${template.resources.recommendedRamGb} GB`, inline: true }
      )
      .setFooter({ text: 'Pick RAM below, then click Name & Deploy to finish.' })
      .setTimestamp();

    const ramMenu = new StringSelectMenuBuilder()
      .setCustomId(`sf:create_ram_pick:${draft.id}`)
      .setPlaceholder(`RAM Allocation: ${selectedRamGb} GB`)
      .addOptions(
        ramConfig.options.map((opt) =>
          new StringSelectMenuOptionBuilder()
            .setLabel(opt.label)
            .setValue(String(opt.gb))
            .setDescription(opt.description)
            .setDefault(opt.gb === selectedRamGb)
        )
      );

    const actionButtons: StatusPanelButtonSpec[] = [];
    if (existingSameGame[0]) {
      actionButtons.push({
        customId: `sf:card_open:${existingSameGame[0].id}`,
        label: `▶ Open Existing "${existingSameGame[0].name}"`.slice(0, 80),
        style: 'success',
      });
    }
    actionButtons.push({
      customId: `sf:create_name_modal:${draft.id}`,
      label: needsApproval
        ? `⏳ Name & Request (${selectedRamGb} GB)`
        : `⚡ Name & Deploy (${selectedRamGb} GB)`,
      style: 'primary',
    });
    actionButtons.push({
      customId: 'sf:create_back_step1',
      label: '← Pick Different Game',
      style: 'secondary',
    });

    return {
      embeds: [embed],
      components: [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(ramMenu),
        ...this.buildButtonRows([actionButtons]),
      ],
    };
  }

  private buildCreateModal(gameId: string, draftId?: string): ModalBuilder {
    const template = this.catalog.getTemplate(gameId);
    const titleName = template?.shortName ?? gameId;
    const modal = new ModalBuilder()
      .setCustomId(draftId ? `sf:modal_create_draft:${draftId}` : `sf:modal_create:${gameId}`)
      .setTitle(`New ${titleName} Server`.slice(0, 45));

    const nameInput = new TextInputBuilder()
      .setCustomId('server_name')
      .setLabel('Server Display Name')
      .setPlaceholder(`e.g. Weekend ${titleName}`)
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMinLength(2)
      .setMaxLength(50);

    const rows: ActionRowBuilder<TextInputBuilder>[] = [
      new ActionRowBuilder<TextInputBuilder>().addComponents(nameInput),
    ];

    if (gameId === 'minecraft-curseforge' || gameId === 'minecraft-modrinth') {
      rows.push(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId('modpack')
            .setLabel(gameId === 'minecraft-curseforge' ? 'Modpack (Name, Shorthand like ATM10, or URL)' : 'Modrinth Modpack Slug or ID')
            .setPlaceholder(gameId === 'minecraft-curseforge' ? 'e.g. ATM10, Prominence II, or CurseForge URL' : 'e.g. fabulously-optimized')
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setMaxLength(200)
        )
      );
    } else if (gameId === 'minecraft') {
      rows.push(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId('version')
            .setLabel('Minecraft Version (optional, default: LATEST)')
            .setPlaceholder('e.g. 1.21.4 or LATEST')
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setMaxLength(32)
        )
      );
    }

    rows.push(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('password')
          .setLabel('Join Password (optional)')
          .setPlaceholder('Leave blank for no server password')
          .setStyle(TextInputStyle.Short)
          .setRequired(false)
          .setMaxLength(64)
      )
    );

    modal.addComponents(...rows.slice(0, 5));
    return modal;
  }

  private async buildCreateOutcomePayload(result: CreateSubmissionOutcome): Promise<{
    embeds: EmbedBuilder[];
    components: Array<ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>>;
  }> {
    if (result.kind === 'created') {
      this.scheduleStatusPanelUpdate();
      const row: StatusPanelButtonSpec[] = [];
      if (result.instance.status === 'stopped' || result.instance.status === 'error') {
        row.push({ customId: `sf:card_start:${result.instance.id}`, label: 'Start Now', style: 'success' });
      }
      row.push(
        { customId: `sf:card_guide:${result.instance.id}`, label: 'How to Connect', style: 'secondary' },
        { customId: `sf:card_refresh:${result.instance.id}`, label: 'Refresh Status', style: 'secondary' }
      );
      return {
        embeds: [this.buildEmbed(result.outcome)],
        components: this.buildButtonRows([row]),
      };
    }

    if (result.kind === 'queued_approval') {
      await this.postApprovalCard(result.request);
      return {
        embeds: [this.buildEmbed(result.outcome)],
        components: [],
      };
    }

    if (result.kind === 'disambiguate_modpack') {
      const desc = result.fuzzyMatched
        ? `Searched CurseForge for **${result.expandedQuery}** (from \`${result.originalQuery}\`). Pick the exact modpack below so ServerForge never guesses the wrong pack:`
        : `Multiple CurseForge modpacks match \`${result.originalQuery}\`. Pick the exact modpack below:`;
      const embed = new EmbedBuilder()
        .setTitle('Pick Exact CurseForge Modpack')
        .setDescription(desc)
        .setColor(0xf59e0b)
        .setFooter({ text: 'Selection expires in 10 minutes' })
        .setTimestamp();

      const components: Array<ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>> = [
        this.buildSelectRow(result.selectMenu),
        ...this.buildButtonRows([
          [{ customId: `sf:modpack_cancel:${result.draftId}`, label: 'Cancel', style: 'secondary' }],
        ]),
      ];
      return { embeds: [embed], components };
    }

    return {
      embeds: [this.buildEmbed(result.outcome)],
      components: [],
    };
  }

  async handleSelectMenuInteraction(interaction: StringSelectMenuInteraction): Promise<void> {
    const actor = this.extractActor(interaction);
    const customId = interaction.customId;
    const selected = interaction.values[0];
    if (!selected) return;

    // 1. Existing server selector -> opens ONE private ephemeral Server Card (#191, #224)
    if (customId === 'sf:select_server') {
      if (interaction.message?.flags?.has?.('Ephemeral')) {
        await interaction.deferUpdate();
      } else {
        await interaction.deferReply({ ephemeral: true });
      }
      const inst = this.orchestrator.getInstance(selected);
      if (inst && inst.status === 'running') {
        await this.orchestrator.refreshInstanceStats(inst.id).catch(() => null);
      }
      const card = this.handler.buildServerCardPayload(actor, selected);
      await interaction.editReply(this.buildServerCardReply(card));
      return;
    }

    // 2. Step 1 Game Picker -> transitions in-place to Step 2 (RAM Dropdown + Same-Game Detection) (#222, #224, #236)
    if (customId === 'sf:create_game_pick' || customId === 'sf:create_pick_game') {
      this.pruneExpiredCreateDrafts();
      // Enforce single active Create draft per user so older open ephemeral windows cannot spam-create (#236)
      for (const [oldId, oldDraft] of this.createDrafts.entries()) {
        if (oldDraft.userId === actor.userId) {
          this.createDrafts.delete(oldId);
        }
      }
      const template = this.catalog.getTemplate(selected);
      const settings = this.db.getSettings(this.config.publicHost);
      const ramConfig = template ? buildDiscordRamDropdownOptions(template, settings) : null;
      const draftId = crypto.randomBytes(6).toString('hex');
      this.createDrafts.set(draftId, {
        id: draftId,
        userId: actor.userId,
        gameId: selected,
        ramGb: ramConfig?.defaultGb ?? 4,
        expiresAtMs: Date.now() + 10 * 60_000,
      });
      await interaction.update(this.buildCreateStep2Payload(actor, draftId));
      return;
    }

    // 3. Step 2 RAM Dropdown -> updates selected RAM in-place (#222)
    if (customId.startsWith('sf:create_ram_pick:')) {
      const draftId = customId.slice('sf:create_ram_pick:'.length);
      const draft = this.createDrafts.get(draftId);
      const parsedGb = Number.parseInt(selected, 10);
      if (draft && Number.isFinite(parsedGb) && parsedGb > 0) {
        draft.ramGb = parsedGb;
      }
      await interaction.update(this.buildCreateStep2Payload(actor, draftId));
      return;
    }

    // 4. Modpack disambiguation dropdown -> updates ephemeral message in-place (#89)
    if (customId.startsWith('sf:modpack_pick:')) {
      const draftId = customId.slice('sf:modpack_pick:'.length);
      await interaction.deferUpdate();
      const result = await this.handler.handleModpackDraftSelection(actor, draftId, selected);
      const replyPayload = await this.buildCreateOutcomePayload(result);
      await interaction.editReply(replyPayload);
    }
  }

  async handleModalSubmitInteraction(interaction: ModalSubmitInteraction): Promise<void> {
    const actor = this.extractActor(interaction);
    const customId = interaction.customId;

    // 0. Search Game Modal in Step 1 (#224)
    if (customId === 'sf:modal_game_search') {
      const query = interaction.fields.getTextInputValue('query').trim();
      const picker = this.handler.buildCreateGamePickerPayload(actor, { searchQuery: query, page: 0 });
      if (interaction.isFromMessage()) {
        await interaction.update(this.buildPickerReply(picker));
      } else {
        await interaction.reply({ ...this.buildPickerReply(picker), ephemeral: true });
      }
      return;
    }

    // 1. Admin Broadcast Modal (#192)
    if (customId.startsWith('sf:modal_say:')) {
      const instanceId = customId.slice('sf:modal_say:'.length);
      await interaction.deferReply({ ephemeral: true });
      const msg = interaction.fields.getTextInputValue('message');
      const outcome = await this.handler.handleSay(actor, instanceId, msg);
      const card = this.handler.buildServerCardPayload(actor, instanceId, {
        notice: outcome.ok ? `Broadcast sent: "${msg.trim()}"` : outcome.description,
        noticeTone: outcome.ok ? 'success' : 'error',
      });
      await interaction.editReply(this.buildServerCardReply(card));
      return;
    }

    // 2. Admin Whitelist Modal (#192)
    if (customId.startsWith('sf:modal_whitelist:')) {
      const instanceId = customId.slice('sf:modal_whitelist:'.length);
      await interaction.deferReply({ ephemeral: true });
      const rawAction = interaction.fields.getTextInputValue('action').trim().toLowerCase();
      const action: 'add' | 'remove' | 'list' =
        rawAction === 'remove' ? 'remove' : rawAction === 'list' ? 'list' : 'add';
      const player = interaction.fields.getTextInputValue('player').trim() || undefined;
      const outcome = await this.handler.handleWhitelist(actor, instanceId, action, player);
      const card = this.handler.buildServerCardPayload(actor, instanceId, {
        notice: outcome.ok ? `${outcome.title}: ${outcome.description}` : outcome.description,
        noticeTone: outcome.ok ? 'success' : 'error',
      });
      await interaction.editReply(this.buildServerCardReply(card));
      return;
    }

    // 2b. Flag Issue Modal (#232)
    if (customId.startsWith('sf:modal_flag:')) {
      const instanceId = customId.slice('sf:modal_flag:'.length);
      const reason = interaction.fields.getTextInputValue('reason').trim();
      const res = this.handler.handleFlagSubmission(actor, instanceId, reason);
      const card = this.handler.buildServerCardPayload(actor, instanceId, {
        notice: res.message,
        noticeTone: res.ok ? 'warn' : 'error',
      });
      if (interaction.isFromMessage()) {
        await interaction.update(this.buildServerCardReply(card));
      } else {
        await interaction.reply({ ...this.buildServerCardReply(card), ephemeral: true });
      }
      if (res.ok && res.instance) {
        await this.postFlagAlertCard(res.instance);
      }
      return;
    }

    // 2c. Extend Idle Grace Modal (m for minutes, h for hours, whole numbers only, #238)
    if (customId.startsWith('sf:modal_extend:')) {
      const instanceId = customId.slice('sf:modal_extend:'.length);
      const rawDuration = interaction.fields.getTextInputValue('duration');
      const parsed = parseExtendDurationInput(rawDuration);
      if (!parsed.ok) {
        const card = this.handler.buildServerCardPayload(actor, instanceId, {
          notice: parsed.error,
          noticeTone: 'error',
        });
        if (interaction.isFromMessage()) {
          await interaction.update(this.buildServerCardReply(card));
        } else {
          await interaction.reply({ ...this.buildServerCardReply(card), ephemeral: true });
        }
        return;
      }

      const outcome = this.handler.handleExtend(actor, instanceId, parsed.minutes);
      const updatedInst = this.orchestrator.getInstance(instanceId);
      const newIdleMins = updatedInst?.activeLease?.idleTimeoutMinutes;
      const clearNotice = outcome.ok
        ? `Added **${parsed.formatted}** — Idle grace is now **${newIdleMins ?? parsed.minutes}m** after empty (max 24h cap).`
        : outcome.description;
      const card = this.handler.buildServerCardPayload(actor, instanceId, {
        notice: clearNotice,
        noticeTone: outcome.ok ? 'success' : 'warn',
      });
      if (interaction.isFromMessage()) {
        await interaction.update(this.buildServerCardReply(card));
      } else {
        await interaction.reply({ ...this.buildServerCardReply(card), ephemeral: true });
      }
      if (outcome.ok) {
        this.scheduleStatusPanelUpdate();
        await this.recordAndSyncAdminLogCard({
          instanceId,
          logCategory: 'audit',
          noticeCategory: 'server_audit',
          icon: '⏱️',
          summary: `Extended idle grace by ${parsed.formatted} (now ${newIdleMins ?? parsed.minutes}m)`,
          actor: actor.username,
          source: 'discord',
        });
      }
      return;
    }

    // 3. New Server Modal from 2-Step Wizard (RAM comes from dropdown draft) (#46, #87, #89, #222)
    if (customId.startsWith('sf:modal_create_draft:') || customId.startsWith('sf:modal_create:')) {
      await interaction.deferReply({ ephemeral: true });
      let gameId: string;
      let ramGb: number | undefined;

      if (customId.startsWith('sf:modal_create_draft:')) {
        const draftId = customId.slice('sf:modal_create_draft:'.length);
        const draft = this.createDrafts.get(draftId);
        if (!draft) {
          await interaction.editReply({
            embeds: [
              this.buildEmbed({
                title: 'Session Expired',
                description: 'Your server creation session expired. Click **➕ Create New Server** to try again.',
                color: 0xf59e0b,
              }),
            ],
          });
          return;
        }
        gameId = draft.gameId;
        ramGb = draft.ramGb;
        this.createDrafts.delete(draftId);
      } else {
        gameId = customId.slice('sf:modal_create:'.length);
      }

      const getOptionalField = (fieldId: string): string | undefined => {
        try {
          const val = interaction.fields.getTextInputValue(fieldId).trim();
          return val || undefined;
        } catch {
          return undefined;
        }
      };
      const name = interaction.fields.getTextInputValue('server_name');
      const modpack = getOptionalField('modpack');
      const version = getOptionalField('version');
      const password = getOptionalField('password');

      const result = await this.handler.handleCreateSubmission(actor, {
        gameId,
        name,
        modpack,
        version,
        password,
        ramGb,
      });
      const replyPayload = await this.buildCreateOutcomePayload(result);
      await interaction.editReply(replyPayload);
    }
  }

  async handleButtonInteraction(interaction: ButtonInteraction): Promise<void> {
    const parts = interaction.customId.split(':');
    const action = parts[1];
    const targetId = parts[2];
    const actor = this.extractActor(interaction);

    // --- Splash Screen utility buttons ---
    if (action === 'panel_refresh') {
      await interaction.deferUpdate();
      await this.postOrUpdateStatusPanel(interaction.channelId, false);
      return;
    }

    if (action === 'panel_page' && targetId !== undefined) {
      await interaction.deferUpdate();
      const nextPage = Number.parseInt(targetId, 10) || 0;
      await this.postOrUpdateStatusPanel(interaction.channelId, false, nextPage);
      return;
    }

    if (action === 'launch_open') {
      const picker = this.handler.buildLaunchPickerPayload(actor, 0);
      await interaction.reply({ ...this.buildPickerReply(picker), ephemeral: true });
      return;
    }

    if (action === 'launch_page' && targetId !== undefined) {
      const nextPage = Number.parseInt(targetId, 10) || 0;
      const picker = this.handler.buildLaunchPickerPayload(actor, nextPage);
      await interaction.update(this.buildPickerReply(picker));
      return;
    }

    if (action === 'create_open') {
      const picker = this.handler.buildCreateGamePickerPayload(actor);
      await interaction.reply({ ...this.buildPickerReply(picker), ephemeral: true });
      return;
    }

    if (action === 'create_back_step1' || action === 'create_game_clear_search') {
      const picker = this.handler.buildCreateGamePickerPayload(actor, { searchQuery: '', page: 0 });
      await interaction.update(this.buildPickerReply(picker));
      return;
    }

    if (action === 'create_game_search_modal') {
      await interaction.showModal(this.buildGameSearchModal());
      return;
    }

    if (action === 'create_game_page' && targetId !== undefined) {
      const nextPage = Number.parseInt(targetId, 10) || 0;
      const q = parts[3] ? decodeURIComponent(parts.slice(3).join(':')) : '';
      const picker = this.handler.buildCreateGamePickerPayload(actor, { searchQuery: q, page: nextPage });
      await interaction.update(this.buildPickerReply(picker));
      return;
    }

    if (action === 'create_name_modal' && targetId) {
      this.pruneExpiredCreateDrafts();
      const draft = this.createDrafts.get(targetId);
      if (!draft) {
        await interaction.update(this.buildCreateStep2Payload(actor, targetId));
        return;
      }
      await interaction.showModal(this.buildCreateModal(draft.gameId, draft.id));
      return;
    }

    if (action === 'card_open' && targetId) {
      await interaction.deferUpdate();
      const inst = this.orchestrator.getInstance(targetId);
      if (inst && inst.status === 'running') {
        await this.orchestrator.refreshInstanceStats(inst.id).catch(() => null);
      }
      const card = this.handler.buildServerCardPayload(actor, targetId);
      await interaction.editReply(this.buildServerCardReply(card));
      return;
    }

    // --- Ephemeral Server Card in-place buttons (#191, #192) ---
    if (action === 'card_start' && targetId) {
      // Acknowledge immediately and show live booting state inside the SAME ephemeral message
      const bootingCard = this.handler.buildServerCardPayload(actor, targetId, {
        isBooting: true,
        notice: 'Booting server… this card will update once it is online.',
        noticeTone: 'info',
      });
      await interaction.update(this.buildServerCardReply(bootingCard));
      const outcome = await this.handler.handleStart(actor, targetId);
      const finalCard = this.handler.buildServerCardPayload(actor, targetId, {
        notice: outcome.ok
          ? `Online! Copy the join address above or click **How to Connect**.`
          : outcome.description,
        noticeTone: outcome.ok ? 'success' : 'error',
      });
      await interaction.editReply(this.buildServerCardReply(finalCard));
      this.scheduleStatusPanelUpdate();
      return;
    }

    if (action === 'card_stop' && targetId) {
      const stoppingCard = this.handler.buildServerCardPayload(actor, targetId, {
        notice: 'Saving world and shutting down…',
        noticeTone: 'info',
      });
      await interaction.update(this.buildServerCardReply(stoppingCard));
      const outcome = await this.handler.handleStop(actor, targetId);
      const finalCard = this.handler.buildServerCardPayload(actor, targetId, {
        notice: outcome.ok ? `Saved and stopped by **${actor.username}**.` : outcome.description,
        noticeTone: outcome.ok ? 'success' : 'error',
      });
      await interaction.editReply(this.buildServerCardReply(finalCard));
      this.scheduleStatusPanelUpdate();
      return;
    }

    if (action === 'card_extend' && targetId) {
      await interaction.deferUpdate();
      const outcome = this.handler.handleExtend(actor, targetId, 30);
      const card = this.handler.buildServerCardPayload(actor, targetId, {
        notice: outcome.ok ? outcome.description : outcome.description,
        noticeTone: outcome.ok ? 'success' : 'warn',
      });
      await interaction.editReply(this.buildServerCardReply(card));
      this.scheduleStatusPanelUpdate();
      return;
    }

    if (action === 'card_extend_modal' && targetId) {
      const inst = this.orchestrator.getInstance(targetId);
      if (!inst) {
        await interaction.reply({ content: 'Server not found.', ephemeral: true });
        return;
      }
      const modalTitle = `Extend Idle Grace — ${inst.name}`.slice(0, 45);
      const modal = new ModalBuilder()
        .setCustomId(`sf:modal_extend:${targetId}`)
        .setTitle(modalTitle)
        .addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId('duration')
              .setLabel('Additional time (m for minutes, h for hours)')
              .setPlaceholder('e.g. 30m, 90m, 2h, 4h (whole numbers only)')
              .setStyle(TextInputStyle.Short)
              .setRequired(true)
              .setMinLength(1)
              .setMaxLength(10)
          )
        );
      await interaction.showModal(modal);
      return;
    }

    if (action === 'admin_logs_view' && targetId) {
      const settings = this.db.getSettings(this.config.publicHost);
      if (!hasDiscordAdminAccess(actor, settings)) {
        await interaction.reply({
          content: 'Only Discord Admins or configured Admin Roles can view full server activity logs.',
          ephemeral: true,
        });
        return;
      }
      const inst = this.orchestrator.getInstance(targetId);
      if (!inst) {
        await interaction.reply({ content: 'Server instance not found.', ephemeral: true });
        return;
      }
      const rawCat = parts[3] ?? 'all';
      const category: AdminLogFilterCategory =
        rawCat === 'audit' || rawCat === 'player' || rawCat === 'crash' ? rawCat : 'all';
      const page = Math.max(0, Number.parseInt(parts[4] ?? '0', 10) || 0);
      const pageSize = 8;
      const totalCount = this.db.countInstanceActivityLogs(inst.id, category);
      const logs = this.db.listInstanceActivityLogs(inst.id, {
        category,
        limit: pageSize,
        offset: page * pageSize,
      });
      const payload = buildAdminFullLogsPayload(inst, logs, { category, page, totalCount, pageSize });
      const msgBody = {
        embeds: [this.buildEmbed(payload)],
        components: this.buildButtonRows(payload.buttonRows),
      };
      if (interaction.message?.flags?.has?.('Ephemeral')) {
        await interaction.update(msgBody);
      } else {
        await interaction.reply({ ...msgBody, ephemeral: true });
      }
      return;
    }

    if (action === 'card_guide' && targetId) {
      await interaction.deferUpdate();
      const outcome = await this.handler.handleGuide(targetId);
      await interaction.editReply({
        embeds: [this.buildEmbed(outcome)],
        components: this.buildButtonRows([
          [{ customId: `sf:card_back:${targetId}`, label: '← Back to Server Card', style: 'secondary' }],
        ]),
      });
      return;
    }

    if ((action === 'card_back' || action === 'card_refresh') && targetId) {
      await interaction.deferUpdate();
      const inst = this.orchestrator.getInstance(targetId);
      if (inst && inst.status === 'running') {
        await this.orchestrator.refreshInstanceStats(inst.id).catch(() => null);
      }
      const card = this.handler.buildServerCardPayload(actor, targetId);
      await interaction.editReply(this.buildServerCardReply(card));
      return;
    }

    // --- Role-Aware Admin Controls on Ephemeral Server Card (#192) ---
    if (action === 'card_backup' && targetId) {
      const settings = this.db.getSettings(this.config.publicHost);
      if (!hasDiscordAdminAccess(actor, settings)) {
        const deniedCard = this.handler.buildServerCardPayload(actor, targetId, {
          notice: 'Admin permission required to create backups.',
          noticeTone: 'error',
        });
        await interaction.update(this.buildServerCardReply(deniedCard));
        return;
      }
      await interaction.deferUpdate();
      const outcome = await this.handler.handleBackup(actor, targetId);
      const sizeField = outcome.fields?.find((f) => f.name === 'Size')?.value;
      const card = this.handler.buildServerCardPayload(actor, targetId, {
        notice: outcome.ok
          ? `Backup saved${sizeField ? ` (${sizeField})` : ''}!`
          : outcome.description,
        noticeTone: outcome.ok ? 'success' : 'error',
      });
      await interaction.editReply(this.buildServerCardReply(card));
      return;
    }

    if (action === 'card_permanent' && targetId) {
      await interaction.deferUpdate();
      const outcome = this.handler.handleMakePermanent(actor, targetId);
      const card = this.handler.buildServerCardPayload(actor, targetId, {
        notice: outcome.ok ? 'Promoted to permanent — idle auto-shutdown removed.' : outcome.description,
        noticeTone: outcome.ok ? 'success' : 'error',
      });
      await interaction.editReply(this.buildServerCardReply(card));
      this.scheduleStatusPanelUpdate();
      return;
    }

    if (action === 'card_say_modal' && targetId) {
      const settings = this.db.getSettings(this.config.publicHost);
      if (!hasDiscordAdminAccess(actor, settings)) {
        await interaction.reply({ content: 'Admin permission required.', ephemeral: true });
        return;
      }
      const modal = new ModalBuilder()
        .setCustomId(`sf:modal_say:${targetId}`)
        .setTitle('Broadcast In-Game Announcement')
        .addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId('message')
              .setLabel('Announcement Message')
              .setStyle(TextInputStyle.Paragraph)
              .setRequired(true)
              .setMaxLength(200)
          )
        );
      await interaction.showModal(modal);
      return;
    }

    if (action === 'card_whitelist_modal' && targetId) {
      const settings = this.db.getSettings(this.config.publicHost);
      if (!hasDiscordAdminAccess(actor, settings)) {
        await interaction.reply({ content: 'Admin permission required.', ephemeral: true });
        return;
      }
      const modal = new ModalBuilder()
        .setCustomId(`sf:modal_whitelist:${targetId}`)
        .setTitle('Manage Minecraft Whitelist')
        .addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId('action')
              .setLabel('Action (add, remove, or list)')
              .setValue('add')
              .setStyle(TextInputStyle.Short)
              .setRequired(true)
              .setMaxLength(10)
          ),
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId('player')
              .setLabel('Minecraft Username (leave blank for list)')
              .setStyle(TextInputStyle.Short)
              .setRequired(false)
              .setMaxLength(32)
          )
        );
      await interaction.showModal(modal);
      return;
    }

    if (action === 'card_flag_modal' && targetId) {
      const inst = this.orchestrator.getInstance(targetId);
      if (!inst) {
        await interaction.reply({ content: 'Server not found.', ephemeral: true });
        return;
      }
      if (inst.flag) {
        const card = this.handler.buildServerCardPayload(actor, targetId, {
          notice: `Already flagged by **${inst.flag.flaggedBy}** — awaiting Admin review.`,
          noticeTone: 'warn',
        });
        await interaction.update(this.buildServerCardReply(card));
        return;
      }
      const modalTitle = `Flag Issue — ${inst.name}`.slice(0, 45);
      const modal = new ModalBuilder()
        .setCustomId(`sf:modal_flag:${targetId}`)
        .setTitle(modalTitle)
        .addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId('reason')
              .setLabel('What is wrong with this server?')
              .setPlaceholder('e.g., Crashing on join, lagging badly, outdated modpack, abusive server name')
              .setStyle(TextInputStyle.Paragraph)
              .setRequired(true)
              .setMinLength(3)
              .setMaxLength(400)
          )
        );
      await interaction.showModal(modal);
      return;
    }

    if (action === 'card_unflag' && targetId) {
      await interaction.deferUpdate();
      const res = await this.handler.handleAdminFlagAction(actor, 'unflag', targetId);
      const card = this.handler.buildServerCardPayload(actor, targetId, {
        notice: res.summary,
        noticeTone: res.ok ? 'success' : 'error',
      });
      await interaction.editReply(this.buildServerCardReply(card));
      return;
    }

    if (
      (action === 'flag_restart' ||
        action === 'flag_stop' ||
        action === 'flag_restrict' ||
        action === 'flag_unflag') &&
      targetId
    ) {
      const settings = this.db.getSettings(this.config.publicHost);
      if (!hasDiscordAdminAccess(actor, settings)) {
        await interaction.reply({
          content: 'Only Discord Admins or configured Admin Roles can act on flagged servers.',
          ephemeral: true,
        });
        return;
      }
      await interaction.deferUpdate();
      const flagAction = action.slice('flag_'.length) as 'restart' | 'stop' | 'restrict' | 'unflag';
      const res = await this.handler.handleAdminFlagAction(actor, flagAction, targetId);
      if (res.instance) {
        const card = this.handler.buildFlagAlertCardPayload(res.instance, res.resolved ? res.summary : undefined);
        await interaction.editReply({
          embeds: [this.buildEmbed(card)],
          components: this.buildButtonRows(card.buttonRows),
        });
      } else {
        await interaction.editReply({
          embeds: [
            this.buildEmbed({
              title: res.ok ? '✅ Flag Resolved' : '❌ Action Failed',
              description: res.summary,
              color: res.ok ? 0x22c55e : 0xef4444,
            }),
          ],
          components: [],
        });
      }
      if (res.ok) {
        this.scheduleStatusPanelUpdate();
      }
      return;
    }

    // --- Modpack disambiguation cancel (#89) ---
    if (action === 'modpack_cancel' && targetId) {
      const outcome = this.handler.cancelModpackDraft(actor, targetId);
      await interaction.update({
        embeds: [this.buildEmbed(outcome)],
        components: [],
      });
      return;
    }

    // --- Admin Channel Approval Queue buttons (#87) ---
    if ((action === 'req_approve' || action === 'req_deny') && targetId) {
      const settings = this.db.getSettings(this.config.publicHost);
      if (!hasDiscordAdminAccess(actor, settings)) {
        await interaction.reply({
          content: 'Only Discord admins or configured Admin Roles can approve or deny server creation requests.',
          ephemeral: true,
        });
        return;
      }
      await interaction.deferUpdate();
      const res =
        action === 'req_approve'
          ? this.handler.approveCreateRequest(targetId, actor.username, 'discord')
          : this.handler.denyCreateRequest(targetId, actor.username);

      if (res.request) {
        const card = this.handler.buildApprovalCardPayload(res.request);
        await interaction.editReply({
          embeds: [this.buildEmbed(card)],
          components: this.buildButtonRows(card.buttonRows),
        });
      }
      if (res.ok) {
        this.scheduleStatusPanelUpdate();
      }
      return;
    }

    // --- Legacy button compatibility (strictly ephemeral for zero clutter, #191) ---
    if (action === 'guide' && targetId) {
      await interaction.deferReply({ ephemeral: true });
      const outcome = await this.handler.handleGuide(targetId);
      await interaction.editReply({
        embeds: [this.buildEmbed(outcome)],
      });
      return;
    }

    if (action === 'panel_start' && targetId) {
      await interaction.deferReply({ ephemeral: true });
      const outcome = await this.handler.handleStart(actor, targetId);
      await interaction.editReply({
        embeds: [this.buildEmbed(outcome)],
        components: this.buildOutcomeComponents(outcome),
      });
      this.scheduleStatusPanelUpdate();
      return;
    }

    if (action === 'extend' && targetId) {
      const outcome = this.handler.handleExtend(actor, targetId, 30);
      await interaction.reply({
        embeds: [this.buildEmbed(outcome)],
        ephemeral: true,
      });
      this.scheduleStatusPanelUpdate();
      return;
    }

    if (action === 'stop' && targetId) {
      await interaction.deferReply({ ephemeral: true });
      const outcome = await this.handler.handleStop(actor, targetId);
      await interaction.editReply({ embeds: [this.buildEmbed(outcome)] });
      this.scheduleStatusPanelUpdate();
    }
  }

  async start(): Promise<void> {
    const { token } = this.getEffectiveToken();
    if (!token) {
      console.log('[DiscordBot] Discord bot token not configured — running in Web Dashboard-only mode.');
      return;
    }
    try {
      await this.loginClient(token, false);
    } catch (err) {
      console.error('[DiscordBot] Startup login failed (Web Dashboard remains available):', err);
    }
  }

  /**
   * Validates a Discord Bot Token, saves it to SQLite Settings, connects live, and returns discovery status.
   */
  async connectWithToken(rawToken?: string): Promise<DiscordDiscoveryStatus> {
    const incoming = rawToken !== undefined ? normalizeDiscordToken(rawToken) : this.getEffectiveToken().token;
    const verified = await verifyDiscordBotToken(incoming, this.fetchImpl);

    if (rawToken !== undefined) {
      this.db.saveSettings({ discordBotToken: incoming }, this.config.publicHost);
    }

    this.applicationId = verified.applicationId;
    this.botId = verified.botId;
    this.botTag = verified.botTag;

    await this.loginClient(incoming, true);
    return this.getDiscoveryStatus();
  }

  async disconnect(clearSavedToken = false): Promise<DiscordDiscoveryStatus> {
    await this.stop();
    this.lastError = null;
    if (clearSavedToken) {
      this.db.saveSettings({ discordBotToken: '' }, this.config.publicHost);
      this.applicationId = null;
      this.botId = null;
    }
    return this.getDiscoveryStatus();
  }

  async resyncSlashCommands(): Promise<{ ok: boolean; scope: string }> {
    const { token } = this.getEffectiveToken();
    const appId = this.applicationId || this.config.discordClientId;
    if (!token || !appId) {
      throw new Error('Connect your Discord bot first before syncing slash commands.');
    }
    const guildId = this.getEffectiveGuildId();
    await this.registerSlashCommands(appId, token, guildId || undefined);
    return {
      ok: true,
      scope: guildId ? `guild:${guildId}` : 'global',
    };
  }

  async handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const sub = interaction.options.getSubcommand();
    const actor = this.extractActor(interaction);

    // Strict zero-clutter: ALL /server slash commands reply ephemerally by default (#191)
    if (sub === 'list') {
      const outcome = this.handler.handleList();
      await interaction.reply({ embeds: [this.buildEmbed(outcome)], ephemeral: true });
      return;
    }

    if (sub === 'panel') {
      const settings = this.db.getSettings(this.config.publicHost);
      if (!hasDiscordAdminAccess(actor, settings)) {
        await interaction.reply({
          embeds: [
            this.buildEmbed({
              title: 'Admin Permission Required',
              description: 'Only Discord admins or configured Admin Roles can post the App Splash Screen.',
              color: 0xef4444,
            }),
          ],
          ephemeral: true,
        });
        return;
      }
      await interaction.deferReply({ ephemeral: true });
      const res = await this.postOrUpdateStatusPanel(interaction.channelId, true);
      await interaction.editReply({
        content: `Live auto-updating ServerForge App Splash Screen posted in <#${res.channelId}>.`,
      });
      return;
    }

    if (sub === 'create') {
      await interaction.deferReply({ ephemeral: true });
      const gameId = interaction.options.getString('game', true);
      const name = interaction.options.getString('name', true);
      const modpack = interaction.options.getString('modpack') ?? undefined;
      const ramGb = interaction.options.getNumber('ram_gb') ?? undefined;
      const maxPlayers = interaction.options.getInteger('max_players') ?? undefined;
      const version = interaction.options.getString('version') ?? undefined;
      const password = interaction.options.getString('password') ?? undefined;

      const result = await this.handler.handleCreateSubmission(actor, {
        gameId,
        name,
        modpack,
        ramGb,
        maxPlayers,
        version,
        password,
      });
      const replyPayload = await this.buildCreateOutcomePayload(result);
      await interaction.editReply(replyPayload);
      return;
    }

    const serverName = interaction.options.getString('name', true);

    if (sub === 'start') {
      await interaction.deferReply({ ephemeral: true });
      const idleMins = interaction.options.getInteger('idle_minutes') ?? undefined;
      const outcome = await this.handler.handleStart(actor, serverName, idleMins);
      await interaction.editReply({
        embeds: [this.buildEmbed(outcome)],
        components: this.buildOutcomeComponents(outcome),
      });
      this.scheduleStatusPanelUpdate();
      return;
    }

    if (sub === 'extend') {
      const mins = interaction.options.getInteger('minutes') ?? 30;
      const outcome = this.handler.handleExtend(actor, serverName, mins);
      await interaction.reply({
        embeds: [this.buildEmbed(outcome)],
        ephemeral: true,
      });
      this.scheduleStatusPanelUpdate();
      return;
    }

    if (sub === 'stop') {
      await interaction.deferReply({ ephemeral: true });
      const outcome = await this.handler.handleStop(actor, serverName);
      await interaction.editReply({ embeds: [this.buildEmbed(outcome)] });
      this.scheduleStatusPanelUpdate();
      return;
    }

    if (sub === 'status') {
      await interaction.deferReply({ ephemeral: true });
      const outcome = await this.handler.handleStatus(serverName);
      await interaction.editReply({
        embeds: [this.buildEmbed(outcome)],
        components: this.buildOutcomeComponents(outcome),
      });
      return;
    }

    if (sub === 'guide') {
      await interaction.deferReply({ ephemeral: true });
      const outcome = await this.handler.handleGuide(serverName);
      await interaction.editReply({
        embeds: [this.buildEmbed(outcome)],
      });
      return;
    }

    if (sub === 'backup') {
      await interaction.deferReply({ ephemeral: true });
      const note = interaction.options.getString('note') ?? undefined;
      const outcome = await this.handler.handleBackup(actor, serverName, note);
      await interaction.editReply({ embeds: [this.buildEmbed(outcome)] });
      return;
    }

    if (sub === 'say') {
      await interaction.deferReply({ ephemeral: true });
      const message = interaction.options.getString('message', true);
      const outcome = await this.handler.handleSay(actor, serverName, message);
      await interaction.editReply({ embeds: [this.buildEmbed(outcome)] });
      return;
    }

    if (sub === 'whitelist') {
      await interaction.deferReply({ ephemeral: true });
      const action = interaction.options.getString('action', true) as 'add' | 'remove' | 'list';
      const player = interaction.options.getString('player') ?? undefined;
      const outcome = await this.handler.handleWhitelist(actor, serverName, action, player);
      await interaction.editReply({ embeds: [this.buildEmbed(outcome)] });
    }
  }

  private async registerSlashCommands(appId: string, token: string, explicitGuildId?: string): Promise<void> {
    try {
      const rest = new REST({ version: '10' }).setToken(token);
      const body = this.buildCommandDefinitions();
      const clientId = this.config.discordClientId || appId;
      const targetGuildId = explicitGuildId ?? this.getEffectiveGuildId();

      if (targetGuildId) {
        await rest.put(Routes.applicationGuildCommands(clientId, targetGuildId), { body });
        console.log(`[DiscordBot] Registered /server slash commands for guild ${targetGuildId}`);
      } else {
        await rest.put(Routes.applicationCommands(clientId), { body });
        console.log('[DiscordBot] Registered global /server slash commands');
      }
    } catch (err) {
      console.error('[DiscordBot] Failed to register slash commands:', err);
    }
  }

  async stop(): Promise<void> {
    this.stopBackgroundTimers();
    if (this.client) {
      await this.client.destroy();
      this.client = null;
    }
    this.connected = false;
    this.connecting = false;
    this.botTag = null;
  }
}
