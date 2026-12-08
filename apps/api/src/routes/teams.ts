import {
  agentLimitsSchema,
  changeRoleSchema,
  createInviteSchema,
  createOrganizationSchema,
  createWorkspaceSchema,
  DEFAULT_LIMITS,
  getTool,
  memberQuotaSchema,
  PLATFORM_LIMITS,
  requiresApproval,
  TEAM_LIMITS,
  workspaceHistoryQuerySchema,
  type InviteAccepted,
  type InviteCreated,
  type InvitePreview,
  type InviteView,
  type LibraryItem,
  type MemberView,
  type WorkspaceExecutionItem,
  type WorkspaceUsage,
} from '@agenthub/shared';
import { Hono } from 'hono';
import {
  C,
  orgMemberId,
  wsMemberId,
  type AgentDoc,
  type ExecutionDoc,
  type InstallationDoc,
  type InviteDoc,
  type OrganizationDoc,
  type OrgMemberDoc,
  type UsageDoc,
  type UserDoc,
  type VersionDoc,
  type WorkspaceDoc,
  type WsMemberDoc,
} from '../db/model';
import { WriteBatch, type Reader, type Store, type Where } from '../db/store';
import type { AppEnv } from '../env';
import { auditInto } from '../lib/audit';
import { isVisible } from '../lib/catalog';
import { randomToken, sha256Hex } from '../lib/crypto';
import { runnableFrom } from '../lib/executions';
import { HttpError, parseJson, utcDay } from '../lib/http';
import { loadMemberships } from '../lib/memberships';
import { authOf, idOr404, isSafeId, limitOrThrow, slugify } from '../lib/route-utils';
import { requireAuth, requireCompany, requireRole, resolveWorkspace } from '../middleware/authz';

const WRITES = { limit: 60, windowSec: 600 };
const writeLimit = (db: Store, userId: string) =>
  limitOrThrow(db, `team:write:${userId}`, WRITES.limit, WRITES.windowSec);

const memberDoc = (
  ws: Pick<
    WorkspaceDoc,
    'id' | 'name' | 'createdAt' | 'organizationId' | 'organizationName' | 'organizationKind'
  >,
  user: { id: string; email: string },
  role: WsMemberDoc['role'],
  now: number,
): WsMemberDoc => ({
  id: wsMemberId(ws.id, user.id),
  workspaceId: ws.id,
  userId: user.id,
  userEmail: user.email,
  role,
  workspaceName: ws.name,
  workspaceCreatedAt: ws.createdAt,
  organizationId: ws.organizationId,
  organizationName: ws.organizationName,
  organizationKind: ws.organizationKind,
  quotaPerDay: null,
  createdAt: now,
  updatedAt: now,
});

// ============================================================ organizações

export const organizationsRoutes = new Hono<AppEnv>();
organizationsRoutes.use('*', requireAuth);

/** Cria uma EMPRESA (organization + workspace "Main"); quem cria é owner de ambos. */
organizationsRoutes.post('/', async (c) => {
  const a = authOf(c);
  const { name } = await parseJson(c, createOrganizationSchema);
  const db = c.var.db;
  await writeLimit(db, a.user.id);
  const owned = await db.count(C.organizations, [
    ['ownerUserId', '==', a.user.id],
    ['kind', '==', 'company'],
  ]);
  if (owned >= TEAM_LIMITS.companiesPerUser) {
    throw new HttpError(409, 'company_limit', 'Company limit reached', {
      max: TEAM_LIMITS.companiesPerUser,
    });
  }
  const now = Date.now();
  const org: OrganizationDoc = {
    id: crypto.randomUUID(),
    name,
    slug: slugify(name),
    kind: 'company',
    ownerUserId: a.user.id,
    createdAt: now,
    updatedAt: now,
  };
  const ws: WorkspaceDoc = {
    id: crypto.randomUUID(),
    organizationId: org.id,
    organizationName: name,
    organizationKind: 'company',
    name: 'Main',
    slug: 'main',
    createdAt: now,
    updatedAt: now,
  };
  const om: OrgMemberDoc = {
    id: orgMemberId(org.id, a.user.id),
    organizationId: org.id,
    userId: a.user.id,
    role: 'owner',
    createdAt: now,
    updatedAt: now,
  };
  const b = new WriteBatch()
    .create(C.organizations, org.id, org)
    .create(C.orgMembers, om.id, om)
    .create(C.workspaces, ws.id, ws);
  const wm = memberDoc(ws, a.user, 'owner', now);
  b.create(C.wsMembers, wm.id, wm);
  auditInto(b, {
    action: 'org.create',
    actorUserId: a.user.id,
    workspaceId: ws.id,
    targetType: 'organization',
    targetId: org.id,
  });
  await db.commit(b.writes);
  return c.json({ memberships: await loadMemberships(db, a.user.id) }, 201);
});

