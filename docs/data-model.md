# Modelo de dados

Definido em `apps/api/src/db/schema.ts` (Drizzle) e aplicado por `apps/api/migrations/0000_init_schema.sql`. Todas as tabelas do §6.1 do briefing existem desde a Fase 1; só as marcadas ⚙ têm código que as usa agora.

| Grupo          | Tabelas                                                                                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Identidade ⚙   | `users`, `user_profiles`, `sessions`                                                                                                            |
| Tenancy ⚙      | `organizations`, `organization_members`, `workspaces`, `workspace_members`, `organization_invites`                                              |
| Catálogo       | `categories`, `agents`, `agent_versions`, `agent_tools`, `agent_tests`, `agent_categories`, `agent_installations`, `agent_reviews`, `favorites` |
| Execução       | `agent_executions`, `execution_steps`, `execution_approvals`, `execution_artifacts`                                                             |
| Operação       | `notifications`, `audit_logs` ⚙, `usage_records`, `usage_quotas`, `rate_limit_counters` ⚙, `referrals`                                          |
| Configuração ⚙ | `feature_flags`, `system_settings`                                                                                                              |

## Políticas

- **Propriedade/escopo de agentes:** CHECK garante `público ⇔ workspace_id IS NULL`; agente privado pertence a exatamente um workspace.
- **Integridade:** chaves estrangeiras e CHECKs de enum no próprio SQL; índices nas colunas de junção e de consulta por tenant.
- **Segredos:** nenhuma coluna guarda senha em claro, token de sessão em claro ou chave de API. Tokens de sessão: apenas SHA-256.
- **Auditoria:** `audit_logs` registra `auth.signup`, `auth.login`, `auth.login_failed`, `auth.logout`. Metadados com chaves de aspecto secreto (`password`, `token`, `secret`, `key`…) lançam erro. Bloqueios (rate limit/anti-bot) **não** são auditados: seria uma escrita sob ataque.
- **Artefatos:** `execution_artifacts` guardará texto no D1 com teto de tamanho (R2 desabilitado; ver `free-tier-limits.md`).
- **Cobrança:** `feature_flags.monetization_enabled = 0`; não há tabela de pagamento.

## Marketplace (Fase 2)

- **Migrações novas:** `0002_marketplace_indexes` (índice `agent_executions(installation_id, status, finished_at)` para a checagem de qualificação de avaliações) e `0003_seed_categories` (taxonomia de categorias: configuração, não demonstração).
- **Catálogo:** desde a Fase 3 só a migração 0005 insere `agents`/`agent_versions` (os 3 oficiais, `is_demo = 0`); nenhuma migração insere avaliações, instalações, favoritos, execuções ou uso (teste automatizado garante).
- **Instalações:** única por (`agent_id`, `workspace_id`, `user_id`); `status` alterna `active`/`uninstalled`; `installed_version_id` registra a versão vigente na instalação.
- **Avaliações:** única por (`agent_id`, `user_id`); `installation_id` aponta a instalação qualificante; `verified = 1` sempre nesta fase; `status = hidden` é reservado à moderação (Fase 6) e é preservado em edições do autor.
- **Auditoria nova:** `agent.install`, `agent.uninstall`, `agent.review`, `agent.review_delete` (metadado só com a nota). Favoritar **não** é auditado (baixo valor, custo de escrita).
- **Publicador técnico:** a migração 0005 cria o usuário `official-publisher` (`status = suspended`, hash inválido): não consegue autenticar. Existe só para satisfazer a chave estrangeira `agents.creator_user_id`.

## Agentes e execução (Fase 3)

- **Migrações novas:** `0004_execution_approval_unique` (índice único parcial `execution_approvals(execution_id) WHERE decision = 'pending'`) e `0005_seed_official_agents` (publicador técnico + 3 agentes oficiais com versão, ferramentas e categorias).
- **Tabelas agora usadas:** `agent_versions` (limites em `limits_json`; versão publicada imutável), `agent_tools` (`tool_key` + `config_json`), `agent_executions`, `execution_steps` (a prévia curta do passo fica em `output_json`), `execution_approvals`, `execution_artifacts` (texto no D1; R2 desabilitado), `usage_records`, `audit_logs`. `agent_tests` segue sem uso.
- **Estados da execução:** ver `architecture.md`. `attempts` conta execuções reais (a 1ª e cada retry); `output_json` guarda a prévia enquanto aguarda aprovação e o resultado quando conclui.
- **Escopo de agente:** privado ⇒ `workspace_id` obrigatório; público ⇒ `workspace_id` nulo (constraint `agents_scope_ck`). Ao publicar como público, o `workspace_id` original recebe a instalação do criador.

## Empresas (Fase 4)

Sem migração nova: usa `organizations(kind='company')`, `workspaces`, `workspace_members`, `organization_members`, `organization_invites` (token_hash, role, expires_at, max_uses, use_count, revoked_at) e `usage_quotas` (scope `member`, scope_id `<workspace>:<usuário>`, metric `executions`, period `day`). Visibilidade `workspace` em `agents` já existia.

## Crescimento (migração 0006)

`user_profiles.handle` (único parcial) e `profile_public`; `agents.allow_template`; `referrals` passa a ter a linha-link (`referred_user_id` NULL, código único, 1 por indicador) e uma linha por indicado (`referred_user_id` único), com `status` pending → converted.

## Fase 6 — Administração

- `agent_reports` (migração 0007): `id`, `agent_id` (FK, cascade), `reporter_user_id` (FK, set null), `reason` (spam|malicious|misleading|copyright|other), `details` (≤500), `status` (open|dismissed|actioned), `resolution`, `resolved_by`, `resolved_at`, `created_at`. Índice único (agent_id, reporter_user_id); índice (status, created_at).
- Novas flags semeadas: `executions_enabled` = 1, `public_publishing_open` = 1.
