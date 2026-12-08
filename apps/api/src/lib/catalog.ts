import type { AgentSummary, CategoryInfo } from '@agenthub/shared';
import {
  C,
  CATALOG_ID,
  type AgentDoc,
  type CatalogDoc,
  type CatalogEntry,
  type CategoryDoc,
  type FavoriteDoc,
  type InstallationDoc,
} from '../db/model';
import type { Reader, Tx } from '../db/store';

/**
 * Índice do marketplace (documento `catalog/public`). Contém só agentes VISÍVEIS: públicos,
 * publicados e com versão vigente. Toda transação que muda um agente visível (ou o torna
 * visível/invisível) chama `syncCatalogEntries` com o antes/depois, dentro da MESMA transação.
 */
export const isVisible = (a: Pick<AgentDoc, 'visibility' | 'status' | 'currentVersionId'>) =>
  a.visibility === 'public' && a.status === 'published' && a.currentVersionId !== null;

export const entryOf = (a: AgentDoc): CatalogEntry => ({
  id: a.id,
  slug: a.slug,
  name: a.name,
  description: a.description,
  isDemo: a.isDemo,
  categoryIds: a.categoryIds,
  ratingSum: a.ratingSum,
  ratingCount: a.ratingCount,
  installCount: a.installCount,
  creatorUserId: a.creatorUserId,
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
});

export interface AgentChange {
  before: AgentDoc | null;
  after: AgentDoc;
}

/** Atualiza as entradas do índice para as mudanças dadas (lê o índice dentro da transação). */
export async function syncCatalogEntries(t: Tx, changes: AgentChange[]): Promise<void> {
  const relevant = changes.filter((c) => (c.before && isVisible(c.before)) || isVisible(c.after));
  if (relevant.length === 0) return;
  const cur = await t.get<CatalogDoc>(C.catalog, CATALOG_ID);
  const entries = { ...(cur?.entries ?? {}) };
  for (const { after } of relevant) {
    if (isVisible(after)) entries[after.id] = entryOf(after);
    else delete entries[after.id];
  }
  t.set(C.catalog, CATALOG_ID, { id: CATALOG_ID, entries, updatedAt: Date.now() });
}

/** Grava o agente e mantém o índice coerente (uso padrão em toda escrita de agente). */
export async function putAgents(t: Tx, changes: AgentChange[]): Promise<void> {
  for (const { after } of changes) t.set(C.agents, after.id, after);
  await syncCatalogEntries(t, changes);
}

export async function readCatalog(r: Reader): Promise<CatalogEntry[]> {
  const doc = await r.get<CatalogDoc>(C.catalog, CATALOG_ID);
  return Object.values(doc?.entries ?? {});
}

export async function allCategories(r: Reader): Promise<CategoryDoc[]> {
  const cats = await r.query<CategoryDoc>(C.categories, { orderBy: [['sortOrder', 'asc']] });
  return cats;
}

export const ratingAvgOf = (sum: number, count: number): number | null =>
  count > 0 ? Math.round((sum / count) * 100) / 100 : null;

/** Monta os resumos públicos (com favoritos/instalações do usuário, quando autenticado). */
export async function toSummaries(
  r: Reader,
  entries: Array<CatalogEntry | AgentDoc>,
  userId: string | null,
): Promise<AgentSummary[]> {
  if (entries.length === 0) return [];
  const cats = await allCategories(r);
  const byId = new Map(cats.map((c) => [c.id, c]));
  let favs = new Set<string>();
  const installs = new Map<string, string[]>();
  if (userId) {
    const [f, i] = await Promise.all([
      r.query<FavoriteDoc>(C.favorites, { where: [['userId', '==', userId]] }),
      r.query<InstallationDoc>(C.installations, {
        where: [
          ['userId', '==', userId],
          ['status', '==', 'active'],
        ],
      }),
    ]);
    favs = new Set(f.map((x) => x.agentId));
    for (const x of i.sort((a, b) => a.createdAt - b.createdAt)) {
      installs.set(x.agentId, [...(installs.get(x.agentId) ?? []), x.workspaceId]);
    }
  }
  return entries.map((e) => ({
    slug: e.slug,
    name: e.name,
    description: e.description,
    isDemo: e.isDemo,
    categories: e.categoryIds
      .map((id) => byId.get(id))
      .filter((c): c is CategoryDoc => Boolean(c))
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((c): CategoryInfo => ({
        slug: c.slug,
        nameEn: c.nameEn,
        namePt: c.namePt,
        nameEs: c.nameEs,
      })),
    ratingAvg: ratingAvgOf(e.ratingSum, e.ratingCount),
    ratingCount: e.ratingCount,
    installCount: e.installCount,
    createdAt: e.createdAt,
    ...(userId
      ? { favorited: favs.has(e.id), installedWorkspaceIds: installs.get(e.id) ?? [] }
      : {}),
  }));
}
