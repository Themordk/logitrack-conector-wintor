/**
 * Montagem do conector em execução contínua (o que o serviço do Windows chama).
 *
 * Na E2 o serviço sobe a fila, o despachante e as rotinas de manutenção. Os leitores das
 * views (cadastros na E3, movimentos na E4) entram como "tarefas" registradas aqui.
 *
 * Se o Oracle estiver fora do ar na inicialização (ex.: servidor reiniciou antes do banco),
 * o serviço NÃO para: continua enviando o que já está na fila e tenta o Oracle a cada minuto.
 */
import type { ConfigConector } from './config.js';
import { lerSegredos } from './cofre.js';
import type { Entidade } from './contrato.js';
import { explicarErroOracle } from '../winthor/diagnostico.js';
import { Despachante, type PosProcessador } from './envio/despachante.js';
import { HttpTransporte, SimulacaoTransporte, VERSAO_CONECTOR, type Transporte } from './envio/transporte.js';
import { Fila } from './fila/fila.js';
import { criarLogger, type Logger } from './log.js';
import { FonteOracle, type FonteDados } from '../winthor/oracle/fonte.js';
import { adquirirTrava } from './trava.js';
import { criarMarcadorPedido } from '../winthor/leitores/marcacao.js';

/** Uma leitura periódica do Winthor (registrada pelas etapas E3/E4). */
export interface Tarefa {
  nome: string;
  intervaloMs: number;
  executar(ctx: ContextoTarefa): Promise<void>;
}

export interface ContextoTarefa {
  fila: Fila;
  oracle: FonteDados;
  log: Logger;
  cfg: ConfigConector;
  /** Pede para outra tarefa rodar já (ex.: cadastros, quando um pedido cita cliente novo). */
  anteciparTarefa(nome: string): void;
}

export interface Conector {
  cfg: ConfigConector;
  log: Logger & { limparAntigos(): number };
  fila: Fila;
  transporte: Transporte;
  despachante: Despachante;
  oracle(): FonteDados | null;
  /** Comandos avulsos (cargas) que abriram o Oracle por conta própria emprestam a conexão. */
  definirOracle(fonte: FonteDados): void;
  iniciar(): void;
  parar(): Promise<void>;
}

export interface ContextoPosProcessamento {
  fila: Fila;
  transporte: Transporte;
  oracle: () => FonteDados | null;
  log: Logger;
  cfg: ConfigConector;
}

export interface OpcoesMontagem {
  tarefas?: Tarefa[];
  posProcessadores?: Partial<Record<Entidade, PosProcessador>>;
  /** Ações locais que precisam do transporte ou do Oracle (ex.: marcar pedido no Winthor). */
  criarPosProcessadores?: (ctx: ContextoPosProcessamento) => Partial<Record<Entidade, PosProcessador>>;
  /** false = não conecta no Oracle (comandos que só mexem na fila). */
  usarOracle?: boolean;
  console?: boolean;
  /** Para testes: como abrir o Oracle. */
  abrirOracle?: (cfg: ConfigConector['oracle'], senha: string, log: Logger) => Promise<FonteDados>;
  intervaloReconexaoOracleMs?: number;
}

