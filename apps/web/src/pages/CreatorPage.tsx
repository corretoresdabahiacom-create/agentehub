import { useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router';
import { AgentCard } from '../components/AgentCard';
import { useCreator } from '../lib/queries';

export default function CreatorPage() {
  const { t } = useTranslation();
  const { handle = '' } = useParams();
  const creator = useCreator(handle);
  if (creator.isPending) return <p aria-busy="true">…</p>;
  if (creator.isError || !creator.data) {
    return (
      <div className="space-y-3" data-testid="creator-not-found">
        <h1 className="text-2xl font-bold">{t('creator.notFound')}</h1>
        <Link className="text-brand-600 underline" to="/agents">
          {t('market.backToMarket')}
        </Link>
      </div>
    );
  }
  const c = creator.data;
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-3xl font-bold" data-testid="creator-name">
          {c.displayName}
        </h1>
        <p className="text-sm text-[var(--text-muted)]">@{c.handle}</p>
        {c.bio && <p className="mt-2 whitespace-pre-wrap">{c.bio}</p>}
      </header>
      <section aria-labelledby="cr-agents">
        <h2 id="cr-agents" className="mb-3 text-lg font-semibold">
          {t('creator.agents')}
        </h2>
        {c.agents.length === 0 ? (
          <p className="text-[var(--text-muted)]">{t('creator.noAgents')}</p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2" data-testid="creator-agents">
            {c.agents.map((a) => (
              <AgentCard key={a.slug} agent={a} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
