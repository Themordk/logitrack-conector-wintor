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
import type { EstadoPedidoWinthor } from '../winthor/oracle/fonte.js';
import { FonteOracle } from '../winthor/oracle/fonte.js';
import { acompanharPedidos, lerNfEntrada, lerPedidos } from '../winthor/leitores/movimentos.js';
import { criarPosDocumento } from '../winthor/leitores/marcacao.js';
import { mapearNfEntrada, mapearPedido } from '../winthor/leitores/mapa-movimentos.js';
import { GatewayFalso } from './gateway-falso.js';
import { WinthorFalso } from './winthor-falso.js';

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
    movimentos: { ativo: true, dataCorte: '2027-02-01', estabilidadeNfSeg: 0, ...mov },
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
  const pos = criarPosDocumento({ fila, transporte, oracle: () => winthor, log: loggerSilencioso, cfg: c });
  d.definirPosProcessador('documento_saida', pos);
  d.definirPosProcessador('documento_entrada', pos);
  return d;
}

async function ciclo(c: ConfigConector = cfg) {
  await lerPedidos(ctx(c));
  await despachante(c).processarAteOcioso();
}

const doc = (codigo: string) => gw.documento('documentos-saida', codigo);
const pendencias = (codigo?: string) => fila.listarPendencias({ codigo }).map((p) => `${p.chave}:${p.codigo}`);

// ------------------------------------------------------------------ mapeamento

