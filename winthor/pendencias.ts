/** Pendências e recusados agrupados pelo motivo, para a tela: quem resolve, o que fazer e quais são. */
import type { Entidade } from '../motor/contrato.js';
import type { Fila } from '../motor/fila/fila.js';
import { emPalavras, orientar, type Orientacao } from './orientacoes.js';

export interface ItemPendente {
  entidade: Entidade;
  chave: string;
  numero: string | null;
  codigo: string;
  motivo: string;
  desde: number;
}

export interface GrupoPendencias extends Orientacao {
  codigo: string;
  /** Documento parado pesa mais que cadastro parado. */
  tipo: 'documento' | 'cadastro';
  total: number;
  itens: ItemPendente[];
}

const ABERTAS = `
  SELECT entidade, chave, codigo, mensagem AS motivo, criado_em AS desde FROM pendencia WHERE resolvido_em IS NULL
  UNION ALL
  SELECT entidade, chave, COALESCE(erro_codigo, 'VALIDACAO_LOCAL'), COALESCE(erro_mensagem, ''), COALESCE(primeira_falha_em, atualizado_em) FROM mensagem WHERE estado = 'QUARENTENA'`;

const TIPO = `CASE WHEN (x.entidade LIKE 'documento_%' OR x.entidade = 'nota_saida') THEN 'documento' ELSE 'cadastro' END`;

export function agruparPendencias(fila: Fila, porGrupo: number, so?: { entidade: Entidade; chave: string }): { grupos: GrupoPendencias[]; total: number } {
  const linhas = fila.db.prepare(
    `SELECT * FROM (
       SELECT x.*, d.numero, ${TIPO} AS tipo,
              COUNT(*) OVER (PARTITION BY x.codigo, ${TIPO}) AS total,
              ROW_NUMBER() OVER (PARTITION BY x.codigo, ${TIPO} ORDER BY x.desde, x.chave) AS n
         FROM (${ABERTAS}) x LEFT JOIN documento d ON d.entidade = x.entidade AND d.chave = x.chave${so ? ' WHERE x.entidade = ? AND x.chave = ?' : ''}
     ) WHERE n <= ? ORDER BY desde`,
  ).all(...(so ? [so.entidade, so.chave] : []), porGrupo) as unknown as (ItemPendente & { tipo: GrupoPendencias['tipo']; total: number })[];
  const grupos = new Map<string, GrupoPendencias>();
  for (const { tipo, total, entidade, chave, numero, codigo, motivo, desde } of linhas) {
    const id = `${tipo}:${codigo}`;
    let g = grupos.get(id);
    if (!g) grupos.set(id, (g = { codigo, tipo, total, ...orientar(codigo), itens: [] }));
    g.itens.push({ entidade, chave, numero, codigo, motivo: emPalavras(motivo), desde });
  }
  const lista = [...grupos.values()].sort((a, b) => (a.tipo === b.tipo ? a.itens[0]!.desde - b.itens[0]!.desde : a.tipo === 'documento' ? -1 : 1));
  return { grupos: lista, total: lista.reduce((s, g) => s + g.total, 0) };
}

/** Leituras que trazem de novo o que foi mandado tentar, sem esperar o próximo ciclo. */
export function rotinasDe(entidades: Set<Entidade>): string[] {
  return [
    ...(entidades.has('documento_saida') ? ['pedidos', 'situacao-pedidos'] : []),
    ...(entidades.has('nota_saida') ? ['nota-saida'] : []),
    ...(entidades.has('documento_entrada') ? ['nf-entrada'] : []),
  ];
}

/** Pendências abertas de um documento, pelo código ou pelo número que a pessoa vê. */
export function pendenciasDoDocumento(fila: Fila, documento: string): { entidade: Entidade; chave: string }[] {
  return fila.db.prepare(
    `SELECT DISTINCT x.entidade, x.chave FROM (${ABERTAS}) x LEFT JOIN documento d ON d.entidade = x.entidade AND d.chave = x.chave
      WHERE x.chave = ? OR d.numero = ? LIMIT 20`,
  ).all(documento, documento) as { entidade: Entidade; chave: string }[];
}

/** Tenta de novo um documento ou todos os de um motivo. Devolve as entidades mexidas. */
export function tentarDeNovo(fila: Fila, f: { entidade?: Entidade; chave?: string; codigo?: string; tipo?: string; usuario: string }): { total: number; entidades: Set<Entidade> } {
  const alvos = f.chave && f.entidade
    ? [{ entidade: f.entidade, chave: f.chave }]
    : (fila.db.prepare(`SELECT DISTINCT x.entidade, x.chave FROM (${ABERTAS}) x WHERE x.codigo = ? AND ${TIPO} = ?`).all(f.codigo ?? '', f.tipo ?? 'documento') as { entidade: Entidade; chave: string }[]);
  fila.emTransacao(() => { for (const a of alvos) fila.tentarDeNovo(a.entidade, a.chave, f.usuario); });
  return { total: alvos.length, entidades: new Set(alvos.map((a) => a.entidade)) };
}
