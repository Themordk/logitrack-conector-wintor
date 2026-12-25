/**
 * O conector contra um Oracle de verdade (contêiner no GitHub), com o usuário e as permissões
 * do script 04 — nunca o SYSTEM. Roda com ORACLE_TESTE e ORACLE_TESTE_SENHA definidos.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type oracledb from 'oracledb';
import { validarConfig } from '../../motor/config.js';
import { Despachante } from '../../motor/envio/despachante.js';
import { HttpTransporte } from '../../motor/envio/transporte.js';
import { Fila } from '../../motor/fila/fila.js';
import { aplicarFuso } from '../../motor/fuso.js';
import { loggerSilencioso } from '../../motor/log.js';
import { executarDiagnostico } from '../../winthor/diagnostico.js';
import { conciliarDocumentos, conciliarEstoque } from '../../winthor/conciliacao.js';
import { lerCadastros } from '../../winthor/leitores/cadastros.js';
import { criarPosDocumento } from '../../winthor/leitores/marcacao.js';
import { acompanharPedidos, lerNfEntrada, lerPedidos } from '../../winthor/leitores/movimentos.js';
import { lerNotasSaida } from '../../winthor/leitores/nota-saida.js';
import { FonteOracle } from '../../winthor/oracle/fonte.js';
import { testarOracle, testarViews } from '../../programa/assistente.js';
import { VIEWS } from '../../winthor/oracle/views.js';
import { chaveNfe, GatewayFalso } from '../gateway-falso.js';
import { aplicarScripts, comandos, CONEXAO, criarWinthorFicticio, ESQUEMA, FILIAL, inserir, script, SENHA_CONECTOR } from './banco.js';

const PRODUTOS = 1200;
let dba: oracledb.Connection;
let fonte: FonteOracle;
let gw: GatewayFalso;
let fila: Fila;
let transporte: HttpTransporte;

const cfg = validarConfig({
  api: { urlBase: 'http://127.0.0.1:1' },
  oracle: { connectString: CONEXAO || 'x', usuario: 'LOGITRACK_CONECTOR', schema: ESQUEMA, filial: FILIAL },
  movimentos: { ativo: true, dataCorte: '2020-01-01', estabilidadeNfSeg: 0 },
}, '/tmp/conector-oracle');

const hoje = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); };
const linhas = async (sql: string, b: Record<string, unknown> = {}) =>
  ((await dba.execute(sql, b as oracledb.BindParameters, { outFormat: 4002 })).rows ?? []) as Record<string, any>[];
const ctx = () => ({ fila, oracle: fonte, log: loggerSilencioso, cfg });
async function enviar(): Promise<void> {
  const d = new Despachante({ fila, transporte, log: loggerSilencioso });
  const pos = criarPosDocumento({ fila, transporte, oracle: () => fonte, log: loggerSilencioso, cfg });
  d.definirPosProcessador('documento_saida', pos);
  d.definirPosProcessador('documento_entrada', pos);
  await d.processarAteOcioso(120_000);
}
async function pedido(numped: number, itens: [number, number][], extra: Record<string, unknown> = {}): Promise<void> {
  await inserir(dba, 'PCPEDC', [{
    NUMPED: numped, CODFILIAL: FILIAL, CODCLI: 11, CODUSUR: 1, NUMCAR: 0, ORIGEMPED: 'T', DATA: hoje(), VLTOTAL: 10, CODPRACA: 1,
    POSICAO: 'L', TIPOVENDA: 'VV', CONDVENDA: 10, ...extra,
  }]);
  await inserir(dba, 'PCPEDI', itens.map(([CODPROD, QT], i) => ({ NUMPED: numped, NUMSEQ: i + 1, CODPROD, QT, PVENDA: 1.5 })));
  await dba.commit();
}
async function nota(num: number, itens: [number, number][]): Promise<void> {
  await inserir(dba, 'PCNFENT', [{ NUMTRANSENT: num, NUMNOTA: num, SERIE: '1', ESPECIE: 'NF', DTEMISSAO: hoje(), DTENT: hoje(), CODFORNEC: 5, VLTOTAL: 1, CODFILIAL: FILIAL, CHAVENFE: '1'.repeat(44) }]);
  await inserir(dba, 'PCMOV', itens.map(([CODPROD, QT]) => ({ NUMTRANSENT: num, NUMNOTA: num, CODOPER: 'E', CODPROD, QT, PUNIT: 0.333333, UNIDADE: 'UN', CODFILIAL: FILIAL })));
  await dba.commit();
}

before(async () => {
  assert.ok(CONEXAO, 'defina ORACLE_TESTE (ex.: localhost:1521/FREEPDB1)');
  aplicarFuso(cfg.fuso);
  dba = await criarWinthorFicticio();

  // O script 01 não pode acusar coluna faltando no banco que ele mesmo descreve.
  const conferencia = comandos(script('01_precheck_colunas.sql')).find((s) => s.startsWith('WITH esperado'))!;
  assert.deepEqual(await linhas(conferencia), []);
  await aplicarScripts(dba);

  await inserir(dba, 'PCCIDADE', [{ CODIBGE: 2304400, NOMECIDADE: 'CIDADE TESTE', UF: 'CE' }]);
  await inserir(dba, 'PCROTAEXP', [{ CODROTA: 7, DESCRICAO: 'ROTA SETE' }]);
  await inserir(dba, 'PCPRACA', [{ CODPRACA: 1, PRACA: 'CENTRO', ROTA: 7 }]);
  await inserir(dba, 'PCDEPTO', [{ CODEPTO: 1, DESCRICAO: 'GERAL' }]);
  await inserir(dba, 'PCMARCA', [{ CODMARCA: 1, MARCA: 'MARCA X' }]);
  await inserir(dba, 'PCUSUARI', [{ CODUSUR: 1, NOME: 'VENDEDOR UM' }]);
  await inserir(dba, 'PCEMPR', [{ MATRICULA: 1, NOME: 'FUNCIONARIO UM' }]);
  await inserir(dba, 'PCFILIAL', [{ CODIGO: FILIAL, RAZAOSOCIAL: 'EMPRESA TESTE', FANTASIA: 'TESTE', CGC: '11222333000181', ENDERECO: 'RUA A', NUMERO: '1', BAIRRO: 'B', CEP: '60000000', CODMUN: 2304400 }]);
  await inserir(dba, 'PCFORNEC', [{ CODFORNEC: 5, FORNECEDOR: 'FORNECEDOR CINCO', FANTASIA: 'CINCO', TIPOPESSOA: 'J', CGC: '11222333000262', ENDER: 'RUA B', BAIRRO: 'B', CODMUNICIPIO: 2304400, CEP: '60000000' }]);
  await inserir(dba, 'PCCLIENT', [{ CODCLI: 11, CLIENTE: 'CLIENTE ONZE', FANTASIA: 'ONZE', TIPOFJ: 'J', CGCENT: '11222333000343', ENDERENT: 'RUA C', NUMEROENT: '10', BAIRROENT: 'B', CEPENT: '60000000', CODMUNICIPIO: 2304400, CODPRACA: 1 }]);
  await inserir(dba, 'PCPRODUT', Array.from({ length: PRODUTOS }, (_, i) => ({
    CODPROD: i + 1, DESCRICAO: `PRODUTO ${i + 1}`, CODMARCA: 1, CODFAB: `F${i + 1}`, CODEPTO: 1, CODFORNEC: 5, NBM: '12345678', PESOBRUTO: 1.2, PESOLIQ: 1,
    UNIDADE: 'UN', EMBALAGEM: 'UN', QTUNIT: 1, CODAUXILIAR: 7890000000000 + i, CODAUXILIAR2: 17890000000000 + i, UNIDADEMASTER: 'CX', EMBALAGEMMASTER: 'CX 12', QTUNITCX: 12,
  })));
  await dba.commit();

  fonte = await FonteOracle.abrir(cfg.oracle, SENHA_CONECTOR, loggerSilencioso);
  gw = new GatewayFalso();
  await gw.iniciar();
  fila = new Fila(':memory:');
  transporte = new HttpTransporte(gw.url, gw.apiKey, 30_000, null);
});

after(async () => {
  await transporte?.fechar();
  await gw?.parar();
  fila?.fechar();
  await fonte?.fechar();
  await dba?.close();
});

test('diagnóstico: views, colunas e permissões conferem com o usuário do conector', async () => {
  const itens = await executarDiagnostico(cfg, { lerSegredos: () => ({ oracleSenha: SENHA_CONECTOR, apiKey: gw.apiKey }), criarTransporte: () => new HttpTransporte(gw.url, gw.apiKey, 5_000, null) });
  const ruins = itens.filter((i) => ['Oracle', 'Views', 'LogiTrack'].includes(i.grupo) && i.situacao !== 'OK');
  assert.deepEqual(ruins, []);
  assert.equal(itens.filter((i) => i.grupo === 'Views').length, 15);
});

test('assistente: conecta, acha o esquema, confere as views e aponta o campo e a view que faltam', async () => {
  const [servidor, porta, servico] = CONEXAO.split(/[:/]/) as [string, string, string];
  const dados = { servidor, porta: Number(porta), servico, usuario: 'LOGITRACK_CONECTOR', senha: '', modoThick: false, libDir: '' };
  const errada = await testarOracle(dados, 'senha-errada');
  assert.equal(errada.codigo, 'SENHA', errada.mensagem);
  const semServico = await testarOracle({ ...dados, servico: 'NAOEXISTE' }, SENHA_CONECTOR);
  assert.equal(semServico.codigo, 'SERVICO', semServico.mensagem);
  const r = await testarOracle(dados, SENHA_CONECTOR);
  assert.equal(r.conectado, true, r.mensagem);
  assert.deepEqual(r.esquemas!.map((e) => [e.nome, e.temViews]), [[ESQUEMA, true]]);

  const inteiras = await testarViews(cfg.oracle, SENHA_CONECTOR);
  assert.deepEqual(inteiras.views.filter((v) => v.situacao !== 'ok' || v.extrasFaltando.length), []);
  assert.equal(inteiras.filialDasViews, FILIAL);
  assert.equal(inteiras.podeMarcar, true, inteiras.mensagemMarcacao);

  // A TI recriou uma view sem um campo, com outro do tipo errado, e tirou a permissão de outra.
  const rotas = (await linhas(`SELECT text FROM all_views WHERE owner = '${ESQUEMA}' AND view_name = 'WMS_CLT_ROTAS'`))[0]!.TEXT;
  const notas = (await linhas(`SELECT text FROM all_views WHERE owner = '${ESQUEMA}' AND view_name = 'WMS_CLT_NFENT'`))[0]!.TEXT;
  const campos = VIEWS.find((v) => v.nome === 'WMS_CLT_NFENT')!;
  const outros = [...Object.keys(campos.campos), ...Object.keys(campos.extras)].filter((c) => !['DATA_ENTRADA', 'DATA_EMISSAO'].includes(c));
  try {
    await dba.execute(`CREATE OR REPLACE VIEW ${ESQUEMA}.WMS_CLT_ROTAS AS SELECT codigo_erp, codrota, descricao FROM (${rotas})`);
    await dba.execute(`CREATE OR REPLACE VIEW ${ESQUEMA}.WMS_CLT_NFENT AS SELECT ${outros.join(', ')}, data_emissao, TO_CHAR(data_entrada) AS data_entrada FROM (${notas})`);
    await dba.execute(`REVOKE SELECT ON ${ESQUEMA}.WMS_CLT_GRUPOS FROM logitrack_conector`);
    const c = await testarViews(cfg.oracle, SENHA_CONECTOR);
    const v = (n: string) => c.views.find((x) => x.nome === `WMS_CLT_${n}`)!;
    assert.equal(c.pronta, false);
    assert.deepEqual(v('ROTAS').campos.map((x) => [x.nome, x.problema]), [['ATIVO', 'falta']]);
    assert.deepEqual(v('NFENT').campos.map((x) => [x.nome, x.problema]), [['DATA_ENTRADA', 'tipo']]);
    assert.equal(v('GRUPOS').situacao, 'falta');
    assert.equal(c.views.filter((x) => x.situacao === 'ok').length, 11);
  } finally {
    await dba.execute(`CREATE OR REPLACE VIEW ${ESQUEMA}.WMS_CLT_ROTAS AS ${rotas}`);
    await dba.execute(`CREATE OR REPLACE VIEW ${ESQUEMA}.WMS_CLT_NFENT AS ${notas}`);
    await dba.execute(`GRANT SELECT ON ${ESQUEMA}.WMS_CLT_GRUPOS TO logitrack_conector`);
  }
  assert.equal((await testarViews(cfg.oracle, SENHA_CONECTOR)).pronta, true);
});

test('cadastros: tudo do Winthor chega ao WMS, com caixa e cidade', async () => {
  const rel = await lerCadastros(ctx());
  await enviar();
  assert.equal(rel.produto?.lidos, PRODUTOS);
  assert.equal(new Set(gw.ordemGravacao.filter((x) => x.startsWith('produtos:'))).size, PRODUTOS);
  assert.deepEqual(gw.vinculosPerdidos, []);
  const produto = fila.ultimaMensagem('produto', 'WTH-PROD-1')!;
  const p = JSON.parse(produto.payload!);
  assert.deepEqual(p.embalagens.map((e: any) => [e.ean, e.fator]).sort(), [['17890000000000', 12], ['7890000000000', 1]]);
  assert.equal(JSON.parse(fila.ultimaMensagem('parceiro', 'WTH-CLI-11')!.payload!).cidade, 'CIDADE TESTE');
  assert.equal(fila.listarQuarentena().length, 0);
});

test('pedido: conferido no WMS e marcado no Winthor; a data é a da filial', async () => {
  await pedido(100, [[1, 10], [2, 5], [1, 2]]);
  await lerPedidos(ctx());
  await enviar();
  assert.deepEqual(gw.documento('documentos-saida', 'WTH-PED-100')!.itens, [
    { codigo_erp_produto: 'WTH-PROD-1', codigo_erp: '1-1', quantidade: 10 }, { codigo_erp_produto: 'WTH-PROD-2', codigo_erp: '2-2', quantidade: 5 },
    { codigo_erp_produto: 'WTH-PROD-1', codigo_erp: '1-3', quantidade: 2 },
  ]);
  const [c] = await linhas(`SELECT LOCALIZACAOPEDIDO, DTWMS FROM ${ESQUEMA}.PCPEDC WHERE NUMPED = 100`);
  assert.equal(c!.LOCALIZACAOPEDIDO, 'WMS');
  assert.ok(c!.DTWMS instanceof Date);
  const enviado = JSON.parse(fila.ultimaMensagem('documento_saida', 'WTH-PED-100')!.payload!);
  assert.equal(enviado.data_emissao, hoje().toISOString());
  assert.match(enviado.data_emissao, /T03:00:00\.000Z$/);
  assert.equal(enviado.rota_codigo_erp, 'WTH-ROTA-7');
  assert.equal((await lerPedidos(ctx())).lidos, 0, 'marcado, sai da lista de pendentes');
});

test('outra filial, outro tipo de venda e pedido cancelado não vão', async () => {
  await pedido(201, [[1, 1]], { CODFILIAL: '9' });
  await pedido(202, [[1, 1]], { TIPOVENDA: 'BN' });
  await pedido(203, [[1, 1]], { DTCANCEL: hoje() });
  await pedido(204, [[1, 1]], { POSICAO: 'B' });
  assert.equal((await lerPedidos(ctx())).lidos, 0);
});

test('nota de 1.200 itens, com linhas repetidas: igual nos dois sistemas', async () => {
  await nota(500, [...Array.from({ length: PRODUTOS }, (_, i): [number, number] => [i + 1, 1 + (i % 9)]), [1, 4]]);
  await lerNfEntrada(ctx());
  await enviar();
  assert.deepEqual(fila.listarPendencias(), []);
  const w = new Map(gw.documento('documentos-entrada', 'WTH-NFE-500')!.itens.map((i) => [i.codigo_erp_produto, i.quantidade]));
  assert.equal(w.size, PRODUTOS);
  assert.equal(w.get('WTH-PROD-1'), 5);
  assert.ok(fila.ultimaMensagem('documento_entrada', 'WTH-NFE-500')!.conferido_em);

  // Sem mudança, os 1.200 itens não são lidos de novo; mudou uma quantidade, são.
  const lidas = async () => {
    const sqls: string[] = [];
    const espia = new Proxy(fonte, { get: (o, k) => {
      const v = Reflect.get(o, k);
      if (typeof v !== 'function') return v;
      return (...a: unknown[]) => (k === 'naMesmaFoto' ? v.call(o, (l: { consultar: (s: string, b: unknown) => unknown }) => (a[0] as (x: unknown) => unknown)({ consultar: (s: string, b: unknown) => { sqls.push(s); return l.consultar(s, b); } })) : (typeof a[0] === 'string' && sqls.push(a[0]), v.apply(o, a)));
    } });
    await lerNfEntrada({ ...ctx(), oracle: espia as typeof fonte });
    return sqls.filter((s) => s.includes('NFENT_ITEM')).length > 0;
  };
  await lidas();
  assert.equal(await lidas(), false);
  await dba.execute(`UPDATE ${ESQUEMA}.PCMOV SET QT = QT + 1 WHERE NUMTRANSENT = 500 AND CODPROD = 7`);
  await dba.commit();
  assert.equal(await lidas(), true);
  assert.deepEqual(fila.listarPendencias().map((x) => x.codigo), ['DOCUMENTO_ALTERADO_APOS_ENVIO']);
  await dba.execute(`UPDATE ${ESQUEMA}.PCMOV SET QT = QT - 1 WHERE NUMTRANSENT = 500 AND CODPROD = 7`);
  await dba.commit();
  assert.equal(await lidas(), true);
  assert.deepEqual(fila.listarPendencias(), []);
});

test('mesma foto: item gravado por outra pessoa no meio da leitura não aparece pela metade', async () => {
  await nota(600, [[1, 1], [2, 2]]);
  const visto = await fonte.naMesmaFoto(async (l) => {
    const [cab] = await l.consultar(`SELECT QTD_ITENS FROM ${ESQUEMA}.WMS_CLT_NFENT WHERE NUMTRANSENT = 600`);
    await inserir(dba, 'PCMOV', [{ NUMTRANSENT: 600, NUMNOTA: 600, CODOPER: 'E', CODPROD: 3, QT: 3, PUNIT: 1, UNIDADE: 'UN', CODFILIAL: FILIAL }]);
    await dba.commit();
    const itens = await l.consultar(`SELECT CODPROD FROM ${ESQUEMA}.WMS_CLT_NFENT_ITEM WHERE NUMTRANSENT = 600`);
    return [cab!.QTD_ITENS, itens.length];
  });
  assert.deepEqual(visto, [2, 2]);
});

test('pedido aberto por um usuário no Winthor: espera e tenta depois, sem travar ninguém', async () => {
  await pedido(300, [[1, 1]]);
  await dba.execute(`SELECT NUMPED FROM ${ESQUEMA}.PCPEDC WHERE NUMPED = 300 FOR UPDATE`);
  const r = await fonte.marcarPedidoConferido(300, () => null);
  assert.equal(r.resultado, 'ocupado');
  await dba.rollback();
  assert.equal((await fonte.marcarPedidoConferido(300, () => null)).resultado, 'marcado');
});

test('pedido já marcado e alterado no Winthor: cancela no WMS, reenvia a versão nova e, se cancelado depois, cancela', async () => {
  await pedido(400, [[1, 10], [1, 2]]);
  await lerPedidos(ctx());
  await enviar();
  await acompanharPedidos(ctx());
  await dba.execute(`UPDATE ${ESQUEMA}.PCPEDI SET QT = 7 WHERE NUMPED = 400 AND QT = 10`);
  await dba.commit();
  const antigo = gw.documento('documentos-saida', 'WTH-PED-400')!;
  assert.equal((await linhas(`SELECT LOCALIZACAOPEDIDO FROM ${ESQUEMA}.PCPEDC WHERE NUMPED = 400`))[0]!.LOCALIZACAOPEDIDO, 'WMS');
  assert.equal((await acompanharPedidos(ctx())).substituidos, 1);
  await enviar();
  assert.equal(antigo.status, 9);
  await acompanharPedidos(ctx());
  await enviar();
  const novo = gw.documento('documentos-saida', 'WTH-PED-400')!;
  assert.notEqual(novo.id, antigo.id);
  assert.deepEqual(novo.itens.map((i) => i.quantidade).sort(), [2, 7], 'as duas linhas do mesmo produto continuam separadas');
  assert.deepEqual(fila.listarPendencias(), []);
  assert.equal((await acompanharPedidos(ctx())).alteradosAposEnvio, 0);
  await dba.execute(`UPDATE ${ESQUEMA}.PCPEDC SET DTCANCEL = SYSDATE, POSICAO = 'C' WHERE NUMPED = 400`);
  await dba.commit();
  assert.equal((await acompanharPedidos(ctx())).cancelamentos, 1);
  await enviar();
  assert.equal(gw.documento('documentos-saida', 'WTH-PED-400')!.status, 9);
});

test('conciliação: acha o que falta, o que sobra e o que difere, e compara o estoque', async () => {
  const conc = { ...ctx(), transporte, consulta: { porSegundo: 5_000, esperaMs: 1 } };
  await pedido(500, [[1, 10], [2, 3]]);
  await pedido(501, [[1, 4]]);
  await pedido(502, [[3, 4]]);
  await nota(90500, [[1, 7]]);
  await lerPedidos(ctx());
  await lerNfEntrada(ctx());
  await enviar();
  await pedido(503, [[4, 1]], { POSICAO: 'F' });
  await conciliarDocumentos(conc);
  const achados = () => (fila.db.prepare(`SELECT chave || ':' || codigo AS x FROM conciliacao_item WHERE conciliacao_id = (SELECT MAX(id) FROM conciliacao) ORDER BY 1`).all() as { x: string }[]).map((l) => l.x);
  assert.deepEqual(achados().filter((x) => /-(50\d|90500):/.test(x)), ['WTH-PED-503:FALTA_NO_WMS']);

  await dba.execute(`UPDATE ${ESQUEMA}.PCPEDC SET DTCANCEL = SYSDATE, POSICAO = 'C' WHERE NUMPED = 501`);
  await dba.commit();
  gw.documento('documentos-saida', 'WTH-PED-502')!.itens[0]!.quantidade = 9;
  gw.documentos.get('documentos-entrada')!.delete('WTH-NFE-90500');
  await conciliarDocumentos(conc);
  assert.deepEqual(achados().filter((x) => /-(50\d|90500):/.test(x)), ['WTH-NFE-90500:FALTA_NO_WMS', 'WTH-PED-501:SO_NO_WMS', 'WTH-PED-502:ITENS_DIFERENTES', 'WTH-PED-503:FALTA_NO_WMS']);

  await inserir(dba, 'PCEST', [
    { CODFILIAL: FILIAL, CODPROD: 1, QTESTGER: 100, QTRESERV: 0, QTBLOQUEADA: 0 }, { CODFILIAL: FILIAL, CODPROD: 2, QTESTGER: 5.5, QTRESERV: 1, QTBLOQUEADA: 0 },
    { CODFILIAL: FILIAL, CODPROD: 3, QTESTGER: 0, QTRESERV: 0, QTBLOQUEADA: 0 }, { CODFILIAL: '99', CODPROD: 4, QTESTGER: 70, QTRESERV: 0, QTBLOQUEADA: 0 },
  ]);
  await dba.commit();
  gw.estoque = new Map([['WTH-PROD-1', 100], ['WTH-PROD-2', 5]]);
  assert.deepEqual(await conciliarEstoque(conc), { conferidos: 2, aCaminho: 0, diferencas: 1 });
  assert.deepEqual({ ...fila.db.prepare(`SELECT no_erp, no_wms FROM conciliacao_item WHERE chave = 'WTH-PROD-2'`).get() }, { no_erp: 5.5, no_wms: 5 });
});

test('nota de saída: vai ao WMS quando o pedido é faturado; cancelada com o pedido aberto, segura', async () => {
  await pedido(600, [[1, 10]]);
  await lerPedidos(ctx());
  await enviar();
  await dba.execute(`UPDATE ${ESQUEMA}.PCPEDC SET POSICAO = 'F' WHERE NUMPED = 600`);
  const nf = (n: number, extra: Record<string, unknown>) => inserir(dba, 'PCNFSAID', [{
    NUMTRANSVENDA: n, CODFILIAL: FILIAL, NUMPED: 600, NUMNOTA: n, SERIE: '1', ESPECIE: 'NF', CHAVENFE: chaveNfe(n), PROTOCOLONFE: 123260000000001, AMBIENTENFE: 'P', DTSAIDA: hoje(), VLTOTAL: 15, VLFRETE: 0, NUMVOLUME: 2, TOTPESO: 12, ...extra,
  }]);
  await nf(6001, { SITUACAONFE: 100 });
  await nf(6002, { SITUACAONFE: 0 });
  await dba.commit();
  assert.equal((await lerNotasSaida(ctx())).enfileiradas, 1);
  await enviar();
  assert.deepEqual([gw.notas.size, gw.notas.get('WTH-NFS-6001')!.corpo.qtd_volumes, gw.notas.get('WTH-NFS-6001')!.pedido], [1, 2, 'WTH-PED-600']);
  assert.equal((await lerNotasSaida(ctx())).enfileiradas, 0, 'lida de novo, igual: não repete');

  await dba.execute(`UPDATE ${ESQUEMA}.PCNFSAID SET DTCANCEL = TRUNC(SYSDATE), SITUACAONFE = 101 WHERE NUMTRANSVENDA = 6001`);
  await dba.commit();
  assert.equal((await lerNotasSaida(ctx())).seguradas, 1);
  await dba.execute(`UPDATE ${ESQUEMA}.PCNFSAID SET SITUACAONFE = 100 WHERE NUMTRANSVENDA = 6002`);
  await dba.commit();
  await lerNotasSaida(ctx());
  await enviar();
  assert.equal((await lerNotasSaida(ctx())).canceladas, 1);
  await enviar();
  assert.deepEqual([gw.notas.get('WTH-NFS-6001')!.situacao, gw.notas.get('WTH-NFS-6002')!.situacao, gw.documento('documentos-saida', 'WTH-PED-600')!.status], ['CANCELADA', 'AUTORIZADA', 0]);
});

test('permissões mínimas: o usuário do conector não altera nada além da marcação', async () => {
  const conector = await (await import('oracledb')).default.getConnection({ user: 'LOGITRACK_CONECTOR', password: SENHA_CONECTOR, connectString: CONEXAO });
  try {
    for (const sql of [
      `UPDATE ${ESQUEMA}.PCPEDC SET VLTOTAL = 0`, `UPDATE ${ESQUEMA}.PCPEDI SET QT = 0`, `DELETE FROM ${ESQUEMA}.PCPEDC`,
      `INSERT INTO ${ESQUEMA}.PCMOV (NUMTRANSENT) VALUES (1)`, `SELECT * FROM ${ESQUEMA}.PCCLIENT`, `CREATE TABLE x (a NUMBER)`,
    ]) await assert.rejects(conector.execute(sql), /ORA-(01031|00942|41900)/, sql);
  } finally {
    await conector.close();
  }
});
