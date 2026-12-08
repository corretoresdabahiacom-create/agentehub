import {
  approveSchema,
  createExecutionSchema,
  DEFAULT_LIMITS,
  executionInputSchema,
  executionListQuerySchema,
  getTool,
  inputsFor,
  PLATFORM_LIMITS,
  rejectSchema,
  transition,
  TOOL_META,
  InvalidTransitionError,
  type ApprovalView,
  type ExecutionDetail,
  type ExecutionEvent,
  type ExecutionInput,
  type ExecutionListResponse,
  type ExecutionStatusName,
  type PendingApprovalItem,
  type ToolsResponse,
} from '@agenthub/shared';
import { Hono, type Context } from 'hono';
import { aiStatus, getAiProvider } from '../ai/provider';
import {
  C,
  installationId as installationDocId,
  wsMemberId,
  type AgentDoc,
  type ApprovalDoc,
  type ExecutionDoc,
  type InstallationDoc,
  type WsMemberDoc,
} from '../db/model';
import { WriteBatch, type Data, type Reader, type Store, type Where } from '../db/store';
import type { AppEnv } from '../env';
import { auditInto, type AuditAction } from '../lib/audit';
import {
  approvalExpiry,
  artifactFor,
  computeRun,
  latestApproval,
  loadRunnableVersion,
  recordUsage,
  type RunnableVersion,
} from '../lib/executions';
import { requireFlag } from '../lib/flags';
import { convertReferral } from '../lib/growth';
import { HttpError, parseJson } from '../lib/http';
import { authOf, idOr404, isSafeId, limitOrThrow } from '../lib/route-utils';
import { requireAuth } from '../middleware/authz';
import { agentBySlug } from './agents';

export const toolsRoutes = new Hono<AppEnv>();
export const executionsRoutes = new Hono<AppEnv>();
export const approvalsRoutes = new Hono<AppEnv>();

toolsRoutes.get('/', (c) => {
  const body: ToolsResponse = {
    tools: TOOL_META,
    limits: PLATFORM_LIMITS,
    defaults: DEFAULT_LIMITS,
    ai: { status: aiStatus(c.env) },
  };
  return c.json(body);
});

const STALE_MS = 120_000;
const PAGE_SIZE = 20;

// ------------------------------------------------------------------ utilidades

interface Viewing {
  e: ExecutionDoc;
  /** Papel de quem vê no workspace da execução (null se não for membro). */
  viewerRole: string | null;
}

/** Execução visível a quem pediu ou, em workspace de empresa, a owner/admin. Senão 404. */
async function loadExec(db: Reader, id: string, viewerId: string): Promise<Viewing> {
  if (!isSafeId(id)) throw new HttpError(404, 'not_found');
  const e = await db.get<ExecutionDoc>(C.executions, id);
  if (!e) throw new HttpError(404, 'not_found');
  const m =
    e.organizationKind === 'company' || e.userId !== viewerId
      ? await db.get<WsMemberDoc>(C.wsMembers, wsMemberId(e.workspaceId, viewerId))
      : null;
  const viewerRole = m?.role ?? null;
  const isAdmin =
    e.organizationKind === 'company' && (viewerRole === 'owner' || viewerRole === 'admin');
  if (e.userId !== viewerId && !isAdmin) throw new HttpError(404, 'not_found');
  return { e, viewerRole };
}

const canDecide = (v: Viewing, ap: ApprovalDoc, viewerId: string, now: number) =>
  ap.decision === 'pending' &&
  now < approvalExpiry(ap.createdAt) &&
  (ap.method === 'self_second_step'
    ? v.e.userId === viewerId
    : v.viewerRole === 'owner' || v.viewerRole === 'admin');

function mapTransition(status: ExecutionStatusName, event: ExecutionEvent): ExecutionStatusName {
  try {
    return transition(status, event);
  } catch (err) {
    if (err instanceof InvalidTransitionError)
      throw new HttpError(409, 'invalid_state', 'Invalid state');
    throw err;
  }
}

