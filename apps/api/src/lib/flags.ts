import { C, type FlagDoc } from '../db/model';
import type { Reader } from '../db/store';
import { HttpError } from './http';

/** Lê uma feature flag. Flag ausente usa o padrão informado. */
export async function flagEnabled(db: Reader, key: string, fallback: boolean): Promise<boolean> {
  const f = await db.get<FlagDoc>(C.flags, key);
  return f ? f.enabled : fallback;
}

export async function requireFlag(
  db: Reader,
  key: string,
  code: string,
  message: string,
): Promise<void> {
  if (!(await flagEnabled(db, key, true))) throw new HttpError(503, code, message);
}
