/** Programa instalável: interface local, fila cifrada, cópias, fuso, importação da 0.4 e scripts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { caminhoToken, caminhoTokenAdmin } from '../motor/caminhos.js';
import { criarCifra } from '../motor/cifra.js';
import { chaveDaFila, gravarSegredos, lerSegredos } from '../motor/cofre.js';
import { abrirFila, copiarFila, filaCifrada, listarCopias } from '../motor/copia.js';
import { carregarConfig, validarConfig } from '../motor/config.js';
import { ErroVersaoFila, Fila } from '../motor/fila/fila.js';
import { deslocamentoMin, fusoValido } from '../motor/fuso.js';
import { loggerSilencioso } from '../motor/log.js';
import { VERSAO_CONECTOR } from '../motor/versao.js';
import { autoteste } from '../programa/autoteste.js';
import { hospedar } from '../programa/hospedeiro.js';
import { importarInstalacaoAntiga } from '../programa/importacao.js';
import type { FonteDados } from '../winthor/oracle/fonte.js';
import { gerarScripts, preencherScript } from '../winthor/sql.js';
import { GatewayFalso } from './gateway-falso.js';
import { WinthorFalso } from './winthor-falso.js';

const temp = (nome: string) => mkdtempSync(join(tmpdir(), `${nome}-`));
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function ate(cond: () => boolean, ms = 5_000): Promise<void> {
  const fim = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > fim) throw new Error('não aconteceu a tempo');
    await esperar(20);
  }
}

// ------------------------------------------------------------------ versão e regras do repositório

test('a versão é a mesma no conector, no pacote e no aplicativo', () => {
  assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).version, VERSAO_CONECTOR);
  if (existsSync('app/src-tauri/tauri.conf.json')) assert.equal(JSON.parse(readFileSync('app/src-tauri/tauri.conf.json', 'utf8')).version, VERSAO_CONECTOR);
});

test('o motor não conhece o Winthor: nada em motor/ importa de winthor/ ou programa/', () => {
  const arquivos = readdirSync('motor', { recursive: true }).map(String).filter((f) => f.endsWith('.ts'));
  assert.ok(arquivos.length > 10);
  for (const f of arquivos) assert.doesNotMatch(readFileSync(join('motor', f), 'utf8'), /from '[^']*(winthor|programa)\//, f);
});

// ------------------------------------------------------------------ fuso

test('a data do Winthor não depende do fuso do Windows', () => {
  const script = `
    const { aplicarFuso } = await import(${JSON.stringify(new URL('../motor/fuso.js', import.meta.url).href)});
    const { mapearPedido } = await import(${JSON.stringify(new URL('../winthor/leitores/mapa-movimentos.js', import.meta.url).href)});
    aplicarFuso('America/Sao_Paulo');
    // O driver do Oracle monta DATE no fuso do processo, como aqui.
    console.log(mapearPedido({ ORIGEM: 'PED', NUMERO: 1, CODIGO_ERP: 'WTH-PED-1', DATA_EMISSAO: new Date(2027, 1, 10) }, []).payload.data_emissao);`;
  for (const TZ of ['UTC', 'Asia/Tokyo', 'America/Manaus', 'America/Fortaleza']) {
    const saida = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TZ }, encoding: 'utf8' }).trim();
    assert.equal(saida, '2027-02-10T03:00:00.000Z', TZ);
  }
});

test('configuração de exemplo é válida, e um arquivo salvo pelo Bloco de Notas (com BOM) abre', () => {
  const pasta = temp('exemplo');
  try {
    mkdirSync(join(pasta, 'config'));
    writeFileSync(join(pasta, 'config', 'conector.json'), '\uFEFF' + readFileSync('exemplos/conector.exemplo.json', 'utf8').replace(/\n/g, '\r\n'));
    const c = carregarConfig(join(pasta, 'config', 'conector.json'));
    assert.equal(c.modo, 'simulacao', 'o exemplo começa sem enviar nada');
    assert.equal(c.movimentos.ativo, false);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('fuso: validação e diferença para o UTC', () => {
  assert.ok(fusoValido('America/Manaus'));
  assert.ok(!fusoValido('Brasil/Nenhum'));
  assert.equal(deslocamentoMin('America/Sao_Paulo', new Date('2027-02-10T12:00:00Z')), -180);
  assert.equal(deslocamentoMin('America/Manaus', new Date('2027-02-10T01:00:00Z')), -240);
  assert.throws(() => validarConfig({ fuso: 'x', api: { urlBase: 'https://a' }, oracle: { connectString: 'a', usuario: 'b', schema: 'c', filial: '1' } }, '/x'), /fuso/);
});

// ------------------------------------------------------------------ fila em disco

test('fila cifrada: nada em texto aberto no disco; com outra chave, não abre', () => {
  const pasta = temp('cifra');
  try {
    const arq = join(pasta, 'fila.db');
    const fila = new Fila(arq, { cifra: criarCifra(randomBytes(32)) });
    fila.enfileirar({ entidade: 'parceiro', codigoErp: 'P1', payload: { codigo_erp: 'P1', razao_social: 'CLIENTE SECRETO LTDA' } });
    fila.iniciarAcompanhamento({ entidade: 'documento_saida', chave: 'WTH-PED-1', origem: 'PED', numero: 1, payload: { nome: 'CLIENTE SECRETO LTDA' }, hash: 'h' });
    assert.match(fila.ultimaMensagem('parceiro', 'P1')!.payload!, /CLIENTE SECRETO/);
    assert.deepEqual(fila.listarAcompanhamento('PED')[0]!.payload, { nome: 'CLIENTE SECRETO LTDA' });
    fila.fechar();
    for (const f of readdirSync(pasta)) assert.ok(!readFileSync(join(pasta, f)).includes('CLIENTE SECRETO'), f);
    assert.ok(filaCifrada(arq));
    const outra = new Fila(arq, { cifra: criarCifra(randomBytes(32)) });
    assert.match(outra.ultimaMensagem('parceiro', 'P1')!.payload!, /^\[conteúdo ilegível/);
    outra.fechar();
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

/** Fila como a 0.4.1 deixava: schema 3, conteúdo em texto. */
function filaAntiga(arquivo: string): void {
  mkdirSync(join(arquivo, '..'), { recursive: true });
  const f = new Fila(arquivo);
  f.enfileirar({ entidade: 'parceiro', codigoErp: 'P1', payload: { codigo_erp: 'P1', razao_social: 'CLIENTE ANTIGO SA' } });
  f.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { codigo_erp: 'G1' } });
  const [g] = f.reservarLote('grupo', 'upsert', 1);
  f.marcarEnviado(g!.id, { statusResposta: 'created', requestId: 'r', idLogitrack: 'id-g1' });
  f.fechar();
  const db = new DatabaseSync(arquivo);
  for (const c of ['conferido_em', 'itens_gravados', 'falhas_no_ar', 'ultima_falha_em']) db.exec(`ALTER TABLE mensagem DROP COLUMN ${c}`);
  db.exec(`DROP TABLE observacao; UPDATE meta SET valor = '3' WHERE chave = 'schema_versao'; PRAGMA journal_mode = DELETE;`);
  db.close();
}

