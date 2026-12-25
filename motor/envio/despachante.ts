/**
 * Despachante: tira mensagens da fila e entrega ao LogiTrack, respeitando os limites da API.
 *
 * - No máximo 2 requisições ao mesmo tempo (1 depois de um 429/503, por 60 s).
 * - Lotes no tamanho de cada entidade, ajustados pelo tempo de processamento do servidor.
 * - Cada item de um lote 207 é tratado separadamente.
 * - Falha temporária: nova tentativa com espera crescente; 5 seguidas abrem o disjuntor.
 * - API Key recusada (401): para todos os envios e testa a chave a cada 5 min.
 */
import { randomUUID, createHash } from 'node:crypto';
import { lerRetryAfter } from '../backoff.js';
import {
  CAMINHO_SAUDE,
  CAMINHO_TESTE_CHAVE,
  ENTIDADES,
  HTTP_TRANSITORIO,
  MAX_LINHAS_ITENS_POR_REQUISICAO,
  STATUS_CANCELAMENTO_SUCESSO,
  STATUS_ITEM_SUCESSO,
  type Entidade,
  type Operacao,
} from '../contrato.js';
import { classificarErroItem, descreverErro } from '../erros.js';
import type { Fila, Mensagem } from '../fila/fila.js';
import type { Logger } from '../log.js';
import { Disjuntor, LoteAdaptativo } from './controle.js';
import { ehRecusaDeInstalacao } from '../vinculo.js';
import { comSelo } from './selo.js';
import { ErroTransporte, type RespostaHttp, type Transporte } from './transporte.js';

/** Ação local depois que o LogiTrack aceita (ex.: marcar o pedido no Winthor). */
export type PosProcessador = (m: Mensagem) => Promise<void>;

/**
 * Lançado por um pós-processador quando a ação local NÃO deve acontecer sem uma pessoa olhar
 * (ex.: o pedido no WMS não confere com o Winthor). A mensagem fica bloqueada (não repete
 * sozinha) e, se informada, uma pendência é aberta.
 */
export class BloqueioPosProcessamento extends Error {
  constructor(mensagem: string, public readonly pendencia?: { codigo: string; mensagem: string }) {
    super(mensagem);
    this.name = 'BloqueioPosProcessamento';
  }
}

/** Depois de tantas falhas temporárias seguidas, abre uma pendência (continua tentando). */
const POS_TENTATIVAS_PARA_PENDENCIA = 10;

export interface OpcoesDespachante {
  fila: Fila;
  transporte: Transporte;
  log: Logger;
  concorrencia?: number;
  timeoutMs?: number;
  relogio?: () => number;
  intervaloCicloMs?: number;
  posProcessadores?: Partial<Record<Entidade, PosProcessador>>;
  disjuntor?: Disjuntor;
  loteAdaptativo?: LoteAdaptativo;
  /** Espera entre testes da API Key depois de um 401. */
  intervaloTesteChaveMs?: number;
  /** O WMS recusou por causa da instalação (outro computador no lugar). */
  aoRecusarInstalacao?: () => void;
  /** Duração da redução de concorrência depois de 429/503. */
  reducaoConcorrenciaMs?: number;
}

/** Corpo máximo por requisição (a API aceita 5 MB; margem de segurança). */
const MAX_BYTES_CORPO = 4_500_000;

export interface Contadores {
  requisicoes: number;
  itensEnviados: number;
  itensRetentativa: number;
  itensQuarentena: number;
  falhasTransitorias: number;
}

export class Despachante {
  readonly disjuntor: Disjuntor;
  readonly lote: LoteAdaptativo;
  readonly contadores: Contadores = { requisicoes: 0, itensEnviados: 0, itensRetentativa: 0, itensQuarentena: 0, falhasTransitorias: 0 };

  private readonly fila: Fila;
  private readonly transporte: Transporte;
  private readonly log: Logger;
  private readonly relogio: () => number;
  private readonly concorrenciaPadrao: number;
  private readonly timeoutMs: number | undefined;
  private readonly intervaloCicloMs: number;
  private posProcessadores: Partial<Record<Entidade, PosProcessador>>;
  private readonly intervaloTesteChaveMs: number;
  private readonly reducaoConcorrenciaMs: number;

  private readonly emVoo = new Set<Promise<void>>();
  private rodando = false;
  private timer: NodeJS.Timeout | null = null;
  private emCiclo = false;
  private posEmExecucao = false;
  private posAtual: Promise<void> | null = null;
  private testeSaudeEmExecucao = false;
  private ultimaAvaliacaoDeps = 0;
  /** Algo foi aceito desde a última avaliação: dependentes podem ter sido liberados. */
  private dependenciasSujas = true;
  private concorrenciaReduzidaAte = 0;
  /** Parado porque o WMS não reconhece este computador. Nada sai e nada é marcado no ERP. */
  suspenso = false;
  bloqueioChave: { desde: number; proximoTesteEm: number } | null = null;

  private readonly aoRecusarInstalacao: () => void;

