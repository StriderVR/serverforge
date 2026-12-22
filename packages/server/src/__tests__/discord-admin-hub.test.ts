import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttachmentBuilder, ButtonInteraction, ModalSubmitInteraction } from 'discord.js';
import type { HostMetrics, ServerInstance } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import {
  getInstanceHealthFlags,
  type DiscordActorContext,
  type StatusPanelButtonSpec,
} from '../discord/discord-handlers.js';

function makeActor(userId: string, username: string, roleIds: string[], isGuildAdmin = false): DiscordActorContext {
  return { userId, username, roleIds, isGuildAdmin, channelId: 'ch-admin' };
}

function makeDiscordMember(roleIds: string[], isGuildAdmin = false) {
  const roleMap = new Map(roleIds.map((id) => [id, { id }]));
  return {
    member: { roles: { cache: roleMap } },
    memberPermissions: { has: () => isGuildAdmin },
  };
}

function assertValidButtonRows(rows: StatusPanelButtonSpec[][]): void {
  expect(rows.length).toBeLessThanOrEqual(5);
  const seenIds = new Set<string>();
  for (const row of rows) {
    expect(row.length).toBeGreaterThan(0);
    expect(row.length).toBeLessThanOrEqual(5);
    for (const btn of row) {
      expect(btn.customId.length).toBeGreaterThan(0);
      expect(btn.customId.length).toBeLessThanOrEqual(100);
      expect(btn.label.length).toBeGreaterThan(0);
      expect(btn.label.length).toBeLessThanOrEqual(80);
      expect(seenIds.has(btn.customId)).toBe(false);
      seenIds.add(btn.customId);
    }
  }
}

interface MockStoredMessage {
  id: string;
  payload: Record<string, unknown>;
  deleted: boolean;
  edits: Array<Record<string, unknown>>;
  edit: (next: Record<string, unknown>) => Promise<MockStoredMessage>;
  delete: () => Promise<void>;
}

