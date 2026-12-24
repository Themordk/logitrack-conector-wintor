import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NOME_SERVICO, sidDoServico } from '../motor/windows.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gravarSegredos, lerSegredos } from '../motor/cofre.js';
import { criarLogger, mascarar, mascararTexto } from '../motor/log.js';
import { validarConfig, ErroConfig } from '../motor/config.js';
import { calcularEspera, lerRetryAfter } from '../motor/backoff.js';
import { classificarErroItem, descreverErro } from '../motor/erros.js';
import { Disjuntor, LoteAdaptativo } from '../motor/envio/controle.js';
import { chaveIdempotencia } from '../motor/envio/despachante.js';
import { executarDiagnostico, explicarErroOracle } from '../winthor/diagnostico.js';
import type { FonteDados } from '../winthor/oracle/fonte.js';
import { VIEWS } from '../winthor/oracle/views.js';
import { GatewayFalso } from './gateway-falso.js';
import { HttpTransporte } from '../motor/envio/transporte.js';

const pastaTemp = (p: string) => mkdtempSync(join(tmpdir(), p));

// ------------------------------------------------------------------ cofre

test('cofre: grava cifrado, lê de volta e não deixa texto aberto no arquivo', () => {
  const pasta = pastaTemp('cofre-');
  try {
    const arq = join(pasta, 'config', 'segredos.dat');
    gravarSegredos(arq, { oracleSenha: 'S3nh@-Ação', apiKey: '47cd6041-e973-4a79-8648-153cf7c65be0' }, { plataforma: 'linux' });
    const bruto = readFileSync(arq, 'utf8');
    assert.ok(!bruto.includes('S3nh@'), 'senha não aparece');
    assert.ok(!bruto.includes('47cd6041'), 'chave não aparece');
    assert.deepEqual(lerSegredos(arq), { oracleSenha: 'S3nh@-Ação', apiKey: '47cd6041-e973-4a79-8648-153cf7c65be0' });
    // Permissão POSIX só existe em Linux; no Windows a proteção é por ACL (testada abaixo).
    if (process.platform !== 'win32') assert.equal(statSync(arq + '.chave').mode & 0o777, 0o600);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('cofre: arquivo adulterado ou sem a chave não abre', () => {
  const pasta = pastaTemp('cofre-');
  try {
    const arq = join(pasta, 'segredos.dat');
    gravarSegredos(arq, { oracleSenha: 'x', apiKey: 'y' }, { plataforma: 'linux' });
    const c = JSON.parse(readFileSync(arq, 'utf8'));
    c.dados = Buffer.from('outra coisa').toString('base64');
    writeFileSync(arq, JSON.stringify(c));
    assert.throws(() => lerSegredos(arq));
    rmSync(arq + '.chave');
    assert.throws(() => lerSegredos(arq), /chave não encontrado/);
    assert.throws(() => lerSegredos(join(pasta, 'nao-existe.dat')), /conector configurar/);
    assert.throws(() => gravarSegredos(arq, { oracleSenha: '', apiKey: 'y' }, { plataforma: 'linux' }), /Senha do Oracle/);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ log

test('log: mascara CPF/CNPJ, segredos e erros; nunca grava a API Key', () => {
  assert.equal(mascararTexto('cliente 123.456.789-01 ok'), 'cliente ***.456.789-** ok');
  assert.equal(mascararTexto('CNPJ 12.345.678/0001-90'), 'CNPJ **.345.678/****-**');
  assert.equal(mascararTexto('doc 12345678000190 e 12345678901'), 'doc **.345.678/****-** e ***.456.789-**');
  assert.equal(mascararTexto('pedido 9876 nota 001234'), 'pedido 9876 nota 001234', 'números curtos ficam');
  const m = mascarar({ cnpj_cpf: '12345678000190', apiKey: 'segredo', cabecalhos: { 'x-api-key': 'k' }, ean: '17891234567890', erro: 'CPF 12345678901 duplicado' }) as Record<string, any>;
  assert.equal(m.cnpj_cpf, '**.345.678/****-**');
  assert.equal(m.apiKey, '***');
  assert.equal(m.cabecalhos['x-api-key'], '***');
  assert.equal(m.ean, '17891234567890', 'EAN fora de texto livre não é mascarado');
  assert.equal(m.erro, 'CPF ***.456.789-** duplicado');

  const pasta = pastaTemp('log-');
  try {
    const log = criarLogger({ pasta, nivel: 'info', retencaoDias: 90, relogio: () => new Date(2026, 9, 26, 10) });
    log.debug('nao_aparece');
    log.info('envio', { apiKey: 'abc', cnpj: '12345678000190', erro: new Error('falhou CPF 123.456.789-01') });
    const [arq] = readdirSync(pasta);
    assert.equal(arq, 'conector-2026-10-26.log');
    const linha = JSON.parse(readFileSync(join(pasta, arq!), 'utf8').trim());
    assert.equal(linha.evento, 'envio');
    assert.equal(linha.apiKey, '***');
    assert.equal(linha.cnpj, '**.345.678/****-**');
    assert.match(linha.erro.mensagem, /\*\*\*\.456\.789-\*\*/);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('log: apaga arquivos com mais de 90 dias', () => {
  const pasta = pastaTemp('log-');
  try {
    const agora = new Date(2026, 9, 26);
    const velho = join(pasta, 'conector-2026-06-01.log');
    writeFileSync(velho, '{}\n');
    const t = new Date(2026, 5, 1).getTime() / 1000;
    utimesSync(velho, t, t);
    writeFileSync(join(pasta, 'conector-2026-10-25.log'), '{}\n');
    writeFileSync(join(pasta, 'outro.txt'), 'x');
    const log = criarLogger({ pasta, nivel: 'info', retencaoDias: 90, relogio: () => agora });
    assert.equal(log.limparAntigos(), 1);
    assert.deepEqual(readdirSync(pasta).sort(), ['conector-2026-10-25.log', 'outro.txt']);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ config

const configBase = () => ({
  api: { urlBase: 'https://exemplo.supabase.co/functions/v1/integration-gateway/' },
  oracle: { connectString: 'srv:1521/ORCL', usuario: 'SYSTEM', schema: 'winthor', filial: '1' },
});

test('config: valores padrão, caminhos relativos à instalação e schema em maiúsculas', () => {
  const base = resolve('/opt/conector');
  const c = validarConfig(configBase(), base);
  assert.equal(c.api.urlBase, 'https://exemplo.supabase.co/functions/v1/integration-gateway');
  assert.equal(c.api.concorrencia, 2);
  assert.equal(c.oracle.schema, 'WINTHOR');
  assert.equal(c.fila.arquivo, join(base, 'dados', 'fila.db'));
  assert.equal(c.segredos.arquivo, join(base, 'config', 'segredos.dat'));
});

test('config: simulação nunca usa a fila real', () => {
  const base = resolve('/opt/c');
  const c = validarConfig({ ...configBase(), modo: 'simulacao', fila: { arquivo: 'dados/fila.db' } }, base);
  assert.equal(c.fila.arquivo, join(base, 'dados', 'fila-simulacao.db'));
});

test('config: erros explicados', () => {
  assert.throws(
    () => validarConfig({ api: { urlBase: 'http://exemplo.com', concorrencia: 5 }, oracle: { filial: 'um', schema: 'winthor;drop' } }, '/x'),
    (e: unknown) => {
      const p = (e as ErroConfig).problemas.join(' | ');
      return /HTTPS/.test(p) && /concorrencia/.test(p) && /filial/.test(p) && /schema/.test(p) && /connectString/.test(p);
    },
  );
});

// ------------------------------------------------------------------ backoff, erros, controles

test('backoff: cresce até 5 min e lê Retry-After em segundos ou data', () => {
  assert.equal(calcularEspera(1, () => 1), 1000);
  assert.equal(calcularEspera(1, () => 0), 500);
  assert.equal(calcularEspera(30, () => 1), 300_000);
  assert.equal(lerRetryAfter('7'), 7000);
  assert.equal(lerRetryAfter(new Date(Date.now() + 10_000).toUTCString(), Date.now()) !== null, true);
  assert.equal(lerRetryAfter('lixo'), null);
  assert.equal(lerRetryAfter('99999'), 300_000, 'teto de 5 min');
});

test('erros: classificação do texto do gateway', () => {
  assert.equal(classificarErroItem('error', "Parceiro 'X' nao encontrado."), 'REFERENCIA_NAO_ENCONTRADA');
  assert.equal(classificarErroItem('error', 'Campos ausentes: sku,descricao'), 'CAMPOS_OBRIGATORIOS');
  assert.equal(classificarErroItem('error', 'ITEMS_INVALID: produto X'), 'ITENS_INVALIDOS');
  assert.equal(classificarErroItem('error', 'deadlock detected'), 'ERRO_TEMPORARIO_BANCO');
  assert.equal(classificarErroItem('error', 'CANCELLATION_BLOCKED'), 'ERRO_VALIDACAO_GATEWAY', '"blocked" não é lock');
  assert.equal(classificarErroItem('id_alteracao_conflict', ''), 'ID_ALTERACAO_CONFLITO');
  assert.equal(descreverErro('ERRO_TEMPORARIO_BANCO').transitorio, true);
  assert.equal(descreverErro('CODIGO_NOVO').responsavel, 'suporte_logitrack');
});

test('lote adaptativo: corta se lento, cresce devagar se rápido, dobra se muito rápido, respeita teto', () => {
  const l = new LoteAdaptativo();
  assert.equal(l.tamanho('parceiro'), 200);
  l.registrarTempo('parceiro', 16_000);
  assert.equal(l.tamanho('parceiro'), 100);
  for (let i = 0; i < 9; i++) l.registrarTempo('parceiro', 4_000);
  assert.equal(l.tamanho('parceiro'), 100, 'ainda não cresceu');
  l.registrarTempo('parceiro', 4_000);
  assert.equal(l.tamanho('parceiro'), 125);

  // Gateway passou a responder muito rápido: de 5 para 100 em poucos lotes.
  const p = new LoteAdaptativo();
  for (let i = 0; i < 5; i++) p.registrarTempo('produto', 20_000);
  assert.equal(p.tamanho('produto'), 3);
  let lotes = 0;
  while (p.tamanho('produto') < 100 && lotes < 100) { p.registrarTempo('produto', 400); lotes++; }
  assert.equal(p.tamanho('produto'), 100);
  assert.ok(lotes <= 18, `levou ${lotes} lotes para voltar a 100`);
  for (let i = 0; i < 100; i++) l.registrarTempo('parceiro', 1_000);
  assert.equal(l.tamanho('parceiro'), 200, 'nunca passa do limite da API');
  l.limitar('parceiro', 80);
  for (let i = 0; i < 100; i++) l.registrarTempo('parceiro', 1_000);
  assert.equal(l.tamanho('parceiro'), 80, 'limite informado pelo servidor vira teto');
});

test('disjuntor: estados', () => {
  const d = new Disjuntor(3, 30_000);
  assert.equal(d.registrarFalhaTransitoria(0), false);
  d.registrarSucesso();
  d.registrarFalhaTransitoria(0); d.registrarFalhaTransitoria(0);
  assert.equal(d.registrarFalhaTransitoria(0), true);
  assert.equal(d.podeEnviar(), false);
  assert.equal(d.precisaTestarSaude(10_000), false);
  assert.equal(d.precisaTestarSaude(30_000), true);
  d.resultadoTesteSaude(true, 30_000);
  assert.equal(d.estado, 'MEIO_ABERTO');
  assert.equal(d.concorrenciaMaxima(2), 1);
  d.registrarSucesso();
  assert.equal(d.estado, 'FECHADO');
});

test('Idempotency-Key: estável por mensagem, nova a cada reprocessamento, no máximo 100 caracteres', () => {
  const base = { entidade: 'documento_saida', chave: 'WTH-PED-1', id: 10, geracao: 1 } as const;
  assert.equal(chaveIdempotencia(base), chaveIdempotencia({ ...base }));
  assert.notEqual(chaveIdempotencia(base), chaveIdempotencia({ ...base, geracao: 2 }));
  assert.ok(chaveIdempotencia({ ...base, chave: 'X'.repeat(200) }).length <= 100);
});

// ------------------------------------------------------------------ diagnóstico

function oracleFalso(opcoes: { semColuna?: string; semUpdate?: boolean } = {}): FonteDados {
  return {
    async consultar<T>(sql: string): Promise<T[]> {
      if (/all_tab_columns/i.test(sql)) {
        return VIEWS.flatMap((v) => v.colunas.filter((c) => !(v.nome === 'WMS_CLT_PEDIDOS' && c === opcoes.semColuna)).map((c) => ({ TABLE_NAME: v.nome, COLUMN_NAME: c }))) as unknown as T[];
      }
      return [];
    },
    async emBlocos() { return 0; },
    async testarPermissaoMarcacao() { if (opcoes.semUpdate) throw new Error('ORA-01031: insufficient privileges'); },
    async marcarPedidoConferido() { return { resultado: 'recusado' as const, motivo: 'teste' }; },
    versaoServidor: () => '19.0.0.0.0',
    async fechar() {},
  };
}

test('diagnóstico: tudo certo, com aviso de usuário SYSTEM', async () => {
  const gw = new GatewayFalso();
  await gw.iniciar();
  const pasta = pastaTemp('diag-');
  try {
    const cfg = validarConfig({ ...configBase(), api: { urlBase: gw.url } }, pasta);
    const itens = await executarDiagnostico(cfg, {
      lerSegredos: () => ({ oracleSenha: 'x', apiKey: gw.apiKey }),
      abrirOracle: async () => oracleFalso(),
      criarTransporte: (c, s) => new HttpTransporte(c.api.urlBase, s.apiKey, 5_000, null),
    });
    const falhas = itens.filter((i) => i.situacao === 'FALHA');
    assert.deepEqual(falhas, [], JSON.stringify(falhas));
    assert.equal(itens.find((i) => i.item === 'Usuário do conector')!.situacao, 'AVISO');
    assert.equal(itens.filter((i) => i.grupo === 'Views' && i.situacao === 'OK').length, 11);
    assert.equal(itens.find((i) => i.item === 'API Key')!.situacao, 'OK');
  } finally {
    rmSync(pasta, { recursive: true, force: true });
    await gw.parar();
  }
});

test('diagnóstico: coluna faltando, sem permissão de UPDATE e chave errada aparecem como FALHA', async () => {
  const gw = new GatewayFalso();
  await gw.iniciar();
  const pasta = pastaTemp('diag-');
  try {
    const cfg = validarConfig({ ...configBase(), api: { urlBase: gw.url } }, pasta);
    const itens = await executarDiagnostico(cfg, {
      lerSegredos: () => ({ oracleSenha: 'x', apiKey: 'errada' }),
      abrirOracle: async () => oracleFalso({ semColuna: 'NUMCAR', semUpdate: true }),
      criarTransporte: (c, s) => new HttpTransporte(c.api.urlBase, s.apiKey, 5_000, null),
    });
    const falha = (nome: string) => itens.find((i) => i.item === nome && i.situacao === 'FALHA');
    assert.match(falha('WMS_CLT_PEDIDOS')!.detalhe, /NUMCAR/);
    assert.match(falha('Permissão para marcar pedido (PCPEDC)')!.detalhe, /não tem a permissão/);
    assert.match(falha('API Key')!.detalhe, /401/);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
    await gw.parar();
  }
});

test('diagnóstico: erros Oracle traduzidos', () => {
  assert.match(explicarErroOracle('ORA-01017: invalid username/password'), /senha do Oracle incorretos/);
  assert.match(explicarErroOracle('NJS-138: connections to this database server version are not supported by node-oracledb in Thin mode'), /modo Thick/);
  assert.match(explicarErroOracle('NJS-116: password verifier type 0x939 is not supported by node-oracledb in Thin mode'), /Instant Client 19/);
  assert.match(explicarErroOracle('DPI-1047: Cannot locate a 64-bit Oracle Client library: "oci.dll not found"'), /Visual C\+\+/);
});

test('cofre no Windows: acha PowerShell e icacls pelo caminho do sistema, sem depender do PATH', async () => {
  const { resolverExecutavelWindows } = await import('../motor/cofre.js');
  const existentes = new Set(['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'C:\\Windows\\System32\\icacls.exe']);
  const env = { SystemRoot: 'C:\\Windows', PATH: 'C:\\oracle\\instantclient' };
  assert.equal(resolverExecutavelWindows('powershell', env, (c) => existentes.has(c)).caminho, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(resolverExecutavelWindows('icacls', env, (c) => existentes.has(c)).caminho, 'C:\\Windows\\System32\\icacls.exe');
  // Sem SystemRoot no ambiente: usa C:\Windows.
  assert.equal(resolverExecutavelWindows('powershell', {}, (c) => existentes.has(c)).caminho, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  // Só o PowerShell 7 instalado.
  const so7 = new Set(['C:\\Program Files\\PowerShell\\7\\pwsh.exe']);
  assert.equal(resolverExecutavelWindows('powershell', { ProgramFiles: 'C:\\Program Files' }, (c) => so7.has(c)).caminho, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe');
  // Nada encontrado: tenta pelo PATH, e informa onde procurou.
  const r = resolverExecutavelWindows('powershell', { SystemRoot: 'D:\\Win' }, () => false);
  assert.equal(r.caminho, 'powershell.exe');
  assert.ok(r.tentados.includes('D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'));
});

// ------------------------------------------------------------------ cofre no Windows (recursos simulados)

function recursosFalsos(o: { dpapi?: boolean; guid?: string | null; sid?: string | null; aclFalha?: boolean } = {}) {
  const acl: { caminho: string; sids: string[] }[] = [];
  const rec = {
    acl,
    dpapiProteger(b64: string) {
      if (!o.dpapi) throw new Error('powershell.exe não existe neste Windows');
      return Buffer.from(`DPAPI:${b64}`).toString('base64');
    },
    dpapiAbrir(b64: string) {
      if (!o.dpapi) throw new Error('powershell.exe não existe neste Windows');
      return Buffer.from(b64, 'base64').toString().replace(/^DPAPI:/, '');
    },
    idMaquina: () => (o.guid === undefined ? '3f2504e0-4f89-11d3-9a0c-0305e82c3301' : o.guid),
    sidUsuarioAtual: () => (o.sid === undefined ? 'S-1-5-21-111-222-333-1001' : o.sid),
    restringirAcesso(caminho: string, sids: string[]) {
      if (o.aclFalha) throw new Error('icacls.exe não existe neste Windows');
      acl.push({ caminho, sids });
    },
  };
  return rec;
}

test('cofre Windows com PowerShell: usa DPAPI e restringe a Administradores, SYSTEM, a conta do serviço e o usuário', () => {
  // SID publicado pela Microsoft para o serviço TrustedInstaller: prova que a conta do serviço é calculada certo.
  assert.equal(sidDoServico('TrustedInstaller'), 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464');
  const pasta = pastaTemp('cofre-win-');
  try {
    const arq = join(pasta, 'segredos.dat');
    const rec = recursosFalsos({ dpapi: true });
    const r = gravarSegredos(arq, { oracleSenha: 's', apiKey: 'k' }, { plataforma: 'win32', recursos: rec });
    assert.equal(r.metodo, 'dpapi-maquina');
    assert.deepEqual(r.avisos, []);
    assert.deepEqual(rec.acl, [{ caminho: arq, sids: ['S-1-5-32-544', 'S-1-5-18', sidDoServico(NOME_SERVICO), 'S-1-5-21-111-222-333-1001'] }]);
    assert.deepEqual(lerSegredos(arq, { plataforma: 'win32', recursos: rec }), { oracleSenha: 's', apiKey: 'k' });
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('cofre Windows "Lite" sem PowerShell: AES-256 com chave da máquina; não abre em outro computador', () => {
  const pasta = pastaTemp('cofre-lite-');
  try {
    const arq = join(pasta, 'segredos.dat');
    const rec = recursosFalsos({ dpapi: false });
    const r = gravarSegredos(arq, { oracleSenha: 'S3nh@', apiKey: 'chave-123' }, { plataforma: 'win32', recursos: rec });
    assert.equal(r.metodo, 'aes-256-gcm-maquina');
    assert.match(r.avisos[0]!, /PowerShell indisponível/);
    assert.equal(existsSync(arq + '.chave'), false, 'nenhuma chave gravada em disco');
    const bruto = readFileSync(arq, 'utf8');
    assert.ok(!bruto.includes('S3nh@') && !bruto.includes('chave-123'));
    assert.equal(rec.acl.length, 1);
    assert.deepEqual(lerSegredos(arq, { plataforma: 'win32', recursos: rec }), { oracleSenha: 'S3nh@', apiKey: 'chave-123' });
    const outraMaquina = recursosFalsos({ dpapi: false, guid: '00000000-0000-0000-0000-000000000000' });
    assert.throws(() => lerSegredos(arq, { plataforma: 'win32', recursos: outraMaquina }), /outro computador/);
    const semReg = recursosFalsos({ dpapi: false, guid: null });
    assert.throws(() => lerSegredos(arq, { plataforma: 'win32', recursos: semReg }), /identidade desta máquina/);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('cofre Windows sem PowerShell e sem reg.exe: chave em arquivo, ambos protegidos, com aviso', () => {
  const pasta = pastaTemp('cofre-min-');
  try {
    const arq = join(pasta, 'segredos.dat');
    const rec = recursosFalsos({ dpapi: false, guid: null });
    const r = gravarSegredos(arq, { oracleSenha: 's', apiKey: 'k' }, { plataforma: 'win32', recursos: rec });
    assert.equal(r.metodo, 'aes-256-gcm');
    assert.match(r.avisos[0]!, /chave em arquivo separado/);
    assert.deepEqual(rec.acl.map((a) => a.caminho), [arq, arq + '.chave']);
    assert.deepEqual(lerSegredos(arq, { plataforma: 'win32', recursos: rec }), { oracleSenha: 's', apiKey: 'k' });
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('cofre Windows: falha ao restringir permissões vira aviso, não erro', () => {
  const pasta = pastaTemp('cofre-acl-');
  try {
    const arq = join(pasta, 'segredos.dat');
    const rec = recursosFalsos({ dpapi: false, aclFalha: true, sid: null });
    const r = gravarSegredos(arq, { oracleSenha: 's', apiKey: 'k' }, { plataforma: 'win32', recursos: rec });
    assert.equal(r.metodo, 'aes-256-gcm-maquina');
    assert.ok(r.avisos.some((a) => /restringir as permissões/.test(a)));
    assert.deepEqual(lerSegredos(arq, { plataforma: 'win32', recursos: rec }), { oracleSenha: 's', apiKey: 'k' });
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('diagnóstico modo Thick: confere a pasta do Instant Client antes de conectar', async () => {
  const pasta = pastaTemp('thick-');
  try {
    const base = { ...configBase(), api: { urlBase: 'http://127.0.0.1:1' } };
    let tentouConectar = false;
    const dep = {
      lerSegredos: () => ({ oracleSenha: 'x', apiKey: 'k' }),
      abrirOracle: async () => { tentouConectar = true; return oracleFalso(); },
    };
    const semPasta = validarConfig({ ...base, oracle: { ...base.oracle, modoThick: true, libDir: join(pasta, 'nao-existe') } }, pasta);
    let itens = await executarDiagnostico(semPasta, dep);
    assert.match(itens.find((i) => i.item.startsWith('Oracle Instant Client'))!.detalhe, /não existe/);
    assert.equal(tentouConectar, false, 'não tenta conectar sem o cliente');

    const libDir = join(pasta, 'instantclient_19_32');
    mkdirSync(libDir);
    const semDll = validarConfig({ ...base, oracle: { ...base.oracle, modoThick: true, libDir } }, pasta);
    itens = await executarDiagnostico(semDll, dep);
    assert.match(itens.find((i) => i.item.startsWith('Oracle Instant Client'))!.detalhe, /não encontrado/);

    writeFileSync(join(libDir, process.platform === 'win32' ? 'oci.dll' : 'libclntsh.so'), '');
    itens = await executarDiagnostico(semDll, dep);
    assert.equal(itens.find((i) => i.item.startsWith('Oracle Instant Client'))!.situacao, 'OK');
    assert.equal(tentouConectar, true);
    assert.equal(itens.find((i) => i.item === 'Conexão')!.situacao, 'OK');
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});
