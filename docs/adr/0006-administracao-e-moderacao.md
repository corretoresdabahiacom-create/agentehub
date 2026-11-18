# ADR 0006 — Administração e moderação

**Status:** aceita (Fase 6)

## Contexto

Precisamos moderar agentes, suspender abusos e desligar funções sem novo deploy, mantendo R3/R9 (autorização forte) e R5 (nada inventado) e custo zero.

## Decisões

1. **Papel admin concedido só por SQL.** Elimina toda rota de escalada de privilégio; custo: operação manual.
2. **Painel dentro do mesmo SPA**, protegido no servidor; o guard do front é só UX.
3. **Métricas = contagens reais de D1** no momento da consulta; sem tabela de agregados (simplicidade, sem dados inventados).
4. **Moderação por estado:** agente `published ↔ suspended`; suspensão tira do catálogo, de `/p/:slug`, de execuções e bloqueia republicação. Denúncia resolvida em lote (agente + denúncias abertas).
5. **Feature flags na tabela existente**, com lista `LOCKED_OFF` (monetização) imune ao painel.
6. **Toda escrita é auditada** e limitada por rate limit.

## Consequências

Sem notificação ao usuário moderado e sem apelação (ver limitações). Um admin comprometido controla a plataforma: proteger a conta Cloudflare/SQL e usar senha forte.
