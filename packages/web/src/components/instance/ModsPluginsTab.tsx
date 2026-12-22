import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  FileArchive,
  Package,
  Power,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  AddonFolder,
  AddonUpdateCandidate,
  CustomModpackApplyMode,
  CustomModpackInstalledInfo,
  CustomModpackLayout,
  InstalledAddonEntry,
  InstalledAddonsResponse,
  ModrinthProjectSummary,
} from '@serverforge/shared';
import { api } from '../../api';
import type { ConfirmDialogOptions } from '../ConfirmModal';
import type { PushToastFn } from '../ToastStack';

interface ModsPluginsTabProps {
  instanceId: string;
  isRunning?: boolean;
  onConfirm?: (opts: ConfirmDialogOptions) => Promise<boolean>;
  onToast?: PushToastFn;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatMbLimit(mb: number): string {
  return mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`;
}

function describeLayout(layout: CustomModpackLayout): string {
  switch (layout) {
    case 'server_pack':
      return 'Full Server Pack';
    case 'content_bundle':
      return 'Mods & Config Bundle';
    case 'flat_jars':
      return 'Flat Mod JARs';
    default:
      return 'Custom Archive';
  }
}

export function ModsPluginsTab({ instanceId, isRunning = false, onConfirm, onToast }: ModsPluginsTabProps) {
  const [data, setData] = useState<InstalledAddonsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [folderFilter, setFolderFilter] = useState<'all' | AddonFolder>('all');
  const [uploadingDatapack, setUploadingDatapack] = useState(false);
  const datapackInputRef = useRef<HTMLInputElement | null>(null);

  // Bulk .jar mod/plugin upload state
  const [bulkJarUploading, setBulkJarUploading] = useState<{
    current: number;
    total: number;
    currentName: string;
  } | null>(null);
  const bulkJarInputRef = useRef<HTMLInputElement | null>(null);

  // Custom / private modpack ZIP install/update state
  const [customPackInfo, setCustomPackInfo] = useState<CustomModpackInstalledInfo | null>(null);
  const [maxModpackUploadMb, setMaxModpackUploadMb] = useState<number>(2048);
  const [customPackMode, setCustomPackMode] = useState<CustomModpackApplyMode>('replace');
  const [applyingCustomPack, setApplyingCustomPack] = useState(false);
  const [customPackProgress, setCustomPackProgress] = useState<{
    loaded: number;
    total: number;
    percent: number;
  } | null>(null);
  const [customPackDragOver, setCustomPackDragOver] = useState(false);
  const customPackInputRef = useRef<HTMLInputElement | null>(null);

  const [updates, setUpdates] = useState<AddonUpdateCandidate[]>([]);
  const [checkingUpdates, setCheckingUpdates] = useState(false);

  // Modrinth search panel
  const [searchQuery, setSearchQuery] = useState('');
  const [searchType, setSearchType] = useState<'mod' | 'plugin' | 'datapack'>('mod');
  const [loaderFilter, setLoaderFilter] = useState('');
  const [mcVersionFilter, setMcVersionFilter] = useState('');
  const [searchResults, setSearchResults] = useState<ModrinthProjectSummary[]>([]);
  const [searching, setSearching] = useState(false);

  const loadAddons = async () => {
    setLoading(true);
    setError(null);
    try {
      const [res, customMeta] = await Promise.all([
        api.listInstanceAddons(instanceId),
        api.getInstanceCustomModpackInfo(instanceId).catch(() => null),
      ]);
      setData(res);
      if (customMeta) {
        setCustomPackInfo(customMeta.installed);
        if (typeof customMeta.maxModpackUploadMb === 'number' && customMeta.maxModpackUploadMb >= 100) {
          setMaxModpackUploadMb(customMeta.maxModpackUploadMb);
        }
      }
      setSearchType((prev) => {
        if (prev === 'datapack') return prev;
        return res.defaultFolder === 'plugins' ? 'plugin' : 'mod';
      });
      if (res.detectedLoader && !loaderFilter) setLoaderFilter(res.detectedLoader);
      if (res.detectedMcVersion && !mcVersionFilter) setMcVersionFilter(res.detectedMcVersion);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load installed mods/plugins/datapacks');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAddons();
  }, [instanceId]);

  const handleSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setSearching(true);
    setError(null);
    try {
      const res = await api.searchModrinth({
        q: searchQuery,
        type: searchType,
        loader: searchType === 'datapack' ? undefined : loaderFilter || undefined,
        version: mcVersionFilter || undefined,
        limit: 12,
      });
      setSearchResults(res.results);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Modrinth search failed');
    } finally {
      setSearching(false);
    }
  };

  const handleInstall = async (projectId: string, title: string, versionId?: string, explicitFolder?: AddonFolder) => {
    setBusyKey(`install:${projectId}`);
    setError(null);
    try {
      const targetFolder: AddonFolder =
        explicitFolder ?? (searchType === 'plugin' ? 'plugins' : searchType === 'datapack' ? 'datapacks' : 'mods');
      const res = await api.installInstanceAddon(instanceId, {
        projectId,
        versionId,
        folder: targetFolder,
        loader: targetFolder === 'datapacks' ? 'datapack' : loaderFilter || undefined,
        gameVersion: mcVersionFilter || undefined,
      });
      const depNote =
        res.dependenciesInstalled.length > 0 ? ` (+ dependencies: ${res.dependenciesInstalled.join(', ')})` : '';
      const destLabel =
        targetFolder === 'datapacks' ? (data?.datapacksRelDir ?? 'world/datapacks') : `${targetFolder}/`;
      onToast?.('success', `Installed ${title} into ${destLabel}${depNote}`);
      await loadAddons();
      setUpdates((prev) => prev.filter((u) => u.projectId !== projectId));
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to install ${title}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleUploadDatapack = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploadingDatapack(true);
    setError(null);
    try {
      await api.uploadInstanceDatapack(instanceId, file);
      onToast?.('success', `Uploaded datapack ${file.name} to ${data?.datapacksRelDir ?? 'world/datapacks'}`);
      await loadAddons();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Datapack upload failed');
    } finally {
      setUploadingDatapack(false);
    }
  };

  const handleBulkUploadJars = async (filesInput: FileList | File[] | null) => {
    const files = filesInput ? Array.from(filesInput).filter((f) => f.name.toLowerCase().endsWith('.jar')) : [];
    if (files.length === 0) {
      setError('Please choose one or more .jar mod/plugin files.');
      return;
    }
    const targetDir =
      folderFilter === 'plugins'
        ? 'plugins'
        : folderFilter === 'mods'
          ? 'mods'
          : data?.defaultFolder === 'plugins'
            ? 'plugins'
            : 'mods';

    setError(null);
    let uploaded = 0;
    const failures: string[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      setBulkJarUploading({ current: i + 1, total: files.length, currentName: file.name });
      try {
        await api.uploadInstanceFile(instanceId, targetDir, file);
        uploaded += 1;
      } catch (err) {
        failures.push(`${file.name}: ${err instanceof Error ? err.message : 'upload failed'}`);
      }
    }
    setBulkJarUploading(null);
    if (uploaded > 0) {
      onToast?.('success', `Uploaded ${uploaded} .jar file${uploaded === 1 ? '' : 's'} into ${targetDir}/`);
      await loadAddons();
    }
    if (failures.length > 0) {
      setError(`Failed to upload ${failures.length} file(s): ${failures.slice(0, 3).join('; ')}`);
    }
  };

  const handleApplyCustomModpack = async (file: File | null | undefined) => {
    if (!file) return;
    setError(null);
    if (isRunning) {
      setError('Stop the server before installing or updating a custom modpack ZIP.');
      return;
    }
    if (!file.name.toLowerCase().endsWith('.zip')) {
      setError('Custom modpacks must be uploaded as .zip archives.');
      return;
    }
    const maxBytes = maxModpackUploadMb * 1024 * 1024;
    if (file.size > maxBytes) {
      setError(
        `Archive is ${formatSize(file.size)}, which exceeds the configured ${formatMbLimit(maxModpackUploadMb)} limit. Raise it in Settings -> General & Guardrails.`
      );
      return;
    }

    if (customPackMode === 'replace' && (data?.addons.length ?? 0) > 0) {
      const ok = onConfirm
        ? await onConfirm({
            title: 'Replace Mods & Configs With Custom ZIP?',
            message: `This will replace mods/, config/, kubejs/, and scripts/ with "${file.name}". Your worlds, server.properties, whitelist, ops, and user_jvm_args.txt will be preserved.`,
            confirmLabel: 'Replace & Apply ZIP',
            tone: 'primary',
          })
        : window.confirm(`Replace mods/ and config/ with "${file.name}"? Worlds and server.properties are preserved.`);
      if (!ok) return;
    }

    setApplyingCustomPack(true);
    setCustomPackProgress({ loaded: 0, total: file.size, percent: 0 });
    try {
      const res = await api.applyInstanceCustomModpack(instanceId, file, customPackMode, (loaded, total, percent) => {
        setCustomPackProgress({ loaded, total, percent });
      });
      const preservedNote = res.preservedEntries.length > 0 ? ` (preserved ${res.preservedEntries.join(', ')})` : '';
      onToast?.(
        'success',
        `Applied "${res.filename}" (${describeLayout(res.layout)}, ${res.modCount} mod JARs)${preservedNote}`
      );
      await loadAddons();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply custom modpack ZIP');
    } finally {
      setApplyingCustomPack(false);
      setCustomPackProgress(null);
    }
  };

  const handleToggle = async (addon: InstalledAddonEntry) => {
    setBusyKey(`toggle:${addon.folder}:${addon.filename}`);
    setError(null);
    try {
      const res = await api.toggleInstanceAddon(instanceId, addon.folder, addon.filename);
      onToast?.('success', `${res.enabled ? 'Enabled' : 'Disabled'} ${addon.folder}/${res.filename}`);
      await loadAddons();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to toggle addon');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemove = async (addon: InstalledAddonEntry) => {
    const ok = onConfirm
      ? await onConfirm({
          title: 'Remove Addon?',
          message: `Delete "${addon.folder}/${addon.filename}" from this server?`,
          confirmLabel: 'Remove',
          tone: 'danger',
        })
      : window.confirm(`Remove ${addon.filename}?`);
    if (!ok) return;

    setBusyKey(`remove:${addon.folder}:${addon.filename}`);
    try {
      await api.deleteInstanceAddon(instanceId, addon.folder, addon.filename);
      onToast?.('success', `Removed ${addon.folder}/${addon.filename}`);
      await loadAddons();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove addon');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCheckUpdates = async () => {
    setCheckingUpdates(true);
    setError(null);
    try {
      const res = await api.checkInstanceAddonUpdates(instanceId);
      setUpdates(res.updates);
      onToast?.(
        'info',
        res.updates.length > 0
          ? `${res.updates.length} Modrinth update(s) available.`
          : 'All tracked Modrinth mods, plugins & datapacks are up to date.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update check failed');
    } finally {
      setCheckingUpdates(false);
    }
  };

  const updateMap = new Map(updates.map((u) => [u.projectId, u]));
  const allAddons = data?.addons ?? [];
  const filteredAddons = folderFilter === 'all' ? allAddons : allAddons.filter((a) => a.folder === folderFilter);
  const counts = {
    all: allAddons.length,
    mods: allAddons.filter((a) => a.folder === 'mods').length,
    plugins: allAddons.filter((a) => a.folder === 'plugins').length,
    datapacks: allAddons.filter((a) => a.folder === 'datapacks').length,
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {error && <div className="alert alert-error">{error}</div>}

      {/* Custom / Private Modpack ZIP Install & Safe Update */}
      <section className="panel">
        <div className="panel-header" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FileArchive size={16} color="#a855f7" /> Custom / Private Modpack ZIP (Install or Update)
          </h2>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            Max {formatMbLimit(maxModpackUploadMb)} (configurable in Settings) • Worlds &amp; server.properties
            preserved
          </span>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {customPackInfo && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
                padding: '8px 12px',
                borderRadius: 'var(--radius-sm)',
                background: 'rgba(168, 85, 247, 0.08)',
                border: '1px solid rgba(168, 85, 247, 0.3)',
                fontSize: 12.5,
              }}
            >
              <CheckCircle2 size={14} color="#22c55e" />
              <span>Installed custom pack:</span>
              <strong className="mono">{customPackInfo.filename}</strong>
              <span className="badge badge-running">{describeLayout(customPackInfo.layout)}</span>
              <span className="badge badge-stopped tabular">
                {customPackInfo.modCount} mod JAR{customPackInfo.modCount === 1 ? '' : 's'}
              </span>
              <span style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>
                Applied {new Date(customPackInfo.appliedAt).toLocaleString()}
              </span>
            </div>
          )}

          {isRunning && (
            <div className="alert alert-info" style={{ marginBottom: 0 }}>
              <strong>Server is currently running.</strong> Stop the server before installing or updating a custom
              modpack ZIP so files aren&apos;t locked mid-extract.
            </div>
          )}

          <div
            style={{
              padding: 14,
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-elevated)',
              border: `1px dashed ${customPackDragOver ? '#a855f7' : 'var(--border-subtle)'}`,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (!isRunning && !applyingCustomPack) setCustomPackDragOver(true);
            }}
            onDragLeave={() => setCustomPackDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setCustomPackDragOver(false);
              if (isRunning || applyingCustomPack) return;
              const file = e.dataTransfer.files?.[0];
              void handleApplyCustomModpack(file);
            }}
          >
            <input
              ref={customPackInputRef}
              type="file"
              accept=".zip"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                void handleApplyCustomModpack(file);
              }}
            />

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              <div className="btn-row" role="radiogroup" aria-label="Custom modpack apply mode">
                <button
                  type="button"
                  role="radio"
                  aria-checked={customPackMode === 'replace'}
                  className={`btn btn-sm ${customPackMode === 'replace' ? 'btn-primary' : ''}`}
                  disabled={applyingCustomPack}
                  onClick={() => setCustomPackMode('replace')}
                >
                  Replace mods &amp; configs (keep worlds)
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={customPackMode === 'merge'}
                  className={`btn btn-sm ${customPackMode === 'merge' ? 'btn-primary' : ''}`}
                  disabled={applyingCustomPack}
                  onClick={() => setCustomPackMode('merge')}
                >
                  Merge into existing files
                </button>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={isRunning || applyingCustomPack}
                onClick={() => customPackInputRef.current?.click()}
              >
                <Upload size={13} /> {applyingCustomPack ? 'Applying ZIP...' : 'Upload Custom Modpack (.zip)'}
              </button>
            </div>

            {applyingCustomPack && customPackProgress ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: 12,
                    color: 'var(--text-secondary)',
                  }}
                >
                  <span>
                    {customPackProgress.percent < 100
                      ? 'Uploading custom modpack ZIP...'
                      : 'Extracting & applying modpack safely...'}
                  </span>
                  <span className="tabular">
                    {customPackProgress.percent}% ({formatSize(customPackProgress.loaded)} /{' '}
                    {formatSize(customPackProgress.total)})
                  </span>
                </div>
                <div style={{ height: 8, borderRadius: 999, background: 'rgba(255,255,255,0.08)', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${customPackProgress.percent}%`,
                      height: '100%',
                      background: '#a855f7',
                      transition: 'width 0.15s ease',
                    }}
                  />
                </div>
              </div>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Drag &amp; drop an unpublished modpack <code>.zip</code> here (full server packs,{' '}
                <code>mods/ + config/ + kubejs/</code> bundles, or flat <code>.jar</code> archives).{' '}
                <strong>Replace</strong> cleanly removes old mods before applying the updated pack while preserving your
                worlds, <code>server.properties</code>, whitelist, ops, and JVM args.
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Modrinth Search & 1-Click Install */}
      <section className="panel">
        <div className="panel-header" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Download size={16} color="#1bd96a" /> Install Mods, Plugins &amp; Datapacks from Modrinth
          </h2>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            Zero API key • Auto-installs required dependencies
            {data?.detectedLoader ? ` • Detected: ${data.detectedLoader}` : ''}
          </span>
        </div>
        <div className="panel-body">
          <form onSubmit={handleSearch} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
            <select
              className="select"
              style={{ width: 135 }}
              value={searchType}
              onChange={(e) => setSearchType(e.target.value as 'mod' | 'plugin' | 'datapack')}
            >
              <option value="mod">Mods</option>
              <option value="plugin">Plugins</option>
              <option value="datapack">Datapacks</option>
            </select>
            <input
              className="input"
              style={{ flex: '2 1 220px' }}
              placeholder={
                searchType === 'plugin'
                  ? 'Search Paper/Spigot/Purpur plugins (e.g. LuckPerms, EssentialsX)...'
                  : searchType === 'datapack'
                    ? 'Search world datapacks (e.g. Terralith, Tectonic, BlazeandCave)...'
                    : 'Search Fabric/NeoForge/Forge mods (e.g. Lithium, Sodium, Create)...'
              }
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchType !== 'datapack' && (
              <input
                className="input"
                style={{ width: 120 }}
                placeholder={searchType === 'plugin' ? 'Loader (paper)' : 'Loader (fabric)'}
                value={loaderFilter}
                onChange={(e) => setLoaderFilter(e.target.value)}
              />
            )}
            <input
              className="input"
              style={{ width: 120 }}
              placeholder="MC (1.21.4)"
              value={mcVersionFilter}
              onChange={(e) => setMcVersionFilter(e.target.value)}
            />
            <button type="submit" className="btn btn-primary btn-sm" disabled={searching}>
              <Search size={14} /> {searching ? 'Searching...' : 'Search Modrinth'}
            </button>
          </form>

          {searchResults.length > 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 10 }}>
              {searchResults.map((item) => {
                const installing = busyKey === `install:${item.projectId}`;
                return (
                  <div
                    key={item.projectId}
                    style={{
                      padding: 12,
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border-subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                      {item.iconUrl && (
                        <img
                          src={item.iconUrl}
                          alt=""
                          width={34}
                          height={34}
                          style={{ borderRadius: 6, objectFit: 'cover', flexShrink: 0 }}
                        />
                      )}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontWeight: 600, fontSize: 13 }}>{item.title}</div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                          {item.description.slice(0, 110)}
                        </div>
                      </div>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        marginTop: 'auto',
                      }}
                    >
                      <a
                        href={item.websiteUrl}
                        target="_blank"
                        rel="noreferrer"
                        style={{
                          fontSize: 11.5,
                          color: 'var(--text-muted)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                        }}
                      >
                        Modrinth <ExternalLink size={11} />
                      </a>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleInstall(item.projectId, item.title)}
                      >
                        <Download size={12} /> {installing ? 'Installing...' : 'Install'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Installed Mods / Plugins / Datapacks List */}
      <section className="panel">
        <div className="panel-header" style={{ flexWrap: 'wrap', gap: 10 }}>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Package size={16} /> Installed Addons ({allAddons.length})
            {data?.datapacksRelDir && (
              <span className="mono" style={{ fontSize: 11.5, fontWeight: 400, color: 'var(--text-muted)' }}>
                Datapacks dir: {data.datapacksRelDir}
              </span>
            )}
          </h2>
          <div className="btn-row">
            <input
              ref={bulkJarInputRef}
              type="file"
              multiple
              accept=".jar"
              style={{ display: 'none' }}
              onChange={(e) => {
                const files = e.target.files;
                void handleBulkUploadJars(files).finally(() => {
                  e.target.value = '';
                });
              }}
            />
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={Boolean(bulkJarUploading)}
              onClick={() => bulkJarInputRef.current?.click()}
            >
              <Upload size={13} />{' '}
              {bulkJarUploading
                ? `Uploading ${bulkJarUploading.current}/${bulkJarUploading.total}...`
                : `Upload ${folderFilter === 'plugins' || (folderFilter === 'all' && data?.defaultFolder === 'plugins') ? 'Plugin' : 'Mod'} .jar(s)`}
            </button>
            <input
              ref={datapackInputRef}
              type="file"
              accept=".zip"
              style={{ display: 'none' }}
              onChange={(e) => void handleUploadDatapack(e)}
            />
            <button
              type="button"
              className="btn btn-sm"
              disabled={uploadingDatapack}
              onClick={() => datapackInputRef.current?.click()}
            >
              <Upload size={13} /> {uploadingDatapack ? 'Uploading...' : 'Upload Datapack (.zip)'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={checkingUpdates}
              onClick={() => void handleCheckUpdates()}
            >
              <ArrowUpCircle size={13} /> {checkingUpdates ? 'Checking...' : 'Check Modrinth Updates'}
            </button>
            <button type="button" className="btn btn-sm" disabled={loading} onClick={() => void loadAddons()}>
              <RefreshCw size={13} /> Refresh
            </button>
          </div>
        </div>
        <div className="panel-body">
          {bulkJarUploading && (
            <div className="alert alert-info" style={{ marginBottom: 12 }}>
              Uploading <code className="mono">{bulkJarUploading.currentName}</code> ({bulkJarUploading.current} of{' '}
              {bulkJarUploading.total})...
            </div>
          )}
          <div className="btn-row" style={{ marginBottom: 12 }}>
            {(['all', 'mods', 'plugins', 'datapacks'] as const).map((key) => (
              <button
                key={key}
                type="button"
                className={`btn btn-sm ${folderFilter === key ? 'btn-primary' : ''}`}
                onClick={() => setFolderFilter(key)}
              >
                {key === 'all'
                  ? `All (${counts.all})`
                  : key === 'mods'
                    ? `Mods (${counts.mods})`
                    : key === 'plugins'
                      ? `Plugins (${counts.plugins})`
                      : `Datapacks (${counts.datapacks})`}
              </button>
            ))}
          </div>

          {!data || filteredAddons.length === 0 ? (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
              No {folderFilter === 'all' ? 'mods, plugins, or datapacks' : folderFilter} found yet. Search Modrinth
              above, upload a <code>.zip</code> datapack, or drop files in the <strong>Files</strong> tab.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {filteredAddons.map((addon) => {
                const availUpdate = addon.modrinthProjectId ? updateMap.get(addon.modrinthProjectId) : undefined;
                const folderLabel =
                  addon.folder === 'datapacks' ? `${data.datapacksRelDir ?? 'world/datapacks'}/` : `${addon.folder}/`;
                return (
                  <div
                    key={`${addon.folder}:${addon.filename}`}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      padding: '9px 12px',
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border-subtle)',
                      opacity: addon.enabled ? 1 : 0.65,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 13, wordBreak: 'break-word' }}>
                          {addon.modrinthTitle ?? addon.baseName}
                        </strong>
                        <span className="badge badge-stopped">{folderLabel}</span>
                        <span className={`badge ${addon.enabled ? 'badge-running' : 'badge-stopped'}`}>
                          {addon.enabled ? 'ENABLED' : 'DISABLED'}
                        </span>
                        {addon.modrinthVersionNumber && (
                          <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                            v{addon.modrinthVersionNumber}
                          </span>
                        )}
                      </div>
                      <div
                        className="mono"
                        style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2, wordBreak: 'break-all' }}
                      >
                        {addon.filename} • {formatSize(addon.sizeBytes)}
                      </div>
                    </div>

                    <div className="btn-row">
                      {availUpdate && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            void handleInstall(
                              availUpdate.projectId,
                              availUpdate.title,
                              availUpdate.latestVersionId,
                              addon.folder
                            )
                          }
                        >
                          <ArrowUpCircle size={13} /> Update to v{availUpdate.latestVersionNumber}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleToggle(addon)}
                      >
                        <Power size={12} /> {addon.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleRemove(addon)}
                      >
                        <Trash2 size={12} /> Remove
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
