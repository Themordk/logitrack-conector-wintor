/**
 * Selo dos itens: o WMS refaz a mesma conta com o que recebeu e com o que gravou, e recusa o
 * documento inteiro se algo não bater. Uma linha por item: "linha|produto|quantidade com 6 casas",
 * em ordem de bytes; código = SHA-256. Igual a integracao.fn_selo_itens no banco do WMS.
 */
import { createHash } from 'node:crypto';

export interface Selo { versao: 1; linhas: number; quantidade: string; codigo: string }

/** Milionésimos, arredondando como o banco (meio para longe do zero), sem erro de ponto flutuante. */
function milionesimos(v: unknown): bigint {
  const m = /^(-?)(\d*)\.?(\d*)(?:e([+-]?\d+))?$/i.exec(String(v ?? '').trim());
  if (!m || !(m[2] || m[3])) throw new Error(`Quantidade inválida: ${String(v)}`);
  const digitos = m[2]! + m[3]!;
  const casas = m[3]!.length - Number(m[4] ?? 0);
  const n = BigInt(digitos);
  const corte = casas - 6;
  const abs = corte <= 0 ? n * 10n ** BigInt(-corte) : (n + 5n * 10n ** BigInt(corte - 1)) / 10n ** BigInt(corte);
  return m[1] ? -abs : abs;
}
const comCasas = (n: bigint): string => {
  const s = (n < 0n ? -n : n).toString().padStart(7, '0');
  return `${n < 0n ? '-' : ''}${s.slice(0, -6)}.${s.slice(-6)}`;
};

export function calcularSelo(itens: readonly unknown[]): Selo {
  let soma = 0n;
  const linhas = (itens as { produto_codigo_erp?: unknown; quantidade?: unknown; codigo_item_erp?: unknown }[]).map((i) => {
    const q = milionesimos(i.quantidade);
    soma += q;
    return Buffer.from(`${String(i.codigo_item_erp ?? '').trim()}|${String(i.produto_codigo_erp ?? '').trim()}|${comCasas(q)}`, 'utf8');
  }).sort(Buffer.compare);
  const h = createHash('sha256');
  linhas.forEach((l, n) => { if (n) h.update('\n'); h.update(l); });
  return { versao: 1, linhas: linhas.length, quantidade: comCasas(soma), codigo: h.digest('hex') };
}

/** Quantidade que não é número vai sem selo: é o WMS quem recusa o item e diz qual é. */
export function comSelo(doc: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(doc.itens)) return doc;
  try {
    return { ...doc, selo: calcularSelo(doc.itens) };
  } catch {
    return doc;
  }
}
