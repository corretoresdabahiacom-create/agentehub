import type { WorkspaceRole } from '@agenthub/shared';
import type { Store } from './db/store';

/** Bindings e variáveis do Worker. Segredos são opcionais no tipo: a ausência é tratada em runtime. */
export interface Bindings {
  /** 'firestore' (padrão, produção) | 'memory' (testes/E2E local; recusado em produção). */
  DATA_BACKEND?: string;
  /** Id do projeto Firebase/Google Cloud (não é segredo). */
  FIREBASE_PROJECT_ID?: string;
  /** Banco do Firestore; vazio = '(default)'. */
  FIREBASE_DATABASE_ID?: string;
  /** SEGREDO (wrangler secret): JSON da service account com papel Cloud Datastore User. */
  FIREBASE_SERVICE_ACCOUNT?: string;
  /** 'production' | 'development' | 'test'. */
  ENVIRONMENT: string;
  /** 'enforce' | 'disabled_dev'. 'disabled_dev' só vale com ENVIRONMENT=development. */
  TURNSTILE_MODE: string;
  /** Chave pública do widget. Pode ser exposta ao frontend. */
  TURNSTILE_SITE_KEY: string;
  /** SEGREDO (wrangler secret / .dev.vars). */
  TURNSTILE_SECRET_KEY?: string;
  /** SEGREDO (wrangler secret / .dev.vars). Obrigatório para cadastro/login. */
  PASSWORD_PEPPER?: string;
  /** Origens extras permitidas para requisições com efeito colateral, separadas por vírgula. */
  APP_ORIGINS: string;
  SIGNUP_OPEN: string;
  GLOBAL_SIGNUPS_PER_DAY: string;
  GLOBAL_LOGINS_PER_DAY: string;
  /** Opcionais: sobrescrevem os limites padrão de rate limit (usado em testes E2E locais). */
  SIGNUP_PER_IP_PER_HOUR?: string;
  LOGIN_PER_IP_PER_10MIN?: string;
  LOGIN_PER_EMAIL_PER_10MIN?: string;
}

export interface AuthUser {
  id: string;
  email: string;
  displayName: string | null;
  locale: 'en' | 'pt' | 'es';
  platformRole: 'user' | 'admin';
}

export interface AuthContext {
  user: AuthUser;
  sessionId: string;
  /** Hash do token usado nesta requisição (documento em `sessions`). */
  tokenHash: string;
}

export interface WorkspaceContext {
  id: string;
  name: string;
  organizationId: string;
  organizationName: string;
  organizationKind: 'personal' | 'company';
  role: WorkspaceRole;
}

export interface Variables {
  db: Store;
  auth: AuthContext | null;
  workspace: WorkspaceContext;
}

export type AppEnv = { Bindings: Bindings; Variables: Variables };
