import { attributeSignup } from '../lib/growth';
import { loginSchema, signupSchema, type MeResponse } from '@agenthub/shared';
import { Hono, type Context } from 'hono';
import { customAlphabet } from 'nanoid';
import {
  C,
  orgMemberId,
  uniqueId,
  wsMemberId,
  type OrganizationDoc,
  type OrgMemberDoc,
  type UserDoc,
  type WorkspaceDoc,
  type WsMemberDoc,
} from '../db/model';
import { AlreadyExistsError, WriteBatch } from '../db/store';
import type { AppEnv } from '../env';
import { audit, auditInto } from '../lib/audit';
import { flagEnabled } from '../lib/flags';
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from '../lib/crypto';
import { HttpError, parseJson } from '../lib/http';
import { loadMemberships } from '../lib/memberships';
import { rateLimit } from '../lib/rate-limit';
import { anonymize, clientIp } from '../lib/request';
import { turnstileState, verifyTurnstile } from '../lib/turnstile';
import { requireAuth } from '../middleware/authz';
import {
  clearSessionCookie,
  newSession,
  revokeSession,
  setSessionCookie,
} from '../middleware/session';

export const authRoutes = new Hono<AppEnv>();

const slugId = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 10);

// Limites por janela. Valores conservadores; globais vêm de variáveis (caps do free tier).
const SIGNUP_PER_IP = { limit: 5, windowSec: 3600 };
const LOGIN_PER_IP = { limit: 20, windowSec: 600 };
const LOGIN_PER_EMAIL = { limit: 10, windowSec: 600 };

