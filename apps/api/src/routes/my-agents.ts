import { requireFlag } from '../lib/flags';
import {
  agentBodySchema,
  fromTemplateSchema,
  agentLimitsSchema,
  getTool,
  hasErrors,
  publishSchema,
  runPipeline,
  testRunSchema,
  validateAgent,
  type AgentDraft,
  type MyAgentDetail,
  type MyAgentSummary,
  type OutputFormat,
  type TestRunResponse,
  type ValidateResponse,
} from '@agenthub/shared';
import { Hono } from 'hono';
import { getAiProvider } from '../ai/provider';
import {
  C,
  installationId,
  uniqueId,
  wsMemberId,
  type AgentDoc,
  type InstallationDoc,
  type ToolEntry,
  type VersionDoc,
  type WsMemberDoc,
} from '../db/model';
import { WriteBatch, type Data, type Reader, type Store } from '../db/store';
import type { AppEnv } from '../env';
import { auditInto } from '../lib/audit';
import { isVisible, putAgents } from '../lib/catalog';
import { HttpError, parseJson } from '../lib/http';
import { authOf, isSafeId, limitOrThrow, slugify } from '../lib/route-utils';
import { requireAuth } from '../middleware/authz';
import { agentBySlug } from './agents';

/** Construtor no-code (Fase 3). Tudo é escopado ao criador: agente alheio responde 404. */
export const myAgentsRoutes = new Hono<AppEnv>();
myAgentsRoutes.use('*', requireAuth);

const MAX_AGENTS_PER_USER = 25;
const WRITES = { limit: 60, windowSec: 600 };
const TESTS = { limit: 30, windowSec: 600 };

async function ownedAgent(db: Reader, userId: string, id: string): Promise<AgentDoc> {
  const a = isSafeId(id) ? await db.get<AgentDoc>(C.agents, id) : null;
  if (!a || a.creatorUserId !== userId || a.status === 'archived') {
    throw new HttpError(404, 'not_found');
  }
  // Agente de workspace só é visível ao criador enquanto ele continuar membro do workspace.
  if (a.workspaceId && !(await db.get(C.wsMembers, wsMemberId(a.workspaceId, userId)))) {
    throw new HttpError(404, 'not_found');
  }
  return a;
}

async function latestVersion(db: Reader, a: AgentDoc): Promise<VersionDoc> {
  const v = await db.get<VersionDoc>(C.versions, a.latestVersionId);
  if (!v) throw new HttpError(404, 'not_found');
  return v;
}

function summary(a: AgentDoc): MyAgentSummary {
  return {
    id: a.id,
    slug: a.slug,
    name: a.name,
    description: a.description,
    visibility: a.visibility,
    status: a.status,
    workspaceId: a.workspaceId,
    version: a.latestVersion,
    versionStatus: a.latestVersionStatus,
    hasPublishedVersion: a.currentVersionId !== null,
    updatedAt: a.updatedAt,
  };
}

const toolsOf = (v: VersionDoc) =>
  v.tools.map((t) => ({ key: t.key, config: t.config as Record<string, unknown> }));

async function detail(db: Reader, a: AgentDoc): Promise<MyAgentDetail> {
  const v = await latestVersion(db, a);
  return {
    ...summary(a),
    objective: v.objective,
    instructions: v.instructions,
    outputFormat: v.outputFormat as OutputFormat,
    tools: toolsOf(v),
    limits: v.limits as Record<string, unknown>,
  };
}

async function draftOf(db: Reader, a: AgentDoc): Promise<AgentDraft> {
  const v = await latestVersion(db, a);
  return {
    name: a.name,
    description: a.description,
    objective: v.objective,
    instructions: v.instructions,
    outputFormat: v.outputFormat as OutputFormat,
    tools: toolsOf(v),
    limits: v.limits as Record<string, unknown>,
  };
}

