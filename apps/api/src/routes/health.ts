import { Hono } from 'hono';
import type { AppEnv } from '../env';

export const health = new Hono<AppEnv>();

/** Liveness simples. Não toca o banco (cada leitura conta na cota diária do Firestore). */
health.get('/', (c) => c.json({ status: 'ok' }));
