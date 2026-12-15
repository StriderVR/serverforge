import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
} from 'discord.js';
import { DEFAULT_DISCORD_EVERYONE_PERMISSIONS } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import {
  buildPermissionDeniedOutcome,
  hasAnyDiscordInteractionAccess,
  hasDiscordAdminAccess,
  hasDiscordBootAccess,
  hasDiscordCreateAccess,
  hasDiscordExtendAccess,
  hasDiscordFlagAccess,
  hasDiscordServerCardAccess,
  resolveDiscordPermissions,
  type DiscordActorContext,
} from '../discord/discord-handlers.js';

function makeActor(
  userId: string,
  username: string,
  roleIds: string[],
  isGuildAdmin = false
): DiscordActorContext {
  return { userId, username, roleIds, isGuildAdmin, channelId: 'ch-app' };
}

function makeDiscordMember(roleIds: string[], isGuildAdmin = false) {
  const roleMap = new Map(roleIds.map((id) => [id, { id }]));
  return {
    member: { roles: { cache: roleMap } },
    memberPermissions: { has: () => isGuildAdmin },
  };
}

function makeMockDiscordHarness() {
  let msgSeq = 0;
  const channels = new Map<
    string,
    Array<{
      id: string;
      payload: Record<string, unknown>;
      deleted: boolean;
      edits: Array<Record<string, unknown>>;
      edit: (next: Record<string, unknown>) => Promise<unknown>;
      delete: () => Promise<void>;
    }>
  >();

  const getActiveMessages = (channelId: string) =>
    (channels.get(channelId) ?? []).filter((m) => !m.deleted);

  const makeChannelObj = (channelId: string) => ({
    id: channelId,
    name: channelId === 'ch-readonly' ? 'server-status' : 'game-servers',
    get lastMessageId(): string | undefined {
      const active = getActiveMessages(channelId);
      return active[active.length - 1]?.id;
    },
    send: vi.fn(async (payload: Record<string, unknown>) => {
      msgSeq += 1;
      const list = channels.get(channelId) ?? [];
      const rec = {
        id: `msg-${msgSeq}`,
        payload,
        deleted: false,
        edits: [] as Array<Record<string, unknown>>,
        edit: vi.fn(async (next: Record<string, unknown>) => {
          rec.payload = next;
          rec.edits.push(next);
          return rec;
        }),
        delete: vi.fn(async () => {
          rec.deleted = true;
        }),
      };
      list.push(rec);
      channels.set(channelId, list);
      return rec;
    }),
    messages: {
      fetch: vi.fn(async (arg: string | { limit?: number }) => {
        const active = getActiveMessages(channelId);
        if (typeof arg === 'string') {
          const found = active.find((m) => m.id === arg);
          if (!found) throw new Error(`Unknown Message ${arg}`);
          return found;
        }
        const limit = arg?.limit ?? 1;
        const slice = active.slice(-limit).reverse();
        return { first: () => slice[0] };
      }),
    },
  });

  const channelObjs = new Map<string, ReturnType<typeof makeChannelObj>>();
  const client = {
    channels: {
      fetch: vi.fn(async (id: string) => {
        if (!channelObjs.has(id)) {
          channelObjs.set(id, makeChannelObj(id));
        }
        return channelObjs.get(id)!;
      }),
    },
    user: { setActivity: vi.fn(), setPresence: vi.fn() },
    destroy: vi.fn(async () => {}),
  };

  return { client, getActiveMessages };
}

