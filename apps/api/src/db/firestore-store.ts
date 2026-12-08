import { decodeFields, encodeQuery, encodeWrite, type FsValue } from './firestore-codec';
import { accessToken, type ServiceAccount } from './google-auth';
import {
  AlreadyExistsError,
  assertData,
  ContentionError,
  MAX_WRITES_PER_COMMIT,
  NotFoundError,
  QuotaExceededError,
  type Data,
  type Patch,
  type QuerySpec,
  type Store,
  type Tx,
  type Where,
  type Write,
} from './store';

/**
 * Backend de produção: API REST do Cloud Firestore (v1) chamada direto do Worker com `fetch`.
 * Sem SDK (o Admin SDK não roda no Workers). Transações usam beginTransaction/commit; leituras
 * dentro delas levam o id da transação (o banco do projeto usa controle PESSIMISTA, então as
 * leituras travam os documentos até o commit). Disputa (ABORTED) => nova tentativa.
 */
interface FsDoc {
  name: string;
  fields?: Record<string, FsValue>;
}

export class FirestoreError extends Error {
  constructor(
    public httpStatus: number,
    public status: string,
    message: string,
  ) {
    super(`firestore_${status || httpStatus}: ${message.slice(0, 200)}`);
    this.name = 'FirestoreError';
  }
}

export class FirestoreStore implements Store {
  readonly backend = 'firestore' as const;
  private readonly root: string;
  private readonly base: string;

  constructor(
    projectId: string,
    private readonly sa: ServiceAccount,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
    databaseId = '(default)',
  ) {
    this.root = `projects/${projectId}/databases/${databaseId}/documents`;
    this.base = `https://firestore.googleapis.com/v1/${this.root}`;
  }

  readonly docName = (col: string, id: string) => `${this.root}/${col}/${id}`;

