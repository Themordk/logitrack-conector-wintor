/**
 * Ligação deste computador com o WMS (contrato da fase 3): registra a instalação, manda o sinal de
 * vida e recebe as ações pedidas a distância.
 *
 * - Um computador por empresa. Se o WMS diz que outro está no lugar, este para de ler e de enviar.
 * - WMS sem estas rotas (versão antiga): tudo segue como antes.
 * - Só três ações existem. Qualquer outra é recusada aqui, mesmo que venha do WMS, e cada número
 *   roda uma vez só: o resultado fica guardado até o WMS confirmar que recebeu.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname, release, type as tipoSo } from 'node:os';
import { dirname } from 'node:path';
import type { RespostaHttp, Transporte } from './envio/transporte.js';
import type { Logger } from './log.js';
import { VERSAO_CONECTOR } from './versao.js';

export const ACOES_A_DISTANCIA = ['diagnostico', 'rodar_rotina', 'tentar_de_novo'] as const;
export type TipoAcao = (typeof ACOES_A_DISTANCIA)[number];
export interface AcaoPedida { id: string; tipo: TipoAcao; rotina?: string; documento?: string; expira_em?: string }
export interface ResultadoAcao { ok: boolean; detalhe: string }

export type SituacaoVinculo = 'desligado' | 'registrando' | 'ativo' | 'sem_suporte' | 'recusado';
export interface EstadoVinculo {
  situacao: SituacaoVinculo;
  codigo: string | null;
  mensagem: string | null;
  /** Computador que está no lugar, quando o WMS recusa este. */
  outroComputador: string | null;
  desde: number;
  ultimoSinalEm: number | null;
  versaoNova: string | null;
}

export interface OpcoesVinculo {
  arquivo: string;
  transporte: Transporte;
  log: Logger;
  /** Passa a mandar (ou deixa de mandar) o número da instalação em toda requisição. */
  definirInstalacao(numero: string | null): void;
  /** true = parar de ler e de enviar. */
  aoBloquear(bloqueado: boolean): void;
  lerSinal(): Promise<Record<string, unknown>>;
  executar(a: AcaoPedida): Promise<ResultadoAcao>;
  /** Guarda na fila, em disco, os resultados ainda não entregues. */
  memoria: { ler(): string | null; gravar(v: string): void };
  computador?: string;
  relogio?: () => number;
  esperaMs?: { recusado: number; semSuporte: number; falha: number; resultado: number };
}

interface Guardada { resultado: 'ok' | 'erro'; detalhe: string; em: number; entregue: boolean }
interface Identidade { numero: string; computador: string; registrada: boolean }

const DIA = 86_400_000;
export const ehRecusaDeInstalacao = (r: RespostaHttp): boolean => r.status === 409 && String(r.corpo?.error?.code ?? '').startsWith('INSTALACAO_');

const semRota = (r: RespostaHttp): boolean => r.status === 404 && r.corpo?.error?.code === 'ROUTE_NOT_FOUND';

