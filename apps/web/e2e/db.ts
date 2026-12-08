/**
 * Fixtures do E2E. O Worker de teste roda com DATA_BACKEND=memory + ENVIRONMENT=development, e só
 * nesse modo existem as rotas /__dev (em qualquer outro ambiente respondem 404).
 */
const API = 'http://localhost:8787';

async function dev(path: string, body: unknown): Promise<void> {
  const res = await fetch(`${API}/__dev/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`fixture ${path} falhou: ${res.status} ${await res.text()}`);
}

/** Promove um usuário a admin da plataforma (em produção isso só se faz no console do Firestore). */
export const promoteAdmin = (email: string) => dev('promote-admin', { email });

/** Cria uma execução CONCLUÍDA na instalação do usuário (qualifica a avaliação). */
export const completeExecution = (email: string, agentSlug: string, finishedDaysAgo = 1) =>
  dev('complete-execution', { email, agentSlug, finishedDaysAgo });
