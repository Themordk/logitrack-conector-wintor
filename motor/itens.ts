/** Comparação de itens entre dois sistemas, produto a produto. */

export function arredondarQtd(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

/** Mapa produto -> quantidade (linhas repetidas do mesmo produto são somadas). */
export function quantidadesPorProduto(itens: { produto: string; quantidade: number }[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const it of itens) m.set(it.produto, arredondarQtd((m.get(it.produto) ?? 0) + it.quantidade));
  return m;
}

/** Diferenças entre dois mapas produto -> quantidade (vazio = iguais). */
export function diferencasItens(esperado: Map<string, number>, encontrado: Map<string, number>, rotulos = { esperado: 'esperado', encontrado: 'encontrado' }): string[] {
  const dif: string[] = [];
  for (const [p, q] of esperado) {
    const e = encontrado.get(p);
    if (e === undefined) dif.push(`${p}: ${rotulos.encontrado} não tem (${rotulos.esperado} ${q})`);
    else if (Math.abs(e - q) > 1e-6) dif.push(`${p}: ${rotulos.esperado} ${q}, ${rotulos.encontrado} ${e}`);
  }
  for (const [p, q] of encontrado) if (!esperado.has(p)) dif.push(`${p}: só ${rotulos.encontrado} tem (${q})`);
  return dif;
}