/** Novo workspace numa empresa: só owner/admin da organização. Não-membro => 404. */
organizationsRoutes.post('/:orgId/workspaces', async (c) => {
  const a = authOf(c);
  const { name } = await parseJson(c, createWorkspaceSchema);
  const db = c.var.db;
  const orgId = idOr404(c.req.param('orgId'));
  const [m, org] = await Promise.all([
    db.get<OrgMemberDoc>(C.orgMembers, orgMemberId(orgId, a.user.id)),
    db.get<OrganizationDoc>(C.organizations, orgId),
  ]);
  if (!m || !org) throw new HttpError(404, 'not_found');
  if (org.kind !== 'company')
    throw new HttpError(422, 'personal_workspace', 'Not available for personal organizations');
  if (m.role !== 'owner' && m.role !== 'admin')
    throw new HttpError(403, 'forbidden', 'Insufficient role');
  await writeLimit(db, a.user.id);
  if (
    (await db.count(C.workspaces, [['organizationId', '==', orgId]])) >=
    TEAM_LIMITS.workspacesPerOrganization
  ) {
    throw new HttpError(409, 'workspace_limit', 'Workspace limit reached', {
      max: TEAM_LIMITS.workspacesPerOrganization,
    });
  }
  const now = Date.now();
  const ws: WorkspaceDoc = {
    id: crypto.randomUUID(),
    organizationId: orgId,
    organizationName: org.name,
    organizationKind: 'company',
    name,
    slug: slugify(name),
    createdAt: now,
    updatedAt: now,
  };
  const wm = memberDoc(ws, a.user, 'owner', now);
  const b = new WriteBatch().create(C.workspaces, ws.id, ws).create(C.wsMembers, wm.id, wm);
  auditInto(b, {
    action: 'workspace.create',
    actorUserId: a.user.id,
    workspaceId: ws.id,
    targetType: 'workspace',
    targetId: ws.id,
  });
  await db.commit(b.writes);
  return c.json({ memberships: await loadMemberships(db, a.user.id) }, 201);
});

// ============================================================ convites (aceitar)

export const invitesRoutes = new Hono<AppEnv>();
invitesRoutes.use('*', requireAuth);

const inviteUsable = (i: InviteDoc, now = Date.now()) =>
  i.revokedAt === null && i.expiresAt > now && i.useCount < i.maxUses;

async function findInvite(db: Reader, token: string): Promise<InviteDoc> {
  // Token inválido, expirado, revogado ou esgotado respondem igual (404): não vaza qual caso é.
  const [row] = await db.query<InviteDoc>(C.invites, {
    where: [['tokenHash', '==', await sha256Hex(token)]],
    limit: 1,
  });
  if (!row || !inviteUsable(row)) {
    throw new HttpError(404, 'invite_invalid', 'This invite link is not valid');
  }
  return row;
}

invitesRoutes.get('/:token', async (c) => {
  const a = authOf(c);
  const db = c.var.db;
  await limitOrThrow(db, `invite:${a.user.id}`, 30, 600);
  const inv = await findInvite(db, c.req.param('token'));
  const body: InvitePreview = {
    organizationName: inv.organizationName,
    workspaceName: inv.workspaceName,
    role: inv.role === 'admin' ? 'admin' : 'member',
    expiresAt: inv.expiresAt,
    alreadyMember: Boolean(await db.get(C.wsMembers, wsMemberId(inv.workspaceId, a.user.id))),
  };
  return c.json(body);
});

