import fs from 'node:fs';
import path from 'node:path';
import {
  FactorioCreateMapInputSchema,
  FactorioModInstallInputSchema,
  FactorioModToggleInputSchema,
  FactorioReadinessInputSchema,
  FactorioServerSettingsUpdateSchema,
  SECRET_MASK_SENTINEL,
} from '@serverforge/shared';
import type { FastifyInstance } from 'fastify';
import {
  enableWindowsWslRuntime,
  normalizeFactorioSourceInput,
  probeFactorioReadiness,
} from '../../../runtimes/factorio-helper.js';
import { isPathInsideDir } from '../../../security/host-security.js';
import type { ApiContext } from '../../context.js';
import { formatZodIssues } from '../../middleware/error-handler.js';

export function registerFactorioRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // Resets automatically when Windows restarts and ServerForge boots fresh
  let wslRebootPending = false;

  app.post('/api/games/factorio/readiness', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const parsed = FactorioReadinessInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: formatZodIssues('Invalid readiness check input', parsed.error.issues),
        issues: parsed.error.issues,
      });
    }

    let serverDir = '';
    let effectiveSource = parsed.data.sourceOverride ?? '';
    let effectiveUsername = parsed.data.username ?? '';
    let effectiveToken = parsed.data.token ?? '';
    let effectiveEdition: 'alpha' | 'expansion' = parsed.data.edition ?? 'alpha';

    if (parsed.data.instanceId) {
      const inst = ctx.orchestrator.getInstance(parsed.data.instanceId);
      if (!inst) {
        return reply.status(404).send({ error: 'Instance not found' });
      }
      serverDir = inst.externalDir
        ? path.resolve(inst.externalDir)
        : path.join(ctx.orchestrator.getInstanceDir(inst.id), 'server');
      if (parsed.data.sourceOverride === undefined) {
        effectiveSource = String(inst.config.FACTORIO_SOURCE ?? '');
      }
      if (parsed.data.username === undefined) {
        effectiveUsername = String(inst.config.FACTORIO_USERNAME ?? '');
      }
      if (parsed.data.token === undefined || parsed.data.token === SECRET_MASK_SENTINEL) {
        effectiveToken = String(inst.config.FACTORIO_TOKEN ?? '');
      }
      if (parsed.data.edition === undefined) {
        effectiveEdition = inst.config.FACTORIO_EDITION === 'expansion' ? 'expansion' : 'alpha';
      }
    }

    const settings = ctx.db.getSettings(ctx.config.publicHost);
    const normalizedSource = normalizeFactorioSourceInput(effectiveSource);
    const lockdownBlockedSource =
      Boolean(settings.lockHostFsBrowsing) &&
      Boolean(normalizedSource) &&
      !/^https?:\/\//i.test(normalizedSource) &&
      !isPathInsideDir(ctx.config.dataDir, normalizedSource);

    const runtimes = await ctx.runtimeManager.getAvailability();
    const rawResult = await probeFactorioReadiness({
      serverDir,
      sourceOverride: lockdownBlockedSource ? '' : normalizedSource,
      username: effectiveUsername,
      token: effectiveToken,
      edition: effectiveEdition,
      platform: ctx.platformOverride,
      dockerAvailable: runtimes.docker,
      ...ctx.factorioProbeOptions,
    });

    if (rawResult.wslAvailable) {
      wslRebootPending = false;
    }

    const result = {
      ...rawResult,
      canAutoEnableSilently: ctx.isElevatedAdmin,
      ...(wslRebootPending && !rawResult.wslAvailable && rawResult.wslState === 'needs_enable'
        ? {
            wslState: 'needs_reboot' as const,
            summary:
              'Windows Linux runtime (WSL2) is enabled and waiting for a one-time PC restart — restart the server PC and Factorio will auto-download and boot.',
          }
        : {}),
    };

    if (lockdownBlockedSource) {
      return {
        ...result,
        sourceValidation: {
          valid: false,
          message:
            'Host filesystem lockdown is enabled. Disable Lock Host Filesystem Browsing in Settings -> Security & Audit to validate arbitrary local paths.',
        },
      };
    }

    return result;
  });

  app.post('/api/games/factorio/install-runtime', { preHandler: ctx.requireAuth }, async (req) => {
    const result = await enableWindowsWslRuntime({
      platform: ctx.platformOverride,
      isAdmin: ctx.isElevatedAdmin,
      tmpDir: path.join(ctx.config.dataDir, 'tmp'),
      execWsl: ctx.factorioProbeOptions?.execWsl,
    });
    if (result.ok && result.needsReboot) {
      wslRebootPending = true;
    } else if (result.ok && !result.needsReboot) {
      wslRebootPending = false;
    }
    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'factorio:install_runtime',
      details: `ok=${result.ok}, needsReboot=${result.needsReboot}, method=${result.method}, wslState=${result.wslState}`,
    });
    return result;
  });

  // --- Factorio Deep Integration Routes (v1.6.0: #121, #122, #123) ---

  app.get('/api/instances/:id/factorio/settings', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio server settings are only available for Factorio instances.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return ctx.factorioSettings.read(serverDir, inst);
  });

  app.put('/api/instances/:id/factorio/settings', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio server settings are only available for Factorio instances.' });
    }
    const parsed = FactorioServerSettingsUpdateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid Factorio server settings.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const { response, configPatch } = ctx.factorioSettings.write(serverDir, inst, parsed.data);
      ctx.db.updateInstance(inst.id, {
        config: {
          ...inst.config,
          ...configPatch,
        },
      });
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_settings',
        instanceId: inst.id,
        details: `Updated Factorio server-settings.json${parsed.data.restartAfterSave ? ' (with restart)' : ''}`,
      });
      if (parsed.data.restartAfterSave && inst.status === 'running') {
        await ctx.orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
        const refreshed = ctx.orchestrator.getInstance(inst.id) ?? inst;
        return { ...ctx.factorioSettings.read(serverDir, refreshed), restarted: true };
      }
      return { ...response, restarted: false };
    } catch (err) {
      return reply
        .status(400)
        .send({ error: err instanceof Error ? err.message : 'Failed to save server-settings.json' });
    }
  });

  app.get('/api/instances/:id/factorio/saves', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio save manager is only available for Factorio instances.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return ctx.factorioSaves.listSaves(serverDir, inst);
  });

  app.post('/api/instances/:id/factorio/saves/upload', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio save manager is only available for Factorio instances.' });
    }
    const q = (req.query ?? {}) as { filename?: string; setAsActive?: string };
    const filename = String(q.filename ?? '').trim();
    if (!filename) {
      return reply.status(400).send({ error: 'Query parameter "filename" is required.' });
    }
    const buffer = Buffer.isBuffer(req.body) ? req.body : null;
    if (!buffer) {
      return reply.status(400).send({ error: 'Binary upload body (application/octet-stream) is required.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const uploaded = ctx.factorioSaves.uploadSave(serverDir, filename, buffer);
      let activeInst = inst;
      if (q.setAsActive === 'true') {
        activeInst =
          ctx.db.updateInstance(inst.id, {
            config: { ...inst.config, ACTIVE_SAVE: uploaded.filename },
          }) ?? inst;
      }
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_save_upload',
        instanceId: inst.id,
        details: `Uploaded Factorio save ${uploaded.filename} (${uploaded.sizeBytes} bytes)`,
      });
      return { uploaded, saves: ctx.factorioSaves.listSaves(serverDir, activeInst) };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to upload save' });
    }
  });

  app.get(
    '/api/instances/:id/factorio/saves/:filename/download',
    { preHandler: ctx.requireAuth },
    async (req, reply) => {
      const { id, filename } = req.params as { id: string; filename: string };
      const inst = ctx.orchestrator.getInstance(id);
      if (!inst) return reply.status(404).send({ error: 'Instance not found' });
      if (inst.gameId !== 'factorio') {
        return reply.status(400).send({ error: 'Factorio save manager is only available for Factorio instances.' });
      }
      try {
        const serverDir = ctx.orchestrator.getServerContentDir(inst);
        const resolved = ctx.factorioSaves.resolveExistingSavePath(serverDir, filename);
        reply.header('Content-Type', 'application/zip');
        reply.header('Content-Disposition', `attachment; filename="${resolved.filename}"`);
        return reply.send(fs.createReadStream(resolved.fullPath));
      } catch (err) {
        return reply.status(404).send({ error: err instanceof Error ? err.message : 'Save not found' });
      }
    }
  );

  app.post(
    '/api/instances/:id/factorio/saves/:filename/select',
    { preHandler: ctx.requireAuth },
    async (req, reply) => {
      const { id, filename } = req.params as { id: string; filename: string };
      const inst = ctx.orchestrator.getInstance(id);
      if (!inst) return reply.status(404).send({ error: 'Instance not found' });
      if (inst.gameId !== 'factorio') {
        return reply.status(400).send({ error: 'Factorio save manager is only available for Factorio instances.' });
      }
      try {
        const serverDir = ctx.orchestrator.getServerContentDir(inst);
        const resolved = ctx.factorioSaves.resolveExistingSavePath(serverDir, filename);
        const updated =
          ctx.db.updateInstance(inst.id, {
            config: { ...inst.config, ACTIVE_SAVE: resolved.filename },
          }) ?? inst;
        ctx.db.addAuditLog({
          actor: req.authUser?.username || 'admin',
          source: 'web',
          action: 'instance.factorio_save_select',
          instanceId: inst.id,
          details: `Selected active Factorio save ${resolved.filename}`,
        });
        return ctx.factorioSaves.listSaves(serverDir, updated);
      } catch (err) {
        return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to select save' });
      }
    }
  );

  app.delete('/api/instances/:id/factorio/saves/:filename', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id, filename } = req.params as { id: string; filename: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio save manager is only available for Factorio instances.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      ctx.factorioSaves.deleteSave(serverDir, filename, inst);
      let nextInst = inst;
      if (String(inst.config.ACTIVE_SAVE ?? '') === filename) {
        const nextConfig = { ...inst.config };
        delete nextConfig.ACTIVE_SAVE;
        nextInst = ctx.db.updateInstance(inst.id, { config: nextConfig }) ?? inst;
      }
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_save_delete',
        instanceId: inst.id,
        details: `Deleted Factorio save ${filename}`,
      });
      return ctx.factorioSaves.listSaves(serverDir, nextInst);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to delete save' });
    }
  });

  app.post('/api/instances/:id/factorio/saves/create', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio map generator is only available for Factorio instances.' });
    }
    const parsed = FactorioCreateMapInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid map generator options.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const created = await ctx.factorioSaves.createMap(serverDir, inst, parsed.data, {
        platform: ctx.platformOverride,
        execWsl: ctx.factorioProbeOptions?.execWsl,
        spawnCreateMap: ctx.factorioSpawnCreateMap,
      });
      let updatedInst = inst;
      if (parsed.data.setAsActive !== false) {
        updatedInst =
          ctx.db.updateInstance(inst.id, {
            config: { ...inst.config, ACTIVE_SAVE: created.filename },
          }) ?? inst;
      }
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_map_create',
        instanceId: inst.id,
        details: `Generated Factorio map ${created.filename} (preset=${created.preset}${created.seed !== null ? `, seed=${created.seed}` : ''})`,
      });
      return {
        created,
        saves: ctx.factorioSaves.listSaves(serverDir, updatedInst),
      };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to generate map' });
    }
  });

  app.get('/api/instances/:id/factorio/mods', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio mod manager is only available for Factorio instances.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return ctx.factorioMods.listMods(serverDir, inst);
  });

  app.put('/api/instances/:id/factorio/mods/toggle', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio mod manager is only available for Factorio instances.' });
    }
    const parsed = FactorioModToggleInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid mod toggle payload.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const result = ctx.factorioMods.toggleMod(serverDir, inst, parsed.data.name, parsed.data.enabled);
      if (['space-age', 'elevated-rails', 'quality'].includes(parsed.data.name.trim())) {
        ctx.db.updateInstance(inst.id, {
          config: { ...inst.config, FACTORIO_MODS_CUSTOM: true },
        });
      }
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_mod_toggle',
        instanceId: inst.id,
        details: `${parsed.data.enabled ? 'Enabled' : 'Disabled'} Factorio mod "${parsed.data.name}"`,
      });
      return result;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to toggle mod' });
    }
  });

  app.delete('/api/instances/:id/factorio/mods/:filename', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id, filename } = req.params as { id: string; filename: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio mod manager is only available for Factorio instances.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const result = ctx.factorioMods.deleteMod(serverDir, inst, filename);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_mod_delete',
        instanceId: inst.id,
        details: `Deleted Factorio mod archive ${filename}`,
      });
      return result;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to remove mod' });
    }
  });

  app.get('/api/factorio/mods/search', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const q = (req.query ?? {}) as { q?: string; page?: string };
    try {
      return await ctx.factorioMods.searchPortal(String(q.q ?? ''), Number(q.page ?? 1));
    } catch (err) {
      return reply
        .status(502)
        .send({ error: err instanceof Error ? err.message : 'Factorio Mod Portal search failed' });
    }
  });

  app.post('/api/instances/:id/factorio/mods/install', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio mod manager is only available for Factorio instances.' });
    }
    const parsed = FactorioModInstallInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid mod install payload.' });
    }

    const effectiveUsername =
      (parsed.data.username && parsed.data.username.trim()) || String(inst.config.FACTORIO_USERNAME ?? '').trim();
    const rawToken = parsed.data.token?.trim() ?? '';
    const effectiveToken =
      rawToken && rawToken !== SECRET_MASK_SENTINEL ? rawToken : String(inst.config.FACTORIO_TOKEN ?? '').trim();

    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      let activeInst = inst;
      if (
        parsed.data.saveCredentials !== false &&
        parsed.data.username?.trim() &&
        rawToken &&
        rawToken !== SECRET_MASK_SENTINEL
      ) {
        activeInst =
          ctx.db.updateInstance(inst.id, {
            config: {
              ...inst.config,
              FACTORIO_USERNAME: effectiveUsername,
              FACTORIO_TOKEN: effectiveToken,
            },
          }) ?? inst;
      }

      const result = await ctx.factorioMods.installFromPortal(serverDir, activeInst, {
        modName: parsed.data.modName,
        version: parsed.data.version,
        username: effectiveUsername,
        token: effectiveToken,
      });

      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_mod_install',
        instanceId: inst.id,
        details: `Installed Factorio mod ${result.installed.name}${result.installed.version ? ` v${result.installed.version}` : ''}`,
      });
      return result;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to install mod' });
    }
  });
}
