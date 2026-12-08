# ADR 0007 — Banco de dados: Cloud Firestore (plano Spark) no lugar do D1

**Status:** aceita (pedido do usuário em 2026-12-08). Substitui a parte de banco das ADRs 0001–0006.

## Contexto

O usuário escolheu o Firebase como banco, com a mesma exigência de custo zero e sem cartão (R1/R8). O projeto `autohub-2911d` foi criado no plano Spark (sem faturamento), com o Firestore nativo em `southamerica-east1`. O Worker da Cloudflare continua servindo a API.

## Decisões

1. **Acesso só pelo Worker, via API REST do Firestore** (o Admin SDK não roda no Workers). Autenticação por service account: JWT RS256 assinado com WebCrypto e trocado por token OAuth, guardado em memória do isolate por ~1h. A chave fica no segredo `FIREBASE_SERVICE_ACCOUNT` (`wrangler secret put`), nunca no repositório nem no frontend (R3).
2. **Regras do Firestore negam todo acesso de cliente** (`allow read, write: if false`). A `apiKey` web do Firebase é pública e, com isso, não dá acesso a nada.
3. **Camada de dados própria** (`apps/api/src/db/store.ts`) com a semântica do Firestore: `get`, `query`, `count`, transações e commits com pré-condições. Dois backends:
   - `FirestoreStore` em produção;
   - `MemoryStore` nos testes e no E2E local. Este imita as pré-condições, as transações otimistas, a ordenação e a exclusão de documentos sem o campo ordenado e, em modo estrito, **recusa consulta sem índice composto publicado** em `firestore.indexes.json`. É o mesmo arquivo aplicado ao projeto.
4. **Contratos HTTP inalterados.** Os testes de API e E2E anteriores serviram de especificação e passam sem mudar as asserções de comportamento.
5. **Modelo de documentos:** coleções equivalentes às tabelas, com estas mudanças:
   - passos, aprovações e metadados de artefato ficam embutidos na execução;
   - ferramentas ficam na versão do agente e categorias no agente;
   - o perfil fica no usuário;
   - a cota por membro fica no documento de participação;
   - nome e tipo de workspace/organização são repetidos nas participações, para 1 leitura por checagem de acesso.
6. **Unicidade** (e-mail, handle, slug de agente e de categoria, código de indicação) por documentos-trava em `uniques`, criados com pré-condição "não existe" no mesmo commit do dono. Avaliação, denúncia, instalação, favorito, participação e indicado usam ids determinísticos, opacos quando expostos (hash).
7. **Catálogo em um documento-índice** (`catalog/public`): 1 leitura por visita ao marketplace em vez de 1 por agente. Toda escrita que muda um agente visível passa por `putAgents`, que atualiza o índice na mesma transação. Notas e instalações são agregados mantidos no agente, na mesma transação da avaliação ou instalação.
8. **Execução gravada em um commit:** o pipeline é determinístico e roda dentro da requisição. A execução nasce já no estado final, com uso e auditoria no mesmo commit. A máquina de estados continua validando cada transição.
9. **Configuração inicial automática:** flags, marca, categorias e os 3 agentes oficiais são criados no primeiro acesso de cada isolate, quando `system_settings/seed.version` falta ou está antigo. O seed é idempotente e nunca sobrescreve.
10. **Rate limit no Firestore:** a transação lê o contador e só escreve se houver saldo; requisição bloqueada não gasta escrita.

## Consequências

- **Cota gratuita** (50.000 leituras, 20.000 escritas e 20.000 exclusões por dia; 1 GiB): é o teto real da plataforma, bem abaixo do D1. Ao exceder, as operações falham até o reset (sem cobrança no Spark) e a API responde 503 `storage_quota_exceeded`. Ver `free-tier-limits.md`.
- **Sem JOIN, LIKE nem GROUP BY:**
  - a busca do marketplace filtra o índice em memória;
  - a busca textual do admin varre no máximo 500 registros;
  - as métricas usam agregações `count` por valor conhecido.
- **O índice do catálogo tem limite de 1 MiB** (cerca de 1.000 agentes públicos) e custo de CPU para decodificar a cada visita. Acima de algumas centenas de agentes, precisará ser dividido.
- **O backend REST foi validado com `fetch` simulado** (formato das requisições, assinatura JWT, erros). O ambiente de desenvolvimento não alcança os servidores do Google, então a validação contra o projeto real acontece no primeiro deploy.
- O D1, as migrações SQL e o Drizzle foram removidos.
