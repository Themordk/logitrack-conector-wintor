/** Nota fiscal de saída: o WMS recebe a nota do pedido faturado e o cancelamento só quando é certo. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fila } from '../motor/fila/fila.js';
import { detalharDocumento, listarDocumentos } from '../motor/fila/consulta.js';
import { Despachante } from '../motor/envio/despachante.js';
import { HttpTransporte, SimulacaoTransporte } from '../motor/envio/transporte.js';
import { loggerSilencioso } from '../motor/log.js';
import { validarConfig } from '../motor/config.js';
import { criarPosDocumento } from '../winthor/leitores/marcacao.js';
import { acompanharPedidos, lerPedidos } from '../winthor/leitores/movimentos.js';
import { lerNotasSaida } from '../winthor/leitores/nota-saida.js';
import { tarefasWinthor } from '../winthor/leitores/tarefas.js';
import { emPalavras } from '../winthor/orientacoes.js';
import { agruparPendencias } from '../winthor/pendencias.js';
import { chaveNfe, GatewayFalso } from './gateway-falso.js';
import { WinthorFalso } from './winthor-falso.js';

let gw: GatewayFalso;
let fila: Fila;
let transporte: HttpTransporte;
let winthor: WinthorFalso;
const config = (mov: Record<string, unknown> = {}) => validarConfig({
  api: { urlBase: 'http://127.0.0.1:1' }, oracle: { connectString: 'x:1521/X', usuario: 'U', schema: 'WINTHOR', filial: '1' },
  movimentos: { ativo: true, dataCorte: '2026-01-01', ...mov },
}, '/tmp/conector');
const cfg = config();

beforeEach(async () => {
  gw = new GatewayFalso();
  await gw.iniciar();
  fila = new Fila(':memory:', { aleatorio: () => 1 });
  transporte = new HttpTransporte(gw.url, gw.apiKey, 2_000, null);
  winthor = new WinthorFalso();
  for (const [seg, ent, cod] of [['parceiros', 'parceiro', 'WTH-CLI-11'], ['rotas', 'rota', 'WTH-ROTA-1'], ['tipos-saida', 'tipo_saida', 'WTH-TS-VENDA'], ['produtos', 'produto', 'WTH-PROD-1']] as [string, string, string][]) {
    gw.gravados.set(seg, (gw.gravados.get(seg) ?? new Map<string, string>()).set(cod, `id-${cod}`));
    fila.db.prepare(`INSERT INTO registro (entidade, chave, codigo_erp, hash, enviado_em) VALUES (?, ?, ?, 'h', 0)`).run(ent, cod, cod);
  }
});
afterEach(async () => { await transporte.fechar(); fila.fechar(); await gw.parar(); });

const ctx = (c = cfg) => ({ fila, oracle: winthor, log: loggerSilencioso, cfg: c });
async function enviar() {
  const d = new Despachante({ fila, transporte, log: loggerSilencioso });
  d.definirPosProcessador('documento_saida', criarPosDocumento({ fila, transporte, oracle: () => winthor, log: loggerSilencioso, cfg }));
  await d.processarAteOcioso();
}
const pedido = (numero: number) => winthor.pedido({ numero, data: new Date(), itens: [{ codprod: 1, qt: 10 }] });
const doc = (n: number) => gw.documento('documentos-saida', `WTH-PED-${n}`)!;
const pend = () => fila.listarPendencias({}).map((p) => `${p.chave}:${p.codigo}`);
/** Pedido no WMS, faturado no Winthor e com a nota registrada. */
async function faturado(numero: number, nota: number) {
  const p = pedido(numero);
  await lerPedidos(ctx());
  await enviar();
  p.posicao = 'F';
  winthor.notasSaida.set(nota, { numped: numero, numero: nota, situacao: 'AUTORIZADA', volumes: 3 });
  await acompanharPedidos(ctx());
  await lerNotasSaida(ctx());
  await enviar();
  return p;
}
const cancelarNota = (n: number) => Object.assign(winthor.notasSaida.get(n)!, { situacao: 'CANCELADA', cancelada: new Date() });

test('pedido faturado: a nota chega ao WMS com número e série da chave, e uma vez só', async () => {
  await faturado(1, 900);
  const n = gw.notas.get('WTH-NFS-900')!;
  assert.equal(n.pedido, 'WTH-PED-1');
  assert.deepEqual([n.corpo.numero_nf, n.corpo.serie, n.corpo.modelo, n.corpo.qtd_volumes, n.corpo.peso_bruto, n.corpo.chave_acesso], ['900', '1', '55', 3, 12.346, chaveNfe(900)]);
  assert.ok(!('pedido_codigo_erp' in n.corpo) && !('codigo_erp' in n.corpo) && !('valor_frete' in n.corpo));
  const antes = gw.posts().length;
  assert.equal((await lerNotasSaida(ctx())).enfileiradas, 0);
  await enviar();
  assert.equal(gw.posts().length, antes);
  assert.deepEqual(pend(), []);
});

