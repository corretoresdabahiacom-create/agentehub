import { expect, test, type Browser, type Page } from '@playwright/test';
import { sql } from './db';

const PASSWORD = 'correct-horse-battery';
const BASE = 'http://localhost:5173';
const uniqueEmail = (p: string) =>
  `${p}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;

async function signupUser(browser: Browser, prefix: string) {
  const ctx = await browser.newContext({ baseURL: BASE });
  const page = await ctx.newPage();
  const email = uniqueEmail(prefix);
  await page.goto('/signup');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/app$/);
  return { ctx, page, email };
}
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true }).click();

test.describe('administração: moderação e feature flags', () => {
  test('não-admin não acessa o painel (nem a API)', async ({ browser }) => {
    const u = await signupUser(browser, 'plain');
    await expect(u.page.getByRole('link', { name: 'Admin', exact: true })).toHaveCount(0);
    await u.page.goto('/admin');
    await expect(u.page).toHaveURL(/\/app$/);
    const r = await u.page.request.get('/api/admin/metrics');
    expect(r.status()).toBe(403);
    await u.ctx.close();
  });

  test('moderação: denúncia → admin suspende → some do marketplace → restaura', async ({
    browser,
  }) => {
    const reporter = await signupUser(browser, 'reporter');
    await reporter.page.goto('/agents/research-assistant');
    await reporter.page.getByRole('button', { name: 'Report this agent' }).click();
    await reporter.page.getByLabel('Reason').selectOption('misleading');
    await reporter.page.getByLabel('Details (optional)').fill('e2e: description does not match');
    await reporter.page.getByRole('button', { name: 'Send report' }).click();
    await expect(reporter.page.getByTestId('report-sent')).toBeVisible();

    const admin = await signupUser(browser, 'admin');
    sql(`UPDATE users SET platform_role='admin' WHERE email='${admin.email}'`);
    await admin.page.goto('/admin');
    await expect(admin.page.getByRole('heading', { name: 'Administration' })).toBeVisible();
    await expect(admin.page.getByTestId('metrics')).toBeVisible();

    await tab(admin.page, 'Reports');
    const row = admin.page.getByTestId('report-research-assistant');
    await expect(row).toContainText('misleading');
    await row.getByTestId('resolve-suspend-research-assistant').click();
    await expect(admin.page.getByTestId('report-research-assistant')).toHaveCount(0);

    // sumiu do catálogo público
    const gone = await reporter.page.request.get('/api/agents/research-assistant');
    expect(gone.status()).toBe(404);

    // trilha de auditoria registra a ação
    await tab(admin.page, 'Security logs');
    await expect(admin.page.getByTestId('tab-logs')).toContainText('admin.report_resolve');

    // restaura
    await tab(admin.page, 'Agents');
    await admin.page.getByTestId('restore-agent-research-assistant').click();
    await expect(admin.page.getByTestId('suspend-agent-research-assistant')).toBeVisible();
    const back = await reporter.page.request.get('/api/agents/research-assistant');
    expect(back.status()).toBe(200);

    await reporter.ctx.close();
    await admin.ctx.close();
  });

  test('feature flag: desligar signup_open bloqueia cadastro e religar restaura', async ({
    browser,
  }) => {
    const admin = await signupUser(browser, 'flagadmin');
    sql(`UPDATE users SET platform_role='admin' WHERE email='${admin.email}'`);
    try {
      await admin.page.goto('/admin');
      await tab(admin.page, 'Flags');
      const toggle = admin.page.getByTestId('flag-signup_open').getByRole('checkbox');
      await expect(toggle).toBeChecked();
      await toggle.click();
      await expect(toggle).not.toBeChecked();
      const cfg = await admin.page.request.get('/api/config');
      expect((await cfg.json()).signupOpen).toBe(false);

      // billing continua travado
      await expect(
        admin.page.getByTestId('flag-monetization_enabled').getByRole('checkbox'),
      ).toBeDisabled();
    } finally {
      await admin.page.goto('/admin');
      await tab(admin.page, 'Flags');
      const toggle = admin.page.getByTestId('flag-signup_open').getByRole('checkbox');
      if (!(await toggle.isChecked())) await toggle.click();
      await expect(toggle).toBeChecked();
    }
    const cfg = await admin.page.request.get('/api/config');
    expect((await cfg.json()).signupOpen).toBe(true);
    await admin.ctx.close();
  });
});
