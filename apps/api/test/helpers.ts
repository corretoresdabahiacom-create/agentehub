import { env as workerEnv } from 'cloudflare:workers';
import app from '../src/index';
import type { Bindings } from '../src/env';
import { memoryStore } from '../src/db';
import type { MemoryStore } from '../src/db/memory-store';
import {
  C,
  wsMemberId,
  type RateLimitDoc,
  type SessionDoc,
  type UserDoc,
  type WorkspaceDoc,
  type WsMemberDoc,
} from '../src/db/model';
import type { Data, Patch } from '../src/db/store';
import { SESSION_COOKIE } from '../src/middleware/session';

const base = workerEnv as unknown as Bindings;

/** Ambiente "produção-like": Turnstile obrigatório (chaves geradas pelo vitest.config). */
export const enforcedEnv = (): Bindings => ({ ...base });

/** Ambiente de desenvolvimento com anti-bot desligado explicitamente (único modo permitido). */
export const devEnv = (): Bindings => ({
  ...base,
  ENVIRONMENT: 'development',
  TURNSTILE_MODE: 'disabled_dev',
});

/** Store em memória usado pela API nos testes (mesma instância do Worker de teste). */
export const store = (): MemoryStore => memoryStore();

/** Primeiro documento de `col` que satisfaz `pred` (varredura em memória: só para testes). */
export function findDoc<T extends Data>(col: string, pred: (d: T) => boolean): T | undefined {
  return (store().dump(col) as T[]).find(pred);
}
export function findDocs<T extends Data>(col: string, pred: (d: T) => boolean = () => true): T[] {
  return (store().dump(col) as T[]).filter(pred);
}
/** Aplica um patch direto no documento (fixture), sem passar pela API. */
export async function patchDoc(col: string, id: string, patch: Patch): Promise<void> {
  await store().commit([{ kind: 'update', col, id, patch }]);
}
export async function userByEmail(email: string): Promise<UserDoc> {
  const u = findDoc<UserDoc>(C.users, (x) => x.email === email);
  if (!u) throw new Error(`user not found: ${email}`);
  return u;
}

let counter = 0;
/** IP único por chamada: isola contadores de rate limit entre testes. */
export const uniqueIp = () =>
  `10.${(counter >> 16) & 255}.${(counter >> 8) & 255}.${counter++ & 255}`;
export const uniqueEmail = () => `user-${crypto.randomUUID()}@example.test`;
export const STRONG_PASSWORD = 'correct horse battery staple 42';

export interface CallOptions {
  method?: string;
  body?: unknown;
  cookie?: string;
  ip?: string;
  headers?: Record<string, string>;
  env?: Bindings;
  /** `false` omite o Origin (para testar CSRF). */
  origin?: string | false;
}

export async function call(path: string, opts: CallOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
  if (opts.body !== undefined && !headers['content-type'])
    headers['content-type'] = 'application/json';
  if (opts.origin !== false) headers['origin'] = opts.origin ?? 'http://localhost';
  if (opts.cookie) headers['cookie'] = opts.cookie;
  headers['cf-connecting-ip'] = opts.ip ?? uniqueIp();
  const body =
    opts.body === undefined
      ? undefined
      : typeof opts.body === 'string'
        ? opts.body
        : JSON.stringify(opts.body);
  return app.request(path, { method, headers, body }, opts.env ?? devEnv());
}

/** Todos os Set-Cookie da resposta. */
export function setCookies(res: Response): string[] {
  return res.headers.getSetCookie();
}

/** Extrai `nome=valor` do cookie de sessão a partir dos Set-Cookie (ou null). */
export function sessionCookieOf(res: Response): string | null {
  const raw = setCookies(res).find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return raw ? (raw.split(';')[0] ?? null) : null;
}

export function rawSessionSetCookie(res: Response): string | undefined {
  return setCookies(res).find((c) => c.startsWith(`${SESSION_COOKIE}=`));
}

export async function signup(
  over: { email?: string; password?: string; ip?: string; referralCode?: string } = {},
) {
  const email = over.email ?? uniqueEmail();
  const ip = over.ip ?? uniqueIp();
  const res = await call('/api/auth/signup', {
    body: {
      email,
      password: over.password ?? STRONG_PASSWORD,
      displayName: 'Tester',
      referralCode: over.referralCode,
    },
    ip,
  });
  return { res, email, ip, cookie: sessionCookieOf(res) };
}

/** Inclui um membro direto no banco (fixture), com os dados repetidos do workspace. */
export async function addMemberDirect(
  workspaceId: string,
  userId: string,
  role: 'owner' | 'admin' | 'member' = 'member',
): Promise<void> {
  const ws = findDoc<WorkspaceDoc>(C.workspaces, (w) => w.id === workspaceId);
  const user = findDoc<UserDoc>(C.users, (u) => u.id === userId);
  if (!ws || !user) throw new Error('workspace/usuário inexistente');
  const now = Date.now();
  const doc: WsMemberDoc = {
    id: wsMemberId(workspaceId, userId),
    workspaceId,
    userId,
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
  };
  await store().commit([{ kind: 'create', col: C.wsMembers, id: doc.id, data: doc }]);
}
export const memberDocId = wsMemberId;

/** Altera os documentos de sessão de um usuário (fixture de expiração/rotação). */
export async function patchSessions(
  userId: string,
  patch: Patch,
  only: (d: SessionDoc) => boolean = () => true,
): Promise<void> {
  const docs = findDocs<SessionDoc>(C.sessions, (d) => d.userId === userId && only(d));
  await store().commit(
    docs.map((d) => ({ kind: 'update' as const, col: C.sessions, id: d.id, patch })),
  );
}

/** Apaga as janelas de um contador de rate limit (fixture). */
export async function clearCounter(key: string): Promise<void> {
  const docs = findDocs<RateLimitDoc>(C.rateLimits, (d) => d.key === key);
  await store().commit(docs.map((d) => ({ kind: 'delete' as const, col: C.rateLimits, id: d.id })));
}
