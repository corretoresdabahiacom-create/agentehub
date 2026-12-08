import indexFile from '../../firestore.indexes.json';
import { assertIndexed, QueryShapeError, type IndexFile } from './indexes';
import {
  AlreadyExistsError,
  assertData,
  ContentionError,
  docBytes,
  isDeleteField,
  isIncrement,
  MAX_DOC_BYTES,
  MAX_WRITES_PER_COMMIT,
  NotFoundError,
  type Data,
  type Patch,
  type QuerySpec,
  type Store,
  type Tx,
  type Value,
  type Where,
  type Write,
} from './store';

/**
 * Backend em memória com a semântica do Firestore que o código usa. NÃO é persistente: serve para
 * testes automatizados e para o E2E local. Em modo estrito (padrão) recusa consultas sem índice
 * composto publicado, tipos que o Firestore não aceita e documentos acima de 1 MiB.
 */
interface Entry {
  id: string;
  data: Data;
  version: number;
}

const TYPE_RANK = (v: Value): number => {
  if (v === null) return 0;
  if (typeof v === 'boolean') return 1;
  if (typeof v === 'number') return 2;
  if (typeof v === 'string') return 3;
  if (Array.isArray(v)) return 4;
  return 5;
};

export function compareValues(a: Value, b: Value): number {
  const ra = TYPE_RANK(a);
  const rb = TYPE_RANK(b);
  if (ra !== rb) return ra - rb;
  if (typeof a === 'boolean' || typeof a === 'number') return Number(a) - Number(b as number);
  if (typeof a === 'string') return a < (b as string) ? -1 : a > (b as string) ? 1 : 0;
  if (Array.isArray(a)) {
    const bb = b as Value[];
    for (let i = 0; i < Math.min(a.length, bb.length); i++) {
      const c = compareValues(a[i]!, bb[i]!);
      if (c !== 0) return c;
    }
    return a.length - bb.length;
  }
  return JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0;
}

const equals = (a: Value | undefined, b: Value): boolean =>
  a !== undefined && TYPE_RANK(a) === TYPE_RANK(b) && compareValues(a, b) === 0;

function matches(doc: Data, [field, op, v]: Where): boolean {
  const val = doc[field];
  switch (op) {
    case '==':
      return v === null ? val === null : equals(val, v);
    case '!=':
      return val !== undefined && val !== null && !equals(val, v);
    case '<':
    case '<=':
    case '>':
    case '>=': {
      if (val === undefined || TYPE_RANK(val) !== TYPE_RANK(v)) return false;
      const c = compareValues(val, v);
      return op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
    }
    case 'in':
      return (v as Value[]).some((x) => (x === null ? val === null : equals(val, x)));
    case 'not-in':
      return val !== undefined && val !== null && !(v as Value[]).some((x) => equals(val, x));
    case 'array-contains':
      return Array.isArray(val) && val.some((x) => equals(x, v));
    case 'array-contains-any':
      return Array.isArray(val) && val.some((x) => (v as Value[]).some((y) => equals(x, y)));
  }
}

function checkSpec(spec: QuerySpec) {
  for (const [f, op, v] of spec.where ?? []) {
    if (
      (op === 'in' || op === 'array-contains-any') &&
      (!Array.isArray(v) || v.length > 30 || v.length === 0)
    ) {
      throw new QueryShapeError(`${op} em ${f} exige de 1 a 30 valores`);
    }
    if (op === 'not-in' && (!Array.isArray(v) || v.length > 10 || v.length === 0)) {
      throw new QueryShapeError(`not-in em ${f} exige de 1 a 10 valores`);
    }
  }
  if (spec.limit !== undefined && (!Number.isInteger(spec.limit) || spec.limit < 0)) {
    throw new QueryShapeError('limit inválido');
  }
}

