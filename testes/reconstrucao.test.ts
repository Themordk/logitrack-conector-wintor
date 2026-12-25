/** Computador trocado: a fila nova recupera do WMS o que já foi enviado e volta a acompanhar. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Fila } from '../motor/fila/fila.js';
import { Despachante } from '../motor/envio/despachante.js';
import { HttpTransporte } from '../motor/envio/transporte.js';
import { loggerSilencioso } from '../motor/log.js';
import { validarConfig } from '../motor/config.js';
import { criarPosDocumento } from '../winthor/leitores/marcacao.js';
import { acompanharPedidos, lerNfEntrada, lerPedidos } from '../winthor/leitores/movimentos.js';
import { garantirReconstrucao, pedirReconstrucao } from '../winthor/leitores/reconstrucao.js';
import { GatewayFalso } from './gateway-falso.js';
import { WinthorFalso, type NfW } from './winthor-falso.js';

let gw: GatewayFalso;
let fila: Fila;
let transporte: HttpTransporte;
let winthor: WinthorFalso;
const cfg = validarConfig({
  api: { urlBase: 'http://127.0.0.1:1' }, oracle: { connectString: 'x:1521/X', usuario: 'U', schema: 'WINTHOR', filial: '1' },
  movimentos: { ativo: true, dataCorte: '2026-01-01', estabilidadeNfSeg: 0 },
}, '/tmp/conector');

const CADASTROS: [string, string, string][] = [['parceiros', 'parceiro', 'WTH-CLI-11'], ['parceiros', 'parceiro', 'WTH-FORN-7'], ['rotas', 'rota', 'WTH-ROTA-1'], ['tipos-saida', 'tipo_saida', 'WTH-TS-VENDA'],
  ['tipos-entrada', 'tipo_entrada', 'WTH-TE-E'], ['produtos', 'produto', 'WTH-PROD-1'], ['produtos', 'produto', 'WTH-PROD-2']];
function filaNova(): Fila {
  const f = new Fila(':memory:', { aleatorio: () => 1 });
  for (const [, ent, cod] of CADASTROS) f.db.prepare(`INSERT INTO registro (entidade, chave, codigo_erp, hash, id_logitrack, enviado_em) VALUES (?, ?, ?, 'h', ?, 0)`).run(ent, cod, cod, `id-${cod}`);
  return f;
}
beforeEach(async () => {
  gw = new GatewayFalso();
  await gw.iniciar();
  for (const [seg, , cod] of CADASTROS) gw.gravados.set(seg, (gw.gravados.get(seg) ?? new Map<string, string>()).set(cod, `id-${cod}`));
  fila = filaNova();
  transporte = new HttpTransporte(gw.url, gw.apiKey, 2_000, null);
  winthor = new WinthorFalso();
});
afterEach(async () => { await transporte.fechar(); fila.fechar(); await gw.parar(); });

const ctx = () => ({ fila, oracle: winthor, log: loggerSilencioso, cfg, transporte });
async function enviar() {
  const d = new Despachante({ fila, transporte, log: loggerSilencioso });
  const pos = criarPosDocumento({ fila, transporte, oracle: () => winthor, log: loggerSilencioso, cfg });
  d.definirPosProcessador('documento_saida', pos);
  d.definirPosProcessador('documento_entrada', pos);
  await d.processarAteOcioso();
}
const pedido = (numero: number, qt = 10) => winthor.pedido({ numero, data: new Date(), itens: [{ codprod: 1, qt }, { codprod: 2, qt: 3 }] });
const doc = (n: number) => gw.documento('documentos-saida', `WTH-PED-${n}`)!;
/** Tudo enviado e marcado; depois o computador se perde. */
async function perderComputador() {
  await lerPedidos(ctx());
  await lerNfEntrada(ctx());
  await enviar();
  fila.fechar();
  fila = filaNova();
  gw.chamadas = [];
}
async function ciclo() {
  await garantirReconstrucao(ctx());
  await lerPedidos(ctx());
  await acompanharPedidos(ctx());
  await lerNfEntrada(ctx());
  await enviar();
}

