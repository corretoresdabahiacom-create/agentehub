import { afterEach, beforeEach } from 'vitest';
import { resetMemoryStore } from '../src/db';

// Cada arquivo começa com o store zerado + configuração inicial (seed). Cada teste roda sobre uma
// cópia: o que ele grava é desfeito no fim (mesmo efeito do isolamento de armazenamento do D1).
const store = await resetMemoryStore();
let snap: ReturnType<typeof store.snapshot>;
beforeEach(() => {
  snap = store.snapshot();
});
afterEach(() => {
  store.restore(snap);
});
