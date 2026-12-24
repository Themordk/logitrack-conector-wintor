/**
 * E4 — movimentos: pedidos, requisições e NF de entrada, com a marcação no Winthor.
 *
 * Regra do cliente testada aqui por todos os lados: LOCALIZACAOPEDIDO só é gravado com
 * certeza de que o WMS recebeu o documento. Em qualquer dúvida, não marca.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Fila } from '../motor/fila/fila.js';
import { Despachante } from '../motor/envio/despachante.js';
import { HttpTransporte } from '../motor/envio/transporte.js';
import { loggerSilencioso } from '../motor/log.js';
import { validarConfig, type ConfigConector } from '../motor/config.js';
import type { EstadoPedidoWinthor, FonteDados, Linha, ResultadoMarcacao } from '../winthor/oracle/fonte.js';
import { FonteOracle } from '../winthor/oracle/fonte.js';
import { acompanharPedidos, lerNfEntrada, lerPedidos } from '../winthor/leitores/movimentos.js';
import { criarMarcadorPedido } from '../winthor/leitores/marcacao.js';
import { mapearNfEntrada, mapearPedido } from '../winthor/leitores/mapa-movimentos.js';
import { GatewayFalso } from './gateway-falso.js';

// ------------------------------------------------------------------ Winthor falso

interface ItemW { codprod: number; qt: number; pvenda?: number }
interface PedidoW {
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
interface NfW { numtransent: number; numnota: number; serie?: string; codfornec: number; codoper: string; qtdCodoper?: number; cancelada?: boolean; itens: ItemW[] }

class WinthorFalso implements FonteDados {
  pedidos = new Map<string, PedidoW>();
  nfs = new Map<number, NfW>();
  ocupado = false;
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
      VENDEDOR: ped ? 'JOAO' : null, PRIORIDADE_WINTHOR: 1, POSICAO: p.posicao,
    };
  }

  private itensLinhas(p: PedidoW): Linha[] {
    return p.itens.map((i, k) => ({
      ORIGEM: p.origem, NUMERO: p.numero, SEQ: k + 1, CODPROD: i.codprod, PRODUTO_CODIGO_ERP: `WTH-PROD-${i.codprod}`,
      QUANTIDADE: i.qt, VALOR_UNITARIO: i.pvenda ?? 1, VALOR_TOTAL: i.qt * (i.pvenda ?? 1),
    }));
  }

  private numeros(b: Record<string, unknown>): number[] {
    return Object.entries(b).filter(([k]) => /^n\d+$/.test(k)).map(([, v]) => Number(v));
  }

  async consultar<T extends Linha = Linha>(sql: string, b: Record<string, unknown> = {}): Promise<T[]> {
    const view = /FROM\s+\w+\.(WMS_CLT_\w+)/i.exec(sql)?.[1]?.toUpperCase() ?? '';
    this.consultas.push(view);
    const todos = [...this.pedidos.values()];
    if (view === 'WMS_CLT_PEDIDOS') {
      const origens = Object.entries(b).filter(([k]) => /^o\d+$/.test(k)).map(([, v]) => v);
      return todos
        .filter((p) => origens.includes(p.origem))
        .filter((p) => (p.origem === 'PED' ? ['L', 'M'].includes(p.posicao) && p.localizacao === null && !p.dtcancel : p.posicao === 'L'))
        .map((p) => this.cab(p)) as T[];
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
    const cabNf = (n: NfW): Linha => ({
      CODIGO_ERP: `WTH-NFE-${n.numtransent}`, NUMTRANSENT: n.numtransent, NUMERO_NOTA: n.numnota, SERIE: n.serie ?? '1',
      CHAVE_NFE: '1'.repeat(44), DATA_EMISSAO: new Date('2027-02-09T00:00:00Z'), DATA_ENTRADA: new Date('2027-02-10T00:00:00Z'),
      CODOPER: n.codoper, TIPO_ENTRADA_CODIGO_ERP: `WTH-TE-${n.codoper}`, PARCEIRO_CODIGO_ERP: `WTH-FORN-${n.codfornec}`,
      VALOR_TOTAL_PRODUTOS: 10, VALOR_TOTAL_NOTA: 10, QTD_ITENS: n.itens.length, QTD_CODOPER: n.qtdCodoper ?? 1, CANCELADA: n.cancelada ? 1 : 0,
    });
    if (view === 'WMS_CLT_NFENT') {
      if ('corte' in b) return [...this.nfs.values()].map(cabNf) as T[];
      const ns = this.numeros(b);
      return [...this.nfs.values()].filter((n) => ns.includes(n.numtransent)).map(cabNf) as T[];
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

// ------------------------------------------------------------------ montagem

let gw: GatewayFalso;
let fila: Fila;
let transporte: HttpTransporte;
let winthor: WinthorFalso;
let cfg: ConfigConector;
const relogio = { agora: Date.now(), fn: () => relogio.agora };

function config(extra: Record<string, unknown> = {}, mov: Record<string, unknown> = {}): ConfigConector {
  return validarConfig({
    api: { urlBase: 'http://127.0.0.1:1' },
    oracle: { connectString: 'x:1521/X', usuario: 'U', schema: 'WINTHOR', filial: '1' },
    movimentos: { ativo: true, dataCorte: '2027-02-01', ...mov },
    ...extra,
  }, '/tmp/conector');
}

beforeEach(async () => {
  gw = new GatewayFalso();
  await gw.iniciar();
  relogio.agora = Date.now();
  fila = new Fila(':memory:', { relogio: relogio.fn, aleatorio: () => 1 });
  transporte = new HttpTransporte(gw.url, gw.apiKey, 2_000, null);
  winthor = new WinthorFalso();
  cfg = config();
  // Cadastros já aceitos pelo LogiTrack (como depois da carga da E3).
  const cad: [string, string, string][] = [
    ['parceiros', 'parceiro', 'WTH-CLI-11'], ['parceiros', 'parceiro', 'WTH-INTERNO'], ['parceiros', 'parceiro', 'WTH-FORN-5'],
    ['rotas', 'rota', 'WTH-ROTA-1'], ['tipos-saida', 'tipo_saida', 'WTH-TS-VENDA'], ['tipos-saida', 'tipo_saida', 'WTH-TS-REQ'],
    ['tipos-entrada', 'tipo_entrada', 'WTH-TE-E'],
    ...[1, 2, 3, 4].map((n): [string, string, string] => ['produtos', 'produto', `WTH-PROD-${n}`]),
  ];
  for (const [seg, ent, cod] of cad) {
    const m = gw.gravados.get(seg) ?? new Map<string, string>();
    m.set(cod, `id-${cod}`);
    gw.gravados.set(seg, m);
    fila.db.prepare(`INSERT INTO registro (entidade, chave, codigo_erp, hash, enviado_em) VALUES (?, ?, ?, 'h', 0)`).run(ent, cod, cod);
  }
});

afterEach(async () => {
  await transporte.fechar();
  fila.fechar();
  await gw.parar();
});

function ctx(c: ConfigConector = cfg) {
  return { fila, oracle: winthor, log: loggerSilencioso, cfg: c };
}

function despachante(c: ConfigConector = cfg) {
  const d = new Despachante({ fila, transporte, log: loggerSilencioso, relogio: relogio.fn });
  d.definirPosProcessador('documento_saida', criarMarcadorPedido({ fila, transporte, oracle: () => winthor, log: loggerSilencioso, cfg: c }));
  return d;
}

async function ciclo(c: ConfigConector = cfg) {
  await lerPedidos(ctx(c));
  await despachante(c).processarAteOcioso();
}

const doc = (codigo: string) => gw.documento('documentos-saida', codigo);
const pendencias = (codigo?: string) => fila.listarPendencias({ codigo }).map((p) => `${p.chave}:${p.codigo}`);

// ------------------------------------------------------------------ mapeamento

test('mapeamento: pedido soma produto repetido, leva carga/placa na observação; requisição vai para a filial', () => {
  const ped = mapearPedido(
    { ORIGEM: 'PED', NUMERO: 9, CODIGO_ERP: 'WTH-PED-9', NUMERO_PEDIDO: 9, PARCEIRO_CODIGO_ERP: 'WTH-CLI-1', TIPO_SAIDA_CODIGO_ERP: 'WTH-TS-VENDA',
      DATA_EMISSAO: new Date('2027-02-10T13:00:00Z'), VALOR_PEDIDO: 30, ROTA_CODIGO_ERP: 'WTH-ROTA-2', NUMCAR: 77, PLACA: 'ABC1D23', VEICULO: 'TRUCK', VENDEDOR: 'ANA', PRIORIDADE_WINTHOR: 1 },
    [
      { PRODUTO_CODIGO_ERP: 'WTH-PROD-1', QUANTIDADE: 2, VALOR_TOTAL: 10 },
      { PRODUTO_CODIGO_ERP: 'WTH-PROD-2', QUANTIDADE: 1.5, VALOR_TOTAL: 6 },
      { PRODUTO_CODIGO_ERP: 'WTH-PROD-1', QUANTIDADE: 3, VALOR_TOTAL: 15 },
    ],
  );
  assert.equal(ped.pendencia, null);
  assert.deepEqual(ped.payload.itens, [
    { produto_codigo_erp: 'WTH-PROD-1', quantidade: 5, valor_unit: 5, valor_total: 25 },
    { produto_codigo_erp: 'WTH-PROD-2', quantidade: 1.5, valor_unit: 4, valor_total: 6 },
  ]);
  assert.equal(ped.payload.observacao, 'CARGA 77 · PLACA ABC1D23 · PRIORIDADE 1');
  assert.equal(ped.payload.transportador, 'TRUCK / ABC1D23');
  assert.equal(ped.payload.data_emissao, '2027-02-10T13:00:00.000Z');
  assert.equal(ped.linhas, 2);

  const sem = mapearPedido({ ORIGEM: 'PED', NUMERO: 10, CODIGO_ERP: 'WTH-PED-10', PARCEIRO_CODIGO_ERP: 'WTH-CLI-1', TIPO_SAIDA_CODIGO_ERP: 'WTH-TS-VENDA', DATA_EMISSAO: new Date() }, []);
  assert.equal(sem.pendencia?.codigo, 'DOCUMENTO_SEM_ITENS');
  const zero = mapearPedido({ ORIGEM: 'REQ', NUMERO: 3, CODIGO_ERP: 'WTH-REQ-3', PARCEIRO_CODIGO_ERP: 'WTH-INTERNO', TIPO_SAIDA_CODIGO_ERP: 'WTH-TS-REQ', DATA_EMISSAO: new Date() },
    [{ PRODUTO_CODIGO_ERP: 'WTH-PROD-1', QUANTIDADE: 0 }]);
  assert.equal(zero.pendencia?.codigo, 'ITEM_QUANTIDADE_INVALIDA');
  assert.equal(zero.origem, 'REQ');
});

test('mapeamento: NF leva a série no número (o WMS não aceita número repetido por fornecedor); operações misturadas ficam retidas', () => {
  const cab = { CODIGO_ERP: 'WTH-NFE-50', NUMTRANSENT: 50, NUMERO_NOTA: 1234, SERIE: '2', CHAVE_NFE: '12345', PARCEIRO_CODIGO_ERP: 'WTH-FORN-5',
    TIPO_ENTRADA_CODIGO_ERP: 'WTH-TE-E', DATA_EMISSAO: new Date('2027-02-09T00:00:00Z'), DATA_ENTRADA: new Date('2027-02-10T00:00:00Z'), VALOR_TOTAL_PRODUTOS: 10, VALOR_TOTAL_NOTA: 11, QTD_CODOPER: 1 };
  const nf = mapearNfEntrada(cab, [{ PRODUTO_CODIGO_ERP: 'WTH-PROD-1', QUANTIDADE: 4, VALOR_TOTAL: 10 }]);
  assert.equal(nf.pendencia, null);
  assert.equal(nf.payload.numero_nota, '1234-2');
  assert.equal(nf.payload.chave_nfe, undefined, 'chave NF-e só com 44 dígitos');
  assert.deepEqual(nf.payload.itens, [{ produto_codigo_erp: 'WTH-PROD-1', quantidade: 4, valor_unidade: 2.5, valor_total: 10 }]);
  assert.equal(mapearNfEntrada({ ...cab, QTD_CODOPER: 2 }, [{ PRODUTO_CODIGO_ERP: 'WTH-PROD-1', QUANTIDADE: 4 }]).pendencia?.codigo, 'NF_OPERACOES_MISTURADAS');
});

// ------------------------------------------------------------------ caminho feliz

test('pedido: vai ao WMS, é conferido lendo de volta e só então é marcado no Winthor; requisição não é marcada', async () => {
  winthor.pedido({ numero: 100, itens: [{ codprod: 1, qt: 2 }, { codprod: 2, qt: 3 }, { codprod: 1, qt: 1 }] });
  winthor.pedido({ origem: 'REQ', numero: 7, itens: [{ codprod: 3, qt: 1 }] });
  await ciclo();

  assert.equal(doc('WTH-PED-100')?.status, 0);
  assert.deepEqual(doc('WTH-PED-100')?.itens, [{ codigo_erp_produto: 'WTH-PROD-1', quantidade: 3 }, { codigo_erp_produto: 'WTH-PROD-2', quantidade: 2 + 1 }]);
  const gets = gw.chamadas.filter((c) => c.metodo === 'GET' && c.caminho.includes('/movements/documentos-saida/'));
  assert.deepEqual(gets.map((g) => g.caminho), ['/movements/documentos-saida/WTH-PED-100'], 'confere no WMS antes de marcar (só o pedido)');
  assert.equal(winthor.pedidos.get('PED:100')!.localizacao, 'WMS');
  assert.deepEqual(winthor.marcacoes, [{ numped: 100, resultado: 'marcado' }]);
  assert.equal(winthor.pedidos.get('REQ:7')!.localizacao, null);
  assert.deepEqual(pendencias(), []);

  // Próximo ciclo: o pedido marcado saiu da view; a requisição (sem marcação) não é reenviada.
  const posts = gw.posts().length;
  await ciclo();
  assert.equal(gw.posts().length, posts);
});

// ------------------------------------------------------------------ nunca marca sem certeza

test('NÃO marca: o WMS tem quantidade diferente do que foi enviado', async () => {
  winthor.pedido({ numero: 101, itens: [{ codprod: 1, qt: 2 }] });
  const d = despachante();
  await lerPedidos(ctx());
  // Envia, mas o WMS mostra quantidade diferente na conferência.
  gw.antesDoGet.push(() => ({ itens: [{ codigo_erp_produto: 'WTH-PROD-1', quantidade: 1 }] }));
  await d.processarAteOcioso();
  assert.equal(winthor.pedidos.get('PED:101')!.localizacao, null);
  assert.deepEqual(winthor.marcacoes, [], 'nem chegou a travar o pedido no Winthor');
  assert.deepEqual(pendencias(), ['WTH-PED-101:PEDIDO_NAO_MARCADO']);
  assert.match(fila.listarPosBloqueados()[0]!.pos_erro!, /itens no WMS diferentes do enviado.*WTH-PROD-1/);
});

test('NÃO marca: o pedido foi alterado no Winthor entre o envio e a marcação', async () => {
  const p = winthor.pedido({ numero: 102, itens: [{ codprod: 1, qt: 2 }] });
  await lerPedidos(ctx());
  p.itens.push({ codprod: 4, qt: 1 }); // vendedor incluiu um item depois do envio
  await despachante().processarAteOcioso();
  assert.equal(p.localizacao, null);
  assert.deepEqual(winthor.marcacoes, [{ numped: 102, resultado: 'recusado' }]);
  assert.match(fila.listarPosBloqueados()[0]!.pos_erro!, /itens do Winthor diferentes do WMS.*WTH-PROD-4/);
  assert.deepEqual(pendencias('PEDIDO_NAO_MARCADO'), ['WTH-PED-102:PEDIDO_NAO_MARCADO']);
});

test('NÃO marca: pedido cancelado no WMS, alteração em vez do original, número diferente, outro documento ou sem itens', async () => {
  const casos: [number, Record<string, unknown>, RegExp][] = [
    [103, { status: 9 }, /cancelado no WMS/],
    [104, { id_alteracao: 'A1' }, /alteração/],
    [105, { numero_pedido: 999 }, /número do pedido diferente/],
    [106, { id: 'outro-documento' }, /não é o mesmo que foi aceito/],
    [107, { itens: [] }, /sem itens/],
  ];
  for (const [n] of casos) winthor.pedido({ numero: n, itens: [{ codprod: 1, qt: 1 }] });
  await lerPedidos(ctx());
  for (const [, mudanca] of casos) gw.antesDoGet.push(() => mudanca as never);
  await despachante().processarAteOcioso();
  for (const [n, , motivo] of casos) {
    assert.equal(winthor.pedidos.get(`PED:${n}`)!.localizacao, null);
    const b = fila.listarPosBloqueados().find((m) => m.chave === `WTH-PED-${n}`);
    assert.match(b!.pos_erro!, motivo);
  }
  assert.deepEqual(winthor.marcacoes, []);
});

test('NÃO marca enquanto o WMS não responde à conferência; marca quando volta (sem reenviar o pedido)', async () => {
  winthor.pedido({ numero: 106, itens: [{ codprod: 1, qt: 1 }] });
  await lerPedidos(ctx());
  gw.roteiroGet.push({ status: 503 }, { status: 500 });
  const d = despachante();
  await d.processarAteOcioso();
  assert.equal(winthor.pedidos.get('PED:106')!.localizacao, null);
  assert.equal(fila.obter(1)!.pos_pendente, 1, 'continua pendente (não bloqueado): é falha temporária');
  relogio.agora += 60_000;
  await d.processarAteOcioso();
  assert.equal(winthor.pedidos.get('PED:106')!.localizacao, null, 'segunda falha: ainda não marca');
  relogio.agora += 120_000;
  await d.processarAteOcioso();
  assert.equal(winthor.pedidos.get('PED:106')!.localizacao, 'WMS');
  assert.equal(gw.posts().filter((c) => c.caminho.includes('documentos-saida')).length, 1, 'o pedido foi enviado uma vez só');
});

test('NÃO marca com o pedido em uso no Winthor (trava); marca na tentativa seguinte', async () => {
  winthor.pedido({ numero: 107, itens: [{ codprod: 1, qt: 1 }] });
  winthor.ocupado = true;
  await ciclo();
  assert.equal(winthor.pedidos.get('PED:107')!.localizacao, null);
  assert.equal(fila.obter(1)!.pos_pendente, 1);
  winthor.ocupado = false;
  relogio.agora += 60_000;
  await despachante().processarAteOcioso();
  assert.equal(winthor.pedidos.get('PED:107')!.localizacao, 'WMS');
});

test('NÃO marca pedido cancelado no Winthor antes da marcação; o cancelamento segue para o WMS', async () => {
  const p = winthor.pedido({ numero: 108, itens: [{ codprod: 1, qt: 1 }] });
  await lerPedidos(ctx());
  p.dtcancel = new Date();
  p.posicao = 'C';
  await despachante().processarAteOcioso();
  assert.equal(p.localizacao, null);
  assert.deepEqual(fila.listarPosBloqueados(), [], 'não é divergência: o cancelamento resolve');
  await acompanharPedidos(ctx());
  await despachante().processarAteOcioso();
  assert.equal(doc('WTH-PED-108')?.status, 9, 'cancelado no WMS');
});

test('NÃO marca em simulação, nem com a marcação desligada; ao religar, o pedido aceito e sem marca é marcado', async () => {
  winthor.pedido({ numero: 109, itens: [{ codprod: 1, qt: 1 }] });
  const desligada = config({}, { marcarPedidos: false });
  await ciclo(desligada);
  assert.equal(winthor.pedidos.get('PED:109')!.localizacao, null);
  assert.equal(doc('WTH-PED-109')?.status, 0, 'o WMS recebeu');

  const sim = config({ modo: 'simulacao' });
  await ciclo(sim);
  assert.equal(winthor.pedidos.get('PED:109')!.localizacao, null, 'simulação nunca grava no Winthor');

  await ciclo(cfg); // marcação religada: o leitor reagenda e o marcador confere tudo de novo
  assert.equal(winthor.pedidos.get('PED:109')!.localizacao, 'WMS');
  assert.equal(gw.posts().filter((c) => c.caminho.includes('documentos-saida')).length, 1, 'não reenviou o pedido');
});

test('NÃO marca: aceite parcial (created_with_warnings) não chega a pedir marcação e vira pendência', async () => {
  winthor.pedido({ numero: 110, itens: [{ codprod: 1, qt: 1 }, { codprod: 2, qt: 1 }] });
  await lerPedidos(ctx());
  gw.roteiro.push({ status: 207, corpo: { success: true, data: { total: 1, created: 1, errors: 0, results: [
    { codigo_erp: 'WTH-PED-110', status: 'created_with_warnings', id: 'p', details: [{ produto_codigo_erp: 'WTH-PROD-2', codigo: 'PRODUTO_INATIVO' }] }] } } });
  await despachante().processarAteOcioso();
  assert.equal(winthor.pedidos.get('PED:110')!.localizacao, null);
  assert.equal(fila.obter(1)!.pos_pendente, 0, 'nenhuma marcação agendada');
  assert.deepEqual(pendencias(), ['WTH-PED-110:DOCUMENTO_ACEITO_PARCIAL']);
  assert.equal(gw.chamadas.filter((c) => c.metodo === 'GET' && c.caminho.includes('WTH-PED-110')).length, 0);
});

test('"already_exists" de pedido CANCELADO no WMS não é aceite: quarentena, sem marcação', async () => {
  winthor.pedido({ numero: 111, itens: [{ codprod: 1, qt: 1 }] });
  await lerPedidos(ctx());
  gw.roteiro.push({ status: 207, corpo: { success: true, data: { total: 1, created: 0, errors: 0, results: [
    { codigo_erp: 'WTH-PED-111', status: 'already_exists', id: 'velho', status_documento: 9 }] } } });
  await despachante().processarAteOcioso();
  const m = fila.obter(1)!;
  assert.equal(m.estado, 'QUARENTENA');
  assert.equal(m.erro_codigo, 'DOCUMENTO_CANCELADO_NO_WMS');
  assert.equal(winthor.pedidos.get('PED:111')!.localizacao, null);
});

test('pedido recusado pelo WMS (produto inativo, gravação atômica): quarentena com o produto; nada marcado', async () => {
  gw.produtosInativos.add('WTH-PROD-2');
  winthor.pedido({ numero: 112, itens: [{ codprod: 1, qt: 1 }, { codprod: 2, qt: 1 }] });
  await ciclo();
  const m = fila.obter(1)!;
  assert.equal(m.estado, 'QUARENTENA');
  assert.equal(m.erro_codigo, 'PRODUTO_INATIVO');
  assert.match(m.erro_mensagem!, /WTH-PROD-2: PRODUTO_INATIVO/);
  assert.equal(winthor.pedidos.get('PED:112')!.localizacao, null);
});

// ------------------------------------------------------------------ depois do aceite

test('alteração no Winthor depois do aceite: não reenvia como novo; pendência com as diferenças; some se voltar ao original', async () => {
  const r = winthor.pedido({ origem: 'REQ', numero: 8, itens: [{ codprod: 1, qt: 2 }] });
  await ciclo();
  await acompanharPedidos(ctx());
  assert.deepEqual(pendencias(), []);
  const posts = gw.posts().length;

  r.itens[0]!.qt = 5;
  await lerPedidos(ctx());
  await acompanharPedidos(ctx());
  await despachante().processarAteOcioso();
  assert.equal(gw.posts().length, posts, 'não reenviou (o WMS responderia already_exists sem aplicar)');
  const p = fila.listarPendencias()[0]!;
  assert.equal(p.codigo, 'DOCUMENTO_ALTERADO_APOS_ENVIO');
  assert.match(p.mensagem, /WTH-PROD-1: WMS 2, Winthor 5/);

  r.itens[0]!.qt = 2;
  await lerPedidos(ctx());
  await acompanharPedidos(ctx());
  assert.deepEqual(pendencias(), []);
});

test('cancelado no Winthor depois do aceite: cancela no WMS uma vez só; excluído: confirma em dois ciclos', async () => {
  const p1 = winthor.pedido({ numero: 120, itens: [{ codprod: 1, qt: 1 }] });
  winthor.pedido({ numero: 121, itens: [{ codprod: 1, qt: 1 }] });
  await ciclo();
  assert.equal(p1.localizacao, 'WMS');

  p1.dtcancel = new Date();
  p1.posicao = 'C';
  for (let i = 0; i < 3; i++) {
    await acompanharPedidos(ctx());
    await despachante().processarAteOcioso();
  }
  assert.equal(doc('WTH-PED-120')?.status, 9);
  assert.equal(gw.posts().filter((c) => c.caminho.endsWith('/WTH-PED-120/cancel')).length, 1);

  winthor.pedidos.delete('PED:121'); // excluído do Winthor
  await acompanharPedidos(ctx());
  await despachante().processarAteOcioso();
  assert.equal(doc('WTH-PED-121')?.status, 0, 'um ciclo ausente ainda não cancela');
  await acompanharPedidos(ctx());
  await despachante().processarAteOcioso();
  assert.equal(doc('WTH-PED-121')?.status, 9);
});

test('cancelado no Winthor antes de sair da fila: só descarta, nada vai ao WMS', async () => {
  const p = winthor.pedido({ numero: 130, codcli: 99, itens: [{ codprod: 1, qt: 1 }] }); // cliente 99 ainda não existe: pedido espera
  await lerPedidos(ctx());
  await despachante().processarAteOcioso();
  assert.equal(fila.obter(1)!.estado, 'AGUARDANDO_DEP');
  p.dtcancel = new Date();
  p.posicao = 'C';
  await acompanharPedidos(ctx());
  await despachante().processarAteOcioso();
  assert.equal(fila.obter(1)!.estado, 'DESCARTADO');
  assert.equal(gw.posts().filter((c) => c.caminho.includes('documentos-saida')).length, 0);
});

test('pedido citando cliente que o conector não conhece antecipa a leitura de cadastros', async () => {
  winthor.pedido({ numero: 131, codcli: 77, itens: [{ codprod: 1, qt: 1 }] });
  let antecipou = 0;
  await lerPedidos({ ...ctx(), anteciparCadastros: () => { antecipou++; } });
  assert.equal(antecipou, 1);
});

test('data de corte e movimentos desligados: nada é lido', async () => {
  winthor.pedido({ numero: 140, itens: [{ codprod: 1, qt: 1 }] });
  const r = await lerPedidos(ctx(config({}, { ativo: false })));
  assert.equal(r.lidos, 0);
  assert.deepEqual(winthor.consultas, []);
  assert.throws(() => config({}, { ativo: true, dataCorte: null }), /dataCorte/);
  assert.throws(() => config({}, { dataCorte: '01/02/2027' }), /AAAA-MM-DD/);
});

// ------------------------------------------------------------------ NF de entrada

test('NF de entrada: enviada; NF com operações misturadas retida; cancelada no Winthor cancela no WMS', async () => {
  winthor.nfs.set(500, { numtransent: 500, numnota: 1234, codfornec: 5, codoper: 'E', itens: [{ codprod: 1, qt: 10 }] });
  winthor.nfs.set(501, { numtransent: 501, numnota: 1235, codfornec: 5, codoper: 'E', qtdCodoper: 2, itens: [{ codprod: 1, qt: 1 }] });
  await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  assert.equal(gw.documento('documentos-entrada', 'WTH-NFE-500')?.status, 0);
  assert.equal(gw.documento('documentos-entrada', 'WTH-NFE-500')?.numero_nota, '1234-1');
  assert.equal(gw.documento('documentos-entrada', 'WTH-NFE-501'), undefined);
  assert.deepEqual(pendencias(), ['WTH-NFE-501:NF_OPERACOES_MISTURADAS']);

  winthor.nfs.get(500)!.cancelada = true;
  await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  assert.equal(gw.documento('documentos-entrada', 'WTH-NFE-500')?.status, 9);
});

// ------------------------------------------------------------------ SQL real da marcação

/** Conexão Oracle falsa que registra cada comando, para conferir a sequência da FonteOracle. */
function fonteComConexaoFalsa(resp: { cab?: Record<string, unknown> | null; itens?: Record<string, unknown>[]; itensDepois?: Record<string, unknown>[]; update?: number; erroLock?: string }) {
  const log: string[] = [];
  let leiturasItens = 0;
  const conn = {
    callTimeout: 0,
    async execute(sql: string) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (/FOR UPDATE WAIT 5/.test(s) && /FROM WINTHOR\.PCPEDC/.test(s) && !/1 = 0/.test(s)) {
        log.push('LOCK');
        if (resp.erroLock) throw new Error(resp.erroLock);
        return { rows: resp.cab === null ? [] : [resp.cab ?? { POSICAO: 'L', LOCALIZACAOPEDIDO: null, DTCANCEL: null }] };
      }
      if (/WMS_CLT_PEDIDOS_ITEM/.test(s)) {
        log.push('ITENS');
        const padrao = resp.itens ?? [{ PRODUTO_CODIGO_ERP: 'WTH-PROD-1', QUANTIDADE: 1 }];
        return { rows: leiturasItens++ > 0 && resp.itensDepois ? resp.itensDepois : padrao };
      }
      if (/^UPDATE WINTHOR\.PCPEDC SET LOCALIZACAOPEDIDO = 'WMS'/.test(s)) {
        log.push('UPDATE');
        assert.match(s, /LOCALIZACAOPEDIDO IS NULL/);
        assert.match(s, /POSICAO IN \('L', 'M'\)/);
        assert.match(s, /DTCANCEL IS NULL/);
        return { rowsAffected: resp.update ?? 1 };
      }
      throw new Error(`SQL inesperado: ${s}`);
    },
    async commit() { log.push('COMMIT'); },
    async rollback() { log.push('ROLLBACK'); },
    async close() { log.push('CLOSE'); },
  };
  const pool = { getConnection: async () => conn, close: async () => undefined };
  const Ctor = FonteOracle as unknown as new (...a: unknown[]) => FonteOracle;
  return { fonte: new Ctor(pool, 'WINTHOR', '1', 60_000, loggerSilencioso), log };
}

