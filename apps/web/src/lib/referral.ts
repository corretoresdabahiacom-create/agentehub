const KEY = 'agenthub_ref';
const RE = /^[A-Za-z2-9]{8}$/;

/** Guarda o código de indicação da URL só para esta aba (sessionStorage; não é credencial). */
export function captureReferral(search: string): void {
  const v = new URLSearchParams(search).get('ref');
  if (!v || !RE.test(v)) return;
  try {
    sessionStorage.setItem(KEY, v.toUpperCase());
  } catch {
    /* storage indisponível: a atribuição simplesmente não acontece */
  }
}
export function storedReferral(): string | undefined {
  try {
    const v = sessionStorage.getItem(KEY);
    return v && RE.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}
