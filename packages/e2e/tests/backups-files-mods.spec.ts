import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '../fixtures/server-fixture.js';

test.describe('Backups, Files & Mods/Plugins E2E', () => {
  test('edits config file in Files tab, toggles mod .jar in Mods tab, and creates & restores a backup', async ({
    authedPage: page,
    sfServer,
  }) => {
    // Seed a Minecraft instance via orchestrator and start it
    const mc = sfServer.sf.orchestrator.createInstance({
      name: 'Files & Backups MC',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    await sfServer.sf.orchestrator.startInstance(mc.id);

    const instanceDir = sfServer.sf.orchestrator.getInstanceDir(mc.id);
    const dataSubdir = path.join(instanceDir, mc.runtime === 'native' ? 'server' : 'data');
    const modsDir = path.join(dataSubdir, 'mods');
    fs.mkdirSync(modsDir, { recursive: true });
    fs.writeFileSync(path.join(dataSubdir, 'ops.txt'), 'initial-ops-v1\n', 'utf8');
    fs.writeFileSync(path.join(modsDir, 'sample-e2e-mod.jar'), Buffer.from('PK\x03\x04fakejar'));

    // 1. Files tab: open ops.txt, edit content, save, and verify on disk
    await page.goto(`${sfServer.baseUrl}/#server/${mc.id}/files`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText('ops.txt');
    await page.getByText('ops.txt', { exact: true }).first().click();

    const editor = page.locator('textarea').first();
    await expect(editor).toBeVisible();
    await expect(editor).toHaveValue(/initial-ops-v1/);
    await editor.fill('edited-ops-v2\n');
    await page.getByRole('button', { name: 'Save File', exact: true }).click();
    await expect
      .poll(() => fs.readFileSync(path.join(dataSubdir, 'ops.txt'), 'utf8'), { timeout: 10_000 })
      .toContain('edited-ops-v2');

    // 2. Mods tab: verify sample-e2e-mod.jar appears and toggle it disabled -> .jar.disabled on disk
    await page.goto(`${sfServer.baseUrl}/#server/${mc.id}/mods`, { waitUntil: 'networkidle' });
    await expect(page.locator('body')).toContainText('sample-e2e-mod.jar');
    const toggleBtn = page.getByRole('button', { name: /Disable/i }).first();
    await toggleBtn.click();
    await expect.poll(() => fs.existsSync(path.join(modsDir, 'sample-e2e-mod.jar.disabled'))).toBe(true);

    // 3. Backups tab: create manual backup, mutate file on disk, restore via UI, verify rollback
    await page.goto(`${sfServer.baseUrl}/#server/${mc.id}/backups`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Create Snapshot (.zip)' }).click();
    await expect(page.locator('body')).toContainText(/World Backups \(1\)/i, { timeout: 10_000 });

    // Mutate ops.txt on disk after backup
    fs.writeFileSync(path.join(dataSubdir, 'ops.txt'), 'corrupted-after-backup\n', 'utf8');

    // Click Restore and confirm modal
    await page
      .getByRole('button', { name: /Restore/i })
      .first()
      .click();
    const confirmRestore = page.locator('.modal-backdrop button.btn-danger, .modal-backdrop button.btn-primary').last();
    if (await confirmRestore.isVisible({ timeout: 2000 }).catch(() => false)) {
      await confirmRestore.click();
    }

    await expect
      .poll(() => fs.readFileSync(path.join(dataSubdir, 'ops.txt'), 'utf8').trim(), { timeout: 10_000 })
      .toBe('edited-ops-v2');
  });
});