  constructor(op: OpcoesDespachante) {
    this.aoRecusarInstalacao = op.aoRecusarInstalacao ?? (() => undefined);
    this.fila = op.fila;
    this.transporte = op.transporte;
    this.log = op.log;
    this.relogio = op.relogio ?? Date.now;
    this.concorrenciaPadrao = Math.max(1, Math.min(2, op.concorrencia ?? 2));
    this.timeoutMs = op.timeoutMs;
    this.intervaloCicloMs = op.intervaloCicloMs ?? 500;
    this.posProcessadores = op.posProcessadores ?? {};
    this.disjuntor = op.disjuntor ?? new Disjuntor();
    this.lote = op.loteAdaptativo ?? new LoteAdaptativo();
    this.intervaloTesteChaveMs = op.intervaloTesteChaveMs ?? 5 * 60_000;
    this.reducaoConcorrenciaMs = op.reducaoConcorrenciaMs ?? 60_000;
  }

  // ------------------------------------------------------------------ ciclo de vida

  iniciar(): void {
    if (this.rodando) return;
    const recuperadas = this.fila.recuperarAposQueda();
    if (recuperadas > 0) this.log.warn('fila.recuperadas_apos_queda', { quantidade: recuperadas });
    this.rodando = true;
    this.agendar(0);
  }

  /** Para de pegar trabalho novo e espera as requisições em andamento terminarem. */
  async parar(): Promise<void> {
    this.rodando = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await Promise.allSettled([...this.emVoo, ...(this.posAtual ? [this.posAtual] : [])]);
  }