test('mudou o número de volumes: atualiza a nota no WMS', async () => {
  await faturado(1, 900);
  winthor.notasSaida.get(900)!.volumes = 5;
  await lerNotasSaida(ctx());
  await enviar();
  assert.equal(gw.notas.get('WTH-NFS-900')!.corpo.qtd_volumes, 5);
});

test('nota de pedido que não passou pelo conector, ainda não autorizada ou de pedido ainda na fila: não vai', async () => {
  winthor.notasSaida.set(1, { numped: 777, numero: 1, situacao: 'AUTORIZADA' });
  pedido(5);
  await lerPedidos(ctx());
  winthor.notasSaida.set(2, { numped: 5, numero: 2, situacao: 'AUTORIZADA' });
  assert.deepEqual(await lerNotasSaida(ctx()), { lidas: 0, enfileiradas: 0, canceladas: 0, seguradas: 0, retidas: 0 });
  await enviar();
  winthor.notasSaida.get(2)!.situacao = 'AGUARDANDO';
  assert.equal((await lerNotasSaida(ctx())).lidas, 0);
  winthor.notasSaida.get(2)!.situacao = 'AUTORIZADA';
  assert.equal((await lerNotasSaida(ctx())).enfileiradas, 1);
});

test('nota cancelada com o pedido aberto: segura, avisa e não derruba o pedido; refaturado: troca a nota', async () => {
  const p = await faturado(1, 900);
  cancelarNota(900);
  p.posicao = 'L';
  assert.equal((await lerNotasSaida(ctx())).seguradas, 1);
  await enviar();
  assert.deepEqual([doc(1).status, gw.notas.get('WTH-NFS-900')!.situacao], [0, 'AUTORIZADA']);
  assert.deepEqual(pend(), ['WTH-NFS-900:NOTA_CANCELADA_PEDIDO_ABERTO']);
  const g = agruparPendencias(fila, 9).grupos[0]!;
  assert.deepEqual([g.tipo, g.quem, g.acao], ['documento', 'supervisor', null]);
  assert.match(g.itens[0]!.motivo, /A nota 900-1 foi cancelada no Winthor e o pedido 1 continua aberto/);

  // Faturado de novo: primeiro a nota nova, depois o cancelamento da antiga.
  p.posicao = 'F';
  winthor.notasSaida.set(901, { numped: 1, numero: 901, situacao: 'AUTORIZADA' });
  assert.deepEqual([(await lerNotasSaida(ctx())).seguradas, gw.notas.get('WTH-NFS-900')!.situacao], [1, 'AUTORIZADA']);
  await enviar();
  assert.equal((await lerNotasSaida(ctx())).canceladas, 1);
  await enviar();
  assert.deepEqual([gw.notas.get('WTH-NFS-900')!.situacao, gw.notas.get('WTH-NFS-901')!.situacao, doc(1).status], ['CANCELADA', 'AUTORIZADA', 0]);
  assert.deepEqual(pend(), []);
  assert.deepEqual(await lerNotasSaida(ctx()), { lidas: 2, enfileiradas: 0, canceladas: 0, seguradas: 0, retidas: 0 });
});

test('pedido alterado depois da nota cancelada: volta a ser acompanhado e a versão nova vai ao WMS', async () => {
  const p = await faturado(1, 900);
  cancelarNota(900);
  p.posicao = 'L';
  await lerNotasSaida(ctx());
  p.itens[0]!.qt = 7;
  await acompanharPedidos(ctx());
  await enviar();
  await acompanharPedidos(ctx());
  await enviar();
  assert.deepEqual([doc(1).status, doc(1).itens[0]!.quantidade], [0, 7]);
});

test('nota e pedido cancelados no Winthor: o WMS cancela os dois', async () => {
  const p = await faturado(1, 900);
  cancelarNota(900);
  p.dtcancel = new Date();
  assert.equal((await lerNotasSaida(ctx())).canceladas, 1);
  await enviar();
  assert.deepEqual([gw.notas.get('WTH-NFS-900')!.situacao, doc(1).status], ['CANCELADA', 9]);
  assert.notEqual(fila.registroDe('documento_saida', 'WTH-PED-1')!.cancelado_em, null);
  assert.deepEqual(pend(), []);
  assert.equal((await acompanharPedidos(ctx())).cancelamentos, 0);
});

test('pedido que sumiu da consulta não é tratado como cancelado: segura até o cancelamento ser confirmado', async () => {
  await faturado(1, 900);
  cancelarNota(900);
  winthor.pedidos.clear();
  assert.equal((await lerNotasSaida(ctx())).seguradas, 1);
  await enviar();
  assert.equal(doc(1).status, 0);
  // Duas leituras seguidas sem o pedido: aí sim foi excluído.
  await acompanharPedidos(ctx());
  await acompanharPedidos(ctx());
  await enviar();
  assert.equal(doc(1).status, 9);
  assert.equal((await lerNotasSaida(ctx())).canceladas, 1);
  await enviar();
  assert.deepEqual(pend(), []);
});

