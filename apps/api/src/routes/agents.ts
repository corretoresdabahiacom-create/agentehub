import {
  reportSchema,
  catalogQuerySchema,
  installSchema,
  REVIEW_QUALIFYING_DAYS,
  reviewSchema,
  type AgentDetail,
  type CatalogResponse,
  type CategoryWithCount,
  agentLimitsSchema,
  DEFAULT_LIMITS,
  getTool,
  requiresApproval,
  type ReviewIneligibleReason,
  type ReviewsResponse,
} from '@agenthub/shared';
import { Hono, type Context } from 'hono';
import {
  C,
  favoriteId,
  installationId,
  wsMemberId,
  type AgentDoc,
  type CatalogEntry,
  type ExecutionDoc,
  type FavoriteDoc,
  type InstallationDoc,
  type ReportDoc,
  type ReviewDoc,
  type UserDoc,
  type VersionDoc,
} from '../db/model';
import { AlreadyExistsError, type Reader, type Store } from '../db/store';
import type { AppEnv } from '../env';
import { auditInto, audit } from '../lib/audit';
import {
  allCategories,
  isVisible,
  putAgents,
  ratingAvgOf,
  readCatalog,
  toSummaries,
} from '../lib/catalog';
import { sha256Hex } from '../lib/crypto';
import { HttpError, parseJson } from '../lib/http';
import { rateLimit } from '../lib/rate-limit';
import { idOr404, isSafeId } from '../lib/route-utils';
import { requireAuth } from '../middleware/authz';

/**
 * Marketplace (Fase 2). Somente agentes PÚBLICOS e PUBLICADOS (com versão vigente) aparecem aqui;
 * os demais respondem 404 neste módulo. O catálogo vem do índice `catalog/public` (1 leitura).
 */
export const agentsRoutes = new Hono<AppEnv>();
export const categoriesRoutes = new Hono<AppEnv>();

const DAY_MS = 24 * 3600 * 1000;

// Escritas do marketplace por usuário: limite generoso para uso humano, barreira contra script.
const WRITES_PER_USER = { limit: 60, windowSec: 600 };

function auth(c: Context<AppEnv>) {
  const a = c.var.auth;
  if (!a) throw new HttpError(401, 'unauthenticated', 'Authentication required');
  return a;
}

async function limitWrites(c: Context<AppEnv>, userId: string) {
  const r = await rateLimit(
    c.var.db,
    `mkt:write:${userId}`,
    WRITES_PER_USER.limit,
    WRITES_PER_USER.windowSec,
  );
  if (!r.allowed) {
    throw new HttpError(429, 'rate_limited', 'Too many requests', undefined, {
      'Retry-After': String(r.retryAfterSec),
    });
  }
}

/** Ids opacos e determinísticos: 1 avaliação/denúncia por usuário e agente, sem expor o usuário. */
export const reviewDocId = async (agentId: string, userId: string) =>
  `rv_${(await sha256Hex(`review:${agentId}:${userId}`)).slice(0, 40)}`;
export const reportDocId = async (agentId: string, userId: string) =>
  `rp_${(await sha256Hex(`report:${agentId}:${userId}`)).slice(0, 40)}`;

export async function agentBySlug(db: Reader, slug: string): Promise<AgentDoc | null> {
  if (!isSafeId(slug)) return null;
  const [a] = await db.query<AgentDoc>(C.agents, { where: [['slug', '==', slug]], limit: 1 });
  return a ?? null;
}

async function findVisible(db: Reader, slug: string): Promise<AgentDoc> {
  const a = await agentBySlug(db, slug);
  if (!a || !isVisible(a)) throw new HttpError(404, 'not_found');
  return a;
}

/** Elegibilidade para avaliar: instalação do usuário + execução concluída nos últimos 90 dias. */
export async function reviewEligibility(
  db: Reader,
  userId: string,
  agentId: string,
  nowMs = Date.now(),
): Promise<
  { eligible: true; installationId: string } | { eligible: false; reason: ReviewIneligibleReason }
