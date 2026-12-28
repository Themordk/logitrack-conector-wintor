/** Telas Documentos e Pendências: situação, linha do tempo, busca, tentar de novo e resolver. */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { validarConfig } from '../motor/config.js';
import { Despachante } from '../motor/envio/despachante.js';
import { HttpTransporte } from '../motor/envio/transporte.js';
import { detalharDocumento, listarDocumentos } from '../motor/fila/consulta.js';
import { Fila } from '../motor/fila/fila.js';
import { loggerSilencioso } from '../motor/log.js';
import { ERROS } from '../motor/erros.js';
import { criarPosDocumento } from '../winthor/leitores/marcacao.js';
import { acompanharPedidos, lerNfEntrada, lerPedidos } from '../winthor/leitores/movimentos.js';
import { emPalavras, orientar } from '../winthor/orientacoes.js';
import { agruparPendencias, tentarDeNovo } from '../winthor/pendencias.js';
import { GatewayFalso } from './gateway-falso.js';
import { WinthorFalso } from './winthor-falso.js';

let gw: GatewayFalso, fila: Fila, transporte: HttpTransporte, winthor: WinthorFalso;
let agora = Date.now();
const cfg = validarConfig({
  api: { urlBase: 'http://127.0.0.1:1' }, oracle: { connectString: 'x:1521/X', usuario: 'U', schema: 'WINTHOR', filial: '1' },
  movimentos: { ativo: true, dataCorte: '2027-02-01', estabilidadeNfSeg: 120 },
}, '/tmp/c');

beforeEach(async () => {
  gw = new GatewayFalso();
  await gw.iniciar();
  agora = Date.now();
  fila = new Fila(':memory:', { relogio: () => (agora += 5), aleatorio: () => 1 });
  transporte = new HttpTransporte(gw.url, gw.apiKey, 2_000, null);
  winthor = new WinthorFalso();
  for (const [seg, ent, cod] of [
    ['parceiros', 'parceiro', 'WTH-CLI-11'], ['parceiros', 'parceiro', 'WTH-FORN-5'], ['rotas', 'rota', 'WTH-ROTA-1'], ['tipos-saida', 'tipo_saida', 'WTH-TS-VENDA'],
    ['tipos-entrada', 'tipo_entrada', 'WTH-TE-E'], ['produtos', 'produto', 'WTH-PROD-1'], ['produtos', 'produto', 'WTH-PROD-2'],
  ] as const) {
    gw.gravados.set(seg, (gw.gravados.get(seg) ?? new Map<string, string>()).set(cod, `id-${cod}`));
    fila.db.prepare(`INSERT INTO registro (entidade, chave, codigo_erp, hash, enviado_em) VALUES (?, ?, ?, 'h', 0)`).run(ent, cod, cod);
  }
});
afterEach(async () => { await transporte.fechar(); fila.fechar(); await gw.parar(); });

async function giro() {
  const ctx = { fila, oracle: winthor, log: loggerSilencioso, cfg };
  await lerPedidos(ctx);
  await acompanharPedidos(ctx);
  await lerNfEntrada(ctx);
  const d = new Despachante({ fila, transporte, log: loggerSilencioso, relogio: () => agora });
  const pos = criarPosDocumento({ fila, transporte, oracle: () => winthor, log: loggerSilencioso, cfg });
  d.definirPosProcessador('documento_saida', pos);
  d.definirPosProcessador('documento_entrada', pos);
  await d.processarAteOcioso();
}
const lista = (f = {}) => listarDocumentos(fila, { limite: 100, ...f }).documentos.map((d) => [d.chave, d.situacao.rotulo]);
const titulos = (chave: string, ent = 'documento_saida' as const) => detalharDocumento(fila, ent, chave, 'Winthor')!.eventos.map((e) => e.titulo);

