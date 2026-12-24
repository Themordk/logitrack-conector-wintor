import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fila } from '../motor/fila/fila.js';
import { Despachante } from '../motor/envio/despachante.js';
import { Disjuntor } from '../motor/envio/controle.js';
import { HttpTransporte, SimulacaoTransporte } from '../motor/envio/transporte.js';
import { loggerSilencioso } from '../motor/log.js';
import { GatewayFalso } from './gateway-falso.js';

let gw: GatewayFalso;
let fila: Fila;
let transporte: HttpTransporte;
const relogio = { agora: Date.now(), fn: () => relogio.agora };

beforeEach(async () => {
  gw = new GatewayFalso();
  await gw.iniciar();
  relogio.agora = Date.now();
  fila = new Fila(':memory:', { relogio: relogio.fn, aleatorio: () => 1 });
  transporte = new HttpTransporte(gw.url, gw.apiKey, 2_000, null);
});

afterEach(async () => {
  await transporte.fechar();
  fila.fechar();
  await gw.parar();
});

function despachante(extra: Partial<ConstructorParameters<typeof Despachante>[0]> = {}) {
  return new Despachante({ fila, transporte, log: loggerSilencioso, relogio: relogio.fn, ...extra });
}

function estados(entidade?: string): Record<string, number> {
  const rows = fila.db
    .prepare(`SELECT estado, COUNT(*) n FROM mensagem ${entidade ? 'WHERE entidade = ?' : ''} GROUP BY estado`)
    .all(...(entidade ? [entidade] : [])) as { estado: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.estado, r.n]));
}

const parceiro = (n: number) => ({ codigo_erp: `WTH-CLI-${n}`, cnpj: '12345678000190', razao_social: `C${n}` });

test('carga de 450 parceiros: lotes de 200, no máximo 2 requisições simultâneas, tudo confirmado', async () => {
  gw.atrasoMs = 30;
  for (let i = 1; i <= 450; i++) fila.enfileirar({ entidade: 'parceiro', codigoErp: `WTH-CLI-${i}`, payload: parceiro(i) });
  await despachante().processarAteOcioso();
  const tamanhos = gw.posts().map((c) => c.corpo.items.length).sort((a, b) => b - a);
  assert.deepEqual(tamanhos, [200, 200, 50]);
  assert.ok(gw.maxEmVoo <= 2, `máximo simultâneo ${gw.maxEmVoo}`);
  assert.deepEqual(estados(), { ENVIADO: 450 });
  assert.ok(gw.posts().every((c) => typeof c.cabecalhos['x-request-id'] === 'string'));
});

test('lote 207 misto: item recusado vai para quarentena com motivo; o resto é confirmado', async () => {
  gw.errosPorCodigo.set('WTH-CLI-2', 'Campos ausentes: cnpj');
  for (let i = 1; i <= 3; i++) fila.enfileirar({ entidade: 'parceiro', codigoErp: `WTH-CLI-${i}`, payload: parceiro(i) });
  await despachante().processarAteOcioso();
  assert.deepEqual(estados(), { ENVIADO: 2, QUARENTENA: 1 });
  const [q] = fila.listarQuarentena();
  assert.equal(q!.chave, 'WTH-CLI-2');
  assert.equal(q!.erro_codigo, 'CAMPOS_OBRIGATORIOS');
  assert.equal(gw.posts().length, 1, 'erro permanente não gera nova tentativa');
});

test('HTTP 500: nova tentativa com espera; sucesso depois', async () => {
  gw.roteiro.push({ status: 500 });
  fila.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { codigo_erp: 'G1', descricao: 'x' } });
  const d = despachante();
  await d.processarAteOcioso();
  assert.deepEqual(estados(), { RETENTATIVA: 1 });
  relogio.agora += 1_000;
  await d.processarAteOcioso();
  assert.deepEqual(estados(), { ENVIADO: 1 });
  assert.equal(fila.obter(1)!.tentativas, 2);
});

test('HTTP 429 com Retry-After: respeita a espera e reduz para 1 requisição simultânea', async () => {
  gw.roteiro.push({ status: 429, cabecalhos: { 'retry-after': '7' } });
  fila.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { codigo_erp: 'G1' } });
  const d = despachante();
  await d.processarAteOcioso();
  const m = fila.obter(1)!;
  assert.equal(m.erro_codigo, 'LIMITE_DE_TAXA');
  assert.equal(m.proxima_tentativa_em - relogio.agora, 7_000);
  assert.equal(d.limiteConcorrencia(), 1);
  relogio.agora += 61_000;
  assert.equal(d.limiteConcorrencia(), 2);
});