describe('Discord Role-Based Permissions Matrix & Read-Only Status Channel (#245)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function makeApp(): Promise<ServerForgeApp> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-disc-rbac-'));
    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
      publicHost: 'play.example.com',
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
    sf.db.saveSettings({
      publicHostMode: 'manual',
      publicHost: 'play.example.com',
      discordUserCreateMinFreeDiskGb: 0,
    });
    cleanups.push(async () => {
      await sf.close();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    return sf;
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('locks down @everyone by default across all Splash Screen buttons & /server commands, while permitting configured player roles', async () => {
    const sf = await makeApp();
    sf.db.saveSettings({
      discordRolePermissions: [
        {
          roleId: 'role-player',
          roleName: 'Gamers',
          permissions: {
            launch: true,
            extend: true,
            create: false,
            stop: false,
            flag: true,
            admin: false,
          },
        },
        {
          roleId: 'role-server-forger',
          roleName: 'Server Forger',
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

    const mc = sf.orchestrator.createInstance({
      name: 'Community SMP',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    const unprivileged = makeActor('u-guest', 'GuestMember', ['role-regular'], false);
    const player = makeActor('u-member', 'RegularMember', ['role-player'], false);
    const settings = sf.db.getSettings(sf.config.publicHost);

    // Default @everyone has ALL 6 flags OFF
    expect(DEFAULT_DISCORD_EVERYONE_PERMISSIONS).toEqual({
      launch: false,
      extend: false,
      create: false,
      stop: false,
      flag: false,
      admin: false,
    });
    expect(settings.discordEveryonePermissions).toEqual(DEFAULT_DISCORD_EVERYONE_PERMISSIONS);
    expect(hasAnyDiscordInteractionAccess(unprivileged, settings)).toBe(false);
    expect(hasDiscordServerCardAccess(unprivileged, settings)).toBe(false);
    expect(hasDiscordBootAccess(unprivileged, settings)).toBe(false);
    expect(hasDiscordExtendAccess(unprivileged, settings)).toBe(false);
    expect(hasDiscordFlagAccess(unprivileged, settings)).toBe(false);
    expect(hasDiscordCreateAccess(unprivileged, settings)).toBe(false);
    expect(hasDiscordAdminAccess(unprivileged, settings)).toBe(false);

    // Splash screen remains readable in channel and notes authorized roles
    const splash = sf.discord.handler.buildStatusPanelPayload(0);
    expect(splash.description).toContain('authorized roles only');

    // ALL Splash Screen buttons & picker interactions are hard-blocked for unprivileged users
    const blockedButtonIds = [
      'sf:launch_open',
      'sf:launch_page:1',
      'sf:create_open',
      'sf:panel_refresh',
      'sf:panel_page:1',
      `sf:card_open:${mc.id}`,
      `sf:card_start:${mc.id}`,
      `sf:card_guide:${mc.id}`,
      `sf:card_back:${mc.id}`,
      `sf:card_refresh:${mc.id}`,
      `sf:guide:${mc.id}`,
    ];
    for (const cid of blockedButtonIds) {
      const replyFn = vi.fn().mockResolvedValue(undefined);
      const deferFn = vi.fn().mockResolvedValue(undefined);
      const updateFn = vi.fn().mockResolvedValue(undefined);
      await sf.discord.handleButtonInteraction({
        customId: cid,
        channelId: 'ch-app',
        user: { id: 'u-guest', username: 'GuestMember', tag: 'GuestMember' },
        ...makeDiscordMember(['role-regular'], false),
        reply: replyFn,
        deferUpdate: deferFn,
        deferReply: deferFn,
        update: updateFn,
      } as unknown as ButtonInteraction);
      expect(deferFn).not.toHaveBeenCalled();
      expect(updateFn).not.toHaveBeenCalled();
      expect(replyFn).toHaveBeenCalledTimes(1);
      const callArg = replyFn.mock.calls[0][0] as {
        ephemeral: boolean;
        embeds: Array<{ toJSON(): { title?: string; description?: string } }>;
      };
      expect(callArg.ephemeral).toBe(true);
      expect(callArg.embeds[0].toJSON().title).toBe('Permission Denied');
    }

    // Raw select menus & modals & /server commands & autocomplete are blocked for unprivileged users
    const serverPickReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleSelectMenuInteraction({
      customId: 'sf:select_server',
      channelId: 'ch-app',
      values: [mc.id],
      user: { id: 'u-guest', username: 'GuestMember', tag: 'GuestMember' },
      ...makeDiscordMember(['role-regular'], false),
      reply: serverPickReply,
    } as unknown as StringSelectMenuInteraction);
    expect(serverPickReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

    const createPickReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleSelectMenuInteraction({
      customId: 'sf:create_game_pick',
      channelId: 'ch-app',
      values: ['factorio'],
      user: { id: 'u-guest', username: 'GuestMember', tag: 'GuestMember' },
      ...makeDiscordMember(['role-regular'], false),
      reply: createPickReply,
    } as unknown as StringSelectMenuInteraction);
    expect(createPickReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

    const modalReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleModalSubmitInteraction({
      customId: 'sf:modal_create:factorio',
      channelId: 'ch-app',
      user: { id: 'u-guest', username: 'GuestMember', tag: 'GuestMember' },
      ...makeDiscordMember(['role-regular'], false),
      fields: { getTextInputValue: () => 'Sneaky Factory' },
      reply: modalReply,
    } as unknown as ModalSubmitInteraction);
    expect(modalReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

    for (const sub of ['list', 'status', 'guide', 'start', 'create'] as const) {
      const slashReply = vi.fn().mockResolvedValue(undefined);
      await sf.discord.handleSlashCommand({
        channelId: 'ch-app',
        user: { id: 'u-guest', username: 'GuestMember', tag: 'GuestMember' },
        ...makeDiscordMember(['role-regular'], false),
        options: {
          getSubcommand: () => sub,
          getString: () => mc.slug,
        },
        reply: slashReply,
      } as unknown as ChatInputCommandInteraction);
      expect(slashReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    }

    const autoRespond = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleAutocompleteInteraction({
      user: { id: 'u-guest', username: 'GuestMember', tag: 'GuestMember' },
      ...makeDiscordMember(['role-regular'], false),
      options: { getFocused: () => ({ name: 'name', value: '' }) },
      respond: autoRespond,
    } as unknown as AutocompleteInteraction);
    expect(autoRespond).toHaveBeenCalledWith([]);

    // Member with player role CAN open Launch Picker, Refresh, select server, start it, and click How to Connect
    expect(hasAnyDiscordInteractionAccess(player, settings)).toBe(true);
    expect(hasDiscordServerCardAccess(player, settings)).toBe(true);
    expect(hasDiscordBootAccess(player, settings)).toBe(true);
    expect(hasDiscordExtendAccess(player, settings)).toBe(true);
    expect(hasDiscordFlagAccess(player, settings)).toBe(true);
    expect(hasDiscordCreateAccess(player, settings)).toBe(false);

    const playerLaunchReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleButtonInteraction({
      customId: 'sf:launch_open',
      channelId: 'ch-app',
      user: { id: 'u-member', username: 'RegularMember', tag: 'RegularMember' },
      ...makeDiscordMember(['role-player'], false),
      reply: playerLaunchReply,
    } as unknown as ButtonInteraction);
    expect(playerLaunchReply).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        embeds: expect.arrayContaining([expect.anything()]),
      })
    );

    const startRes = await sf.discord.handler.handleStart(player, mc.id);
    expect(startRes.ok).toBe(true);

    const card = sf.discord.handler.buildServerCardPayload(player, mc.id);
    const cardButtons = card.buttonRows.flat().map((b) => b.customId);
    expect(cardButtons).toContain(`sf:card_guide:${mc.id}`);
    expect(cardButtons).toContain(`sf:card_refresh:${mc.id}`);
    expect(cardButtons).toContain(`sf:card_extend_modal:${mc.id}`);
    expect(cardButtons).toContain(`sf:card_flag_modal:${mc.id}`);
    expect(cardButtons).not.toContain(`sf:card_stop:${mc.id}`);

    // Player role WITHOUT create is still hard-blocked on Create New Server & cites <@&role-server-forger>
    const createOpenReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleButtonInteraction({
      customId: 'sf:create_open',
      channelId: 'ch-app',
      user: { id: 'u-member', username: 'RegularMember', tag: 'RegularMember' },
      ...makeDiscordMember(['role-player'], false),
      reply: createOpenReply,
    } as unknown as ButtonInteraction);
    const openCall = createOpenReply.mock.calls[0][0] as {
      ephemeral: boolean;
      embeds: Array<{ toJSON(): { title?: string; description?: string } }>;
    };
    expect(openCall.ephemeral).toBe(true);
    expect(openCall.embeds[0].toJSON().title).toBe('Permission Denied');
    expect(openCall.embeds[0].toJSON().description).toContain('<@&role-server-forger>');

    // Autocomplete returns choices for player role
    const playerAuto = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleAutocompleteInteraction({
      user: { id: 'u-member', username: 'RegularMember', tag: 'RegularMember' },
      ...makeDiscordMember(['role-player'], false),
      options: { getFocused: () => ({ name: 'name', value: '' }) },
      respond: playerAuto,
    } as unknown as AutocompleteInteraction);
    expect(playerAuto.mock.calls[0][0]).toHaveLength(1);

    // Zero approval queue spam generated
    expect(sf.db.listDiscordCreateRequests('pending')).toHaveLength(0);

    // Stop is denied for player role
    const stopRes = await sf.discord.handler.handleStop(player, mc.id);
    expect(stopRes.ok).toBe(false);
    expect(stopRes.title).toBe('Permission Denied');
  });

  it('allows @Server Forger role to open Create New Server and deploy with self-service guardrails without Admin access', async () => {
    const sf = await makeApp();
    sf.db.saveSettings({
      discordRolePermissions: [
        {
          roleId: 'role-server-forger',
          roleName: 'Server Forger',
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
      discordAllowUserFirstCreate: true,
      discordRequireApprovalForDuplicates: true,
    });

    const forger = makeActor('u-forger', 'Builder', ['role-server-forger'], false);
    const settings = sf.db.getSettings(sf.config.publicHost);
    expect(hasDiscordCreateAccess(forger, settings)).toBe(true);
    expect(hasDiscordServerCardAccess(forger, settings)).toBe(false);
    expect(hasDiscordAdminAccess(forger, settings)).toBe(false);

    // Create-only role is blocked from sf:launch_open (needs launch/extend/stop/flag or admin)
    const launchDeniedReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleButtonInteraction({
      customId: 'sf:launch_open',
      channelId: 'ch-app',
      user: { id: 'u-forger', username: 'Builder', tag: 'Builder' },
      ...makeDiscordMember(['role-server-forger'], false),
      reply: launchDeniedReply,
    } as unknown as ButtonInteraction);
    expect(launchDeniedReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

    // Clicking sf:create_open opens the Step 1 Game Picker ephemerally
    const createOpenReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleButtonInteraction({
      customId: 'sf:create_open',
      channelId: 'ch-app',
      user: { id: 'u-forger', username: 'Builder', tag: 'Builder' },
      ...makeDiscordMember(['role-server-forger'], false),
      reply: createOpenReply,
    } as unknown as ButtonInteraction);
    expect(createOpenReply).toHaveBeenCalledTimes(1);
    const pickerCall = createOpenReply.mock.calls[0][0] as {
      ephemeral: boolean;
      embeds: Array<{ toJSON(): { title?: string } }>;
    };
    expect(pickerCall.ephemeral).toBe(true);
    expect(pickerCall.embeds[0].toJSON().title).toContain('Create a New Server');

    // First-of-type game deploys instantly for @Server Forger
    const created = await sf.discord.handler.handleCreateSubmission(forger, {
      gameId: 'factorio',
      name: 'Forger Factory',
    });
    expect(created.kind).toBe('created');

    // Duplicate game still routes to Admin Approval (guardrails remain active!)
    const dup = await sf.discord.handler.handleCreateSubmission(forger, {
      gameId: 'factorio',
      name: 'Second Factory',
    });
    expect(dup.kind).toBe('queued_approval');
    if (dup.kind === 'queued_approval') {
      expect(dup.request.reason).toBe('duplicate_game');
    }

    // @Server Forger cannot run Admin-only actions
    const backupOutcome = await sf.discord.handler.handleBackup(forger, 'forger-factory');
    expect(backupOutcome.ok).toBe(false);

    const adminHubReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleButtonInteraction({
      customId: 'sf:admin_hub_refresh',
      channelId: 'ch-admin',
      user: { id: 'u-forger', username: 'Builder', tag: 'Builder' },
      ...makeDiscordMember(['role-server-forger'], false),
      reply: adminHubReply,
    } as unknown as ButtonInteraction);
    expect(adminHubReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
  });

  it('evaluates each granular toggle independently and combines multi-role permissions additively', async () => {
    const sf = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'Granular Test',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
    });
    await sf.orchestrator.startInstance(inst.id, {
      temporary: true,
      idleTimeoutMinutes: 30,
      requestedBy: 'Owner',
      source: 'discord',
    });

    // Lock down @everyone completely
    sf.db.saveSettings({
      discordEveryonePermissions: {
        launch: false,
        extend: false,
        create: false,
        stop: false,
        flag: false,
        admin: false,
      },
      discordRolePermissions: [
        {
          roleId: 'role-launcher',
          roleName: 'Launcher',
          permissions: { launch: true, extend: false, create: false, stop: false, flag: false, admin: false },
        },
        {
          roleId: 'role-moderator',
          roleName: 'Moderator',
          permissions: { launch: false, extend: true, create: false, stop: true, flag: true, admin: false },
        },
        {
          roleId: 'role-admin',
          roleName: 'Admin',
          permissions: { launch: false, extend: false, create: false, stop: false, flag: false, admin: true },
        },
      ],
    });

    const settings = sf.db.getSettings(sf.config.publicHost);
    const bareUser = makeActor('u-bare', 'Bare', [], false);
    const launcher = makeActor('u-launch', 'Launcher', ['role-launcher'], false);
    const combined = makeActor('u-combo', 'Combo', ['role-launcher', 'role-moderator'], false);
    const adminRole = makeActor('u-adm', 'RoleAdmin', ['role-admin'], false);

    // Bare user has zero action buttons except How to Connect & Refresh
    const bareCard = sf.discord.handler.buildServerCardPayload(bareUser, inst.id);
    const bareBtns = bareCard.buttonRows.flat().map((b) => b.customId);
    expect(bareBtns).toEqual([`sf:card_guide:${inst.id}`, `sf:card_refresh:${inst.id}`]);

    // Bare user blocked on extend modal and flag modal
    const extReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleButtonInteraction({
      customId: `sf:card_extend_modal:${inst.id}`,
      channelId: 'ch-app',
      user: { id: 'u-bare', username: 'Bare', tag: 'Bare' },
      ...makeDiscordMember([], false),
      reply: extReply,
    } as unknown as ButtonInteraction);
    expect(extReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

    const flagReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleButtonInteraction({
      customId: `sf:card_flag_modal:${inst.id}`,
      channelId: 'ch-app',
      user: { id: 'u-bare', username: 'Bare', tag: 'Bare' },
      ...makeDiscordMember([], false),
      reply: flagReply,
    } as unknown as ButtonInteraction);
    expect(flagReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

    // Flag submission directly denied
    expect(sf.discord.handler.handleFlagSubmission(bareUser, inst.id, 'lagging').ok).toBe(false);

    // Launcher can start stopped servers, cannot extend/stop/flag
    expect(resolveDiscordPermissions(launcher, settings)).toEqual({
      launch: true,
      extend: false,
      create: false,
      stop: false,
      flag: false,
      admin: false,
    });

    // Multi-role union (Launcher + Moderator) gets launch, extend, stop, flag — still not create or admin
    expect(resolveDiscordPermissions(combined, settings)).toEqual({
      launch: true,
      extend: true,
      create: false,
      stop: true,
      flag: true,
      admin: false,
    });
    const comboCard = sf.discord.handler.buildServerCardPayload(combined, inst.id);
    const comboBtns = comboCard.buttonRows.flat().map((b) => b.customId);
    expect(comboBtns).toContain(`sf:card_extend_modal:${inst.id}`);
    expect(comboBtns).toContain(`sf:card_stop:${inst.id}`);
    expect(comboBtns).toContain(`sf:card_flag_modal:${inst.id}`);
    expect(comboBtns).not.toContain(`sf:card_backup:${inst.id}`);

    // Moderator can stop running server without Admin role
    const stopOk = await sf.discord.handler.handleStop(combined, inst.id);
    expect(stopOk.ok).toBe(true);
    expect(sf.orchestrator.getInstance(inst.id)?.status).toBe('stopped');

    // Launcher cannot start if launch=false
    await sf.orchestrator.stopInstance(inst.id).catch(() => {});
    const bareStart = await sf.discord.handler.handleStart(bareUser, inst.id);
    expect(bareStart.ok).toBe(false);
    expect(bareStart.description).toContain('<@&role-launcher>');

    // Admin flag on role implies all 6 permissions
    expect(resolveDiscordPermissions(adminRole, settings)).toEqual({
      launch: true,
      extend: true,
      create: true,
      stop: true,
      flag: true,
      admin: true,
    });
    expect(buildPermissionDeniedOutcome('create', 'create new servers', settings).description).toContain(
      '<@&role-admin>'
    );

    // extractActor reads raw member._roles even when role cache misses it, and excludes guild @everyone ID
    const rawRoleReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleButtonInteraction({
      customId: 'sf:launch_open',
      channelId: 'ch-app',
      guildId: 'guild-1',
      user: { id: 'u-raw', username: 'RawRole', tag: 'RawRole' },
      member: {
        _roles: ['role-launcher'],
        roles: { cache: new Map([['guild-1', { id: 'guild-1' }]]) },
      },
      memberPermissions: { has: () => false },
      reply: rawRoleReply,
    } as unknown as ButtonInteraction);
    const rawReplyArg = rawRoleReply.mock.calls[0][0] as {
      embeds: Array<{ toJSON(): { title?: string } }>;
    };
    expect(rawReplyArg.embeds[0].toJSON().title).toBe('Launch an Existing Server');

    const guildIdOnlyReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleButtonInteraction({
      customId: 'sf:launch_open',
      channelId: 'ch-app',
      guildId: 'role-launcher',
      user: { id: 'u-everyone', username: 'EveryoneOnly', tag: 'EveryoneOnly' },
      member: {
        _roles: [],
        roles: { cache: new Map([['role-launcher', { id: 'role-launcher' }]]) },
      },
      memberPermissions: { has: () => false },
      reply: guildIdOnlyReply,
    } as unknown as ButtonInteraction);
    const guildReplyArg = guildIdOnlyReply.mock.calls[0][0] as {
      embeds: Array<{ toJSON(): { title?: string } }>;
    };
    expect(guildReplyArg.embeds[0].toJSON().title).toBe('Permission Denied');
  });

  it('migrates legacy discordAllowedRoleIds/discordAdminRoleIds cleanly and syncs PUT /api/settings', async () => {
    const sf = await makeApp();

    // Case 1: Legacy DB row with restricted discordAllowedRoleIds + discordAdminRoleIds keeps @everyone locked down
    sf.db.db
      .prepare('INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)')
      .run(
        'system',
        JSON.stringify({
          publicHost: 'play.example.com',
          discordAllowedRoleIds: ['role-gamers'],
          discordAdminRoleIds: ['role-admins'],
        })
      );

    const migrated = sf.db.getSettings('play.example.com');
    expect(migrated.discordEveryonePermissions).toEqual(DEFAULT_DISCORD_EVERYONE_PERMISSIONS);
    expect(migrated.discordRolePermissions).toEqual([
      {
        roleId: 'role-gamers',
        permissions: { launch: true, extend: true, create: true, stop: false, flag: true, admin: false },
      },
      {
        roleId: 'role-admins',
        permissions: { launch: true, extend: true, create: true, stop: true, flag: true, admin: true },
      },
    ]);

    // Case 2: Legacy DB row with empty discordAllowedRoleIds keeps @everyone locked down (all false)
    sf.db.db
      .prepare('INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)')
      .run(
        'system',
        JSON.stringify({
          publicHost: 'play.example.com',
          discordAllowedRoleIds: [],
          discordAdminRoleIds: ['role-admins'],
        })
      );

    const migratedOpen = sf.db.getSettings('play.example.com');
    expect(migratedOpen.discordEveryonePermissions).toEqual(DEFAULT_DISCORD_EVERYONE_PERMISSIONS);
    expect(migratedOpen.discordRolePermissions).toEqual([
      {
        roleId: 'role-admins',
        permissions: { launch: true, extend: true, create: true, stop: true, flag: true, admin: true },
      },
    ]);

    // Case 3: PUT /api/settings persists matrix & read-only channel and keeps legacy mirrors synced
    const { token: jwt } = sf.auth.setupInitialAdmin('owner', 'password1234');
    const headers = { authorization: `Bearer ${jwt}` };

    const putRes = await sf.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers,
      payload: {
        discordEveryonePermissions: {
          launch: true,
          extend: true,
          create: false,
          stop: false,
          flag: true,
          admin: false,
        },
        discordRolePermissions: [
          {
            roleId: 'role-server-forger',
            roleName: 'Server Forger',
            permissions: { launch: true, extend: true, create: true, stop: false, flag: true, admin: false },
          },
          {
            roleId: 'role-ops',
            roleName: 'Ops',
            permissions: { launch: true, extend: true, create: true, stop: true, flag: true, admin: true },
          },
        ],
        discordReadOnlyStatusChannelId: 'ch-readonly',
      },
    });
    expect(putRes.statusCode).toBe(200);
    const saved = putRes.json() as {
      discordRolePermissions: Array<{ roleId: string }>;
      discordAdminRoleIds: string[];
      discordAllowedRoleIds: string[];
      discordReadOnlyStatusChannelId: string;
    };
    expect(saved.discordRolePermissions).toHaveLength(2);
    expect(saved.discordAdminRoleIds).toEqual(['role-ops']);
    expect(saved.discordAllowedRoleIds).toEqual([]);
    expect(saved.discordReadOnlyStatusChannelId).toBe('ch-readonly');
  });

  it('posts and auto-updates a strictly buttonless Read-Only Status Embed via bot, REST API, and /server status-panel', async () => {
    const sf = await makeApp();
    const harness = makeMockDiscordHarness();
    (sf.discord as unknown as { client: unknown; connected: boolean }).client = harness.client;
    (sf.discord as unknown as { connected: boolean }).connected = true;

    const pub = sf.orchestrator.createInstance({
      name: 'Public Valheim',
      gameId: 'valheim',
      config: {},
      discordEnabled: true,
    });
    const priv = sf.orchestrator.createInstance({
      name: 'Secret Server',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
    });
    await sf.orchestrator.startInstance(pub.id);
    sf.db.saveSettings({
      discordRestrictedInstanceIds: [priv.id],
      discordReadOnlyStatusChannelId: 'ch-readonly',
    });

    // Payload omits restricted servers and formats live join info
    const embedPayload = sf.discord.handler.buildReadOnlyStatusEmbedPayload('Planned reboot at 06:00');
    expect(embedPayload.title).toContain('1/');
    expect(embedPayload.description).toContain('Planned reboot at 06:00');
    expect(embedPayload.fields).toHaveLength(1);
    expect(embedPayload.fields[0].name).toContain('Public Valheim');
    expect(embedPayload.fields[0].value).toContain('play.example.com');
    expect(embedPayload.fields.some((f) => f.name.includes('Secret Server'))).toBe(false);

    // POST /api/discord/readonly-panel sends buttonless message (components: [])
    const { token: jwt } = sf.auth.setupInitialAdmin('owner', 'password1234');
    const postRes = await sf.app.inject({
      method: 'POST',
      url: '/api/discord/readonly-panel',
      headers: { authorization: `Bearer ${jwt}` },
      payload: { channelId: 'ch-readonly' },
    });
    expect(postRes.statusCode).toBe(200);
    const postBody = postRes.json() as { ok: boolean; channelId: string; messageId: string; updatedExisting: boolean };
    expect(postBody.ok).toBe(true);
    expect(postBody.updatedExisting).toBe(false);

    const msgs = harness.getActiveMessages('ch-readonly');
    expect(msgs).toHaveLength(1);
    expect(msgs[0].payload.components).toEqual([]);

    // Second call edits in-place with components: []
    const refreshRes = await sf.discord.postOrUpdateReadOnlyStatusPanel();
    expect(refreshRes.updatedExisting).toBe(true);
    expect(msgs[0].edits).toHaveLength(1);
    expect(msgs[0].edits[0].components).toEqual([]);

    // /server status-panel denies non-admins and works for admins
    const nonAdminReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleSlashCommand({
      channelId: 'ch-readonly',
      user: { id: 'u-mem', username: 'Member', tag: 'Member' },
      ...makeDiscordMember([], false),
      options: { getSubcommand: () => 'status-panel' },
      reply: nonAdminReply,
    } as unknown as ChatInputCommandInteraction);
    expect(nonAdminReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

    const adminDefer = vi.fn().mockResolvedValue(undefined);
    const adminEdit = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleSlashCommand({
      channelId: 'ch-readonly',
      user: { id: 'u-adm', username: 'Owner', tag: 'Owner' },
      ...makeDiscordMember([], true),
      options: { getSubcommand: () => 'status-panel' },
      deferReply: adminDefer,
      editReply: adminEdit,
    } as unknown as ChatInputCommandInteraction);
    expect(adminDefer).toHaveBeenCalledWith({ ephemeral: true });
    expect(adminEdit).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('<#ch-readonly>') })
    );

    // Re-anchoring after another message is posted deletes old embed and reposts buttonless embed at bottom
    const roChannel = await harness.client.channels.fetch('ch-readonly');
    await roChannel.send({ content: 'chatter' });
    await sf.discord.ensureSplashScreensAnchoredLast();
    const afterAnchor = harness.getActiveMessages('ch-readonly');
    const latestRo = afterAnchor[afterAnchor.length - 1];
    expect(latestRo.payload.components).toEqual([]);
    expect(sf.db.getSettings().discordReadOnlyStatusMessageId).toBe(latestRo.id);
  });
});
