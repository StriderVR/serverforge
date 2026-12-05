import React, { useMemo, useState } from 'react';
import { CheckCircle2, FileCode2, Plus, Search, Trash2 } from 'lucide-react';
import type { GameTemplate } from '@serverforge/shared';
import { api } from '../api';
import type { ConfirmDialogOptions } from './ConfirmModal';
import { GameArtwork, useShowBoxArt } from './GameArtwork';
import type { PushToastFn } from './ToastStack';

interface TemplatesPageProps {
  catalog: GameTemplate[];
  onRefreshCatalog: () => void;
  onConfirm?: (opts: ConfirmDialogOptions) => Promise<boolean>;
  onToast?: PushToastFn;
}

const CUSTOM_EXAMPLE_YAML = `id: enshrouded
name: "Enshrouded"
shortName: "Enshrouded"
category: survival
description: "Co-op voxel survival & action RPG dedicated server."
accentColor: "#f97316"
steamStoreAppId: 1203620
resources:
  minRamGb: 6
  recommendedRamGb: 12
  minDiskGb: 30
ports:
  - key: game
    label: "Game Port"
    defaultPort: 15636
    protocol: udp
    primary: true
    requiredForWan: true
  - key: query
    label: "Query Port"
    defaultPort: 15637
    protocol: udp
    requiredForWan: true
runtimes:
  preferred: native
  native:
    installer: steamcmd
    steamAppId: 2278520
    executableWindows: "enshrouded_server.exe"
    argsTemplate: ""
    saveSubdir: "savegame"
query:
  protocol: none
lifecycle:
  bootGraceSeconds: 180
  gracefulStopTimeoutSeconds: 45
  saveMethod: none
maintenance:
  broadcastCommand: unsupported
  playerCount: unsupported
configFields:
  - key: SERVER_NAME
    label: "Server Name"
    type: string
    default: "ServerForge Enshrouded"
    required: true
  - key: SERVER_PASS
    label: "Join Password (optional)"
    type: secret
    default: ""
`;

