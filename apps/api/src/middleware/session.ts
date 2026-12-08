import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { C, type SessionDoc, type UserDoc } from '../db/model';
import type { Reader, Store, Tx, WriteBatch } from '../db/store';
import type { AppEnv } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';

/** `__Host-` exige Secure, Path=/ e proíbe Domain: o cookie fica preso a este host. */
export const SESSION_COOKIE = '__Host-agenthub_session';
export const SESSION_TTL_MS = 14 * 24 * 3600 * 1000;
/** Rotação do token a cada hora de uso (limita a janela de um token roubado). */
export const ROTATE_AFTER_MS = 60 * 60 * 1000;
/** O token anterior segue válido por pouco tempo, para não deslogar requisições concorrentes. */
export const PREV_TOKEN_GRACE_MS = 60 * 1000;

export function setSessionCookie(c: Context<AppEnv>, token: string, expiresAtMs: number) {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    expires: new Date(expiresAtMs),
  });
}

export function clearSessionCookie(c: Context<AppEnv>) {
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true });
}

/**
 * Cria a sessão (o documento tem o id = SHA-256 do token; o token em si não é guardado) e devolve
 * o token em claro para o cookie. A escrita entra no lote/transação do chamador.
 */
export async function newSession(
  t: Tx | WriteBatch,
  userId: string,
  meta: { ipHash: string | null; userAgent: string | null },
) {
  const token = randomToken(32);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const hash = await sha256Hex(token);
  const doc: SessionDoc = {
    id: hash,
    sessionId: crypto.randomUUID(),
    userId,
    createdAt: now,
    rotatedAt: now,
    lastSeenAt: now,
    expiresAt,
    revokedAt: null,
    successorHash: null,
    graceUntil: null,
    ipHash: meta.ipHash,
    userAgent: meta.userAgent?.slice(0, 256) ?? null,
  };
  t.create(C.sessions, hash, doc);
  return { token, expiresAt, sessionId: doc.sessionId };
}

const usable = (s: SessionDoc, now: number) =>
  s.revokedAt === null &&
  s.expiresAt > now &&
  (s.successorHash === null || (s.graceUntil ?? 0) > now);

/** Revoga todos os documentos (atual e anteriores) de uma sessão. */
export async function revokeSession(db: Store, sessionId: string, now = Date.now()) {
  const docs = await db.query<SessionDoc>(C.sessions, { where: [['sessionId', '==', sessionId]] });
  await db.commit(
    docs
      .filter((d) => d.revokedAt === null)
      .map((d) => ({
        kind: 'update' as const,
        col: C.sessions,
        id: d.id,
        patch: { revokedAt: now },
      })),
  );
}

/** Sessões ainda não revogadas de um usuário (para encerrar tudo ao suspender). */
export const openSessionsOf = (db: Reader, userId: string) =>
  db.query<SessionDoc>(C.sessions, {
    where: [
      ['userId', '==', userId],
      ['revokedAt', '==', null],
    ],
  });

/**
 * Resolve a sessão a partir do cookie e popula c.var.auth (ou null). Não rejeita: quem exige
 * autenticação é `requireAuth`. Custa 2 leituras (sessão + usuário) e só escreve ao rotacionar.
 */
export const sessionMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set('auth', null);
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return next();

  const db = c.var.db;
  const now = Date.now();
  const hash = await sha256Hex(token);
  const s = await db.get<SessionDoc>(C.sessions, hash);
  const user = s && usable(s, now) ? await db.get<UserDoc>(C.users, s.userId) : null;

  if (!s || !user || user.status !== 'active') {
    // Cookie inválido, expirado, revogado ou usuário suspenso: limpa e segue como anônimo.
    clearSessionCookie(c);
    return next();
  }

  c.set('auth', {
    sessionId: s.sessionId,
    tokenHash: hash,
    user: {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      locale: user.locale ?? 'en',
      platformRole: user.platformRole,
    },
  });

  if (s.successorHash === null && now - s.rotatedAt > ROTATE_AFTER_MS) {
    const newToken = randomToken(32);
    const newHash = await sha256Hex(newToken);
    // Rotação otimista: só vale se ninguém rotacionou antes (relido dentro da transação).
    const rotated = await db.tx(async (t) => {
      const cur = await t.get<SessionDoc>(C.sessions, hash);
      if (!cur || cur.successorHash !== null || !usable(cur, now)) return false;
      t.create(C.sessions, newHash, {
        ...cur,
        id: newHash,
        rotatedAt: now,
        lastSeenAt: now,
        successorHash: null,
        graceUntil: null,
      });
      t.update(C.sessions, hash, { successorHash: newHash, graceUntil: now + PREV_TOKEN_GRACE_MS });
      return true;
    });
    if (rotated) {
      c.set('auth', { ...c.var.auth!, tokenHash: newHash });
      setSessionCookie(c, newToken, now + SESSION_TTL_MS);
    }
  }

  return next();
};
