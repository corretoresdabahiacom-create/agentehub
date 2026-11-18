import { SEO_LOCALES } from '@agenthub/shared';
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../env';
import { SUMMARY_COLUMNS, toSummaries, VISIBLE, type AgentRow } from './agents';

/**
 * SEO e compartilhamento (Fase 5): /p/:slug (página pública leve renderizada no Worker, com meta
 * tags por agente, canonical, Open Graph e hreflang), /sitemap.xml e /robots.txt.
 * Só agentes PÚBLICOS e PUBLICADOS aparecem. Todo texto dinâmico é escapado.
 * Locais: EN e PT. O ES existe na estrutura i18n, mas NÃO é anunciado (hreflang) enquanto estiver vazio.
 */
export const seoRoutes = new Hono<AppEnv>();

type Lang = (typeof SEO_LOCALES)[number];
const T: Record<Lang, Record<string, string>> = {
  en: {
    open: 'Open in AI AgentHub',
    tools: 'Authorized tools',
    approval: 'Ends in human approval before anything is released.',
    noAi: 'Deterministic: this agent does not use generative AI.',
    rating: 'Rating',
    noRatings: 'No ratings yet',
    installs: 'Installs',
    by: 'By',
    home: 'AI AgentHub',
    market: 'Marketplace',
  },
  pt: {
    open: 'Abrir no AI AgentHub',
    tools: 'Ferramentas autorizadas',
    approval: 'Termina em aprovação humana antes de liberar qualquer resultado.',
    noAi: 'Determinístico: este agente não usa IA generativa.',
    rating: 'Avaliação',
    noRatings: 'Ainda sem avaliações',
    installs: 'Instalações',
    by: 'Por',
    home: 'AI AgentHub',
    market: 'Marketplace',
  },
};

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const xml = esc;

function origin(c: Context<AppEnv>): string {
  const first = c.env.APP_ORIGINS.split(',')
    .map((s) => s.trim())
    .find((s) => /^https:\/\/[^/\s]+$/.test(s));
  return first ?? new URL(c.req.url).origin;
}
const langOf = (q: string | undefined): Lang => (q === 'pt' ? 'pt' : 'en');
const refOf = (q: string | undefined) =>
  q && /^[A-Z2-9]{8}$/.test(q.toUpperCase()) ? q.toUpperCase() : null;

function pub(c: Context<AppEnv>, body: string, type: string) {
  return c.body(body, 200, {
    'Content-Type': type,
    'Cache-Control': 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
  });
}

seoRoutes.get('/robots.txt', (c) =>
  pub(
    c,
    `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${origin(c)}/sitemap.xml\n`,
    'text/plain; charset=utf-8',
  ),
);

seoRoutes.get('/sitemap.xml', async (c) => {
  const base = origin(c);
  const { results } = await c.env.DB.prepare(
    `SELECT a.slug, a.updated_at FROM agents a WHERE ${VISIBLE} ORDER BY a.slug LIMIT 1000`,
  ).all<{ slug: string; updated_at: number }>();
  const url = (path: string, lastmod?: number) => {
    const alts = SEO_LOCALES.map(
      (l) =>
        `<xhtml:link rel="alternate" hreflang="${l}" href="${xml(`${base}${path}${l === 'en' ? '' : `?lang=${l}`}`)}"/>`,
    ).join('');
    const xdef = `<xhtml:link rel="alternate" hreflang="x-default" href="${xml(base + path)}"/>`;
    return `<url><loc>${xml(base + path)}</loc>${lastmod ? `<lastmod>${new Date(lastmod).toISOString().slice(0, 10)}</lastmod>` : ''}${alts}${xdef}</url>`;
  };
  const body =
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">` +
    `<url><loc>${xml(base)}/</loc></url><url><loc>${xml(base)}/agents</loc></url>` +
    results.map((r) => url(`/p/${encodeURIComponent(r.slug)}`, r.updated_at)).join('') +
    `</urlset>\n`;
  return pub(c, body, 'application/xml; charset=utf-8');
});