invitesRoutes.post('/:token/accept', async (c) => {
  const a = authOf(c);
  const db = c.var.db;
  await limitOrThrow(db, `invite:${a.user.id}`, 30, 600);
  const inv = await findInvite(db, c.req.param('token'));
  // Tudo numa transação: o uso só é consumido junto com a inclusão (sem compensação manual).
  const result = await db.tx(async (t) => {
    const [cur, existing, ws, orgMember] = await Promise.all([
      t.get<InviteDoc>(C.invites, inv.id),
      t.get<WsMemberDoc>(C.wsMembers, wsMemberId(inv.workspaceId, a.user.id)),
      t.get<WorkspaceDoc>(C.workspaces, inv.workspaceId),
      t.get<OrgMemberDoc>(C.orgMembers, orgMemberId(inv.organizationId, a.user.id)),
    ]);
    if (existing) return 'already' as const;
    if (!cur || !ws || !inviteUsable(cur)) {
      throw new HttpError(404, 'invite_invalid', 'This invite link is not valid');
    }
    if (
      (await t.count(C.wsMembers, [['workspaceId', '==', ws.id]])) >=
      TEAM_LIMITS.membersPerWorkspace
    ) {
      throw new HttpError(409, 'member_limit', 'This workspace is full', {
        max: TEAM_LIMITS.membersPerWorkspace,
      });
    }
    const now = Date.now();
    t.update(C.invites, cur.id, { useCount: cur.useCount + 1 });
    if (!orgMember) {
      const om: OrgMemberDoc = {
        id: orgMemberId(inv.organizationId, a.user.id),
        organizationId: inv.organizationId,
        userId: a.user.id,
        role: 'member',
        createdAt: now,
        updatedAt: now,
      };
      t.create(C.orgMembers, om.id, om);
    }
    const wm = memberDoc(ws, a.user, cur.role, now);
    t.create(C.wsMembers, wm.id, wm);
    auditInto(t, {
      action: 'invite.accept',
      actorUserId: a.user.id,
      workspaceId: ws.id,
      targetType: 'invite',
      targetId: cur.id,
      metadata: { role: cur.role },
    });
    return 'joined' as const;
  });
  const body: InviteAccepted = {
    workspaceId: inv.workspaceId,
    alreadyMember: result === 'already',
  };
  return c.json(body, result === 'already' ? 200 : 201);
});

// ============================================================ workspace

export const teamRoutes = new Hono<AppEnv>();
teamRoutes.use('*', requireAuth);
const base = '/:workspaceId';

// ------------------------------------------------------------- convites (gerir)

const inviteView = (r: InviteDoc): InviteView => ({
  id: r.id,
  role: r.role === 'admin' ? 'admin' : 'member',
  expiresAt: r.expiresAt,
  maxUses: r.maxUses,
  useCount: r.useCount,
  revokedAt: r.revokedAt,
  createdAt: r.createdAt,
  active: inviteUsable(r),
});

teamRoutes.post(
  `${base}/invites`,
  resolveWorkspace(),
  requireCompany,
  requireRole('admin'),
  async (c) => {
    const a = authOf(c);
    const ws = c.var.workspace;
    const body = await parseJson(c, createInviteSchema);
    if (body.role === 'admin' && ws.role !== 'owner') {
      throw new HttpError(403, 'forbidden', 'Only an owner can invite admins');
    }
    const db = c.var.db;
    await writeLimit(db, a.user.id);
    const all = await db.query<InviteDoc>(C.invites, { where: [['workspaceId', '==', ws.id]] });
    if (all.filter((i) => inviteUsable(i)).length >= TEAM_LIMITS.activeInvitesPerWorkspace) {
      throw new HttpError(409, 'invite_limit', 'Too many active invites', {
        max: TEAM_LIMITS.activeInvitesPerWorkspace,
      });
    }
    const token = randomToken(32);
    const now = Date.now();
    const doc: InviteDoc = {
      id: crypto.randomUUID(),
      organizationId: ws.organizationId,
      organizationName: ws.organizationName,
      workspaceId: ws.id,
      workspaceName: ws.name,
      tokenHash: await sha256Hex(token),
      role: body.role,
      createdBy: a.user.id,
      expiresAt: now + body.expiresInHours * 3_600_000,
      maxUses: body.maxUses,
      useCount: 0,
      revokedAt: null,
      createdAt: now,
    };
    const b = new WriteBatch().create(C.invites, doc.id, doc);
    auditInto(b, {
      action: 'invite.create',
      actorUserId: a.user.id,
      workspaceId: ws.id,
      targetType: 'invite',
      targetId: doc.id,
      metadata: { role: body.role, maxUses: body.maxUses },
    });
    await db.commit(b.writes);
    const out: InviteCreated = { ...inviteView(doc), path: `/invite/${token}` };
    return c.json(out, 201);
  },
);

