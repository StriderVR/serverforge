import { useMemo } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { CatalogDeployTile } from '@serverforge/shared';

export interface DeployStepBarProps {
  tiles: readonly CatalogDeployTile[];
  activeTileKey: string;
  pinnedKeys: ReadonlySet<string>;
  onBackToGallery: () => void;
  onSwitchTile: (tileKey: string) => void;
}

export function DeployStepBar({ tiles, activeTileKey, pinnedKeys, onBackToGallery, onSwitchTile }: DeployStepBarProps) {
  const { pinnedTiles, otherTiles } = useMemo(() => {
    const pinned: CatalogDeployTile[] = [];
    const others: CatalogDeployTile[] = [];
    for (const tile of tiles) {
      if (pinnedKeys.has(tile.key)) pinned.push(tile);
      else others.push(tile);
    }
    pinned.sort((a, b) => a.name.localeCompare(b.name));
    others.sort((a, b) => a.name.localeCompare(b.name));
    return { pinnedTiles: pinned, otherTiles: others };
  }, [tiles, pinnedKeys]);

  return (
    <div className="deploy-step-bar panel">
      <button id="deploy-back-to-gallery-btn" type="button" className="btn btn-sm" onClick={onBackToGallery}>
        <ArrowLeft size={14} />
        <span>All Games ({tiles.length})</span>
      </button>

      <label className="deploy-step-switcher" htmlFor="deploy-quick-switch">
        <span>Switch Game</span>
        <select
          id="deploy-quick-switch"
          className="select deploy-step-select"
          value={activeTileKey}
          onChange={(e) => onSwitchTile(e.target.value)}
        >
          {pinnedTiles.length > 0 ? (
            <>
              <optgroup label="Pinned Games">
                {pinnedTiles.map((tile) => (
                  <option key={tile.key} value={tile.key}>
                    ★ {tile.name}
                  </option>
                ))}
              </optgroup>
              <optgroup label="All Games">
                {otherTiles.map((tile) => (
                  <option key={tile.key} value={tile.key}>
                    {tile.name}
                  </option>
                ))}
              </optgroup>
            </>
          ) : (
            otherTiles.map((tile) => (
              <option key={tile.key} value={tile.key}>
                {tile.name}
              </option>
            ))
          )}
        </select>
      </label>
    </div>
  );
}
