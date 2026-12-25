/**
 * Fila local (outbox) gravada em SQLite.
 *
 * Tudo que sai do Winthor passa por aqui antes de ir ao LogiTrack. Uma mensagem só é
 * riscada (ENVIADO) quando o LogiTrack confirma. Se a energia cair, a internet cair ou o
 * processo for encerrado no meio de um envio, a mensagem volta para PENDENTE na próxima
 * inicialização e é enviada de novo — o que é seguro, porque o LogiTrack não duplica
 * (idempotência por codigo_erp).
 *
 * Regras principais:
 * - Ordem por chave: uma mensagem nunca sai enquanto houver outra MAIS ANTIGA da mesma
 *   entidade+chave ainda não finalizada (ex.: o reenvio espera o cancelamento).
 * - Coalescência: se o mesmo registro muda várias vezes antes de sair, só a última versão
 *   é enviada.
 * - Dependências: um pedido espera o cliente e os produtos serem aceitos; esses cadastros
 *   são puxados para a frente da fila.
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { calcularEspera } from '../backoff.js';
import { dependenciasDoPayload, ENTIDADES, PRIORIDADE, type Entidade, type Operacao } from '../contrato.js';
import { SEM_CIFRA, PREFIXO_CIFRA, type Cifra } from '../cifra.js';
import { descreverErro, FALHAS_DE_DISPONIBILIDADE } from '../erros.js';
import { hashConteudo } from '../util.js';

export type Estado =
  | 'PENDENTE'
  | 'AGUARDANDO_DEP'
  | 'ENVIANDO'
  | 'RETENTATIVA'
  | 'ENVIADO'
  | 'QUARENTENA'
  | 'DESCARTADO';

export const ESTADOS_FINAIS: readonly Estado[] = ['ENVIADO', 'DESCARTADO'];

export interface Dependencia {
  entidade: Entidade;
  chave: string;
}

export interface Mensagem {
  id: number;
  entidade: Entidade;
  chave: string;
  codigo_erp: string;
  operacao: Operacao;
  payload: string | null;
  hash: string;
  linhas: number;
  prioridade: number;
  estado: Estado;
  tentativas: number;
  geracao: number;
  proxima_tentativa_em: number;
  primeira_falha_em: number | null;
  aguardando_desde: number | null;
  erro_codigo: string | null;
  erro_mensagem: string | null;
  http_status: number | null;
  aviso: string | null;
  request_id: string | null;
  request_id_gateway: string | null;
  id_logitrack: string | null;
  status_resposta: string | null;
  pos_pendente: number;
  pos_tentativas?: number;
  pos_erro?: string | null;
  origem: string | null;
  criado_em: number;
  atualizado_em: number;
  enviado_em: number | null;
  /** Lido de volta no LogiTrack e igual ao enviado. */
  conferido_em: number | null;
  /** Itens que o LogiTrack disse ter gravado na resposta do envio. */
  itens_gravados: number | null;
  marcado_em: number | null;
  /** Falhas ocorridas com o LogiTrack comprovadamente no ar (ver marcarRetentativa). */
  falhas_no_ar: number;
  ultima_falha_em: number | null;
}

export interface EntradaUpsert {
  entidade: Entidade;
  codigoErp: string;
  /** Padrão: codigoErp. Alterações de documento usam `${codigoErp}#${idAlteracao}`. */
  chave?: string;
  payload: unknown;
  prioridade?: number;
  /**
   * Dependências EXTRAS. As referências do payload (parceiro, rota, grupo, tipos, produtos
   * dos itens) já são lidas automaticamente — ver REFERENCIAS em contrato.ts.
   */
  dependencias?: Dependencia[];
  /** Linhas de itens (documentos), para o limite de linhas por requisição. */
  linhas?: number;
  origem?: string;
}

export interface EntradaCancelamento {
  entidade: Entidade;
  codigoErp: string;
  chave?: string;
  motivo?: string;
  prioridade?: number;
  origem?: string;
  /** O que a rota de cancelamento precisa além do código (ex.: o pedido da nota). */
  dados?: Record<string, unknown>;
}

export type ResultadoEnfileirar = 'novo' | 'atualizado' | 'sem_mudanca' | 'descartado';

export interface OpcoesFila {
  relogio?: () => number;
  aleatorio?: () => number;
  dependenciaTimeoutMs?: number;
  retentativaMaxMs?: number;
  /** Cifra do conteúdo em disco. Padrão: sem cifra (testes). */
  cifra?: Cifra;
}

/** Fila criada por um conector mais novo: não abrir (nem "recuperar") com este. */
export class ErroVersaoFila extends Error {}

const SCHEMA_VERSAO = 5;
/** Falhas com o LogiTrack no ar antes de desistir de um item que já passou do prazo. */
const FALHAS_NO_AR_PARA_PARAR = 10;

/** v4: colunas novas em tabelas que já existem nas filas da 0.4. */
const COLUNAS_V4: [string, string][] = [
  ['conferido_em', 'INTEGER'],
  ['itens_gravados', 'INTEGER'],
  ['falhas_no_ar', 'INTEGER NOT NULL DEFAULT 0'],
  ['ultima_falha_em', 'INTEGER'],
  // v5
  ['marcado_em', 'INTEGER'],
];
/** v5: quem deu a pendência por resolvida, e por quê. */
const COLUNAS_PENDENCIA: [string, string][] = [['resolvido_por', 'TEXT'], ['resolvido_motivo', 'TEXT']];

const DDL = `
CREATE TABLE IF NOT EXISTS meta (chave TEXT PRIMARY KEY, valor TEXT);

CREATE TABLE IF NOT EXISTS mensagem (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  entidade             TEXT    NOT NULL,
  chave                TEXT    NOT NULL,
  codigo_erp           TEXT    NOT NULL,
  operacao             TEXT    NOT NULL CHECK (operacao IN ('upsert','cancelar')),
  payload              TEXT,
  hash                 TEXT    NOT NULL,
  linhas               INTEGER NOT NULL DEFAULT 0,
  prioridade           INTEGER NOT NULL,
  estado               TEXT    NOT NULL,
  tentativas           INTEGER NOT NULL DEFAULT 0,
  geracao              INTEGER NOT NULL DEFAULT 1,
  proxima_tentativa_em INTEGER NOT NULL DEFAULT 0,
  primeira_falha_em    INTEGER,
  aguardando_desde     INTEGER,
  erro_codigo          TEXT,
  erro_mensagem        TEXT,
  http_status          INTEGER,
  aviso                TEXT,
  request_id           TEXT,
  request_id_gateway   TEXT,
  id_logitrack         TEXT,
  status_resposta      TEXT,
  pos_pendente         INTEGER NOT NULL DEFAULT 0,
  pos_tentativas       INTEGER NOT NULL DEFAULT 0,
  pos_proxima_em       INTEGER NOT NULL DEFAULT 0,
  pos_erro             TEXT,
  origem               TEXT,
  criado_em            INTEGER NOT NULL,
  atualizado_em        INTEGER NOT NULL,
  enviado_em           INTEGER
);
CREATE INDEX IF NOT EXISTS ix_mensagem_fila  ON mensagem (estado, prioridade, id);
CREATE INDEX IF NOT EXISTS ix_mensagem_chave ON mensagem (entidade, chave, id);
CREATE INDEX IF NOT EXISTS ix_mensagem_pos   ON mensagem (pos_pendente, pos_proxima_em);
-- Só o que está pronto para sair: a reserva de lote não percorre o histórico já enviado.
CREATE INDEX IF NOT EXISTS ix_mensagem_pronta ON mensagem (entidade, operacao, prioridade, id)
  WHERE estado IN ('PENDENTE','RETENTATIVA');

CREATE TABLE IF NOT EXISTS mensagem_dependencia (
  mensagem_id INTEGER NOT NULL REFERENCES mensagem (id) ON DELETE CASCADE,
  entidade    TEXT    NOT NULL,
  chave       TEXT    NOT NULL,
  PRIMARY KEY (mensagem_id, entidade, chave)
);
CREATE INDEX IF NOT EXISTS ix_dependencia_alvo ON mensagem_dependencia (entidade, chave);

-- O que o LogiTrack confirmou ter recebido (última versão por registro).
CREATE TABLE IF NOT EXISTS registro (
  entidade        TEXT    NOT NULL,
  chave           TEXT    NOT NULL,
  codigo_erp      TEXT    NOT NULL,
  hash            TEXT    NOT NULL,
  id_logitrack    TEXT,
  status_resposta TEXT,
  request_id      TEXT,
  enviado_em      INTEGER NOT NULL,
  cancelado_em    INTEGER,
  PRIMARY KEY (entidade, chave)
);

-- Avisos de saneamento de cadastro (o registro foi enviado com uma solução segura).
CREATE TABLE IF NOT EXISTS aviso_cadastro (
  entidade      TEXT    NOT NULL,
  chave         TEXT    NOT NULL,
  codigo        TEXT    NOT NULL,
  mensagem      TEXT    NOT NULL,
  ciclo         INTEGER NOT NULL,
  primeiro_em   INTEGER NOT NULL,
  atualizado_em INTEGER NOT NULL,
  PRIMARY KEY (entidade, chave, codigo)
);
CREATE INDEX IF NOT EXISTS ix_aviso_cadastro_ciclo ON aviso_cadastro (entidade, ciclo);

-- v3 (E4): documentos aceitos pelo LogiTrack que o conector continua acompanhando no Winthor
-- (cancelamento, alteração, faturamento). Guarda o último conteúdo aceito, independente da
-- limpeza do histórico de mensagens.
CREATE TABLE IF NOT EXISTS acompanhamento (
  entidade        TEXT    NOT NULL,
  chave           TEXT    NOT NULL,
  origem          TEXT    NOT NULL,
  numero          INTEGER NOT NULL,
  payload         TEXT    NOT NULL,
  hash            TEXT    NOT NULL,
  assinatura      TEXT,
  ausente_ciclos  INTEGER NOT NULL DEFAULT 0,
  desde           INTEGER NOT NULL,
  verificado_em   INTEGER,
  encerrado_em    INTEGER,
  motivo_fim      TEXT,
  PRIMARY KEY (entidade, chave)
);
CREATE INDEX IF NOT EXISTS ix_acompanhamento_ativo ON acompanhamento (origem, encerrado_em);

-- v3 (E4): situações que pedem uma pessoa (pedido alterado depois do envio, pedido não
-- marcado no Winthor por divergência, NF com operações misturadas...).
CREATE TABLE IF NOT EXISTS pendencia (
  entidade      TEXT    NOT NULL,
  chave         TEXT    NOT NULL,
  codigo        TEXT    NOT NULL,
  mensagem      TEXT    NOT NULL,
  criado_em     INTEGER NOT NULL,
  atualizado_em INTEGER NOT NULL,
  resolvido_em  INTEGER,
  PRIMARY KEY (entidade, chave, codigo)
);
CREATE INDEX IF NOT EXISTS ix_pendencia_aberta ON pendencia (resolvido_em, entidade);

-- v4: nota vista no Winthor e ainda não enviada: só sai depois de vir igual em duas leituras.
CREATE TABLE IF NOT EXISTS observacao (
  entidade TEXT    NOT NULL,
  chave    TEXT    NOT NULL,
  hash     TEXT    NOT NULL,
  visto_em INTEGER NOT NULL,
  PRIMARY KEY (entidade, chave)
);

-- v5: o que a tela Documentos mostra e procura (o conteúdo inteiro fica cifrado). Sem nome nem CPF/CNPJ.
CREATE TABLE IF NOT EXISTS documento (
  entidade TEXT NOT NULL,
  chave    TEXT NOT NULL,
  numero   TEXT,
  parceiro TEXT,
  itens    INTEGER,
  PRIMARY KEY (entidade, chave)
);
CREATE INDEX IF NOT EXISTS ix_documento_numero ON documento (numero);
CREATE INDEX IF NOT EXISTS ix_documento_vinculo ON documento (entidade, parceiro);

-- v5: comparação diária entre o ERP e o WMS.
CREATE TABLE IF NOT EXISTS conciliacao (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tipo       TEXT    NOT NULL,
  inicio     INTEGER NOT NULL,
  fim        INTEGER NOT NULL,
  desde      INTEGER,
  conferidos INTEGER NOT NULL,
  a_caminho  INTEGER NOT NULL DEFAULT 0,
  diferencas INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_conciliacao_tipo ON conciliacao (tipo, id);
CREATE TABLE IF NOT EXISTS conciliacao_item (
  conciliacao_id INTEGER NOT NULL REFERENCES conciliacao (id) ON DELETE CASCADE,
  codigo     TEXT NOT NULL,
  entidade   TEXT NOT NULL,
  chave      TEXT NOT NULL,
  numero     TEXT,
  detalhe    TEXT NOT NULL,
  no_erp     REAL,
  no_wms     REAL,
  visto_desde INTEGER NOT NULL,
  PRIMARY KEY (conciliacao_id, codigo, entidade, chave)
);

-- Auditoria de toda ação manual (reprocessar, descartar).
CREATE TABLE IF NOT EXISTS operacao_manual (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        INTEGER NOT NULL,
  usuario   TEXT    NOT NULL,
  comando   TEXT    NOT NULL,
  filtro    TEXT,
  afetados  INTEGER NOT NULL
);
`;

