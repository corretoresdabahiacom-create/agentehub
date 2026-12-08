import { describe, expect, it } from 'vitest';
import { QueryShapeError } from '../src/db/indexes';
import { MemoryStore } from '../src/db/memory-store';
import { C, type FlagDoc, type SettingDoc } from '../src/db/model';
import { AlreadyExistsError, inc, NotFoundError, DELETE_FIELD } from '../src/db/store';
import { call, findDoc, signup, STRONG_PASSWORD, userByEmail } from './helpers';

/**
 * O Firestore não tem CHECK, FK nem UNIQUE: as garantias que o SQLite dava passam a ser da camada
 * de dados (pré-condições, transações, travas de unicidade) e da aplicação (validação Zod). Estes
 * testes fixam essas garantias e as regras do Firestore que o MemoryStore imita.
 */
const fresh = () => new MemoryStore({ strictIndexes: true });

describe('configuração inicial (seed)', () => {
  it('monetization_enabled existe e está DESLIGADA (R7)', () => {
    expect(findDoc<FlagDoc>(C.flags, (f) => f.key === 'monetization_enabled')?.enabled).toBe(false);
  });
  it('configurações de marca existem (editáveis no painel admin)', () => {
    const row = findDoc<SettingDoc>(C.settings, (d) => d.key === 'brand.name');
    expect(JSON.parse(row?.valueJson ?? 'null')).toBe('AI AgentHub');
  });
});

describe('garantias da camada de dados', () => {
  it('create com pré-condição: o segundo create do mesmo id falha (unicidade)', async () => {
    const s = fresh();
    await s.commit([{ kind: 'create', col: 'x', id: 'a', data: { id: 'a', v: 1 } }]);
    await expect(
      s.commit([{ kind: 'create', col: 'x', id: 'a', data: { id: 'a', v: 2 } }]),
    ).rejects.toBeInstanceOf(AlreadyExistsError);
    expect((await s.get('x', 'a'))?.['v']).toBe(1);
  });

  it('update exige documento existente; merge cria; incremento e remoção de campo', async () => {
    const s = fresh();
    await expect(
      s.commit([{ kind: 'update', col: 'x', id: 'nope', patch: { v: 1 } }]),
    ).rejects.toBeInstanceOf(NotFoundError);
    await s.commit([{ kind: 'merge', col: 'x', id: 'c', patch: { id: 'c', n: inc(2), tmp: 'y' } }]);
    await s.commit([{ kind: 'merge', col: 'x', id: 'c', patch: { n: inc(3), tmp: DELETE_FIELD } }]);
    expect(await s.get('x', 'c')).toEqual({ id: 'c', n: 5 });
  });

  it('commit é tudo-ou-nada: uma pré-condição falha => nada é gravado', async () => {
    const s = fresh();
    await s.commit([{ kind: 'create', col: 'x', id: 'taken', data: { id: 'taken' } }]);
    await expect(
      s.commit([
        { kind: 'create', col: 'x', id: 'new', data: { id: 'new' } },
        { kind: 'create', col: 'x', id: 'taken', data: { id: 'taken' } },
      ]),
    ).rejects.toBeInstanceOf(AlreadyExistsError);
    expect(await s.get('x', 'new')).toBeNull();
  });

  it('erro dentro da transação não grava nada', async () => {
    const s = fresh();
    await expect(
      s.tx(async (t) => {
        t.create('x', 'a', { id: 'a' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await s.get('x', 'a')).toBeNull();
  });

  it('transações concorrentes no mesmo documento não perdem atualização', async () => {
    const s = fresh();
    await s.commit([{ kind: 'create', col: 'x', id: 'n', data: { id: 'n', v: 0 } }]);
    const bump = () =>
      s.tx(async (t) => {
        const cur = await t.get<{ id: string; v: number }>('x', 'n');
        await new Promise((r) => setTimeout(r, 1));
        t.set('x', 'n', { id: 'n', v: (cur?.v ?? 0) + 1 });
      });
    await Promise.all([bump(), bump(), bump()]);
    expect((await s.get('x', 'n'))?.['v']).toBe(3);
  });

  it('recusa o que o Firestore recusa: undefined, NaN, id com barra, mesmo doc 2x, >1 MiB', async () => {
    const s = fresh();
    const bad = (data: Record<string, unknown>, id = 'a') =>
      s.commit([{ kind: 'set', col: 'x', id, data: data as never }]);
    await expect(bad({ v: undefined })).rejects.toThrow();
    await expect(bad({ v: Number.NaN })).rejects.toThrow();
    await expect(bad({ 'a.b': 1 })).rejects.toThrow();
    await expect(bad({ v: 1 }, 'a/b')).rejects.toThrow();
    await expect(bad({ v: 'x'.repeat(1_100_000) })).rejects.toThrow(/too large/);
    await expect(
      s.commit([
        { kind: 'set', col: 'x', id: 'd', data: { id: 'd' } },
        { kind: 'set', col: 'x', id: 'd', data: { id: 'd' } },
      ]),
    ).rejects.toThrow(/twice/);
  });
});

describe('semântica de consulta do Firestore (imitada pelo MemoryStore)', () => {
  const seedRows = async (s: MemoryStore) =>
    s.commit([
      { kind: 'set', col: 'r', id: 'a', data: { id: 'a', n: 2, tag: null } },
      { kind: 'set', col: 'r', id: 'b', data: { id: 'b', n: 1, tag: 'x' } },
      { kind: 'set', col: 'r', id: 'c', data: { id: 'c', tag: 'y' } },
    ]);

  it('ordenação exclui documentos sem o campo; != exclui null e ausentes', async () => {
    const s = fresh();
    await seedRows(s);
    expect((await s.query('r', { orderBy: [['n', 'asc']] })).map((d) => d['id'])).toEqual([
      'b',
      'a',
    ]);
    expect((await s.query('r', { where: [['tag', '!=', 'x']] })).map((d) => d['id'])).toEqual([
      'c',
    ]);
    expect((await s.query('r', { where: [['tag', '==', null]] })).map((d) => d['id'])).toEqual([
      'a',
    ]);
  });

  it('consulta que exige índice composto não publicado falha (como em produção)', async () => {
    const s = fresh();
    await seedRows(s);
    await expect(
      s.query('r', {
        where: [['tag', '==', 'x']],
        orderBy: [['n', 'desc']],
      }),
    ).rejects.toBeInstanceOf(QueryShapeError);
    await expect(
      s.query('r', {
        where: [
          ['n', '>', 0],
          ['tag', '>', 'a'],
        ],
      }),
    ).rejects.toBeInstanceOf(QueryShapeError);
  });
});

describe('invariantes garantidas pela aplicação', () => {
  it('e-mail é único (a trava vence até em cadastros simultâneos)', async () => {
    const email = `dup-${crypto.randomUUID()}@example.test`;
    const body = { email, password: STRONG_PASSWORD };
    const results = await Promise.all([
      call('/api/auth/signup', { body }),
      call('/api/auth/signup', { body }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('e-mail é guardado em minúsculas', async () => {
    const email = `Mixed-${crypto.randomUUID()}@Example.TEST`;
    const r = await call('/api/auth/signup', { body: { email, password: STRONG_PASSWORD } });
    expect(r.status).toBe(201);
    expect((await userByEmail(email.toLowerCase())).email).toBe(email.toLowerCase());
  });

  it('papel de plataforma e estado não vêm do cliente', async () => {
    const { email } = await signup();
    const u = await userByEmail(email);
    expect(u.platformRole).toBe('user');
    expect(u.status).toBe('active');
  });
});
