import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validarConfig } from '../motor/config.js';
import { gravarSegredos } from '../motor/cofre.js';
import { montarConector, type Tarefa } from '../winthor/montagem.js';
import type { FonteDados } from '../winthor/oracle/fonte.js';
import { GatewayFalso } from './gateway-falso.js';

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('serviço: Oracle fora do ar na partida não derruba o serviço; envia a fila e reconecta depois', async () => {
  const gw = new GatewayFalso();
  await gw.iniciar();
  const pasta = mkdtempSync(join(tmpdir(), 'svc-'));
  try {
    const cfg = validarConfig({
      api: { urlBase: gw.url },
      oracle: { connectString: 'x:1521/y', usuario: 'SYSTEM', schema: 'WINTHOR', filial: '1' },
    }, pasta);
    gravarSegredos(cfg.segredos.arquivo, { oracleSenha: 's', apiKey: gw.apiKey }, { plataforma: 'linux' });

    let tentativas = 0;
    let execucoes = 0;
    const fonte = { async fechar() {}, versaoServidor: () => '19' } as unknown as FonteDados;
    const tarefa: Tarefa = { nome: 'teste', intervaloMs: 50, async executar() { execucoes++; } };
    const c = montarConector(cfg, {
      tarefas: [tarefa],
      intervaloReconexaoOracleMs: 100,
      abrirOracle: async () => {
        tentativas++;
        if (tentativas < 3) throw new Error('ORA-12541: TNS:no listener');
        return fonte;
      },
    });
    c.fila.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { codigo_erp: 'G1', descricao: 'x' } });
    c.iniciar();
    await esperar(150);
    assert.equal(c.oracle(), null, 'ainda sem Oracle');
    assert.equal(execucoes, 0, 'leitura do Winthor não roda sem Oracle');
    assert.equal(gw.posts().length, 1, 'a fila foi enviada mesmo sem Oracle');
    await esperar(400);
    assert.equal(tentativas, 3);
    assert.ok(c.oracle(), 'reconectou');
    assert.ok(execucoes >= 1, 'leitura começou depois de reconectar');
    await c.parar();

    const [arq] = readdirSync(cfg.log.pasta);
    const eventos = readFileSync(join(cfg.log.pasta, arq!), 'utf8').trim().split('\n').map((l) => JSON.parse(l).evento);
    assert.ok(eventos.includes('oracle.indisponivel'));
    assert.ok(eventos.includes('servico.iniciado'));
    assert.ok(eventos.includes('servico.parado'));
    const indisp = readFileSync(join(cfg.log.pasta, arq!), 'utf8').split('\n').find((l) => l.includes('oracle.indisponivel'))!;
    assert.match(JSON.parse(indisp).mensagem, /não respondeu na porta/);
  } finally {
    rmSync(pasta, { recursive: true, force: true });
    await gw.parar();
  }
});

test('trava: dois processos não usam a mesma fila; queda do dono solta a trava, mesmo com o número do processo reaproveitado', async () => {
  const { adquirirTrava, ErroTrava } = await import('../motor/trava.js');
  const { existsSync, writeFileSync } = await import('node:fs');
  const { spawn } = await import('node:child_process');
  const pasta = mkdtempSync(join(tmpdir(), 'trava-'));
  try {
    const fila = join(pasta, 'dados', 'fila.db');
    const liberar = adquirirTrava(fila);
    assert.throws(() => adquirirTrava(fila), (e) => e instanceof ErroTrava && e.pid === process.pid);
    liberar();
    assert.equal(existsSync(`${fila}.pid`), false);

    // Outro processo segura a trava e é derrubado sem aviso.
    const modulo = new URL('../motor/trava.js', import.meta.url).href;
    const outro = spawn(process.execPath, ['--input-type=module', '-e', `import { adquirirTrava } from ${JSON.stringify(modulo)}; adquirirTrava(${JSON.stringify(fila)}); console.log('ok'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((r) => outro.stdout.once('data', r));
    assert.throws(() => adquirirTrava(fila), ErroTrava);
    const saiu = new Promise((r) => outro.once('exit', r));
    outro.kill('SIGKILL');
    await saiu;
    writeFileSync(`${fila}.pid`, String(process.ppid)); // o número agora é de um programa vivo
    adquirirTrava(fila)();
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('erro inesperado no meio do envio não deixa item preso em ENVIANDO', async () => {
  const { Fila } = await import('../motor/fila/fila.js');
  const { Despachante } = await import('../motor/envio/despachante.js');
  const { loggerSilencioso } = await import('../motor/log.js');
  const fila = new Fila(':memory:');
  fila.enfileirar({ entidade: 'grupo', codigoErp: 'G1', payload: { codigo_erp: 'G1' } });
  const transporte = { async enviar(): Promise<never> { throw new Error('não deveria chegar aqui'); }, async fechar() {} };
  const d = new Despachante({ fila, transporte: transporte as any, log: loggerSilencioso });
  (d as any).falhaTransitoria = () => { throw new Error('defeito no conector'); };
  await d.processarAteOcioso(2_000);
  const m = fila.obter(1)!;
  assert.equal(m.estado, 'RETENTATIVA');
  assert.equal(m.erro_codigo, 'ERRO_INTERNO_CONECTOR');
  fila.fechar();
});
