import React, { useEffect, useState } from 'react';
import { Code, Plus, RefreshCw, RotateCw, Save, X } from 'lucide-react';
import type { FactorioServerSettingsData, FactorioServerSettingsResponse } from '@serverforge/shared';
import { api } from '../../api';
import { ToggleSwitch } from '../ToggleSwitch';
import type { PushToastFn } from '../ToastStack';

interface FactorioSettingsTabProps {
  instanceId: string;
  isRunning: boolean;
  onSaved?: () => void;
  onToast?: PushToastFn;
}

export function FactorioSettingsTab({ instanceId, isRunning, onSaved, onToast }: FactorioSettingsTabProps) {
  const [data, setData] = useState<FactorioServerSettingsResponse | null>(null);
  const [draft, setDraft] = useState<FactorioServerSettingsData | null>(null);
  const [rawMode, setRawMode] = useState(false);
  const [rawText, setRawText] = useState('');
  const [adminInput, setAdminInput] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadSettings = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getFactorioSettings(instanceId);
      setData(res);
      setDraft(res.settings);
      setTagsText(res.settings.tags.join(', '));
      setRawText(res.rawContent);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load server-settings.json');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSettings();
  }, [instanceId]);

  const handleSave = async (restartAfterSave: boolean) => {
    if (!draft && !rawMode) return;
    setSaving(true);
    setError(null);
    try {
      const nextTags = tagsText
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const res = await api.saveFactorioSettings(instanceId, {
        ...(rawMode ? { rawContent: rawText } : { settings: { ...draft!, tags: nextTags } }),
        restartAfterSave,
      });
      setData(res);
      setDraft(res.settings);
      setTagsText(res.settings.tags.join(', '));
      setRawText(res.rawContent);
      onSaved?.();
      onToast?.(
        'success',
        res.restarted ? 'Factorio settings saved and server restarted.' : 'Factorio server-settings.json saved.'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save server-settings.json';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setSaving(false);
    }
  };

  const addAdmin = () => {
    if (!draft) return;
    const clean = adminInput.trim();
    if (!clean) return;
    if (!draft.admins.includes(clean)) {
      setDraft({ ...draft, admins: [...draft.admins, clean] });
    }
    setAdminInput('');
  };

  const removeAdmin = (username: string) => {
    if (!draft) return;
    setDraft({ ...draft, admins: draft.admins.filter((a) => a !== username) });
  };

  return (
    <div className="card">
      <div className="section-header" style={{ marginBottom: 14 }}>
        <div>
          <h3 style={{ margin: 0 }}>Factorio Server Settings</h3>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            Visual editor for <code>server-settings.json</code>. Unknown fields and your Factorio token are preserved
            automatically.
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className={`btn btn-sm ${rawMode ? 'btn-primary' : ''}`}
            onClick={() => setRawMode((prev) => !prev)}
            disabled={loading || saving}
          >
            <Code size={14} /> {rawMode ? 'Visual Editor' : 'Raw JSON'}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void loadSettings()} disabled={loading || saving}>
            <RefreshCw size={14} /> Refresh
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void handleSave(false)}
            disabled={loading || saving || !draft}
          >
            <Save size={14} /> {saving ? 'Saving...' : 'Save Settings'}
          </button>
          {isRunning && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleSave(true)}
              disabled={loading || saving || !draft}
            >
              <RotateCw size={14} /> Save &amp; Restart
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="alert alert-danger" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}

      {loading && !draft ? (
        <p className="muted">Loading server-settings.json...</p>
      ) : rawMode ? (
        <div>
          <textarea
            className="input"
            rows={20}
            style={{ width: '100%', fontFamily: 'monospace', fontSize: 12 }}
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            spellCheck={false}
          />
        </div>
      ) : draft ? (
        <div style={{ display: 'grid', gap: 18 }}>
          {/* Identity & Visibility */}
          <div className="subcard" style={{ padding: 14, borderRadius: 10, border: '1px solid var(--border)' }}>
            <h4 style={{ margin: '0 0 12px' }}>Server Identity &amp; Visibility</h4>
            <div
              className="form-grid"
              style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12 }}
            >
              <div className="form-group">
                <label>Server Name</label>
                <input
                  className="input"
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </div>
              <div className="form-group">
                <label>Game Password (leave blank for none)</label>
                <input
                  className="input"
                  type="password"
                  value={draft.game_password}
                  onChange={(e) => setDraft({ ...draft, game_password: e.target.value })}
                  placeholder="Optional join password"
                />
              </div>
              <div className="form-group">
                <label>Max Players (0 = unlimited)</label>
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={65535}
                  value={draft.max_players}
                  onChange={(e) => setDraft({ ...draft, max_players: Math.max(0, Number(e.target.value) || 0) })}
                />
              </div>
              <div className="form-group">
                <label>Tags (comma-separated)</label>
                <input
                  className="input"
                  value={tagsText}
                  onChange={(e) => setTagsText(e.target.value)}
                  placeholder="serverforge, coop, space-age"
                />
              </div>
            </div>
            <div className="form-group" style={{ marginTop: 10 }}>
              <label>Description</label>
              <input
                className="input"
                value={draft.description}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              />
            </div>
            <div style={{ display: 'grid', gap: 10, marginTop: 12 }}>
              <ToggleSwitch
                checked={draft.visibility.lan}
                label="Visible on Local Network (Browse LAN Games)"
                description="Advertises the server on your home LAN so players on the same Wi-Fi/router see it automatically."
                onChange={(checked) => setDraft({ ...draft, visibility: { ...draft.visibility, lan: checked } })}
              />
              <ToggleSwitch
                checked={draft.visibility.public}
                label="List on Public Factorio Server Browser"
                description="Requires a Factorio.com Username & Auth Token configured on this server."
                onChange={(checked) => setDraft({ ...draft, visibility: { ...draft.visibility, public: checked } })}
              />
              <ToggleSwitch
                checked={draft.require_user_verification}
                label="Verify Player Factorio Accounts"
                description="Recommended. Ensures players own a valid Factorio account before joining."
                onChange={(checked) => setDraft({ ...draft, require_user_verification: checked })}
              />
            </div>
          </div>

          {/* Saving & Lifecycle */}
          <div className="subcard" style={{ padding: 14, borderRadius: 10, border: '1px solid var(--border)' }}>
            <h4 style={{ margin: '0 0 12px' }}>Autosaves, Pause &amp; AFK Policy</h4>
            <div
              className="form-grid"
              style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}
            >
              <div className="form-group">
                <label>Autosave Interval (minutes, 0 = off)</label>
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={1440}
                  value={draft.autosave_interval}
                  onChange={(e) => setDraft({ ...draft, autosave_interval: Math.max(0, Number(e.target.value) || 0) })}
                />
              </div>
              <div className="form-group">
                <label>Autosave Slots</label>
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={50}
                  value={draft.autosave_slots}
                  onChange={(e) => setDraft({ ...draft, autosave_slots: Math.max(1, Number(e.target.value) || 1) })}
                />
              </div>
              <div className="form-group">
                <label>AFK Auto-Kick (minutes, 0 = disabled)</label>
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={1440}
                  value={draft.afk_autokick_interval}
                  onChange={(e) =>
                    setDraft({ ...draft, afk_autokick_interval: Math.max(0, Number(e.target.value) || 0) })
                  }
                />
              </div>
              <div className="form-group">
                <label>Max Upload Speed (KB/s, 0 = unlimited)</label>
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={1000000}
                  value={draft.max_upload_in_kilobytes_per_second}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      max_upload_in_kilobytes_per_second: Math.max(0, Number(e.target.value) || 0),
                    })
                  }
                />
              </div>
            </div>
            <div style={{ display: 'grid', gap: 10, marginTop: 12 }}>
              <ToggleSwitch
                checked={draft.auto_pause}
                label="Auto-Pause When Empty"
                description="Pauses simulation when no players are connected so biters don't attack an empty factory."
                onChange={(checked) => setDraft({ ...draft, auto_pause: checked })}
              />
              <ToggleSwitch
                checked={draft.only_admins_can_pause_the_game}
                label="Only Admins Can Manually Pause"
                onChange={(checked) => setDraft({ ...draft, only_admins_can_pause_the_game: checked })}
              />
              <ToggleSwitch
                checked={draft.autosave_only_on_server}
                label="Autosave Only on Server"
                description="Prevents clients from saving extra copies during server autosaves."
                onChange={(checked) => setDraft({ ...draft, autosave_only_on_server: checked })}
              />
              <ToggleSwitch
                checked={draft.non_blocking_saving}
                label="Non-Blocking Saving (Linux / WSL2)"
                description="Forks a background process to write autosaves without freezing gameplay."
                onChange={(checked) => setDraft({ ...draft, non_blocking_saving: checked })}
              />
            </div>
          </div>

          {/* Admins */}
          <div className="subcard" style={{ padding: 14, borderRadius: 10, border: '1px solid var(--border)' }}>
            <h4 style={{ margin: '0 0 8px' }}>Server Admins</h4>
            <p className="muted" style={{ margin: '0 0 10px', fontSize: 13 }}>
              Factorio usernames listed here automatically receive in-game admin privileges when they join.
            </p>
            <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
              <input
                className="input"
                style={{ flex: 1, maxWidth: 320 }}
                placeholder="Factorio username..."
                value={adminInput}
                onChange={(e) => setAdminInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addAdmin();
                  }
                }}
              />
              <button type="button" className="btn btn-sm" onClick={addAdmin}>
                <Plus size={14} /> Add Admin
              </button>
            </div>
            {draft.admins.length === 0 ? (
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                No admins configured yet.
              </p>
            ) : (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {draft.admins.map((admin) => (
                  <span
                    key={admin}
                    className="badge"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px' }}
                  >
                    {admin}
                    <button
                      type="button"
                      onClick={() => removeAdmin(admin)}
                      aria-label={`Remove admin ${admin}`}
                      style={{
                        background: 'none',
                        border: 'none',
                        color: 'inherit',
                        cursor: 'pointer',
                        padding: 0,
                        display: 'inline-flex',
                      }}
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {data && !data.exists && (
        <p className="muted" style={{ marginTop: 12, fontSize: 12 }}>
          <code>server-settings.json</code> has not been written yet — clicking <strong>Save Settings</strong> will
          create it now.
        </p>
      )}
    </div>
  );
}
