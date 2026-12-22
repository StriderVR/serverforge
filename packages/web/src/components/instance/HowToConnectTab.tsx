import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, BookOpen, Check, Copy, Globe, Loader2, RefreshCw, Share2, Wifi } from 'lucide-react';
import {
  buildConnectStepsForDisplay,
  formatFriendConnectInstructions,
  type GameTemplate,
  type InstanceNetworkGuide,
} from '@serverforge/shared';
import { api, type InstanceDetail } from '../../api';
import { copyTextToClipboard } from '../../utils/clipboard';
import type { PushToastFn } from '../ToastStack';

interface HowToConnectTabProps {
  detail: InstanceDetail;
  template?: GameTemplate;
  onGoToNetwork?: () => void;
  onToast?: PushToastFn;
}

function isLocalOrPrivateHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return (
    !h ||
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '::1' ||
    h.startsWith('192.168.') ||
    h.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

export function HowToConnectTab({ detail, template, onGoToNetwork, onToast }: HowToConnectTabProps) {
  const [guide, setGuide] = useState<InstanceNetworkGuide | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [addressMode, setAddressMode] = useState<'wan' | 'lan'>('wan');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadGuide = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.getInstanceNetworkGuide(detail.id);
      setGuide(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load connection guide');
    } finally {
      setLoading(false);
    }
  }, [detail.id]);

  useEffect(() => {
    void loadGuide();
  }, [loadGuide]);

  const primaryPort = useMemo(() => {
    const fromGuide = guide?.ports.find((p) => p.primary) ?? guide?.ports.find((p) => !p.internalOnly);
    if (fromGuide) return fromGuide.port;
    const fromTemplate = template?.ports.find((p) => p.primary) ?? template?.ports[0];
    if (fromTemplate && detail.ports[fromTemplate.key]) {
      return detail.ports[fromTemplate.key];
    }
    return Object.values(detail.ports)[0] ?? 25565;
  }, [guide, template, detail.ports]);

  const wanHost = guide?.effectiveHost || detail.joinAddress?.split(':')[0] || 'localhost';
  const lanHost = guide?.lanIp || null;
  const wanAddress = `${wanHost}:${primaryPort}`;
  const lanAddress = lanHost ? `${lanHost}:${primaryPort}` : null;
  const hasPublicHost = !isLocalOrPrivateHost(wanHost);

  const activeHost = addressMode === 'lan' && lanHost ? lanHost : wanHost;
  const activeAddress = addressMode === 'lan' && lanAddress ? lanAddress : wanAddress;

  const externalPorts = useMemo(() => (guide?.ports ?? []).filter((p) => !p.internalOnly), [guide]);

  const connectionMode = detail.connectionMode ?? guide?.connectionMode ?? 'direct';
  const liveJoinCode = detail.liveJoinCode ?? guide?.liveJoinCode ?? null;
  const joinCodeLabel =
    detail.joinCodeLabel ??
    guide?.joinCodeLabel ??
    (connectionMode === 'crossplay' ? 'Crossplay Join Code' : 'Invite Code');
  const isRelayMode = connectionMode === 'invite_code' || connectionMode === 'crossplay';

  const hasJoinPassword = useMemo(() => {
    const cfg = detail.config ?? {};
    const passwordKeys = ['SERVER_PASSWORD', 'SERVER_PASS', 'GAME_PASSWORD', 'JOIN_PASSWORD'];
    return passwordKeys.some((k) => {
      const val = cfg[k];
      return typeof val === 'string' && val.trim().length > 0;
    });
  }, [detail.config]);

  const gameName = template?.name ?? detail.gameId;

  const steps = useMemo(
    () =>
      buildConnectStepsForDisplay({
        gameName,
        connectSteps: template?.connectSteps,
        joinHint: template?.joinHint,
        address: activeAddress,
        host: activeHost,
        port: primaryPort,
        hasPublicHost: addressMode === 'lan' ? Boolean(lanHost) : hasPublicHost,
        hasJoinPassword,
        connectionMode,
        liveJoinCode,
      }),
    [
      gameName,
      template?.connectSteps,
      template?.joinHint,
      activeAddress,
      activeHost,
      primaryPort,
      addressMode,
      lanHost,
      hasPublicHost,
      hasJoinPassword,
      connectionMode,
      liveJoinCode,
    ]
  );

  const friendInstructionsText = useMemo(
    () =>
      formatFriendConnectInstructions({
        serverName: detail.name,
        gameName,
        address: activeAddress,
        steps,
        requiredPorts: externalPorts
          .filter((p) => p.exposure !== 'optional_query')
          .map((p) => ({ label: p.label, port: p.port, protocol: p.protocol })),
        hasJoinPassword,
        connectionMode,
        liveJoinCode,
        joinCodeLabel,
      }),
    [
      detail.name,
      gameName,
      activeAddress,
      steps,
      externalPorts,
      hasJoinPassword,
      connectionMode,
      liveJoinCode,
      joinCodeLabel,
    ]
  );

  const handleCopy = async (key: string, text: string, label: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      onToast?.('success', `Copied ${label}.`);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2200);
    } else {
      onToast?.('error', `Could not copy ${label} to clipboard.`);
    }
  };

  if (loading && !guide) {
    return (
      <div className="panel">
        <div className="panel-body" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Loader2 size={16} className="spin" />
          <span>Loading connection guide...</span>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {error && (
        <div className="alert-banner alert-warn">
          <AlertTriangle size={15} />
          <span>{error}</span>
        </div>
      )}

      {/* Join Addresses & 1-Click Share */}
      <section className="panel">
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <BookOpen size={16} />
            <div>
              <h3 style={{ margin: 0 }}>How to Connect to {detail.name}</h3>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                Tailored join instructions for <strong>{gameName}</strong> — ready to paste into Discord.
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              className="btn btn-primary"
              onClick={() => void handleCopy('friends', friendInstructionsText, 'instructions for friends')}
            >
              {copiedKey === 'friends' ? <Check size={14} /> : <Share2 size={14} />}
              {copiedKey === 'friends' ? 'Copied for Friends!' : 'Copy Instructions for Friends'}
            </button>
            <button
              className="btn btn-secondary"
              onClick={() => void loadGuide()}
              disabled={loading}
              title="Refresh live addresses"
            >
              <RefreshCw size={14} className={loading ? 'spin' : ''} />
            </button>
          </div>
        </div>

        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!hasPublicHost && connectionMode === 'direct' && (
            <div className="alert-banner alert-warn">
              <AlertTriangle size={15} />
              <div style={{ flex: 1 }}>
                <strong>Public Join Address Not Configured:</strong> Friends outside your home Wi-Fi cannot connect
                using <code className="mono">{wanHost}</code>. Configure DuckDNS or Re-detect Public IP in{' '}
                <strong>Settings → Network</strong>.
              </div>
              {onGoToNetwork && (
                <button className="btn btn-secondary btn-sm" onClick={onGoToNetwork}>
                  Open Network &amp; Firewall
                </button>
              )}
            </div>
          )}

          {guide?.portOffsetNotices && guide.portOffsetNotices.length > 0 && (
            <div className="alert-banner alert-warn">
              <AlertTriangle size={15} />
              <div>
                <strong>Non-Default Port Active:</strong>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {guide.portOffsetNotices.map((notice, idx) => (
                    <li key={`connect-offset-${idx}`}>{notice}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {isRelayMode && (
            <div
              style={{
                padding: 14,
                borderRadius: 10,
                border: '1px solid var(--accent, #3b82f6)',
                background: 'var(--bg-elevated, rgba(255,255,255,0.03))',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>
                  {joinCodeLabel}{' '}
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)', fontWeight: 400 }}>
                    {connectionMode === 'invite_code'
                      ? '(NAT Punch-Through — no router port forwarding needed)'
                      : '(PlayFab Crossplay Relay — works on PC & Xbox / Game Pass)'}
                  </span>
                </div>
                <div style={{ marginTop: 4 }}>
                  <code className="mono" style={{ fontSize: 16 }}>
                    {liveJoinCode ??
                      (detail.status === 'running'
                        ? 'Waiting for code from server console…'
                        : 'Start the server to generate live code')}
                  </code>
                </div>
              </div>
              {liveJoinCode && (
                <button
                  className="btn btn-primary btn-sm"
                  onClick={() => void handleCopy('joinCode', liveJoinCode, joinCodeLabel)}
                >
                  {copiedKey === 'joinCode' ? <Check size={13} /> : <Copy size={13} />}
                  {copiedKey === 'joinCode' ? 'Copied Code' : `Copy ${joinCodeLabel}`}
                </button>
              )}
            </div>
          )}

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
              gap: 12,
            }}
          >
            {/* WAN / Online Address Card */}
            {connectionMode !== 'invite_code' && (
              <div
                style={{
                  padding: 14,
                  borderRadius: 10,
                  border:
                    addressMode === 'wan'
                      ? '1px solid var(--accent, #3b82f6)'
                      : '1px solid var(--border-subtle, rgba(255,255,255,0.08))',
                  background: 'var(--bg-elevated, rgba(255,255,255,0.02))',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13 }}>
                    <Globe size={14} />{' '}
                    {connectionMode === 'crossplay' ? 'PC Direct Connect (Optional)' : 'Online / Friends (WAN)'}
                  </span>
                  <button
                    className={`btn btn-sm ${addressMode === 'wan' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setAddressMode('wan')}
                  >
                    {addressMode === 'wan' ? 'Using in Steps' : 'Use in Steps'}
                  </button>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <code className="mono" style={{ fontSize: 14, wordBreak: 'break-all' }}>
                    {wanAddress}
                  </code>
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleCopy('wan', wanAddress, 'Online Join Address')}
                  >
                    {copiedKey === 'wan' ? <Check size={13} /> : <Copy size={13} />}
                    {copiedKey === 'wan' ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  Share this address with friends joining over the internet.
                </div>
              </div>
            )}

            {/* LAN / Home Wi-Fi Address Card */}
            <div
              style={{
                padding: 14,
                borderRadius: 10,
                border:
                  addressMode === 'lan'
                    ? '1px solid var(--accent, #3b82f6)'
                    : '1px solid var(--border-subtle, rgba(255,255,255,0.08))',
                background: 'var(--bg-elevated, rgba(255,255,255,0.02))',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13 }}>
                  <Wifi size={14} /> Same Home Wi-Fi (LAN)
                </span>
                {lanAddress && (
                  <button
                    className={`btn btn-sm ${addressMode === 'lan' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setAddressMode('lan')}
                  >
                    {addressMode === 'lan' ? 'Using in Steps' : 'Use in Steps'}
                  </button>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <code className="mono" style={{ fontSize: 14, wordBreak: 'break-all' }}>
                  {lanAddress ?? 'Not detected'}
                </code>
                {lanAddress && (
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleCopy('lan', lanAddress, 'LAN Join Address')}
                  >
                    {copiedKey === 'lan' ? <Check size={13} /> : <Copy size={13} />}
                    {copiedKey === 'lan' ? 'Copied' : 'Copy'}
                  </button>
                )}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                Use this when playing from the same home network (avoids router Hairpin NAT issues).
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Step-by-Step Guide */}
      <section className="panel">
        <div className="panel-header">
          <h3 style={{ margin: 0 }}>
            Step-by-Step Join Instructions (
            {addressMode === 'lan' && lanAddress ? 'Home Wi-Fi / LAN' : 'Online / Friends'})
          </h3>
        </div>
        <div className="panel-body">
          <ol
            style={{
              margin: 0,
              paddingLeft: 22,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              fontSize: 14,
              lineHeight: 1.5,
            }}
          >
            {steps.map((step, idx) => (
              <li key={`step-${idx}`} style={{ paddingLeft: 4 }}>
                {step}
              </li>
            ))}
          </ol>

          {connectionMode !== 'invite_code' && externalPorts.length > 0 && (
            <div style={{ marginTop: 18 }}>
              <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 8, color: 'var(--text-secondary)' }}>
                Required External Ports (Local-only RCON / REST ports are hidden for security)
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {externalPorts.map((p) => (
                  <span
                    key={`port-pill-${p.key}`}
                    className={`badge ${p.exposure === 'optional_query' ? 'badge-starting' : 'badge-running'}`}
                  >
                    {p.label}:{' '}
                    <code className="mono">
                      {p.port}/{p.protocol.toUpperCase()}
                    </code>
                    {p.exposure === 'optional_query' ? ' (Optional)' : ''}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Copyable Discord Message Preview */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h3 style={{ margin: 0 }}>Discord / Chat Message Preview</h3>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
              Ready to paste directly into Discord, Steam Chat, or text messages. Never includes passwords or RCON
              ports.
            </div>
          </div>
          <button
            className="btn btn-secondary"
            onClick={() => void handleCopy('preview', friendInstructionsText, 'Discord join message')}
          >
            {copiedKey === 'preview' ? <Check size={14} /> : <Copy size={14} />}
            {copiedKey === 'preview' ? 'Copied' : 'Copy Message'}
          </button>
        </div>
        <div className="panel-body">
          <pre
            className="mono"
            style={{
              margin: 0,
              padding: 12,
              borderRadius: 8,
              background: 'var(--bg-inset, rgba(0,0,0,0.28))',
              fontSize: 12.5,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              color: 'var(--text-secondary)',
            }}
          >
            {friendInstructionsText}
          </pre>
        </div>
      </section>
    </div>
  );
}
