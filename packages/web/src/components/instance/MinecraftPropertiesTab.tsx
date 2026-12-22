import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Code,
  Globe,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type {
  MinecraftPropertiesResponse,
  MinecraftWorldInfoResponse,
  MinecraftWorldRegenScope,
} from '@serverforge/shared';
import { api } from '../../api';
import type { PushToastFn } from '../ToastStack';

interface MinecraftPropertiesTabProps {
  instanceId: string;
  isRunning: boolean;
  instanceStatus?: string;
  onSaved?: () => void;
  onToast?: PushToastFn;
}

function formatWorldBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

interface PropertyFieldDef {
  key: string;
  label: string;
  type: 'text' | 'number' | 'boolean' | 'select';
  options?: string[];
  hint?: string;
}

const PROPERTY_CATEGORIES: Array<{ title: string; fields: PropertyFieldDef[] }> = [
  {
    title: 'Gameplay',
    fields: [
      {
        key: 'gamemode',
        label: 'Default Game Mode',
        type: 'select',
        options: ['survival', 'creative', 'adventure', 'spectator'],
      },
      { key: 'difficulty', label: 'Difficulty', type: 'select', options: ['peaceful', 'easy', 'normal', 'hard'] },
      { key: 'hardcore', label: 'Hardcore Mode', type: 'boolean' },
      { key: 'pvp', label: 'Allow PvP', type: 'boolean' },
      { key: 'force-gamemode', label: 'Force Game Mode on Join', type: 'boolean' },
      { key: 'allow-flight', label: 'Allow Flight (Recommended for Modpacks)', type: 'boolean' },
      { key: 'allow-nether', label: 'Allow Nether', type: 'boolean' },
      { key: 'enable-command-block', label: 'Enable Command Blocks', type: 'boolean' },
      { key: 'spawn-monsters', label: 'Spawn Monsters', type: 'boolean' },
      { key: 'spawn-animals', label: 'Spawn Animals', type: 'boolean' },
      { key: 'spawn-npcs', label: 'Spawn Villagers / NPCs', type: 'boolean' },
    ],
  },
  {
    title: 'World & Network',
    fields: [
      { key: 'motd', label: 'Server MOTD', type: 'text' },
      { key: 'level-name', label: 'World Folder Name (level-name)', type: 'text' },
      { key: 'level-seed', label: 'World Seed (level-seed)', type: 'text' },
      { key: 'max-players', label: 'Max Players', type: 'number' },
      { key: 'spawn-protection', label: 'Spawn Protection Radius', type: 'number' },
      { key: 'online-mode', label: 'Online Mode (Verify Mojang Accounts)', type: 'boolean' },
      { key: 'white-list', label: 'Enable Whitelist', type: 'boolean' },
      { key: 'enforce-whitelist', label: 'Enforce Whitelist Immediately', type: 'boolean' },
    ],
  },
  {
    title: 'Performance',
    fields: [
      { key: 'view-distance', label: 'View Distance (chunks)', type: 'number' },
      { key: 'simulation-distance', label: 'Simulation Distance (chunks)', type: 'number' },
      { key: 'max-tick-time', label: 'Max Tick Time (ms, -1 to disable watchdog)', type: 'number' },
      { key: 'entity-broadcast-range-percentage', label: 'Entity Broadcast Range (%)', type: 'number' },
    ],
  },
];

const KNOWN_KEYS = new Set(PROPERTY_CATEGORIES.flatMap((c) => c.fields.map((f) => f.key)));

