import { ArrowDownCircle, ArrowUpCircle, Clock, Loader2, RotateCw, X } from 'lucide-react';
import type { RamRecommendation } from '@serverforge/shared';

export function formatRamGb(mb: number): string {
  const gb = Math.round((mb / 1024) * 10) / 10;
  return `${gb} GB`;
}

export interface PendingRamBannerProps {
  currentMemoryMb: number;
  pendingMemoryMb: number | null | undefined;
  isRunning: boolean;
  busy: boolean;
  savingPending: boolean;
  applyingNow: boolean;
  onCancel: () => void;
  onApplyNow: (targetMb: number) => void;
}

export function PendingRamBanner({
  currentMemoryMb,
  pendingMemoryMb,
  isRunning,
  busy,
  savingPending,
  applyingNow,
  onCancel,
  onApplyNow,
}: PendingRamBannerProps) {
  if (pendingMemoryMb == null || pendingMemoryMb === currentMemoryMb) {
    return null;
  }

  const disabled = busy || savingPending || applyingNow;

  return (
    <div
      className="alert alert-info"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        flexWrap: 'wrap',
        marginBottom: 16,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Clock size={15} />
        <div>
          <strong>Pending RAM: {formatRamGb(pendingMemoryMb)} on next restart</strong>
          <div style={{ fontSize: 12, opacity: 0.9, marginTop: 1 }}>
            Active: {formatRamGb(currentMemoryMb)} → Queued: {formatRamGb(pendingMemoryMb)} · applies automatically on
            next scheduled restart, idle wake-up, or manual restart.
          </div>
        </div>
      </div>
      <div className="btn-row" style={{ gap: 6 }}>
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          disabled={disabled}
          onClick={onCancel}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
        >
          {savingPending ? <Loader2 size={12} className="spin" /> : <X size={13} />} Cancel
        </button>
        <button
          type="button"
          className="btn btn-sm btn-primary"
          disabled={disabled}
          onClick={() => onApplyNow(pendingMemoryMb)}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
        >
          {applyingNow ? <Loader2 size={12} className="spin" /> : <RotateCw size={12} />}{' '}
          {isRunning ? 'Apply Now (Restart)' : 'Apply Now'}
        </button>
      </div>
    </div>
  );
}

export function PendingRamBadge({
  currentMemoryMb,
  pendingMemoryMb,
}: {
  currentMemoryMb: number;
  pendingMemoryMb: number | null | undefined;
}) {
  if (pendingMemoryMb == null || pendingMemoryMb === currentMemoryMb) {
    return null;
  }
  return (
    <span
      title={`Pending RAM: ${formatRamGb(pendingMemoryMb)} will apply automatically on next restart`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        fontSize: 10.5,
        padding: '1px 6px',
        borderRadius: 999,
        background: 'var(--accent-soft)',
        color: 'var(--accent)',
        fontWeight: 600,
      }}
    >
      <Clock size={10} /> Pending: {formatRamGb(pendingMemoryMb)}
    </span>
  );
}

export interface RunningRamActionsProps {
  currentMemoryMb: number;
  pendingMemoryMb: number | null | undefined;
  draftMemoryGb: number;
  busy: boolean;
  savingPending: boolean;
  applyingNow: boolean;
  onQueueForNextRestart: (targetMb: number) => void;
  onApplyAndRestartNow: (targetMb: number) => void;
}

export function RunningRamActions({
  currentMemoryMb,
  pendingMemoryMb,
  draftMemoryGb,
  busy,
  savingPending,
  applyingNow,
  onQueueForNextRestart,
  onApplyAndRestartNow,
}: RunningRamActionsProps) {
  const validDraft = Number.isFinite(draftMemoryGb) && draftMemoryGb >= 0.5 && draftMemoryGb <= 128;
  const targetMb = validDraft ? Math.round(draftMemoryGb * 1024) : currentMemoryMb;
  const hasChange = validDraft && targetMb !== currentMemoryMb;
  const alreadyQueuedSame = pendingMemoryMb != null && pendingMemoryMb === targetMb;

  if (!hasChange) {
    return (
      <span className="field-hint">
        Adjust RAM above while running to queue a change for the next restart or apply immediately.
      </span>
    );
  }

  const disabled = busy || savingPending || applyingNow;

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 6 }}>
      <button
        type="button"
        className="btn btn-sm btn-primary"
        disabled={disabled || alreadyQueuedSame}
        onClick={() => onQueueForNextRestart(targetMb)}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
      >
        {savingPending ? <Loader2 size={12} className="spin" /> : <Clock size={12} />}{' '}
        {alreadyQueuedSame ? `Queued (${formatRamGb(targetMb)})` : 'Queue for Next Restart'}
      </button>
      <button
        type="button"
        className="btn btn-sm"
        disabled={disabled}
        onClick={() => onApplyAndRestartNow(targetMb)}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
      >
        {applyingNow ? <Loader2 size={12} className="spin" /> : <RotateCw size={12} />} Apply &amp; Restart Now
      </button>
    </div>
  );
}

export interface AdvisorRamActionsProps {
  ramAdvisor: RamRecommendation;
  pendingMemoryMb: number | null | undefined;
  busy: boolean;
  savingPending: boolean;
  applyingNow: boolean;
  onQueueForNextRestart: (targetMb: number) => void;
  onApplyAndRestartNow: (targetMb: number) => void;
}

export function AdvisorRamActions({
  ramAdvisor,
  pendingMemoryMb,
  busy,
  savingPending,
  applyingNow,
  onQueueForNextRestart,
  onApplyAndRestartNow,
}: AdvisorRamActionsProps) {
  const isIncrease = ramAdvisor.needsIncrease;
  const targetMb = isIncrease ? ramAdvisor.recommendedLimitMb : ramAdvisor.suggestedLowerLimitMb;
  if (!targetMb) return null;

  const disabled = busy || savingPending || applyingNow;
  const alreadyQueuedSame = pendingMemoryMb === targetMb;

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 7 }}>
      <button
        type="button"
        className="btn btn-sm"
        style={{ padding: '3px 9px', fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 5 }}
        disabled={disabled || alreadyQueuedSame}
        onClick={() => onQueueForNextRestart(targetMb)}
        title="Stage this RAM change to apply automatically on the next restart without interrupting players"
      >
        {savingPending ? <Loader2 size={12} className="spin" /> : <Clock size={12} />}{' '}
        {alreadyQueuedSame ? `Queued (${formatRamGb(targetMb)})` : 'Queue for Next Restart'}
      </button>
      <button
        type="button"
        className={`btn btn-sm ${isIncrease ? (ramAdvisor.severity === 'critical' ? 'btn-danger' : 'btn-primary') : ''}`}
        style={{
          padding: '3px 9px',
          fontSize: 11.5,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          ...(!isIncrease ? { borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' } : {}),
        }}
        disabled={disabled}
        onClick={() => onApplyAndRestartNow(targetMb)}
        title={ramAdvisor.reasons.join('\n')}
      >
        {applyingNow ? (
          <>
            <Loader2 size={12} className="spin" /> {isIncrease ? 'Increasing' : 'Updating'} &amp; restarting...
          </>
        ) : isIncrease ? (
          <>
            <ArrowUpCircle size={12} /> Apply {formatRamGb(targetMb)} &amp; Restart Now
          </>
        ) : (
          <>
            <ArrowDownCircle size={12} /> Lower to {formatRamGb(targetMb)} &amp; Restart
          </>
        )}
      </button>
    </div>
  );
}
