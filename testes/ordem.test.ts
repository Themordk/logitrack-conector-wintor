import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { dependenciasDoPayload, PRIORIDADE } from '../motor/contrato.js';
import { Fila } from '../motor/fila/fila.js';
import { Despachante } from '../motor/envio/despachante.js';
import { HttpTransporte } from '../motor/envio/transporte.js';
import { loggerSilencioso } from '../motor/log.js';
import { GatewayFalso } from './gateway-falso.js';

// ------------------------------------------------------------------ leitura das referências

test('referências lidas do payload, por entidade', () => {
  assert.deepEqual(dependenciasDoPayload('parceiro', { codigo_erp: 'WTH-CLI-1', rota_codigo_erp: 'WTH-ROTA-3' }), [
    { entidade: 'rota', chave: 'WTH-ROTA-3' },
  ]);
  assert.deepEqual(dependenciasDoPayload('produto', { parceiro_codigo_erp: 'WTH-FORN-9', grupo_codigo_erp: 'WTH-GRP-2' }), [
    { entidade: 'parceiro', chave: 'WTH-FORN-9' },
    { entidade: 'grupo', chave: 'WTH-GRP-2' },
  ]);
  assert.deepEqual(
    dependenciasDoPayload('documento_saida', {
      parceiro_codigo_erp: 'WTH-CLI-1', tipo_saida_codigo_erp: 'WTH-TS-VENDA', rota_codigo_erp: 'WTH-ROTA-3',
      itens: [{ produto_codigo_erp: 'WTH-PROD-1' }, { produto_codigo_erp: 'WTH-PROD-2' }, { produto_codigo_erp: 'WTH-PROD-1' }],
    }),
    [
      { entidade: 'parceiro', chave: 'WTH-CLI-1' },
      { entidade: 'tipo_saida', chave: 'WTH-TS-VENDA' },
      { entidade: 'rota', chave: 'WTH-ROTA-3' },
      { entidade: 'produto', chave: 'WTH-PROD-1' },
      { entidade: 'produto', chave: 'WTH-PROD-2' },
    ],
    'produto repetido nos itens aparece uma vez',
  );
  assert.deepEqual(
    dependenciasDoPayload('documento_entrada', { parceiro_codigo_erp: 'WTH-CLI-5', tipo_entrada_codigo_erp: 'WTH-TE-ED', itens: [{ produto_codigo_erp: 'WTH-PROD-3' }] }),
    [
      { entidade: 'parceiro', chave: 'WTH-CLI-5' },
      { entidade: 'tipo_entrada', chave: 'WTH-TE-ED' },
      { entidade: 'produto', chave: 'WTH-PROD-3' },
    ],
  );
  assert.deepEqual(dependenciasDoPayload('parceiro', { rota_codigo_erp: null }), [], 'referência vazia é ignorada');
  assert.deepEqual(dependenciasDoPayload('parceiro', { rota_codigo_erp: '  ' }), []);
  assert.deepEqual(dependenciasDoPayload('grupo', { codigo_erp: 'G' }), [], 'cadastros base não dependem de nada');
});

test('a fila aplica as referências sozinha, soma as extras declaradas e ignora autorreferência', () => {
  const fila = new Fila(':memory:');
  fila.enfileirar({
    entidade: 'documento_saida', codigoErp: 'WTH-PED-1',
    payload: { codigo_erp: 'WTH-PED-1', parceiro_codigo_erp: 'WTH-CLI-1', itens: [{ produto_codigo_erp: 'WTH-PROD-1' }] },
    dependencias: [{ entidade: 'parceiro', chave: 'WTH-CLI-1' }, { entidade: 'documento_saida', chave: 'WTH-PED-1' }, { entidade: 'grupo', chave: 'EXTRA' }],
  });
  const deps = fila.db.prepare('SELECT entidade, chave FROM mensagem_dependencia ORDER BY entidade, chave').all();
  assert.deepEqual(deps.map((d: any) => `${d.entidade}:${d.chave}`), ['grupo:EXTRA', 'parceiro:WTH-CLI-1', 'produto:WTH-PROD-1']);
  fila.fechar();
});

test('nova versão de um registro recalcula as referências', () => {
  const fila = new Fila(':memory:');
  fila.enfileirar({ entidade: 'parceiro', codigoErp: 'C1', payload: { codigo_erp: 'C1', rota_codigo_erp: 'R1' } });
  fila.enfileirar({ entidade: 'parceiro', codigoErp: 'C1', payload: { codigo_erp: 'C1', rota_codigo_erp: 'R2' } });
  const deps = fila.db.prepare('SELECT chave FROM mensagem_dependencia').all();
  assert.deepEqual(deps.map((d: any) => d.chave), ['R2']);
  fila.fechar();
});