/** Execuções "penduradas" (queda no meio da execução) viram falha/cancelamento no acesso. */
async function recoverStale(db: Store, v: Viewing): Promise<Viewing> {
  const e = v.e;
  const now = Date.now();
  if ((e.status !== 'running' && e.status !== 'pending') || now - e.updatedAt < STALE_MS) return v;
  const next = mapTransition(e.status, e.status === 'running' ? 'FAIL' : 'CANCEL');
  const updated = await db.tx(async (t) => {
    const cur = await t.get<ExecutionDoc>(C.executions, e.id);
    if (!cur || cur.status !== e.status || cur.updatedAt !== e.updatedAt) return null;
    const doc: ExecutionDoc = {
      ...cur,
      status: next,
      error: 'interrupted',
      finishedAt: now,
      updatedAt: now,
    };
    t.set(C.executions, e.id, doc);
    return doc;
  });
  return updated ? { ...v, e: updated } : v;
}

/** Expiração aplicada no acesso (sem cron): aprovação pendente vencida cancela a execução. */
async function expireIfStale(db: Store, v: Viewing): Promise<Viewing | null> {
  const e = v.e;
  const ap = latestApproval(e);
  const now = Date.now();
  if (
    e.status !== 'awaiting_approval' ||
    !ap ||
    ap.decision !== 'pending' ||
    now < approvalExpiry(ap.createdAt)
  ) {
    return null;
  }
  mapTransition('awaiting_approval', 'CANCEL');
  const updated = await db.tx(async (t) => {
    const cur = await t.get<ExecutionDoc>(C.executions, e.id);
    const curAp = cur ? latestApproval(cur) : null;
    if (
      !cur ||
      cur.status !== 'awaiting_approval' ||
      curAp?.id !== ap.id ||
      curAp.decision !== 'pending'
    ) {
      return null;
    }
    const doc: ExecutionDoc = {
      ...cur,
      status: 'canceled',
      finishedAt: now,
      updatedAt: now,
      approvals: cur.approvals.map((x) =>
        x.id === ap.id ? { ...x, decision: 'rejected', reason: 'expired', decidedAt: now } : x,
      ),
    };
    t.set(C.executions, e.id, doc);
    auditInto(t, {
      action: 'execution.expire',
      workspaceId: e.workspaceId,
      targetType: 'execution',
      targetId: e.id,
    });
    return doc;
  });
  return { ...v, e: updated ?? (await db.get<ExecutionDoc>(C.executions, e.id)) ?? e };
}

async function buildDetail(db: Reader, v: Viewing, viewerId: string): Promise<ExecutionDetail> {
  const e = v.e;
  const now = Date.now();
  const version = await loadRunnableVersion(db, e.agentVersionId);
  const ap = latestApproval(e);
  const output =
    e.output && (e.status === 'completed' || e.status === 'awaiting_approval')
      ? { content: e.output.content, mimeType: e.output.mimeType }
      : null;
  const approval: ApprovalView | null = ap
    ? {
        id: ap.id,
        decision: ap.decision,
        method: ap.method,
        reason: ap.reason,
        createdAt: ap.createdAt,
        decidedAt: ap.decidedAt,
        expiresAt: approvalExpiry(ap.createdAt),
        canDecide: canDecide(v, ap, viewerId, now),
      }
    : null;
  return {
    id: e.id,
    agentSlug: e.agentSlug,
    agentName: e.agentName,
    workspaceId: e.workspaceId,
    status: e.status,
    createdAt: e.createdAt,
    finishedAt: e.finishedAt,
    input: e.input as ExecutionInput,
    output,
    error: e.error,
    attempts: e.attempts,
    maxAttempts: version?.limits.maxAttempts ?? 1,
    steps: [...e.steps]
      .sort((a, b) => a.seq - b.seq)
      .map((s) => ({
        seq: s.seq,
        name: s.name,
        status: s.status,
        error: s.error,
        preview: s.preview,
      })),
    approval,
    artifacts: e.artifacts.map((a) => ({
      id: a.id,
      name: a.name,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
    })),
    mine: e.userId === viewerId,
  };
}

/** Prevalida (sem custo): IA, tamanho, entradas obrigatórias. Recusa antes de gravar qualquer coisa. */
function preflight(c: Context<AppEnv>, version: RunnableVersion, input: ExecutionInput) {
  if (version.tools.some((t) => getTool(t.key)?.requiresAi) && !getAiProvider(c.env)) {
    throw new HttpError(
      422,
      'ai_not_configured',
      'This agent needs AI and no AI provider is configured',
    );
  }
  if ((input.text ?? '').length > version.limits.maxInputChars) {
    throw new HttpError(422, 'limit_input', 'Input is too long for this agent', {
      max: version.limits.maxInputChars,
    });
  }
  const missing = inputsFor(version.tools.map((t) => t.key)).required.filter((k) => {
    const v = input[k];
    return v === undefined || (typeof v === 'string' && v.trim() === '');
  });
  if (missing.length > 0)
    throw new HttpError(422, 'missing_input', 'Missing required input', { fields: missing });
}

