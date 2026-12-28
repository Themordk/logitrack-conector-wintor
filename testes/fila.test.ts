import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fila } from '../motor/fila/fila.js';
import { PRIORIDADE } from '../motor/contrato.js';

function relogioFalso(inicio = 1_700_000_000_000) {
  const r = { agora: inicio, fn: () => r.agora };
  return r;
}

const ok = (fila: Fila, id: number) => fila.marcarEnviado(id, { statusResposta: 'created', requestId: 'r', idLogitrack: 'uuid' });

test('enfileirar: novo, sem mudança após aceito e coalescência de versões', () => {
  const fila = new Fila(':memory:');
  assert.equal(fila.enfileirar({ entidade: 'parceiro', codigoErp: 'WTH-CLI-1', payload: { a: 1 } }), 'novo');
  assert.equal(fila.enfileirar({ entidade: 'parceiro', codigoErp: 'WTH-CLI-1', payload: { a: 1 } }), 'sem_mudanca');
  assert.equal(fila.enfileirar({ entidade: 'parceiro', codigoErp: 'WTH-CLI-1', payload: { a: 2 } }), 'atualizado');
  const lote = fila.reservarLote('parceiro', 'upsert', 10);
  assert.equal(lote.length, 1, 'só uma versão sai');
  assert.deepEqual(JSON.parse(lote[0]!.payload!), { a: 2 }, 'sai a versão mais nova');
  ok(fila, lote[0]!.id);
  assert.equal(fila.enfileirar({ entidade: 'parceiro', codigoErp: 'WTH-CLI-1', payload: { a: 2 } }), 'sem_mudanca', 'conteúdo já aceito não reenvia');
  assert.equal(fila.enfileirar({ entidade: 'parceiro', codigoErp: 'WTH-CLI-1', payload: { a: 3 } }), 'novo', 'mudança depois do aceite gera envio');
  fila.fechar();
});

test('hash ignora ordem das chaves do payload', () => {
  const fila = new Fila(':memory:');
  fila.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { a: 1, b: 2 } });
  assert.equal(fila.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { b: 2, a: 1 } }), 'sem_mudanca');
  fila.fechar();
});

test('dependências: bloqueia, promove o cadastro e libera depois do aceite', () => {
  const fila = new Fila(':memory:');
  fila.enfileirar({
    entidade: 'documento_saida', codigoErp: 'WTH-PED-1', payload: { x: 1 }, linhas: 2,
    dependencias: [{ entidade: 'parceiro', chave: 'WTH-CLI-9' }],
  });
  fila.enfileirar({ entidade: 'parceiro', codigoErp: 'WTH-CLI-9', payload: { p: 1 } });
  const d = fila.avaliarDependencias();
  assert.equal(d.bloqueadas, 1);
  assert.equal(d.promovidas, 1);
  assert.equal(fila.proximoGrupo()?.entidade, 'parceiro', 'cadastro sai antes');
  const [parc] = fila.reservarLote('parceiro', 'upsert', 10);
  assert.equal(parc!.prioridade, PRIORIDADE.PEDIDO, 'cadastro herdou a prioridade do pedido');
  assert.equal(fila.reservarLote('documento_saida', 'upsert', 10).length, 0, 'pedido ainda não sai');
  ok(fila, parc!.id);
  assert.equal(fila.avaliarDependencias().liberadas, 1);
  assert.equal(fila.reservarLote('documento_saida', 'upsert', 10).length, 1);
  fila.fechar();
});

test('dependência ausente vai para quarentena após o prazo e volta sozinha quando chega', () => {
  const r = relogioFalso();
  const fila = new Fila(':memory:', { relogio: r.fn, dependenciaTimeoutMs: 60_000 });
  fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'P1', payload: {}, dependencias: [{ entidade: 'produto', chave: 'WTH-PROD-7' }] });
  fila.avaliarDependencias();
  r.agora += 61_000;
  assert.equal(fila.avaliarDependencias().expiradas, 1);
  const [q] = fila.listarQuarentena();
  assert.equal(q!.erro_codigo, 'DEPENDENCIA_AUSENTE');
  assert.match(q!.erro_mensagem!, /produto WTH-PROD-7 \(não está na fila\)/);
  fila.enfileirar({ entidade: 'produto', codigoErp: 'WTH-PROD-7', payload: {} });
  const [prod] = fila.reservarLote('produto', 'upsert', 10);
  ok(fila, prod!.id);
  assert.equal(fila.avaliarDependencias().liberadas, 1);
  assert.equal(fila.listarQuarentena().length, 0);
  fila.fechar();
});