function applyPatch(base: Data | null, patch: Patch): Data {
  const out: Data = base ? structuredClone(base) : {};
  for (const [k, v] of Object.entries(patch)) {
    if (isIncrement(v)) {
      const cur = out[k];
      out[k] = (typeof cur === 'number' ? cur : 0) + v.by;
    } else if (isDeleteField(v)) {
      delete out[k];
    } else {
      out[k] = structuredClone(v);
    }
  }
  return out;
}

interface QueryRead {
  col: string;
  spec: QuerySpec;
  signature: string;
}

class MemoryTx implements Tx {
  readonly reads = new Map<string, number>();
  readonly queries: QueryRead[] = [];
  readonly writes: Write[] = [];
  constructor(private store: MemoryStore) {}

  async get<T extends Data>(col: string, id: string): Promise<T | null> {
    const e = this.store.entry(col, id);
    this.reads.set(`${col}/${id}`, e?.version ?? 0);
    return e ? (structuredClone(e.data) as T) : null;
  }
  async getMany<T extends Data>(col: string, ids: readonly string[]): Promise<Array<T | null>> {
    return Promise.all(ids.map((id) => this.get<T>(col, id)));
  }
  async query<T extends Data>(col: string, spec: QuerySpec = {}): Promise<T[]> {
    const rows = this.store.run(col, spec);
    this.queries.push({ col, spec, signature: this.store.signature(col, rows) });
    return rows.map((e) => structuredClone(e.data) as T);
  }
  async count(col: string, where: readonly Where[] = []): Promise<number> {
    const rows = this.store.run(col, { where }, true);
    this.queries.push({ col, spec: { where }, signature: this.store.signature(col, rows) });
    return rows.length;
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

export class MemoryStore implements Store {
  readonly backend = 'memory' as const;
  private cols = new Map<string, Map<string, Entry>>();
  private clock = 0;
  /** Contadores de uso (para testes que conferem o custo de leituras/escritas). */
  readonly stats = { reads: 0, writes: 0, commits: 0 };

  constructor(private opts: { strictIndexes?: boolean } = { strictIndexes: true }) {}

  reset(): void {
    this.cols.clear();
    this.stats.reads = 0;
    this.stats.writes = 0;
    this.stats.commits = 0;
  }

  /** Cópia do estado (testes: desfaz o que cada teste gravou, como o isolamento do D1 fazia). */
  snapshot(): { cols: Map<string, Map<string, Entry>>; clock: number } {
    return { cols: structuredClone(this.cols), clock: this.clock };
  }
  restore(s: { cols: Map<string, Map<string, Entry>>; clock: number }): void {
    this.cols = structuredClone(s.cols);
    this.clock = Math.max(this.clock, s.clock);
  }

  entry(col: string, id: string): Entry | undefined {
    return this.cols.get(col)?.get(id);
  }

  /** Todos os documentos de uma coleção (uso em testes/fixtures). */
  dump(col: string): Data[] {
    return [...(this.cols.get(col)?.values() ?? [])].map((e) => structuredClone(e.data));
  }

  run(col: string, spec: QuerySpec, isCount = false, checkIndex = true): Entry[] {
    checkSpec(spec);
    if (this.opts.strictIndexes && checkIndex) assertIndexed(indexFile as IndexFile, col, spec);
    const all = [...(this.cols.get(col)?.entries() ?? [])];
    const where = spec.where ?? [];
    const orderBy = spec.orderBy ?? [];
    let rows = all.filter(([, e]) => where.every((w) => matches(e.data, w)));
    // Firestore exclui documentos sem o campo usado na ordenação.
    rows = rows.filter(([, e]) => orderBy.every(([f]) => e.data[f] !== undefined));
    const lastDir = orderBy[orderBy.length - 1]?.[1] ?? 'asc';
    rows.sort(([ia, a], [ib, b]) => {
      for (const [f, d] of orderBy) {
        const c = compareValues(a.data[f]!, b.data[f]!);
        if (c !== 0) return d === 'desc' ? -c : c;
      }
      const c = ia < ib ? -1 : ia > ib ? 1 : 0;
      return lastDir === 'desc' ? -c : c;
    });
    const offset = spec.offset ?? 0;
    const end = spec.limit === undefined ? undefined : offset + spec.limit;
    const out = rows.slice(offset, end).map(([, e]) => e);
    this.stats.reads += isCount
      ? Math.max(1, Math.ceil(out.length / 1000))
      : Math.max(1, out.length);
    return out;
  }

  signature(col: string, rows: Entry[]): string {
    const ids = rows.map((e) => `${e.id}@${e.version}`);
    return `${col}|${ids.join(',')}`;
  }

  async get<T extends Data>(col: string, id: string): Promise<T | null> {
    this.stats.reads++;
    const e = this.entry(col, id);
    return e ? (structuredClone(e.data) as T) : null;
  }
  async getMany<T extends Data>(col: string, ids: readonly string[]): Promise<Array<T | null>> {
    return Promise.all(ids.map((id) => this.get<T>(col, id)));
  }
  async query<T extends Data>(col: string, spec: QuerySpec = {}): Promise<T[]> {
    return this.run(col, spec).map((e) => structuredClone(e.data) as T);
  }
  async count(col: string, where: readonly Where[] = []): Promise<number> {
    return this.run(col, { where }, true).length;
  }

  async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const t = new MemoryTx(this);
      const result = await fn(t);
      this.stats.reads += t.reads.size;
      const stale =
        [...t.reads].some(([path, v]) => {
          const [col, id] = splitPath(path);
          return (this.entry(col, id)?.version ?? 0) !== v;
        }) ||
        t.queries.some(
          (q) => this.signature(q.col, this.run(q.col, q.spec, true, false)) !== q.signature,
        );
      if (stale) continue;
      this.apply(t.writes);
      return result;
    }
    throw new ContentionError();
  }