async function consumeQuotas(db: Store, userId: string, workspaceId: string) {
  await requireFlag(
    db,
    'executions_enabled',
    'executions_disabled',
    'Executions are temporarily disabled',
  );
  const day = 86_400;
  await limitOrThrow(
    db,
    'exec:global',
    PLATFORM_LIMITS.executionsGlobalPerDay,
    day,
    'quota_exceeded',
    { scope: 'global' },
  );
  await limitOrThrow(
    db,
    `exec:ws:${workspaceId}`,
    PLATFORM_LIMITS.executionsPerWorkspacePerDay,
    day,
    'quota_exceeded',
    { scope: 'workspace' },
  );
  // Cota individual definida por owner/admin para este membro neste workspace (Fase 4).
  const member = await db.get<WsMemberDoc>(C.wsMembers, wsMemberId(workspaceId, userId));
  if (member && member.quotaPerDay !== null) {
    await limitOrThrow(
      db,
      `exec:member:${workspaceId}:${userId}`,
      member.quotaPerDay,
      day,
      'quota_exceeded',
      { scope: 'member' },
    );
  }
  await limitOrThrow(
    db,
    `exec:user:${userId}`,
    PLATFORM_LIMITS.executionsPerUserPerDay,
    day,
    'quota_exceeded',
    { scope: 'user' },
  );
}

// ------------------------------------------------------------------- criar

executionsRoutes.use('*', requireAuth);
approvalsRoutes.use('*', requireAuth);

executionsRoutes.post('/', async (c) => {
  const a = authOf(c);
  const body = await parseJson(c, createExecutionSchema);
  const db = c.var.db;
  const ws = isSafeId(body.workspaceId)
    ? await db.get<WsMemberDoc>(C.wsMembers, wsMemberId(body.workspaceId, a.user.id))
    : null;
  if (!ws) throw new HttpError(404, 'not_found');

  const agent: AgentDoc | null = await agentBySlug(db, body.agentSlug);
  if (!agent || agent.status !== 'published' || agent.currentVersionId === null) {
    throw new HttpError(404, 'not_found');
  }
  let installationId: string | null = null;
  if (agent.visibility === 'public') {
    // Instalação do próprio usuário OU compartilhada: instalada por owner/admin numa empresa.
    const mine = await db.get<InstallationDoc>(
      C.installations,
      installationDocId(agent.id, ws.workspaceId, a.user.id),
    );
    let shared = mine?.status === 'active';
    if (!shared && ws.organizationKind === 'company') {
      const installs = await db.query<InstallationDoc>(C.installations, {
        where: [
          ['agentId', '==', agent.id],
          ['workspaceId', '==', ws.workspaceId],
          ['status', '==', 'active'],
        ],
        limit: 30,
      });
      const roles = await db.getMany<WsMemberDoc>(
        C.wsMembers,
        installs.map((i) => wsMemberId(ws.workspaceId, i.userId)),
      );
      shared = roles.some((m) => m?.role === 'owner' || m?.role === 'admin');
    }
    if (!shared)
      throw new HttpError(403, 'not_installed', 'Install the agent in this workspace first');
    installationId = mine?.status === 'active' ? mine.id : null;
  } else if (agent.visibility === 'workspace' && agent.workspaceId === ws.workspaceId) {
    // Biblioteca do workspace: qualquer membro executa, sem instalar.
    installationId = null;
  } else if (
    agent.visibility === 'private' &&
    agent.creatorUserId === a.user.id &&
    agent.workspaceId === ws.workspaceId
  ) {
    const inst = await db.get<InstallationDoc>(
      C.installations,
      installationDocId(agent.id, ws.workspaceId, a.user.id),
    );
    installationId = inst?.status === 'active' ? inst.id : null;
  } else {
    throw new HttpError(404, 'not_found');
  }

  const version = await loadRunnableVersion(db, agent.currentVersionId);
  if (!version) throw new HttpError(409, 'agent_misconfigured', 'Agent is misconfigured');
  preflight(c, version, body.input);
  await consumeQuotas(db, a.user.id, ws.workspaceId);

  const id = crypto.randomUUID();
  const now = Date.now();
  const pending: ExecutionDoc = {
    id,
    agentId: agent.id,
    agentSlug: agent.slug,
    agentName: agent.name,
    agentVersionId: version.id,
    installationId,
    workspaceId: ws.workspaceId,
    workspaceName: ws.workspaceName,
    organizationKind: ws.organizationKind,
    userId: a.user.id,
    userEmail: a.user.email,
    status: 'pending',
    input: body.input as Data,
    output: null,
    error: null,
    attempts: 0,
    requiresAi: false,
    startedAt: null,
    finishedAt: null,
    createdAt: now,
    updatedAt: now,
    steps: [],
    approvals: [],
    artifacts: [],
  };
  const { doc, outcome } = computeRun(pending, version, body.input, ws.organizationKind);
  // Um commit: execução já no estado final + uso + auditoria (nada fica pela metade).
  const batch = new WriteBatch().create(C.executions, id, doc);
  recordUsage(batch, ws.workspaceId, a.user.id, now);
  auditInto(batch, {
    action: 'execution.create',
    actorUserId: a.user.id,
    workspaceId: ws.workspaceId,
    targetType: 'execution',
    targetId: id,
    metadata: { agent: agent.slug },
  });
  await db.commit(batch.writes);
  if (outcome === 'completed') await convertReferral(db, a.user.id);
  return c.json(await buildDetail(db, { e: doc, viewerRole: ws.role }, a.user.id), 201);
});

