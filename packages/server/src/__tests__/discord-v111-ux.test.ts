import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ButtonInteraction } from 'discord.js';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import {
  buildDiscordRamDropdownOptions,
  canAccessDiscordInstance,
  canUserInstantCreateGame,
  hasDiscordBootAccess,
  type DiscordActorContext,
} from '../discord/discord-handlers.js';

describe('Discord v1.11.0 UX, Boot Access, RAM Dropdown, Policy Toggles & Restricted Servers (#221-#224)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function makeApp(): Promise<ServerForgeApp> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-disc-v111-'));
    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
    cleanups.push(async () => {
      await sf.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return sf;
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  const regularMember: DiscordActorContext = {
    userId: 'user-1',
    username: 'Alex',
    roleIds: ['role-member'],
    isGuildAdmin: false,
    channelId: 'ch-app',
  };

  const adminActor: DiscordActorContext = {
    userId: 'admin-1',
    username: 'Owner',
    roleIds: ['role-admin'],
    isGuildAdmin: true,
    channelId: 'ch-app',
  };

  it('blocks unprivileged members by default, allows configured player role to boot, and locks Restricted Servers to Admins (#221)', async () => {
    const sf = await makeApp();
    sf.db.saveSettings({
      discordRolePermissions: [
        {
          roleId: 'role-member',
          roleName: 'Gamers',
          permissions: { launch: true, extend: true, create: false, stop: false, flag: true, admin: false },
        },
      ],
    });

    const mc = sf.orchestrator.createInstance({
      name: 'Public SMP',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    const priv = sf.orchestrator.createInstance({
      name: 'Admin Test World',
      gameId: 'factorio',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    sf.db.saveSettings({ discordRestrictedInstanceIds: [priv.id] });
    const settings = sf.db.getSettings('localhost');

    // Member with NO configured role is locked out by default
    const guestActor: DiscordActorContext = {
      userId: 'user-guest',
      username: 'Guest',
      roleIds: [],
      isGuildAdmin: false,
      channelId: 'ch-app',
    };
    expect(hasDiscordBootAccess(guestActor, settings)).toBe(false);
    const guestLaunchReply = vi.fn().mockResolvedValue(undefined);
    await sf.discord.handleButtonInteraction({
      customId: 'sf:launch_open',
      channelId: 'ch-app',
      user: { id: 'user-guest', username: 'Guest', tag: 'Guest' },
      member: { roles: { cache: new Map() } },
      memberPermissions: { has: () => false },
      reply: guestLaunchReply,
    } as unknown as ButtonInteraction);
    expect(guestLaunchReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

    // Configured player role can boot Public SMP
    expect(hasDiscordBootAccess(regularMember, settings)).toBe(true);
    expect(canAccessDiscordInstance(regularMember, mc.id, settings)).toBe(true);

    // Restricted server is blocked for regular member, allowed for Admin
    expect(canAccessDiscordInstance(regularMember, priv.id, settings)).toBe(false);
    expect(canAccessDiscordInstance(adminActor, priv.id, settings)).toBe(true);

    const deniedStart = await sf.discord.handler.handleStart(regularMember, priv.id);
    expect(deniedStart.ok).toBe(false);
    expect(deniedStart.title).toMatch(/Restricted Server/i);

    // Launch picker hides restricted server from regular member, shows to Admin
    const memberPicker = sf.discord.handler.buildLaunchPickerPayload(regularMember, 0);
    expect(memberPicker.selectMenu?.options.map((o) => o.value)).toEqual([mc.id]);
    const adminPicker = sf.discord.handler.buildLaunchPickerPayload(adminActor, 0);
    expect(adminPicker.selectMenu?.options.map((o) => o.value)).toContain(priv.id);

    // Splash screen has 2 buttons (Launch Server + Create New Server) and no public dropdown (#224)
    const splash = sf.discord.handler.buildStatusPanelPayload(0);
    expect(splash.selectMenu).toBeNull();
    const flatButtons = splash.buttonRows.flat().map((b) => b.customId);
    expect(flatButtons).toContain('sf:launch_open');
    expect(flatButtons).toContain('sf:create_open');
    expect(splash.fields.some((f) => f.name.includes('Admin Test World'))).toBe(false);
  });

  it('builds configurable RAM dropdown (2-32 GB) with Recommended default and rejects out-of-bounds RAM without silent 64 GB clamping (#222)', async () => {
    const sf = await makeApp();
    sf.db.saveSettings({
      discordUserMinRamGb: 2,
      discordUserMaxRamGb: 32,
      discordRolePermissions: [
        {
          roleId: 'role-member',
          roleName: 'Server Forger',
          permissions: { launch: true, extend: true, create: true, stop: false, flag: true, admin: false },
        },
      ],
    });
    const settings = sf.db.getSettings('localhost');
    const cfTemplate = sf.catalog.getTemplate('minecraft-curseforge')!;

    const ramDropdown = buildDiscordRamDropdownOptions(cfTemplate, settings);
    expect(ramDropdown.minGb).toBe(Math.max(2, cfTemplate.resources.minRamGb));
    expect(ramDropdown.maxGb).toBe(32);
    expect(ramDropdown.defaultGb).toBe(cfTemplate.resources.recommendedRamGb);
    expect(ramDropdown.options.find((o) => o.isDefault)?.gb).toBe(cfTemplate.resources.recommendedRamGb);
    expect(ramDropdown.options.find((o) => o.gb === 16)?.requiresApproval).toBe(true);

    // Non-creator without create permission is hard-blocked upfront
    const nonCreator: DiscordActorContext = {
      userId: 'user-2',
      username: 'Guest',
      roleIds: [],
      isGuildAdmin: false,
      channelId: 'ch-app',
    };
    const deniedCreate = await sf.discord.handler.handleCreateSubmission(nonCreator, {
      gameId: 'factorio',
      name: 'Blocked Factory',
    });
    expect(deniedCreate.kind).toBe('error');
    if (deniedCreate.kind === 'error') {
      expect(deniedCreate.outcome.title).toBe('Permission Denied');
    }

    // Requesting 100 GB as regular user is rejected cleanly instead of silently clamped to 64 GB
    const tooHigh = await sf.discord.handler.handleCreateSubmission(regularMember, {
      gameId: 'factorio',
      name: 'Mega Factory',
      ramGb: 100,
    });
    expect(tooHigh.kind).toBe('error');
    if (tooHigh.kind === 'error') {
      expect(tooHigh.outcome.title).toMatch(/RAM Outside Allowed Range/i);
      expect(tooHigh.outcome.description).toContain('100 GB');
    }

    // Requesting 16 GB (above Factorio's 4 GB default, within 2-32 GB) routes to Admin Approval with exact 16 GB preserved
    const customRam = await sf.discord.handler.handleCreateSubmission(regularMember, {
      gameId: 'factorio',
      name: 'Big Factory',
      ramGb: 16,
    });
    expect(customRam.kind).toBe('queued_approval');
    if (customRam.kind === 'queued_approval') {
      expect(customRam.request.reason).toBe('custom_defaults');
      expect(customRam.request.memoryLimitMb).toBe(16 * 1024);
    }
  });

  it('auto-boots instantly deployed servers, enforces online server threshold & duplicate-game toggle, and supports Search Game picker (#223, #224)', async () => {
    const sf = await makeApp();
    sf.db.saveSettings({
      discordRolePermissions: [
        {
          roleId: 'role-member',
          roleName: 'Server Forger',
          permissions: { launch: true, extend: true, create: true, stop: false, flag: true, admin: false },
        },
      ],
      discordAllowUserFirstCreate: true,
      discordRequireApprovalForDuplicates: true,
      discordApprovalOnlineServerThreshold: 2,
    });

    // Step 1 Search Game picker filters by query
    const searchPicker = sf.discord.handler.buildCreateGamePickerPayload(regularMember, {
      searchQuery: 'factorio',
    });
    expect(searchPicker.selectMenu?.options.map((o) => o.value)).toEqual(['factorio']);

    // Instant deploy with defaults auto-boots the server!
    const created = await sf.discord.handler.handleCreateSubmission(regularMember, {
      gameId: 'factorio',
      name: 'First Factory',
    });
    expect(created.kind).toBe('created');
    if (created.kind === 'created') {
      expect(created.instance.status).toBe('running');
      expect(sf.db.getActiveLeaseForInstance(created.instance.id)).toBeTruthy();
    }

    // Creating a second Factorio server with defaults requires Admin Approval when duplicate toggle is ON
    const dup = await sf.discord.handler.handleCreateSubmission(regularMember, {
      gameId: 'factorio',
      name: 'Second Factory',
    });
    expect(dup.kind).toBe('queued_approval');
    if (dup.kind === 'queued_approval') {
      expect(dup.request.reason).toBe('duplicate_game');
    }

    // When online servers reach threshold (1 running, threshold set to 1), even a new game requires Admin Approval
    sf.db.saveSettings({ discordApprovalOnlineServerThreshold: 1 });
    const decision = canUserInstantCreateGame(
      regularMember,
      'valheim',
      sf.db.getSettings('localhost'),
      sf.orchestrator.listInstances(),
      { runningServerCount: 1, changedDefaults: false }
    );
    expect(decision).toEqual({ mode: 'approval_required', reason: 'online_server_limit' });
  });
});
