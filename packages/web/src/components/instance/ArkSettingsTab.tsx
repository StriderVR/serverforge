import React, { useEffect, useState } from 'react';
import { Globe, Link2, RefreshCw, RotateCw, Save, ShieldCheck, Sliders, Sparkles } from 'lucide-react';
import type { ArkClusterSummary, ArkPresetId, ArkSettingsData, ArkSettingsResponse } from '@serverforge/shared';
import { api } from '../../api';
import { ToggleSwitch } from '../ToggleSwitch';
import type { PushToastFn } from '../ToastStack';

interface ArkSettingsTabProps {
  instanceId: string;
  isRunning: boolean;
  onSaved?: () => void;
  onToast?: PushToastFn;
}

interface ArkSliderProps {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  suffix?: string;
  onChange: (next: number) => void;
}

function ArkSlider({ id, label, value, min, max, step, suffix = 'x', onChange }: ArkSliderProps) {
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

export function ArkSettingsTab({ instanceId, isRunning, onSaved, onToast }: ArkSettingsTabProps) {
  const [data, setData] = useState<ArkSettingsResponse | null>(null);
  const [draft, setDraft] = useState<ArkSettingsData | null>(null);
  const [clusters, setClusters] = useState<ArkClusterSummary[]>([]);
  const [mapSelection, setMapSelection] = useState('TheIsland_WP');
  const [customMap, setCustomMap] = useState('');
  const [useCustomMap, setUseCustomMap] = useState(false);
  const [clusterId, setClusterId] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const [res, clusterRes] = await Promise.all([api.getArkSettings(instanceId), api.getArkClusters(instanceId)]);
      setData(res);
      setDraft(res.settings);
      setClusters(clusterRes.clusters);
      const isOfficial = res.officialMaps.includes(res.map);
      setUseCustomMap(!isOfficial);
      setMapSelection(isOfficial ? res.map : '__custom__');
      setCustomMap(isOfficial ? '' : res.map);
      setClusterId(res.clusterId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load ARK: ASA settings');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, [instanceId]);

  const effectiveMap = useCustomMap ? customMap.trim() || 'TheIsland_WP' : mapSelection;

  const handleSave = async (restartAfterSave: boolean, preset?: ArkPresetId) => {
    if (!draft && !preset) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.saveArkSettings(instanceId, {
        ...(preset ? { preset } : { settings: draft! }),
        map: effectiveMap,
        clusterId: clusterId.trim(),
        restartAfterSave,
      });
      setData(res);
      setDraft(res.settings);
      setClusterId(res.clusterId);
      const clusterRes = await api.getArkClusters(instanceId).catch(() => null);
      if (clusterRes) setClusters(clusterRes.clusters);
      onSaved?.();
      onToast?.(
        'success',
        preset
          ? `Applied "${preset.replace(/_/g, ' ')}" preset to GameUserSettings.ini & Game.ini.`
          : res.restarted
            ? 'ARK: ASA settings, map & cluster saved and server restarted.'
            : 'ARK: ASA settings, map & cluster saved.'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save ARK: ASA settings';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setSaving(false);
    }
  };

  const patch = <K extends keyof ArkSettingsData>(key: K, value: ArkSettingsData[K]) => {
    if (!draft) return;
    setDraft({ ...draft, [key]: value });
  };

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {error && <div className="alert alert-danger">{error}</div>}

      {/* 1. Map Switcher & Local Multi-Server Cluster Linking (#126) */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 14 }}>
          <div>
            <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Globe size={16} /> Map Switcher &amp; Local Cluster Linking
            </h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              Switch official or custom ARK: ASA maps and optionally link multiple local ARK servers via a shared{' '}
              <code>-ClusterDirOverride</code> folder so players can transfer characters and dinos at Obelisks.
            </p>
          </div>
          <div className="btn-row">
            <button type="button" className="btn btn-sm" onClick={() => void loadAll()} disabled={loading || saving}>
              <RefreshCw size={14} /> Refresh
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={loading || saving || !draft}
              onClick={() => void handleSave(false)}
            >
              <Save size={14} /> {saving ? 'Saving...' : 'Save All'}
            </button>
            {isRunning && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={loading || saving || !draft}
                onClick={() => void handleSave(true)}
              >
                <RotateCw size={14} /> Save &amp; Restart
              </button>
            )}
          </div>
        </div>

        <div className="form-grid">
          <div className="field">
            <label htmlFor="ark-map-select">Active Map</label>
            <select
              id="ark-map-select"
              className="input"
              value={useCustomMap ? '__custom__' : mapSelection}
              onChange={(e) => {
                if (e.target.value === '__custom__') {
                  setUseCustomMap(true);
                } else {
                  setUseCustomMap(false);
                  setMapSelection(e.target.value);
                }
              }}
            >
              {(
                data?.officialMaps ?? [
                  'TheIsland_WP',
                  'ScorchedEarth_WP',
                  'TheCenter_WP',
                  'Aberration_WP',
                  'Extinction_WP',
                  'Ragnarok_WP',
                  'Astraeos_WP',
                ]
              ).map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
              <option value="__custom__">Custom Mod Map...</option>
            </select>
          </div>

          {useCustomMap && (
            <div className="field">
              <label htmlFor="ark-custom-map">Custom Map Identifier</label>
              <input
                id="ark-custom-map"
                className="input mono"
                placeholder="e.g. Svartalfheim_WP"
                value={customMap}
                onChange={(e) => setCustomMap(e.target.value)}
              />
            </div>
          )}

          <div className="field">
            <label htmlFor="ark-cluster-id">
              <Link2 size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
              Local Cluster ID (optional)
            </label>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                id="ark-cluster-id"
                className="input mono"
                placeholder="e.g. friends-cluster (leave blank to unlink)"
                value={clusterId}
                onChange={(e) => setClusterId(e.target.value)}
              />
              {clusterId && (
                <button type="button" className="btn btn-sm" onClick={() => setClusterId('')}>
                  Clear
                </button>
              )}
            </div>
          </div>
        </div>

        {clusters.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>
              Existing Local ARK Clusters (click to join):
            </div>
            <div className="btn-row" style={{ flexWrap: 'wrap' }}>
              {clusters.map((c) => (
                <button
                  key={c.clusterId}
                  type="button"
                  className={`btn btn-sm ${clusterId === c.clusterId ? 'btn-primary' : ''}`}
                  onClick={() => setClusterId(c.clusterId)}
                  title={`Shared directory: ${c.clusterDir}`}
                >
                  <Link2 size={12} /> {c.clusterId} ({c.instances.length} server{c.instances.length === 1 ? '' : 's'})
                </button>
              ))}
            </div>
          </div>
        )}

        {data?.clusterDir && (
          <div className="muted" style={{ fontSize: 12, marginTop: 10 }}>
            Shared Cluster Folder: <code style={{ fontSize: 11.5 }}>{data.clusterDir}</code>
          </div>
        )}
      </div>

      {/* 2. Visual Rates & Rules Editor (GameUserSettings.ini / Game.ini) (#124) */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 14 }}>
          <div>
            <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Sliders size={16} /> Rates &amp; Rules Editor (GameUserSettings.ini &amp; Game.ini)
            </h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              Comment- and section-preserving Unreal INI editor — all custom &amp; third-party mod sections remain
              untouched.
            </p>
          </div>
        </div>

        {data && data.preservedCustomSections.length > 0 && (
          <div
            className="alert alert-info"
            style={{ marginBottom: 14, display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}
          >
            <ShieldCheck size={15} />
            <span>
              Preserving {data.preservedCustomSections.length} custom/mod INI section(s):{' '}
              <code>{data.preservedCustomSections.join(', ')}</code>
            </span>
          </div>
        )}

        {data && (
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
              <strong>Starter Rate Presets:</strong>
            </div>
            <div className="btn-row">
              {data.presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="btn btn-sm"
                  title={preset.description}
                  disabled={saving}
                  onClick={() => void handleSave(false, preset.id)}
                >
                  {preset.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {loading && !draft ? (
          <p className="muted">Loading ARK: ASA INI files...</p>
        ) : draft ? (
          <div style={{ display: 'grid', gap: 22 }}>
            {/* Core Multipliers */}
            <section>
              <h4 style={{ margin: '0 0 10px' }}>Core Multipliers (GameUserSettings.ini)</h4>
              <div className="form-grid">
                <ArkSlider
                  id="ark-harvest"
                  label="Harvest Amount"
                  value={draft.HarvestAmountMultiplier}
                  min={0.1}
                  max={50}
                  step={0.5}
                  onChange={(v) => patch('HarvestAmountMultiplier', v)}
                />
                <ArkSlider
                  id="ark-taming"
                  label="Taming Speed"
                  value={draft.TamingSpeedMultiplier}
                  min={0.1}
                  max={50}
                  step={0.5}
                  onChange={(v) => patch('TamingSpeedMultiplier', v)}
                />
                <ArkSlider
                  id="ark-xp"
                  label="XP Multiplier"
                  value={draft.XPMultiplier}
                  min={0.1}
                  max={50}
                  step={0.5}
                  onChange={(v) => patch('XPMultiplier', v)}
                />
                <ArkSlider
                  id="ark-diff"
                  label="Difficulty Offset"
                  value={draft.DifficultyOffset}
                  min={0.1}
                  max={5}
                  step={0.1}
                  suffix=""
                  onChange={(v) => patch('DifficultyOffset', v)}
                />
                <ArkSlider
                  id="ark-overdiff"
                  label="Official Difficulty (Max Wild Level = 30x)"
                  value={draft.OverrideOfficialDifficulty}
                  min={1}
                  max={20}
                  step={0.5}
                  suffix=""
                  onChange={(v) => patch('OverrideOfficialDifficulty', v)}
                />
                <ArkSlider
                  id="ark-day"
                  label="Day Cycle Speed"
                  value={draft.DayCycleSpeedScale}
                  min={0.1}
                  max={5}
                  step={0.1}
                  onChange={(v) => patch('DayCycleSpeedScale', v)}
                />
                <ArkSlider
                  id="ark-night"
                  label="Nighttime Speed"
                  value={draft.NightTimeSpeedScale}
                  min={0.1}
                  max={5}
                  step={0.1}
                  onChange={(v) => patch('NightTimeSpeedScale', v)}
                />
                <ArkSlider
                  id="ark-food"
                  label="Player Food Drain"
                  value={draft.PlayerCharacterFoodDrainMultiplier}
                  min={0.1}
                  max={5}
                  step={0.1}
                  onChange={(v) => patch('PlayerCharacterFoodDrainMultiplier', v)}
                />
                <ArkSlider
                  id="ark-water"
                  label="Player Water Drain"
                  value={draft.PlayerCharacterWaterDrainMultiplier}
                  min={0.1}
                  max={5}
                  step={0.1}
                  onChange={(v) => patch('PlayerCharacterWaterDrainMultiplier', v)}
                />
              </div>
            </section>

            {/* Breeding & Loot */}
            <section style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 16 }}>
              <h4 style={{ margin: '0 0 10px' }}>Breeding, Imprinting &amp; Loot (Game.ini)</h4>
              <div className="form-grid">
                <ArkSlider
                  id="ark-hatch"
                  label="Egg Hatch Speed"
                  value={draft.EggHatchSpeedMultiplier}
                  min={0.1}
                  max={50}
                  step={0.5}
                  onChange={(v) => patch('EggHatchSpeedMultiplier', v)}
                />
                <ArkSlider
                  id="ark-mature"
                  label="Baby Mature Speed"
                  value={draft.BabyMatureSpeedMultiplier}
                  min={0.1}
                  max={50}
                  step={0.5}
                  onChange={(v) => patch('BabyMatureSpeedMultiplier', v)}
                />
                <ArkSlider
                  id="ark-cuddle"
                  label="Baby Cuddle Interval"
                  value={draft.BabyCuddleIntervalMultiplier}
                  min={0.05}
                  max={5}
                  step={0.05}
                  onChange={(v) => patch('BabyCuddleIntervalMultiplier', v)}
                />
                <ArkSlider
                  id="ark-imprint"
                  label="Imprint Stat Scale"
                  value={draft.BabyImprintingStatScaleMultiplier}
                  min={0.1}
                  max={10}
                  step={0.1}
                  onChange={(v) => patch('BabyImprintingStatScaleMultiplier', v)}
                />
                <ArkSlider
                  id="ark-mating"
                  label="Mating Cooldown Interval"
                  value={draft.MatingIntervalMultiplier}
                  min={0.01}
                  max={5}
                  step={0.05}
                  onChange={(v) => patch('MatingIntervalMultiplier', v)}
                />
                <ArkSlider
                  id="ark-loot"
                  label="Supply Crate Loot Quality"
                  value={draft.SupplyCrateLootQualityMultiplier}
                  min={0.1}
                  max={10}
                  step={0.25}
                  onChange={(v) => patch('SupplyCrateLootQualityMultiplier', v)}
                />
              </div>
            </section>

            {/* Server Rules */}
            <section style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 16 }}>
              <h4 style={{ margin: '0 0 10px' }}>Server Rules (PvE / PvP, Flyer Carry &amp; Caves)</h4>
              <div className="form-grid">
                <ToggleSwitch
                  checked={draft.ServerPVE}
                  onChange={(v) => patch('ServerPVE', v)}
                  label="PvE Mode (Disable PvP)"
                  description="When enabled, players and tribes cannot raid or damage each other."
                />
                <ToggleSwitch
                  checked={draft.AllowFlyerCarryPvE}
                  onChange={(v) => patch('AllowFlyerCarryPvE', v)}
                  label="Allow Flyer Carry in PvE"
                  description="Lets flying dinos pick up wild creatures in PvE."
                />
                <ToggleSwitch
                  checked={draft.AllowCaveBuildingPvE}
                  onChange={(v) => patch('AllowCaveBuildingPvE', v)}
                  label="Allow Cave Building (PvE)"
                />
                <ToggleSwitch
                  checked={draft.AllowCaveBuildingPvP}
                  onChange={(v) => patch('AllowCaveBuildingPvP', v)}
                  label="Allow Cave Building (PvP)"
                />
                <ToggleSwitch
                  checked={draft.AllowThirdPersonPlayer}
                  onChange={(v) => patch('AllowThirdPersonPlayer', v)}
                  label="Allow Third-Person Camera"
                />
                <ToggleSwitch
                  checked={draft.ShowMapPlayerLocation}
                  onChange={(v) => patch('ShowMapPlayerLocation', v)}
                  label="Show Player Location on Map"
                />
              </div>
            </section>
          </div>
        ) : null}
      </div>
    </div>
  );
}
