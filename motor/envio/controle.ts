/**
 * Controles de ritmo do envio.
 */
import { ENTIDADES, type Entidade } from '../contrato.js';

export type EstadoDisjuntor = 'FECHADO' | 'ABERTO' | 'MEIO_ABERTO';

/**
 * Disjuntor (circuit breaker): depois de 5 falhas temporárias seguidas, para de enviar e
 * passa a testar o /health a cada 30 s. Quando o /health responde, libera UMA requisição
 * de teste; se ela der certo, volta ao normal. Evita insistir num servidor que está caindo.
 */
export class Disjuntor {
  estado: EstadoDisjuntor = 'FECHADO';
  falhasSeguidas = 0;
  abertoEm: number | null = null;
  private ultimoTesteEm = 0;

  constructor(
    private readonly limiteFalhas = 5,
    private readonly intervaloTesteMs = 30_000,
  ) {}

  podeEnviar(): boolean {
    return this.estado !== 'ABERTO';
  }

  /** Máximo de requisições simultâneas permitido pelo disjuntor. */
  concorrenciaMaxima(padrao: number): number {
    return this.estado === 'MEIO_ABERTO' ? 1 : padrao;
  }

  registrarSucesso(): void {
    this.estado = 'FECHADO';
    this.falhasSeguidas = 0;
    this.abertoEm = null;
  }

  /** Devolve true se esta falha abriu o disjuntor. */
  registrarFalhaTransitoria(agora: number): boolean {
    this.falhasSeguidas++;
    if (this.estado === 'MEIO_ABERTO' || (this.estado === 'FECHADO' && this.falhasSeguidas >= this.limiteFalhas)) {
      this.estado = 'ABERTO';
      this.abertoEm = agora;
      this.ultimoTesteEm = agora;
      return true;
    }
    return false;
  }

  precisaTestarSaude(agora: number): boolean {
    return this.estado === 'ABERTO' && agora - this.ultimoTesteEm >= this.intervaloTesteMs;
  }

  resultadoTesteSaude(ok: boolean, agora: number): void {
    this.ultimoTesteEm = agora;
    if (ok && this.estado === 'ABERTO') this.estado = 'MEIO_ABERTO';
  }
}

/**
 * Tamanho de lote adaptativo, por entidade.
 * Começa no limite da API. Se o LogiTrack levar mais de 15 s para processar um lote, corta
 * pela metade; se ficar abaixo de 5 s por 10 lotes seguidos, cresce 25% até o limite.
 */
export class LoteAdaptativo {
  private readonly atual = new Map<Entidade, number>();
  private readonly teto = new Map<Entidade, number>();
  private readonly rapidos = new Map<Entidade, number>();

  constructor(
    private readonly lentoMs = 15_000,
    private readonly rapidoMs = 5_000,
    private readonly rapidosParaCrescer = 10,
  ) {}

  private limiteDe(e: Entidade): number {
    return this.teto.get(e) ?? ENTIDADES[e].limiteLote;
  }

  tamanho(e: Entidade): number {
    return this.atual.get(e) ?? this.limiteDe(e);
  }

  registrarTempo(e: Entidade, processamentoMs: number): void {
    const atual = this.tamanho(e);
    if (processamentoMs > this.lentoMs) {
      this.atual.set(e, Math.max(1, Math.floor(atual / 2)));
      this.rapidos.set(e, 0);
      return;
    }
    if (processamentoMs < this.rapidoMs) {
      const n = (this.rapidos.get(e) ?? 0) + 1;
      // Muito rápido (menos da metade do alvo) 3 vezes seguidas: dobra. Ex.: o gateway passou a
      // gravar o lote numa chamada só; de 5 para 100 itens em ~15 lotes, não em ~140.
      if (processamentoMs < this.rapidoMs / 2 && n >= 3) {
        this.atual.set(e, Math.min(this.limiteDe(e), atual * 2));
        this.rapidos.set(e, 0);
      } else if (n >= this.rapidosParaCrescer) {
        this.atual.set(e, Math.min(this.limiteDe(e), Math.ceil(atual * 1.25)));
        this.rapidos.set(e, 0);
      } else {
        this.rapidos.set(e, n);
      }
    } else {
      this.rapidos.set(e, 0);
    }
  }

  reduzir(e: Entidade): number {
    const novo = Math.max(1, Math.floor(this.tamanho(e) / 2));
    this.atual.set(e, novo);
    this.rapidos.set(e, 0);
    return novo;
  }

  /** O servidor informou um limite menor que o nosso (ex.: "Max 50 itens"). */
  limitar(e: Entidade, limite: number): void {
    const l = Math.max(1, Math.floor(limite));
    this.teto.set(e, Math.min(l, ENTIDADES[e].limiteLote));
    this.atual.set(e, Math.min(this.tamanho(e), l));
  }

  instantaneo(): Record<string, number> {
    const r: Record<string, number> = {};
    for (const e of Object.keys(ENTIDADES) as Entidade[]) r[e] = this.tamanho(e);
    return r;
  }
}
