import { beforeEach, describe, expect, it } from 'vitest';
import {
  decodeFields,
  encodeFields,
  encodeQuery,
  encodeValue,
  encodeWrite,
} from '../src/db/firestore-codec';
import { FirestoreStore } from '../src/db/firestore-store';
import { clearTokenCache, signJwt, type ServiceAccount } from '../src/db/google-auth';
import { AlreadyExistsError, DELETE_FIELD, inc, QuotaExceededError } from '../src/db/store';

/**
 * O backend de produção fala com a API REST do Firestore. Este ambiente de teste não tem rede,
 * então o `fetch` é simulado: os testes fixam o FORMATO exato das requisições (documentado em
 * https://firebase.google.com/docs/firestore/reference/rest) e o tratamento das respostas.
 */

async function testAccount(): Promise<{ sa: ServiceAccount; publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer,
  );
  let bin = '';
  for (const b of der) bin += String.fromCharCode(b);
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(bin).replace(/(.{64})/g, '$1\n')}\n-----END PRIVATE KEY-----\n`;
  return {
    sa: { client_email: 'svc@test-project.iam.gserviceaccount.com', private_key: pem },
    publicKey: pair.publicKey,
  };
}

interface Seen {
  url: string;
  method: string;
  body: unknown;
  auth: string | null;
}

function fakeFetch(handler: (s: Seen) => { status?: number; body: unknown }) {
  const seen: Seen[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body
      ? url.includes('oauth2')
        ? String(init.body)
        : JSON.parse(String(init.body))
      : null;
    const s: Seen = {
      url,
      method: init?.method ?? 'GET',
      body,
      auth: new Headers(init?.headers).get('authorization'),
    };
    seen.push(s);
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      return Response.json({ access_token: 'ya29.test', expires_in: 3600 });
    }
    const r = handler(s);
    return Response.json(r.body, { status: r.status ?? 200 });
  }) as typeof fetch;
  return { impl, seen };
}

const BASE = 'https://firestore.googleapis.com/v1/projects/p1/databases/(default)/documents';

beforeEach(() => clearTokenCache());

describe('codec de valores', () => {
  it('ida e volta preserva tipos (inteiro, double, null, bool, listas e mapas)', () => {
    const data = { i: 42, d: 1.5, s: 'x', n: null, b: true, a: [1, 'y'], m: { k: [{ z: 0 }] } };
    const enc = encodeFields(data);
    expect(enc['i']).toEqual({ integerValue: '42' });
    expect(enc['d']).toEqual({ doubleValue: 1.5 });
    expect(enc['n']).toEqual({ nullValue: null });
    expect(decodeFields(enc)).toEqual(data);
    expect(encodeValue([])).toEqual({ arrayValue: { values: [] } });
  });

  it('consulta: igualdade a null vira IS_NULL; vários filtros viram AND; ordenação e paginação', () => {
    const q = encodeQuery('agents', {
      where: [
        ['status', '==', 'published'],
        ['workspaceId', '==', null],
      ],
      orderBy: [['createdAt', 'desc']],
      limit: 10,
      offset: 20,
    });
    expect(q).toEqual({
      from: [{ collectionId: 'agents' }],
      where: {
        compositeFilter: {
          op: 'AND',
          filters: [
            {
              fieldFilter: {
                field: { fieldPath: 'status' },
                op: 'EQUAL',
                value: { stringValue: 'published' },
              },
            },
            { unaryFilter: { op: 'IS_NULL', field: { fieldPath: 'workspaceId' } } },
          ],
        },
      },
      orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }],
      offset: 20,
      limit: 10,
    });
  });

  it('escritas: create exige inexistência; update exige existência; merge com incremento e remoção', () => {
    const name = (c: string, id: string) => `projects/p1/databases/(default)/documents/${c}/${id}`;
    expect(encodeWrite(name, { kind: 'create', col: 'u', id: '1', data: { a: 1 } })).toEqual({
      update: { name: name('u', '1'), fields: { a: { integerValue: '1' } } },
      currentDocument: { exists: false },
    });
    expect(
      encodeWrite(name, {
        kind: 'update',
        col: 'u',
        id: '1',
        patch: { a: 'x', n: inc(2), gone: DELETE_FIELD },
      }),
    ).toEqual({
      update: { name: name('u', '1'), fields: { a: { stringValue: 'x' } } },
      updateMask: { fieldPaths: ['a', 'gone'] },
      updateTransforms: [{ fieldPath: 'n', increment: { integerValue: '2' } }],
      currentDocument: { exists: true },
    });
    const merge = encodeWrite(name, { kind: 'merge', col: 'u', id: '1', patch: { a: 1 } });
    expect(merge).not.toHaveProperty('currentDocument');
    expect(encodeWrite(name, { kind: 'delete', col: 'u', id: '1' })).toEqual({
      delete: name('u', '1'),
    });
  });
});

describe('autenticação de service account (JWT RS256 só com WebCrypto)', () => {
  it('assina um JWT verificável com escopo do Datastore e validade de 1h', async () => {
    const { sa, publicKey } = await testAccount();
    const jwt = await signJwt(sa, 1_700_000_000);
    const [h, c, sig] = jwt.split('.');
    const dec = (x: string) => JSON.parse(atob(x.replace(/-/g, '+').replace(/_/g, '/')));
    expect(dec(h!)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(dec(c!)).toEqual({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });
    const raw = Uint8Array.from(atob(sig!.replace(/-/g, '+').replace(/_/g, '/')), (ch) =>
      ch.charCodeAt(0),
    );
    const ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      publicKey,
      raw,
      new TextEncoder().encode(`${h}.${c}`),
    );
    expect(ok).toBe(true);
  });
});

describe('FirestoreStore (REST)', () => {
  it('get: 404 vira null; documento encontrado é decodificado; usa Bearer', async () => {
    const { sa } = await testAccount();
    const { impl, seen } = fakeFetch((s) =>
      s.url.endsWith('/users/missing')
        ? { status: 404, body: { error: { status: 'NOT_FOUND', message: 'nope' } } }
        : { body: { name: 'x', fields: { id: { stringValue: 'u1' }, n: { integerValue: '3' } } } },
    );
    const store = new FirestoreStore('p1', sa, impl);
    expect(await store.get('users', 'missing')).toBeNull();
    expect(await store.get('users', 'u1')).toEqual({ id: 'u1', n: 3 });
    const fsCalls = seen.filter((s) => s.url.startsWith(BASE));
    expect(fsCalls.every((s) => s.auth === 'Bearer ya29.test')).toBe(true);
    // o token é reutilizado (1 assinatura por isolate)
    expect(seen.filter((s) => s.url.includes('oauth2')).length).toBe(1);
  });

  it('query e count usam runQuery/runAggregationQuery', async () => {
    const { sa } = await testAccount();
    const { impl, seen } = fakeFetch((s) =>
      s.url.endsWith(':runQuery')
        ? {
            body: [
              { document: { name: 'n', fields: { id: { stringValue: 'a' } } } },
              { readTime: 't' },
            ],
          }
        : { body: [{ result: { aggregateFields: { n: { integerValue: '7' } } } }] },
    );
    const store = new FirestoreStore('p1', sa, impl);
    expect(await store.query('agents', { where: [['slug', '==', 'x']], limit: 1 })).toEqual([
      { id: 'a' },
    ]);
    expect(await store.count('agents', [['status', '==', 'published']])).toBe(7);
    const agg = seen.find((s) => s.url.endsWith(':runAggregationQuery'))!.body as {
      structuredAggregationQuery: { aggregations: unknown[] };
    };
    expect(agg.structuredAggregationQuery.aggregations).toEqual([{ alias: 'n', count: {} }]);
  });

  it('transação: lê com o id da transação, faz commit com ele e repete em ABORTED', async () => {
    const { sa } = await testAccount();
    let commits = 0;
    const { impl, seen } = fakeFetch((s) => {
      if (s.url.endsWith(':beginTransaction')) return { body: { transaction: `tx${seen.length}` } };
      if (s.url.endsWith(':commit')) {
        commits++;
        return commits === 1
          ? { status: 409, body: { error: { status: 'ABORTED', message: 'contention' } } }
          : { body: { writeResults: [{}] } };
      }
      return {
        body: { name: 'n', fields: { id: { stringValue: 'c' }, v: { integerValue: '1' } } },
      };
    });
    const store = new FirestoreStore('p1', sa, impl);
    const out = await store.tx(async (t) => {
      const cur = await t.get<{ id: string; v: number }>('counters', 'c');
      t.update('counters', 'c', { v: (cur?.v ?? 0) + 1 });
      return 'done';
    });
    expect(out).toBe('done');
    expect(commits).toBe(2);
    const begins = seen.filter((s) => s.url.endsWith(':beginTransaction'));
    expect(begins[1]!.body).toEqual({
      options: { readWrite: { retryTransaction: expect.any(String) } },
    });
    const read = seen.find((s) => s.url.includes('/counters/c?transaction='));
    expect(read).toBeTruthy();
    const commit = seen.filter((s) => s.url.endsWith(':commit')).at(-1)!.body as {
      transaction: string;
      writes: unknown[];
    };
    expect(commit.transaction).toBeTruthy();
    expect(commit.writes).toHaveLength(1);
  });

  it('ALREADY_EXISTS vira AlreadyExistsError; RESOURCE_EXHAUSTED vira QuotaExceededError', async () => {
    const { sa } = await testAccount();
    let mode = 'exists';
    const { impl } = fakeFetch(() =>
      mode === 'exists'
        ? { status: 409, body: { error: { status: 'ALREADY_EXISTS', message: 'dup' } } }
        : { status: 429, body: { error: { status: 'RESOURCE_EXHAUSTED', message: 'quota' } } },
    );
    const store = new FirestoreStore('p1', sa, impl);
    await expect(
      store.commit([{ kind: 'create', col: 'u', id: '1', data: { id: '1' } }]),
    ).rejects.toBeInstanceOf(AlreadyExistsError);
    mode = 'quota';
    await expect(store.get('u', '1')).rejects.toBeInstanceOf(QuotaExceededError);
  });
});