seoRoutes.get('/p/:slug', async (c) => {
  const db = c.env.DB;
  const row = await db
    .prepare(
      `SELECT ${SUMMARY_COLUMNS}, a.current_version_id, a.creator_user_id FROM agents a WHERE a.slug = ? AND ${VISIBLE}`,
    )
    .bind(c.req.param('slug'))
    .first<AgentRow & { current_version_id: string; creator_user_id: string }>();
  const lang = langOf(c.req.query('lang'));
  const t = T[lang];
  const base = origin(c);
  if (!row) {
    return c.html(
      `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>404 · AI AgentHub</title></head><body><h1>404</h1><p><a href="/agents">${esc(t['market'] ?? '')}</a></p></body></html>`,
      404,
      { 'Cache-Control': 'no-store' },
    );
  }
  const [summary] = await toSummaries(db, [row], null);
  const tools = await db
    .prepare('SELECT tool_key FROM agent_tools WHERE agent_version_id = ? ORDER BY tool_key')
    .bind(row.current_version_id)
    .all<{ tool_key: string }>();
  const creator = await db
    .prepare(
      `SELECT handle, display_name FROM user_profiles WHERE user_id = ? AND profile_public = 1 AND handle IS NOT NULL`,
    )
    .bind(row.creator_user_id)
    .first<{ handle: string; display_name: string | null }>();

  const path = `/p/${encodeURIComponent(row.slug)}`;
  const canonical = `${base}${path}${lang === 'en' ? '' : `?lang=${lang}`}`;
  const ref = refOf(c.req.query('ref'));
  const cta = `/agents/${encodeURIComponent(row.slug)}${ref ? `?ref=${ref}` : ''}`;
  const title = `${row.name} · AI AgentHub`;
  const desc = (row.description || row.name).slice(0, 200);
  const alts = SEO_LOCALES.map(
    (l) =>
      `<link rel="alternate" hreflang="${l}" href="${esc(`${base}${path}${l === 'en' ? '' : `?lang=${l}`}`)}">`,
  ).join('\n');
  const ld = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: row.name,
    description: desc,
    url: canonical,
    applicationCategory: 'BusinessApplication',
    ...(summary && summary.ratingAvg !== null
      ? {
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue: summary.ratingAvg,
            ratingCount: summary.ratingCount,
          },
        }
      : {}),
  }).replace(/</g, '\\u003c');
  const html = `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${esc(canonical)}">
${alts}
<link rel="alternate" hreflang="x-default" href="${esc(base + path)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="AI AgentHub">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:locale" content="${lang === 'pt' ? 'pt_BR' : 'en_US'}">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}">
<link rel="stylesheet" href="/offline.css">
<script type="application/ld+json">${ld}</script>
</head>
<body>
<main>
<p><a href="/">${esc(t['home'] ?? '')}</a> / <a href="/agents">${esc(t['market'] ?? '')}</a></p>
<h1>${esc(row.name)}</h1>
<p>${esc(row.description)}</p>
${creator ? `<p>${esc(t['by'] ?? '')} <a href="/creators/${encodeURIComponent(creator.handle)}">${esc(creator.display_name ?? creator.handle)}</a></p>` : ''}
<p>${esc(t['rating'] ?? '')}: ${summary && summary.ratingAvg !== null ? `${summary.ratingAvg} (${summary.ratingCount})` : esc(t['noRatings'] ?? '')} · ${esc(t['installs'] ?? '')}: ${row.install_count}</p>
<h2>${esc(t['tools'] ?? '')}</h2>
<ul>${tools.results.map((x) => `<li>${esc(x.tool_key)}</li>`).join('')}</ul>
${tools.results.some((x) => x.tool_key === 'ai.generate') ? '' : `<p>${esc(t['noAi'] ?? '')}</p>`}
<p><a href="${esc(cta)}" data-testid="share-cta">${esc(t['open'] ?? '')}</a></p>
</main>
</body>
</html>`;
  return c.body(html, 200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=300',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
});
