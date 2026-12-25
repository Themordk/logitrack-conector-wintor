#!/usr/bin/env node
/**
 * Conector Winthor -> CORE LogiTrack — linha de comando.
 *
 *   conector configurar          grava senha do Oracle e API Key (cifradas)
 *   conector diagnostico [--json] confere Oracle, views, API, disco e relógio
 *   conector servico             roda continuamente (o serviço do Windows chama este)
 *   conector enviar-pendentes    envia o que estiver na fila e sai
 *   conector fila                resumo da fila
 *   conector quarentena          lista o que está parado e por quê
 *   conector reprocessar         devolve itens da quarentena para a fila
 *   conector carga-cadastros     lê os cadastros do Winthor, envia e mostra o relatório
 *   conector avisos              avisos de saneamento de cadastro
 *   conector exportar-csv        planilhas para o cliente conferir os dados
 *   conector reenviar            reenvia registros já aceitos (ex.: depois de ajuste no WMS)
 *   conector status, gerar-sql, autoteste, importar-04, instalar-servico, remover-servico
 *   conector versao
 *
 * Opção comum: --config <arquivo>  (padrão: a pasta de dados; em desenvolvimento, config/conector.json)
 */
import { userInfo } from 'node:os';
import { createInterface } from 'node:readline';
import { carregarConfig, ErroConfig, PORTA_API_LOCAL, type ConfigConector } from '../motor/config.js';
import { gravarSegredos, lerSegredos } from '../motor/cofre.js';
import { ehEntidade } from '../motor/contrato.js';
import { executarDiagnostico, formatarDiagnostico } from '../winthor/diagnostico.js';
import { descreverErro } from '../motor/erros.js';
import { VERSAO_CONECTOR } from '../motor/envio/transporte.js';
import type { Fila } from '../motor/fila/fila.js';
import { abrirFilaCifrada } from '../motor/servico.js';
import { criarLogger, loggerSilencioso } from '../motor/log.js';
import { aplicarFuso } from '../motor/fuso.js';
import { caminhoConfig, caminhoToken, caminhoTokenAdmin, pastaDados } from '../motor/caminhos.js';
import { montarConector } from '../winthor/montagem.js';
import { gerarScripts } from '../winthor/sql.js';
import { comandoTeste } from './assistente.js';
import { autoteste } from './autoteste.js';
import { hospedar } from './hospedeiro.js';
import { importarInstalacaoAntiga } from './importacao.js';
import { iniciarServico, instalarServico, pararServico, protegerPastaDados, removerServico } from './instalacao.js';
import { lerCadastros, type ContagemEntidade } from '../winthor/leitores/cadastros.js';
import { acompanharPedidos, lerNfEntrada, lerPedidos, type ContagemMovimentos } from '../winthor/leitores/movimentos.js';
import { lerNotasSaida } from '../winthor/leitores/nota-saida.js';
import { ENTIDADES_CADASTRO, exportarCsv } from '../winthor/exportar.js';
import { FonteOracle } from '../winthor/oracle/fonte.js';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

type Opcoes = Record<string, string | true>;

function lerArgs(argv: string[]): { comando: string; op: Opcoes } {
  const [comando = 'ajuda', ...resto] = argv;
  const op: Opcoes = {};
  for (let i = 0; i < resto.length; i++) {
    const a = resto[i]!;
    if (!a.startsWith('--')) continue;
    const nome = a.slice(2);
    const prox = resto[i + 1];
    if (prox !== undefined && !prox.startsWith('--')) {
      op[nome] = prox;
      i++;
    } else {
      op[nome] = true;
    }
  }
  return { comando, op };
}

function texto(op: Opcoes, nome: string): string | undefined {
  const v = op[nome];
  return typeof v === 'string' ? v : undefined;
}

function caminhoDaConfig(op: Opcoes): string {
  return resolve(texto(op, 'config') ?? caminhoConfig());
}

function config(op: Opcoes): ConfigConector {
  const cfg = carregarConfig(caminhoDaConfig(op));
  aplicarFuso(cfg.fuso);
  return cfg;
}

/** Leitor de linhas compartilhado para entrada sem terminal (ex.: respostas enviadas por script). */
let linhasEntrada: AsyncIterator<string> | null = null;

async function lerLinhaSemTerminal(): Promise<string> {
  linhasEntrada ??= createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
  const r = await linhasEntrada.next();
  if (r.done) throw new Error('A entrada terminou antes da resposta.');
  return r.value.replace(/\r$/, '');
}