// ------------------------------------------------------------------ sequência completa

let gw: GatewayFalso;
let fila: Fila;
let transporte: HttpTransporte;
const relogio = { agora: Date.now(), fn: () => relogio.agora };

beforeEach(async () => {
  gw = new GatewayFalso();
  await gw.iniciar();
  gw.atrasoMs = 5;
  relogio.agora = Date.now();
  fila = new Fila(':memory:', { relogio: relogio.fn, dependenciaTimeoutMs: 3_600_000 });
  transporte = new HttpTransporte(gw.url, gw.apiKey, 5_000, null);
});

afterEach(async () => {
  await transporte.fechar();
  fila.fechar();
  await gw.parar();
});

/** Posição em que o registro foi gravado no gateway. */
function posicao(entidade: string, codigo: string): number {
  const i = gw.ordemGravacao.indexOf(`${entidade}:${codigo}`);
  assert.ok(i >= 0, `${entidade}:${codigo} não foi gravado`);
  return i;
}

test('sequência da documentação respeitada mesmo com tudo enfileirado em ordem invertida', async () => {
  // 9º documentos de saída
  fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'WTH-PED-1', linhas: 2, payload: {
    codigo_erp: 'WTH-PED-1', numero_pedido: 1, parceiro_codigo_erp: 'WTH-CLI-1', tipo_saida_codigo_erp: 'WTH-TS-VENDA',
    rota_codigo_erp: 'WTH-ROTA-1', itens: [{ produto_codigo_erp: 'WTH-PROD-1', quantidade: 2 }, { produto_codigo_erp: 'WTH-PROD-2', quantidade: 1 }] } });
  fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'WTH-REQ-7', linhas: 1, payload: {
    codigo_erp: 'WTH-REQ-7', numero_pedido: 7, parceiro_codigo_erp: 'WTH-INTERNO', tipo_saida_codigo_erp: 'WTH-TS-REQ',
    itens: [{ produto_codigo_erp: 'WTH-PROD-2', quantidade: 3 }] } });
  // 8º documentos de entrada (compra e devolução de cliente)
  fila.enfileirar({ entidade: 'documento_entrada', codigoErp: 'WTH-NFE-100', linhas: 1, payload: {
    codigo_erp: 'WTH-NFE-100', parceiro_codigo_erp: 'WTH-FORN-9', tipo_entrada_codigo_erp: 'WTH-TE-E',
    itens: [{ produto_codigo_erp: 'WTH-PROD-1', quantidade: 50 }] } });
  fila.enfileirar({ entidade: 'documento_entrada', codigoErp: 'WTH-NFE-101', linhas: 1, payload: {
    codigo_erp: 'WTH-NFE-101', parceiro_codigo_erp: 'WTH-CLI-1', tipo_entrada_codigo_erp: 'WTH-TE-ED',
    itens: [{ produto_codigo_erp: 'WTH-PROD-2', quantidade: 1 }] } });
  // 7º produtos
  fila.enfileirar({ entidade: 'produto', codigoErp: 'WTH-PROD-1', payload: { codigo_erp: 'WTH-PROD-1', parceiro_codigo_erp: 'WTH-FORN-9', grupo_codigo_erp: 'WTH-GRP-1' } });
  fila.enfileirar({ entidade: 'produto', codigoErp: 'WTH-PROD-2', payload: { codigo_erp: 'WTH-PROD-2', parceiro_codigo_erp: 'WTH-FORN-9', grupo_codigo_erp: 'WTH-GRP-2' } });
  // 6º parceiros
  fila.enfileirar({ entidade: 'parceiro', codigoErp: 'WTH-CLI-1', payload: { codigo_erp: 'WTH-CLI-1', rota_codigo_erp: 'WTH-ROTA-1' } });
  fila.enfileirar({ entidade: 'parceiro', codigoErp: 'WTH-FORN-9', payload: { codigo_erp: 'WTH-FORN-9' } });
  fila.enfileirar({ entidade: 'parceiro', codigoErp: 'WTH-INTERNO', payload: { codigo_erp: 'WTH-INTERNO' } });
  // 4º grupos, 3º rotas, 2º e 1º tipos
  fila.enfileirar({ entidade: 'grupo', codigoErp: 'WTH-GRP-1', payload: { codigo_erp: 'WTH-GRP-1' } });
  fila.enfileirar({ entidade: 'grupo', codigoErp: 'WTH-GRP-2', payload: { codigo_erp: 'WTH-GRP-2' } });
  fila.enfileirar({ entidade: 'rota', codigoErp: 'WTH-ROTA-1', payload: { codigo_erp: 'WTH-ROTA-1' } });
  fila.enfileirar({ entidade: 'tipo_saida', codigoErp: 'WTH-TS-VENDA', payload: { codigo_erp: 'WTH-TS-VENDA' } });
  fila.enfileirar({ entidade: 'tipo_saida', codigoErp: 'WTH-TS-REQ', payload: { codigo_erp: 'WTH-TS-REQ' } });
  fila.enfileirar({ entidade: 'tipo_entrada', codigoErp: 'WTH-TE-E', payload: { codigo_erp: 'WTH-TE-E' } });
  fila.enfileirar({ entidade: 'tipo_entrada', codigoErp: 'WTH-TE-ED', payload: { codigo_erp: 'WTH-TE-ED' } });

  await new Despachante({ fila, transporte, log: loggerSilencioso, relogio: relogio.fn }).processarAteOcioso();

  const naoEnviados = fila.db.prepare(`SELECT entidade, chave, estado, erro_mensagem FROM mensagem WHERE estado <> 'ENVIADO'`).all();
  assert.deepEqual(naoEnviados, [], 'tudo aceito, nada em quarentena');
  assert.deepEqual(gw.vinculosPerdidos, [], 'nenhum vínculo opcional (rota, grupo) descartado');

  // Cada registro foi gravado depois de TUDO o que ele cita (conferido a partir do próprio payload).
  assertReferenciasAntes([
    ['parceiros', 'WTH-CLI-1', [['rotas', 'WTH-ROTA-1']]],
    ['produtos', 'WTH-PROD-1', [['parceiros', 'WTH-FORN-9'], ['grupos', 'WTH-GRP-1']]],
    ['produtos', 'WTH-PROD-2', [['parceiros', 'WTH-FORN-9'], ['grupos', 'WTH-GRP-2']]],
    ['documentos-entrada', 'WTH-NFE-100', [['parceiros', 'WTH-FORN-9'], ['tipos-entrada', 'WTH-TE-E'], ['produtos', 'WTH-PROD-1']]],
    ['documentos-entrada', 'WTH-NFE-101', [['parceiros', 'WTH-CLI-1'], ['tipos-entrada', 'WTH-TE-ED'], ['produtos', 'WTH-PROD-2']]],
    ['documentos-saida', 'WTH-PED-1', [['parceiros', 'WTH-CLI-1'], ['tipos-saida', 'WTH-TS-VENDA'], ['rotas', 'WTH-ROTA-1'], ['produtos', 'WTH-PROD-1'], ['produtos', 'WTH-PROD-2']]],
    ['documentos-saida', 'WTH-REQ-7', [['parceiros', 'WTH-INTERNO'], ['tipos-saida', 'WTH-TS-REQ'], ['produtos', 'WTH-PROD-2']]],
  ]);
});

