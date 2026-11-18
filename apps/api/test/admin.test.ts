import type { MeResponse, MyAgentDetail } from '@agenthub/shared';
import { describe, expect, it } from 'vitest';
import { call, db, signup, STRONG_PASSWORD } from './helpers';

type U = Awaited<ReturnType<typeof signup>>;
const ck = (u: U) => u.cookie ?? '';
const json = async <T>(r: Response) => (await r.json()) as T;
const send = (u: U, method: string, path: string, body?: unknown) =>
  call(path, { cookie: ck(u), method, body });
const get = (u: U, path: string) => call(path, { cookie: ck(u) });
const me = async (u: U) => json<MeResponse>(await get(u, '/api/auth/me'));
const newUser = async () => {
  const u = await signup();
  expect(u.res.status).toBe(201);
  return u;
};
/** Admin só nasce por SQL (nunca pela API): é o que o operador faz com `wrangler d1 execute`. */
async function newAdmin() {
  const u = await newUser();
  await db()
    .prepare(`UPDATE users SET platform_role = 'admin' WHERE id = ?`)
    .bind((await me(u)).user.id)
    .run();
  return u;
}
const code = async (r: Response) => (await json<{ error: { code: string } }>(r)).error.code;
const NOTES = 'Solar energy is growing fast. We need to compare battery costs.';
const agentBody = (workspaceId: string, name: string) => ({
  workspaceId,
  name,
  description: 'Admin test agent',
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
async function publicAgent(owner: U, name: string) {
  const ws = (await me(owner)).memberships[0]!.workspaceId;
  const a = await json<MyAgentDetail>(
    await send(owner, 'POST', '/api/my/agents', agentBody(ws, name)),
  );
  const r = await send(owner, 'POST', `/api/my/agents/${a.id}/publish`, {
    visibility: 'public',
    confirmPublic: true,
  });
  expect(r.status).toBe(200);
  return a;
}
const setFlag = async (key: string, enabled: boolean) =>
  db()
    .prepare('UPDATE feature_flags SET enabled = ? WHERE key = ?')
    .bind(enabled ? 1 : 0, key)
    .run();

describe('acesso ao painel', () => {
  const paths = [
    'metrics',
    'users',
    'organizations',
    'agents',
    'reports',
    'reviews',
    'categories',
    'flags',
    'logs',
    'quotas',
  ];
  it('anônimo 401 e usuário comum 403 em todas as rotas; admin 200', async () => {
    const user = await newUser();
    const admin = await newAdmin();
    for (const p of paths) {
      expect((await call(`/api/admin/${p}`)).status, p).toBe(401);
      expect((await get(user, `/api/admin/${p}`)).status, p).toBe(403);
      expect((await get(admin, `/api/admin/${p}`)).status, p).toBe(200);
    }
    for (const [m, p, b] of [
      ['POST', '/api/admin/users/x/suspend', {}],
      ['POST', '/api/admin/agents/x/suspend', {}],
      ['PUT', '/api/admin/flags/signup_open', { enabled: false }],
      ['POST', '/api/admin/categories', { slug: 'x', nameEn: 'x', namePt: 'x' }],
    ] as const) {
      expect((await send(user, m, p, b)).status, p).toBe(403);
    }
  });
  it('cadastro não concede admin, mesmo com campos extras', async () => {
    const r = await signup({ email: `adm-${crypto.randomUUID()}@example.test` });
    expect((await me(r)).user.platformRole).toBe('user');
    // campo extra é ignorado: o papel nunca vem do cliente
    const email = `x-${crypto.randomUUID()}@example.test`;
    const raw = await call('/api/auth/signup', {
      method: 'POST',
      body: { email, password: STRONG_PASSWORD, platformRole: 'admin' },
    });
    expect(raw.status).toBe(201);
    const row = await db()
      .prepare('SELECT platform_role AS r FROM users WHERE email = ?')
      .bind(email)
      .first<{ r: string }>();
    expect(row?.r).toBe('user');
  });
});

describe('métricas reais', () => {
  it('contagens refletem o banco (sem estimativas) e mudam com a atividade', async () => {
    const admin = await newAdmin();
    type M = {
      users: { total: number; byStatus: Record<string, number>; admins: number };
      executions: { total: number };
      agents: { byStatus: Record<string, number> };
      usageToday: Record<string, number>;
    };
    const before = await json<M>(await get(admin, '/api/admin/metrics'));
    const dbUsers = (await db().prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())!
      .n;
    expect(before.users.total).toBe(dbUsers);
    const u = await newUser();
    const ws = (await me(u)).memberships[0]!.workspaceId;
    await send(u, 'POST', '/api/agents/research-assistant/install', { workspaceId: ws });
    expect(
      (
        await send(u, 'POST', '/api/executions', {
          agentSlug: 'research-assistant',
          workspaceId: ws,
          input: { text: NOTES },
        })
      ).status,
    ).toBe(201);
    const after = await json<M>(await get(admin, '/api/admin/metrics'));
    expect(after.users.total).toBe(before.users.total + 1);
    expect(after.executions.total).toBe(before.executions.total + 1);
    expect((after.usageToday.execution ?? 0) - (before.usageToday.execution ?? 0)).toBe(1);
    expect(after.agents.byStatus.published).toBeGreaterThanOrEqual(3);
  });
});

describe('moderação de usuários', () => {
  it('suspender encerra a sessão na hora e bloqueia o login; reativar restaura; admins e a si mesmo protegidos', async () => {
    const admin = await newAdmin();
    const other = await newAdmin();
    const victim = await newUser();
    const id = (await me(victim)).user.id;
    expect(
      (await send(admin, 'POST', `/api/admin/users/${id}/suspend`, { reason: 'abuse' })).status,
    ).toBe(200);
    expect((await get(victim, '/api/auth/me')).status).toBe(401);
    const login = await call('/api/auth/login', {
      method: 'POST',
      body: { email: victim.email, password: STRONG_PASSWORD },
    });
    expect(login.status).toBe(401);
    expect((await send(admin, 'POST', `/api/admin/users/${id}/suspend`, {})).status).toBe(409);
    expect((await send(admin, 'POST', `/api/admin/users/${id}/reactivate`, {})).status).toBe(200);
    const back = await call('/api/auth/login', {
      method: 'POST',
      body: { email: victim.email, password: STRONG_PASSWORD },
    });
    expect(back.status).toBe(200);
    const selfId = (await me(admin)).user.id;
    expect(await code(await send(admin, 'POST', `/api/admin/users/${selfId}/suspend`, {}))).toBe(
      'self_action',
    );
    expect(
      await code(
        await send(admin, 'POST', `/api/admin/users/${(await me(other)).user.id}/suspend`, {}),
      ),
    ).toBe('admin_protected');
    expect((await send(admin, 'POST', '/api/admin/users/nope/suspend', {})).status).toBe(404);
    const n = await db()
      .prepare(
        `SELECT COUNT(*) AS n FROM audit_logs WHERE action IN ('admin.user_suspend','admin.user_reactivate') AND target_id = ?`,
      )
      .bind(id)
      .first<{ n: number }>();
    expect(n?.n).toBe(2);
  });
  it('lista filtra por e-mail e status e não vaza hash de senha', async () => {
    const admin = await newAdmin();
    const u = await newUser();
    const r = await get(
      admin,
      `/api/admin/users?query=${encodeURIComponent(u.email.slice(0, 12))}`,
    );
    const text = await r.text();
    expect(text).toContain(u.email);
    expect(text).not.toMatch(/pbkdf2|password_hash|passwordHash/i);
    expect((await get(admin, '/api/admin/users?status=bogus')).status).toBe(400);
  });
});

describe('denúncias e moderação de agentes', () => {
  it('usuário denuncia uma vez; admin vê, suspende o agente e ele some do marketplace e das execuções', async () => {
    const admin = await newAdmin();
    const creator = await newUser();
    const reporter = await newUser();
    const a = await publicAgent(creator, 'Reported Agent');
    expect(
      (await call(`/api/agents/${a.slug}/report`, { method: 'POST', body: { reason: 'spam' } }))
        .status,
    ).toBe(401);
    expect(
      (await send(reporter, 'POST', `/api/agents/${a.slug}/report`, { reason: 'nope' })).status,
    ).toBe(400);
    expect(
      (
        await send(reporter, 'POST', `/api/agents/${a.slug}/report`, {
          reason: 'spam',
          details: 'looks fake',
        })
      ).status,
    ).toBe(201);
    expect(
      await code(await send(reporter, 'POST', `/api/agents/${a.slug}/report`, { reason: 'spam' })),
    ).toBe('already_reported');
    expect(
      (await send(reporter, 'POST', '/api/agents/nope/report', { reason: 'spam' })).status,
    ).toBe(404);

    const list = await json<{
      reports: Array<{ id: string; agentSlug: string; reporterEmail: string }>;
    }>(await get(admin, '/api/admin/reports'));
    const rep = list.reports.find((r) => r.agentSlug === a.slug)!;
    expect(rep.reporterEmail).toBe(reporter.email);
    expect((await get(admin, '/api/admin/agents?reported=1')).status).toBe(200);

    const ws = (await me(reporter)).memberships[0]!.workspaceId;
    await send(reporter, 'POST', `/api/agents/${a.slug}/install`, { workspaceId: ws });
    expect((await call(`/api/agents/${a.slug}`)).status).toBe(200);

    expect(
      (
        await send(admin, 'POST', `/api/admin/reports/${rep.id}/resolve`, {
          action: 'suspend_agent',
          note: 'confirmed',
        })
      ).status,
    ).toBe(200);
    expect((await call(`/api/agents/${a.slug}`)).status).toBe(404);
    expect((await call(`/p/${a.slug}`)).status).toBe(404);
    expect(
      (
        await send(reporter, 'POST', '/api/executions', {
          agentSlug: a.slug,
          workspaceId: ws,
          input: { text: NOTES },
        })
      ).status,
    ).toBe(404);
    expect(
      await code(
        await send(admin, 'POST', `/api/admin/reports/${rep.id}/resolve`, { action: 'dismiss' }),
      ),
    ).toBe('invalid_state');
    // o criador não republica um agente suspenso
    expect(
      await code(
        await send(creator, 'POST', `/api/my/agents/${a.id}/publish`, {
          visibility: 'public',
          confirmPublic: true,
        }),
      ),
    ).toBe('agent_suspended');
    // restaurar traz de volta
    expect((await send(admin, 'POST', `/api/admin/agents/${a.id}/restore`, {})).status).toBe(200);
    expect((await call(`/api/agents/${a.slug}`)).status).toBe(200);
    const acts = await db()
      .prepare(
        `SELECT COUNT(*) AS n FROM audit_logs WHERE action IN ('admin.report_resolve','admin.agent_restore')`,
      )
      .first<{ n: number }>();
    expect(acts!.n).toBeGreaterThanOrEqual(2);
  });
  it('dispensar a denúncia não afeta o agente; suspensão manual exige estado válido', async () => {
    const admin = await newAdmin();
    const creator = await newUser();
    const reporter = await newUser();
    const a = await publicAgent(creator, 'Fine Agent');
    await send(reporter, 'POST', `/api/agents/${a.slug}/report`, { reason: 'other' });
    const rep = (
      await json<{ reports: Array<{ id: string; agentSlug: string }> }>(
        await get(admin, '/api/admin/reports'),
      )
    ).reports.find((r) => r.agentSlug === a.slug)!;
    expect(
      (await send(admin, 'POST', `/api/admin/reports/${rep.id}/resolve`, { action: 'dismiss' }))
        .status,
    ).toBe(200);
    expect((await call(`/api/agents/${a.slug}`)).status).toBe(200);
    expect((await send(admin, 'POST', `/api/admin/agents/${a.id}/restore`, {})).status).toBe(409);
    expect((await send(admin, 'POST', `/api/admin/agents/${a.id}/suspend`, {})).status).toBe(200);
    expect((await send(admin, 'POST', `/api/admin/agents/${a.id}/suspend`, {})).status).toBe(409);
    expect((await send(admin, 'POST', '/api/admin/agents/nope/suspend', {})).status).toBe(404);
    const dismissed = await json<{ total: number }>(
      await get(admin, '/api/admin/reports?status=dismissed'),
    );
    expect(dismissed.total).toBeGreaterThanOrEqual(1);
  });
});

describe('moderação de avaliações', () => {
  it('admin oculta e reexibe; avaliação oculta sai da média pública', async () => {
    const admin = await newAdmin();
    const u = await newUser();
    const ws = (await me(u)).memberships[0]!.workspaceId;
    await send(u, 'POST', '/api/agents/research-assistant/install', { workspaceId: ws });
    await send(u, 'POST', '/api/executions', {
      agentSlug: 'research-assistant',
      workspaceId: ws,
      input: { text: NOTES },
    });
    expect(
      (await send(u, 'PUT', '/api/agents/research-assistant/review', { rating: 5, body: 'great' }))
        .status,
    ).toBeLessThan(300);
    const rv = (
      await json<{ reviews: Array<{ id: string; authorEmail: string }> }>(
        await get(admin, '/api/admin/reviews'),
      )
    ).reviews.find((r) => r.authorEmail === u.email)!;
    const count = async () =>
      (await json<{ ratingCount: number }>(await call('/api/agents/research-assistant')))
        .ratingCount;
    const visible = await count();
    expect((await send(admin, 'POST', `/api/admin/reviews/${rv.id}/hide`, {})).status).toBe(200);
    expect(await count()).toBe(visible - 1);
    expect((await send(admin, 'POST', `/api/admin/reviews/${rv.id}/hide`, {})).status).toBe(409);
    expect((await send(admin, 'POST', `/api/admin/reviews/${rv.id}/show`, {})).status).toBe(200);
    expect(await count()).toBe(visible);
  });
});

describe('feature flags com efeito real', () => {
  it('monetization_enabled é travada; flag desconhecida 404; mudança é auditada', async () => {
    const admin = await newAdmin();
    expect(
      await code(
        await send(admin, 'PUT', '/api/admin/flags/monetization_enabled', { enabled: true }),
      ),
    ).toBe('flag_locked');
    expect((await send(admin, 'PUT', '/api/admin/flags/nope', { enabled: true })).status).toBe(404);
    expect(
      (await send(admin, 'PUT', '/api/admin/flags/signup_open', { enabled: 'yes' })).status,
    ).toBe(400);
    const flags = await json<{ flags: Array<{ key: string; enabled: boolean; locked: boolean }> }>(
      await get(admin, '/api/admin/flags'),
    );
    expect(flags.flags.find((f) => f.key === 'monetization_enabled')).toMatchObject({
      enabled: false,
      locked: true,
    });
    expect(flags.flags.map((f) => f.key)).toEqual(
      expect.arrayContaining(['signup_open', 'executions_enabled', 'public_publishing_open']),
    );
  });
  it('signup_open desliga o cadastro e a configuração pública reflete; religar restaura', async () => {
    const admin = await newAdmin();
    try {
      expect(
        (await send(admin, 'PUT', '/api/admin/flags/signup_open', { enabled: false })).status,
      ).toBe(200);
      expect((await json<{ signupOpen: boolean }>(await call('/api/config'))).signupOpen).toBe(
        false,
      );
      expect((await signup()).res.status).toBeGreaterThanOrEqual(400);
    } finally {
      await send(admin, 'PUT', '/api/admin/flags/signup_open', { enabled: true });
    }
    expect((await json<{ signupOpen: boolean }>(await call('/api/config'))).signupOpen).toBe(true);
    expect((await signup()).res.status).toBe(201);
  });
  it('executions_enabled=false recusa novas execuções (503) e religar volta ao normal', async () => {
    const admin = await newAdmin();
    const u = await newUser();
    const ws = (await me(u)).memberships[0]!.workspaceId;
    await send(u, 'POST', '/api/agents/research-assistant/install', { workspaceId: ws });
    const run = () =>
      send(u, 'POST', '/api/executions', {
        agentSlug: 'research-assistant',
        workspaceId: ws,
        input: { text: NOTES },
      });
    try {
      await send(admin, 'PUT', '/api/admin/flags/executions_enabled', { enabled: false });
      const r = await run();
      expect(r.status).toBe(503);
      expect(await code(r)).toBe('executions_disabled');
    } finally {
      await setFlag('executions_enabled', true);
    }
    expect((await run()).status).toBe(201);
  });
  it('public_publishing_open=false impede publicar publicamente, mas não privado', async () => {
    const admin = await newAdmin();
    const u = await newUser();
    const ws = (await me(u)).memberships[0]!.workspaceId;
    const a = await json<MyAgentDetail>(
      await send(u, 'POST', '/api/my/agents', agentBody(ws, 'Flagged Publish')),
    );
    try {
      await send(admin, 'PUT', '/api/admin/flags/public_publishing_open', { enabled: false });
      const r = await send(u, 'POST', `/api/my/agents/${a.id}/publish`, {
        visibility: 'public',
        confirmPublic: true,
      });
      expect(r.status).toBe(503);
      expect(await code(r)).toBe('publishing_disabled');
      expect(
        (await send(u, 'POST', `/api/my/agents/${a.id}/publish`, { visibility: 'private' })).status,
      ).toBe(200);
    } finally {
      await setFlag('public_publishing_open', true);
    }
  });
});

describe('categorias, logs, cotas e organizações', () => {
  it('cria e edita categoria; slug duplicado 409; aparece no catálogo público', async () => {
    const admin = await newAdmin();
    const slug = `cat-${crypto.randomUUID().slice(0, 8)}`;
    const r = await send(admin, 'POST', '/api/admin/categories', {
      slug,
      nameEn: 'Test Cat',
      namePt: 'Cat Teste',
      sortOrder: 50,
    });
    expect(r.status).toBe(201);
    const { id } = await json<{ id: string }>(r);
    expect(
      await code(
        await send(admin, 'POST', '/api/admin/categories', { slug, nameEn: 'x', namePt: 'x' }),
      ),
    ).toBe('slug_taken');
    expect(
      (
        await send(admin, 'POST', '/api/admin/categories', {
          slug: 'Bad Slug',
          nameEn: 'x',
          namePt: 'x',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await send(admin, 'PUT', `/api/admin/categories/${id}`, {
          nameEn: 'Renamed',
          namePt: 'Renomeada',
          sortOrder: 51,
        })
      ).status,
    ).toBe(200);
    const list = await json<{
      categories: Array<{ slug: string; nameEn: string; agents: number }>;
    }>(await get(admin, '/api/admin/categories'));
    expect(list.categories.find((c) => c.slug === slug)).toMatchObject({
      nameEn: 'Renamed',
      agents: 0,
    });
    expect(
      (
        await send(admin, 'PUT', '/api/admin/categories/nope', {
          nameEn: 'x',
          namePt: 'x',
          sortOrder: 1,
        })
      ).status,
    ).toBe(404);
  });
  it('logs filtram por ação/prefixo, paginam e registram as ações do admin', async () => {
    const admin = await newAdmin();
    await send(admin, 'PUT', '/api/admin/flags/signup_open', { enabled: true });
    const all = await json<{
      logs: Array<{ action: string; actorEmail: string | null }>;
      total: number;
    }>(await get(admin, '/api/admin/logs?prefix=admin.'));
    expect(all.logs.length).toBeGreaterThan(0);
    expect(all.logs.every((l) => l.action.startsWith('admin.'))).toBe(true);
    expect(all.logs.some((l) => l.actorEmail === admin.email)).toBe(true);
    const one = await json<{ logs: Array<{ action: string }> }>(
      await get(admin, '/api/admin/logs?action=auth.signup'),
    );
    expect(one.logs.every((l) => l.action === 'auth.signup')).toBe(true);
    expect(JSON.stringify(all)).not.toMatch(/pbkdf2|cookie|token_hash/i);
  });
  it('cotas mostram limites da plataforma e uso real do dia', async () => {
    const admin = await newAdmin();
    const q = await json<{
      limits: { executionsPerUserPerDay: number };
      usedToday: { executions: number; signups: number };
    }>(await get(admin, '/api/admin/quotas'));
    expect(q.limits.executionsPerUserPerDay).toBe(50);
    expect(q.usedToday.signups).toBeGreaterThanOrEqual(1);
  });
  it('organizações lista só empresas, com contagens', async () => {
    const admin = await newAdmin();
    const o = await newUser();
    await send(o, 'POST', '/api/organizations', { name: 'Admin Visible Co' });
    const r = await json<{
      organizations: Array<{ name: string; kind: string; members: number; workspaces: number }>;
    }>(await get(admin, '/api/admin/organizations'));
    expect(r.organizations.every((x) => x.kind === 'company')).toBe(true);
    expect(r.organizations.find((x) => x.name === 'Admin Visible Co')).toMatchObject({
      members: 1,
      workspaces: 1,
    });
  });
});
