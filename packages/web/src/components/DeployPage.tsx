import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  FileArchive,
  Image as ImageIcon,
  ImageOff,
  Layers,
  Play,
  Rocket,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  computeDockerMinecraftHeapMb,
  formatCpuCoresValue,
  groupCatalogTemplates,
  isMinecraftGameId,
  type CpuPriority,
  type CustomModpackLayout,
  type DockerReadinessStatus,
  type FactorioEdition,
  type FactorioReadinessResult,
  type GameTemplate,
  type HostMetrics,
  type RuntimeKind,
  type StagedModpackUploadResult,
  type ZomboidModFormat,
  type ZomboidWorkshopModEntry,
} from '@serverforge/shared';
import { api } from '../api';
import { CurseForgeBrowser, type SelectedCurseForgePack } from './CurseForgeBrowser';
import { DockerSetupCard } from './DockerSetupCard';
import { GameArtwork, useShowBoxArt } from './GameArtwork';
import { ModrinthBrowser, type SelectedModrinthPack } from './ModrinthBrowser';
import { ZomboidWorkshopDeployPicker, buildZomboidWorkshopConfigPatch } from './ZomboidWorkshopDeployPicker';

interface DeployPageProps {
  catalog: GameTemplate[];
  metrics: HostMetrics | null;
  onDeployed: (instanceId: string, autoBoot?: boolean) => void;
  onGoToSettings: () => void;
}

const DOCKER_ONLY_FIELDS = new Set(['CF_FORCE_SYNCHRONIZE']);
const FACTORIO_HIDDEN_FROM_MAIN_GRID = new Set([
  'FACTORIO_EDITION',
  'FACTORIO_SOURCE',
  'FACTORIO_USERNAME',
  'FACTORIO_TOKEN',
]);
const FACTORIO_ADVANCED_FIELDS = new Set(['FACTORIO_SOURCE', 'FACTORIO_USERNAME', 'FACTORIO_TOKEN']);
const ZOMBOID_HIDDEN_FROM_MAIN_GRID = new Set(['WORKSHOP_ITEMS', 'MOD_IDS']);

