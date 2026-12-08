import { syncCatalogEntries } from '../lib/catalog';
import {
  C,
  uniqueId,
  type AgentDoc,
  type CategoryDoc,
  type FlagDoc,
  type SettingDoc,
  type UserDoc,
  type VersionDoc,
} from './model';
import type { Data, Store } from './store';

/**
 * Configuração inicial (antes as migrações 0001/0003/0005/0007). Idempotente: só CRIA o que não
 * existe, nunca sobrescreve (uma flag desligada pelo admin continua desligada). Nenhum dado de
 * demonstração: só flags, marca, categorias e os 3 agentes oficiais determinísticos (R5).
 * Roda sozinho no primeiro acesso de cada isolate quando `system_settings/seed.version` está
 * ausente ou antigo (1 leitura por isolate; ver lib/bootstrap.ts).
 */
export const SEED_VERSION = 1;
/** Data fixa dos registros oficiais (determinística entre ambientes). */
const SEEDED_AT = Date.UTC(2026, 10, 1);

const flag = (key: string, enabled: boolean, description: string): FlagDoc => ({
  id: key,
  key,
  enabled,
  description,
  updatedBy: null,
  updatedAt: SEEDED_AT,
});
export const SEED_FLAGS: FlagDoc[] = [
  flag(
    'monetization_enabled',
    false,
    'Cobranças/planos. Permanece desligada; nenhuma rota de cobrança existe.',
  ),
  flag('signup_open', true, 'Permite novos cadastros.'),
  flag(
    'ai_external_enabled',
    false,
    'Permite o usuário configurar provedor de IA externo (nenhum ativo por padrão).',
  ),
  flag(
    'executions_enabled',
    true,
    'Chave geral: desligada, nenhuma execução nova é aceita (manutenção/incidente).',
  ),
  flag('public_publishing_open', true, 'Permite publicar agentes no marketplace público.'),
];

const setting = (key: string, value: unknown): SettingDoc => ({
  id: key,
  key,
  valueJson: JSON.stringify(value),
  updatedBy: null,
  updatedAt: SEEDED_AT,
});
const SEED_SETTINGS: SettingDoc[] = [
  setting('brand.name', 'AI AgentHub'),
  setting(
    'brand.tagline',
    'Find, configure and run specialist agents for professional tasks — with control over what they can do.',
  ),
];

const category = (id: string, slug: string, nameEn: string, namePt: string, sortOrder: number) =>
  ({
    id,
    slug,
    nameEn,
    namePt,
    nameEs: null,
    sortOrder,
    createdAt: SEEDED_AT,
    updatedAt: SEEDED_AT,
  }) satisfies CategoryDoc;
export const SEED_CATEGORIES: CategoryDoc[] = [
  category('cat-research', 'research', 'Research', 'Pesquisa', 10),
  category('cat-documents', 'documents', 'Documents', 'Documentos', 20),
  category('cat-social-media', 'social-media', 'Social media', 'Redes sociais', 30),
  category('cat-productivity', 'productivity', 'Productivity', 'Produtividade', 40),
  category('cat-data', 'data', 'Data', 'Dados', 50),
];

export const OFFICIAL_PUBLISHER = 'official-publisher';
const PUBLISHER_EMAIL = 'official-publisher@agenthub.invalid';
const PUBLISHER: UserDoc = {
  id: OFFICIAL_PUBLISHER,
  email: PUBLISHER_EMAIL,
  passwordHash: 'disabled',
  platformRole: 'user',
  status: 'suspended',
  emailVerifiedAt: null,
  lastLoginAt: null,
  createdAt: SEEDED_AT,
  updatedAt: SEEDED_AT,
  displayName: null,
  locale: 'en',
  bio: null,
  handle: null,
  profilePublic: false,
};

const LIMITS = {
  maxInputChars: 10000,
  maxSteps: 8,
  maxDurationMs: 3000,
  maxAttempts: 2,
  requireApproval: false,
};

