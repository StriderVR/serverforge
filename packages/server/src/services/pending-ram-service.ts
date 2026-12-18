import type { ServerInstance } from '@serverforge/shared';
import type { CatalogService } from '../catalog/catalog-service.js';
import type { AppDatabase } from '../db/database.js';
import type { TelemetryService } from './telemetry-service.js';
import { validateRequestedRamMb } from './ram-advisor.js';

export interface PendingRamQueueDeps {
  db: AppDatabase;
  catalog: CatalogService;
  telemetry: TelemetryService;
  publicHost: string;
  createGuardrailError: (message: string) => Error;
}

export interface PendingRamBootDeps {
  db: AppDatabase;
  appendLog: (instanceId: string, line: string) => void;
}

export interface PendingRamAppliedInfo {
  previousMb: number;
  appliedMb: number;
}

/**
 * Validates and stages a queued RAM change (`pendingMemoryMb`) for an instance
 * without interrupting a running server. If `memoryLimitMb` matches the active
 * allocation, any previously queued value is cleared.
 */
export async function queuePendingRamChange(
  deps: PendingRamQueueDeps,
  instanceId: string,
  memoryLimitMb: number,
  actor = 'admin'
): Promise<ServerInstance> {
  const existing = deps.db.getInstanceById(instanceId);
  if (!existing) {
    throw new Error(`Server instance "${instanceId}" not found.`);
  }

  const template = deps.catalog.getTemplate(existing.gameId);
  const settings = deps.db.getSettings(deps.publicHost);
  const mem = await deps.telemetry.getMemorySnapshot();

  const validation = validateRequestedRamMb({
    requestedMb: memoryLimitMb,
    currentLimitMb: existing.memoryLimitMb,
    templateMinRamGb: template?.resources.minRamGb ?? 0.5,
    hostTotalGb: mem.totalGb,
    hostRamReserveGb: settings.hostRamReserveGb,
  });

  if (!validation.ok) {
    if (validation.reason === 'above_host_safe') {
      throw deps.createGuardrailError(validation.error!);
    }
    throw new Error(validation.error!);
  }

  if (memoryLimitMb === existing.memoryLimitMb) {
    if (existing.pendingMemoryMb == null) {
      return existing;
    }
    const cleared = deps.db.updateInstance(instanceId, { pendingMemoryMb: null })!;
    deps.db.addAuditLog({
      actor,
      source: 'web',
      action: 'instance.pending_ram_cancelled',
      instanceId,
      details: `Cleared queued RAM change (${existing.pendingMemoryMb} MB) for ${existing.name} (matches active ${existing.memoryLimitMb} MB)`,
    });
    return cleared;
  }

  const updated = deps.db.updateInstance(instanceId, { pendingMemoryMb: memoryLimitMb })!;
  const summary = `Queued RAM change for next restart: ${existing.memoryLimitMb} MB -> ${memoryLimitMb} MB`;

  deps.db.addAuditLog({
    actor,
    source: 'web',
    action: 'instance.pending_ram_queued',
    instanceId,
    details: `${summary} (${existing.name})`,
  });
  deps.db.appendInstanceActivityLog({
    instanceId,
    category: 'audit',
    icon: '🕒',
    summary,
    actor,
    source: 'web',
  });

  return updated;
}

/**
 * Cancels a staged `pendingMemoryMb` change for an instance (idempotent).
 */
export function cancelPendingRamChange(
  db: AppDatabase,
  instanceId: string,
  actor = 'admin'
): ServerInstance {
  const existing = db.getInstanceById(instanceId);
  if (!existing) {
    throw new Error(`Server instance "${instanceId}" not found.`);
  }
  if (existing.pendingMemoryMb == null) {
    return existing;
  }

  const previousPendingMb = existing.pendingMemoryMb;
  const updated = db.updateInstance(instanceId, { pendingMemoryMb: null })!;
  const summary = `Cancelled queued RAM change (${previousPendingMb} MB)`;

  db.addAuditLog({
    actor,
    source: 'web',
    action: 'instance.pending_ram_cancelled',
    instanceId,
    details: `${summary} for ${existing.name}`,
  });
  db.appendInstanceActivityLog({
    instanceId,
    category: 'audit',
    icon: '✖️',
    summary,
    actor,
    source: 'web',
  });

  return updated;
}

/**
 * Consumes and applies any queued `pendingMemoryMb` to `memoryLimitMb` and clears
 * `pendingMemoryMb` immediately before booting the server runtime.
 */
export function consumePendingRamForBoot(
  deps: PendingRamBootDeps,
  instance: ServerInstance,
  actor = 'system',
  source: 'web' | 'discord' | 'system' = 'system'
): { instance: ServerInstance; applied: PendingRamAppliedInfo | null } {
  const pendingMb = instance.pendingMemoryMb;
  if (pendingMb == null) {
    return { instance, applied: null };
  }

  if (pendingMb === instance.memoryLimitMb) {
    const cleared = deps.db.updateInstance(instance.id, { pendingMemoryMb: null }) ?? {
      ...instance,
      pendingMemoryMb: null,
    };
    return { instance: cleared, applied: null };
  }

  const previousMb = instance.memoryLimitMb;
  const updated = deps.db.updateInstance(instance.id, {
    memoryLimitMb: pendingMb,
    pendingMemoryMb: null,
  })!;

  const summary = `Applied queued RAM change: ${previousMb} MB -> ${pendingMb} MB`;
  deps.appendLog(instance.id, `[ServerForge] ${summary}`);
  deps.db.appendInstanceActivityLog({
    instanceId: instance.id,
    category: 'audit',
    icon: '🧠',
    summary,
    actor,
    source,
  });
  deps.db.addAuditLog({
    actor,
    source,
    action: 'instance.pending_ram_applied',
    instanceId: instance.id,
    details: `${summary} (${instance.name})`,
  });

  return {
    instance: updated,
    applied: { previousMb, appliedMb: pendingMb },
  };
}
