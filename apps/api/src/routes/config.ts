import type { PublicConfigResponse } from '@agenthub/shared';
import { Hono } from 'hono';
import { aiStatus } from '../ai/provider';
import type { AppEnv } from '../env';
import { flagEnabled } from '../lib/flags';
import { turnstileState } from '../lib/turnstile';

export const config = new Hono<AppEnv>();

/**
 * Estado real dos serviços para a UI (R4). Nada aqui é segredo: a site key do Turnstile é pública.
 * IA, push e cobrança são declarados como indisponíveis/desligados porque realmente não existem.
 */
config.get('/', async (c) => {
  const signupFlag = await flagEnabled(c.var.db, 'signup_open', false);

  const state = turnstileState(c.env);
  const body: PublicConfigResponse = {
    turnstile: {
      status: state,
      siteKey: state === 'enforced' ? c.env.TURNSTILE_SITE_KEY : null,
    },
    ai: { status: aiStatus(c.env) },
    push: { status: 'unavailable' },
    monetization: { enabled: false },
    signupOpen: c.env.SIGNUP_OPEN === 'true' && signupFlag,
  };
  return c.json(body);
});