test('mapeamento: pedido sem número de linha soma produto repetido, leva carga/placa na observação; requisição vai para a filial', () => {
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
  assert.deepEqual(doc('WTH-PED-100')?.itens, [
    { codigo_erp_produto: 'WTH-PROD-1', codigo_erp: '1-1', quantidade: 2 }, { codigo_erp_produto: 'WTH-PROD-2', codigo_erp: '2-2', quantidade: 3 },
    { codigo_erp_produto: 'WTH-PROD-1', codigo_erp: '1-3', quantidade: 1 },
  ]);
  const gets = gw.chamadas.filter((c) => c.metodo === 'GET' && c.caminho.includes('/movements/documentos-saida/'));
  assert.deepEqual(gets.map((g) => g.caminho), ['/movements/documentos-saida/WTH-PED-100', '/movements/documentos-saida/WTH-REQ-7'], 'todo documento é lido de volta no WMS');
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

test('alteração com a troca automática desligada: não reenvia; pendência com as diferenças; some se voltar ao original', async () => {
  const c = config({}, { reenviarAlterados: false });
  const r = winthor.pedido({ origem: 'REQ', numero: 8, itens: [{ codprod: 1, qt: 2 }] });
  await ciclo(c);
  await acompanharPedidos(ctx(c));
  assert.deepEqual(pendencias(), []);
  const posts = gw.posts().length;

  r.itens[0]!.qt = 5;
  await lerPedidos(ctx(c));
  await acompanharPedidos(ctx(c));
  await despachante(c).processarAteOcioso();
  assert.equal(gw.posts().length, posts, 'não reenviou (o WMS responderia already_exists sem aplicar)');
  const p = fila.listarPendencias()[0]!;
  assert.equal(p.codigo, 'DOCUMENTO_ALTERADO_APOS_ENVIO');
  assert.match(p.mensagem, /WTH-PROD-1: WMS 2, Winthor 5/);

  r.itens[0]!.qt = 2;
  await lerPedidos(ctx(c));
  await acompanharPedidos(ctx(c));
  assert.deepEqual(pendencias(), []);
});

// ------------------------------------------------------------------ pedido alterado: cancela e reenvia

/** Um giro completo do serviço: novos, situação e envio. */
async function giro() {
  await lerPedidos(ctx());
  await acompanharPedidos(ctx());
  await despachante().processarAteOcioso();
}
const cancelamentos = (codigo: string) => gw.posts().filter((x) => x.caminho.endsWith(`${codigo}/cancel`)).length;
const doWms = (codigo: string) => doc(codigo)!.itens.map((i) => [i.codigo_erp, i.quantidade]);

test('pedido já marcado e alterado no Winthor: cancela no WMS, envia a versão nova e continua marcado', async () => {
  const p = winthor.pedido({ numero: 50, itens: [{ codprod: 1, qt: 10 }, { codprod: 2, qt: 3 }] });
  await giro();
  await giro();
  assert.equal(p.localizacao, 'WMS');
  const antigo = doc('WTH-PED-50')!;

  p.itens[0]!.qt = 7;
  p.itens.push({ codprod: 3, qt: 1 });
  await giro();
  assert.equal(antigo.status, 9, 'a versão antiga foi cancelada');
  assert.equal(cancelamentos('WTH-PED-50'), 1);
  await giro();
  assert.notEqual(doc('WTH-PED-50')!.id, antigo.id);
  assert.equal(doc('WTH-PED-50')!.status, 0);
  assert.deepEqual(doWms('WTH-PED-50'), [['1-1', 7], ['2-2', 3], ['3-3', 1]]);
  assert.equal(p.localizacao, 'WMS');
  assert.ok(fila.ultimaMensagem('documento_saida', 'WTH-PED-50')!.conferido_em, 'a versão nova também é lida de volta');
  assert.deepEqual(pendencias(), []);

  // Parado depois disso, e uma segunda alteração funciona igual.
  const posts = gw.posts().length;
  for (let i = 0; i < 3; i++) await giro();
  assert.equal(gw.posts().length, posts);
  p.itens[2]!.qt = 4;
  for (let i = 0; i < 3; i++) await giro();
  assert.deepEqual(doWms('WTH-PED-50'), [['1-1', 7], ['2-2', 3], ['3-3', 4]]);
  assert.equal(cancelamentos('WTH-PED-50'), 2);
});

test('pedido alterado antes da marcação: troca a versão e só marca a nova', async () => {
  const p = winthor.pedido({ numero: 51, itens: [{ codprod: 1, qt: 10 }] });
  await lerPedidos(ctx());
  p.itens[0]!.qt = 6; // muda entre a leitura e a marcação
  await despachante().processarAteOcioso();
  assert.equal(p.localizacao, null);
  assert.deepEqual(pendencias(), ['WTH-PED-51:PEDIDO_NAO_MARCADO']);
  for (let i = 0; i < 3; i++) await giro();
  assert.deepEqual(doWms('WTH-PED-51'), [['1-1', 6]]);
  assert.equal(p.localizacao, 'WMS');
  assert.deepEqual(pendencias(), []);
  assert.equal(fila.resumo().posBloqueados, 0);
});

test('troca de cliente ou rota refaz o pedido; observação e vendedor, não', async () => {
  winthor.ocupado = true; // não marca: o cabeçalho continua sendo lido
  const p = winthor.pedido({ numero: 52, itens: [{ codprod: 1, qt: 1 }] });
  await giro();
  p.numcar = 900; // carga e placa vão na observação
  await giro();
  assert.equal(cancelamentos('WTH-PED-52'), 0);
  p.rota = null;
  await giro();
  assert.equal(cancelamentos('WTH-PED-52'), 1);
  await giro();
  assert.equal(doc('WTH-PED-52')!.status, 0, 'refeito');
  await giro();
  assert.equal(cancelamentos('WTH-PED-52'), 1);
});

test('WMS não deixa cancelar (conferência começou): pendência com as diferenças, nova tentativa em 30 min, e troca quando deixar', async () => {
  const p = winthor.pedido({ numero: 53, itens: [{ codprod: 1, qt: 10 }] });
  await giro();
  await giro();
  const recusa = { status: 422, corpo: { success: false, data: { status: 'cancellation_rejected' }, error: { code: 'CONFERENCIA_INICIADA', message: 'A conferência da onda #7 já começou.' } } };
  gw.roteiroCancelamento.set('WTH-PED-53', [recusa, recusa]);
  p.itens[0]!.qt = 4;
  for (let i = 0; i < 4; i++) await giro();
  assert.equal(cancelamentos('WTH-PED-53'), 1, 'não insiste a cada ciclo');
  assert.equal(doc('WTH-PED-53')!.status, 0);
  const [pend] = fila.listarPendencias();
  assert.match(pend!.mensagem, /conferência da onda #7 já começou.*WTH-PROD-1 linha 1: WMS 10, Winthor 4/);
  assert.equal(fila.listarQuarentena().length, 0, 'uma só linha para a pessoa olhar');

  relogio.agora += 31 * 60_000;
  await giro();
  await giro();
  assert.equal(cancelamentos('WTH-PED-53'), 2);
  relogio.agora += 31 * 60_000;
  for (let i = 0; i < 3; i++) await giro();
  assert.deepEqual(doWms('WTH-PED-53'), [['1-1', 4]]);
  assert.deepEqual(pendencias(), []);
});

test('alteração recusada pelo WMS e desfeita no Winthor: a pendência some e nada é cancelado', async () => {
  const p = winthor.pedido({ numero: 54, itens: [{ codprod: 1, qt: 10 }] });
  await giro();
  await giro();
  gw.roteiroCancelamento.set('WTH-PED-54', [{ status: 422, corpo: { success: false, error: { code: 'CONFERENCIA_INICIADA', message: 'x' } } }]);
  p.itens[0]!.qt = 4;
  await giro();
  await giro();
  assert.equal(pendencias().length, 1);
  p.itens[0]!.qt = 10;
  await giro();
  assert.deepEqual(pendencias(), []);
  relogio.agora += 31 * 60_000;
  await giro();
  assert.equal(doc('WTH-PED-54')!.status, 0);
});

test('cancelamento que o WMS só conclui depois: a versão nova espera, e a antiga nunca é tomada por ela', async () => {
  const p = winthor.pedido({ numero: 55, itens: [{ codprod: 1, qt: 10 }] });
  await giro();
  await giro();
  gw.cancelamentoDemorado = true;
  p.itens[0]!.qt = 4;
  await giro();
  await giro();
  assert.equal(doc('WTH-PED-55')!.status, 8);
  assert.equal(fila.ultimaMensagem('documento_saida', 'WTH-PED-55')!.erro_codigo, 'CANCELAMENTO_EM_ANDAMENTO');
  doc('WTH-PED-55')!.status = 9;
  relogio.agora += 10 * 60_000;
  await giro();
  assert.deepEqual(doWms('WTH-PED-55'), [['1-1', 4]]);
  assert.deepEqual(pendencias(), []);
});

test('conexão do WMS que não permite reenviar cancelado: para e diz o que ligar', async () => {
  const p = winthor.pedido({ numero: 56, itens: [{ codprod: 1, qt: 10 }] });
  await giro();
  await giro();
  gw.permiteReenvioCancelado = false;
  p.itens[0]!.qt = 4;
  await giro();
  await giro();
  const [q] = fila.listarQuarentena();
  assert.equal(q!.erro_codigo, 'DOCUMENTO_CANCELADO_NO_WMS');
  assert.match(q!.erro_mensagem!, /precisa permitir o reenvio/);
});

test('alterado e cancelado no Winthor no meio da troca: fica cancelado; alterado e bloqueado: espera voltar a liberado', async () => {
  const a = winthor.pedido({ numero: 57, itens: [{ codprod: 1, qt: 10 }] });
  const b = winthor.pedido({ numero: 58, itens: [{ codprod: 1, qt: 10 }] });
  await giro();
  await giro();
  a.itens[0]!.qt = 4;
  b.itens[0]!.qt = 4;
  await giro();
  a.dtcancel = new Date();
  b.posicao = 'B';
  for (let i = 0; i < 3; i++) await giro();
  assert.equal(doc('WTH-PED-57')!.status, 9);
  assert.equal(doc('WTH-PED-58')!.status, 9);
  b.posicao = 'L';
  await giro();
  assert.deepEqual(doWms('WTH-PED-58'), [['1-1', 4]]);
  assert.equal(doc('WTH-PED-57')!.status, 9);
});

test('serviço derrubado no meio da troca: continua de onde parou, sem duplicar', async () => {
  const p = winthor.pedido({ numero: 59, itens: [{ codprod: 1, qt: 10 }] });
  await giro();
  await giro();
  p.itens[0]!.qt = 4;
  await acompanharPedidos(ctx());
  fila.reservarLote('documento_saida', 'cancelar', 1); // caiu com o cancelamento saindo
  fila.recuperarAposQueda();
  for (let i = 0; i < 3; i++) await giro();
  assert.deepEqual(doWms('WTH-PED-59'), [['1-1', 4]]);
  assert.equal(cancelamentos('WTH-PED-59'), 1);
});

test('mudança feita pelo próprio conector no Winthor (corte) não cancela o pedido', async () => {
  const p = winthor.pedido({ numero: 60, itens: [{ codprod: 1, qt: 10 }, { codprod: 1, qt: 2 }] });
  await giro();
  await giro();
  await acompanharPedidos(ctx());
  const { payload } = fila.listarAcompanhamentoDe('documento_saida', 'WTH-PED-60')!;
  p.itens[1]!.qt = 1;
  (payload.itens as { quantidade: number }[])[1]!.quantidade = 1;
  fila.adotarConteudo('documento_saida', 'WTH-PED-60', payload);
  for (let i = 0; i < 3; i++) await giro();
  assert.equal(cancelamentos('WTH-PED-60'), 0);
  p.itens[0]!.qt = 9; // agora sim, o cliente
  await giro();
  assert.equal(cancelamentos('WTH-PED-60'), 1);
});

test('mesmo produto em duas linhas: seguem separadas, e linha trocada no WMS é percebida', async () => {
  const p = winthor.pedido({ numero: 61, itens: [{ codprod: 1, qt: 10 }, { codprod: 1, qt: 2, pvenda: 0 }] });
  await giro();
  assert.deepEqual(doWms('WTH-PED-61'), [['1-1', 10], ['1-2', 2]]);
  assert.equal(p.localizacao, 'WMS');
  const q = winthor.pedido({ numero: 62, itens: [{ codprod: 1, qt: 10 }, { codprod: 1, qt: 2 }] });
  gw.antesDoGet.push((d) => ({ itens: d.itens.map((i, k) => ({ ...i, quantidade: k ? 10 : 2 })) }));
  await giro();
  assert.equal(q.localizacao, null);
  assert.match(fila.listarPendencias()[0]!.mensagem, /linha 1-1/);
});

test('pedido enviado pela versão anterior (sem linhas) não é tomado por alterado', async () => {
  const p = winthor.pedido({ numero: 63, itens: [{ codprod: 1, qt: 10 }, { codprod: 1, qt: 2 }] });
  await lerPedidos(ctx());
  // Como a 0.6 gravava: um item por produto, sem código de linha.
  const m = fila.ultimaMensagem('documento_saida', 'WTH-PED-63')!;
  const antigo = JSON.parse(m.payload!);
  antigo.itens = [{ produto_codigo_erp: 'WTH-PROD-1', quantidade: 12, valor_unit: 1, valor_total: 12 }];
  fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'WTH-PED-63', payload: antigo });
  winthor.ocupado = true;
  await despachante().processarAteOcioso();
  await giro();
  await giro();
  assert.equal(cancelamentos('WTH-PED-63'), 0);
  winthor.ocupado = false;
  relogio.agora += 20 * 60_000;
  await giro();
  assert.equal(p.localizacao, 'WMS');
  assert.deepEqual(pendencias(), []);
});

test('linhas do pedido: código repetido ou ausente volta à soma por produto; linha zerada sai', () => {
  const cab = { ORIGEM: 'PED', NUMERO: 9, CODIGO_ERP: 'WTH-PED-9', PARCEIRO_CODIGO_ERP: 'C', TIPO_SAIDA_CODIGO_ERP: 'T', DATA_EMISSAO: new Date() };
  const l = (SEQ: number | null, QUANTIDADE: number, CODPROD = 1) => ({ SEQ, CODPROD, PRODUTO_CODIGO_ERP: `WTH-PROD-${CODPROD}`, QUANTIDADE, VALOR_TOTAL: QUANTIDADE });
  const itens = (linhas: ReturnType<typeof l>[]) => (mapearPedido(cab, linhas).payload.itens as { codigo_item_erp?: string; quantidade: number }[]).map((i) => [i.codigo_item_erp, i.quantidade]);
  assert.deepEqual(itens([l(1, 10), l(2, 2)]), [['1-1', 10], ['1-2', 2]]);
  assert.deepEqual(itens([l(1, 10), l(1, 5, 2)]), [['1-1', 10], ['2-1', 5]], 'mesmo número em produtos diferentes é aceito');
  assert.deepEqual(itens([l(1, 10), l(1, 2)]), [[undefined, 12]]);
  assert.deepEqual(itens([l(null, 10), l(2, 2)]), [[undefined, 12]]);
  assert.deepEqual(itens([l(1, 10), l(2, 0)]), [['1-1', 10]]);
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

test('nota sem mudança: os itens não são relidos; qualquer mudança volta a ler', async () => {
  const n = { numtransent: 500, numnota: 1, codfornec: 5, codoper: 'E', itens: [{ codprod: 1, qt: 10 }] };
  winthor.nfs.set(500, n);
  const itensLidos = async () => {
    winthor.consultas = [];
    const c = await lerNfEntrada(ctx());
    return [winthor.consultas.filter((v) => v === 'WMS_CLT_NFENT_ITEM').length, c.lidos, c.semMudanca];
  };
  assert.deepEqual(await itensLidos(), [1, 1, 0], 'primeira vez: lê tudo');
  await despachante().processarAteOcioso();
  assert.deepEqual(await itensLidos(), [1, 1, 1], 'aceita agora: lê uma vez para guardar o resumo');
  assert.deepEqual(await itensLidos(), [0, 1, 1], 'igual: não lê os itens');

  n.itens[0]!.qt = 11;
  assert.equal((await itensLidos())[0], 1);
  assert.deepEqual(pendencias(), ['WTH-NFE-500:DOCUMENTO_ALTERADO_APOS_ENVIO']);
  assert.equal((await itensLidos())[0], 1, 'enquanto está diferente do WMS, continua conferindo');
  n.itens[0]!.qt = 10;
  assert.equal((await itensLidos())[0], 1);
  assert.deepEqual(pendencias(), []);
  assert.equal((await itensLidos())[0], 0);

  winthor.semAssinatura = true;
  assert.equal((await itensLidos())[0], 1, 'view antiga, sem resumo: lê sempre');
  winthor.semAssinatura = false;
  await itensLidos();
  (n as { cancelada?: boolean }).cancelada = true;
  await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  assert.equal(gw.documento('documentos-entrada', 'WTH-NFE-500')?.status, 9, 'cancelamento é visto pelo cabeçalho');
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

test('FonteOracle: foto recusada pelo Oracle (tabela recém-alterada) é refeita; outro erro, não', async () => {
  const montar = (erros: string[]) => {
    const log: string[] = [];
    const conn = {
      callTimeout: 0,
      async execute(sql: string) {
        log.push(sql);
        if (sql.startsWith('SET ')) return {};
        const e = erros.shift();
        if (e) throw new Error(e);
        return { rows: [{ X: 1 }] };
      },
      async rollback() { log.push('ROLLBACK'); },
      async close() {},
    };
    const Ctor = FonteOracle as unknown as new (...a: unknown[]) => FonteOracle;
    return { fonte: new Ctor({ getConnection: async () => conn }, 'WINTHOR', '1', 60_000, loggerSilencioso), log };
  };
  const a = montar(['ORA-01466: unable to read data - table definition has changed']);
  assert.deepEqual(await a.fonte.naMesmaFoto((l) => l.consultar('SELECT 1')), [{ X: 1 }]);
  assert.deepEqual(a.log, ['SET TRANSACTION READ ONLY', 'SELECT 1', 'ROLLBACK', 'SET TRANSACTION READ ONLY', 'SELECT 1', 'ROLLBACK']);
  const b = montar(['ORA-00942: table or view does not exist']);
  await assert.rejects(b.fonte.naMesmaFoto((l) => l.consultar('SELECT 1')), /ORA-00942/);
});
