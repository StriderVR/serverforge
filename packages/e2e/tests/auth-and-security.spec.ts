import { test, expect, generateTotpCode } from '../fixtures/server-fixture.js';

test.describe('Auth, Lockout, 2FA TOTP & Secret Masking E2E', () => {
  test('completes first-run admin setup, logout, brute-force lockout, 2FA TOTP enable & login, and masks secrets in Settings UI', async ({
    page,
    sfServer,
  }) => {
    // 1. First-run Admin Setup through the browser UI
    await page.goto(sfServer.baseUrl, { waitUntil: 'networkidle' });
    await expect(page.getByPlaceholder('At least 8 characters')).toBeVisible();

    await page.locator('form input').first().fill('e2eadmin');
    const passwordInputs = page.locator('input[type="password"]');
    await passwordInputs.nth(0).fill('StrongPass123!');
    await passwordInputs.nth(1).fill('StrongPass123!');
    await page.locator('button[type="submit"]').click();

    await sfServer.dismissWhatsNewIfVisible(page);
    await expect(page.locator('#deploy-new-btn')).toBeVisible();
    sfServer.sf.db.saveSettings({ lastSeenReleaseVersion: sfServer.sf.config.appVersion });

    // 2. Save a secret token in Settings -> Networking & Integrations and confirm it is masked after reload
    await page.goto(`${sfServer.baseUrl}/#settings/networking`, { waitUntil: 'domcontentloaded' });
    await sfServer.dismissWhatsNewIfVisible(page);
    const secretInput = page.locator('main input[type="password"]').first();
    await expect(secretInput).toBeVisible();
    await secretInput.fill('SECRET_CF_API_KEY_E2E_999');
    await page.locator('#save-settings-btn').click();
    await expect(page.locator('.toast-stack')).toContainText(/saved|updated/i);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await sfServer.dismissWhatsNewIfVisible(page);
    await expect(page.locator('#save-settings-btn')).toBeVisible();
    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toContain('SECRET_CF_API_KEY_E2E_999');

    // 3. Enable TOTP 2FA from Settings -> Security & Audit
    await page.goto(`${sfServer.baseUrl}/#settings/security`, { waitUntil: 'domcontentloaded' });
    await sfServer.dismissWhatsNewIfVisible(page);
    const setup2faBtn = page.getByRole('button', { name: 'Set Up 2FA' });
    await expect(setup2faBtn).toBeVisible();
    await setup2faBtn.click();

    // Extract Base32 secret displayed in the enrollment UI
    const secretEl = page
      .locator('code')
      .filter({ hasText: /^[A-Z2-7]{16,}$/ })
      .first();
    await expect(secretEl).toBeVisible();
    const secret = (await secretEl.innerText()).trim();
    expect(secret.length).toBeGreaterThanOrEqual(16);

    const code = generateTotpCode(secret);
    await page.getByPlaceholder('123456').fill(code);
    await page.getByRole('button', { name: 'Verify & Enable 2FA' }).click();
    await expect(page.locator('body')).toContainText(/Enabled \(\d+ recovery codes left\)/i);

    // 4. Logout via sidebar
    await page
      .getByRole('button', { name: /Sign Out/i })
      .first()
      .click();
    await expect(page.getByPlaceholder('Enter password')).toBeVisible();

    // 5. Brute-force lockout: 5 failed logins trigger lockout notice
    for (let i = 0; i < 5; i++) {
      await page.locator('form input').first().fill('e2eadmin');
      await page.getByPlaceholder('Enter password').fill('WrongPassword!');
      await page.locator('button[type="submit"]').click();
      await page.waitForTimeout(120);
    }
    await expect(page.locator('body')).toContainText(/too many|locked|try again/i);

    // Clear lockout on the rate limiter so we can verify valid password + 2FA TOTP login next
    sfServer.sf.auth.rateLimiter.recordSuccess('127.0.0.1', 'e2eadmin');

    // 6. Valid password prompts for 2FA TOTP code, then logs in cleanly
    await page.locator('form input').first().fill('e2eadmin');
    await page.getByPlaceholder('Enter password').fill('StrongPass123!');
    await page.locator('button[type="submit"]').click();

    const totpInput = page.getByPlaceholder('123456 or ABCD-1234');
    await expect(totpInput).toBeVisible();
    await totpInput.fill(generateTotpCode(secret));
    await page.locator('button[type="submit"]').click();

    await sfServer.dismissWhatsNewIfVisible(page);
    await expect(page.getByRole('button', { name: 'Sign Out', exact: true })).toBeVisible();
  });
});
