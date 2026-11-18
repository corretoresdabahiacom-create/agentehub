import { expect, test, type Browser, type Page } from '@playwright/test';

const PASSWORD = 'correct-horse-battery';
const BASE = 'http://localhost:5173';
const uniqueEmail = (p: string) =>
  `${p}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;
const NOTES = 'Solar energy is growing fast. We need to compare battery costs.';

async function signupOn(page: Page, prefix: string, from = '/signup') {
  await page.goto(from);
  if (!from.startsWith('/signup'))
    await page.getByRole('link', { name: 'Create account' }).first().click();
  await page.getByLabel('Email').fill(uniqueEmail(prefix));
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/app$/);
}
async function newUser(browser: Browser, prefix: string) {
  const ctx = await browser.newContext({ baseURL: BASE });
  const page = await ctx.newPage();
  await signupOn(page, prefix);
  return { ctx, page };
}
const post = (page: Page, path: string, data: unknown) =>
  page.request.post(path, { data, headers: { origin: BASE } });

test.describe('crescimento: compartilhar, indicação, criador e modelos', () => {
  test('compartilhar: link público /p/:slug com meta tags, hreflang, sitemap e robots', async ({
    browser,
    page,
  }) => {
    await signupOn(page, 'share');
    await page.goto('/agents/research-assistant');
    await expect(page.getByTestId('share-url')).toHaveValue(/\?ref=[A-Z2-9]{8}$/);
    const url = await page.getByTestId('share-url').inputValue();
    expect(url).toMatch(/\/p\/research-assistant\?ref=[A-Z2-9]{8}$/);
    await expect(page.getByTestId('share-panel')).toContainText('referral code');
    await page.getByRole('button', { name: 'Copy link' }).click();

    // visitante anônimo abre o link: página leve com SEO e CTA que preserva o ref
    const anon = await browser.newContext({ baseURL: BASE });
    const p = await anon.newPage();
    await p.goto(new URL(url).pathname + new URL(url).search);
    await expect(p.locator('h1')).toHaveText(/Research Assistant/i);
    await expect(p.locator('link[rel="canonical"]')).toHaveAttribute(
      'href',
      /\/p\/research-assistant/,
    );
    await expect(p.locator('link[hreflang="pt"]')).toHaveCount(1);
    await expect(p.locator('link[hreflang="es"]')).toHaveCount(0);
    await expect(p.locator('meta[property="og:title"]')).toHaveAttribute(
      'content',
      /Research Assistant/i,
    );
    await expect(p.getByTestId('share-cta')).toHaveAttribute(
      'href',
      /\/agents\/research-assistant\?ref=[A-Z2-9]{8}/,
    );
    await p.goto('/p/research-assistant?lang=pt');
    await expect(p.getByTestId('share-cta')).toHaveText('Abrir no AI AgentHub');

    const sm = await p.request.get('/sitemap.xml');
    expect(sm.headers()['content-type']).toContain('xml');
    expect(await sm.text()).toContain('/p/research-assistant');
    expect(await (await p.request.get('/robots.txt')).text()).toContain('Sitemap:');
    expect((await p.request.get('/p/does-not-exist')).status()).toBe(404);
    await anon.close();
  });

  test('referral: atribuição no cadastro e conversão só após execução real concluída', async ({
    browser,
  }) => {
    const a = await newUser(browser, 'referrer');
    await a.page.goto('/profile');
    const link = await a.page.getByTestId('referral-link').inputValue();
    expect(link).toMatch(/\/\?ref=[A-Z2-9]{8}$/);
    await expect(a.page.getByTestId('referral-stats')).toContainText(
      'Accounts created: 0 · Completed a run: 0',
    );

    const bCtx = await browser.newContext({ baseURL: BASE });
    const b = await bCtx.newPage();
    await signupOn(b, 'referred', new URL(link).pathname + new URL(link).search);

    await a.page.reload();
    await expect(a.page.getByTestId('referral-stats')).toContainText(
      'Accounts created: 1 · Completed a run: 0',
    );

    await b.goto('/agents/research-assistant');
    await b.getByRole('button', { name: 'Install agent' }).click();
    await expect(b.getByTestId('installed-note')).toBeVisible();
    await b.getByLabel('Text').fill(NOTES);
    await b.getByRole('button', { name: 'Run agent' }).click();
    await expect(b.getByTestId('run-status')).toHaveText('Completed');

    await a.page.reload();
    await expect(a.page.getByTestId('referral-stats')).toContainText(
      'Accounts created: 1 · Completed a run: 1',
    );
    await a.ctx.close();
    await bCtx.close();
  });

  test('criador público e modelo: perfil opt-in, página do criador e cópia como rascunho privado', async ({
    browser,
  }) => {
    const a = await newUser(browser, 'maker');
    const handle = `maker-${Date.now().toString(36)}`;
    await a.page.goto('/profile');
    await a.page.getByLabel('Display name').fill('Maria Maker');
    await a.page.getByLabel('Handle').fill(handle);
    await a.page.getByLabel('Bio').fill('I build small agents.');
    await a.page.getByLabel('Make my creator profile public').check();
    await a.page.getByRole('button', { name: 'Save profile' }).click();
    await expect(a.page.getByTestId('profile-saved')).toBeVisible();

    const me = await (await a.page.request.get('/api/auth/me')).json();
    const workspaceId = me.memberships[0].workspaceId as string;
    const name = `Digest ${Date.now().toString(36)}`;
    const created = await (
      await post(a.page, '/api/my/agents', {
        workspaceId,
        name,
        description: 'Short digest',
        objective: 'Summarize',
        instructions: 'Clean and summarize.',
        outputFormat: 'markdown',
        tools: [{ key: 'text.clean' }, { key: 'text.summarize', config: { sentences: 2 } }],
        limits: {
          maxInputChars: 5000,
          maxSteps: 6,
          maxDurationMs: 2000,
          maxAttempts: 2,
          requireApproval: false,
        },
      })
    ).json();
    const pub = await post(a.page, `/api/my/agents/${created.id}/publish`, {
      visibility: 'public',
      confirmPublic: true,
      allowTemplate: true,
    });
    expect(pub.status()).toBe(200);
    const slug = (await pub.json()).slug as string;

    const bCtx = await browser.newContext({ baseURL: BASE });
    const b = await bCtx.newPage();
    await signupOn(b, 'copier');
    await b.goto(`/agents/${slug}`);
    await expect(b.getByTestId('agent-creator')).toContainText('Maria Maker');
    await b.getByTestId('agent-creator').getByRole('link').click();
    await expect(b.getByTestId('creator-name')).toHaveText('Maria Maker');
    await expect(b.getByTestId('creator-agents')).toContainText(name);

    await b.goto(`/agents/${slug}`);
    await b.getByRole('button', { name: 'Use as template' }).click();
    await expect(b).toHaveURL(/\/builder\/[0-9a-f-]+$/);
    await expect(b.getByLabel('Name', { exact: true })).toHaveValue(`${name} (copy)`);

    // perfil privado de novo => a página some
    await a.page.goto('/profile');
    await expect(a.page.getByLabel('Handle')).toHaveValue(handle);
    await a.page.getByLabel('Make my creator profile public').uncheck();
    const saved = a.page.waitForResponse(
      (r) => r.url().endsWith('/api/profile') && r.request().method() === 'PUT',
    );
    await a.page.getByRole('button', { name: 'Save profile' }).click();
    expect((await saved).status()).toBe(200);
    await b.goto(`/creators/${handle}`);
    await expect(b.getByTestId('creator-not-found')).toBeVisible();
    // não deixa agente público para trás (os testes do catálogo contam os agentes oficiais)
    expect((await post(a.page, `/api/my/agents/${created.id}/archive`, {})).status()).toBe(200);
    await a.ctx.close();
    await bCtx.close();
  });
});
