import fs from 'node:fs';
import path from 'node:path';
import { isMinecraftGameId, type GameTemplate, type RamRecommendation } from '@serverforge/shared';

export { isMinecraftGameId };

export interface RamEstimatorInput {
  gameId: string;
  isMinecraft: boolean;
  currentLimitMb: number;
  minRamGb: number;
  recommendedRamGb: number;
  currentMemoryMb: number;
  peakMemoryMb: number;
  activePlayers: number;
  peakPlayers: number;
  modCount: number | null;
  worldSizeMb: number | null;
  overloadWarningsRecent: number;
  oomDetected: boolean;
  hostTotalGb: number;
  hostRamReserveGb: number;
}

export const MIN_INSTANCE_RAM_MB = 512;
export const MAX_INSTANCE_RAM_MB = 131_072;

export function computeHostSafeMaxRamMb(params: {
  hostTotalGb: number;
  hostRamReserveGb: number;
  currentLimitMb?: number;
  minRamGb?: number;
}): number {
  const floorGb = Math.max(1, params.minRamGb ?? 1);
  const safeGb = Math.max(floorGb, Math.floor(Math.max(0, params.hostTotalGb - params.hostRamReserveGb)));
  return Math.max(params.currentLimitMb ?? 0, safeGb * 1024);
}

export interface RamLimitValidationInput {
  requestedMb: number;
  currentLimitMb: number;
  templateMinRamGb: number;
  hostTotalGb: number;
  hostRamReserveGb: number;
}

export interface RamLimitValidationResult {
  ok: boolean;
  reason?: 'invalid' | 'below_min' | 'above_host_safe';
  minAllowedMb: number;
  maxSafeMb: number;
  error?: string;
}

/**
 * Validates a requested RAM allocation (in MB) against both the template/platform
 * minimum floor and the host's safe memory ceiling (total RAM minus OS reserve).
 */
export function validateRequestedRamMb(input: RamLimitValidationInput): RamLimitValidationResult {
  const minAllowedMb = Math.max(MIN_INSTANCE_RAM_MB, Math.round(input.templateMinRamGb * 1024));
  const maxSafeMb = Math.min(
    MAX_INSTANCE_RAM_MB,
    computeHostSafeMaxRamMb({
      hostTotalGb: input.hostTotalGb,
      hostRamReserveGb: input.hostRamReserveGb,
      currentLimitMb: input.currentLimitMb,
      minRamGb: input.templateMinRamGb,
    })
  );

  if (!Number.isFinite(input.requestedMb) || !Number.isInteger(input.requestedMb)) {
    return {
      ok: false,
      reason: 'invalid',
      minAllowedMb,
      maxSafeMb,
      error: 'Requested RAM must be an integer value in MB.',
    };
  }
  if (input.requestedMb < minAllowedMb) {
    const minGb = Number((minAllowedMb / 1024).toFixed(1));
    const reqGb = Number((input.requestedMb / 1024).toFixed(1));
    return {
      ok: false,
      reason: 'below_min',
      minAllowedMb,
      maxSafeMb,
      error: `Requested ${reqGb} GB (${input.requestedMb} MB) is below the minimum required ${minGb} GB (${minAllowedMb} MB) for this server.`,
    };
  }
  if (input.requestedMb > maxSafeMb) {
    const reqGb = (input.requestedMb / 1024).toFixed(1).replace(/\.0$/, '');
    const maxGb = (maxSafeMb / 1024).toFixed(1).replace(/\.0$/, '');
    return {
      ok: false,
      reason: 'above_host_safe',
      minAllowedMb,
      maxSafeMb,
      error: `Requested ${reqGb} GB exceeds safe host RAM limit (${maxGb} GB after ${input.hostRamReserveGb} GB OS reserve).`,
    };
  }
  return { ok: true, minAllowedMb, maxSafeMb };
}

function roundUpToEvenGb(gb: number): number {
  const ceil = Math.ceil(Math.max(1, gb));
  return ceil <= 2 ? ceil : ceil % 2 === 0 ? ceil : ceil + 1;
}

/**
 * Pure, deterministic RAM estimator that combines:
 * 1) Static workload signals (Minecraft mod count, world size on disk, active/peak players)
 * 2) Live runtime pressure signals (OutOfMemoryError, repeated "Can't keep up!" overload warnings, peak RSS %)
 * 3) Host safety bounds (total host RAM minus configured OS reserve)
 */
