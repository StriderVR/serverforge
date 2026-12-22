import { test, expect } from '../fixtures/server-fixture.js';

test.describe('Core Server Lifecycle & Live WebSocket Console E2E', () => {
  test('deploys Minecraft server, starts it, streams live WebSocket console, sends command, stops, and deletes it', async ({
    authedPage: page,
    sfServer,
  }) => {
    // 1. Navigate to Deploy page and deploy a Minecraft instance
    await page.locator('#deploy-new-btn').click();
    await expect(page.locator('section[aria-label="Game server templates"]')).toBeVisible();

    await page
      .locator('section[aria-label="Game server templates"]')
      .getByText(/Minecraft/i)
      .first()
      .click();

    const nameInput = page.getByLabel('Instance Display Name');
    await expect(nameInput).toBeVisible();
    await nameInput.fill('E2E Survival Realm');

    await page
      .locator('main')
      .getByRole('button', { name: /Deploy/i })
      .last()
      .click();

    // Should land on instance detail view or overview with the new instance
    await expect(page.locator('body')).toContainText('E2E Survival Realm');

    // Find the created instance id from the backend to ensure we are on its detail console tab
    const instances = sfServer.sf.orchestrator.listInstances();
    const mc = instances.find((i) => i.name === 'E2E Survival Realm');
    expect(mc).toBeTruthy();

    await page.goto(`${sfServer.baseUrl}/#server/${mc!.id}/console`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText('E2E Survival Realm');

    // 2. Start the server if not already running
    const startBtn = page.getByRole('button', { name: /^Start$/i }).first();
    if (await startBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await startBtn.click();
    }
    await expect(page.locator('body')).toContainText(/running/i, { timeout: 10_000 });

    // 3. Send a console command and verify live WebSocket output renders in the console
    const cmdInput = page
      .locator('input[placeholder*="command" i], input[placeholder*="rcon" i], input[placeholder*="say" i]')
      .first();
    await expect(cmdInput).toBeVisible();
    await cmdInput.fill('say e2e-live-websocket-ping');
    await cmdInput.press('Enter');

    await expect(page.locator('body')).toContainText('e2e-live-websocket-ping', { timeout: 10_000 });

    // 4. Stop the server cleanly
    await page.getByRole('button', { name: /Stop/i }).first().click();
    await expect(page.locator('body')).toContainText(/stopped/i, { timeout: 10_000 });

    // 5. Delete the server from Config / Danger Zone or Detail header
    await page.goto(`${sfServer.baseUrl}/#server/${mc!.id}/config`, { waitUntil: 'networkidle' });
    const deleteBtn = page.getByRole('button', { name: /Delete/i }).first();
    await deleteBtn.click();

    // Confirm inside ConfirmModal
    const confirmBtn = page
      .locator('.modal-backdrop button.btn-danger, .modal-backdrop button:has-text("Delete")')
      .last();
    await expect(confirmBtn).toBeVisible();
    await confirmBtn.click();

    // Verify instance is removed from overview and DB
    await expect(page.locator('#deploy-new-btn')).toBeVisible({ timeout: 10_000 });
    expect(sfServer.sf.orchestrator.getInstance(mc!.id)).toBeNull();
  });
});