// ------------------------------------------------------------------ listar

executionsRoutes.get('/', async (c) => {
  const a = authOf(c);
  const q = executionListQuerySchema.safeParse(c.req.query());
  if (!q.success) throw new HttpError(400, 'validation_error', 'Invalid query');
  const where: Where[] = [['userId', '==', a.user.id]];
  if (q.data.workspaceId) {
    if (!isSafeId(q.data.workspaceId))
      throw new HttpError(400, 'validation_error', 'Invalid query');
    where.push(['workspaceId', '==', q.data.workspaceId]);
  }
  if (q.data.status) where.push(['status', '==', q.data.status]);
  const db = c.var.db;
  const [rows, total] = await Promise.all([
    db.query<ExecutionDoc>(C.executions, {
      where,
      orderBy: [['createdAt', 'desc']],
      limit: PAGE_SIZE,
      offset: (q.data.page - 1) * PAGE_SIZE,
    }),
    db.count(C.executions, where),
  ]);
  const body: ExecutionListResponse = {
    executions: rows.map((r) => ({
      id: r.id,
      agentSlug: r.agentSlug,
      agentName: r.agentName,
      workspaceId: r.workspaceId,
      status: r.status,
      createdAt: r.createdAt,
      finishedAt: r.finishedAt,
    })),
    page: q.data.page,
    pageSize: PAGE_SIZE,
    total,
  };
  return c.json(body);
});

approvalsRoutes.get('/', async (c) => {
  const a = authOf(c);
  const db = c.var.db;
  const cutoff = Date.now() - PLATFORM_LIMITS.approvalTtlHours * 3_600_000;
  // (1) segundo passo do próprio usuário; (2) workspaces de empresa onde ele é owner/admin.
  const memberships = await db.query<WsMemberDoc>(C.wsMembers, {
    where: [['userId', '==', a.user.id]],
  });
  const adminWs = memberships
    .filter((m) => m.organizationKind === 'company' && (m.role === 'owner' || m.role === 'admin'))
    .map((m) => m.workspaceId);
  const mine = await db.query<ExecutionDoc>(C.executions, {
    where: [
      ['userId', '==', a.user.id],
      ['status', '==', 'awaiting_approval'],
    ],
    limit: 200,
  });
  const chunks: string[][] = [];
  for (let i = 0; i < adminWs.length; i += 30) chunks.push(adminWs.slice(i, i + 30));
  const asAdmin = (
    await Promise.all(
      chunks.map((ids) =>
        db.query<ExecutionDoc>(C.executions, {
          where: [
            ['workspaceId', 'in', ids],
            ['status', '==', 'awaiting_approval'],
          ],
          limit: 200,
        }),
      ),
    )
  ).flat();
  const seen = new Set<string>();
  const items: PendingApprovalItem[] = [];
  for (const e of [...mine, ...asAdmin]) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    const ap = latestApproval(e);
    if (!ap || ap.decision !== 'pending' || ap.createdAt <= cutoff) continue;
    const allowed =
      (ap.method === 'self_second_step' && e.userId === a.user.id) ||
      (ap.method === 'workspace_admin' &&
        e.organizationKind === 'company' &&
        adminWs.includes(e.workspaceId));
    if (!allowed) continue;
    items.push({
      executionId: e.id,
      agentName: e.agentName,
      workspaceId: e.workspaceId,
      workspaceName: e.workspaceName,
      method: ap.method,
      createdAt: ap.createdAt,
      expiresAt: approvalExpiry(ap.createdAt),
    });
  }
  items.sort((x, y) => y.createdAt - x.createdAt);
  return c.json({ approvals: items.slice(0, 50) });
});