test('WMS não pode cancelar o pedido sozinho: vira pendência com o motivo dele', async () => {
  const p = await faturado(1, 900);
  gw.decisaoManual = 'Onda #7 está EM_CARREGAMENTO (produto pode já ter sido carregado/expedido).';
  cancelarNota(900);
  p.dtcancel = new Date();
  await lerNotasSaida(ctx());
  await enviar();
  assert.deepEqual(pend(), ['WTH-NFS-900:PEDIDO_NAO_CANCELADO_COM_A_NOTA']);
  assert.match(emPalavras(fila.listarPendencias({})[0]!.mensagem), /o WMS não cancelou o pedido 1 sozinho\. Onda #7/);
});

test('sem segurar (opção): o cancelamento vai na hora, e o pedido que voltar a valer é reenviado', async () => {
  const p = await faturado(1, 900);
  cancelarNota(900);
  p.posicao = 'L';
  const c = config({ segurarNotaCancelada: false });
  assert.equal((await lerNotasSaida(ctx(c))).canceladas, 1);
  await enviar();
  assert.equal(doc(1).status, 9);
  await acompanharPedidos(ctx());
  await enviar();
  assert.equal(doc(1).status, 0);
});

test('nota cancelada antes de sair da fila nunca vai ao WMS', async () => {
  const p = pedido(1);
  await lerPedidos(ctx());
  await enviar();
  p.posicao = 'F';
  winthor.notasSaida.set(900, { numped: 1, numero: 900, situacao: 'AUTORIZADA' });
  await lerNotasSaida(ctx());
  cancelarNota(900);
  await lerNotasSaida(ctx());
  await enviar();
  assert.equal(gw.notas.size, 0);
});

test('nota sem chave fica retida e sai sozinha; recusada pelo WMS mostra o campo', async () => {
  const p = pedido(1);
  await lerPedidos(ctx());
  await enviar();
  p.posicao = 'F';
  winthor.notasSaida.set(900, { numped: 1, numero: 900, situacao: 'AUTORIZADA', chave: null });
  assert.equal((await lerNotasSaida(ctx())).retidas, 1);
  assert.deepEqual(pend(), ['WTH-NFS-900:NOTA_INCOMPLETA']);
  winthor.notasSaida.get(900)!.chave = chaveNfe(900).slice(0, 43) + ((Number(chaveNfe(900)[43]) + 1) % 10);
  await lerNotasSaida(ctx());
  assert.deepEqual(pend(), []);
  await enviar();
  const m = fila.ultimaMensagem('nota_saida', 'WTH-NFS-900')!;
  assert.deepEqual([m.estado, m.erro_codigo], ['QUARENTENA', 'NOTA_RECUSADA']);
  winthor.notasSaida.get(900)!.chave = chaveNfe(900);
  await lerNotasSaida(ctx());
  await enviar();
  assert.equal(gw.notas.size, 1);
});

test('WMS fora do ar ou ocupado: tenta de novo; pedido excluído no WMS: explica', async () => {
  const p = pedido(1);
  await lerPedidos(ctx());
  await enviar();
  p.posicao = 'F';
  winthor.notasSaida.set(900, { numped: 1, numero: 900, situacao: 'AUTORIZADA' });
  await lerNotasSaida(ctx());
  const ultima = () => fila.ultimaMensagem('nota_saida', 'WTH-NFS-900')!;
  for (const [status, corpo, codigo] of [[503, undefined, 'GATEWAY_INDISPONIVEL'], [409, { success: false, error: { code: 'RETRY_LATER', message: 'em uso' } }, 'DOCUMENTO_EM_USO']] as const) {
    gw.roteiro.push({ status, corpo });
    await enviar();
    assert.deepEqual([ultima().estado, ultima().erro_codigo], ['RETENTATIVA', codigo]);
    fila.db.prepare('UPDATE mensagem SET proxima_tentativa_em = 0').run();
  }
  gw.documentos.get('documentos-saida')!.delete('WTH-PED-1');
  await enviar();
  assert.deepEqual([ultima().estado, ultima().erro_codigo], ['QUARENTENA', 'PEDIDO_DA_NOTA_AUSENTE']);
});

test('a nota aparece na linha do tempo do pedido e não vira outro documento na lista', async () => {
  await faturado(1, 900);
  assert.equal(listarDocumentos(fila, { limite: 9 }).total, 1);
  assert.ok(detalharDocumento(fila, 'documento_saida', 'WTH-PED-1', 'Winthor')!.eventos.some((e) => e.titulo === 'Nota 900-1 registrada no WMS'));
});

test('simulação grava a nota num arquivo; a rotina pode ser desligada', async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'nfs-'));
  try {
    const s = new SimulacaoTransporte(pasta);
    const r = await s.enviar({ metodo: 'POST', caminho: '/movements/documentos-saida/WTH-PED-1/notas-fiscais', corpo: { numero_nf: '900' } });
    assert.equal(r.corpo.success, true);
    assert.match(readFileSync(join(pasta, readdirSync(pasta)[0]!), 'utf8'), /numero_nf/);
  } finally { rmSync(pasta, { recursive: true, force: true }); }
  assert.ok(tarefasWinthor(cfg).some((t) => t.nome === 'nota-saida'));
  assert.ok(!tarefasWinthor(config({ notaSaida: false })).some((t) => t.nome === 'nota-saida'));
});
