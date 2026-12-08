import { C, type AuditDoc } from '../db/model';
import type { Store, Tx, WriteBatch } from '../db/store';

/**
 * Ações auditadas (Fases 1-2). Bloqueios por rate limit/anti-bot NÃO são auditados de propósito:
 * cada um seria uma escrita sob ataque (orçamento de 20.000 escritas/dia do Firestore gratuito).
 */
export const AUDIT_ACTIONS = [
  'auth.signup',
  'auth.login',
  'auth.login_failed',
  'auth.logout',
  'agent.install',
  'agent.uninstall',
  'agent.review',
  'agent.review_delete',
  'agent.create',
  'agent.publish',
  'agent.archive',
  'execution.create',
  'execution.retry',
  'execution.cancel',
  'execution.approve',
  'execution.reject',
  'execution.expire',
  'org.create',
  'workspace.create',
  'invite.create',
  'invite.revoke',
  'invite.accept',
  'member.role_change',
  'member.remove',
  'member.quota_set',
  'agent.report',
  'admin.user_suspend',
  'admin.user_reactivate',
  'admin.agent_suspend',
  'admin.agent_restore',
  'admin.report_resolve',
  'admin.review_hide',
  'admin.review_show',
  'admin.category_create',
  'admin.category_update',
  'admin.flag_set',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

const FORBIDDEN_KEYS = /pass(word)?|secret|token|authorization|cookie|pepper|hash/i;

export interface AuditEntry {
  action: AuditAction;
  actorUserId?: string | null;
  workspaceId?: string | null;
  targetType?: string;
  targetId?: string;
  ipHash?: string | null;
  metadata?: Record<string, string | number | boolean | null>;
}

/** Garante que metadados nunca carreguem segredos (defesa em profundidade; lança em desenvolvimento). */
export function sanitizeMetadata(
  metadata: AuditEntry['metadata'],
): Record<string, string | number | boolean | null> | undefined {
  if (!metadata) return undefined;
  for (const key of Object.keys(metadata)) {
    if (FORBIDDEN_KEYS.test(key)) {
      throw new Error(`audit metadata key not allowed: ${key}`);
    }
  }
  return metadata;
}

/** Documento de auditoria pronto para entrar numa transação ou commit. */
export function auditDoc(entry: AuditEntry): AuditDoc {
  const metadata = sanitizeMetadata(entry.metadata);
  return {
    id: crypto.randomUUID(),
    actorUserId: entry.actorUserId ?? null,
    workspaceId: entry.workspaceId ?? null,
    action: entry.action,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    metadata: metadata ?? null,
    ipHash: entry.ipHash ?? null,
    createdAt: Date.now(),
  };
}

/** Acrescenta o registro de auditoria às escritas de uma transação (atômico com a ação). */
export function auditInto(t: Tx | WriteBatch, entry: AuditEntry): void {
  const d = auditDoc(entry);
  t.create(C.audit, d.id, d);
}

/** Registra um evento. Falha de auditoria é logada, mas não derruba a requisição já concluída. */
export async function audit(db: Store, entry: AuditEntry): Promise<void> {
  try {
    const d = auditDoc(entry);
    await db.commit([{ kind: 'create', col: C.audit, id: d.id, data: d }]);
  } catch (err) {
    console.error('audit_write_failed', entry.action, err instanceof Error ? err.message : 'error');
  }
}
