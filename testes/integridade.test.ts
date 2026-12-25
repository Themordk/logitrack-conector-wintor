/**
 * Nada pela metade: o documento vai inteiro ou não vai, e só é concluído depois de conferido
 * item a item no WMS. Cada teste aqui nasceu de uma falha real da versão 0.4.1.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { validarConfig, type ConfigConector } from '../motor/config.js';
import { Despachante } from '../motor/envio/despachante.js';
import { ErroTransporte, HttpTransporte, type RequisicaoHttp } from '../motor/envio/transporte.js';
import { Fila } from '../motor/fila/fila.js';
import type { LeitorErp, Linha } from '../motor/fonte.js';
import { loggerSilencioso } from '../motor/log.js';
import { criarPosDocumento } from '../winthor/leitores/marcacao.js';
import { lerNfEntrada, lerPedidos } from '../winthor/leitores/movimentos.js';
import { GatewayFalso } from './gateway-falso.js';
import { WinthorFalso, type NfW } from './winthor-falso.js';

let gw: GatewayFalso;
let fila: Fila;
let transporte: HttpTransporte;
let winthor: WinthorFalso;
const relogio = { agora: 0, fn: () => relogio.agora };
const PRODUTOS = 3000;

function config(mov: Record<string, unknown> = {}): ConfigConector {
  return validarConfig({
    api: { urlBase: 'http://127.0.0.1:1' }, oracle: { connectString: 'x:1521/X', usuario: 'U', schema: 'WINTHOR', filial: '1' },
    movimentos: { ativo: true, dataCorte: '2027-02-01', estabilidadeNfSeg: 0, ...mov },
  }, '/tmp/conector');
}

beforeEach(async () => {
  gw = new GatewayFalso();
  await gw.iniciar();
  relogio.agora = Date.now();
  fila = new Fila(':memory:', { relogio: relogio.fn, aleatorio: () => 1 });
  transporte = new HttpTransporte(gw.url, gw.apiKey, 5_000, null);
  winthor = new WinthorFalso();
  const cadastros: [string, string, string][] = [
    ['parceiros', 'parceiro', 'WTH-CLI-11'], ['parceiros', 'parceiro', 'WTH-INTERNO'], ['parceiros', 'parceiro', 'WTH-FORN-5'], ['rotas', 'rota', 'WTH-ROTA-1'],
    ['tipos-saida', 'tipo_saida', 'WTH-TS-VENDA'], ['tipos-saida', 'tipo_saida', 'WTH-TS-REQ'], ['tipos-entrada', 'tipo_entrada', 'WTH-TE-E'],
    ...Array.from({ length: PRODUTOS }, (_, n): [string, string, string] => ['produtos', 'produto', `WTH-PROD-${n + 1}`]),
  ];
  const ins = fila.db.prepare(`INSERT INTO registro (entidade, chave, codigo_erp, hash, id_logitrack, enviado_em) VALUES (?, ?, ?, 'h', ?, 0)`);
  fila.emTransacao(() => {
    for (const [seg, ent, cod] of cadastros) {
      if (!gw.gravados.has(seg)) gw.gravados.set(seg, new Map());
      gw.gravados.get(seg)!.set(cod, `id-${cod}`);
      ins.run(ent, cod, cod, `id-${cod}`);
    }
  });
});

afterEach(async () => {
  await transporte.fechar();
  fila.fechar();
  await gw.parar();
});

const ctx = (cfg = config()) => ({ fila, oracle: winthor, log: loggerSilencioso, cfg });
function despachante(cfg = config()) {
  const d = new Despachante({ fila, transporte, log: loggerSilencioso, relogio: relogio.fn });
  const pos = criarPosDocumento({ fila, transporte, oracle: () => winthor, log: loggerSilencioso, cfg });
  d.definirPosProcessador('documento_saida', pos);
  d.definirPosProcessador('documento_entrada', pos);
  return d;
}
const itens = (n: number, q = 2) => Array.from({ length: n }, (_, k) => ({ codprod: k + 1, qt: q + (k % 7) }));
function nf(numero: number, n: number): NfW {
  const x: NfW = { numtransent: numero, numnota: numero, codfornec: 5, codoper: 'E', itens: itens(n) };
  winthor.nfs.set(numero, x);
  return x;
}
const notaNoWms = (n: number) => gw.documento('documentos-entrada', `WTH-NFE-${n}`);
const mensagem = (n: number) => fila.ultimaMensagem('documento_entrada', `WTH-NFE-${n}`)!;
const pendencias = () => fila.listarPendencias().map((p) => p.codigo);
const nfsEnviadas = () => gw.posts().filter((p) => p.caminho.includes('documentos-entrada'));

/** Intercepta as consultas de itens. */
function mexerNosItens(fn: (linhas: Linha[], vez: number) => Linha[]): void {
  const original = winthor.consultar.bind(winthor);
  let vez = 0;
  winthor.consultar = (async (sql: string, b: Record<string, unknown>) => {
    const r = await original(sql, b);
    return /_ITEM/.test(sql) ? fn(r, ++vez) : r;
  }) as typeof winthor.consultar;
}