> {
  const since = nowMs - REVIEW_QUALIFYING_DAYS * DAY_MS;
  const recent = await db.query<ExecutionDoc>(C.executions, {
    where: [
      ['userId', '==', userId],
      ['agentId', '==', agentId],
      ['status', '==', 'completed'],
      ['finishedAt', '>=', since],
    ],
    orderBy: [['finishedAt', 'desc']],
    limit: 20,
  });
  // Só conta execução ligada a uma instalação DO PRÓPRIO usuário para este agente.
  const ok = recent.find(
    (e) =>
      e.installationId !== null &&
      e.installationId.startsWith(`${agentId}_`) &&
      e.installationId.endsWith(`_${userId}`),
  );
  if (ok?.installationId) return { eligible: true, installationId: ok.installationId };
  const anyInstall = await db.query<InstallationDoc>(C.installations, {
    where: [
      ['agentId', '==', agentId],
      ['userId', '==', userId],
    ],
    limit: 1,
  });
  return {
    eligible: false,
    reason: anyInstall.length ? 'no_recent_completed_execution' : 'not_installed',
  };
}

// ------------------------------------------------------------------ categorias

categoriesRoutes.get('/', async (c) => {
  const db = c.var.db;
  const [cats, entries] = await Promise.all([allCategories(db), readCatalog(db)]);
  const counts = new Map<string, number>();
  for (const e of entries)
    for (const id of e.categoryIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  const categories: CategoryWithCount[] = cats.map((r) => ({
    slug: r.slug,
    nameEn: r.nameEn,
    namePt: r.namePt,
    nameEs: r.nameEs,
    agentCount: counts.get(r.id) ?? 0,
  }));
  return c.json({ categories });
});

// ------------------------------------------------------------------- catálogo

const byId = (a: CatalogEntry, b: CatalogEntry) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const SORTS: Record<string, (a: CatalogEntry, b: CatalogEntry) => number> = {
  newest: (a, b) => b.createdAt - a.createdAt || byId(a, b),
  name: (a, b) => {
    const x = a.name.toLowerCase();
    const y = b.name.toLowerCase();
    return x < y ? -1 : x > y ? 1 : byId(a, b);
  },
  rating: (a, b) => {
    const ra = ratingAvgOf(a.ratingSum, a.ratingCount);
    const rb = ratingAvgOf(b.ratingSum, b.ratingCount);
    if (ra === null || rb === null) {
      if (ra !== rb) return ra === null ? 1 : -1;
    } else if (ra !== rb) return rb - ra;
    return b.ratingCount - a.ratingCount || byId(a, b);
  },
  popular: (a, b) => b.installCount - a.installCount || b.createdAt - a.createdAt || byId(a, b),
};

agentsRoutes.get('/', async (c) => {
  const parsed = catalogQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code }));
    throw new HttpError(400, 'validation_error', 'Invalid query', issues);
  }
  const q = parsed.data;
  const db = c.var.db;
  const userId = c.var.auth?.user.id ?? null;
  if (q.scope !== 'all' && !userId) {
    throw new HttpError(401, 'unauthenticated', 'Authentication required');
  }

  let entries = await readCatalog(db);
  if (q.q) {
    const needle = q.q.toLowerCase();
    entries = entries.filter(
      (e) => e.name.toLowerCase().includes(needle) || e.description.toLowerCase().includes(needle),
    );
  }
  if (q.category) {
    const cat = (await allCategories(db)).find((x) => x.slug === q.category);
    entries = cat ? entries.filter((e) => e.categoryIds.includes(cat.id)) : [];
  }
  if (q.scope === 'favorites') {
    const favs = await db.query<FavoriteDoc>(C.favorites, { where: [['userId', '==', userId]] });
    const set = new Set(favs.map((f) => f.agentId));
    entries = entries.filter((e) => set.has(e.id));
  } else if (q.scope === 'installed') {
    const inst = await db.query<InstallationDoc>(C.installations, {
      where: [
        ['userId', '==', userId],
        ['status', '==', 'active'],
      ],
    });
    const set = new Set(inst.map((i) => i.agentId));
    entries = entries.filter((e) => set.has(e.id));
  }
  entries.sort(SORTS[q.sort] ?? SORTS['newest']);
  const start = (q.page - 1) * q.pageSize;
  const body: CatalogResponse = {
    agents: await toSummaries(db, entries.slice(start, start + q.pageSize), userId),
    total: entries.length,
    page: q.page,
    pageSize: q.pageSize,
  };
  return c.json(body);
});

