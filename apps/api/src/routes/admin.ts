import { PLATFORM_LIMITS } from '@agenthub/shared';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  C,
  uniqueId,
  type AgentDoc,
  type AuditDoc,
  type CategoryDoc,
  type ExecutionDoc,
  type FlagDoc,
  type OrganizationDoc,
  type ReportDoc,
  type ReviewDoc,
  type UsageDoc,
  type UserDoc,
} from '../db/model';
import { AlreadyExistsError, type QuerySpec, type Reader, type Where } from '../db/store';
import type { AppEnv } from '../env';
import { AUDIT_ACTIONS, auditInto, type AuditAction } from '../lib/audit';
import { putAgents } from '../lib/catalog';
import { HttpError, parseJson, utcDay } from '../lib/http';
import { counterValue } from '../lib/rate-limit';
import { authOf, idOr404, limitOrThrow } from '../lib/route-utils';
import { openSessionsOf } from '../middleware/session';
import { requireAuth, requirePlatformAdmin } from '../middleware/authz';
import { applyRatingChange } from './agents';

/**
 * Painel administrativo (Fase 6). Tudo exige sessão + papel global `admin` (403 caso contrário).
 * Métricas vêm de contagens reais (agregações `count` do Firestore); nada é estimado. Toda ação
 * administrativa é auditada na MESMA transação. O papel de admin NUNCA é concedido por esta API
 * nem por cadastro (ver docs/security.md).
 */
export const adminRoutes = new Hono<AppEnv>();
adminRoutes.use('*', requireAuth, requirePlatformAdmin);

const PAGE = 25;
/** Busca textual (substring) é feita em memória sobre no máximo este número de registros. */
const SCAN = 500;
const D7 = 7 * 24 * 3600 * 1000;
const pageOf = (c: Context<AppEnv>) =>
  Math.max(1, Math.min(1000, Number(c.req.query('page')) || 1));

async function writeLimit(c: Context<AppEnv>) {
  await limitOrThrow(c.var.db, `admin:write:${authOf(c).user.id}`, 300, 600);
}

/** Contagem por valor conhecido (equivalente a GROUP BY, omitindo zeros como o SQL fazia). */
async function groupCount(
  db: Reader,
  col: string,
  field: string,
  values: readonly string[],
  extra: readonly Where[] = [],
): Promise<Record<string, number>> {
  const counts = await Promise.all(values.map((v) => db.count(col, [[field, '==', v], ...extra])));
  const out: Record<string, number> = {};
  values.forEach((v, i) => {
    if (counts[i]) out[v] = counts[i]!;
  });
  return out;
}

async function emailsOf(db: Reader, ids: Array<string | null>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  const users = await db.getMany<UserDoc>(C.users, unique);
  return new Map(users.filter(Boolean).map((u) => [u!.id, u!.email]));
}

/** Página simples: consulta paginada no banco ou, com filtro em memória, varredura limitada. */
async function paged<T extends { id: string }>(
  db: Reader,
  col: string,
  spec: QuerySpec,
  page: number,
  size: number,
  filter?: (row: T) => boolean,
): Promise<{ rows: T[]; total: number }> {
  if (!filter) {
    const [rows, total] = await Promise.all([
      db.query<T>(col, { ...spec, limit: size, offset: (page - 1) * size }),
      db.count(col, spec.where ?? []),
    ]);
    return { rows, total };
  }
  const all = (await db.query<T>(col, { ...spec, limit: SCAN })).filter(filter);
  return { rows: all.slice((page - 1) * size, page * size), total: all.length };
}

// ------------------------------------------------------------------ métricas