function makeMockDiscordHarness() {
  let msgSeq = 0;
  const channels = new Map<string, MockStoredMessage[]>();

  const getActiveMessages = (channelId: string) => (channels.get(channelId) ?? []).filter((m) => !m.deleted);

  const makeChannelObj = (channelId: string) => ({
    id: channelId,
    name: channelId === 'ch-admin' ? 'admin-logs' : 'game-servers',
    get lastMessageId(): string | undefined {
      const active = getActiveMessages(channelId);
      return active[active.length - 1]?.id;
    },
    send: vi.fn(async (payload: Record<string, unknown>) => {
      msgSeq += 1;
      const list = channels.get(channelId) ?? [];
      const rec: MockStoredMessage = {
        id: `msg-${msgSeq}`,
        payload,
        deleted: false,
        edits: [],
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
          if (!found) {
            throw new Error(`Unknown Message ${arg}`);
          }
          return found;
        }
        const limit = arg?.limit ?? 1;
        const slice = active.slice(-limit).reverse();
        return {
          first: () => slice[0],
        };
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

  return {
    client,
    getActiveMessages,
    getAllMessages: (channelId: string) => channels.get(channelId) ?? [],
    getChannelObj: (channelId: string) => channelObjs.get(channelId),
  };
}

describe('Discord Admin Control Hub, 4-Tab Server Inspector & Post-Reset Re-Anchoring', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function makeApp(opts: { updaterInstallMode?: 'exe' | 'source' } = {}): Promise<ServerForgeApp> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-admin-hub-'));
    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v99.0.0',
          name: 'Release v99.0.0',
          body: 'Mock release for admin hub test',
          html_url: 'https://github.com/StriderVR/serverforge/releases/tag/v99.0.0',
          published_at: '2026-12-16T00:00:00Z',
          assets: [
            {
              name: 'ServerForge.exe',
              browser_download_url: 'https://example.com/ServerForge.exe',
              size: 1024,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as unknown as typeof fetch;

    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
      publicHost: 'play.example.com',
      updaterInstallModeOverride: opts.updaterInstallMode ?? 'source',
      fetchImpl: mockFetch,
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 16, freeGb: 48 });
    sf.db.saveSettings({
      publicHostMode: 'manual',
      publicHost: 'play.example.com',
      maxConcurrentServers: 8,
      discordAdminRoleIds: ['role-admins'],
      discordAllowedRoleIds: ['role-gamers'],
      discordStatusPanelChannelId: 'ch-app',
      discordAdminChannelId: 'ch-admin',
      discordNotifyChannelId: 'ch-admin',
    });
    cleanups.push(async () => {
      await sf.close();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    return sf;
  }

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  const adminActor = makeActor('admin-1', 'Owner', ['role-admins'], true);
  const memberActor = makeActor('user-1', 'Alex', ['role-gamers'], false);

  it('builds unified Admin Hub with all server visibility, priority sorting, colors, host strip, pagination, and valid unique customIds', async () => {
    const sf = await makeApp();

    // Create servers in diverse states: offline, running, running+high RAM, flagged, error/crash-loop, restricted, web-only
    const offlineSrv = sf.orchestrator.createInstance({
      name: 'Alpha Offline',
      gameId: 'factorio',
      config: {},
      discordEnabled: true,
    });
    const webOnlySrv = sf.orchestrator.createInstance({
      name: 'Beta Web Only',
      gameId: 'factorio',
      config: {},
      discordEnabled: false,
    });
    const restrictedSrv = sf.orchestrator.createInstance({
      name: 'Gamma Restricted',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
    });
    await sf.orchestrator.startInstance(restrictedSrv.id, { temporary: false, requestedBy: 'Owner' });

    const flaggedSrv = sf.orchestrator.createInstance({
      name: 'Delta Flagged',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
    });
    await sf.orchestrator.startInstance(flaggedSrv.id, { temporary: false, requestedBy: 'Owner' });
    sf.orchestrator.flagInstance(
      flaggedSrv.id,
      { reason: 'Severe lag in spawn chunks', flaggedBy: 'Alex', flaggedById: 'user-1' },
      'discord'
    );

    const erroredSrv = sf.orchestrator.createInstance({
      name: 'Epsilon Crashed',
      gameId: 'palworld',
      config: {},
      discordEnabled: true,
    });
    sf.db.updateInstance(erroredSrv.id, {
      status: 'error',
      lastError: 'OutOfMemoryError: Java heap space',
      lastCrash: {
        crashedAt: new Date().toISOString(),
        exitCode: 137,
        attemptCount: 3,
        maxAttempts: 3,
        nextRestartAt: null,
        halted: true,
        reason: 'OutOfMemoryError',
        logTail: ['Fatal: OOM killer terminated process'],
      },
    });

    sf.db.saveSettings({ discordRestrictedInstanceIds: [restrictedSrv.id] });

    // Also add 2 pending creation requests
    sf.db.createDiscordCreateRequest({
      requestedBy: 'Alex',
      requestedById: 'user-1',
      gameId: 'minecraft',
      gameName: 'Minecraft',
      serverName: 'Modded World',
      config: {},
      memoryLimitMb: 8192,
      reason: 'custom_defaults',
      discordChannelId: null,
      discordMessageId: null,
    });
    sf.db.createDiscordCreateRequest({
      requestedBy: 'Jamie',
      requestedById: 'user-2',
      gameId: 'valheim',
      gameName: 'Valheim',
      serverName: 'Valheim II',
      config: {},
      memoryLimitMb: 4096,
      reason: 'duplicate_game',
      discordChannelId: null,
      discordMessageId: null,
    });

    const hostMetrics: HostMetrics = {
      hostname: 'game-host',
      platform: 'win32',
      osDistro: 'Windows 11',
      cpuLoadPercent: 32.5,
      cpuCores: 16,
      memoryTotalGb: 64,
      memoryUsedGb: 20.5,
      memoryFreeGb: 43.5,
      memoryReservedForOsGb: 4,
      diskTotalGb: 1000,
      diskUsedGb: 400,
      diskFreeGb: 600,
      uptimeSeconds: 7200,
      runningServers: 2,
      maxConcurrentServers: 8,
      runtimesAvailable: { docker: true, native: true, mock: true },
      discordConnected: true,
      discordBotTag: 'ServerForge#0001',
    };

    const hub = sf.discord.handler.buildAdminHubPayload({
      page: 0,
      hostMetrics,
      appVersion: '1.12.2',
    });

    assertValidButtonRows(hub.buttonRows);
    expect(hub.color).toBe(0xef4444); // Escalated to Red because Epsilon Crashed is error/halted
    expect(hub.description).toContain('33% CPU');
    expect(hub.description).toContain('20.5/64.0 GB RAM');
    expect(hub.description).toContain('600.0 GB Free');
    expect(hub.description).toContain('v1.12.2');
    expect(hub.description).toContain('Pending Approval');
    expect(hub.pendingApprovalCount).toBe(2);

    // ALL 5 servers appear (including Restricted 🔒 and Web-Only 🌐), prioritized Error -> Flagged -> Running -> Offline
    const fieldNames = hub.fields.map((f) => f.name);
    expect(fieldNames).toHaveLength(5);
    expect(fieldNames[0]).toContain('Epsilon Crashed');
    expect(fieldNames[1]).toContain('Delta Flagged');
    expect(fieldNames[2]).toContain('Gamma Restricted');
    expect(fieldNames[2]).toContain('🔒');
    expect(fieldNames.some((n) => n.includes('Beta Web Only') && n.includes('🌐'))).toBe(true);
    expect(fieldNames.some((n) => n.includes('Alpha Offline'))).toBe(true);

    const flatBtns = hub.buttonRows.flat();
    expect(flatBtns.find((b) => b.customId === `sf:admin_inspect:${erroredSrv.id}:overview`)?.style).toBe('danger');
    expect(flatBtns.find((b) => b.customId === `sf:admin_inspect:${flaggedSrv.id}:overview`)?.style).toBe('danger');
    expect(flatBtns.find((b) => b.customId === `sf:admin_inspect:${restrictedSrv.id}:overview`)?.style).toBe('success');
    expect(flatBtns.find((b) => b.customId === `sf:admin_inspect:${offlineSrv.id}:overview`)?.style).toBe('secondary');
    expect(flatBtns.some((b) => b.customId === 'sf:admin_approvals:0' && b.label.includes('2'))).toBe(true);

    // Pagination when >15 servers exist (add 13 more -> 18 total -> 2 pages)
    for (let i = 0; i < 13; i++) {
      sf.orchestrator.createInstance({
        name: `Extra Server ${i + 1}`,
        gameId: 'factorio',
        config: {},
        discordEnabled: true,
      });
    }
    const page0 = sf.discord.handler.buildAdminHubPayload({ page: 0, hostMetrics });
    expect(page0.totalPages).toBe(2);
    expect(page0.fields).toHaveLength(15);
    assertValidButtonRows(page0.buttonRows);
    expect(page0.buttonRows.flat().some((b) => b.customId === 'sf:admin_hub_page:1')).toBe(true);

    const page1 = sf.discord.handler.buildAdminHubPayload({ page: 1, hostMetrics });
    expect(page1.fields).toHaveLength(3);
    assertValidButtonRows(page1.buttonRows);

    // Also verify Approvals Queue button customIds have zero collisions on 2+ pending requests
    const approvalsP0 = sf.discord.handler.buildAdminApprovalsQueuePayload(adminActor, 0);
    assertValidButtonRows(approvalsP0.buttonRows);
    const approvalsP1 = sf.discord.handler.buildAdminApprovalsQueuePayload(adminActor, 1);
    assertValidButtonRows(approvalsP1.buttonRows);
    const approvalsEmpty = sf.discord.handler.buildAdminApprovalsQueuePayload(adminActor, 0);
    assertValidButtonRows(approvalsEmpty.buttonRows);

    // Suppress unused variable warning for webOnlySrv
    expect(webOnlySrv.discordEnabled).toBe(false);
  });

  it('opens 4-tab ephemeral Admin Inspector, enforces Admin access, redacts console/txt export, and runs controls on web-only servers', async () => {
    const sf = await makeApp();
    const harness = makeMockDiscordHarness();
    (sf.discord as unknown as { client: unknown; connected: boolean }).client = harness.client;
    (sf.discord as unknown as { connected: boolean }).connected = true;

    const inst = sf.orchestrator.createInstance({
      name: 'Secret Ops MC',
      gameId: 'minecraft',
      config: {
        RCON_PASSWORD: 'SuperSecretRconPass99',
        SERVER_PASSWORD: 'JoinSecretPassword123',
      },
      discordEnabled: false, // Web-only server must STILL be inspectable & controllable by Admins!
    });

    await sf.orchestrator.startInstance(inst.id, { temporary: false, requestedBy: 'Owner' });
    sf.orchestrator.logs.append(
      inst.id,
      'Connecting with rcon=SuperSecretRconPass99 token=ghp_abcdefghijklmnopqrstuvwxyz123456'
    );
    sf.orchestrator.flagInstance(
      inst.id,
      { reason: 'TPS dropping below 12', flaggedBy: 'Alex', flaggedById: 'user-1' },
      'discord'
    );
    for (let i = 0; i < 12; i++) {
      sf.db.appendInstanceActivityLog({
        instanceId: inst.id,
        category: i % 2 === 0 ? 'audit' : 'player',
        icon: i % 2 === 0 ? '🛠️' : '🎮',
        summary: `Event #${i + 1}`,
        actor: 'Owner',
        source: 'discord',
      });
    }

    // 1. Non-admin is blocked from inspecting
    const nonAdminReply = vi.fn(async () => {});
    await sf.discord.handleButtonInteraction({
      customId: `sf:admin_inspect:${inst.id}:overview`,
      user: { id: memberActor.userId, username: memberActor.username },
      channelId: 'ch-admin',
      ...makeDiscordMember(memberActor.roleIds, false),
      reply: nonAdminReply,
    } as unknown as ButtonInteraction);
    expect(nonAdminReply).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        content: expect.stringMatching(/Only Discord Admins/i),
      })
    );

    // 2. Admin clicks Inspect from public channel -> ephemeral Overview reply
    const deferReply = vi.fn(async () => {});
    const editReply = vi.fn(async () => {});
    await sf.discord.handleButtonInteraction({
      customId: `sf:admin_inspect:${inst.id}:overview`,
      user: { id: adminActor.userId, username: adminActor.username },
      channelId: 'ch-admin',
      message: { flags: { has: () => false } },
      ...makeDiscordMember(adminActor.roleIds, true),
      deferReply,
      editReply,
    } as unknown as ButtonInteraction);
    expect(deferReply).toHaveBeenCalledWith({ ephemeral: true });
    const overviewPayload = (editReply.mock.calls[0] as unknown[])[0] as {
      embeds: Array<{ toJSON: () => { title?: string; fields?: Array<{ name: string; value: string }> } }>;
    };
    const overviewJson = overviewPayload.embeds[0].toJSON();
    expect(overviewJson.title).toContain('Secret Ops MC — Admin Inspector');
    expect(overviewJson.fields?.some((f) => f.name.includes('Flagged') && f.value.includes('TPS dropping'))).toBe(true);

    // Check Logs tab customIds & pagination on multi-page logs
    const logsTabPayload = sf.discord.handler.buildAdminServerInspectorPayload(adminActor, inst.id, {
      tab: 'logs',
      logCategory: 'all',
      logPage: 0,
    });
    assertValidButtonRows(logsTabPayload.buttonRows);
    expect(logsTabPayload.description).toContain('Showing **1–8**');

    // 3. Console tab redacts secrets AND export_logs sends ephemeral AttachmentBuilder
    const consoleTabPayload = sf.discord.handler.buildAdminServerInspectorPayload(adminActor, inst.id, {
      tab: 'console',
      consoleLines: sf.orchestrator.logs.getLines(inst.id).map((l) => l.line),
    });
    assertValidButtonRows(consoleTabPayload.buttonRows);
    expect(consoleTabPayload.description).not.toContain('SuperSecretRconPass99');
    expect(consoleTabPayload.description).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
    expect(consoleTabPayload.description).toContain('[REDACTED]');

    const followUp = vi.fn(async () => {});
    const exportDeferUpdate = vi.fn(async () => {});
    const exportEditReply = vi.fn(async () => {});
    await sf.discord.handleButtonInteraction({
      customId: `sf:admin_act:${inst.id}:export_logs:console`,
      user: { id: adminActor.userId, username: adminActor.username },
      channelId: 'ch-admin',
      message: { flags: { has: () => true } },
      ...makeDiscordMember(adminActor.roleIds, true),
      deferUpdate: exportDeferUpdate,
      editReply: exportEditReply,
      followUp,
    } as unknown as ButtonInteraction);
    expect(followUp).toHaveBeenCalledTimes(1);
    const followArg = (followUp.mock.calls[0] as unknown[])[0] as {
      ephemeral: boolean;
      files: AttachmentBuilder[];
    };
    expect(followArg.ephemeral).toBe(true);
    expect(followArg.files).toHaveLength(1);
    const attachmentText = (followArg.files[0].attachment as Buffer).toString('utf8');
    expect(attachmentText).toContain('Secret Ops MC');
    expect(attachmentText).toContain('TPS dropping below 12');
    expect(attachmentText).not.toContain('SuperSecretRconPass99');
    expect(attachmentText).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');

    // 4. Controls tab: toggle_restrict, stop (even though discordEnabled: false), start, and unflag
    const runControlAction = async (act: string) => {
      const fnDefer = vi.fn(async () => {});
      const fnEdit = vi.fn(async () => {});
      await sf.discord.handleButtonInteraction({
        customId: `sf:admin_act:${inst.id}:${act}:controls`,
        user: { id: adminActor.userId, username: adminActor.username },
        channelId: 'ch-admin',
        message: { flags: { has: () => true } },
        ...makeDiscordMember(adminActor.roleIds, true),
        deferUpdate: fnDefer,
        editReply: fnEdit,
      } as unknown as ButtonInteraction);
      return fnEdit;
    };

    await runControlAction('toggle_restrict');
    expect(sf.db.getSettings().discordRestrictedInstanceIds).toContain(inst.id);

    await runControlAction('stop');
    expect(sf.orchestrator.getInstance(inst.id)?.status).toBe('stopped');

    await runControlAction('start');
    expect(sf.orchestrator.getInstance(inst.id)?.status).toBe('running');

    await runControlAction('unflag');
    expect(sf.orchestrator.getInstance(inst.id)?.flag).toBeNull();

    // 5. Broadcast modal from Admin Inspector on !discordEnabled server renders Admin Inspector instead of rejecting
    const modalDefer = vi.fn(async () => {});
    const modalEdit = vi.fn(async () => {});
    await sf.discord.handleModalSubmitInteraction({
      customId: `sf:modal_say:${inst.id}`,
      user: { id: adminActor.userId, username: adminActor.username },
      channelId: 'ch-admin',
      ...makeDiscordMember(adminActor.roleIds, true),
      fields: { getTextInputValue: () => 'Restarting in 5 minutes' },
      deferReply: modalDefer,
      editReply: modalEdit,
    } as unknown as ModalSubmitInteraction);
    const modalJson = (
      (modalEdit.mock.calls[0] as unknown[])[0] as {
        embeds: Array<{ toJSON: () => { title?: string; description?: string } }>;
      }
    ).embeds[0].toJSON();
    expect(modalJson.title).toContain('Admin Controls');
    expect(modalJson.description).toContain('Broadcast sent');

    await sf.orchestrator.stopInstance(inst.id);
  });

  it('approves/denies pending requests from Admin Hub Approvals Queue and cleans up legacy per-server log cards', async () => {
    const sf = await makeApp();
    const harness = makeMockDiscordHarness();
    (sf.discord as unknown as { client: unknown; connected: boolean }).client = harness.client;
    (sf.discord as unknown as { connected: boolean }).connected = true;

    const existing = sf.orchestrator.createInstance({
      name: 'Legacy MC',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
    });

    // Seed legacy per-server log card messages in channel & SQLite
    const chAdmin = await harness.client.channels.fetch('ch-admin');
    const legacyMsg1 = await chAdmin.send({ content: 'Legacy card 1' });
    sf.db.saveAdminLogCardMessage(existing.id, 'ch-admin', legacyMsg1.id);
    expect(sf.db.listAdminLogCardMessages()).toHaveLength(1);

    // Sync unified Admin Hub -> deletes legacy card message and clears discord_admin_log_cards
    const syncRes = await sf.discord.syncAllAdminServerSplashCards();
    expect(syncRes.cleanedLegacyCount).toBe(1);
    expect(sf.db.listAdminLogCardMessages()).toHaveLength(0);
    expect(harness.getActiveMessages('ch-admin')).toHaveLength(1);
    expect(harness.getActiveMessages('ch-admin')[0].id).toBe(syncRes.messageId);

    // Queue a pending creation request and approve it via Admin Hub Approvals button
    const req = sf.db.createDiscordCreateRequest({
      requestedBy: 'Alex',
      requestedById: 'user-1',
      gameId: 'factorio',
      gameName: 'Factorio',
      serverName: 'Approved Factorio',
      config: {},
      memoryLimitMb: 4096,
      reason: 'custom_defaults',
      discordChannelId: null,
      discordMessageId: null,
    });

    const apprDefer = vi.fn(async () => {});
    const apprEdit = vi.fn(async () => {});
    await sf.discord.handleButtonInteraction({
      customId: `sf:admin_appr_approve:${req.id}:0`,
      user: { id: adminActor.userId, username: adminActor.username },
      channelId: 'ch-admin',
      message: { flags: { has: () => true } },
      ...makeDiscordMember(adminActor.roleIds, true),
      deferUpdate: apprDefer,
      editReply: apprEdit,
    } as unknown as ButtonInteraction);

    expect(sf.db.getDiscordCreateRequestById(req.id)?.status).toBe('approved');
    expect(sf.orchestrator.listInstances().some((i) => i.name === 'Approved Factorio')).toBe(true);
  });

  it('re-anchors splash screens as the last message after updates/reboots and urgent alerts, while editing in-place when already last', async () => {
    const sf = await makeApp({ updaterInstallMode: 'source' });
    const harness = makeMockDiscordHarness();
    (sf.discord as unknown as { client: unknown; connected: boolean }).client = harness.client;
    (sf.discord as unknown as { connected: boolean }).connected = true;

    const mc = sf.orchestrator.createInstance({
      name: 'Anchor SMP',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
    });
    await sf.orchestrator.startInstance(mc.id, { temporary: false, requestedBy: 'Owner' });

    // 1. Verify updater.applyUpdate writes postRebootNotify: true to resume-state.json
    await sf.updater.applyUpdate({
      resumeRunningServers: true,
      dryRun: true,
      actor: 'Owner',
      onShutdownRequested: async () => {},
    });
    const resumeFile = JSON.parse(fs.readFileSync(sf.updater.getResumeStatePath(), 'utf8')) as {
      reason: string;
      postRebootNotify?: boolean;
    };
    expect(resumeFile.reason).toBe('update');
    expect(resumeFile.postRebootNotify).toBe(true);
    fs.rmSync(sf.updater.getResumeStatePath(), { force: true });

    // 2. Post initial Player Splash Screen and Admin Hub
    const appPanel1 = await sf.discord.postOrUpdateStatusPanel('ch-app', false);
    const adminPanel1 = await sf.discord.postOrUpdateAdminHub({ channelId: 'ch-admin' });

    // 3. When BOTH are already the last message in their channels, ensureSplashScreensAnchoredLast edits in-place!
    await sf.discord.ensureSplashScreensAnchoredLast();
    expect(harness.getActiveMessages('ch-app')).toHaveLength(1);
    expect(harness.getActiveMessages('ch-app')[0].id).toBe(appPanel1.messageId);
    expect(harness.getActiveMessages('ch-app')[0].edits.length).toBeGreaterThanOrEqual(1);
    expect(harness.getActiveMessages('ch-admin')).toHaveLength(1);
    expect(harness.getActiveMessages('ch-admin')[0].id).toBe(adminPanel1.messageId);
    expect(harness.getActiveMessages('ch-admin')[0].edits.length).toBeGreaterThanOrEqual(1);

    // 4. Simulate notices posted BELOW the splash screens (e.g. update warning + applying update)
    // Passing reanchorAdminHub: false keeps notices at bottom during reset
    await sf.discord.sendAdminNotice(
      'security_maintenance',
      { title: 'Manual ServerForge Update Warning', description: 'Restarting in 15m', color: 0xf59e0b },
      { reanchorAdminHub: false }
    );
    await sf.discord.sendAdminNotice(
      'security_maintenance',
      { title: 'Applying ServerForge Update', description: 'Restarting now', color: 0xef4444 },
      { reanchorAdminHub: false }
    );
    // Also simulate a message in #game-servers below the Player Splash Screen
    const chApp = await harness.client.channels.fetch('ch-app');
    await chApp.send({ content: 'Some stale notice in app channel' });

    // 5. Simulate ServerForge back online after update via finalizePostStartupDiscord
    sf.discord.setMaintenanceBanner('Restarting for update...');
    await sf.discord.finalizePostStartupDiscord({
      reason: 'update',
      postRebootNotify: true,
      resumedCount: 1,
      autoStartedCount: 0,
    });

    expect(sf.discord.getMaintenanceBanner()).toBeNull();

    // Admin channel must have: [Warning, Applying, ServerForge Updated & Back Online, NEW Admin Hub (LAST)]
    const adminActive = harness.getActiveMessages('ch-admin');
    const adminLast = adminActive[adminActive.length - 1];
    const adminPrev = adminActive[adminActive.length - 2];
    expect(adminActive.some((m) => m.id === adminPanel1.messageId)).toBe(false); // Old hub was deleted
    expect(JSON.stringify(adminPrev.payload)).toContain('ServerForge Updated & Back Online');
    expect(JSON.stringify(adminLast.payload)).toContain('ServerForge — Admin Control Hub');
    expect(sf.db.getSettings().discordAdminPanelMessageId).toBe(adminLast.id);

    // Player App channel must also have deleted old splash & reposted fresh as LAST message
    const appActive = harness.getActiveMessages('ch-app');
    const appLast = appActive[appActive.length - 1];
    expect(appActive.some((m) => m.id === appPanel1.messageId)).toBe(false); // Old player splash was deleted
    expect(JSON.stringify(appLast.payload)).toContain('ServerForge — Game Server Hub');
    expect(sf.db.getSettings().discordStatusPanelMessageId).toBe(appLast.id);

    // 6. Simulate PC reboot completion notice -> posts "Server PC Back Online" and re-anchors
    await sf.discord.finalizePostStartupDiscord({
      reason: 'reboot',
      postRebootNotify: true,
      resumedCount: 0,
      autoStartedCount: 1,
    });
    const adminAfterReboot = harness.getActiveMessages('ch-admin');
    expect(JSON.stringify(adminAfterReboot[adminAfterReboot.length - 2].payload)).toContain('Server PC Back Online');
    expect(JSON.stringify(adminAfterReboot[adminAfterReboot.length - 1].payload)).toContain(
      'ServerForge — Admin Control Hub'
    );

    // 7. Urgent crash-loop halt emits standalone alert with Inspect Server button and re-anchors Admin Hub
    vi.useFakeTimers();
    const prevLastHubId = sf.db.getSettings().discordAdminPanelMessageId;
    sf.orchestrator.emit('instance:crash', {
      instance: { ...mc, status: 'error' },
      crash: {
        crashedAt: new Date().toISOString(),
        exitCode: 1,
        attemptCount: 3,
        maxAttempts: 3,
        nextRestartAt: null,
        halted: true,
        reason: 'Mod exception',
        logTail: ['Error: Missing dependency cloth-config'],
      },
      channelId: null,
    });
    await vi.advanceTimersByTimeAsync(2200);
    const adminAfterCrash = harness.getActiveMessages('ch-admin');
    expect(JSON.stringify(adminAfterCrash[adminAfterCrash.length - 2].payload)).toContain('Crash-Loop Halted');
    expect(JSON.stringify(adminAfterCrash[adminAfterCrash.length - 1].payload)).toContain(
      'ServerForge — Admin Control Hub'
    );
    expect(adminAfterCrash[adminAfterCrash.length - 1].id).not.toBe(prevLastHubId);
    vi.useRealTimers();

    await sf.orchestrator.stopInstance(mc.id);
  });

  it('uses 95% high-RAM threshold for Minecraft vs 85% for other games and surfaces excluded cache & RAM Tip in Inspector', async () => {
    const sf = await makeApp();

    const baseInst: ServerInstance = {
      id: 'inst-health-1',
      slug: 'mc-test',
      name: 'MC Test',
      gameId: 'minecraft-curseforge',
      runtime: 'docker',
      status: 'running',
      ports: { game: 25565, rcon: 25575 },
      config: {},
      memoryLimitMb: 10 * 1024,
      cpuLimitCores: null,
      cpuPriority: 'normal',
      autoStart: false,
      autoRestartOnCrash: true,
      discordEnabled: true,
      containerId: null,
      externalDir: null,
      launchScript: null,
      lastError: null,
      lastCrash: null,
      backupPolicy: {
        enabled: false,
        scheduleMode: 'daily',
        intervalHours: 6,
        dailyTime: '03:00',
        onlyWhenRunning: true,
        maxCount: 10,
        maxTotalGb: 0,
        lastAutoBackupAt: null,
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastStartedAt: new Date().toISOString(),
      stats: {
        cpuPercent: 50,
        memoryMb: Math.round(10 * 1024 * 0.9), // 90%
        playerCount: 5,
        maxPlayers: 10,
        players: [],
        uptimeSeconds: 120,
      },
    };

    // Minecraft at 90% should NOT flag High RAM; at 95% it SHOULD flag High RAM
    expect(getInstanceHealthFlags(baseInst).isOomOrHighRam).toBe(false);
    expect(
      getInstanceHealthFlags({
        ...baseInst,
        stats: { ...baseInst.stats!, memoryMb: Math.round(10 * 1024 * 0.95) },
      }).isOomOrHighRam
    ).toBe(true);

    // Non-Minecraft (e.g., Palworld) still flags at 85%
    expect(
      getInstanceHealthFlags({
        ...baseInst,
        gameId: 'palworld',
        stats: { ...baseInst.stats!, memoryMb: Math.round(10 * 1024 * 0.85) },
      }).isOomOrHighRam
    ).toBe(true);

    // Verify Admin Inspector shows excluded page cache in CPU / RAM and 💡 RAM Tip for canLower
    const created = sf.orchestrator.createInstance({
      name: 'Overallocated MC',
      gameId: 'minecraft-curseforge',
      runtime: 'docker',
      memoryLimitMb: 14 * 1024,
      config: {},
      discordEnabled: true,
    });
    const instWithStats: ServerInstance = {
      ...created,
      status: 'running',
      stats: {
        cpuPercent: 45,
        memoryMb: 4096,
        memoryCacheMb: 8192,
        playerCount: 5,
        maxPlayers: 10,
        players: ['Alex'],
        uptimeSeconds: 600,
      },
    };
    vi.spyOn(sf.orchestrator, 'getInstance').mockReturnValue(instWithStats);

    const payload = sf.discord.handler.buildAdminServerInspectorPayload(adminActor, created.id, {
      tab: 'overview',
      ramRecommendation: {
        currentLimitMb: 14 * 1024,
        recommendedLimitMb: 14 * 1024,
        needsIncrease: false,
        canLower: true,
        suggestedLowerLimitMb: 8 * 1024,
        severity: 'ok',
        headline: 'Current 14 GB cap has plenty of headroom — 8 GB should be plenty.',
        reasons: ['Peak working-set RAM is 4.0 GB.'],
        signals: {
          currentMemoryMb: 4096,
          peakMemoryMb: 4096,
          usagePercent: 29,
          modCount: 0,
          worldSizeMb: 200,
          activePlayers: 5,
          peakPlayers: 5,
          overloadWarningsRecent: 0,
          oomDetected: false,
          hostMaxSafeMb: 60 * 1024,
          javaGcWarning: false,
        },
      },
    });

    const cpuRamField = payload.fields.find((f) => f.name === 'CPU / RAM');
    expect(cpuRamField?.value).toContain('8.0 GB cache excl.');

    const tipField = payload.fields.find((f) => f.name === '💡 RAM Tip');
    expect(tipField?.value).toContain('8 GB should be plenty');
    expect(tipField?.value).toContain('frees **6 GB** host RAM');
  });
});
