/** Assistente de configuração: testes de conexão, conferência das views e gravação segura. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { caminhoToken, caminhoTokenAdmin } from '../motor/caminhos.js';
import { lerSegredos } from '../motor/cofre.js';
import { carregarConfig } from '../motor/config.js';
import { loggerSilencioso } from '../motor/log.js';
import {
  atenderPedido, descobrirEsquemas, dll64Bits, enderecosOracle, executarEmProcesso, juntarConfiguracao, lerDadosWms, procurarInstantClient, separarEndereco, testarOracle, testarWms, URL_PRODUCAO,
  type DadosOracle, type Pedido,
} from '../programa/assistente.js';
import { hospedar, type Hospedeiro } from '../programa/hospedeiro.js';
import { conferirViews, exigirViews, filialNoTexto, relatorioViews, versaoMenor } from '../winthor/conferencia-views.js';
import type { FonteDados } from '../winthor/oracle/fonte.js';
import { lerScript, preencherScript } from '../winthor/sql.js';
import { GatewayFalso } from './gateway-falso.js';
import { colunasDasViews, WinthorFalso } from './winthor-falso.js';

const temp = () => mkdtempSync(join(tmpdir(), 'assistente-'));
const oracle = (extra: Partial<DadosOracle> = {}): DadosOracle => ({ servidor: 'srv-erp', porta: 1521, servico: 'WINT', usuario: 'LOGITRACK_CONECTOR', senha: 'segredo-oracle', modoThick: false, libDir: '', ...extra });

function banco(op: { versao?: string; sem?: string[]; tipos?: Record<string, string>; quebrada?: string; filial?: string } = {}): FonteDados {
  const w = new WinthorFalso();
  return Object.assign(w, {
    async consultar(sql: string) {
      if (/all_tab_columns/.test(sql)) return colunasDasViews(op.sem, op.tipos);
      if (/WMS_CLT_VERSAO/.test(sql)) return op.versao ? [{ VERSAO: op.versao, FILIAL: '8' }] : [];
      if (/SELECT text FROM all_views/.test(sql)) return [{ TEXT: `select 1 from ERP.PCPEDC c where c.codfilial = '${op.filial ?? '3'}'` }];
      if (/FROM all_tables/.test(sql)) return [{ OWNER: 'ERP', VIEWS: 1 }, { OWNER: 'ERP_COPIA', VIEWS: 0 }];
      if (/ERP\.PCFILIAL/.test(sql)) return [{ CODIGO: '1', NOME: 'MATRIZ' }, { CODIGO: '99', NOME: 'TODAS' }];
      if (/PCFILIAL/.test(sql)) throw new Error('ORA-00942: table or view does not exist');
      if (op.quebrada && sql.includes(op.quebrada)) throw new Error('ORA-04063: view has errors');
      return [];
    },
  }) as unknown as FonteDados;
}

// ------------------------------------------------------------------ views

test('views completas: tudo pronto, e a filial é lida de dentro da view', async () => {
  const c = await conferirViews(banco(), 'ERP');
  assert.equal(c.pronta, true);
  assert.equal(c.views.length, 14);
  assert.equal(c.filialDasViews, '3');
  assert.match(relatorioViews(c, { esquema: 'ERP', filial: '3', usuario: 'U', servidor: 's' }), /as 14 views estão completas/);
});

test('versão das views: script antigo ou sem versão avisa, e a filial vem da própria view', async () => {
  const v = async (versao?: string) => conferirViews(banco({ versao }), 'ERP');
  const nova = await v('1.3');
  assert.deepEqual([nova.versao.antiga, nova.filialDasViews], [false, '8']);
  assert.equal((await v('1.10')).versao.antiga, false, 'mais nova serve');
  const antiga = await v('1.2');
  assert.deepEqual([antiga.pronta, antiga.versao.antiga], [true, true], 'com os campos completos, só avisa');
  assert.match(relatorioViews(antiga, { esquema: 'ERP', filial: '8', usuario: 'U', servidor: 's' }), /versão 1\.2 e este conector pede a 1\.3/);
  assert.deepEqual([(await v()).versao.encontrada, (await v()).versao.antiga], [null, true]);
  assert.deepEqual([versaoMenor('1.9', '1.10'), versaoMenor('2.0', '1.10'), versaoMenor('1.3', '1.3')], [true, false, false]);
  assert.match(lerScript('02_views_wms_clt.sql'), /versão 1\.3[\s\S]*SELECT '1\.3' +AS versao/, 'cabeçalho, view e conector na mesma versão');
});

test('views com problema: diz qual view falta, qual campo falta, o que ele traz e o tipo errado', async () => {
  const c = await conferirViews(banco({
    sem: ['WMS_CLT_NFENT_ITEM', 'WMS_CLT_PEDIDOS.QTD_ITENS', 'WMS_CLT_PEDIDOS.PLACA', 'WMS_CLT_PRODUTOS.NCM'],
    tipos: { 'WMS_CLT_PEDIDOS.DATA_EMISSAO': 'VARCHAR2' }, quebrada: 'ERP.WMS_CLT_ROTAS',
  }), 'ERP');
  const v = (n: string) => c.views.find((x) => x.nome === `WMS_CLT_${n}`)!;
  assert.equal(c.pronta, false);
  assert.equal(v('NFENT_ITEM').situacao, 'falta');
  assert.equal(v('ROTAS').situacao, 'erro');
  assert.match(v('ROTAS').mensagem, /inválida/);
  assert.equal(v('PRODUTOS').situacao, 'ok', 'campo que o conector não usa não bloqueia');
  assert.deepEqual(v('PRODUTOS').extrasFaltando, ['NCM']);
  assert.deepEqual(v('PEDIDOS').campos.map((x) => [x.nome, x.problema]), [['DATA_EMISSAO', 'tipo'], ['PLACA', 'falta'], ['QTD_ITENS', 'falta']]);
  assert.match(v('PEDIDOS').campos[2]!.para, /itens/);

  const r = relatorioViews(c, { esquema: 'ERP', filial: '4', usuario: 'LOGITRACK_CONECTOR', servidor: 'srv-erp' });
  for (const esperado of [/3 de 14 views precisam de ajuste/, /WMS_CLT_NFENT_ITEM/, /Falta o campo QTD_ITENS/, /DATA_EMISSAO é VARCHAR2 e deveria ser data/, /filial 3, e a filial escolhida é a 4/, /02_views_wms_clt\.sql/, /NCM/]) assert.match(r, esperado);
});

test('todo campo exigido existe no script que cria as views', async () => {
  const sql = preencherScript(lerScript('02_views_wms_clt.sql'), { esquema: 'ERP', filial: '7' }).toUpperCase();
  for (const x of colunasDasViews()) {
    const i = sql.indexOf(`VIEW ERP.${x.TABLE_NAME} `) >= 0 ? sql.indexOf(`VIEW ERP.${x.TABLE_NAME} `) : sql.search(new RegExp(`VIEW\\s+ERP\\.${x.TABLE_NAME}\\b(?!_)`));
    assert.ok(i >= 0, String(x.TABLE_NAME));
    const fim = sql.indexOf('CREATE OR REPLACE', i + 10);
    assert.match(sql.slice(i, fim < 0 ? undefined : fim), new RegExp(`\\b${x.COLUMN_NAME}\\b`), `${x.TABLE_NAME}.${x.COLUMN_NAME}`);
  }
  assert.equal(filialNoTexto(sql.slice(sql.search(/VIEW\s+ERP\.WMS_CLT_PEDIDOS_TODOS\b/), sql.search(/VIEW\s+ERP\.WMS_CLT_PEDIDOS_ITEM/))), '7');
});

test('leitura com view incompleta não acontece: a rotina para e diz o que falta', async () => {
  await assert.rejects(exigirViews(banco({ sem: ['WMS_CLT_PEDIDOS.VALOR_PEDIDO'] }), 'ERP', ['WMS_CLT_PEDIDOS', 'WMS_CLT_PEDIDOS_ITEM']), /WMS_CLT_PEDIDOS \(Campos ausentes: VALOR_PEDIDO\).*Nada foi lido/);
  await assert.doesNotReject(exigirViews(banco({ sem: ['WMS_CLT_PEDIDOS.VALOR_PEDIDO'] }), 'ERP', ['WMS_CLT_ROTAS']), 'as outras leituras seguem');
});

// ------------------------------------------------------------------ Oracle

test('conexão com o Oracle: tenta serviço e depois SID, e devolve os esquemas e as filiais', async () => {
  const tentados: string[] = [];
  const r = await testarOracle(oracle(), 'x', async (c) => {
    tentados.push(c.connectString);
    if (!c.connectString.includes('SID=')) throw new Error('NJS-518: cannot connect to Oracle Database. Service "WINT" is not registered');
    return banco();
  });
  assert.equal(r.conectado, true, r.mensagem);
  assert.equal(tentados.length, 2);
  assert.deepEqual(separarEndereco(r.connectString!), { servidor: 'srv-erp', porta: 1521, servico: 'WINT' });
  assert.deepEqual(r.esquemas, [
    { nome: 'ERP', temViews: true, filiais: [{ codigo: '1', nome: 'MATRIZ' }, { codigo: '99', nome: 'TODAS' }] },
    { nome: 'ERP_COPIA', temViews: false, filiais: [] },
  ]);
  assert.equal((await descobrirEsquemas(banco())).length, 2);
});

test('conexão com o Oracle: cada erro vira uma explicação', async () => {
  const erro = (m: string) => testarOracle(oracle(), 'x', async () => { throw new Error(m); });
  const casos: [string, string, RegExp][] = [
    ['ORA-01017: invalid username/password; logon denied', 'SENHA', /senha/],
    ['NJS-116: password verifier type 0x939 is not supported', 'SENHA_FORMATO_ANTIGO', /Instant Client de 64 bits/],
    ['NJS-503: connection to host 10.0.0.1 could not be established', 'SERVIDOR', /porta/],
    ['NJS-518: Service "X" is not registered', 'SERVICO', /nome de serviço/],
    ['getaddrinfo ENOTFOUND srv-erp', 'SERVIDOR', /não encontrado/],
  ];
  for (const [m, codigo, texto] of casos) {
    const r = await erro(m);
    assert.equal(r.conectado, false);
    assert.equal(r.codigo, codigo, m);
    assert.match(r.mensagem, texto);
  }
});

test('Instant Client: só aceita o de 64 bits', () => {
  const pasta = temp();
  try {
    const dll = (nome: string, maquina: number) => {
      mkdirSync(join(pasta, nome));
      const b = Buffer.alloc(512);
      b.write('MZ', 0, 'latin1');
      b.writeUInt32LE(0x80, 0x3c);
      b.write('PE\0\0', 0x80, 'latin1');
      b.writeUInt16LE(maquina, 0x84);
      writeFileSync(join(pasta, nome, 'oci.dll'), b);
    };
    dll('instantclient_19_32', 0x8664);
    dll('instantclient_12_1', 0x14c);
    assert.equal(dll64Bits(join(pasta, 'instantclient_12_1', 'oci.dll')), false);
    assert.equal(dll64Bits(join(pasta, 'nada', 'oci.dll')), null);
    assert.deepEqual(procurarInstantClient([pasta], []), [join(pasta, 'instantclient_19_32')]);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ WMS

test('WMS: chave aceita, chave recusada, sem acesso e ambiente trocado', async () => {
  const gw = new GatewayFalso();
  await gw.iniciar();
  const dados = lerDadosWms({ ambiente: 'homologacao', urlBase: gw.url });
  try {
    assert.equal((await testarWms(dados, gw.apiKey)).conectado, true);
    assert.equal((await testarWms(dados, 'errada')).codigo, 'CHAVE');
  } finally {
    await gw.parar();
  }
  assert.equal((await testarWms(dados, 'x')).codigo, 'SEM_ACESSO');
  assert.throws(() => lerDadosWms({ ambiente: 'homologacao', urlBase: URL_PRODUCAO }), /produção/);
  assert.throws(() => lerDadosWms({ urlBase: 'http://servidor' }), /https/);
});

test('o teste roda num processo separado, com a senha pela entrada padrão', async () => {
  const argv = process.argv[1];
  process.argv[1] = join(process.cwd(), 'dist', 'programa', 'index.js');
  try {
    const p: Pedido = { acao: 'oracle', dados: oracle({ servidor: '127.0.0.1', porta: 1, senha: '' }), senha: 'segredo-oracle' };
    const r = await executarEmProcesso(60_000)<{ conectado: boolean; codigo: string }>(p);
    assert.equal(r.conectado, false);
    assert.equal(r.codigo, 'SERVIDOR');
  } finally {
    process.argv[1] = argv!;
  }
});

// ------------------------------------------------------------------ configuração

const dadosTela = (url: string, extra: Record<string, unknown> = {}) => ({
  oracle: { ...oracle(), connectString: 'srv-erp:1521/WINT', schema: 'erp', filial: '3' },
  wms: { ambiente: 'homologacao', urlBase: url, chave: '', proxy: '' },
  modo: 'simulacao', fuso: 'America/Fortaleza', movimentos: { ativo: false, dataCorte: '', intervaloPedidosSeg: 60, intervaloSituacaoSeg: 120, intervaloNfSeg: 120 }, cadastros: { intervaloMin: 15 }, expediente: { ativo: false, inicio: '06:00', fim: '20:00', intervaloForaMin: 15 }, conciliacao: { ativa: true, horario: '02:30', dias: 5, estoque: false },
  ...extra,
});

test('juntar configuração: preserva o que a tela não mostra e separa a fila quando o destino muda', () => {
  const atual = { api: { urlBase: 'https://a.test/gw', timeoutMs: 9000, proxy: 'http://u:s@proxy:3128' }, oracle: { schema: 'ERP', filial: '3', poolMax: 1 }, fila: { arquivo: 'dados/fila.db', retencaoDias: 45 }, movimentos: { janelaNfDias: 9 } };
  const igual = juntarConfiguracao(atual, dadosTela('https://a.test/gw', { wms: { ambiente: 'homologacao', urlBase: 'https://a.test/gw', proxy: 'http://proxy:3128' } }));
  assert.equal(igual.api.timeoutMs, 9000);
  assert.equal(igual.api.proxy, 'http://u:s@proxy:3128', 'proxy com senha continua como estava');
  assert.equal(igual.movimentos.janelaNfDias, 9);
  assert.deepEqual(igual.conciliacao, { ativa: true, horario: '02:30', dias: 5, estoque: false });
  assert.equal(igual.fila.arquivo, 'dados/fila.db');
  assert.equal(igual.oracle.schema, 'ERP');
  const outro = juntarConfiguracao(atual, dadosTela('https://b.test/gw'));
  assert.match(outro.fila.arquivo, /^dados\/fila-homologacao-filial3-\d+\.db$/);
  assert.equal(outro.fila.retencaoDias, 45);
  assert.equal(enderecosOracle(oracle({ servidor: '(DESCRIPTION=(X=1))' })).length, 1);
});

async function comServico(fn: (x: { h: Hospedeiro; pasta: string; gw: GatewayFalso; pedidos: Pedido[]; chamar: (metodo: string, rota: string, corpo?: unknown, admin?: boolean) => Promise<any> }) => Promise<void>): Promise<void> {
  const pasta = temp();
  const gw = new GatewayFalso();
  await gw.iniciar();
  const pedidos: Pedido[] = [];
  const h = await hospedar({
    caminhoConfig: join(pasta, 'config', 'conector.json'), pasta, porta: 0, log: loggerSilencioso, montagem: { abrirOracle: async () => banco() },
    executarPedido: async <T>(p: Pedido) => {
      pedidos.push(p);
      return (p.acao === 'wms' ? await atenderPedido(p) : { conectado: true, views: [], pronta: true, filialDasViews: null }) as T;
    },
  });
  const chamar = async (metodo: string, rota: string, corpo?: unknown, admin = false) => {
    const token = readFileSync(admin ? caminhoTokenAdmin(pasta) : caminhoToken(pasta), 'utf8').trim();
    const r = await fetch(`http://127.0.0.1:${h.porta}/v1${rota}`, { method: metodo, headers: { 'x-lt-token': token }, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
    return { http: r.status, ...((await r.json()) as object) };
  };
  try {
    await fn({ h, pasta, gw, pedidos, chamar });
  } finally {
    await h.parar();
    await gw.parar();
    rmSync(pasta, { recursive: true, force: true });
  }
}
const ate = async (cond: () => boolean) => { for (let i = 0; i < 250 && !cond(); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(cond()); };

test('primeiro uso: preenche na tela, o administrador confirma e o conector começa a rodar', () => comServico(async ({ h, pasta, gw, chamar }) => {
  assert.equal(h.status().fase, 'aguardando_configuracao');
  const inicial = await chamar('GET', '/configuracao');
  assert.equal(inicial.existe, false);
  assert.equal(inicial.dados.modo, 'simulacao', 'começa sem enviar nada');

  const p = await chamar('POST', '/configuracao/preparar', { dados: dadosTela(gw.url) });
  assert.match(p.id, /^[a-f0-9]{32}$/, p.mensagem);
  assert.ok(!existsSync(join(pasta, 'config', 'conector.json')), 'preparar não grava nada');
  assert.equal((await chamar('POST', '/configuracao/aplicar', { id: p.id })).http, 403, 'sem administrador não aplica');
  assert.equal((await chamar('POST', '/configuracao/aplicar', { id: p.id }, true)).ok, true);
  assert.equal((await chamar('POST', '/configuracao/aplicar', { id: p.id }, true)).codigo, 'RASCUNHO_VENCIDO', 'vale uma vez só');
  await ate(() => h.status().fase === 'rodando');

  const cfg = carregarConfig(join(pasta, 'config', 'conector.json'));
  assert.equal(cfg.oracle.schema, 'ERP');
  assert.equal(cfg.fuso, 'America/Fortaleza');
  assert.equal(lerSegredos(cfg.segredos.arquivo).oracleSenha, 'segredo-oracle');
  for (const f of readdirSync(join(pasta, 'config'))) assert.ok(!readFileSync(join(pasta, 'config', f)).includes('segredo-oracle'), f);

  const depois = await chamar('GET', '/configuracao');
  assert.equal(depois.temSenha, true);
  assert.equal(depois.temChave, false);
  assert.equal(depois.dados.oracle.servidor, 'srv-erp');
  assert.ok(!JSON.stringify(depois).includes('segredo-oracle'), 'a senha não volta para a tela');
}));

test('enviar de verdade exige a chave; com ela, a configuração antiga fica guardada', () => comServico(async ({ h, pasta, gw, chamar }) => {
  const salvar = async (d: unknown) => {
    const p = await chamar('POST', '/configuracao/preparar', { dados: d });
    return p.ok ? chamar('POST', '/configuracao/aplicar', { id: p.id }, true) : p;
  };
  assert.equal((await salvar(dadosTela(gw.url))).ok, true);
  assert.match((await salvar(dadosTela(gw.url, { modo: 'normal' }))).mensagem, /chave de API/);
  assert.match((await salvar(dadosTela(gw.url, { movimentos: { ativo: true, dataCorte: '' } }))).mensagem, /dataCorte|corte/);
  assert.equal((await salvar(dadosTela(gw.url, { modo: 'normal', wms: { ambiente: 'homologacao', urlBase: gw.url, chave: gw.apiKey } }))).ok, true);
  await ate(() => h.status().fase === 'rodando' && h.status().modo === 'normal');
  assert.ok(existsSync(join(pasta, 'config', 'conector.json.anterior')));
  // Salvar de novo sem digitar nada mantém senha e chave.
  assert.equal((await salvar(dadosTela(gw.url, { modo: 'normal', oracle: { ...dadosTela(gw.url).oracle, senha: '' } }))).ok, true);
}));

test('mudar intervalos: vale na hora, com quem mudou, o valor antigo e o novo, e nunca a senha', () => comServico(async ({ h, gw, chamar }) => {
  const salvar = async (d: unknown) => chamar('POST', '/configuracao/aplicar', { id: (await chamar('POST', '/configuracao/preparar', { dados: d })).id, usuario: 'carlos.ti' }, true);
  await salvar(dadosTela(gw.url));
  await ate(() => h.status().fase === 'rodando');
  await salvar(dadosTela(gw.url, { cadastros: { intervaloMin: 30 }, oracle: { ...dadosTela(gw.url).oracle, senha: 'outra-senha' }, expediente: { ativo: true, inicio: '07:00', fim: '19:00', intervaloForaMin: 60 } }));
  await ate(() => h.conector()?.cfg.cadastros.intervaloMin === 30);
  assert.equal(h.conector()!.rotinas().find((r) => r.nome === 'cadastros')!.intervaloMs, 30 * 60_000);
  const { acoes } = await chamar('GET', '/acoes');
  assert.deepEqual([acoes[0].usuario, acoes[0].titulo], ['carlos.ti', 'Alterou a configuração']);
  for (const d of ['Intervalo dos cadastros: de 15 min para 30 min', 'Ler menos fora do horário de trabalho: de não para sim', 'Início do horário de trabalho: de 06:00 para 07:00', 'Senha do banco: alterada']) assert.ok(acoes[0].detalhes.includes(d), `${d} em ${JSON.stringify(acoes[0].detalhes)}`);
  assert.ok(!JSON.stringify(acoes).includes('outra-senha'));
}));

test('a senha guardada não vai para outro servidor, usuário ou endereço', () => comServico(async ({ gw, pedidos, chamar }) => {
  const d = dadosTela(gw.url, { wms: { ambiente: 'homologacao', urlBase: gw.url, chave: gw.apiKey } });
  const p = await chamar('POST', '/configuracao/preparar', { dados: d });
  await chamar('POST', '/configuracao/aplicar', { id: p.id }, true);

  const vazio = { ...oracle(), senha: '' };
  assert.equal((await chamar('POST', '/configuracao/testar-oracle', { oracle: vazio })).ok, true);
  assert.equal((pedidos.at(-1) as any).senha, 'segredo-oracle');
  for (const troca of [{ servidor: '10.9.9.9' }, { usuario: 'OUTRO' }, { porta: 1522 }]) {
    const r = await chamar('POST', '/configuracao/testar-oracle', { oracle: { ...vazio, ...troca } });
    assert.equal(r.http, 400, JSON.stringify(troca));
    assert.match(r.mensagem, /Digite a senha/);
  }
  assert.equal((await chamar('POST', '/configuracao/testar-wms', { wms: { ambiente: 'homologacao', urlBase: gw.url } })).resultado.conectado, true);
  assert.match((await chamar('POST', '/configuracao/testar-wms', { wms: { ambiente: 'homologacao', urlBase: 'https://outro.test' } })).mensagem, /Digite a chave/);
  assert.match((await chamar('POST', '/configuracao/testar-wms', { wms: { ambiente: 'homologacao', urlBase: gw.url, proxy: 'http://outro:1' } })).mensagem, /Digite a chave/);
}));

test('pasta do Instant Client só é usada depois que um administrador libera', () => comServico(async ({ pedidos, chamar }) => {
  const o = oracle({ modoThick: true, libDir: '/opt/instantclient' });
  assert.equal((await chamar('POST', '/configuracao/testar-oracle', { oracle: o })).codigo, 'PASTA_NAO_LIBERADA');
  assert.equal((await chamar('POST', '/configuracao/conferir-views', { oracle: { ...o, schema: 'ERP' } })).codigo, 'PASTA_NAO_LIBERADA');
  assert.equal(pedidos.length, 0);
  const p = await chamar('POST', '/configuracao/preparar-pasta', { libDir: o.libDir });
  await chamar('POST', '/configuracao/aplicar', { id: p.id }, true);
  assert.equal((await chamar('POST', '/configuracao/testar-oracle', { oracle: o })).ok, true);
}));

test('scripts para o responsável pelo banco saem com o esquema e a filial', () => comServico(async ({ chamar }) => {
  assert.match((await chamar('POST', '/configuracao/scripts', { esquema: 'erp', filial: '' })).mensagem, /filial/);
  const r = await chamar('POST', '/configuracao/scripts', { esquema: 'erp', filial: '7' });
  assert.equal(r.arquivos.length, 5);
  assert.match(r.arquivos[1].conteudo, /ERP\.WMS_CLT_PEDIDOS/i);
}));
