import type { Data } from './store';

/**
 * Modelo de documentos (ADR 0007, docs/data-model.md). Convenções:
 *  - todo documento guarda o próprio `id` como campo;
 *  - datas em milissegundos UTC (número), nunca `undefined` (ausência = null);
 *  - unicidade por documentos-trava em `uniques` (`<tipo>:<valor>`), criados com pré-condição;
 *  - dados repetidos de propósito (denormalização) são atualizados na MESMA transação/commit.
 */
export const C = {
  users: 'users',
  uniques: 'uniques',
  sessions: 'sessions',
  organizations: 'organizations',
  orgMembers: 'organization_members',
  workspaces: 'workspaces',
  wsMembers: 'workspace_members',
  invites: 'organization_invites',
  categories: 'categories',
  agents: 'agents',
  versions: 'agent_versions',
  installations: 'agent_installations',
  favorites: 'favorites',
  reviews: 'agent_reviews',
  executions: 'agent_executions',
  reports: 'agent_reports',
  audit: 'audit_logs',
  rateLimits: 'rate_limit_counters',
  usage: 'usage_daily',
  referralLinks: 'referral_links',
  referrals: 'referrals',
  flags: 'feature_flags',
  settings: 'system_settings',
  catalog: 'catalog',
} as const;

export type Role = 'owner' | 'admin' | 'member';
export type OrgKind = 'personal' | 'company';
export type Visibility = 'private' | 'workspace' | 'public';
export type AgentStatus = 'draft' | 'published' | 'suspended' | 'archived';
export type VersionStatus = 'draft' | 'published' | 'deprecated';
export type ExecStatus =
  'pending' | 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'canceled';

export type UserDoc = {
  id: string;
  /** Sempre minúsculo. */
  email: string;
  /** `pbkdf2-sha256$...`. Nunca sai da API. */
  passwordHash: string;
  platformRole: 'user' | 'admin';
  status: 'active' | 'suspended' | 'deleted';
  emailVerifiedAt: number | null;
  lastLoginAt: number | null;
  createdAt: number;
  updatedAt: number;
  // Perfil (antes user_profiles). O perfil público de criador é opt-in.
  displayName: string | null;
  locale: 'en' | 'pt' | 'es';
  bio: string | null;
  handle: string | null;
  profilePublic: boolean;
};

/** Trava de unicidade: `uniques/<tipo>:<valor>` aponta para o dono. */
export type UniqueDoc = { id: string; ref: string; createdAt: number };
export const uniqueId = (kind: string, value: string) => `${kind}:${value}`;

/**
 * Sessão indexada pelo HASH do token (o token em si nunca é guardado). Ao rotacionar, nasce um
 * novo documento com o mesmo `sessionId`; o anterior fica válido até `graceUntil`.
 */
export type SessionDoc = {
  id: string;
  sessionId: string;
  userId: string;
  createdAt: number;
  rotatedAt: number;
  lastSeenAt: number;
  expiresAt: number;
  revokedAt: number | null;
  successorHash: string | null;
  graceUntil: number | null;
  ipHash: string | null;
  userAgent: string | null;
};

export type OrganizationDoc = {
  id: string;
  name: string;
  slug: string;
  kind: OrgKind;
  ownerUserId: string;
  createdAt: number;
  updatedAt: number;
};

export type OrgMemberDoc = {
  id: string; // `${organizationId}_${userId}`
  organizationId: string;
  userId: string;
  role: Role;
  createdAt: number;
  updatedAt: number;
};
export const orgMemberId = (orgId: string, userId: string) => `${orgId}_${userId}`;

export type WorkspaceDoc = {
  id: string;
  organizationId: string;
  organizationName: string;
  organizationKind: OrgKind;
  name: string;
  slug: string;
  createdAt: number;
  updatedAt: number;
};

/** Participação com os dados do workspace/organização repetidos (1 leitura por checagem). */
export type WsMemberDoc = {
  id: string; // `${workspaceId}_${userId}`
  workspaceId: string;
  userId: string;
  userEmail: string;
  role: Role;
  workspaceName: string;
  workspaceCreatedAt: number;
  organizationId: string;
  organizationName: string;
  organizationKind: OrgKind;
  /** Cota diária individual de execuções (antes usage_quotas 'member'); null = sem cota. */
  quotaPerDay: number | null;
  createdAt: number;
  updatedAt: number;
};
export const wsMemberId = (wsId: string, userId: string) => `${wsId}_${userId}`;

export type InviteDoc = {
  id: string;
  organizationId: string;
  organizationName: string;
  workspaceId: string;
  workspaceName: string;
  tokenHash: string;
  role: Role;
  createdBy: string;
  expiresAt: number;
  maxUses: number;
  useCount: number;
  revokedAt: number | null;
  createdAt: number;
};

export type CategoryDoc = {
  id: string;
  slug: string;
  nameEn: string;
  namePt: string;
  nameEs: string | null;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
};

export type ToolEntry = { key: string; config: Data };

