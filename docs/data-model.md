# Modelo de dados (Cloud Firestore)

Decisão e consequências: [ADR 0007](adr/0007-firestore.md). Código: `apps/api/src/db/model.ts` (tipos e nomes de coleção), `seed.ts` (configuração inicial) e `firestore.indexes.json` (índices compostos).

Convenções: todo documento guarda o próprio `id`; datas são milissegundos UTC; ausência é `null` (nunca `undefined`); dados repetidos de propósito são atualizados na mesma transação.

| Coleção                | Id do documento                             | Conteúdo / observação                                                                                                             |
| ---------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `users`                | uuid                                        | conta + perfil (`displayName`, `locale`, `bio`, `handle`, `profilePublic`); `passwordHash` nunca sai da API                       |
| `uniques`              | `<tipo>:<valor>`                            | travas de unicidade: `email`, `handle`, `agent-slug`, `category-slug`, `referral-code`                                            |
| `sessions`             | SHA-256 do token                            | sessão; a rotação cria outro documento com o mesmo `sessionId` e marca `successorHash`/`graceUntil` no anterior                   |
| `organizations`        | uuid                                        | `kind` personal/company, `ownerUserId`                                                                                            |
| `organization_members` | `<org>_<usuário>`                           | papel na organização                                                                                                              |
| `workspaces`           | uuid                                        | com `organizationName`/`organizationKind` repetidos                                                                               |
| `workspace_members`    | `<workspace>_<usuário>`                     | papel + dados do workspace/organização repetidos + `userEmail` + `quotaPerDay` (cota individual)                                  |
| `organization_invites` | uuid                                        | só `tokenHash`; nomes da org/workspace repetidos                                                                                  |
| `categories`           | id (`cat-…`)                                | nomes EN/PT/ES e ordem                                                                                                            |
| `agents`               | uuid (oficiais: `official-…`)               | `categoryIds`, `latestVersion*`, agregados `ratingSum`/`ratingCount`/`installCount`                                               |
| `agent_versions`       | uuid                                        | objetivo, instruções, `limits` (mapa), `tools` (lista `{key, config}`)                                                            |
| `agent_installations`  | `<agente>_<workspace>_<usuário>`            | `status` active/uninstalled                                                                                                       |
| `favorites`            | `<usuário>_<agente>`                        |                                                                                                                                   |
| `agent_reviews`        | `rv_` + hash(agente, usuário)               | uma por usuário e agente; `status` visible/hidden                                                                                 |
| `agent_executions`     | uuid                                        | estado, entrada, saída; **embutidos**: `steps`, `approvals` (a última é a vigente), `artifacts` (metadados; o conteúdo é a saída) |
| `agent_reports`        | `rp_` + hash(agente, denunciante)           | uma por usuário e agente                                                                                                          |
| `audit_logs`           | uuid                                        | ação, alvo, `metadata` (mapa sem segredos), `ipHash`                                                                              |
| `rate_limit_counters`  | `<chave>@<início da janela>`                | contadores de janela fixa                                                                                                         |
| `usage_daily`          | `<dia>:<workspace>:<usuário>` e `<dia>:all` | execuções por dia (painel de uso e admin)                                                                                         |
| `referral_links`       | id do usuário                               | código do indicador                                                                                                               |
| `referrals`            | id do indicado                              | atribuição (`pending` → `converted` na 1ª execução concluída)                                                                     |
| `feature_flags`        | chave                                       | `enabled` booleano; `monetization_enabled` travada em falso (R7)                                                                  |
| `system_settings`      | chave                                       | JSON da marca; `seed.version`                                                                                                     |
| `catalog`              | `public`                                    | índice do marketplace: entradas resumidas dos agentes visíveis                                                                    |

## Índices

Consultas só de igualdade usam os índices automáticos de campo único. Igualdade combinada com ordenação ou desigualdade usa os 21 índices compostos de `firestore.indexes.json`, já criados no projeto `autohub-2911d`. Nos testes, o `MemoryStore` em modo estrito recusa qualquer consulta que precise de um índice ausente desse arquivo.

## O que mudou em relação ao D1

As tabelas `execution_steps`, `execution_approvals`, `execution_artifacts`, `agent_tools`, `agent_categories`, `user_profiles` e `usage_quotas` viraram campos de outros documentos. `notifications` e `agent_tests` não eram usadas e não foram migradas. Não havia dados de produção para migrar: o D1 nunca foi implantado.
