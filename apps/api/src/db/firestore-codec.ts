import {
  isDeleteField,
  isIncrement,
  type Data,
  type Op,
  type Patch,
  type QuerySpec,
  type Value,
  type Write,
} from './store';

/**
 * Conversão entre valores JS e o formato JSON da API REST do Firestore (v1). Funções puras,
 * testadas sem rede (test/firestore-codec.test.ts).
 */
export type FsValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { stringValue: string }
  | { arrayValue: { values?: FsValue[] } }
  | { mapValue: { fields?: Record<string, FsValue> } }
  | { timestampValue: string };

export function encodeValue(v: Value): FsValue {
  if (v === null) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    return Number.isSafeInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  return { mapValue: { fields: encodeFields(v) } };
}

export function encodeFields(data: Data): Record<string, FsValue> {
  const out: Record<string, FsValue> = {};
  for (const [k, v] of Object.entries(data)) out[k] = encodeValue(v);
  return out;
}

export function decodeValue(v: FsValue): Value {
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('timestampValue' in v) return Date.parse(v.timestampValue);
  if ('arrayValue' in v) return (v.arrayValue.values ?? []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields ?? {});
  throw new TypeError('unsupported Firestore value');
}

export function decodeFields(fields: Record<string, FsValue>): Data {
  const out: Data = {};
  for (const [k, v] of Object.entries(fields)) out[k] = decodeValue(v);
  return out;
}

/** Caminho de campo: nomes simples ficam como estão; os demais vão entre crases. */
export const fieldPath = (name: string) =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name.replace(/[`\\]/g, (m) => `\\${m}`)}\``;

const OPS: Record<Op, string> = {
  '==': 'EQUAL',
  '!=': 'NOT_EQUAL',
  '<': 'LESS_THAN',
  '<=': 'LESS_THAN_OR_EQUAL',
  '>': 'GREATER_THAN',
  '>=': 'GREATER_THAN_OR_EQUAL',
  in: 'IN',
  'not-in': 'NOT_IN',
  'array-contains': 'ARRAY_CONTAINS',
  'array-contains-any': 'ARRAY_CONTAINS_ANY',
};

export function encodeQuery(col: string, spec: QuerySpec = {}) {
  const filters = (spec.where ?? []).map(([f, op, value]) => {
    const field = { fieldPath: fieldPath(f) };
    if (value === null && (op === '==' || op === '!=')) {
      return { unaryFilter: { op: op === '==' ? 'IS_NULL' : 'IS_NOT_NULL', field } };
    }
    return { fieldFilter: { field, op: OPS[op], value: encodeValue(value) } };
  });
  const q: Record<string, unknown> = { from: [{ collectionId: col }] };
  if (filters.length === 1) q['where'] = filters[0];
  else if (filters.length > 1) q['where'] = { compositeFilter: { op: 'AND', filters } };
  if (spec.orderBy?.length) {
    q['orderBy'] = spec.orderBy.map(([f, d]) => ({
      field: { fieldPath: fieldPath(f) },
      direction: d === 'desc' ? 'DESCENDING' : 'ASCENDING',
    }));
  }
  if (spec.offset) q['offset'] = spec.offset;
  if (spec.limit !== undefined) q['limit'] = spec.limit;
  return q;
}

/** Converte uma escrita da camada de dados numa `Write` do método `commit` da API REST. */
export function encodeWrite(docName: (col: string, id: string) => string, w: Write) {
  const name = docName(w.col, w.id);
  switch (w.kind) {
    case 'create':
      return { update: { name, fields: encodeFields(w.data) }, currentDocument: { exists: false } };
    case 'set':
      return { update: { name, fields: encodeFields(w.data) } };
    case 'delete':
      return { delete: name };
    case 'update':
    case 'merge': {
      const fields: Data = {};
      const mask: string[] = [];
      const transforms: Array<Record<string, unknown>> = [];
      for (const [k, v] of Object.entries(w.patch as Patch)) {
        if (isIncrement(v)) {
          transforms.push({ fieldPath: fieldPath(k), increment: encodeValue(v.by) });
        } else if (isDeleteField(v)) {
          mask.push(fieldPath(k)); // no mask e fora de `fields` => o campo é apagado
        } else {
          fields[k] = v;
          mask.push(fieldPath(k));
        }
      }
      return {
        update: { name, fields: encodeFields(fields) },
        updateMask: { fieldPaths: mask },
        ...(transforms.length ? { updateTransforms: transforms } : {}),
        ...(w.kind === 'update' ? { currentDocument: { exists: true } } : {}),
      };
    }
  }
}
