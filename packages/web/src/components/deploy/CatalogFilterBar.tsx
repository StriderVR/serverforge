import { Image as ImageIcon, ImageOff, LayoutGrid, List, Search, X } from 'lucide-react';
import type { CatalogSortMode, GenreOption, RuntimeFilter } from './catalog-filter-utils';
import type { DeployViewMode } from './useDeployPreferences';

export interface CatalogFilterBarProps {
  searchQuery: string;
  onSearchChange: (value: string) => void;
  searchPlaceholder: string;
  searchInputId?: string;
  genreFilter: string;
  onGenreChange: (value: string) => void;
  genreOptions: readonly GenreOption[];
  totalCount: number;
  runtimeFilter: RuntimeFilter;
  onRuntimeChange: (value: RuntimeFilter) => void;
  sortMode?: CatalogSortMode;
  onSortChange?: (value: CatalogSortMode) => void;
  viewMode?: DeployViewMode;
  onViewModeChange?: (value: DeployViewMode) => void;
  showBoxArt?: boolean;
  onToggleBoxArt?: () => void;
}

export function CatalogFilterBar({
  searchQuery,
  onSearchChange,
  searchPlaceholder,
  searchInputId,
  genreFilter,
  onGenreChange,
  genreOptions,
  totalCount,
  runtimeFilter,
  onRuntimeChange,
  sortMode,
  onSortChange,
  viewMode,
  onViewModeChange,
  showBoxArt,
  onToggleBoxArt,
}: CatalogFilterBarProps) {
  return (
    <div className="catalog-filter-bar" role="search" aria-label="Filter catalog">
      <div className="deploy-search-box catalog-filter-search">
        <Search size={14} className="deploy-search-icon" />
        <input
          id={searchInputId}
          type="text"
          className="input deploy-search-input"
          placeholder={searchPlaceholder}
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
        />
        {searchQuery && (
          <button
            type="button"
            className="deploy-search-clear"
            onClick={() => onSearchChange('')}
            aria-label="Clear search"
          >
            <X size={13} />
          </button>
        )}
      </div>

      <select
        className="select catalog-filter-select"
        aria-label="Filter by genre"
        value={genreFilter}
        onChange={(e) => onGenreChange(e.target.value)}
      >
        <option value="all">All Genres ({totalCount})</option>
        {genreOptions.map((opt) => (
          <option key={opt.id} value={opt.id}>
            {opt.label} ({opt.count})
          </option>
        ))}
      </select>

      <select
        className="select catalog-filter-select"
        aria-label="Filter by runtime"
        value={runtimeFilter}
        onChange={(e) => onRuntimeChange(e.target.value as RuntimeFilter)}
      >
        <option value="all">All Runtimes</option>
        <option value="docker">Docker</option>
        <option value="native">Native</option>
      </select>

      {sortMode && onSortChange && (
        <select
          className="select catalog-filter-select"
          aria-label="Sort games"
          value={sortMode}
          onChange={(e) => onSortChange(e.target.value as CatalogSortMode)}
        >
          <option value="pinned">Sort: Pinned First</option>
          <option value="az">Sort: A–Z</option>
          <option value="ram">Sort: Lowest RAM</option>
        </select>
      )}

      {viewMode && onViewModeChange && (
        <div className="catalog-view-toggle" role="group" aria-label="Gallery view mode">
          <button
            type="button"
            className={`catalog-view-btn ${viewMode === 'grid' ? 'active' : ''}`}
            onClick={() => onViewModeChange('grid')}
            aria-pressed={viewMode === 'grid'}
            title="Grid view"
          >
            <LayoutGrid size={14} />
            <span>Grid</span>
          </button>
          <button
            type="button"
            className={`catalog-view-btn ${viewMode === 'list' ? 'active' : ''}`}
            onClick={() => onViewModeChange('list')}
            aria-pressed={viewMode === 'list'}
            title="List view"
          >
            <List size={14} />
            <span>List</span>
          </button>
        </div>
      )}

      {typeof showBoxArt === 'boolean' && onToggleBoxArt && (
        <button
          type="button"
          className={`btn btn-sm deploy-art-toggle ${showBoxArt ? 'active' : ''}`}
          onClick={onToggleBoxArt}
          title={showBoxArt ? 'Hide game box art' : 'Show game box art'}
          aria-pressed={showBoxArt}
        >
          {showBoxArt ? <ImageIcon size={14} /> : <ImageOff size={14} />}
          <span className="deploy-art-toggle-label">Art</span>
        </button>
      )}
    </div>
  );
}
