import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
} from 'discord.js';
import type { CurseForgeModpackSummary } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import {
  canUserInstantCreateGame,
  formatPlayerActivityMessage,
  type DiscordActorContext,
} from '../discord/discord-handlers.js';
import {
  expandModpackAlias,
  formatDownloadCountCompact,
  levenshteinDistance,
  resolveDiscordModpackInput,
} from '../discord/modpack-resolver.js';

function makeMockActor(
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

describe('v1.9.0 Discord App Experience, Admin Channel, Self-Service Creation, Approvals & Modpack Resolver (#191, #192, #193, #46, #87, #89)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function makeApp(): Promise<ServerForgeApp> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-disc190-'));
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
      discordAllowedRoleIds: ['role-gamers'],
      discordAdminRoleIds: ['role-admins'],
      discordStatusPanelChannelId: 'ch-app',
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

  describe('#191: App Splash Screen, Pagination, Ephemeral Server Card & Zero-Clutter Enforcement', () => {
    it('builds grouped Splash Screen with dropdown selector, banners, utility row, and pagination beyond 25 servers', async () => {
      const sf = await makeApp();
      sf.db.saveSettings({ maxConcurrentServers: 5, warningBeforeStopMinutes: 10 });

      const created: Array<{ id: string; name: string }> = [];
      for (let i = 1; i <= 28; i++) {
        const inst = sf.orchestrator.createInstance({
          name: `Realm ${String(i).padStart(2, '0')}`,
          gameId: 'minecraft',
          config: {},
          discordEnabled: true,
        });
        created.push(inst);
      }

      // Start server 28 temporarily and simulate empty countdown within warning window
      const started = await sf.orchestrator.startInstance(created[27].id, {
        temporary: true,
        idleTimeoutMinutes: 30,
        requestedBy: 'Alex',
        source: 'discord',
      });
      const lease = sf.db.getActiveLeaseForInstance(started.id)!;
      sf.db.updateLease(lease.id, {
        emptySince: new Date(Date.now() - 25 * 60_000).toISOString(),
      });

      const page0 = sf.discord.handler.buildStatusPanelPayload(0, 'Scheduled PC reboot in 15m.');
      expect(page0.title).toContain('1/5 Online');
      expect(page0.description).toContain('Scheduled PC reboot in 15m.');
      expect(page0.description).toContain('auto-stopping in');
      // Online server sorts first regardless of alphabetical order
      expect(page0.fields[0].name).toContain('Realm 28');
      expect(page0.fields[0].value).toContain('ONLINE');
      expect(page0.selectMenu).toBeNull();
      expect(page0.totalPages).toBe(2);
      expect(page0.buttonRows).toHaveLength(2);
      expect(page0.buttonRows[0].map((b) => b.customId)).toEqual([
        'sf:panel_page:0',
        'sf:panel_page_info:0',
        'sf:panel_page:1',
      ]);
      expect(page0.buttonRows[1].map((b) => b.customId)).toEqual([
        'sf:launch_open',
        'sf:create_open',
        'sf:panel_refresh',
      ]);

      // Private Launch Picker paginates 25 per page with online server first
      const adminActor = { userId: 'u-admin', username: 'Admin', roleIds: [], isGuildAdmin: true, channelId: 'ch-1' };
      const picker0 = sf.discord.handler.buildLaunchPickerPayload(adminActor, 0);
      expect(picker0.selectMenu?.customId).toBe('sf:select_server');
      expect(picker0.selectMenu?.options).toHaveLength(25);
      expect(picker0.selectMenu?.options[0].value).toBe(created[27].id);

      // No per-server action buttons cluttering the public splash screen
      const allBtnIds = page0.buttonRows.flat().map((b) => b.customId);
      expect(allBtnIds.some((id) => id.startsWith('sf:panel_start:'))).toBe(false);
      expect(allBtnIds.some((id) => id.startsWith('sf:stop:'))).toBe(false);

      // Page 1 shows remaining 3 servers
      const page1 = sf.discord.handler.buildStatusPanelPayload(1);
      expect(page1.page).toBe(1);
      expect(page1.fields).toHaveLength(3);
      const picker1 = sf.discord.handler.buildLaunchPickerPayload(adminActor, 1);
      expect(picker1.selectMenu?.options).toHaveLength(3);
    });

    it('opens a single private ephemeral Server Card and edits it in-place through Start, Guide -> Back, Extend, and Stop', async () => {
      const sf = await makeApp();
      const mc = sf.orchestrator.createInstance({
        name: 'Cozy Survival',
        gameId: 'minecraft',
        config: {},
        discordEnabled: true,
      });

      const friendMember = makeDiscordMember(['role-gamers'], false);

      // 1. Selecting server from Splash Screen dropdown replies ephemerally
      const selDefer = vi.fn().mockResolvedValue(undefined);
      const selEdit = vi.fn().mockResolvedValue(undefined);
      await sf.discord.handleSelectMenuInteraction({
        customId: 'sf:select_server',
        channelId: 'ch-app',
        values: [mc.id],
        user: { id: 'u-alex', username: 'Alex', tag: 'Alex' },
        ...friendMember,
        deferReply: selDefer,
        editReply: selEdit,
      } as unknown as StringSelectMenuInteraction);

      expect(selDefer).toHaveBeenCalledWith({ ephemeral: true });
      expect(selEdit).toHaveBeenCalledTimes(1);
      const cardPayload = selEdit.mock.calls[0][0] as {
        embeds: Array<{ toJSON(): { title?: string } }>;
        components: Array<{ toJSON(): { components: Array<{ custom_id?: string }> } }>;
      };
      expect(cardPayload.embeds[0].toJSON().title).toContain('Cozy Survival');
      const cardBtnIds = cardPayload.components.flatMap((r) => r.toJSON().components.map((c) => c.custom_id));
      expect(cardBtnIds).toContain(`sf:card_start:${mc.id}`);
      expect(cardBtnIds).toContain(`sf:card_guide:${mc.id}`);
      // Non-admin does NOT get Admin row
      expect(cardBtnIds.some((id) => id?.startsWith('sf:card_backup:'))).toBe(false);

      // 2. Clicking Start on the ephemeral card uses update ("Starting...") + editReply ("ONLINE") in-place
      const startUpdate = vi.fn().mockResolvedValue(undefined);
      const startEditReply = vi.fn().mockResolvedValue(undefined);
      await sf.discord.handleButtonInteraction({
        customId: `sf:card_start:${mc.id}`,
        channelId: 'ch-app',
        user: { id: 'u-alex', username: 'Alex', tag: 'Alex' },
        ...friendMember,
        update: startUpdate,
        editReply: startEditReply,
      } as unknown as ButtonInteraction);

      expect(startUpdate).toHaveBeenCalledTimes(1);
      expect(startEditReply).toHaveBeenCalledTimes(1);
      expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('running');

      // 3. Clicking How to Connect edits in-place and includes "<- Back to Server"
      const guideDeferUpdate = vi.fn().mockResolvedValue(undefined);
      const guideEditReply = vi.fn().mockResolvedValue(undefined);
      await sf.discord.handleButtonInteraction({
        customId: `sf:card_guide:${mc.id}`,
        channelId: 'ch-app',
        user: { id: 'u-alex', username: 'Alex', tag: 'Alex' },
        ...friendMember,
        deferUpdate: guideDeferUpdate,
        editReply: guideEditReply,
      } as unknown as ButtonInteraction);
      expect(guideDeferUpdate).toHaveBeenCalledTimes(1);
      const guideCall = guideEditReply.mock.calls[0][0] as {
        components: Array<{ toJSON(): { components: Array<{ custom_id?: string }> } }>;
      };
      expect(guideCall.components[0].toJSON().components[0].custom_id).toBe(`sf:card_back:${mc.id}`);

      // 4. Clicking Back edits in-place back to the Server Card
      const backDeferUpdate = vi.fn().mockResolvedValue(undefined);
      const backEditReply = vi.fn().mockResolvedValue(undefined);
      await sf.discord.handleButtonInteraction({
        customId: `sf:card_back:${mc.id}`,
        channelId: 'ch-app',
        user: { id: 'u-alex', username: 'Alex', tag: 'Alex' },
        ...friendMember,
        deferUpdate: backDeferUpdate,
        editReply: backEditReply,
      } as unknown as ButtonInteraction);
      expect(backDeferUpdate).toHaveBeenCalledTimes(1);
      expect(backEditReply).toHaveBeenCalledTimes(1);

      // 5. All slash commands reply/defer ephemerally for zero clutter
      const listReply = vi.fn().mockResolvedValue(undefined);
      await sf.discord.handleSlashCommand({
        channelId: 'ch-app',
        user: { id: 'u-alex', username: 'Alex', tag: 'Alex' },
        ...friendMember,
        options: { getSubcommand: () => 'list' },
        reply: listReply,
      } as unknown as ChatInputCommandInteraction);
      expect(listReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    });
  });

  describe('#192 & #193: Optional Admin Channel Isolation, Categorized Feeds & Role-Aware Admin Controls', () => {
    it('migrates legacy discordNotifyChannelId, strictly isolates Player App Channel when Admin Channel is unset, and filters categories', async () => {
      const sf = await makeApp();

      // 1. Strict isolation when Admin Channel is unset (even though Player App Channel IS configured!)
      sf.db.saveSettings({
        discordStatusPanelChannelId: 'ch-app',
        discordAdminChannelId: '',
        discordNotifyChannelId: '',
      });
      expect(sf.discord.getAdminChannelId()).toBeNull();

      // Attach a mock connected Discord client & channel spy
      const sentByChannel: Record<string, unknown[]> = {};
      const mockClient = {
        channels: {
          fetch: vi.fn(async (id: string) => ({
            id,
            name: id === 'ch-admin' ? 'server-ops' : 'game-servers',
            send: vi.fn(async (payload: unknown) => {
              sentByChannel[id] = sentByChannel[id] ?? [];
              sentByChannel[id].push(payload);
              return { id: `msg-${sentByChannel[id].length}` };
            }),
          })),
        },
        user: { setPresence: vi.fn() },
        destroy: vi.fn(async () => {}),
      };
      (sf.discord as unknown as { client: unknown; connected: boolean }).client = mockClient;
      (sf.discord as unknown as { connected: boolean }).connected = true;

      // No Admin Channel configured -> sendAdminNotice sends NOTHING and NEVER touches ch-app!
      const resNoAdmin = await sf.discord.sendAdminNotice('crashes', {
        title: 'Crash Test',
        description: 'Should not go to ch-app',
      });
      expect(resNoAdmin).toBeNull();
      expect(sentByChannel['ch-app']).toBeUndefined();

      // 2. Legacy discordNotifyChannelId transparently populates discordAdminChannelId
      sf.db.saveSettings({ discordNotifyChannelId: 'ch-admin' });
      expect(sf.db.getSettings().discordAdminChannelId).toBe('ch-admin');
      expect(sf.discord.getAdminChannelId()).toBe('ch-admin');

      // 3. Per-category toggles control Admin Channel output
      sf.db.saveSettings({
        discordAdminFeedPlayerActivity: false,
        discordAdminFeedServerAudit: true,
        discordAdminFeedCrashes: false,
        discordAdminFeedSecurityMaintenance: true,
      });

      expect(
        await sf.discord.sendAdminNotice('player_activity', { title: 'Join', description: 'Alex joined' })
      ).toBeNull();
      expect(
        await sf.discord.sendAdminNotice('crashes', { title: 'Crash', description: 'Exit code 1' })
      ).toBeNull();
      expect(
        await sf.discord.sendAdminNotice('server_audit', { title: 'Started', description: 'Alex started MC' })
      ).not.toBeNull();
      expect(
        await sf.discord.sendAdminNotice('security_maintenance', { title: 'Reboot', description: '06:00' })
      ).not.toBeNull();
      expect(
        await sf.discord.sendAdminNotice('approvals', { title: 'Approval', description: 'New request' })
      ).not.toBeNull();

      expect(sentByChannel['ch-admin']).toHaveLength(3);
      expect(sentByChannel['ch-app']).toBeUndefined();

      // 4. Player activity formatter supports count-only deltas (#193)
      const deltaUp = formatPlayerActivityMessage('FICSIT Factory', [], [], 2, 4, 2)!;
      expect(deltaUp.title).toContain('2/4 online');
      expect(deltaUp.description).toContain('2 players');
      expect(deltaUp.description).toContain('joined');
      const deltaDown = formatPlayerActivityMessage('FICSIT Factory', [], [], 1, 4, -1)!;
      expect(deltaDown.description).toContain('1 player');
      expect(deltaDown.description).toContain('left');
    });

    it('renders Admin row only for Admins, enforces server-side rejection for non-admins, and supports Make Permanent + Broadcast + Whitelist modals', async () => {
      const sf = await makeApp();
      const mc = sf.orchestrator.createInstance({
        name: 'Admin Control MC',
        gameId: 'minecraft',
        config: {},
        discordEnabled: true,
      });
      await sf.orchestrator.startInstance(mc.id, {
        temporary: true,
        idleTimeoutMinutes: 30,
        requestedBy: 'Alex',
        source: 'discord',
      });

      const friend = makeMockActor('u-alex', 'Alex', ['role-gamers'], false);
      const admin = makeMockActor('u-owner', 'Owner', ['role-admins'], false);

      // Card button visibility
      const friendCard = sf.discord.handler.buildServerCardPayload(friend, mc.id);
      const friendBtns = friendCard.buttonRows.flat().map((b) => b.customId);
      expect(friendBtns).not.toContain(`sf:card_backup:${mc.id}`);
      expect(friendBtns).not.toContain(`sf:card_permanent:${mc.id}`);

      const adminCard = sf.discord.handler.buildServerCardPayload(admin, mc.id);
      const adminBtns = adminCard.buttonRows.flat().map((b) => b.customId);
      expect(adminBtns).toContain(`sf:card_backup:${mc.id}`);
      expect(adminBtns).toContain(`sf:card_say_modal:${mc.id}`);
      expect(adminBtns).toContain(`sf:card_whitelist_modal:${mc.id}`);
      expect(adminBtns).toContain(`sf:card_permanent:${mc.id}`);

      // Non-admin attempting raw admin button click is blocked server-side (lease remains active)
      const deniedDefer = vi.fn().mockResolvedValue(undefined);
      const deniedEdit = vi.fn().mockResolvedValue(undefined);
      await sf.discord.handleButtonInteraction({
        customId: `sf:card_permanent:${mc.id}`,
        channelId: 'ch-app',
        user: { id: 'u-alex', username: 'Alex', tag: 'Alex' },
        ...makeDiscordMember(['role-gamers'], false),
        deferUpdate: deniedDefer,
        editReply: deniedEdit,
      } as unknown as ButtonInteraction);
      expect(deniedDefer).toHaveBeenCalledTimes(1);
      expect(sf.db.getActiveLeaseForInstance(mc.id)).not.toBeNull();

      // Non-admin attempting raw say modal button is rejected ephemerally
      const deniedModalReply = vi.fn().mockResolvedValue(undefined);
      await sf.discord.handleButtonInteraction({
        customId: `sf:card_say_modal:${mc.id}`,
        channelId: 'ch-app',
        user: { id: 'u-alex', username: 'Alex', tag: 'Alex' },
        ...makeDiscordMember(['role-gamers'], false),
        reply: deniedModalReply,
      } as unknown as ButtonInteraction);
      expect(deniedModalReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

      // Admin Make Permanent promotes server and clears lease
      const permDefer = vi.fn().mockResolvedValue(undefined);
      const permEdit = vi.fn().mockResolvedValue(undefined);
      await sf.discord.handleButtonInteraction({
        customId: `sf:card_permanent:${mc.id}`,
        channelId: 'ch-app',
        user: { id: 'u-owner', username: 'Owner', tag: 'Owner' },
        ...makeDiscordMember(['role-admins'], false),
        deferUpdate: permDefer,
        editReply: permEdit,
      } as unknown as ButtonInteraction);
      expect(permDefer).toHaveBeenCalledTimes(1);
      expect(permEdit).toHaveBeenCalledTimes(1);
      expect(sf.db.getActiveLeaseForInstance(mc.id)).toBeNull();

      // Admin Broadcast modal submits in-game announcement ephemerally
      const bcDefer = vi.fn().mockResolvedValue(undefined);
      const bcEdit = vi.fn().mockResolvedValue(undefined);
      await sf.discord.handleModalSubmitInteraction({
        customId: `sf:modal_say:${mc.id}`,
        channelId: 'ch-app',
        user: { id: 'u-owner', username: 'Owner', tag: 'Owner' },
        ...makeDiscordMember(['role-admins'], false),
        fields: { getTextInputValue: (k: string) => (k === 'message' ? 'Raid starts in 5m!' : '') },
        deferReply: bcDefer,
        editReply: bcEdit,
      } as unknown as ModalSubmitInteraction);
      expect(bcDefer).toHaveBeenCalledWith({ ephemeral: true });
      expect(sf.orchestrator.logs.getLines(mc.id).some((l) => l.line.includes('Raid starts in 5m!'))).toBe(true);

      // Admin Whitelist modal adds player cleanly ephemerally
      const wlDefer = vi.fn().mockResolvedValue(undefined);
      const wlEdit = vi.fn().mockResolvedValue(undefined);
      await sf.discord.handleModalSubmitInteraction({
        customId: `sf:modal_whitelist:${mc.id}`,
        channelId: 'ch-app',
        user: { id: 'u-owner', username: 'Owner', tag: 'Owner' },
        ...makeDiscordMember(['role-admins'], false),
        fields: {
          getTextInputValue: (k: string) => (k === 'action' ? 'add' : k === 'player' ? 'StriderVR' : ''),
        },
        deferReply: wlDefer,
        editReply: wlEdit,
      } as unknown as ModalSubmitInteraction);
      expect(wlDefer).toHaveBeenCalledWith({ ephemeral: true });
      expect(sf.orchestrator.logs.getLines(mc.id).some((l) => l.line.includes('whitelist add StriderVR'))).toBe(true);
    });
  });

  describe('#46 & #87: Self-Service First-of-Type Creation, Guardrails & Approval Queue', () => {
    it('allows Allowed-Role first-of-type instant deploy, enforces allowlist & disk guardrails, and routes duplicates/restricted requests to Approval Queue', async () => {
      const sf = await makeApp();
      const friend = makeMockActor('u-alex', 'Alex', ['role-gamers'], false);
      const stranger = makeMockActor('u-stranger', 'Stranger', [], false);
      const admin = makeMockActor('u-owner', 'Owner', ['role-admins'], false);

      // 1. Allowed Role deploys FIRST Factorio server immediately
      const firstDecision = canUserInstantCreateGame(
        friend,
        'factorio',
        sf.db.getSettings(),
        sf.orchestrator.listInstances()
      );
      expect(firstDecision).toEqual({ mode: 'instant_user_first' });

      const firstRes = await sf.discord.handler.handleCreateSubmission(friend, {
        gameId: 'factorio',
        name: 'Factory One',
      });
      expect(firstRes.kind).toBe('created');
      expect(sf.orchestrator.listInstances().filter((i) => i.gameId === 'factorio')).toHaveLength(1);

      // 2. Game Picker now marks Factorio as "(Requires Approval)" for friend, "(Instant Deploy)" for admin
      const friendPicker = sf.discord.handler.buildGamePickerPayload(friend);
      const facOptionFriend = friendPicker.selectMenu.options.find((o) => o.value === 'factorio');
      expect(facOptionFriend?.description).toContain('Approval');
      const adminPicker = sf.discord.handler.buildGamePickerPayload(admin);
      const facOptionAdmin = adminPicker.selectMenu.options.find((o) => o.value === 'factorio');
      expect(facOptionAdmin?.description).toContain('Instant');

      // 3. Allowed Role requesting 2nd Factorio routes to Approval Queue (reason: duplicate_game)
      const dupRes = await sf.discord.handler.handleCreateSubmission(friend, {
        gameId: 'factorio',
        name: 'Factory Two',
      });
      expect(dupRes.kind).toBe('queued_approval');
      if (dupRes.kind === 'queued_approval') {
        expect(dupRes.request.reason).toBe('duplicate_game');
        expect(dupRes.request.status).toBe('pending');
      }

      // 4. Restricted game allowlist routes unlisted game to Approval Queue (reason: restricted_game)
      sf.db.saveSettings({ discordUserCreateAllowedGames: ['minecraft'] });
      const restrictedRes = await sf.discord.handler.handleCreateSubmission(friend, {
        gameId: 'palworld',
        name: 'Palworld Realm',
      });
      expect(restrictedRes.kind).toBe('queued_approval');
      if (restrictedRes.kind === 'queued_approval') {
        expect(restrictedRes.request.reason).toBe('restricted_game');
      }

      // 5. Free disk guardrail blocks non-admin instant deploy when free disk < minFreeDiskGb
      sf.db.saveSettings({ discordUserCreateAllowedGames: [], discordUserCreateMinFreeDiskGb: 250 });
      const diskSpy = vi.spyOn(sf.orchestrator, 'getHostFreeDiskGb').mockResolvedValue(20);
      const diskBlocked = await sf.discord.handler.handleCreateSubmission(friend, {
        gameId: 'minecraft',
        name: 'Low Disk MC',
      });
      expect(diskBlocked.kind).toBe('error');
      if (diskBlocked.kind === 'error') {
        expect(diskBlocked.outcome.title).toContain('Disk');
      }
      // Admin bypasses non-admin disk guardrail and can also instant-deploy duplicate Factorio
      const adminDup = await sf.discord.handler.handleCreateSubmission(admin, {
        gameId: 'factorio',
        name: 'Admin Factory Two',
      });
      expect(adminDup.kind).toBe('created');
      diskSpy.mockRestore();
      sf.db.saveSettings({ discordUserCreateMinFreeDiskGb: 0 });

      // 6. Unauthorized stranger without Create permission is hard-blocked; authorized creator respects 3-pending spam cap
      const deniedStranger = await sf.discord.handler.handleCreateSubmission(stranger, {
        gameId: 'minecraft',
        name: 'Req Denied',
      });
      expect(deniedStranger.kind).toBe('error');
      if (deniedStranger.kind === 'error') {
        expect(deniedStranger.outcome.title).toBe('Permission Denied');
      }

      const friend2 = makeMockActor('u-sam', 'Sam', ['role-gamers'], false);
      const q1 = await sf.discord.handler.handleCreateSubmission(friend2, { gameId: 'factorio', name: 'Req 1' });
      const q2 = await sf.discord.handler.handleCreateSubmission(friend2, { gameId: 'factorio', name: 'Req 2' });
      const q3 = await sf.discord.handler.handleCreateSubmission(friend2, { gameId: 'factorio', name: 'Req 3' });
      const q4 = await sf.discord.handler.handleCreateSubmission(friend2, { gameId: 'factorio', name: 'Req 4' });
      expect(q1.kind).toBe('queued_approval');
      expect(q2.kind).toBe('queued_approval');
      expect(q3.kind).toBe('queued_approval');
      expect(q4.kind).toBe('error');
      if (q4.kind === 'error') {
        expect(q4.outcome.description).toContain('max 3');
      }

      // 7. REST API list, atomic approve (blocks double-approve), and deny
      const { token: jwt } = sf.auth.setupInitialAdmin('owner', 'password1234');
      const headers = { authorization: `Bearer ${jwt}` };

      const listRes = await sf.app.inject({ method: 'GET', url: '/api/discord/requests?status=pending', headers });
      expect(listRes.statusCode).toBe(200);
      const pendingList = (listRes.json() as { requests: Array<{ id: string }> }).requests;
      expect(pendingList.length).toBeGreaterThanOrEqual(4);

      const targetApproveId = dupRes.kind === 'queued_approval' ? dupRes.request.id : '';
      const approve1 = await sf.app.inject({
        method: 'POST',
        url: `/api/discord/requests/${targetApproveId}/approve`,
        headers,
      });
      expect(approve1.statusCode).toBe(200);
      expect(approve1.json().request.status).toBe('approved');
      expect(approve1.json().instance.name).toBe('Factory Two');

      // Second approve on same ID must fail atomically (409 Conflict) without creating a duplicate!
      const approve2 = await sf.app.inject({
        method: 'POST',
        url: `/api/discord/requests/${targetApproveId}/approve`,
        headers,
      });
      expect(approve2.statusCode).toBe(409);

      const targetDenyId = restrictedRes.kind === 'queued_approval' ? restrictedRes.request.id : '';
      const denyRes = await sf.app.inject({
        method: 'POST',
        url: `/api/discord/requests/${targetDenyId}/deny`,
        headers,
        payload: { reason: 'Not enough RAM this week' },
      });
      expect(denyRes.statusCode).toBe(200);
      expect(denyRes.json().request.status).toBe('denied');
    });
  });

  describe('#89: Smart CurseForge Modpack Resolver & Disambiguation Draft Flow', () => {
    const samplePacks: CurseForgeModpackSummary[] = [
      {
        id: 925200,
        name: 'All the Mods 10 - ATM10',
        slug: 'all-the-mods-10',
        summary: 'All the Mods 10 kitchen sink pack',
        downloadCount: 8_500_000,
        logoUrl: null,
        websiteUrl: 'https://www.curseforge.com/minecraft/modpacks/all-the-mods-10',
        latestGameVersions: ['1.21.1'],
        recommendedJavaTag: 'java21',
      },
      {
        id: 874123,
        name: 'Prominence II RPG: Hasturian Era',
        slug: 'prominence-2-rpg',
        summary: 'RPG modpack',
        downloadCount: 4_200_000,
        logoUrl: null,
        websiteUrl: 'https://www.curseforge.com/minecraft/modpacks/prominence-2-rpg',
        latestGameVersions: ['1.20.1'],
        recommendedJavaTag: 'java17',
      },
      {
        id: 111111,
        name: 'Better MC [FORGE] - BMC4',
        slug: 'better-mc-forge-bmc4',
        summary: 'Better Minecraft Forge',
        downloadCount: 5_100_000,
        logoUrl: null,
        websiteUrl: 'https://www.curseforge.com/minecraft/modpacks/better-mc-forge-bmc4',
        latestGameVersions: ['1.20.1'],
        recommendedJavaTag: 'java17',
      },
      {
        id: 111112,
        name: 'Better MC [FABRIC] - BMC4',
        slug: 'better-mc-fabric-bmc4',
        summary: 'Better Minecraft Fabric',
        downloadCount: 4_900_000,
        logoUrl: null,
        websiteUrl: 'https://www.curseforge.com/minecraft/modpacks/better-mc-fabric-bmc4',
        latestGameVersions: ['1.20.1'],
        recommendedJavaTag: 'java17',
      },
    ];

    it('expands shorthand aliases, computes Levenshtein distance, resolves direct URLs & exact slugs, handles typos, and disambiguates candidates safely', async () => {
      expect(expandModpackAlias('ATM10')).toEqual({ expanded: 'All the Mods 10', wasAlias: true });
      expect(expandModpackAlias('RL Craft')).toEqual({ expanded: 'RLCraft', wasAlias: true });
      expect(expandModpackAlias('GTNH')).toEqual({ expanded: 'GT New Horizons', wasAlias: true });
      expect(levenshteinDistance('prominance', 'prominence')).toBe(1);
      expect(formatDownloadCountCompact(8_500_000)).toBe('8.5M');

      const searchFn = vi.fn(async (q: string) => {
        const lower = q.toLowerCase();
        if (lower.includes('all the mods 10') || lower.includes('all-the-mods-10')) {
          return [samplePacks[0]];
        }
        if (lower.includes('promin') && !lower.includes('prominance')) {
          return [samplePacks[1]];
        }
        if (lower.includes('better mc')) {
          return [samplePacks[2], samplePacks[3]];
        }
        return [];
      });

      // 1. Direct CurseForge URL resolves cleanly
      const urlRes = await resolveDiscordModpackInput(
        'https://www.curseforge.com/minecraft/modpacks/all-the-mods-10',
        searchFn
      );
      expect(urlRes.kind).toBe('resolved');
      if (urlRes.kind === 'resolved') {
        expect(urlRes.configPatch.CF_SLUG).toBe('all-the-mods-10');
        expect(urlRes.configPatch.JAVA_IMAGE_TAG).toBe('java21');
      }

      // 2. Direct .zip URL resolves cleanly to SERVER_PACK_ZIP
      const zipRes = await resolveDiscordModpackInput('https://cdn.example.com/custom-pack.zip', searchFn);
      expect(zipRes.kind).toBe('resolved');
      if (zipRes.kind === 'resolved') {
        expect(zipRes.configPatch.SERVER_PACK_ZIP).toBe('https://cdn.example.com/custom-pack.zip');
      }

      // 3. Exact slug auto-resolves immediately without disambiguation
      const slugRes = await resolveDiscordModpackInput('all-the-mods-10', searchFn);
      expect(slugRes.kind).toBe('resolved');
      if (slugRes.kind === 'resolved') {
        expect(slugRes.configPatch.CF_SLUG).toBe('all-the-mods-10');
      }

      // 4. Shorthand alias "ATM10" expands and surfaces top match for confirmation
      const aliasRes = await resolveDiscordModpackInput('ATM10', searchFn);
      expect(aliasRes.kind).toBe('disambiguate');
      if (aliasRes.kind === 'disambiguate') {
        expect(aliasRes.expandedQuery).toBe('All the Mods 10');
        expect(aliasRes.candidates[0].slug).toBe('all-the-mods-10');
      }

      // 5. Typo tolerance ("prominance") falls back to prefix search and surfaces Prominence II
      const typoRes = await resolveDiscordModpackInput('prominance', searchFn);
      expect(typoRes.kind).toBe('disambiguate');
      if (typoRes.kind === 'disambiguate') {
        expect(typoRes.fuzzyMatched).toBe(true);
        expect(typoRes.candidates[0].slug).toBe('prominence-2-rpg');
      }

      // 6. Close Forge vs Fabric match returns 'disambiguate' for interactive dropdown picker
      const ambigRes = await resolveDiscordModpackInput('Better MC', searchFn);
      expect(ambigRes.kind).toBe('disambiguate');
      if (ambigRes.kind === 'disambiguate') {
        expect(ambigRes.candidates).toHaveLength(2);
      }
    });

    it('creates a 10-minute ephemeral Pick Exact Modpack dropdown draft and completes deployment on selection', async () => {
      const sf = await makeApp();
      sf.db.saveSettings({ curseforgeApiKey: 'test-cf-api-key-1234' });
      const admin = makeMockActor('u-owner', 'Owner', ['role-admins'], false);

      // Mock CurseForge search to return 2 close Better MC packs
      const searchSpy = vi.spyOn(sf.curseforge, 'searchModpacks').mockResolvedValue([samplePacks[2], samplePacks[3]]);

      const subRes = await sf.discord.handler.handleCreateSubmission(admin, {
        gameId: 'minecraft-curseforge',
        name: 'Better MC Friends',
        modpack: 'Better MC',
      });
      searchSpy.mockRestore();

      expect(subRes.kind).toBe('disambiguate_modpack');
      if (subRes.kind !== 'disambiguate_modpack') return;

      expect(subRes.selectMenu.customId).toBe(`sf:modpack_pick:${subRes.draftId}`);
      expect(subRes.selectMenu.options).toHaveLength(2);

      // Selecting the Forge option deploys the CurseForge server with resolved CF_SLUG
      const pickRes = await sf.discord.handler.handleModpackDraftSelection(
        admin,
        subRes.draftId,
        'better-mc-forge-bmc4'
      );
      expect(pickRes.kind).toBe('created');
      if (pickRes.kind === 'created') {
        expect(pickRes.instance.config.CF_SLUG).toBe('better-mc-forge-bmc4');
        expect(pickRes.instance.config.JAVA_IMAGE_TAG).toBe('java17');
        expect(pickRes.instance.name).toBe('Better MC Friends');
      }
    });
  });
});
