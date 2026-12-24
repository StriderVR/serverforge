import type React from 'react';
import { RotateCcw, Star } from 'lucide-react';
import type { CatalogDeployTile } from '@serverforge/shared';
import { GameArtwork } from '../GameArtwork';
import { CatalogFilterBar } from './CatalogFilterBar';
import {
  formatTileRuntimeLabel,
  type CatalogSortMode,
  type GenreOption,
  type RuntimeFilter,
} from './catalog-filter-utils';
import type { DeployViewMode } from './useDeployPreferences';

export interface DeployGameGalleryProps {
  tiles: readonly CatalogDeployTile[];
  totalCount: number;
  genreOptions: readonly GenreOption[];
  searchQuery: string;
  onSearchChange: (value: string) => void;
  genreFilter: string;
  onGenreChange: (value: string) => void;
  runtimeFilter: RuntimeFilter;
  onRuntimeChange: (value: RuntimeFilter) => void;
  sortMode: CatalogSortMode;
  onSortChange: (value: CatalogSortMode) => void;
  viewMode: DeployViewMode;
  onViewModeChange: (value: DeployViewMode) => void;
  showBoxArt: boolean;
  onToggleBoxArt: () => void;
  pinnedCount: number;
  isPinned: (tileKey: string) => boolean;
  onTogglePin: (tileKey: string) => void;
  onSelectTile: (tile: CatalogDeployTile) => void;
  onResetFilters: () => void;
}

function getEditionCount(tile: CatalogDeployTile): number | null {
  if (tile.variants.length > 1) return tile.variants.length;
  if (tile.key === 'project-zomboid') return 2;
  return null;
}

