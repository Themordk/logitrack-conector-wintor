/** Winthor falso: as views WMS_CLT_* e a marcação do pedido, em memória. */
import { chaveNfe } from './gateway-falso.js';
import { VERSAO_VIEWS, VIEWS } from '../winthor/oracle/views.js';
import type { EstadoPedidoWinthor, FonteDados, Linha, ResultadoMarcacao } from '../winthor/oracle/fonte.js';

export interface ItemW { seq?: number; codprod: number; qt: number; pvenda?: number }
export interface PedidoW {
  origem: 'PED' | 'REQ';
  numero: number;
  codcli?: number;
  posicao: string;
  localizacao: string | null;
  dtcancel: Date | null;
  dtwms?: Date | null;
  data: Date;
  itens: ItemW[];
  numcar?: number;
  rota?: string | null;
}
export interface NfW { numtransent: number; numnota: number; serie?: string; codfornec: number; codoper: string; qtdCodoper?: number; cancelada?: boolean; itens: ItemW[] }

/** Resposta do dicionário do Oracle com as views completas; `semColunas`: 'VIEW.CAMPO' ou 'VIEW'. */
export function colunasDasViews(semColunas: string[] = [], tipos: Record<string, string> = {}): Linha[] {
  return VIEWS.filter((v) => !semColunas.includes(v.nome)).flatMap((v) => [...Object.keys(v.campos), ...Object.keys(v.extras)]
    .filter((c) => !semColunas.includes(`${v.nome}.${c}`))
    .map((c) => {
      const t = v.tipos?.[c];
      return { TABLE_NAME: v.nome, COLUMN_NAME: c, DATA_TYPE: tipos[`${v.nome}.${c}`] ?? (t === 'numero' ? 'NUMBER' : t === 'data' ? 'DATE' : 'VARCHAR2') };
    }));
}

export class WinthorFalso implements FonteDados {
  pedidos = new Map<string, PedidoW>();
  nfs = new Map<number, NfW>();
  ocupado = false;
  /** Views de antes da versão 1.3: nota sem o resumo dos itens. */
  semAssinatura = false;
  versaoDasViews: string | null = VERSAO_VIEWS;
  notasSaida = new Map<number, { numped: number; numero: number; situacao: string; saida?: Date; cancelada?: Date | null; volumes?: number | null; chave?: string | null }>();
  /** codprod -> saldo. */
  estoque = new Map<number, number>();
  marcacoes: { numped: number; resultado: string }[] = [];
  consultas: string[] = [];

  pedido(p: Partial<PedidoW> & { numero: number; itens: ItemW[] }): PedidoW {
    const ped: PedidoW = { origem: 'PED', posicao: 'L', localizacao: null, dtcancel: null, data: new Date('2027-02-10T10:00:00Z'), codcli: 11, rota: 'WTH-ROTA-1', ...p };
    this.pedidos.set(`${ped.origem}:${ped.numero}`, ped);
    return ped;
  }

  private cab(p: PedidoW): Linha {
    const ped = p.origem === 'PED';
    return {
      ORIGEM: p.origem, NUMERO: p.numero, CODIGO_ERP: `WTH-${p.origem}-${p.numero}`, NUMERO_PEDIDO: p.numero,
      PARCEIRO_CODIGO_ERP: ped ? `WTH-CLI-${p.codcli}` : 'WTH-INTERNO', TIPO_SAIDA_CODIGO_ERP: ped ? 'WTH-TS-VENDA' : 'WTH-TS-REQ',
      DATA_EMISSAO: p.data, VALOR_PEDIDO: ped ? p.itens.reduce((s, i) => s + i.qt * (i.pvenda ?? 1), 0) : 0,
      ROTA_CODIGO_ERP: ped ? p.rota : null, NUMCAR: p.numcar ?? null, PLACA: p.numcar ? 'ABC1D23' : null, VEICULO: null,
      VENDEDOR: ped ? 'JOAO' : null, PRIORIDADE_WINTHOR: 1, POSICAO: p.posicao, QTD_ITENS: p.itens.length,
    };
  }

  private itensLinhas(p: PedidoW): Linha[] {
    return p.itens.map((i, k) => ({
      ORIGEM: p.origem, NUMERO: p.numero, SEQ: i.seq ?? k + 1, CODPROD: i.codprod, PRODUTO_CODIGO_ERP: `WTH-PROD-${i.codprod}`,
      QUANTIDADE: i.qt, VALOR_UNITARIO: i.pvenda ?? 1, VALOR_TOTAL: i.qt * (i.pvenda ?? 1),
    }));
  }

