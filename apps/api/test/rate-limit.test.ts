import { describe, expect, it } from 'vitest';
import { rateLimit } from '../src/lib/rate-limit';
import { C, type RateLimitDoc } from '../src/db/model';
import { findDocs, store } from './helpers';

const db = store;

const key = () => `test:${crypto.randomUUID()}`;
const NOW = Date.UTC(2026, 10, 9, 12, 0, 0);

async function countOf(k: string): Promise<number> {
  return findDocs<RateLimitDoc>(C.rateLimits, (d) => d.key === k).reduce((n, d) => n + d.count, 0);
}

describe('rateLimit (janela fixa no Firestore)', () => {
  it('permite até o limite e bloqueia depois', async () => {
    const k = key();
    const results = [];
    for (let i = 0; i < 5; i++) results.push((await rateLimit(db(), k, 3, 60, NOW)).allowed);
    expect(results).toEqual([true, true, true, false, false]);
  });

  it('requisições bloqueadas NÃO escrevem (não queimam o orçamento de escritas do Firestore)', async () => {
    const k = key();
    for (let i = 0; i < 10; i++) await rateLimit(db(), k, 2, 60, NOW);
    expect(await countOf(k)).toBe(2);
    // e cada bloqueio custa só a leitura: nenhuma escrita a mais
    const before = store().stats.writes;
    await rateLimit(db(), k, 2, 60, NOW);
    expect(store().stats.writes).toBe(before);
  });

  it('janelas diferentes têm contadores independentes', async () => {
    const k = key();
    expect((await rateLimit(db(), k, 1, 60, NOW)).allowed).toBe(true);
    expect((await rateLimit(db(), k, 1, 60, NOW)).allowed).toBe(false);
    expect((await rateLimit(db(), k, 1, 60, NOW + 61_000)).allowed).toBe(true);
  });

  it('chaves diferentes não interferem', async () => {
    const a = key();
    const b = key();
    expect((await rateLimit(db(), a, 1, 60, NOW)).allowed).toBe(true);
    expect((await rateLimit(db(), b, 1, 60, NOW)).allowed).toBe(true);
  });

  it('informa Retry-After coerente com o fim da janela', async () => {
    const k = key();
    const r = await rateLimit(db(), k, 1, 60, NOW + 20_000); // 20s dentro da janela de 60s
    expect(r.retryAfterSec).toBe(40);
  });
});
