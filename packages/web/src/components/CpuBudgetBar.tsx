import React from 'react';
import { formatCpuCoresValue, type ServerInstance } from '@serverforge/shared';

interface CpuBudgetBarProps {
  instances: Pick<ServerInstance, 'id' | 'name' | 'status' | 'runtime' | 'cpuLimitCores'>[];
  effectiveCores: number;
  osReserveCores: number;
  excludeInstanceId?: string;
  proposedInstance?: { id: string; name: string };
  proposedCores?: number | null;
  compact?: boolean;
}

const SLICE_COLORS = [
  'hsl(202, 85%, 56%)',
  'hsl(152, 66%, 45%)',
  'hsl(268, 72%, 62%)',
  'hsl(34, 92%, 54%)',
  'hsl(186, 72%, 48%)',
  'hsl(334, 76%, 58%)',
];

export function CpuBudgetBar({
  instances,
  effectiveCores,
  osReserveCores,
  excludeInstanceId,
  proposedInstance,
  proposedCores,
  compact = false,
}: CpuBudgetBarProps) {
  const safeEffective = Math.max(1, effectiveCores || 1);
  const reserve = Math.min(safeEffective, Math.max(0, osReserveCores || 0));
  const usable = Math.max(0.5, Number((safeEffective - reserve).toFixed(2)));

  const activeDocker = instances.filter(
    (inst) =>
      inst.runtime === 'docker' &&
      (inst.status === 'running' || inst.status === 'starting' || inst.status === 'installing') &&
      inst.id !== excludeInstanceId
  );

  const segments: Array<{ label: string; cores: number; color: string; isProposed: boolean }> = [];
  let committedTotal = 0;

  activeDocker.forEach((inst, idx) => {
    if (typeof inst.cpuLimitCores === 'number' && inst.cpuLimitCores > 0) {
      committedTotal += inst.cpuLimitCores;
      segments.push({
        label: inst.name,
        cores: inst.cpuLimitCores,
        color: SLICE_COLORS[idx % SLICE_COLORS.length],
        isProposed: false,
      });
    }
  });

  if (proposedInstance && typeof proposedCores === 'number' && proposedCores > 0) {
    committedTotal += proposedCores;
    segments.push({
      label: `${proposedInstance.name} (Selected)`,
      cores: proposedCores,
      color: 'var(--accent)',
      isProposed: true,
    });
  }

  committedTotal = Number(committedTotal.toFixed(2));
  const uncappedCount =
    activeDocker.filter((inst) => !inst.cpuLimitCores || inst.cpuLimitCores <= 0).length +
    (proposedInstance && (!proposedCores || proposedCores <= 0) ? 1 : 0);

  const overcommitted = committedTotal > usable + 0.001;
  const exceedsHost = committedTotal > safeEffective + 0.001;
  const reservePct = Math.min(100, (reserve / safeEffective) * 100);
  const usablePct = Math.max(0, 100 - reservePct);

  let cursor = 0;
  const renderedSegments = segments.map((seg) => {
    const widthPct = Math.max(0, Math.min(100 - cursor, (seg.cores / safeEffective) * 100));
    cursor += widthPct;
    return { ...seg, widthPct };
  });

  const remainingBeforeReservePct = Math.max(0, usablePct - cursor);

  return (
    <div className="cpu-budget-wrap">
      <div className={`cpu-budget-bar ${compact ? 'compact' : ''}`} role="img" aria-label="CPU allocation across active Docker servers and OS reserve">
        {renderedSegments.map((seg, i) => (
          <div
            key={`${seg.label}-${i}`}
            className="cpu-budget-seg"
            style={{
              width: `${seg.widthPct.toFixed(2)}%`,
              background: seg.color,
              opacity: seg.isProposed ? 1 : 0.88,
            }}
            title={`${seg.label}: ${formatCpuCoresValue(seg.cores)} ${seg.cores === 1 ? 'core' : 'cores'}`}
          >
            {!compact && seg.widthPct >= 14 && (
              <span>{formatCpuCoresValue(seg.cores)}c</span>
            )}
          </div>
        ))}
        {remainingBeforeReservePct > 0 && (
          <div
            className="cpu-budget-free"
            style={{ width: `${remainingBeforeReservePct.toFixed(2)}%` }}
            title={`Remaining server CPU budget: ${formatCpuCoresValue(Math.max(0, Number((usable - committedTotal).toFixed(2))))} cores`}
          />
        )}
        {reservePct > 0 && (
          <div
            className="cpu-budget-reserve"
            style={{ width: `${reservePct.toFixed(2)}%` }}
            title={`Host OS CPU Reserve: ${formatCpuCoresValue(reserve)} ${reserve === 1 ? 'core' : 'cores'}`}
          >
            {!compact && reservePct >= 14 && <span>OS</span>}
          </div>
        )}
      </div>

      <div className="cpu-budget-legend tabular">
        <div className="cpu-budget-legend-items">
          {renderedSegments.map((seg, i) => (
            <span key={`legend-${seg.label}-${i}`} className="cpu-budget-legend-item">
              <span className="cpu-budget-dot" style={{ background: seg.color }} />
              <span className="cpu-budget-name">{seg.label.split(' ')[0]}</span>
              <span>{formatCpuCoresValue(seg.cores)}c</span>
            </span>
          ))}
          {uncappedCount > 0 && (
            <span className="cpu-budget-muted">• {uncappedCount} Unlimited</span>
          )}
          {reserve > 0 && (
            <span className="cpu-budget-legend-item">
              <span className="cpu-budget-dot reserve" />
              <span>OS Reserve {formatCpuCoresValue(reserve)}c</span>
            </span>
          )}
        </div>
        <span
          className={`cpu-budget-summary ${
            exceedsHost ? 'danger' : overcommitted ? 'warn' : ''
          }`}
        >
          {formatCpuCoresValue(committedTotal)} / {formatCpuCoresValue(usable)} usable cores capped
        </span>
      </div>
    </div>
  );
}