/** Lê uma linha do terminal sem mostrar o que é digitado. */
function perguntarOculto(pergunta: string): Promise<string> {
  process.stdout.write(pergunta);
  const entrada = process.stdin;
  if (!entrada.isTTY) {
    return lerLinhaSemTerminal().then((v) => {
      process.stdout.write('\n');
      return v;
    });
  }
  return new Promise((resolver, rejeitar) => {
    let valor = '';
    entrada.setRawMode(true);
    entrada.resume();
    entrada.setEncoding('utf8');
    const aoDado = (c: string) => {
      for (const ch of c) {
        if (ch === '\r' || ch === '\n') {
          entrada.setRawMode(false);
          entrada.pause();
          entrada.off('data', aoDado);
          process.stdout.write('\n');
          resolver(valor);
          return;
        }
        if (ch === '\u0003') {
          entrada.setRawMode(false);
          entrada.off('data', aoDado);
          rejeitar(new Error('Cancelado.'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (valor.length) {
            valor = valor.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        valor += ch;
        process.stdout.write('*');
      }
    };
    entrada.on('data', aoDado);
  });
}

function formatarDuracao(ms: number | null): string {
  if (ms === null) return '-';
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${min % 60} min`;
}

async function cmdConfigurar(op: Opcoes): Promise<number> {
  const cfg = config(op);
  console.log(`Configurando segredos em ${cfg.segredos.arquivo}`);
  console.log('Nada do que for digitado aparece na tela nem é gravado em texto aberto.\n');
  const senha = await perguntarOculto(`Senha do Oracle (usuário ${cfg.oracle.usuario}): `);
  const chave = await perguntarOculto('API Key do LogiTrack: ');
  if (!senha || !chave.trim()) {
    console.error('\nSenha e API Key são obrigatórias. Nada foi gravado.');
    return 1;
  }
  const { metodo, avisos } = gravarSegredos(cfg.segredos.arquivo, { oracleSenha: senha, apiKey: chave.trim() });
  for (const a of avisos) console.warn(`\nAviso: ${a}`);
  console.log(`\nSegredos gravados (método: ${metodo}). Rode agora: conector diagnostico`);
  return 0;
}

async function cmdDiagnostico(op: Opcoes): Promise<number> {
  const cfg = config(op);
  const itens = await executarDiagnostico(cfg);
  if (op.json) console.log(JSON.stringify(itens, null, 2));
  else console.log(formatarDiagnostico(itens));
  return itens.some((i) => i.situacao === 'FALHA') ? 1 : 0;
}

async function cmdServico(op: Opcoes): Promise<number> {
  const caminho = caminhoDaConfig(op);
  const pasta = texto(op, 'pasta') ?? pastaDados();
  // Sem configuração ainda não há pasta de log escolhida: usa a padrão.
  const log = criarLogger({ pasta: join(pasta, 'logs'), nivel: 'info', console: op.console === true });
  const h = await hospedar({ caminhoConfig: caminho, pasta, log, montagem: { console: op.console === true } });
  await new Promise<void>((resolver) => {
    let encerrando = false;
    const encerrar = (sinal: string) => {
      if (encerrando) return;
      encerrando = true;
      log.info('servico.encerrando', { sinal });
      void h.parar().finally(() => resolver());
    };
    process.on('SIGINT', () => encerrar('SIGINT'));
    process.on('SIGTERM', () => encerrar('SIGTERM'));
    process.on('SIGBREAK', () => encerrar('SIGBREAK'));
  });
  return 0;
}

async function cmdStatus(op: Opcoes): Promise<number> {
  const pasta = texto(op, 'pasta') ?? pastaDados();
  const porta = Number(texto(op, 'porta') ?? (existsSync(caminhoDaConfig(op)) ? config(op).apiLocal.porta : PORTA_API_LOCAL));
  let r: Record<string, any>;
  try {
    const token = readFileSync(caminhoToken(pasta), 'utf8').trim();
    r = (await (await fetch(`http://127.0.0.1:${porta}/v1/status`, { headers: { 'x-lt-token': token }, signal: AbortSignal.timeout(10_000) })).json()) as Record<string, any>;
  } catch (e) {
    console.error(`O serviço não respondeu na porta ${porta}: ${(e as Error).message}`);
    return 1;
  }
  if (op.json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`Conector ${r.versao} · ${r.fase}${r.mensagem ? ` · ${r.mensagem}` : ''}`);
    if (r.fila) console.log(`Fila: ${r.fila.aguardando} aguardando · ${r.fila.emQuarentena} em quarentena · ${r.fila.pendencias} pendências`);
    if (r.rotinas) console.table(r.rotinas.map((x: any) => ({ rotina: x.titulo, pausada: x.pausada, erro: x.erro ?? '' })));
  }
  return 0;
}

/** Aberto pelo aplicativo com permissão de administrador: aplica o que foi preenchido na tela. */
async function cmdConfirmarConfiguracao(op: Opcoes): Promise<number> {
  const pasta = texto(op, 'pasta') ?? pastaDados();
  const id = texto(op, 'id') ?? '';
  if (!/^[a-f0-9]{32}$/.test(id)) {
    console.error('Use a tela Configurações do aplicativo.');
    return 2;
  }
  let porta = PORTA_API_LOCAL;
  try {
    porta = Number(texto(op, 'porta') ?? carregarConfig(caminhoDaConfig(op)).apiLocal.porta);
  } catch {
    // ainda sem configuração: porta padrão
  }
  const token = readFileSync(caminhoTokenAdmin(pasta), 'utf8').trim();
  const r = (await (await fetch(`http://127.0.0.1:${porta}/v1/configuracao/aplicar`, {
    method: 'POST', headers: { 'x-lt-token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ id, usuario: userInfo().username }), signal: AbortSignal.timeout(60_000),
  })).json()) as { ok: boolean; codigo?: string; mensagem?: string; reiniciarServico?: boolean };
  if (!r.ok) {
    console.error(r.mensagem);
    return r.codigo === 'RASCUNHO_VENCIDO' ? 4 : 1;
  }
  if (r.reiniciarServico) {
    pararServico();
    iniciarServico();
  }
  console.log(r.mensagem);
  return 0;
}

function cmdAutoteste(op: Opcoes): number {
  const itens = autoteste();
  if (op.json) console.log(JSON.stringify(itens, null, 2));
  else for (const i of itens) console.log(`${i.ok ? '[ OK  ]' : '[FALHA]'} ${i.item}: ${i.detalhe}`);
  return itens.every((i) => i.ok) ? 0 : 1;
}

function cmdGerarSql(op: Opcoes): number {
  const temConfig = existsSync(caminhoDaConfig(op));
  const esquema = texto(op, 'esquema') ?? (temConfig ? config(op).oracle.schema : undefined);
  const filial = texto(op, 'filial') ?? (temConfig ? config(op).oracle.filial : undefined);
  if (!esquema || !filial) {
    console.error('Informe --esquema (dono das tabelas do Winthor) e --filial.');
    return 2;
  }
  const arquivos = gerarScripts(texto(op, 'pasta') ?? 'scripts-oracle', { esquema, filial });
  console.log(`Scripts para o responsável pelo banco (esquema ${esquema.toUpperCase()}, filial ${filial}):`);
  for (const a of arquivos) console.log(`  ${a}`);
  return 0;
}

function cmdImportar(op: Opcoes): number {
  protegerPastaDados();
  const r = importarInstalacaoAntiga({ origem: texto(op, 'pasta'), destino: pastaDados() });
  console.log(op.json ? JSON.stringify(r) : r.mensagem);
  // Não achar ou já estar configurado é normal numa instalação; só o antigo aberto pede ação.
  return r.codigo === 'ANTIGO_RODANDO' || r.codigo === 'VARIAS_ENCONTRADAS' ? 3 : 0;
}

async function cmdEnviarPendentes(op: Opcoes): Promise<number> {
  const cfg = config(op);
  const conector = montarConector(cfg, { console: true, usarOracle: false });
  try {
    conector.fila.recuperarAposQueda();
    await conector.despachante.processarAteOcioso(Number(texto(op, 'prazo-min') ?? 30) * 60_000);
    console.log(JSON.stringify(conector.despachante.estado(), null, 2));
  } finally {
    await conector.parar();
  }
  return 0;
}

function abrirFila(op: Opcoes): Fila {
  return abrirFilaCifrada(config(op), loggerSilencioso).fila;
}

function cmdFila(op: Opcoes): number {
  const fila = abrirFila(op);
  try {
    const r = fila.resumo();
    if (op.json) {
      console.log(JSON.stringify(r, null, 2));
      return 0;
    }
    console.log('\nFila (abertas + finalizadas nas últimas 24 h)');
    console.table(r.porEstado);
    console.log(`Mais antiga ainda pendente: ${formatarDuracao(r.maisAntigaPendenteMs)}`);
    console.log(`Ações locais pendentes (ex.: marcar pedido no Winthor): ${r.posPendentes}`);
    if (r.posBloqueados) console.log(`Marcações BLOQUEADAS por divergência: ${r.posBloqueados} (conector marcacoes)`);
    if (r.pendencias) console.log(`Pendências para uma pessoa olhar: ${r.pendencias} (conector pendencias)`);
    const acomp = fila.resumoAcompanhamento();
    if (acomp.length) {
      console.log('\nDocumentos aceitos em acompanhamento no Winthor');
      console.table(acomp);
    }
    const avisos = fila.resumoAvisos().reduce((a, x) => a + x.total, 0);
    if (avisos) console.log(`Avisos de saneamento de cadastro: ${avisos} (conector avisos)`);
    if (r.quarentenaPorMotivo.length) {
      console.log('\nQuarentena por motivo');
      console.table(r.quarentenaPorMotivo.map((q) => ({ ...q, quem_corrige: descreverErro(q.erro_codigo).responsavel })));
    }
    return 0;
  } finally {
    fila.fechar();
  }
}

function cmdQuarentena(op: Opcoes): number {
  const fila = abrirFila(op);
  try {
    const itens = fila.listarQuarentena({
      entidade: texto(op, 'entidade'),
      codigo: texto(op, 'motivo'),
      limite: Number(texto(op, 'limite') ?? 50),
    });
    if (op.json) {
      console.log(JSON.stringify(itens.map(({ payload: _p, ...resto }) => resto), null, 2));
      return 0;
    }
    if (!itens.length) {
      console.log('Nada em quarentena.');
      return 0;
    }
    console.table(
      itens.map((m) => ({
        entidade: m.entidade,
        chave: m.chave,
        operacao: m.operacao,
        motivo: m.erro_codigo,
        quem_corrige: descreverErro(m.erro_codigo ?? '').responsavel,
        detalhe: (m.erro_mensagem ?? '').slice(0, 90),
        desde: new Date(m.atualizado_em).toLocaleString('pt-BR'),
      })),
    );
    return 0;
  } finally {
    fila.fechar();
  }
}

function cmdReprocessar(op: Opcoes): number {
  const entidade = texto(op, 'entidade');
  const chave = texto(op, 'chave');
  const motivo = texto(op, 'motivo');
  if (entidade && !ehEntidade(entidade)) {
    console.error(`Entidade desconhecida: ${entidade}`);
    return 2;
  }
  if (!entidade && !chave && !motivo && !op.tudo) {
    console.error('Informe --entidade, --chave, --motivo ou --tudo.');
    return 2;
  }
  const fila = abrirFila(op);
  try {
    const n = fila.reprocessar({ entidade, chave, codigo: motivo, usuario: userInfo().username });
    console.log(`${n} item(ns) devolvido(s) para a fila. O serviço envia no próximo ciclo.`);
    return 0;
  } finally {
    fila.fechar();
  }
}

async function cmdCargaMovimentos(op: Opcoes): Promise<number> {
  const cfg = config(op);
  if (!cfg.movimentos.ativo) {
    console.error('Movimentos desligados. No conector.json: "movimentos": { "ativo": true, "dataCorte": "AAAA-MM-DD" }.');
    return 2;
  }
  const conector = montarConector(cfg, { console: false, usarOracle: false });
  const segredos = lerSegredos(cfg.segredos.arquivo);
  let oracle: FonteOracle | null = null;
  try {
    conector.fila.recuperarAposQueda();
    console.log(`Modo: ${cfg.modo === 'simulacao' ? 'SIMULAÇÃO (nada é enviado ao LogiTrack nem marcado no Winthor)' : `envio real (${cfg.ambiente})`}`);
    console.log(`Documentos a partir de ${cfg.movimentos.dataCorte}. Lendo o Winthor...`);
    oracle = await FonteOracle.abrir(cfg.oracle, segredos.oracleSenha, conector.log);
    const ctx = { fila: conector.fila, oracle, log: conector.log, cfg, origem: 'carga' };
    const linhas: (ContagemMovimentos & { leitura: string })[] = [];
    if (cfg.movimentos.pedidos || cfg.movimentos.requisicoes) {
      linhas.push({ leitura: 'pedidos e requisições', ...(await lerPedidos(ctx)) });
      linhas.push({ leitura: 'situação dos enviados', ...(await acompanharPedidos(ctx)) });
    }
    if (cfg.movimentos.nfEntrada) linhas.push({ leitura: 'NF de entrada', ...(await lerNfEntrada(ctx)) });
    if (cfg.movimentos.pedidos && cfg.movimentos.notaSaida) {
      const n = await lerNotasSaida(ctx);
      console.log(`Notas de saída: ${n.lidas} lidas, ${n.enfileiradas} na fila, ${n.canceladas} canceladas, ${n.seguradas} canceladas com o pedido aberto, ${n.retidas} incompletas.`);
    }
    console.table(linhas);

    if (!op['sem-enviar']) {
      // A marcação no Winthor usa esta mesma conexão.
      conector.definirOracle(oracle);
      console.log('Enviando (cadastros citados saem antes)...');
      const inicio = Date.now();
      await conector.despachante.processarAteOcioso(Number(texto(op, 'prazo-min') ?? 30) * 60_000);
      console.log(`Envio em ${((Date.now() - inicio) / 1000).toFixed(1)} s.`);
      const r = conector.fila.resumo();
      console.table(r.porEstado.filter((x) => x.entidade.startsWith('documento_')));
      if (r.quarentenaPorMotivo.length) {
        console.log('Quarentena por motivo (detalhes: conector quarentena):');
        console.table(r.quarentenaPorMotivo);
      }
      console.log(`Marcações pendentes: ${r.posPendentes} · bloqueadas: ${r.posBloqueados}`);
    }
    const pend = conector.fila.resumoPendencias();
    if (pend.length) {
      console.log('Pendências (detalhes: conector pendencias):');
      console.table(pend);
    }
    return 0;
  } finally {
    await oracle?.fechar().catch(() => undefined);
    await conector.parar();
  }
}

function cmdPendencias(op: Opcoes): number {
  const fila = abrirFila(op);
  try {
    const itens = fila.listarPendencias({ entidade: texto(op, 'entidade'), codigo: texto(op, 'codigo'), limite: Number(texto(op, 'limite') ?? 500) });
    if (op.json) {
      console.log(JSON.stringify(itens, null, 2));
      return 0;
    }
    if (!itens.length) {
      console.log('Nenhuma pendência.');
      return 0;
    }
    console.table(itens.map((p) => ({
      documento: p.chave, pendencia: p.codigo, desde: new Date(p.criado_em).toLocaleString('pt-BR'), detalhe: p.mensagem.slice(0, 140),
    })));
    return 0;
  } finally {
    fila.fechar();
  }
}

function cmdMarcacoes(op: Opcoes): number {
  const fila = abrirFila(op);
  try {
    if (op.reavaliar) {
      const chave = typeof op.reavaliar === 'string' ? op.reavaliar : undefined;
      if (!chave && !op.todas) {
        console.error('Informe o documento (ex.: --reavaliar WTH-PED-123) ou --reavaliar --todas.');
        return 2;
      }
      const n = fila.reavaliarPos({ chave, usuario: userInfo().username });
      console.log(`${n} marcação(ões) voltaram para conferência. O serviço confere de novo WMS e Winthor antes de marcar.`);
      return 0;
    }
    const itens = fila.listarPosBloqueados();
    if (op.json) {
      console.log(JSON.stringify(itens.map(({ payload: _p, ...r }) => r), null, 2));
      return 0;
    }
    if (!itens.length) {
      console.log('Nenhuma marcação bloqueada.');
      return 0;
    }
    console.log('Pedidos aceitos pelo WMS e NÃO marcados no Winthor (divergência na conferência):');
    console.table(itens.map((m) => ({ documento: m.chave, desde: new Date(m.atualizado_em).toLocaleString('pt-BR'), motivo: (m.pos_erro ?? '').slice(0, 150) })));
    return 0;
  } finally {
    fila.fechar();
  }
}

function carimbo(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

async function cmdCargaCadastros(op: Opcoes): Promise<number> {
  const cfg = config(op);
  const conector = montarConector(cfg, { console: false, usarOracle: false });
  const segredos = lerSegredos(cfg.segredos.arquivo);
  let oracle: FonteOracle | null = null;
  try {
    conector.fila.recuperarAposQueda();
    console.log(`Modo: ${cfg.modo === 'simulacao' ? 'SIMULAÇÃO (nada é enviado ao LogiTrack)' : `envio real (${cfg.ambiente})`}`);
    console.log('Lendo cadastros do Winthor...');
    oracle = await FonteOracle.abrir(cfg.oracle, segredos.oracleSenha, conector.log);
    conector.definirOracle(oracle);
    const rel = await lerCadastros({ fila: conector.fila, oracle, log: conector.log, cfg, origem: 'carga' });
    const linhas = ENTIDADES_CADASTRO.filter((e) => rel[e]).map((e) => ({ entidade: e, ...(rel[e] as ContagemEntidade) }));
    console.table(linhas);
    console.log(`Leitura em ${((rel.duracaoMs ?? 0) / 1000).toFixed(1)} s.`);

    if (!op['sem-enviar']) {
      console.log('Enviando...');
      const inicio = Date.now();
      await conector.despachante.processarAteOcioso(Number(texto(op, 'prazo-min') ?? 60) * 60_000);
      console.log(`Envio em ${((Date.now() - inicio) / 1000).toFixed(1)} s.`);
      const r = conector.fila.resumo();
      console.table(r.porEstado.filter((x) => (ENTIDADES_CADASTRO as string[]).includes(x.entidade)));
      if (r.quarentenaPorMotivo.length) {
        console.log('Quarentena por motivo (detalhes: conector quarentena):');
        console.table(r.quarentenaPorMotivo);
      }
    }
    const avisos = conector.fila.resumoAvisos();
    if (avisos.length) {
      console.log('Avisos de saneamento (detalhes: conector avisos --detalhe):');
      console.table(avisos);
    }
    if (cfg.modo === 'simulacao' || op.csv) {
      const pasta = join(cfg.simulacao.pastaSaida, `conferencia-${carimbo()}`);
      const arquivos = exportarCsv(conector.fila, pasta);
      console.log(`Planilhas para conferência em ${pasta}:`);
      for (const a of arquivos) console.log(`  ${a.arquivo} (${a.linhas} linhas)`);
    }
    return 0;
  } finally {
    await oracle?.fechar().catch(() => undefined);
    await conector.parar();
  }
}

function cmdAvisos(op: Opcoes): number {
  const fila = abrirFila(op);
  try {
    if (!op.detalhe && !op.json) {
      const r = fila.resumoAvisos();
      if (!r.length) console.log('Nenhum aviso de saneamento.');
      else console.table(r);
      return 0;
    }
    const itens = fila.listarAvisos({ entidade: texto(op, 'entidade'), codigo: texto(op, 'codigo'), limite: Number(texto(op, 'limite') ?? 200) });
    if (op.json) console.log(JSON.stringify(itens, null, 2));
    else console.table(itens.map((a) => ({ entidade: a.entidade, codigo_erp: a.chave, aviso: a.codigo, mensagem: a.mensagem.slice(0, 110) })));
    return 0;
  } finally {
    fila.fechar();
  }
}

function cmdExportarCsv(op: Opcoes): number {
  const cfg = config(op);
  const fila = abrirFilaCifrada(cfg, loggerSilencioso).fila;
  try {
    const pasta = texto(op, 'pasta') ?? join(cfg.simulacao.pastaSaida, `conferencia-${carimbo()}`);
    const arquivos = exportarCsv(fila, pasta);
    if (!arquivos.length) console.log('Nada para exportar: rode antes "conector carga-cadastros".');
    for (const a of arquivos) console.log(`${a.arquivo} (${a.linhas} linhas)`);
    return 0;
  } finally {
    fila.fechar();
  }
}

function cmdReenviar(op: Opcoes): number {
  const entidade = texto(op, 'entidade');
  if (!entidade || !ehEntidade(entidade)) {
    console.error('Informe --entidade (ex.: produto) e --aviso-embalagem ou --tudo.');
    return 2;
  }
  if (!op['aviso-embalagem'] && !op.tudo) {
    console.error('Informe --aviso-embalagem (só os que tiveram embalagem recusada) ou --tudo.');
    return 2;
  }
  const fila = abrirFila(op);
  try {
    const n = fila.esquecerRegistros({ entidade, avisoContem: op['aviso-embalagem'] ? 'embalagem' : undefined, usuario: userInfo().username });
    console.log(`${n} registro(s) de ${entidade} serão reenviados na próxima leitura (serviço: até 15 min; ou rode "conector carga-cadastros").`);
    return 0;
  } finally {
    fila.fechar();
  }
}

function ajuda(): number {
  console.log(`Conector Winthor -> CORE LogiTrack ${VERSAO_CONECTOR}

Comandos:
  configurar                      grava senha do Oracle e API Key (cifradas nesta máquina)
  diagnostico [--json]            confere Oracle, views, API, disco e relógio
  servico                         roda continuamente (usado pelo serviço do Windows)
  enviar-pendentes [--prazo-min N] envia o que está na fila e sai
  fila [--json]                   resumo da fila
  quarentena [--entidade E] [--motivo CODIGO] [--limite N] [--json]
  reprocessar (--entidade E | --chave C | --motivo CODIGO | --tudo)
  carga-cadastros [--sem-enviar] [--csv] [--prazo-min N]
                                  lê os cadastros do Winthor, envia e mostra o relatório
                                  (no modo simulação gera as planilhas de conferência)
  avisos [--detalhe] [--entidade E] [--codigo AVISO] [--json]
                                  avisos de saneamento de cadastro
  exportar-csv [--pasta P]        planilhas (CSV) do que foi/será enviado, com os avisos
  reenviar --entidade E (--aviso-embalagem | --tudo)
                                  reenvia registros já aceitos na próxima leitura
  carga-movimentos [--sem-enviar] [--prazo-min N]
                                  lê pedidos, requisições e NFs uma vez, envia e mostra o relatório
  pendencias [--entidade E] [--codigo C] [--json]
                                  documentos que pedem uma pessoa (retidos, alterados, não marcados)
  marcacoes [--reavaliar WTH-PED-n | --reavaliar --todas] [--json]
                                  pedidos aceitos pelo WMS e não marcados no Winthor
  status [--json]                 pergunta ao serviço como ele está
  gerar-sql [--esquema E] [--filial N] [--pasta P]
                                  scripts do Oracle prontos para este cliente
  autoteste [--json]              confere se o programa funciona neste computador
  importar-04 [--pasta P]         traz a configuração e a fila da instalação manual 0.4
  instalar-servico [--sem-iniciar] | iniciar-servico | parar-servico | remover-servico
                                  registro no Windows (usado pelo instalador)
  versao

Opção comum: --config <arquivo>   (padrão: ${caminhoConfig()})`);
  return 0;
}

async function principal(): Promise<number> {
  const { comando, op } = lerArgs(process.argv.slice(2));
  switch (comando) {
    case 'configurar': return cmdConfigurar(op);
    case 'diagnostico': return cmdDiagnostico(op);
    case 'servico': return cmdServico(op);
    case 'enviar-pendentes': return cmdEnviarPendentes(op);
    case 'fila': return cmdFila(op);
    case 'quarentena': return cmdQuarentena(op);
    case 'reprocessar': return cmdReprocessar(op);
    case 'carga-cadastros': return cmdCargaCadastros(op);
    case 'avisos': return cmdAvisos(op);
    case 'exportar-csv': return cmdExportarCsv(op);
    case 'reenviar': return cmdReenviar(op);
    case 'carga-movimentos': return cmdCargaMovimentos(op);
    case 'pendencias': return cmdPendencias(op);
    case 'marcacoes': return cmdMarcacoes(op);
    case 'status': return cmdStatus(op);
    case 'assistente-teste': return comandoTeste();
    case 'confirmar-configuracao': return cmdConfirmarConfiguracao(op);
    case 'autoteste': return cmdAutoteste(op);
    case 'gerar-sql': return cmdGerarSql(op);
    case 'importar-04': return cmdImportar(op);
    case 'instalar-servico': instalarServico({ iniciar: !op['sem-iniciar'] }); console.log(`Serviço registrado${op['sem-iniciar'] ? '' : ' e iniciado'}.`); return 0;
    case 'parar-servico': pararServico(); console.log('Serviço parado.'); return 0;
    case 'iniciar-servico': iniciarServico(); console.log('Serviço iniciado.'); return 0;
    case 'remover-servico': removerServico(); console.log('Serviço removido.'); return 0;
    case 'versao': console.log(VERSAO_CONECTOR); return 0;
    default: return ajuda();
  }
}

principal()
  .then((codigo) => process.exit(codigo))
  .catch((e) => {
    if (e instanceof ErroConfig) console.error(e.message);
    else console.error(`Erro: ${(e as Error).message}`);
    process.exit(1);
  });
