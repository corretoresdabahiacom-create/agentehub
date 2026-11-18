import type {
  CreatorProfile,
  ExecutionDetail,
  MeResponse,
  MyAgentDetail,
  ProfileView,
  ReferralView,
} from '@agenthub/shared';
import { describe, expect, it } from 'vitest';
import { call, db, signup } from './helpers';

type U = Awaited<ReturnType<typeof signup>>;
const ck = (u: U) => u.cookie ?? '';
const json = async <T>(r: Response) => (await r.json()) as T;
const newUser = async (referralCode?: string) => {
  const u = await signup({ referralCode });
  expect(u.res.status).toBe(201);
  return u;
};
const send = (u: U, method: string, path: string, body?: unknown) =>
  call(path, { cookie: ck(u), method, body });
const me = async (u: U) => json<MeResponse>(await call('/api/auth/me', { cookie: ck(u) }));
const personalWs = async (u: U) => (await me(u)).memberships[0]!.workspaceId;
const code = async (r: Response) => (await json<{ error: { code: string } }>(r)).error.code;
const NOTES = 'Solar energy is growing fast. We need to compare battery costs.';

const agentBody = (workspaceId: string, name = 'Shared Digest') => ({
  workspaceId,
  name,
  description: 'Digest for sharing',
  objective: 'Summarize',
  instructions: 'Clean and summarize the text.',
  outputFormat: 'markdown',
  tools: [{ key: 'text.clean' }, { key: 'text.summarize', config: { sentences: 2 } }],
  limits: {
    maxInputChars: 5000,
    maxSteps: 6,
    maxDurationMs: 2000,
    maxAttempts: 2,
    requireApproval: false,
  },
});
async function publishPublic(u: U, allowTemplate?: boolean, name?: string) {
  const a = await json<MyAgentDetail>(
    await send(u, 'POST', '/api/my/agents', agentBody(await personalWs(u), name)),
  );
  const r = await send(u, 'POST', `/api/my/agents/${a.id}/publish`, {
    visibility: 'public',
    confirmPublic: true,
    ...(allowTemplate === undefined ? {} : { allowTemplate }),
  });
  expect(r.status).toBe(200);
  return json<MyAgentDetail>(r);
}

describe('perfil público do criador (opt-in)', () => {
  it('é privado por padrão; validação do handle; unicidade; público só com handle', async () => {
    const u = await newUser();
    expect(await json<ProfileView>(await send(u, 'GET', '/api/profile'))).toMatchObject({
      handle: null,
      public: false,
    });
    expect((await send(u, 'PUT', '/api/profile', { public: true })).status).toBe(422);
    for (const h of ['AB', 'a b', 'admin', '-abc', 'x'.repeat(40)]) {
      expect((await send(u, 'PUT', '/api/profile', { handle: h })).status, h).toBe(400);
    }
    expect(
      (await send(u, 'PUT', '/api/profile', { handle: 'Maria-Dev', public: true, bio: 'Hi' }))
        .status,
    ).toBe(200);
    expect((await json<ProfileView>(await send(u, 'GET', '/api/profile'))).handle).toBe(
      'maria-dev',
    );
    const other = await newUser();
    const dup = await send(other, 'PUT', '/api/profile', { handle: 'maria-dev' });
    expect(dup.status).toBe(409);
    expect(await code(dup)).toBe('handle_taken');
    expect((await call('/api/profile')).status).toBe(401);
  });

  it('página do criador: só opt-in; lista apenas agentes públicos publicados; sem e-mail/ids', async () => {
    const u = await newUser();
    const handle = `creator-${crypto.randomUUID().slice(0, 8)}`;
    await publishPublic(u, true, 'Public One');
    const priv = await json<MyAgentDetail>(
      await send(u, 'POST', '/api/my/agents', agentBody(await personalWs(u), 'Private One')),
    );
    expect(priv.visibility).toBe('private');
    expect((await call(`/api/creators/${handle}`)).status).toBe(404);
    await send(u, 'PUT', '/api/profile', {
      handle,
      public: true,
      displayName: 'Maria',
      bio: 'Builder',
    });
    const r = await call(`/api/creators/${handle}`);
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain(u.email);
    const p = JSON.parse(text) as CreatorProfile;
    expect(p).toMatchObject({ handle, displayName: 'Maria', bio: 'Builder' });
    expect(p.agents.map((a) => a.name)).toEqual(['Public One']);
    // volta a privado => some
    await send(u, 'PUT', '/api/profile', { public: false });
    expect((await call(`/api/creators/${handle}`)).status).toBe(404);
  });

  it('detalhe do agente só expõe o criador se o perfil for público', async () => {
    const u = await newUser();
    const a = await publishPublic(u, undefined, 'Credit Agent');
    const d1 = await json<{ creator: unknown; allowTemplate: boolean }>(
      await call(`/api/agents/${a.slug}`),
    );
    expect(d1.creator).toBeNull();
    const handle = `cr-${crypto.randomUUID().slice(0, 8)}`;
    await send(u, 'PUT', '/api/profile', { handle, public: true });
    const d2 = await json<{ creator: { handle: string } | null }>(
      await call(`/api/agents/${a.slug}`),
    );
    expect(d2.creator?.handle).toBe(handle);
  });
});