test('leitura parcial: o Oracle devolve 80 de 120 itens e nada é enviado; quando volta inteiro, vai e a pendência some', async () => {
  nf(1, 120);
  let parcial = true;
  mexerNosItens((l) => (parcial ? l.slice(0, 80) : l));
  const c = await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  assert.equal(c.retidos, 1);
  assert.equal(nfsEnviadas().length, 0);
  assert.deepEqual(pendencias(), ['LEITURA_INCOMPLETA']);
  assert.match(fila.listarPendencias()[0]!.mensagem, /informa 120 item\(ns\) e a leitura trouxe 80/);

  parcial = false;
  await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  assert.equal(notaNoWms(1)!.itens.length, 120);
  assert.deepEqual(pendencias(), []);
  assert.ok(mensagem(1).conferido_em, 'conferida no WMS');
});

test('leitura parcial passageira: a segunda leitura, na hora, resolve sem incomodar ninguém', async () => {
  nf(1, 120);
  winthor.pedido({ numero: 50, itens: itens(20) });
  mexerNosItens((l, vez) => (vez === 1 ? l.slice(0, -1) : l));
  await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  assert.equal(notaNoWms(1)!.itens.length, 120);
  assert.deepEqual(pendencias(), []);
});

test('leitura parcial de pedido: não é enviado nem marcado no Winthor', async () => {
  const p = winthor.pedido({ numero: 60, itens: itens(20) });
  mexerNosItens((l) => l.slice(0, 19));
  await lerPedidos(ctx());
  await despachante().processarAteOcioso();
  assert.equal(gw.documento('documentos-saida', 'WTH-PED-60'), undefined);
  assert.equal(p.localizacao, null);
  assert.deepEqual(pendencias(), ['LEITURA_INCOMPLETA']);
});

test('mesma quantidade de linhas e valor diferente do cabeçalho: também é leitura incompleta', async () => {
  nf(1, 10);
  mexerNosItens((l) => l.map((x, i) => (i === 0 ? { ...x, VALOR_TOTAL: 999 } : x)));
  await lerNfEntrada(ctx());
  assert.deepEqual(pendencias(), ['LEITURA_INCOMPLETA']);
  assert.match(fila.listarPendencias()[0]!.mensagem, /não bate com o do cabeçalho/);
});

test('cabeçalho e itens são lidos na mesma foto do banco', async () => {
  nf(1, 5);
  winthor.pedido({ numero: 1, itens: itens(3) });
  const fotos: string[][] = [];
  const foto = async <T>(fn: (l: LeitorErp) => Promise<T>): Promise<T> => {
    const vistas: string[] = [];
    fotos.push(vistas);
    return fn({ consultar: ((sql: string, b?: Record<string, unknown>) => { vistas.push(/WMS_CLT_\w+/.exec(sql)![0]); return winthor.consultar(sql, b); }) as LeitorErp['consultar'] });
  };
  await lerNfEntrada({ ...ctx(), oracle: Object.assign(Object.create(winthor), { naMesmaFoto: foto }) });
  await lerPedidos({ ...ctx(), oracle: Object.assign(Object.create(winthor), { naMesmaFoto: foto }) });
  assert.deepEqual(fotos, [['WMS_CLT_NFENT', 'WMS_CLT_NFENT_ITEM'], ['WMS_CLT_PEDIDOS', 'WMS_CLT_PEDIDOS_ITEM']]);
});

test('nota estável: só sai depois de vir igual em duas leituras com 2 minutos entre elas', async () => {
  const cfg = config({ estabilidadeNfSeg: 120 });
  const n = nf(1, 3);
  const ler = async () => { const c = await lerNfEntrada(ctx(cfg)); await despachante(cfg).processarAteOcioso(); return c; };
  assert.equal((await ler()).emObservacao, 1);
  relogio.agora += 60_000;
  assert.equal((await ler()).emObservacao, 1, 'cedo demais');
  n.itens.push({ codprod: 9, qt: 5 }); // ainda digitando
  relogio.agora += 70_000;
  assert.equal((await ler()).emObservacao, 1, 'mudou: recomeça a contagem');
  assert.equal(nfsEnviadas().length, 0);
  relogio.agora += 121_000;
  assert.equal((await ler()).novos, 1);
  assert.equal(notaNoWms(1)!.itens.length, 4);
  assert.equal(fila.totalEmObservacao(), 0);
  relogio.agora += 121_000;
  assert.equal((await ler()).semMudanca, 1, 'depois de enviada não volta a ser observada');
});