test('API Key recusada: para tudo sem gastar tentativas e retoma quando a chave volta a valer', async () => {
  const chaveCerta = gw.apiKey;
  gw.apiKey = 'outra';
  for (let i = 1; i <= 3; i++) fila.enfileirar({ entidade: 'parceiro', codigoErp: `WTH-CLI-${i}`, payload: parceiro(i) });
  const d = despachante({ intervaloTesteChaveMs: 300_000 });
  await d.processarAteOcioso();
  assert.ok(d.bloqueioChave, 'envio bloqueado');
  assert.equal(gw.posts().length, 1, 'parou depois do primeiro 401');
  assert.deepEqual(estados(), { PENDENTE: 3 });
  assert.equal(fila.obter(1)!.tentativas, 0, '401 não conta tentativa');
  await d.processarAteOcioso();
  assert.equal(gw.posts().length, 1, 'não insiste antes do intervalo');
  gw.apiKey = chaveCerta;
  relogio.agora += 300_000;
  await d.processarAteOcioso();
  assert.equal(d.bloqueioChave, null);
  assert.deepEqual(estados(), { ENVIADO: 3 });
});

test('disjuntor: 5 falhas seguidas param os envios; /health de volta libera um teste e normaliza', async () => {
  for (let i = 0; i < 5; i++) gw.roteiro.push({ status: 503 });
  for (let i = 1; i <= 6; i++) fila.enfileirar({ entidade: 'grupo', codigoErp: `G${i}`, payload: { codigo_erp: `G${i}` } });
  const d = despachante({ concorrencia: 1 });
  d.lote.limitar('grupo', 1); // uma requisição por item
  await d.processarAteOcioso();
  assert.equal(gw.posts().length, 5, 'cinco tentativas, depois parou');
  assert.equal(d.disjuntor.estado, 'ABERTO');
  assert.equal(estados().PENDENTE, 1, 'o sexto item nem chegou a ser tentado');
  relogio.agora += 10_000;
  await d.processarAteOcioso();
  assert.equal(gw.posts().length, 5, 'com o disjuntor aberto nada é enviado');
  assert.equal(gw.chamadas.filter((c) => c.caminho === '/health').length, 0, 'health só depois de 30 s');
  relogio.agora += 21_000;
  await d.processarAteOcioso();
  assert.equal(gw.chamadas.filter((c) => c.caminho === '/health').length, 1);
  assert.equal(d.disjuntor.estado, 'FECHADO', 'health ok -> uma requisição de teste -> fechado');
  relogio.agora += 300_000;
  await d.processarAteOcioso();
  assert.deepEqual(estados(), { ENVIADO: 6 });
});

test('disjuntor: health ok mas a requisição de teste falha -> volta a abrir', async () => {
  for (let i = 0; i < 6; i++) gw.roteiro.push({ status: 502 });
  for (let i = 1; i <= 6; i++) fila.enfileirar({ entidade: 'grupo', codigoErp: `G${i}`, payload: { codigo_erp: `G${i}` } });
  const d = despachante({ concorrencia: 1 });
  d.lote.limitar('grupo', 1);
  await d.processarAteOcioso();
  assert.equal(d.disjuntor.estado, 'ABERTO');
  relogio.agora += 31_000;
  await d.processarAteOcioso();
  assert.equal(gw.posts().length, 6, 'só uma requisição de teste');
  assert.equal(d.disjuntor.estado, 'ABERTO');
});

test('tempo esgotado: nova tentativa e lote reduzido pela metade', async () => {
  gw.roteiro.push({ status: 207, atrasoMs: 2_500 });
  for (let i = 1; i <= 4; i++) fila.enfileirar({ entidade: 'grupo', codigoErp: `G${i}`, payload: { codigo_erp: `G${i}` } });
  const d = despachante();
  await d.processarAteOcioso();
  assert.equal(fila.obter(1)!.erro_codigo, 'TEMPO_ESGOTADO');
  assert.equal(d.lote.tamanho('grupo'), 25);
  relogio.agora += 1_000;
  await d.processarAteOcioso();
  assert.deepEqual(estados(), { ENVIADO: 4 });
});

