import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { errorKey } from '../lib/api';
import { RUN_ERRORS } from '../lib/errors';
import { useOnline } from '../lib/online';
import { useProfile, useReferral, useSaveProfile } from '../lib/queries';
import { btnOutline, btnPrimary, card, field } from '../lib/ui';

function Referral() {
  const { t } = useTranslation();
  const r = useReferral();
  const [copied, setCopied] = useState(false);
  if (!r.data) return null;
  const link = `${window.location.origin}${r.data.path}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <section className={`${card} space-y-2`} aria-labelledby="ref-title" data-testid="referral">
      <h2 id="ref-title" className="font-semibold">
        {t('referral.title')}
      </h2>
      <p className="text-sm text-[var(--text-muted)]">{t('referral.note')}</p>
      <input
        readOnly
        aria-label={t('referral.link')}
        className={field}
        value={link}
        data-testid="referral-link"
      />
      <button type="button" className={btnOutline} onClick={() => void copy()}>
        {copied ? t('share.copied') : t('share.copy')}
      </button>
      <p className="text-sm" data-testid="referral-stats">
        {t('referral.stats', { signups: r.data.signups, converted: r.data.converted })}
      </p>
    </section>
  );
}

export default function ProfilePage() {
  const { t } = useTranslation();
  const online = useOnline();
  const profile = useProfile();
  const save = useSaveProfile();
  const [handle, setHandle] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [bio, setBio] = useState('');
  const [isPublic, setIsPublic] = useState(false);
  const d = profile.data;
  const initialized = useRef(false);
  useEffect(() => {
    // Preenche o formulário só na 1ª carga: um refetch pós-salvar não pode sobrescrever edições em curso.
    if (!d || initialized.current) return;
    initialized.current = true;
    setHandle(d.handle ?? '');
    setDisplayName(d.displayName ?? '');
    setBio(d.bio ?? '');
    setIsPublic(d.public);
  }, [d]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate({
      handle: handle.trim() === '' ? null : handle.trim(),
      displayName: displayName.trim() || undefined,
      bio: bio.trim() === '' ? null : bio.trim(),
      public: isPublic,
    });
  };
  if (profile.isPending) return <p aria-busy="true">…</p>;
  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <h1 className="text-2xl font-bold">{t('profile.title')}</h1>
      <form onSubmit={submit} className={`${card} space-y-3`} data-testid="profile-form">
        <p className="text-sm text-[var(--text-muted)]">{t('profile.note')}</p>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">{t('profile.displayName')}</span>
          <input
            className={field}
            maxLength={80}
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
          />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">{t('profile.handle')}</span>
          <input
            className={field}
            maxLength={30}
            value={handle}
            onChange={(e) => setHandle(e.target.value)}
          />
          <span className="text-xs text-[var(--text-muted)]">{t('profile.handleHint')}</span>
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">{t('profile.bio')}</span>
          <textarea
            className={`${field} min-h-20`}
            maxLength={280}
            value={bio}
            onChange={(e) => setBio(e.target.value)}
          />
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={isPublic}
            onChange={(e) => setIsPublic(e.target.checked)}
          />
          <span>{t('profile.public')}</span>
        </label>
        {save.isError && (
          <p role="alert" className="text-sm text-red-600" data-testid="profile-error">
            {t(errorKey(save.error, RUN_ERRORS))}
          </p>
        )}
        {save.isSuccess && (
          <p className="text-sm text-green-700" data-testid="profile-saved">
            {t('profile.saved')}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" className={btnPrimary} disabled={!online || save.isPending}>
            {t('profile.save')}
          </button>
          {d?.public && d.handle && (
            <Link className="text-sm text-brand-600 underline" to={`/creators/${d.handle}`}>
              {t('profile.view')}
            </Link>
          )}
        </div>
      </form>
      <Referral />
    </div>
  );
}