adminRoutes.get('/metrics', async (c) => {
  const db = c.var.db;
  const now = Date.now();
  const since = now - D7;
  const EXEC = ['pending', 'running', 'awaiting_approval', 'completed', 'failed', 'canceled'];
  const [
    usersTotal,
    usersByStatus,
    newLast7d,
    admins,
    organizations,
    workspaces,
    agentsByStatus,
    agentsByVisibility,
    installations,
    reviews,
    reports,
    execTotal,
    last7dByStatus,
    failed,
    usage,
  ] = await Promise.all([
    db.count(C.users),
    groupCount(db, C.users, 'status', ['active', 'suspended', 'deleted']),
    db.count(C.users, [['createdAt', '>=', since]]),
    db.count(C.users, [['platformRole', '==', 'admin']]),
    groupCount(db, C.organizations, 'kind', ['personal', 'company']),
    db.count(C.workspaces),
    groupCount(db, C.agents, 'status', ['draft', 'published', 'suspended', 'archived']),
    groupCount(db, C.agents, 'visibility', ['private', 'workspace', 'public']),
    db.count(C.installations, [['status', '==', 'active']]),
    groupCount(db, C.reviews, 'status', ['visible', 'hidden']),
    groupCount(db, C.reports, 'status', ['open', 'dismissed', 'actioned']),
    db.count(C.executions),
    groupCount(db, C.executions, 'status', EXEC, [['createdAt', '>=', since]]),
    db.query<ExecutionDoc>(C.executions, {
      where: [
        ['status', '==', 'failed'],
        ['createdAt', '>=', since],
      ],
      orderBy: [['createdAt', 'desc']],
      limit: SCAN,
    }),
    db.get<UsageDoc>(C.usage, `${utcDay(now)}:all`),
  ]);
  const reasons = new Map<string, number>();
  for (const e of failed)
    reasons.set(e.error ?? 'unknown', (reasons.get(e.error ?? 'unknown') ?? 0) + 1);
  const topFailureReasons = [...reasons]
    .map(([reason, n]) => ({ reason, n }))
    .sort((a, b) => b.n - a.n || (a.reason < b.reason ? -1 : 1))
    .slice(0, 5);
  return c.json({
    generatedAt: now,
    users: { total: usersTotal, byStatus: usersByStatus, newLast7d, admins },
    organizations,
    workspaces,
    agents: { byStatus: agentsByStatus, byVisibility: agentsByVisibility },
    installations,
    reviews,
    reports,
    executions: { total: execTotal, last7dByStatus, topFailureReasons },
    usageToday: usage ? { [usage.metric]: usage.count } : {},
  });
});

// ------------------------------------------------------------------ usuários

adminRoutes.get('/users', async (c) => {
  const db = c.var.db;
  const where: Where[] = [];
  const q = c.req.query('query')?.trim().toLowerCase();
  const st = c.req.query('status');
  if (st) {
    if (!['active', 'suspended', 'deleted'].includes(st))
      throw new HttpError(400, 'invalid_request');
    where.push(['status', '==', st]);
  }
  const page = pageOf(c);
  const { rows, total } = await paged<UserDoc>(
    db,
    C.users,
    { where, orderBy: [['createdAt', 'desc']] },
    page,
    PAGE,
    q ? (u) => u.email.includes(q) : undefined,
  );
  const users = await Promise.all(
    rows.map(async (u) => ({
      id: u.id,
      email: u.email,
      role: u.platformRole,
      status: u.status,
      createdAt: u.createdAt,
      lastLoginAt: u.lastLoginAt,
      displayName: u.displayName,
      workspaces: await db.count(C.wsMembers, [['userId', '==', u.id]]),
      executions: await db.count(C.executions, [['userId', '==', u.id]]),
    })),
  );
  return c.json({ users, page, pageSize: PAGE, total });
});

const reasonSchema = z.strictObject({ reason: z.string().trim().max(300).optional() });

async function setUserStatus(c: Context<AppEnv>, to: 'suspended' | 'active') {
  await writeLimit(c);
  const body = await parseJson(c, reasonSchema);
  const me = authOf(c).user.id;
  const id = idOr404(c.req.param('id'));
  if (id === me) throw new HttpError(409, 'self_action', 'You cannot change your own account');
  const from = to === 'suspended' ? 'active' : 'suspended';
  await c.var.db.tx(async (t) => {
    const u = await t.get<UserDoc>(C.users, id);
    if (!u || u.status === 'deleted') throw new HttpError(404, 'not_found');
    if (u.platformRole === 'admin')
      throw new HttpError(409, 'admin_protected', 'Admins cannot be suspended here');
    if (u.status !== from) throw new HttpError(409, 'invalid_state');
    const now = Date.now();
    t.update(C.users, id, { status: to, updatedAt: now });
    // Suspender encerra as sessões na hora (o middleware também recusa sessões de suspensos).
    if (to === 'suspended') {
      for (const s of await openSessionsOf(t, id)) t.update(C.sessions, s.id, { revokedAt: now });
    }
    auditInto(t, {
      action: to === 'suspended' ? 'admin.user_suspend' : 'admin.user_reactivate',
      actorUserId: me,
      targetType: 'user',
      targetId: id,
      metadata: { reason: body.reason ?? null },
    });
  });
  return c.json({ id, status: to });
}
adminRoutes.post('/users/:id/suspend', (c) => setUserStatus(c, 'suspended'));
adminRoutes.post('/users/:id/reactivate', (c) => setUserStatus(c, 'active'));

