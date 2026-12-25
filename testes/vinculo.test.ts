import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validarConfig } from '../motor/config.js';
import { gravarSegredos } from '../motor/cofre.js';
import { calcularSelo } from '../motor/envio/selo.js';
import { versaoMaior } from '../motor/vinculo.js';
import { montarConector, type OpcoesMontagem, type Tarefa } from '../winthor/montagem.js';
import type { FonteDados } from '../winthor/oracle/fonte.js';
import { conectorFalso, GatewayFalso } from './gateway-falso.js';

const ate = async (cond: () => boolean, oque: string, ms = 5_000) => {
  const fim = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > fim) assert.fail(`não aconteceu: ${oque}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cenario(fn: (x: { gw: GatewayFalso; pasta(): string; abrir(pasta: string, op?: OpcoesMontagem): ReturnType<typeof montarConector> }) => Promise<void>): Promise<void> {
  const gw = new GatewayFalso();
  await gw.iniciar();
  const pastas: string[] = [];
  const abertos: ReturnType<typeof montarConector>[] = [];
  try {
    await fn({
      gw,
      pasta() { const p = mkdtempSync(join(tmpdir(), 'vinc-')); pastas.push(p); return p; },
      abrir(pasta, op = {}) {
        const cfg = validarConfig({ api: { urlBase: gw.url }, oracle: { connectString: 'x:1521/y', usuario: 'LEITOR', schema: 'WINTHOR', filial: '1' } }, pasta);
        gravarSegredos(cfg.segredos.arquivo, { oracleSenha: 's', apiKey: gw.apiKey }, { plataforma: 'linux' });
        const c = montarConector(cfg, {
          tarefas: [], abrirOracle: async () => ({ async fechar() {}, versaoServidor: () => '19', consultar: async () => [{ VERSAO: '1.0' }] }) as unknown as FonteDados,
          esperaVinculoMs: { recusado: 60, semSuporte: 60_000, falha: 60, resultado: 20 }, ...op,
        });
        abertos.push(c);
        return c;
      },
    });
  } finally {
    for (const c of abertos) await c.parar().catch(() => undefined);
    await gw.parar();
    for (const p of pastas) rmSync(p, { recursive: true, force: true });
  }
}
const grupo = (n: number) => ({ entidade: 'grupo' as const, codigoErp: `G${n}`, payload: { codigo_erp: `G${n}`, descricao: 'x' } });

test('selo: mesma conta do banco do WMS, sem depender da ordem nem de erro de ponto flutuante', () => {
  const itens = [
    { produto_codigo_erp: '102', quantidade: 1.0000005 }, { produto_codigo_erp: ' 101 ', quantidade: 0.1, codigo_item_erp: 'L2' },
    { produto_codigo_erp: '101', quantidade: 0.2, codigo_item_erp: 'L10' }, { produto_codigo_erp: 'ÇA', quantidade: 1e-7 }, { produto_codigo_erp: '9', quantidade: 1234567.891 },
  ];
  const s = calcularSelo(itens);
  // Valor devolvido por integracao.fn_selo_itens para os mesmos itens.
  assert.deepEqual(s, { versao: 1, linhas: 5, quantidade: '1234569.191001', codigo: 'bb16a3298bac0adf7fe00d9a26d65d7f0d1d8ad215be9d00488d5c21c972b45f' });
  assert.deepEqual(calcularSelo([...itens].reverse()), s);
  assert.notEqual(calcularSelo(itens.slice(1)).codigo, s.codigo);
  assert.equal(calcularSelo([{ produto_codigo_erp: '1', quantidade: 0.1 }, { produto_codigo_erp: '1', quantidade: 0.2 }]).quantidade, '0.300000');
});

test('selo no envio: documento que muda no caminho é recusado inteiro, vai de novo uma vez e só então para', async () => {
  await cenario(async ({ gw, pasta, abrir }) => {
    const c = abrir(pasta());
    for (const [entidade, codigoErp] of [['parceiro', 'P1'], ['tipo_saida', 'T1'], ['produto', '101'], ['produto', '102']] as const) c.fila.enfileirar({ entidade, codigoErp, payload: { codigo_erp: codigoErp } });
    const doc = (n: string) => ({ entidade: 'documento_saida' as const, codigoErp: n, payload: { codigo_erp: n, numero_pedido: 1, parceiro_codigo_erp: 'P1', tipo_saida_codigo_erp: 'T1', itens: [{ produto_codigo_erp: '101', quantidade: 2 }, { produto_codigo_erp: '102', quantidade: 3 }] } });
    gw.estragarItens = 1;
    c.fila.enfileirar(doc('PED-1'));
    await c.despachante.processarAteOcioso(2_000);
    assert.equal(gw.documento('documentos-saida', 'PED-1'), undefined, 'nada foi gravado pela metade');
    c.fila.db.exec('UPDATE mensagem SET proxima_tentativa_em = 0');
    await c.despachante.processarAteOcioso(2_000);
    assert.equal(gw.documento('documentos-saida', 'PED-1')?.itens.length, 2);
    assert.equal(gw.posts().at(-1)!.corpo.items[0].selo.linhas, 2);
    gw.estragarItens = 2;
    c.fila.enfileirar(doc('PED-2'));
    for (let i = 0; i < 3; i++) { await c.despachante.processarAteOcioso(2_000); c.fila.db.exec('UPDATE mensagem SET proxima_tentativa_em = 0'); }
    const m = c.fila.db.prepare("SELECT estado, erro_codigo FROM mensagem WHERE chave = 'PED-2'").get() as any;
    assert.deepEqual({ ...m }, { estado: 'QUARENTENA', erro_codigo: 'SELO_DIFERENTE' });
  });
});

test('WMS sem as rotas novas: o conector trabalha como antes', async () => {
  await cenario(async ({ gw, pasta, abrir }) => {
    const c = abrir(pasta());
    c.fila.enfileirar(grupo(1));
    c.iniciar();
    await ate(() => c.vinculo().situacao === 'sem_suporte' && gw.gravado('grupos', 'G1'), 'envio sem as rotas');
    assert.equal(gw.posts()[0]!.cabecalhos['x-instalacao-id'], undefined);
  });
});

test('um computador por empresa: o segundo é recusado, não lê nem envia, e assume quando liberam a troca', async () => {
  await cenario(async ({ gw, pasta, abrir }) => {
    gw.conector = conectorFalso();
    const a = abrir(pasta());
    a.fila.enfileirar(grupo(1));
    a.iniciar();
    await ate(() => gw.gravado('grupos', 'G1') && a.vinculo().situacao === 'ativo', 'A registrado e enviando');
    assert.match(String(gw.posts().at(-1)!.cabecalhos['x-instalacao-id']), /^[0-9a-f-]{36}$/);

    let leiturasB = 0;
    const tarefa: Tarefa = { nome: 'teste', intervaloMs: 20, async executar() { leiturasB++; } };
    const b = abrir(pasta(), { tarefas: [tarefa] });
    b.fila.enfileirar(grupo(2));
    b.iniciar();
    await ate(() => b.vinculo().situacao === 'recusado', 'B recusado');
    assert.equal(b.vinculo().codigo, 'INSTALACAO_ATIVA');
    assert.ok(b.vinculo().outroComputador);
    await esperar(60);
    const antes = leiturasB;
    await esperar(120);
    assert.equal(leiturasB, antes, 'B parou de ler');
    assert.equal(b.rodarRotina('teste'), 'bloqueado');
    assert.equal(gw.gravado('grupos', 'G2'), false);

    gw.conector!.trocaLiberada = true;
    await ate(() => gw.gravado('grupos', 'G2') && b.vinculo().situacao === 'ativo', 'B assume e envia o que esperava');
    await ate(() => leiturasB > antes, 'B volta a ler');
    a.fila.enfileirar(grupo(3));
    await ate(() => a.vinculo().situacao === 'recusado', 'A percebe que foi substituído');
    assert.equal(gw.gravado('grupos', 'G3'), false);
    const m = a.fila.db.prepare("SELECT estado, tentativas FROM mensagem WHERE chave = 'G3'").get() as any;
    assert.notEqual(m.estado, 'QUARENTENA', 'nada se perde nem vira erro');
  });
});

test('o número da instalação sobrevive ao reinício; pasta copiada para outro computador recebe outro', async () => {
  await cenario(async ({ gw, pasta, abrir }) => {
    gw.conector = conectorFalso();
    const p = pasta();
    const a = abrir(p);
    a.iniciar();
    await ate(() => a.vinculo().situacao === 'ativo', 'registro');
    const numero = gw.conector.ativa!.numero;
    await a.parar();
    const registros = () => gw.chamadas.filter((x) => x.caminho === '/connector/instalacao').length;
    const antes = registros();
    const a2 = abrir(p);
    a2.iniciar();
    await ate(() => a2.vinculo().situacao === 'ativo', 'volta só com o sinal');
    assert.equal(registros(), antes);
    await a2.parar();
    const arq = join(p, 'instalacao.json');
    const caminho = [arq, join(p, 'dados', 'instalacao.json')].find((x) => { try { readFileSync(x); return true; } catch { return false; } })!;
    assert.equal(JSON.parse(readFileSync(caminho, 'utf8')).numero, numero);
    writeFileSync(caminho, JSON.stringify({ numero, computador: 'OUTRO-PC', registrada: true }));
    const copia = abrir(p);
    copia.iniciar();
    await ate(() => copia.vinculo().situacao === 'recusado', 'a cópia pede liberação');
    assert.notEqual(JSON.parse(readFileSync(caminho, 'utf8')).numero, numero);
  });
});

test('desativado no WMS: para e não volta sozinho ao reiniciar; volta quando alguém salva a configuração', async () => {
  await cenario(async ({ gw, pasta, abrir }) => {
    gw.conector = conectorFalso();
    const p = pasta();
    const a = abrir(p);
    a.iniciar();
    await ate(() => a.vinculo().situacao === 'ativo', 'registro');
    gw.conector.desativadas.add(gw.conector.ativa!.numero);
    gw.conector.ativa = null;
    a.fila.enfileirar(grupo(1));
    await ate(() => a.vinculo().codigo === 'INSTALACAO_DESATIVADA', 'percebe');
    await a.parar();
    const a2 = abrir(p);
    a2.iniciar();
    await ate(() => a2.vinculo().codigo === 'INSTALACAO_DESATIVADA', 'continua desativado');
    await esperar(200);
    assert.equal(gw.conector.ativa, null);
    a2.esquecerRegistro();
    await a2.parar();
    const a3 = abrir(p);
    a3.iniciar();
    await ate(() => gw.gravado('grupos', 'G1'), 'volta depois de salvar');
  });
});

test('ações a distância: cada pedido roda uma vez, o resultado volta, e só as três ações existem', async () => {
  await cenario(async ({ gw, pasta, abrir }) => {
    gw.conector = conectorFalso();
    let leituras = 0;
    const tarefa: Tarefa = { nome: 'pedidos', titulo: 'Pedidos', intervaloMs: 3_600_000, async executar() { leituras++; } } as Tarefa;
    const c = abrir(pasta(), { tarefas: [tarefa] });
    const id = Array.from({ length: 6 }, () => randomUUID());
    gw.conector.acoes = [
      { id: id[0]!, tipo: 'rodar_rotina', rotina: 'pedidos' }, { id: id[1]!, tipo: 'rodar_rotina', rotina: 'inexistente' }, { id: id[2]!, tipo: 'comando', rotina: 'rm -rf' },
      { id: id[3]!, tipo: 'diagnostico' }, { id: id[4]!, tipo: 'tentar_de_novo', documento: 'PED-9' }, { id: id[5]!, tipo: 'diagnostico', expira_em: '2020-01-01T00:00:00Z' },
    ];
    c.fila.registrarPendencia({ entidade: 'documento_saida', chave: 'PED-9', codigo: 'PEDIDO_DIFERENTE', mensagem: 'x' });
    c.iniciar();
    await ate(() => gw.conector!.resultados.length >= 6, 'os seis resultados', 20_000);
    const r = new Map(gw.conector.resultados.map((x) => [x.id, x]));
    assert.equal(gw.conector.resultados.length, 6, 'um resultado por pedido');
    assert.equal(r.get(id[0]!)!.resultado, 'ok');
    assert.equal(r.get(id[1]!)!.resultado, 'erro');
    assert.match(r.get(id[2]!)!.detalhe, /não aceita/);
    assert.match(r.get(id[3]!)!.detalhe, /itens/);
    assert.match(r.get(id[4]!)!.detalhe, /PED-9 voltou/);
    assert.match(r.get(id[5]!)!.detalhe, /venceu/);
    const feitas = leituras;
    // O WMS entrega de novo um pedido que já rodou: não repete.
    gw.conector.acoes = [{ id: id[0]!, tipo: 'rodar_rotina', rotina: 'pedidos' }];
    const n = gw.conector.sinais.length;
    await c.parar();
    const c2 = abrir(c.cfg.fila.arquivo.replace(/[\\/](dados[\\/])?[^\\/]+$/, ''), { tarefas: [{ ...tarefa, intervaloMs: 3_600_000 }] });
    c2.iniciar();
    await ate(() => gw.conector!.sinais.length > n, 'novo sinal');
    await esperar(100);
    assert.equal(gw.conector.resultados.filter((x) => x.id === id[0]).length, 1);
    assert.ok(leituras <= feitas + 1, 'só a leitura da partida');
    const s = gw.conector.sinais.at(-1);
    assert.equal(s.versao_views, '1.0');
    assert.ok(s.versao_views_pedida && s.fila && Array.isArray(s.rotinas) && s.disco_livre_gb > 0);
  });
});

test('versão nova: só avisa quando a do WMS é mesmo maior', () => {
  assert.equal(versaoMaior('0.10.0', '0.9.9'), true);
  assert.equal(versaoMaior('0.8.0', '0.8.0'), false);
  assert.equal(versaoMaior('0.8.0-beta.1', '0.8.0'), false);
});