test('servidor com limite menor ("Max N itens"): ajusta o lote e reenvia sem perder tentativa', async () => {
  gw.limiteForcado = 20;
  for (let i = 1; i <= 45; i++) fila.enfileirar({ entidade: 'parceiro', codigoErp: `WTH-CLI-${i}`, payload: parceiro(i) });
  const d = despachante();
  await d.processarAteOcioso();
  assert.deepEqual(estados(), { ENVIADO: 45 });
  assert.equal(d.lote.tamanho('parceiro'), 20);
  assert.equal(fila.obter(1)!.tentativas, 1);
});

test('dependência ponta a ponta: pedido espera o cliente e o produto, que são enviados antes', async () => {
  fila.enfileirar({
    entidade: 'documento_saida', codigoErp: 'WTH-PED-1', linhas: 1,
    payload: { codigo_erp: 'WTH-PED-1', parceiro_codigo_erp: 'WTH-CLI-1', itens: [{ produto_codigo_erp: 'WTH-PROD-1', quantidade: 1 }] },
  });
  fila.enfileirar({ entidade: 'produto', codigoErp: 'WTH-PROD-1', payload: { codigo_erp: 'WTH-PROD-1' } });
  fila.enfileirar({ entidade: 'parceiro', codigoErp: 'WTH-CLI-1', payload: parceiro(1) });
  await despachante().processarAteOcioso();
  const caminhos = gw.posts().map((c) => c.caminho);
  assert.equal(caminhos.at(-1), '/movements/documentos-saida/batch', 'o pedido é o último');
  assert.deepEqual(new Set(caminhos.slice(0, 2)), new Set(['/master-data/parceiros/batch', '/master-data/produtos/batch']));
  assert.deepEqual(estados(), { ENVIADO: 3 });
});

test('reenvio de documento já gravado (queda depois do envio) é tratado como sucesso', async () => {
  gw.gravados.set('parceiros', new Map([['WTH-CLI-1', 'p1']]));
  gw.documentos.set('documentos-saida', new Map([['WTH-PED-1', { id: 'd1', codigo_erp: 'WTH-PED-1', id_alteracao: null, status: 0, itens: [] }]]));
  fila.db.exec(`INSERT INTO registro (entidade, chave, codigo_erp, hash, enviado_em) VALUES ('parceiro','WTH-CLI-1','WTH-CLI-1','h',0)`);
  fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'WTH-PED-1', payload: { codigo_erp: 'WTH-PED-1', parceiro_codigo_erp: 'WTH-CLI-1' } });
  await despachante().processarAteOcioso();
  const m = fila.obter(1)!;
  assert.equal(m.estado, 'ENVIADO');
  assert.equal(m.status_resposta, 'already_exists');
  assert.equal(m.id_logitrack, 'd1');
});

test('cancelamento: RETRY_LATER repete com a mesma Idempotency-Key; 422 vai para quarentena', async () => {
  gw.gravados.set('documentos-saida', new Map([['P1', 'd1'], ['P2', 'd2']]));
  for (const p of ['P1', 'P2']) {
    fila.enfileirar({ entidade: 'documento_saida', codigoErp: p, payload: { codigo_erp: p } });
  }
  fila.db.exec(`UPDATE mensagem SET estado = 'ENVIADO'`);
  fila.db.exec(`INSERT INTO registro (entidade, chave, codigo_erp, hash, enviado_em) VALUES ('documento_saida','P1','P1','h',0),('documento_saida','P2','P2','h',0)`);
  gw.roteiroCancelamento.set('P1', [{ status: 409, corpo: { success: false, error: { code: 'RETRY_LATER', message: 'em uso' } }, cabecalhos: { 'retry-after': '3' } }]);
  gw.roteiroCancelamento.set('P2', [{ status: 422, corpo: { success: false, error: { code: 'CANCELAMENTO_NAO_PERMITIDO', message: 'em conferência' } } }]);
  fila.enfileirarCancelamento({ entidade: 'documento_saida', codigoErp: 'P1' });
  fila.enfileirarCancelamento({ entidade: 'documento_saida', codigoErp: 'P2' });
  const d = despachante();
  await d.processarAteOcioso();
  relogio.agora += 3_000;
  await d.processarAteOcioso();
  const cancelP1 = gw.posts().filter((c) => c.caminho.includes('/P1/cancel'));
  assert.equal(cancelP1.length, 2);
  assert.equal(cancelP1[0]!.cabecalhos['idempotency-key'], cancelP1[1]!.cabecalhos['idempotency-key']);
  const msgs = fila.db.prepare(`SELECT chave, estado, erro_codigo, status_resposta FROM mensagem WHERE operacao = 'cancelar' ORDER BY chave`).all();
  assert.deepEqual(msgs.map((m: any) => [m.chave, m.estado, m.erro_codigo ?? m.status_resposta]), [
    ['P1', 'ENVIADO', 'cancelled'],
    ['P2', 'QUARENTENA', 'CANCELAMENTO_RECUSADO'],
  ]);
  assert.equal(d.disjuntor.estado, 'FECHADO', 'recusa de negócio não abre o disjuntor');
});

