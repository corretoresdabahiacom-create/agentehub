import { describe, expect, it } from 'vitest';
import { call, devEnv, enforcedEnv } from './helpers';

const code = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;

describe('seleção do backend de dados (falha fechada)', () => {
  it('produção nunca usa o store em memória (503, nada é lido nem gravado)', async () => {
    const env = { ...enforcedEnv(), ENVIRONMENT: 'production', DATA_BACKEND: 'memory' };
    const r = await call('/api/config', { env });
    expect(r.status).toBe(503);
    expect(await code(r)).toBe('storage_unavailable');
  });

  it('Firestore sem service account responde 503 (sem cair para outro backend)', async () => {
    const env = { ...enforcedEnv(), DATA_BACKEND: 'firestore', FIREBASE_PROJECT_ID: 'p1' };
    const r = await call('/api/config', { env });
    expect(r.status).toBe(503);
    expect(await code(r)).toBe('storage_unavailable');
    const bad = { ...env, FIREBASE_SERVICE_ACCOUNT: 'not-json' };
    expect(await code(await call('/api/config', { env: bad }))).toBe('storage_unavailable');
  });

  it('o health check não depende do banco', async () => {
    const env = { ...enforcedEnv(), DATA_BACKEND: 'firestore' };
    expect((await call('/api/health', { env })).status).toBe(200);
  });

  it('fixtures /__dev só existem com memória + development', async () => {
    const body = { email: 'x@example.test' };
    // ambiente de teste (memória, mas ENVIRONMENT=test): 404
    expect((await call('/__dev/promote-admin', { body, env: enforcedEnv() })).status).toBe(404);
    // produção: 404 antes de qualquer coisa (o store em memória é recusado)
    const prod = { ...enforcedEnv(), ENVIRONMENT: 'production', DATA_BACKEND: 'firestore' };
    expect([404, 503]).toContain((await call('/__dev/promote-admin', { body, env: prod })).status);
    // development + memória: a rota existe (usuário inexistente => 404 do recurso, não da rota)
    const dev = { ...devEnv(), DATA_BACKEND: 'memory' };
    const r = await call('/__dev/promote-admin', { body, env: dev });
    expect(r.status).toBe(404);
    expect(await code(r)).toBe('not_found');
  });
});
