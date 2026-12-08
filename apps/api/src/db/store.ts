/**
 * Camada de dados do AI AgentHub (ADR 0007). Interface de documentos com a MESMA semântica do
 * Cloud Firestore, com dois backends:
 *  - FirestoreStore (produção): API REST do Firestore, autenticada por service account.
 *  - MemoryStore (testes e E2E local): em memória, imita as regras do Firestore que importam
 *    para o código (pré-condições, transações otimistas, ordenação, índices compostos exigidos).
 * As rotas só conhecem esta interface; nenhuma rota fala com o backend diretamente.
 */

export type Scalar = string | number | boolean | null;
export type Value = Scalar | Value[] | { [key: string]: Value };
export type Data = { [key: string]: Value };

/** Sentinela de incremento numérico atômico (Firestore `increment`). */
export interface Increment {
  readonly __op: 'increment';
  readonly by: number;
}
/** Sentinela para apagar um campo num `update`/`merge`. */
export interface DeleteField {
  readonly __op: 'delete';
}
export type FieldWrite = Value | Increment | DeleteField;
export type Patch = { [key: string]: FieldWrite };

export const inc = (by = 1): Increment => ({ __op: 'increment', by });
export const DELETE_FIELD: DeleteField = { __op: 'delete' };

export const isIncrement = (v: unknown): v is Increment =>
  typeof v === 'object' && v !== null && (v as { __op?: string }).__op === 'increment';
export const isDeleteField = (v: unknown): v is DeleteField =>
  typeof v === 'object' && v !== null && (v as { __op?: string }).__op === 'delete';

export type Op =
  '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'not-in' | 'array-contains' | 'array-contains-any';
export type Where = readonly [field: string, op: Op, value: Value];
export type OrderBy = readonly [field: string, dir: 'asc' | 'desc'];

export interface QuerySpec {
  where?: readonly Where[];
  orderBy?: readonly OrderBy[];
  limit?: number;
  offset?: number;
}

export type Write =
  | { kind: 'create'; col: string; id: string; data: Data }
  | { kind: 'set'; col: string; id: string; data: Data }
  /** Mescla campos de primeiro nível; exige que o documento exista. */
  | { kind: 'update'; col: string; id: string; patch: Patch }
  /** Mescla campos de primeiro nível; cria o documento se não existir (upsert). */
  | { kind: 'merge'; col: string; id: string; patch: Patch }
  | { kind: 'delete'; col: string; id: string };

/** Leituras disponíveis dentro e fora de transações. */
export interface Reader {
  get<T extends Data>(col: string, id: string): Promise<T | null>;
  getMany<T extends Data>(col: string, ids: readonly string[]): Promise<Array<T | null>>;
  query<T extends Data>(col: string, spec?: QuerySpec): Promise<T[]>;
  count(col: string, where?: readonly Where[]): Promise<number>;
}

/**
 * Transação: as leituras veem o estado CONFIRMADO (nunca as escritas pendentes da própria
 * transação, como no Firestore); as escritas são aplicadas juntas no commit, ou nenhuma.
 */
export interface Tx extends Reader {
  create(col: string, id: string, data: Data): void;
  set(col: string, id: string, data: Data): void;
  update(col: string, id: string, patch: Patch): void;
  merge(col: string, id: string, patch: Patch): void;
  delete(col: string, id: string): void;
}

export interface Store extends Reader {
  readonly backend: 'memory' | 'firestore';
  /** Executa `fn` numa transação (com novas tentativas em caso de disputa). */
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** Grava várias escritas de forma atômica, sem leituras. */
  commit(writes: readonly Write[]): Promise<void>;
}

/** Pré-condição de `create` falhou: o documento já existe (unicidade). */
export class AlreadyExistsError extends Error {
  constructor(public path: string) {
    super(`already_exists: ${path}`);
    this.name = 'AlreadyExistsError';
  }
}
/** Pré-condição de `update` falhou: o documento não existe. */
export class NotFoundError extends Error {
  constructor(public path: string) {
    super(`not_found: ${path}`);
    this.name = 'NotFoundError';
  }
}
/** Disputa de transação que não se resolveu após as novas tentativas. */
export class ContentionError extends Error {
  constructor() {
    super('transaction_contention');
    this.name = 'ContentionError';
  }
}
/** Cota gratuita do Firestore esgotada (RESOURCE_EXHAUSTED). */
export class QuotaExceededError extends Error {
  constructor() {
    super('storage_quota_exceeded');
    this.name = 'QuotaExceededError';
  }
}

export const MAX_WRITES_PER_COMMIT = 500;
/** Limite de 1 MiB por documento do Firestore (margem para a sobrecarga de nomes de campo). */
export const MAX_DOC_BYTES = 1_000_000;

/** Coleta escritas e as aplica num único commit (para quem não precisa ler). */
export class WriteBatch {
  readonly writes: Write[] = [];
  create(col: string, id: string, data: Data) {
    this.writes.push({ kind: 'create', col, id, data });
    return this;
  }
  set(col: string, id: string, data: Data) {
    this.writes.push({ kind: 'set', col, id, data });
    return this;
  }
  update(col: string, id: string, patch: Patch) {
    this.writes.push({ kind: 'update', col, id, patch });
    return this;
  }
  merge(col: string, id: string, patch: Patch) {
    this.writes.push({ kind: 'merge', col, id, patch });
    return this;
  }
  delete(col: string, id: string) {
    this.writes.push({ kind: 'delete', col, id });
    return this;
  }
}

/** Remove propriedades `undefined` (o Firestore não as aceita) e rejeita tipos não suportados. */
export function assertValue(v: unknown, path: string): asserts v is Value {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new TypeError(`non-finite number at ${path}`);
    return;
  }
  if (Array.isArray(v)) {
    v.forEach((x, i) => {
      if (Array.isArray(x)) throw new TypeError(`nested array at ${path}[${i}]`);
      assertValue(x, `${path}[${i}]`);
    });
    return;
  }
  if (typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>))
      assertValue(x, `${path}.${k}`);
    return;
  }
  throw new TypeError(`unsupported value (${typeof v}) at ${path}`);
}

export function assertData(data: Data | Patch, where: string, allowSentinels = false): void {
  for (const [k, v] of Object.entries(data)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      throw new TypeError(`invalid field name ${where}.${k}`);
    if (allowSentinels && (isIncrement(v) || isDeleteField(v))) continue;
    assertValue(v, `${where}.${k}`);
  }
}

/** Tamanho aproximado de um documento (o Firestore conta bytes de nomes e valores). */
export function docBytes(data: Data): number {
  return new TextEncoder().encode(JSON.stringify(data)).length;
}
