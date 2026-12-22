import { test, expect } from '../fixtures/server-fixture.js';

test.describe('Mobile Responsive Layout & Navigation Drawer (390x844)', () => {
  test('opens slide-in nav drawer, navigates core pages, and maintains zero horizontal page overflow', async ({
    authedPage: page,
    sfServer,
  }) => {
    // Seed an instance so Instance Detail mobile tabs can also be verified
    const mc = sfServer.sf.orchestrator.createInstance({
      name: 'Mobile Fleet MC',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    const assertNoHorizontalOverflow = async (routeLabel: string) => {
      const dims = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(dims.scrollWidth, `Horizontal overflow on ${routeLabel}`).toBeLessThanOrEqual(dims.innerWidth + 2);
    };

    // 1. Overview page on 390x844 mobile viewport
    await page.goto(`${sfServer.baseUrl}/#overview`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText('Mobile Fleet MC');
    await assertNoHorizontalOverflow('#overview');

    // 2. Open mobile hamburger menu and navigate to Deploy via drawer
    const menuBtn = page.locator('button[aria-label*="menu" i], button.mobile-menu-btn, header button').first();
    await expect(menuBtn).toBeVisible();
    await menuBtn.click();

    await page
      .getByRole('button', { name: /Deploy|One-Click Deploy/i })
      .first()
      .click();
    await expect(page.locator('section[aria-label="Game server templates"]')).toBeVisible();
    await assertNoHorizontalOverflow('#deploy');

    // 3. Check Templates, Settings, and Instance Detail tabs for zero horizontal overflow
    for (const hash of [
      '#templates',
      '#settings/general',
      '#settings/security',
      `#server/${mc.id}/console`,
      `#server/${mc.id}/network`,
      `#server/${mc.id}/backups`,
    ]) {
      await page.goto(`${sfServer.baseUrl}/${hash}`, { waitUntil: 'networkidle' });
      await assertNoHorizontalOverflow(hash);
    }
  });
});
