/**
 * Espera entre tentativas: 1 s, 2 s, 4 s, 8 s... até 5 min, com variação aleatória
 * (entre 50% e 100% do valor) para que vários itens não tentem todos no mesmo instante.
 */
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 5 * 60_000;

export function calcularEspera(tentativa: number, aleatorio: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(tentativa));
  const teto = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(n - 1, 20));
  return Math.round(teto * (0.5 + 0.5 * aleatorio()));
}

/** Lê o cabeçalho Retry-After (segundos ou data HTTP). Devolve ms ou null. */
export function lerRetryAfter(valor: string | null | undefined, agora: number = Date.now()): number | null {
  if (!valor) return null;
  const segundos = Number(valor);
  if (Number.isFinite(segundos) && segundos >= 0) return Math.min(segundos * 1000, BACKOFF_MAX_MS);
  const data = Date.parse(valor);
  if (Number.isFinite(data)) return Math.max(0, Math.min(data - agora, BACKOFF_MAX_MS));
  return null;
}