export function MinecraftPropertiesTab({
  instanceId,
  isRunning,
  instanceStatus,
  onSaved,
  onToast,
}: MinecraftPropertiesTabProps) {
  const [data, setData] = useState<MinecraftPropertiesResponse | null>(null);
  const [worldInfo, setWorldInfo] = useState<MinecraftWorldInfoResponse | null>(null);
  const [propsMap, setPropsMap] = useState<Record<string, string>>({});
  const [rawMode, setRawMode] = useState(false);
  const [rawText, setRawText] = useState('');
  const [search, setSearch] = useState('');
  const [newKey, setNewKey] = useState('');
  const [newVal, setNewVal] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [showRegenModal, setShowRegenModal] = useState(false);
  const [regenScope, setRegenScope] = useState<MinecraftWorldRegenScope>('full');
  const [regenSeed, setRegenSeed] = useState('');
  const [regenAutoStart, setRegenAutoStart] = useState(true);
  const [regenError, setRegenError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isTransitioning =
    instanceStatus === 'starting' || instanceStatus === 'stopping' || instanceStatus === 'installing';

  const loadProperties = async () => {
    setLoading(true);
    setError(null);
    try {
      const [res, worldRes] = await Promise.all([
        api.getMinecraftProperties(instanceId),
        api.getMinecraftWorldInfo(instanceId).catch(() => null),
      ]);
      setData(res);
      setPropsMap(res.properties);
      setRawText(res.rawContent);
      if (worldRes) setWorldInfo(worldRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load server.properties');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadProperties();
  }, [instanceId]);

  useEffect(() => {
    if (!showRegenModal || regenerating) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setShowRegenModal(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showRegenModal, regenerating]);

  const managedKeySet = useMemo(() => new Set(data?.managedKeys ?? []), [data]);

  const extraKeys = useMemo(() => {
    const q = search.trim().toLowerCase();
    return Object.keys(propsMap)
      .filter((k) => !KNOWN_KEYS.has(k))
      .filter((k) => !q || k.toLowerCase().includes(q) || (propsMap[k] ?? '').toLowerCase().includes(q))
      .sort();
  }, [propsMap, search]);

  const handleSave = async (restartAfterSave: boolean, createIfMissing = false) => {
    setSaving(true);
    setError(null);
    try {
      const res = await api.saveMinecraftProperties(instanceId, {
        ...(rawMode && !createIfMissing ? { rawContent: rawText } : { properties: propsMap }),
        createIfMissing,
        restartAfterSave,
      });
      setData(res);
      setPropsMap(res.properties);
      setRawText(res.rawContent);
      const latestWorld = await api.getMinecraftWorldInfo(instanceId).catch(() => null);
      if (latestWorld) setWorldInfo(latestWorld);
      onSaved?.();
      onToast?.(
        'success',
        createIfMissing
          ? 'Created default server.properties.'
          : restartAfterSave
            ? 'Saved server.properties and restarted server.'
            : isRunning
              ? 'Saved server.properties — restart server to apply changes.'
              : 'Saved server.properties.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save server.properties');
    } finally {
      setSaving(false);
    }
  };

  const openRegenModal = () => {
    setRegenScope('full');
    setRegenSeed('');
    setRegenAutoStart(true);
    setRegenError(null);
    setShowRegenModal(true);
  };

  const handleRegenerateWorld = async (e: React.FormEvent) => {
    e.preventDefault();
    setRegenerating(true);
    setRegenError(null);
    try {
      const res = await api.regenerateMinecraftWorld(instanceId, {
        scope: regenScope,
        ...(regenScope === 'full' ? { seed: regenSeed } : {}),
        autoStart: regenAutoStart,
      });
      setWorldInfo(res.worldInfo);
      setShowRegenModal(false);
      await loadProperties();
      onSaved?.();
      onToast?.(regenAutoStart && !res.startedServer ? 'info' : 'success', res.message);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to regenerate Minecraft world';
      setRegenError(msg);
      onToast?.('error', msg);
    } finally {
      setRegenerating(false);
    }
  };

  if (loading && !data) {
    return <div className="panel panel-body">Loading server.properties...</div>;
  }

  const activeWorldName = worldInfo?.worldName ?? (propsMap['level-name']?.trim() || 'world');
  const activeSeed = worldInfo?.currentSeed ?? propsMap['level-seed'] ?? '';

  const worldRegenCard = (
    <section className="panel">
      <div className="panel-header" style={{ flexWrap: 'wrap', gap: 10 }}>
        <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Globe size={15} /> World &amp; Dimension Regeneration
        </h2>
        <button
          type="button"
          className="btn btn-danger btn-sm"
          disabled={saving || regenerating || isTransitioning}
          onClick={openRegenModal}
        >
          {regenerating ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
          {regenerating ? 'Regenerating...' : 'Regenerate World...'}
        </button>
      </div>
      <div className="panel-body">
        <p style={{ marginTop: 0, marginBottom: 12, fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
          Safely wipe the active world (<code>{activeWorldName}</code>) for a fresh seed, or reset just{' '}
          <strong>The Nether</strong> or <strong>The End</strong>. Mods, plugins, configs,{' '}
          <code>server.properties</code>, whitelists, ops, and <code>{activeWorldName}/datapacks</code> stay untouched.
        </p>

        {worldInfo ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <span className="badge badge-stopped" title="Active level-name folder">
              <span className="badge-dot" />
              Folder: <span className="mono">{worldInfo.worldName}</span> ({formatWorldBytes(worldInfo.totalSizeBytes)})
            </span>
            <span className="badge badge-stopped" title="Current level-seed in server.properties">
              Seed: {activeSeed ? <span className="mono">{activeSeed}</span> : 'Random'}
            </span>
            <span
              className={`badge ${worldInfo.dimensions.overworld.exists ? 'badge-running' : 'badge-stopped'}`}
              title={worldInfo.dimensions.overworld.paths.join(', ') || 'Not generated yet'}
            >
              <span className="badge-dot" />
              Overworld:{' '}
              {worldInfo.dimensions.overworld.exists
                ? formatWorldBytes(worldInfo.dimensions.overworld.sizeBytes)
                : 'None'}
            </span>
            <span
              className={`badge ${worldInfo.dimensions.nether.exists ? 'badge-running' : 'badge-stopped'}`}
              title={worldInfo.dimensions.nether.paths.join(', ') || 'Not generated yet'}
            >
              <span className="badge-dot" />
              Nether:{' '}
              {worldInfo.dimensions.nether.exists ? formatWorldBytes(worldInfo.dimensions.nether.sizeBytes) : 'None'}
            </span>
            <span
              className={`badge ${worldInfo.dimensions.end.exists ? 'badge-running' : 'badge-stopped'}`}
              title={worldInfo.dimensions.end.paths.join(', ') || 'Not generated yet'}
            >
              <span className="badge-dot" />
              The End: {worldInfo.dimensions.end.exists ? formatWorldBytes(worldInfo.dimensions.end.sizeBytes) : 'None'}
            </span>
          </div>
        ) : (
          <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Checking world folder state...</span>
        )}

        {isTransitioning && (
          <div className="alert alert-info" style={{ marginTop: 12, marginBottom: 0 }}>
            World regeneration is unavailable while the server is <strong>{instanceStatus}</strong>.
          </div>
        )}
      </div>
    </section>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {error && <div className="alert alert-error">{error}</div>}

      {data && !data.exists ? (
        <>
          <section className="panel panel-body">
            <h3 style={{ marginTop: 0 }}>server.properties Not Generated Yet</h3>
            <p style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
              Minecraft generates <code>server.properties</code> automatically on first launch. You can either start the
              server once, or pre-create a default <code>server.properties</code> now to customize settings before
              booting.
            </p>
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving}
                onClick={() => void handleSave(false, true)}
              >
                <Plus size={14} /> {saving ? 'Creating...' : 'Create Default server.properties'}
              </button>
              <button type="button" className="btn" onClick={() => void loadProperties()}>
                <RefreshCw size={14} /> Refresh
              </button>
            </div>
          </section>
          {worldRegenCard}
        </>
      ) : (
        <>
          {isRunning && (
            <div
              className="alert alert-info"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <span>
                <strong>Restart Required to Apply:</strong> This server is currently online. Saved edits take effect
                after restarting Minecraft.
              </span>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={saving}
                onClick={() => void handleSave(true)}
              >
                <RotateCw size={13} /> {saving ? 'Saving...' : 'Save & Restart Server'}
              </button>
            </div>
          )}

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className={`btn btn-sm ${!rawMode ? 'btn-primary' : ''}`}
                onClick={() => setRawMode(false)}
              >
                Categorized Editor
              </button>
              <button
                type="button"
                className={`btn btn-sm ${rawMode ? 'btn-primary' : ''}`}
                onClick={() => setRawMode(true)}
              >
                <Code size={13} /> Raw Text
              </button>
            </div>
            <div className="btn-row">
              <button type="button" className="btn btn-sm" onClick={() => void loadProperties()}>
                <RefreshCw size={13} /> Reload
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={saving}
                onClick={() => void handleSave(false)}
              >
                <Save size={13} /> {saving ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </div>

          {rawMode ? (
            <>
              <section className="panel panel-body">
                <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 0 }}>
                  ServerForge-managed keys (<code>server-port</code>, <code>rcon.port</code>, <code>rcon.password</code>
                  , <code>enable-rcon</code>) are automatically preserved on save so RCON and port allocations stay
                  intact.
                </p>
                <textarea
                  className="textarea mono"
                  style={{ width: '100%', minHeight: 380, fontSize: 12.5, lineHeight: 1.5 }}
                  value={rawText}
                  onChange={(e) => setRawText(e.target.value)}
                  spellCheck={false}
                />
              </section>
              {worldRegenCard}
            </>
          ) : (
            <>
              {PROPERTY_CATEGORIES.map((category) => (
                <React.Fragment key={category.title}>
                  <section className="panel">
                    <div className="panel-header">
                      <h2>{category.title}</h2>
                    </div>
                    <div className="panel-body">
                      <div className="form-grid">
                        {category.fields.map((field) => {
                          const val = propsMap[field.key] ?? '';
                          return (
                            <div key={field.key} className="field">
                              <label htmlFor={`mcprop-${field.key}`}>
                                {field.label}{' '}
                                <span className="mono" style={{ opacity: 0.65, fontSize: 11 }}>
                                  ({field.key})
                                </span>
                              </label>
                              {field.type === 'boolean' ? (
                                <label className="checkbox-row">
                                  <input
                                    id={`mcprop-${field.key}`}
                                    type="checkbox"
                                    checked={val === 'true'}
                                    onChange={(e) =>
                                      setPropsMap((prev) => ({
                                        ...prev,
                                        [field.key]: e.target.checked ? 'true' : 'false',
                                      }))
                                    }
                                  />
                                  <span>{val === 'true' ? 'Enabled (true)' : 'Disabled (false)'}</span>
                                </label>
                              ) : field.type === 'select' && field.options ? (
                                <select
                                  id={`mcprop-${field.key}`}
                                  className="select"
                                  value={val || field.options[0]}
                                  onChange={(e) => setPropsMap((prev) => ({ ...prev, [field.key]: e.target.value }))}
                                >
                                  {field.options.map((opt) => (
                                    <option key={opt} value={opt}>
                                      {opt}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <input
                                  id={`mcprop-${field.key}`}
                                  type={field.type === 'number' ? 'number' : 'text'}
                                  className="input"
                                  value={val}
                                  onChange={(e) => setPropsMap((prev) => ({ ...prev, [field.key]: e.target.value }))}
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </section>
                  {category.title === 'World & Network' && worldRegenCard}
                </React.Fragment>
              ))}

              {/* Advanced / Other / Modded Properties */}
              <section className="panel">
                <div className="panel-header" style={{ flexWrap: 'wrap', gap: 10 }}>
                  <h2>Advanced &amp; Other Properties ({extraKeys.length})</h2>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Search size={13} color="var(--text-muted)" />
                    <input
                      className="input"
                      style={{ padding: '5px 10px', fontSize: 12.5, width: 220 }}
                      placeholder="Filter keys..."
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </div>
                </div>
                <div className="panel-body">
                  <div className="form-grid">
                    {extraKeys.map((key) => {
                      const isLocked = managedKeySet.has(key);
                      return (
                        <div key={key} className="field">
                          <label
                            htmlFor={`mcprop-extra-${key}`}
                            style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                          >
                            <span className="mono">{key}</span>
                            {isLocked && (
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 3,
                                  fontSize: 10.5,
                                  color: 'var(--accent)',
                                }}
                                title="Managed by ServerForge to keep ports & RCON working"
                              >
                                <Lock size={10} /> Managed
                              </span>
                            )}
                          </label>
                          <input
                            id={`mcprop-extra-${key}`}
                            type={key === 'rcon.password' ? 'password' : 'text'}
                            className="input mono"
                            disabled={isLocked}
                            value={propsMap[key] ?? ''}
                            onChange={(e) => setPropsMap((prev) => ({ ...prev, [key]: e.target.value }))}
                          />
                        </div>
                      );
                    })}
                  </div>

                  {/* Add custom / modded key */}
                  <div
                    style={{
                      marginTop: 16,
                      paddingTop: 14,
                      borderTop: '1px solid var(--border-subtle)',
                      display: 'flex',
                      gap: 8,
                      flexWrap: 'wrap',
                      alignItems: 'center',
                    }}
                  >
                    <input
                      className="input mono"
                      style={{ maxWidth: 220 }}
                      placeholder="Custom property key"
                      value={newKey}
                      onChange={(e) => setNewKey(e.target.value)}
                    />
                    <input
                      className="input mono"
                      style={{ maxWidth: 220 }}
                      placeholder="Value"
                      value={newVal}
                      onChange={(e) => setNewVal(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!newKey.trim() || managedKeySet.has(newKey.trim())}
                      onClick={() => {
                        const k = newKey.trim();
                        if (!k) return;
                        setPropsMap((prev) => ({ ...prev, [k]: newVal }));
                        setNewKey('');
                        setNewVal('');
                      }}
                    >
                      <Plus size={13} /> Add Property
                    </button>
                  </div>
                </div>
              </section>
            </>
          )}
        </>
      )}

      {showRegenModal && (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={(e) => {
            if (!regenerating && e.target === e.currentTarget) setShowRegenModal(false);
          }}
        >
          <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="regen-world-modal-title">
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span className="modal-icon modal-icon-danger">
                  <AlertTriangle size={17} />
                </span>
                <h2 id="regen-world-modal-title" style={{ margin: 0, fontSize: 16 }}>
                  Regenerate Minecraft World
                </h2>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label="Close"
                disabled={regenerating}
                onClick={() => setShowRegenModal(false)}
              >
                <X size={15} />
              </button>
            </div>

            <form onSubmit={(e) => void handleRegenerateWorld(e)}>
              <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {regenError && <div className="alert alert-error">{regenError}</div>}

                <div className="field">
                  <label>What to Regenerate</label>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {[
                      {
                        value: 'full' as const,
                        title: 'Full World (Overworld + Nether + End)',
                        detail: `Deletes world data inside "${activeWorldName}/" (preserving datapacks/), plus "${activeWorldName}_nether/" and "${activeWorldName}_the_end/" if present.`,
                      },
                      {
                        value: 'nether' as const,
                        title: 'Nether Only',
                        detail: `Deletes ${worldInfo?.dimensions.nether.paths.join(', ') || `${activeWorldName}/DIM-1 & ${activeWorldName}_nether`} while keeping Overworld builds & inventories intact.`,
                      },
                      {
                        value: 'end' as const,
                        title: 'The End Only',
                        detail: `Deletes ${worldInfo?.dimensions.end.paths.join(', ') || `${activeWorldName}/DIM1 & ${activeWorldName}_the_end`} while keeping Overworld builds & inventories intact.`,
                      },
                    ].map((opt) => (
                      <label
                        key={opt.value}
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: 10,
                          padding: '10px 12px',
                          borderRadius: 8,
                          border:
                            regenScope === opt.value ? '1px solid var(--accent)' : '1px solid var(--border-subtle)',
                          background: regenScope === opt.value ? 'rgba(99, 102, 241, 0.08)' : 'transparent',
                          cursor: regenerating ? 'not-allowed' : 'pointer',
                        }}
                      >
                        <input
                          type="radio"
                          name="regen-scope"
                          value={opt.value}
                          checked={regenScope === opt.value}
                          disabled={regenerating}
                          onChange={() => setRegenScope(opt.value)}
                          style={{ marginTop: 3 }}
                        />
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                          <span style={{ fontWeight: 600, fontSize: 13 }}>{opt.title}</span>
                          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{opt.detail}</span>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>

                {regenScope === 'full' && (
                  <div className="field">
                    <label htmlFor="regen-world-seed">World Seed (optional)</label>
                    <input
                      id="regen-world-seed"
                      type="text"
                      className="input mono"
                      disabled={regenerating}
                      placeholder="Leave blank for a brand-new random seed"
                      value={regenSeed}
                      onChange={(e) => setRegenSeed(e.target.value)}
                    />
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      {activeSeed ? (
                        <>
                          Current <code>level-seed</code> is <code>{activeSeed}</code>. Leaving this blank clears the
                          old seed for a random world.
                        </>
                      ) : (
                        'Enter a specific seed (e.g. a biome seed or number), or leave blank for a random world.'
                      )}
                    </span>
                  </div>
                )}

                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={regenAutoStart}
                    disabled={regenerating}
                    onChange={(e) => setRegenAutoStart(e.target.checked)}
                  />
                  <span>
                    Automatically {isRunning ? 'restart' : 'start'} the server right after wiping to generate the new{' '}
                    {regenScope === 'full' ? 'world' : 'dimension'} immediately
                  </span>
                </label>

                <div className="alert alert-error" style={{ marginBottom: 0, fontSize: 12.5, lineHeight: 1.5 }}>
                  <strong>Permanent World Wipe:</strong> This permanently deletes the selected world/dimension folders
                  and cannot be undone without a backup from the <strong>Backups</strong> tab. Mods, plugins, configs,{' '}
                  <code>server.properties</code>, <code>whitelist.json</code>, <code>ops.json</code>, and{' '}
                  <code>{activeWorldName}/datapacks</code> are preserved.
                </div>
              </div>

              <div className="modal-footer">
                <button type="button" className="btn" disabled={regenerating} onClick={() => setShowRegenModal(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-danger" disabled={regenerating}>
                  {regenerating ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                  {regenerating
                    ? 'Regenerating...'
                    : regenScope === 'nether'
                      ? 'Reset Nether'
                      : regenScope === 'end'
                        ? 'Reset The End'
                        : 'Regenerate Full World'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