/** Valida e normaliza a lista de ferramentas (sem duplicatas, config pequena, ordem pela chave). */
function toolEntries(tools: Array<{ key: string; config: Record<string, unknown> }>): ToolEntry[] {
  const keys = new Set<string>();
  const out: ToolEntry[] = [];
  for (const t of tools) {
    if (keys.has(t.key))
      throw new HttpError(422, 'tool_duplicated', 'Duplicated tool', { tool: t.key });
    keys.add(t.key);
    const json = JSON.stringify(t.config);
    if (json.length > 4_500)
      throw new HttpError(422, 'tool_config_too_large', 'Tool config too large');
    out.push({ key: t.key, config: JSON.parse(json) as Data });
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

async function assertMember(db: Reader, userId: string, workspaceId: string) {
  if (!isSafeId(workspaceId) || !(await db.get(C.wsMembers, wsMemberId(workspaceId, userId)))) {
    throw new HttpError(404, 'not_found');
  }
}

async function assertUnderLimit(db: Reader, userId: string) {
  const mine = await db.query<AgentDoc>(C.agents, { where: [['creatorUserId', '==', userId]] });
  if (mine.filter((a) => a.status !== 'archived').length >= MAX_AGENTS_PER_USER) {
    throw new HttpError(409, 'agent_limit', 'Agent limit reached', { max: MAX_AGENTS_PER_USER });
  }
}

/** Cria agente + versão 1 (rascunho privado) + trava de slug + auditoria, num commit. */
async function createAgent(
  db: Store,
  userId: string,
  body: ReturnType<typeof agentBodySchema.parse>,
  meta?: Record<string, string>,
): Promise<AgentDoc> {
  const id = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const now = Date.now();
  const slug = slugify(body.name);
  const agent: AgentDoc = {
    id,
    workspaceId: body.workspaceId,
    creatorUserId: userId,
    slug,
    name: body.name,
    description: body.description,
    visibility: 'private',
    status: 'draft',
    currentVersionId: null,
    latestVersionId: versionId,
    latestVersion: 1,
    latestVersionStatus: 'draft',
    isDemo: false,
    allowTemplate: false,
    categoryIds: [],
    ratingSum: 0,
    ratingCount: 0,
    installCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  const version: VersionDoc = {
    id: versionId,
    agentId: id,
    version: 1,
    objective: body.objective,
    instructions: body.instructions,
    outputFormat: body.outputFormat,
    limits: JSON.parse(JSON.stringify(body.limits)) as Data,
    tools: toolEntries(body.tools),
    changelog: null,
    status: 'draft',
    createdBy: userId,
    createdAt: now,
  };
  const batch = new WriteBatch()
    .create(C.uniques, uniqueId('agent-slug', slug), {
      id: uniqueId('agent-slug', slug),
      ref: id,
      createdAt: now,
    })
    .create(C.agents, id, agent)
    .create(C.versions, versionId, version);
  auditInto(batch, {
    action: 'agent.create',
    actorUserId: userId,
    workspaceId: body.workspaceId,
    targetType: 'agent',
    targetId: id,
    ...(meta ? { metadata: meta } : {}),
  });
  await db.commit(batch.writes);
  return agent;
}

// ---------------------------------------------------------------------- CRUD

myAgentsRoutes.get('/', async (c) => {
  const a = authOf(c);
  const rows = await c.var.db.query<AgentDoc>(C.agents, {
    where: [['creatorUserId', '==', a.user.id]],
  });
  const agents: MyAgentSummary[] = rows
    .filter((r) => r.status !== 'archived')
    .sort((x, y) => y.updatedAt - x.updatedAt)
    .slice(0, 100)
    .map(summary);
  return c.json({ agents });
});

myAgentsRoutes.post('/', async (c) => {
  const a = authOf(c);
  const body = await parseJson(c, agentBodySchema);
  const db = c.var.db;
  await assertMember(db, a.user.id, body.workspaceId);
  await limitOrThrow(db, `agent:write:${a.user.id}`, WRITES.limit, WRITES.windowSec);
  await assertUnderLimit(db, a.user.id);
  const agent = await createAgent(db, a.user.id, body);
  return c.json(await detail(db, agent), 201);
});

/** Copia a configuração de um agente público que permite template como rascunho PRIVADO do usuário. */
myAgentsRoutes.post('/from-template', async (c) => {
  const a = authOf(c);
  const { slug, workspaceId } = await parseJson(c, fromTemplateSchema);
  const db = c.var.db;
  await assertMember(db, a.user.id, workspaceId);
  const src = await agentBySlug(db, slug);
  if (!src || !isVisible(src) || !src.allowTemplate) throw new HttpError(404, 'not_found');
  const v = await db.get<VersionDoc>(C.versions, src.currentVersionId!);
  if (!v) throw new HttpError(404, 'not_found');
  const body = agentBodySchema.parse({
    workspaceId,
    name: `${src.name} (copy)`.slice(0, 80),
    description: src.description,
    objective: v.objective,
    instructions: v.instructions,
    outputFormat: v.outputFormat,
    tools: toolsOf(v),
    limits: v.limits,
  });
  await limitOrThrow(db, `agent:write:${a.user.id}`, WRITES.limit, WRITES.windowSec);
  await assertUnderLimit(db, a.user.id);
  const agent = await createAgent(db, a.user.id, body, { fromTemplate: slug });
  return c.json(await detail(db, agent), 201);
});

myAgentsRoutes.get('/:id', async (c) => {
  const a = authOf(c);
  return c.json(await detail(c.var.db, await ownedAgent(c.var.db, a.user.id, c.req.param('id'))));
});

myAgentsRoutes.put('/:id', async (c) => {
  const a = authOf(c);
  const body = await parseJson(c, agentBodySchema.omit({ workspaceId: true }));
  const db = c.var.db;
  const agent = await ownedAgent(db, a.user.id, c.req.param('id'));
  if (agent.status === 'suspended') throw new HttpError(409, 'agent_suspended');
  await limitOrThrow(db, `agent:write:${a.user.id}`, WRITES.limit, WRITES.windowSec);
  const tools = toolEntries(body.tools);
  const after = await db.tx(async (t) => {
    const before = await t.get<AgentDoc>(C.agents, agent.id);
    if (!before || before.status === 'archived') throw new HttpError(404, 'not_found');
    if (before.status === 'suspended') throw new HttpError(409, 'agent_suspended');
    const latest = await t.get<VersionDoc>(C.versions, before.latestVersionId);
    if (!latest) throw new HttpError(404, 'not_found');
    const now = Date.now();
    const fields = {
      objective: body.objective,
      instructions: body.instructions,
      outputFormat: body.outputFormat,
      limits: JSON.parse(JSON.stringify(body.limits)) as Data,
      tools,
    };
    // Versão publicada é imutável: editar cria um novo rascunho; a vigente segue até publicar.
    let next: AgentDoc;
    if (latest.status === 'draft') {
      t.update(C.versions, latest.id, fields);
      next = { ...before, name: body.name, description: body.description, updatedAt: now };
    } else {
      const versionId = crypto.randomUUID();
      const v: VersionDoc = {
        id: versionId,
        agentId: before.id,
        version: latest.version + 1,
        ...fields,
        changelog: null,
        status: 'draft',
        createdBy: a.user.id,
        createdAt: now,
      };
      t.create(C.versions, versionId, v);
      next = {
        ...before,
        name: body.name,
        description: body.description,
        updatedAt: now,
        latestVersionId: versionId,
        latestVersion: v.version,
        latestVersionStatus: 'draft',
      };
    }
    await putAgents(t, [{ before, after: next }]);
    return next;
  });
  return c.json(await detail(db, after));
});

myAgentsRoutes.post('/:id/archive', async (c) => {
  const a = authOf(c);
  const db = c.var.db;
  const agent = await ownedAgent(db, a.user.id, c.req.param('id'));
  await limitOrThrow(db, `agent:write:${a.user.id}`, WRITES.limit, WRITES.windowSec);
  await db.tx(async (t) => {
    const before = await t.get<AgentDoc>(C.agents, agent.id);
    if (!before) throw new HttpError(404, 'not_found');
    await putAgents(t, [
      { before, after: { ...before, status: 'archived', updatedAt: Date.now() } },
    ]);
    auditInto(t, {
      action: 'agent.archive',
      actorUserId: a.user.id,
      targetType: 'agent',
      targetId: agent.id,
    });
  });
  return c.json({ archived: true });
});

// ----------------------------------------------------- validar / testar / publicar

myAgentsRoutes.post('/:id/validate', async (c) => {
  const a = authOf(c);
  const agent = await ownedAgent(c.var.db, a.user.id, c.req.param('id'));
  const issues = validateAgent(await draftOf(c.var.db, agent));
  const body: ValidateResponse = { issues, ok: !hasErrors(issues) };
  return c.json(body);
});

myAgentsRoutes.post('/:id/test-run', async (c) => {
  const a = authOf(c);
  const { input } = await parseJson(c, testRunSchema);
  const db = c.var.db;
  const agent = await ownedAgent(db, a.user.id, c.req.param('id'));
  const draft = await draftOf(db, agent);
  const issues = validateAgent(draft);
  if (hasErrors(issues))
    throw new HttpError(422, 'validation_failed', 'Agent is invalid', { issues });
  const limits = agentLimitsSchema.parse(draft.limits);
  const tools = draft.tools.map((t) => ({ key: t.key, config: t.config ?? {} }));
  if (tools.some((t) => getTool(t.key)?.requiresAi) && !getAiProvider(c.env)) {
    throw new HttpError(422, 'ai_not_configured', 'AI is not configured');
  }
  await limitOrThrow(db, `agent:test:${a.user.id}`, TESTS.limit, TESTS.windowSec);
  const r = runPipeline({
    tools,
    input,
    limits,
    outputFormat: (draft.outputFormat ?? 'markdown') as OutputFormat,
  });
  const steps = r.steps.map((s) => ({
    seq: s.seq,
    name: s.name,
    status: s.status,
    error: s.error,
  }));
  const body: TestRunResponse =
    r.status === 'failed'
      ? {
          status: 'failed',
          steps,
          output: null,
          error: r.detail ? `${r.error}:${r.detail}` : r.error,
          persisted: false,
        }
      : { status: r.status, steps, output: r.output, error: null, persisted: false };
  return c.json(body);
});

myAgentsRoutes.post('/:id/publish', async (c) => {
  const a = authOf(c);
  const body = await parseJson(c, publishSchema);
  const db = c.var.db;
  const agent = await ownedAgent(db, a.user.id, c.req.param('id'));
  if (agent.status === 'suspended') throw new HttpError(409, 'agent_suspended');
  if (body.visibility === 'workspace') {
    const ctx = agent.workspaceId
      ? await db.get<WsMemberDoc>(C.wsMembers, wsMemberId(agent.workspaceId, a.user.id))
      : null;
    if (!ctx || ctx.organizationKind !== 'company')
      throw new HttpError(
        422,
        'visibility_unavailable',
        'Workspace sharing needs a company workspace',
      );
    if (ctx.role !== 'owner' && ctx.role !== 'admin')
      throw new HttpError(403, 'forbidden', 'Only owners and admins can share with the workspace');
  }
  if (body.visibility === 'public') {
    await requireFlag(
      db,
      'public_publishing_open',
      'publishing_disabled',
      'Public publishing is temporarily closed',
    );
  }
  if (body.visibility === 'public' && body.confirmPublic !== true) {
    throw new HttpError(
      422,
      'confirmation_required',
      'Publishing to the marketplace needs explicit confirmation',
    );
  }
  if (agent.visibility === 'public' && body.visibility !== 'public') {
    throw new HttpError(
      422,
      'visibility_locked',
      'A public agent cannot go back to private; archive it instead',
    );
  }
  const issues = validateAgent(await draftOf(db, agent));
  if (hasErrors(issues))
    throw new HttpError(422, 'validation_failed', 'Agent is invalid', { issues });
  await limitOrThrow(db, `agent:write:${a.user.id}`, WRITES.limit, WRITES.windowSec);

  const installWorkspace = body.visibility === 'workspace' ? null : agent.workspaceId;
  const published = await db.tx(async (t) => {
    const before = await t.get<AgentDoc>(C.agents, agent.id);
    if (!before) throw new HttpError(404, 'not_found');
    if (before.status === 'suspended') throw new HttpError(409, 'agent_suspended');
    const latest = await t.get<VersionDoc>(C.versions, before.latestVersionId);
    if (!latest) throw new HttpError(404, 'not_found');
    if (latest.status === 'published')
      throw new HttpError(409, 'nothing_to_publish', 'Version already published');
    const inst = installWorkspace
      ? await t.get<InstallationDoc>(
          C.installations,
          installationId(before.id, installWorkspace, a.user.id),
        )
      : null;
    const now = Date.now();
    if (before.currentVersionId && before.currentVersionId !== latest.id) {
      t.update(C.versions, before.currentVersionId, { status: 'deprecated' });
    }
    t.update(C.versions, latest.id, { status: 'published' });
    const after: AgentDoc = {
      ...before,
      status: 'published',
      currentVersionId: latest.id,
      latestVersionStatus: 'published',
      visibility: body.visibility,
      workspaceId: body.visibility === 'public' ? null : before.workspaceId,
      updatedAt: now,
      allowTemplate:
        body.allowTemplate === undefined
          ? before.allowTemplate
          : body.visibility === 'public' && body.allowTemplate,
    };
    if (installWorkspace) {
      const id = installationId(before.id, installWorkspace, a.user.id);
      const doc: InstallationDoc = {
        id,
        agentId: before.id,
        workspaceId: installWorkspace,
        userId: a.user.id,
        installedVersionId: latest.id,
        status: 'active',
        createdAt: inst?.createdAt ?? now,
        updatedAt: now,
      };
      t.set(C.installations, id, doc);
      if (inst?.status !== 'active') after.installCount = before.installCount + 1;
    }
    await putAgents(t, [{ before, after }]);
    auditInto(t, {
      action: 'agent.publish',
      actorUserId: a.user.id,
      workspaceId: installWorkspace,
      targetType: 'agent',
      targetId: before.id,
      metadata: {
        visibility: body.visibility,
        version: latest.version,
        allowTemplate: body.visibility === 'public' && body.allowTemplate === true,
      },
    });
    return after;
  });
  return c.json(await detail(db, published));
});