function official(
  key: string,
  name: string,
  description: string,
  objective: string,
  tools: Array<[string, Data]>,
  categoryIds: string[],
): { agent: AgentDoc; version: VersionDoc } {
  const id = `official-${key}`;
  const versionId = `${id}-v1`;
  return {
    agent: {
      id,
      workspaceId: null,
      creatorUserId: OFFICIAL_PUBLISHER,
      slug: key,
      name,
      description,
      visibility: 'public',
      status: 'published',
      currentVersionId: versionId,
      latestVersionId: versionId,
      latestVersion: 1,
      latestVersionStatus: 'published',
      isDemo: false,
      allowTemplate: true,
      categoryIds,
      ratingSum: 0,
      ratingCount: 0,
      installCount: 0,
      createdAt: SEEDED_AT,
      updatedAt: SEEDED_AT,
    },
    version: {
      id: versionId,
      agentId: id,
      version: 1,
      objective,
      instructions: objective,
      outputFormat: 'markdown',
      limits: LIMITS,
      tools: tools
        .map(([k, config]) => ({ key: k, config }))
        .sort((a, b) => (a.key < b.key ? -1 : 1)),
      changelog: null,
      status: 'published',
      createdBy: OFFICIAL_PUBLISHER,
      createdAt: SEEDED_AT,
    },
  };
}

export const OFFICIAL_AGENTS = [
  official(
    'research-assistant',
    'Research Assistant',
    'Paste your research notes and get the cleaned text, key terms, links found, an outline and an extractive summary. Rule-based: it organizes and condenses your text, it does not search the web or generate new content.',
    'Turn pasted research notes into a structured brief (key terms, links, outline, summary).',
    [
      ['text.clean', {}],
      ['text.links', {}],
      ['text.keywords', { n: 8 }],
      ['text.outline', {}],
      ['text.summarize', { sentences: 4 }],
    ],
    ['cat-research'],
  ),
  official(
    'document-summarizer',
    'Document Summarizer',
    'Condenses a pasted document into statistics, an outline, an extractive summary and the action items it contains. Rule-based and deterministic: the summary is made of sentences taken from your text.',
    'Summarize a document into stats, outline, summary and action items.',
    [
      ['text.clean', {}],
      ['text.stats', {}],
      ['text.outline', {}],
      ['text.summarize', { sentences: 5 }],
      ['text.actions', {}],
    ],
    ['cat-documents', 'cat-productivity'],
  ),
  official(
    'social-media-planner',
    'Social Media Planner',
    'Turns a topic and a tone into a weekly post calendar from templates. Rule-based, no AI. Always requires human approval before the result is released, because the posts are meant to be published.',
    'Generate a weekly post calendar from a topic and tone, released only after human approval.',
    [['social.calendar', {}]],
    ['cat-social-media'],
  ),
];

/** Cria o que faltar, numa transação. Devolve quantos documentos foram criados. */
export async function seed(store: Store): Promise<number> {
  return store.tx(async (t) => {
    const plan: Array<[string, string, Data]> = [
      ...SEED_FLAGS.map((d): [string, string, Data] => [C.flags, d.id, d]),
      ...SEED_SETTINGS.map((d): [string, string, Data] => [C.settings, d.id, d]),
      ...SEED_CATEGORIES.flatMap((d): Array<[string, string, Data]> => [
        [C.categories, d.id, d],
        [
          C.uniques,
          uniqueId('category-slug', d.slug),
          { id: uniqueId('category-slug', d.slug), ref: d.id, createdAt: SEEDED_AT },
        ],
      ]),
      [C.users, PUBLISHER.id, PUBLISHER],
      [
        C.uniques,
        uniqueId('email', PUBLISHER_EMAIL),
        { id: uniqueId('email', PUBLISHER_EMAIL), ref: PUBLISHER.id, createdAt: SEEDED_AT },
      ],
      ...OFFICIAL_AGENTS.flatMap(({ agent, version }): Array<[string, string, Data]> => [
        [C.agents, agent.id, agent],
        [C.versions, version.id, version],
        [
          C.uniques,
          uniqueId('agent-slug', agent.slug),
          { id: uniqueId('agent-slug', agent.slug), ref: agent.id, createdAt: SEEDED_AT },
        ],
      ]),
    ];
    const existing = await Promise.all(plan.map(([col, id]) => t.get(col, id)));
    let created = 0;
    const newAgents: AgentDoc[] = [];
    plan.forEach(([col, id, data], i) => {
      if (existing[i]) return;
      t.create(col, id, data);
      created++;
      if (col === C.agents) newAgents.push(data as AgentDoc);
    });
    await syncCatalogEntries(
      t,
      newAgents.map((after) => ({ before: null, after })),
    );
    t.set(C.settings, 'seed.version', {
      id: 'seed.version',
      key: 'seed.version',
      valueJson: JSON.stringify(SEED_VERSION),
      updatedBy: null,
      updatedAt: Date.now(),
    });
    return created;
  });
}