export function estimateServerRam(input: RamEstimatorInput): RamRecommendation {
  const currentLimitGb = Math.max(1, Math.round(input.currentLimitMb / 1024));
  const currentMemMb = Math.max(0, input.currentMemoryMb);
  const peakMemMb = Math.max(currentMemMb, input.peakMemoryMb);
  const usagePercent =
    input.currentLimitMb > 0 ? Math.min(100, Math.round((currentMemMb / input.currentLimitMb) * 100)) : 0;
  const peakPercent =
    input.currentLimitMb > 0 ? Math.min(100, Math.round((peakMemMb / input.currentLimitMb) * 100)) : 0;

  // Never recommend more than total host RAM minus OS reserve (or at least currentLimitGb if already set)
  const hostSafeGb = Math.max(
    input.minRamGb,
    Math.floor(Math.max(0, input.hostTotalGb - input.hostRamReserveGb))
  );
  const hostMaxSafeMb = Math.max(input.currentLimitMb, hostSafeGb * 1024);

  const reasons: string[] = [];
  let baselineGb = Math.max(input.minRamGb, input.recommendedRamGb);
  let pressureGb = currentLimitGb;
  let severity: RamRecommendation['severity'] = 'ok';

  const effectivePlayers = Math.max(input.activePlayers, input.peakPlayers, 1);

  if (input.isMinecraft) {
    const mods = input.modCount ?? 0;
    if (mods >= 450) baselineGb = 13;
    else if (mods >= 300) baselineGb = 11;
    else if (mods >= 200) baselineGb = 9;
    else if (mods >= 100) baselineGb = 7;
    else if (mods >= 1) baselineGb = 5;
    else baselineGb = Math.max(3, input.recommendedRamGb);

    // Player scaling: chunk loading & entities above 2 players
    const extraPlayers = Math.max(0, effectivePlayers - 2);
    if (extraPlayers > 0) {
      const perPlayerGb = mods >= 150 ? 0.75 : 0.5;
      baselineGb += extraPlayers * perPlayerGb;
    }

    // World size headroom (large explored worlds / chunk loaders / modded automation)
    const worldMb = input.worldSizeMb ?? 0;
    if (worldMb >= 20_480) baselineGb += 3;
    else if (worldMb >= 8_192) baselineGb += 2;
    else if (worldMb >= 2_048) baselineGb += 1;

    if (mods > 0) {
      const worldNote = worldMb >= 1024 ? ` • ${(worldMb / 1024).toFixed(1)} GB world` : '';
      reasons.push(
        `Modded baseline: ${mods} installed mod${mods === 1 ? '' : 's'} • ${effectivePlayers} player${effectivePlayers === 1 ? '' : 's'}${worldNote}.`
      );
    }
  }

  // Live pressure signals (highest priority)
  if (input.oomDetected) {
    severity = 'critical';
    pressureGb = currentLimitGb + 4;
    reasons.unshift('OutOfMemoryError detected in recent server logs — server ran out of heap memory.');
  } else if (input.overloadWarningsRecent >= 3 && (peakPercent >= 80 || usagePercent >= 80)) {
    severity = 'high';
    pressureGb = currentLimitGb + (peakPercent >= 95 ? 4 : 2);
    reasons.unshift(
      `${input.overloadWarningsRecent} recent "Can't keep up!" overload warnings while RAM reached ${peakPercent}% of cap.`
    );
  } else if (peakPercent >= 90) {
    if (input.isMinecraft) {
      reasons.unshift(
        `Peak RAM reached ${peakPercent}% of cap (Java naturally expands toward -Xmx; increase only if you notice lag spikes).`
      );
    } else {
      severity = 'high';
      pressureGb = currentLimitGb + 2;
      reasons.unshift(`Peak RAM reached ${peakPercent}% of cap.`);
    }
  } else if (!input.isMinecraft && peakPercent >= 80) {
    severity = 'advisory';
    pressureGb = currentLimitGb + 2;
    reasons.unshift(`Peak RAM reached ${peakPercent}% of configured cap.`);
  }

  // Combine static baseline + live pressure and round up to clean 2 GB steps
  const rawTargetGb = Math.max(currentLimitGb, baselineGb, pressureGb);
  let targetGb = rawTargetGb > currentLimitGb ? roundUpToEvenGb(rawTargetGb) : currentLimitGb;

  // Clamp to host safe maximum
  const clampedByHost = targetGb > hostSafeGb && hostSafeGb >= currentLimitGb;
  if (clampedByHost) {
    targetGb = Math.max(currentLimitGb, hostSafeGb);
    reasons.push(
      `Capped at ${targetGb} GB to preserve your ${input.hostRamReserveGb} GB Windows/host OS RAM reserve.`
    );
  }

  const recommendedLimitMb = targetGb * 1024;
  const needsIncrease = recommendedLimitMb > input.currentLimitMb;

  if (needsIncrease && severity === 'ok') {
    severity = 'advisory';
  }

  let canLower = false;
  let suggestedLowerLimitMb: number | null = null;
  let lowerTargetGb = currentLimitGb;
  let savingsGb = 0;

  if (!needsIncrease && severity === 'ok' && !input.oomDetected && input.overloadWarningsRecent === 0) {
    const staticFloorGb = roundUpToEvenGb(Math.max(input.minRamGb, input.recommendedRamGb, baselineGb));
    const peakFloorGb =
      peakMemMb > 0 ? roundUpToEvenGb(Math.max(input.minRamGb, (peakMemMb / 1024) * 1.45)) : 0;
    lowerTargetGb = Math.max(staticFloorGb, peakFloorGb);
    savingsGb = currentLimitGb - lowerTargetGb;

    if ((peakMemMb > 0 && peakPercent < 70 && savingsGb >= 2) || (peakMemMb === 0 && input.isMinecraft && savingsGb >= 4)) {
      canLower = true;
      suggestedLowerLimitMb = lowerTargetGb * 1024;
    }
  }

  const javaGcWarning = input.isMinecraft && targetGb > 16;
  if (javaGcWarning) {
    reasons.push('Note: Java heaps above 16 GB can occasionally increase garbage-collection pause times.');
  }

  let headline = `Current ${currentLimitGb} GB cap looks healthy.`;
  if (needsIncrease) {
    if (severity === 'critical') {
      headline = `Out of memory detected — recommend increasing to ${targetGb} GB.`;
    } else if (severity === 'high') {
      headline = `High RAM pressure — recommend increasing to ${targetGb} GB.`;
    } else {
      headline = `Estimated ${targetGb} GB recommended for this workload (currently ${currentLimitGb} GB).`;
    }
  } else if (canLower) {
    headline = `Current ${currentLimitGb} GB cap has plenty of headroom — ${lowerTargetGb} GB should be plenty.`;
    if (peakMemMb > 0) {
      reasons.push(
        `Peak working-set RAM is ${(peakMemMb / 1024).toFixed(1)} GB (${peakPercent}% of ${currentLimitGb} GB cap); lowering to ${lowerTargetGb} GB frees ${savingsGb} GB of host RAM while keeping headroom.`
      );
    } else {
      reasons.push(
        `Configured ${currentLimitGb} GB cap is well above estimated workload baseline (${lowerTargetGb} GB); lowering frees ${savingsGb} GB of host RAM.`
      );
    }
  } else if (clampedByHost && severity !== 'ok') {
    headline = `Already at maximum safe host RAM (${currentLimitGb} GB).`;
  }

  return {
    currentLimitMb: input.currentLimitMb,
    recommendedLimitMb,
    needsIncrease,
    canLower,
    suggestedLowerLimitMb,
    severity,
    headline,
    reasons,
    signals: {
      currentMemoryMb: currentMemMb,
      peakMemoryMb: peakMemMb,
      usagePercent,
      modCount: input.modCount,
      worldSizeMb: input.worldSizeMb,
      activePlayers: input.activePlayers,
      peakPlayers: input.peakPlayers,
      overloadWarningsRecent: input.overloadWarningsRecent,
      oomDetected: input.oomDetected,
      hostMaxSafeMb,
      javaGcWarning,
    },
  };
}