test('lista: cada documento na situação certa, com número, parceiro e itens; busca e filtros', async () => {
  winthor.pedido({ numero: 100, itens: [{ codprod: 1, qt: 2 }, { codprod: 2, qt: 1 }] });
  winthor.pedido({ numero: 101, itens: [{ codprod: 1, qt: 0 }] }); // retido antes da fila
  gw.produtosInativos.add('WTH-PROD-2');
  winthor.pedido({ numero: 102, itens: [{ codprod: 1, qt: 1 }] });
  winthor.nfs.set(9001, { numtransent: 9001, numnota: 5521, codfornec: 5, codoper: 'E', itens: [{ codprod: 1, qt: 3 }] });
  await giro();
  assert.deepEqual(Object.fromEntries(lista()), {
    'WTH-PED-100': 'Recusado', 'WTH-PED-101': 'Precisa de atenção', 'WTH-PED-102': 'Conferido no WMS', 'WTH-NFE-9001': 'Em observação',
  });
  assert.deepEqual(lista({ busca: '102' }), [['WTH-PED-102', 'Conferido no WMS']]);
  assert.deepEqual(lista({ busca: '5521' }), [['WTH-NFE-9001', 'Em observação']], 'nota é achada pelo número dela, não pela transação');
  assert.deepEqual(lista({ busca: '%' }), []);
  assert.deepEqual(lista({ tipo: 'NFE' }).length, 1);
  assert.deepEqual(lista({ grupo: 'atencao' }).length, 2);
  const d = listarDocumentos(fila, { limite: 1, busca: '100' }).documentos[0]!;
  assert.deepEqual([d.numero, d.parceiro, d.itens], ['100', 'WTH-CLI-11', 2]);
  assert.equal(listarDocumentos(fila, { limite: 2 }).total, 4, 'o total não depende do limite');
});

test('linha do tempo: do Winthor à marcação, alteração, cancelamento e reenvio', async () => {
  const p = winthor.pedido({ numero: 110, itens: [{ codprod: 1, qt: 2 }] });
  await giro();
  assert.deepEqual(titulos('WTH-PED-110'), ['Marcado como importado no Winthor', 'Conferido item a item no WMS', 'Aceito pelo WMS', 'Lido no Winthor']);
  p.itens[0]!.qt = 1;
  await giro();
  assert.deepEqual(lista(), [['WTH-PED-110', 'Reenviando']]);
  await giro();
  assert.deepEqual(titulos('WTH-PED-110').slice(3, 6), ['Lido no Winthor', 'Cancelado no WMS', 'Cancelamento pedido ao WMS']);
  assert.deepEqual(detalharDocumento(fila, 'documento_saida', 'WTH-PED-110', 'Winthor')!.itensDetalhe, [{ produto: 'WTH-PROD-1', linha: '1', quantidade: 1 }]);
  await giro();
  p.posicao = 'F';
  await giro();
  assert.equal(titulos('WTH-PED-110')[0], 'Faturado no Winthor');
  assert.equal(lista()[0]![1], 'Conferido no WMS');
  assert.equal(detalharDocumento(fila, 'documento_saida', 'WTH-PED-1', 'Winthor'), null);
});

test('pendências agrupadas por motivo; tentar de novo resolve um ou todos, e registra quem pediu', async () => {
  gw.produtosInativos.add('WTH-PROD-2');
  for (const n of [120, 121, 122]) winthor.pedido({ numero: n, itens: [{ codprod: 2, qt: 1 }] });
  await giro();
  let g = agruparPendencias(fila, 2);
  assert.equal(g.total, 3);
  assert.deepEqual([g.grupos[0]!.codigo, g.grupos[0]!.total, g.grupos[0]!.itens.length, g.grupos[0]!.acao], ['PRODUTO_INATIVO', 3, 2, 'tentar']);

  gw.produtosInativos.clear();
  assert.equal(tentarDeNovo(fila, { entidade: 'documento_saida', chave: 'WTH-PED-120', usuario: 'maria' }).total, 1);
  await giro();
  assert.equal(agruparPendencias(fila, 9).total, 2);
  assert.ok(titulos('WTH-PED-120').includes('maria pediu para tentar de novo'));
  assert.equal(tentarDeNovo(fila, { codigo: 'PRODUTO_INATIVO', tipo: 'documento', usuario: 'maria' }).total, 2);
  await giro();
  assert.equal(agruparPendencias(fila, 9).total, 0);
});

