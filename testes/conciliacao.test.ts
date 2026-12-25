/** Conciliação diária: aponta o que está em um sistema e não no outro, sem alarme falso. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fila } from '../motor/fila/fila.js';
import { Despachante } from '../motor/envio/despachante.js';
import { HttpTransporte } from '../motor/envio/transporte.js';
import { ConsultaWms } from '../motor/envio/consulta-wms.js';
import { loggerSilencioso } from '../motor/log.js';
import { gravarSegredos } from '../motor/cofre.js';
import { validarConfig } from '../motor/config.js';
import { conciliarDocumentos, conciliarEstoque } from '../winthor/conciliacao.js';
import { lerConciliacao, planilhaConciliacao } from '../winthor/conciliacao-tela.js';
import { criarPosDocumento } from '../winthor/leitores/marcacao.js';
import { lerNfEntrada, lerPedidos } from '../winthor/leitores/movimentos.js';
import { tarefasWinthor } from '../winthor/leitores/tarefas.js';
import { dentroDoExpediente } from '../motor/servico.js';
import { montarConector } from '../winthor/montagem.js';
import { GatewayFalso } from './gateway-falso.js';
import { WinthorFalso } from './winthor-falso.js';

let gw: GatewayFalso;
let fila: Fila;
let transporte: HttpTransporte;
let winthor: WinthorFalso;
const hoje = new Date();
const bruto = (con: Record<string, unknown> = {}, mov: Record<string, unknown> = {}) => ({
  api: { urlBase: 'http://127.0.0.1:1' }, oracle: { connectString: 'x:1521/X', usuario: 'U', schema: 'WINTHOR', filial: '1' },
  movimentos: { ativo: true, dataCorte: '2026-01-01', estabilidadeNfSeg: 0, ...mov }, conciliacao: con,
});
const cfg = validarConfig(bruto(), '/tmp/conector');

beforeEach(async () => {
  gw = new GatewayFalso();
  await gw.iniciar();
  fila = new Fila(':memory:', { aleatorio: () => 1 });
  transporte = new HttpTransporte(gw.url, gw.apiKey, 2_000, null);
  winthor = new WinthorFalso();
  for (const [seg, ent, cod] of [['parceiros', 'parceiro', 'WTH-CLI-11'], ['parceiros', 'parceiro', 'WTH-FORN-5'], ['rotas', 'rota', 'WTH-ROTA-1'], ['tipos-saida', 'tipo_saida', 'WTH-TS-VENDA'],
    ['tipos-entrada', 'tipo_entrada', 'WTH-TE-E'], ...[1, 2, 3].map((n) => ['produtos', 'produto', `WTH-PROD-${n}`])] as [string, string, string][]) {
    const m = gw.gravados.get(seg) ?? new Map<string, string>();
    gw.gravados.set(seg, m.set(cod, `id-${cod}`));
    fila.db.prepare(`INSERT INTO registro (entidade, chave, codigo_erp, hash, id_logitrack, enviado_em) VALUES (?, ?, ?, 'h', ?, 0)`).run(ent, cod, cod, `id-${cod}`);
  }
});
afterEach(async () => { await transporte.fechar(); fila.fechar(); await gw.parar(); });

const ctx = (extra: Record<string, unknown> = {}) => ({ fila, oracle: winthor, log: loggerSilencioso, cfg, transporte, consulta: { porSegundo: 5_000, esperaMs: 1 }, ...extra });
const pedido = (numero: number, extra: Record<string, unknown> = {}) => winthor.pedido({ numero, data: hoje, itens: [{ codprod: 1, qt: 10 }, { codprod: 2, qt: 5 }], ...extra });
const doc = (n: number) => gw.documento('documentos-saida', `WTH-PED-${n}`)!;

async function enviarTudo() {
  await lerPedidos(ctx());
  await lerNfEntrada(ctx());
  const d = new Despachante({ fila, transporte, log: loggerSilencioso });
  const pos = criarPosDocumento({ fila, transporte, oracle: () => winthor, log: loggerSilencioso, cfg });
  d.definirPosProcessador('documento_saida', pos);
  d.definirPosProcessador('documento_entrada', pos);
  await d.processarAteOcioso();
}
const achados = () => (fila.db.prepare(`SELECT i.chave, i.codigo, i.detalhe, i.numero FROM conciliacao_item i WHERE conciliacao_id = (SELECT MAX(id) FROM conciliacao) ORDER BY i.chave`).all() as { chave: string; codigo: string; detalhe: string; numero: string | null }[]);
const resumo = () => achados().map((a) => `${a.chave}:${a.codigo}`);

test('sistemas iguais: nenhuma diferença, nos dois sentidos', async () => {
  pedido(1); pedido(2);
  winthor.nfs.set(9, { numtransent: 9, numnota: 100, codfornec: 5, codoper: 'E', itens: [{ codprod: 1, qt: 7 }] });
  await enviarTudo();
  const r = await conciliarDocumentos(ctx());
  assert.deepEqual(r, { conferidos: 3, aCaminho: 0, diferencas: 0 });
});

test('aponta cada tipo de diferença', async () => {
  for (const n of [1, 2, 3, 4]) pedido(n);
  winthor.nfs.set(9, { numtransent: 9, numnota: 100, codfornec: 5, codoper: 'E', itens: [{ codprod: 1, qt: 7 }] });
  await enviarTudo();
  gw.documentos.get('documentos-saida')!.delete('WTH-PED-1'); // sumiu do WMS
  doc(2).status = 9; // cancelado lá, valendo aqui
  winthor.pedidos.get('PED:3')!.dtcancel = new Date(); // cancelado aqui, valendo lá
  doc(4).itens[0]!.quantidade = 8;
  gw.documento('documentos-entrada', 'WTH-NFE-9')!.itens[0]!.quantidade = 6;
  pedido(5, { posicao: 'F' }); // faturado sem nunca ter ido ao WMS
  await conciliarDocumentos(ctx());
  assert.deepEqual(resumo(), ['WTH-NFE-9:ITENS_DIFERENTES', 'WTH-PED-1:FALTA_NO_WMS', 'WTH-PED-2:CANCELADO_NO_WMS', 'WTH-PED-3:SO_NO_WMS', 'WTH-PED-4:ITENS_DIFERENTES', 'WTH-PED-5:FALTA_NO_WMS']);
  const [nf, p1, , , p4, p5] = achados();
  assert.equal(nf!.numero, '100-1');
  assert.match(p1!.detalhe, /tinha aceitado/);
  assert.match(p4!.detalhe, /WTH-PROD-1: WMS 8, Winthor 10/);
  assert.match(p5!.detalhe, /Já faturado.*não chegou a enviar/);
});

test('excluído no Winthor e enviado pelo conector: aponta; de outra filial: ignora', async () => {
  pedido(1);
  await enviarTudo();
  winthor.pedidos.clear();
  gw.documentos.get('documentos-saida')!.set('WTH-PED-777', { ...doc(1), id: 'x', codigo_erp: 'WTH-PED-777' });
  gw.documentos.get('documentos-saida')!.set('OUTRO-1', { ...doc(1), id: 'y', codigo_erp: 'OUTRO-1' });
  await conciliarDocumentos(ctx());
  assert.deepEqual(resumo(), ['WTH-PED-1:SO_NO_WMS']);
  assert.match(achados()[0]!.detalhe, /Não existe mais/);
});

test('a caminho não é diferença: na fila, em Pendências ou recém-liberado', async () => {
  pedido(1);
  await lerPedidos(ctx()); // na fila, ainda não enviado
  pedido(2); // liberado agora, ainda não lido
  pedido(3, { posicao: 'F' });
  fila.registrarPendencia({ entidade: 'documento_saida', chave: 'WTH-PED-3', codigo: 'DOCUMENTO_SEM_ITENS', mensagem: 'x' });
  assert.deepEqual(await conciliarDocumentos(ctx()), { conferidos: 0, aCaminho: 3, diferencas: 0 });
});

test('corte no faturamento não é diferença; quantidade maior no Winthor é', async () => {
  const a = pedido(1), b = pedido(2);
  await enviarTudo();
  a.posicao = b.posicao = 'F';
  a.itens = [{ codprod: 1, qt: 6 }];
  b.itens[0]!.qt = 12;
  await conciliarDocumentos(ctx());
  assert.deepEqual(resumo(), ['WTH-PED-2:ITENS_DIFERENTES']);
});

test('diferença que se acerta enquanto a comparação roda não é registrada', async () => {
  pedido(1);
  await enviarTudo();
  gw.antesDoGet.push((d) => ({ itens: [{ ...d.itens[0]!, quantidade: 1 }] }));
  assert.equal((await conciliarDocumentos(ctx())).diferencas, 0);
});

test('digitado antes do período e enviado agora também é comparado', async () => {
  pedido(1, { data: new Date(hoje.getTime() - 20 * 86_400_000) });
  await enviarTudo();
  gw.documentos.get('documentos-saida')!.clear();
  await conciliarDocumentos(ctx());
  assert.deepEqual(resumo(), ['WTH-PED-1:FALTA_NO_WMS']);
});

test('WMS com paginação e falhas passageiras: lê tudo; fora do ar: não registra nada', async () => {
  for (let n = 1; n <= 7; n++) pedido(n);
  await enviarTudo();
  for (const p of winthor.pedidos.values()) p.dtcancel = new Date();
  gw.paginaMaxima = 3;
  gw.roteiroGet.push({ status: 429, cabecalhos: { 'retry-after': '0' } }, { status: 503 });
  assert.equal((await conciliarDocumentos(ctx())).diferencas, 7);
  gw.roteiroGet.push(...Array.from({ length: 5 }, () => ({ status: 503 })));
  await assert.rejects(conciliarDocumentos(ctx()), /não respondeu/);
  assert.equal((fila.db.prepare('SELECT COUNT(*) AS n FROM conciliacao').get() as { n: number }).n, 1);
});

test('rota inexistente ou chave recusada nunca viram "falta no WMS"', async () => {
  pedido(1);
  await enviarTudo();
  gw.roteiroGet.push({ status: 404, corpo: { success: false, error: { code: 'ROUTE_NOT_FOUND', message: 'Rota nao encontrada' } } });
  await assert.rejects(conciliarDocumentos(ctx()), /Rota nao encontrada/);
  gw.roteiroGet.push({ status: 401 });
  await assert.rejects(conciliarDocumentos(ctx()), /chave de API/);
});

test('diferença que continua mantém o dia em que apareceu', async () => {
  pedido(1);
  await enviarTudo();
  doc(1).status = 9;
  await conciliarDocumentos(ctx());
  fila.db.prepare('UPDATE conciliacao_item SET visto_desde = 5').run();
  await conciliarDocumentos(ctx());
  assert.equal((fila.db.prepare('SELECT visto_desde AS v FROM conciliacao_item WHERE conciliacao_id = 2').get() as { v: number }).v, 5);
});

test('estoque: mostra só o que difere, maior diferença primeiro', async () => {
  winthor.estoque = new Map([[1, 10], [2, 5.5], [3, 100]]);
  gw.estoque = new Map([['WTH-PROD-1', 10], ['WTH-PROD-2', 5], ['WTH-PROD-4', 30]]);
  gw.paginaMaxima = 2;
  assert.deepEqual(await conciliarEstoque(ctx()), { conferidos: 4, aCaminho: 0, diferencas: 3 });
  const l = fila.db.prepare('SELECT numero, no_erp, no_wms FROM conciliacao_item ORDER BY rowid').all().map((x) => ({ ...x }));
  assert.deepEqual(l, [{ numero: '3', no_erp: 100, no_wms: 0 }, { numero: '4', no_erp: 0, no_wms: 30 }, { numero: '2', no_erp: 5.5, no_wms: 5 }]);
  gw.estoque = null;
  await assert.rejects(conciliarEstoque(ctx()), /desligada/);
});

test('estoque: produto que girou durante a comparação não vira diferença; o que continua diferente usa o saldo mais novo', async () => {
  winthor.estoque = new Map([[1, 10], [2, 20], [3, 30]]);
  gw.estoque = new Map([['WTH-PROD-1', 12], ['WTH-PROD-2', 20], ['WTH-PROD-3', 33], ['LOJA-9', 4]]);
  gw.antesDoEstoque = (porLista) => {
    if (!porLista) return;
    gw.estoque!.set('WTH-PROD-1', 10); // a separação terminou
    gw.estoque!.set('WTH-PROD-3', 0);
    winthor.estoque.set(3, 28);
  };
  assert.deepEqual(await conciliarEstoque(ctx()), { conferidos: 4, aCaminho: 0, diferencas: 2 });
  const l = fila.db.prepare('SELECT chave, detalhe, no_erp, no_wms FROM conciliacao_item ORDER BY rowid').all().map((x) => ({ ...x }));
  assert.deepEqual(l, [{ chave: 'WTH-PROD-3', detalhe: 'PRODUTO 3', no_erp: 28, no_wms: 0 }, { chave: 'LOJA-9', detalhe: 'Produto LOJA-9', no_erp: 0, no_wms: 4 }]);
});

test('estoque: a segunda leitura vai em grupos de 100 produtos', async () => {
  winthor.estoque = new Map(Array.from({ length: 250 }, (_, i) => [i + 1, 5]));
  gw.estoque = new Map();
  assert.equal((await conciliarEstoque(ctx())).diferencas, 250);
  assert.equal(gw.chamadas.filter((c) => c.caminho.includes('codigos_erp=')).length, 3);
});

test('consulta para quando o conector está parando', async () => {
  const c = new ConsultaWms({ transporte, parando: () => true });
  await assert.rejects(c.estoque(), /interrompida/);
});

test('configuração: ligada às 03:00, estoque desligado; não existe na simulação', () => {
  assert.deepEqual(cfg.conciliacao, { ativa: true, horario: '03:00', dias: 3, estoque: false });
  assert.ok(tarefasWinthor(cfg).some((t) => t.nome === 'conciliacao' && t.horario === '03:00'));
  assert.ok(!tarefasWinthor(validarConfig({ ...bruto(), modo: 'simulacao' }, '/tmp/c')).some((t) => t.nome === 'conciliacao'));
  assert.ok(!tarefasWinthor(validarConfig(bruto({ ativa: false }), '/tmp/c')).some((t) => t.nome === 'conciliacao'));
  assert.throws(() => validarConfig(bruto({ horario: '3h' }), '/tmp/c'), /HH:MM/);
});

test('rotina com horário: não dispara ao iniciar, recupera o dia perdido e roda uma vez só', async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'conc-'));
  const c = validarConfig({ ...bruto(), modo: 'simulacao' }, pasta);
  gravarSegredos(c.segredos.arquivo, { oracleSenha: 's', apiKey: 'k' }, { plataforma: 'linux' });
  let vezes = 0;
  const montar = () => montarConector(c, {
    abrirOracle: async () => winthor, intervaloHorariosMs: 20,
    tarefas: [{ nome: 'diaria', intervaloMs: 1, horario: '00:00', async executar() { vezes++; } }],
  });
  const esperar = () => new Promise((r) => setTimeout(r, 250));
  try {
    let k = montar();
    k.iniciar(); await esperar();
    assert.equal(vezes, 0, 'primeiro uso: espera o próximo horário');
    k.fila.gravarMeta('ultimo_dia_diaria', '2026-01-01'); // computador ficou desligado
    await esperar();
    assert.equal(vezes, 1);
    await k.parar();
    k = montar();
    k.iniciar(); await esperar();
    assert.equal(vezes, 1, 'reiniciar no mesmo dia não repete');
    assert.equal(k.rodarRotina('diaria'), 'ok');
    await esperar();
    assert.equal(vezes, 2);
    await k.parar();
  } finally { rmSync(pasta, { recursive: true, force: true }); }
});

test('tela e planilha: agrupa, usa palavras, não executa fórmula e esconde o que foi desligado', async () => {
  pedido(1);
  await enviarTudo();
  doc(1).itens[0]!.quantidade = 8;
  pedido(5, { posicao: 'F' });
  await conciliarDocumentos(ctx());
  winthor.estoque = new Map([[1, 10], [2, 1]]);
  gw.estoque = new Map([['WTH-PROD-1', 7.5], ['WTH-PROD-2', 2]]);
  await conciliarEstoque(ctx());
  fila.db.prepare(`UPDATE conciliacao_item SET detalhe = '=1+1' WHERE chave = 'WTH-PROD-1'`).run();
  const t = lerConciliacao(fila, ['documentos', 'estoque'], 1);
  assert.deepEqual(t.grupos.map((g) => [g.codigo, g.total, g.itens.length, g.itens[0]!.conhecido]), [['ITENS_DIFERENTES', 1, 1, true], ['FALTA_NO_WMS', 1, 1, false], ['ESTOQUE_DIFERENTE', 2, 1, true]]);
  assert.match(t.grupos[0]!.itens[0]!.detalhe, /^Produto 1: WMS 8, Winthor 10$/);
  assert.deepEqual([t.documentos!.diferencas, t.estoque!.diferencas, fila.diferencasAbertas(['documentos', 'estoque'])], [2, 2, 4]);
  const p = planilhaConciliacao(fila, ['documentos', 'estoque']);
  assert.ok(p.startsWith('\uFEFFDiferença;Tipo;Número;Detalhe;Winthor;WMS;Winthor menos WMS;Desde;O que fazer\r\n'));
  assert.match(p, /Estoque diferente;Produto;1;'=1\+1;10;7,5;2,5;/);
  assert.equal(p.trim().split('\r\n').length, 5);
  assert.deepEqual(lerConciliacao(fila, ['documentos'], 9).grupos.map((g) => g.codigo), ['ITENS_DIFERENTES', 'FALTA_NO_WMS']);
  assert.equal(lerConciliacao(fila, [], 9).documentos, null);
});

test('horário de trabalho: dentro, fora e passando da meia-noite', () => {
  const as = (h: string) => new Date(`2027-02-10T${h}:00`);
  const dia = { ativo: true, inicio: '06:00', fim: '20:00', intervaloForaMin: 15 };
  assert.deepEqual(['05:59', '06:00', '19:59', '20:00'].map((h) => dentroDoExpediente(dia, as(h))), [false, true, true, false]);
  const noite = { ...dia, inicio: '20:00', fim: '05:00' };
  assert.deepEqual(['19:59', '23:00', '04:59', '05:00'].map((h) => dentroDoExpediente(noite, as(h))), [false, true, true, false]);
  assert.equal(dentroDoExpediente({ ...dia, ativo: false }, as('03:00')), true);
  assert.throws(() => validarConfig({ ...bruto(), expediente: { ativo: true, inicio: '08:00', fim: '08:00' } }, '/tmp/c'), /não podem ser iguais/);
});

test('fora do horário a rotina espera o intervalo maior, e "ler agora" continua valendo', async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'exp-'));
  const h = (min: number) => { const d = new Date(Date.now() + min * 60_000); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const c = validarConfig({ ...bruto(), fuso: Intl.DateTimeFormat().resolvedOptions().timeZone, modo: 'simulacao', expediente: { ativo: true, inicio: h(120), fim: h(180) } }, pasta);
  gravarSegredos(c.segredos.arquivo, { oracleSenha: 's', apiKey: 'k' }, { plataforma: 'linux' });
  let vezes = 0;
  const k = montarConector(c, { abrirOracle: async () => winthor, tarefas: [{ nome: 'curta', intervaloMs: 20, async executar() { vezes++; } }] });
  try {
    k.iniciar();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(vezes, 1, 'só a leitura da partida');
    k.rodarRotina('curta');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(vezes, 2);
  } finally { await k.parar(); rmSync(pasta, { recursive: true, force: true }); }
});