test('fila nova: nada é enviado de novo, e cancelamento, alteração e faturamento voltam a ser percebidos', async () => {
  const [igual, cancelado, mudou, faturado] = [pedido(1), pedido(2), pedido(3), pedido(4)];
  await perderComputador();
  assert.ok([igual, cancelado, mudou].every((p) => p.localizacao), 'os pedidos estavam marcados');
  cancelado.posicao = 'C'; cancelado.dtcancel = new Date();
  mudou.itens[0]!.qt = 25;
  faturado.posicao = 'F';
  await ciclo();
  await ciclo();
  assert.equal(doc(1).status, 0);
  assert.equal(gw.posts().some((c) => JSON.stringify(c.corpo ?? '').includes('WTH-PED-1"')), false, 'o igual não foi reenviado');
  assert.equal(doc(2).status, 9, 'cancelado no Winthor é cancelado no WMS');
  assert.equal(doc(3).itens.find((i) => i.codigo_erp_produto === 'WTH-PROD-1')!.quantidade, 25, 'o alterado foi trocado');
  assert.equal(fila.listarAcompanhamentoDe('documento_saida', 'WTH-PED-4')!.encerrado_em !== null, true, 'faturado: nada a acompanhar');
  // O selo evita ler cada documento: só o que mudou é lido na reconstrução.
  assert.equal(gw.chamadas.filter((c) => c.metodo === 'GET' && c.caminho.endsWith('/WTH-PED-1')).length, 0);
  assert.deepEqual(fila.listarPendencias({}), []);
});

test('pedido aceito e ainda não marcado segue o caminho normal: confere e marca, sem duplicar', async () => {
  const p = pedido(7);
  await perderComputador();
  p.localizacao = null;
  await ciclo();
  assert.ok(p.localizacao, 'marcado depois de conferir');
  assert.equal(gw.documentos.get('documentos-saida')!.size, 1);
  assert.deepEqual(fila.listarPendencias({}), []);
});

test('documento gravado sem selo é comparado item por item', async () => {
  pedido(5);
  await perderComputador();
  delete doc(5).selo;
  await ciclo();
  assert.equal(doc(5).status, 0);
  assert.equal(gw.posts().length, 0);
  assert.equal(fila.listarAcompanhamentoDe('documento_saida', 'WTH-PED-5')!.encerrado_em, null);
});

test('documento que não existe neste Winthor não é tocado', async () => {
  pedido(6);
  await perderComputador();
  winthor.pedidos.clear();
  for (let i = 0; i < 4; i++) await ciclo();
  assert.equal(doc(6).status, 0);
});

test('WMS fora do ar: não lê nada antes de saber o que já foi enviado', async () => {
  pedido(8);
  await perderComputador();
  gw.apiKey = 'outra';
  await assert.rejects(garantirReconstrucao(ctx()), /Fila nova neste computador/);
  gw.apiKey = 'chave-valida';
  await ciclo();
  assert.equal(doc(8).status, 0);
});

test('fila que já trabalhava não é reconstruída; a que voltou da cópia, sim', async () => {
  pedido(9);
  await lerPedidos(ctx());
  await enviar();
  gw.chamadas = [];
  await garantirReconstrucao(ctx());
  assert.equal(gw.chamadas.length, 0);
  pedirReconstrucao(fila);
  await garantirReconstrucao(ctx());
  assert.equal(gw.chamadas.filter((c) => c.metodo === 'GET').length, 2);
  assert.equal(fila.db.prepare("SELECT COUNT(*) n FROM registro WHERE chave = 'WTH-PED-9'").get()!.n, 1);
});

test('nota de entrada: igual não vai de novo, e a cancelada no Winthor é cancelada no WMS', async () => {
  const nf = (n: number) => { const x: NfW = { numtransent: n, numnota: n, codoper: 'E', codfornec: 7, itens: [{ codprod: 1, qt: 5 }] }; winthor.nfs.set(n, x); return x; };
  nf(11);
  const b = nf(12);
  await perderComputador();
  b.cancelada = true;
  await ciclo();
  assert.equal(gw.documento('documentos-entrada', 'WTH-NFE-11')!.status, 0);
  assert.equal(gw.documento('documentos-entrada', 'WTH-NFE-12')!.status, 9);
  assert.equal(gw.posts().filter((c) => c.caminho.endsWith('/batch')).length, 0);
});
