import { REPORT_REASONS } from '@agenthub/shared';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation } from '@tanstack/react-query';
import { api, errorKey } from '../lib/api';
import { RUN_ERRORS } from '../lib/errors';
import { useOnline } from '../lib/online';
import { useMe } from '../lib/queries';
import { btnOutline, field } from '../lib/ui';

/** Denunciar um agente público: vai para a fila de moderação (uma denúncia por usuário e agente). */
export function ReportPanel({ slug }: { slug: string }) {
  const { t } = useTranslation();
  const me = useMe();
  const online = useOnline();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<(typeof REPORT_REASONS)[number]>('spam');
  const [details, setDetails] = useState('');
  const send = useMutation({
    mutationFn: () => api.report(slug, { reason, details: details.trim() || undefined }),
  });
  if (!me.data) return null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send.mutate();
  };
  if (send.isSuccess) {
    return (
      <p className="text-sm text-[var(--text-muted)]" data-testid="report-sent">
        {t('report.sent')}
      </p>
    );
  }
  return (
    <section data-testid="report-panel" className="space-y-2">
      {!open ? (
        <button
          type="button"
          className="text-sm text-[var(--text-muted)] underline"
          onClick={() => setOpen(true)}
        >
          {t('report.open')}
        </button>
      ) : (
        <form onSubmit={submit} className="space-y-2 rounded-lg border border-[var(--border)] p-4">
          <h2 className="font-semibold">{t('report.title')}</h2>
          <select
            className={field}
            aria-label={t('report.reason')}
            value={reason}
            onChange={(e) => setReason(e.target.value as typeof reason)}
          >
            {REPORT_REASONS.map((r) => (
              <option key={r} value={r}>
                {t(`report.reasons.${r}`)}
              </option>
            ))}
          </select>
          <textarea
            className={`${field} min-h-16`}
            maxLength={500}
            aria-label={t('report.details')}
            placeholder={t('report.details')}
            value={details}
            onChange={(e) => setDetails(e.target.value)}
          />
          {send.isError && (
            <p role="alert" className="text-sm text-red-600">
              {t(errorKey(send.error, RUN_ERRORS))}
            </p>
          )}
          <button type="submit" className={btnOutline} disabled={!online || send.isPending}>
            {t('report.submit')}
          </button>
        </form>
      )}
    </section>
  );
}