adminRoutes.get('/organizations', async (c) => {
  const db = c.var.db;
  const page = pageOf(c);
  const { rows, total } = await paged<OrganizationDoc>(
    db,
    C.organizations,
    { where: [['kind', '==', 'company']], orderBy: [['createdAt', 'desc']] },
    page,
    PAGE,
  );
  const organizations = await Promise.all(
    rows.map(async (o) => ({
      id: o.id,
      name: o.name,
      kind: o.kind,
      createdAt: o.createdAt,
      workspaces: await db.count(C.workspaces, [['organizationId', '==', o.id]]),
      members: await db.count(C.orgMembers, [['organizationId', '==', o.id]]),
    })),
  );
  return c.json({ organizations, page, pageSize: PAGE, total });
});

// -------------------------------------------------------------------- agentes

adminRoutes.get('/agents', async (c) => {
  const db = c.var.db;
  const where: Where[] = [];
  for (const [param, allowed] of [
    ['status', ['draft', 'published', 'suspended', 'archived']],
    ['visibility', ['private', 'workspace', 'public']],
  ] as const) {
    const v = c.req.query(param);
    if (v) {
      if (!(allowed as readonly string[]).includes(v)) throw new HttpError(400, 'invalid_request');
      where.push([param, '==', v]);
    }
  }
  const q = c.req.query('query')?.trim().toLowerCase();
  const reportedOnly = c.req.query('reported') === '1';
  const reported = reportedOnly
    ? new Set(
        (
          await db.query<ReportDoc>(C.reports, { where: [['status', '==', 'open']], limit: SCAN })
        ).map((r) => r.agentId),
      )
    : null;
  const page = pageOf(c);
  const { rows, total } = await paged<AgentDoc>(
    db,
    C.agents,
    { where, orderBy: [['createdAt', 'desc']] },
    page,
    PAGE,
    q || reported
      ? (a) =>
          (!q || a.name.toLowerCase().includes(q) || a.slug.includes(q)) &&
          (!reported || reported.has(a.id))
      : undefined,
  );
  const emails = await emailsOf(
    db,
    rows.map((a) => a.creatorUserId),
  );
  const agents = await Promise.all(
    rows.map(async (a) => ({
      id: a.id,
      slug: a.slug,
      name: a.name,
      status: a.status,
      visibility: a.visibility,
      createdAt: a.createdAt,
      creatorEmail: emails.get(a.creatorUserId) ?? null,
      installs: a.installCount,
      executions: await db.count(C.executions, [['agentId', '==', a.id]]),
      openReports: await db.count(C.reports, [
        ['agentId', '==', a.id],
        ['status', '==', 'open'],
      ]),
    })),
  );
  return c.json({ agents, page, pageSize: PAGE, total });
});

async function setAgentStatus(c: Context<AppEnv>, to: 'suspended' | 'published') {
  await writeLimit(c);
  const body = await parseJson(c, reasonSchema);
  const id = idOr404(c.req.param('id'));
  const from = to === 'suspended' ? 'published' : 'suspended';
  await c.var.db.tx(async (t) => {
    const before = await t.get<AgentDoc>(C.agents, id);
    if (!before) throw new HttpError(404, 'not_found');
    if (before.status !== from) throw new HttpError(409, 'invalid_state');
    await putAgents(t, [{ before, after: { ...before, status: to, updatedAt: Date.now() } }]);
    auditInto(t, {
      action: to === 'suspended' ? 'admin.agent_suspend' : 'admin.agent_restore',
      actorUserId: authOf(c).user.id,
      targetType: 'agent',
      targetId: id,
      metadata: { reason: body.reason ?? null },
    });
  });
  return c.json({ id, status: to });
}
adminRoutes.post('/agents/:id/suspend', (c) => setAgentStatus(c, 'suspended'));
adminRoutes.post('/agents/:id/restore', (c) => setAgentStatus(c, 'published'));

