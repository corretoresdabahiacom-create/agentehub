import { REFERRAL_CODE_RE } from '@agenthub/shared';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I (legível)

export function newReferralCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
}

/**
 * Liga uma conta recém-criada ao indicador. Código inválido/inexistente é ignorado em silêncio
 * (não revela quais códigos existem). Sem créditos: só registra a atribuição.
 */
export async function attributeSignup(
  db: D1Database,
  newUserId: string,
  rawCode: string | undefined,
): Promise<void> {
  const code = rawCode?.trim().toUpperCase();
  if (!code || !REFERRAL_CODE_RE.test(code)) return;
  try {
    await db
      .prepare(
        `INSERT INTO referrals (id, referrer_user_id, code, referred_user_id, status, created_at)
         SELECT ?1, r.referrer_user_id, r.code, ?2, 'pending', ?3 FROM referrals r
         WHERE r.code = ?4 AND r.referred_user_id IS NULL AND r.referrer_user_id <> ?2`,
      )
      .bind(crypto.randomUUID(), newUserId, Date.now(), code)
      .run();
  } catch (err) {
    console.error('referral_attribution_failed', err instanceof Error ? err.name : 'error');
  }
}

/** Indicado vira `converted` na primeira execução concluída de verdade (nunca por clique/cadastro). */
export async function convertReferral(db: D1Database, userId: string): Promise<void> {
  try {
    await db
      .prepare(
        `UPDATE referrals SET status = 'converted', converted_at = ?2
         WHERE referred_user_id = ?1 AND status = 'pending'
           AND EXISTS (SELECT 1 FROM agent_executions WHERE user_id = ?1 AND status = 'completed')`,
      )
      .bind(userId, Date.now())
      .run();
  } catch (err) {
    console.error('referral_convert_failed', err instanceof Error ? err.name : 'error');
  }
}
