# ADR 0005 — Crescimento: SEO leve, compartilhar, modelos e referral

**Status:** aceito (Fase 5)

**Contexto:** o frontend é uma SPA (sem SSR) e tudo precisa ficar no free tier, sem créditos nem pagamento.

**Decisões**

1. **Página pública `/p/:slug` renderizada no Worker** (HTML pequeno, sem JS) com canonical, Open Graph, hreflang EN/PT e JSON-LD; sitemap e robots no Worker. Evita SSR do React e dependências novas.
2. **Compartilhar** = copiar/abrir esse link (Web Share API quando existir); logado, leva o código de indicação.
3. **Referral rastreável e honesto:** código por usuário, atribuição no cadastro, conversão só com execução concluída; sem recompensa.
4. **Modelo:** cópia privada em rascunho; exige opt-in do criador porque copia as instruções.
5. **Perfil do criador opt-in**, handle único.

**Deploy:** com Static Assets usar `run_worker_first: ["/api/*", "/p/*", "/sitemap.xml", "/robots.txt"]`.

**Alternativas rejeitadas:** SSR/prerender do app inteiro (custo de CPU e complexidade); contador de visitas (escrita por visita); recompensas por indicação (R7).
