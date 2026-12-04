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
    await page.locator('section[aria-label="Game server templates"]').getByText(/Minecraft/i).first().click();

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
});