export type AgentDoc = {
  id: string;
  /** Nulo se público. */
  workspaceId: string | null;
  creatorUserId: string;
  slug: string;
  name: string;
  description: string;
  visibility: Visibility;
  status: AgentStatus;
  /** Versão publicada vigente. */
  currentVersionId: string | null;
  /** Última versão (rascunho ou publicada), para o construtor sem consulta extra. */
  latestVersionId: string;
  latestVersion: number;
  latestVersionStatus: VersionStatus;
  isDemo: boolean;
  allowTemplate: boolean;
  categoryIds: string[];
  /** Agregados mantidos na mesma transação das avaliações/instalações. */
  ratingSum: number;
  ratingCount: number;
  installCount: number;
  createdAt: number;
  updatedAt: number;
};

export type VersionDoc = {
  id: string;
  agentId: string;
  version: number;
  objective: string;
  instructions: string;
  outputFormat: string;
  limits: Data;
  /** Ferramentas da versão, ordenadas pela chave (antes agent_tools). */
  tools: ToolEntry[];
  changelog: string | null;
  status: VersionStatus;
  createdBy: string;
  createdAt: number;
};

export type InstallationDoc = {
  id: string; // `${agentId}_${workspaceId}_${userId}`
  agentId: string;
  workspaceId: string;
  userId: string;
  installedVersionId: string | null;
  status: 'active' | 'uninstalled';
  createdAt: number;
  updatedAt: number;
};
export const installationId = (agentId: string, wsId: string, userId: string) =>
  `${agentId}_${wsId}_${userId}`;

export type FavoriteDoc = { id: string; userId: string; agentId: string; createdAt: number };
export const favoriteId = (userId: string, agentId: string) => `${userId}_${agentId}`;

export type ReviewDoc = {
  id: string;
  agentId: string;
  userId: string;
  installationId: string;
  rating: number;
  body: string | null;
  verified: boolean;
  status: 'visible' | 'hidden';
  createdAt: number;
  updatedAt: number;
};

export type StepDoc = {
  seq: number;
  name: string;
  status: string;
  error: string | null;
  preview: string | null;
  startedAt: number | null;
  finishedAt: number | null;
};
export type ApprovalDoc = {
  id: string;
  requestedBy: string;
  approverUserId: string | null;
  decision: 'pending' | 'approved' | 'rejected';
  method: 'workspace_admin' | 'self_second_step';
  reason: string | null;
  decidedAt: number | null;
  createdAt: number;
};
/** Metadados do artefato; o conteúdo é a saída da própria execução (texto, sem R2). */
export type ArtifactDoc = {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: number;
};

export type ExecutionDoc = {
  id: string;
  agentId: string;
  agentSlug: string;
  agentName: string;
  agentVersionId: string;
  installationId: string | null;
  workspaceId: string;
  workspaceName: string;
  organizationKind: OrgKind;
  userId: string;
  userEmail: string;
  status: ExecStatus;
  input: Data;
  output: { content: string; mimeType: string } | null;
  error: string | null;
  attempts: number;
  requiresAi: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  createdAt: number;
  updatedAt: number;
  steps: StepDoc[];
  /** Histórico de aprovações (a última é a vigente). Só pode haver uma pendente. */
  approvals: ApprovalDoc[];
  artifacts: ArtifactDoc[];
};

export type ReportDoc = {
  id: string;
  agentId: string;
  reporterUserId: string | null;
  reason: string;
  details: string | null;
  status: 'open' | 'dismissed' | 'actioned';
  resolution: string | null;
  resolvedBy: string | null;
  resolvedAt: number | null;
  createdAt: number;
};

export type AuditDoc = {
  id: string;
  actorUserId: string | null;
  workspaceId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Data | null;
  ipHash: string | null;
  createdAt: number;
};

export type RateLimitDoc = { id: string; key: string; windowStart: number; count: number };

/** Uso diário por workspace+usuário e total da plataforma (antes usage_records). */
export type UsageDoc = {
  id: string;
  day: string;
  workspaceId: string | null;
  userId: string | null;
  metric: string;
  count: number;
};

export type ReferralLinkDoc = { id: string; userId: string; code: string; createdAt: number };
export type ReferralDoc = {
  id: string; // = referredUserId (cada pessoa é indicada no máximo uma vez)
  referrerUserId: string;
  code: string;
  referredUserId: string;
  status: 'pending' | 'converted' | 'void';
  convertedAt: number | null;
  createdAt: number;
};

export type FlagDoc = {
  id: string;
  key: string;
  enabled: boolean;
  description: string | null;
  updatedBy: string | null;
  updatedAt: number;
};

export type SettingDoc = {
  id: string;
  key: string;
  valueJson: string;
  updatedBy: string | null;
  updatedAt: number;
};

/** Resumo de um agente VISÍVEL no marketplace (público, publicado, com versão vigente). */
export type CatalogEntry = {
  id: string;
  slug: string;
  name: string;
  description: string;
  isDemo: boolean;
  categoryIds: string[];
  ratingSum: number;
  ratingCount: number;
  installCount: number;
  creatorUserId: string;
  createdAt: number;
  updatedAt: number;
};
/**
 * Índice do marketplace num documento só: o catálogo custa 1 leitura em vez de 1 por agente.
 * Limite: ~1 MiB (cerca de 1.000 agentes públicos; ver docs/limitations.md).
 */
export type CatalogDoc = { id: string; entries: Record<string, CatalogEntry>; updatedAt: number };
export const CATALOG_ID = 'public';