const diskScanCache = new Map<string, { timestampMs: number; modCount: number | null; worldSizeMb: number | null }>();
const DISK_SCAN_TTL_MS = 60_000;

export function countInstalledMods(serverDir: string): number {
  const modsDir = path.join(serverDir, 'mods');
  try {
    if (!fs.existsSync(modsDir)) return 0;
    return fs
      .readdirSync(modsDir)
      .filter((f) => f.toLowerCase().endsWith('.jar')).length;
  } catch {
    return 0;
  }
}

export function estimateWorldSizeMb(serverDir: string, levelName = 'world'): number {
  const worldDir = path.join(serverDir, levelName);
  try {
    if (!fs.existsSync(worldDir)) return 0;
    let totalBytes = 0;
    let visited = 0;
    const maxEntries = 4_000;
    const queue: string[] = [worldDir];

    while (queue.length > 0 && visited < maxEntries) {
      const dir = queue.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        visited += 1;
        if (visited > maxEntries) break;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          queue.push(full);
        } else if (entry.isFile()) {
          try {
            totalBytes += fs.statSync(full).size;
          } catch {
            // skip unreadable file
          }
        }
      }
    }
    return Math.round(totalBytes / (1024 * 1024));
  } catch {
    return 0;
  }
}

export function scanMinecraftDiskSignals(
  instanceId: string,
  serverDir: string,
  template: GameTemplate | null
): { modCount: number | null; worldSizeMb: number | null } {
  if (!template || !isMinecraftGameId(template.id)) {
    return { modCount: null, worldSizeMb: null };
  }
  const now = Date.now();
  const cached = diskScanCache.get(instanceId);
  if (cached && now - cached.timestampMs < DISK_SCAN_TTL_MS) {
    return { modCount: cached.modCount, worldSizeMb: cached.worldSizeMb };
  }

  let levelName = 'world';
  try {
    const propsPath = path.join(serverDir, 'server.properties');
    if (fs.existsSync(propsPath)) {
      const m = fs.readFileSync(propsPath, 'utf8').match(/^level-name=(.+)$/m);
      if (m?.[1]?.trim()) levelName = m[1].trim();
    }
  } catch {
    // default 'world'
  }

  const modCount = countInstalledMods(serverDir);
  const worldSizeMb = estimateWorldSizeMb(serverDir, levelName);
  diskScanCache.set(instanceId, { timestampMs: now, modCount, worldSizeMb });
  return { modCount, worldSizeMb };
}