// ------------------------------------------------------------------ denúncias

adminRoutes.get('/reports', async (c) => {
  const db = c.var.db;
  const st = c.req.query('status') ?? 'open';
  if (!['open', 'dismissed', 'actioned'].includes(st)) throw new HttpError(400, 'invalid_request');
  const page = pageOf(c);
  const { rows, total } = await paged<ReportDoc>(
    db,
    C.reports,
    { where: [['status', '==', st]], orderBy: [['createdAt', 'desc']] },
    page,
    PAGE,
  );
  const [agents, emails] = await Promise.all([
    db.getMany<AgentDoc>(C.agents, [...new Set(rows.map((r) => r.agentId))]),
    emailsOf(
      db,
      rows.map((r) => r.reporterUserId),
    ),
  ]);
  const byId = new Map(agents.filter(Boolean).map((a) => [a!.id, a!]));
  const reports = rows
    .filter((r) => byId.has(r.agentId))
    .map((r) => {
      const a = byId.get(r.agentId)!;
      return {
        id: r.id,
        reason: r.reason,
        details: r.details,
        status: r.status,
        resolution: r.resolution,
        createdAt: r.createdAt,
        agentId: a.id,
        agentSlug: a.slug,
        agentName: a.name,
        agentStatus: a.status,
        reporterEmail: r.reporterUserId ? (emails.get(r.reporterUserId) ?? null) : null,
      };
    });
  return c.json({ reports, page, pageSize: PAGE, total });
});

const resolveSchema = z.strictObject({
  action: z.enum(['dismiss', 'suspend_agent']),
  note: z.string().trim().max(300).optional(),
});
adminRoutes.post('/reports/:id/resolve', async (c) => {
  await writeLimit(c);
  const body = await parseJson(c, resolveSchema);
  const id = idOr404(c.req.param('id'));
  const me = authOf(c).user.id;
  const status = body.action === 'dismiss' ? 'dismissed' : 'actioned';
  await c.var.db.tx(async (t) => {
    const rep = await t.get<ReportDoc>(C.reports, id);
    if (!rep) throw new HttpError(404, 'not_found');
    if (rep.status !== 'open') throw new HttpError(409, 'invalid_state', 'Report already resolved');
    const now = Date.now();
    const patch = { status, resolution: body.note ?? null, resolvedBy: me, resolvedAt: now };
    if (body.action === 'suspend_agent') {
      // Suspender resolve TODAS as denúncias abertas do agente, junto com a suspensão.
      const [open, agent] = await Promise.all([
        t.query<ReportDoc>(C.reports, {
          where: [
            ['agentId', '==', rep.agentId],
            ['status', '==', 'open'],
          ],
        }),
        t.get<AgentDoc>(C.agents, rep.agentId),
      ]);
      for (const r of open) t.update(C.reports, r.id, patch);
      if (agent?.status === 'published') {
        await putAgents(t, [
          { before: agent, after: { ...agent, status: 'suspended', updatedAt: now } },
        ]);
      }
    } else {
      t.update(C.reports, id, patch);
    }
    auditInto(t, {
      action: 'admin.report_resolve',
      actorUserId: me,
      targetType: 'agent_report',
      targetId: id,
      metadata: { action: body.action, agentId: rep.agentId },
    });
  });
  return c.json({ id, status });
});

// ------------------------------------------------------------------ avaliações

adminRoutes.get('/reviews', async (c) => {
  const db = c.var.db;
  const st = c.req.query('status') ?? 'visible';
  if (!['visible', 'hidden'].includes(st)) throw new HttpError(400, 'invalid_request');
  const page = pageOf(c);
  const { rows, total } = await paged<ReviewDoc>(
    db,
    C.reviews,
    { where: [['status', '==', st]], orderBy: [['createdAt', 'desc']] },
    page,
    PAGE,
  );
  const [agents, emails] = await Promise.all([
    db.getMany<AgentDoc>(C.agents, [...new Set(rows.map((r) => r.agentId))]),
    emailsOf(
      db,
      rows.map((r) => r.userId),
    ),
  ]);
  const byId = new Map(agents.filter(Boolean).map((a) => [a!.id, a!]));
  const reviews = rows
    .filter((r) => byId.has(r.agentId))
    .map((r) => ({
      id: r.id,
      rating: r.rating,
      body: r.body,
      verified: r.verified ? 1 : 0,
      status: r.status,
      createdAt: r.createdAt,
      agentSlug: byId.get(r.agentId)!.slug,
      agentName: byId.get(r.agentId)!.name,
      authorEmail: emails.get(r.userId) ?? null,
    }));
  return c.json({ reviews, page, pageSize: PAGE, total });
});