export function TemplatesPage({ catalog, onRefreshCatalog, onConfirm, onToast }: TemplatesPageProps) {
  const [yamlText, setYamlText] = useState(CUSTOM_EXAMPLE_YAML);
  const [inspectYaml, setInspectYaml] = useState<{ id: string; yaml: string } | null>(null);
  const [status, setStatus] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [showBoxArt] = useShowBoxArt();

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const tpl of catalog) {
      set.add(tpl.isCustom ? 'custom' : tpl.category);
    }
    return ['all', ...Array.from(set).sort()];
  }, [catalog]);

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return catalog.filter((tpl) => {
      const cat = tpl.isCustom ? 'custom' : tpl.category;
      if (categoryFilter !== 'all' && cat !== categoryFilter) return false;
      if (!q) return true;
      return `${tpl.name} ${tpl.id} ${tpl.description} ${cat}`.toLowerCase().includes(q);
    });
  }, [catalog, searchQuery, categoryFilter]);

  const handleInspect = async (id: string) => {
    try {
      const res = await api.getTemplateYaml(id);
      setInspectYaml(res);
    } catch (err) {
      setStatus({ kind: 'error', text: err instanceof Error ? err.message : 'Could not load YAML' });
    }
  };

  const handleValidate = async () => {
    setStatus(null);
    const res = await api.validateTemplateYaml(yamlText);
    if (res.valid && res.template) {
      setStatus({ kind: 'success', text: `Valid template: "${res.template.name}" (${res.template.id})` });
    } else {
      setStatus({ kind: 'error', text: (res.errors ?? ['Invalid YAML']).join(' | ') });
    }
  };

  const handleImport = async () => {
    setStatus(null);
    setBusy(true);
    try {
      const created = await api.importTemplateYaml(yamlText);
      setStatus({
        kind: 'success',
        text: `Imported "${created.name}"! It is now immediately available in One-Click Deploy.`,
      });
      onToast?.('success', `Imported custom template "${created.name}".`);
      onRefreshCatalog();
    } catch (err) {
      setStatus({ kind: 'error', text: err instanceof Error ? err.message : 'Import failed' });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteCustom = async (id: string) => {
    const confirmed = onConfirm
      ? await onConfirm({
          title: 'Remove Custom Template?',
          message: `Remove custom game template "${id}" from your catalog?`,
          confirmLabel: 'Remove Template',
          tone: 'danger',
        })
      : window.confirm(`Remove custom game template "${id}"?`);
    if (!confirmed) return;
    try {
      await api.deleteCustomTemplate(id);
      if (inspectYaml?.id === id) setInspectYaml(null);
      onToast?.('info', `Removed custom template "${id}".`);
      onRefreshCatalog();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to remove template';
      setStatus({ kind: 'error', text: msg });
      onToast?.('error', msg);
    }
  };

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Game Templates</h1>
          <p className="page-subtitle">
            Scale to any new game with zero code changes. Drop YAML files into{' '}
            <code className="mono">catalog/games/</code> or import them right here.
          </p>
        </div>
      </header>

      <div className="templates-grid">
        <section className="panel">
          <div className="panel-header">
            <h2>Installed Catalog ({filteredCatalog.length}/{catalog.length})</h2>
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="deploy-search-row">
              <div className="deploy-search-box" style={{ flex: 1 }}>
                <Search size={14} className="deploy-search-icon" />
                <input
                  type="text"
                  className="input deploy-search-input"
                  placeholder="Filter templates..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
            </div>
            <div className="filter-pills" role="group" aria-label="Filter templates by category">
              {categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={`filter-pill ${categoryFilter === cat ? 'active' : ''}`}
                  onClick={() => setCategoryFilter(cat)}
                >
                  {cat === 'all' ? 'All' : cat}
                </button>
              ))}
            </div>

            {filteredCatalog.map((tpl) => (
              <div
                key={tpl.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  {showBoxArt && (
                    <GameArtwork
                      name={tpl.name}
                      accentColor={tpl.accentColor}
                      boxArtUrl={tpl.boxArtUrl}
                      steamStoreAppId={tpl.steamStoreAppId}
                      size="sm"
                    />
                  )}
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>{tpl.name}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      <span className="mono">{tpl.id}</span> • {tpl.isCustom ? 'Custom' : 'Built-in'} • Prefers{' '}
                      {tpl.runtimes.preferred}
                    </div>
                  </div>
                </div>
                <div className="btn-row" style={{ flexShrink: 0 }}>
                  <button className="btn btn-sm" onClick={() => handleInspect(tpl.id)}>
                    <FileCode2 size={13} /> YAML
                  </button>
                  {tpl.isCustom && (
                    <button className="btn btn-danger btn-sm" onClick={() => handleDeleteCustom(tpl.id)}>
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              </div>
            ))}

            {filteredCatalog.length === 0 && (
              <div style={{ fontSize: 13, color: 'var(--text-muted)', padding: '12px 4px' }}>
                No templates match your filter.
              </div>
            )}

            {inspectYaml && (
              <div style={{ marginTop: 10 }}>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
                  Viewing <span className="mono">{inspectYaml.id}.yaml</span>
                </div>
                <pre
                  style={{
                    margin: 0,
                    padding: 12,
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--bg-terminal)',
                    border: '1px solid var(--border-subtle)',
                    overflowX: 'auto',
                    maxHeight: 280,
                    fontSize: 12,
                  }}
                >
                  {inspectYaml.yaml}
                </pre>
              </div>
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <h2>Add New Game Template (YAML)</h2>
            <button className="btn btn-ghost btn-sm" onClick={() => setYamlText(CUSTOM_EXAMPLE_YAML)}>
              Load Enshrouded Example
            </button>
          </div>
          <div className="panel-body">
            {status && (
              <div className={`alert ${status.kind === 'error' ? 'alert-error' : 'alert-success'}`}>{status.text}</div>
            )}

            <textarea
              id="template-yaml-editor"
              className="textarea"
              rows={20}
              value={yamlText}
              onChange={(e) => setYamlText(e.target.value)}
            />

            <div className="btn-row" style={{ marginTop: 14 }}>
              <button type="button" className="btn" onClick={handleValidate}>
                <CheckCircle2 size={14} /> Validate Schema
              </button>
              <button
                id="import-template-btn"
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={handleImport}
              >
                <Plus size={14} /> {busy ? 'Importing...' : 'Save & Add to Catalog'}
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
