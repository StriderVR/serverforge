import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { ApiContext } from '../context.js';
import { mapCustomModpackErrorStatus, mapFileErrorStatus } from '../middleware/error-handler.js';
import {
  deleteStagedModpack,
  getStagedModpacksDir,
  sanitizeModpackFilename,
  stageModpackStream,
  streamZipUploadToDisk,
} from '../../services/custom-modpack-service.js';
import { isMinecraftInstance } from '../../services/minecraft-properties-service.js';
import { resolveWorldDatapacksDir } from '../../services/modrinth-service.js';
import { maskSecretPreview } from '../../services/secret-vault.js';

export async function registerModsRoutes(app: FastifyInstance, ctx: ApiContext): Promise<void> {
  // --- Modrinth & Minecraft Mods / Plugins / Datapacks Manager Routes (Issues #14, #128) ---

  app.get('/api/modrinth/search', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const q = req.query as {
      q?: string;
      type?: 'modpack' | 'mod' | 'plugin' | 'datapack';
      loader?: string;
      version?: string;
      limit?: string;
    };
    const projectType = q.type === 'modpack' || q.type === 'plugin' || q.type === 'datapack' ? q.type : 'mod';
    try {
      const results = await ctx.modrinth.searchProjects({
        query: q.q ?? '',
        projectType,
        loader: q.loader,
        gameVersion: q.version,
        limit: q.limit ? Number(q.limit) : 15,
      });
      return { results };
    } catch (err) {
      return reply.status(502).send({ error: err instanceof Error ? err.message : 'Modrinth search failed' });
    }
  });

  app.get('/api/modrinth/projects/:projectId/versions', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const q = req.query as { loader?: string; version?: string };
    try {
      const versions = await ctx.modrinth.getProjectVersions(projectId, {
        loader: q.loader,
        gameVersion: q.version,
      });
      return { versions };
    } catch (err) {
      return reply.status(502).send({ error: err instanceof Error ? err.message : 'Failed to load Modrinth versions' });
    }
  });

  app.get('/api/instances/:id/addons', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return ctx.modrinth.listInstalledAddons(serverDir, inst);
  });

  app.post('/api/instances/:id/addons/install', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const body = (req.body ?? {}) as {
      projectId?: string;
      versionId?: string;
      folder?: 'mods' | 'plugins' | 'datapacks';
      loader?: string;
      gameVersion?: string;
    };
    if (!body.projectId?.trim()) {
      return reply.status(400).send({ error: 'projectId is required.' });
    }
    if (body.folder && body.folder !== 'mods' && body.folder !== 'plugins' && body.folder !== 'datapacks') {
      return reply.status(400).send({ error: 'folder must be "mods", "plugins", or "datapacks".' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const result = await ctx.modrinth.installAddonWithDependencies(serverDir, inst, {
        projectId: body.projectId.trim(),
        versionId: body.versionId?.trim() || undefined,
        folder: body.folder,
        loader: body.loader,
        gameVersion: body.gameVersion,
      });
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.addon_install',
        instanceId: inst.id,
        details: `Installed ${result.installed.map((i) => i.filename).join(', ')}`,
      });
      return { ok: true, ...result };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Addon install failed' });
    }
  });

  app.post('/api/instances/:id/addons/toggle', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const body = (req.body ?? {}) as { filename?: string; folder?: 'mods' | 'plugins' | 'datapacks' };
    if (!body.filename || (body.folder !== 'mods' && body.folder !== 'plugins' && body.folder !== 'datapacks')) {
      return reply.status(400).send({ error: 'filename and folder ("mods" | "plugins" | "datapacks") are required.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const res = ctx.modrinth.toggleAddon(serverDir, body.folder, body.filename);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.addon_toggle',
        instanceId: inst.id,
        details: `${res.enabled ? 'Enabled' : 'Disabled'} ${body.folder}/${res.filename}`,
      });
      return { ok: true, ...res };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Toggle failed' });
    }
  });

  app.delete('/api/instances/:id/addons', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const q = req.query as { filename?: string; folder?: 'mods' | 'plugins' | 'datapacks' };
    if (!q.filename || (q.folder !== 'mods' && q.folder !== 'plugins' && q.folder !== 'datapacks')) {
      return reply.status(400).send({ error: 'filename and folder query params are required.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      ctx.modrinth.removeAddon(serverDir, q.folder, q.filename);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.addon_delete',
        instanceId: inst.id,
        details: `Removed ${q.folder}/${q.filename}`,
      });
      return { ok: true };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Remove failed' });
    }
  });

  app.post('/api/instances/:id/addons/datapacks/upload', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { filename = '' } = req.query as { filename?: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'Datapack upload is only available for Minecraft instances.' });
    }
    const cleanFilename = filename.trim();
    if (!cleanFilename) {
      return reply.status(400).send({ error: 'filename query parameter is required.' });
    }
    const settings = ctx.db.getSettings(ctx.config.publicHost);
    if (settings.blockExecutableUploads && !cleanFilename.toLowerCase().endsWith('.zip')) {
      // Let fileService enforce Host Lockdown executable blocking (403) before extension check if executable
      const rawBody = req.body;
      const buffer = Buffer.isBuffer(rawBody)
        ? rawBody
        : typeof rawBody === 'string'
          ? Buffer.from(rawBody, 'utf8')
          : null;
      if (buffer) {
        try {
          const serverDir = ctx.orchestrator.getServerContentDir(inst);
          const { datapacksRelDir } = resolveWorldDatapacksDir(serverDir);
          ctx.fileService.uploadFile(serverDir, datapacksRelDir, cleanFilename, buffer, { blockExecutables: true });
        } catch (err) {
          return reply
            .status(mapFileErrorStatus(err))
            .send({ error: err instanceof Error ? err.message : 'Upload blocked' });
        }
      }
    }
    if (!cleanFilename.toLowerCase().endsWith('.zip')) {
      return reply.status(400).send({ error: 'Datapacks must be uploaded as .zip archives.' });
    }
    const rawBody = req.body;
    const buffer = Buffer.isBuffer(rawBody)
      ? rawBody
      : typeof rawBody === 'string'
        ? Buffer.from(rawBody, 'utf8')
        : null;
    if (!buffer) {
      return reply.status(400).send({ error: 'Binary upload body (application/octet-stream) is required.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const { datapacksRelDir } = resolveWorldDatapacksDir(serverDir);
      const entry = ctx.fileService.uploadFile(serverDir, datapacksRelDir, cleanFilename, buffer, {
        blockExecutables: settings.blockExecutableUploads,
      });
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.datapack_upload',
        instanceId: inst.id,
        details: `Uploaded datapack ${entry.path} (${entry.sizeBytes} bytes)`,
      });
      return reply.status(201).send(entry);
    } catch (err) {
      return reply
        .status(mapFileErrorStatus(err))
        .send({ error: err instanceof Error ? err.message : 'Datapack upload failed' });
    }
  });

  app.get('/api/instances/:id/addons/updates', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    const updates = await ctx.modrinth.checkAddonUpdates(serverDir, inst);
    return { updates };
  });

  // --- Custom / Private Minecraft Modpack Upload & Apply Routes ---

  app.get('/api/instances/:id/custom-modpack', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'Custom modpack management is only available for Minecraft instances.' });
    }
    const settings = ctx.db.getSettings(ctx.config.publicHost);
    return {
      installed: ctx.orchestrator.getInstanceCustomModpackInfo(inst.id),
      maxModpackUploadMb: settings.maxModpackUploadMb,
    };
  });

  app.delete('/api/uploads/modpack/:uploadId', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { uploadId } = req.params as { uploadId: string };
    try {
      const stagingRoot = getStagedModpacksDir(ctx.config.dataDir);
      const removed = deleteStagedModpack(uploadId, stagingRoot);
      return { ok: true, removed };
    } catch (err) {
      return reply
        .status(mapCustomModpackErrorStatus(err))
        .send({ error: err instanceof Error ? err.message : 'Failed to delete staged upload' });
    }
  });

  // Encapsulated streaming upload plugin so multi-GB modpack ZIPs stream directly to disk
  // without buffering in RAM or raising the 100 MB limit on regular file endpoints.
  const MAX_POSSIBLE_MODPACK_BYTES = 16384 * 1024 * 1024;
  await app.register(async (uploadScope) => {
    uploadScope.removeContentTypeParser('application/octet-stream');
    uploadScope.addContentTypeParser(
      ['application/octet-stream', 'application/zip', 'application/x-zip-compressed'],
      { bodyLimit: MAX_POSSIBLE_MODPACK_BYTES },
      (_req, payload, done) => {
        done(null, payload);
      }
    );

    uploadScope.post(
      '/api/uploads/modpack',
      { preHandler: ctx.requireAuth, bodyLimit: MAX_POSSIBLE_MODPACK_BYTES },
      async (req, reply) => {
        const { filename = 'custom-modpack.zip' } = req.query as { filename?: string };
        const stream = req.body as Readable | undefined;
        if (!stream || typeof stream.on !== 'function') {
          return reply
            .status(400)
            .send({ error: 'Binary ZIP upload stream (application/octet-stream or application/zip) is required.' });
        }

        const settings = ctx.db.getSettings(ctx.config.publicHost);
        const maxMb = settings.maxModpackUploadMb;
        const maxBytes = maxMb * 1024 * 1024;
        const contentLenHeader = req.headers['content-length'];
        const declaredLen = contentLenHeader ? Number.parseInt(String(contentLenHeader), 10) : NaN;
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          stream.resume();
          return reply.status(413).send({
            error: `Modpack upload (${Math.ceil(declaredLen / (1024 * 1024))} MB) exceeds the configured ${maxMb} MB limit. You can raise this limit in Settings -> General & Guardrails.`,
          });
        }

        try {
          const stagingRoot = getStagedModpacksDir(ctx.config.dataDir);
          const result = await stageModpackStream(stream, filename, stagingRoot, maxMb);
          ctx.db.addAuditLog({
            actor: req.authUser?.username || 'admin',
            source: 'web',
            action: 'modpack.stage_upload',
            details: `Staged custom modpack "${result.filename}" (${result.layout}, ${result.modCount} mod JAR(s), ${Math.round(result.sizeBytes / (1024 * 1024))} MB)`,
          });
          return reply.status(201).send(result);
        } catch (err) {
          return reply
            .status(mapCustomModpackErrorStatus(err))
            .send({ error: err instanceof Error ? err.message : 'Custom modpack upload failed' });
        }
      }
    );

    uploadScope.post(
      '/api/instances/:id/custom-modpack/apply',
      { preHandler: ctx.requireAuth, bodyLimit: MAX_POSSIBLE_MODPACK_BYTES },
      async (req, reply) => {
        const { id } = req.params as { id: string };
        const { filename = 'custom-modpack.zip', mode = 'replace' } = req.query as {
          filename?: string;
          mode?: string;
        };
        const stream = req.body as Readable | undefined;
        const drainStream = () => {
          if (stream && typeof stream.resume === 'function') stream.resume();
        };

        const inst = ctx.orchestrator.getInstance(id);
        if (!inst) {
          drainStream();
          return reply.status(404).send({ error: 'Instance not found' });
        }
        if (!isMinecraftInstance(inst)) {
          drainStream();
          return reply
            .status(400)
            .send({ error: 'Custom modpack ZIP installation is only available for Minecraft instances.' });
        }
        if (inst.status === 'running' || inst.status === 'starting' || inst.status === 'installing') {
          drainStream();
          return reply
            .status(409)
            .send({ error: 'Stop the server before installing or updating a custom modpack ZIP.' });
        }
        if (!stream || typeof stream.on !== 'function') {
          return reply
            .status(400)
            .send({ error: 'Binary ZIP upload stream (application/octet-stream or application/zip) is required.' });
        }

        const applyMode = mode === 'merge' ? 'merge' : 'replace';
        let cleanFilename: string;
        try {
          cleanFilename = sanitizeModpackFilename(filename);
        } catch (err) {
          drainStream();
          return reply.status(400).send({ error: err instanceof Error ? err.message : 'Invalid filename.' });
        }
        if (!cleanFilename.toLowerCase().endsWith('.zip')) {
          drainStream();
          return reply.status(400).send({ error: 'Custom modpacks must be uploaded as .zip archives.' });
        }

        const settings = ctx.db.getSettings(ctx.config.publicHost);
        const maxMb = settings.maxModpackUploadMb;
        const maxBytes = maxMb * 1024 * 1024;
        const contentLenHeader = req.headers['content-length'];
        const declaredLen = contentLenHeader ? Number.parseInt(String(contentLenHeader), 10) : NaN;
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          drainStream();
          return reply.status(413).send({
            error: `Modpack upload (${Math.ceil(declaredLen / (1024 * 1024))} MB) exceeds the configured ${maxMb} MB limit. You can raise this limit in Settings -> General & Guardrails.`,
          });
        }

        const tmpDir = path.join(ctx.config.dataDir, 'tmp');
        fs.mkdirSync(tmpDir, { recursive: true });
        const tmpZip = path.join(tmpDir, `apply-modpack-${crypto.randomUUID()}.zip`);

        try {
          await streamZipUploadToDisk(stream, tmpZip, maxBytes, maxMb);
          const result = await ctx.orchestrator.applyCustomModpackToInstance(
            inst.id,
            tmpZip,
            cleanFilename,
            applyMode,
            req.authUser?.username || 'admin'
          );
          return reply.status(200).send(result);
        } catch (err) {
          return reply
            .status(mapCustomModpackErrorStatus(err))
            .send({ error: err instanceof Error ? err.message : 'Failed to apply custom modpack ZIP' });
        } finally {
          fs.rmSync(tmpZip, { force: true });
        }
      }
    );
  });

  // --- CurseForge Modpack Search & Files Proxy Routes ---

  app.get('/api/curseforge/status', { preHandler: ctx.requireAuth }, async () => ({
    configured: Boolean(ctx.getEffectiveCurseForgeKey()),
  }));

  app.post('/api/curseforge/test', { preHandler: ctx.requireAuth }, async (req) => {
    const body = req.body as { apiKey?: string; saveOnSuccess?: boolean } | undefined;
    const keyToTest = body?.apiKey?.trim() ? body.apiKey : ctx.getEffectiveCurseForgeKey();
    const result = await ctx.curseforge.testApiKey(keyToTest);
    let saved = false;
    if (result.ok && body?.saveOnSuccess !== false && result.normalizedKey) {
      ctx.db.saveSettings({ curseforgeApiKey: result.normalizedKey }, ctx.config.publicHost);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'settings.curseforge_key_verified',
        instanceId: null,
        details: 'Verified and saved CurseForge Core API key',
      });
      saved = true;
    }
    return {
      ok: result.ok,
      message: result.message,
      normalizedKey: '',
      keyPreview: result.normalizedKey ? maskSecretPreview(result.normalizedKey) : '',
      saved,
    };
  });

  app.get('/api/curseforge/search', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const q = req.query as { q?: string; limit?: string };
    try {
      const results = await ctx.curseforge.searchModpacks(
        q.q ?? '',
        ctx.getEffectiveCurseForgeKey(),
        Number(q.limit) || 12
      );
      return results;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'CurseForge search failed' });
    }
  });

  app.get('/api/curseforge/mods/:modId/files', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { modId } = req.params as { modId: string };
    const idNum = Number.parseInt(modId, 10);
    if (!Number.isFinite(idNum) || idNum <= 0) {
      return reply.status(400).send({ error: 'Invalid modId' });
    }
    try {
      const files = await ctx.curseforge.getModpackFiles(idNum, ctx.getEffectiveCurseForgeKey());
      return files;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Could not fetch modpack versions' });
    }
  });

  app.get(
    '/api/curseforge/mods/:modId/files/:fileId/download-url',
    { preHandler: ctx.requireAuth },
    async (req, reply) => {
      const { modId, fileId } = req.params as { modId: string; fileId: string };
      try {
        const url = await ctx.curseforge.getServerPackDownloadUrl(
          Number.parseInt(modId, 10),
          Number.parseInt(fileId, 10),
          ctx.getEffectiveCurseForgeKey()
        );
        return { url };
      } catch (err) {
        return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to resolve download URL' });
      }
    }
  );
}
