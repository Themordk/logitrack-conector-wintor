/**
 * Acesso ao Oracle do Winthor.
 *
 * - Driver node-oracledb em modo Thin: não precisa instalar Oracle Client (Oracle 12.1+).
 * - Pool de no máximo 2 conexões; cada chamada tem tempo máximo (padrão 60 s).
 * - Só lê as views WMS_CLT_*. A única escrita é a marcação do pedido importado
 *   (LOCALIZACAOPEDIDO = 'WMS', DTWMS), com SQL fixo e variáveis de ligação, e só depois
 *   de conferir, com o pedido travado, que o Winthor ainda bate com o que o WMS recebeu.
 */
import oracledb from 'oracledb';
import type { ConfigConector } from '../../motor/config.js';
import type { FonteErp, LeitorErp, Linha } from '../../motor/fonte.js';
import type { Logger } from '../../motor/log.js';
import { esperar } from '../../motor/util.js';

export type { Linha };

/** Como o pedido está no Winthor no instante da marcação (lido com o cabeçalho travado). */
export interface EstadoPedidoWinthor {
  numped: number;
  posicao: string | null;
  localizacaoPedido: string | null;
  dtcancel: Date | null;
  /** Itens atuais (produto e quantidade), na unidade do PCPEDI. */
  itens: { produtoCodigoErp: string; quantidade: number }[];
}

export type ResultadoMarcacao =
  | { resultado: 'marcado' }
  /** Já estava LOCALIZACAOPEDIDO = 'WMS' (marcação anterior). Nada foi gravado agora. */
  | { resultado: 'ja_marcado' }
  /** A conferência recusou: NADA foi gravado. */
  | { resultado: 'recusado'; motivo: string }
  /** Pedido em uso no Winthor (travado por outra sessão): NADA foi gravado; tentar depois. */
  | { resultado: 'ocupado'; motivo: string };

export interface FonteDados extends FonteErp {
  testarPermissaoMarcacao(): Promise<void>;
  /**
   * Marca o pedido como importado pelo WMS SOMENTE se `conferir` aprovar o estado atual do
   * pedido (devolve null). Tudo numa transação, com o cabeçalho travado: entre a conferência
   * e a gravação ninguém altera o pedido.
   */
  marcarPedidoConferido(numped: number, conferir: (estado: EstadoPedidoWinthor) => string | null): Promise<ResultadoMarcacao>;
}

let clienteThickIniciado = false;

export class FonteOracle implements FonteDados {
  private constructor(
    private readonly pool: oracledb.Pool,
    private readonly schema: string,
    private readonly filial: string,
    private readonly callTimeoutMs: number,
    private readonly log: Logger,
    private versao = '',
  ) {}

  static async abrir(cfg: ConfigConector['oracle'], senha: string, log: Logger): Promise<FonteOracle> {
    if (cfg.modoThick && !clienteThickIniciado) {
      oracledb.initOracleClient({ libDir: cfg.libDir ?? undefined });
      clienteThickIniciado = true;
    }
    const pool = await oracledb.createPool({
      user: cfg.usuario,
      password: senha,
      connectString: cfg.connectString,
      poolMin: 0,
      poolMax: cfg.poolMax,
      poolIncrement: 1,
      poolTimeout: 120,
      queueTimeout: 60_000,
      stmtCacheSize: 40,
      connectTimeout: 20,
    });
    const fonte = new FonteOracle(pool, cfg.schema, cfg.filial, cfg.callTimeoutMs, log);
    const conn = await pool.getConnection();
    try {
      fonte.versao = conn.oracleServerVersionString;
    } finally {
      await conn.close();
    }
    log.info('oracle.conectado', { versao: fonte.versao, modo: oracledb.thin ? 'thin' : 'thick', schema: cfg.schema });
    return fonte;
  }

  versaoServidor(): string {
    return this.versao;
  }

  descricaoDriver(): string {
    return oracledb.thin ? 'Thin' : `Thick · Instant Client ${oracledb.oracleClientVersionString}`;
  }

  /** Nome qualificado de uma view do conector (o schema vem da configuração, já validado). */
  view(nome: string): string {
    if (!/^WMS_CLT_[A-Z_]+$/i.test(nome)) throw new Error(`View inválida: ${nome}`);
    return `${this.schema}.${nome.toUpperCase()}`;
  }

