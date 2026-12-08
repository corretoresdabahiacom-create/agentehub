import { REFERRAL_CODE_RE } from '@agenthub/shared';
import { C, uniqueId, type ReferralDoc, type UniqueDoc } from '../db/model';
import type { Store } from '../db/store';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I (legível)

export function newReferralCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
}

/**
 * Liga uma conta recém-criada ao indicador. Código inválido/inexistente é ignorado em silêncio
 * (não revela quais códigos existem). Sem créditos: só registra a atribuição. O documento do
 * indicado tem o id do próprio usuário: cada pessoa é indicada no máximo uma vez.
 */
export async function attributeSignup(
  db: Store,
  newUserId: string,
  rawCode: string | undefined,
): Promise<void> {
  const code = rawCode?.trim().toUpperCase();
  if (!code || !REFERRAL_CODE_RE.test(code)) return;
  try {
    const owner = await db.get<UniqueDoc>(C.uniques, uniqueId('referral-code', code));
    if (!owner || owner.ref === newUserId) return;
    const doc: ReferralDoc = {
      id: newUserId,
      referrerUserId: owner.ref,
      code,
      referredUserId: newUserId,
      status: 'pending',
      convertedAt: null,
      createdAt: Date.now(),
    };
    await db.commit([{ kind: 'create', col: C.referrals, id: newUserId, data: doc }]);
  } catch (err) {
    console.error('referral_attribution_failed', err instanceof Error ? err.name : 'error');
  }
}

/**
 * Chamado quando uma execução do usuário chega a `completed` (execução real, nunca clique ou
 * cadastro): o indicado pendente vira `converted`.
 */
export async function convertReferral(db: Store, userId: string): Promise<void> {
  try {
    await db.tx(async (t) => {
      const r = await t.get<ReferralDoc>(C.referrals, userId);
      if (r?.status !== 'pending') return;
      t.update(C.referrals, userId, { status: 'converted', convertedAt: Date.now() });
    });
  } catch (err) {
    console.error('referral_convert_failed', err instanceof Error ? err.name : 'error');
  }
}