describe('usar como modelo', () => {
  it('só com permissão do criador; copia como rascunho privado do usuário; exige membro do workspace', async () => {
    const owner = await newUser();
    const closed = await publishPublic(owner, false, 'Closed Agent');
    const open = await publishPublic(owner, true, 'Open Agent');
    const user = await newUser();
    const ws = await personalWs(user);
    expect((await call(`/api/agents/${open.slug}`)).status).toBe(200);
    expect(
      (await json<{ allowTemplate: boolean }>(await call(`/api/agents/${open.slug}`)))
        .allowTemplate,
    ).toBe(true);
    expect(
      (await json<{ allowTemplate: boolean }>(await call(`/api/agents/${closed.slug}`)))
        .allowTemplate,
    ).toBe(false);

    expect(
      (
        await send(user, 'POST', '/api/my/agents/from-template', {
          slug: closed.slug,
          workspaceId: ws,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await send(user, 'POST', '/api/my/agents/from-template', {
          slug: open.slug,
          workspaceId: await personalWs(owner),
        })
      ).status,
    ).toBe(404);
    expect(
      (await call('/api/my/agents/from-template', { body: { slug: open.slug, workspaceId: ws } }))
        .status,
    ).toBe(401);

    const r = await send(user, 'POST', '/api/my/agents/from-template', {
      slug: open.slug,
      workspaceId: ws,
    });
    expect(r.status).toBe(201);
    const copy = await json<MyAgentDetail>(r);
    expect(copy).toMatchObject({
      name: 'Open Agent (copy)',
      visibility: 'private',
      status: 'draft',
      workspaceId: ws,
    });
    expect(copy.instructions).toBe('Clean and summarize the text.');
    expect(copy.tools.map((t) => t.key)).toEqual(['text.clean', 'text.summarize']);
    // a cópia é do usuário: o original continua intacto e a cópia não aparece no marketplace
    expect((await call(`/api/agents/${copy.slug}`)).status).toBe(404);
    expect((await send(owner, 'GET', `/api/my/agents/${copy.id}`)).status).toBe(404);
  });
});

describe('indicação por link (referral)', () => {
  it('gera código estável por usuário; contadores começam em zero (sem número inventado)', async () => {
    const a = await newUser();
    const r1 = await json<ReferralView>(await send(a, 'GET', '/api/referrals/me'));
    const r2 = await json<ReferralView>(await send(a, 'GET', '/api/referrals/me'));
    expect(r1.code).toMatch(/^[A-Z2-9]{8}$/);
    expect(r2.code).toBe(r1.code);
    expect(r1).toMatchObject({ signups: 0, converted: 0, path: `/?ref=${r1.code}` });
    expect((await call('/api/referrals/me')).status).toBe(401);
    expect(
      (await json<ReferralView>(await send(await newUser(), 'GET', '/api/referrals/me'))).code,
    ).not.toBe(r1.code);
  });

  it('cadastro com código atribui; vira "convertido" só após execução concluída real; sem recompensa', async () => {
    const a = await newUser();
    const { code: ref } = await json<ReferralView>(await send(a, 'GET', '/api/referrals/me'));
    const b = await newUser(ref.toLowerCase());
    expect(await json<ReferralView>(await send(a, 'GET', '/api/referrals/me'))).toMatchObject({
      signups: 1,
      converted: 0,
    });
    // instalar e abrir o app não converte
    const ws = await personalWs(b);
    await send(b, 'POST', '/api/agents/research-assistant/install', { workspaceId: ws });
    expect(await json<ReferralView>(await send(a, 'GET', '/api/referrals/me'))).toMatchObject({
      signups: 1,
      converted: 0,
    });
    const run = await send(b, 'POST', '/api/executions', {
      agentSlug: 'research-assistant',
      workspaceId: ws,
      input: { text: NOTES },
    });
    expect((await json<ExecutionDetail>(run)).status).toBe('completed');
    expect(await json<ReferralView>(await send(a, 'GET', '/api/referrals/me'))).toMatchObject({
      signups: 1,
      converted: 1,
    });
    // a resposta do indicador não expõe quem foi indicado
    const raw = JSON.stringify(await json(await send(a, 'GET', '/api/referrals/me')));
    expect(raw).not.toContain(b.email);
    const n = await db()
      .prepare(`SELECT COUNT(*) AS n FROM referrals WHERE referred_user_id IS NOT NULL`)
      .first<{ n: number }>();
    expect(n?.n).toBeGreaterThanOrEqual(1);
  });

  it('código inexistente/malformado é ignorado em silêncio; conta não indica a si mesma; um indicado = uma atribuição', async () => {
    const bogus = await signup({ referralCode: 'ZZZZZZZZ' });
    expect(bogus.res.status).toBe(201);
    const weird = await signup({ referralCode: "'; DROP TABLE users;--" });
    expect(weird.res.status).toBe(201);
    const a = await newUser();
    const { code: ref } = await json<ReferralView>(await send(a, 'GET', '/api/referrals/me'));
    await newUser(ref);
    await newUser(ref);
    expect((await json<ReferralView>(await send(a, 'GET', '/api/referrals/me'))).signups).toBe(2);
    // índice único: o mesmo indicado não entra duas vezes
    const dup = await db()
      .prepare(
        `INSERT INTO referrals (id, referrer_user_id, code, referred_user_id, status, created_at) SELECT ?, referrer_user_id, code, referred_user_id, 'pending', 1 FROM referrals WHERE referred_user_id IS NOT NULL LIMIT 1`,
      )
      .bind(crypto.randomUUID())
      .run()
      .then(() => 'ok')
      .catch(() => 'blocked');
    expect(dup).toBe('blocked');
  });
});

describe('SEO e compartilhamento', () => {
  it('/p/:slug traz meta tags, canonical, hreflang EN/PT (sem ES), OG e CSP própria; escapa HTML', async () => {
    const u = await newUser();
    const a = await json<MyAgentDetail>(
      await send(u, 'POST', '/api/my/agents', {
        ...agentBody(await personalWs(u), 'Evil <b>"x"</b> & Co'),
        description: '<script>alert(1)</script> desc',
      }),
    );
    await send(u, 'POST', `/api/my/agents/${a.id}/publish`, {
      visibility: 'public',
      confirmPublic: true,
    });
    const res = await call(`/p/${a.slug}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('cache-control')).toContain('public');
    const html = await res.text();
    expect(html).toContain('<link rel="canonical"');
    expect(html).toContain('hreflang="en"');
    expect(html).toContain('hreflang="pt"');
    expect(html).toContain('hreflang="x-default"');
    expect(html).not.toContain('hreflang="es"');
    expect(html).toContain('property="og:title"');
    expect(html).not.toContain('<script>alert(1)');
    expect(html).not.toContain('<b>"x"</b>');
    expect(html).toContain('&#60;b&#62;');
    expect(html).toContain('<html lang="en">');
    const pt = await (await call(`/p/${a.slug}?lang=pt`)).text();
    expect(pt).toContain('<html lang="pt">');
    expect(pt).toContain('Abrir no AI AgentHub');
  });
  it('referral no link de compartilhamento só passa se for um código bem formado', async () => {
    const html = await (await call('/p/research-assistant?ref=ABCD2345')).text();
    expect(html).toContain('href="/agents/research-assistant?ref=ABCD2345"');
    const bad = await (await call('/p/research-assistant?ref=%22%3E%3Cscript%3E')).text();
    expect(bad).toContain('href="/agents/research-assistant"');
  });
  it('agente inexistente, privado ou rascunho => 404 sem vazar nada', async () => {
    const u = await newUser();
    const a = await json<MyAgentDetail>(
      await send(u, 'POST', '/api/my/agents', agentBody(await personalWs(u), 'Hidden Draft')),
    );
    for (const slug of ['nope', a.slug]) {
      const r = await call(`/p/${slug}`);
      expect(r.status).toBe(404);
      expect(await r.text()).not.toContain('Hidden Draft');
    }
  });
  it('sitemap lista só públicos publicados, com alternates; robots aponta o sitemap e bloqueia /api', async () => {
    const u = await newUser();
    const pubA = await publishPublic(u, true, 'Sitemap Visible');
    const draft = await json<MyAgentDetail>(
      await send(u, 'POST', '/api/my/agents', agentBody(await personalWs(u), 'Sitemap Draft')),
    );
    const sm = await call('/sitemap.xml');
    expect(sm.headers.get('content-type')).toContain('application/xml');
    const xml = await sm.text();
    expect(xml).toContain(`/p/${pubA.slug}`);
    expect(xml).toContain('/p/research-assistant');
    expect(xml).not.toContain(draft.slug);
    expect(xml).toContain('hreflang="pt"');
    expect(xml).not.toContain('hreflang="es"');
    const robots = await (await call('/robots.txt')).text();
    expect(robots).toContain('Disallow: /api/');
    expect(robots).toContain('Sitemap: ');
  });
  it('rotas da API continuam com no-store e CSP fechada', async () => {
    const r = await call('/api/health');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
  });
});
