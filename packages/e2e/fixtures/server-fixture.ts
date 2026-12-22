import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { test as base, expect, type Page } from '@playwright/test';
import { createServerForgeApp, type ServerForgeApp } from '../../server/dist/api/server.js';
import { generateTotpCode } from '../../server/dist/auth/totp.js';

export interface SfServerHandle {
  sf: ServerForgeApp;
  baseUrl: string;
  dataDir: string;
  setupAdminViaApi: (username?: string, password?: string) => Promise<{ token: string }>;
  loginPageWithAdmin: (page: Page, username?: string, password?: string) => Promise<{ token: string }>;
  dismissWhatsNewIfVisible: (page: Page) => Promise<void>;
}

export const test = base.extend<{
  sfServer: SfServerHandle;
  authedPage: Page;
}>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright fixture signature requires object destructuring
  sfServer: async ({}, use) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-e2e-'));
    const webDistDir = path.resolve(import.meta.dirname, '../../web/dist');
    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      discordToken: '',
      webDistDir,
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
    await sf.app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = sf.app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const dismissWhatsNewIfVisible = async (page: Page) => {
      const whatsNewClose = page.locator('.modal-backdrop button[aria-label="Close"]').first();
      if (await whatsNewClose.isVisible({ timeout: 1500 }).catch(() => false)) {
        await whatsNewClose.click();
      }
    };

    const setupAdminViaApi = async (username = 'admin', password = 'e2e-password-123') => {
      const res = await fetch(`${baseUrl}/api/auth/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      if (!res.ok) {
        throw new Error(`Admin setup failed with HTTP ${res.status}: ${await res.text()}`);
      }
      const data = (await res.json()) as { token: string };
      // Pre-mark release version seen so What's New modal doesn't unexpectedly block clicks
      await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${data.token}`,
        },
        body: JSON.stringify({ lastSeenReleaseVersion: sf.config.appVersion }),
      });
      return data;
    };

    const loginPageWithAdmin = async (page: Page, username = 'admin', password = 'e2e-password-123') => {
      const { token } = await setupAdminViaApi(username, password);
      await page.context().addCookies([
        {
          name: 'sf_token',
          value: token,
          url: baseUrl,
          httpOnly: true,
          sameSite: 'Strict',
        },
      ]);
      await page.goto(baseUrl, { waitUntil: 'networkidle' });
      await dismissWhatsNewIfVisible(page);
      return { token };
    };

    await use({
      sf,
      baseUrl,
      dataDir,
      setupAdminViaApi,
      loginPageWithAdmin,
      dismissWhatsNewIfVisible,
    });

    await sf.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  },

  authedPage: async ({ page, sfServer }, use) => {
    await sfServer.loginPageWithAdmin(page);
    await expect(page.locator('#deploy-new-btn')).toBeVisible();
    await use(page);
  },
});

export { expect, generateTotpCode };
