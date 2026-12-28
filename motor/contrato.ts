/**
 * Contrato do integration-gateway do CORE LogiTrack (v1.18), do ponto de vista do conector.
 *
 * Os limites de lote seguem a DOCUMENTAÇÃO (mais conservadora que o código do gateway):
 * o gateway aceita 50 documentos por lote, mas a documentação recomenda 10 por causa do
 * timeout de 30 s. O conector usa 10.
 */

export type Entidade =
  | 'tipo_entrada'
  | 'tipo_saida'
  | 'rota'
  | 'grupo'
  | 'parceiro'
  | 'produto'
  | 'documento_entrada'
  | 'documento_saida'
  | 'nota_saida';

export type Operacao = 'upsert' | 'cancelar';

export interface DefinicaoEntidade {
  entidade: Entidade;
  /** Caminho do POST individual. O lote usa `${caminho}/batch`. */
  caminho: string;
  /** Itens por requisição de lote. */
  limiteLote: number;
  tipo: 'cadastro' | 'documento';
  /** Aceita POST {caminho}/{codigo_erp}/cancel. */
  aceitaCancelamento: boolean;
  /** Prioridade padrão do upsert (menor = sai antes). */
  prioridadePadrao: number;
  /** Rota sem lote: uma requisição por registro, montada a partir do conteúdo. */
  individual?: {
    enviar(p: Record<string, unknown>): string;
    cancelar(p: Record<string, unknown>): { caminho: string; corpo: Record<string, unknown> };
    /** Campos que servem só ao conector. */
    internos: string[];
  };
}

/** Prioridades: quanto menor, mais cedo sai da fila. */
export const PRIORIDADE = {
  CANCELAMENTO: 10,
  PEDIDO: 20,
  NOTA_SAIDA: 25,
  NF_ENTRADA: 30,
  DEPENDENCIA: 40,
  CADASTRO: 50,
} as const;

const notasDoPedido = (p: Record<string, unknown>) => `/movements/documentos-saida/${encodeURIComponent(String(p.pedido_codigo_erp))}/notas-fiscais`;

export const ENTIDADES: Record<Entidade, DefinicaoEntidade> = {
  tipo_entrada: {
    entidade: 'tipo_entrada', caminho: '/master-data/tipos-entrada', limiteLote: 50,
    tipo: 'cadastro', aceitaCancelamento: false, prioridadePadrao: PRIORIDADE.CADASTRO,
  },
  tipo_saida: {
    entidade: 'tipo_saida', caminho: '/master-data/tipos-saida', limiteLote: 50,
    tipo: 'cadastro', aceitaCancelamento: false, prioridadePadrao: PRIORIDADE.CADASTRO,
  },
  rota: {
    entidade: 'rota', caminho: '/master-data/rotas', limiteLote: 50,
    tipo: 'cadastro', aceitaCancelamento: false, prioridadePadrao: PRIORIDADE.CADASTRO,
  },
  grupo: {
    entidade: 'grupo', caminho: '/master-data/grupos', limiteLote: 50,
    tipo: 'cadastro', aceitaCancelamento: false, prioridadePadrao: PRIORIDADE.CADASTRO,
  },
  parceiro: {
    entidade: 'parceiro', caminho: '/master-data/parceiros', limiteLote: 200,
    tipo: 'cadastro', aceitaCancelamento: false, prioridadePadrao: PRIORIDADE.CADASTRO,
  },
  produto: {
    entidade: 'produto', caminho: '/master-data/produtos', limiteLote: 100,
    tipo: 'cadastro', aceitaCancelamento: false, prioridadePadrao: PRIORIDADE.CADASTRO,
  },
  documento_entrada: {
    entidade: 'documento_entrada', caminho: '/movements/documentos-entrada', limiteLote: 10,
    tipo: 'documento', aceitaCancelamento: true, prioridadePadrao: PRIORIDADE.NF_ENTRADA,
  },
  documento_saida: {
    entidade: 'documento_saida', caminho: '/movements/documentos-saida', limiteLote: 10,
    tipo: 'documento', aceitaCancelamento: true, prioridadePadrao: PRIORIDADE.PEDIDO,
  },
  // Nota fiscal do pedido faturado: fica dentro do documento de saída.
  nota_saida: {
    entidade: 'nota_saida', caminho: '/movements/documentos-saida', limiteLote: 1,
    tipo: 'documento', aceitaCancelamento: true, prioridadePadrao: PRIORIDADE.NOTA_SAIDA,
    individual: {
      enviar: notasDoPedido,
      cancelar: (p) => ({
        caminho: `${notasDoPedido(p)}/${encodeURIComponent(String(p.codigo_erp_nf))}`,
        corpo: { situacao: 'CANCELADA', data_cancelamento: p.data_cancelamento, motivo: p.motivo },
      }),
      internos: ['codigo_erp', 'pedido_codigo_erp'],
    },
  },
};

