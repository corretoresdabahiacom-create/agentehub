import type { Bindings } from '../env';
import { HttpError } from '../lib/http';
import { FirestoreStore } from './firestore-store';
import { parseServiceAccount } from './google-auth';
import { MemoryStore } from './memory-store';
import { C, type SettingDoc } from './model';
import { seed, SEED_VERSION } from './seed';
import type { Store } from './store';

let memory: MemoryStore | null = null;
const firestores = new Map<string, FirestoreStore>();

/** Store em memória do processo (testes e E2E local). Nunca usado com ENVIRONMENT=production. */
export function memoryStore(): MemoryStore {
  return (memory ??= new MemoryStore({ strictIndexes: true }));
}

/**
 * Escolhe o backend pelo ambiente. Produção exige Firestore com service account; sem ela a API
 * responde 503 (falha fechada, nada de cair silenciosamente para memória).
 */
export function storeOf(env: Bindings): Store {
  const backend = env.DATA_BACKEND || 'firestore';
  if (backend === 'memory') {
    if (env.ENVIRONMENT === 'production') {
      throw new HttpError(
        503,
        'storage_unavailable',
        'In-memory storage is not allowed in production',
      );
    }
    return memoryStore();
  }
  if (backend !== 'firestore') throw new HttpError(503, 'storage_unavailable', 'Unknown backend');
  const projectId = env.FIREBASE_PROJECT_ID;
  const raw = env.FIREBASE_SERVICE_ACCOUNT;
  if (!projectId || !raw) {
    throw new HttpError(503, 'storage_unavailable', 'Database is not configured');
  }
  const key = `${projectId}|${env.FIREBASE_DATABASE_ID ?? ''}|${raw.length}`;
  let s = firestores.get(key);
  if (!s) {
    let sa;
    try {
      sa = parseServiceAccount(raw);
    } catch {
      throw new HttpError(503, 'storage_unavailable', 'Database credentials are invalid');
    }
    s = new FirestoreStore(projectId, sa, undefined, env.FIREBASE_DATABASE_ID || '(default)');
    firestores.set(key, s);
  }
  return s;
}

const seeded = new WeakMap<Store, Promise<void>>();

/** Garante a configuração inicial uma vez por isolate (1 leitura quando já está em dia). */
export function ensureSeeded(store: Store): Promise<void> {
  let p = seeded.get(store);
  if (!p) {
    p = (async () => {
      const v = await store.get<SettingDoc>(C.settings, 'seed.version');
      if (!v || Number(JSON.parse(v.valueJson)) < SEED_VERSION) await seed(store);
    })();
    seeded.set(store, p);
    p.catch(() => seeded.delete(store));
  }
  return p;
}

/** Só testes/E2E: zera o store em memória e aplica a configuração inicial de novo. */
export async function resetMemoryStore(): Promise<MemoryStore> {
  const m = memoryStore();
  m.reset();
  seeded.delete(m);
  await ensureSeeded(m);
  m.stats.reads = 0;
  m.stats.writes = 0;
  m.stats.commits = 0;
  return m;
}