  private numeros(b: Record<string, unknown>): number[] {
    return Object.entries(b).filter(([k]) => /^n\d+$/.test(k)).map(([, v]) => Number(v));
  }

  async consultar<T extends Linha = Linha>(sql: string, b: Record<string, unknown> = {}): Promise<T[]> {
    if (/all_tab_columns/.test(sql)) return colunasDasViews() as T[];
    const view = /FROM\s+\w+\.(WMS_CLT_\w+)/i.exec(sql)?.[1]?.toUpperCase() ?? '';
    this.consultas.push(view);
    if (view === 'WMS_CLT_VERSAO') return (this.versaoDasViews ? [{ VERSAO: this.versaoDasViews, FILIAL: '1' }] : []) as unknown as T[];
    const todos = [...this.pedidos.values()];
    if (view === 'WMS_CLT_PEDIDOS') {
      const origens = Object.entries(b).filter(([k]) => /^o\d+$/.test(k)).map(([, v]) => v);
      return todos
        .filter((p) => origens.includes(p.origem))
        .filter((p) => !('n0' in b) || this.numeros(b).includes(p.numero))
        .filter((p) => (p.origem === 'PED' ? ['L', 'M'].includes(p.posicao) && p.localizacao === null && !p.dtcancel : p.posicao === 'L'))
        .map((p) => this.cab(p)) as T[];
    }
    if (view === 'WMS_CLT_PEDIDOS_TODOS') {
      const posicoes = /POSICAO IN \('L', 'M'\)/.test(sql) ? ['L', 'M'] : ['L', 'M', 'F'];
      const noPeriodo = (p: PedidoW) => ('desde' in b ? p.data.getTime() >= new Date(`${String(b.desde)}T00:00:00`).getTime() : this.numeros(b).includes(p.numero));
      return todos.filter((p) => p.origem === b.origem && noPeriodo(p) && !p.dtcancel && posicoes.includes(p.posicao))
        .map((p) => ({ ...this.cab(p), LOCALIZACAOPEDIDO: p.localizacao })) as unknown as T[];
    }
    if (view === 'WMS_CLT_PEDIDOS_ITEM') {
      const ns = this.numeros(b);
      return todos.filter((p) => p.origem === b.origem && ns.includes(p.numero)).flatMap((p) => this.itensLinhas(p)) as T[];
    }
    if (view === 'WMS_CLT_PEDIDOS_SITUACAO') {
      const ns = this.numeros(b);
      return todos.filter((p) => p.origem === b.origem && ns.includes(p.numero)).map((p) => ({
        ORIGEM: p.origem, NUMERO: p.numero, CODIGO_ERP: `WTH-${p.origem}-${p.numero}`, POSICAO: p.posicao,
        LOCALIZACAOPEDIDO: p.localizacao, DTCANCEL: p.dtcancel, CANCELADO: p.dtcancel || p.posicao === 'C' ? 1 : 0,
        QTD_ITENS: p.itens.length, ASSINATURA_ITENS: p.itens.map((i) => `${i.codprod}|${i.qt}`).sort().join(','),
      })) as unknown as T[];
    }
    if (view === 'WMS_CLT_NFSAIDA') {
      const ns = this.numeros(b);
      const limite = (dias: number) => Date.now() - (dias + 1) * 86_400_000;
      return [...this.notasSaida].map(([n, x]) => ({ n, ...x, saida: (x.saida ??= new Date(new Date().setHours(0, 0, 0, 0))) }))
        .filter((x) => (ns.length ? ns.includes(x.numped) && (!/= 'AUTORIZADA'/.test(sql) || x.situacao === 'AUTORIZADA')
          : x.situacao !== 'AGUARDANDO' && x.saida.getTime() >= limite(Number(b.antigas)) && (x.saida.getTime() >= limite(Number(b.novas)) || x.situacao === 'CANCELADA')))
        .map((x) => ({
          CODIGO_ERP: `WTH-NFS-${x.n}`, NUMTRANSVENDA: x.n, PEDIDO_CODIGO_ERP: `WTH-PED-${x.numped}`, NUMERO_PEDIDO: x.numped, NUMERO_NOTA: x.numero, SERIE: 'A1', SITUACAO: x.situacao,
          CHAVE_NFE: x.chave === undefined ? chaveNfe(x.numero) : x.chave, DATA_SAIDA: x.saida, DATA_CANCELAMENTO: x.cancelada ?? null, PROTOCOLO: '123260000000001', AMBIENTE: '1',
          VALOR_TOTAL: 150.5, VALOR_FRETE: 0, QTD_VOLUMES: x.volumes ?? null, PESO_BRUTO: 12.3456,
        })) as unknown as T[];
    }
    if (view === 'WMS_CLT_ESTOQUE') return [...this.estoque].filter(([c, q]) => q !== 0 && (!('n0' in b) || this.numeros(b).includes(c))).map(([c, q]) => ({ PRODUTO_CODIGO_ERP: `WTH-PROD-${c}`, DESCRICAO: `PRODUTO ${c}`, QUANTIDADE: q })) as unknown as T[];
    const cabNf = (n: NfW): Linha => ({
      CODIGO_ERP: `WTH-NFE-${n.numtransent}`, NUMTRANSENT: n.numtransent, NUMERO_NOTA: n.numnota, SERIE: n.serie ?? '1',
      CHAVE_NFE: '1'.repeat(44), DATA_EMISSAO: new Date('2027-02-09T00:00:00Z'), DATA_ENTRADA: new Date('2027-02-10T00:00:00Z'),
      CODOPER: n.codoper, TIPO_ENTRADA_CODIGO_ERP: `WTH-TE-${n.codoper}`, PARCEIRO_CODIGO_ERP: `WTH-FORN-${n.codfornec}`,
      VALOR_TOTAL_PRODUTOS: n.itens.reduce((s, i) => s + i.qt, 0), VALOR_TOTAL_NOTA: 10, QTD_ITENS: n.itens.length, QTD_CODOPER: n.qtdCodoper ?? 1, CANCELADA: n.cancelada ? 1 : 0,
      ...(this.semAssinatura ? {} : { ASSINATURA_ITENS: n.itens.reduce((s, i) => s + i.codprod * 1009 + i.qt * 7 + (i.pvenda ?? 0) * 3, 0) }),
    });
    if (view === 'WMS_CLT_NFENT') {
      const validas = [...this.nfs.values()].filter((n) => !/CANCELADA = 0/.test(sql) || !n.cancelada);
      if ('corte' in b) return validas.map(cabNf) as T[];
      const ns = this.numeros(b);
      return validas.filter((n) => ns.includes(n.numtransent)).map(cabNf) as T[];
    }
    if (view === 'WMS_CLT_NFENT_ITEM') {
      const ns = this.numeros(b);
      return [...this.nfs.values()].filter((n) => ns.includes(n.numtransent) && !n.cancelada).flatMap((n) => n.itens.map((i) => ({
        NUMTRANSENT: n.numtransent, PRODUTO_CODIGO_ERP: `WTH-PROD-${i.codprod}`, QUANTIDADE: i.qt, VALOR_TOTAL: i.qt,
      }))) as unknown as T[];
    }
    return [];
  }

