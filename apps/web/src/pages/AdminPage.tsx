import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorKey } from '../lib/api';
import { RUN_ERRORS } from '../lib/errors';
import { btnOutline, btnPrimary, card, field } from '../lib/ui';

type Row = Record<string, string | number | boolean | null>;
const TABS = [
  'overview',
  'users',
  'organizations',
  'agents',
  'reports',
  'reviews',
  'categories',
  'flags',
  'logs',
  'quotas',
] as const;
type Tab = (typeof TABS)[number];

interface AdminMetrics {
  generatedAt: number | string;
  users: { total: number; newLast7d: number; byStatus: Record<string, number> };
  organizations: Record<string, number>;
  agents: { byStatus: Record<string, number> };
  installations: number;
  reports: Record<string, number>;
  executions: {
    total: number;
    last7dByStatus: Record<string, number>;
    topFailureReasons: Array<{ reason: string; n: number }>;
  };
  usageToday: Record<string, number>;
}

function useAdminQuery<T>(path: string) {
  return useQuery({ queryKey: ['admin', path], queryFn: () => api.adminGet<T>(path) });
}
function useAdminAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { method?: 'POST' | 'PUT'; path: string; body?: unknown }) =>
      api.adminSend(v.method ?? 'POST', v.path, v.body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin'] }),
  });
}
function ErrorLine({ error }: { error: unknown }) {
  const { t } = useTranslation();
  return error ? (
    <p role="alert" className="text-sm text-red-600">
      {t(errorKey(error, RUN_ERRORS))}
    </p>
  ) : null;
}
const fmtDate = (v: unknown, lang: string) =>
  typeof v === 'number' && v > 0 ? new Date(v).toLocaleString(lang) : '—';

