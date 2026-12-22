import React, { useEffect, useState } from 'react';
import { Code, RefreshCw, RotateCw, Save, Sliders, Sparkles } from 'lucide-react';
import type {
  PalworldDeathPenalty,
  PalworldPresetId,
  PalworldSettingsData,
  PalworldSettingsResponse,
} from '@serverforge/shared';
import { api } from '../../api';
import { ToggleSwitch } from '../ToggleSwitch';
import type { PushToastFn } from '../ToastStack';

interface PalworldSettingsTabProps {
  instanceId: string;
  isRunning: boolean;
  onSaved?: () => void;
  onToast?: PushToastFn;
}

interface SliderRowProps {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  suffix?: string;
  onChange: (next: number) => void;
}

function SliderField({ id, label, value, min, max, step, suffix = 'x', onChange }: SliderRowProps) {
  return (
    <div className="field">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
        <label htmlFor={id} style={{ margin: 0 }}>
          {label}
        </label>
        <span className="mono tabular" style={{ fontSize: 12.5, fontWeight: 600 }}>
          {Number(value.toFixed(2))}
          {suffix}
        </span>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input
          id={id}
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          style={{ flex: 1 }}
          onChange={(e) => onChange(Number(e.target.value))}
        />
        <input
          type="number"
          className="input tabular"
          style={{ width: 78 }}
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => {
            const parsed = Number(e.target.value);
            if (Number.isFinite(parsed)) {
              onChange(Math.min(max, Math.max(min, parsed)));
            }
          }}
        />
      </div>
    </div>
  );
}

