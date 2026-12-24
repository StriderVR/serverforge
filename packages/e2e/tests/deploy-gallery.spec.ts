import { test, expect } from '../fixtures/server-fixture.js';

test.describe('Two-Step One-Click Deploy Gallery & Compact Catalog Filters E2E', () => {
  test('supports gallery filters, persistent pin/view/art preferences, hash-synced two-step navigation, and Templates filter bar', async ({
    authedPage: page,
    sfServer,
  }) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        // Ignore pre-existing Google Fonts CSP notice from index.html in offline CI runners
        if (text.includes('fonts.googleapis.com')) return;
        consoleErrors.push(text);
      }
    });

    // Stub external third-party box-art image fetches (Steam CDN, minecraft.net, ytimg) so headless CI stays deterministic
    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    );
    await page.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/i, async (route) => {
      if (route.request().resourceType() === 'image') {
        await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
        return;
      }
      await route.continue();
    });

    // 1. Open One-Click Deploy gallery (#deploy) and verify compact filter bar (no wrapping pill wall)
    await page.goto(`${sfServer.baseUrl}/#deploy`, { waitUntil: 'networkidle' });
    const gallery = page.locator('section[aria-label="Game server templates"]');
    await expect(gallery).toBeVisible();
    await expect(page.locator('.filter-pill')).toHaveCount(0);

    const searchInput = page.locator('#deploy-catalog-search');
    const genreSelect = gallery.getByLabel('Filter by genre');
    const runtimeSelect = gallery.getByLabel('Filter by runtime');
    const sortSelect = gallery.getByLabel('Sort games');

    await expect(searchInput).toBeVisible();
    await expect(genreSelect).toBeVisible();
    await expect(runtimeSelect).toBeVisible();
    await expect(sortSelect).toBeVisible();

    // 2. Filter by search + runtime + genre, then reset filters
    await searchInput.fill('Factorio');
    await expect(gallery.getByText('Factorio', { exact: true })).toBeVisible();
    await expect(gallery.getByText('Minecraft', { exact: true })).toHaveCount(0);

    await gallery.getByRole('button', { name: /Reset filters/i }).click();
    await expect(searchInput).toHaveValue('');
    await expect(gallery.getByText('Minecraft', { exact: true })).toBeVisible();

    await runtimeSelect.selectOption('native');
    await expect(
      gallery.getByRole('listbox', { name: 'Available game templates' }).getByRole('option').first()
    ).toBeVisible();
    await gallery.getByRole('button', { name: /Reset filters/i }).click();

    // 3. Pin Valheim, switch to List view, toggle Art off, and verify persistence across reload
    const pinValheimBtn = gallery.getByRole('button', { name: 'Pin Valheim' });
    await expect(pinValheimBtn).toBeVisible();
    await pinValheimBtn.click();
    await expect(gallery.getByRole('button', { name: 'Unpin Valheim' })).toHaveAttribute('aria-pressed', 'true');

    await gallery.getByRole('button', { name: 'List' }).click();
    await expect(gallery.locator('.deploy-list')).toBeVisible();

    const artToggle = gallery.getByRole('button', { name: /Art/i });
    await artToggle.click();
    await expect(artToggle).toHaveAttribute('aria-pressed', 'false');

    await page.reload({ waitUntil: 'networkidle' });
    await expect(gallery).toBeVisible();
    await expect(gallery.locator('.deploy-list')).toBeVisible();
    await expect(gallery.getByRole('button', { name: /Art/i })).toHaveAttribute('aria-pressed', 'false');
    await expect(gallery.getByRole('button', { name: 'Unpin Valheim' })).toHaveAttribute('aria-pressed', 'true');
    // Pinned First sort puts Valheim at the top of the list
    await expect(gallery.locator('.deploy-list-row').first()).toContainText('Valheim');

    // Restore Grid + Art on for clean subsequent assertions
    await gallery.getByRole('button', { name: 'Grid' }).click();
    await gallery.getByRole('button', { name: /Art/i }).click();
    await expect(gallery.locator('.deploy-card-grid')).toBeVisible();

    // 4. Click Minecraft card -> transitions to Step 2 (#deploy/minecraft), persists on reload
    await gallery.getByText('Minecraft', { exact: true }).first().click();
    await expect(page).toHaveURL(/#deploy\/minecraft$/);
    await expect(page.getByLabel('Instance Display Name')).toBeVisible();
    await expect(page.locator('#deploy-back-to-gallery-btn')).toBeVisible();

    await page.reload({ waitUntil: 'networkidle' });
    await expect(page).toHaveURL(/#deploy\/minecraft$/);
    await expect(page.getByLabel('Instance Display Name')).toBeVisible();

    // 5. Use Step 2 quick Switch Game dropdown (replaces hash so Back still returns to Gallery)
    const quickSwitch = page.locator('#deploy-quick-switch');
    await expect(quickSwitch).toBeVisible();
    await quickSwitch.selectOption('valheim');
    await expect(page).toHaveURL(/#deploy\/valheim$/);
    await expect(page.locator('.deploy-hero')).toContainText('Configure Valheim');

    // 6. Browser Back returns cleanly to #deploy Gallery
    await page.goBack();
    await expect(page).toHaveURL(/#deploy$/);
    await expect(gallery).toBeVisible();

    // 7. Re-open a game and use 'All Games' button to return to Gallery
    await gallery.getByText('Factorio', { exact: true }).first().click();
    await expect(page).toHaveURL(/#deploy\/factorio$/);
    await page.locator('#deploy-back-to-gallery-btn').click();
    await expect(page).toHaveURL(/#deploy$/);
    await expect(gallery).toBeVisible();

    // 8. Verify Templates page uses matching single-row filter bar without wrapping genre pills
    await page.goto(`${sfServer.baseUrl}/#templates`, { waitUntil: 'networkidle' });
    await expect(page.locator('.filter-pill')).toHaveCount(0);
    const tplFilterBar = page.locator('.catalog-filter-bar');
    await expect(tplFilterBar.getByLabel('Filter by genre')).toBeVisible();
    await expect(tplFilterBar.getByLabel('Filter by runtime')).toBeVisible();
    await tplFilterBar.getByPlaceholder('Filter templates...').fill('Valheim');
    await expect(page.locator('main')).toContainText('Valheim');

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