test('ordem por chave: cancelamento espera envio em voo; reenvio espera cancelamento', () => {
  const fila = new Fila(':memory:');
  fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'P1', payload: { v: 1 } });
  const [m1] = fila.reservarLote('documento_saida', 'upsert', 10);
  assert.equal(fila.enfileirarCancelamento({ entidade: 'documento_saida', codigoErp: 'P1' }), 'novo');
  assert.equal(fila.reservarLote('documento_saida', 'cancelar', 1).length, 0, 'cancelamento espera o envio em voo');
  ok(fila, m1!.id);
  assert.equal(fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'P1', payload: { v: 2 } }), 'novo');
  assert.equal(fila.reservarLote('documento_saida', 'upsert', 10).length, 0, 'reenvio espera o cancelamento');
  const [c] = fila.reservarLote('documento_saida', 'cancelar', 1);
  fila.marcarEnviado(c!.id, { statusResposta: 'cancelled', requestId: 'r' });
  assert.equal(fila.registroDe('documento_saida', 'P1')!.cancelado_em !== null, true);
  const [reenvio] = fila.reservarLote('documento_saida', 'upsert', 10);
  assert.deepEqual(JSON.parse(reenvio!.payload!), { v: 2 });
  fila.fechar();
});

test('reenvio do mesmo conteúdo depois de cancelado não é ignorado', () => {
  const fila = new Fila(':memory:');
  fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'P2', payload: { v: 1 } });
  ok(fila, fila.reservarLote('documento_saida', 'upsert', 10)[0]!.id);
  fila.enfileirarCancelamento({ entidade: 'documento_saida', codigoErp: 'P2' });
  fila.marcarEnviado(fila.reservarLote('documento_saida', 'cancelar', 1)[0]!.id, { statusResposta: 'cancelled', requestId: 'r' });
  assert.equal(fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'P2', payload: { v: 1 } }), 'novo');
  fila.fechar();
});

test('cancelar documento que nunca chegou ao LogiTrack só descarta a versão pendente', () => {
  const fila = new Fila(':memory:');
  fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'P3', payload: {} });
  assert.equal(fila.enfileirarCancelamento({ entidade: 'documento_saida', codigoErp: 'P3' }), 'descartado');
  assert.equal(fila.proximoGrupo(), null, 'nada para enviar');
  assert.throws(() => fila.enfileirarCancelamento({ entidade: 'parceiro', codigoErp: 'X' }), /não aceita cancelamento/);
  fila.fechar();
});

test('cancelamento não fica preso atrás de versão que foi para quarentena durante o envio', () => {
  const fila = new Fila(':memory:');
  fila.enfileirar({ entidade: 'documento_saida', codigoErp: 'P9', payload: { v: 1 } });
  const [emVoo] = fila.reservarLote('documento_saida', 'upsert', 10);
  assert.equal(fila.enfileirarCancelamento({ entidade: 'documento_saida', codigoErp: 'P9' }), 'novo');
  fila.marcarQuarentena(emVoo!.id, { codigo: 'ITENS_INVALIDOS', mensagem: 'x' });
  const [c] = fila.reservarLote('documento_saida', 'cancelar', 1);
  assert.ok(c, 'cancelamento sai mesmo com a versão anterior em quarentena');
  fila.marcarEnviado(c.id, { statusResposta: 'not_found', requestId: 'r' });
  assert.equal(fila.obter(emVoo!.id)!.estado, 'DESCARTADO', 'versão obsoleta sai da quarentena');
  fila.fechar();
});

test('nova versão de um registro em quarentena tira da quarentena (coalescência)', () => {
  const fila = new Fila(':memory:');
  fila.enfileirar({ entidade: 'documento_entrada', codigoErp: 'N1', payload: { v: 1 } });
  ok(fila, fila.reservarLote('documento_entrada', 'upsert', 10)[0]!.id);
  fila.enfileirar({ entidade: 'documento_entrada', codigoErp: 'N1', chave: 'N1#A1', payload: { v: 2 } });
  const [alt] = fila.reservarLote('documento_entrada', 'upsert', 10);
  fila.marcarQuarentena(alt!.id, { codigo: 'ITENS_INVALIDOS', mensagem: 'x' });
  fila.enfileirar({ entidade: 'documento_entrada', codigoErp: 'N1', chave: 'N1#A1', payload: { v: 3 } });
  assert.equal(fila.listarQuarentena().length, 0, 'nova versão tira da quarentena (coalescência)');
  fila.fechar();
});