teamRoutes.get(
  `${base}/invites`,
  resolveWorkspace(),
  requireCompany,
  requireRole('admin'),
  async (c) => {
    const rows = await c.var.db.query<InviteDoc>(C.invites, {
      where: [['workspaceId', '==', c.var.workspace.id]],
      orderBy: [['createdAt', 'desc']],
      limit: 50,
    });
    return c.json({ invites: rows.map((r) => inviteView(r)) });
  },
);

teamRoutes.delete(
  `${base}/invites/:inviteId`,
  resolveWorkspace(),
  requireCompany,
  requireRole('admin'),
  async (c) => {
    const a = authOf(c);
    const ws = c.var.workspace;
    const inviteId = idOr404(c.req.param('inviteId'));
    await c.var.db.tx(async (t) => {
      const cur = await t.get<InviteDoc>(C.invites, inviteId);
      if (!cur || cur.workspaceId !== ws.id || cur.revokedAt !== null) {
        throw new HttpError(404, 'not_found');
      }
      t.update(C.invites, inviteId, { revokedAt: Date.now() });
      auditInto(t, {
        action: 'invite.revoke',
        actorUserId: a.user.id,
        workspaceId: ws.id,
        targetType: 'invite',
        targetId: inviteId,
      });
    });
    return c.json({ revoked: true });
  },
);

// ------------------------------------------------------------- membros e papéis

async function usedTodayByUser(db: Reader, workspaceId: string): Promise<Map<string, number>> {
  const rows = await db.query<UsageDoc>(C.usage, {
    where: [
      ['workspaceId', '==', workspaceId],
      ['day', '==', utcDay()],
    ],
  });
  return new Map(rows.filter((r) => r.userId).map((r) => [r.userId as string, r.count]));
}

const ROLE_ORDER: Record<string, number> = { owner: 0, admin: 1, member: 2 };
const membersOf = (db: Reader, workspaceId: string) =>
  db.query<WsMemberDoc>(C.wsMembers, { where: [['workspaceId', '==', workspaceId]] });

teamRoutes.get(`${base}/members`, resolveWorkspace(), requireRole('admin'), async (c) => {
  const a = authOf(c);
  const ws = c.var.workspace;
  const db = c.var.db;
  const [rows, used] = await Promise.all([membersOf(db, ws.id), usedTodayByUser(db, ws.id)]);
  const users = await db.getMany<UserDoc>(
    C.users,
    rows.map((r) => r.userId),
  );
  const names = new Map(users.filter(Boolean).map((u) => [u!.id, u!.displayName]));
  rows.sort(
    (x, y) =>
      (ROLE_ORDER[x.role] ?? 3) - (ROLE_ORDER[y.role] ?? 3) ||
      (x.userEmail < y.userEmail ? -1 : x.userEmail > y.userEmail ? 1 : 0),
  );
  const members: MemberView[] = rows.map((r) => ({
    userId: r.userId,
    email: r.userEmail,
    displayName: names.get(r.userId) ?? null,
    role: r.role,
    quotaPerDay: r.quotaPerDay,
    usedToday: used.get(r.userId) ?? 0,
    isYou: r.userId === a.user.id,
  }));
  return c.json({ members });
});

async function targetMember(db: Reader, workspaceId: string, userId: string) {
  const row = isSafeId(userId)
    ? await db.get<WsMemberDoc>(C.wsMembers, wsMemberId(workspaceId, userId))
    : null;
  if (!row) throw new HttpError(404, 'not_found');
  return row;
}

/** Só o owner muda papéis (admin <-> member). Owner não é rebaixado nem criado por aqui. */
teamRoutes.patch(
  `${base}/members/:userId`,
  resolveWorkspace(),
  requireCompany,
  requireRole('owner'),
  async (c) => {
    const a = authOf(c);
    const ws = c.var.workspace;
    const { role } = await parseJson(c, changeRoleSchema);
    const userId = c.req.param('userId');
    const current = await targetMember(c.var.db, ws.id, userId);
    if (current.role === 'owner')
      throw new HttpError(409, 'owner_protected', 'The owner role cannot be changed');
    await writeLimit(c.var.db, a.user.id);
    await c.var.db.tx(async (t) => {
      const cur = await t.get<WsMemberDoc>(C.wsMembers, current.id);
      if (!cur) throw new HttpError(404, 'not_found');
      if (cur.role === 'owner')
        throw new HttpError(409, 'owner_protected', 'The owner role cannot be changed');
      t.update(C.wsMembers, cur.id, { role, updatedAt: Date.now() });
      auditInto(t, {
        action: 'member.role_change',
        actorUserId: a.user.id,
        workspaceId: ws.id,
        targetType: 'user',
        targetId: userId,
        metadata: { from: cur.role, to: role },
      });
    });
    return c.json({ userId, role });
  },
);