  private async comConexao<T>(fn: (c: oracledb.Connection) => Promise<T>): Promise<T> {
    const conn = await this.pool.getConnection();
    conn.callTimeout = this.callTimeoutMs;
    try {
      return await fn(conn);
    } finally {
      await conn.close();
    }
  }

  async consultar<T extends Linha = Linha>(sql: string, binds: Record<string, unknown> = {}, maxLinhas = 0): Promise<T[]> {
    const inicio = Date.now();
    const r = await this.comConexao((c) =>
      c.execute<T>(sql, binds as oracledb.BindParameters, { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: maxLinhas, fetchArraySize: 1000 }),
    );
    const ms = Date.now() - inicio;
    if (ms > 30_000) this.log.warn('oracle.consulta_lenta', { ms, sql: sql.slice(0, 200) });
    return (r.rows ?? []) as T[];
  }

  /**
   * Transação só de leitura: todas as consultas veem o banco no instante da primeira, sem
   * travar ninguém no Winthor.
   */
  async naMesmaFoto<T>(fn: (leitor: LeitorErp) => Promise<T>): Promise<T> {
    for (let tentativa = 1; ; tentativa++) {
      try {
        return await this.umaFoto(fn);
      } catch (e) {
        // O Oracle recusa a foto por alguns segundos quando uma tabela acabou de ser mexida
        // (ORA-01466, manutenção do Winthor) ou quando a leitura demorou demais (ORA-01555).
        const msg = (e as Error).message ?? '';
        if (tentativa >= 4 || !/ORA-(01466|01555)/.test(msg)) throw e;
        this.log.warn('oracle.foto_refeita', { tentativa, mensagem: msg.split('\n')[0] });
        await esperar(tentativa * 2_000);
      }
    }
  }

  private async umaFoto<T>(fn: (leitor: LeitorErp) => Promise<T>): Promise<T> {
    return this.comConexao(async (c) => {
      await c.execute('SET TRANSACTION READ ONLY');
      try {
        return await fn({
          consultar: async <L extends Linha = Linha>(sql: string, binds: Record<string, unknown> = {}, maxLinhas = 0) => {
            const r = await c.execute<L>(sql, binds as oracledb.BindParameters, { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: maxLinhas, fetchArraySize: 1000 });
            return (r.rows ?? []) as L[];
          },
        });
      } finally {
        await c.rollback().catch(() => undefined);
      }
    });
  }