/** Mensagem cujas dependências ainda não foram aceitas pelo LogiTrack. */
const DEP_PENDENTE = `EXISTS (
  SELECT 1 FROM mensagem_dependencia d
   WHERE d.mensagem_id = m.id
     AND NOT EXISTS (SELECT 1 FROM registro r WHERE r.entidade = d.entidade AND r.chave = d.chave))`;

/**
 * Existe mensagem mais antiga da mesma chave ainda não finalizada.
 * Exceção: um cancelamento não espera uma versão anterior que está em quarentena
 * (ela nunca vai sair sozinha, e o cancelamento a torna obsoleta).
 */
const ANTERIOR_ABERTA = `EXISTS (
  SELECT 1 FROM mensagem o
   WHERE o.entidade = m.entidade AND o.chave = m.chave AND o.id < m.id
     AND o.estado NOT IN ('ENVIADO','DESCARTADO')
     AND NOT (m.operacao = 'cancelar' AND o.estado = 'QUARENTENA'))`;

export interface DiferencaConciliacao {
  codigo: string;
  entidade: Entidade;
  chave: string;
  numero?: string | null;
  detalhe: string;
  noErp?: number | null;
  noWms?: number | null;
}

/** Origem do cancelamento que troca a versão do documento: o conector cancela e envia a nova. */
export const ORIGEM_SUBSTITUICAO = 'substituicao';
/** Idem, quando o que mudou foi o cabeçalho (cliente, tipo ou rota). */
export const ORIGEM_SUBSTITUICAO_CABECALHO = 'substituicao-cabecalho';

/** A pessoa pediu para não esperar o prazo depois da recusa. */
export const NOVA_TENTATIVA_PEDIDA = 'NOVA_TENTATIVA_PEDIDA';

export class Fila {
  readonly db: DatabaseSync;
  /**
   * Instruções SQL compiladas uma vez e reaproveitadas (o node:sqlite não guarda cache).
   * Na carga inicial são dezenas de milhares de execuções das mesmas instruções.
   */
  private readonly instrucoes = new Map<string, StatementSync>();

  private readonly relogio: () => number;
  private readonly aleatorio: () => number;
  private readonly dependenciaTimeoutMs: number;
  private readonly retentativaMaxMs: number;
  private readonly cifra: Cifra;
  /** Última vez que o LogiTrack aceitou alguma coisa: prova de que estava no ar. */
  private ultimoSucessoEm = 0;