test('cancelamento de alteração usa ?id_alteracao', async () => {
  fila.db.exec(`INSERT INTO registro (entidade, chave, codigo_erp, hash, enviado_em) VALUES ('documento_saida','P5#A1','P5','h',0)`);
  gw.roteiroCancelamento.set('P5', [{ status: 200, corpo: { success: true, data: { status: 'cancelled' } } }]);
  fila.enfileirarCancelamento({ entidade: 'documento_saida', codigoErp: 'P5', chave: 'P5#A1' });
  await despachante().processarAteOcioso();
  assert.equal(gw.posts()[0]!.caminho, '/movements/documentos-saida/P5/cancel?id_alteracao=A1');
});

test('pós-processamento (marcar pedido no Winthor): roda depois do aceite e repete se falhar', async () => {
  gw.gravados.set('parceiros', new Map([['WTH-CLI-1', 'p1']]));
  fila.db.exec(`INSERT INTO registro (entidade, chave, codigo_erp, hash, enviado_em) VALUES ('parceiro','WTH-CLI-1','WTH-CLI-1','h',0)`);
  fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'WTH-PED-7', payload: { codigo_erp: 'WTH-PED-7', parceiro_codigo_erp: 'WTH-CLI-1' } });
  let chamadas = 0;
  const d = despachante({
    posProcessadores: {
      documento_saida: async () => {
        chamadas++;
        if (chamadas === 1) throw new Error('ORA-03113 conexão perdida');
      },
    },
  });
  await d.processarAteOcioso();
  assert.equal(chamadas, 1);
  assert.equal(fila.obter(1)!.pos_pendente, 1, 'continua pendente depois da falha');
  relogio.agora += 60_000;
  await d.processarAteOcioso();
  assert.equal(chamadas, 2);
  assert.equal(fila.obter(1)!.pos_pendente, 0);
  assert.equal(gw.posts().length, 1, 'o pedido não foi reenviado ao LogiTrack');
});

test('parar() espera o envio em andamento e não deixa nada em ENVIANDO', async () => {
  gw.atrasoMs = 200;
  fila.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { codigo_erp: 'G1' } });
  const d = despachante();
  d.iniciar();
  await new Promise((r) => setTimeout(r, 50));
  await d.parar();
  assert.deepEqual(estados(), { ENVIADO: 1 });
});

test('modo simulação: grava os payloads em arquivo e não chama a rede', async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'sim-'));
  try {
    const sim = new SimulacaoTransporte(pasta);
    for (let i = 1; i <= 3; i++) fila.enfileirar({ entidade: 'parceiro', codigoErp: `WTH-CLI-${i}`, payload: parceiro(i) });
    await new Despachante({ fila, transporte: sim, log: loggerSilencioso, relogio: relogio.fn }).processarAteOcioso();
    assert.deepEqual(estados(), { ENVIADO: 3 });
    assert.equal(readdirSync(pasta).length, 1);
    assert.equal(gw.chamadas.length, 0);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('rede fora do ar: falha temporária e nada se perde', async () => {
  const semRede = new HttpTransporte('http://127.0.0.1:1', 'x', 1_000, null);
  fila.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { codigo_erp: 'G1' } });
  await new Despachante({ fila, transporte: semRede, log: loggerSilencioso, relogio: relogio.fn, disjuntor: new Disjuntor() }).processarAteOcioso();
  await semRede.fechar();
  const m = fila.obter(1)!;
  assert.equal(m.estado, 'RETENTATIVA');
  assert.equal(m.erro_codigo, 'REDE_INDISPONIVEL');
});
