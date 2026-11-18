import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { errorKey } from '../lib/api';
import { RUN_ERRORS } from '../lib/errors';
import { useOnline } from '../lib/online';
import { useFromTemplate, useMe } from '../lib/queries';
import { btnOutline, field } from '../lib/ui';

export function TemplatePanel({ slug }: { slug: string }) {
  const { t } = useTranslation();
  const me = useMe();
  const online = useOnline();
  const navigate = useNavigate();
  const make = useFromTemplate(slug);
  const [ws, setWs] = useState('');
  if (!me.data) return null;
  const list = me.data.memberships;
  const chosen = ws || list[0]?.workspaceId || '';
  return (
    <section
      className="space-y-2 rounded-lg border border-[var(--border)] p-4"
      data-testid="template-panel"
      aria-labelledby="tpl-title"
    >
      <h2 id="tpl-title" className="font-semibold">
        {t('template.title')}
      </h2>
      <p className="text-sm text-[var(--text-muted)]">{t('template.note')}</p>
      {list.length > 1 && (
        <select
          className={field}
          aria-label={t('market.workspace')}
          value={chosen}
          onChange={(e) => setWs(e.target.value)}
        >
          {list.map((m) => (
            <option key={m.workspaceId} value={m.workspaceId}>
              {m.workspaceName} — {m.organizationName}
            </option>
          ))}
        </select>
      )}
      <button
        type="button"
        className={btnOutline}
        disabled={!online || make.isPending || !chosen}
        onClick={() => make.mutate(chosen, { onSuccess: (a) => void navigate(`/builder/${a.id}`) })}
      >
        {t('template.use')}
      </button>
      {make.isError && (
        <p role="alert" className="text-sm text-red-600">
          {t(errorKey(make.error, RUN_ERRORS))}
        </p>
      )}
    </section>
  );
}