agentsRoutes.get('/:slug', async (c) => {
  const db = c.var.db;
  const userId = c.var.auth?.user.id ?? null;
  const agent = await findVisible(db, c.req.param('slug'));
  const [[summary], version, owner] = await Promise.all([
    toSummaries(db, [agent], userId),
    db.get<VersionDoc>(C.versions, agent.currentVersionId!),
    db.get<UserDoc>(C.users, agent.creatorUserId),
  ]);
  if (!summary || !version) throw new HttpError(404, 'not_found');

  const toolKeys = [...version.tools.map((t) => t.key)].sort();
  const parsedLimits = agentLimitsSchema.safeParse(version.limits);
  const limits = parsedLimits.success ? parsedLimits.data : DEFAULT_LIMITS;
  const detail: AgentDetail = {
    ...summary,
    creator:
      owner?.profilePublic && owner.handle
        ? { handle: owner.handle, displayName: owner.displayName ?? owner.handle }
        : null,
    allowTemplate: agent.allowTemplate,
    limits,
    requiresApproval: requiresApproval(toolKeys, limits),
    requiresAi: toolKeys.some((k) => getTool(k)?.requiresAi),
    objective: version.objective,
    outputFormat: version.outputFormat,
    tools: toolKeys,
    version: version.version,
  };
  if (userId) {
    const [elig, mine] = await Promise.all([
      reviewEligibility(db, userId, agent.id),
      db.get<ReviewDoc>(C.reviews, await reviewDocId(agent.id, userId)),
    ]);
    detail.viewer = {
      canReview: elig.eligible,
      reviewIneligibleReason: elig.eligible ? null : elig.reason,
      myReview: mine ? { rating: mine.rating, body: mine.body, verified: mine.verified } : null,
    };
  }
  return c.json(detail);
});

agentsRoutes.get('/:slug/reviews', async (c) => {
  const db = c.var.db;
  const userId = c.var.auth?.user.id ?? null;
  const agent = await findVisible(db, c.req.param('slug'));
  const page = Math.min(1000, Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1));
  const pageSize = 10;
  const rows = await db.query<ReviewDoc>(C.reviews, {
    where: [
      ['agentId', '==', agent.id],
      ['status', '==', 'visible'],
    ],
    orderBy: [['createdAt', 'desc']],
    limit: pageSize,
    offset: (page - 1) * pageSize,
  });
  const body: ReviewsResponse = {
    reviews: rows.map((r) => ({
      id: r.id,
      rating: r.rating,
      body: r.body,
      verified: r.verified,
      createdAt: r.createdAt,
      mine: userId !== null && r.userId === userId,
    })),
    ratingAvg: ratingAvgOf(agent.ratingSum, agent.ratingCount),
    ratingCount: agent.ratingCount,
    page,
    pageSize,
  };
  return c.json(body);
});

// ------------------------------------------------------- ações autenticadas

/** Relê o agente dentro da transação; se deixou de ser visível no meio do caminho, 404. */
async function visibleInTx(t: Reader, id: string): Promise<AgentDoc> {
  const a = await t.get<AgentDoc>(C.agents, id);
  if (!a || !isVisible(a)) throw new HttpError(404, 'not_found');
  return a;
}