function assertReferenciasAntes(casos: [string, string, [string, string][]][]): void {
  for (const [ent, cod, refs] of casos) {
    const pos = posicao(ent, cod);
    for (const [entRef, codRef] of refs) {
      assert.ok(posicao(entRef, codRef) < pos, `${entRef}:${codRef} deveria ser gravado antes de ${ent}:${cod}`);
    }
  }
}

test('volume: 300 parceiros, 300 produtos e 40 pedidos de 20 itens, invertidos — nenhum erro e nenhum vínculo perdido', async () => {
  for (let p = 1; p <= 40; p++) {
    const itens = Array.from({ length: 20 }, (_, i) => ({ produto_codigo_erp: `WTH-PROD-${((p * 7 + i * 13) % 300) + 1}`, quantidade: 1 }));
    fila.enfileirar({ entidade: 'documento_saida', codigoErp: `WTH-PED-${p}`, linhas: 20, payload: {
      codigo_erp: `WTH-PED-${p}`, parceiro_codigo_erp: `WTH-CLI-${p}`, tipo_saida_codigo_erp: 'WTH-TS-VENDA',
      rota_codigo_erp: `WTH-ROTA-${(p % 5) + 1}`, itens } });
  }
  for (let i = 300; i >= 1; i--) {
    fila.enfileirar({ entidade: 'produto', codigoErp: `WTH-PROD-${i}`, payload: { codigo_erp: `WTH-PROD-${i}`, parceiro_codigo_erp: `WTH-FORN-${(i % 30) + 1}`, grupo_codigo_erp: `WTH-GRP-${(i % 8) + 1}` } });
  }
  for (let i = 300; i >= 1; i--) {
    const cod = i <= 270 ? `WTH-CLI-${i}` : `WTH-FORN-${i - 270}`;
    fila.enfileirar({ entidade: 'parceiro', codigoErp: cod, payload: { codigo_erp: cod, rota_codigo_erp: `WTH-ROTA-${(i % 5) + 1}` } });
  }
  for (let i = 8; i >= 1; i--) fila.enfileirar({ entidade: 'grupo', codigoErp: `WTH-GRP-${i}`, payload: { codigo_erp: `WTH-GRP-${i}` } });
  for (let i = 5; i >= 1; i--) fila.enfileirar({ entidade: 'rota', codigoErp: `WTH-ROTA-${i}`, payload: { codigo_erp: `WTH-ROTA-${i}` } });
  fila.enfileirar({ entidade: 'tipo_saida', codigoErp: 'WTH-TS-VENDA', payload: { codigo_erp: 'WTH-TS-VENDA' } });

  await new Despachante({ fila, transporte, log: loggerSilencioso, relogio: relogio.fn }).processarAteOcioso(120_000);

  const resumo = fila.db.prepare(`SELECT estado, COUNT(*) n FROM mensagem GROUP BY estado`).all();
  assert.deepEqual(resumo.map((r: any) => [r.estado, r.n]), [['ENVIADO', 654]]);
  assert.deepEqual(gw.vinculosPerdidos, []);
  assert.ok(gw.maxEmVoo <= 2);
  // Cada pedido foi gravado depois do cliente, da rota, do tipo e de cada produto dos seus itens.
  const casos: [string, string, [string, string][]][] = [];
  for (let p = 1; p <= 40; p++) {
    const refs: [string, string][] = [['parceiros', `WTH-CLI-${p}`], ['rotas', `WTH-ROTA-${(p % 5) + 1}`], ['tipos-saida', 'WTH-TS-VENDA']];
    for (let i = 0; i < 20; i++) refs.push(['produtos', `WTH-PROD-${((p * 7 + i * 13) % 300) + 1}`]);
    casos.push(['documentos-saida', `WTH-PED-${p}`, refs]);
  }
  for (let i = 1; i <= 300; i++) casos.push(['produtos', `WTH-PROD-${i}`, [['parceiros', `WTH-FORN-${(i % 30) + 1}`], ['grupos', `WTH-GRP-${(i % 8) + 1}`]]]);
  assertReferenciasAntes(casos);
});

