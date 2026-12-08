import { Hono } from 'hono';
import { z } from 'zod';
import {
  C,
  type AgentDoc,
  type ExecutionDoc,
  type InstallationDoc,
  type UserDoc,
} from '../db/model';
import type { AppEnv } from '../env';
import { HttpError, parseJson } from '../lib/http';

/**
 * Fixtures do E2E local. Existem SÓ com DATA_BACKEND=memory E ENVIRONMENT=development (o store em
 * memória é recusado em produção, e aqui a checagem se repete): em qualquer outro ambiente, 404.
 * Substituem o `wrangler d1 execute` que o E2E usava com o D1.
 */
export const devRoutes = new Hono<AppEnv>();

devRoutes.use('*', async (c, next) => {
  if (c.env.DATA_BACKEND !== 'memory' || c.env.ENVIRONMENT !== 'development') {
    throw new HttpError(404, 'not_found');
  }
  return next();
});

async function userByEmail(c: { var: AppEnv['Variables'] }, email: string) {
  const [u] = await c.var.db.query<UserDoc>(C.users, { where: [['email', '==', email]], limit: 1 });
  if (!u) throw new HttpError(404, 'not_found');
  return u;
}

devRoutes.post('/promote-admin', async (c) => {
  const { email } = await parseJson(c, z.strictObject({ email: z.string().email() }));
  const u = await userByEmail(c, email.toLowerCase());
  await c.var.db.commit([
    { kind: 'update', col: C.users, id: u.id, patch: { platformRole: 'admin' } },
  ]);
  return c.json({ ok: true });
});

/** Execução CONCLUÍDA na instalação do usuário (qualifica avaliação sem rodar o pipeline). */
devRoutes.post('/complete-execution', async (c) => {
  const body = await parseJson(
    c,
    z.strictObject({
      email: z.string().email(),
      agentSlug: z.string().min(1).max(80),
      finishedDaysAgo: z.number().int().min(0).max(365).default(1),
    }),
  );
  const db = c.var.db;
  const u = await userByEmail(c, body.email.toLowerCase());
  const [agent] = await db.query<AgentDoc>(C.agents, {
    where: [['slug', '==', body.agentSlug]],
    limit: 1,
  });
  if (!agent?.currentVersionId) throw new HttpError(404, 'not_found');
  const [inst] = await db.query<InstallationDoc>(C.installations, {
    where: [
      ['agentId', '==', agent.id],
      ['userId', '==', u.id],
    ],
    limit: 1,
  });
  if (!inst) throw new HttpError(404, 'not_found');
  const finishedAt = Date.now() - body.finishedDaysAgo * 24 * 3600 * 1000;
  const doc: ExecutionDoc = {
    id: crypto.randomUUID(),
    agentId: agent.id,
    agentSlug: agent.slug,
    agentName: agent.name,
    agentVersionId: agent.currentVersionId,
    installationId: inst.id,
    workspaceId: inst.workspaceId,
    workspaceName: '',
    organizationKind: 'personal',
    userId: u.id,
    userEmail: u.email,
    status: 'completed',
    input: {},
    output: null,
    error: null,
    attempts: 1,
    requiresAi: false,
    startedAt: finishedAt,
    finishedAt,
    createdAt: finishedAt,
    updatedAt: finishedAt,
    steps: [],
    approvals: [],
    artifacts: [],
  };
  await db.commit([{ kind: 'create', col: C.executions, id: doc.id, data: doc }]);
  return c.json({ id: doc.id }, 201);
});
