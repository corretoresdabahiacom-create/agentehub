/**
 * Token OAuth 2.0 de service account (fluxo JWT bearer), só com WebCrypto: sem SDK do Google.
 * A chave privada vem do segredo FIREBASE_SERVICE_ACCOUNT (wrangler secret), nunca do código nem
 * do frontend (R3). O token fica em memória do isolate até perto de expirar (1 assinatura RSA por
 * hora por isolate, para caber no limite de CPU do Workers free).
 */
export interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
  token_uri?: string;
}

const SCOPE = 'https://www.googleapis.com/auth/datastore';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

export function parseServiceAccount(raw: string | undefined): ServiceAccount {
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT ausente');
  let sa: unknown;
  try {
    sa = JSON.parse(raw);
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT não é JSON válido');
  }
  const s = sa as Partial<ServiceAccount>;
  if (typeof s.client_email !== 'string' || typeof s.private_key !== 'string') {
    throw new Error('FIREBASE_SERVICE_ACCOUNT sem client_email/private_key');
  }
  return s as ServiceAccount;
}

const b64url = (bytes: ArrayBuffer | Uint8Array) => {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const b64urlJson = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));

function pemToDer(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\\n/g, '')
    .replace(/\s+/g, '');
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

export async function signJwt(sa: ServiceAccount, nowSec: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const head = b64urlJson({ alg: 'RS256', typ: 'JWT' });
  const claims = b64urlJson({
    iss: sa.client_email,
    scope: SCOPE,
    aud: sa.token_uri ?? DEFAULT_TOKEN_URI,
    iat: nowSec,
    exp: nowSec + 3600,
  });
  const input = `${head}.${claims}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(input));
  return `${input}.${b64url(sig)}`;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}
const cache = new Map<string, CachedToken>();

export async function accessToken(
  sa: ServiceAccount,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<string> {
  const hit = cache.get(sa.client_email);
  if (hit && hit.expiresAt - 300_000 > now) return hit.token;
  const assertion = await signJwt(sa, Math.floor(now / 1000));
  const res = await fetchImpl(sa.token_uri ?? DEFAULT_TOKEN_URI, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });
  if (!res.ok) throw new Error(`google_token_failed_${res.status}`);
  const body = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new Error('google_token_missing');
  cache.set(sa.client_email, {
    token: body.access_token,
    expiresAt: now + (body.expires_in ?? 3600) * 1000,
  });
  return body.access_token;
}

/** Só para testes: esquece tokens em cache. */
export function clearTokenCache(): void {
  cache.clear();
}