test('troca recusada pelo WMS: tentar de novo não espera os 30 minutos', async () => {
  const p = winthor.pedido({ numero: 130, itens: [{ codprod: 1, qt: 5 }] });
  await giro();
  await giro();
  gw.roteiroCancelamento.set('WTH-PED-130', [{ status: 422, corpo: { success: false, error: { code: 'CONFERENCIA_INICIADA', message: 'começou' } } }]);
  p.itens[0]!.qt = 2;
  await giro();
  await giro();
  assert.equal(agruparPendencias(fila, 9).grupos[0]!.codigo, 'DOCUMENTO_ALTERADO_APOS_ENVIO');
  tentarDeNovo(fila, { entidade: 'documento_saida', chave: 'WTH-PED-130', usuario: 'ana' });
  await giro();
  await giro();
  assert.equal(gw.documento('documentos-saida', 'WTH-PED-130')!.itens[0]!.quantidade, 2);
  assert.equal(agruparPendencias(fila, 9).total, 0);
});

test('resolver à mão: some, guarda quem e por quê, e só volta se a situação mudar', () => {
  const p = { entidade: 'documento_saida' as const, chave: 'WTH-PED-1', codigo: 'PEDIDO_FATURADO_FORA_DO_WMS' };
  fila.registrarPendencia({ ...p, mensagem: 'a' });
  assert.equal(fila.resolverPendenciaPor({ ...p, usuario: 'joao', motivo: 'conferido no pátio' }), true);
  assert.equal(fila.resolverPendenciaPor({ ...p, usuario: 'joao', motivo: 'de novo' }), false);
  fila.registrarPendencia({ ...p, mensagem: 'a' });
  assert.equal(agruparPendencias(fila, 9).total, 0);
  fila.registrarPendencia({ ...p, mensagem: 'b' });
  assert.equal(agruparPendencias(fila, 9).total, 1);
  assert.equal((fila.db.prepare(`SELECT resolvido_por FROM pendencia`).get() as { resolvido_por: string | null }).resolvido_por, null);
});

test('todo código de erro que para um item tem orientação legível', () => {
  for (const e of ERROS.values()) {
    const o = orientar(e.codigo);
    assert.ok(o.titulo.length > 5 && o.titulo.length < 70, `${e.codigo}: ${o.titulo}`);
    assert.doesNotMatch(o.titulo, /_|undefined/);
  }
});

test('motivos em palavras, sem código interno', () => {
  for (const [de, para] of [
    ["Documento WTH-PED-48199 recusado: 1 de 12 item(ns) com erro. Nada foi gravado. | WTH-PROD-880: PRODUTO_INATIVO Produto 'WTH-PROD-880' está inativo. Reative-o ou retire-o do documento.",
      'Documento recusado: 1 de 12 itens com erro. Nada foi gravado. Produto 880 está inativo. Reative-o ou retire-o do documento.'],
    ['CONFERENCIA_INICIADA: A conferência da onda #7 já começou.', 'A conferência da onda #7 já começou.'],
    ['Mudou: WTH-PROD-31 linha 1: WMS 10, Winthor 7.', 'Mudou: produto 31 linha 1: WMS 10, Winthor 7.'],
    ['cliente: WMS WTH-CLI-2, Winthor WTH-CLI-3', 'Cliente: WMS cliente 2, Winthor cliente 3'],
    ["Parceiro 'WTH-CLI-9' nao encontrado.", 'Parceiro 9 nao encontrado.'],
  ] as const) assert.equal(emPalavras(de), para);
});

test('lista rápida com o histórico cheio', () => {
  fila.emTransacao(() => {
    for (let n = 0; n < 30_000; n++) fila.db.prepare(
      `INSERT INTO mensagem (entidade, chave, codigo_erp, operacao, hash, prioridade, estado, criado_em, atualizado_em, enviado_em, conferido_em) VALUES ('documento_saida', ?, ?, 'upsert', 'h', 1, 'ENVIADO', ?, ?, ?, ?)`,
    ).run(`WTH-PED-${n}`, `WTH-PED-${n}`, n, n, n, n);
  });
  const t = performance.now();
  const r = listarDocumentos(fila, { limite: 100 });
  const ms = performance.now() - t;
  assert.equal(r.documentos.length, 100);
  assert.equal(r.cortado, true);
  assert.ok(ms < 1_500, `${ms.toFixed(0)} ms`);
  console.log(`# lista com 30 mil documentos: ${ms.toFixed(0)} ms`);
});
