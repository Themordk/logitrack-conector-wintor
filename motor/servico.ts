/**
 * Montagem do conector em execução contínua (o que o serviço do Windows chama).
 *
 * Junta a fila, o despachante, as leituras periódicas do ERP ("rotinas") e a manutenção. O que
 * é específico do Winthor entra por opções (ver winthor/montagem.ts).
 *
 * Se o Oracle estiver fora do ar na inicialização (ex.: servidor reiniciou antes do banco),
 * o serviço NÃO para: continua enviando o que já está na fila e tenta o Oracle a cada minuto.
 */
import { ErroConfig, type ConfigConector } from './config.js';
import { criarCifra } from './cifra.js';
import { chaveDaFila, lerSegredos } from './cofre.js';
import type { Entidade } from './contrato.js';
import { abrirFila, copiarFila, filaCifrada, type AberturaFila } from './copia.js';
import { Despachante, type PosProcessador } from './envio/despachante.js';
import { HttpTransporte, SimulacaoTransporte, type Transporte } from './envio/transporte.js';
import type { Fila } from './fila/fila.js';
import type { FonteErp } from './fonte.js';
import { aplicarFuso } from './fuso.js';
import { criarLogger, type Logger } from './log.js';
import { adquirirTrava } from './trava.js';
import { VERSAO_CONECTOR } from './versao.js';
import { Vinculo, type AcaoPedida, type EstadoVinculo, type OpcoesVinculo, type ResultadoAcao } from './vinculo.js';
import { statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Uma leitura periódica do ERP. */
export interface Tarefa<F extends FonteErp = FonteErp> {
  nome: string;
  /** Nome para a tela. */
  titulo?: string;
  intervaloMs: number;
  /** HH:MM: roda uma vez por dia neste horário (fuso da filial), e não a cada intervalo. */
  horario?: string;
  executar(ctx: ContextoTarefa<F>): Promise<void>;
}

export interface ContextoTarefa<F extends FonteErp = FonteErp> {
  fila: Fila;
  oracle: F;
  log: Logger;
  cfg: ConfigConector;
  /**
   * Pede para outra rotina rodar antes da hora (ex.: cadastros, quando um pedido cita cliente
   * novo). Com `atrasoMs`, agenda para daqui a pouco.
   */
  anteciparTarefa(nome: string, atrasoMs?: number): void;
  /** Para consultar o WMS (só leitura; o envio é da fila). */
  transporte: Transporte;
  /** O serviço está parando: rotina demorada deve sair. */
  parando(): boolean;
}

export interface SituacaoRotina {
  nome: string;
  titulo: string;
  intervaloMs: number;
  horario: string | null;
  pausada: boolean;
  rodando: boolean;
  ultimaEm: number | null;
  ultimaDuracaoMs: number | null;
  ultimaOkEm: number | null;
  erro: string | null;
}

export interface SituacaoOracle {
  usado: boolean;
  conectado: boolean;
  versao: string | null;
  erro: string | null;
  desde: number;
}

export interface Conector<F extends FonteErp = FonteErp> {
  cfg: ConfigConector;
  log: Logger & { limparAntigos(): number };
  fila: Fila;
  /** Preenchido se a fila estava estragada na partida. */
  filaRecuperada: AberturaFila['recuperada'];
  transporte: Transporte;
  despachante: Despachante;
  oracle(): F | null;
  situacaoOracle(): SituacaoOracle;
  /** Comandos avulsos (cargas) que abriram o Oracle por conta própria emprestam a conexão. */
  definirOracle(fonte: F): void;
  rotinas(): SituacaoRotina[];
  /** Roda agora. Só 'ok' disparou. */
  rodarRotina(nome: string): 'ok' | 'inexistente' | 'sem_oracle' | 'rodando' | 'bloqueado';
  /** Ligação deste computador com o WMS. */
  vinculo(): EstadoVinculo;
  /** Uma pessoa salvou a configuração: na próxima partida este computador se registra de novo. */
  esquecerRegistro(): void;
  pausarRotina(nome: string, pausar: boolean): boolean;
  copiarFila(): string;
  iniciar(): void;
  parar(): Promise<void>;
}

export interface ContextoPosProcessamento<F extends FonteErp = FonteErp> {
  fila: Fila;
  transporte: Transporte;
  oracle: () => F | null;
  log: Logger;
  cfg: ConfigConector;
}

export interface OpcoesMontagem<F extends FonteErp = FonteErp> {
  tarefas?: Tarefa<F>[];
  /** Ações locais que precisam do transporte ou do Oracle (ex.: conferir e marcar o pedido). */
  criarPosProcessadores?: (ctx: ContextoPosProcessamento<F>) => Partial<Record<Entidade, PosProcessador>>;
  /** false = não conecta no Oracle (comandos que só mexem na fila). */
  usarOracle?: boolean;
  console?: boolean;
  abrirOracle: (cfg: ConfigConector['oracle'], senha: string, log: Logger) => Promise<F>;
  /** Traduz o erro do banco para uma orientação. */
  explicarErro?: (mensagem: string) => string;
  intervaloReconexaoOracleMs?: number;
  /** Versão do que o ERP oferece ao conector (views), para o sinal. */
  lerVersaoErp?: (fonte: F) => Promise<{ versao_views: string | null; versao_views_pedida: string }>;
  /** Ações a distância que dependem do ERP. Rodar uma leitura já é daqui. */
  acoesADistancia?: Partial<Record<AcaoPedida['tipo'], (a: AcaoPedida, c: Conector<F>) => Promise<ResultadoAcao>>>;
  esperaVinculoMs?: OpcoesVinculo['esperaMs'];
  intervaloHorariosMs?: number;
}

/** Mensagens do driver quando o banco (e não a consulta) é o problema. */
const ERRO_DE_CONEXAO = /ORA-(01033|01034|01089|03113|03114|03135|12\d{3})|NJS-(500|501|503|510|511|518|521|040)|DPI-(1010|1080)|ECONN|ETIMEDOUT|EHOST|ENETUN/i;

const META_PAUSADAS = 'rotinas_pausadas';
const META_COPIA = 'ultima_copia';
const metaUltima = (rotina: string) => `ultima_vez_${rotina}`;
const metaDiaria = (rotina: string) => `ultimo_dia_${rotina}`;
const horaDe = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
/** Aceita horário que passa da meia-noite (ex.: 20:00 às 05:00). */
export function dentroDoExpediente(e: ConfigConector['expediente'], agora: Date): boolean {
  if (!e.ativo) return true;
  const h = horaDe(agora);
  return e.inicio < e.fim ? h >= e.inicio && h < e.fim : h >= e.inicio || h < e.fim;
}
const diaDe = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Abre a fila cifrada deste computador (recupera da cópia se estiver estragada). */
export function abrirFilaCifrada(cfg: ConfigConector, log: Logger): AberturaFila {
  // Chave nova só quando não há fila, ou quando a fila ainda é a da 0.4, em texto.
  const cifra = criarCifra(chaveDaFila(cfg.fila.arquivoChave, filaCifrada(cfg.fila.arquivo)));
  return abrirFila(cfg.fila.arquivo, cfg.copias.pasta, {
    dependenciaTimeoutMs: cfg.fila.dependenciaTimeoutHoras * 3_600_000,
    retentativaMaxMs: cfg.fila.retentativaMaxHoras * 3_600_000,
    cifra,
  }, log);
}

export function montarConector<F extends FonteErp>(cfg: ConfigConector, op: OpcoesMontagem<F>): Conector<F> {
  aplicarFuso(cfg.fuso);
  const liberarTrava = adquirirTrava(cfg.fila.arquivo);
  const log = criarLogger({ pasta: cfg.log.pasta, nivel: cfg.log.nivel, retencaoDias: cfg.log.retencaoDias, console: op.console ?? false });
  let segredos: ReturnType<typeof lerSegredos>;
  let aberta: AberturaFila;
  try {
    segredos = lerSegredos(cfg.segredos.arquivo);
    if (cfg.modo !== 'simulacao' && !segredos.apiKey.trim()) throw new ErroConfig(['Falta a chave de API do WMS. Sem ela, o conector só funciona em simulação.']);
    aberta = abrirFilaCifrada(cfg, log);
  } catch (e) {
    liberarTrava();
    throw e;
  }
  const fila = aberta.fila;
  const explicar = op.explicarErro ?? ((m: string) => m);
  const http = cfg.modo === 'simulacao' ? null : new HttpTransporte(cfg.api.urlBase, segredos.apiKey, cfg.api.timeoutMs, cfg.api.proxy);
  const transporte: Transporte = http ?? new SimulacaoTransporte(cfg.simulacao.pastaSaida);
  const despachante = new Despachante({ fila, transporte, log, concorrencia: cfg.api.concorrencia, timeoutMs: cfg.api.timeoutMs, aoRecusarInstalacao: () => vinculo?.conferir() });
  const intervaloReconexao = op.intervaloReconexaoOracleMs ?? 60_000;

  let oracle: F | null = null;
  let erroOracle: string | null = null;
  let oracleDesde = Date.now();
  let parado = false;
  // A conferência e a marcação do pedido valem para QUALQUER forma de envio (serviço, carga,
  // enviar-pendentes): um documento aceito pelo WMS nunca fica sem a ação local registrada.
  if (op.criarPosProcessadores) {
    const fabricados = op.criarPosProcessadores({ fila, transporte, oracle: () => oracle, log, cfg });
    for (const [entidade, fn] of Object.entries(fabricados)) if (fn) despachante.definirPosProcessador(entidade as Entidade, fn);
  }
  let timerReconexao: NodeJS.Timeout | null = null;
  const timers: NodeJS.Timeout[] = [];
  const atrasados = new Map<string, NodeJS.Timeout>();
  const emExecucao = new Set<Promise<void>>();

  const conectarOracle = async (): Promise<void> => {
    if (parado || oracle) return;
    try {
      const f = await op.abrirOracle(cfg.oracle, segredos.oracleSenha, log);
      if (parado) {
        await f.fechar().catch(() => undefined);
        return;
      }
      oracle = f;
      erroOracle = null;
      oracleDesde = Date.now();
      // Não espera o próximo intervalo para a primeira leitura.
      for (const r of rotinas.values()) if (!r.horario) setImmediate(() => disparar(r));
    } catch (e) {
      const mensagem = explicar((e as Error).message);
      if (erroOracle === null) oracleDesde = Date.now();
      erroOracle = mensagem;
      log.error('oracle.indisponivel', { mensagem, proxima_tentativa_s: Math.round(intervaloReconexao / 1000) });
      if (!parado) timerReconexao = setTimeout(() => void conectarOracle(), intervaloReconexao);
    }
  };

  // ---------------------------------------------------------------- rotinas

  const ultimaDe = (t: Tarefa<F>) => {
    const em = t.horario ? Number(fila.lerMeta(metaUltima(t.nome)) ?? 0) || null : null;
    return { ultimaEm: em, ultimaOkEm: em };
  };
  type Rotina = SituacaoRotina & { tarefa: Tarefa<F> };
  const pausadas = new Set<string>(JSON.parse(fila.lerMeta(META_PAUSADAS) ?? '[]') as string[]);
  const rotinas = new Map<string, Rotina>((op.tarefas ?? []).map((t) => [t.nome, {
    nome: t.nome, titulo: t.titulo ?? t.nome, intervaloMs: t.intervaloMs, horario: t.horario ?? null, pausada: pausadas.has(t.nome),
    rodando: false, ultimaDuracaoMs: null, erro: null, tarefa: t,
    // Rotina de uma vez por dia: reiniciar o serviço não apaga da tela quando ela rodou.
    ...ultimaDe(t),
  }]));

  const disparar = (r: Rotina, manual = false): 'ok' | 'sem_oracle' | 'rodando' | 'bloqueado' => {
    // Outro computador assumiu o conector desta empresa: este não lê nem envia.
    if (despachante.suspenso) return 'bloqueado';
    // A mesma rotina nunca roda duas vezes ao mesmo tempo: a leitura demorada só atrasa a seguinte.
    if (r.rodando) return 'rodando';
    if (parado || !oracle) return 'sem_oracle';
    if (r.pausada && !manual) return 'ok';
    r.rodando = true;
    const inicio = Date.now();
    const fonte = oracle;
    const p = Promise.resolve()
      .then(() => r.tarefa.executar({ fila, oracle: fonte, log, cfg, anteciparTarefa, transporte, parando: () => parado }))
      .then(() => {
        r.erro = null;
        r.ultimaOkEm = Date.now();
        if (r.horario) fila.gravarMeta(metaUltima(r.nome), String(inicio));
        // Rodada à mão antes do horário não substitui a do dia.
        if (r.horario && horaDe(new Date(inicio)) >= r.horario) fila.gravarMeta(metaDiaria(r.nome), diaDe(new Date(inicio)));
        if (erroOracle !== null) {
          erroOracle = null;
          oracleDesde = Date.now();
          log.info('oracle.voltou', {});
        }
        log.debug('tarefa.concluida', { tarefa: r.nome, ms: Date.now() - inicio });
      })
      .catch((e) => {
        const mensagem = (e as Error).message ?? String(e);
        r.erro = explicar(mensagem);
        // O pool reconecta sozinho; aqui só registra que o banco está fora, para o painel.
        if (ERRO_DE_CONEXAO.test(mensagem)) {
          if (erroOracle === null) oracleDesde = Date.now();
          erroOracle = r.erro;
        }
        log.error('tarefa.erro', { tarefa: r.nome, erro: e });
      })
      .finally(() => {
        r.rodando = false;
        r.ultimaEm = inicio;
        r.ultimaDuracaoMs = Date.now() - inicio;
        emExecucao.delete(p);
      });
    emExecucao.add(p);
    return 'ok';
  };

  const ultimaAntecipacao = new Map<string, number>();
  const anteciparTarefa = (nome: string, atrasoMs = 0) => {
    const r = rotinas.get(nome);
    if (!r || parado) return;
    if (atrasoMs > 0) {
      if (atrasados.has(nome)) return;
      atrasados.set(nome, setTimeout(() => { atrasados.delete(nome); disparar(r); }, atrasoMs));
      return;
    }
    // No máximo uma antecipação por minuto por rotina (um lote de pedidos novos não dispara dez leituras).
    const agora = Date.now();
    if (agora - (ultimaAntecipacao.get(nome) ?? 0) < 60_000) return;
    ultimaAntecipacao.set(nome, agora);
    log.info('tarefa.antecipada', { tarefa: nome });
    setImmediate(() => disparar(r));
  };

  /**
   * Rotinas com horário: uma vez por dia. Computador desligado na hora: roda quando voltar, no
   * mesmo dia. Falhou: tenta de novo meia hora depois.
   */
  const conferirHorarios = () => {
    const agora = new Date();
    const hoje = diaDe(agora);
    const hora = horaDe(agora);
    for (const r of rotinas.values()) {
      if (!r.horario) continue;
      const ultimo = fila.lerMeta(metaDiaria(r.nome));
      // Primeira vez neste computador: começa no próximo horário, e não no meio do expediente.
      if (ultimo === null) fila.gravarMeta(metaDiaria(r.nome), hora >= r.horario ? hoje : diaDe(new Date(agora.getTime() - 86_400_000)));
      else if (ultimo !== hoje && hora >= r.horario && !(r.erro && r.ultimaEm && Date.now() - r.ultimaEm < 30 * 60_000)) disparar(r);
    }
  };

  /** Fora do horário de trabalho, a rotina só roda depois do intervalo maior. */
  const noIntervalo = (r: Rotina) => {
    if (!dentroDoExpediente(cfg.expediente, new Date()) && r.ultimaEm !== null && Date.now() - r.ultimaEm < cfg.expediente.intervaloForaMin * 60_000) return;
    disparar(r);
  };

  // ---------------------------------------------------------------- manutenção

  const copiar = () => {
    const destino = copiarFila(fila, cfg.fila.arquivo, cfg.copias.pasta, cfg.copias.manter);
    fila.gravarMeta(META_COPIA, String(Date.now()));
    log.info('manutencao.copia', { arquivo: destino });
    return destino;
  };

  const manutencao = () => {
    try {
      const logs = log.limparAntigos();
      const msgs = fila.limparAntigas(cfg.fila.retencaoDias);
      if (logs || msgs) log.info('manutencao.limpeza', { logs_apagados: logs, mensagens_apagadas: msgs });
      if (Date.now() - Number(fila.lerMeta(META_COPIA) ?? 0) > 20 * 3_600_000) copiar();
    } catch (e) {
      log.error('manutencao.erro', { erro: e });
    }
  };

  // ---------------------------------------------------------------- ligação com o WMS

  const rodarADistancia = async (a: AcaoPedida): Promise<ResultadoAcao> => {
    const feito = op.acoesADistancia?.[a.tipo];
    if (feito) return feito(a, eu);
    if (a.tipo !== 'rodar_rotina') return { ok: false, detalhe: 'Este conector não aceita esse tipo de pedido.' };
    const r = rotinas.get(a.rotina ?? '');
    if (!r) return { ok: false, detalhe: 'Esta leitura não está ligada neste conector.' };
    const s = disparar(r, true);
    if (s === 'sem_oracle') return { ok: false, detalhe: 'O banco do ERP não está respondendo.' };
    if (s === 'bloqueado') return { ok: false, detalhe: 'Este computador não está ativo no WMS.' };
    const fim = Date.now() + 30 * 60_000;
    while (r.rodando && !parado && Date.now() < fim) await new Promise((x) => setTimeout(x, 200));
    if (r.rodando) return { ok: true, detalhe: `${r.titulo}: a leitura começou e ainda não terminou.` };
    return r.erro ? { ok: false, detalhe: `${r.titulo}: ${r.erro}` } : { ok: true, detalhe: `${r.titulo}: leitura feita.` };
  };

  const lerSinal = async (): Promise<Record<string, unknown>> => {
    const f = fila.resumo();
    const o = { usado: op.usarOracle !== false, conectado: oracle !== null && erroOracle === null };
    let disco: number | null = null;
    try { const s = statfsSync(dirname(cfg.fila.arquivo)); disco = Math.round((s.bavail * s.bsize) / 1024 ** 3 * 10) / 10; } catch { /* sem medida */ }
    const views = o.conectado && oracle && op.lerVersaoErp ? await op.lerVersaoErp(oracle).catch(() => null) : null;
    return {
      ambiente: cfg.ambiente, modo: cfg.modo, ...(views ?? {}),
      ...(o.usado ? { erp: { conectado: o.conectado, ...(o.conectado ? {} : { desde: new Date(oracleDesde).toISOString() }) } } : {}),
      fila: {
        aguardando: f.porEstado.filter((x) => ['PENDENTE', 'AGUARDANDO_DEP', 'RETENTATIVA', 'ENVIANDO'].includes(x.estado)).reduce((s, x) => s + x.total, 0),
        mais_antigo_min: Math.floor((f.maisAntigaPendenteMs ?? 0) / 60_000), pendencias: f.pendencias,
      },
      ...(disco === null ? {} : { disco_livre_gb: disco }),
      rotinas: [...rotinas.values()].map((r) => ({ nome: r.nome, ultima_ok: r.ultimaOkEm ? new Date(r.ultimaOkEm).toISOString() : null, pausada: r.pausada })),
    };
  };

  const vinculo = http === null ? null : new Vinculo({
    // Junto da fila, e não dentro dela: trocar de WMS ou de filial começa outra fila, no mesmo computador.
    arquivo: join(dirname(cfg.fila.arquivo), 'instalacao.json'),
    transporte, log, lerSinal, executar: rodarADistancia,
    definirInstalacao: (n) => { http.instalacao = n; },
    aoBloquear: (sim) => {
      const estava = despachante.suspenso;
      despachante.suspenso = sim;
      if (estava && !sim) for (const r of rotinas.values()) if (!r.horario) setImmediate(() => disparar(r));
    },
    memoria: { ler: () => fila.lerMeta('acoes_a_distancia'), gravar: (v) => fila.gravarMeta('acoes_a_distancia', v) },
    esperaMs: op.esperaVinculoMs,
  });

  const eu: Conector<F> = {
    cfg,
    log,
    fila,
    vinculo: () => (vinculo ? { ...vinculo.estado } : { situacao: 'desligado', codigo: null, mensagem: null, outroComputador: null, desde: oracleDesde, ultimoSinalEm: null, versaoNova: null }),
    esquecerRegistro: () => vinculo?.esquecerRegistro(),
    filaRecuperada: aberta.recuperada,
    transporte,
    despachante,
    oracle: () => oracle,
    situacaoOracle: () => ({ usado: op.usarOracle !== false, conectado: oracle !== null && erroOracle === null, versao: oracle?.versaoServidor() ?? null, erro: erroOracle, desde: oracleDesde }),
    definirOracle(fonte: F) {
      oracle ??= fonte;
    },
    rotinas: () => [...rotinas.values()].map(({ tarefa: _t, ...r }) => ({ ...r })),
    rodarRotina(nome) {
      const r = rotinas.get(nome);
      return r ? disparar(r, true) : 'inexistente';
    },
    pausarRotina(nome, pausar) {
      const r = rotinas.get(nome);
      if (!r) return false;
      r.pausada = pausar;
      if (pausar) pausadas.add(nome);
      else pausadas.delete(nome);
      fila.gravarMeta(META_PAUSADAS, JSON.stringify([...pausadas]));
      log.warn(pausar ? 'tarefa.pausada' : 'tarefa.retomada', { tarefa: nome });
      if (!pausar && !r.horario) disparar(r);
      return true;
    },
    copiarFila: copiar,
    iniciar() {
      manutencao();
      timers.push(setInterval(manutencao, 3_600_000));
      vinculo?.iniciar();
      despachante.iniciar();
      for (const r of rotinas.values()) if (!r.horario) timers.push(setInterval(() => noIntervalo(r), r.intervaloMs));
      conferirHorarios();
      timers.push(setInterval(conferirHorarios, op.intervaloHorariosMs ?? 30_000));
      if (op.usarOracle !== false) void conectarOracle();
      log.info('servico.iniciado', { versao: VERSAO_CONECTOR, ambiente: cfg.ambiente, modo: cfg.modo, fuso: cfg.fuso, tarefas: [...rotinas.keys()] });
    },
    async parar() {
      parado = true;
      if (timerReconexao) clearTimeout(timerReconexao);
      for (const t of timers) clearInterval(t);
      for (const t of atrasados.values()) clearTimeout(t);
      await vinculo?.parar();
      await despachante.parar();
      await Promise.allSettled([...emExecucao]);
      await transporte.fechar().catch(() => undefined);
      await oracle?.fechar().catch(() => undefined);
      fila.fechar();
      liberarTrava();
      log.info('servico.parado', {});
    },
  };
  return eu;
}