// ------------------------------------------------------------------ detalhe

executionsRoutes.get('/:id', async (c) => {
  const a = authOf(c);
  const db = c.var.db;
  let v = await loadExec(db, c.req.param('id'), a.user.id);
  v = await recoverStale(db, v);
  v = (await expireIfStale(db, v)) ?? v;
  return c.json(await buildDetail(db, v, a.user.id));
});

executionsRoutes.get('/:id/artifacts/:artifactId', async (c) => {
  const a = authOf(c);
  const { e } = await loadExec(c.var.db, c.req.param('id'), a.user.id);
  const art = e.artifacts.find((x) => x.id === c.req.param('artifactId'));
  if (!art || e.status !== 'completed' || !e.output) throw new HttpError(404, 'not_found');
  return new Response(e.output.content, {
    headers: {
      'content-type': `${art.mimeType}; charset=utf-8`,
      'content-disposition': `attachment; filename="${art.name.replace(/[^\w.-]/g, '_')}"`,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'content-security-policy': "sandbox; default-src 'none'",
    },
  });
});

// ------------------------------------------------------------------ aprovação

async function decide(c: Context<AppEnv>, decision: 'approved' | 'rejected') {
  const a = authOf(c);
  const db = c.var.db;
  const parsed =
    decision === 'approved' ? await parseJson(c, approveSchema) : await parseJson(c, rejectSchema);
  let v = await loadExec(db, idOr404(c.req.param('id')), a.user.id);
  if (await expireIfStale(db, v))
    throw new HttpError(409, 'approval_expired', 'The approval request expired');
  const ap = latestApproval(v.e);
  if (v.e.status !== 'awaiting_approval' || !ap || ap.decision !== 'pending') {
    throw new HttpError(409, 'not_awaiting_approval', 'Nothing to decide');
  }
  if (ap.method === 'self_second_step') {
    if (v.e.userId !== a.user.id)
      throw new HttpError(403, 'forbidden', 'Only the requester can confirm');
    if (decision === 'approved' && (parsed as { confirm?: boolean }).confirm !== true) {
      throw new HttpError(422, 'confirmation_required', 'Explicit confirmation is required');
    }
  } else if (v.viewerRole !== 'owner' && v.viewerRole !== 'admin') {
    throw new HttpError(403, 'forbidden', 'Only an owner or admin can decide');
  }
  await limitOrThrow(db, `exec:decide:${a.user.id}`, 60, 600);

  const event: ExecutionEvent = decision === 'approved' ? 'APPROVE' : 'REJECT';
  const next = mapTransition('awaiting_approval', event);
  const reason = decision === 'rejected' ? ((parsed as { reason?: string }).reason ?? null) : null;
  const version =
    decision === 'approved' ? await loadRunnableVersion(db, v.e.agentVersionId) : null;
  const updated = await db.tx(async (t) => {
    const cur = await t.get<ExecutionDoc>(C.executions, v.e.id);
    const curAp = cur ? latestApproval(cur) : null;
    // Decisão atômica: só vale se a MESMA aprovação ainda estiver pendente.
    if (
      !cur ||
      cur.status !== 'awaiting_approval' ||
      curAp?.id !== ap.id ||
      curAp.decision !== 'pending'
    ) {
      throw new HttpError(409, 'conflict', 'Already decided');
    }
    const now = Date.now();
    const doc: ExecutionDoc = {
      ...cur,
      status: next,
      finishedAt: now,
      updatedAt: now,
      approvals: cur.approvals.map((x) =>
        x.id === ap.id ? { ...x, decision, approverUserId: a.user.id, reason, decidedAt: now } : x,
      ),
    };
    if (decision === 'approved') {
      if (!cur.output) throw new HttpError(409, 'invalid_state');
      doc.artifacts = [
        ...cur.artifacts,
        artifactFor(cur.output, version?.outputFormat ?? 'text', now),
      ];
    }
    t.set(C.executions, cur.id, doc);
    auditInto(t, {
      action: (decision === 'approved' ? 'execution.approve' : 'execution.reject') as AuditAction,
      actorUserId: a.user.id,
      workspaceId: cur.workspaceId,
      targetType: 'execution',
      targetId: cur.id,
      metadata: { method: ap.method },
    });
    return doc;
  });
  if (decision === 'approved') await convertReferral(db, updated.userId);
  v = { ...v, e: updated };
  return c.json(await buildDetail(db, v, a.user.id));
}