test('FonteOracle: trava o pedido, confere e só então grava e confirma; recusa = rollback sem UPDATE', async () => {
  const ok = fonteComConexaoFalsa({});
  assert.deepEqual(await ok.fonte.marcarPedidoConferido(1, () => null), { resultado: 'marcado' });
  assert.deepEqual(ok.log, ['LOCK', 'ITENS', 'UPDATE', 'ITENS', 'COMMIT', 'ROLLBACK', 'CLOSE'], 'relê os itens depois do UPDATE e antes do COMMIT');

  const mudou = fonteComConexaoFalsa({ itensDepois: [{ PRODUTO_CODIGO_ERP: 'WTH-PROD-1', QUANTIDADE: 2 }] });
  assert.equal((await mudou.fonte.marcarPedidoConferido(1, () => null)).resultado, 'recusado');
  assert.ok(!mudou.log.includes('COMMIT'), 'item mudou durante a marcação: desfaz');

  const recusa = fonteComConexaoFalsa({});
  assert.deepEqual(await recusa.fonte.marcarPedidoConferido(1, () => 'diferente'), { resultado: 'recusado', motivo: 'diferente' });
  assert.deepEqual(recusa.log, ['LOCK', 'ITENS', 'ROLLBACK', 'CLOSE'], 'sem UPDATE e sem COMMIT');

  const duas = fonteComConexaoFalsa({ update: 0 });
  assert.equal((await duas.fonte.marcarPedidoConferido(1, () => null)).resultado, 'recusado');
  assert.ok(!duas.log.includes('COMMIT'), 'UPDATE que não afeta exatamente 1 linha não é confirmado');

  const ocupado = fonteComConexaoFalsa({ erroLock: 'ORA-30006: resource busy; acquire with WAIT timeout expired' });
  assert.equal((await ocupado.fonte.marcarPedidoConferido(1, () => null)).resultado, 'ocupado');
  assert.ok(!ocupado.log.includes('UPDATE'));

  const marcado = fonteComConexaoFalsa({ cab: { POSICAO: 'L', LOCALIZACAOPEDIDO: 'WMS', DTCANCEL: null } });
  assert.deepEqual(await marcado.fonte.marcarPedidoConferido(1, () => { throw new Error('não deveria conferir'); }), { resultado: 'ja_marcado' });
  assert.ok(!marcado.log.includes('UPDATE'));

  const inexistente = fonteComConexaoFalsa({ cab: null });
  assert.equal((await inexistente.fonte.marcarPedidoConferido(1, () => null)).resultado, 'recusado');

  let visto: EstadoPedidoWinthor | null = null;
  const leitura = fonteComConexaoFalsa({ itens: [{ PRODUTO_CODIGO_ERP: 'WTH-PROD-9', QUANTIDADE: 2.5 }] });
  await leitura.fonte.marcarPedidoConferido(77, (e) => { visto = e; return 'parar'; });
  assert.deepEqual(visto, { numped: 77, posicao: 'L', localizacaoPedido: null, dtcancel: null, itens: [{ produtoCodigoErp: 'WTH-PROD-9', quantidade: 2.5 }] });
});