test('resposta do WMS perdida e nota alterada antes do reenvio: a diferença vira pendência', async () => {
  const n = nf(2, 100);
  const enviar = transporte.enviar.bind(transporte);
  let perder = true;
  transporte.enviar = async (r: RequisicaoHttp) => {
    const x = await enviar(r);
    if (perder && r.metodo === 'POST') {
      perder = false;
      throw new ErroTransporte('tempo_esgotado', 'resposta perdida');
    }
    return x;
  };
  await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  n.itens.push({ codprod: 150, qt: 9 });
  n.itens[0]!.qt = 99;
  await lerNfEntrada(ctx());
  relogio.agora += 3_600_000;
  await despachante().processarAteOcioso();
  assert.equal(notaNoWms(2)!.itens.length, 100, 'o WMS ficou com a versão antiga');
  assert.deepEqual(pendencias(), ['DOCUMENTO_DIVERGENTE_NO_WMS']);
  assert.match(fila.listarPendencias()[0]!.mensagem, /WTH-PROD-1: enviado 99, WMS 2/);
  assert.equal(mensagem(2).conferido_em, null);
});

test('o WMS grava só parte da nota: não é aceita como entregue; corrigida lá, a reavaliação confere', async () => {
  nf(3, 100);
  gw.antesDoGet.push((d) => ({ itens: d.itens.slice(0, 90) }));
  await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  assert.deepEqual(pendencias(), ['DOCUMENTO_DIVERGENTE_NO_WMS']);
  assert.equal(fila.reavaliarPos({ chave: 'WTH-NFE-3', usuario: 'teste' }), 1);
  await despachante().processarAteOcioso();
  assert.deepEqual(pendencias(), []);
  assert.ok(mensagem(3).conferido_em);
});

test('nota com produto que o conector não sabe traduzir: confere pelas quantidades; diferente, avisa', async () => {
  nf(4, 5);
  fila.db.exec(`UPDATE registro SET id_logitrack = NULL WHERE chave IN ('WTH-PROD-2', 'WTH-PROD-3')`);
  await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  assert.ok(mensagem(4).conferido_em);
  nf(5, 5);
  gw.antesDoGet.push((d) => ({ itens: d.itens.map((i) => (i.codigo_erp_produto === 'WTH-PROD-3' ? { ...i, quantidade: 77 } : i)) }));
  await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  assert.deepEqual(pendencias(), ['DOCUMENTO_DIVERGENTE_NO_WMS']);
});

test('documento recusado por tamanho (413): uma nova tentativa e depois pendência, sem laço', async () => {
  nf(6, 100);
  for (let k = 0; k < 400; k++) gw.roteiro.push({ status: 413 });
  await lerNfEntrada(ctx());
  const d = despachante();
  await d.processarAteOcioso(3_000);
  assert.equal(gw.posts().length, 1);
  assert.equal(mensagem(6).estado, 'RETENTATIVA');
  relogio.agora += 60_000;
  await d.processarAteOcioso(3_000);
  assert.equal(gw.posts().length, 2);
  assert.equal(mensagem(6).estado, 'QUARENTENA');
  assert.equal(mensagem(6).erro_codigo, 'DOCUMENTO_GRANDE_DEMAIS');
});

test('lote recusado por tamanho: diminui o lote até caber e entrega tudo', async () => {
  for (let k = 1; k <= 8; k++) nf(k, 10);
  gw.roteiro.push({ status: 413 }, { status: 413 });
  await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  for (let k = 1; k <= 8; k++) assert.ok(notaNoWms(k), `nota ${k}`);
  assert.deepEqual(pendencias(), []);
});

test('três dias sem internet: nada vai para a quarentena e tudo chega quando volta', async () => {
  for (let k = 1; k <= 12; k++) nf(k, 5);
  await lerNfEntrada(ctx());
  const enviar = transporte.enviar.bind(transporte);
  let semRede = true;
  transporte.enviar = async (r) => {
    if (semRede) throw new ErroTransporte('rede', 'sem rede');
    return enviar(r);
  };
  const d = despachante();
  for (let h = 0; h < 72 * 6; h++) {
    await d.processarAteOcioso();
    relogio.agora += 600_000;
  }
  assert.equal(fila.listarQuarentena().length, 0);
  semRede = false;
  for (let k = 0; k < 5; k++) {
    await d.processarAteOcioso();
    relogio.agora += 600_000;
  }
  for (let k = 1; k <= 12; k++) assert.ok(mensagem(k).conferido_em, `nota ${k}`);
});

