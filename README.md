# AI AgentHub

Plataforma multi-tenant (organização → workspace → membros) para descobrir, instalar, configurar, executar e compartilhar agentes orientados a tarefas, com permissões, histórico, ferramentas autorizadas e aprovação humana. Custo de operação: **R$ 0** (somente free tiers, sem cartão).

> **Banco: Cloud Firestore (plano Spark, sem cartão), acessado só pelo Worker; ver [ADR 0007](docs/adr/0007-firestore.md).** Estado: Fase 6 concluída (administração: painel protegido com métricas reais, moderação de denúncias, suspensão de usuários/agentes, feature flags e logs de segurança).** Fase 5 concluída (crescimento: página pública `/p/:slug` com SEO, compartilhar, perfil do criador, modelos e indicação rastreável).** Fase 4 concluída (empresas: convite por link, papéis, biblioteca compartilhada, cota por membro, histórico).** Fase 3 (agentes e execução): Além de cadastro, login, papéis, i18n EN/PT, PWA e marketplace, existem: 3 agentes oficiais **determinísticos (sem IA)**, construtor no-code com validação, execução com máquina de estados e limites, aprovação humana (conta individual: 2º passo; empresa: owner/admin), artefatos de texto, auditoria e cotas diárias. **Não existem** IA generativa (nenhum provedor configurado; a UI e a API dizem isso), push, cobrança (o painel admin existe desde a Fase 6; o papel admin só é concedido direto no banco, ver `docs/security.md`). Os 3 agentes oficiais são os únicos criados pela configuração inicial; não há avaliações, instalações ou execuções fabricadas (R4/R5).

## Estrutura

```
apps/api         Cloudflare Worker (Hono) + camada de dados Firestore (REST) / memória (testes)
apps/web         React + TypeScript + Vite + Tailwind (PWA)
packages/shared  Tipos, papéis e schemas Zod compartilhados
docs/            Arquitetura, modelo de dados, segurança, limites, limitações
scripts/         setup-dev (gera .dev.vars local) e gerador de ícones
```

## Requisitos

- Node 22+
- **npm 11+** para `npm install` (o npm 10.9 tem um bug de resolução com vitest 4). Com o lockfile versionado, `npm ci` funciona também no npm 10.
- Google Chrome instalado (os testes E2E usam `channel: 'chrome'`).

## Começando

```bash
npm ci                      # ou: npx -y npm@11 install
npm run setup:dev           # cria apps/api/.dev.vars (aleatório, ignorado pelo git)
npm run dev:api             # Worker em http://localhost:8787 (com DATA_BACKEND=memory no .dev.vars, sem Firebase)
npm run dev:web             # app em http://localhost:5173 (proxy /api → :8787)
```

Em desenvolvimento a verificação anti-bot fica desligada (`TURNSTILE_MODE=disabled_dev`, só vale com `ENVIRONMENT=development`). Em produção sem Turnstile configurado, cadastro e login **recusam** (fail-closed).

## Verificações

```bash
npm run typecheck && npm run lint && npx prettier --check .
npm test                    # unitários/integração (API em workerd + store com a semântica do Firestore, web, shared)
npm run test:e2e            # Playwright: stack real (Worker + build do web)
```

## Documentação

- [Arquitetura](docs/architecture.md) · [Modelo de dados](docs/data-model.md) · [Segurança](docs/security.md)
- [Limites do free tier](docs/free-tier-limits.md) · [Limitações conhecidas](docs/limitations.md)
- [Variáveis de ambiente](docs/env-vars.md) · [Monetização](docs/monetization.md) · [Dependências](docs/dependencies.md)
- Decisões (ADR): [0001 rate limit e senhas](docs/adr/0001-rate-limit-e-senhas.md) · [0002 PBKDF2 e deploy](docs/adr/0002-pbkdf2-e-deploy.md) · [0003 execução e aprovação](docs/adr/0003-execucao-e-aprovacao.md) · [0007 Firestore](docs/adr/0007-firestore.md)