  private agendar(ms: number): void {
    if (!this.rodando) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.ciclo()
        .catch((e) => this.log.error('despachante.erro_ciclo', { erro: e }))
        .finally(() => this.agendar(this.intervaloCicloMs));
    }, ms);
  }

  /** Limite de requisições simultâneas agora. */
  limiteConcorrencia(): number {
    const base = this.relogio() < this.concorrenciaReduzidaAte ? 1 : this.concorrenciaPadrao;
    return this.disjuntor.concorrenciaMaxima(base);
  }

  emAndamento(): number {
    return this.emVoo.size;
  }

  /**
   * Uma passada: testes de saúde/chave, dependências e disparo de lotes até preencher as vagas.
   * Não espera os envios terminarem (eles seguem em segundo plano).
   */
  async ciclo(): Promise<void> {
    if (this.emCiclo || this.suspenso) return;
    this.emCiclo = true;
    try {
      const agora = this.relogio();

      if (this.bloqueioChave) {
        if (agora >= this.bloqueioChave.proximoTesteEm) await this.testarChave();
        if (this.bloqueioChave) return;
      }
      if (this.disjuntor.precisaTestarSaude(agora) && !this.testeSaudeEmExecucao) await this.testarSaude();

      if (this.dependenciasSujas || agora - this.ultimaAvaliacaoDeps >= 2_000) this.avaliarDependencias(agora);

      while (this.disjuntor.podeEnviar() && this.emVoo.size < this.limiteConcorrencia() && !this.bloqueioChave && !this.suspenso) {
        const grupo = this.fila.proximoGrupo();
        if (!grupo) break;
        const def = ENTIDADES[grupo.entidade];
        const limite = grupo.operacao === 'cancelar' ? 1 : this.lote.tamanho(grupo.entidade);
        const maxLinhas = def.tipo === 'documento' ? MAX_LINHAS_ITENS_POR_REQUISICAO : Number.POSITIVE_INFINITY;
        const lote = this.fila.reservarLote(grupo.entidade, grupo.operacao, limite, maxLinhas);
        if (lote.length === 0) break;
        this.rastrear(this.enviarLoteSeguro(grupo.entidade, grupo.operacao, lote));
      }

      // Pós-processamento roda à parte: não ocupa vaga de requisição ao LogiTrack.
      if (!this.posEmExecucao && this.fila.posPendentes(1).length > 0) {
        this.posEmExecucao = true;
        this.posAtual = this.executarPosProcessamento()
          .catch((e) => this.log.error('pos_processamento.erro', { erro: e }))
          .finally(() => {
            this.posEmExecucao = false;
            this.posAtual = null;
          });
      }
    } finally {
      this.emCiclo = false;
    }
  }

  private avaliarDependencias(agora: number): void {
    this.ultimaAvaliacaoDeps = agora;
    this.dependenciasSujas = false;
    const d = this.fila.avaliarDependencias();
    if (d.expiradas > 0) this.log.warn('fila.dependencias_expiradas', { quantidade: d.expiradas });
  }

  private rastrear(p: Promise<void>): void {
    const envolvida = p
      .catch((e) => this.log.error('despachante.erro_envio', { erro: e }))
      .finally(() => {
        this.emVoo.delete(envolvida);
        this.agendar(0);
      });
    this.emVoo.add(envolvida);
  }

  /**
   * Roda ciclos até não haver nada pronto para sair e nada em andamento (ou até o prazo).
   * Usado na carga inicial e nos testes.
   */
  async processarAteOcioso(prazoMs = 60_000): Promise<void> {
    const fim = Date.now() + prazoMs;
    for (;;) {
      await this.ciclo();
      if (this.emVoo.size > 0) {
        await Promise.race([...this.emVoo]);
        continue;
      }
      if (this.posAtual) await this.posAtual;
      if (this.suspenso) return;
      const haEnvio = !this.bloqueioChave && this.disjuntor.podeEnviar() && this.fila.proximoGrupo() !== null;
      const haPos = this.fila.posPendentes(1).length > 0;
      if (!haEnvio && !haPos) return;
      if (Date.now() > fim) return;
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  estado(): Record<string, unknown> {
    return {
      disjuntor: this.disjuntor.estado,
      falhasSeguidas: this.disjuntor.falhasSeguidas,
      chaveBloqueada: this.bloqueioChave !== null,
      emAndamento: this.emVoo.size,
      concorrencia: this.limiteConcorrencia(),
      tamanhoLote: this.lote.instantaneo(),
      contadores: { ...this.contadores },
    };
  }

  // ------------------------------------------------------------------ envio

  /** Garante que nenhum item fique preso em ENVIANDO se algo inesperado acontecer. */
  private async enviarLoteSeguro(entidade: Entidade, operacao: Operacao, lote: Mensagem[]): Promise<void> {
    try {
      await this.enviarLote(entidade, operacao, lote);
    } catch (e) {
      this.log.error('envio.erro_interno', { entidade, itens: lote.length, erro: e });
      for (const m of lote) {
        try {
          if (this.fila.obter(m.id)?.estado === 'ENVIANDO') {
            this.fila.marcarRetentativa(m.id, { codigo: 'ERRO_INTERNO_CONECTOR', mensagem: (e as Error).message ?? String(e) });
          }
        } catch (e2) {
          this.log.error('envio.erro_ao_devolver', { id: m.id, erro: e2 });
        }
      }
    }
  }

  private async enviarLote(entidade: Entidade, operacao: Operacao, lote: Mensagem[]): Promise<void> {
    if (operacao === 'cancelar') {
      for (const m of lote) await (ENTIDADES[entidade].individual ? this.enviarIndividual(m) : this.enviarCancelamento(m));
      return;
    }
    const def = ENTIDADES[entidade];
    if (def.individual) {
      for (const m of lote) await this.enviarIndividual(m);
      return;
    }
    const itens: Record<string, unknown>[] = [];
    const legiveis: Mensagem[] = [];
    for (const m of lote) {
      try {
        const item = JSON.parse(m.payload ?? 'null') as Record<string, unknown>;
        // Feito na hora do envio, com o que vai sair: o WMS refaz a conta e recusa se não bater.
        itens.push(def.tipo === 'documento' ? comSelo(item) : item);
        legiveis.push(m);
      } catch {
        // Uma linha estragada no disco não pode segurar o lote. Descartada, a próxima leitura
        // do Winthor coloca o registro na fila de novo.
        this.fila.descartar(m.id, 'CONTEUDO_ILEGIVEL', descreverErro('CONTEUDO_ILEGIVEL').mensagem);
        this.log.error('envio.conteudo_ilegivel', { entidade: m.entidade, chave: m.chave });
      }
    }
    lote = legiveis;
    if (!lote.length) return;
    const corpo = { items: itens };
    const tamanho = Buffer.byteLength(JSON.stringify(corpo));
    if (tamanho > MAX_BYTES_CORPO && lote.length > 1) {
      this.lote.limitar(entidade, Math.floor(lote.length / 2));
      this.fila.devolverSemContar(lote.map((m) => m.id));
      this.log.warn('envio.lote_grande_demais', { entidade, itens: lote.length, bytes: tamanho });
      return;
    }

    const requestId = randomUUID();
    this.contadores.requisicoes++;
    let resp: RespostaHttp;
    try {
      resp = await this.transporte.enviar({
        metodo: 'POST',
        caminho: `${def.caminho}/batch`,
        corpo,
        cabecalhos: { 'x-request-id': requestId },
        timeoutMs: this.timeoutMs,
      });
    } catch (e) {
      const tempo = e instanceof ErroTransporte && e.tipo === 'tempo_esgotado';
      if (tempo) this.lote.reduzir(entidade);
      this.falhaTransitoria(lote, {
        codigo: tempo ? 'TEMPO_ESGOTADO' : 'REDE_INDISPONIVEL',
        mensagem: (e as Error).message,
        requestId,
      }, entidade);
      return;
    }

    const rid = (resp.corpo?.metadata?.request_id as string | undefined) ?? resp.cabecalhos['x-request-id'] ?? null;
    if (this.tratarFalhaGeral(resp, lote, entidade, requestId)) return;

    const resultados = resp.corpo?.data?.results;
    if (!(resp.status >= 200 && resp.status < 300) || !Array.isArray(resultados)) {
      this.falhaTransitoria(lote, {
        codigo: 'RESPOSTA_INVALIDA',
        mensagem: `HTTP ${resp.status}: ${resp.texto.slice(0, 300)}`,
        http: resp.status,
        requestId,
      }, entidade);
      return;
    }

    this.disjuntor.registrarSucesso();
    const proc = Number(resp.corpo?.metadata?.processing_ms);
    this.lote.registrarTempo(entidade, Number.isFinite(proc) ? proc : resp.duracaoMs);

    const porCodigo = new Map<string, any>();
    for (const r of resultados) porCodigo.set(chaveResultado(r?.codigo_erp, r?.id_alteracao), r);

    // Um commit por lote (não por item): no Windows cada commit forçado em disco custa caro.
    this.fila.emTransacao(() => lote.forEach((m, i) => {
      const item = itens[i] ?? {};
      const esperado = chaveResultado(item.codigo_erp, item.id_alteracao);
      let res = resultados[i];
      if (!res || chaveResultado(res.codigo_erp, res.id_alteracao) !== esperado) res = porCodigo.get(esperado);
      if (!res) {
        this.contadores.itensRetentativa++;
        this.fila.marcarRetentativa(m.id, {
          codigo: 'RESPOSTA_INVALIDA',
          mensagem: 'Item sem resultado na resposta do lote.',
          http: resp.status,
          requestId,
        });
        return;
      }
      this.aplicarResultadoItem(m, res, requestId, rid);
    }));
    this.log.info('envio.lote', {
      entidade,
      itens: lote.length,
      http: resp.status,
      ms: resp.duracaoMs,
      processamento_ms: Number.isFinite(proc) ? proc : null,
      request_id: requestId,
      request_id_gateway: rid,
      criados: resp.corpo?.data?.created,
      erros: resp.corpo?.data?.errors,
    });
  }

  private aplicarResultadoItem(m: Mensagem, res: any, requestId: string, rid: string | null): void {
    const status = String(res.status ?? '');
    const documento = ENTIDADES[m.entidade].tipo === 'documento';
    // "already_exists" de um documento que está CANCELADO no WMS não é aceite: nada foi gravado.
    const cancelada = documento && status === 'already_exists' ? this.fila.registroDe(m.entidade, m.chave) : undefined;
    // Reenvio de documento que o conector cancelou: se o WMS responde com o MESMO documento, a
    // versão antiga ainda está sendo desfeita. Espera e tenta de novo; isto não é aceite.
    if (cancelada?.cancelado_em != null && cancelada.id_logitrack && res.id === cancelada.id_logitrack && ![9, 99].includes(Number(res.status_documento))) {
      this.contadores.itensRetentativa++;
      this.fila.marcarRetentativa(m.id, { codigo: 'CANCELAMENTO_EM_ANDAMENTO', mensagem: `O WMS ainda está cancelando a versão anterior (status ${String(res.status_documento)}).`, http: 207, requestId, retryAfterMs: 60_000 });
      return;
    }
    if (documento && status === 'already_exists' && [9, 99].includes(Number(res.status_documento))) {
      this.contadores.itensQuarentena++;
      const texto = `O WMS já tem este documento, mas com status ${res.status_documento} (cancelado/excluído).${Number(res.status_documento) === 9 ? ' Para receber de novo um pedido cancelado, a conexão no WMS precisa permitir o reenvio.' : ''}`;
      this.fila.marcarQuarentena(m.id, { codigo: Number(res.status_documento) === 99 ? 'DOCUMENTO_EXCLUIDO' : 'DOCUMENTO_CANCELADO_NO_WMS', mensagem: texto, http: 207, requestId });
      this.log.warn('envio.item_quarentena', { entidade: m.entidade, chave: m.chave, codigo: 'DOCUMENTO_CANCELADO_NO_WMS', mensagem: texto });
      return;
    }
    if (STATUS_ITEM_SUCESSO.has(status)) {
      let aviso: string | null = null;
      if (status === 'created_with_warnings') aviso = `Aceito com avisos: ${textoErro(res.warnings ?? res.error ?? res.details) || 'sem detalhe'}`;
      const errosEmb = Number(res.embalagens?.erros ?? 0);
      if (errosEmb > 0) aviso = `${errosEmb} embalagem(ns) recusada(s) pelo LogiTrack.`;
      // Documento aceito pela metade (só com aceite parcial ligado na conexão): o WMS NÃO tem o
      // documento inteiro. Nenhuma ação local (ex.: marcar o pedido no Winthor) acontece.
      const parcial = documento && status === 'created_with_warnings';
      this.fila.marcarEnviado(m.id, {
        idLogitrack: typeof res.id === 'string' ? res.id : null,
        statusResposta: status,
        aviso,
        requestId,
        requestIdGateway: rid,
        posProcessamento: Boolean(this.posProcessadores[m.entidade]) && !parcial,
        itensGravados: Number.isInteger(res.itens?.gravados) ? Number(res.itens.gravados) : null,
      });
      if (parcial) {
        this.fila.registrarPendencia({
          entidade: m.entidade, chave: m.chave, codigo: 'DOCUMENTO_ACEITO_PARCIAL',
          mensagem: `O WMS gravou só parte dos itens (${textoErro(res.details) || 'sem detalhe'}). O documento não foi marcado no Winthor.`,
        });
      }
      this.contadores.itensEnviados++;
      this.dependenciasSujas = true;
      if (aviso) this.log.warn('envio.item_com_aviso', { entidade: m.entidade, chave: m.chave, aviso });
      return;
    }
    const detalhes = Array.isArray(res.details)
      ? res.details.slice(0, 20).map((d: any) => `${d?.produto_codigo_erp ?? d?.indice ?? '-'}: ${d?.codigo ?? ''} ${d?.mensagem ?? d?.message ?? ''}`.trim()).join('; ')
      : '';
    const texto = [textoErro(res.error ?? res.message) || `status ${status}`, detalhes].filter(Boolean).join(' | ');
    const codigo = classificarErroItem(status, texto, typeof res.code === 'string' ? res.code : undefined);
    // Selo diferente pode ter sido no caminho: tenta mais uma vez antes de parar.
    if (descreverErro(codigo).transitorio || (codigo === 'SELO_DIFERENTE' && m.erro_codigo !== codigo)) {
      this.contadores.itensRetentativa++;
      this.fila.marcarRetentativa(m.id, { codigo, mensagem: texto, http: 207, requestId });
    } else {
      this.contadores.itensQuarentena++;
      this.fila.marcarQuarentena(m.id, { codigo, mensagem: texto, http: 207, requestId });
      this.log.warn('envio.item_quarentena', { entidade: m.entidade, chave: m.chave, codigo, mensagem: texto });
    }
  }

  /**
   * Trata respostas que valem para o lote inteiro (401, 400 de limite, 413, 429, 5xx, outros 4xx).
   * Devolve true se a resposta foi tratada aqui.
   */
  private tratarFalhaGeral(resp: RespostaHttp, lote: Mensagem[], entidade: Entidade, requestId: string): boolean {
    const ids = lote.map((m) => m.id);
    const codigoErro = String(resp.corpo?.error?.code ?? '');
    const msgErro = String(resp.corpo?.error?.message ?? resp.texto.slice(0, 300));

    if (ehRecusaDeInstalacao(resp)) {
      this.fila.devolverSemContar(ids);
      this.suspenso = true;
      this.log.warn('envio.instalacao_recusada', { codigo: codigoErro, mensagem: msgErro });
      this.aoRecusarInstalacao();
      return true;
    }
    if (resp.status === 401) {
      this.fila.devolverSemContar(ids);
      this.bloquearChave(msgErro);
      return true;
    }
    if (resp.status === 400) {
      const max = /max\s+(\d+)\s+itens/i.exec(msgErro);
      if (max) {
        this.lote.limitar(entidade, Number(max[1]));
        this.fila.devolverSemContar(ids);
        this.log.warn('envio.limite_lote_ajustado', { entidade, novo_limite: Number(max[1]) });
        return true;
      }
    }
    if (resp.status === 413) {
      const sozinho = lote.length === 1 ? lote[0]! : null;
      if (!sozinho) {
        this.lote.reduzir(entidade);
        this.fila.devolverSemContar(ids);
        return true;
      }
      // Documento sozinho e ainda grande demais: uma nova tentativa e, se repetir, para.
      const f = { codigo: 'DOCUMENTO_GRANDE_DEMAIS', mensagem: `HTTP 413 ${msgErro}`.trim(), http: 413, requestId };
      this.disjuntor.registrarSucesso();
      if (sozinho.erro_codigo === f.codigo) {
        this.fila.marcarQuarentena(sozinho.id, f);
        this.contadores.itensQuarentena++;
        this.log.error('envio.documento_grande_demais', { entidade, chave: sozinho.chave, linhas: sozinho.linhas, request_id: requestId });
      } else {
        this.fila.marcarRetentativa(sozinho.id, { ...f, retryAfterMs: 30_000 });
        this.contadores.itensRetentativa++;
      }
      return true;
    }
    if (HTTP_TRANSITORIO.has(resp.status) || resp.status >= 500) {
      const retryAfterMs = lerRetryAfter(resp.cabecalhos['retry-after'], this.relogio());
      if (resp.status === 429 || resp.status === 503) this.concorrenciaReduzidaAte = this.relogio() + this.reducaoConcorrenciaMs;
      this.falhaTransitoria(lote, {
        codigo: resp.status === 429 ? 'LIMITE_DE_TAXA' : resp.status === 408 ? 'TEMPO_ESGOTADO' : 'GATEWAY_INDISPONIVEL',
        mensagem: `HTTP ${resp.status} ${codigoErro} ${msgErro}`.trim(),
        http: resp.status,
        retryAfterMs,
        requestId,
      }, entidade);
      return true;
    }
    if (resp.status >= 400 && resp.status < 500) {
      // O servidor respondeu: não é falha de disponibilidade.
      this.disjuntor.registrarSucesso();
      this.fila.emTransacao(() => {
        for (const id of ids) this.fila.marcarQuarentena(id, {
          codigo: 'REQUISICAO_RECUSADA',
          mensagem: `HTTP ${resp.status} ${codigoErro}: ${msgErro}`,
          http: resp.status,
          requestId,
        });
      });
      this.contadores.itensQuarentena += ids.length;
      this.log.error('envio.requisicao_recusada', { entidade, http: resp.status, codigo: codigoErro, mensagem: msgErro, request_id: requestId });
      return true;
    }
    return false;
  }

  private falhaTransitoria(
    lote: Mensagem[],
    f: { codigo: string; mensagem: string; http?: number; retryAfterMs?: number | null; requestId: string },
    entidade: Entidade,
  ): void {
    this.contadores.falhasTransitorias++;
    this.fila.emTransacao(() => {
      for (const m of lote) {
        const r = this.fila.marcarRetentativa(m.id, f);
        if (r === 'QUARENTENA') this.contadores.itensQuarentena++;
        else this.contadores.itensRetentativa++;
      }
    });
    const abriu = this.disjuntor.registrarFalhaTransitoria(this.relogio());
    this.log.warn('envio.falha_temporaria', { entidade, itens: lote.length, codigo: f.codigo, mensagem: f.mensagem, http: f.http, request_id: f.requestId });
    if (abriu) this.log.error('disjuntor.aberto', { falhas_seguidas: this.disjuntor.falhasSeguidas, mensagem: descreverErro('GATEWAY_INDISPONIVEL').mensagem });
  }

  /** Registro com rota própria (nota fiscal do pedido): POST para gravar, PATCH para cancelar. */
  private async enviarIndividual(m: Mensagem): Promise<void> {
    const rota = ENTIDADES[m.entidade].individual!;
    let conteudo: Record<string, unknown>;
    try {
      conteudo = JSON.parse(m.payload ?? 'null') as Record<string, unknown>;
    } catch {
      this.fila.descartar(m.id, 'CONTEUDO_ILEGIVEL', descreverErro('CONTEUDO_ILEGIVEL').mensagem);
      this.log.error('envio.conteudo_ilegivel', { entidade: m.entidade, chave: m.chave });
      return;
    }
    const cancelar = m.operacao === 'cancelar';
    const req = cancelar
      ? { metodo: 'PATCH' as const, ...rota.cancelar(conteudo) }
      : { metodo: 'POST' as const, caminho: rota.enviar(conteudo), corpo: Object.fromEntries(Object.entries(conteudo).filter(([k]) => !rota.internos.includes(k))) };
    const requestId = randomUUID();
    this.contadores.requisicoes++;
    let resp: RespostaHttp;
    try {
      resp = await this.transporte.enviar({ ...req, cabecalhos: { 'x-request-id': requestId }, timeoutMs: this.timeoutMs });
    } catch (e) {
      const tempo = e instanceof ErroTransporte && e.tipo === 'tempo_esgotado';
      this.falhaTransitoria([m], { codigo: tempo ? 'TEMPO_ESGOTADO' : 'REDE_INDISPONIVEL', mensagem: (e as Error).message, requestId }, m.entidade);
      return;
    }
    if (ehRecusaDeInstalacao(resp)) return void this.tratarFalhaGeral(resp, [m], m.entidade, requestId);
    const codigo = String(resp.corpo?.error?.code ?? '');
    const d = resp.corpo?.data ?? {};
    const enviado = (statusResposta: string, aviso: string | null = null) => {
      this.disjuntor.registrarSucesso();
      this.fila.marcarEnviado(m.id, { idLogitrack: typeof d.id === 'string' ? d.id : null, statusResposta, aviso, requestId, requestIdGateway: (resp.corpo?.metadata?.request_id as string | undefined) ?? null });
      this.contadores.itensEnviados++;
      this.dependenciasSujas = true;
      this.log.info('envio.individual', { entidade: m.entidade, chave: m.chave, operacao: m.operacao, http: resp.status, status: statusResposta, request_id: requestId });
    };

    if (resp.status >= 200 && resp.status < 300 && resp.corpo?.success === true) {
      const avisos = Array.isArray(d.avisos) ? d.avisos.map((a: any) => String(a?.mensagem ?? '')).filter(Boolean).join(' ') : '';
      this.fila.emTransacao(() => {
        enviado(String(d.status ?? 'ok'), avisos || null);
        this.aposCancelarNota(m, conteudo, d.cancelamento_pedido);
      });
      return;
    }
    if (resp.status === 409 && codigo === 'RETRY_LATER') {
      this.disjuntor.registrarSucesso();
      this.contadores.itensRetentativa++;
      this.fila.marcarRetentativa(m.id, { codigo: 'DOCUMENTO_EM_USO', mensagem: String(resp.corpo?.error?.message ?? ''), http: 409, retryAfterMs: lerRetryAfter(resp.cabecalhos['retry-after'], this.relogio()) ?? 3_000, requestId });
      return;
    }
    if (cancelar && resp.status === 404 && ['NF_NAO_ENCONTRADA', 'DOCUMENTO_NAO_ENCONTRADO'].includes(codigo)) return enviado('not_found', 'O WMS não tem esta nota; nada a cancelar.');
    if ([400, 404, 409, 422].includes(resp.status) && codigo) {
      this.disjuntor.registrarSucesso();
      const detalhes = Array.isArray(resp.corpo?.error?.details) ? resp.corpo.error.details.slice(0, 10).map((x: any) => String(x?.mensagem ?? '')).filter(Boolean).join(' ') : '';
      const mensagem = [String(resp.corpo?.error?.message ?? ''), detalhes].filter(Boolean).join(' ');
      this.fila.marcarQuarentena(m.id, { codigo: codigo === 'DOCUMENTO_NAO_ENCONTRADO' ? 'PEDIDO_DA_NOTA_AUSENTE' : 'NOTA_RECUSADA', mensagem, http: resp.status, requestId });
      this.contadores.itensQuarentena++;
      this.log.warn('envio.item_quarentena', { entidade: m.entidade, chave: m.chave, codigo, mensagem });
      return;
    }
    if (this.tratarFalhaGeral(resp, [m], m.entidade, requestId)) return;
    this.falhaTransitoria([m], { codigo: 'RESPOSTA_INVALIDA', mensagem: `HTTP ${resp.status}: ${resp.texto.slice(0, 300)}`, http: resp.status, requestId }, m.entidade);
  }

  /** O WMS pode cancelar o pedido junto com a nota, ou pedir que uma pessoa decida. */
  private aposCancelarNota(m: Mensagem, conteudo: Record<string, unknown>, r: any): void {
    if (m.operacao !== 'cancelar' || !r || typeof r !== 'object') return;
    const pedido = String(conteudo.pedido_codigo_erp ?? '');
    if (r.sucesso === true) {
      this.fila.canceladoPeloWms('documento_saida', pedido);
      this.log.info('envio.pedido_cancelado_pela_nota', { nota: m.chave, pedido });
    } else if (r.codigo !== 'POSSUI_NF_AUTORIZADA') {
      this.fila.registrarPendencia({
        entidade: m.entidade, chave: m.chave, codigo: 'PEDIDO_NAO_CANCELADO_COM_A_NOTA',
        mensagem: `A nota ${String(conteudo.numero ?? '')} foi cancelada, e o WMS não cancelou o ${pedido} sozinho. ${String(r.mensagem ?? '')}`.trim(),
      });
    }
  }

  private async enviarCancelamento(m: Mensagem): Promise<void> {
    const def = ENTIDADES[m.entidade];
    const alt = m.chave.startsWith(`${m.codigo_erp}#`) ? m.chave.slice(m.codigo_erp.length + 1) : null;
    const caminho = `${def.caminho}/${encodeURIComponent(m.codigo_erp)}/cancel${alt ? `?id_alteracao=${encodeURIComponent(alt)}` : ''}`;
    const requestId = randomUUID();
    this.contadores.requisicoes++;
    let resp: RespostaHttp;
    try {
      resp = await this.transporte.enviar({
        metodo: 'POST',
        caminho,
        corpo: corpoCancelamento(m),
        cabecalhos: { 'x-request-id': requestId, 'idempotency-key': chaveIdempotencia(m) },
        timeoutMs: this.timeoutMs,
      });
    } catch (e) {
      const tempo = e instanceof ErroTransporte && e.tipo === 'tempo_esgotado';
      this.falhaTransitoria([m], { codigo: tempo ? 'TEMPO_ESGOTADO' : 'REDE_INDISPONIVEL', mensagem: (e as Error).message, requestId }, m.entidade);
      return;
    }
    if (ehRecusaDeInstalacao(resp)) return void this.tratarFalhaGeral(resp, [m], m.entidade, requestId);
    const rid = (resp.corpo?.metadata?.request_id as string | undefined) ?? null;
    const codigo = String(resp.corpo?.error?.code ?? resp.corpo?.data?.codigo ?? '');
    const status = String(resp.corpo?.data?.status ?? '');
    const msg = String(resp.corpo?.error?.message ?? resp.corpo?.data?.message ?? resp.corpo?.data?.mensagem ?? resp.texto.slice(0, 300));

    const enviado = (statusResposta: string, aviso: string | null = null) => {
      this.disjuntor.registrarSucesso();
      this.fila.marcarEnviado(m.id, { statusResposta, aviso, requestId, requestIdGateway: rid });
      this.contadores.itensEnviados++;
      this.dependenciasSujas = true;
      this.log.info('envio.cancelamento', { entidade: m.entidade, chave: m.chave, http: resp.status, status: statusResposta, request_id: requestId });
    };
    const quarentena = (cod: string, texto: string) => {
      this.disjuntor.registrarSucesso();
      this.fila.marcarQuarentena(m.id, { codigo: cod, mensagem: texto, http: resp.status, requestId });
      this.contadores.itensQuarentena++;
      this.log.warn('envio.cancelamento_quarentena', { entidade: m.entidade, chave: m.chave, http: resp.status, codigo: cod, mensagem: texto });
    };

    if ((resp.status === 200 || resp.status === 202) && (STATUS_CANCELAMENTO_SUCESSO.has(status) || resp.corpo?.success === true)) {
      return enviado(status || 'cancelled');
    }
    if (resp.status === 404) return enviado('not_found', 'Documento não existe no WMS; nada a cancelar.');
    if (resp.status === 409) {
      if (codigo === 'RETRY_LATER' || status === 'retry_later') {
        this.disjuntor.registrarSucesso();
        this.contadores.itensRetentativa++;
        this.fila.marcarRetentativa(m.id, {
          codigo: 'DOCUMENTO_EM_USO',
          mensagem: msg,
          http: 409,
          retryAfterMs: lerRetryAfter(resp.cabecalhos['retry-after'], this.relogio()) ?? 3_000,
          requestId,
        });
        return;
      }
      if (codigo === 'ALREADY_CANCELLED' || codigo === 'ALREADY_IN_CANCELLATION') return enviado(codigo.toLowerCase());
      return quarentena('REQUISICAO_RECUSADA', `${codigo}: ${msg}`);
    }
    if (resp.status === 422) {
      if (codigo === 'CONFIGURACAO_INCOMPLETA' || status === 'configuration_error') return quarentena('CONFIGURACAO_WMS_INCOMPLETA', `${codigo}: ${msg}`);
      return quarentena('CANCELAMENTO_RECUSADO', `${codigo || status}: ${msg}`);
    }
    if (this.tratarFalhaGeral(resp, [m], m.entidade, requestId)) return;
    quarentena('RESPOSTA_INVALIDA', `HTTP ${resp.status}: ${msg}`);
  }

  // ------------------------------------------------------------------ testes de saúde e chave

  private bloquearChave(mensagem: string): void {
    const agora = this.relogio();
    const jaBloqueada = this.bloqueioChave !== null;
    this.bloqueioChave = { desde: this.bloqueioChave?.desde ?? agora, proximoTesteEm: agora + this.intervaloTesteChaveMs };
    if (!jaBloqueada) this.log.error('envio.chave_api_invalida', { mensagem: `${descreverErro('CHAVE_API_INVALIDA').mensagem} ${mensagem}` });
  }

  private async testarChave(): Promise<void> {
    try {
      const r = await this.transporte.enviar({ metodo: 'GET', caminho: CAMINHO_TESTE_CHAVE, timeoutMs: 15_000 });
      if (r.status === 200) {
        this.log.info('envio.chave_api_valida_novamente', { bloqueado_ms: this.relogio() - (this.bloqueioChave?.desde ?? this.relogio()) });
        this.bloqueioChave = null;
        return;
      }
    } catch {
      // Sem rede: tenta de novo no próximo intervalo.
    }
    if (this.bloqueioChave) this.bloqueioChave.proximoTesteEm = this.relogio() + this.intervaloTesteChaveMs;
  }

  private async testarSaude(): Promise<void> {
    this.testeSaudeEmExecucao = true;
    try {
      const r = await this.transporte.enviar({ metodo: 'GET', caminho: CAMINHO_SAUDE, semChave: true, timeoutMs: 10_000 });
      const ok = r.status === 200;
      this.disjuntor.resultadoTesteSaude(ok, this.relogio());
      if (ok) this.log.info('disjuntor.meio_aberto', { mensagem: 'LogiTrack respondeu; liberando uma requisição de teste.' });
    } catch {
      this.disjuntor.resultadoTesteSaude(false, this.relogio());
    } finally {
      this.testeSaudeEmExecucao = false;
    }
  }

  // ------------------------------------------------------------------ pós-processamento

  /** Registra (ou troca) a ação local de uma entidade depois de montado o conector. */
  definirPosProcessador(entidade: Entidade, fn: PosProcessador): void {
    this.posProcessadores = { ...this.posProcessadores, [entidade]: fn };
  }

  private async executarPosProcessamento(): Promise<void> {
    for (const m of this.fila.posPendentes(20)) {
      const fn = this.posProcessadores[m.entidade];
      if (!fn) {
        this.fila.marcarPosOk(m.id);
        continue;
      }
      try {
        await fn(m);
        this.fila.marcarPosOk(m.id);
        this.fila.resolverPendencia(m.entidade, m.chave, 'POS_PROCESSAMENTO_ATRASADO');
      } catch (e) {
        if (e instanceof BloqueioPosProcessamento) {
          this.fila.marcarPosBloqueado(m.id, e.message);
          if (e.pendencia) this.fila.registrarPendencia({ entidade: m.entidade, chave: m.chave, ...e.pendencia });
          this.log.warn('pos_processamento.bloqueado', { entidade: m.entidade, chave: m.chave, motivo: e.message });
          continue;
        }
        this.fila.marcarPosFalha(m.id, (e as Error).message);
        this.log.error('pos_processamento.falha', { entidade: m.entidade, chave: m.chave, erro: e });
        if ((m.pos_tentativas ?? 0) + 1 >= POS_TENTATIVAS_PARA_PENDENCIA) {
          this.fila.registrarPendencia({
            entidade: m.entidade, chave: m.chave, codigo: 'POS_PROCESSAMENTO_ATRASADO',
            mensagem: `Ação local (ex.: marcar o pedido no Winthor) falhando há ${(m.pos_tentativas ?? 0) + 1} tentativas: ${(e as Error).message}`.slice(0, 1000),
          });
        }
      }
    }
  }
}

function corpoCancelamento(m: Mensagem): unknown {
  try {
    return JSON.parse(m.payload ?? '{}');
  } catch {
    return { motivo: 'Cancelado no Winthor', solicitado_por: 'conector-winthor' };
  }
}

function chaveResultado(codigo: unknown, alt: unknown): string {
  return `${String(codigo ?? '')}#${alt === undefined || alt === null ? '' : String(alt)}`;
}

function textoErro(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v).slice(0, 1500);
  } catch {
    return String(v);
  }
}

/**
 * Mesma chave em todas as tentativas da mesma mensagem (o servidor devolve a mesma resposta
 * em reenvios por timeout). Reprocessar a partir da quarentena muda a geração e, com ela,
 * a chave — como a documentação pede depois de uma recusa resolvida.
 */
export function chaveIdempotencia(m: Pick<Mensagem, 'entidade' | 'chave' | 'id' | 'geracao'>): string {
  const bruta = `wth-cancel-${m.entidade}-${m.chave}-${m.id}-g${m.geracao}`;
  if (bruta.length <= 100) return bruta;
  return `wth-cancel-${createHash('sha256').update(bruta).digest('hex').slice(0, 64)}`;
}
