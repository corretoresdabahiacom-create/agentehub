# Segurança

## O que está implementado

| Tema        | Controle                                                                                                                                                                                                    |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Senhas      | PBKDF2-SHA256 100k + salt + pepper (segredo fora do código), comparação em tempo constante, tempo equalizado para e-mail inexistente                                                                        |
| Sessão      | Cookie `__Host-` `HttpOnly; Secure; SameSite=Lax`, só hash SHA-256 no banco, rotação com tolerância, expiração 14 dias, logout invalida no servidor                                                         |
| CSRF        | SameSite=Lax **e** verificação de `Origin` (igual à origem da requisição ou a `APP_ORIGINS`); sem `Origin`, exige `Sec-Fetch-Site` `same-origin`/`none`; `Content-Type: application/json` obrigatório (415) |
| Anti-bot    | Turnstile no cadastro/login; sem configuração em produção ⇒ 503 (fail-closed); falha de rede na verificação ⇒ recusa                                                                                        |
| Autorização | Consultas sempre a partir do usuário da sessão; não-membro ⇒ 404; `requireRole`                                                                                                                             |
| Abuso       | Rate limit por IP e por e-mail (Firestore), caps globais diários, limite de tamanho de corpo (413)                                                                                                          |
| Segredos    | Nenhum segredo no frontend, em `localStorage` ou no repositório. `.dev.vars` ignorado pelo git; testes geram segredos aleatórios a cada execução                                                            |
| Cabeçalhos  | API: `nosniff`, `no-store`, `CSP default-src 'none'`, HSTS, `Referrer-Policy: no-referrer`, CORP same-origin. Web (`_headers`): CSP sem `unsafe-inline`, `frame-ancestors 'none'`                           |
| Erros       | Validação devolve só caminho e código do campo, nunca valores                                                                                                                                               |
| Cobrança    | Nenhuma rota de cobrança; teste garante 404                                                                                                                                                                 |

## Limitações e trade-offs conhecidos

1. **PBKDF2 vs. 10 ms de CPU (risco aberto; decisão no ADR 0002: manter, medir no deploy, contingência sem custo).** O Workers limita PBKDF2 a 100.000 iterações. Medido em workerd local: ~15 ms de relógio por derivação, acima dos 10 ms de CPU do plano free. Não se sabe se a derivação nativa conta como CPU no ambiente real; **só um Worker implantado responde**. Alternativas (derivação no cliente) desviam do §8 e exigem aprovação.
2. **Enumeração de e-mails no cadastro.** `409 email_taken` revela se um e-mail existe. Mitigado por rate limit + Turnstile; a alternativa (e-mail de confirmação) exige envio de e-mail, que está fora do free tier.
3. **Indisponibilidade por abuso.** Sem cobrança por excesso, um atacante pode esgotar os 100 mil req/dia e derrubar o serviço (nunca gera fatura). Caps internos reduzem, não eliminam.
4. **Sem verificação de e-mail e sem recuperação de senha** nesta fase (dependem de e-mail).
5. **Auditoria de bloqueios ausente** por decisão (orçamento de escrita).
6. **Dependências de desenvolvimento** com 11 avisos moderados (`esbuild` via `drizzle-kit`, `minimatch` em lint). Produção: 0 vulnerabilidades (`npm audit --omit=dev`).

## Marketplace (Fase 2)

