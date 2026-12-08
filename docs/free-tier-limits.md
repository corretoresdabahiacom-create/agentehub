# Limites de free tier — Cloudflare e Firebase

Verificado em **2026-11-09** nas páginas oficiais em `developers.cloudflare.com`. Estes limites mudam; reverificar antes de cada fase que habilite um recurso novo (R2).

## 1. Limites vigentes (plano Workers Free / Free)

| Recurso                             | Limite free                              | Se exceder               | Fonte                                                                        |
| ----------------------------------- | ---------------------------------------- | ------------------------ | ---------------------------------------------------------------------------- |
| Workers: requisições                | 100.000 / dia (reset 00:00 UTC)          | Erro 1027 (sem cobrança) | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Workers: CPU por requisição HTTP    | **10 ms**                                | Requisição abortada      | idem                                                                         |
| Workers: subrequests por requisição | 50                                       | Erro                     | idem                                                                         |
| Workers: memória por isolate        | 128 MB                                   | Erro                     | idem                                                                         |
| Workers: tamanho do Worker          | 64 MiB                                   | Deploy falha             | idem                                                                         |
| Workers: Cron Triggers              | 5 por conta, 10 ms CPU cada              | n/a                      | idem                                                                         |
| Workers: variáveis de ambiente      | 64 por Worker, 5 KB cada                 | n/a                      | idem                                                                         |
| KV: leituras                        | 100.000 / dia                            | Operação falha com erro  | [KV pricing](https://developers.cloudflare.com/kv/platform/pricing)          |
| KV: escritas                        | **1.000 / dia**                          | idem                     | idem                                                                         |
| KV: deletes / lists                 | 1.000 / dia cada                         | idem                     | idem                                                                         |
| KV: armazenamento                   | 1 GB                                     | Não documentado          | idem                                                                         |
| R2: armazenamento                   | 10 GB-mês (só Standard)                  | Cobrança (!)             | [R2 pricing](https://developers.cloudflare.com/r2/pricing/index.md)          |
| R2: Classe A / Classe B             | 1 M / 10 M por mês                       | Cobrança (!)             | idem                                                                         |
| R2: egress                          | Gratuito                                 | n/a                      | idem                                                                         |
| Pages: builds                       | 500 / mês, 1 simultâneo                  | Build bloqueado          | [Pages limits](https://developers.cloudflare.com/pages/platform/limits)      |
| Pages: arquivos / tamanho           | 20.000 / 25 MiB cada                     | Deploy falha             | idem                                                                         |
| Pages: projetos / domínios          | 100 por conta / 100 por projeto          | n/a                      | idem                                                                         |
| Pages Functions                     | Contam na cota de requisições do Workers | Ver Workers              | idem                                                                         |
| Turnstile: widgets                  | 20 por conta; 10 hostnames por widget    | n/a                      | [Turnstile plans](https://developers.cloudflare.com/turnstile/plans)         |
| Turnstile: verificações             | Ilimitadas; analytics 7 dias             | n/a                      | idem                                                                         |

## 1b. Cloud Firestore (plano Spark, sem cartão) — banco desde a ADR 0007

Verificado em 2026-12-08 em [Firestore quotas](https://firebase.google.com/docs/firestore/quotas) e [planos do Firebase](https://firebase.google.com/docs/projects/billing/firebase-pricing-plans).

| Recurso               | Cota gratuita    | Se exceder                                                                                                                 |
| --------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Leituras de documento | **50.000 / dia** | operações falham até o reset (~meia-noite do Pacífico); sem cobrança no Spark; a API responde 503 `storage_quota_exceeded` |
| Escritas de documento | **20.000 / dia** | idem                                                                                                                       |
| Exclusões             | 20.000 / dia     | idem                                                                                                                       |
| Armazenamento         | 1 GiB            | idem                                                                                                                       |
| Saída de dados        | 10 GiB / mês     | idem                                                                                                                       |
| Bancos gratuitos      | 1 por projeto    | um 2º banco exige faturamento (por isso testes não usam o banco real)                                                      |

O Spark não pede pagamento; vincular uma conta de faturamento converteria o projeto para Blaze. **Não fazer isso** (R1/R8).

## 2. Itens NÃO confirmados (bloqueiam uso até confirmação)

1. **R2 exige cartão?** A página oficial de preços não diz. Há indício de que ativar o R2 exige método de pagamento mesmo no free tier (thread na comunidade Cloudflare, que não consegui abrir). Se exigir, R1/R8 proíbem o uso. **R2 fica desabilitado até o usuário confirmar no painel da Cloudflare, sem cadastrar cartão.** Alternativa: não ter armazenamento de arquivos nas fases iniciais (`execution_artifacts` guardado como texto no D1, com teto de tamanho).
2. **Cartão para conta Workers/D1/KV/Pages/Turnstile Free:** a documentação não menciona exigência. Confirmar ao criar a conta.
3. **CPU de PBKDF2 sob 10 ms:** ver risco no relatório. Medir antes de decidir parâmetros.

## 3. Consequências de projeto (propostas, a validar na Fase 1)

- **Gargalo de KV:** 1.000 escritas/dia inviabiliza contador de rate limit em KV por requisição, como o briefing sugere. Proposta: rate limit só em endpoints sensíveis (cadastro, login, convite, execução), com contador na tabela `rate_limit_counters` (D1), e KV apenas para cache de leitura curto.
- **Gargalo de D1:** 100.000 escritas/dia. Cada execução gera várias escritas (execução, passos, auditoria, uso). Logs de auditoria e `usage_records` precisam de teto por workspace.
- **Caps internos (proposta de partida, 80% do limite):** global 80.000 req/dia; 80.000 escritas D1/dia; 4M leituras D1/dia; recusa com erro claro antes do limite real. Cotas por workspace derivadas do global.
- **Sem cobrança por excesso** em Workers/D1/KV/Pages/Turnstile Free (a operação falha, não gera fatura). O risco financeiro está apenas no R2.
- **Fora do escopo por limite ou regra:** Queues, Workflows, Durable Objects, e-mail, push.

## 4. Orçamento medido na Fase 3 (D1: 100.000 escritas/dia)

Uma execução concluída sem aprovação grava ≈ 3 (cotas) + 1 (execução) + 1 (auditoria) + 1 (início) + N passos + 1 (final) + 1 (artefato) + 1 (uso). Com 5 passos: **≈ 15 escritas**; com aprovação, ≈ +4 (aprovação e decisão). O teto global de **3.000 execuções/dia** custa no pior caso **≈ 45.000–60.000 escritas/dia**, deixando folga para cadastro, login e marketplace. Os limites por usuário (50/dia) e por workspace (200/dia) existem para que um só abuso não consuma o orçamento global. Leituras são baratas frente aos 5 M/dia. O custo de CPU por execução com a entrada máxima ainda precisa ser **medido no deploy** (ver `limitations.md`).

## 5. Fase 4 (empresas)

Convites, membros e cotas são poucas escritas por ação (criar convite ≈ 2, aceitar ≈ 5, mudar papel/cota ≈ 2). Limites duros (3 empresas/usuário, 5 workspaces/empresa, 50 membros/workspace, 20 convites ativos/workspace) impedem crescimento ilimitado de linhas. A cota por membro reutiliza `rate_limit_counters` (1 escrita extra por execução quando há cota definida). Nada usa e-mail, R2 ou serviço pago.

## 6. Fase 5 (crescimento)

`/p/:slug` e `/sitemap.xml` são leituras D1 (1–4 consultas) com `Cache-Control: public, max-age=300`; atrás de um domínio com cache do Cloudflare não consomem Worker em acessos repetidos. Sem escrita por visita (não há contador de visitas, de propósito, para poupar as 100.000 escritas/dia). Referral: 1 escrita no cadastro com código e 1 `UPDATE` condicional por execução do indicado.

## 7. Fase 6 (administração)

Uso só por admins, então o tráfego é desprezível. A aba Visão geral roda ~15 `COUNT`/`GROUP BY` em D1 por abertura (leituras de linhas, não de requisições); listagens paginam em 25/50 linhas. Flags são lidas do D1 a cada execução/publicação/cadastro (1 leitura extra por ação). Nenhum recurso novo além de D1; custo R$ 0.

## 8. Firestore (ADR 0007): orçamento por ação

Contagem pelo código atual. Um rate limit custa 1 leitura e 1 escrita, ou só 1 leitura quando bloqueia.

| Ação                                      | Leituras                                                     | Escritas                                                                 |
| ----------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Requisição autenticada (sessão + usuário) | 2                                                            | 0 (1–2 ao rotacionar o token, 1×/hora)                                   |
| Cadastro                                  | ~5 (flag, 2 limites, trava de e-mail)                        | ~10 (2 limites + 8 documentos num commit)                                |
| Login                                     | ~4                                                           | ~5                                                                       |
| Visita ao marketplace                     | 1 índice + categorias (5) + favoritos/instalações do usuário | 0                                                                        |
| Execução concluída                        | ~10                                                          | ~9 (4 limites, execução, 2 de uso, auditoria; +1 se converter indicação) |
| Instalar / avaliar                        | ~4                                                           | ~4–5 (incluindo índice do catálogo)                                      |

Com as cotas acima, a ordem de grandeza diária é de alguns milhares de execuções **ou** algumas dezenas de milhares de visitas autenticadas, não as duas coisas no máximo ao mesmo tempo. O teto global de execuções (3.000/dia, `PLATFORM_LIMITS`) cabe nas 20.000 escritas só se o resto do tráfego for pequeno. Antes de divulgar, medir o consumo real no painel do Firebase e, se preciso, baixar os tetos.