/** Remover: admin remove member; owner remove admin/member; qualquer não-owner pode sair. */
teamRoutes.delete(`${base}/members/:userId`, resolveWorkspace(), requireCompany, async (c) => {
  const a = authOf(c);
  const ws = c.var.workspace;
  const userId = c.req.param('userId');
  const self = userId === a.user.id;
  const target = await targetMember(c.var.db, ws.id, userId);
  if (target.role === 'owner')
    throw new HttpError(409, 'owner_protected', 'The owner cannot be removed');
  if (!self) {
    const allowed = ws.role === 'owner' || (ws.role === 'admin' && target.role === 'member');
    if (!allowed) throw new HttpError(403, 'forbidden', 'Insufficient role');
  }
  await writeLimit(c.var.db, a.user.id);
  await c.var.db.tx(async (t) => {
    const [cur, others, om] = await Promise.all([
      t.get<WsMemberDoc>(C.wsMembers, target.id),
      t.query<WsMemberDoc>(C.wsMembers, {
        where: [
          ['userId', '==', userId],
          ['organizationId', '==', ws.organizationId],
        ],
      }),
      t.get<OrgMemberDoc>(C.orgMembers, orgMemberId(ws.organizationId, userId)),
    ]);
    if (!cur) throw new HttpError(404, 'not_found');
    if (cur.role === 'owner')
      throw new HttpError(409, 'owner_protected', 'The owner cannot be removed');
    // A cota individual mora no próprio documento de participação: sai junto.
    t.delete(C.wsMembers, cur.id);
    // Sai também da organização se não restar nenhum workspace dela (nunca o owner da organização).
    const remaining = others.filter((o) => o.workspaceId !== ws.id);
    if (om && om.role !== 'owner' && remaining.length === 0) t.delete(C.orgMembers, om.id);
    auditInto(t, {
      action: 'member.remove',
      actorUserId: a.user.id,
      workspaceId: ws.id,
      targetType: 'user',
      targetId: userId,
      metadata: { self },
    });
  });
  return c.json({ removed: true });
});

/** Cota diária individual de execuções (valor `null` remove). */
teamRoutes.put(
  `${base}/members/:userId/quota`,
  resolveWorkspace(),
  requireCompany,
  requireRole('admin'),
  async (c) => {
    const a = authOf(c);
    const ws = c.var.workspace;
    const { executionsPerDay } = await parseJson(c, memberQuotaSchema);
    const userId = c.req.param('userId');
    const target = await targetMember(c.var.db, ws.id, userId);
    await writeLimit(c.var.db, a.user.id);
    const b = new WriteBatch().update(C.wsMembers, target.id, {
      quotaPerDay: executionsPerDay,
      updatedAt: Date.now(),
    });
    auditInto(b, {
      action: 'member.quota_set',
      actorUserId: a.user.id,
      workspaceId: ws.id,
      targetType: 'user',
      targetId: userId,
      metadata: { executionsPerDay },
    });
    await c.var.db.commit(b.writes);
    return c.json({ userId, quotaPerDay: executionsPerDay });
  },
);

// ------------------------------------------------------------- uso, histórico, biblioteca

teamRoutes.get(`${base}/usage`, resolveWorkspace(), requireCompany, async (c) => {
  const a = authOf(c);
  const ws = c.var.workspace;
  const db = c.var.db;
  const isAdmin = ws.role !== 'member';
  const [used, rows] = await Promise.all([usedTodayByUser(db, ws.id), membersOf(db, ws.id)]);
  rows.sort((x, y) => (x.userEmail < y.userEmail ? -1 : x.userEmail > y.userEmail ? 1 : 0));
  const body: WorkspaceUsage = {
    day: utcDay(),
    workspaceUsedToday: [...used.values()].reduce((x, y) => x + y, 0),
    workspaceLimitPerDay: PLATFORM_LIMITS.executionsPerWorkspacePerDay,
    // Membro comum vê só a própria linha; admin/owner veem todas.
    members: rows
      .filter((r) => isAdmin || r.userId === a.user.id)
      .map((r) => ({
        userId: r.userId,
        email: r.userEmail,
        usedToday: used.get(r.userId) ?? 0,
        quotaPerDay: r.quotaPerDay,
      })),
  };
  return c.json(body);
});

