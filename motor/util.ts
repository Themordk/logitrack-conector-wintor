import { createHash } from 'node:crypto';

/** JSON com chaves em ordem alfabética: o mesmo conteúdo gera sempre o mesmo texto. */
export function jsonEstavel(valor: unknown): string {
  if (valor === null || typeof valor !== 'object') return JSON.stringify(valor) ?? 'null';
  if (Array.isArray(valor)) return `[${valor.map(jsonEstavel).join(',')}]`;
  const entradas = Object.entries(valor as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entradas.map(([k, v]) => `${JSON.stringify(k)}:${jsonEstavel(v)}`).join(',')}}`;
}

/** Impressão digital (SHA-256) do conteúdo: muda se, e só se, o conteúdo mudar. */
export function hashConteudo(valor: unknown): string {
  return createHash('sha256').update(jsonEstavel(valor)).digest('hex');
}

export function esperar(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
