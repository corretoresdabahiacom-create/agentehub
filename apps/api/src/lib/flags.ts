import { HttpError } from './http';

/** Lê uma feature flag. Flag ausente usa o padrão informado. */
export async function flagEnabled(
  db: D1Database,
  key: string,
  fallback: boolean,
): Promise<boolean> {
  const row = await db
    .prepare('SELECT enabled FROM feature_flags WHERE key = ?')
    .bind(key)
    .first<{ enabled: number }>();
  return row ? row.enabled === 1 : fallback;
}

export async function requireFlag(
  db: D1Database,
  key: string,
  code: string,
  message: string,
): Promise<void> {
  if (!(await flagEnabled(db, key, true))) throw new HttpError(503, code, message);
}