executionsRoutes.post('/:id/approve', (c) => decide(c, 'approved'));
executionsRoutes.post('/:id/reject', (c) => decide(c, 'rejected'));

executionsRoutes.post('/:id/cancel', async (c) => {
  const a = authOf(c);
  const db = c.var.db;
  const v = await loadExec(db, c.req.param('id'), a.user.id);
  if (v.e.userId !== a.user.id)
    throw new HttpError(403, 'forbidden', 'Only the requester can cancel');
  if (await expireIfStale(db, v))
    throw new HttpError(409, 'approval_expired', 'The approval request expired');
  const next = mapTransition(v.e.status, 'CANCEL');
  const updated = await db.tx(async (t) => {
    const cur = await t.get<ExecutionDoc>(C.executions, v.e.id);
    if (!cur || cur.status !== v.e.status) throw new HttpError(409, 'conflict', 'State changed');
    const now = Date.now();
    const ap = latestApproval(cur);
    const doc: ExecutionDoc = {
      ...cur,
      status: next,
      finishedAt: now,
      updatedAt: now,
      approvals:
        cur.status === 'awaiting_approval' && ap?.decision === 'pending'
          ? cur.approvals.map((x) =>
              x.id === ap.id
                ? {
                    ...x,
                    decision: 'rejected' as const,
                    approverUserId: a.user.id,
                    reason: 'canceled_by_requester',
                    decidedAt: now,
                  }
                : x,
            )
          : cur.approvals,
    };
    t.set(C.executions, cur.id, doc);
    auditInto(t, {
      action: 'execution.cancel',
      actorUserId: a.user.id,
      workspaceId: cur.workspaceId,
      targetType: 'execution',
      targetId: cur.id,
    });
    return doc;
  });
  return c.json(await buildDetail(db, { ...v, e: updated }, a.user.id));
});

executionsRoutes.post('/:id/retry', async (c) => {
  const a = authOf(c);
  const db = c.var.db;
  let v = await loadExec(db, c.req.param('id'), a.user.id);
  if (v.e.userId !== a.user.id)
    throw new HttpError(403, 'forbidden', 'Only the requester can retry');
  v = await recoverStale(db, v);
  const pendingStatus = mapTransition(v.e.status, 'RETRY');
  const agent = await db.get<AgentDoc>(C.agents, v.e.agentId);
  if (agent?.status !== 'published')
    throw new HttpError(409, 'agent_unavailable', 'The agent is no longer available');
  const version = await loadRunnableVersion(db, v.e.agentVersionId);
  if (!version) throw new HttpError(409, 'agent_misconfigured', 'Agent is misconfigured');
  if (v.e.attempts >= version.limits.maxAttempts) {
    throw new HttpError(409, 'attempts_exhausted', 'No attempts left', {
      max: version.limits.maxAttempts,
    });
  }
  const input = executionInputSchema.parse(v.e.input);
  preflight(c, version, input);
  await consumeQuotas(db, a.user.id, v.e.workspaceId);
  const result = await db.tx(async (t) => {
    const cur = await t.get<ExecutionDoc>(C.executions, v.e.id);
    if (!cur || cur.status !== 'failed') throw new HttpError(409, 'conflict', 'State changed');
    const now = Date.now();
    const run = computeRun(
      { ...cur, status: pendingStatus, updatedAt: now },
      version,
      input,
      cur.organizationKind,
    );
    t.set(C.executions, cur.id, run.doc);
    recordUsage(t, cur.workspaceId, a.user.id, now);
    auditInto(t, {
      action: 'execution.retry',
      actorUserId: a.user.id,
      workspaceId: cur.workspaceId,
      targetType: 'execution',
      targetId: cur.id,
    });
    return run;
  });
  if (result.outcome === 'completed') await convertReferral(db, a.user.id);
  return c.json(await buildDetail(db, { ...v, e: result.doc }, a.user.id));
});