teamRoutes.get(
  `${base}/executions`,
  resolveWorkspace(),
  requireCompany,
  requireRole('admin'),
  async (c) => {
    const ws = c.var.workspace;
    const q = workspaceHistoryQuerySchema.safeParse(c.req.query());
    if (!q.success) throw new HttpError(400, 'validation_error', 'Invalid query');
    const where: Where[] = [['workspaceId', '==', ws.id]];
    if (q.data.userId) {
      if (!isSafeId(q.data.userId)) throw new HttpError(400, 'validation_error', 'Invalid query');
      where.push(['userId', '==', q.data.userId]);
    }
    if (q.data.status) where.push(['status', '==', q.data.status]);
    const pageSize = 20;
    const db = c.var.db;
    const [rows, total] = await Promise.all([
      db.query<ExecutionDoc>(C.executions, {
        where,
        orderBy: [['createdAt', 'desc']],
        limit: pageSize,
        offset: (q.data.page - 1) * pageSize,
      }),
      db.count(C.executions, where),
    ]);
    const executions: WorkspaceExecutionItem[] = rows.map((r) => ({
      id: r.id,
      agentName: r.agentName,
      status: r.status,
      userId: r.userId,
      userEmail: r.userEmail,
      createdAt: r.createdAt,
      finishedAt: r.finishedAt,
    }));
    return c.json({ executions, page: q.data.page, pageSize, total });
  },
);

/** Biblioteca: agentes do workspace + agentes públicos instalados por owner/admin (compartilhados). */
teamRoutes.get(`${base}/library`, resolveWorkspace(), async (c) => {
  const ws = c.var.workspace;
  if (ws.organizationKind !== 'company') return c.json({ items: [] satisfies LibraryItem[] });
  const db = c.var.db;
  const [own, installs, members] = await Promise.all([
    db.query<AgentDoc>(C.agents, {
      where: [
        ['visibility', '==', 'workspace'],
        ['workspaceId', '==', ws.id],
        ['status', '==', 'published'],
      ],
    }),
    db.query<InstallationDoc>(C.installations, {
      where: [
        ['workspaceId', '==', ws.id],
        ['status', '==', 'active'],
      ],
    }),
    membersOf(db, ws.id),
  ]);
  const admins = new Set(
    members.filter((m) => m.role === 'owner' || m.role === 'admin').map((m) => m.userId),
  );
  const sharedIds = [
    ...new Set(installs.filter((i) => admins.has(i.userId)).map((i) => i.agentId)),
  ];
  const shared = (await db.getMany<AgentDoc>(C.agents, sharedIds)).filter(
    (x): x is AgentDoc => Boolean(x) && isVisible(x!),
  );
  const rows = new Map<string, { agent: AgentDoc; source: LibraryItem['source'] }>();
  for (const agent of own.filter((x) => x.currentVersionId !== null)) {
    rows.set(agent.slug, { agent, source: 'workspace' });
  }
  for (const agent of shared)
    if (!rows.has(agent.slug)) rows.set(agent.slug, { agent, source: 'shared_install' });
  const list = [...rows.values()]
    .sort((x, y) => (x.agent.name < y.agent.name ? -1 : x.agent.name > y.agent.name ? 1 : 0))
    .slice(0, 50);
  const versions = await db.getMany<VersionDoc>(
    C.versions,
    list.map((r) => r.agent.currentVersionId!),
  );
  const items: LibraryItem[] = [];
  list.forEach((r, i) => {
    const v = runnableFrom(versions[i] ?? null);
    if (!v) return;
    const toolKeys = v.tools.map((t) => t.key);
    items.push({
      slug: r.agent.slug,
      name: r.agent.name,
      description: r.agent.description,
      source: r.source,
      toolKeys,
      limits: agentLimitsSchema.safeParse(v.limits).success ? v.limits : DEFAULT_LIMITS,
      requiresApproval: requiresApproval(toolKeys, v.limits),
      requiresAi: toolKeys.some((k) => getTool(k)?.requiresAi),
    });
  });
  return c.json({ items });
});