function formatMbLimit(mb: number): string {
  return mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`;
}

function formatByteProgress(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function describeCustomPackLayout(layout: CustomModpackLayout): string {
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

function buildTemplateDefaults(tpl: GameTemplate): Record<string, string | number | boolean> {
  const defaults: Record<string, string | number | boolean> = {};
  for (const field of tpl.configFields) {
    if (field.default !== undefined) {
      defaults[field.key] = field.default;
    } else if (field.type === 'boolean') {
      defaults[field.key] = false;
    } else {
      defaults[field.key] = '';
    }
  }
  return defaults;
}

export function DeployPage({ catalog, metrics, onDeployed, onGoToSettings }: DeployPageProps) {
  const tiles = useMemo(() => groupCatalogTemplates(catalog), [catalog]);
  const [selectedId, setSelectedId] = useState<string>(tiles[0]?.variants[0]?.id ?? catalog[0]?.id ?? '');
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [showBoxArt, setShowBoxArt] = useShowBoxArt();

  const genrePills = useMemo(() => {
    const counts = new Map<string, number>();
    let customCount = 0;
    for (const tile of tiles) {
      if (tile.isCustom) customCount += 1;
      for (const genre of tile.genres) {
        counts.set(genre, (counts.get(genre) ?? 0) + 1);
      }
    }
    const sorted = Array.from(counts.entries())
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
      .map(([label, count]) => ({ id: label, label, count }));
    if (customCount > 0) {
      sorted.push({ id: '__custom__', label: 'Custom', count: customCount });
    }
    return [{ id: 'all', label: 'All', count: tiles.length }, ...sorted];
  }, [tiles]);

  const filteredTiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tiles.filter((tile) => {
      if (categoryFilter === '__custom__') {
        if (!tile.isCustom) return false;
      } else if (categoryFilter !== 'all') {
        if (!tile.genres.includes(categoryFilter)) return false;
      }
      if (!q) return true;
      const hay = [
        tile.name,
        tile.description,
        ...tile.genres,
        tile.isCustom ? 'custom' : '',
        ...tile.variants.map((v) => `${v.name} ${v.variantLabel ?? ''}`),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [tiles, searchQuery, categoryFilter]);

  const selected = catalog.find((t) => t.id === selectedId) ?? tiles[0]?.variants[0] ?? catalog[0] ?? null;
  const activeTile = tiles.find((tile) => tile.variants.some((v) => v.id === selected?.id)) ?? tiles[0] ?? null;

  const [name, setName] = useState('');
  const [defaultRuntimeSetting, setDefaultRuntimeSetting] = useState<RuntimeKind>('docker');
  const [runtime, setRuntime] = useState<RuntimeKind>('docker');
  const [dockerStatus, setDockerStatus] = useState<DockerReadinessStatus | null>(null);
  const [dockerLoading, setDockerLoading] = useState(false);
  const [memoryGb, setMemoryGb] = useState<number>(4);
  const [cpuLimitCores, setCpuLimitCores] = useState<number | null>(null);
  const [cpuPriority, setCpuPriority] = useState<CpuPriority>('normal');
  const [hostCpuReserveCores, setHostCpuReserveCores] = useState<number>(1);
  const [cpuInheritedFromSettings, setCpuInheritedFromSettings] = useState<boolean>(true);
  const [autoStart, setAutoStart] = useState(false);
  const [discordEnabled, setDiscordEnabled] = useState(true);
  const [config, setConfig] = useState<Record<string, string | number | boolean>>({});
  const [ports, setPorts] = useState<Record<string, number>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [factorioReadiness, setFactorioReadiness] = useState<FactorioReadinessResult | null>(null);
  const [zomboidEdition, setZomboidEdition] = useState<'vanilla' | 'modded'>('vanilla');
  const [zomboidMods, setZomboidMods] = useState<ZomboidWorkshopModEntry[]>([]);
  const [zomboidModFormat, setZomboidModFormat] = useState<ZomboidModFormat>('b42');
  const [zomboidMapsInput, setZomboidMapsInput] = useState('');
  const [maxModpackUploadMb, setMaxModpackUploadMb] = useState<number>(2048);
  const [stagedModpack, setStagedModpack] = useState<StagedModpackUploadResult | null>(null);
  const [modpackUploading, setModpackUploading] = useState(false);
  const [modpackProgress, setModpackProgress] = useState<{ loaded: number; total: number; percent: number } | null>(
    null
  );
  const [modpackDragOver, setModpackDragOver] = useState(false);
  const [modpackError, setModpackError] = useState<string | null>(null);
  const customPackInputRef = useRef<HTMLInputElement | null>(null);
  const runtimeTouchedRef = useRef<boolean>(false);
  const cpuTouchedRef = useRef<boolean>(false);

  const loadDockerStatus = useCallback(async () => {
    if (metrics?.runtimesAvailable?.mock) return;
    setDockerLoading(true);
    try {
      const status = await api.getDockerStatus();
      setDockerStatus(status);
    } catch {
      // non-fatal
    } finally {
      setDockerLoading(false);
    }
  }, [metrics?.runtimesAvailable?.mock]);

  useEffect(() => {
    if (metrics?.runtimesAvailable?.mock) return;
    void loadDockerStatus();
  }, [loadDockerStatus, metrics?.runtimesAvailable?.docker, metrics?.runtimesAvailable?.mock]);

  useEffect(() => {
    api
      .getSettings()
      .then((s) => {
        if (typeof s.maxModpackUploadMb === 'number' && s.maxModpackUploadMb >= 100) {
          setMaxModpackUploadMb(s.maxModpackUploadMb);
        }
        if (typeof s.hostCpuReserveCores === 'number') {
          setHostCpuReserveCores(s.hostCpuReserveCores);
        }
        if (!cpuTouchedRef.current) {
          setCpuLimitCores(s.defaultCpuLimitCores ?? null);
          setCpuPriority(s.defaultCpuPriority ?? 'normal');
          setCpuInheritedFromSettings(true);
        }
        if (s.defaultRuntime === 'native' || s.defaultRuntime === 'docker') {
          setDefaultRuntimeSetting(s.defaultRuntime);
          if (!runtimeTouchedRef.current && selected) {
            setRuntime(
              s.defaultRuntime === 'docker' && selected.runtimes.docker
                ? 'docker'
                : selected.runtimes.native
                  ? 'native'
                  : 'docker'
            );
          }
        }
      })
      .catch(() => {
        // non-fatal, keep default 2048 MB
      });
  }, []);

  const lastTileKeyRef = useRef<string | null>(null);
  const lastTemplateRef = useRef<GameTemplate | null>(null);
  const lastAutoNameRef = useRef<string>('');
  const lastRecommendedRamRef = useRef<number>(4);
  const factorioProbeSeqRef = useRef<number>(0);

  const isFactorioNative = selected?.id === 'factorio' && runtime === 'native';
  const factorioEdition: FactorioEdition =
    String(config.FACTORIO_EDITION ?? 'alpha') === 'expansion' ? 'expansion' : 'alpha';

  const runFactorioProbe = useCallback(async () => {
    const seq = ++factorioProbeSeqRef.current;
    try {
      const res = await api.checkFactorioReadiness({
        sourceOverride: String(config.FACTORIO_SOURCE ?? ''),
        username: String(config.FACTORIO_USERNAME ?? ''),
        token: String(config.FACTORIO_TOKEN ?? ''),
        edition: factorioEdition,
      });
      if (seq === factorioProbeSeqRef.current) {
        setFactorioReadiness(res);
      }
    } catch {
      if (seq === factorioProbeSeqRef.current) {
        setFactorioReadiness(null);
      }
    }
  }, [config.FACTORIO_SOURCE, config.FACTORIO_USERNAME, config.FACTORIO_TOKEN, factorioEdition]);

  useEffect(() => {
    if (!isFactorioNative) {
      setFactorioReadiness(null);
      return;
    }
    const timer = setTimeout(() => {
      void runFactorioProbe();
    }, 250);
    return () => clearTimeout(timer);
  }, [isFactorioNative, runFactorioProbe]);

  useEffect(() => {
    if (!selected || !activeTile) return;
    const sameTileSwitch = lastTileKeyRef.current === activeTile.key;
    const prevTemplate = lastTemplateRef.current;
    const nextAutoName = `${selected.shortName} Server`;
    const nextDefaults = buildTemplateDefaults(selected);
    const nextDefaultPorts: Record<string, number> = Object.fromEntries(
      selected.ports.map((p) => [p.key, p.defaultPort])
    );

    if (sameTileSwitch && prevTemplate) {
      // Preserve shared form inputs (custom name, RAM, Auto-Start, Discord toggle, shared config keys)
      // when switching editions inside a unified tile (e.g. Minecraft Standard <-> CurseForge Modpack).
      setName((prevName) => (!prevName.trim() || prevName === lastAutoNameRef.current ? nextAutoName : prevName));
      setMemoryGb((prevRam) => {
        if (prevRam === lastRecommendedRamRef.current) {
          return selected.resources.recommendedRamGb;
        }
        return Math.max(prevRam, selected.resources.minRamGb);
      });
      setRuntime((prevRuntime) => {
        if (runtimeTouchedRef.current) {
          if (prevRuntime === 'docker' && selected.runtimes.docker) return 'docker';
          if (prevRuntime === 'native' && selected.runtimes.native) return 'native';
        }
        return defaultRuntimeSetting === 'docker' && selected.runtimes.docker
          ? 'docker'
          : selected.runtimes.native
            ? 'native'
            : 'docker';
      });
      setConfig((prevConfig) => {
        const merged = { ...nextDefaults };
        for (const field of selected.configFields) {
          const prevField = prevTemplate.configFields.find((f) => f.key === field.key);
          if (!prevField || prevField.type !== field.type) continue;
          const prevVal = prevConfig[field.key];
          if (prevVal === undefined) continue;
          // Don't carry over an unmodified edition-specific default (like MOTD)
          if (prevField.default !== undefined && prevVal === prevField.default) continue;
          if (field.type === 'select' && field.options && !field.options.includes(String(prevVal))) continue;
          merged[field.key] = prevVal;
        }
        return merged;
      });
      setPorts((prevPorts) => {
        const merged = { ...nextDefaultPorts };
        for (const p of selected.ports) {
          if (prevPorts[p.key] !== undefined) merged[p.key] = prevPorts[p.key];
        }
        return merged;
      });
    } else {
      setName(nextAutoName);
      runtimeTouchedRef.current = false;
      setRuntime(
        defaultRuntimeSetting === 'docker' && selected.runtimes.docker
          ? 'docker'
          : selected.runtimes.native
            ? 'native'
            : 'docker'
      );
      setMemoryGb(selected.resources.recommendedRamGb);
      setAutoStart(false);
      setDiscordEnabled(true);
      setConfig(nextDefaults);
      setPorts(nextDefaultPorts);
      setZomboidEdition('vanilla');
      setZomboidMods([]);
      setZomboidModFormat('b42');
      setZomboidMapsInput('');
    }

    lastTileKeyRef.current = activeTile.key;
    lastTemplateRef.current = selected;
    lastAutoNameRef.current = nextAutoName;
    lastRecommendedRamRef.current = selected.resources.recommendedRamGb;
    setError(null);
  }, [selected?.id, activeTile?.key, defaultRuntimeSetting]);

  const handleZomboidEditionChange = (nextEdition: 'vanilla' | 'modded') => {
    setZomboidEdition(nextEdition);
    if (nextEdition === 'vanilla') {
      setConfig((prev) => ({
        ...prev,
        WORKSHOP_ITEMS: '',
        MOD_IDS: '',
        MOD_FORMAT: 'b42',
        MAP_FOLDERS: '',
        ZOMBOID_MOD_MANIFEST: '',
      }));
    } else {
      setMemoryGb((prev) => Math.max(prev, 10));
      setConfig((prev) => ({
        ...prev,
        ...buildZomboidWorkshopConfigPatch(zomboidMods, zomboidModFormat, zomboidMapsInput),
      }));
    }
  };

  const handleZomboidWorkshopChange = (next: {
    mods: ZomboidWorkshopModEntry[];
    modFormat: ZomboidModFormat;
    mapsInput: string;
  }) => {
    setZomboidMods(next.mods);
    setZomboidModFormat(next.modFormat);
    setZomboidMapsInput(next.mapsInput);
    setConfig((prev) => ({
      ...prev,
      ...buildZomboidWorkshopConfigPatch(next.mods, next.modFormat, next.mapsInput),
    }));
  };

  const handleSelectCurseForgePack = (pack: SelectedCurseForgePack) => {
    setName(pack.packName.slice(0, 56));
    setMemoryGb((prev) => Math.max(prev, 8));
    setConfig((prev) => ({
      ...prev,
      CF_SLUG: pack.slug,
      CF_FILE_ID: pack.fileId,
      CF_PAGE_URL: pack.pageUrl,
      JAVA_IMAGE_TAG: pack.javaTag,
      MOTD: `${pack.packName} — ServerForge`,
      ...(pack.serverPackZipUrl !== undefined ? { SERVER_PACK_ZIP: pack.serverPackZipUrl } : {}),
    }));
  };

  const handleSelectModrinthPack = (pack: SelectedModrinthPack) => {
    setName(pack.packName.slice(0, 56));
    setMemoryGb((prev) => Math.max(prev, 6));
    setConfig((prev) => ({
      ...prev,
      MR_PROJECT_ID: pack.slug,
      MR_VERSION_ID: pack.versionId,
      JAVA_IMAGE_TAG: pack.javaTag,
      MOTD: `${pack.packName} — ServerForge`,
    }));
  };

  const handleUploadCustomModpack = async (file: File | null | undefined) => {
    if (!file) return;
    setModpackError(null);
    if (!file.name.toLowerCase().endsWith('.zip')) {
      setModpackError('Please select a .zip archive containing your custom modpack.');
      return;
    }
    const maxBytes = maxModpackUploadMb * 1024 * 1024;
    if (file.size > maxBytes) {
      setModpackError(
        `Archive is ${formatByteProgress(file.size)}, which exceeds the current ${formatMbLimit(maxModpackUploadMb)} upload limit. Raise the limit in Settings -> General & Guardrails.`
      );
      return;
    }

    const previousUploadId = stagedModpack?.uploadId;
    setModpackUploading(true);
    setModpackProgress({ loaded: 0, total: file.size, percent: 0 });
    try {
      const result = await api.uploadStagedModpack(file, (loaded, total, percent) => {
        setModpackProgress({ loaded, total, percent });
      });
      if (previousUploadId) {
        void api.deleteStagedModpack(previousUploadId).catch(() => {});
      }
      setStagedModpack(result);

      const cleanPackName = result.filename
        .replace(/\.zip$/i, '')
        .replace(/[_-]+/g, ' ')
        .trim();
      if (cleanPackName) {
        setName((prev) => (!prev.trim() || prev === lastAutoNameRef.current ? cleanPackName.slice(0, 56) : prev));
      }
      setConfig((prev) => {
        const next: Record<string, string | number | boolean> = {
          ...prev,
          CUSTOM_PACK_SOURCE: result.stagedSource,
        };
        if (result.layout === 'server_pack') {
          next.SERVER_TYPE =
            result.detectedLoaderHint &&
            (result.detectedLoaderHint === 'FORGE' ||
              result.detectedLoaderHint === 'NEOFORGE' ||
              result.detectedLoaderHint === 'FABRIC')
              ? result.detectedLoaderHint
              : 'AUTO_DETECT';
        } else if (
          result.detectedLoaderHint === 'FORGE' ||
          result.detectedLoaderHint === 'NEOFORGE' ||
          result.detectedLoaderHint === 'FABRIC'
        ) {
          next.SERVER_TYPE = result.detectedLoaderHint;
        }
        if (result.detectedMcVersionHint) {
          next.MC_VERSION = result.detectedMcVersionHint;
        }
        if (cleanPackName && String(prev.MOTD ?? '') === 'ServerForge Custom Modpack') {
          next.MOTD = `${cleanPackName} — ServerForge`;
        }
        return next;
      });
    } catch (err) {
      setModpackError(err instanceof Error ? err.message : 'Failed to upload custom modpack ZIP.');
    } finally {
      setModpackUploading(false);
      setModpackProgress(null);
    }
  };

  const handleRemoveStagedModpack = async () => {
    const uploadId = stagedModpack?.uploadId;
    setStagedModpack(null);
    setModpackError(null);
    setConfig((prev) => ({ ...prev, CUSTOM_PACK_SOURCE: '' }));
    if (uploadId) {
      await api.deleteStagedModpack(uploadId).catch(() => {});
    }
  };

  const handleDeploy = async (startImmediately: boolean) => {
    if (!selected) return;
    setError(null);
    setSubmitting(true);
    try {
      // If Factorio needs a one-time Windows WSL2 enablement (or reboot) and ServerForge is not elevated,
      // open the server page cleanly in STOPPED state with the single-click setup card instead of flashing ERROR.
      const factorioWaitingForOneTimeSetup = Boolean(
        isFactorioNative && factorioReadiness && !factorioReadiness.ready && !factorioReadiness.canAutoEnableSilently
      );
      // If Docker is missing or waiting for WSL2/reboot, create the server stopped so the setup card handles it cleanly.
      const dockerWaitingForSetup = Boolean(
        runtime === 'docker' &&
          !metrics?.runtimesAvailable?.mock &&
          dockerStatus &&
          !dockerStatus.ready &&
          dockerStatus.state !== 'installed_stopped'
      );
      const effectiveStart = startImmediately && !factorioWaitingForOneTimeSetup && !dockerWaitingForSetup;

      // Defer boot to the Live Console view so image pulls, CurseForge/Modrinth downloads, and SteamCMD progress stream live.
      const deferStartToConsole = effectiveStart;
      const created = await api.createInstance({
        name: name.trim(),
        gameId: selected.id,
        runtime,
        memoryLimitMb: Math.round(memoryGb * 1024),
        ...(runtime === 'docker' ? { cpuLimitCores, cpuPriority } : {}),
        ports,
        config,
        autoStart,
        discordEnabled,
        startImmediately: false,
      });
      onDeployed(created.id, deferStartToConsole);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Deployment failed');
    } finally {
      setSubmitting(false);
    }
  };

  const visibleConfigFields = (selected?.configFields ?? []).filter((field) => {
    if (runtime === 'native' && DOCKER_ONLY_FIELDS.has(field.key)) {
      return false;
    }
    return true;
  });

  const mainConfigFields = isFactorioNative
    ? visibleConfigFields.filter((field) => !FACTORIO_HIDDEN_FROM_MAIN_GRID.has(field.key))
    : selected?.id === 'project-zomboid'
      ? visibleConfigFields.filter((field) => !ZOMBOID_HIDDEN_FROM_MAIN_GRID.has(field.key))
      : visibleConfigFields;
  const factorioAdvancedFields = isFactorioNative
    ? visibleConfigFields.filter((field) => FACTORIO_ADVANCED_FIELDS.has(field.key))
    : [];

  const showDockerOption = Boolean(selected?.runtimes.docker);

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>One-Click Deploy</h1>
          <p className="page-subtitle">
            Choose any game from your catalog to run locally on this server PC. Ports are automatically allocated
            without conflicts.
          </p>
        </div>
      </header>

      <div className="deploy-split">
        <section className="deploy-rail panel" aria-label="Game server templates">
          <div className="deploy-rail-controls">
            <div className="deploy-search-row">
              <div className="deploy-search-box">
                <Search size={14} className="deploy-search-icon" />
                <input
                  id="deploy-catalog-search"
                  type="text"
                  className="input deploy-search-input"
                  placeholder={`Search ${tiles.length} games...`}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="deploy-search-clear"
                    onClick={() => setSearchQuery('')}
                    aria-label="Clear search"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
              <button
                type="button"
                className={`btn btn-sm deploy-art-toggle ${showBoxArt ? 'active' : ''}`}
                onClick={() => setShowBoxArt(!showBoxArt)}
                title={showBoxArt ? 'Hide game box art' : 'Show game box art'}
                aria-pressed={showBoxArt}
              >
                {showBoxArt ? <ImageIcon size={14} /> : <ImageOff size={14} />}
                <span className="deploy-art-toggle-label">Art</span>
              </button>
            </div>

            <div className="filter-pills" role="group" aria-label="Filter games by genre">
              {genrePills.map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  className={`filter-pill ${categoryFilter === pill.id ? 'active' : ''}`}
                  onClick={() => setCategoryFilter(pill.id)}
                >
                  {pill.label} ({pill.count})
                </button>
              ))}
            </div>
          </div>

          <div className="deploy-rail-list" role="listbox" aria-label="Available game templates">
            {filteredTiles.map((tile) => {
              const isSelected = activeTile?.key === tile.key;
              return (
                <button
                  key={tile.key}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`deploy-rail-item ${isSelected ? 'selected' : ''}`}
                  style={tile.accentColor ? ({ '--tile-accent': tile.accentColor } as React.CSSProperties) : undefined}
                  onClick={() => {
                    if (!isSelected) {
                      setSelectedId(tile.variants[0].id);
                    }
                  }}
                >
                  <span className="deploy-rail-accent" />
                  {showBoxArt && (
                    <GameArtwork
                      name={tile.name}
                      accentColor={tile.accentColor}
                      boxArtUrl={tile.boxArtUrl}
                      steamStoreAppId={tile.steamStoreAppId}
                      size="md"
                    />
                  )}
                  <div className="deploy-rail-meta">
                    <div className="deploy-rail-title-row">
                      <span className="deploy-rail-name">{tile.name}</span>
                      {(tile.variants.length > 1 || tile.key === 'project-zomboid') && (
                        <span className="catalog-editions-pill">
                          {tile.variants.length > 1 ? tile.variants.length : 2} Editions
                        </span>
                      )}
                    </div>
                    <div className="deploy-rail-sub tabular">
                      <span className="deploy-rail-cat">
                        {tile.isCustom ? 'Custom' : tile.genres.slice(0, 2).join(' · ')}
                      </span>
                      <span>•</span>
                      <span>Min {tile.minRamGb} GB</span>
                    </div>
                  </div>
                </button>
              );
            })}
            {filteredTiles.length === 0 && (
              <div className="deploy-rail-empty">
                No games match &ldquo;{searchQuery}&rdquo;.{' '}
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setSearchQuery('');
                    setCategoryFilter('all');
                  }}
                >
                  Reset
                </button>
              </div>
            )}
          </div>
        </section>

        {selected && activeTile && (
          <section className="panel deploy-detail">
            <div className="deploy-hero">
              {showBoxArt && (
                <GameArtwork
                  name={activeTile.variants.length > 1 ? activeTile.name : selected.name}
                  accentColor={selected.accentColor ?? activeTile.accentColor}
                  boxArtUrl={selected.boxArtUrl ?? activeTile.boxArtUrl}
                  steamStoreAppId={selected.steamStoreAppId ?? activeTile.steamStoreAppId}
                  size="hero"
                />
              )}
              <div className="deploy-hero-body">
                <div className="deploy-hero-title-row">
                  <h2>Configure {activeTile.variants.length > 1 ? activeTile.name : selected.name}</h2>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                    {activeTile.genres.slice(0, 3).map((genre) => (
                      <span key={genre} className="catalog-cat">
                        {genre}
                      </span>
                    ))}
                  </div>
                </div>
                <p className="deploy-hero-desc">{selected.description}</p>
                <div className="deploy-hero-chips tabular">
                  <span>
                    RAM:{' '}
                    <strong>
                      {selected.resources.minRamGb}–{selected.resources.recommendedRamGb} GB
                    </strong>
                  </span>
                  <span>•</span>
                  <span>
                    Disk: <strong>{selected.resources.minDiskGb}+ GB</strong>
                  </span>
                  <span>•</span>
                  <span>
                    Ports:{' '}
                    <span className="mono">
                      {selected.ports.map((p) => `${p.defaultPort}/${p.protocol}`).join(', ')}
                    </span>
                  </span>
                </div>
              </div>
            </div>

            <div className="panel-body">
              {error && <div className="alert alert-error">{error}</div>}

              {activeTile.variants.length > 1 && (
                <div
                  className="edition-switcher-wrap"
                  role="radiogroup"
                  aria-label={`${activeTile.name} Server Edition`}
                >
                  <div className="edition-switcher-label">
                    <Layers size={14} />
                    <span>Server Edition</span>
                  </div>
                  <div className="edition-switcher">
                    {activeTile.variants.map((variant) => {
                      const isActive = selected.id === variant.id;
                      return (
                        <button
                          key={variant.id}
                          type="button"
                          role="radio"
                          aria-checked={isActive}
                          className={`edition-option ${isActive ? 'selected' : ''}`}
                          onClick={() => setSelectedId(variant.id)}
                        >
                          <div className="edition-option-head">
                            <span className="edition-option-title">{variant.variantLabel ?? variant.name}</span>
                            <span className="edition-option-ram tabular">Min {variant.resources.minRamGb} GB</span>
                          </div>
                          <span className="edition-option-desc">
                            {variant.variantDescription ?? variant.description}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {selected.id === 'project-zomboid' && (
                <>
                  <div className="edition-switcher-wrap" role="radiogroup" aria-label="Project Zomboid Server Edition">
                    <div className="edition-switcher-label">
                      <Layers size={14} />
                      <span>Server Edition</span>
                    </div>
                    <div className="edition-switcher">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={zomboidEdition === 'vanilla'}
                        className={`edition-option ${zomboidEdition === 'vanilla' ? 'selected' : ''}`}
                        onClick={() => handleZomboidEditionChange('vanilla')}
                      >
                        <div className="edition-option-head">
                          <span className="edition-option-title">Vanilla</span>
                          <span className="edition-option-ram tabular">Min 6 GB</span>
                        </div>
                        <span className="edition-option-desc">
                          Clean vanilla Knox County dedicated server. You can still add Steam Workshop mods anytime
                          later in Manage → Steam Workshop Mods.
                        </span>
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={zomboidEdition === 'modded'}
                        className={`edition-option ${zomboidEdition === 'modded' ? 'selected' : ''}`}
                        onClick={() => handleZomboidEditionChange('modded')}
                      >
                        <div className="edition-option-head">
                          <span className="edition-option-title">Steam Workshop (Modded)</span>
                          <span className="edition-option-ram tabular">Rec 10 GB</span>
                        </div>
                        <span className="edition-option-desc">
                          Paste a Steam Workshop Collection or individual Mod URL/ID (zero API key required).
                          Auto-formats Build 42 \ModID &amp; custom Map= entries.
                        </span>
                      </button>
                    </div>
                  </div>

                  {zomboidEdition === 'modded' && (
                    <ZomboidWorkshopDeployPicker
                      mods={zomboidMods}
                      modFormat={zomboidModFormat}
                      mapsInput={zomboidMapsInput}
                      onChange={handleZomboidWorkshopChange}
                    />
                  )}
                </>
              )}

              {selected.id === 'minecraft-curseforge' && (
                <CurseForgeBrowser onSelectPack={handleSelectCurseForgePack} onGoToSettings={onGoToSettings} />
              )}

              {selected.id === 'minecraft-curseforge' && runtime === 'native' && (
                <div className="alert alert-info" style={{ marginBottom: 16 }}>
                  <strong>Native Modpack Auto-Setup:</strong> ServerForge will automatically download &amp; extract the
                  CurseForge Server Pack ZIP, install the matching portable Java runtime (Java 8 / 17 / 21 / 25) if
                  needed, and stream setup progress to the Live Console. First boot may take 1–3 minutes depending on
                  pack size.
                </div>
              )}

              {selected.id === 'minecraft-modrinth' && <ModrinthBrowser onSelectPack={handleSelectModrinthPack} />}

              {selected.id === 'minecraft-modrinth' && runtime === 'native' && (
                <div className="alert alert-info" style={{ marginBottom: 16 }}>
                  <strong>Native Modrinth Auto-Setup:</strong> ServerForge downloads the <code>.mrpack</code> archive
                  directly from Modrinth (no API key needed), fetches server-side mods &amp; loader files, installs the
                  matching Java runtime automatically, and streams progress to the Live Console.
                </div>
              )}

              {selected.id === 'minecraft-custom' && (
                <>
                  <div
                    style={{
                      marginBottom: 16,
                      padding: 14,
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--bg-elevated)',
                      border: `1px dashed ${modpackDragOver ? 'var(--accent, #a855f7)' : 'var(--border-subtle)'}`,
                      transition: 'border-color 0.15s ease',
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setModpackDragOver(true);
                    }}
                    onDragLeave={() => setModpackDragOver(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setModpackDragOver(false);
                      const file = e.dataTransfer.files?.[0];
                      void handleUploadCustomModpack(file);
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                        marginBottom: 10,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <FileArchive size={16} color="#a855f7" />
                        <strong style={{ fontSize: 13.5 }}>Upload Custom / Private Modpack (.zip)</strong>
                      </div>
                      <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        Max {formatMbLimit(maxModpackUploadMb)} •{' '}
                        <button
                          type="button"
                          className="btn-link"
                          style={{
                            background: 'none',
                            border: 'none',
                            padding: 0,
                            color: 'var(--accent-text, #c084fc)',
                            cursor: 'pointer',
                            textDecoration: 'underline',
                            fontSize: 'inherit',
                          }}
                          onClick={onGoToSettings}
                        >
                          Adjust limit in Settings
                        </button>
                      </span>
                    </div>

                    <input
                      ref={customPackInputRef}
                      type="file"
                      accept=".zip"
                      style={{ display: 'none' }}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        void handleUploadCustomModpack(file);
                      }}
                    />

                    {modpackError && (
                      <div className="alert alert-error" style={{ marginBottom: 10 }}>
                        {modpackError}
                      </div>
                    )}

                    {modpackUploading && modpackProgress ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            fontSize: 12.5,
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <span>Uploading &amp; inspecting modpack ZIP...</span>
                          <span className="tabular">
                            {modpackProgress.percent}% ({formatByteProgress(modpackProgress.loaded)} /{' '}
                            {formatByteProgress(modpackProgress.total)})
                          </span>
                        </div>
                        <div
                          style={{
                            height: 8,
                            borderRadius: 999,
                            background: 'rgba(255,255,255,0.08)',
                            overflow: 'hidden',
                          }}
                        >
                          <div
                            style={{
                              width: `${modpackProgress.percent}%`,
                              height: '100%',
                              background: '#a855f7',
                              transition: 'width 0.15s ease',
                            }}
                          />
                        </div>
                      </div>
                    ) : stagedModpack ? (
                      <div
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                          padding: 10,
                          borderRadius: 'var(--radius-sm)',
                          background: 'rgba(168, 85, 247, 0.08)',
                          border: '1px solid rgba(168, 85, 247, 0.35)',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            flexWrap: 'wrap',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <CheckCircle2 size={15} color="#22c55e" />
                            <strong className="mono" style={{ fontSize: 12.5 }}>
                              {stagedModpack.filename}
                            </strong>
                            <span className="badge badge-running">
                              {describeCustomPackLayout(stagedModpack.layout)}
                            </span>
                            <span className="badge badge-stopped tabular">
                              {formatByteProgress(stagedModpack.sizeBytes)}
                            </span>
                            {stagedModpack.modCount > 0 && (
                              <span className="badge badge-stopped tabular">
                                {stagedModpack.modCount} mod JAR{stagedModpack.modCount === 1 ? '' : 's'}
                              </span>
                            )}
                            {stagedModpack.hasConfig && <span className="badge badge-stopped">config/</span>}
                            {stagedModpack.hasKubejs && <span className="badge badge-stopped">kubejs/</span>}
                            {stagedModpack.hasDatapacks && <span className="badge badge-stopped">datapacks/</span>}
                          </div>
                          <div className="btn-row">
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => customPackInputRef.current?.click()}
                            >
                              <Upload size={12} /> Replace ZIP
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => void handleRemoveStagedModpack()}
                            >
                              <Trash2 size={12} /> Remove
                            </button>
                          </div>
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          {stagedModpack.layout === 'server_pack'
                            ? 'Full server pack detected — ServerForge will extract it, run any bundled Forge/NeoForge installer if needed, and auto-select the right Java runtime.'
                            : stagedModpack.layout === 'flat_jars'
                              ? `Flat .jar archive detected — ServerForge will organize all ${stagedModpack.modCount} mod JAR(s) into mods/ and auto-install the selected modloader (${String(config.SERVER_TYPE ?? 'FORGE')} ${String(config.MC_VERSION ?? '')}) on first boot.`
                              : `Mods/config bundle detected — ServerForge will extract your pack and auto-install ${String(config.SERVER_TYPE ?? 'FORGE')} ${String(config.MC_VERSION ?? '')} + matching Java runtime on first boot.`}
                        </div>
                      </div>
                    ) : (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                          flexWrap: 'wrap',
                        }}
                      >
                        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', flex: '1 1 260px' }}>
                          Drag &amp; drop your friend&apos;s modpack <code>.zip</code> here (supports full Server Packs,{' '}
                          <code>mods/ + config/ + kubejs/</code> bundles, or a ZIP of flat <code>.jar</code> mods).
                          Optional — you can also deploy first and upload mods or a ZIP later in{' '}
                          <strong>Manage → Mods / Plugins / Datapacks</strong>.
                        </div>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => customPackInputRef.current?.click()}
                        >
                          <Upload size={13} /> Choose Modpack .zip
                        </button>
                      </div>
                    )}
                  </div>

                  <div
                    style={{
                      marginBottom: 16,
                      padding: 12,
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                        marginBottom: 8,
                      }}
                    >
                      <strong style={{ fontSize: 13 }}>Modloader (Auto-Installed if ZIP Has No Server JAR)</strong>
                      <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        Auto-selects Java 8 / 17 / 21 / 25 • Switchable anytime after deploy
                      </span>
                    </div>
                    <div className="btn-row">
                      {(['FORGE', 'NEOFORGE', 'FABRIC', 'AUTO_DETECT'] as const).map((loaderId) => {
                        const active = String(config.SERVER_TYPE ?? 'FORGE').toUpperCase() === loaderId;
                        return (
                          <button
                            key={loaderId}
                            type="button"
                            className={`btn btn-sm ${active ? 'btn-primary' : ''}`}
                            onClick={() =>
                              setConfig((prev) => ({
                                ...prev,
                                SERVER_TYPE: loaderId,
                              }))
                            }
                          >
                            {loaderId === 'FORGE'
                              ? 'Forge'
                              : loaderId === 'NEOFORGE'
                                ? 'NeoForge'
                                : loaderId === 'FABRIC'
                                  ? 'Fabric'
                                  : 'Auto-Detect (Full Server Pack)'}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}

              {selected.id === 'minecraft' && (
                <div
                  style={{
                    marginBottom: 16,
                    padding: 12,
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      flexWrap: 'wrap',
                      marginBottom: 8,
                    }}
                  >
                    <strong style={{ fontSize: 13 }}>
                      Quick Loader Picker (Vanilla / Paper / Fabric / Forge / NeoForge)
                    </strong>
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      Auto-selects Java 8 / 17 / 21 / 25 • Switchable anytime after deploy
                    </span>
                  </div>
                  <div className="btn-row">
                    {(['PAPER', 'VANILLA', 'FABRIC', 'FORGE', 'NEOFORGE'] as const).map((loaderId) => {
                      const active = String(config.SERVER_TYPE ?? 'PAPER').toUpperCase() === loaderId;
                      return (
                        <button
                          key={loaderId}
                          type="button"
                          className={`btn btn-sm ${active ? 'btn-primary' : ''}`}
                          onClick={() =>
                            setConfig((prev) => ({
                              ...prev,
                              SERVER_TYPE: loaderId,
                            }))
                          }
                        >
                          {loaderId === 'PAPER'
                            ? 'Paper (Plugins)'
                            : loaderId === 'VANILLA'
                              ? 'Vanilla'
                              : loaderId === 'FABRIC'
                                ? 'Fabric'
                                : loaderId === 'FORGE'
                                  ? 'Forge'
                                  : 'NeoForge'}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {isFactorioNative && (
                <>
                  <div
                    style={{
                      marginBottom: 12,
                      padding: 12,
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                        marginBottom: 8,
                      }}
                    >
                      <strong style={{ fontSize: 13 }}>Game Edition</strong>
                      <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        Free official Factorio dedicated server downloads automatically on first boot
                      </span>
                    </div>
                    <div className="btn-row">
                      {(
                        [
                          ['alpha', 'Base Game (2.0)'],
                          ['expansion', 'Space Age DLC'],
                        ] as const
                      ).map(([edId, label]) => {
                        const active = factorioEdition === edId;
                        return (
                          <button
                            key={edId}
                            type="button"
                            className={`btn btn-sm ${active ? 'btn-primary' : ''}`}
                            onClick={() =>
                              setConfig((prev) => ({
                                ...prev,
                                FACTORIO_EDITION: edId,
                              }))
                            }
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {factorioReadiness && (
                    <div
                      className={`alert ${factorioReadiness.ready ? 'alert-success' : 'alert-info'}`}
                      style={{
                        marginBottom: 16,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                      }}
                    >
                      {factorioReadiness.ready && <CheckCircle2 size={15} style={{ flexShrink: 0 }} />}
                      <span style={{ wordBreak: 'break-word' }}>{factorioReadiness.summary}</span>
                    </div>
                  )}
                </>
              )}

              {runtime === 'docker' &&
                !metrics?.runtimesAvailable?.mock &&
                dockerStatus &&
                (!dockerStatus.ready || dockerStatus.wslMirroredConflict) && (
                  <DockerSetupCard
                    mode="deploy"
                    status={dockerStatus}
                    loading={dockerLoading}
                    onRefresh={loadDockerStatus}
                    onSwitchToNative={
                      selected.runtimes.native
                        ? () => {
                            runtimeTouchedRef.current = true;
                            setRuntime('native');
                          }
                        : undefined
                    }
                  />
                )}

              <div className="form-grid">
                <div className="field">
                  <label htmlFor="deploy-name">Instance Display Name</label>
                  <input
                    id="deploy-name"
                    className="input"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    required
                  />
                </div>

                <div className="field">
                  <label htmlFor="deploy-runtime">Execution Runtime</label>
                  <select
                    id="deploy-runtime"
                    className="select"
                    value={runtime}
                    onChange={(e) => {
                      runtimeTouchedRef.current = true;
                      setRuntime(e.target.value as RuntimeKind);
                    }}
                  >
                    {showDockerOption && selected.runtimes.docker && (
                      <option value="docker">Docker Container ({selected.runtimes.docker.image}) — Recommended</option>
                    )}
                    {selected.runtimes.native && (
                      <option value="native">
                        Local Native Process ({selected.runtimes.native.installer.toUpperCase()} — runs directly on this
                        PC)
                      </option>
                    )}
                  </select>
                </div>

                <div className="field">
                  <label htmlFor="deploy-ram">RAM Allocation Cap (GB)</label>
                  <input
                    id="deploy-ram"
                    type="number"
                    min={selected.resources.minRamGb}
                    max={128}
                    step={1}
                    className="input tabular"
                    value={memoryGb}
                    onChange={(e) => setMemoryGb(Number(e.target.value))}
                  />
                  <span className="field-hint">
                    Minimum {selected.resources.minRamGb} GB • Recommended {selected.resources.recommendedRamGb} GB
                  </span>
                  {runtime === 'docker' &&
                    isMinecraftGameId(selected.id) &&
                    (() => {
                      const effectiveGb =
                        Number.isFinite(memoryGb) && memoryGb > 0 ? memoryGb : selected.resources.recommendedRamGb;
                      const heap = computeDockerMinecraftHeapMb(Math.round(effectiveGb * 1024), selected.id);
                      return (
                        <span className="field-hint">
                          Docker JVM: INIT_MEMORY={heap.initHeapMb}M · MAX_MEMORY={heap.maxHeapMb}M ({heap.overheadMb}M
                          off-heap headroom)
                        </span>
                      );
                    })()}
                </div>

                {runtime === 'docker' ? (
                  <>
                    <div className="field">
                      <label htmlFor="deploy-cpu-priority">CPU Contention Priority</label>
                      <select
                        id="deploy-cpu-priority"
                        className="select"
                        value={cpuPriority}
                        onChange={(e) => {
                          cpuTouchedRef.current = true;
                          setCpuInheritedFromSettings(false);
                          setCpuPriority(e.target.value as CpuPriority);
                        }}
                      >
                        <option value="low">Low — 512 shares (yields under contention)</option>
                        <option value="normal">Normal — 1024 shares (balanced default)</option>
                        <option value="high">High — 2048 shares (2× contention weight)</option>
                      </select>
                      <span className="field-hint">Idle CPU can still be used up to the core cap below.</span>
                    </div>

                    <div className="field full">
                      <label
                        htmlFor="deploy-cpu-cap"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          flexWrap: 'wrap',
                        }}
                      >
                        <span>CPU Core Cap (Docker CFS Limit)</span>
                        {cpuInheritedFromSettings && (
                          <span className="badge badge-running" style={{ fontSize: 11 }}>
                            Inherited from Settings default
                          </span>
                        )}
                      </label>
                      {(() => {
                        const hostCores = Math.max(1, metrics?.cpuCores ?? 8);
                        const dockerCores = metrics?.dockerCpuCores ?? null;
                        const effectiveCores =
                          dockerCores && dockerCores > 0 ? Math.min(hostCores, dockerCores) : hostCores;
                        const usableBudget = Math.max(0.5, Number((effectiveCores - hostCpuReserveCores).toFixed(2)));
                        const presets = [null, 1, 2, 4, 6].filter((v) => v === null || v <= effectiveCores);
                        const exceedsUsable = cpuLimitCores !== null && cpuLimitCores > usableBudget + 0.001;
                        return (
                          <>
                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                              <div className="btn-row">
                                {presets.map((preset) => {
                                  const active = cpuLimitCores === preset;
                                  return (
                                    <button
                                      key={preset === null ? 'unlimited' : preset}
                                      type="button"
                                      className={`btn btn-sm ${active ? 'btn-primary' : ''}`}
                                      onClick={() => {
                                        cpuTouchedRef.current = true;
                                        setCpuInheritedFromSettings(false);
                                        setCpuLimitCores(preset);
                                      }}
                                    >
                                      {preset === null ? 'Unlimited' : `${preset} ${preset === 1 ? 'core' : 'cores'}`}
                                    </button>
                                  );
                                })}
                              </div>
                              <input
                                id="deploy-cpu-cap"
                                type="number"
                                min={0.25}
                                max={effectiveCores}
                                step={0.25}
                                placeholder="Unlimited"
                                className="input tabular"
                                style={{ maxWidth: 140 }}
                                value={cpuLimitCores ?? ''}
                                onChange={(e) => {
                                  cpuTouchedRef.current = true;
                                  setCpuInheritedFromSettings(false);
                                  const raw = e.target.value.trim();
                                  if (!raw) {
                                    setCpuLimitCores(null);
                                    return;
                                  }
                                  const num = Number(raw);
                                  if (Number.isFinite(num) && num >= 0.25) {
                                    setCpuLimitCores(Math.min(effectiveCores, Math.round(num * 100) / 100));
                                  }
                                }}
                              />
                            </div>
                            <span
                              className="field-hint"
                              style={{ color: exceedsUsable ? 'var(--status-warn)' : undefined }}
                            >
                              {exceedsUsable
                                ? `Note: ${formatCpuCoresValue(cpuLimitCores!)} cores exceeds your ${formatCpuCoresValue(usableBudget)} core usable budget (${effectiveCores} available minus ${formatCpuCoresValue(hostCpuReserveCores)} OS reserve).`
                                : `${cpuLimitCores === null ? 'Unlimited' : `${formatCpuCoresValue(cpuLimitCores)} ${cpuLimitCores === 1 ? 'core' : 'cores'}`} of ${effectiveCores} available cores • Can be tuned live later without restarting.`}
                            </span>
                          </>
                        );
                      })()}
                    </div>
                  </>
                ) : (
                  <div className="field">
                    <label>CPU Limits</label>
                    <span className="field-hint" style={{ paddingTop: 6 }}>
                      CPU core caps and priority weights require the Docker Container runtime.
                    </span>
                  </div>
                )}

                <div className="field" style={{ justifyContent: 'center' }}>
                  <label className="checkbox-row">
                    <input
                      id="deploy-discord-enabled"
                      type="checkbox"
                      checked={discordEnabled}
                      onChange={(e) => setDiscordEnabled(e.target.checked)}
                    />
                    <span>Allow authorized Discord members to temporarily boot this server</span>
                  </label>
                  <label className="checkbox-row" style={{ paddingTop: 2 }}>
                    <input
                      id="deploy-autostart"
                      type="checkbox"
                      checked={autoStart}
                      onChange={(e) => setAutoStart(e.target.checked)}
                    />
                    <span>Auto-start when server PC boots (after daily morning restart)</span>
                  </label>
                </div>

                {selected.ports.map((portSpec) => (
                  <div className="field" key={`port-${portSpec.key}`}>
                    <label htmlFor={`deploy-port-${portSpec.key}`}>
                      {portSpec.label} ({portSpec.protocol.toUpperCase()})
                    </label>
                    <input
                      id={`deploy-port-${portSpec.key}`}
                      type="number"
                      min={1024}
                      max={65535}
                      step={1}
                      className="input tabular"
                      value={ports[portSpec.key] ?? portSpec.defaultPort}
                      onChange={(e) =>
                        setPorts((prev) => ({
                          ...prev,
                          [portSpec.key]: Number(e.target.value),
                        }))
                      }
                    />
                    <span className="field-hint">
                      Default {portSpec.defaultPort}/{portSpec.protocol} • Change if your router blocks the default port
                    </span>
                  </div>
                ))}

                {mainConfigFields.map((field) => (
                  <div key={field.key} className="field">
                    <label htmlFor={`cfg-${field.key}`}>
                      {field.label} {field.autoGenerate ? '(auto-generated if blank)' : ''}
                    </label>

                    {field.type === 'select' && field.options ? (
                      <select
                        id={`cfg-${field.key}`}
                        className="select"
                        value={String(config[field.key] ?? field.default ?? '')}
                        onChange={(e) => setConfig((prev) => ({ ...prev, [field.key]: e.target.value }))}
                      >
                        {field.options.map((opt) => (
                          <option key={opt} value={opt}>
                            {field.key === 'FACTORIO_EDITION'
                              ? opt === 'expansion'
                                ? 'Space Age DLC (expansion)'
                                : 'Base Game (alpha)'
                              : opt}
                          </option>
                        ))}
                      </select>
                    ) : field.type === 'boolean' ? (
                      <label className="checkbox-row">
                        <input
                          id={`cfg-${field.key}`}
                          type="checkbox"
                          checked={Boolean(config[field.key])}
                          onChange={(e) => setConfig((prev) => ({ ...prev, [field.key]: e.target.checked }))}
                        />
                        <span>Enabled</span>
                      </label>
                    ) : field.type === 'number' ? (
                      <input
                        id={`cfg-${field.key}`}
                        type="number"
                        className="input tabular"
                        min={field.min}
                        max={field.max}
                        value={Number(config[field.key] ?? field.default ?? 0)}
                        onChange={(e) => setConfig((prev) => ({ ...prev, [field.key]: Number(e.target.value) }))}
                      />
                    ) : (
                      <input
                        id={`cfg-${field.key}`}
                        type={field.type === 'secret' ? 'password' : 'text'}
                        className="input"
                        placeholder={field.autoGenerate ? 'Leave blank to auto-generate securely' : ''}
                        value={String(config[field.key] ?? '')}
                        onChange={(e) => setConfig((prev) => ({ ...prev, [field.key]: e.target.value }))}
                      />
                    )}

                    {field.description && <span className="field-hint">{field.description}</span>}
                  </div>
                ))}
              </div>

              {factorioAdvancedFields.length > 0 && (
                <details
                  style={{
                    marginTop: 16,
                    padding: '10px 12px',
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <summary
                    style={{
                      cursor: 'pointer',
                      fontSize: 12.5,
                      color: 'var(--text-secondary)',
                      userSelect: 'none',
                    }}
                  >
                    Advanced: Custom Local Factorio Folder / ZIP or Factorio.com Login (Optional)
                  </summary>
                  <div className="form-grid" style={{ marginTop: 12 }}>
                    {factorioAdvancedFields.map((field) => (
                      <div key={field.key} className="field">
                        <label htmlFor={`cfg-${field.key}`}>{field.label}</label>
                        <input
                          id={`cfg-${field.key}`}
                          type={field.type === 'secret' ? 'password' : 'text'}
                          className="input"
                          value={String(config[field.key] ?? '')}
                          onChange={(e) => setConfig((prev) => ({ ...prev, [field.key]: e.target.value }))}
                        />
                        {field.description && <span className="field-hint">{field.description}</span>}
                      </div>
                    ))}
                  </div>
                </details>
              )}

              <div
                className="btn-row"
                style={{ marginTop: 22, paddingTop: 16, borderTop: '1px solid var(--border-subtle)' }}
              >
                <button
                  id="deploy-and-start-btn"
                  type="button"
                  className="btn btn-primary"
                  disabled={submitting || modpackUploading || name.trim().length < 2}
                  onClick={() => handleDeploy(true)}
                >
                  <Rocket size={15} />
                  {submitting ? 'Deploying...' : modpackUploading ? 'Uploading Modpack...' : 'Deploy & Boot Now'}
                </button>
                <button
                  id="deploy-stopped-btn"
                  type="button"
                  className="btn"
                  disabled={submitting || modpackUploading || name.trim().length < 2}
                  onClick={() => handleDeploy(false)}
                >
                  <Play size={14} />
                  Deploy Ready (Boot Later)
                </button>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