export const LISTA_ENTIDADES = Object.keys(ENTIDADES) as Entidade[];

export function ehEntidade(valor: string): valor is Entidade {
  return (LISTA_ENTIDADES as string[]).includes(valor);
}

/** Máximo de linhas de itens somadas numa requisição de documentos. */
export const MAX_LINHAS_ITENS_POR_REQUISICAO = 1500;

/** Status de item (lote 207) que significam "o LogiTrack tem o registro". */
export const STATUS_ITEM_SUCESSO = new Set([
  'created',
  'created_with_warnings',
  'updated',
  'repaired',
  'already_exists',
  'already_processed',
]);

/** Status de cancelamento que significam "o documento está (ou já estava) cancelado". */
export const STATUS_CANCELAMENTO_SUCESSO = new Set([
  'cancelled',
  'already_cancelled',
  'cancellation_in_progress',
  'cancellation_pending_approval',
]);

/** Códigos HTTP tratados como falha temporária (tenta de novo sozinho). */
export const HTTP_TRANSITORIO = new Set([408, 425, 429, 500, 502, 503, 504]);

export const CAMINHO_SAUDE = '/health';
/** GET somente leitura usado para validar a API Key sem efeito colateral. */
export const CAMINHO_TESTE_CHAVE = '/master-data/tipos-entrada';

/**
 * Referências entre entidades (ordem de integração da documentação do LogiTrack).
 *
 * Um registro só é enviado depois que o LogiTrack aceitou TODOS os cadastros que ele cita,
 * inclusive os "opcionais": o gateway grava o parceiro sem a rota, o produto sem o grupo e
 * o pedido sem a rota quando a referência ainda não existe, e responde "created" sem erro.
 * Como o conteúdo enviado não muda, o registro ficaria incompleto para sempre.
 *
 *   1º tipos de entrada · 2º tipos de saída · 3º rotas · 4º grupos · (5º subgrupos: não usado)
 *   6º parceiros -> rota · 7º produtos -> parceiro, grupo
 *   8º documentos de entrada -> parceiro, tipo de entrada, produtos
 *   9º documentos de saída   -> parceiro, tipo de saída, rota, produtos
 */
export interface Referencia {
  campo: string;
  entidade: Entidade;
  /** true = o campo está dentro de cada item de `itens`. */
  noItem?: boolean;
}

export const REFERENCIAS: Record<Entidade, Referencia[]> = {
  tipo_entrada: [],
  tipo_saida: [],
  rota: [],
  grupo: [],
  parceiro: [{ campo: 'rota_codigo_erp', entidade: 'rota' }],
  produto: [
    { campo: 'parceiro_codigo_erp', entidade: 'parceiro' },
    { campo: 'grupo_codigo_erp', entidade: 'grupo' },
  ],
  documento_entrada: [
    { campo: 'parceiro_codigo_erp', entidade: 'parceiro' },
    { campo: 'tipo_entrada_codigo_erp', entidade: 'tipo_entrada' },
    { campo: 'produto_codigo_erp', entidade: 'produto', noItem: true },
  ],
  nota_saida: [{ campo: 'pedido_codigo_erp', entidade: 'documento_saida' }],
  documento_saida: [
    { campo: 'parceiro_codigo_erp', entidade: 'parceiro' },
    { campo: 'tipo_saida_codigo_erp', entidade: 'tipo_saida' },
    { campo: 'rota_codigo_erp', entidade: 'rota' },
    { campo: 'produto_codigo_erp', entidade: 'produto', noItem: true },
  ],
};

function codigoReferencia(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'string' && v.trim() !== '') return v.trim();
  return null;
}

/** Lê do payload todos os cadastros que este registro cita (sem repetição). */
export function dependenciasDoPayload(entidade: Entidade, payload: unknown): { entidade: Entidade; chave: string }[] {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const itens = Array.isArray(p.itens) ? (p.itens as Record<string, unknown>[]) : [];
  const vistas = new Set<string>();
  const deps: { entidade: Entidade; chave: string }[] = [];
  const add = (e: Entidade, v: unknown) => {
    const chave = codigoReferencia(v);
    if (!chave || vistas.has(`${e}\u0000${chave}`)) return;
    vistas.add(`${e}\u0000${chave}`);
    deps.push({ entidade: e, chave });
  };
  for (const r of REFERENCIAS[entidade] ?? []) {
    if (r.noItem) for (const it of itens) add(r.entidade, it?.[r.campo]);
    else add(r.entidade, p[r.campo]);
  }
  return deps;
}
