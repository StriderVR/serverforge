import React, { useEffect, useState } from 'react';
import { Ban, Megaphone, Power, RefreshCw, Save, UserMinus, Users } from 'lucide-react';
import type { PalworldLiveStatusResponse } from '@serverforge/shared';
import { api } from '../../api';
import type { ConfirmDialogOptions } from '../ConfirmModal';
import type { PushToastFn } from '../ToastStack';

interface PalworldLiveTabProps {
  instanceId: string;
  isRunning: boolean;
  onChanged?: () => void;
  onConfirm?: (opts: ConfirmDialogOptions) => Promise<boolean>;
  onToast?: PushToastFn;
}

export function PalworldLiveTab({ instanceId, isRunning, onChanged, onConfirm, onToast }: PalworldLiveTabProps) {
  const [live, setLive] = useState<PalworldLiveStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [broadcastMsg, setBroadcastMsg] = useState('');
  const [shutdownSeconds, setShutdownSeconds] = useState(30);
  const [shutdownMsg, setShutdownMsg] = useState('Server restarting soon — please reach a safe spot.');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadLive = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getPalworldLive(instanceId);
      setLive(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to query Palworld REST API');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadLive();
  }, [instanceId, isRunning]);

  const handleAnnounce = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = broadcastMsg.trim();
    if (!clean) return;
    setBusyAction('announce');
    setError(null);
    try {
      await api.announcePalworld(instanceId, clean);
      setBroadcastMsg('');
      onToast?.('success', 'In-game announcement broadcasted to all players.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Broadcast failed';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveWorld = async () => {
    setBusyAction('save');
    setError(null);
    try {
      await api.savePalworldWorld(instanceId);
      onToast?.('success', 'Palworld world saved cleanly via REST API.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Manual save failed';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleShutdown = async () => {
    const ok = onConfirm
      ? await onConfirm({
          title: 'Initiate Countdown Shutdown?',
          message: `This will save the world and broadcast a ${shutdownSeconds}-second shutdown countdown to connected Palworld players.`,
          confirmLabel: `Save & Shut Down (${shutdownSeconds}s)`,
          tone: 'danger',
        })
      : true;
    if (!ok) return;

    setBusyAction('shutdown');
    setError(null);
    try {
      await api.shutdownPalworld(instanceId, shutdownSeconds, shutdownMsg.trim() || undefined);
      onChanged?.();
      onToast?.('success', `Initiated ${shutdownSeconds}s Palworld graceful shutdown countdown.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Graceful shutdown failed';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleModerate = async (kind: 'kick' | 'ban', userId: string, playerName: string) => {
    const ok = onConfirm
      ? await onConfirm({
          title: kind === 'ban' ? `Ban ${playerName}?` : `Kick ${playerName}?`,
          message:
            kind === 'ban'
              ? `Banning ${playerName} (${userId}) will disconnect them and prevent them from rejoining until unbanned.`
              : `Disconnect ${playerName} (${userId}) from the server.`,
          confirmLabel: kind === 'ban' ? 'Ban Player' : 'Kick Player',
          tone: kind === 'ban' ? 'danger' : 'primary',
        })
      : true;
    if (!ok) return;

    setBusyAction(`${kind}:${userId}`);
    setError(null);
    try {
      if (kind === 'kick') {
        await api.kickPalworldPlayer(instanceId, userId, 'Kicked by ServerForge admin');
        onToast?.('success', `Kicked ${playerName}.`);
      } else {
        await api.banPalworldPlayer(instanceId, userId, 'Banned by ServerForge admin');
        onToast?.('success', `Banned ${playerName}.`);
      }
      await loadLive();
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Failed to ${kind} player`;
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {error && <div className="alert alert-danger">{error}</div>}

      {/* Header & Live Actions */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 14 }}>
          <div>
            <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Users size={16} /> Palworld Live REST API Controls
            </h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              Connected over local loopback <span className="mono">127.0.0.1:{live?.restPort ?? 8212}</span> (never
              exposed externally).
            </p>
          </div>
          <div className="btn-row">
            <span className={`badge ${live?.online ? 'badge-running' : 'badge-stopped'}`}>
              {live?.online
                ? `REST Online${live.serverInfo?.version ? ` (v${live.serverInfo.version})` : ''}`
                : 'REST Offline'}
            </span>
            <button type="button" className="btn btn-sm" onClick={() => void loadLive()} disabled={loading}>
              <RefreshCw size={14} /> Refresh
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!live?.online || busyAction !== null}
              onClick={() => void handleSaveWorld()}
            >
              <Save size={14} /> {busyAction === 'save' ? 'Saving...' : 'Save World Now'}
            </button>
          </div>
        </div>

        {live?.error && (
          <div className="alert alert-info" style={{ marginBottom: 14, fontSize: 12.5 }}>
            {live.error}
          </div>
        )}

        {/* Live Player Roster */}
        <h4 style={{ margin: '0 0 10px' }}>Connected Players ({live?.players.length ?? 0})</h4>
        {loading && !live ? (
          <p className="muted">Querying /v1/api/players...</p>
        ) : (live?.players.length ?? 0) === 0 ? (
          <div
            style={{
              padding: 18,
              borderRadius: 8,
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-elevated)',
              fontSize: 13,
            }}
            className="muted"
          >
            {live?.online ? 'No players currently connected.' : 'Start the Palworld server to view connected players.'}
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>SteamID / UserID</th>
                  <th>PlayerUID</th>
                  <th>Level</th>
                  <th>Ping</th>
                  <th style={{ textAlign: 'right' }}>Moderation</th>
                </tr>
              </thead>
              <tbody>
                {live!.players.map((p) => (
                  <tr key={p.userId || p.playerId || p.name}>
                    <td>
                      <strong>{p.name}</strong>
                      {p.accountName && p.accountName !== p.name && (
                        <span className="muted" style={{ fontSize: 11.5, marginLeft: 6 }}>
                          ({p.accountName})
                        </span>
                      )}
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {p.userId || '—'}
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {p.playerId || '—'}
                    </td>
                    <td className="tabular">{p.level}</td>
                    <td className="tabular">{Math.round(p.ping)} ms</td>
                    <td style={{ textAlign: 'right' }}>
                      <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={!p.userId || busyAction !== null}
                          onClick={() => void handleModerate('kick', p.userId, p.name)}
                        >
                          <UserMinus size={12} /> Kick
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={!p.userId || busyAction !== null}
                          onClick={() => void handleModerate('ban', p.userId, p.name)}
                        >
                          <Ban size={12} /> Ban
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Broadcast & Countdown Shutdown */}
      <div className="form-grid">
        <form className="card" onSubmit={handleAnnounce}>
          <h4 style={{ margin: '0 0 8px', display: 'flex', alignItems: 'center', gap: 6 }}>
            <Megaphone size={15} /> In-Game Broadcast
          </h4>
          <p className="muted" style={{ margin: '0 0 12px', fontSize: 12.5 }}>
            Displays a server-wide banner to all connected Palworld players via <code>/v1/api/announce</code>.
          </p>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="input"
              placeholder="e.g. Boss raid starting in 5 minutes!"
              value={broadcastMsg}
              onChange={(e) => setBroadcastMsg(e.target.value)}
              disabled={!live?.online || busyAction !== null}
            />
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={!live?.online || busyAction !== null || !broadcastMsg.trim()}
            >
              Send
            </button>
          </div>
        </form>

        <div className="card">
          <h4 style={{ margin: '0 0 8px', display: 'flex', alignItems: 'center', gap: 6 }}>
            <Power size={15} /> Graceful Countdown Shutdown
          </h4>
          <p className="muted" style={{ margin: '0 0 12px', fontSize: 12.5 }}>
            Saves the world and warns online players before cleanly stopping via <code>/v1/api/shutdown</code>.
          </p>
          <div style={{ display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="number"
                className="input tabular"
                style={{ width: 92 }}
                min={1}
                max={300}
                value={shutdownSeconds}
                onChange={(e) => setShutdownSeconds(Math.max(1, Math.min(300, Number(e.target.value) || 30)))}
                disabled={!live?.online || busyAction !== null}
              />
              <input
                className="input"
                placeholder="Shutdown notice message"
                value={shutdownMsg}
                onChange={(e) => setShutdownMsg(e.target.value)}
                disabled={!live?.online || busyAction !== null}
              />
            </div>
            <div>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={!live?.online || busyAction !== null}
                onClick={() => void handleShutdown()}
              >
                <Power size={13} />{' '}
                {busyAction === 'shutdown' ? 'Sending...' : `Save & Shut Down in ${shutdownSeconds}s`}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