test('fila da 0.4: ganha as colunas novas, é cifrada e o texto antigo some do arquivo', () => {
  const pasta = temp('migra');
  try {
    const arq = join(pasta, 'fila.db');
    filaAntiga(arq);
    assert.ok(readFileSync(arq).includes('CLIENTE ANTIGO'));
    const fila = new Fila(arq, { cifra: criarCifra(randomBytes(32)) });
    assert.equal(fila.ultimaMensagem('parceiro', 'P1')!.falhas_no_ar, 0);
    assert.match(fila.ultimaMensagem('parceiro', 'P1')!.payload!, /CLIENTE ANTIGO/);
    assert.equal(fila.registroDe('grupo', 'G1')!.id_logitrack, 'id-g1');
    fila.fechar();
    for (const f of readdirSync(pasta)) assert.ok(!readFileSync(join(pasta, f)).includes('CLIENTE ANTIGO'), f);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('fila de versão mais nova: recusa sem mexer no arquivo (volta de versão não estraga a fila)', () => {
  const pasta = temp('nova');
  try {
    const arq = join(pasta, 'fila.db');
    const f = new Fila(arq);
    f.gravarMeta('schema_versao', '99');
    f.fechar();
    assert.throws(() => abrirFila(arq, join(pasta, 'copias'), {}, loggerSilencioso), ErroVersaoFila);
    assert.deepEqual(readdirSync(pasta).filter((n) => /estragada/.test(n)), []);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('cópia diária: guarda as últimas, e a fila estragada volta da cópia boa mais recente', () => {
  const pasta = temp('copia');
  try {
    const arq = join(pasta, 'dados', 'fila.db');
    const copias = join(pasta, 'copias');
    const cifra = criarCifra(randomBytes(32));
    let fila = new Fila(arq, { cifra });
    for (let k = 0; k < 200; k++) fila.enfileirar({ entidade: 'grupo', codigoErp: `G${k}`, payload: { codigo_erp: `G${k}`, descricao: 'x'.repeat(200) } });
    const base = new Date(2027, 1, 10, 3).getTime();
    for (let d = 0; d < 5; d++) copiarFila(fila, arq, copias, 3, base + d * 86_400_000);
    assert.deepEqual(listarCopias(copias, 'fila').map((c) => c.dia), ['2027-02-14', '2027-02-13', '2027-02-12']);
    fila.fechar();

    // Estraga a fila e também a cópia mais nova.
    for (const f of [arq, join(copias, 'fila-2027-02-14.db')]) {
      const b = readFileSync(f);
      b.fill(0x5a, 4096, Math.min(b.length, 40_960));
      writeFileSync(f, b);
      for (const s of ['-wal', '-shm']) rmSync(f + s, { force: true });
    }
    const r = abrirFila(arq, copias, { cifra }, loggerSilencioso);
    fila = r.fila;
    assert.match(r.recuperada!.copia!, /2027-02-13/);
    assert.ok(existsSync(r.recuperada!.estragada), 'a estragada é guardada para análise');
    assert.equal(fila.resumo().porEstado.reduce((s, x) => s + x.total, 0), 200);
    fila.fechar();
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ importação da 0.4

test('importa a instalação 0.4: configuração, segredos e fila; a antiga é desativada, nada é apagado', () => {
  const raiz = temp('importa');
  try {
    const antiga = join(raiz, 'LogiTrack', 'conector');
    mkdirSync(join(antiga, 'config'), { recursive: true });
    writeFileSync(join(antiga, 'package.json'), JSON.stringify({ name: 'conector-logitrack-winthor', version: '0.4.1' }));
    writeFileSync(join(antiga, 'config', 'conector.json'), JSON.stringify({
      ambiente: 'producao', api: { urlBase: 'https://exemplo.test/gw' }, fila: { arquivo: 'dados/fila.db', retencaoDias: 45 },
      oracle: { connectString: 'srv:1521/X', usuario: 'CONECTOR', schema: 'WINTHOR', filial: '3', modoThick: true, libDir: 'instantclient' },
      log: { pasta: 'logs' }, segredos: { arquivo: 'config/segredos.dat' }, movimentos: { ativo: true, dataCorte: '2027-02-01', intervaloPedidosSeg: 30 },
    }));
    gravarSegredos(join(antiga, 'config', 'segredos.dat'), { oracleSenha: 'senha-oracle', apiKey: 'chave' }, { plataforma: 'linux' });
    filaAntiga(join(antiga, 'dados', 'fila.db'));

    const destino = join(raiz, 'novo');
    const op = { destino, raizes: [raiz], cofre: { plataforma: 'linux' as const } };
    const r = importarInstalacaoAntiga(op);
    assert.equal(r.codigo, 'IMPORTADO', r.mensagem);
    assert.equal(r.registrosNaFila, 1);
    const cfg = carregarConfig(join(destino, 'config', 'conector.json'));
    assert.equal(cfg.ambiente, 'producao');
    assert.equal(cfg.oracle.filial, '3');
    assert.equal(cfg.oracle.libDir, join(antiga, 'instantclient'), 'caminho relativo continua apontando para o lugar certo');
    assert.equal(cfg.movimentos.intervaloPedidosSeg, 30);
    assert.equal(cfg.fila.arquivo, join(destino, 'dados', 'fila.db'));
    assert.equal(cfg.fila.retencaoDias, 45);
    assert.equal(lerSegredos(cfg.segredos.arquivo, { plataforma: 'linux' }).oracleSenha, 'senha-oracle');
    const fila = new Fila(cfg.fila.arquivo);
    assert.equal(fila.ultimaMensagem('parceiro', 'P1')!.estado, 'PENDENTE');
    fila.fechar();

    assert.ok(!existsSync(join(antiga, 'config', 'conector.json')), 'a antiga não sobe mais');
    assert.ok(existsSync(join(antiga, 'config', 'conector.json.importado')));
    assert.ok(existsSync(join(antiga, 'dados', 'fila.db')));
    assert.equal(importarInstalacaoAntiga(op).codigo, 'JA_CONFIGURADO');
    assert.equal(importarInstalacaoAntiga({ ...op, destino: join(raiz, 'outro') }).codigo, 'NADA_ENCONTRADO');
  } finally {
    rmSync(raiz, { recursive: true, force: true });
  }
});

test('importação que falha no meio não desativa a antiga', () => {
  const raiz = temp('importa-falha');
  try {
    const antiga = join(raiz, 'conector');
    mkdirSync(join(antiga, 'config'), { recursive: true });
    writeFileSync(join(antiga, 'package.json'), JSON.stringify({ name: 'conector-logitrack-winthor' }));
    writeFileSync(join(antiga, 'config', 'conector.json'), JSON.stringify({ api: { urlBase: 'https://exemplo.test' }, oracle: { connectString: 'a', usuario: 'b', schema: 'c', filial: '1' } }));
    writeFileSync(join(antiga, 'config', 'segredos.dat'), JSON.stringify({ versao: 1, metodo: 'dpapi-maquina', dados: 'x' }));
    assert.throws(() => importarInstalacaoAntiga({ destino: join(raiz, 'novo'), origem: antiga, cofre: { plataforma: 'linux' } }));
    assert.ok(existsSync(join(antiga, 'config', 'conector.json')));
    assert.ok(!existsSync(join(raiz, 'novo', 'config', 'conector.json')));
  } finally {
    rmSync(raiz, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ scripts do banco

test('scripts do Oracle: preenchidos para o cliente, sem marcador esquecido e sem valor perigoso', () => {
  const pasta = temp('sql');
  try {
    const arquivos = gerarScripts(pasta, { esquema: 'meuerp', filial: '7' });
    assert.equal(arquivos.length, 5);
    const views = readFileSync(arquivos[1]!, 'utf8');
    assert.match(views, /CREATE OR REPLACE VIEW meuerp\.wms_clt_pedidos AS/);
    assert.match(views, /TO_CHAR\(c\.codfilial\) = '7'/);
    assert.match(views, /WHERE fl\.codigo = '7'/);
    assert.throws(() => preencherScript('x', { esquema: "A'; DROP", filial: '1' }), /inválido/);
    assert.throws(() => preencherScript('x', { esquema: 'A', filial: "1' OR 1=1" }), /número/);
    assert.throws(() => preencherScript('{{OUTRO}}', { esquema: 'A', filial: '1' }), /Marcador/);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('autoteste passa neste computador', () => {
  const ruins = autoteste().filter((i) => !i.ok);
  assert.deepEqual(ruins, []);
});

// ------------------------------------------------------------------ interface local e serviço

function pedir(porta: number, metodo: string, caminho: string, op: { token?: string; corpo?: string; cabecalhos?: Record<string, string> } = {}): Promise<{ status: number; corpo: any }> {
  return new Promise((resolver, rejeitar) => {
    const r = request({ host: '127.0.0.1', port: porta, method: metodo, path: caminho, headers: { ...(op.token ? { 'x-lt-token': op.token } : {}), ...(op.cabecalhos ?? {}) } }, (res) => {
      let t = '';
      res.on('data', (d) => (t += d)).on('end', () => resolver({ status: res.statusCode ?? 0, corpo: JSON.parse(t) }));
    });
    r.on('error', rejeitar);
    r.end(op.corpo);
  });
}

test('serviço: sobe sem configuração, começa sozinho quando ela aparece, e a interface local só aceita quem deve', async () => {
  const gw = new GatewayFalso();
  await gw.iniciar();
  const pasta = temp('hospedeiro');
  const caminho = join(pasta, 'config', 'conector.json');
  const winthor = new WinthorFalso();
  const h = await hospedar({
    caminhoConfig: caminho, pasta, porta: 0, log: loggerSilencioso, novaTentativaMs: 50,
    montagem: { abrirOracle: async () => winthor as FonteDados, intervaloReconexaoOracleMs: 50 },
  });
  try {
    const token = readFileSync(caminhoToken(pasta), 'utf8');
    const admin = readFileSync(caminhoTokenAdmin(pasta), 'utf8');
    let r = await pedir(h.porta, 'GET', '/v1/status', { token });
    assert.equal(r.status, 200);
    assert.equal(r.corpo.fase, 'aguardando_configuracao');
    assert.equal((await pedir(h.porta, 'GET', '/v1/pendencias', { token })).corpo.codigo, 'CONECTOR_PARADO');

    // Quem não deve entrar
    assert.equal((await pedir(h.porta, 'GET', '/v1/status')).status, 401);
    assert.equal((await pedir(h.porta, 'GET', '/v1/status', { token: '0'.repeat(64) })).status, 401);
    assert.equal((await pedir(h.porta, 'GET', '/v1/status', { token, cabecalhos: { origin: 'https://pagina.test' } })).corpo.codigo, 'ORIGEM_RECUSADA');
    assert.equal((await pedir(h.porta, 'GET', '/v1/status', { token, cabecalhos: { host: 'atacante.test' } })).corpo.codigo, 'HOST_INVALIDO');
    assert.equal((await pedir(h.porta, 'POST', '/v1/reiniciar', { token })).corpo.codigo, 'SO_ADMINISTRADOR');
    assert.equal((await pedir(h.porta, 'POST', '/v1/rotinas/rodar', { token, corpo: 'x'.repeat(20_000) })).corpo.codigo, 'PEDIDO_GRANDE');
    assert.equal((await pedir(h.porta, 'POST', '/v1/rotinas/rodar', { token, corpo: '{ruim' })).corpo.codigo, 'PEDIDO_INVALIDO');
    assert.equal((await pedir(h.porta, 'GET', '/v1/nada', { token })).status, 404);

    // Configuração incompleta: explica o que falta
    mkdirSync(join(pasta, 'config'), { recursive: true });
    const cfg = { api: { urlBase: gw.url }, oracle: { connectString: 'x:1521/X', usuario: 'U', schema: 'WINTHOR', filial: '1' }, movimentos: { ativo: true, dataCorte: '2027-02-01' } };
    writeFileSync(caminho, JSON.stringify({ ...cfg, oracle: {} }));
    await ate(() => /connectString/.test(String(h.status().mensagem)));
    writeFileSync(caminho, JSON.stringify(cfg));
    await ate(() => /chave de API/.test(String(h.status().mensagem)));
    gravarSegredos(join(pasta, 'config', 'segredos.dat'), { oracleSenha: 's', apiKey: gw.apiKey }, { plataforma: 'linux' });
    await ate(() => h.status().fase === 'rodando');
    await ate(() => h.conector()!.rotinas().every((x) => x.horario || x.ultimaOkEm !== null));

    r = await pedir(h.porta, 'GET', '/v1/status', { token });
    assert.equal(r.corpo.oracle.conectado, true);
    assert.deepEqual(r.corpo.rotinas.map((x: any) => x.nome), ['cadastros', 'pedidos', 'situacao-pedidos', 'nf-entrada', 'nota-saida', 'conciliacao']);
    assert.equal(r.corpo.rotinas.at(-1).horario, '03:00');
    assert.ok(r.corpo.ultimaCopiaEm, 'a primeira cópia da fila é feita na partida');
    assert.ok(!JSON.stringify(r.corpo).includes(gw.apiKey));

    // Telas Documentos e Pendências: com o código comum, e sem aceitar qualquer coisa
    const docs = await pedir(h.porta, 'GET', '/v1/documentos?busca=%25&grupo=nada&limite=9', { token });
    assert.deepEqual([docs.status, docs.corpo.documentos, docs.corpo.total], [200, [], 0]);
    assert.equal((await pedir(h.porta, 'GET', '/v1/documentos/detalhe?entidade=documento_saida&chave=X', { token })).status, 404);
    h.conector()!.fila.registrarPendencia({ entidade: 'documento_saida', chave: 'WTH-PED-7', codigo: 'PEDIDO_FATURADO_FORA_DO_WMS', mensagem: 'm' });
    r = await pedir(h.porta, 'GET', '/v1/documentos/detalhe?entidade=documento_saida&chave=WTH-PED-7', { token });
    assert.deepEqual([r.corpo.documento.situacao.grupo, r.corpo.pendencias[0].acao], ['atencao', 'resolver']);
    assert.equal((await pedir(h.porta, 'POST', '/v1/pendencias/tentar', { token, corpo: '{}' })).corpo.codigo, 'FILTRO_VAZIO');
    const resolver = (motivo: string, codigo = 'PEDIDO_FATURADO_FORA_DO_WMS') => pedir(h.porta, 'POST', '/v1/pendencias/resolver', { token, corpo: JSON.stringify({ entidade: 'documento_saida', chave: 'WTH-PED-7', codigo, motivo, usuario: 'ana' }) });
    assert.equal((await resolver('')).corpo.codigo, 'MOTIVO_VAZIO');
    assert.equal((await resolver('conferido', 'PRODUTO_INATIVO')).corpo.codigo, 'NAO_SE_APLICA');
    assert.equal((await resolver('conferido')).status, 200);
    assert.equal((await pedir(h.porta, 'GET', '/v1/pendencias', { token })).corpo.total, 0);

    r = await pedir(h.porta, 'GET', '/v1/conciliacao', { token });
    assert.deepEqual([r.status, r.corpo.tipos, r.corpo.horario, r.corpo.documentos, r.corpo.grupos], [200, ['documentos'], '03:00', null, []]);
    assert.match((await pedir(h.porta, 'GET', '/v1/conciliacao/planilha', { token })).corpo.nome, /^conciliacao-\d{4}-\d\d-\d\d-\d{4}\.csv$/);

    // Pausar é de administrador e sobrevive ao reinício
    assert.equal((await pedir(h.porta, 'POST', '/v1/rotinas/pausar', { token, corpo: '{"rotina":"pedidos"}' })).status, 403);
    assert.equal((await pedir(h.porta, 'POST', '/v1/rotinas/pausar', { token: admin, corpo: '{"rotina":"pedidos"}' })).status, 200);
    const antes = h.conector();
    assert.equal((await pedir(h.porta, 'POST', '/v1/reiniciar', { token: admin })).status, 200);
    await ate(() => h.conector() !== null && h.conector() !== antes && h.status().fase === 'rodando');
    assert.equal(h.conector()!.rotinas().find((x) => x.nome === 'pedidos')!.pausada, true);
    assert.equal((await pedir(h.porta, 'POST', '/v1/rotinas/rodar', { token, corpo: '{"rotina":"cadastros"}' })).status, 200);
    assert.equal((await pedir(h.porta, 'POST', '/v1/rotinas/rodar', { token, corpo: '{"rotina":"nada"}' })).status, 404);
  } finally {
    await h.parar();
    await gw.parar();
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('chave da fila perdida: não cria outra por cima de uma fila cifrada', () => {
  const pasta = temp('chave');
  try {
    const arq = join(pasta, 'fila.chave.dat');
    chaveDaFila(arq, false, { plataforma: 'linux' });
    rmSync(arq);
    assert.throws(() => chaveDaFila(arq, true, { plataforma: 'linux' }), /chave da fila não foi encontrada/);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});
