import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { GameTemplateSchema, groupCatalogTemplates } from '@serverforge/shared';
import {
  buildTemplateVariables,
  CatalogService,
  DEFAULT_BUILTIN_CONNECT_STEPS,
  renderTemplateString,
} from '../catalog/catalog-service.js';
import { WORKSPACE_ROOT } from '../config.js';

describe('CatalogService & Built-in Game Templates', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads and validates all 13 built-in game YAML manifests', () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-'));
    tempDirs.push(customDir);

    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), customDir);
    const ids = catalog
      .listTemplates()
      .map((t) => t.id)
      .sort();

    expect(ids).toEqual([
      'ark-survival-ascended',
      'ark-survival-evolved',
      'astro-colony',
      'astroneer',
      'barotrauma',
      'colony-survival',
      'core-keeper',
      'dont-starve-together',
      'eco',
      'enshrouded',
      'factorio',
      'icarus',
      'minecraft',
      'minecraft-curseforge',
      'minecraft-custom',
      'minecraft-modrinth',
      'palworld',
      'project-zomboid',
      'rimworld-together',
      'runescape-dragonwilds',
      'rust',
      'satisfactory',
      'sons-of-the-forest',
      'space-engineers',
      'starbound',
      'terraria',
      'the-forest',
      'tmodloader',
      'v-rising',
      'valheim',
      'vintage-story',
      'windrose',
    ]);

    const allTemplates = catalog.listTemplates();
    const dockerPreferred = allTemplates.filter((t) => Boolean(t.runtimes.docker));
    expect(dockerPreferred).toHaveLength(20);
    for (const tpl of dockerPreferred) {
      expect(tpl.runtimes.preferred).toBe('docker');
    }

    const asa = catalog.getTemplate('ark-survival-ascended');
    expect(asa?.runtimes.preferred).toBe('docker');
    expect(asa?.runtimes.native?.steamAppId).toBe(2430930);
    expect(asa?.lifecycle.saveCommand).toBe('SaveWorld');

    // Verify key Wave 2 template specs (#140-#143, #145-#149)
    const arkSe = catalog.getTemplate('ark-survival-evolved')!;
    expect(arkSe.runtimes.native?.steamAppId).toBe(376030);
    expect(arkSe.runtimes.native?.steamWorkshopAppId).toBe(346110);
    expect(arkSe.ports.find((p) => p.key === 'rcon')?.internalOnly).toBe(true);

    const dst = catalog.getTemplate('dont-starve-together')!;
    expect(dst.runtimes.preferred).toBe('docker');
    expect(dst.runtimes.native?.steamWorkshopAppId).toBe(322330);

    const starbound = catalog.getTemplate('starbound')!;
    expect(starbound.runtimes.preferred).toBe('docker');
    expect(starbound.runtimes.native?.steamWorkshopAppId).toBe(211820);

    const barotrauma = catalog.getTemplate('barotrauma')!;
    expect(barotrauma.runtimes.native?.steamWorkshopAppId).toBe(602960);

    // Verify all 5 priority game templates (#130, #131, #136, #144, #166)
    const rust = catalog.getTemplate('rust')!;
    expect(rust.runtimes.native?.steamAppId).toBe(258550);
    expect(rust.steamStoreAppId).toBe(252490);
    expect(rust.ports.find((p) => p.key === 'rcon')?.internalOnly).toBe(true);
    expect(rust.resources).toMatchObject({ minRamGb: 8, recommendedRamGb: 16 });

    const windrose = catalog.getTemplate('windrose')!;
    expect(windrose.runtimes.preferred).toBe('native');
    expect(windrose.runtimes.native?.steamAppId).toBe(4129620);
    expect(windrose.steamStoreAppId).toBe(3041230);
    expect(windrose.boxArtUrl).toContain('3041230');
    expect(windrose.runtimes.docker).toBeUndefined();
    expect(windrose.resources).toMatchObject({ minRamGb: 8, recommendedRamGb: 16 });

    const valheim = catalog.getTemplate('valheim')!;
    expect(valheim.runtimes.native?.steamAppId).toBe(896660);
    expect(valheim.steamStoreAppId).toBe(892970);
    expect(valheim.ports.map((p) => p.defaultPort)).toEqual([2456, 2457, 2458]);
    expect(valheim.resources).toMatchObject({ minRamGb: 4, recommendedRamGb: 6 });

    const vrising = catalog.getTemplate('v-rising')!;
    expect(vrising.runtimes.native?.steamAppId).toBe(1829350);
    expect(vrising.steamStoreAppId).toBe(1604030);
    expect(vrising.ports.find((p) => p.key === 'rcon')?.internalOnly).toBe(true);
    expect(vrising.resources).toMatchObject({ minRamGb: 4, recommendedRamGb: 8 });

    const zomboid = catalog.getTemplate('project-zomboid')!;
    expect(zomboid.runtimes.native?.steamAppId).toBe(380870);
    expect(zomboid.steamStoreAppId).toBe(108600);
    expect(zomboid.ports.find((p) => p.key === 'rcon')?.internalOnly).toBe(true);
    expect(zomboid.resources).toMatchObject({ minRamGb: 6, recommendedRamGb: 10 });

    const rimworld = catalog.getTemplate('rimworld-together')!;
    expect(rimworld.runtimes.preferred).toBe('docker');
    expect(rimworld.runtimes.docker?.image).toBe('ghcr.io/rimworld-together/rimworld-together:latest');
    expect(rimworld.runtimes.native?.installer).toBe('download');
    expect(rimworld.steamStoreAppId).toBe(294100);
    expect(rimworld.ports).toHaveLength(1);
    expect(rimworld.ports[0]).toMatchObject({ key: 'game', defaultPort: 25555, protocol: 'tcp', primary: true });
    expect(rimworld.lifecycle).toMatchObject({ saveMethod: 'stdin', saveCommand: 'backup', stopCommand: 'quit' });
    expect(rimworld.maintenance).toMatchObject({ broadcastCommand: 'broadcast {message}', playerCount: 'unsupported' });
    expect(rimworld.configFiles).toHaveLength(8);

    const vintageStory = catalog.getTemplate('vintage-story')!;
    expect(vintageStory.runtimes.preferred).toBe('docker');
    expect(vintageStory.runtimes.docker?.image).toBe('devidian/vintagestory:latest');
    expect(vintageStory.runtimes.native?.installer).toBe('download');
    expect(vintageStory.ports).toHaveLength(1);
    expect(vintageStory.ports[0]).toMatchObject({ key: 'game', defaultPort: 42420, protocol: 'both', primary: true });
    expect(vintageStory.lifecycle).toMatchObject({
      saveMethod: 'stdin',
      saveCommand: '/autosavenow',
      stopCommand: '/stop',
    });
    expect(vintageStory.maintenance).toMatchObject({ broadcastCommand: '/announce {message}', playerCount: 'query' });
    expect(vintageStory.configFiles).toHaveLength(1);
  });

  it('unifies minecraft, minecraft-curseforge, minecraft-modrinth, and minecraft-custom into a single deploy tile (Issues #14, #37)', () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-group-'));
    tempDirs.push(customDir);

    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), customDir);
    const tiles = groupCatalogTemplates(catalog.listTemplates());

    // 32 templates collapse cleanly into 28 deploy tiles (Minecraft 4->1, Terraria 2->1)
    expect(tiles.map((t) => t.key)).toEqual([
      'ark-survival-ascended',
      'ark-survival-evolved',
      'astro-colony',
      'astroneer',
      'barotrauma',
      'colony-survival',
      'core-keeper',
      'dont-starve-together',
      'eco',
      'enshrouded',
      'factorio',
      'icarus',
      'minecraft',
      'palworld',
      'project-zomboid',
      'rimworld-together',
      'runescape-dragonwilds',
      'rust',
      'satisfactory',
      'sons-of-the-forest',
      'space-engineers',
      'starbound',
      'terraria',
      'the-forest',
      'v-rising',
      'valheim',
      'vintage-story',
      'windrose',
    ]);

    const terrariaTile = tiles.find((t) => t.key === 'terraria')!;
    expect(terrariaTile.name).toBe('Terraria');
    expect(terrariaTile.variants.map((v) => v.id)).toEqual(['terraria', 'tmodloader']);

    const mcTile = tiles.find((t) => t.key === 'minecraft')!;
    expect(mcTile.name).toBe('Minecraft');
    expect(mcTile.minRamGb).toBe(2);
    expect(mcTile.hasNative).toBe(true);
    expect(mcTile.variants.map((v) => v.id)).toEqual([
      'minecraft',
      'minecraft-curseforge',
      'minecraft-modrinth',
      'minecraft-custom',
    ]);
    expect(mcTile.variants[0].variantLabel).toContain('Standard');
    expect(mcTile.variants[1].variantLabel).toBe('CurseForge Modpack');
    expect(mcTile.variants[2].variantLabel).toBe('Modrinth Modpack');
    expect(mcTile.variants[3].variantLabel).toBe('Custom / Private Modpack');

    // Backwards compatibility: all underlying template IDs remain independently resolvable
    expect(catalog.getTemplate('minecraft')).not.toBeNull();
    expect(catalog.getTemplate('minecraft-curseforge')).not.toBeNull();
    expect(catalog.getTemplate('minecraft-custom')).not.toBeNull();

    // Verify legacy YAML files on disk without group metadata are auto-normalized
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-legacy-'));
    tempDirs.push(legacyDir);
    for (const filename of ['minecraft.yaml', 'minecraft-curseforge.yaml']) {
      const stripped = fs
        .readFileSync(path.join(WORKSPACE_ROOT, 'catalog', 'games', filename), 'utf8')
        .replace(/^(group|groupName|groupDescription|variantLabel|variantDescription|variantOrder):.*\n/gm, '');
      fs.writeFileSync(path.join(legacyDir, filename), stripped, 'utf8');
    }
    const legacyCatalog = new CatalogService(legacyDir, customDir);
    const legacyTiles = groupCatalogTemplates(legacyCatalog.listTemplates());
    expect(legacyTiles).toHaveLength(1);
    expect(legacyTiles[0].key).toBe('minecraft');
    expect(legacyTiles[0].variants.map((v) => v.id)).toEqual(['minecraft', 'minecraft-curseforge']);

    // Verify legacy satisfactory.yaml without the 1.1+ reliable TCP port is auto-upgraded
    const satDoc = YAML.parse(
      fs.readFileSync(path.join(WORKSPACE_ROOT, 'catalog', 'games', 'satisfactory.yaml'), 'utf8')
    ) as { ports: Array<{ key: string }> };
    satDoc.ports = satDoc.ports.filter((p) => p.key !== 'reliable');
    fs.writeFileSync(path.join(legacyDir, 'satisfactory.yaml'), YAML.stringify(satDoc), 'utf8');
    legacyCatalog.reload();
    const migratedSat = legacyCatalog.getTemplate('satisfactory')!;
    expect(migratedSat.ports.map((p) => p.key)).toEqual(['game', 'reliable']);
    expect(migratedSat.ports.find((p) => p.key === 'reliable')).toMatchObject({
      defaultPort: 8888,
      protocol: 'tcp',
    });
  });

  it('interpolates config, ports, and memory template placeholders', () => {
    const vars = buildTemplateVariables({
      config: { MAP: 'TheIsland_WP', MAX_PLAYERS: 12 },
      ports: { game: 7777, rcon: 27020 },
      memoryLimitMb: 16384,
      publicHost: '100.64.0.10',
    });

    const rendered = renderTemplateString(
      '{{MAP}}?Port={{PORT_GAME}}?RCONPort={{PORT_RCON}} -Max={{MAX_PLAYERS}} -Mem={{MEMORY_MB}}',
      vars
    );
    expect(rendered).toBe('TheIsland_WP?Port=7777?RCONPort=27020 -Max=12 -Mem=16384');
  });

  it('validates, imports, and deletes custom YAML game templates', () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-'));
    tempDirs.push(customDir);
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), customDir);

    const invalid = catalog.validateYaml('id: bad\nname: Missing Ports');
    expect(invalid.valid).toBe(false);

    const customYaml = `
id: custom-voxel-rpg
name: Custom Voxel RPG
shortName: Voxel RPG
category: survival
description: Custom co-op voxel survival RPG server
resources:
  minRamGb: 6
  recommendedRamGb: 12
  minDiskGb: 30
ports:
  - key: game
    label: Game Port
    defaultPort: 15696
    protocol: udp
    primary: true
runtimes:
  preferred: native
  native:
    installer: steamcmd
    steamAppId: 2278520
    executableWindows: custom_voxel_server.exe
maintenance:
  broadcastCommand: unsupported
  playerCount: unsupported
`;
    const imported = catalog.importCustomTemplate(customYaml);
    expect(imported.id).toBe('custom-voxel-rpg');
    expect(imported.isCustom).toBe(true);
    expect(catalog.getTemplate('custom-voxel-rpg')).not.toBeNull();

    // Custom templates without maintenance block must fail validation
    const missingMaintYaml = customYaml.replace(/maintenance:[\s\S]*$/, '');
    expect(catalog.validateYaml(missingMaintYaml).valid).toBe(false);

    // Built-in templates cannot be deleted
    expect(catalog.deleteCustomTemplate('minecraft')).toBe(false);
    // Custom templates can be deleted
    expect(catalog.deleteCustomTemplate('custom-voxel-rpg')).toBe(true);
    expect(catalog.getTemplate('custom-voxel-rpg')).toBeNull();
  });

  it('enforces mandatory maintenance block on every raw catalog/games/*.yaml manifest (Issue #175)', () => {
    const builtInDir = path.join(WORKSPACE_ROOT, 'catalog', 'games');
    const yamlFiles = fs
      .readdirSync(builtInDir)
      .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
      .sort();
    expect(yamlFiles.length).toBeGreaterThanOrEqual(12);

    for (const file of yamlFiles) {
      const raw = fs.readFileSync(path.join(builtInDir, file), 'utf8');
      const parsed = YAML.parse(raw) as Record<string, unknown>;
      expect(parsed.maintenance, `${file} must declare a maintenance block`).toBeDefined();

      const validated = GameTemplateSchema.parse(parsed);
      if (validated.maintenance.broadcastCommand !== 'unsupported') {
        expect(
          validated.maintenance.broadcastCommand.includes('{message}'),
          `${file} maintenance.broadcastCommand must include {message}`
        ).toBe(true);
      }

      // Stripping maintenance must fail schema validation
      const withoutMaintenance = { ...parsed };
      delete withoutMaintenance.maintenance;
      expect(
        GameTemplateSchema.safeParse(withoutMaintenance).success,
        `${file} without maintenance should fail validation`
      ).toBe(false);
    }
  });

  it('populates valid connectSteps for all 7 built-in game templates', () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-steps-'));
    tempDirs.push(customDir);

    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), customDir);
    const builtInIds = [
      'ark-survival-ascended',
      'factorio',
      'minecraft',
      'minecraft-curseforge',
      'minecraft-modrinth',
      'minecraft-custom',
      'palworld',
      'satisfactory',
    ];

    for (const id of builtInIds) {
      const tpl = catalog.getTemplate(id);
      expect(tpl, `Missing template ${id}`).not.toBeNull();
      expect(tpl!.connectSteps).toBeDefined();
      expect(tpl!.connectSteps!.length).toBeGreaterThanOrEqual(2);
      for (const step of tpl!.connectSteps!) {
        expect(step.trim().length).toBeGreaterThan(0);
        expect(step).not.toMatch(/RCON_PASSWORD|ADMIN_PASSWORD|SERVER_PASSWORD/i);
        expect(step.toLowerCase()).not.toContain('localhost');
        expect(step.toLowerCase()).not.toContain('dashboard');
      }
      const joined = tpl!.connectSteps!.join(' ');
      expect(joined.includes('{address}') || (joined.includes('{host}') && joined.includes('{port}'))).toBe(true);
      expect(tpl!.connectSteps).toEqual([...DEFAULT_BUILTIN_CONNECT_STEPS[id]]);
    }
  });

  it('backfills default connectSteps for legacy built-in YAMLs without overwriting custom built-in steps', () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-legacy-steps-'));
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-custom-steps-'));
    tempDirs.push(legacyDir, customDir);

    const builtInDir = path.join(WORKSPACE_ROOT, 'catalog', 'games');
    const yamlFiles = fs.readdirSync(builtInDir).filter((f) => f.endsWith('.yaml'));
    for (const file of yamlFiles) {
      const doc = YAML.parse(fs.readFileSync(path.join(builtInDir, file), 'utf8')) as Record<string, unknown>;
      delete doc.connectSteps;
      fs.writeFileSync(path.join(legacyDir, file), YAML.stringify(doc), 'utf8');
    }

    const legacyCatalog = new CatalogService(legacyDir, customDir);
    for (const [id, expectedSteps] of Object.entries(DEFAULT_BUILTIN_CONNECT_STEPS)) {
      const tpl = legacyCatalog.getTemplate(id);
      expect(tpl?.connectSteps).toEqual([...expectedSteps]);
    }

    // Mutating returned array must not mutate DEFAULT_BUILTIN_CONNECT_STEPS
    const mcSteps = legacyCatalog.getTemplate('minecraft')!.connectSteps!;
    const originalLen = DEFAULT_BUILTIN_CONNECT_STEPS.minecraft.length;
    mcSteps.push('mutated step');
    expect(DEFAULT_BUILTIN_CONNECT_STEPS.minecraft).toHaveLength(originalLen);

    // User-edited built-in YAML with custom connectSteps must be preserved verbatim
    const customBuiltInDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-edited-builtin-'));
    tempDirs.push(customBuiltInDir);
    const mcDoc = YAML.parse(fs.readFileSync(path.join(builtInDir, 'minecraft.yaml'), 'utf8')) as Record<
      string,
      unknown
    >;
    mcDoc.connectSteps = ['Custom server step for {address}'];
    fs.writeFileSync(path.join(customBuiltInDir, 'minecraft.yaml'), YAML.stringify(mcDoc), 'utf8');

    const editedCatalog = new CatalogService(customBuiltInDir, customDir);
    expect(editedCatalog.getTemplate('minecraft')?.connectSteps).toEqual(['Custom server step for {address}']);
  });

  it('preserves custom or omitted connectSteps on custom templates and rejects invalid connectSteps YAML', () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-custom-cs-'));
    tempDirs.push(customDir);
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), customDir);

    const customNoSteps = `
id: custom-voxel-rpg
name: Custom Voxel RPG
shortName: Voxel RPG
category: survival
description: Co-op voxel survival server
resources:
  minRamGb: 6
  recommendedRamGb: 12
  minDiskGb: 30
ports:
  - key: game
    label: Game Port
    defaultPort: 15636
    protocol: udp
    primary: true
runtimes:
  preferred: native
  native:
    installer: steamcmd
    steamAppId: 2278520
    executableWindows: custom_voxel_server.exe
maintenance:
  broadcastCommand: unsupported
  playerCount: unsupported
`;
    const importedNoSteps = catalog.importCustomTemplate(customNoSteps);
    expect(importedNoSteps.connectSteps).toBeUndefined();
    catalog.reload();
    expect(catalog.getTemplate('custom-voxel-rpg')?.connectSteps).toBeUndefined();

    const customWithSteps = `
id: custom-sandbox-2d
name: Custom Sandbox 2D
shortName: Sandbox 2D
category: sandbox
description: Custom 2D sandbox server
connectSteps:
  - "Open Game -> Multiplayer -> Join via IP"
  - "Enter {host} and port {port}"
resources:
  minRamGb: 1
  recommendedRamGb: 2
  minDiskGb: 2
ports:
  - key: game
    label: Game Port
    defaultPort: 7777
    protocol: tcp
    primary: true
runtimes:
  preferred: docker
  docker:
    image: example/sandbox2d:latest
maintenance:
  broadcastCommand: unsupported
  playerCount: unsupported
`;
    const importedWithSteps = catalog.importCustomTemplate(customWithSteps);
    expect(importedWithSteps.connectSteps).toEqual([
      'Open Game -> Multiplayer -> Join via IP',
      'Enter {host} and port {port}',
    ]);
    catalog.reload();
    expect(catalog.getTemplate('custom-sandbox-2d')?.connectSteps).toEqual([
      'Open Game -> Multiplayer -> Join via IP',
      'Enter {host} and port {port}',
    ]);

    const invalidStepsYaml = customWithSteps.replace('  - "Open Game -> Multiplayer -> Join via IP"', '  - ""');
    const validation = catalog.validateYaml(invalidStepsYaml);
    expect(validation.valid).toBe(false);
    if (!validation.valid) {
      expect(validation.errors.some((e) => e.includes('connectSteps'))).toBe(true);
    }
  });

  it('populates requiredForWan, alternatePortHint, notes, and networkNotes across all 7 built-in templates (#48)', () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-netmeta-'));
    tempDirs.push(customDir);
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), customDir);

    const builtInIds = [
      'ark-survival-ascended',
      'factorio',
      'minecraft',
      'minecraft-curseforge',
      'minecraft-modrinth',
      'minecraft-custom',
      'palworld',
      'satisfactory',
    ];

    for (const id of builtInIds) {
      const tpl = catalog.getTemplate(id);
      expect(tpl, `Missing template ${id}`).not.toBeNull();
      expect(tpl!.networkNotes?.length ?? 0, `${id} must declare networkNotes`).toBeGreaterThanOrEqual(2);
      for (const port of tpl!.ports) {
        expect(typeof port.requiredForWan, `${id}.${port.key} must specify requiredForWan`).toBe('boolean');
        expect(port.notes?.length ?? 0, `${id}.${port.key} must specify notes`).toBeGreaterThan(0);
        if (!port.internalOnly) {
          expect(port.alternatePortHint, `${id}.${port.key} should specify alternatePortHint`).toBeGreaterThanOrEqual(
            1024
          );
        }
      }
    }

    const sat = catalog.getTemplate('satisfactory')!;
    expect(sat.ports.find((p) => p.key === 'game')?.alternatePortHint).toBe(15777);
    expect(sat.ports.find((p) => p.key === 'reliable')?.defaultPort).toBe(8888);
    expect(sat.ports.find((p) => p.key === 'reliable')?.alternatePortHint).toBe(18888);
    expect(sat.networkNotes!.some((n) => n.includes('15777') && n.includes('18888'))).toBe(true);
    expect(sat.networkNotes!.some((n) => n.toLowerCase().includes('ark'))).toBe(true);
  });

  it('normalizes legacy on-disk satisfactory.yaml with 8888/TCP, alternatePortHints, and networkNotes (#48)', () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-legacy-sat-'));
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-custom-sat-'));
    tempDirs.push(legacyDir, customDir);

    const legacySatYaml = `
id: satisfactory
name: "Satisfactory"
shortName: "Satisfactory"
category: factory
description: "Legacy Satisfactory YAML without reliable port or networkNotes"
resources:
  minRamGb: 6
  recommendedRamGb: 12
  minDiskGb: 15
ports:
  - key: game
    label: "Game & API Port"
    defaultPort: 7777
    protocol: udp
    primary: true
runtimes:
  preferred: native
  native:
    installer: steamcmd
    steamAppId: 1690800
    executableWindows: "FactoryServer.exe"
maintenance:
  broadcastCommand: unsupported
  playerCount: unsupported
`;
    fs.writeFileSync(path.join(legacyDir, 'satisfactory.yaml'), legacySatYaml, 'utf8');

    const catalog = new CatalogService(legacyDir, customDir);
    const sat = catalog.getTemplate('satisfactory');
    expect(sat).not.toBeNull();

    const gamePort = sat!.ports.find((p) => p.key === 'game');
    const reliablePort = sat!.ports.find((p) => p.key === 'reliable');
    expect(gamePort?.protocol).toBe('both');
    expect(gamePort?.requiredForWan).toBe(true);
    expect(gamePort?.alternatePortHint).toBe(15777);
    expect(reliablePort?.defaultPort).toBe(8888);
    expect(reliablePort?.protocol).toBe('tcp');
    expect(reliablePort?.requiredForWan).toBe(true);
    expect(reliablePort?.alternatePortHint).toBe(18888);
    expect(sat!.networkNotes?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it('backfills default playerEvents and listPlayersNameRegex on upgraded pre-v1.9 built-in YAMLs (v1.9.1)', () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-legacy-pe-'));
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-custom-pe-'));
    tempDirs.push(legacyDir, customDir);

    const builtInDir = path.join(WORKSPACE_ROOT, 'catalog', 'games');
    for (const file of fs.readdirSync(builtInDir).filter((f) => f.endsWith('.yaml'))) {
      const doc = YAML.parse(fs.readFileSync(path.join(builtInDir, file), 'utf8')) as Record<string, unknown>;
      delete doc.playerEvents;
      if (doc.query && typeof doc.query === 'object') {
        delete (doc.query as Record<string, unknown>).listPlayersNameRegex;
      }
      fs.writeFileSync(path.join(legacyDir, file), YAML.stringify(doc), 'utf8');
    }

    const legacyCatalog = new CatalogService(legacyDir, customDir);
    for (const id of [
      'minecraft',
      'minecraft-curseforge',
      'minecraft-modrinth',
      'minecraft-custom',
      'factorio',
      'ark-survival-ascended',
    ]) {
      const tpl = legacyCatalog.getTemplate(id);
      expect(tpl?.playerEvents?.joinRegex, `${id} should receive default joinRegex`).toBeTruthy();
      expect(tpl?.playerEvents?.leaveRegex, `${id} should receive default leaveRegex`).toBeTruthy();
    }
    expect(legacyCatalog.getTemplate('factorio')?.query.listPlayersNameRegex).toBeTruthy();
    expect(legacyCatalog.getTemplate('ark-survival-ascended')?.query.listPlayersNameRegex).toBeTruthy();
  });

  it('backfills default steamStoreAppId and boxArtUrl on upgraded pre-v1.10 built-in YAMLs (v1.10.1)', () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-legacy-art-'));
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-custom-art-'));
    tempDirs.push(legacyDir, customDir);

    const builtInDir = path.join(WORKSPACE_ROOT, 'catalog', 'games');
    for (const file of fs.readdirSync(builtInDir).filter((f) => f.endsWith('.yaml'))) {
      const doc = YAML.parse(fs.readFileSync(path.join(builtInDir, file), 'utf8')) as Record<string, unknown>;
      delete doc.steamStoreAppId;
      delete doc.boxArtUrl;
      fs.writeFileSync(path.join(legacyDir, file), YAML.stringify(doc), 'utf8');
    }

    const legacyCatalog = new CatalogService(legacyDir, customDir);
    for (const id of [
      'ark-survival-ascended',
      'factorio',
      'palworld',
      'satisfactory',
      'rust',
      'valheim',
      'v-rising',
      'project-zomboid',
      'rimworld-together',
      'core-keeper',
      'eco',
      'enshrouded',
      'runescape-dragonwilds',
      'sons-of-the-forest',
      'terraria',
      'the-forest',
      'tmodloader',
      'ark-survival-evolved',
      'astro-colony',
      'astroneer',
      'barotrauma',
      'colony-survival',
      'dont-starve-together',
      'icarus',
      'space-engineers',
      'starbound',
    ]) {
      expect(
        legacyCatalog.getTemplate(id)?.steamStoreAppId,
        `${id} should receive default steamStoreAppId`
      ).toBeGreaterThan(0);
    }
    for (const id of [
      'minecraft',
      'minecraft-curseforge',
      'minecraft-modrinth',
      'minecraft-custom',
      'vintage-story',
      'windrose',
    ]) {
      expect(legacyCatalog.getTemplate(id)?.boxArtUrl, `${id} should receive default boxArtUrl`).toMatch(/^https:\/\//);
    }
  });

  it('backfills live player tracking & maintenance.playerCount on upgraded pre-v1.10.6 YAMLs', () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-pcount-'));
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-pcount-custom-'));
    tempDirs.push(legacyDir, customDir);

    const builtInDir = path.join(WORKSPACE_ROOT, 'catalog', 'games');
    for (const file of fs.readdirSync(builtInDir).filter((f) => f.endsWith('.yaml'))) {
      const doc = YAML.parse(fs.readFileSync(path.join(builtInDir, file), 'utf8')) as Record<string, any>;
      if (doc.id === 'project-zomboid') {
        delete doc.query.portKey;
        delete doc.playerEvents;
      } else if (doc.id === 'rust') {
        delete doc.query.portKey;
        delete doc.query.listPlayersCountRegex;
        delete doc.query.listPlayersNameRegex;
        delete doc.playerEvents;
        doc.maintenance.playerCount = 'unsupported';
      } else if (doc.id === 'valheim') {
        doc.query = { protocol: 'none' };
        delete doc.playerEvents;
        doc.maintenance.playerCount = 'unsupported';
      } else if (doc.id === 'v-rising') {
        doc.query = { protocol: 'rcon', rconPortKey: 'rcon', passwordField: 'RCON_PASSWORD' };
        delete doc.playerEvents;
        doc.maintenance.playerCount = 'unsupported';
      } else if (doc.id === 'windrose') {
        delete doc.playerEvents;
        doc.maintenance.playerCount = 'unsupported';
      }
      fs.writeFileSync(path.join(legacyDir, file), YAML.stringify(doc), 'utf8');
    }

    const upgraded = new CatalogService(legacyDir, customDir);
    expect(upgraded.getTemplate('project-zomboid')?.query.portKey).toBe('rcon');
    expect(upgraded.getTemplate('project-zomboid')?.playerEvents?.joinRegex).toBeTruthy();

    expect(upgraded.getTemplate('rust')?.query.portKey).toBe('rcon');
    expect(upgraded.getTemplate('rust')?.query.listPlayersCountRegex).toBeTruthy();
    expect(upgraded.getTemplate('rust')?.maintenance.playerCount).toBe('query');

    expect(upgraded.getTemplate('valheim')?.query.protocol).toBe('a2s');
    expect(upgraded.getTemplate('valheim')?.query.portKey).toBe('query');
    expect(upgraded.getTemplate('valheim')?.maintenance.playerCount).toBe('query');

    expect(upgraded.getTemplate('v-rising')?.query.protocol).toBe('a2s');
    expect(upgraded.getTemplate('v-rising')?.query.portKey).toBe('query');
    expect(upgraded.getTemplate('v-rising')?.query.rconPortKey).toBe('rcon');
    expect(upgraded.getTemplate('v-rising')?.maintenance.playerCount).toBe('query');

    expect(upgraded.getTemplate('windrose')?.playerEvents?.joinRegex).toBeTruthy();
    expect(upgraded.getTemplate('windrose')?.maintenance.playerCount).toBe('query');
  });

  it('uses tellraw @a for built-in Minecraft templates and migrates legacy say {message} YAMLs on disk', () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-mc-custom-'));
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cat-mc-legacy-'));
    tempDirs.push(customDir, legacyDir);

    const builtInDir = path.join(WORKSPACE_ROOT, 'catalog', 'games');
    const currentCatalog = new CatalogService(builtInDir, customDir);
    for (const id of ['minecraft', 'minecraft-curseforge', 'minecraft-modrinth', 'minecraft-custom']) {
      const tpl = currentCatalog.getTemplate(id);
      expect(tpl?.maintenance.broadcastCommand).toBe('tellraw @a {"text":"{message}"}');
      expect(tpl?.maintenance.escapeJson).toBe(true);
    }

    // Simulate upgraded installation with legacy "say {message}" on disk for minecraft.yaml
    // and a user-tweaked non-default command for minecraft-custom.yaml
    for (const file of fs.readdirSync(builtInDir).filter((f) => f.endsWith('.yaml'))) {
      const doc = YAML.parse(fs.readFileSync(path.join(builtInDir, file), 'utf8')) as Record<string, any>;
      if (doc.id === 'minecraft' || doc.id === 'minecraft-curseforge') {
        doc.maintenance = { broadcastCommand: 'say {message}', playerCount: 'query' };
      } else if (doc.id === 'minecraft-custom') {
        doc.maintenance = {
          broadcastCommand: 'tellraw @a {"text":"[Custom] {message}","color":"gold"}',
          escapeJson: true,
          playerCount: 'query',
        };
      }
      fs.writeFileSync(path.join(legacyDir, file), YAML.stringify(doc), 'utf8');
    }

    const upgraded = new CatalogService(legacyDir, customDir);
    expect(upgraded.getTemplate('minecraft')?.maintenance).toEqual({
      broadcastCommand: 'tellraw @a {"text":"{message}"}',
      escapeJson: true,
      playerCount: 'query',
    });
    expect(upgraded.getTemplate('minecraft-curseforge')?.maintenance).toEqual({
      broadcastCommand: 'tellraw @a {"text":"{message}"}',
      escapeJson: true,
      playerCount: 'query',
    });
    expect(upgraded.getTemplate('minecraft-custom')?.maintenance.broadcastCommand).toBe(
      'tellraw @a {"text":"[Custom] {message}","color":"gold"}'
    );
  });
});