/** Tabela paginada genérica; `actions` renderiza os botões de cada linha. */
function Table(props: {
  path: string;
  listKey: string;
  cols: string[];
  actions?: (row: Row) => ReactNode;
  testPrefix: string;
  rowId: (row: Row) => string;
}) {
  const { t, i18n } = useTranslation();
  const [page, setPage] = useState(1);
  const sep = props.path.includes('?') ? '&' : '?';
  const q = useAdminQuery<Record<string, unknown>>(`${props.path}${sep}page=${page}`);
  const rows = (q.data?.[props.listKey] as Row[] | undefined) ?? [];
  const total = (q.data?.total as number | undefined) ?? 0;
  const size = (q.data?.pageSize as number | undefined) ?? 25;
  if (q.isPending) return <p aria-busy="true">…</p>;
  if (q.isError) return <ErrorLine error={q.error} />;
  return (
    <div className="space-y-2">
      {rows.length === 0 && <p className="text-sm text-[var(--text-muted)]">{t('admin.empty')}</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="text-[var(--text-muted)]">
              {props.cols.map((c) => (
                <th key={c} className="py-1 pr-3">
                  {t(`admin.col.${c}`)}
                </th>
              ))}
              {props.actions && <th />}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr
                key={props.rowId(r)}
                className="border-t border-[var(--border)]"
                data-testid={`${props.testPrefix}-${props.rowId(r)}`}
              >
                {props.cols.map((c) => (
                  <td key={c} className="py-2 pr-3 align-top">
                    {c.endsWith('At') ? fmtDate(r[c], i18n.language) : String(r[c] ?? '—')}
                  </td>
                ))}
                {props.actions && <td className="py-2">{props.actions(r)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {total > size && (
        <div className="flex gap-2">
          <button
            type="button"
            className={btnOutline}
            disabled={page <= 1}
            onClick={() => setPage(page - 1)}
          >
            {t('team.prev')}
          </button>
          <button
            type="button"
            className={btnOutline}
            disabled={page * size >= total}
            onClick={() => setPage(page + 1)}
          >
            {t('team.next')}
          </button>
        </div>
      )}
    </div>
  );
}

function Overview() {
  const { t } = useTranslation();
  const m = useAdminQuery<AdminMetrics>('metrics');
  if (!m.data) return <p aria-busy="true">…</p>;
  const d = m.data;
  const item = (label: string, value: unknown) => (
    <div key={label} className={`${card} text-center`}>
      <p className="text-2xl font-bold">{String(value ?? 0)}</p>
      <p className="text-xs text-[var(--text-muted)]">{label}</p>
    </div>
  );
  return (
    <div className="space-y-3" data-testid="metrics">
      <p className="text-xs text-[var(--text-muted)]">
        {t('admin.metricsNote', { time: new Date(d.generatedAt).toLocaleString() })}
      </p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {item(t('admin.m.users'), d.users.total)}
        {item(t('admin.m.newUsers'), d.users.newLast7d)}
        {item(t('admin.m.suspendedUsers'), d.users.byStatus.suspended ?? 0)}
        {item(t('admin.m.companies'), d.organizations.company ?? 0)}
        {item(t('admin.m.agentsPublished'), d.agents.byStatus.published ?? 0)}
        {item(t('admin.m.agentsSuspended'), d.agents.byStatus.suspended ?? 0)}
        {item(t('admin.m.installs'), d.installations)}
        {item(t('admin.m.openReports'), d.reports.open ?? 0)}
        {item(t('admin.m.executions'), d.executions.total)}
        {item(t('admin.m.completed7d'), d.executions.last7dByStatus.completed ?? 0)}
        {item(t('admin.m.failed7d'), d.executions.last7dByStatus.failed ?? 0)}
        {item(t('admin.m.executionsToday'), d.usageToday.execution ?? 0)}
      </div>
      {d.executions.topFailureReasons.length > 0 && (
        <section className={card}>
          <h3 className="mb-1 font-semibold">{t('admin.m.failureReasons')}</h3>
          <ul className="text-sm">
            {d.executions.topFailureReasons.map((f) => (
              <li key={f.reason}>
                {f.reason}: {f.n}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function Flags() {
  const { t } = useTranslation();
  const q = useAdminQuery<{
    flags: Array<{ key: string; enabled: boolean; locked: boolean; description: string | null }>;
  }>('flags');
  const act = useAdminAction();
  return (
    <div className="space-y-2" data-testid="flags">
      <p className="text-sm text-[var(--text-muted)]">{t('admin.flagsNote')}</p>
      <ErrorLine error={act.error} />
      <ul className="space-y-2">
        {q.data?.flags.map((f) => (
          <li
            key={f.key}
            className={`${card} flex items-start justify-between gap-3`}
            data-testid={`flag-${f.key}`}
          >
            <div>
              <p className="font-mono text-sm">{f.key}</p>
              <p className="text-sm text-[var(--text-muted)]">{f.description}</p>
              {f.locked && <p className="text-xs text-amber-700">{t('admin.flagLocked')}</p>}
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={f.enabled}
                disabled={f.locked || act.isPending}
                aria-label={f.key}
                onChange={(e) =>
                  act.mutate({
                    method: 'PUT',
                    path: `flags/${f.key}`,
                    body: { enabled: e.target.checked },
                  })
                }
              />
              {f.enabled ? t('admin.on') : t('admin.off')}
            </label>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Categories() {
  const { t } = useTranslation();
  const act = useAdminAction();
  const [form, setForm] = useState({ slug: '', nameEn: '', namePt: '', sortOrder: 100 });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    act.mutate(
      { path: 'categories', body: form },
      { onSuccess: () => setForm({ slug: '', nameEn: '', namePt: '', sortOrder: 100 }) },
    );
  };
  return (
    <div className="space-y-4">
      <Table
        path="categories"
        listKey="categories"
        cols={['slug', 'nameEn', 'namePt', 'sortOrder', 'agents']}
        testPrefix="cat"
        rowId={(r) => String(r.slug)}
      />
      <form
        onSubmit={submit}
        className={`${card} flex flex-wrap items-end gap-2`}
        data-testid="category-form"
      >
        {(['slug', 'nameEn', 'namePt'] as const).map((k) => (
          <label key={k} className="text-sm">
            <span className="mb-1 block">{t(`admin.col.${k}`)}</span>
            <input
              className={field}
              required
              value={form[k]}
              onChange={(e) => setForm({ ...form, [k]: e.target.value })}
            />
          </label>
        ))}
        <button type="submit" className={btnPrimary} disabled={act.isPending}>
          {t('admin.addCategory')}
        </button>
        <ErrorLine error={act.error} />
      </form>
    </div>
  );
}

function Logs() {
  const { t } = useTranslation();
  const [prefix, setPrefix] = useState('');
  const path = prefix ? `logs?prefix=${encodeURIComponent(prefix)}` : 'logs';
  return (
    <div className="space-y-2">
      <label className="block text-sm">
        <span className="mb-1 block">{t('admin.logFilter')}</span>
        <select className={field} value={prefix} onChange={(e) => setPrefix(e.target.value)}>
          <option value="">{t('admin.all')}</option>
          {['auth.', 'admin.', 'member.', 'invite.', 'execution.', 'agent.'].map((p) => (
            <option key={p} value={p}>
              {p}*
            </option>
          ))}
        </select>
      </label>
      <Table
        key={path}
        path={path}
        listKey="logs"
        cols={['createdAt', 'action', 'actorEmail', 'targetType', 'targetId']}
        testPrefix="log"
        rowId={(r) => String(r.id)}
      />
    </div>
  );
}

function Quotas() {
  const { t } = useTranslation();
  const q = useAdminQuery<{
    day: string;
    limits: Record<string, number>;
    usedToday: Record<string, number>;
    memberQuotasConfigured: number;
  }>('quotas');
  if (!q.data) return <p aria-busy="true">…</p>;
  const d = q.data;
  return (
    <div className={`${card} space-y-2 text-sm`} data-testid="quotas">
      <p>{t('admin.quotaDay', { day: d.day })}</p>
      <ul>
        <li>
          {t('admin.quota.executions', {
            used: d.usedToday.executions,
            max: d.limits.executionsGlobalPerDay,
          })}
        </li>
        <li>
          {t('admin.quota.signups', {
            used: d.usedToday.signups,
            max: d.limits.signupsGlobalPerDay,
          })}
        </li>
        <li>
          {t('admin.quota.logins', { used: d.usedToday.logins, max: d.limits.loginsGlobalPerDay })}
        </li>
        <li>{t('admin.quota.perWorkspace', { max: d.limits.executionsPerWorkspacePerDay })}</li>
        <li>{t('admin.quota.perUser', { max: d.limits.executionsPerUserPerDay })}</li>
        <li>{t('admin.quota.members', { count: d.memberQuotasConfigured })}</li>
      </ul>
    </div>
  );
}

export default function AdminPage() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>('overview');
  const act = useAdminAction();
  const btn = (label: string, path: string, testId: string, body: unknown = {}) => (
    <button
      type="button"
      className={btnOutline}
      data-testid={testId}
      disabled={act.isPending}
      onClick={() => act.mutate({ path, body })}
    >
      {label}
    </button>
  );
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">{t('admin.title')}</h1>
      <div role="tablist" className="flex flex-wrap gap-2">
        {TABS.map((k) => (
          <button
            key={k}
            role="tab"
            type="button"
            aria-selected={tab === k}
            className={tab === k ? btnPrimary : btnOutline}
            onClick={() => setTab(k)}
          >
            {t(`admin.tab.${k}`)}
          </button>
        ))}
      </div>
      <ErrorLine error={act.error} />
      <section role="tabpanel" data-testid={`tab-${tab}`}>
        {tab === 'overview' && <Overview />}
        {tab === 'users' && (
          <Table
            path="users"
            listKey="users"
            cols={[
              'email',
              'role',
              'status',
              'workspaces',
              'executions',
              'createdAt',
              'lastLoginAt',
            ]}
            testPrefix="user"
            rowId={(r) => String(r.email)}
            actions={(r) =>
              r.role === 'admin'
                ? null
                : r.status === 'active'
                  ? btn(t('admin.suspend'), `users/${r.id}/suspend`, `suspend-${r.email}`)
                  : r.status === 'suspended'
                    ? btn(
                        t('admin.reactivate'),
                        `users/${r.id}/reactivate`,
                        `reactivate-${r.email}`,
                      )
                    : null
            }
          />
        )}
        {tab === 'organizations' && (
          <Table
            path="organizations"
            listKey="organizations"
            cols={['name', 'workspaces', 'members', 'createdAt']}
            testPrefix="org"
            rowId={(r) => String(r.id)}
          />
        )}
        {tab === 'agents' && (
          <Table
            path="agents"
            listKey="agents"
            cols={[
              'name',
              'status',
              'visibility',
              'creatorEmail',
              'installs',
              'executions',
              'openReports',
            ]}
            testPrefix="agent"
            rowId={(r) => String(r.slug)}
            actions={(r) =>
              r.status === 'published'
                ? btn(t('admin.suspend'), `agents/${r.id}/suspend`, `suspend-agent-${r.slug}`)
                : r.status === 'suspended'
                  ? btn(t('admin.restore'), `agents/${r.id}/restore`, `restore-agent-${r.slug}`)
                  : null
            }
          />
        )}
        {tab === 'reports' && (
          <Table
            path="reports"
            listKey="reports"
            cols={['createdAt', 'agentName', 'reason', 'details', 'reporterEmail']}
            testPrefix="report"
            rowId={(r) => String(r.agentSlug)}
            actions={(r) => (
              <span className="flex gap-2">
                {btn(
                  t('admin.suspendAgent'),
                  `reports/${r.id}/resolve`,
                  `resolve-suspend-${r.agentSlug}`,
                  { action: 'suspend_agent' },
                )}
                {btn(
                  t('admin.dismiss'),
                  `reports/${r.id}/resolve`,
                  `resolve-dismiss-${r.agentSlug}`,
                  { action: 'dismiss' },
                )}
              </span>
            )}
          />
        )}
        {tab === 'reviews' && (
          <Table
            path="reviews"
            listKey="reviews"
            cols={['createdAt', 'agentName', 'rating', 'body', 'authorEmail']}
            testPrefix="review"
            rowId={(r) => String(r.id)}
            actions={(r) => btn(t('admin.hide'), `reviews/${r.id}/hide`, `hide-review-${r.id}`)}
          />
        )}
        {tab === 'categories' && <Categories />}
        {tab === 'flags' && <Flags />}
        {tab === 'logs' && <Logs />}
        {tab === 'quotas' && <Quotas />}
      </section>
    </div>
  );
}