  async call<T>(method: 'GET' | 'POST', url: string, body?: unknown): Promise<T> {
    const token = await accessToken(this.sa, this.fetchImpl);
    const res = await this.fetchImpl(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (res.ok) return (await res.json()) as T;
    const err = (await res.json().catch(() => null)) as {
      error?: { status?: string; message?: string };
    } | null;
    const status = err?.error?.status ?? '';
    if (status === 'RESOURCE_EXHAUSTED' || res.status === 429) throw new QuotaExceededError();
    throw new FirestoreError(res.status, status, err?.error?.message ?? '');
  }

  // ------------------------------------------------------------------ leituras

  async readDoc<T extends Data>(col: string, id: string, transaction?: string): Promise<T | null> {
    const q = transaction ? `?transaction=${encodeURIComponent(transaction)}` : '';
    try {
      const d = await this.call<FsDoc>('GET', `${this.base}/${col}/${encodeURIComponent(id)}${q}`);
      return decodeFields(d.fields ?? {}) as T;
    } catch (err) {
      if (err instanceof FirestoreError && err.httpStatus === 404) return null;
      throw err;
    }
  }

  async readMany<T extends Data>(
    col: string,
    ids: readonly string[],
    transaction?: string,
  ): Promise<Array<T | null>> {
    if (ids.length === 0) return [];
    const names = ids.map((id) => this.docName(col, id));
    const rows = await this.call<Array<{ found?: FsDoc; missing?: string }>>(
      'POST',
      `${this.base}:batchGet`,
      { documents: names, ...(transaction ? { transaction } : {}) },
    );
    const byName = new Map<string, T>();
    for (const r of rows)
      if (r.found) byName.set(r.found.name, decodeFields(r.found.fields ?? {}) as T);
    return names.map((n) => byName.get(n) ?? null);
  }

  async runQuery<T extends Data>(col: string, spec: QuerySpec, transaction?: string): Promise<T[]> {
    const rows = await this.call<Array<{ document?: FsDoc }>>('POST', `${this.base}:runQuery`, {
      structuredQuery: encodeQuery(col, spec),
      ...(transaction ? { transaction } : {}),
    });
    return rows.filter((r) => r.document).map((r) => decodeFields(r.document!.fields ?? {}) as T);
  }

  async runCount(col: string, where: readonly Where[], transaction?: string): Promise<number> {
    const rows = await this.call<
      Array<{ result?: { aggregateFields?: Record<string, { integerValue?: string }> } }>
    >('POST', `${this.base}:runAggregationQuery`, {
      structuredAggregationQuery: {
        structuredQuery: encodeQuery(col, { where }),
        aggregations: [{ alias: 'n', count: {} }],
      },
      ...(transaction ? { transaction } : {}),
    });
    return Number(rows[0]?.result?.aggregateFields?.['n']?.integerValue ?? 0);
  }

  get<T extends Data>(col: string, id: string) {
    return this.readDoc<T>(col, id);
  }
  getMany<T extends Data>(col: string, ids: readonly string[]) {
    return this.readMany<T>(col, ids);
  }
  query<T extends Data>(col: string, spec: QuerySpec = {}) {
    return this.runQuery<T>(col, spec);
  }
  count(col: string, where: readonly Where[] = []) {
    return this.runCount(col, where);
  }

  // ------------------------------------------------------------------ escritas

  private async send(writes: readonly Write[], transaction?: string): Promise<void> {
    if (writes.length === 0 && !transaction) return;
    if (writes.length > MAX_WRITES_PER_COMMIT) throw new Error('too_many_writes_in_commit');
    for (const w of writes) {
      if (w.kind === 'create' || w.kind === 'set') assertData(w.data, `${w.col}/${w.id}`);
      if (w.kind === 'update' || w.kind === 'merge') assertData(w.patch, `${w.col}/${w.id}`, true);
    }
    try {
      await this.call('POST', `${this.base}:commit`, {
        writes: writes.map((w) => encodeWrite(this.docName, w)),
        ...(transaction ? { transaction } : {}),
      });
    } catch (err) {
      if (err instanceof FirestoreError) {
        if (err.status === 'ALREADY_EXISTS') throw new AlreadyExistsError(err.message);
        if (err.status === 'NOT_FOUND') throw new NotFoundError(err.message);
      }
      throw err;
    }
  }

  commit(writes: readonly Write[]): Promise<void> {
    return this.send(writes);
  }

  async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let retry: string | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const { transaction } = await this.call<{ transaction: string }>(
        'POST',
        `${this.base}:beginTransaction`,
        { options: { readWrite: retry ? { retryTransaction: retry } : {} } },
      );
      const t = new FirestoreTx(this, transaction);
      try {
        const result = await fn(t);
        await this.send(t.writes, transaction);
        return result;
      } catch (err) {
        if (err instanceof FirestoreError && err.status === 'ABORTED') {
          retry = transaction;
          continue;
        }
        await this.call('POST', `${this.base}:rollback`, { transaction }).catch(() => undefined);
        throw err;
      }
    }
    throw new ContentionError();
  }
}

class FirestoreTx implements Tx {
  readonly writes: Write[] = [];
  constructor(
    private readonly s: FirestoreStore,
    private readonly id: string,
  ) {}
  get<T extends Data>(col: string, id: string) {
    return this.s.readDoc<T>(col, id, this.id);
  }
  getMany<T extends Data>(col: string, ids: readonly string[]) {
    return this.s.readMany<T>(col, ids, this.id);
  }
  query<T extends Data>(col: string, spec: QuerySpec = {}) {
    return this.s.runQuery<T>(col, spec, this.id);
  }
  count(col: string, where: readonly Where[] = []) {
    return this.s.runCount(col, where, this.id);
  }
  create(col: string, id: string, data: Data) {
    this.writes.push({ kind: 'create', col, id, data });
  }
  set(col: string, id: string, data: Data) {
    this.writes.push({ kind: 'set', col, id, data });
  }
  update(col: string, id: string, patch: Patch) {
    this.writes.push({ kind: 'update', col, id, patch });
  }
  merge(col: string, id: string, patch: Patch) {
    this.writes.push({ kind: 'merge', col, id, patch });
  }
  delete(col: string, id: string) {
    this.writes.push({ kind: 'delete', col, id });
  }
}
