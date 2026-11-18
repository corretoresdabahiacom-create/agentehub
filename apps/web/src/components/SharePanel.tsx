import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMe, useReferral } from '../lib/queries';
import { btnOutline } from '../lib/ui';

/** Compartilhar = copiar/abrir o link público /p/:slug. Com login, o link leva o código de indicação. */
export function SharePanel({ slug, name }: { slug: string; name: string }) {
  const { t } = useTranslation();
  const me = useMe();
  const referral = useReferral(Boolean(me.data));
  const [copied, setCopied] = useState(false);
  const code = me.data ? referral.data?.code : undefined;
  const url = `${window.location.origin}/p/${encodeURIComponent(slug)}${code ? `?ref=${code}` : ''}`;
  const canShare = typeof navigator.share === 'function';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <section
      className="space-y-2 rounded-lg border border-[var(--border)] p-4"
      data-testid="share-panel"
      aria-labelledby="share-title"
    >
      <h2 id="share-title" className="font-semibold">
        {t('share.title')}
      </h2>
      <input
        readOnly
        aria-label={t('share.link')}
        className="w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
        value={url}
        data-testid="share-url"
      />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={btnOutline} onClick={() => void copy()}>
          {copied ? t('share.copied') : t('share.copy')}
        </button>
        {canShare && (
          <button
            type="button"
            className={btnOutline}
            onClick={() => void navigator.share({ title: name, url }).catch(() => undefined)}
          >
            {t('share.native')}
          </button>
        )}
      </div>
      <p className="text-xs text-[var(--text-muted)]">
        {code ? t('share.withRef') : t('share.noRef')}
      </p>
    </section>
  );
}