export function PalworldSettingsTab({ instanceId, isRunning, onSaved, onToast }: PalworldSettingsTabProps) {
  const [data, setData] = useState<PalworldSettingsResponse | null>(null);
  const [draft, setDraft] = useState<PalworldSettingsData | null>(null);
  const [rawMode, setRawMode] = useState(false);
  const [rawText, setRawText] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadSettings = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getPalworldSettings(instanceId);
      setData(res);
      setDraft(res.settings);
      setRawText(res.rawContent);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load PalWorldSettings.ini');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSettings();
  }, [instanceId]);

  const handleApplyPreset = async (preset: PalworldPresetId) => {
    setSaving(true);
    setError(null);
    try {
      const res = await api.savePalworldSettings(instanceId, { preset });
      setData(res);
      setDraft(res.settings);
      setRawText(res.rawContent);
      onSaved?.();
      onToast?.('success', `Applied "${preset}" Palworld preset to PalWorldSettings.ini.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to apply preset';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async (restartAfterSave: boolean) => {
    if (!draft && !rawMode) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.savePalworldSettings(instanceId, {
        ...(rawMode ? { rawContent: rawText } : { settings: draft! }),
        restartAfterSave,
      });
      setData(res);
      setDraft(res.settings);
      setRawText(res.rawContent);
      onSaved?.();
      onToast?.(
        'success',
        res.restarted ? 'PalWorldSettings.ini saved and server restarted.' : 'PalWorldSettings.ini saved losslessly.'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save PalWorldSettings.ini';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setSaving(false);
    }
  };

  const patch = <K extends keyof PalworldSettingsData>(key: K, value: PalworldSettingsData[K]) => {
    if (!draft) return;
    setDraft({ ...draft, [key]: value });
  };

  return (
    <div className="card">
      <div className="section-header" style={{ marginBottom: 14 }}>
        <div>
          <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
            <Sliders size={16} /> PalWorldSettings.ini Visual Editor
          </h3>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            Lossless single-line <code>OptionSettings=(...)</code> editor — preserves{' '}
            <strong>{data?.preservedKeyCount ?? 0}</strong> additional/unknown keys and server credentials untouched.
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className={`btn btn-sm ${rawMode ? 'btn-primary' : ''}`}
            onClick={() => setRawMode((prev) => !prev)}
            disabled={loading || saving}
          >
            <Code size={14} /> {rawMode ? 'Visual Editor' : 'Raw INI'}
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

      {!rawMode && data && (
        <div
          style={{
            marginBottom: 18,
            padding: 12,
            borderRadius: 10,
            background: 'var(--bg-elevated)',
            border: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <Sparkles size={15} />
            <strong>Quick Difficulty Presets:</strong>
          </div>
          <div className="btn-row">
            {data.presets.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="btn btn-sm"
                title={preset.description}
                disabled={saving}
                onClick={() => void handleApplyPreset(preset.id)}
              >
                {preset.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {loading && !draft ? (
        <p className="muted">Loading PalWorldSettings.ini...</p>
      ) : rawMode ? (
        <div>
          <textarea
            className="input"
            rows={18}
            style={{ width: '100%', fontFamily: 'monospace', fontSize: 12 }}
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            spellCheck={false}
          />
          <p className="muted" style={{ fontSize: 12, marginTop: 6 }}>
            File path: <code>{data?.filePath}</code>
          </p>
        </div>
      ) : draft ? (
        <div style={{ display: 'grid', gap: 22 }}>
          {/* Group 1: Rates */}
          <section>
            <h4 style={{ margin: '0 0 10px' }}>Rates (XP, Capture, Drops &amp; Gathering)</h4>
            <div className="form-grid">
              <SliderField
                id="pal-exp"
                label="XP Multiplier"
                value={draft.ExpRate}
                min={0.1}
                max={20}
                step={0.1}
                onChange={(v) => patch('ExpRate', v)}
              />
              <SliderField
                id="pal-cap"
                label="Pal Capture Rate"
                value={draft.PalCaptureRate}
                min={0.1}
                max={10}
                step={0.1}
                onChange={(v) => patch('PalCaptureRate', v)}
              />
              <SliderField
                id="pal-spawn"
                label="Pal Spawn Density"
                value={draft.PalSpawnNumRate}
                min={0.5}
                max={5}
                step={0.1}
                onChange={(v) => patch('PalSpawnNumRate', v)}
              />
              <SliderField
                id="pal-drop"
                label="Gather / Collection Drop Rate"
                value={draft.CollectionDropRate}
                min={0.5}
                max={10}
                step={0.1}
                onChange={(v) => patch('CollectionDropRate', v)}
              />
              <SliderField
                id="pal-nodehp"
                label="Resource Node HP"
                value={draft.CollectionObjectHpRate}
                min={0.5}
                max={5}
                step={0.1}
                onChange={(v) => patch('CollectionObjectHpRate', v)}
              />
              <SliderField
                id="pal-enemydrop"
                label="Enemy Item Drop Rate"
                value={draft.EnemyDropItemRate}
                min={0.5}
                max={10}
                step={0.1}
                onChange={(v) => patch('EnemyDropItemRate', v)}
              />
              <SliderField
                id="pal-work"
                label="Pal Work Speed"
                value={draft.WorkSpeedRate}
                min={0.1}
                max={10}
                step={0.1}
                onChange={(v) => patch('WorkSpeedRate', v)}
              />
            </div>
          </section>

          {/* Group 2: World & Survival */}
          <section style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 16 }}>
            <h4 style={{ margin: '0 0 10px' }}>World &amp; Survival</h4>
            <div className="form-grid">
              <SliderField
                id="pal-day"
                label="Daytime Speed"
                value={draft.DayTimeSpeedRate}
                min={0.1}
                max={5}
                step={0.1}
                onChange={(v) => patch('DayTimeSpeedRate', v)}
              />
              <SliderField
                id="pal-night"
                label="Nighttime Speed"
                value={draft.NightTimeSpeedRate}
                min={0.1}
                max={5}
                step={0.1}
                onChange={(v) => patch('NightTimeSpeedRate', v)}
              />
              <SliderField
                id="pal-pstam"
                label="Player Stamina Drain"
                value={draft.PlayerStaminaDecreaceRate}
                min={0.1}
                max={5}
                step={0.1}
                onChange={(v) => patch('PlayerStaminaDecreaceRate', v)}
              />
              <SliderField
                id="pal-phung"
                label="Player Hunger Drain"
                value={draft.PlayerStomachDecreaceRate}
                min={0.1}
                max={5}
                step={0.1}
                onChange={(v) => patch('PlayerStomachDecreaceRate', v)}
              />
              <SliderField
                id="pal-palstam"
                label="Pal Stamina Drain"
                value={draft.PalStaminaDecreaceRate}
                min={0.1}
                max={5}
                step={0.1}
                onChange={(v) => patch('PalStaminaDecreaceRate', v)}
              />
              <SliderField
                id="pal-palhung"
                label="Pal Hunger Drain"
                value={draft.PalStomachDecreaceRate}
                min={0.1}
                max={5}
                step={0.1}
                onChange={(v) => patch('PalStomachDecreaceRate', v)}
              />
              <div className="field">
                <label htmlFor="pal-death">Death Penalty</label>
                <select
                  id="pal-death"
                  className="input"
                  value={draft.DeathPenalty}
                  onChange={(e) => patch('DeathPenalty', e.target.value as PalworldDeathPenalty)}
                >
                  <option value="None">None (Keep Everything)</option>
                  <option value="Item">Drop Items Only</option>
                  <option value="ItemAndEquipment">Drop Items &amp; Equipment</option>
                  <option value="All">Drop All (Items, Equipment &amp; Pals)</option>
                </select>
              </div>
            </div>
          </section>

          {/* Group 3: Bases & Breeding */}
          <section style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 16 }}>
            <h4 style={{ margin: '0 0 10px' }}>Bases &amp; Breeding</h4>
            <div className="form-grid">
              <SliderField
                id="pal-egg"
                label="Massive Egg Hatching Time"
                value={draft.PalEggDefaultHatchingTime}
                min={0}
                max={240}
                step={0.5}
                suffix="h"
                onChange={(v) => patch('PalEggDefaultHatchingTime', v)}
              />
              <SliderField
                id="pal-deter"
                label="Structure Deterioration Rate"
                value={draft.BuildObjectDeteriorationDamageRate}
                min={0}
                max={10}
                step={0.1}
                onChange={(v) => patch('BuildObjectDeteriorationDamageRate', v)}
              />
              <div className="field">
                <label htmlFor="pal-base-guild">Max Bases per Guild (1–10)</label>
                <input
                  id="pal-base-guild"
                  type="number"
                  className="input tabular"
                  min={1}
                  max={10}
                  value={draft.BaseCampMaxNumInGuild}
                  onChange={(e) =>
                    patch('BaseCampMaxNumInGuild', Math.max(1, Math.min(10, Number(e.target.value) || 4)))
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="pal-base-workers">Max Working Pals per Base (1–50)</label>
                <input
                  id="pal-base-workers"
                  type="number"
                  className="input tabular"
                  min={1}
                  max={50}
                  value={draft.BaseCampWorkerMaxNum}
                  onChange={(e) =>
                    patch('BaseCampWorkerMaxNum', Math.max(1, Math.min(50, Number(e.target.value) || 15)))
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="pal-base-max">Max Total Bases on Server</label>
                <input
                  id="pal-base-max"
                  type="number"
                  className="input tabular"
                  min={1}
                  max={1024}
                  value={draft.BaseCampMaxNum}
                  onChange={(e) => patch('BaseCampMaxNum', Math.max(1, Math.min(1024, Number(e.target.value) || 128)))}
                />
              </div>
              <div className="field">
                <label htmlFor="pal-drop-max">Max Dropped World Items</label>
                <input
                  id="pal-drop-max"
                  type="number"
                  className="input tabular"
                  min={100}
                  max={10000}
                  step={100}
                  value={draft.DropItemMaxNum}
                  onChange={(e) =>
                    patch('DropItemMaxNum', Math.max(100, Math.min(10000, Number(e.target.value) || 3000)))
                  }
                />
              </div>
            </div>
          </section>

          {/* Group 4: Raids & PvP */}
          <section style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 16 }}>
            <h4 style={{ margin: '0 0 10px' }}>Raids, PvP &amp; Guild Rules</h4>
            <div className="form-grid" style={{ marginBottom: 12 }}>
              <div className="field">
                <label htmlFor="pal-guild-max">Max Players per Guild</label>
                <input
                  id="pal-guild-max"
                  type="number"
                  className="input tabular"
                  min={1}
                  max={100}
                  value={draft.GuildPlayerMaxNum}
                  onChange={(e) => patch('GuildPlayerMaxNum', Math.max(1, Math.min(100, Number(e.target.value) || 20)))}
                />
              </div>
            </div>
            <div className="form-grid">
              <ToggleSwitch
                checked={draft.bEnableInvaderEnemy}
                onChange={(v) => patch('bEnableInvaderEnemy', v)}
                label="Enable Base Raids (Invaders)"
                description="Periodic NPC and Pal raid events attacking player bases."
              />
              <ToggleSwitch checked={draft.bIsPvP} onChange={(v) => patch('bIsPvP', v)} label="Enable PvP Mode" />
              <ToggleSwitch
                checked={draft.bEnablePlayerToPlayerDamage}
                onChange={(v) => patch('bEnablePlayerToPlayerDamage', v)}
                label="Player-to-Player Damage"
              />
              <ToggleSwitch
                checked={draft.bEnableFriendlyFire}
                onChange={(v) => patch('bEnableFriendlyFire', v)}
                label="Guild Friendly Fire"
              />
              <ToggleSwitch
                checked={draft.bEnableFastTravel}
                onChange={(v) => patch('bEnableFastTravel', v)}
                label="Enable Fast Travel"
              />
              <ToggleSwitch
                checked={draft.bExistPlayerAfterLogout}
                onChange={(v) => patch('bExistPlayerAfterLogout', v)}
                label="Keep Sleeping Bodies After Logout"
              />
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