  /** Lê o resultado em blocos (padrão 5.000 linhas) sem carregar tudo na memória. */
  async emBlocos<T extends Linha = Linha>(
    sql: string,
    binds: Record<string, unknown>,
    tamanho: number,
    aoBloco: (linhas: T[]) => Promise<void>,
  ): Promise<number> {
    return this.comConexao(async (c) => {
      const r = await c.execute<T>(sql, binds as oracledb.BindParameters, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        resultSet: true,
        fetchArraySize: Math.min(tamanho, 1000),
      });
      const rs = r.resultSet!;
      let total = 0;
      try {
        for (;;) {
          const linhas = await rs.getRows(tamanho);
          if (linhas.length === 0) break;
          total += linhas.length;
          await aoBloco(linhas);
          if (linhas.length < tamanho) break;
        }
      } finally {
        await rs.close();
      }
      return total;
    });
  }

  /**
   * Confere, sem alterar nem travar nada (WHERE 1 = 0 e rollback), as permissões da marcação:
   * travar o cabeçalho (SELECT ... FOR UPDATE), ler os itens e gravar LOCALIZACAOPEDIDO/DTWMS.
   */
  async testarPermissaoMarcacao(): Promise<void> {
    await this.comConexao(async (c) => {
      try {
        await c.execute(`SELECT NUMPED FROM ${this.schema}.PCPEDC WHERE 1 = 0 FOR UPDATE WAIT 5`);
        await c.execute(`SELECT 1 FROM ${this.schema}.WMS_CLT_PEDIDOS_ITEM WHERE ORIGEM = 'PED' AND NUMERO = -1`);
        await c.execute(`UPDATE ${this.schema}.PCPEDC SET LOCALIZACAOPEDIDO = LOCALIZACAOPEDIDO, DTWMS = DTWMS WHERE 1 = 0`);
      } finally {
        await c.rollback();
      }
    });
  }

  async marcarPedidoConferido(numped: number, conferir: (estado: EstadoPedidoWinthor) => string | null): Promise<ResultadoMarcacao> {
    return this.comConexao(async (c) => {
      try {
        // 1. Trava o cabeçalho. Se alguém estiver mexendo no pedido, espera no máximo 5 s e desiste.
        let cab: { POSICAO: string | null; LOCALIZACAOPEDIDO: string | null; DTCANCEL: Date | null } | undefined;
        try {
          const r = await c.execute<{ POSICAO: string | null; LOCALIZACAOPEDIDO: string | null; DTCANCEL: Date | null }>(
            `SELECT POSICAO, LOCALIZACAOPEDIDO, DTCANCEL FROM ${this.schema}.PCPEDC
              WHERE NUMPED = :numped AND TO_CHAR(CODFILIAL) = :filial
              FOR UPDATE WAIT 5`,
            { numped, filial: this.filial },
            { outFormat: oracledb.OUT_FORMAT_OBJECT },
          );
          cab = r.rows?.[0];
        } catch (e) {
          const msg = (e as Error).message ?? '';
          if (/ORA-30006|ORA-00054/.test(msg)) return { resultado: 'ocupado', motivo: 'Pedido em uso no Winthor neste instante.' };
          throw e;
        }
        if (!cab) return { resultado: 'recusado', motivo: `Pedido ${numped} não existe no Winthor (filial ${this.filial}).` };
        const localizacao = cab.LOCALIZACAOPEDIDO === null ? null : String(cab.LOCALIZACAOPEDIDO).trim() || null;
        if (localizacao === 'WMS') return { resultado: 'ja_marcado' };

        // 2. Itens atuais, lidos com o cabeçalho travado.
        const lerItens = async () => {
          const it = await c.execute<{ PRODUTO_CODIGO_ERP: string; QUANTIDADE: number }>(
            `SELECT PRODUTO_CODIGO_ERP, QUANTIDADE FROM ${this.schema}.WMS_CLT_PEDIDOS_ITEM WHERE ORIGEM = 'PED' AND NUMERO = :numped`,
            { numped },
            { outFormat: oracledb.OUT_FORMAT_OBJECT },
          );
          return (it.rows ?? []).map((l) => ({ produtoCodigoErp: String(l.PRODUTO_CODIGO_ERP), quantidade: Number(l.QUANTIDADE) }));
        };
        const assinatura = (itens: { produtoCodigoErp: string; quantidade: number }[]) =>
          itens.map((i) => `${i.produtoCodigoErp}|${i.quantidade}`).sort().join(',');
        const estado: EstadoPedidoWinthor = {
          numped,
          posicao: cab.POSICAO === null ? null : String(cab.POSICAO).trim(),
          localizacaoPedido: localizacao,
          dtcancel: cab.DTCANCEL ?? null,
          itens: await lerItens(),
        };

        // 3. Conferência (quem decide é quem chamou: compara com o que o WMS tem).
        const motivo = conferir(estado);
        if (motivo) return { resultado: 'recusado', motivo };

        // 4. Grava com as mesmas condições de segurança; exatamente 1 linha ou nada.
        const u = await c.execute(
          `UPDATE ${this.schema}.PCPEDC
              SET LOCALIZACAOPEDIDO = 'WMS', DTWMS = SYSDATE
            WHERE NUMPED = :numped
              AND LOCALIZACAOPEDIDO IS NULL
              AND POSICAO IN ('L', 'M')
              AND DTCANCEL IS NULL
              AND TO_CHAR(CODFILIAL) = :filial`,
          { numped, filial: this.filial },
        );
        if ((u.rowsAffected ?? 0) !== 1) {
          return { resultado: 'recusado', motivo: `A gravação afetaria ${u.rowsAffected ?? 0} linha(s) em vez de 1; nada foi gravado.` };
        }
        // 5. Última conferência antes de confirmar: os itens não mudaram desde a leitura.
        if (assinatura(await lerItens()) !== assinatura(estado.itens)) {
          return { resultado: 'recusado', motivo: 'Itens do pedido mudaram no Winthor durante a marcação; nada foi gravado.' };
        }
        await c.commit();
        return { resultado: 'marcado' };
      } finally {
        // Sem commit acima = nada gravado (e a trava é liberada).
        await c.rollback().catch(() => undefined);
      }
    });
  }

  async fechar(): Promise<void> {
    await this.pool.close(10);
  }
}