  async commit(writes: readonly Write[]): Promise<void> {
    this.apply(writes);
  }

  /** Aplica todas as escritas ou nenhuma (pré-condições e limites conferidos antes). */
  private apply(writes: readonly Write[]): void {
    if (writes.length === 0) return;
    if (writes.length > MAX_WRITES_PER_COMMIT) throw new Error('too_many_writes_in_commit');
    const seen = new Set<string>();
    const next = new Map<string, Data | null>();
    for (const w of writes) {
      const path = `${w.col}/${w.id}`;
      if (seen.has(path)) throw new Error(`same document written twice in one commit: ${path}`);
      seen.add(path);
      if (!w.id || w.id.includes('/')) throw new Error(`invalid document id: ${path}`);
      const cur = this.entry(w.col, w.id)?.data ?? null;
      switch (w.kind) {
        case 'create':
          assertData(w.data, path);
          if (cur) throw new AlreadyExistsError(path);
          next.set(path, structuredClone(w.data));
          break;
        case 'set':
          assertData(w.data, path);
          next.set(path, structuredClone(w.data));
          break;
        case 'update':
          assertData(w.patch, path, true);
          if (!cur) throw new NotFoundError(path);
          next.set(path, applyPatch(cur, w.patch));
          break;
        case 'merge':
          assertData(w.patch, path, true);
          next.set(path, applyPatch(cur, w.patch));
          break;
        case 'delete':
          next.set(path, null);
          break;
      }
      const d = next.get(path);
      if (d && docBytes(d) > MAX_DOC_BYTES) throw new Error(`document too large: ${path}`);
    }
    this.stats.commits++;
    for (const [path, data] of next) {
      const [col, id] = splitPath(path);
      let c = this.cols.get(col);
      if (!c) {
        c = new Map();
        this.cols.set(col, c);
      }
      this.stats.writes++;
      if (data === null) c.delete(id);
      else c.set(id, { id, data, version: ++this.clock });
    }
  }
}

function splitPath(path: string): [string, string] {
  const i = path.indexOf('/');
  return [path.slice(0, i), path.slice(i + 1)];
}