/** Permite sobrescrever o limite por variável; valor inválido volta ao padrão seguro. */
function limitFrom(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
const DAY_SEC = 86400;

function requirePepper(c: Context<AppEnv>): string {
  const pepper = c.env.PASSWORD_PEPPER;
  // Falha fechada: sem pepper não há como criar nem verificar senhas com segurança.
  if (!pepper) throw new HttpError(503, 'auth_unavailable', 'Authentication is not configured');
  return pepper;
}

async function enforce(
  c: Context<AppEnv>,
  key: string,
  limit: number,
  windowSec: number,
  code = 'rate_limited',
) {
  const result = await rateLimit(c.var.db, key, limit, windowSec);
  if (!result.allowed) {
    throw new HttpError(429, code, 'Too many requests', undefined, {
      'Retry-After': String(result.retryAfterSec),
    });
  }
}

async function checkAntiBot(c: Context<AppEnv>, token: string | undefined) {
  if (turnstileState(c.env) === 'not_configured') {
    throw new HttpError(503, 'antibot_unavailable', 'Anti-bot verification is not configured');
  }
  const result = await verifyTurnstile(c.env, token, clientIp(c));
  if (!result.ok) {
    if (result.reason === 'unavailable') {
      throw new HttpError(503, 'antibot_unavailable', 'Anti-bot verification is unavailable');
    }
    throw new HttpError(400, 'antibot_failed', 'Anti-bot verification failed');
  }
}

function numberVar(value: string, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ------------------------------------------------------------------ cadastro

authRoutes.post('/signup', async (c) => {
  const pepper = requirePepper(c);
  const db = c.var.db;
  const input = await parseJson(c, signupSchema);

  if (c.env.SIGNUP_OPEN !== 'true' || !(await flagEnabled(db, 'signup_open', false))) {
    throw new HttpError(503, 'signup_closed', 'Sign-up is currently closed');
  }

  const ip = clientIp(c);
  const ipHash = ip ? await anonymize(c, 'ip', ip) : null;

  // Ordem deliberada: barato (limites) -> externo (Turnstile) -> caro (PBKDF2).
  await enforce(
    c,
    `signup:ip:${ipHash ?? 'unknown'}`,
    limitFrom(c.env.SIGNUP_PER_IP_PER_HOUR, SIGNUP_PER_IP.limit),
    SIGNUP_PER_IP.windowSec,
  );
  await enforce(
    c,
    'global:signup',
    numberVar(c.env.GLOBAL_SIGNUPS_PER_DAY, 1000),
    DAY_SEC,
    'capacity_reached',
  );
  await checkAntiBot(c, input.turnstileToken);

  if (await db.get(C.uniques, uniqueId('email', input.email))) {
    throw new HttpError(409, 'email_taken', 'Email already registered');
  }

  const passwordHash = await hashPassword(input.password, pepper);

  const now = Date.now();
  const userId = crypto.randomUUID();
  const organizationId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  const displayName = input.displayName ?? input.email.split('@')[0] ?? 'user';

  const user: UserDoc = {
    id: userId,
    email: input.email,
    passwordHash,
    platformRole: 'user',
    status: 'active',
    emailVerifiedAt: null,
    lastLoginAt: null,
    createdAt: now,
    updatedAt: now,
    displayName,
    locale: input.locale,
    bio: null,
    handle: null,
    profilePublic: false,
  };
  const org: OrganizationDoc = {
    id: organizationId,
    name: displayName,
    slug: `u-${slugId()}`,
    kind: 'personal',
    ownerUserId: userId,
    createdAt: now,
    updatedAt: now,
  };
  const orgMember: OrgMemberDoc = {
    id: orgMemberId(organizationId, userId),
    organizationId,
    userId,
    role: 'owner',
    createdAt: now,
    updatedAt: now,
  };
  const ws: WorkspaceDoc = {
    id: workspaceId,
    organizationId,
    organizationName: displayName,
    organizationKind: 'personal',
    name: 'Personal',
    slug: 'personal',
    createdAt: now,
    updatedAt: now,
  };
  const wsMember: WsMemberDoc = {
    id: wsMemberId(workspaceId, userId),
    workspaceId,
    userId,
    userEmail: input.email,
    role: 'owner',
    workspaceName: ws.name,
    workspaceCreatedAt: now,
    organizationId,
    organizationName: displayName,
    organizationKind: 'personal',
    quotaPerDay: null,
    createdAt: now,
    updatedAt: now,
  };

  // Um único commit: ou cria tudo, ou nada. A trava de e-mail garante unicidade sob concorrência.
  const batch = new WriteBatch()
    .create(C.uniques, uniqueId('email', input.email), {
      id: uniqueId('email', input.email),
      ref: userId,
      createdAt: now,
    })
    .create(C.users, userId, user)
    .create(C.organizations, organizationId, org)
    .create(C.orgMembers, orgMember.id, orgMember)
    .create(C.workspaces, workspaceId, ws)
    .create(C.wsMembers, wsMember.id, wsMember);
  const session = await newSession(batch, userId, {
    ipHash,
    userAgent: c.req.header('user-agent') ?? null,
  });
  auditInto(batch, {
    action: 'auth.signup',
    actorUserId: userId,
    workspaceId,
    ipHash,
    metadata: { locale: input.locale },
  });
  try {
    await db.commit(batch.writes);
  } catch (err) {
    if (err instanceof AlreadyExistsError) {
      throw new HttpError(409, 'email_taken', 'Email already registered');
    }
    throw err;
  }

  await attributeSignup(db, userId, input.referralCode);
  setSessionCookie(c, session.token, session.expiresAt);
  const body: MeResponse = {
    user: {
      id: userId,
      email: input.email,
      displayName,
      locale: input.locale,
      platformRole: 'user',
    },
    memberships: [
      {
        organizationId,
        organizationName: displayName,
        organizationKind: 'personal',
        workspaceId,
        workspaceName: ws.name,
        role: 'owner',
      },
    ],
  };
  return c.json(body, 201);
});

// --------------------------------------------------------------------- login

authRoutes.post('/login', async (c) => {
  const pepper = requirePepper(c);
  const db = c.var.db;
  const input = await parseJson(c, loginSchema);

  const ip = clientIp(c);
  const ipHash = ip ? await anonymize(c, 'ip', ip) : null;
  const emailKey = await anonymize(c, 'email', input.email);

  await enforce(
    c,
    `login:ip:${ipHash ?? 'unknown'}`,
    limitFrom(c.env.LOGIN_PER_IP_PER_10MIN, LOGIN_PER_IP.limit),
    LOGIN_PER_IP.windowSec,
  );
  await enforce(
    c,
    `login:email:${emailKey}`,
    limitFrom(c.env.LOGIN_PER_EMAIL_PER_10MIN, LOGIN_PER_EMAIL.limit),
    LOGIN_PER_EMAIL.windowSec,
  );
  await enforce(
    c,
    'global:login',
    numberVar(c.env.GLOBAL_LOGINS_PER_DAY, 5000),
    DAY_SEC,
    'capacity_reached',
  );
  await checkAntiBot(c, input.turnstileToken);

  const [user] = await db.query<UserDoc>(C.users, {
    where: [['email', '==', input.email]],
    limit: 1,
  });

  // Sempre executa um PBKDF2, existindo a conta ou não, para não revelar contas pelo tempo.
  const valid = await verifyPassword(
    input.password,
    user?.passwordHash ?? DUMMY_PASSWORD_HASH,
    pepper,
  );

  if (!user || !valid || user.status !== 'active') {
    // Resposta idêntica para e-mail inexistente, senha errada e conta suspensa.
    await audit(db, {
      action: 'auth.login_failed',
      actorUserId: user?.id ?? null,
      ipHash,
    });
    throw new HttpError(401, 'invalid_credentials', 'Invalid email or password');
  }

  const now = Date.now();
  const batch = new WriteBatch().update(C.users, user.id, { lastLoginAt: now, updatedAt: now });
  const session = await newSession(batch, user.id, {
    ipHash,
    userAgent: c.req.header('user-agent') ?? null,
  });
  auditInto(batch, { action: 'auth.login', actorUserId: user.id, ipHash });
  await db.commit(batch.writes);

  setSessionCookie(c, session.token, session.expiresAt);
  const locale = user.locale ?? 'en';
  const body: MeResponse = {
    user: {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      locale,
      platformRole: user.platformRole,
    },
    memberships: await loadMemberships(db, user.id),
  };
  return c.json(body);
});

// -------------------------------------------------------------------- logout

authRoutes.post('/logout', async (c) => {
  const auth = c.var.auth;
  if (auth) {
    const ip = clientIp(c);
    await revokeSession(c.var.db, auth.sessionId);
    await audit(c.var.db, {
      action: 'auth.logout',
      actorUserId: auth.user.id,
      ipHash: ip ? await anonymize(c, 'ip', ip) : null,
    });
  }
  clearSessionCookie(c);
  return c.body(null, 204);
});

// ------------------------------------------------------------------------ me

authRoutes.get('/me', requireAuth, async (c) => {
  const auth = c.var.auth;
  if (!auth) throw new Error('unreachable');
  const body: MeResponse = {
    user: auth.user,
    memberships: await loadMemberships(c.var.db, auth.user.id),
  };
  return c.json(body);
});