test('cadastro citado que nunca chega: o registro espera e vai para a quarentena dizendo o que falta (não é enviado incompleto)', async () => {
  fila.enfileirar({ entidade: 'parceiro', codigoErp: 'WTH-CLI-1', payload: { codigo_erp: 'WTH-CLI-1', rota_codigo_erp: 'WTH-ROTA-99' } });
  const d = new Despachante({ fila, transporte, log: loggerSilencioso, relogio: relogio.fn });
  await d.processarAteOcioso();
  assert.equal(gw.posts().length, 0, 'o parceiro não foi enviado sem a rota');
  assert.equal(fila.obter(1)!.estado, 'AGUARDANDO_DEP');
  relogio.agora += 3_600_001;
  await d.processarAteOcioso();
  const [q] = fila.listarQuarentena();
  assert.equal(q!.erro_codigo, 'DEPENDENCIA_AUSENTE');
  assert.match(q!.erro_mensagem!, /rota WTH-ROTA-99/);
  // A rota aparece no Winthor: o parceiro sai da quarentena e é enviado completo.
  fila.enfileirar({ entidade: 'rota', codigoErp: 'WTH-ROTA-99', payload: { codigo_erp: 'WTH-ROTA-99' } });
  await d.processarAteOcioso();
  assert.equal(fila.obter(1)!.estado, 'ENVIADO');
  assert.deepEqual(gw.vinculosPerdidos, []);
});

test('pedido urgente não espera a carga inteira de cadastros', async () => {
  for (let i = 1; i <= 250; i++) fila.enfileirar({ entidade: 'produto', codigoErp: `WTH-PROD-${i}`, payload: { codigo_erp: `WTH-PROD-${i}` } });
  fila.enfileirar({ entidade: 'parceiro', codigoErp: 'WTH-CLI-1', payload: { codigo_erp: 'WTH-CLI-1' } });
  fila.enfileirar({ entidade: 'tipo_saida', codigoErp: 'WTH-TS-VENDA', payload: { codigo_erp: 'WTH-TS-VENDA' } });
  fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'WTH-PED-1', linhas: 1, prioridade: PRIORIDADE.PEDIDO, payload: {
    codigo_erp: 'WTH-PED-1', parceiro_codigo_erp: 'WTH-CLI-1', tipo_saida_codigo_erp: 'WTH-TS-VENDA', itens: [{ produto_codigo_erp: 'WTH-PROD-250' }] } });
  await new Despachante({ fila, transporte, log: loggerSilencioso, relogio: relogio.fn, concorrencia: 1 }).processarAteOcioso();
  const pedido = posicao('documentos-saida', 'WTH-PED-1');
  assert.ok(pedido < 200, `o pedido saiu na posição ${pedido}, antes de terminar os 250 produtos`);
  assert.ok(posicao('produtos', 'WTH-PROD-250') < pedido, 'mas só depois do produto que ele cita');
});