export function montarConector(cfg: ConfigConector, op: OpcoesMontagem = {}): Conector {
  const liberarTrava = adquirirTrava(cfg.fila.arquivo);
  const log = criarLogger({ pasta: cfg.log.pasta, nivel: cfg.log.nivel, retencaoDias: cfg.log.retencaoDias, console: op.console ?? false });
  let segredos: ReturnType<typeof lerSegredos>;
  let fila: Fila;
  try {
    segredos = lerSegredos(cfg.segredos.arquivo);
    fila = new Fila(cfg.fila.arquivo, {
      dependenciaTimeoutMs: cfg.fila.dependenciaTimeoutHoras * 3_600_000,
      retentativaMaxMs: cfg.fila.retentativaMaxHoras * 3_600_000,
    });
  } catch (e) {
    liberarTrava();
    throw e;
  }
  const transporte: Transporte =
    cfg.modo === 'simulacao'
      ? new SimulacaoTransporte(cfg.simulacao.pastaSaida)
      : new HttpTransporte(cfg.api.urlBase, segredos.apiKey, cfg.api.timeoutMs, cfg.api.proxy);
  const despachante = new Despachante({
    fila,
    transporte,
    log,
    concorrencia: cfg.api.concorrencia,
    timeoutMs: cfg.api.timeoutMs,
    posProcessadores: op.posProcessadores,
  });
  const abrirOracle = op.abrirOracle ?? ((c, s, l) => FonteOracle.abrir(c, s, l));
  const intervaloReconexao = op.intervaloReconexaoOracleMs ?? 60_000;

  let oracle: FonteDados | null = null;
  let parado = false;
  // A marcação do pedido no Winthor vale para QUALQUER forma de envio (serviço, carga,
  // enviar-pendentes): um pedido aceito pelo WMS nunca fica sem a ação local registrada.
  despachante.definirPosProcessador('documento_saida', criarMarcadorPedido({
    fila, transporte, oracle: () => oracle, log, cfg, timeoutMs: cfg.api.timeoutMs,
  }));
  if (op.criarPosProcessadores) {
    const fabricados = op.criarPosProcessadores({ fila, transporte, oracle: () => oracle, log, cfg });
    for (const [entidade, fn] of Object.entries(fabricados)) if (fn) despachante.definirPosProcessador(entidade as Entidade, fn);
  }
  let timerReconexao: NodeJS.Timeout | null = null;
  const timers: NodeJS.Timeout[] = [];
  const tarefasEmExecucao = new Set<Promise<void>>();

  const conectarOracle = async (): Promise<void> => {
    if (parado || oracle) return;
    try {
      oracle = await abrirOracle(cfg.oracle, segredos.oracleSenha, log);
    } catch (e) {
      log.error('oracle.indisponivel', {
        mensagem: explicarErroOracle((e as Error).message),
        proxima_tentativa_s: Math.round(intervaloReconexao / 1000),
      });
      if (!parado) timerReconexao = setTimeout(() => void conectarOracle(), intervaloReconexao);
    }
  };

  const disparadores = new Map<string, () => void>();
  const ultimaAntecipacao = new Map<string, number>();
  const anteciparTarefa = (nome: string) => {
    // No máximo uma antecipação por minuto por tarefa (um lote de pedidos novos não dispara dez leituras).
    const agora = Date.now();
    if (agora - (ultimaAntecipacao.get(nome) ?? 0) < 60_000) return;
    ultimaAntecipacao.set(nome, agora);
    const d = disparadores.get(nome);
    if (d) {
      log.info('tarefa.antecipada', { tarefa: nome });
      setImmediate(d);
    }
  };

  const agendarTarefas = () => {
    for (const t of op.tarefas ?? []) {
      let rodando = false;
      const disparar = () => {
        if (rodando || parado || !oracle) return;
        rodando = true;
        const inicio = Date.now();
        const p = t
          .executar({ fila, oracle, log, cfg, anteciparTarefa })
          .then(() => log.debug('tarefa.concluida', { tarefa: t.nome, ms: Date.now() - inicio }))
          .catch((e) => log.error('tarefa.erro', { tarefa: t.nome, erro: e }))
          .finally(() => {
            rodando = false;
            tarefasEmExecucao.delete(p);
          });
        tarefasEmExecucao.add(p);
      };
      disparadores.set(t.nome, disparar);
      timers.push(setInterval(disparar, t.intervaloMs));
      setImmediate(disparar);
    }
  };

  const manutencao = () => {
    try {
      const logs = log.limparAntigos();
      const msgs = fila.limparAntigas(cfg.fila.retencaoDias);
      if (logs || msgs) log.info('manutencao.limpeza', { logs_apagados: logs, mensagens_apagadas: msgs });
    } catch (e) {
      log.error('manutencao.erro', { erro: e });
    }
  };

  return {
    cfg,
    log,
    fila,
    transporte,
    despachante,
    oracle: () => oracle,
    definirOracle(fonte: FonteDados) {
      oracle ??= fonte;
    },
    iniciar() {
      manutencao();
      timers.push(setInterval(manutencao, 6 * 3_600_000));
      despachante.iniciar();
      if (op.usarOracle !== false) void conectarOracle().then(agendarTarefas);
      log.info('servico.iniciado', {
        versao: VERSAO_CONECTOR,
        ambiente: cfg.ambiente,
        modo: cfg.modo,
        tarefas: (op.tarefas ?? []).map((t) => t.nome),
      });
    },
    async parar() {
      parado = true;
      if (timerReconexao) clearTimeout(timerReconexao);
      for (const t of timers) clearInterval(t);
      await despachante.parar();
      await Promise.allSettled([...tarefasEmExecucao]);
      await transporte.fechar().catch(() => undefined);
      await oracle?.fechar().catch(() => undefined);
      fila.fechar();
      liberarTrava();
      log.info('servico.parado', {});
    },
  };
}