test('falha temporária: espera crescente e quarentena depois do prazo máximo', () => {
  const r = relogioFalso();
  const fila = new Fila(':memory:', { relogio: r.fn, aleatorio: () => 1, retentativaMaxMs: 3_600_000 });
  fila.enfileirar({ entidade: 'rota', codigoErp: 'R1', payload: {} });
  const esperas: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [m] = fila.reservarLote('rota', 'upsert', 1);
    assert.ok(m, `tentativa ${i + 1} disponível`);
    fila.marcarRetentativa(m.id, { codigo: 'GATEWAY_INDISPONIVEL', mensagem: '503' });
    const depois = fila.obter(m.id)!;
    esperas.push(depois.proxima_tentativa_em - r.agora);
    assert.equal(fila.reservarLote('rota', 'upsert', 1).length, 0, 'não sai antes da hora');
    r.agora = depois.proxima_tentativa_em;
  }
  assert.deepEqual(esperas, [1000, 2000, 4000, 8000]);
  r.agora += 3_600_000;
  const [m] = fila.reservarLote('rota', 'upsert', 1);
  assert.equal(fila.marcarRetentativa(m!.id, { codigo: 'ERRO_TEMPORARIO_BANCO', mensagem: 'deadlock' }), 'QUARENTENA');
  assert.equal(fila.obter(m!.id)!.erro_codigo, 'RETENTATIVAS_ESGOTADAS');
  fila.fechar();
});

test('Retry-After maior que o backoff é respeitado', () => {
  const r = relogioFalso();
  const fila = new Fila(':memory:', { relogio: r.fn, aleatorio: () => 1 });
  fila.enfileirar({ entidade: 'rota', codigoErp: 'R1', payload: {} });
  const [m] = fila.reservarLote('rota', 'upsert', 1);
  fila.marcarRetentativa(m!.id, { codigo: 'LIMITE_DE_TAXA', mensagem: '429', retryAfterMs: 7_000 });
  assert.equal(fila.obter(m!.id)!.proxima_tentativa_em - r.agora, 7_000);
  fila.fechar();
});

test('limite de linhas por requisição de documentos', () => {
  const fila = new Fila(':memory:');
  for (let i = 1; i <= 5; i++) fila.enfileirar({ entidade: 'documento_saida', codigoErp: `P${i}`, payload: { i }, linhas: 600 });
  assert.equal(fila.reservarLote('documento_saida', 'upsert', 10, 1500).length, 2, '600+600 cabe; +600 passa de 1500');
  fila.fechar();
});

test('queda no meio do envio: ENVIANDO volta para PENDENTE ao reabrir o arquivo', () => {
  const pasta = mkdtempSync(join(tmpdir(), 'fila-'));
  try {
    const arquivo = join(pasta, 'fila.db');
    const f1 = new Fila(arquivo);
    f1.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { d: 'x' } });
    f1.enfileirar({ entidade: 'grupo', codigoErp: 'G2', payload: { d: 'y' } });
    assert.equal(f1.reservarLote('grupo', 'upsert', 10).length, 2);
    f1.fechar(); // "queda"
    const f2 = new Fila(arquivo);
    assert.equal(f2.recuperarAposQueda(), 2);
    assert.equal(f2.reservarLote('grupo', 'upsert', 10).length, 2);
    assert.equal(f2.verificarIntegridade(), 'ok');
    f2.fechar();
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('reprocessar: devolve da quarentena, muda a geração e audita', () => {
  const fila = new Fila(':memory:');
  fila.enfileirar({ entidade: 'parceiro', codigoErp: 'C1', payload: {} });
  const [m] = fila.reservarLote('parceiro', 'upsert', 1);
  fila.marcarQuarentena(m!.id, { codigo: 'CAMPOS_OBRIGATORIOS', mensagem: 'cnpj' });
  assert.equal(fila.reprocessar({ codigo: 'CAMPOS_OBRIGATORIOS', usuario: 'suporte' }), 1);
  const depois = fila.obter(m!.id)!;
  assert.equal(depois.estado, 'PENDENTE');
  assert.equal(depois.geracao, 2);
  const audit = fila.db.prepare('SELECT * FROM operacao_manual').all() as { usuario: string; afetados: number }[];
  assert.equal(audit[0]!.usuario, 'suporte');
  assert.equal(audit[0]!.afetados, 1);
  fila.fechar();
});

test('limpeza apaga histórico finalizado antigo, mas mantém o registro do último envio', () => {
  const r = relogioFalso();
  const fila = new Fila(':memory:', { relogio: r.fn });
  fila.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { a: 1 } });
  ok(fila, fila.reservarLote('grupo', 'upsert', 1)[0]!.id);
  r.agora += 31 * 86_400_000;
  assert.equal(fila.limparAntigas(30), 1);
  assert.equal(fila.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { a: 1 } }), 'sem_mudanca');
  fila.fechar();
});