agentsRoutes.post('/:slug/install', requireAuth, async (c) => {
  const a = auth(c);
  const { workspaceId } = await parseJson(c, installSchema);
  const db = c.var.db;
  const agent = await findVisible(db, c.req.param('slug'));
  // Só instala em workspace do qual o usuário é membro (404 caso contrário, sem revelar nada).
  if (!isSafeId(workspaceId) || !(await db.get(C.wsMembers, wsMemberId(workspaceId, a.user.id)))) {
    throw new HttpError(404, 'not_found');
  }
  await limitWrites(c, a.user.id);

  const id = installationId(agent.id, workspaceId, a.user.id);
  await db.tx(async (t) => {
    const before = await visibleInTx(t, agent.id);
    const cur = await t.get<InstallationDoc>(C.installations, id);
    const now = Date.now();
    const doc: InstallationDoc = {
      id,
      agentId: agent.id,
      workspaceId,
      userId: a.user.id,
      installedVersionId: before.currentVersionId,
      status: 'active',
      createdAt: cur?.createdAt ?? now,
      updatedAt: now,
    };
    t.set(C.installations, id, doc);
    if (cur?.status !== 'active') {
      await putAgents(t, [{ before, after: { ...before, installCount: before.installCount + 1 } }]);
    }
    auditInto(t, {
      action: 'agent.install',
      actorUserId: a.user.id,
      workspaceId,
      targetType: 'agent',
      targetId: agent.id,
    });
  });
  return c.json({ installed: true, workspaceId });
});

agentsRoutes.delete('/:slug/install/:workspaceId', requireAuth, async (c) => {
  const a = auth(c);
  const db = c.var.db;
  const agent = await findVisible(db, c.req.param('slug'));
  const workspaceId = idOr404(c.req.param('workspaceId'));
  await limitWrites(c, a.user.id);
  // Escopo pelo usuário da sessão: o id da instalação inclui o usuário; ninguém mexe na alheia.
  const id = installationId(agent.id, workspaceId, a.user.id);
  await db.tx(async (t) => {
    const before = await visibleInTx(t, agent.id);
    const cur = await t.get<InstallationDoc>(C.installations, id);
    if (cur?.status !== 'active') throw new HttpError(404, 'not_found');
    t.update(C.installations, id, { status: 'uninstalled', updatedAt: Date.now() });
    await putAgents(t, [
      { before, after: { ...before, installCount: Math.max(0, before.installCount - 1) } },
    ]);
    auditInto(t, {
      action: 'agent.uninstall',
      actorUserId: a.user.id,
      workspaceId,
      targetType: 'agent',
      targetId: agent.id,
    });
  });
  return c.json({ installed: false });
});

agentsRoutes.put('/:slug/favorite', requireAuth, async (c) => {
  const a = auth(c);
  const agent = await findVisible(c.var.db, c.req.param('slug'));
  await limitWrites(c, a.user.id);
  const id = favoriteId(a.user.id, agent.id);
  const doc: FavoriteDoc = { id, userId: a.user.id, agentId: agent.id, createdAt: Date.now() };
  try {
    await c.var.db.commit([{ kind: 'create', col: C.favorites, id, data: doc }]);
  } catch (err) {
    if (!(err instanceof AlreadyExistsError)) throw err; // já favoritado: idempotente
  }
  return c.json({ favorited: true });
});

agentsRoutes.delete('/:slug/favorite', requireAuth, async (c) => {
  const a = auth(c);
  const agent = await findVisible(c.var.db, c.req.param('slug'));
  await limitWrites(c, a.user.id);
  await c.var.db.commit([
    { kind: 'delete', col: C.favorites, id: favoriteId(a.user.id, agent.id) },
  ]);
  return c.json({ favorited: false });
});

