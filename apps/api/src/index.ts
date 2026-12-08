import { Hono } from 'hono';
import type { AppEnv } from './env';
import { ensureSeeded, storeOf } from './db';
import { ContentionError, QuotaExceededError } from './db/store';
import { errorBody, HttpError } from './lib/http';
import { csrfProtection } from './middleware/csrf';
import { securityHeaders } from './middleware/security';
import { sessionMiddleware } from './middleware/session';
import { agentsRoutes, categoriesRoutes } from './routes/agents';
import { authRoutes } from './routes/auth';
import { config } from './routes/config';
import { approvalsRoutes, executionsRoutes, toolsRoutes } from './routes/executions';
import { myAgentsRoutes } from './routes/my-agents';
import { invitesRoutes, organizationsRoutes, teamRoutes } from './routes/teams';
import { creatorsRoutes, profileRoutes, referralsRoutes } from './routes/growth';
import { adminRoutes } from './routes/admin';
import { seoRoutes } from './routes/seo';
import { health } from './routes/health';
import { workspacesRoutes } from './routes/workspaces';
import { devRoutes } from './routes/dev';

const app = new Hono<AppEnv>();

app.use('*', securityHeaders);
// Camada de dados (Firestore em produção; memória só em teste/E2E). Configuração inicial no
// primeiro acesso do isolate (idempotente).
app.use('*', async (c, next) => {
  if (c.req.path === '/api/health') return next(); // liveness não toca o banco
  const db = storeOf(c.env);
  await ensureSeeded(db);
  c.set('db', db);
  return next();
});

const api = new Hono<AppEnv>();
api.use('*', csrfProtection);
api.use('*', sessionMiddleware);
api.route('/health', health);
api.route('/config', config);
api.route('/auth', authRoutes);
api.route('/workspaces', workspacesRoutes);
api.route('/workspaces', teamRoutes);
api.route('/organizations', organizationsRoutes);
api.route('/invites', invitesRoutes);
api.route('/agents', agentsRoutes);
api.route('/categories', categoriesRoutes);
api.route('/tools', toolsRoutes);
api.route('/my/agents', myAgentsRoutes);
api.route('/profile', profileRoutes);
api.route('/creators', creatorsRoutes);
api.route('/referrals', referralsRoutes);
api.route('/admin', adminRoutes);
api.route('/executions', executionsRoutes);
api.route('/approvals', approvalsRoutes);
// R7: NÃO existe nenhuma rota de cobrança/checkout/assinatura. Qualquer caminho desse tipo cai
// no 404 abaixo. (test/billing.test.ts garante isso.)

app.route('/api', api);
// Fixtures do E2E local: 404 fora de DATA_BACKEND=memory + ENVIRONMENT=development.
app.route('/__dev', devRoutes);
// Páginas públicas para buscadores e compartilhamento (HTML/XML/texto, sem sessão, cache curto).
app.route('/', seoRoutes);

app.notFound((c) => c.json(errorBody('not_found', 'Not found'), 404));

app.onError((err, c) => {
  if (err instanceof HttpError) {
    if (err.headers) for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
    return c.json(errorBody(err.code, err.message, err.details), err.status);
  }
  if (err instanceof QuotaExceededError) {
    // Cota diária gratuita do Firestore esgotada: indisponível até o reset (sem cobrança, R1).
    return c.json(
      errorBody('storage_quota_exceeded', 'Daily capacity reached, try again later'),
      503,
    );
  }
  if (err instanceof ContentionError) {
    return c.json(errorBody('busy', 'Too much concurrent activity, try again'), 503);
  }
  // Nunca devolve stack, consulta ou mensagem interna ao cliente.
  console.error('unhandled_error', err instanceof Error ? err.name : 'unknown');
  // Consulta sem índice (só acontece com o store em memória nos testes): mostra qual índice falta.
  if (err instanceof Error && err.name === 'QueryShapeError') console.error(err.message);
  return c.json(errorBody('internal_error', 'Internal error'), 500);
});

export default app;
