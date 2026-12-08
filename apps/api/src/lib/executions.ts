import {
  agentLimitsSchema,
  OUTPUT_FORMATS,
  PLATFORM_LIMITS,
  runPipeline,
  transition,
  type AgentLimits,
  type ExecutionInput,
  type OutputFormat,
} from '@agenthub/shared';
import {
  C,
  type ApprovalDoc,
  type ExecutionDoc,
  type OrgKind,
  type UsageDoc,
  type VersionDoc,
} from '../db/model';
import { inc, type Data, type Reader, type Tx, type WriteBatch } from '../db/store';
import { utcDay } from './http';

export interface RunnableVersion {
  id: string;
  outputFormat: OutputFormat;
  limits: AgentLimits;
  tools: Array<{ key: string; config: Record<string, unknown> }>;
}

/** Versão pronta para executar. Limites inválidos => nulo (agente quebrado). */
export function runnableFrom(v: VersionDoc | null): RunnableVersion | null {
  if (!v) return null;
  const limits = agentLimitsSchema.safeParse(v.limits);
  if (!limits.success) return null;
  const fmt = (OUTPUT_FORMATS as readonly string[]).includes(v.outputFormat)
    ? (v.outputFormat as OutputFormat)
    : 'text';
  return {
    id: v.id,
    outputFormat: fmt,
    limits: limits.data,
    tools: [...v.tools]
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((t) => ({ key: t.key, config: t.config as Record<string, unknown> })),
  };
}

export async function loadRunnableVersion(
  db: Reader,
  versionId: string,
): Promise<RunnableVersion | null> {
  return runnableFrom(await db.get<VersionDoc>(C.versions, versionId));
}

export type ApprovalMethod = 'workspace_admin' | 'self_second_step';
/** Conta individual: o próprio usuário confirma num 2º passo. Empresa: owner/admin do workspace. */
export const approvalMethodFor = (orgKind: string): ApprovalMethod =>
  orgKind === 'personal' ? 'self_second_step' : 'workspace_admin';

export const approvalExpiry = (createdAt: number): number =>
  createdAt + PLATFORM_LIMITS.approvalTtlHours * 3_600_000;

const EXT: Record<OutputFormat, string> = { text: 'txt', markdown: 'md', json: 'json' };
const byteLength = (s: string) => new TextEncoder().encode(s).length;

export const artifactFor = (
  output: { content: string; mimeType: string },
  format: OutputFormat,
  now: number,
) => ({
  id: crypto.randomUUID(),
  name: `result.${EXT[format]}`,
  mimeType: output.mimeType,
  sizeBytes: byteLength(output.content),
  createdAt: now,
});

/**
 * Executa a partir de `pending`: pending -> running -> (completed | awaiting_approval | failed).
 * Cada transição passa pela máquina de estados compartilhada; o resultado inteiro (passos, estado
 * final, aprovação/artefato) é devolvido como UM documento, gravado num único commit pelo chamador
 * (junto com uso e auditoria). Uma queda antes do commit não deixa nada pela metade.
 */
export function computeRun(
  base: ExecutionDoc,
  version: RunnableVersion,
  input: ExecutionInput,
  orgKind: OrgKind,
): { doc: ExecutionDoc; outcome: 'completed' | 'awaiting_approval' | 'failed' } {
  if (base.status !== 'pending') throw new Error('computeRun requires a pending execution');
  const startedAt = Date.now();
  const running = transition('pending', 'START');
  const result = runPipeline({
    tools: version.tools,
    input,
    limits: version.limits,
    outputFormat: version.outputFormat,
  });
  const now = Date.now();
  const doc: ExecutionDoc = {
    ...base,
    status: running,
    attempts: base.attempts + 1,
    startedAt,
    finishedAt: null,
    error: null,
    updatedAt: now,
    steps: result.steps.map((s) => ({
      seq: s.seq,
      name: s.name,
      status: s.status,
      error: s.error,
      preview: s.preview,
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
    })),
  };
  if (result.status === 'failed') {
    doc.status = transition('running', 'FAIL');
    doc.error = result.detail ? `${result.error}:${result.detail}`.slice(0, 200) : result.error;
    doc.finishedAt = now;
    return { doc, outcome: 'failed' };
  }
  if (result.status === 'awaiting_approval') {
    doc.status = transition('running', 'REQUEST_APPROVAL');
    doc.output = result.output;
    const approval: ApprovalDoc = {
      id: crypto.randomUUID(),
      requestedBy: base.userId,
      approverUserId: null,
      decision: 'pending',
      method: approvalMethodFor(orgKind),
      reason: null,
      decidedAt: null,
      createdAt: now,
    };
    doc.approvals = [...base.approvals, approval];
    return { doc, outcome: 'awaiting_approval' };
  }
  doc.status = transition('running', 'COMPLETE');
  doc.output = result.output;
  doc.finishedAt = now;
  doc.artifacts = [...base.artifacts, artifactFor(result.output, version.outputFormat, now)];
  return { doc, outcome: 'completed' };
}

/** Uso diário: por workspace+usuário (cota/painel) e total da plataforma (admin). */
export function recordUsage(t: Tx | WriteBatch, workspaceId: string, userId: string, now: number) {
  const day = utcDay(now);
  const per: Omit<UsageDoc, 'count'> = {
    id: `${day}:${workspaceId}:${userId}`,
    day,
    workspaceId,
    userId,
    metric: 'execution',
  };
  const all: Omit<UsageDoc, 'count'> = {
    id: `${day}:all`,
    day,
    workspaceId: null,
    userId: null,
    metric: 'execution',
  };
  t.merge(C.usage, per.id, { ...(per as Data), count: inc(1) });
  t.merge(C.usage, all.id, { ...(all as Data), count: inc(1) });
}

export const latestApproval = (e: ExecutionDoc): ApprovalDoc | null =>
  e.approvals.length ? e.approvals[e.approvals.length - 1]! : null;