  async emBlocos<T extends Linha = Linha>(sql: string, b: Record<string, unknown>, _t: number, fn: (l: T[]) => Promise<void>): Promise<number> {
    const l = await this.consultar<T>(sql, b);
    await fn(l);
    return l.length;
  }

  async testarPermissaoMarcacao() {}

  /** Imita FonteOracle.marcarPedidoConferido (a lógica SQL real tem teste próprio abaixo). */
  async marcarPedidoConferido(numped: number, conferir: (e: EstadoPedidoWinthor) => string | null): Promise<ResultadoMarcacao> {
    const reg = (resultado: ResultadoMarcacao) => { this.marcacoes.push({ numped, resultado: resultado.resultado }); return resultado; };
    if (this.ocupado) return reg({ resultado: 'ocupado', motivo: 'Pedido em uso no Winthor neste instante.' });
    const p = this.pedidos.get(`PED:${numped}`);
    if (!p) return reg({ resultado: 'recusado', motivo: 'não existe' });
    if (p.localizacao === 'WMS') return reg({ resultado: 'ja_marcado' });
    const motivo = conferir({
      numped, posicao: p.posicao, localizacaoPedido: p.localizacao, dtcancel: p.dtcancel,
      itens: p.itens.map((i) => ({ produtoCodigoErp: `WTH-PROD-${i.codprod}`, quantidade: i.qt })),
    });
    if (motivo) return reg({ resultado: 'recusado', motivo });
    p.localizacao = 'WMS';
    p.dtwms = new Date();
    return reg({ resultado: 'marcado' });
  }

  versaoServidor() { return '19'; }
  async fechar() {}
}