/** Ordem de versões: 0.8.0-beta.1 < 0.8.0 < 0.10.0. */
export function versaoMaior(a: string, b: string): boolean {
  const p = (v: string) => [...(v.split('-')[0] ?? '').split('.').map(Number), v.includes('-') ? 0 : 1];
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < 4; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

export class Vinculo {
  readonly estado: EstadoVinculo;
  private readonly eu: Identidade;
  private readonly acoes: Map<string, Guardada>;
  private readonly emExecucao = new Set<Promise<void>>();
  private readonly rodando = new Set<string>();
  private readonly espera: NonNullable<OpcoesVinculo['esperaMs']>;
  private readonly relogio: () => number;
  private timer: NodeJS.Timeout | null = null;
  private atual: Promise<void> | null = null;
  private parado = true;
  private versaoConferidaEm = 0;

  constructor(private readonly op: OpcoesVinculo) {
    this.relogio = op.relogio ?? Date.now;
    this.espera = op.esperaMs ?? { recusado: 120_000, semSuporte: 3_600_000, falha: 60_000, resultado: 2_000 };
    this.eu = this.lerIdentidade(op.computador ?? hostname());
    this.acoes = new Map(this.lerMemoria());
    this.estado = { situacao: 'registrando', codigo: null, mensagem: null, outroComputador: null, desde: this.relogio(), ultimoSinalEm: null, versaoNova: null };
    // Já registrado antes: o número vai desde a primeira requisição.
    if (this.eu.registrada) op.definirInstalacao(this.eu.numero);
  }

  iniciar(): void {
    this.parado = false;
    this.agendar(0);
  }

  async parar(): Promise<void> {
    this.parado = true;
    if (this.timer) clearTimeout(this.timer);
    await this.atual?.catch(() => undefined);
    await Promise.allSettled([...this.emExecucao]);
  }

  /** O envio foi recusado por causa da instalação: confere agora. */
  conferir(): void {
    if (this.estado.situacao === 'ativo') this.mudar('registrando');
    this.agendar(0);
  }

  private agendar(ms: number): void {
    if (this.parado) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.atual) return this.agendar(200);
      this.atual = this.passo()
        .catch((e) => { this.op.log.warn('vinculo.falha', { mensagem: (e as Error).message }); return this.espera.falha; })
        .then((prox) => { this.atual = null; if (prox !== null && !this.timer) this.agendar(prox); });
    }, ms);
  }

  /** A configuração foi salva por uma pessoa: vale um registro novo, mesmo depois de desativado. */
  esquecerRegistro(): void {
    this.eu.registrada = false;
    this.gravarIdentidade();
  }

  /** Devolve a espera até o próximo passo; null = não tenta mais até alguém salvar a configuração. */
  private async passo(): Promise<number | null> {
    if (this.estado.codigo === 'INSTALACAO_DESATIVADA') return null;
    // Já registrado antes: basta o sinal. Registrar de novo a cada partida desfaria o "desativar" do WMS.
    if (this.estado.situacao !== 'ativo' && !(this.estado.situacao === 'registrando' && this.eu.registrada)) {
      const r = await this.pedir('/connector/instalacao', { instalacao_id: this.eu.numero, computador: this.eu.computador, sistema_operacional: `${tipoSo()} ${release()}`.slice(0, 100), versao: VERSAO_CONECTOR });
      if (semRota(r)) return this.semSuporte();
      if (ehRecusaDeInstalacao(r)) return this.recusar(r);
      if (r.status < 200 || r.status >= 300) return this.espera.falha;
      this.eu.registrada = true;
      this.gravarIdentidade();
      this.op.definirInstalacao(this.eu.numero);
      this.mudar('ativo');
      this.op.log.info('vinculo.registrado', { computador: this.eu.computador, substituiu: r.corpo?.data?.substituiu ?? null });
    }
    return this.sinal();
  }

  private async sinal(): Promise<number | null> {
    const entregar = [...this.acoes].filter(([, a]) => !a.entregue).slice(0, 20);
    const r = await this.pedir('/connector/sinal', {
      ...(await this.op.lerSinal()), versao: VERSAO_CONECTOR,
      acoes_concluidas: entregar.map(([id, a]) => ({ id, resultado: a.resultado, detalhe: a.detalhe })),
    });
    if (ehRecusaDeInstalacao(r)) {
      if (r.corpo.error.code === 'INSTALACAO_NAO_REGISTRADA') { this.esquecerRegistro(); this.mudar('registrando'); return this.espera.resultado; }
      return this.recusar(r);
    }
    if (semRota(r)) return this.semSuporte();
    if (r.status < 200 || r.status >= 300) return this.espera.falha;
    this.mudar('ativo');
    this.estado.ultimoSinalEm = this.relogio();
    for (const [id] of entregar) this.acoes.get(id)!.entregue = true;
    for (const [id, a] of this.acoes) if (a.entregue && this.relogio() - a.em > DIA) this.acoes.delete(id);
    if (entregar.length) this.gravarMemoria();
    this.receber(r.corpo?.data?.acoes);
    await this.conferirVersao();
    const s = Number(r.corpo?.data?.proximo_sinal_s);
    return Math.min(900, Math.max(60, Number.isFinite(s) ? s : 300)) * 1000;
  }

  private semSuporte(): number {
    this.op.definirInstalacao(null);
    this.mudar('sem_suporte');
    return this.espera.semSuporte;
  }

  private recusar(r: RespostaHttp): number | null {
    const e = r.corpo.error;
    this.mudar('recusado', String(e.code), String(e.message ?? ''), typeof e.details?.computador === 'string' ? e.details.computador : null);
    // Desativado na tela do WMS: só volta quando alguém salvar a configuração neste computador.
    return e.code === 'INSTALACAO_DESATIVADA' ? null : this.espera.recusado;
  }

  private mudar(situacao: SituacaoVinculo, codigo: string | null = null, mensagem: string | null = null, outroComputador: string | null = null): void {
    const antes = this.estado.situacao;
    if (antes !== situacao) this.estado.desde = this.relogio();
    Object.assign(this.estado, { situacao, codigo, mensagem, outroComputador });
    if (situacao === 'recusado' && antes !== 'recusado') { this.op.log.error('vinculo.recusado', { codigo, mensagem }); this.op.aoBloquear(true); }
    // "registrando" não solta sozinho: quem estava parado continua até o WMS aceitar.
    if ((situacao === 'ativo' || situacao === 'sem_suporte') && antes !== situacao) this.op.aoBloquear(false);
  }

  private pedir(caminho: string, corpo: unknown): Promise<RespostaHttp> {
    return this.op.transporte.enviar({ metodo: 'POST', caminho, corpo, cabecalhos: { 'x-request-id': randomUUID(), 'x-instalacao-id': this.eu.numero }, timeoutMs: 20_000 });
  }

  private async conferirVersao(): Promise<void> {
    if (this.relogio() - this.versaoConferidaEm < DIA) return;
    this.versaoConferidaEm = this.relogio();
    const r = await this.op.transporte.enviar({ metodo: 'GET', caminho: '/connector/versao', timeoutMs: 20_000 }).catch(() => null);
    const v = r?.status === 200 ? r.corpo?.data?.versao : null;
    this.estado.versaoNova = typeof v === 'string' && versaoMaior(v, VERSAO_CONECTOR) ? v : null;
  }

  // ---------------------------------------------------------------- ações a distância

  private receber(lista: unknown): void {
    if (!Array.isArray(lista)) return;
    for (const a of lista.slice(0, 20) as AcaoPedida[]) {
      if (typeof a?.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(a.id) || this.acoes.has(a.id) || this.rodando.has(a.id)) continue;
      this.rodando.add(a.id);
      const p = this.rodar(a).then((r) => {
        this.acoes.set(a.id, { resultado: r.ok ? 'ok' : 'erro', detalhe: r.detalhe.slice(0, 2000), em: this.relogio(), entregue: false });
        this.gravarMemoria();
        this.op.log.info('vinculo.acao', { id: a.id, tipo: a.tipo, ok: r.ok });
      }).catch((e) => this.op.log.error('vinculo.acao_erro', { id: a.id, erro: e })).finally(() => {
        this.rodando.delete(a.id);
        this.emExecucao.delete(p);
        this.agendar(this.espera.resultado);
      });
      this.emExecucao.add(p);
    }
  }

  private async rodar(a: AcaoPedida): Promise<ResultadoAcao> {
    if (!ACOES_A_DISTANCIA.includes(a.tipo)) return { ok: false, detalhe: 'Este conector não aceita esse tipo de pedido.' };
    if (a.expira_em && Date.parse(a.expira_em) <= this.relogio()) return { ok: false, detalhe: 'O pedido venceu antes de chegar ao conector.' };
    try {
      return await this.op.executar(a);
    } catch (e) {
      return { ok: false, detalhe: (e as Error).message };
    }
  }

  // ---------------------------------------------------------------- em disco

  /** Pasta copiada para outro computador recebe número novo: dois computadores nunca usam o mesmo. */
  private lerIdentidade(computador: string): Identidade {
    try {
      const i = existsSync(this.op.arquivo) ? (JSON.parse(readFileSync(this.op.arquivo, 'utf8')) as Identidade) : null;
      if (i && /^[0-9a-f-]{36}$/.test(i.numero) && i.computador === computador) return { numero: i.numero, computador, registrada: i.registrada === true };
    } catch { /* arquivo estragado: número novo, e o WMS pede a liberação da troca */ }
    const nova = { numero: randomUUID(), computador, registrada: false };
    this.gravarIdentidade(nova);
    return nova;
  }
  private gravarIdentidade(i: Identidade = this.eu): void {
    mkdirSync(dirname(this.op.arquivo), { recursive: true });
    writeFileSync(`${this.op.arquivo}.novo`, JSON.stringify(i, null, 2), 'utf8');
    renameSync(`${this.op.arquivo}.novo`, this.op.arquivo);
  }
  private lerMemoria(): [string, Guardada][] {
    try { return JSON.parse(this.op.memoria.ler() ?? '[]') as [string, Guardada][]; } catch { return []; }
  }
  private gravarMemoria(): void {
    this.op.memoria.gravar(JSON.stringify([...this.acoes]));
  }
}
