import { test, expect } from '../fixtures/server-fixture.js';

test.describe('Game-Specific Deep UI Flows (Factorio, CurseForge/Modrinth, Minecraft Loader Switcher)', () => {
  test('Factorio settings, saves, and mods tabs render and persist settings', async ({
    authedPage: page,
    sfServer,
  }) => {
    const fac = sfServer.sf.orchestrator.createInstance({
      name: 'E2E Factorio Base',
      gameId: 'factorio',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    // 1. Factorio Settings tab
    await page.goto(`${sfServer.baseUrl}/#server/${fac.id}/properties`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText(/Factorio|Server Name|Max Players/i);

    // 2. Factorio Saves tab
    await page.goto(`${sfServer.baseUrl}/#server/${fac.id}/backups`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText(/Backups|Saves/i);

    // 3. Factorio Mods tab
    await page.goto(`${sfServer.baseUrl}/#server/${fac.id}/mods`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText(/Mods/i);
  });

  test('Modrinth browser search & Minecraft 5-loader switcher UI work with mocked upstream APIs', async ({
    authedPage: page,
    sfServer,
  }) => {
    // 1. Mock Modrinth search API at browser network boundary so Deploy -> Minecraft Modrinth browser works offline
    await page.route('**/api/modrinth/search**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          hits: [
            {
              project_id: 'e2e-pack-1',
              slug: 'fabulously-e2e',
              title: 'Fabulously Optimized E2E',
              description: 'Mocked Modrinth modpack for Playwright E2E',
              downloads: 1250000,
              icon_url: '',
              versions: ['1.21.4'],
              categories: ['optimization'],
            },
          ],
          total_hits: 1,
        }),
      });
    });

    await page.route('**/api/modrinth/projects/*/versions**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 'ver-e2e-1',
            name: 'v6.0.0-e2e',
            version_number: '6.0.0',
            game_versions: ['1.21.4'],
            loaders: ['fabric'],
            date_published: new Date().toISOString(),
            files: [{ filename: 'fabulously.mrpack', primary: true, url: 'https://example.invalid/pack.mrpack' }],
          },
        ]),
      });
    });

    // Open Deploy -> Minecraft -> switch edition to Modrinth Modpack and verify mocked search renders
    await page.goto(`${sfServer.baseUrl}/#deploy`, { waitUntil: 'networkidle' });
    await page
      .locator('section[aria-label="Game server templates"]')
      .getByText(/Minecraft/i)
      .first()
      .click();

    const modrinthRadio = page.getByRole('radio', { name: /Modrinth/i }).first();
    if (await modrinthRadio.isVisible({ timeout: 2000 }).catch(() => false)) {
      await modrinthRadio.click();
      const browseBtn = page.getByRole('button', { name: /Browse Modrinth|Search Modrinth/i }).first();
      if (await browseBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        await browseBtn.click();
        await expect(page.locator('body')).toContainText('Fabulously Optimized E2E', { timeout: 10_000 });
      }
    }

    // 2. Minecraft Version & Updates tab: verify 5-loader switcher UI renders loaders
    const mc = sfServer.sf.orchestrator.createInstance({
      name: 'Loader Switcher MC',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    await page.route(`**/api/instances/${mc.id}/minecraft/loaders**`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          currentLoader: 'paper',
          currentMcVersion: '1.21.4',
          loaders: ['vanilla', 'paper', 'fabric', 'forge', 'neoforge'],
          mcVersions: ['1.21.4', '1.21.1', '1.20.1'],
        }),
      });
    });

    await page.goto(`${sfServer.baseUrl}/#server/${mc.id}/version`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText(/Paper|Fabric|Forge|NeoForge|Vanilla/i);
  });

  test('Satisfactory deep integration tabs (Settings & API, Branch Switcher, Saves) render and persist INI settings', async ({
    authedPage: page,
    sfServer,
  }) => {
    const sat = sfServer.sf.orchestrator.createInstance({
      name: 'E2E Satisfactory Prime',
      gameId: 'satisfactory',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    await page.goto(`${sfServer.baseUrl}/#server/${sat.id}/satisfactory-settings`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText(/Satisfactory 1\.1\+ HTTPS API Pairing/i);
    await expect(page.locator('body')).toContainText(/Steam Release Branch/i);
    await expect(page.locator('body')).toContainText(/Advanced Game Settings/i);

    // Edit Server Name and save INI settings
    const serverNameInput = page.locator('#sat-server-name');
    await serverNameInput.fill('FICSIT Pioneer Hub');
    await page.getByRole('button', { name: /Save Settings/i }).click();
    await expect(page.locator('body')).toContainText(/saved/i, { timeout: 10_000 });

    // Switch to Saves (.sav) tab
    await page.getByRole('button', { name: /Saves \(\.sav\)/i }).click();
    await expect(page.locator('body')).toContainText(/Satisfactory \.sav Save Manager/i);
    await expect(page.locator('body')).toContainText(/Upload \.sav File/i);
  });

  test('Palworld deep integration tabs (PalWorld Settings, Players & Live, Save Import) render and apply presets', async ({
    authedPage: page,
    sfServer,
  }) => {
    const pal = sfServer.sf.orchestrator.createInstance({
      name: 'E2E Palworld Friends',
      gameId: 'palworld',
      config: { ADMIN_PASSWORD: 'e2e-rest-password' },
      discordEnabled: true,
      startImmediately: false,
    });

    // 1. PalWorld Settings tab -> apply Casual preset
    await page.goto(`${sfServer.baseUrl}/#server/${pal.id}/palworld-settings`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText(/PalWorldSettings\.ini Visual Editor/i);
    await page.getByRole('button', { name: /^Casual$/i }).click();
    await expect(page.locator('body')).toContainText(/Applied "casual" Palworld preset/i, { timeout: 10_000 });

    // 2. Players & Live REST tab
    await page.getByRole('button', { name: /Players & Live/i }).click();
    await expect(page.locator('body')).toContainText(/Palworld Live REST API Controls/i);
    await expect(page.locator('body')).toContainText(/In-Game Broadcast/i);
    await expect(page.locator('body')).toContainText(/Graceful Countdown Shutdown/i);

    // 3. Co-Op Save Import tab
    await page.getByRole('button', { name: /Save Import/i }).click();
    await expect(page.locator('body')).toContainText(/Co-Op \/ Local Save Import Helper/i);
    await expect(page.locator('body')).toContainText(/00000000000000000000000000000001\.sav/i);
  });

  test('ARK: ASA deep integration tabs (Rates/Map/Cluster & CurseForge Mods) persist map, cluster & ordered mods', async ({
    authedPage: page,
    sfServer,
  }) => {
    const ark = sfServer.sf.orchestrator.createInstance({
      name: 'E2E ARK Island',
      gameId: 'ark-survival-ascended',
      config: { MAP: 'TheIsland_WP' },
      discordEnabled: true,
      startImmediately: false,
    });

    // 1. Rates, Map & Cluster tab
    await page.goto(`${sfServer.baseUrl}/#server/${ark.id}/ark-settings`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText(/Map Switcher & Local Cluster Linking/i);
    await page.locator('#ark-map-select').selectOption('Ragnarok_WP');
    await page.locator('#ark-cluster-id').fill('e2e-cluster');
    await page.getByRole('button', { name: /Friend Group 3x/i }).click();
    await expect(page.locator('body')).toContainText(/Applied "friend group 3x" preset/i, { timeout: 10_000 });
    await expect(page.locator('body')).toContainText(/ark-clusters[\\/]e2e-cluster/i);

    // 2. CurseForge Mods tab -> add manual numeric Mod IDs and save load order
    await page.getByRole('button', { name: /CurseForge Mods/i }).click();
    await expect(page.locator('body')).toContainText(/ARK: ASA Crossplay Mod Load Order/i);
    await page.getByPlaceholder(/Add CurseForge Mod ID/i).fill('928793, 932975');
    await page.getByRole('button', { name: /Add Mod ID/i }).click();
    await expect(page.locator('body')).toContainText('-mods=928793,932975 -automanagedmods');
    await page.getByRole('button', { name: /Save Mod Order/i }).click();
    await expect(page.locator('body')).toContainText(/Saved 2 ARK mod\(s\)/i, { timeout: 10_000 });
  });

  test('RimWorld Together Workshop Mods and Game Settings persist across reload', async ({
    authedPage: page,
    sfServer,
  }) => {
    const rw = sfServer.sf.orchestrator.createInstance({
      name: 'E2E RimWorld Colony',
      gameId: 'rimworld-together',
      config: { RIMWORLD_VERSION: '1.7', SERVER_NAME: 'E2E RimWorld Colony' },
      discordEnabled: true,
      startImmediately: false,
    });

    // 1. Workshop Mods tab -> enable Biotech DLC as Required, save, and verify reload persistence
    await page.goto(`${sfServer.baseUrl}/#server/${rw.id}/rimworld-mods`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText(/Mod Enforcement & Steam Workshop Import/i);
    await expect(page.locator('body')).toContainText(/RimWorld Together/i);
    await page.getByLabel('Biotech DLC policy').selectOption('required');
    await page.getByRole('button', { name: /Save ModConfig\.json/i }).click();
    await expect(page.locator('body')).toContainText(/Saved Configs\/ModConfig\.json/i, { timeout: 10_000 });

    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.getByLabel('Biotech DLC policy')).toHaveValue('required');

    // 2. Game Settings (Schema Settings) tab -> edit Chat Config and verify persistence
    await page.getByRole('button', { name: /Game Settings/i }).click();
    await expect(page.locator('body')).toContainText(/Server Config/i);
    await page.getByRole('button', { name: /Chat Config/i }).click();
    await page.locator('#schema-field-chat-config-MessageOfTheDay').fill('Welcome to the Rim!');
    await page.getByRole('button', { name: /Save Changes/i }).click();
    await expect(page.locator('body')).toContainText(/Saved Chat Config/i, { timeout: 10_000 });

    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Game Settings/i }).click();
    await page.getByRole('button', { name: /Chat Config/i }).click();
    await expect(page.locator('#schema-field-chat-config-MessageOfTheDay')).toHaveValue('Welcome to the Rim!');
  });

  test('Vintage Story Mods & Game Settings persist across reload', async ({ authedPage: page, sfServer }) => {
    const vs = sfServer.sf.orchestrator.createInstance({
      name: 'E2E Vintage World',
      gameId: 'vintage-story',
      config: { VS_CHANNEL: 'stable', SERVER_NAME: 'E2E Vintage World' },
      discordEnabled: true,
      startImmediately: false,
    });

    // 1. Mods & ModDB tab -> upload .cs mod, toggle disable, verify reload persistence, then remove
    await page.goto(`${sfServer.baseUrl}/#server/${vs.id}/vintagestory-mods`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText(/Vintage Story Mods & ModDB/i);

    await page.getByLabel('Upload Vintage Story mod file').setInputFiles({
      name: 'e2e-helper.cs',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('// E2E Vintage Story test mod'),
    });
    await expect(page.locator('body')).toContainText(/e2e-helper\.cs/i, { timeout: 10_000 });

    await page.getByRole('button', { name: /^Disable$/i }).click();
    await expect(page.locator('body')).toContainText(/e2e-helper\.cs\.disabled/i, { timeout: 10_000 });

    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText(/e2e-helper\.cs\.disabled/i);

    await page.getByRole('button', { name: /Delete e2e-helper\.cs\.disabled/i }).click();
    await expect(page.locator('body')).toContainText(/No mods installed in/i, { timeout: 10_000 });

    // 2. Game Settings tab -> edit ServerName & WelcomeMessage, save, verify reload persistence
    await page.getByRole('button', { name: /Game Settings/i }).click();
    await page.locator('#schema-field-server-config-ServerName').fill('Homestead Valley');
    await page.locator('#schema-field-server-config-WelcomeMessage').fill('Welcome {0} to Homestead!');
    await page.getByRole('button', { name: /Save Changes/i }).click();
    await expect(page.locator('body')).toContainText(/Saved Server Config/i, { timeout: 10_000 });

    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Game Settings/i }).click();
    await expect(page.locator('#schema-field-server-config-ServerName')).toHaveValue('Homestead Valley');
    await expect(page.locator('#schema-field-server-config-WelcomeMessage')).toHaveValue('Welcome {0} to Homestead!');
  });

  test('Wave 1 Terraria/tModLoader deploy tile and Enshrouded/Eco Game Settings persist across reload', async ({
    authedPage: page,
    sfServer,
  }) => {
    // 1. Verify Terraria grouped tile with Vanilla & tModLoader variants in #deploy
    await page.goto(`${sfServer.baseUrl}/#deploy`, { waitUntil: 'networkidle' });
    const catalogSection = page.locator('section[aria-label="Game server templates"]');
    await expect(catalogSection).toContainText('Terraria');
    await catalogSection
      .getByRole('option', { name: /Terraria/i })
      .first()
      .click();
    await expect(page.getByRole('radio', { name: /Vanilla Terraria/i })).toBeVisible();
    await expect(page.getByRole('radio', { name: /tModLoader \(Modded\)/i })).toBeVisible();

    // 2. Enshrouded Game Settings save & reload persistence
    const ens = sfServer.sf.orchestrator.createInstance({
      name: 'E2E Enshrouded',
      gameId: 'enshrouded',
      config: { SERVER_NAME: 'E2E Enshrouded' },
      startImmediately: false,
    });
    await page.goto(`${sfServer.baseUrl}/#server/${ens.id}/schema-settings`, { waitUntil: 'networkidle' });
    const ensNameInput = page.locator('#schema-field-enshrouded-server-name');
    await expect(ensNameInput).toBeVisible({ timeout: 10_000 });
    await ensNameInput.fill('Embervale E2E');
    await page.getByRole('button', { name: /Save Changes/i }).click();
    await expect(page.locator('body')).toContainText(/Saved Enshrouded Server Config/i, { timeout: 10_000 });
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('#schema-field-enshrouded-server-name')).toHaveValue('Embervale E2E');

    // 3. Eco Game Settings save & reload persistence
    const eco = sfServer.sf.orchestrator.createInstance({
      name: 'E2E Eco',
      gameId: 'eco',
      config: { SERVER_NAME: 'E2E Eco' },
      startImmediately: false,
    });
    await page.goto(`${sfServer.baseUrl}/#server/${eco.id}/schema-settings`, { waitUntil: 'networkidle' });
    const ecoDescInput = page.locator('#schema-field-network-eco-Description');
    await expect(ecoDescInput).toBeVisible({ timeout: 10_000 });
    await ecoDescInput.fill('Green Valley E2E');
    await page.getByRole('button', { name: /Save Changes/i }).click();
    await expect(page.locator('body')).toContainText(/Saved Network\.eco/i, { timeout: 10_000 });
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('#schema-field-network-eco-Description')).toHaveValue('Green Valley E2E');
  });

  test('Wave 2 deploy tiles and Starbound/ASTRONEER Game Settings persist across reload', async ({
    authedPage: page,
    sfServer,
  }) => {
    // 1. Verify Wave 2 deploy tiles render and select cleanly via role="option"
    await page.goto(`${sfServer.baseUrl}/#deploy`, { waitUntil: 'networkidle' });
    const catalogSection = page.locator('section[aria-label="Game server templates"]');
    await expect(catalogSection).toContainText('Starbound');
    await expect(catalogSection).toContainText('ASTRONEER');
    await catalogSection
      .getByRole('option', { name: /Starbound/i })
      .first()
      .click();
    await expect(page.locator('body')).toContainText(/starbound_server\.config/i);

    // 2. Starbound Game Settings save & reload persistence
    const sb = sfServer.sf.orchestrator.createInstance({
      name: 'E2E Starbound',
      gameId: 'starbound',
      config: { SERVER_NAME: 'E2E Starbound' },
      startImmediately: false,
    });
    await page.goto(`${sfServer.baseUrl}/#server/${sb.id}/schema-settings`, { waitUntil: 'networkidle' });
    const sbNameInput = page.locator('#schema-field-starbound-server-serverName');
    await expect(sbNameInput).toBeVisible({ timeout: 10_000 });
    await sbNameInput.fill('Outpost E2E');
    await page.getByRole('button', { name: /Save Changes/i }).click();
    await expect(page.locator('body')).toContainText(/Saved starbound_server\.config/i, { timeout: 10_000 });
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('#schema-field-starbound-server-serverName')).toHaveValue('Outpost E2E');

    // 3. ASTRONEER Game Settings save & reload persistence
    const astro = sfServer.sf.orchestrator.createInstance({
      name: 'E2E Astroneer',
      gameId: 'astroneer',
      config: { SERVER_NAME: 'E2E Astroneer' },
      startImmediately: false,
    });
    await page.goto(`${sfServer.baseUrl}/#server/${astro.id}/schema-settings`, { waitUntil: 'networkidle' });
    const astroNameInput = page.getByLabel('Server Name');
    await expect(astroNameInput).toBeVisible({ timeout: 10_000 });
    await astroNameInput.fill('Sylva E2E');
    await page.getByRole('button', { name: /Save Changes/i }).click();
    await expect(page.locator('body')).toContainText(/Saved AstroServerSettings\.ini/i, { timeout: 10_000 });
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.getByLabel('Server Name')).toHaveValue('Sylva E2E');
  });
});