test('item que falha com o WMS no ar para depois do prazo, em vez de tentar para sempre', () => {
  fila.enfileirar({ entidade: 'rota', codigoErp: 'RUIM', payload: { codigo_erp: 'RUIM' } });
  let estado = '';
  for (let k = 0; k < 400 && estado !== 'QUARENTENA'; k++) {
    fila.enfileirar({ entidade: 'grupo', codigoErp: `G${k}`, payload: { codigo_erp: `G${k}` } });
    const [bom] = fila.reservarLote('grupo', 'upsert', 1);
    fila.marcarEnviado(bom!.id, { statusResposta: 'created', requestId: 'r' });
    const m = fila.reservarLote('rota', 'upsert', 1)[0];
    if (m) estado = fila.marcarRetentativa(m.id, { codigo: 'TEMPO_ESGOTADO', mensagem: 'sem resposta' });
    relogio.agora += 600_000;
  }
  assert.equal(estado, 'QUARENTENA');
});

test('conteúdo estragado de um item não segura o lote; a próxima leitura traz o registro de volta', async () => {
  nf(1, 3);
  nf(2, 3);
  await lerNfEntrada(ctx());
  fila.db.exec(`UPDATE mensagem SET payload = '{estragado' WHERE chave = 'WTH-NFE-1'`);
  await despachante().processarAteOcioso();
  assert.ok(notaNoWms(2));
  assert.equal(mensagem(1).erro_codigo, 'CONTEUDO_ILEGIVEL');
  await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  assert.ok(notaNoWms(1));
});

for (const n of [150, 300, 1000, 3000]) {
  test(`nota de ${n} itens: todos os itens e quantidades iguais nos dois sistemas`, async () => {
    const x = nf(9, n);
    await lerNfEntrada(ctx());
    await despachante().processarAteOcioso();
    const w = new Map(notaNoWms(9)!.itens.map((i) => [i.codigo_erp_produto, i.quantidade]));
    assert.equal(w.size, n);
    for (const i of x.itens) assert.equal(w.get(`WTH-PROD-${i.codprod}`), i.qt);
    assert.ok(mensagem(9).conferido_em);
    assert.deepEqual(pendencias(), []);
  });
}

test('nota acima do que a consulta do WMS mostra: sem a contagem gravada, não é dada como conferida', async () => {
  nf(9, 1500);
  await lerNfEntrada(ctx());
  await despachante().processarAteOcioso();
  assert.ok(mensagem(9).conferido_em);
  fila.db.exec(`UPDATE mensagem SET itens_gravados = 1400, pos_pendente = 1, conferido_em = NULL WHERE chave = 'WTH-NFE-9'`);
  await despachante().processarAteOcioso();
  assert.deepEqual(pendencias(), ['DOCUMENTO_DIVERGENTE_NO_WMS']);
});

test('300 pedidos e 50 notas grandes de uma vez, com 1 em cada 4 respostas perdida ou com erro: nenhum faltando, repetido ou pela metade', async () => {
  for (let k = 1; k <= 300; k++) winthor.pedido({ numero: k, itens: itens(1 + (k % 30)) });
  for (let k = 1; k <= 50; k++) nf(1000 + k, 150);
  const enviar = transporte.enviar.bind(transporte);
  let c = 0;
  transporte.enviar = async (r) => {
    if (r.metodo !== 'POST') return enviar(r);
    c++;
    if (c % 8 === 3) throw new ErroTransporte('rede', 'sem rede');
    const x = await enviar(r);
    if (c % 8 === 6) throw new ErroTransporte('tempo_esgotado', 'resposta perdida');
    return x;
  };
  await lerPedidos(ctx());
  await lerNfEntrada(ctx());
  const d = despachante();
  for (let k = 0; k < 60; k++) {
    await d.processarAteOcioso();
    relogio.agora += 600_000;
  }
  for (const n of winthor.nfs.values()) {
    assert.equal(notaNoWms(n.numtransent)?.itens.length, 150);
    assert.ok(mensagem(n.numtransent).conferido_em);
  }
  for (const p of winthor.pedidos.values()) assert.equal(p.localizacao, 'WMS', `pedido ${p.numero} conferido e marcado`);
  assert.equal(gw.ordemGravacao.filter((x) => x.startsWith('documentos')).length, 350, 'cada documento gravado uma vez');
  assert.deepEqual(pendencias(), []);
});
