import { PLATFORM_LIMITS } from '@agenthub/shared';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { getDb } from '../db/client';
import type { AppEnv } from '../env';
import { audit, type AuditAction } from '../lib/audit';
import { HttpError, parseJson, utcDay } from '../lib/http';
import { authOf, limitOrThrow } from '../lib/route-utils';
import { requireAuth, requirePlatformAdmin } from '../middleware/authz';

/**
 * Painel administrativo (Fase 6). Tudo exige sessão + papel global `admin` (403 caso contrário).
 * Métricas vêm de contagens reais no D1; nada é estimado. Toda ação administrativa é auditada.
 * O papel de admin NUNCA é concedido por esta API nem por cadastro (ver docs/security.md).
 */
export const adminRoutes = new Hono<AppEnv>();
adminRoutes.use('*', requireAuth, requirePlatformAdmin);

const PAGE = 25;
const D7 = 7 * 24 * 3600 * 1000;
const pageOf = (c: Context<AppEnv>) =>
  Math.max(1, Math.min(1000, Number(c.req.query('page')) || 1));
const like = (q: string) => `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
type Row = Record<string, unknown>;

async function act(
  c: Context<AppEnv>,
  action: AuditAction,
  targetType: string,
  targetId: string,
  metadata?: Record<string, string | number | boolean | null>,
) {
  const a = authOf(c);
  await audit(getDb(c.env.DB), { action, actorUserId: a.user.id, targetType, targetId, metadata });
}
async function writeLimit(c: Context<AppEnv>) {
  await limitOrThrow(c.env.DB, `admin:write:${authOf(c).user.id}`, 300, 600);
}
const n = async (db: D1Database, sql: string, ...b: unknown[]) =>
  (
    await db
      .prepare(sql)
      .bind(...b)
      .first<{ n: number }>()
  )?.n ?? 0;

// ------------------------------------------------------------------ métricas

adminRoutes.get('/metrics', async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  const since = now - D7;
  const group = async (sql: string, ...b: unknown[]) => {
    const { results } = await db
      .prepare(sql)
      .bind(...b)
      .all<{ k: string; n: number }>();
    return Object.fromEntries(results.map((r) => [r.k, r.n]));
  };
  const failures = await db
    .prepare(
      `SELECT COALESCE(error, 'unknown') AS reason, COUNT(*) AS n FROM agent_executions
       WHERE status = 'failed' AND created_at >= ? GROUP BY 1 ORDER BY n DESC LIMIT 5`,
    )
    .bind(since)
    .all<{ reason: string; n: number }>();
  const usage = await group(
    `SELECT metric AS k, SUM(quantity) AS n FROM usage_records WHERE day = ? GROUP BY metric`,
    utcDay(now),
  );
  return c.json({
    generatedAt: now,
    users: {
      total: await n(db, 'SELECT COUNT(*) AS n FROM users'),
      byStatus: await group('SELECT status AS k, COUNT(*) AS n FROM users GROUP BY status'),
      newLast7d: await n(db, 'SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', since),
      admins: await n(db, `SELECT COUNT(*) AS n FROM users WHERE platform_role = 'admin'`),
    },
    organizations: await group('SELECT kind AS k, COUNT(*) AS n FROM organizations GROUP BY kind'),
    workspaces: await n(db, 'SELECT COUNT(*) AS n FROM workspaces'),
    agents: {
      byStatus: await group('SELECT status AS k, COUNT(*) AS n FROM agents GROUP BY status'),
      byVisibility: await group(
        'SELECT visibility AS k, COUNT(*) AS n FROM agents GROUP BY visibility',
      ),
    },
    installations: await n(
      db,
      `SELECT COUNT(*) AS n FROM agent_installations WHERE status = 'active'`,
    ),
    reviews: await group('SELECT status AS k, COUNT(*) AS n FROM agent_reviews GROUP BY status'),
    reports: await group('SELECT status AS k, COUNT(*) AS n FROM agent_reports GROUP BY status'),
    executions: {
      total: await n(db, 'SELECT COUNT(*) AS n FROM agent_executions'),
      last7dByStatus: await group(
        'SELECT status AS k, COUNT(*) AS n FROM agent_executions WHERE created_at >= ? GROUP BY status',
        since,
      ),
      topFailureReasons: failures.results,
    },
    usageToday: usage,
  });
});

// ------------------------------------------------------------------ usuários

adminRoutes.get('/users', async (c) => {
  const db = c.env.DB;
  const where: string[] = [];
  const b: unknown[] = [];
  const q = c.req.query('query')?.trim().toLowerCase();
  if (q) {
    where.push(`u.email LIKE ? ESCAPE '\\'`);
    b.push(like(q));
  }
  const st = c.req.query('status');
  if (st) {
    if (!['active', 'suspended', 'deleted'].includes(st))
      throw new HttpError(400, 'invalid_request');
    where.push('u.status = ?');
    b.push(st);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const page = pageOf(c);
  const { results } = await db
    .prepare(
      `SELECT u.id, u.email, u.platform_role AS role, u.status, u.created_at AS createdAt, u.last_login_at AS lastLoginAt,
              p.display_name AS displayName,
              (SELECT COUNT(*) FROM workspace_members m WHERE m.user_id = u.id) AS workspaces,
              (SELECT COUNT(*) FROM agent_executions e WHERE e.user_id = u.id) AS executions
       FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id ${w}
       ORDER BY u.created_at DESC, u.id LIMIT ? OFFSET ?`,
    )
    .bind(...b, PAGE, (page - 1) * PAGE)
    .all<Row>();
  return c.json({
    users: results,
    page,
    pageSize: PAGE,
    total: await n(db, `SELECT COUNT(*) AS n FROM users u ${w}`, ...b),
  });
});

const reasonSchema = z.strictObject({ reason: z.string().trim().max(300).optional() });

async function setUserStatus(c: Context<AppEnv>, to: 'suspended' | 'active') {
  await writeLimit(c);
  const body = await parseJson(c, reasonSchema);
  const db = c.env.DB;
  const id = c.req.param('id') ?? '';
  if (id === authOf(c).user.id)
    throw new HttpError(409, 'self_action', 'You cannot change your own account');
  const u = await db
    .prepare('SELECT id, platform_role, status FROM users WHERE id = ?')
    .bind(id)
    .first<{ id: string; platform_role: string; status: string }>();
  if (!u || u.status === 'deleted') throw new HttpError(404, 'not_found');
  if (u.platform_role === 'admin')
    throw new HttpError(409, 'admin_protected', 'Admins cannot be suspended here');
  const from = to === 'suspended' ? 'active' : 'suspended';
  const stmts = [
    db
      .prepare('UPDATE users SET status = ?1, updated_at = ?2 WHERE id = ?3 AND status = ?4')
      .bind(to, Date.now(), id, from),
  ];
  // Suspender encerra as sessões na hora (o middleware também recusa sessões de suspensos).
  if (to === 'suspended') {
    stmts.push(
      db
        .prepare('UPDATE sessions SET revoked_at = ?1 WHERE user_id = ?2 AND revoked_at IS NULL')
        .bind(Date.now(), id),
    );
  }
  const res = await db.batch(stmts);
  if (res[0]?.meta.changes !== 1) throw new HttpError(409, 'invalid_state');
  await act(c, to === 'suspended' ? 'admin.user_suspend' : 'admin.user_reactivate', 'user', id, {
    reason: body.reason ?? null,
  });
  return c.json({ id, status: to });
}
adminRoutes.post('/users/:id/suspend', (c) => setUserStatus(c, 'suspended'));
adminRoutes.post('/users/:id/reactivate', (c) => setUserStatus(c, 'active'));

adminRoutes.get('/organizations', async (c) => {
  const db = c.env.DB;
  const page = pageOf(c);
  const { results } = await db
    .prepare(
      `SELECT o.id, o.name, o.kind, o.created_at AS createdAt,
              (SELECT COUNT(*) FROM workspaces w WHERE w.organization_id = o.id) AS workspaces,
              (SELECT COUNT(*) FROM organization_members m WHERE m.organization_id = o.id) AS members
       FROM organizations o WHERE o.kind = 'company' ORDER BY o.created_at DESC, o.id LIMIT ? OFFSET ?`,
    )
    .bind(PAGE, (page - 1) * PAGE)
    .all<Row>();
  return c.json({
    organizations: results,
    page,
    pageSize: PAGE,
    total: await n(db, `SELECT COUNT(*) AS n FROM organizations WHERE kind = 'company'`),
  });
});

// -------------------------------------------------------------------- agentes

adminRoutes.get('/agents', async (c) => {
  const db = c.env.DB;
  const where: string[] = [];
  const b: unknown[] = [];
  for (const [param, col, allowed] of [
    ['status', 'a.status', ['draft', 'published', 'suspended', 'archived']],
    ['visibility', 'a.visibility', ['private', 'workspace', 'public']],
  ] as const) {
    const v = c.req.query(param);
    if (v) {
      if (!(allowed as readonly string[]).includes(v)) throw new HttpError(400, 'invalid_request');
      where.push(`${col} = ?`);
      b.push(v);
    }
  }
  const q = c.req.query('query')?.trim();
  if (q) {
    where.push(`(a.name LIKE ? ESCAPE '\\' OR a.slug LIKE ? ESCAPE '\\')`);
    b.push(like(q), like(q));
  }
  if (c.req.query('reported') === '1') {
    where.push(
      `EXISTS (SELECT 1 FROM agent_reports r WHERE r.agent_id = a.id AND r.status = 'open')`,
    );
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const page = pageOf(c);
  const { results } = await db
    .prepare(
      `SELECT a.id, a.slug, a.name, a.status, a.visibility, a.created_at AS createdAt, u.email AS creatorEmail,
              (SELECT COUNT(*) FROM agent_installations i WHERE i.agent_id = a.id AND i.status = 'active') AS installs,
              (SELECT COUNT(*) FROM agent_executions e WHERE e.agent_id = a.id) AS executions,
              (SELECT COUNT(*) FROM agent_reports r WHERE r.agent_id = a.id AND r.status = 'open') AS openReports
       FROM agents a LEFT JOIN users u ON u.id = a.creator_user_id ${w}
       ORDER BY a.created_at DESC, a.id LIMIT ? OFFSET ?`,
    )
    .bind(...b, PAGE, (page - 1) * PAGE)
    .all<Row>();
  return c.json({
    agents: results,
    page,
    pageSize: PAGE,
    total: await n(db, `SELECT COUNT(*) AS n FROM agents a ${w}`, ...b),
  });
});

async function setAgentStatus(c: Context<AppEnv>, to: 'suspended' | 'published') {
  await writeLimit(c);
  const body = await parseJson(c, reasonSchema);
  const db = c.env.DB;
  const id = c.req.param('id') ?? '';
  const from = to === 'suspended' ? 'published' : 'suspended';
  const res = await db
    .prepare('UPDATE agents SET status = ?1, updated_at = ?2 WHERE id = ?3 AND status = ?4')
    .bind(to, Date.now(), id, from)
    .run();
  if (res.meta.changes !== 1) {
    const exists = await n(db, 'SELECT COUNT(*) AS n FROM agents WHERE id = ?', id);
    throw new HttpError(exists ? 409 : 404, exists ? 'invalid_state' : 'not_found');
  }
  await act(c, to === 'suspended' ? 'admin.agent_suspend' : 'admin.agent_restore', 'agent', id, {
    reason: body.reason ?? null,
  });
  return c.json({ id, status: to });
}
adminRoutes.post('/agents/:id/suspend', (c) => setAgentStatus(c, 'suspended'));
adminRoutes.post('/agents/:id/restore', (c) => setAgentStatus(c, 'published'));

// ------------------------------------------------------------------ denúncias

adminRoutes.get('/reports', async (c) => {
  const db = c.env.DB;
  const st = c.req.query('status') ?? 'open';
  if (!['open', 'dismissed', 'actioned'].includes(st)) throw new HttpError(400, 'invalid_request');
  const page = pageOf(c);
  const { results } = await db
    .prepare(
      `SELECT r.id, r.reason, r.details, r.status, r.resolution, r.created_at AS createdAt,
              a.id AS agentId, a.slug AS agentSlug, a.name AS agentName, a.status AS agentStatus,
              u.email AS reporterEmail
       FROM agent_reports r JOIN agents a ON a.id = r.agent_id LEFT JOIN users u ON u.id = r.reporter_user_id
       WHERE r.status = ? ORDER BY r.created_at DESC, r.id LIMIT ? OFFSET ?`,
    )
    .bind(st, PAGE, (page - 1) * PAGE)
    .all<Row>();
  return c.json({
    reports: results,
    page,
    pageSize: PAGE,
    total: await n(db, 'SELECT COUNT(*) AS n FROM agent_reports WHERE status = ?', st),
  });
});

const resolveSchema = z.strictObject({
  action: z.enum(['dismiss', 'suspend_agent']),
  note: z.string().trim().max(300).optional(),
});
adminRoutes.post('/reports/:id/resolve', async (c) => {
  await writeLimit(c);
  const body = await parseJson(c, resolveSchema);
  const db = c.env.DB;
  const id = c.req.param('id');
  const rep = await db
    .prepare('SELECT agent_id FROM agent_reports WHERE id = ?')
    .bind(id)
    .first<{ agent_id: string }>();
  if (!rep) throw new HttpError(404, 'not_found');
  const now = Date.now();
  const me = authOf(c).user.id;
  const status = body.action === 'dismiss' ? 'dismissed' : 'actioned';
  const stmts = [
    db
      .prepare(
        `UPDATE agent_reports SET status = ?1, resolution = ?2, resolved_by = ?3, resolved_at = ?4
         WHERE ${body.action === 'suspend_agent' ? 'agent_id = ?5' : 'id = ?5'} AND status = 'open'`,
      )
      .bind(
        status,
        body.note ?? null,
        me,
        now,
        body.action === 'suspend_agent' ? rep.agent_id : id,
      ),
  ];
  if (body.action === 'suspend_agent') {
    stmts.push(
      db
        .prepare(
          `UPDATE agents SET status = 'suspended', updated_at = ?1 WHERE id = ?2 AND status = 'published'`,
        )
        .bind(now, rep.agent_id),
    );
  }
  const res = await db.batch(stmts);
  if ((res[0]?.meta.changes ?? 0) < 1)
    throw new HttpError(409, 'invalid_state', 'Report already resolved');
  await act(c, 'admin.report_resolve', 'agent_report', id ?? '', {
    action: body.action,
    agentId: rep.agent_id,
  });
  return c.json({ id, status });
});

// ------------------------------------------------------------------ avaliações

adminRoutes.get('/reviews', async (c) => {
  const db = c.env.DB;
  const st = c.req.query('status') ?? 'visible';
  if (!['visible', 'hidden'].includes(st)) throw new HttpError(400, 'invalid_request');
  const page = pageOf(c);
  const { results } = await db
    .prepare(
      `SELECT r.id, r.rating, r.body, r.verified, r.status, r.created_at AS createdAt,
              a.slug AS agentSlug, a.name AS agentName, u.email AS authorEmail
       FROM agent_reviews r JOIN agents a ON a.id = r.agent_id LEFT JOIN users u ON u.id = r.user_id
       WHERE r.status = ? ORDER BY r.created_at DESC, r.id LIMIT ? OFFSET ?`,
    )
    .bind(st, PAGE, (page - 1) * PAGE)
    .all<Row>();
  return c.json({
    reviews: results,
    page,
    pageSize: PAGE,
    total: await n(db, 'SELECT COUNT(*) AS n FROM agent_reviews WHERE status = ?', st),
  });
});
async function setReview(c: Context<AppEnv>, to: 'hidden' | 'visible') {
  await writeLimit(c);
  await parseJson(c, reasonSchema);
  const id = c.req.param('id') ?? '';
  const res = await c.env.DB.prepare(
    'UPDATE agent_reviews SET status = ?1, updated_at = ?2 WHERE id = ?3 AND status = ?4',
  )
    .bind(to, Date.now(), id, to === 'hidden' ? 'visible' : 'hidden')
    .run();
  if (res.meta.changes !== 1) {
    const exists = await n(c.env.DB, 'SELECT COUNT(*) AS n FROM agent_reviews WHERE id = ?', id);
    throw new HttpError(exists ? 409 : 404, exists ? 'invalid_state' : 'not_found');
  }
  await act(c, to === 'hidden' ? 'admin.review_hide' : 'admin.review_show', 'agent_review', id);
  return c.json({ id, status: to });
}
adminRoutes.post('/reviews/:id/hide', (c) => setReview(c, 'hidden'));
adminRoutes.post('/reviews/:id/show', (c) => setReview(c, 'visible'));

// ------------------------------------------------------------------ categorias

adminRoutes.get('/categories', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT c.id, c.slug, c.name_en AS nameEn, c.name_pt AS namePt, c.sort_order AS sortOrder,
              (SELECT COUNT(*) FROM agent_categories ac WHERE ac.category_id = c.id) AS agents
       FROM categories c ORDER BY c.sort_order, c.slug`,
  ).all<Row>();
  return c.json({ categories: results });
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
  try {
    await c.env.DB.prepare(
      `INSERT INTO categories (id, slug, name_en, name_pt, sort_order, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
    )
      .bind(id, b.slug, b.nameEn, b.namePt, b.sortOrder, Date.now())
      .run();
  } catch {
    throw new HttpError(409, 'slug_taken', 'Slug already in use');
  }
  await act(c, 'admin.category_create', 'category', id, { slug: b.slug });
  return c.json({ id }, 201);
});
adminRoutes.put('/categories/:id', async (c) => {
  await writeLimit(c);
  const b = await parseJson(c, categorySchema.omit({ slug: true }));
  const id = c.req.param('id') ?? '';
  const res = await c.env.DB.prepare(
    'UPDATE categories SET name_en = ?1, name_pt = ?2, sort_order = ?3, updated_at = ?4 WHERE id = ?5',
  )
    .bind(b.nameEn, b.namePt, b.sortOrder, Date.now(), id)
    .run();
  if (res.meta.changes !== 1) throw new HttpError(404, 'not_found');
  await act(c, 'admin.category_update', 'category', id);
  return c.json({ id });
});

// ----------------------------------------------------------------------- flags

/** Flags cujo valor o painel não pode mudar: cobrança não existe (R7). */
const LOCKED_OFF = ['monetization_enabled'];

adminRoutes.get('/flags', async (c) => {
  const { results } = await c.env.DB.prepare(
    'SELECT key, enabled, description, updated_at AS updatedAt FROM feature_flags ORDER BY key',
  ).all<{ key: string; enabled: number; description: string | null; updatedAt: number }>();
  return c.json({
    flags: results.map((f) => ({
      ...f,
      enabled: f.enabled === 1,
      locked: LOCKED_OFF.includes(f.key),
    })),
  });
});
adminRoutes.put('/flags/:key', async (c) => {
  await writeLimit(c);
  const { enabled } = await parseJson(c, z.strictObject({ enabled: z.boolean() }));
  const key = c.req.param('key') ?? '';
  if (LOCKED_OFF.includes(key))
    throw new HttpError(422, 'flag_locked', 'This flag cannot be changed');
  const res = await c.env.DB.prepare(
    'UPDATE feature_flags SET enabled = ?1, updated_by = ?2, updated_at = ?3 WHERE key = ?4',
  )
    .bind(enabled ? 1 : 0, authOf(c).user.id, Date.now(), key)
    .run();
  if (res.meta.changes !== 1) throw new HttpError(404, 'not_found');
  await act(c, 'admin.flag_set', 'feature_flag', key, { enabled });
  return c.json({ key, enabled });
});

// ------------------------------------------------------------------- logs / cotas

adminRoutes.get('/logs', async (c) => {
  const db = c.env.DB;
  const where: string[] = [];
  const b: unknown[] = [];
  const action = c.req.query('action');
  const prefix = c.req.query('prefix');
  if (action) {
    where.push('l.action = ?');
    b.push(action);
  } else if (prefix) {
    where.push(`l.action LIKE ? ESCAPE '\\'`);
    b.push(`${like(prefix).slice(1, -1)}%`);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const page = pageOf(c);
  const { results } = await db
    .prepare(
      `SELECT l.id, l.action, l.target_type AS targetType, l.target_id AS targetId, l.metadata_json AS metadata,
              l.created_at AS createdAt, u.email AS actorEmail
       FROM audit_logs l LEFT JOIN users u ON u.id = l.actor_user_id ${w}
       ORDER BY l.created_at DESC, l.id LIMIT 50 OFFSET ?`,
    )
    .bind(...b, (page - 1) * 50)
    .all<Row>();
  return c.json({
    logs: results,
    page,
    pageSize: 50,
    total: await n(db, `SELECT COUNT(*) AS n FROM audit_logs l ${w}`, ...b),
  });
});

adminRoutes.get('/quotas', async (c) => {
  const db = c.env.DB;
  const dayMs = 86_400_000;
  const windowStart = Math.floor(Date.now() / dayMs) * dayMs;
  const counter = async (key: string) =>
    (
      await db
        .prepare('SELECT count FROM rate_limit_counters WHERE key = ? AND window_start = ?')
        .bind(key, windowStart)
        .first<{ count: number }>()
    )?.count ?? 0;
  return c.json({
    day: utcDay(Date.now()),
    limits: {
      executionsGlobalPerDay: PLATFORM_LIMITS.executionsGlobalPerDay,
      executionsPerWorkspacePerDay: PLATFORM_LIMITS.executionsPerWorkspacePerDay,
      executionsPerUserPerDay: PLATFORM_LIMITS.executionsPerUserPerDay,
      signupsGlobalPerDay: Number(c.env.GLOBAL_SIGNUPS_PER_DAY),
      loginsGlobalPerDay: Number(c.env.GLOBAL_LOGINS_PER_DAY),
    },
    usedToday: {
      executions: await counter('exec:global'),
      signups: await counter('global:signup'),
      logins: await counter('global:login'),
    },
    memberQuotasConfigured: await n(
      db,
      `SELECT COUNT(*) AS n FROM usage_quotas WHERE scope = 'member'`,
    ),
  });
});