/** Denúncia de agente público (uma por usuário e agente; vai para a fila de moderação do admin). */
agentsRoutes.post('/:slug/report', requireAuth, async (c) => {
  const a = c.var.auth!;
  const body = await parseJson(c, reportSchema);
  const db = c.var.db;
  const rl = await rateLimit(db, `report:${a.user.id}`, 10, 3600);
  if (!rl.allowed) {
    throw new HttpError(429, 'rate_limited', 'Too many reports', undefined, {
      'Retry-After': String(rl.retryAfterSec),
    });
  }
  const agent = await findVisible(db, c.req.param('slug'));
  const id = await reportDocId(agent.id, a.user.id);
  const doc: ReportDoc = {
    id,
    agentId: agent.id,
    reporterUserId: a.user.id,
    reason: body.reason,
    details: body.details ?? null,
    status: 'open',
    resolution: null,
    resolvedBy: null,
    resolvedAt: null,
    createdAt: Date.now(),
  };
  try {
    await db.commit([{ kind: 'create', col: C.reports, id, data: doc }]);
  } catch (err) {
    if (err instanceof AlreadyExistsError) {
      throw new HttpError(409, 'already_reported', 'You already reported this agent');
    }
    throw err;
  }
  await audit(db, {
    action: 'agent.report',
    actorUserId: a.user.id,
    targetType: 'agent',
    targetId: agent.id,
    metadata: { reason: body.reason },
  });
  return c.json({ id }, 201);
});

/** Ajusta os agregados de nota do agente quando uma avaliação visível muda. */
export async function applyRatingChange(
  t: Parameters<typeof putAgents>[0],
  agentId: string,
  delta: { sum: number; count: number },
) {
  const before = await t.get<AgentDoc>(C.agents, agentId);
  if (!before) return;
  await putAgents(t, [
    {
      before,
      after: {
        ...before,
        ratingSum: before.ratingSum + delta.sum,
        ratingCount: Math.max(0, before.ratingCount + delta.count),
      },
    },
  ]);
}

agentsRoutes.put('/:slug/review', requireAuth, async (c) => {
  const a = auth(c);
  const input = await parseJson(c, reviewSchema);
  const db: Store = c.var.db;
  const agent = await findVisible(db, c.req.param('slug'));
  const elig = await reviewEligibility(db, a.user.id, agent.id);
  if (!elig.eligible) {
    throw new HttpError(403, 'review_not_qualified', 'Only verified users can review this agent', {
      reason: elig.reason,
    });
  }
  await limitWrites(c, a.user.id);
  const id = await reviewDocId(agent.id, a.user.id);
  await db.tx(async (t) => {
    const cur = await t.get<ReviewDoc>(C.reviews, id);
    const now = Date.now();
    // O status (visível/oculto, definido por moderação) NÃO muda ao editar a própria avaliação.
    if (cur) {
      t.update(C.reviews, id, {
        rating: input.rating,
        body: input.body ?? null,
        installationId: elig.installationId,
        verified: true,
        updatedAt: now,
      });
      if (cur.status === 'visible' && cur.rating !== input.rating) {
        await applyRatingChange(t, agent.id, { sum: input.rating - cur.rating, count: 0 });
      }
    } else {
      const doc: ReviewDoc = {
        id,
        agentId: agent.id,
        userId: a.user.id,
        installationId: elig.installationId,
        rating: input.rating,
        body: input.body ?? null,
        verified: true,
        status: 'visible',
        createdAt: now,
        updatedAt: now,
      };
      t.create(C.reviews, id, doc);
      await applyRatingChange(t, agent.id, { sum: input.rating, count: 1 });
    }
    auditInto(t, {
      action: 'agent.review',
      actorUserId: a.user.id,
      targetType: 'agent',
      targetId: agent.id,
      metadata: { rating: input.rating },
    });
  });
  return c.json({ rating: input.rating, body: input.body ?? null, verified: true });
});

agentsRoutes.delete('/:slug/review', requireAuth, async (c) => {
  const a = auth(c);
  const db = c.var.db;
  const agent = await findVisible(db, c.req.param('slug'));
  await limitWrites(c, a.user.id);
  const id = await reviewDocId(agent.id, a.user.id);
  await db.tx(async (t) => {
    const cur = await t.get<ReviewDoc>(C.reviews, id);
    if (!cur) throw new HttpError(404, 'not_found');
    t.delete(C.reviews, id);
    if (cur.status === 'visible') {
      await applyRatingChange(t, agent.id, { sum: -cur.rating, count: -1 });
    }
    auditInto(t, {
      action: 'agent.review_delete',
      actorUserId: a.user.id,
      targetType: 'agent',
      targetId: agent.id,
    });
  });
  return c.json({ deleted: true });
});
