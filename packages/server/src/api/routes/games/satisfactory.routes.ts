import {
  SatisfactoryBranchSwitchInputSchema,
  SatisfactoryCreateSaveInputSchema,
  SatisfactoryLoadSaveInputSchema,
  SatisfactoryPairInputSchema,
  SatisfactorySettingsUpdateInputSchema,
  type SatisfactoryApiStatusResponse,
} from '@serverforge/shared';
import type { FastifyInstance } from 'fastify';
import { resolveSatisfactoryBranch } from '../../../runtimes/steamcmd-helper.js';
import { SatisfactoryApiClient, SatisfactoryCertMismatchError } from '../../../services/satisfactory-api-client.js';
import { maskSecretPreview } from '../../../services/secret-vault.js';
import type { ApiContext } from '../../context.js';

export function registerSatisfactoryRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- Satisfactory Deep Integration Routes (v1.8.2: #114, #115, #116, #117) ---

  app.get('/api/instances/:id/satisfactory/status', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply
        .status(400)
        .send({ error: 'Satisfactory API controls are only available for Satisfactory instances.' });
    }

    const token = String(inst.config.SATISFACTORY_API_TOKEN ?? '').trim();
    const certFingerprint = String(inst.config.SATISFACTORY_CERT_FINGERPRINT ?? '').trim() || null;
    const branch = resolveSatisfactoryBranch(inst);
    const apiPort = inst.ports.game ?? 7777;
    const serverRunning = inst.status === 'running';

    const base: SatisfactoryApiStatusResponse = {
      paired: Boolean(token),
      tokenPreview: token ? maskSecretPreview(token) : '',
      certFingerprint,
      branch,
      apiPort,
      serverRunning,
      reachable: false,
      certMismatch: null,
      liveState: null,
      error: null,
    };

    if (!token || !serverRunning) {
      return base;
    }

    const client = new SatisfactoryApiClient({
      host: '127.0.0.1',
      port: apiPort,
      token,
      expectedCertFingerprint: certFingerprint,
      timeoutMs: 4000,
    });

    try {
      const { state, certFingerprint: observedFp } = await client.queryServerState();
      if (!certFingerprint && observedFp) {
        ctx.db.updateInstance(inst.id, {
          config: { ...inst.config, SATISFACTORY_CERT_FINGERPRINT: observedFp },
        });
      }
      return {
        ...base,
        certFingerprint: certFingerprint ?? observedFp,
        reachable: true,
        liveState: state,
      };
    } catch (err) {
      if (err instanceof SatisfactoryCertMismatchError) {
        return {
          ...base,
          certMismatch: {
            expected: err.expectedFingerprint,
            received: err.receivedFingerprint,
          },
          error: err.message,
        };
      }
      return {
        ...base,
        error: err instanceof Error ? err.message : 'Satisfactory HTTPS API is unreachable.',
      };
    }
  });

  app.post('/api/instances/:id/satisfactory/pair', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply
        .status(400)
        .send({ error: 'Satisfactory API pairing is only available for Satisfactory instances.' });
    }
    const parsed = SatisfactoryPairInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid pairing request.' });
    }

    const apiPort = inst.ports.game ?? 7777;
    const existingFp = String(inst.config.SATISFACTORY_CERT_FINGERPRINT ?? '').trim() || null;
    const trustNewCertificate = parsed.data.trustNewCertificate !== false;

    const client = new SatisfactoryApiClient({
      host: '127.0.0.1',
      port: apiPort,
      expectedCertFingerprint: trustNewCertificate ? null : existingFp,
      timeoutMs: 8000,
    });

    try {
      let authToken = '';
      let pinnedFp: string | null = existingFp;

      if (parsed.data.mode === 'password') {
        const login = await client.passwordLogin(parsed.data.password!.trim(), { trustNewCertificate });
        authToken = login.authenticationToken;
        pinnedFp = login.certFingerprint ?? pinnedFp;
      } else {
        const candidateToken = parsed.data.token!.trim();
        const verified = await client.verifyAuthenticationToken(candidateToken, { trustNewCertificate });
        if (!verified.valid) {
          return reply.status(401).send({ error: 'Satisfactory server rejected the provided API token.' });
        }
        authToken = candidateToken;
        pinnedFp = verified.certFingerprint ?? pinnedFp;
      }

      const nextConfig: Record<string, string | number | boolean> = {
        ...inst.config,
        SATISFACTORY_API_TOKEN: authToken,
        SATISFACTORY_CERT_FINGERPRINT: pinnedFp ?? '',
      };
      const updated = ctx.db.updateInstance(inst.id, { config: nextConfig }) ?? inst;
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.satisfactory_pair',
        instanceId: inst.id,
        details: `Paired Satisfactory HTTPS API via ${parsed.data.mode}${pinnedFp ? ` (TLS SHA-256 ${pinnedFp.slice(0, 17)}...)` : ''}`,
      });

      const pairedClient = new SatisfactoryApiClient({
        host: '127.0.0.1',
        port: apiPort,
        token: authToken,
        expectedCertFingerprint: pinnedFp,
        timeoutMs: 5000,
      });
      const stateRes = await pairedClient.queryServerState().catch(() => null);

      const response: SatisfactoryApiStatusResponse = {
        paired: true,
        tokenPreview: maskSecretPreview(authToken),
        certFingerprint: pinnedFp,
        branch: resolveSatisfactoryBranch(updated),
        apiPort,
        serverRunning: updated.status === 'running',
        reachable: Boolean(stateRes),
        certMismatch: null,
        liveState: stateRes?.state ?? null,
        error: null,
      };
      return response;
    } catch (err) {
      if (err instanceof SatisfactoryCertMismatchError) {
        return reply.status(409).send({
          error: err.message,
          certMismatch: {
            expected: err.expectedFingerprint,
            received: err.receivedFingerprint,
          },
        });
      }
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Satisfactory API pairing failed.' });
    }
  });

  app.delete('/api/instances/:id/satisfactory/pair', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply
        .status(400)
        .send({ error: 'Satisfactory API pairing is only available for Satisfactory instances.' });
    }
    const nextConfig = { ...inst.config };
    delete nextConfig.SATISFACTORY_API_TOKEN;
    delete nextConfig.SATISFACTORY_CERT_FINGERPRINT;
    ctx.db.updateInstance(inst.id, { config: nextConfig });
    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.satisfactory_unpair',
      instanceId: inst.id,
      details: 'Cleared Satisfactory HTTPS API token & pinned certificate fingerprint',
    });
    return { ok: true };
  });

  app.get('/api/instances/:id/satisfactory/settings', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Satisfactory settings are only available for Satisfactory instances.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return ctx.satisfactorySettings.read(serverDir, inst);
  });

  app.put('/api/instances/:id/satisfactory/settings', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Satisfactory settings are only available for Satisfactory instances.' });
    }
    const parsed = SatisfactorySettingsUpdateInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid Satisfactory settings.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const { response, configPatch } = await ctx.satisfactorySettings.write(serverDir, inst, parsed.data);
      ctx.db.updateInstance(inst.id, {
        config: {
          ...inst.config,
          ...configPatch,
        },
      });
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.satisfactory_settings',
        instanceId: inst.id,
        details: `Updated Satisfactory Server Settings & AGS (${response.source})`,
      });
      if (parsed.data.restartAfterSave && inst.status === 'running') {
        await ctx.orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
        const refreshed = ctx.orchestrator.getInstance(inst.id) ?? inst;
        return { ...(await ctx.satisfactorySettings.read(serverDir, refreshed)), restarted: true };
      }
      return { ...response, restarted: false };
    } catch (err) {
      return reply
        .status(400)
        .send({ error: err instanceof Error ? err.message : 'Failed to save Satisfactory settings.' });
    }
  });

  app.get('/api/instances/:id/satisfactory/saves', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply
        .status(400)
        .send({ error: 'Satisfactory save manager is only available for Satisfactory instances.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return ctx.satisfactorySaves.listSaves(serverDir, inst);
  });

  app.post('/api/instances/:id/satisfactory/saves/upload', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply
        .status(400)
        .send({ error: 'Satisfactory save manager is only available for Satisfactory instances.' });
    }
    const q = (req.query ?? {}) as { filename?: string; loadImmediately?: string; enableAgs?: string };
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
      const result = await ctx.satisfactorySaves.uploadSave(serverDir, inst, filename, buffer, {
        loadImmediately: q.loadImmediately === 'true',
        enableAdvancedGameSettings: q.enableAgs === 'true',
      });
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.satisfactory_save_upload',
        instanceId: inst.id,
        details: `Uploaded Satisfactory save ${result.uploaded.filename} (${result.uploaded.sizeBytes} bytes)${result.backupFile ? ` [backed up previous to ${result.backupFile}]` : ''}`,
      });
      const saves = await ctx.satisfactorySaves.listSaves(serverDir, inst);
      return { ...result, saves };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to upload .sav file.' });
    }
  });

  app.get(
    '/api/instances/:id/satisfactory/saves/:name/download',
    { preHandler: ctx.requireAuth },
    async (req, reply) => {
      const { id, name } = req.params as { id: string; name: string };
      const inst = ctx.orchestrator.getInstance(id);
      if (!inst) return reply.status(404).send({ error: 'Instance not found' });
      if (inst.gameId !== 'satisfactory') {
        return reply
          .status(400)
          .send({ error: 'Satisfactory save manager is only available for Satisfactory instances.' });
      }
      try {
        const serverDir = ctx.orchestrator.getServerContentDir(inst);
        const { filename, buffer } = await ctx.satisfactorySaves.downloadSave(serverDir, inst, name);
        reply.header('Content-Type', 'application/octet-stream');
        reply.header('Content-Disposition', `attachment; filename="${filename}"`);
        return reply.send(buffer);
      } catch (err) {
        return reply.status(404).send({ error: err instanceof Error ? err.message : 'Save not found' });
      }
    }
  );

  app.post('/api/instances/:id/satisfactory/saves/create', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply
        .status(400)
        .send({ error: 'Satisfactory save manager is only available for Satisfactory instances.' });
    }
    const parsed = SatisfactoryCreateSaveInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid save name.' });
    }
    try {
      const created = await ctx.satisfactorySaves.createNamedSave(inst, parsed.data.saveName);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.satisfactory_save_create',
        instanceId: inst.id,
        details: `Triggered Satisfactory named save "${created.saveName}"`,
      });
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const saves = await ctx.satisfactorySaves.listSaves(serverDir, inst);
      return { created, saves };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to create named save.' });
    }
  });

  app.post('/api/instances/:id/satisfactory/saves/:name/load', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id, name } = req.params as { id: string; name: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply
        .status(400)
        .send({ error: 'Satisfactory save manager is only available for Satisfactory instances.' });
    }
    const parsed = SatisfactoryLoadSaveInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid load request.' });
    }
    try {
      const loaded = await ctx.satisfactorySaves.loadSave(inst, name, parsed.data.enableAdvancedGameSettings);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.satisfactory_save_load',
        instanceId: inst.id,
        details: `Loaded Satisfactory save "${loaded.saveName}" via HTTPS API`,
      });
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const saves = await ctx.satisfactorySaves.listSaves(serverDir, inst);
      return { loaded, saves };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to load save.' });
    }
  });

  app.post('/api/instances/:id/satisfactory/branch', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Steam branch switching is only available for Satisfactory instances.' });
    }
    const parsed = SatisfactoryBranchSwitchInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid branch selection.' });
    }

    const previousBranch = resolveSatisfactoryBranch(inst);
    const targetBranch = parsed.data.branch;
    const isDowngrade = previousBranch === 'experimental' && targetBranch === 'public';

    if (isDowngrade && !parsed.data.confirmDowngrade) {
      return reply.status(400).send({
        error:
          'Downgrading from Experimental to Stable (public) can cause save incompatibility with newer Experimental saves. Confirm downgrade to proceed (an automatic world backup will be created first).',
      });
    }

    try {
      // Persist target branch BEFORE running SteamCMD update so updateSteamCmdServer passes the right -beta flag
      ctx.db.updateInstance(inst.id, {
        config: {
          ...inst.config,
          STEAM_BRANCH: targetBranch,
          EXPERIMENTAL: targetBranch === 'experimental',
        },
      });

      const updateResult = await ctx.orchestrator.updateInstance(
        inst.id,
        {
          createBackup: true, // Mandatory pre-switch world backup (#117)
          restartIfRunning: parsed.data.restartIfRunning !== false,
        },
        req.authUser?.username || 'admin'
      );

      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.satisfactory_branch_switch',
        instanceId: inst.id,
        details: `Switched Satisfactory Steam branch ${previousBranch} -> ${targetBranch} (backup: ${updateResult.backupCreated ?? 'created'})`,
      });

      return {
        ok: true,
        previousBranch,
        branch: targetBranch,
        backupCreated: updateResult.backupCreated ?? '',
        restarted: updateResult.restarted,
        summary: `Switched Satisfactory to "${targetBranch}" branch (pre-switch backup: ${updateResult.backupCreated ?? 'saved'}).`,
      };
    } catch (err) {
      // Roll back branch metadata on failure
      ctx.db.updateInstance(inst.id, {
        config: {
          ...inst.config,
          STEAM_BRANCH: previousBranch,
          EXPERIMENTAL: previousBranch === 'experimental',
        },
      });
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to switch Steam branch.' });
    }
  });
}
