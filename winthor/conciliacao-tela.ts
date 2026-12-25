/** Resultado da última conciliação, para a tela e para a planilha. */
import type { Fila } from '../motor/fila/fila.js';
import { csv } from './exportar.js';
import { emPalavras, orientarDiferenca, type Orientacao } from './orientacoes.js';

export interface ResumoConciliacao {
  em: number;
  desde: number | null;
  conferidos: number;
  aCaminho: number;
  diferencas: number;
}

export interface ItemConciliacao {
  entidade: string;
  chave: string;
  numero: string | null;
  detalhe: string;
  noErp: number | null;
  noWms: number | null;
  desde: number;
  /** O conector tem a história deste documento para mostrar. */
  conhecido: boolean;
}

export interface GrupoConciliacao extends Omit<Orientacao, 'acao'> {
  codigo: string;
  total: number;
  itens: ItemConciliacao[];
}

const ULTIMAS = `SELECT MAX(id) FROM conciliacao GROUP BY tipo`;

/** Só o que ainda faz sentido mostrar: conciliação desligada não deixa resultado velho na tela. */
export function lerConciliacao(fila: Fila, tipos: ('documentos' | 'estoque')[], porGrupo: number): { documentos: ResumoConciliacao | null; estoque: ResumoConciliacao | null; grupos: GrupoConciliacao[] } {
  const ultimas = fila.db.prepare(`SELECT tipo, fim AS em, desde, conferidos, a_caminho AS aCaminho, diferencas FROM conciliacao WHERE id IN (${ULTIMAS})`).all() as unknown as (ResumoConciliacao & { tipo: 'documentos' | 'estoque' })[];
  const resumo = (tipo: 'documentos' | 'estoque'): ResumoConciliacao | null => {
    const u = tipos.includes(tipo) ? ultimas.find((x) => x.tipo === tipo) : undefined;
    return u ? { em: u.em, desde: u.desde, conferidos: u.conferidos, aCaminho: u.aCaminho, diferencas: u.diferencas } : null;
  };
  const linhas = tipos.length ? fila.db.prepare(
    `SELECT * FROM (
       SELECT i.codigo, i.entidade, i.chave, i.numero, i.detalhe, i.no_erp AS noErp, i.no_wms AS noWms, i.visto_desde AS desde, c.tipo, i.rowid AS ordem,
              (EXISTS (SELECT 1 FROM mensagem m WHERE m.entidade = i.entidade AND m.chave = i.chave) OR EXISTS (SELECT 1 FROM registro r WHERE r.entidade = i.entidade AND r.chave = i.chave)) AS conhecido,
              COUNT(*) OVER (PARTITION BY i.codigo) AS total, ROW_NUMBER() OVER (PARTITION BY i.codigo ORDER BY i.rowid) AS n
         FROM conciliacao_item i JOIN conciliacao c ON c.id = i.conciliacao_id
        WHERE c.id IN (${ULTIMAS}) AND c.tipo IN (${tipos.map(() => '?').join(', ')})
     ) WHERE n <= ? ORDER BY tipo, ordem`,
  ).all(...tipos, porGrupo) as unknown as (ItemConciliacao & { codigo: string; total: number })[] : [];
  const grupos = new Map<string, GrupoConciliacao>();
  for (const { codigo, total, entidade, chave, numero, detalhe, noErp, noWms, desde, conhecido } of linhas) {
    let g = grupos.get(codigo);
    if (!g) {
      const { titulo, quem, fazer } = orientarDiferenca(codigo);
      grupos.set(codigo, (g = { codigo, titulo, quem, fazer, total, itens: [] }));
    }
    // O nome do produto vem do cadastro: não é frase nossa.
    g.itens.push({ entidade, chave, numero, detalhe: codigo === 'ESTOQUE_DIFERENTE' ? detalhe : emPalavras(detalhe), noErp, noWms, desde, conhecido: !!conhecido });
  }
  return { documentos: resumo('documentos'), estoque: resumo('estoque'), grupos: [...grupos.values()] };
}

const TIPOS: Record<string, string> = { PED: 'Pedido', REQ: 'Requisição', NFE: 'Nota de entrada', PROD: 'Produto' };
const dataHora = (ts: number) => new Date(ts).toLocaleString('pt-BR').replace(',', '');

/** Todas as diferenças numa planilha que o Excel abre direto. */
export function planilhaConciliacao(fila: Fila, tipos: ('documentos' | 'estoque')[]): string {
  const { grupos } = lerConciliacao(fila, tipos, Number.MAX_SAFE_INTEGER);
  return csv(grupos.flatMap((g) => g.itens.map((i) => ({
    'Diferença': g.titulo,
    'Tipo': TIPOS[/^WTH-([A-Z]+)-/.exec(i.chave)?.[1] ?? ''] ?? i.entidade,
    'Número': i.numero ?? i.chave,
    'Detalhe': i.detalhe,
    'Winthor': i.noErp,
    'WMS': i.noWms,
    'Winthor menos WMS': i.noErp === null || i.noWms === null ? null : Math.round((i.noErp - i.noWms) * 1e6) / 1e6,
    'Desde': dataHora(i.desde),
    'O que fazer': g.fazer,
  }))));
}