export function DeployGameGallery({
  tiles,
  totalCount,
  genreOptions,
  searchQuery,
  onSearchChange,
  genreFilter,
  onGenreChange,
  runtimeFilter,
  onRuntimeChange,
  sortMode,
  onSortChange,
  viewMode,
  onViewModeChange,
  showBoxArt,
  onToggleBoxArt,
  pinnedCount,
  isPinned,
  onTogglePin,
  onSelectTile,
  onResetFilters,
}: DeployGameGalleryProps) {
  const hasActiveFilters = Boolean(searchQuery.trim() || genreFilter !== 'all' || runtimeFilter !== 'all');

  return (
    <section className="panel deploy-gallery" aria-label="Game server templates">
      <div className="deploy-gallery-header">
        <CatalogFilterBar
          searchQuery={searchQuery}
          onSearchChange={onSearchChange}
          searchPlaceholder={`Search ${totalCount} games...`}
          searchInputId="deploy-catalog-search"
          genreFilter={genreFilter}
          onGenreChange={onGenreChange}
          genreOptions={genreOptions}
          totalCount={totalCount}
          runtimeFilter={runtimeFilter}
          onRuntimeChange={onRuntimeChange}
          sortMode={sortMode}
          onSortChange={onSortChange}
          viewMode={viewMode}
          onViewModeChange={onViewModeChange}
          showBoxArt={showBoxArt}
          onToggleBoxArt={onToggleBoxArt}
        />
      </div>

      <div className="deploy-gallery-meta">
        <span className="tabular">
          Showing <strong>{tiles.length}</strong> of {totalCount} games
          {pinnedCount > 0 ? ` • ${pinnedCount} pinned` : ''}
        </span>
        {hasActiveFilters ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onResetFilters}>
            <RotateCcw size={13} />
            Reset filters
          </button>
        ) : (
          <span className="deploy-gallery-hint">Select a game to configure &amp; deploy</span>
        )}
      </div>

      <div className="deploy-gallery-body">
        {tiles.length === 0 ? (
          <div className="deploy-gallery-empty">
            <p>
              No games match your current filters
              {searchQuery.trim() ? ` for “${searchQuery.trim()}”` : ''}.
            </p>
            <button type="button" className="btn btn-sm" onClick={onResetFilters}>
              <RotateCcw size={13} />
              Reset filters
            </button>
          </div>
        ) : viewMode === 'grid' ? (
          <div className="deploy-card-grid" role="listbox" aria-label="Available game templates">
            {tiles.map((tile) => {
              const pinned = isPinned(tile.key);
              const editions = getEditionCount(tile);
              const runtimeLabel = formatTileRuntimeLabel(tile);
              const genreLabel = tile.isCustom ? 'Custom' : tile.genres.slice(0, 2).join(' · ');

              return (
                <article
                  key={tile.key}
                  className={`deploy-card ${showBoxArt ? 'with-art' : 'no-art'} ${pinned ? 'pinned' : ''}`}
                  style={tile.accentColor ? ({ '--tile-accent': tile.accentColor } as React.CSSProperties) : undefined}
                >
                  <button
                    type="button"
                    className={`deploy-pin-btn ${pinned ? 'active' : ''}`}
                    onClick={() => onTogglePin(tile.key)}
                    aria-pressed={pinned}
                    aria-label={pinned ? `Unpin ${tile.name}` : `Pin ${tile.name}`}
                    title={pinned ? `Unpin ${tile.name}` : `Pin ${tile.name}`}
                  >
                    <Star size={14} fill={pinned ? 'currentColor' : 'none'} />
                  </button>

                  <button
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="deploy-card-trigger"
                    onClick={() => onSelectTile(tile)}
                  >
                    {showBoxArt ? (
                      <div className="deploy-card-banner">
                        <GameArtwork
                          name={tile.name}
                          accentColor={tile.accentColor}
                          boxArtUrl={tile.boxArtUrl}
                          steamStoreAppId={tile.steamStoreAppId}
                          size="card"
                        />
                        {editions && (
                          <span className="catalog-editions-pill deploy-card-editions">{editions} Editions</span>
                        )}
                      </div>
                    ) : (
                      <span className="deploy-card-accent-bar" aria-hidden="true" />
                    )}

                    <div className="deploy-card-content">
                      <div className="deploy-card-title-row">
                        <span className="deploy-card-name">{tile.name}</span>
                        {!showBoxArt && editions && <span className="catalog-editions-pill">{editions} Editions</span>}
                      </div>
                      <div className="deploy-card-genres">{genreLabel}</div>
                      <div className="deploy-card-specs tabular">
                        <span>Min {tile.minRamGb} GB</span>
                        <span>{runtimeLabel}</span>
                      </div>
                    </div>
                  </button>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="deploy-list" role="listbox" aria-label="Available game templates">
            {tiles.map((tile) => {
              const pinned = isPinned(tile.key);
              const editions = getEditionCount(tile);
              const runtimeLabel = formatTileRuntimeLabel(tile);
              const genreLabel = tile.isCustom ? 'Custom' : tile.genres.slice(0, 2).join(' · ');

              return (
                <div
                  key={tile.key}
                  className={`deploy-list-row ${pinned ? 'pinned' : ''}`}
                  style={tile.accentColor ? ({ '--tile-accent': tile.accentColor } as React.CSSProperties) : undefined}
                >
                  <button
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="deploy-list-trigger"
                    onClick={() => onSelectTile(tile)}
                  >
                    <span className="deploy-list-accent" aria-hidden="true" />
                    {showBoxArt && (
                      <GameArtwork
                        name={tile.name}
                        accentColor={tile.accentColor}
                        boxArtUrl={tile.boxArtUrl}
                        steamStoreAppId={tile.steamStoreAppId}
                        size="sm"
                      />
                    )}
                    <div className="deploy-list-main">
                      <div className="deploy-list-title-wrap">
                        <span className="deploy-list-name">{tile.name}</span>
                        {editions && <span className="catalog-editions-pill">{editions} Editions</span>}
                      </div>
                      <span className="deploy-list-genres">{genreLabel}</span>
                    </div>
                    <div className="deploy-list-specs tabular">
                      <span className="deploy-list-runtime">{runtimeLabel}</span>
                      <span className="deploy-list-ram">Min {tile.minRamGb} GB</span>
                    </div>
                  </button>

                  <button
                    type="button"
                    className={`deploy-pin-btn deploy-list-pin ${pinned ? 'active' : ''}`}
                    onClick={() => onTogglePin(tile.key)}
                    aria-pressed={pinned}
                    aria-label={pinned ? `Unpin ${tile.name}` : `Pin ${tile.name}`}
                    title={pinned ? `Unpin ${tile.name}` : `Pin ${tile.name}`}
                  >
                    <Star size={14} fill={pinned ? 'currentColor' : 'none'} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
