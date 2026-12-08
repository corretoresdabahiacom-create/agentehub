import { C, type RateLimitDoc } from '../db/model';
import type { Store } from '../db/store';

/**
 * Rate limit de janela fixa no Firestore (coleção rate_limit_counters, um documento por chave e
 * janela). A transação LÊ o contador e só ESCREVE se ainda houver saldo: requisições já bloqueadas
 * custam 1 leitura e nenhuma escrita (escritas são o recurso mais escasso do plano gratuito:
 * 20.000/dia). Um atacante não consegue queimar escritas por trás de um bloqueio.
 * Limitação conhecida: o teto do próprio plano (Workers 100k req/dia, Firestore 50k leituras/dia)
 * pode ser esgotado por tráfego abusivo; isso não gera cobrança, só indisponibilidade.
 */
export interface RateLimitResult {
  allowed: boolean;
  /** Segundos até a janela atual terminar (para o header Retry-After). */
  retryAfterSec: number;
}

export const counterId = (key: string, windowStart: number) => `${key}@${windowStart}`;

export async function rateLimit(
  db: Store,
  key: string,
  limit: number,
  windowSec: number,
  nowMs = Date.now(),
): Promise<RateLimitResult> {
  const windowMs = windowSec * 1000;
  const windowStart = Math.floor(nowMs / windowMs) * windowMs;
  const retryAfterSec = Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000));
  const id = counterId(key, windowStart);

  const allowed = await db.tx(async (t) => {
    const cur = await t.get<RateLimitDoc>(C.rateLimits, id);
    const count = cur?.count ?? 0;
    if (count >= limit) return false;
    t.set(C.rateLimits, id, { id, key, windowStart, count: count + 1 });
    return true;
  });

  // Limpeza oportunista (~2% das chamadas) de janelas antigas, em lotes pequenos.
  if (Math.random() < 0.02) {
    try {
      const old = await db.query<RateLimitDoc>(C.rateLimits, {
        where: [['windowStart', '<', nowMs - 2 * 24 * 3600 * 1000]],
        orderBy: [['windowStart', 'asc']],
        limit: 50,
      });
      await db.commit(old.map((d) => ({ kind: 'delete' as const, col: C.rateLimits, id: d.id })));
    } catch (err) {
      console.error('rate_limit_cleanup_failed', err instanceof Error ? err.name : 'error');
    }
  }

  return { allowed, retryAfterSec };
}

/** Valor atual de um contador (painel admin). */
export async function counterValue(db: Store, key: string, windowSec: number, nowMs = Date.now()) {
  const windowMs = windowSec * 1000;
  const doc = await db.get<RateLimitDoc>(
    C.rateLimits,
    counterId(key, Math.floor(nowMs / windowMs) * windowMs),
  );
  return doc?.count ?? 0;
}