async function setReview(c: Context<AppEnv>, to: 'hidden' | 'visible') {
  await writeLimit(c);
  await parseJson(c, reasonSchema);
  const id = idOr404(c.req.param('id'));
  await c.var.db.tx(async (t) => {
    const r = await t.get<ReviewDoc>(C.reviews, id);
    if (!r) throw new HttpError(404, 'not_found');
    if (r.status !== (to === 'hidden' ? 'visible' : 'hidden')) {
      throw new HttpError(409, 'invalid_state');
    }
    t.update(C.reviews, id, { status: to, updatedAt: Date.now() });
    // Nota média e contagem só consideram avaliações visíveis.
    await applyRatingChange(
      t,
      r.agentId,
      to === 'hidden' ? { sum: -r.rating, count: -1 } : { sum: r.rating, count: 1 },
    );
    auditInto(t, {
      action: to === 'hidden' ? 'admin.review_hide' : 'admin.review_show',
      actorUserId: authOf(c).user.id,
      targetType: 'agent_review',
      targetId: id,
    });
  });
  return c.json({ id, status: to });
}
adminRoutes.post('/reviews/:id/hide', (c) => setReview(c, 'hidden'));
adminRoutes.post('/reviews/:id/show', (c) => setReview(c, 'visible'));

// ------------------------------------------------------------------ categorias

adminRoutes.get('/categories', async (c) => {
  const db = c.var.db;
  const cats = (
    await db.query<CategoryDoc>(C.categories, { orderBy: [['sortOrder', 'asc']] })
  ).sort((a, b) => a.sortOrder - b.sortOrder || (a.slug < b.slug ? -1 : 1));
  const categories = await Promise.all(
    cats.map(async (x) => ({
      id: x.id,
      slug: x.slug,
      nameEn: x.nameEn,
      namePt: x.namePt,
      sortOrder: x.sortOrder,
      agents: await db.count(C.agents, [['categoryIds', 'array-contains', x.id]]),
    })),
  );
  return c.json({ categories });
});
const categorySchema = z.strictObject({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(40),
  nameEn: z.string().trim().min(1).max(60),
  namePt: z.string().trim().min(1).max(60),
  sortOrder: z.number().int().min(0).max(1000).default(100),
});
adminRoutes.post('/categories', async (c) => {
  await writeLimit(c);
  const b = await parseJson(c, categorySchema);
  const id = crypto.randomUUID();
  const now = Date.now();
  const doc: CategoryDoc = {
    id,
    slug: b.slug,
    nameEn: b.nameEn,
    namePt: b.namePt,
    nameEs: null,
    sortOrder: b.sortOrder,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await c.var.db.tx(async (t) => {
      t.create(C.uniques, uniqueId('category-slug', b.slug), {
        id: uniqueId('category-slug', b.slug),
        ref: id,
        createdAt: now,
      });
      t.create(C.categories, id, doc);
      auditInto(t, {
        action: 'admin.category_create',
        actorUserId: authOf(c).user.id,
        targetType: 'category',
        targetId: id,
        metadata: { slug: b.slug },
      });
    });
  } catch (err) {
    if (err instanceof AlreadyExistsError)
      throw new HttpError(409, 'slug_taken', 'Slug already in use');
    throw err;
  }
  return c.json({ id }, 201);
});
adminRoutes.put('/categories/:id', async (c) => {
  await writeLimit(c);
  const b = await parseJson(c, categorySchema.omit({ slug: true }));
  const id = idOr404(c.req.param('id'));
  await c.var.db.tx(async (t) => {
    if (!(await t.get(C.categories, id))) throw new HttpError(404, 'not_found');
    t.update(C.categories, id, {
      nameEn: b.nameEn,
      namePt: b.namePt,
      sortOrder: b.sortOrder,
      updatedAt: Date.now(),
    });
    auditInto(t, {
      action: 'admin.category_update',
      actorUserId: authOf(c).user.id,
      targetType: 'category',
      targetId: id,
    });
  });
  return c.json({ id });
});