  constructor(arquivo: string, op: OpcoesFila = {}) {
    if (arquivo !== ':memory:') mkdirSync(dirname(arquivo), { recursive: true });
    this.db = new DatabaseSync(arquivo);
    this.relogio = op.relogio ?? Date.now;
    this.aleatorio = op.aleatorio ?? Math.random;
    this.dependenciaTimeoutMs = op.dependenciaTimeoutMs ?? 2 * 3_600_000;
    this.retentativaMaxMs = op.retentativaMaxMs ?? 24 * 3_600_000;
    this.cifra = op.cifra ?? SEM_CIFRA;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA secure_delete = ON;
    `);
    try {
      this.prepararSchema();
      if (op.cifra) this.cifrarConteudoAntigo();
      this.ultimoSucessoEm = Number((this.sql(`SELECT MAX(enviado_em) AS t FROM registro`).get() as { t: number | null }).t ?? 0);
    } catch (e) {
      this.instrucoes.clear();
      this.db.close();
      throw e;
    }
  }

  private prepararSchema(): void {
    const temMeta = this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'`).get();
    const versao = temMeta ? (this.db.prepare(`SELECT valor FROM meta WHERE chave = 'schema_versao'`).get() as { valor: string } | undefined) : undefined;
    if (versao && Number(versao.valor) > SCHEMA_VERSAO) {
      throw new ErroVersaoFila(`A fila foi criada por uma versão mais nova do conector (schema ${versao.valor}).`);
    }
    this.transacao(() => {
      this.db.exec(DDL);
      for (const [tabela, colunas] of [['mensagem', COLUNAS_V4], ['pendencia', COLUNAS_PENDENCIA]] as const) {
        const existentes = new Set((this.db.prepare(`PRAGMA table_info(${tabela})`).all() as { name: string }[]).map((c) => c.name));
        for (const [nome, tipo] of colunas) if (!existentes.has(nome)) this.db.exec(`ALTER TABLE ${tabela} ADD COLUMN ${nome} ${tipo}`);
      }
      this.db.prepare(`INSERT INTO meta (chave, valor) VALUES ('schema_versao', ?) ON CONFLICT (chave) DO UPDATE SET valor = excluded.valor`).run(String(SCHEMA_VERSAO));
    });
  }

  /** Fila vinda da 0.4 (conteúdo em texto): cifra tudo uma vez e regrava o arquivo sem sobras. */
  private cifrarConteudoAntigo(): void {
    let total = 0;
    for (const tabela of ['mensagem', 'acompanhamento']) {
      const ler = this.db.prepare(`SELECT rowid AS r, payload FROM ${tabela} WHERE payload IS NOT NULL AND substr(payload, 1, ${PREFIXO_CIFRA.length}) <> '${PREFIXO_CIFRA}' LIMIT 1000`);
      const gravar = this.db.prepare(`UPDATE ${tabela} SET payload = ? WHERE rowid = ?`);
      for (;;) {
        const linhas = ler.all() as { r: number; payload: string }[];
        if (!linhas.length) break;
        this.transacao(() => { for (const l of linhas) gravar.run(this.cifra.cifrar(l.payload), l.r); });
        total += linhas.length;
      }
    }
    if (total) this.db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
  }

  /** Mensagem como o resto do programa espera: com o conteúdo aberto. */
  private aberta(l: unknown): Mensagem {
    const m = l as Mensagem;
    if (typeof m.payload === 'string') {
      try {
        m.payload = this.cifra.abrir(m.payload);
      } catch (e) {
        // Não derruba a fila por causa de uma linha: quem usar vê que não é JSON e separa o item.
        m.payload = `[conteúdo ilegível: ${(e as Error).message}]`;
      }
    }
    return m;
  }

  private abertaOuNada(l: unknown): Mensagem | undefined {
    return l === undefined ? undefined : this.aberta(l);
  }

  private json(payload: string): Record<string, unknown> {
    return JSON.parse(this.cifra.abrir(payload)) as Record<string, unknown>;
  }

  /** Valores soltos (ex.: rotinas pausadas, data da última cópia). */
  lerMeta(chave: string): string | null {
    return (this.sql(`SELECT valor FROM meta WHERE chave = ?`).get(chave) as { valor: string } | undefined)?.valor ?? null;
  }

  gravarMeta(chave: string, valor: string): void {
    this.sql(`INSERT INTO meta (chave, valor) VALUES (?, ?) ON CONFLICT (chave) DO UPDATE SET valor = excluded.valor`).run(chave, valor);
  }

  /** Cópia completa e consistente do arquivo (a fila continua em uso). */
  copiarPara(destino: string): void {
    this.db.exec(`VACUUM INTO '${destino.replace(/'/g, "''")}'`);
  }

  fechar(): void {
    this.instrucoes.clear();
    this.db.close();
  }

  private profundidadeTransacao = 0;

  /** Entrou ou voltou algo na fila desde a última avaliação completa de dependências. */
  private filaMudou = true;
  private ultimaAvaliacaoCompleta = Number.NEGATIVE_INFINITY;

  private sql(texto: string): StatementSync {
    let st = this.instrucoes.get(texto);
    if (!st) {
      if (this.instrucoes.size >= 300) this.instrucoes.clear(); // consultas montadas sob demanda (telas de consulta)
      st = this.db.prepare(texto);
      this.instrucoes.set(texto, st);
    }
    return st;
  }

  /**
   * Transação reentrante: chamadas aninhadas participam da transação de fora.
   * Permite gravar um bloco inteiro de leituras do Winthor com um único commit em disco.
   */
  private transacao<T>(fn: () => T): T {
    if (this.profundidadeTransacao > 0) {
      this.profundidadeTransacao++;
      try {
        return fn();
      } finally {
        this.profundidadeTransacao--;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.profundidadeTransacao = 1;
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.profundidadeTransacao = 0;
    }
  }

  /** Executa várias operações numa transação só (tudo ou nada). */
  emTransacao<T>(fn: () => T): T {
    return this.transacao(fn);
  }

  /** Na inicialização: o que estava "em voo" quando o processo parou volta para a fila. */
  recuperarAposQueda(): number {
    this.filaMudou = true;
    const r = this.sql(`UPDATE mensagem SET estado = 'PENDENTE', atualizado_em = ? WHERE estado = 'ENVIANDO'`)
      .run(this.relogio());
    return Number(r.changes);
  }

  /** O conector já conhece o registro: aceito pelo LogiTrack ou na fila para envio. */
  conhecido(entidade: Entidade, chave: string): boolean {
    if (this.registroDe(entidade, chave)) return true;
    return this.ultimaAberta(entidade, chave) !== undefined;
  }

  /** Última mensagem (qualquer estado) de um registro. */
  ultimaMensagem(entidade: Entidade, chave: string): Mensagem | undefined {
    return this.abertaOuNada(this.sql(`SELECT * FROM mensagem WHERE entidade = ? AND chave = ? ORDER BY id DESC LIMIT 1`).get(entidade, chave));
  }

  /** Documentos com envio (upsert) ainda não finalizado: precisam ser vigiados no Winthor também. */
  documentosEmAberto(entidade: Entidade): { chave: string; codigo_erp: string }[] {
    return this.sql(
        `SELECT DISTINCT chave, codigo_erp FROM mensagem
          WHERE entidade = ? AND operacao = 'upsert' AND estado NOT IN ('ENVIADO','DESCARTADO')`,
      )
      .all(entidade) as never;
  }

  agora(): number {
    return this.relogio();
  }

  registroDe(entidade: Entidade, chave: string): { hash: string; id_logitrack: string | null; cancelado_em: number | null } | undefined {
    return this.sql(`SELECT hash, id_logitrack, cancelado_em FROM registro WHERE entidade = ? AND chave = ?`)
      .get(entidade, chave) as { hash: string; id_logitrack: string | null; cancelado_em: number | null } | undefined;
  }

  obter(id: number): Mensagem | undefined {
    return this.abertaOuNada(this.sql(`SELECT * FROM mensagem WHERE id = ?`).get(id));
  }

  /** Última mensagem não finalizada da chave (qualquer operação). */
  private ultimaAberta(entidade: Entidade, chave: string): Mensagem | undefined {
    return this.sql(
        `SELECT * FROM mensagem WHERE entidade = ? AND chave = ? AND estado NOT IN ('ENVIADO','DESCARTADO')
          ORDER BY id DESC LIMIT 1`,
      )
      .get(entidade, chave) as unknown as Mensagem | undefined;
  }

  /**
   * Dependências = as lidas do próprio payload (sempre) + as declaradas pelo leitor (extras).
   * Assim a ordem de integração não depende de ninguém lembrar de declarar.
   */
  private dependenciasCompletas(e: EntradaUpsert, chave: string): Dependencia[] {
    const todas = [...dependenciasDoPayload(e.entidade, e.payload), ...(e.dependencias ?? [])];
    const vistas = new Set<string>();
    return todas.filter((d) => {
      const k = `${d.entidade}\u0000${d.chave}`;
      if (vistas.has(k) || (d.entidade === e.entidade && d.chave === chave)) return false;
      vistas.add(k);
      return true;
    });
  }

  private gravarDependencias(id: number, deps: Dependencia[] | undefined): void {
    this.sql(`DELETE FROM mensagem_dependencia WHERE mensagem_id = ?`).run(id);
    const ins = this.sql(`INSERT OR IGNORE INTO mensagem_dependencia (mensagem_id, entidade, chave) VALUES (?, ?, ?)`);
    for (const d of deps ?? []) ins.run(id, d.entidade, d.chave);
  }

  /**
   * Coloca (ou atualiza) um registro para envio.
   * - Mesmo conteúdo já aceito pelo LogiTrack e nada pendente: 'sem_mudanca' (não reenvia).
   * - Já existe versão aguardando envio: substitui pela nova ('atualizado').
   */
  enfileirar(e: EntradaUpsert): ResultadoEnfileirar {
    const r = this.enfileirarUpsert(e);
    if (r !== 'sem_mudanca') this.filaMudou = true;
    return r;
  }

  private enfileirarUpsert(e: EntradaUpsert): ResultadoEnfileirar {
    const def = ENTIDADES[e.entidade];
    if (!def) throw new Error(`Entidade desconhecida: ${String(e.entidade)}`);
    const chave = e.chave ?? e.codigoErp;
    const payload = this.cifra.cifrar(JSON.stringify(e.payload));
    const hash = hashConteudo(e.payload);
    const prioridade = e.prioridade ?? def.prioridadePadrao;
    const agora = this.relogio();

    return this.transacao(() => {
      const ultima = this.ultimaAberta(e.entidade, chave);
      if (!ultima) {
        const reg = this.registroDe(e.entidade, chave);
        if (reg && reg.hash === hash && reg.cancelado_em === null) return 'sem_mudanca';
      }

      if (ultima && ultima.operacao === 'upsert' && ultima.estado === 'ENVIANDO' && ultima.hash === hash) {
        return 'sem_mudanca';
      }

      if (ultima && ultima.operacao === 'upsert' && ultima.estado !== 'ENVIANDO') {
        if (ultima.hash === hash) {
          // Mesmo conteúdo já na fila. Só aproveita para subir a prioridade, se for o caso.
          if (prioridade < ultima.prioridade) {
            this.sql(`UPDATE mensagem SET prioridade = ?, atualizado_em = ? WHERE id = ?`).run(prioridade, agora, ultima.id);
          }
          return 'sem_mudanca';
        }
        this.sql(
            `UPDATE mensagem SET payload = ?, hash = ?, linhas = ?, prioridade = MIN(prioridade, ?),
                    estado = 'PENDENTE', tentativas = 0, proxima_tentativa_em = 0, primeira_falha_em = NULL,
                    aguardando_desde = NULL, erro_codigo = NULL, erro_mensagem = NULL, http_status = NULL,
                    falhas_no_ar = 0, ultima_falha_em = NULL,
                    origem = COALESCE(?, origem), atualizado_em = ?
              WHERE id = ?`,
          )
          .run(payload, hash, e.linhas ?? 0, prioridade, e.origem ?? null, agora, ultima.id);
        this.gravarDependencias(ultima.id, this.dependenciasCompletas(e, chave));
        return 'atualizado';
      }

      const r = this.sql(
          `INSERT INTO mensagem (entidade, chave, codigo_erp, operacao, payload, hash, linhas, prioridade, estado,
                                 origem, criado_em, atualizado_em)
           VALUES (?, ?, ?, 'upsert', ?, ?, ?, ?, 'PENDENTE', ?, ?, ?)`,
        )
        .run(e.entidade, chave, e.codigoErp, payload, hash, e.linhas ?? 0, prioridade, e.origem ?? null, agora, agora);
      this.gravarDependencias(Number(r.lastInsertRowid), this.dependenciasCompletas(e, chave));
      return 'novo';
    });
  }

  /**
   * Pede o cancelamento de um documento no LogiTrack.
   * - Versões ainda não enviadas do mesmo documento são descartadas.
   * - Se o documento nunca chegou ao LogiTrack, não há o que cancelar: 'descartado'.
   */
  enfileirarCancelamento(e: EntradaCancelamento): ResultadoEnfileirar {
    const r = this.enfileirarCancelamentoInterno(e);
    if (r !== 'sem_mudanca') this.filaMudou = true;
    return r;
  }

  private enfileirarCancelamentoInterno(e: EntradaCancelamento): ResultadoEnfileirar {
    const def = ENTIDADES[e.entidade];
    if (!def?.aceitaCancelamento) throw new Error(`A entidade ${e.entidade} não aceita cancelamento.`);
    const chave = e.chave ?? e.codigoErp;
    const agora = this.relogio();

    return this.transacao(() => {
      const ultima = this.ultimaAberta(e.entidade, chave);
      if (ultima?.operacao === 'cancelar') return 'sem_mudanca';

      const descartadas = this.sql(
          `UPDATE mensagem SET estado = 'DESCARTADO', erro_codigo = 'SUBSTITUIDO_POR_CANCELAMENTO',
                  erro_mensagem = 'Documento cancelado no Winthor antes de ser enviado.', atualizado_em = ?
            WHERE entidade = ? AND chave = ? AND operacao = 'upsert'
              AND estado IN ('PENDENTE','AGUARDANDO_DEP','RETENTATIVA','QUARENTENA')`,
        )
        .run(agora, e.entidade, chave);

      const emVoo = this.sql(`SELECT 1 FROM mensagem WHERE entidade = ? AND chave = ? AND estado = 'ENVIANDO' LIMIT 1`)
        .get(e.entidade, chave);
      const reg = this.registroDe(e.entidade, chave);
      if (!emVoo && (!reg || reg.cancelado_em !== null)) {
        return Number(descartadas.changes) > 0 || !reg ? 'descartado' : 'sem_mudanca';
      }

      const payload = { motivo: e.motivo ?? 'Cancelado no Winthor', solicitado_por: 'conector-winthor', ...(e.dados ?? {}) };
      this.sql(
          `INSERT INTO mensagem (entidade, chave, codigo_erp, operacao, payload, hash, prioridade, estado,
                                 origem, criado_em, atualizado_em)
           VALUES (?, ?, ?, 'cancelar', ?, ?, ?, 'PENDENTE', ?, ?, ?)`,
        )
        .run(e.entidade, chave, e.codigoErp, this.cifra.cifrar(JSON.stringify(payload)), hashConteudo(payload),
          e.prioridade ?? PRIORIDADE.CANCELAMENTO, e.origem ?? null, agora, agora);
      return 'novo';
    });
  }

  /**
   * Atualiza o estado das dependências. Roda a cada ciclo do despachante.
   * - Bloqueia o que depende de cadastro ainda não aceito (AGUARDANDO_DEP).
   * - Libera o que já pode sair.
   * - Puxa para a frente da fila os cadastros de que alguém depende.
   * - Depois de `dependenciaTimeoutMs` esperando, manda para quarentena com o motivo;
   *   sai da quarentena sozinho quando a dependência for aceita.
   */
  avaliarDependencias(): { bloqueadas: number; liberadas: number; promovidas: number; expiradas: number } {
    const agora = this.relogio();
    // Bloquear e promover percorrem toda a fila pendente, e o resultado só muda quando
    // entra (ou volta) algo na fila. Liberar e expirar olham só quem está esperando.
    const completa = this.filaMudou || agora - this.ultimaAvaliacaoCompleta >= 60_000;
    return this.transacao(() => {
      if (completa) {
        this.filaMudou = false;
        this.ultimaAvaliacaoCompleta = agora;
      }
      const bloqueadas = !completa ? { changes: 0 } : this.sql(
          `UPDATE mensagem SET estado = 'AGUARDANDO_DEP', aguardando_desde = COALESCE(aguardando_desde, ?), atualizado_em = ?
            WHERE id IN (SELECT m.id FROM mensagem m WHERE m.estado IN ('PENDENTE','RETENTATIVA') AND ${DEP_PENDENTE})`,
        )
        .run(agora, agora);

      const liberadas = this.sql(
          `UPDATE mensagem SET estado = 'PENDENTE', aguardando_desde = NULL, erro_codigo = NULL, erro_mensagem = NULL,
                  proxima_tentativa_em = 0, atualizado_em = ?
            WHERE id IN (SELECT m.id FROM mensagem m
                          WHERE (m.estado = 'AGUARDANDO_DEP'
                                 OR (m.estado = 'QUARENTENA' AND m.erro_codigo = 'DEPENDENCIA_AUSENTE'))
                            AND NOT ${DEP_PENDENTE})`,
        )
        .run(agora);

      const promovidas = !completa ? { changes: 0 } : this.sql(
          `UPDATE mensagem SET prioridade = (
              SELECT MIN(MIN(w.prioridade), ${PRIORIDADE.DEPENDENCIA})
                FROM mensagem_dependencia d JOIN mensagem w ON w.id = d.mensagem_id
               WHERE d.entidade = mensagem.entidade AND d.chave = mensagem.chave
                 AND w.estado IN ('AGUARDANDO_DEP','PENDENTE','RETENTATIVA')),
             atualizado_em = ?
            WHERE estado IN ('PENDENTE','RETENTATIVA')
              AND prioridade > (
              SELECT MIN(MIN(w.prioridade), ${PRIORIDADE.DEPENDENCIA})
                FROM mensagem_dependencia d JOIN mensagem w ON w.id = d.mensagem_id
               WHERE d.entidade = mensagem.entidade AND d.chave = mensagem.chave
                 AND w.estado IN ('AGUARDANDO_DEP','PENDENTE','RETENTATIVA'))`,
        )
        .run(agora);

      // Para cada mensagem vencida, descreve o que falta (e em que estado está).
      const vencidas = this.sql(`SELECT m.id FROM mensagem m WHERE m.estado = 'AGUARDANDO_DEP' AND m.aguardando_desde <= ?`)
        .all(agora - this.dependenciaTimeoutMs) as { id: number }[];
      const faltantes = this.sql(
        `SELECT d.entidade, d.chave,
                (SELECT o.estado || COALESCE(' ' || o.erro_codigo, '') FROM mensagem o
                  WHERE o.entidade = d.entidade AND o.chave = d.chave ORDER BY o.id DESC LIMIT 1) AS situacao
           FROM mensagem_dependencia d
          WHERE d.mensagem_id = ?
            AND NOT EXISTS (SELECT 1 FROM registro r WHERE r.entidade = d.entidade AND r.chave = d.chave)`,
      );
      const marcar = this.sql(
        `UPDATE mensagem SET estado = 'QUARENTENA', erro_codigo = 'DEPENDENCIA_AUSENTE', erro_mensagem = ?, atualizado_em = ? WHERE id = ?`,
      );
      for (const v of vencidas) {
        const lista = (faltantes.all(v.id) as { entidade: string; chave: string; situacao: string | null }[])
          .map((f) => `${f.entidade} ${f.chave} (${f.situacao ?? 'não está na fila'})`)
          .join('; ');
        marcar.run(`${descreverErro('DEPENDENCIA_AUSENTE').mensagem} Falta: ${lista}`.slice(0, 1900), agora, v.id);
      }

      return {
        bloqueadas: Number(bloqueadas.changes),
        liberadas: Number(liberadas.changes),
        promovidas: Number(promovidas.changes),
        expiradas: vencidas.length,
      };
    });
  }

  /** Grupo (entidade + operação) da próxima mensagem que pode sair agora. */
  proximoGrupo(): { entidade: Entidade; operacao: Operacao } | null {
    const r = this.sql(
        `SELECT m.entidade, m.operacao FROM mensagem m
          WHERE m.estado IN ('PENDENTE','RETENTATIVA') AND m.proxima_tentativa_em <= ?
            AND NOT ${ANTERIOR_ABERTA} AND NOT ${DEP_PENDENTE}
          ORDER BY m.prioridade, m.id LIMIT 1`,
      )
      .get(this.relogio()) as { entidade: Entidade; operacao: Operacao } | undefined;
    return r ?? null;
  }

  /**
   * Reserva até `limite` mensagens do grupo para um envio (estado ENVIANDO).
   * Para documentos, para de somar quando passar de `maxLinhas` linhas de itens
   * (a primeira mensagem sempre entra, mesmo que sozinha passe do limite).
   */
  reservarLote(entidade: Entidade, operacao: Operacao, limite: number, maxLinhas = Number.POSITIVE_INFINITY): Mensagem[] {
    const agora = this.relogio();
    return this.transacao(() => {
      const candidatas = this.sql(
          `SELECT m.* FROM mensagem m
            WHERE m.entidade = ? AND m.operacao = ? AND m.estado IN ('PENDENTE','RETENTATIVA')
              AND m.proxima_tentativa_em <= ?
              AND NOT ${ANTERIOR_ABERTA} AND NOT ${DEP_PENDENTE}
            ORDER BY m.prioridade, m.id LIMIT ?`,
        )
        .all(entidade, operacao, agora, Math.max(1, limite)) as unknown as Mensagem[];
      const lote: Mensagem[] = [];
      let linhas = 0;
      for (const c of candidatas) {
        if (lote.length > 0 && linhas + c.linhas > maxLinhas) break;
        lote.push(c);
        linhas += c.linhas;
      }
      if (lote.length) {
        const marcar = this.sql(`UPDATE mensagem SET estado = 'ENVIANDO', atualizado_em = ? WHERE id = ?`);
        for (const m of lote) marcar.run(agora, m.id);
      }
      return lote.map((m) => ({ ...this.aberta(m), estado: 'ENVIANDO' as Estado }));
    });
  }

  marcarEnviado(
    id: number,
    r: {
      idLogitrack?: string | null;
      statusResposta: string;
      aviso?: string | null;
      requestId: string;
      requestIdGateway?: string | null;
      posProcessamento?: boolean;
      itensGravados?: number | null;
    },
  ): void {
    const agora = this.relogio();
    this.ultimoSucessoEm = agora;
    this.transacao(() => {
      const m = this.obter(id);
      if (!m) return;
      this.sql(
          `UPDATE mensagem SET estado = 'ENVIADO', tentativas = tentativas + 1, id_logitrack = ?, status_resposta = ?,
                  aviso = ?, request_id = ?, request_id_gateway = ?, erro_codigo = NULL, erro_mensagem = NULL,
                  http_status = NULL, pos_pendente = ?, itens_gravados = ?, conferido_em = NULL, enviado_em = ?, atualizado_em = ?
            WHERE id = ?`,
        )
        .run(r.idLogitrack ?? null, r.statusResposta, r.aviso ?? null, r.requestId, r.requestIdGateway ?? null,
          r.posProcessamento ? 1 : 0, r.itensGravados ?? null, agora, agora, id);
      if (m.operacao === 'upsert') {
        this.sql(
            `INSERT INTO registro (entidade, chave, codigo_erp, hash, id_logitrack, status_resposta, request_id, enviado_em, cancelado_em)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
             ON CONFLICT (entidade, chave) DO UPDATE SET
               hash = excluded.hash, id_logitrack = COALESCE(excluded.id_logitrack, registro.id_logitrack),
               status_resposta = excluded.status_resposta, request_id = excluded.request_id,
               enviado_em = excluded.enviado_em, cancelado_em = NULL`,
          )
          .run(m.entidade, m.chave, m.codigo_erp, m.hash, r.idLogitrack ?? null, r.statusResposta, r.requestId, agora);
      } else {
        // Conferência, marcação e pendências da versão cancelada não valem mais.
        this.sql(`UPDATE mensagem SET pos_pendente = 0 WHERE entidade = ? AND chave = ? AND id < ? AND pos_pendente <> 0`).run(m.entidade, m.chave, m.id);
        this.resolverPendencia(m.entidade, m.chave);
        // Versões antigas paradas em quarentena ficaram obsoletas com o cancelamento.
        this.sql(
            `UPDATE mensagem SET estado = 'DESCARTADO', erro_codigo = 'SUBSTITUIDO_POR_CANCELAMENTO', atualizado_em = ?
              WHERE entidade = ? AND chave = ? AND id < ? AND operacao = 'upsert' AND estado = 'QUARENTENA'`,
          )
          .run(agora, m.entidade, m.chave, m.id);
        this.sql(
            `INSERT INTO registro (entidade, chave, codigo_erp, hash, status_resposta, request_id, enviado_em, cancelado_em)
             VALUES (?, ?, ?, '', ?, ?, ?, ?)
             ON CONFLICT (entidade, chave) DO UPDATE SET cancelado_em = excluded.cancelado_em,
               status_resposta = excluded.status_resposta, request_id = excluded.request_id`,
          )
          .run(m.entidade, m.chave, m.codigo_erp, r.statusResposta, r.requestId, agora, agora);
      }
    });
  }

  /**
   * Falha temporária: agenda nova tentativa com espera crescente. Depois de
   * `retentativaMaxMs` falhando, vai para quarentena (RETENTATIVAS_ESGOTADAS).
   *
   * Tempo de queda não conta: se a falha é de rede ou do servidor, o item só para quando o
   * LogiTrack esteve no ar entre as tentativas (aceitou outros itens) e este continuou
   * falhando. Uma queda de três dias termina com tudo voltando sozinho.
   */
  marcarRetentativa(
    id: number,
    f: { codigo: string; mensagem: string; http?: number | null; retryAfterMs?: number | null; requestId?: string },
  ): 'RETENTATIVA' | 'QUARENTENA' {
    const agora = this.relogio();
    const m = this.obter(id);
    if (!m) return 'RETENTATIVA';
    const primeira = m.primeira_falha_em ?? agora;
    const noAr = m.ultima_falha_em !== null && this.ultimoSucessoEm > m.ultima_falha_em;
    const falhasNoAr = m.falhas_no_ar + (noAr ? 1 : 0);
    const esgotou = agora - primeira >= this.retentativaMaxMs
      && (!FALHAS_DE_DISPONIBILIDADE.has(f.codigo) || falhasNoAr >= FALHAS_NO_AR_PARA_PARAR);
    if (esgotou) {
      this.marcarQuarentena(id, {
        codigo: 'RETENTATIVAS_ESGOTADAS',
        mensagem: `${descreverErro('RETENTATIVAS_ESGOTADAS').mensagem} Último erro: ${f.codigo} - ${f.mensagem}`,
        http: f.http ?? null,
        requestId: f.requestId,
        contarTentativa: true,
      });
      return 'QUARENTENA';
    }
    const tentativas = m.tentativas + 1;
    const espera = Math.max(calcularEspera(tentativas, this.aleatorio), f.retryAfterMs ?? 0);
    this.sql(
        `UPDATE mensagem SET estado = 'RETENTATIVA', tentativas = ?, proxima_tentativa_em = ?, primeira_falha_em = ?,
                falhas_no_ar = ?, ultima_falha_em = ?,
                erro_codigo = ?, erro_mensagem = ?, http_status = ?, request_id = COALESCE(?, request_id), atualizado_em = ?
          WHERE id = ?`,
      )
      .run(tentativas, agora + espera, primeira, falhasNoAr, agora, f.codigo, f.mensagem.slice(0, 1900), f.http ?? null, f.requestId ?? null, agora, id);
    return 'RETENTATIVA';
  }

  /** Erro permanente: para até alguém corrigir a origem (ou o registro mudar no Winthor). */
  marcarQuarentena(
    id: number,
    f: { codigo: string; mensagem: string; http?: number | null; requestId?: string; contarTentativa?: boolean },
  ): void {
    const agora = this.relogio();
    this.sql(
        `UPDATE mensagem SET estado = 'QUARENTENA', tentativas = tentativas + ?, erro_codigo = ?, erro_mensagem = ?,
                http_status = ?, request_id = COALESCE(?, request_id), atualizado_em = ?
          WHERE id = ?`,
      )
      .run(f.contarTentativa === false ? 0 : 1, f.codigo, f.mensagem.slice(0, 1900), f.http ?? null, f.requestId ?? null, agora, id);
  }

  /** Tira da fila sem enviar (o registro volta na próxima leitura do ERP). */
  descartar(id: number, codigo: string, mensagem: string): void {
    this.sql(`UPDATE mensagem SET estado = 'DESCARTADO', erro_codigo = ?, erro_mensagem = ?, atualizado_em = ? WHERE id = ?`)
      .run(codigo, mensagem.slice(0, 1900), this.relogio(), id);
  }

  /** Devolve à fila sem contar tentativa (lote grande demais, chave recusada, parada do serviço). */
  devolverSemContar(ids: number[], atrasoMs = 0): void {
    const agora = this.relogio();
    const st = this.sql(
      `UPDATE mensagem SET estado = 'PENDENTE', proxima_tentativa_em = ?, atualizado_em = ? WHERE id = ? AND estado = 'ENVIANDO'`,
    );
    for (const id of ids) st.run(agora + atrasoMs, agora, id);
  }

  /** O documento foi lido de volta no LogiTrack e está igual ao enviado. */
  marcarConferido(id: number): void {
    this.sql(`UPDATE mensagem SET conferido_em = ?, atualizado_em = ? WHERE id = ?`).run(this.relogio(), this.relogio(), id);
  }

  /** id no LogiTrack -> nosso código, para os cadastros informados (o WMS devolve itens de NF pelo id do produto). */
  chavesPorIdLogitrack(entidade: Entidade, chaves: Iterable<string>): Map<string, string> {
    const mapa = new Map<string, string>();
    const st = this.sql(`SELECT id_logitrack FROM registro WHERE entidade = ? AND chave = ?`);
    for (const c of chaves) {
      const r = st.get(entidade, c) as { id_logitrack: string | null } | undefined;
      if (r?.id_logitrack) mapa.set(r.id_logitrack, c);
    }
    return mapa;
  }

  /**
   * Documento ainda não enviado: true quando já foi visto com ESTE conteúdo há pelo menos
   * `minimoMs`. Conteúdo diferente recomeça a contagem (nota ainda sendo digitada).
   */
  documentoEstavel(entidade: Entidade, chave: string, hash: string, minimoMs: number): boolean {
    const agora = this.relogio();
    const o = this.sql(`SELECT hash, visto_em FROM observacao WHERE entidade = ? AND chave = ?`).get(entidade, chave) as { hash: string; visto_em: number } | undefined;
    if (o && o.hash === hash) {
      if (agora - o.visto_em < minimoMs) return false;
      this.sql(`DELETE FROM observacao WHERE entidade = ? AND chave = ?`).run(entidade, chave);
      return true;
    }
    this.sql(`INSERT INTO observacao (entidade, chave, hash, visto_em) VALUES (?, ?, ?, ?)
              ON CONFLICT (entidade, chave) DO UPDATE SET hash = excluded.hash, visto_em = excluded.visto_em`).run(entidade, chave, hash, agora);
    return false;
  }

  esquecerObservacao(entidade: Entidade, chave: string): void {
    this.sql(`DELETE FROM observacao WHERE entidade = ? AND chave = ?`).run(entidade, chave);
  }

  totalEmObservacao(): number {
    return (this.sql(`SELECT COUNT(*) AS n FROM observacao`).get() as { n: number }).n;
  }

  // ---------------------------------------------------------------- pós-processamento

  /** Mensagens enviadas que ainda precisam de uma ação local (ex.: marcar o pedido no Winthor). */
  posPendentes(limite = 50): Mensagem[] {
    return this.sql(`SELECT * FROM mensagem WHERE pos_pendente = 1 AND pos_proxima_em <= ? ORDER BY id LIMIT ?`)
      .all(this.relogio(), limite).map((l) => this.aberta(l));
  }

  /** O documento ficou marcado como importado no ERP. */
  registrarMarcado(id: number): void {
    this.sql(`UPDATE mensagem SET marcado_em = COALESCE(marcado_em, ?) WHERE id = ?`).run(this.relogio(), id);
  }

  marcarPosOk(id: number): void {
    this.sql(`UPDATE mensagem SET pos_pendente = 0, pos_erro = NULL, atualizado_em = ? WHERE id = ?`).run(this.relogio(), id);
  }

  /** Falha temporária na ação local: tenta de novo com espera crescente (1 min até 15 min). */
  marcarPosFalha(id: number, erro: string): void {
    const agora = this.relogio();
    const m = this.sql(`SELECT pos_tentativas FROM mensagem WHERE id = ?`).get(id) as { pos_tentativas: number } | undefined;
    const espera = Math.min(15 * 60_000, 60_000 * 2 ** Math.min(4, m?.pos_tentativas ?? 0));
    this.sql(
        `UPDATE mensagem SET pos_tentativas = pos_tentativas + 1, pos_proxima_em = ?, pos_erro = ?, atualizado_em = ? WHERE id = ?`,
      )
      .run(agora + espera, erro.slice(0, 1900), agora, id);
  }

  /**
   * A ação local NÃO deve acontecer sem uma pessoa olhar (ex.: o pedido no WMS não confere com
   * o Winthor). Fica parada (pos_pendente = 2) até alguém reavaliar.
   */
  marcarPosBloqueado(id: number, motivo: string): void {
    this.sql(`UPDATE mensagem SET pos_pendente = 2, pos_erro = ?, atualizado_em = ? WHERE id = ?`)
      .run(motivo.slice(0, 1900), this.relogio(), id);
  }

  /**
   * Documento aceito pelo WMS cuja ação local não está pendente nem bloqueada (ex.: foi enviado
   * com a marcação desligada): volta a ficar pendente. Seguro porque a ação confere tudo antes.
   */
  reativarPosSeOrfao(entidade: Entidade, chave: string): boolean {
    const r = this.sql(
        `UPDATE mensagem SET pos_pendente = 1, pos_tentativas = 0, pos_proxima_em = 0, atualizado_em = ?
          WHERE id = (SELECT MAX(id) FROM mensagem WHERE entidade = ? AND chave = ? AND operacao = 'upsert' AND estado = 'ENVIADO')
            AND pos_pendente = 0`,
      )
      .run(this.relogio(), entidade, chave);
    return Number(r.changes) > 0;
  }

  listarPosBloqueados(limite = 200): Mensagem[] {
    return this.sql(`SELECT * FROM mensagem WHERE pos_pendente = 2 ORDER BY atualizado_em DESC LIMIT ?`)
      .all(limite).map((l) => this.aberta(l));
  }

  /** Devolve ações locais bloqueadas para nova avaliação (auditado). */
  reavaliarPos(f: { chave?: string; usuario: string }): number {
    const agora = this.relogio();
    return this.transacao(() => {
      const r = f.chave
        ? this.sql(`UPDATE mensagem SET pos_pendente = 1, pos_tentativas = 0, pos_proxima_em = 0, atualizado_em = ? WHERE pos_pendente = 2 AND chave = ?`)
            .run(agora, f.chave)
        : this.sql(`UPDATE mensagem SET pos_pendente = 1, pos_tentativas = 0, pos_proxima_em = 0, atualizado_em = ? WHERE pos_pendente = 2`)
            .run(agora);
      this.sql(`INSERT INTO operacao_manual (ts, usuario, comando, filtro, afetados) VALUES (?, ?, 'reavaliar-marcacao', ?, ?)`)
        .run(agora, f.usuario, JSON.stringify({ chave: f.chave ?? null }), Number(r.changes));
      return Number(r.changes);
    });
  }

  // ---------------------------------------------------------------- acompanhamento (E4)

  /**
   * Documentos aceitos pelo LogiTrack que ainda não estão em acompanhamento, com o conteúdo
   * aceito (a versão ENVIADO mais recente).
   */
  documentosAceitosSemAcompanhamento(entidade: Entidade, limite = 1000): { chave: string; payload: Record<string, unknown>; hash: string }[] {
    const linhas = this.sql(
        `SELECT r.chave, r.hash, m.payload FROM registro r
           JOIN mensagem m ON m.id = (SELECT MAX(x.id) FROM mensagem x WHERE x.entidade = r.entidade AND x.chave = r.chave
                                        AND x.operacao = 'upsert' AND x.estado = 'ENVIADO')
          WHERE r.entidade = ? AND r.cancelado_em IS NULL
            AND NOT EXISTS (SELECT 1 FROM acompanhamento a WHERE a.entidade = r.entidade AND a.chave = r.chave
                             AND a.hash = r.hash AND (a.encerrado_em IS NULL OR a.encerrado_em >= r.enviado_em))
          LIMIT ?`,
      )
      .all(entidade, limite) as { chave: string; hash: string; payload: string }[];
    return linhas.map((l) => ({ chave: l.chave, hash: l.hash, payload: this.json(l.payload) }));
  }

  /** Já houve documento aceito pelo WMS nesta fila? */
  temDocumentosAceitos(): boolean {
    return this.sql(`SELECT 1 FROM registro WHERE entidade IN ('documento_saida', 'documento_entrada') LIMIT 1`).get() !== undefined;
  }

  /** Documento que está no WMS e esta fila não conhecia: passa a valer como aceito e acompanhado. */
  adotarDocumento(d: { entidade: Entidade; chave: string; idLogitrack: string; origem: string; numero: number; payload: unknown; hash: string }): void {
    this.emTransacao(() => {
      const r = this.sql(`INSERT INTO registro (entidade, chave, codigo_erp, hash, id_logitrack, status_resposta, enviado_em) VALUES (?, ?, ?, ?, ?, 'reconstruido', ?) ON CONFLICT DO NOTHING`)
        .run(d.entidade, d.chave, d.chave, d.hash, d.idLogitrack || null, this.relogio());
      if (Number(r.changes)) this.iniciarAcompanhamento(d);
    });
  }

  iniciarAcompanhamento(a: { entidade: Entidade; chave: string; origem: string; numero: number; payload: unknown; hash: string; assinatura?: string | null }): void {
    const agora = this.relogio();
    this.sql(
        `INSERT INTO acompanhamento (entidade, chave, origem, numero, payload, hash, assinatura, desde)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (entidade, chave) DO UPDATE SET payload = excluded.payload, hash = excluded.hash,
           assinatura = excluded.assinatura, encerrado_em = NULL, motivo_fim = NULL, ausente_ciclos = 0, desde = excluded.desde`,
      )
      .run(a.entidade, a.chave, a.origem, a.numero, this.cifra.cifrar(JSON.stringify(a.payload)), a.hash, a.assinatura ?? null, agora);
  }

  listarAcompanhamento(origem: string, limite = 100_000): {
    entidade: Entidade; chave: string; origem: string; numero: number; payload: Record<string, unknown>; hash: string;
    assinatura: string | null; ausente_ciclos: number; desde: number;
  }[] {
    const linhas = this.sql(
        `SELECT entidade, chave, origem, numero, payload, hash, assinatura, ausente_ciclos, desde FROM acompanhamento
          WHERE origem = ? AND encerrado_em IS NULL ORDER BY numero LIMIT ?`,
      )
      .all(origem, limite) as { payload: string }[];
    return linhas.map((l) => ({ ...(l as never as object), payload: this.json(l.payload) })) as never;
  }

  listarAcompanhamentoDe(entidade: Entidade, chave: string): { payload: Record<string, unknown>; hash: string; encerrado_em: number | null } | undefined {
    const l = this.sql(`SELECT payload, hash, encerrado_em FROM acompanhamento WHERE entidade = ? AND chave = ?`).get(entidade, chave) as
      { payload: string; hash: string; encerrado_em: number | null } | undefined;
    return l ? { ...l, payload: this.json(l.payload) } : undefined;
  }

  /** Conteúdo da última versão aceita pelo LogiTrack (enquanto o histórico existir). */
  ultimoPayloadEnviado(entidade: Entidade, chave: string): Record<string, unknown> | undefined {
    const l = this.sql(
        `SELECT payload FROM mensagem WHERE entidade = ? AND chave = ? AND operacao = 'upsert' AND estado = 'ENVIADO' ORDER BY id DESC LIMIT 1`,
      )
      .get(entidade, chave) as { payload: string } | undefined;
    return l ? this.json(l.payload) : undefined;
  }

  atualizarAcompanhamento(entidade: Entidade, chave: string, campos: { assinatura?: string | null; ausente_ciclos?: number }): void {
    const agora = this.relogio();
    if (campos.assinatura !== undefined) {
      this.sql(`UPDATE acompanhamento SET assinatura = ?, verificado_em = ? WHERE entidade = ? AND chave = ?`).run(campos.assinatura, agora, entidade, chave);
    }
    if (campos.ausente_ciclos !== undefined) {
      this.sql(`UPDATE acompanhamento SET ausente_ciclos = ?, verificado_em = ? WHERE entidade = ? AND chave = ?`).run(campos.ausente_ciclos, agora, entidade, chave);
    }
  }

  /**
   * O próprio conector mudou o documento no ERP (ex.: corte feito no WMS e gravado no pedido):
   * o que o WMS tem passa a ser este conteúdo, e a mudança não é confundida com uma do cliente.
   */
  adotarConteudo(entidade: Entidade, chave: string, payload: unknown): void {
    this.sql(`UPDATE acompanhamento SET payload = ?, assinatura = NULL WHERE entidade = ? AND chave = ? AND encerrado_em IS NULL`)
      .run(this.cifra.cifrar(JSON.stringify(payload)), entidade, chave);
  }

  /** Último cancelamento pedido para trocar a versão do documento no WMS (ver ORIGEM_SUBSTITUICAO). */
  ultimaSubstituicao(entidade: Entidade, chave: string): Mensagem | undefined {
    const l = this.sql(`SELECT * FROM mensagem WHERE entidade = ? AND chave = ? AND operacao = 'cancelar' AND origem IN (?, ?) ORDER BY id DESC LIMIT 1`)
      .get(entidade, chave, ORIGEM_SUBSTITUICAO, ORIGEM_SUBSTITUICAO_CABECALHO);
    return l ? this.aberta(l) : undefined;
  }

  /** Acompanhados que o WMS já cancelou e ainda não receberam a versão nova. */
  aguardandoReenvio(entidade: Entidade): Set<string> {
    return new Set((this.sql(
        `SELECT a.chave FROM acompanhamento a JOIN registro r ON r.entidade = a.entidade AND r.chave = a.chave
          WHERE a.entidade = ? AND a.encerrado_em IS NULL AND r.cancelado_em IS NOT NULL`,
      ).all(entidade) as { chave: string }[]).map((l) => l.chave));
  }

  encerrarAcompanhamento(entidade: Entidade, chave: string, motivo: string): void {
    this.sql(`UPDATE acompanhamento SET encerrado_em = ?, motivo_fim = ? WHERE entidade = ? AND chave = ? AND encerrado_em IS NULL`)
      .run(this.relogio(), motivo, entidade, chave);
  }

  /** Pedido faturado que voltou a ficar aberto (a nota foi cancelada). */
  reabrirAcompanhamento(entidade: Entidade, chave: string): void {
    this.sql(`UPDATE acompanhamento SET encerrado_em = NULL, motivo_fim = NULL, ausente_ciclos = 0, desde = ? WHERE entidade = ? AND chave = ? AND encerrado_em IS NOT NULL`)
      .run(this.relogio(), entidade, chave);
  }

  /** O WMS cancelou o documento por conta própria (nota cancelada). Se o pedido voltar a valer, é reenviado. */
  canceladoPeloWms(entidade: Entidade, chave: string): void {
    this.sql(`UPDATE registro SET cancelado_em = ? WHERE entidade = ? AND chave = ? AND cancelado_em IS NULL`).run(this.relogio(), entidade, chave);
    this.reabrirAcompanhamento(entidade, chave);
  }

  /** Notas de um pedido (o pedido fica em `parceiro`). */
  notasDoPedido(pedido: string): { chave: string; numero: string | null }[] {
    return this.sql(`SELECT chave, numero FROM documento WHERE entidade = 'nota_saida' AND parceiro = ?`).all(pedido) as { chave: string; numero: string | null }[];
  }

  /** Encerra acompanhamentos antigos (ex.: NF 30 dias depois). */
  encerrarAcompanhamentosAntigos(origem: string, dias: number, motivo: string): number {
    const r = this.sql(`UPDATE acompanhamento SET encerrado_em = ?, motivo_fim = ? WHERE origem = ? AND encerrado_em IS NULL AND desde < ?`)
      .run(this.relogio(), motivo, origem, this.relogio() - dias * 86_400_000);
    return Number(r.changes);
  }

  resumoAcompanhamento(): { origem: string; ativos: number; encerrados: number }[] {
    return this.sql(
        `SELECT origem, SUM(CASE WHEN encerrado_em IS NULL THEN 1 ELSE 0 END) AS ativos,
                SUM(CASE WHEN encerrado_em IS NULL THEN 0 ELSE 1 END) AS encerrados
           FROM acompanhamento GROUP BY origem ORDER BY origem`,
      )
      .all() as never;
  }

  // ---------------------------------------------------------------- pendências (E4)

  registrarPendencia(p: { entidade: Entidade; chave: string; codigo: string; mensagem: string }): 'nova' | 'existente' {
    const agora = this.relogio();
    const antes = this.sql(`SELECT resolvido_em, resolvido_por, mensagem FROM pendencia WHERE entidade = ? AND chave = ? AND codigo = ?`)
      .get(p.entidade, p.chave, p.codigo) as { resolvido_em: number | null; resolvido_por: string | null; mensagem: string } | undefined;
    // Alguém conferiu e deu por resolvida: só volta se a situação mudar.
    if (antes?.resolvido_por && antes.mensagem === p.mensagem.slice(0, 1900)) return 'existente';
    this.sql(
        `INSERT INTO pendencia (entidade, chave, codigo, mensagem, criado_em, atualizado_em)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (entidade, chave, codigo) DO UPDATE SET mensagem = excluded.mensagem, atualizado_em = excluded.atualizado_em,
           resolvido_em = NULL, resolvido_por = NULL, resolvido_motivo = NULL, criado_em = CASE WHEN pendencia.resolvido_em IS NULL THEN pendencia.criado_em ELSE excluded.criado_em END`,
      )
      .run(p.entidade, p.chave, p.codigo, p.mensagem.slice(0, 1900), agora, agora);
    return antes && antes.resolvido_em === null ? 'existente' : 'nova';
  }

  resolverPendencia(entidade: Entidade, chave: string, codigo?: string): number {
    const agora = this.relogio();
    const r = codigo
      ? this.sql(`UPDATE pendencia SET resolvido_em = ? WHERE entidade = ? AND chave = ? AND codigo = ? AND resolvido_em IS NULL`).run(agora, entidade, chave, codigo)
      : this.sql(`UPDATE pendencia SET resolvido_em = ? WHERE entidade = ? AND chave = ? AND resolvido_em IS NULL`).run(agora, entidade, chave);
    return Number(r.changes);
  }

  /** Uma pessoa conferiu e deu por resolvida. */
  resolverPendenciaPor(p: { entidade: string; chave: string; codigo: string; usuario: string; motivo: string }): boolean {
    const agora = this.relogio();
    return this.transacao(() => {
      const n = Number(this.sql(`UPDATE pendencia SET resolvido_em = ?, resolvido_por = ?, resolvido_motivo = ? WHERE entidade = ? AND chave = ? AND codigo = ? AND resolvido_em IS NULL`)
        .run(agora, p.usuario, p.motivo.slice(0, 500), p.entidade, p.chave, p.codigo).changes);
      if (n) this.registrarOperacao(p.usuario, 'resolver-pendencia', { entidade: p.entidade, chave: p.chave, codigo: p.codigo, motivo: p.motivo.slice(0, 500) }, n);
      return n > 0;
    });
  }

  /**
   * "Tentar de novo" da tela, para um documento: o que foi recusado volta para a fila, a
   * conferência parada é refeita e a troca de versão recusada não espera os 30 minutos.
   */
  tentarDeNovo(entidade: Entidade, chave: string, usuario: string): number {
    this.filaMudou = true;
    const agora = this.relogio();
    return this.transacao(() => {
      const recusados = this.sql(
          `UPDATE mensagem SET estado = 'PENDENTE', tentativas = 0, geracao = geracao + 1, proxima_tentativa_em = 0, primeira_falha_em = NULL,
                  falhas_no_ar = 0, ultima_falha_em = NULL, aguardando_desde = NULL, atualizado_em = ? WHERE entidade = ? AND chave = ? AND estado = 'QUARENTENA'`,
        ).run(agora, entidade, chave);
      const pos = this.sql(`UPDATE mensagem SET pos_pendente = 1, pos_tentativas = 0, pos_proxima_em = 0, atualizado_em = ? WHERE entidade = ? AND chave = ? AND pos_pendente IN (1, 2)`)
        .run(agora, entidade, chave);
      const s = this.ultimaSubstituicao(entidade, chave);
      if (s?.estado === 'DESCARTADO') this.sql(`UPDATE mensagem SET erro_codigo = ? WHERE id = ?`).run(NOVA_TENTATIVA_PEDIDA, s.id);
      const n = Number(recusados.changes) + Number(pos.changes);
      this.registrarOperacao(usuario, 'tentar-de-novo', { entidade, chave }, n);
      return n;
    });
  }

  /** Guarda o que a tela precisa para achar o documento (só grava quando muda). */
  anotarDocumento(d: { entidade: Entidade; chave: string; numero?: string | null; parceiro?: string | null; itens?: number | null }): void {
    this.sql(
        `INSERT INTO documento (entidade, chave, numero, parceiro, itens) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (entidade, chave) DO UPDATE SET numero = excluded.numero, parceiro = excluded.parceiro, itens = excluded.itens
           WHERE documento.numero IS NOT excluded.numero OR documento.parceiro IS NOT excluded.parceiro OR documento.itens IS NOT excluded.itens`,
      ).run(d.entidade, d.chave, d.numero ?? null, d.parceiro ?? null, d.itens ?? null);
  }

  // ---------------------------------------------------------------- conciliação

  /** Na fila, em Pendências, em observação ou esperando reenvio: outra parte já está cuidando. */
  emAndamento(entidade: Entidade, chave: string): boolean {
    return (this.sql(
      `SELECT EXISTS (SELECT 1 FROM mensagem WHERE entidade = ?1 AND chave = ?2 AND estado NOT IN ('ENVIADO', 'DESCARTADO'))
           OR EXISTS (SELECT 1 FROM pendencia WHERE entidade = ?1 AND chave = ?2 AND resolvido_em IS NULL)
           OR EXISTS (SELECT 1 FROM observacao WHERE entidade = ?1 AND chave = ?2)
           OR EXISTS (SELECT 1 FROM registro r JOIN acompanhamento a ON a.entidade = r.entidade AND a.chave = r.chave
                       WHERE r.entidade = ?1 AND r.chave = ?2 AND r.cancelado_em IS NOT NULL AND a.encerrado_em IS NULL) AS sim`,
    ).get(entidade, chave) as { sim: number }).sim === 1;
  }

  /** Documentos que o WMS aceitou desde o instante e que o conector não cancelou. */
  aceitosDesde(entidade: Entidade, desde: number): string[] {
    return (this.sql(`SELECT chave FROM registro WHERE entidade = ? AND cancelado_em IS NULL AND enviado_em >= ?`).all(entidade, desde) as { chave: string }[]).map((r) => r.chave);
  }

  /** Número que a pessoa conhece (o da nota, e não o da transação). */
  numeroDe(entidade: Entidade, chave: string): string | null {
    return (this.sql(`SELECT numero FROM documento WHERE entidade = ? AND chave = ?`).get(entidade, chave) as { numero: string | null } | undefined)?.numero ?? null;
  }

  /** Diferenças da última comparação de cada tipo. */
  diferencasAbertas(tipos: string[]): number {
    return (this.sql(`SELECT tipo, diferencas FROM conciliacao WHERE id IN (SELECT MAX(id) FROM conciliacao GROUP BY tipo)`).all() as { tipo: string; diferencas: number }[])
      .filter((c) => tipos.includes(c.tipo)).reduce((s, c) => s + c.diferencas, 0);
  }

  /** Grava o resultado inteiro de uma vez. Diferença que já existia mantém a data em que apareceu. */
  gravarConciliacao(c: { tipo: 'documentos' | 'estoque'; inicio: number; desde: number | null; conferidos: number; aCaminho: number; itens: DiferencaConciliacao[] }): number {
    const agora = this.relogio();
    return this.transacao(() => {
      const anterior = (this.sql(`SELECT MAX(id) AS id FROM conciliacao WHERE tipo = ?`).get(c.tipo) as { id: number | null }).id;
      const id = Number(this.sql(`INSERT INTO conciliacao (tipo, inicio, fim, desde, conferidos, a_caminho, diferencas) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(c.tipo, c.inicio, agora, c.desde, c.conferidos, c.aCaminho, c.itens.length).lastInsertRowid);
      const ins = this.sql(
        `INSERT INTO conciliacao_item (conciliacao_id, codigo, entidade, chave, numero, detalhe, no_erp, no_wms, visto_desde)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT visto_desde FROM conciliacao_item WHERE conciliacao_id = ? AND codigo = ? AND entidade = ? AND chave = ?), ?))`);
      for (const i of c.itens) ins.run(id, i.codigo, i.entidade, i.chave, i.numero ?? null, i.detalhe, i.noErp ?? null, i.noWms ?? null, anterior, i.codigo, i.entidade, i.chave, agora);
      this.sql(`DELETE FROM conciliacao WHERE tipo = ? AND id NOT IN (SELECT id FROM conciliacao WHERE tipo = ? ORDER BY id DESC LIMIT 30)`).run(c.tipo, c.tipo);
      return id;
    });
  }

  /** Mensagens de um registro, da mais nova para a mais antiga. */
  mensagensDe(entidade: Entidade, chave: string, limite: number): Mensagem[] {
    return this.sql(`SELECT * FROM mensagem WHERE entidade = ? AND chave = ? ORDER BY id DESC LIMIT ?`).all(entidade, chave, limite).map((l) => this.aberta(l));
  }

  /** Conteúdo mais novo do documento: o que está na fila, o aceito ou o acompanhado. */
  ultimoConteudo(entidade: Entidade, chave: string): Record<string, unknown> | undefined {
    const l = this.sql(`SELECT payload FROM mensagem WHERE entidade = ? AND chave = ? AND operacao = 'upsert' ORDER BY id DESC LIMIT 1`).get(entidade, chave) as { payload: string } | undefined;
    try {
      return l ? this.json(l.payload) : this.listarAcompanhamentoDe(entidade, chave)?.payload;
    } catch {
      return undefined;
    }
  }

  listarPendencias(f: { entidade?: string; codigo?: string; limite?: number } = {}): {
    entidade: string; chave: string; codigo: string; mensagem: string; criado_em: number; atualizado_em: number;
  }[] {
    const cond: string[] = ['resolvido_em IS NULL'];
    const args: SQLInputValue[] = [];
    if (f.entidade) { cond.push('entidade = ?'); args.push(f.entidade); }
    if (f.codigo) { cond.push('codigo = ?'); args.push(f.codigo); }
    args.push(f.limite ?? 500);
    return this.sql(`SELECT entidade, chave, codigo, mensagem, criado_em, atualizado_em FROM pendencia
                      WHERE ${cond.join(' AND ')} ORDER BY criado_em LIMIT ?`)
      .all(...args) as never;
  }

  resumoPendencias(): { entidade: string; codigo: string; total: number }[] {
    return this.sql(`SELECT entidade, codigo, COUNT(*) AS total FROM pendencia WHERE resolvido_em IS NULL
                      GROUP BY entidade, codigo ORDER BY entidade, total DESC`).all() as never;
  }

  // ---------------------------------------------------------------- consulta e suporte

  resumo(): {
    porEstado: { entidade: string; operacao: string; estado: string; total: number }[];
    quarentenaPorMotivo: { erro_codigo: string; total: number }[];
    maisAntigaPendenteMs: number | null;
    posPendentes: number;
    posBloqueados: number;
    pendencias: number;
  } {
    const porEstado = this.sql(
        `SELECT entidade, operacao, estado, COUNT(*) AS total FROM mensagem
          WHERE estado NOT IN ('ENVIADO','DESCARTADO') OR atualizado_em >= ?
          GROUP BY entidade, operacao, estado ORDER BY entidade, operacao, estado`,
      )
      .all(this.relogio() - 86_400_000) as { entidade: string; operacao: string; estado: string; total: number }[];
    const quarentenaPorMotivo = this.sql(`SELECT erro_codigo, COUNT(*) AS total FROM mensagem WHERE estado = 'QUARENTENA' GROUP BY erro_codigo ORDER BY total DESC`)
      .all() as { erro_codigo: string; total: number }[];
    const antiga = this.sql(`SELECT MIN(criado_em) AS t FROM mensagem WHERE estado IN ('PENDENTE','AGUARDANDO_DEP','RETENTATIVA','ENVIANDO')`)
      .get() as { t: number | null };
    const pos = this.sql(`SELECT COUNT(*) AS n FROM mensagem WHERE pos_pendente = 1`).get() as { n: number };
    const bloq = this.sql(`SELECT COUNT(*) AS n FROM mensagem WHERE pos_pendente = 2`).get() as { n: number };
    const pend = this.sql(`SELECT COUNT(*) AS n FROM pendencia WHERE resolvido_em IS NULL`).get() as { n: number };
    return {
      porEstado,
      quarentenaPorMotivo,
      maisAntigaPendenteMs: antiga.t === null ? null : this.relogio() - antiga.t,
      posPendentes: pos.n,
      posBloqueados: bloq.n,
      pendencias: pend.n,
    };
  }

  /** Números do dia para o painel (desde `desde`, em ms). */
  totaisDesde(desde: number): { enviados: number; conferidos: number; documentos: number; documentosConferidos: number; ultimoEnvioEm: number | null } {
    const r = this.sql(
        `SELECT COUNT(*) AS enviados, COALESCE(SUM(conferido_em IS NOT NULL), 0) AS conferidos,
                COALESCE(SUM(entidade LIKE 'documento_%'), 0) AS documentos,
                COALESCE(SUM(entidade LIKE 'documento_%' AND conferido_em IS NOT NULL), 0) AS documentosConferidos
           FROM mensagem WHERE estado = 'ENVIADO' AND enviado_em >= ?`,
      )
      .get(desde) as { enviados: number; conferidos: number; documentos: number; documentosConferidos: number };
    return { ...r, ultimoEnvioEm: this.ultimoSucessoEm || null };
  }

  /** Histórico de um registro (sem o conteúdo), do mais novo para o mais antigo. */
  historico(f: { busca: string; limite?: number }): Omit<Mensagem, 'payload'>[] {
    const linhas = this.sql(`SELECT * FROM mensagem WHERE chave = ? OR chave LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?`)
      .all(f.busca, `%-${f.busca.replace(/[\\%_]/g, '\\$&')}`, f.limite ?? 50) as unknown as Mensagem[];
    return linhas.map(({ payload: _p, ...resto }) => resto);
  }

  registrarOperacao(usuario: string, comando: string, filtro: unknown, afetados = 1): void {
    this.sql(`INSERT INTO operacao_manual (ts, usuario, comando, filtro, afetados) VALUES (?, ?, ?, ?, ?)`)
      .run(this.relogio(), usuario, comando, JSON.stringify(filtro ?? null), afetados);
  }

  listarQuarentena(f: { entidade?: string; codigo?: string; limite?: number } = {}): Mensagem[] {
    const cond: string[] = [`estado = 'QUARENTENA'`];
    const args: SQLInputValue[] = [];
    if (f.entidade) { cond.push('entidade = ?'); args.push(f.entidade); }
    if (f.codigo) { cond.push('erro_codigo = ?'); args.push(f.codigo); }
    args.push(f.limite ?? 50);
    return this.sql(`SELECT * FROM mensagem WHERE ${cond.join(' AND ')} ORDER BY atualizado_em DESC LIMIT ?`)
      .all(...args).map((l) => this.aberta(l));
  }

  /**
   * Volta mensagens da quarentena para a fila. Cada reprocessamento incrementa a
   * "geração" (usada para gerar uma Idempotency-Key nova no cancelamento) e fica auditado.
   */
  reprocessar(f: { entidade?: string; chave?: string; codigo?: string; usuario: string }): number {
    this.filaMudou = true;
    const cond: string[] = [`estado = 'QUARENTENA'`];
    const args: SQLInputValue[] = [];
    if (f.entidade) { cond.push('entidade = ?'); args.push(f.entidade); }
    if (f.chave) { cond.push('chave = ?'); args.push(f.chave); }
    if (f.codigo) { cond.push('erro_codigo = ?'); args.push(f.codigo); }
    const agora = this.relogio();
    return this.transacao(() => {
      const r = this.sql(
          `UPDATE mensagem SET estado = 'PENDENTE', tentativas = 0, geracao = geracao + 1, proxima_tentativa_em = 0,
                  primeira_falha_em = NULL, falhas_no_ar = 0, ultima_falha_em = NULL, aguardando_desde = NULL, atualizado_em = ?
            WHERE ${cond.join(' AND ')}`,
        )
        .run(agora, ...args);
      this.sql(`INSERT INTO operacao_manual (ts, usuario, comando, filtro, afetados) VALUES (?, ?, 'reprocessar', ?, ?)`)
        .run(agora, f.usuario, JSON.stringify({ entidade: f.entidade, chave: f.chave, codigo: f.codigo }), Number(r.changes));
      return Number(r.changes);
    });
  }

  /** Apaga do histórico mensagens finalizadas há mais de `dias` (o registro do último envio fica). */
  limparAntigas(dias: number): number {
    this.filaMudou = true;
    this.sql(`DELETE FROM observacao WHERE visto_em < ?`).run(this.relogio() - dias * 86_400_000);
    const r = this.sql(`DELETE FROM mensagem WHERE estado IN ('ENVIADO','DESCARTADO') AND pos_pendente = 0 AND atualizado_em < ?`)
      .run(this.relogio() - dias * 86_400_000);
    return Number(r.changes);
  }

  // ---------------------------------------------------------------- avisos de saneamento

  /**
   * Substitui os avisos de um registro neste ciclo de leitura. Avisos que deixaram de
   * existir (o cliente corrigiu no Winthor) somem; os que continuam mantêm a data de início.
   */
  registrarAvisos(entidade: Entidade, chave: string, avisos: { codigo: string; mensagem: string }[], ciclo: number): void {
    const agora = this.relogio();
    this.transacao(() => {
      const codigos = avisos.map((a) => a.codigo);
      if (codigos.length === 0) {
        this.sql(`DELETE FROM aviso_cadastro WHERE entidade = ? AND chave = ?`).run(entidade, chave);
        return;
      }
      this.sql(`DELETE FROM aviso_cadastro WHERE entidade = ? AND chave = ? AND codigo NOT IN (${codigos.map(() => '?').join(',')})`)
        .run(entidade, chave, ...codigos);
      const up = this.sql(
        `INSERT INTO aviso_cadastro (entidade, chave, codigo, mensagem, ciclo, primeiro_em, atualizado_em)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (entidade, chave, codigo) DO UPDATE SET mensagem = excluded.mensagem, ciclo = excluded.ciclo,
           atualizado_em = excluded.atualizado_em`,
      );
      for (const a of avisos) up.run(entidade, chave, a.codigo, a.mensagem.slice(0, 1000), ciclo, agora, agora);
    });
  }

  /** Ao fim de um ciclo completo: apaga avisos de registros que não vieram mais na leitura. */
  encerrarCicloAvisos(entidade: Entidade, ciclo: number): number {
    return Number(this.sql(`DELETE FROM aviso_cadastro WHERE entidade = ? AND ciclo <> ?`).run(entidade, ciclo).changes);
  }

  listarAvisos(f: { entidade?: string; codigo?: string; limite?: number } = {}): {
    entidade: string; chave: string; codigo: string; mensagem: string; primeiro_em: number; atualizado_em: number;
  }[] {
    const cond: string[] = ['1 = 1'];
    const args: SQLInputValue[] = [];
    if (f.entidade) { cond.push('entidade = ?'); args.push(f.entidade); }
    if (f.codigo) { cond.push('codigo = ?'); args.push(f.codigo); }
    args.push(f.limite ?? 100_000);
    return this.sql(`SELECT entidade, chave, codigo, mensagem, primeiro_em, atualizado_em FROM aviso_cadastro
                 WHERE ${cond.join(' AND ')} ORDER BY entidade, codigo, chave LIMIT ?`)
      .all(...args) as never;
  }

  resumoAvisos(): { entidade: string; codigo: string; total: number }[] {
    return this.sql(`SELECT entidade, codigo, COUNT(*) AS total FROM aviso_cadastro GROUP BY entidade, codigo ORDER BY entidade, total DESC`)
      .all() as never;
  }

  // ---------------------------------------------------------------- reenvio e exportação

  /**
   * Esquece o que o LogiTrack já confirmou para os registros escolhidos: na próxima leitura
   * do Winthor eles são enviados de novo (ex.: depois de um ajuste no WMS).
   * `avisoContem` filtra pelos registros cujo último envio terminou com aquele aviso.
   */
  esquecerRegistros(f: { entidade: Entidade; avisoContem?: string; usuario: string }): number {
    this.filaMudou = true;
    const agora = this.relogio();
    return this.transacao(() => {
      const r = f.avisoContem
        ? this.sql(
              `DELETE FROM registro WHERE entidade = ? AND chave IN (
                 SELECT m.chave FROM mensagem m
                  WHERE m.entidade = ? AND m.operacao = 'upsert' AND m.estado = 'ENVIADO' AND m.aviso LIKE ?
                    AND m.id = (SELECT MAX(x.id) FROM mensagem x WHERE x.entidade = m.entidade AND x.chave = m.chave AND x.estado = 'ENVIADO'))`,
            )
            .run(f.entidade, f.entidade, `%${f.avisoContem}%`)
        : this.sql(`DELETE FROM registro WHERE entidade = ?`).run(f.entidade);
      this.sql(`INSERT INTO operacao_manual (ts, usuario, comando, filtro, afetados) VALUES (?, ?, 'reenviar', ?, ?)`)
        .run(agora, f.usuario, JSON.stringify({ entidade: f.entidade, aviso: f.avisoContem ?? null }), Number(r.changes));
      return Number(r.changes);
    });
  }

  /** Último conteúdo enviado (ou a enviar) de cada registro de uma entidade. */
  ultimosPayloads(entidade: Entidade): { chave: string; estado: Estado; payload: Record<string, unknown> }[] {
    const linhas = this.sql(
        `SELECT m.chave, m.estado, m.payload FROM mensagem m
          WHERE m.entidade = ? AND m.operacao = 'upsert' AND m.estado <> 'DESCARTADO'
            AND m.id = (SELECT MAX(x.id) FROM mensagem x WHERE x.entidade = m.entidade AND x.chave = m.chave
                         AND x.operacao = 'upsert' AND x.estado <> 'DESCARTADO')
          ORDER BY m.chave`,
      )
      .all(entidade) as { chave: string; estado: Estado; payload: string }[];
    return linhas.map((l) => ({ chave: l.chave, estado: l.estado, payload: this.json(l.payload) }));
  }

  verificarIntegridade(): string {
    const r = this.sql('PRAGMA quick_check').get() as Record<string, string>;
    return Object.values(r)[0] ?? 'desconhecido';
  }
}
