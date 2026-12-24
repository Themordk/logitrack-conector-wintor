/**
 * O que o motor precisa de um ERP com banco próprio: ler. Tudo que é específico do Winthor
 * (views, marcação do pedido) fica na pasta winthor/, que estende este contrato.
 */
export type Linha = Record<string, unknown>;

export interface LeitorErp {
  consultar<T extends Linha = Linha>(sql: string, binds?: Record<string, unknown>, maxLinhas?: number): Promise<T[]>;
}

export interface FonteErp extends LeitorErp {
  emBlocos<T extends Linha = Linha>(sql: string, binds: Record<string, unknown>, tamanho: number, aoBloco: (linhas: T[]) => Promise<void>): Promise<number>;
  /**
   * Várias consultas vendo o banco no MESMO instante: o que outra pessoa gravar no meio não
   * aparece. Sem isto, o cabeçalho de uma nota poderia vir de antes e os itens de depois.
   */
  naMesmaFoto?<T>(fn: (leitor: LeitorErp) => Promise<T>): Promise<T>;
  versaoServidor(): string;
  descricaoDriver?(): string;
  fechar(): Promise<void>;
}

/** Usa a foto única quando a fonte oferece; senão, lê direto (testes). */
export function lerNaMesmaFoto<T>(fonte: FonteErp, fn: (leitor: LeitorErp) => Promise<T>): Promise<T> {
  return fonte.naMesmaFoto ? fonte.naMesmaFoto(fn) : fn(fonte);
}
