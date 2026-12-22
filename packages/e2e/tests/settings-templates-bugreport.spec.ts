import { test, expect } from '../fixtures/server-fixture.js';

const VALHEIM_YAML = `
id: valheim-e2e
name: Valheim E2E
shortName: Valheim
category: survival
description: Custom imported Valheim template for E2E verification
icon: shield
defaultRuntime: docker
resources:
  minRamGb: 2
  recommendedRamGb: 4
  minDiskGb: 4
ports:
  - key: game
    label: Game Port
    defaultPort: 2456
    protocol: udp
    primary: true
runtimes:
  preferred: docker
  docker:
    image: lloesche/valheim-server:latest
    volumes:
      - hostSubdir: config
        containerPath: /config
    envTemplate:
      SERVER_NAME: "{{SERVER_NAME}}"
query:
  protocol: none
lifecycle:
  bootGraceSeconds: 60
  gracefulStopTimeoutSeconds: 30
  saveMethod: none
maintenance:
  broadcastCommand: unsupported
  playerCount: unsupported
configFields:
  - key: SERVER_NAME
    label: Server Name
    type: string
    default: Viking Hall
`.trim();

test.describe('Settings Persistence, Custom Templates & Bug Reporter E2E', () => {
  test('persists guardrail settings across reload, imports custom YAML template, and previews redacted bug report', async ({
    authedPage: page,
    sfServer,
  }) => {
    // Seed a secret in settings so we can verify bug reporter redacts it
    sfServer.sf.db.saveSettings({
      discordBotToken: 'SUPER_SECRET_BOT_TOKEN_FOR_REDACTION',
    });

    // 1. Update General Guardrails in Settings and verify persistence after reload
    await page.goto(`${sfServer.baseUrl}/#settings/general`, { waitUntil: 'networkidle' });
    const maxServersInput = page.locator('input[type="number"]').first();
    await expect(maxServersInput).toBeVisible();
    await maxServersInput.fill('5');
    await page.getByRole('button', { name: /Save/i }).first().click();
    await expect(page.locator('.toast-stack')).toContainText(/saved|updated/i);

    await page.reload({ waitUntil: 'networkidle' });
    expect(sfServer.sf.db.getSettings().maxConcurrentServers).toBe(5);

    // 2. Import custom YAML template on #templates and verify it appears in #deploy
    await page.goto(`${sfServer.baseUrl}/#templates`, { waitUntil: 'networkidle' });
    const yamlArea = page.locator('main textarea').first();
    await expect(yamlArea).toBeVisible();
    await yamlArea.fill(VALHEIM_YAML);
    await page.getByRole('button', { name: 'Save & Add to Catalog' }).click();
    await expect(page.locator('body')).toContainText('Valheim E2E', { timeout: 10_000 });

    await page.goto(`${sfServer.baseUrl}/#deploy`, { waitUntil: 'networkidle' });
    await expect(page.locator('section[aria-label="Game server templates"]')).toContainText('Valheim');

    // 3. Open Bug Reporter modal, fill title, preview redacted markdown bundle
    await page.goto(`${sfServer.baseUrl}/#settings/diagnostics`, { waitUntil: 'networkidle' });
    await page
      .getByRole('button', { name: /Report a Bug/i })
      .first()
      .click();

    const titleInput = page.getByPlaceholder('e.g., Friend cannot join Satisfactory after port edit');
    await expect(titleInput).toBeVisible();
    await titleInput.fill('E2E Redaction Verification Bug');
    await page
      .getByPlaceholder('Describe what went wrong and what you expected to happen...')
      .fill('Testing automated redaction preview.');

    // Verify modal renders and NEVER leaks the saved secret
    const modalText = await page.locator('.modal-backdrop').innerText();
    expect(modalText).not.toContain('SUPER_SECRET_BOT_TOKEN_FOR_REDACTION');

    await page.locator('.modal-backdrop button[aria-label="Close"]').first().click();
    await expect(titleInput).not.toBeVisible();
  });
});