| Tema                       | Controle                                                                                                                                                                   |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Leitura pública            | Catálogo, detalhe e avaliações são públicos e só expõem agentes `public` + `published`. Nada de dados de usuário: avaliações são anônimas                                  |
| Injeção                    | Todo SQL usa parâmetros ligados; o texto de busca tem `%`, `_` e `\` escapados e tamanho máximo de 80; ordenação por tabela fixa (nunca texto do cliente)                  |
| XSS                        | Nome, descrição e comentários são renderizados como texto pelo React; o CSP `script-src 'self'` e `style-src 'self'` continua válido (nenhum estilo inline foi adicionado) |
| Autorização                | Instalar exige ser membro do workspace (404 caso contrário); desinstalar/favoritar/avaliar escopam sempre pelo usuário da sessão                                           |
| Integridade das avaliações | Qualificação (instalação + execução concluída ≤ 90 dias) validada no servidor; a UI só reflete a resposta                                                                  |
| Abuso                      | Escritas do marketplace limitadas a 60 por 10 min por usuário (Firestore, mesma técnica do login); CSRF por Origin em todo método com efeito colateral                     |

Riscos conhecidos: leituras públicas não têm rate limit próprio (uma escrita por leitura queimaria o orçamento); o catálogo custa 1 leitura do índice + categorias por visita, mas a cota de 50.000 leituras/dia do Firestore é a barreira real (ver free-tier-limits §8).

## Agentes e execução (Fase 3)

- **Isolamento:** execução visível só a quem pediu e, em workspace de **empresa**, a owner/admin (para aprovar). Quem não pode ver recebe **404**. Agente privado só é executável pelo criador no workspace dele; agente público exige instalação ativa do usuário no workspace.
- **Aprovação:** conta individual exige `confirm: true` num segundo pedido; empresa exige owner/admin. Decisão atômica e única (índice único parcial + UPDATE guardado). Expira em 72 h.
- **Superfície de execução mínima:** só ferramentas da whitelist (puras, sem rede/arquivo/eval); configuração validada por esquema estrito; marcadores de template desconhecidos viram vazio. Entrada limitada a 30.000 caracteres e rejeita campos extras.
- **Recusa antes do custo:** IA não configurada, entrada grande/ausente e cotas são checadas antes de gravar qualquer linha.
- **Artefatos:** download só do dono/aprovador, com `Content-Disposition: attachment`, `nosniff`, `Cache-Control: private, no-store` e CSP `sandbox`. A UI mostra a saída como **texto** (nunca HTML).
- **Construtor:** validação heurística (segredos, ações perigosas) é declarada como **best effort**; publicar público exige confirmação explícita; aprovação obrigatória não pode ser desligada em ferramentas `approval: always`.
- **Auditoria:** criação/publicação/arquivamento de agente e criação/retry/cancelamento/aprovação/rejeição/expiração de execução. Metadados passam por filtro que recusa chaves com `password|secret|token|…`.
- **Abuso:** limites de escrita do construtor (60/10 min), de teste (30/10 min), de decisão (60/10 min) e cotas diárias de execução (usuário/workspace/global).

## Fase 4 — Empresas

- **Token de convite:** 32 bytes aleatórios, exibido uma vez; armazenado só como SHA-256; nunca vai para auditoria. Aceite concorrente é decidido por `UPDATE … use_count < max_uses` (um vencedor).
- **Isolamento:** toda rota `/api/workspaces/:id/*` passa por `resolveWorkspace` (não membro → 404, sem revelar existência). Rotas de empresa usam `requireCompany` (workspace pessoal → 422).
- **Papéis:** owner > admin > member; admin convida/remove só membros; apenas owner convida admin e altera papéis; owner protegido. Removido perde acesso imediato (também à organização).
- **Open redirect:** o `?next=` pós-login só aceita caminho interno.
- **Auditoria:** `org.create`, `workspace.create`, `invite.create|revoke|accept`, `member.role_change|remove|quota_set`.

## Fase 5 — Crescimento

- **Privacidade:** perfil de criador é privado por padrão; público expõe só nome, handle, bio e agentes públicos publicados (nunca e-mail ou ids de usuário). O detalhe do agente só mostra o criador se o perfil for público.
- **Páginas SEO (`/p/:slug`):** todo texto dinâmico é escapado como entidade HTML; JSON-LD escapa `<`; CSP própria (`default-src 'none'; style-src 'self'`), sem scripts; só agentes públicos+publicados (404 igual para inexistente/privado/rascunho). `ref` só é repassado se tiver o formato do código.
- **Referral:** atribuição no cadastro com código desconhecido/malformado ignorada em silêncio (sem enumeração); índices únicos parciais impedem duplicar o mesmo indicado; conversão só por execução realmente concluída; a resposta ao indicador traz apenas contadores.
- **Modelos:** copiar exige login, ser membro do workspace de destino, agente público publicado com `allow_template=1`; a cópia nasce privada e em rascunho, no limite de agentes do usuário.

## Fase 6 — Administração

- Todas as rotas `/api/admin/*` passam por `requireAuth` + `requirePlatformAdmin` (401 sem sessão, 403 sem papel). O link do menu e a rota `/admin` no front são só conveniência; a decisão é sempre do servidor.
- O papel admin é gravado apenas direto no banco (console do Firestore, com a conta Google do operador). Nenhum endpoint o concede; o cadastro ignora o campo.
- Ações de escrita do admin têm rate limit (`admin:write:<uid>`, 300/10 min) e são auditadas (`admin.*`); metadados de auditoria rejeitam chaves sensíveis. Listagens nunca retornam hash de senha, tokens ou segredos.
- Admins e a própria conta não podem ser suspensos pelo painel (409 `admin_protected` / `self_action`). Suspender usuário revoga todas as sessões.
- `monetization_enabled` não pode ser ligada (422 `flag_locked`).
- Denúncias: autenticadas, rate limit, uma por usuário/agente; detalhes são texto puro (React escapa na exibição).

## ADR 0007 — Firestore

- **Sem acesso de cliente ao banco:** `firestore.rules` nega tudo; a `apiKey` web do Firebase é pública e não abre nada. Só o Worker acessa, com a service account (papel mínimo _Cloud Datastore User_).
- **Credencial:** `FIREBASE_SERVICE_ACCOUNT` só como `wrangler secret`. Nunca em `.dev.vars` versionado, no frontend, em log ou em auditoria. Se vazar, revogue a chave no Google Cloud (IAM → Contas de serviço → Chaves) e gere outra.
- **Falha fechada:** sem credencial, ou com backend `memory` em produção, a API responde 503 e não grava nada. As rotas de fixture `/__dev` só existem com `DATA_BACKEND=memory` **e** `ENVIRONMENT=development`.
- **Ids vindos da URL** são validados (`isSafeId`) antes de virar id de documento: sem `/`, `..` ou `__x__`.
- **Integridade:** sem FK, CHECK ou UNIQUE no banco. A unicidade é garantida por travas com pré-condição; as transições por transação com releitura; os tipos e enums pela validação Zod. Os testes em `test/schema.test.ts` fixam essas garantias.