// ----------------------------------------------------------------------- flags

/** Flags cujo valor o painel não pode mudar: cobrança não existe (R7). */
const LOCKED_OFF = ['monetization_enabled'];

adminRoutes.get('/flags', async (c) => {
  const rows = (await c.var.db.query<FlagDoc>(C.flags)).sort((a, b) => (a.key < b.key ? -1 : 1));
  return c.json({
    flags: rows.map((f) => ({
      key: f.key,
      enabled: f.enabled,
      description: f.description,
      updatedAt: f.updatedAt,
      locked: LOCKED_OFF.includes(f.key),
    })),
  });
});
adminRoutes.put('/flags/:key', async (c) => {
  await writeLimit(c);
  const { enabled } = await parseJson(c, z.strictObject({ enabled: z.boolean() }));
  const key = idOr404(c.req.param('key'));
  if (LOCKED_OFF.includes(key))
    throw new HttpError(422, 'flag_locked', 'This flag cannot be changed');
  const me = authOf(c).user.id;
  await c.var.db.tx(async (t) => {
    if (!(await t.get(C.flags, key))) throw new HttpError(404, 'not_found');
    t.update(C.flags, key, { enabled, updatedBy: me, updatedAt: Date.now() });
    auditInto(t, {
      action: 'admin.flag_set',
      actorUserId: me,
      targetType: 'feature_flag',
      targetId: key,
      metadata: { enabled },
    });
  });
  return c.json({ key, enabled });
});

// ------------------------------------------------------------------- logs / cotas

adminRoutes.get('/logs', async (c) => {
  const db = c.var.db;
  const action = c.req.query('action');
  const prefix = c.req.query('prefix');
  let where: Where[] = [];
  if (action) {
    where = [['action', '==', action]];
  } else if (prefix) {
    // Prefixo vira a lista fechada de ações conhecidas que começam por ele (sem LIKE no Firestore).
    const actions = AUDIT_ACTIONS.filter((x) => x.startsWith(prefix)) as AuditAction[];
    if (actions.length === 0) return c.json({ logs: [], page: pageOf(c), pageSize: 50, total: 0 });
    where = [['action', 'in', actions.slice(0, 30)]];
  }
  const page = pageOf(c);
  const { rows, total } = await paged<AuditDoc>(
    db,
    C.audit,
    { where, orderBy: [['createdAt', 'desc']] },
    page,
    50,
  );
  const emails = await emailsOf(
    db,
    rows.map((l) => l.actorUserId),
  );
  const logs = rows.map((l) => ({
    id: l.id,
    action: l.action,
    targetType: l.targetType,
    targetId: l.targetId,
    metadata: l.metadata ? JSON.stringify(l.metadata) : null,
    createdAt: l.createdAt,
    actorEmail: l.actorUserId ? (emails.get(l.actorUserId) ?? null) : null,
  }));
  return c.json({ logs, page, pageSize: 50, total });
});

adminRoutes.get('/quotas', async (c) => {
  const db = c.var.db;
  const day = 86_400;
  const [executions, signups, logins, memberQuotasConfigured] = await Promise.all([
    counterValue(db, 'exec:global', day),
    counterValue(db, 'global:signup', day),
    counterValue(db, 'global:login', day),
    db.count(C.wsMembers, [['quotaPerDay', '>=', 0]]),
  ]);
  return c.json({
    day: utcDay(Date.now()),
    limits: {
      executionsGlobalPerDay: PLATFORM_LIMITS.executionsGlobalPerDay,
      executionsPerWorkspacePerDay: PLATFORM_LIMITS.executionsPerWorkspacePerDay,
      executionsPerUserPerDay: PLATFORM_LIMITS.executionsPerUserPerDay,
      signupsGlobalPerDay: Number(c.env.GLOBAL_SIGNUPS_PER_DAY),
      loginsGlobalPerDay: Number(c.env.GLOBAL_LOGINS_PER_DAY),
    },
    usedToday: { executions, signups, logins },
    memberQuotasConfigured,
  });
});
