import type { Op, QuerySpec } from './store';

/**
 * Regras de índice do Firestore aplicadas pelo MemoryStore em modo estrito. Cada consulta que o
 * código faz nos testes é conferida contra `firestore.indexes.json` (o mesmo arquivo publicado no
 * projeto), para que uma consulta sem índice composto falhe AQUI e não só em produção.
 *
 * Aproximação (conservadora) das regras do Firestore:
 *  - só igualdades, sem ordenação: atendida pelos índices de campo único (index merging);
 *  - um único campo envolvido (filtro e/ou ordenação): índice de campo único automático;
 *  - com desigualdade, a primeira ordenação precisa ser no campo da desigualdade;
 *  - igualdades + (desigualdade ou ordenação), ou várias ordenações: índice composto
 *    = campos de igualdade (qualquer ordem) + campos de ordenação na ordem pedida.
 */
export interface IndexField {
  fieldPath: string;
  order?: 'ASCENDING' | 'DESCENDING';
  arrayConfig?: 'CONTAINS';
}
export interface IndexDef {
  collectionGroup: string;
  queryScope: 'COLLECTION';
  fields: IndexField[];
}
export interface IndexFile {
  indexes: IndexDef[];
  fieldOverrides: unknown[];
}

const EQUALITY: ReadonlySet<Op> = new Set(['==', 'in', 'array-contains', 'array-contains-any']);
const ARRAY_OPS: ReadonlySet<Op> = new Set(['array-contains', 'array-contains-any']);

export class QueryShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryShapeError';
  }
}

/** Índice composto exigido pela consulta, ou null quando os automáticos bastam. */
export function requiredIndex(col: string, spec: QuerySpec): IndexDef | null {
  const where = spec.where ?? [];
  const orderBy = spec.orderBy ?? [];
  const eq = where.filter(([, op]) => EQUALITY.has(op));
  const ineq = where.filter(([, op]) => !EQUALITY.has(op));
  const ineqFields = [...new Set(ineq.map(([f]) => f))];
  if (ineqFields.length > 1) {
    throw new QueryShapeError(
      `${col}: desigualdade em mais de um campo (${ineqFields.join(', ')})`,
    );
  }
  const ineqField = ineqFields[0];
  if (ineqField && orderBy.length > 0 && orderBy[0]?.[0] !== ineqField) {
    throw new QueryShapeError(`${col}: a primeira ordenação deve ser no campo ${ineqField}`);
  }
  for (const [f] of orderBy) {
    if (eq.some(([ef]) => ef === f)) {
      throw new QueryShapeError(`${col}: ordenação em campo filtrado por igualdade (${f})`);
    }
  }
  const order: Array<[string, 'asc' | 'desc']> = orderBy.map(([f, d]) => [f, d]);
  if (ineqField && order.length === 0) order.push([ineqField, 'asc']);

  const fields = new Set([...where.map(([f]) => f), ...order.map(([f]) => f)]);
  if (order.length === 0) return null; // só igualdades
  if (fields.size <= 1) return null; // campo único
  if (eq.length === 0 && order.length === 1) return null;

  const eqFields: IndexField[] = [];
  for (const [f, op] of eq) {
    if (eqFields.some((x) => x.fieldPath === f)) continue;
    eqFields.push(
      ARRAY_OPS.has(op)
        ? { fieldPath: f, arrayConfig: 'CONTAINS' }
        : { fieldPath: f, order: 'ASCENDING' },
    );
  }
  return {
    collectionGroup: col,
    queryScope: 'COLLECTION',
    fields: [
      ...eqFields,
      ...order.map(([f, d]): IndexField => ({
        fieldPath: f,
        order: d === 'desc' ? 'DESCENDING' : 'ASCENDING',
      })),
    ],
  };
}

const key = (f: IndexField) => `${f.fieldPath}:${f.arrayConfig ?? f.order}`;

/** O índice publicado atende o exigido? (igualdades em qualquer ordem, ordenação exata.) */
export function indexCovers(defined: IndexDef, required: IndexDef, eqCount: number): boolean {
  if (defined.collectionGroup !== required.collectionGroup) return false;
  if (defined.fields.length !== required.fields.length) return false;
  const reqEq = new Set(required.fields.slice(0, eqCount).map(key));
  const defEq = new Set(defined.fields.slice(0, eqCount).map(key));
  if (reqEq.size !== defEq.size || [...reqEq].some((k) => !defEq.has(k))) return false;
  return required.fields
    .slice(eqCount)
    .every((f, i) => key(f) === key(defined.fields[eqCount + i]!));
}

export function assertIndexed(file: IndexFile, col: string, spec: QuerySpec): void {
  const req = requiredIndex(col, spec);
  if (!req) return;
  const eqLen = new Set((spec.where ?? []).filter(([, op]) => EQUALITY.has(op)).map(([f]) => f))
    .size;
  if (!file.indexes.some((d) => indexCovers(d, req, eqLen))) {
    throw new QueryShapeError(
      `missing_index ${col}: ${JSON.stringify(req.fields)} (adicione em firestore.indexes.json)`,
    );
  }
}
